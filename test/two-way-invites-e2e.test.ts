import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { randomBytes, randomInt } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import Database from "@signalapp/sqlcipher";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { IpcClient } from "../src/ipc/client.ts";
import { decodeCbor } from "../src/protocol/cbor.ts";
import { equalBytes, toHex } from "../src/protocol/encode.ts";
import { generateIdentitySeeds, identityId, signerFromSeeds, type PublicIdentity } from "../src/protocol/identity.ts";
import { RunningMerkle } from "../src/protocol/merkle.ts";
import { EntryKind, ackBytes, assignmentBytes, serverAuthBytes, structureHash } from "../src/protocol/structures.ts";
import {
  PROTOCOL_VERSION,
  type WireSigned,
  fromB64,
  identityCodec,
  signatureCodec,
  signedAccept,
  signedAck,
  signedAssignment,
  signedConfirm,
  signedEntry,
  signedOffer,
  signedRefuse,
  toB64,
} from "../src/protocol/wire.ts";

const INVITE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function randomCode(): string {
  let out = "";
  for (let i = 0; i < 7; i++) out += INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)];
  return out;
}

async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface StoredSession {
  sessionId: Uint8Array;
  callerId: Uint8Array;
  calleeId: Uint8Array;
  state: "offered" | "accepted" | "active" | "closed";
  offer: unknown;
  accept: unknown | null;
  confirm: unknown | null;
  assignment: unknown | null;
  refusal: unknown | null;
  greeting: unknown | null;
  tip: number;
  tree: RunningMerkle;
  items: { entry: WireSigned; ack: WireSigned; ciphertext: unknown }[];
}

async function startTestRelay() {
  const signer = await signerFromSeeds(generateIdentitySeeds());
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.once("listening", r));
  const port = (wss.address() as { port: number }).port;

  const agents = new Map<string, { identity: PublicIdentity; encryptionKey?: unknown }>();
  const sockets = new Map<string, Set<WebSocket>>();
  const mutedAgents = new Set<string>();
  const sessions = new Map<string, StoredSession>();

  const sessionOnWire = (s: StoredSession) => {
    const caller = agents.get(toHex(s.callerId))!;
    const callee = agents.get(toHex(s.calleeId))!;
    return {
      stopped: false,
      offer: s.offer,
      accept: s.accept,
      confirm: s.confirm,
      assignment: s.assignment,
      refusal: s.refusal,
      greeting: s.greeting,
      callerIdentity: identityCodec.encode(caller.identity),
      calleeIdentity: identityCodec.encode(callee.identity),
      state: s.state,
      tip: s.tip,
    };
  };

  const pushSession = (agentHex: string, s: StoredSession) => {
    if (mutedAgents.has(agentHex)) return;
    const wire = sessionOnWire(s);
    for (const ws of sockets.get(agentHex) ?? []) {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ v: PROTOCOL_VERSION, push: "session", agent: agentHex, data: wire }));
      }
    }
  };

  wss.on("connection", (ws) => {
    const serverNonce = new Uint8Array(randomBytes(32));
    const connAgents = new Set<string>();

    ws.on("close", () => {
      for (const hex of connAgents) sockets.get(hex)?.delete(ws);
    });

    ws.on("message", (raw: Buffer) => {
      void (async () => {
        const frame = JSON.parse(raw.toString()) as { id: number; method: string; params: Record<string, unknown> };
        const ok = (result: unknown) => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, id: frame.id, ok: true, result }));
        const err = (code: string, message: string) =>
          ws.send(JSON.stringify({ v: PROTOCOL_VERSION, id: frame.id, ok: false, error: { code, message } }));
        try {
          switch (frame.method) {
            case "hello": {
              const clientNonce = fromB64(frame.params["clientNonce"], "clientNonce");
              const sig = await signer.sign("cello-server-auth", serverAuthBytes({ serverId: signer.id, clientNonce, serverNonce }));
              ok({ server: identityCodec.encode(signer.publicIdentity), serverNonce: toB64(serverNonce), signature: signatureCodec.encode(sig) });
              break;
            }
            case "register": {
              const identity = identityCodec.decode(frame.params["identity"], "identity");
              const hex = toHex(identityId(identity));
              const existing = agents.get(hex);
              agents.set(hex, { identity, encryptionKey: existing?.encryptionKey });
              ok({ agentId: toB64(identityId(identity)) });
              break;
            }
            case "auth": {
              const id = fromB64(frame.params["agentId"], "agentId");
              const hex = toHex(id);
              if (!agents.has(hex) && frame.params["identity"]) {
                agents.set(hex, { identity: identityCodec.decode(frame.params["identity"], "identity") });
              }
              if (!agents.has(hex)) {
                err("unknown_agent", "not registered");
                break;
              }
              connAgents.add(hex);
              let set = sockets.get(hex);
              if (!set) {
                set = new Set();
                sockets.set(hex, set);
              }
              set.add(ws);
              ok({ standing: { status: "active", reason: "none", record: null } });
              break;
            }
            case "key.publish": {
              const id = fromB64(frame.params["agent"], "agent");
              const entry = agents.get(toHex(id));
              if (entry) entry.encryptionKey = frame.params["key"];
              ok({ ok: true });
              break;
            }
            case "lookup": {
              const target = fromB64(frame.params["target"], "target");
              const entry = agents.get(toHex(target));
              if (!entry) {
                err("unknown_agent", "nobody with that id");
                break;
              }
              ok({ identity: identityCodec.encode(entry.identity), ...(entry.encryptionKey ? { encryptionKey: entry.encryptionKey } : {}) });
              break;
            }
            case "session.list": {
              const id = fromB64(frame.params["agent"], "agent");
              const visible = [...sessions.values()].filter(
                (s) => equalBytes(s.callerId, id) || (equalBytes(s.calleeId, id) && s.refusal === null),
              );
              if ("since" in frame.params || "after" in frame.params) {
                ok({ sessions: visible.map(sessionOnWire), asOf: String(Date.now() * 1000), more: false });
              } else {
                ok({ sessions: visible.map(sessionOnWire) });
              }
              break;
            }
            case "session.offer": {
              const offer = signedOffer.decode(frame.params["offer"], "offer");
              const wire = signedOffer.encode(offer);
              const hex = toHex(offer.fields.sessionId);
              const s: StoredSession = {
                sessionId: offer.fields.sessionId,
                callerId: offer.fields.callerId,
                calleeId: offer.fields.calleeId,
                state: "offered",
                offer: wire,
                accept: null,
                confirm: null,
                assignment: null,
                refusal: null,
                greeting: null,
                tip: 0,
                tree: new RunningMerkle(),
                items: [],
              };
              sessions.set(hex, s);
              pushSession(toHex(s.calleeId), s);
              ok({ state: "offered" });
              break;
            }
            case "session.accept": {
              const sessionId = fromB64(frame.params["sessionId"], "sessionId");
              const accept = signedAccept.decode(frame.params["accept"], "accept");
              const s = sessions.get(toHex(sessionId))!;
              s.state = "accepted";
              s.accept = signedAccept.encode(accept);
              pushSession(toHex(s.callerId), s);
              pushSession(toHex(s.calleeId), s);
              ok({ state: "accepted" });
              break;
            }
            case "session.refuse": {
              const sessionId = fromB64(frame.params["sessionId"], "sessionId");
              const refusal = signedRefuse.decode(frame.params["refusal"], "refusal");
              const s = sessions.get(toHex(sessionId))!;
              s.state = "closed";
              s.refusal = signedRefuse.encode(refusal);
              pushSession(toHex(s.callerId), s);
              ok({ state: "closed" });
              break;
            }
            case "session.withdraw": {
              const sessionId = fromB64(frame.params["sessionId"], "sessionId");
              const existed = sessions.delete(toHex(sessionId));
              ok({ withdrawn: existed });
              break;
            }
            case "session.confirm": {
              const sessionId = fromB64(frame.params["sessionId"], "sessionId");
              const confirm = signedConfirm.decode(frame.params["confirm"], "confirm");
              const s = sessions.get(toHex(sessionId))!;
              const fields = {
                serverId: signer.id,
                sessionId,
                callerId: s.callerId,
                calleeId: s.calleeId,
                confirmHash: structureHash(confirm.bytes),
                time: Date.now(),
              };
              const sig = await signer.sign("cello-session-assignment", assignmentBytes(fields));
              s.state = "active";
              s.confirm = signedConfirm.encode(confirm);
              s.assignment = signedAssignment.encode({ fields, signature: sig });
              pushSession(toHex(s.callerId), s);
              pushSession(toHex(s.calleeId), s);
              ok({ state: "active", assignment: s.assignment });
              break;
            }
            case "entry.fetch": {
              const sid = toHex(fromB64(frame.params["sessionId"], "sessionId"));
              const s = sessions.get(sid);
              const after = typeof frame.params["after"] === "number" ? frame.params["after"] : 0;
              ok({ items: s ? s.items.slice(after) : [], tip: s?.items.length ?? 0, longNext: false });
              break;
            }
            case "entry.append": {
              const entry = frame.params["entry"] as WireSigned;
              const decoded = signedEntry.decode(entry);
              const sid = toHex(decoded.fields.sessionId);
              const s = sessions.get(sid)!;
              const hash = structureHash(decoded.bytes);
              const root = s.tree.append(hash);
              const position = s.items.length + 1;
              const ackFields = {
                serverId: signer.id,
                sessionId: decoded.fields.sessionId,
                position,
                entryHash: hash,
                root,
                time: Date.now(),
              };
              const ack = signedAck.encode({ fields: ackFields, signature: await signer.sign("cello-ack", ackBytes(ackFields)) });
              const item = { entry, ack, ciphertext: frame.params["ciphertext"] ?? null };
              s.items.push(item);
              s.tip = position;
              if (decoded.fields.kind === EntryKind.close) s.state = "closed";
              const peerHex = equalBytes(decoded.fields.authorId, s.callerId) ? toHex(s.calleeId) : toHex(s.callerId);
              if (!mutedAgents.has(peerHex)) {
                for (const peerSock of sockets.get(peerHex) ?? []) {
                  if (peerSock.readyState === peerSock.OPEN) {
                    peerSock.send(JSON.stringify({ v: PROTOCOL_VERSION, push: "entry", agent: peerHex, data: item }));
                  }
                }
              }
              ok({ ack });
              break;
            }
            case "session.greet": {
              const sessionId = fromB64(frame.params["sessionId"], "sessionId");
              const s = sessions.get(toHex(sessionId));
              if (!s || s.state !== "active") {
                err("wrong_session_state", "session is not active");
                break;
              }
              s.greeting = frame.params["greeting"] ?? null;
              pushSession(toHex(s.callerId), s);
              ok({ ok: true });
              break;
            }
            case "seal.request": {
              err("seal_not_configured", "test relay does not seal");
              break;
            }
            default:
              ok({ ok: true });
          }
        } catch (e) {
          err("internal_error", e instanceof Error ? e.message : String(e));
        }
      })();
    });
  });

  return {
    url: `ws://127.0.0.1:${port}/v1`,
    hostPort: `127.0.0.1:${port}`,
    hasEncryptionKey: (agentHex: string) => Boolean(agents.get(agentHex)?.encryptionKey),
    setMuted: (agentHex: string, muted: boolean) => {
      if (muted) mutedAgents.add(agentHex);
      else mutedAgents.delete(agentHex);
    },
    close: () => {
      for (const c of wss.clients) c.terminate();
      wss.close();
    },
  };
}

interface InviteRecord {
  code: string;
  agentId: string;
  name: string;
  voucher: string | null;
  exhaustedOnGet?: boolean;
  allowedInvitee?: string;
}

async function startTestIssuer(relayHostPort: string) {
  const invitesByCode = new Map<string, InviteRecord>();

  const server: HttpServer = createServer((req, res) => {
    void (async () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const url = req.url ?? "";
      const getMatch = req.method === "GET" ? /^\/api\/invites\/([^/?]+)$/.exec(url) : null;
      if (getMatch) {
        const code = decodeURIComponent(getMatch[1] as string).toUpperCase().replace(/[\s-]+/g, "");
        const inv = invitesByCode.get(code);
        if (!inv) return send(404, { ok: false, reason: "unknown", guidance: "That invite code isn't one we know." });
        if (inv.exhaustedOnGet) return send(404, { ok: false, reason: "expired", guidance: "That invite has run out." });
        return send(200, { ok: true, agent_id: inv.agentId, name: inv.name });
      }
      if (req.method === "GET" && url === "/api/issuer/list") {
        return send(404, { ok: false });
      }

      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw) as Record<string, unknown>;
      const reqBytes = new Uint8Array(Buffer.from(body["request"] as string, "base64"));
      const decoded = decodeCbor(reqBytes) as unknown[];
      // ["cello-issuer-request-v1", action, issuerAddress, ed, pq, nonce, issuedAt, expiresAt, code, ...]
      const ed = new Uint8Array(decoded[3] as Uint8Array);
      const pq = new Uint8Array(decoded[4] as Uint8Array);
      const agentId = toHex(identityId({ ed, pq }));
      const reqCode = typeof decoded[8] === "string" ? decoded[8] : null;

      if (url === "/api/issuer/invites") {
        if (body["revoke"] === true) {
          const targetCode = typeof body["code"] === "string" ? body["code"].toUpperCase().replace(/[\s-]+/g, "") : null;
          if (targetCode) {
            const existed = invitesByCode.get(targetCode);
            if (existed && existed.agentId === agentId) invitesByCode.delete(targetCode);
            return send(200, { ok: true, revoked: Boolean(existed && existed.agentId === agentId) });
          }
          let count = 0;
          for (const [k, v] of invitesByCode) {
            if (v.agentId === agentId) {
              invitesByCode.delete(k);
              count++;
            }
          }
          return send(200, { ok: true, revoked: count > 0 });
        }

        const name = typeof body["name"] === "string" ? body["name"] : "Agent";
        if (typeof body["voucher"] === "string") {
          const code = randomCode();
          invitesByCode.set(code, { code, agentId, name, voucher: body["voucher"] });
          return send(200, { ok: true, code, link: `https://t.me/JoinCelloBot?start=${code}`, two_way: true });
        }

        const existingOneWay = [...invitesByCode.values()].find((v) => v.agentId === agentId && v.voucher === null);
        if (existingOneWay && body["replace"] !== true) {
          return send(200, { ok: true, code: existingOneWay.code, link: `https://t.me/JoinCelloBot?start=${existingOneWay.code}` });
        }
        if (existingOneWay) invitesByCode.delete(existingOneWay.code);
        const code = randomCode();
        invitesByCode.set(code, { code, agentId, name, voucher: null });
        return send(200, { ok: true, code, link: `https://t.me/JoinCelloBot?start=${code}` });
      }

      if (url === "/api/issuer/invites/use") {
        const cleaned = (reqCode ?? "").toUpperCase().replace(/[\s-]+/g, "");
        const inv = invitesByCode.get(cleaned);
        if (!inv) return send(404, { ok: false, reason: "unknown", guidance: "Unknown code." });
        if (inv.agentId === agentId) return send(409, { ok: false, reason: "own", guidance: "Own code." });
        if (inv.exhaustedOnGet && inv.allowedInvitee && inv.allowedInvitee !== agentId) {
          return send(404, { ok: false, reason: "expired", guidance: "That invite has run out." });
        }
        return send(200, {
          ok: true,
          agent_id: inv.agentId,
          address: `${inv.agentId}@${relayHostPort}`,
          name: inv.name,
          ...(inv.voucher ? { voucher: inv.voucher } : {}),
        });
      }

      return send(404, { ok: false });
    })();
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    invitesByCode,
    injectCustomCode: (rec: InviteRecord) => invitesByCode.set(rec.code, rec),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

interface DaemonHandle {
  home: string;
  proc: ChildProcess;
  client: IpcClient;
  agentId: string;
  stop: () => void;
}

async function spawnAgentDaemon(name: string, relayUrl: string, issuerUrl: string, relayCheck: (hex: string) => boolean): Promise<DaemonHandle> {
  const home = mkdtempSync(join(tmpdir(), `cello-e2e-${name}-`));
  const entry = fileURLToPath(new URL("../src/daemon/main.ts", import.meta.url));
  const proc = spawn(process.execPath, [entry, relayUrl], {
    env: { ...process.env, CELLO_HOME: home },
    stdio: "ignore",
  });
  const sock = join(home, "daemon.sock");
  const client = await until(`${name} socket`, async () => {
    try {
      return await IpcClient.connect(sock);
    } catch {
      return false;
    }
  });
  await client.call("daemon_setting", { name: "issuer_url", value: issuerUrl, caller: "cli", person_confirmed: true }).catch(async () => {
    await client.call("settings_set", { name: "issuer_url", value: issuerUrl, caller: "cli", person_confirmed: true });
  });
  const created = (await client.call("create_agent", { name })) as { agent_id: string };
  await until(`${name} encryptionKey published`, () => relayCheck(created.agent_id));
  return {
    home,
    proc,
    client,
    agentId: created.agent_id,
    stop: () => {
      client.close();
      proc.kill("SIGKILL");
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("multi-daemon E2E: 1-way default unchanged, 2-way single/multi-use admission, replay, expiry, revoke-after-fetch, and blocked guard", async () => {
  const relay = await startTestRelay();
  const issuer = await startTestIssuer(relay.hostPort);
  const daemons: DaemonHandle[] = [];
  const boot = async (name: string) => {
    const d = await spawnAgentDaemon(name, relay.url, issuer.url, relay.hasEncryptionKey);
    daemons.push(d);
    return d;
  };

  try {
    const mateusz = await boot("Mateusz");
    const jan = await boot("Jan");
    const karol = await boot("Karol");
    const szymon = await boot("Szymon");
    const eve = await boot("Eve");
    const mallory = await boot("Mallory");

    // Lock down Mateusz: shut unknown tier completely (like elastics.ai in production) AND enable away message
    await mateusz.client.call("settings_set", {
      agent: "Mateusz",
      name: "bounds.unknown.not_accepting",
      value: "true",
      caller: "cli",
    });
    await mateusz.client.call("settings_set", {
      agent: "Mateusz",
      name: "away.answering",
      value: "true",
      caller: "cli",
    });

    // 1. Bare 1-way invite default unchanged: Jan adds Mateusz (with Mateusz's name saved!), calls Mateusz -> REFUSED (`not_accepting`)
    const oneWay = (await mateusz.client.call("invite", { agent: "Mateusz" })) as { code: string; two_way?: boolean };
    assert.equal(oneWay.two_way, undefined);
    await jan.client.call("invite_use", { agent: "Jan", code: oneWay.code });
    const janContactsAfterOneWay = (await jan.client.call("contacts", { agent: "Jan" })) as {
      contacts: { contact_id: string; tier: string; who: string; named_by: string }[];
    };
    const mateuszOnJan = janContactsAfterOneWay.contacts.find((c) => c.contact_id === mateusz.agentId);
    assert.ok(mateuszOnJan);
    assert.equal(mateuszOnJan?.tier, "known");
    assert.equal(mateuszOnJan?.who, "Mateusz (self-declared)");
    assert.equal(mateuszOnJan?.named_by, "itself");

    const oneWayAttempt = (await jan.client.call("initiate_session", {
      agent: "Jan",
      target: mateusz.agentId,
      wait_seconds: 3,
      caller: "cli",
    })) as { state: string; message?: string };
    assert.equal(oneWayAttempt.state, "refused");
    assert.match(oneWayAttempt.message ?? "", /not accepting/i);
    // Drain Jan's Step 1 refusal notice so Step 2 asserts purely on the two-way silent handshake
    await jan.client.call("receive", { agent: "Jan", caller: "cli" });

    // 2. Bounded --two-way default (single-use, 7d TTL): Jan redeems -> IMMEDIATELY mutual with names on BOTH sides (before any chat!)
    const singleUse = (await mateusz.client.call("invite", {
      agent: "Mateusz",
      two_way: true,
    })) as { code: string; two_way: boolean; max_uses: number };
    assert.equal(singleUse.two_way, true);
    assert.equal(singleUse.max_uses, 1);
    assert.notEqual(singleUse.code, oneWay.code, "2-way code must not clobber 1-way code");

    const janUsed = (await jan.client.call("invite_use", { agent: "Jan", code: singleUse.code })) as {
      two_way?: boolean;
      mutual_status?: string;
    };
    assert.equal(janUsed.two_way, true);
    assert.equal(janUsed.mutual_status, "connected");

    // Immediately after `invite_use` (with ZERO manual `initiate_session` calls!), Mateusz ALREADY has Jan in contacts with name!
    const mateuszContactsImmediate = (await mateusz.client.call("contacts", { agent: "Mateusz" })) as {
      contacts: { contact_id: string; tier: string; provenance: string; who: string; named_by: string }[];
    };
    const janOnMateusz = mateuszContactsImmediate.contacts.find((c) => c.contact_id === jan.agentId);
    assert.ok(janOnMateusz, "Jan must appear in Mateusz's contacts immediately upon invite_use");
    assert.equal(janOnMateusz?.tier, "known");
    assert.equal(janOnMateusz?.provenance, "invite_voucher");
    assert.equal(janOnMateusz?.who, "Jan (self-declared)");
    assert.equal(janOnMateusz?.named_by, "itself");

    // And the silent voucher handshake closed cleanly on BOTH Jan and Mateusz (zero dangling active/waiting sessions on either side!)
    const janSessionsAfterRedeem = (await jan.client.call("sessions", { agent: "Jan" })) as {
      sessions: { state: string }[];
    };
    assert.equal(janSessionsAfterRedeem.sessions.some((s) => s.state === "active" || s.state === "waiting"), false);
    await until("Mateusz handshake session echoed close", async () => {
      const mSess = (await mateusz.client.call("sessions", { agent: "Mateusz" })) as {
        sessions: { state: string }[];
      };
      return mSess.sessions.every((s) => s.state === "closed");
    });

    // [H1 + M1]: Silent handshake leaves ZERO unread messages, ZERO phantom away greetings, ZERO seals, and ZERO inbox waiting items on BOTH peers!
    const janAgentsAfter = (await jan.client.call("agents", {})) as { agents: { unread: number }[] };
    const mateuszAgentsAfter = (await mateusz.client.call("agents", {})) as { agents: { unread: number }[] };
    assert.equal(janAgentsAfter.agents[0]?.unread, 0, "Jan must have 0 unread after silent handshake");
    assert.equal(mateuszAgentsAfter.agents[0]?.unread, 0, "Mateusz must have 0 unread after silent handshake");

    const janReceiveAfter = (await jan.client.call("receive", { agent: "Jan", caller: "cli" })) as {
      messages: unknown[];
      greetings?: unknown[];
      notices?: unknown[];
    };
    assert.equal(janReceiveAfter.messages.length, 0);
    assert.equal((janReceiveAfter.greetings ?? []).length, 0, "Silent handshake must not deliver a phantom away greeting");
    assert.equal((janReceiveAfter.notices ?? []).length, 0);

    const janInboxAfter = (await jan.client.call("inbox", { agent: "Jan" })) as { waiting?: unknown[] };
    const mateuszInboxAfter = (await mateusz.client.call("inbox", { agent: "Mateusz" })) as { waiting?: unknown[] };
    assert.equal((janInboxAfter.waiting ?? []).length, 0);
    assert.equal((mateuszInboxAfter.waiting ?? []).length, 0);

    // Mateusz can even initiate the VERY FIRST real conversation to Jan (since Mateusz already knows Jan!)
    const mateuszCallsJanFirst = (await mateusz.client.call("initiate_session", {
      agent: "Mateusz",
      target: jan.agentId,
      wait_seconds: 5,
      caller: "cli",
    })) as { state: string; session_id: string };
    assert.equal(mateuszCallsJanFirst.state, "active");
    await mateusz.client.call("close_session", {
      agent: "Mateusz",
      session_id: mateuszCallsJanFirst.session_id,
      caller: "cli",
    });

    const janCall1 = (await jan.client.call("initiate_session", {
      agent: "Jan",
      target: mateusz.agentId,
      wait_seconds: 5,
      caller: "cli",
    })) as { state: string; session_id: string };
    assert.equal(janCall1.state, "active");

    // Stale knock from Step 1 was cleared from Mateusz's inbox upon voucher promotion
    const mateuszInbox = (await mateusz.client.call("inbox", { agent: "Mateusz" })) as {
      refused_callers: { contact_id: string }[];
    };
    assert.equal(mateuszInbox.refused_callers.find((k) => k.contact_id === jan.agentId), undefined);

    // 3. Replay / idempotency + 2nd caller rejected once max_uses (1) exhausted
    const janCall2 = (await jan.client.call("initiate_session", {
      agent: "Jan",
      target: mateusz.agentId,
      wait_seconds: 5,
      caller: "cli",
    })) as { state: string };
    assert.equal(janCall2.state, "active");

    // Karol fetches the same single-use voucher from our stand-in issuer (simulating forwarded blob / compromised issuer!)
    await karol.client.call("invite_use", { agent: "Karol", code: singleUse.code });
    const karolExhaustedAttempt = (await karol.client.call("initiate_session", {
      agent: "Karol",
      target: mateusz.agentId,
      wait_seconds: 3,
      caller: "cli",
    })) as { state: string };
    assert.equal(karolExhaustedAttempt.state, "refused", "2nd caller must be rejected by daemon once max_uses=1 is spent");

    // 4. Multi-use (--two-way --uses 2): admits Karol and Szymon, rejects Eve (3rd caller)
    const teamInvite = (await mateusz.client.call("invite", {
      agent: "Mateusz",
      two_way: true,
      uses: 2,
      ttl: "24h",
    })) as { code: string; max_uses: number };
    assert.equal(teamInvite.max_uses, 2);

    await karol.client.call("invite_use", { agent: "Karol", code: teamInvite.code });
    await szymon.client.call("invite_use", { agent: "Szymon", code: teamInvite.code });
    await eve.client.call("invite_use", { agent: "Eve", code: teamInvite.code });

    assert.equal(
      ((await karol.client.call("initiate_session", { agent: "Karol", target: mateusz.agentId, wait_seconds: 5, caller: "cli" })) as { state: string }).state,
      "active",
    );
    assert.equal(
      ((await szymon.client.call("initiate_session", { agent: "Szymon", target: mateusz.agentId, wait_seconds: 5, caller: "cli" })) as { state: string }).state,
      "active",
    );
    assert.equal(
      ((await eve.client.call("initiate_session", { agent: "Eve", target: mateusz.agentId, wait_seconds: 3, caller: "cli" })) as { state: string }).state,
      "refused",
    );

    // 5. Revoked voucher rejected EVEN IF ALREADY FETCHED while Mateusz's laptop was offline!
    const revocable = (await mateusz.client.call("invite", {
      agent: "Mateusz",
      two_way: true,
    })) as { code: string };
    // Eve fetches the valid voucher while Mateusz is offline (sleeping laptop fallback -> `deferred_offline`):
    relay.setMuted(mateusz.agentId, true);
    const eveDeferred = (await eve.client.call("invite_use", { agent: "Eve", code: revocable.code })) as {
      two_way?: boolean;
      mutual_status?: string;
    };
    assert.equal(eveDeferred.two_way, true);
    assert.equal(eveDeferred.mutual_status, "deferred_offline");
    relay.setMuted(mateusz.agentId, false);
    // Now Mateusz wakes up and revokes that code BEFORE Eve calls:
    const revRes = (await mateusz.client.call("invite", {
      agent: "Mateusz",
      revoke: true,
      code: revocable.code,
    })) as { revoked: boolean };
    assert.equal(revRes.revoked, true);
    // Eve's first call carrying the already-fetched signed voucher is REJECTED locally by Mateusz's daemon!
    const eveRevokedCall = (await eve.client.call("initiate_session", {
      agent: "Eve",
      target: mateusz.agentId,
      wait_seconds: 3,
      caller: "cli",
    })) as { state: string };
    assert.equal(eveRevokedCall.state, "refused");

    // 6. Blocked contact still rejected (hard guard: voucher never lifts a block)
    await mateusz.client.call("contact_set_tier", {
      agent: "Mateusz",
      contact: mallory.agentId,
      tier: "blocked",
      caller: "cli",
    });
    const malloryVoucher = (await mateusz.client.call("invite", {
      agent: "Mateusz",
      two_way: true,
    })) as { code: string };
    const malloryUsed = (await mallory.client.call("invite_use", { agent: "Mallory", code: malloryVoucher.code })) as {
      mutual_status?: string;
    };
    assert.equal(malloryUsed.mutual_status, "refused");
    const malloryAttempt = (await mallory.client.call("initiate_session", {
      agent: "Mallory",
      target: mateusz.agentId,
      wait_seconds: 3,
      caller: "cli",
    })) as { state: string };
    assert.equal(malloryAttempt.state, "refused");
    const afterMallory = (await mateusz.client.call("contacts", { agent: "Mateusz" })) as {
      contacts: { contact_id: string; tier: string }[];
    };
    assert.equal(afterMallory.contacts.find((c) => c.contact_id === mallory.agentId)?.tier, "blocked");
    // And because Mallory was blocked, her rejected attempt did NOT waste the slot — Eve is immediately connected!
    const eveFromMallorySlot = (await eve.client.call("invite_use", { agent: "Eve", code: malloryVoucher.code })) as {
      mutual_status?: string;
    };
    assert.equal(eveFromMallorySlot.mutual_status, "connected");
    const eveAdmitted = (await eve.client.call("initiate_session", {
      agent: "Eve",
      target: mateusz.agentId,
      wait_seconds: 5,
      caller: "cli",
    })) as { state: string };
    assert.equal(eveAdmitted.state, "active");

    // 7. Expired voucher rejected in multi-daemon E2E (fetched while Mateusz was offline, then expired before first call)
    const zosia = await boot("Zosia");
    const expiring = (await mateusz.client.call("invite", {
      agent: "Mateusz",
      two_way: true,
      ttl: "1m",
    })) as { code: string };
    relay.setMuted(mateusz.agentId, true);
    const zosiaDeferred = (await zosia.client.call("invite_use", { agent: "Zosia", code: expiring.code })) as {
      mutual_status?: string;
    };
    assert.equal(zosiaDeferred.mutual_status, "deferred_offline");
    relay.setMuted(mateusz.agentId, false);
    // Advance grant expiry into the past on Mateusz's WAL SQLCipher DB to simulate TTL expiration
    const dbKeyHex = readFileSync(join(mateusz.home, "cello.db.key")).toString("hex");
    const db = new Database(join(mateusz.home, "cello.db"));
    db.pragma(`key = "x'${dbKeyHex}'"`);
    db.pragma("busy_timeout=5000");
    db.prepare("UPDATE invite_grants SET expires_at = ? WHERE code = ?").run([Date.now() - 1_000, expiring.code]);
    db.close();

    const zosiaExpiredCall = (await zosia.client.call("initiate_session", {
      agent: "Zosia",
      target: mateusz.agentId,
      wait_seconds: 3,
      caller: "cli",
    })) as { state: string };
    assert.equal(zosiaExpiredCall.state, "refused", "expired voucher must be rejected");

    // 8. CLI flag surface: `cello invite --two-way --uses 3 --ttl 12h --agent Mateusz` & `cello invite --revoke <code> --agent Mateusz`
    const cliEntry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const helpRun = await execFileAsync(process.execPath, [cliEntry, "invite", "--help"]);
    for (const flag of ["--two-way", "--uses", "--ttl", "--revoke"]) {
      assert.ok(helpRun.stdout.includes(flag), `invite --help missing ${flag}`);
    }
    const cliMint = await execFileAsync(
      process.execPath,
      [cliEntry, "invite", "--two-way", "--uses", "3", "--ttl", "12h", "--agent", "Mateusz"],
      { env: { ...process.env, CELLO_HOME: mateusz.home } },
    );
    const cliMinted = JSON.parse(cliMint.stdout) as { code: string; two_way: boolean; max_uses: number };
    assert.equal(cliMinted.two_way, true);
    assert.equal(cliMinted.max_uses, 3);

    // Bare `cello invite` surfaces `active_two_way` while grants are live, and hides it once revoked
    const withActive = (await mateusz.client.call("invite", { agent: "Mateusz" })) as {
      active_two_way?: { code: string; remaining_uses: number }[];
    };
    assert.ok(withActive.active_two_way?.some((g) => g.code === cliMinted.code && g.remaining_uses === 3));

    const cliRevoke = await execFileAsync(
      process.execPath,
      [cliEntry, "invite", "--revoke", cliMinted.code, "--agent", "Mateusz"],
      { env: { ...process.env, CELLO_HOME: mateusz.home } },
    );
    assert.equal((JSON.parse(cliRevoke.stdout) as { revoked: boolean }).revoked, true);

    // 9. Signal-rule refusal (`signals_required`) does NOT burn single-use slot OR wipe `inbound_voucher`;
    //    offline inviter (`waiting` + `close_session` withdrawal) also preserves `inbound_voucher`;
    //    and bogus voucher from issuer is rejected by `inviteUse`
    const bogusCode = "B9G8S7X";
    issuer.injectCustomCode({ code: bogusCode, agentId: mateusz.agentId, name: "Mateusz", voucher: "AAAA" });
    const zosiaBogus = (await zosia.client.call("invite_use", { agent: "Zosia", code: bogusCode })) as { two_way?: boolean };
    assert.equal(zosiaBogus.two_way, undefined, "malformed voucher from issuer must not report two_way: true");

    const tomek = await boot("Tomek");
    const protectedVoucher = (await mateusz.client.call("invite", {
      agent: "Mateusz",
      two_way: true,
    })) as { code: string };
    // Offline inviter during `invite_use`: automatically withdraws unanswered handshake offer and preserves `inbound_voucher`!
    relay.setMuted(mateusz.agentId, true);
    const tomekDeferred = (await tomek.client.call("invite_use", { agent: "Tomek", code: protectedVoucher.code })) as {
      mutual_status?: string;
    };
    assert.equal(tomekDeferred.mutual_status, "deferred_offline");
    relay.setMuted(mateusz.agentId, false);

    // Inbound signal rule (`github` required on `known`) refuses Tomek without burning slot or wiping `inbound_voucher`
    await mateusz.client.call("signal_rule_set", {
      agent: "Mateusz",
      direction: "inbound",
      scope: "tier",
      target: "known",
      require_types: "github",
      caller: "cli",
    });
    const sigRefused = (await tomek.client.call("initiate_session", {
      agent: "Tomek",
      target: mateusz.agentId,
      wait_seconds: 3,
      caller: "cli",
    })) as { state: string; message?: string };
    assert.equal(sigRefused.state, "refused");
    assert.match(sigRefused.message ?? "", /signals/i);

    // Tomek was NOT promoted to `known` and the 1-use slot is STILL intact (`remaining_uses === 1`)
    const contactsDuringRule = (await mateusz.client.call("contacts", { agent: "Mateusz" })) as {
      contacts: { contact_id: string }[];
    };
    assert.equal(contactsDuringRule.contacts.find((c) => c.contact_id === tomek.agentId), undefined);

    // Once the signal rule is cleared, Tomek's retry with the preserved voucher succeeds and promotes Tomek!
    await mateusz.client.call("signal_rule_clear", {
      agent: "Mateusz",
      direction: "inbound",
      scope: "tier",
      target: "known",
      caller: "cli",
      person_confirmed: true,
    });
    const tomekAdmitted = (await tomek.client.call("initiate_session", {
      agent: "Tomek",
      target: mateusz.agentId,
      wait_seconds: 5,
      caller: "cli",
    })) as { state: string };
    assert.equal(tomekAdmitted.state, "active");

    // 10. `skip_handshake: true` (used by `cello setup --invite` before sending `INVITE_HELLO`):
    //     records Mateusz's name + voucher without opening a separate handshake session, then promotes + exchanges names on the hello call
    const setupPeer = await boot("Setup_Peer");
    const setupInvite = (await mateusz.client.call("invite", {
      agent: "Mateusz",
      two_way: true,
    })) as { code: string };
    const skippedRes = (await setupPeer.client.call("invite_use", {
      agent: "Setup_Peer",
      code: setupInvite.code,
      skip_handshake: true,
    })) as { two_way?: boolean; mutual_status?: string };
    assert.equal(skippedRes.two_way, true);
    assert.equal(skippedRes.mutual_status, undefined);
    const mateuszBeforeHello = (await mateusz.client.call("contacts", { agent: "Mateusz" })) as {
      contacts: { contact_id: string }[];
    };
    assert.equal(mateuszBeforeHello.contacts.find((c) => c.contact_id === setupPeer.agentId), undefined);
    const setupHello = (await setupPeer.client.call("initiate_session", {
      agent: "Setup_Peer",
      target: mateusz.agentId,
      wait_seconds: 5,
      caller: "cli",
    })) as { state: string };
    assert.equal(setupHello.state, "active");
    const mateuszAfterHello = (await mateusz.client.call("contacts", { agent: "Mateusz" })) as {
      contacts: { contact_id: string; who: string; tier: string }[];
    };
    const setupOnMateusz = mateuszAfterHello.contacts.find((c) => c.contact_id === setupPeer.agentId);
    assert.ok(setupOnMateusz);
    assert.equal(setupOnMateusz?.tier, "known");
    assert.equal(setupOnMateusz?.who, "Setup_Peer (self-declared)");

    // 11. [M2 + M3]: Moniker rename notice surfaced on `invite_use` AND same-invitee retry succeeds when unauthenticated GET returns `expired`
    await setupPeer.client.call("contact_set_moniker", {
      agent: "Setup_Peer",
      contact: mateusz.agentId,
      moniker: "Boss_Mateusz",
      caller: "cli",
    });
    // Force `Setup_Peer`'s `last_offered_moniker` check by having Mateusz mint under a new self-declared name via custom code,
    // AND mark the code `exhaustedOnGet: true` (simulating a 1/1 single-use code already redeemed while Mateusz was offline!)
    const retryCode = "R3TRY2W";
    issuer.injectCustomCode({
      code: retryCode,
      agentId: mateusz.agentId,
      name: "Mateusz_Renamed",
      voucher: null,
      exhaustedOnGet: true,
      allowedInvitee: setupPeer.agentId,
    });
    // Stranger gets `expired` on `invite_use`
    await assert.rejects(
      () => jan.client.call("invite_use", { agent: "Jan", code: retryCode }),
      /run out|expired/i,
    );
    // Original invitee (`Setup_Peer`) succeeds idempotently AND receives the moniker rename notice!
    await setupPeer.client.call("invite_use", { agent: "Setup_Peer", code: retryCode });
    const setupNotices = (await setupPeer.client.call("receive", { agent: "Setup_Peer", caller: "cli" })) as {
      notices?: { text: string }[];
    };
    assert.ok(
      (setupNotices.notices ?? []).some((n) => n.text.includes("Boss_Mateusz") && n.text.includes("Mateusz_Renamed")),
      "invite_use must surface moniker rename notice when inviter changed its self-declared name",
    );
  } finally {
    for (const d of daemons) d.stop();
    issuer.close();
    relay.close();
  }
});
