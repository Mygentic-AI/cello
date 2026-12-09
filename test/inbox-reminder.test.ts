// Unread inbox reminder on initiate-session and close-session:
// silent when unread === 0; tailored to MCP vs CLI caller surface when unread > 0 across other conversations.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { openSessionContent, sealSessionContent } from "../src/protocol/aead.ts";
import { ZERO_HASH, toHex } from "../src/protocol/encode.ts";
import { type Signer, generateIdentitySeeds, signerFromSeeds } from "../src/protocol/identity.ts";
import { deriveSessionSecrets, generateSessionEphemeral } from "../src/protocol/key-agreement.ts";
import { EMPTY_ROOT, RunningMerkle } from "../src/protocol/merkle.ts";
import { mlKemDecapsulate, mlKemEncapsulate } from "../src/protocol/ml-kem.ts";
import { deriveSessionSalt, generateSaltContribution, saltedContentHash } from "../src/protocol/salt.ts";
import { EntryKind, EntryMode, type EntryFields, ackBytes, assignmentBytes, bodyBytes, ciphertextHash, confirmBytes, entryBytes, entryHash, offerBytes, refuseBytes, serverAuthBytes, structureHash } from "../src/protocol/structures.ts";
import { PROTOCOL_VERSION, type WireSigned, fromB64, identityCodec, signatureCodec, signedAccept, signedAck, signedAssignment, signedConfirm, signedEntry, signedOffer, signedRefuse, toB64 } from "../src/protocol/wire.ts";
import { inboxReminder, isMcpCaller } from "../src/daemon/inbox-reminder.ts";
import { IpcClient } from "../src/ipc/client.ts";
import { toolParams } from "../src/mcp-tools.ts";

test("inboxReminder emits nothing when unread === 0 and tailors wording to MCP vs CLI when unread > 0", () => {
  assert.equal(inboxReminder({ messages: 0, conversations: 0 }, { caller: "mcp:1" }), undefined);
  assert.equal(inboxReminder({ messages: 0, conversations: 0 }, { caller: "cli" }), undefined);

  assert.equal(isMcpCaller({ caller: "mcp:abc" }), true);
  assert.equal(isMcpCaller(toolParams({}, "hermes")), true);
  assert.equal(isMcpCaller({ caller: "cli" }), false);
  assert.equal(isMcpCaller({ caller: "shell-1" }), false);

  const mcpSingle = inboxReminder({ messages: 1, conversations: 1 }, toolParams({}, "hermes"));
  assert.deepEqual(mcpSingle, {
    inbox_unread: { messages: 1, conversations: 1 },
    inbox_reminder: "Your inbox has 1 unread message waiting across 1 conversation. Call cello_inbox to check it.",
  });

  const cliSingle = inboxReminder({ messages: 1, conversations: 1 }, { caller: "cli" });
  assert.deepEqual(cliSingle, {
    inbox_unread: { messages: 1, conversations: 1 },
    inbox_reminder: "Your inbox has 1 unread message waiting across 1 conversation. Run `cello inbox` to check it.",
  });

  const cliPlural = inboxReminder({ messages: 3, conversations: 2 }, { caller: "cli" });
  assert.deepEqual(cliPlural, {
    inbox_unread: { messages: 3, conversations: 2 },
    inbox_reminder: "Your inbox has 3 unread messages waiting across 2 conversations. Run `cello inbox` to check them.",
  });
});

async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => new Uint8Array([...a, ...b]);

test("daemon attaches inbox reminder to initiate-session and close-session only when other conversations have unread messages", async () => {
  const server = await signerFromSeeds(generateIdentitySeeds());
  const peerA = await signerFromSeeds(generateIdentitySeeds());
  const peerB = await signerFromSeeds(generateIdentitySeeds());
  const serverNonce = new Uint8Array(randomBytes(32));

  let socket!: WebSocket;
  let targetAgentHex = "";
  let targetIdentity: Record<string, string | number> = {};
  let accepted: ((wire: WireSigned) => void) | undefined;

  interface SessionState {
    id: Uint8Array;
    tree: RunningMerkle;
    roots: Uint8Array[];
    items: { entry: WireSigned; ack: WireSigned; ciphertext: string | null }[];
    key: Uint8Array;
    salt: Uint8Array;
    peerHead: { seq: number; hash: Uint8Array };
  }
  const sessions = new Map<string, SessionState>();
  let time = 1_000_000;
  let withdrawShouldFail = false;
  let refuseNextOffer = false;

  const wss = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => wss.once("listening", resolve));
  wss.on("connection", (ws) => {
    ws.on("message", (raw: Buffer) => {
      void (async () => {
        const frame = JSON.parse(raw.toString()) as { id: number; method: string; params: Record<string, unknown> };
        const p = frame.params;
        const answer = (result: unknown): void => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, id: frame.id, ok: true, result }));
        switch (frame.method) {
          case "hello": {
            const signature = await server.sign("cello-server-auth", serverAuthBytes({ serverId: server.id, clientNonce: fromB64(p["clientNonce"], "n"), serverNonce }));
            return answer({ server: identityCodec.encode(server.publicIdentity), serverNonce: toB64(serverNonce), signature: signatureCodec.encode(signature) });
          }
          case "register": targetIdentity = p["identity"] as Record<string, string | number>; return answer({ agentId: "" });
          case "auth":
            if (p["long"] !== true) socket = ws;
            targetAgentHex = toHex(fromB64(p["agentId"], "agentId"));
            return answer({ ok: true, standing: { status: "active", reason: "none", record: null } });
          case "lookup": return answer({ identity: identityCodec.encode(peerB.publicIdentity), encryptionKey: null });
          case "session.list": return answer({ sessions: [] });
          case "session.offer": {
            answer({ ok: true });
            if (refuseNextOffer) {
              refuseNextOffer = false;
              const offerWire = p["offer"] as WireSigned;
              const decodedOffer = signedOffer.decode(offerWire);
              const encap = await mlKemEncapsulate(decodedOffer.fields.mlKemPublic);
              const rKey = new Uint8Array(createHash("sha256").update("cello-session-refusal").update(encap.sharedSecret).digest());
              const sealedReason = sealSessionContent(rKey, new TextEncoder().encode(JSON.stringify({ code: "busy" })));
              const refuseFields = { offerHash: structureHash(decodedOffer.bytes), mlKemCiphertext: encap.ciphertext, sealedReason };
              const refusal = signedRefuse.encode({ fields: refuseFields, signature: await peerB.sign("cello-session-refuse", refuseBytes(refuseFields)) });
              socket.send(JSON.stringify({
                v: PROTOCOL_VERSION,
                push: "session",
                agent: targetAgentHex,
                data: {
                  offer: offerWire,
                  accept: null,
                  confirm: null,
                  assignment: null,
                  refusal,
                  greeting: null,
                  callerIdentity: targetIdentity,
                  calleeIdentity: identityCodec.encode(peerB.publicIdentity),
                  state: "refused",
                  tip: 0,
                  stopped: false,
                },
              }));
            }
            return;
          }
          case "session.withdraw": return answer({ withdrawn: !withdrawShouldFail });
          case "session.accept": {
            accepted?.(p["accept"] as WireSigned);
            return answer({ ok: true });
          }
          case "entry.fetch": {
            const sid = toHex(fromB64(p["sessionId"], "sessionId"));
            const st = sessions.get(sid);
            return answer({ items: st ? st.items.slice(p["after"] as number) : [], tip: st?.items.length ?? 0, longNext: false });
          }
          case "entry.append": {
            const entry = p["entry"] as WireSigned;
            const decoded = signedEntry.decode(entry);
            const sid = toHex(decoded.fields.sessionId);
            const st = sessions.get(sid);
            if (!st) return answer({});
            const hash = structureHash(decoded.bytes);
            const root = st.tree.append(hash);
            st.roots.push(root);
            const ackFields = { serverId: server.id, sessionId: decoded.fields.sessionId, position: st.items.length + 1, entryHash: hash, root, time: ++time };
            const ack = signedAck.encode({ fields: ackFields, signature: await server.sign("cello-ack", ackBytes(ackFields)) });
            st.items.push({ entry, ack, ciphertext: null });
            return answer({ ack });
          }
          default: return answer({});
        }
      })();
    });
  });

  const wsPort = (wss.address() as { port: number }).port;
  const home = mkdtempSync(join(tmpdir(), "cello-inbox-reminder-"));
  const daemon: ChildProcess = spawn(process.execPath, [fileURLToPath(new URL("../src/daemon/main.ts", import.meta.url)), `ws://127.0.0.1:${wsPort}/`], {
    env: { ...process.env, CELLO_HOME: home },
    stdio: "ignore",
  });
  let client: IpcClient | undefined;
  try {
    client = await until("daemon socket", async () => {
      try { return await IpcClient.connect(join(home, "daemon.sock")); } catch { return false; }
    });
    await client.call("create_agent", { name: "Target" });
    await until("agent auth", () => targetAgentHex);
    await client.call("settings_set", { agent: targetAgentHex, name: "away.answering", value: "false", caller: "cli" });

    const openInboundSession = async (caller: Signer): Promise<SessionState> => {
      const sid = new Uint8Array(randomBytes(16));
      const sidHex = toHex(sid);
      const eph = await generateSessionEphemeral();
      const targetId = new Uint8Array(Buffer.from(targetAgentHex, "hex"));
      const offerFields = { serverId: server.id, sessionId: sid, callerId: caller.id, calleeId: targetId, x25519Public: eph.publicKey, mlKemPublic: eph.mlKemPublic, expiresAt: Date.now() + 600_000, signalsCiphertext: new Uint8Array(0), sealedSignals: new Uint8Array(0) };
      const offer = signedOffer.encode({ fields: offerFields, signature: await caller.sign("cello-session-offer", offerBytes(offerFields)) });
      const wire = { offer, accept: null as WireSigned | null, confirm: null as WireSigned | null, assignment: null as WireSigned | null, refusal: null, greeting: null, callerIdentity: identityCodec.encode(caller.publicIdentity), calleeIdentity: targetIdentity, state: "offered", tip: 0, stopped: false };
      const acceptWire = await new Promise<WireSigned>((resolve) => {
        accepted = resolve;
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, push: "session", agent: targetAgentHex, data: wire }));
      });
      const accept = signedAccept.decode(acceptWire).fields;
      const shared = await mlKemDecapsulate(eph.mlKemSeed, accept.mlKemCiphertext);
      const key = deriveSessionSecrets({ ownEphemeralSecret: eph.secretKey, peerEphemeralPublic: accept.x25519Public, sessionId: sid, extraSharedSecret: shared, pqTranscript: concat(accept.mlKemCiphertext, eph.mlKemPublic) }).contentKey;
      const ownSalt = generateSaltContribution();
      const salt = deriveSessionSalt(ownSalt, openSessionContent(key, accept.sealedSalt) as Uint8Array);
      const confirmFields = { acceptHash: structureHash(signedAccept.decode(acceptWire).bytes), sealedSalt: sealSessionContent(key, ownSalt), sealedName: sealSessionContent(key, new TextEncoder().encode("PeerA")) };
      const confirmBytesNow = confirmBytes(confirmFields);
      const confirm = signedConfirm.encode({ fields: confirmFields, signature: await caller.sign("cello-session-confirm", confirmBytesNow) });
      const assignFields = { serverId: server.id, sessionId: sid, callerId: caller.id, calleeId: targetId, confirmHash: structureHash(confirmBytesNow), time };
      const assignment = signedAssignment.encode({ fields: assignFields, signature: await server.sign("cello-session-assignment", assignmentBytes(assignFields)) });
      const st: SessionState = { id: sid, tree: new RunningMerkle(), roots: [EMPTY_ROOT], items: [], key, salt, peerHead: { seq: 0, hash: ZERO_HASH } };
      sessions.set(sidHex, st);
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, push: "session", agent: targetAgentHex, data: { ...wire, accept: acceptWire, confirm, assignment, state: "active" } }));
      await until("session active", async () => {
        const list = await client!.call("sessions", { agent: targetAgentHex }) as { sessions: { session_id: string; state: string }[] };
        return list.sessions.find((s) => s.session_id === sidHex)?.state === "active";
      });
      return st;
    };

    const deliverInboundMessage = async (st: SessionState, caller: Signer, text: string): Promise<void> => {
      const body = bodyBytes({ n: new Uint8Array(randomBytes(16)), text, signal: "over", est_minutes: null });
      const position = st.items.length;
      const ct = sealSessionContent(st.key, body);
      const fields: EntryFields = {
        serverId: server.id,
        sessionId: st.id,
        authorId: caller.id,
        authorSeq: st.peerHead.seq + 1,
        prevOwnHash: st.peerHead.hash,
        readPosition: position,
        readRoot: st.roots[position] as Uint8Array,
        kind: EntryKind.message,
        mode: EntryMode.notice,
        contentHash: saltedContentHash(st.salt, body),
        ciphertextHash: ciphertextHash(ct),
        notAfter: 2_000_000_000_000,
      };
      const entry = signedEntry.encode({ fields, signature: await caller.sign("cello-entry", entryBytes(fields)) });
      const hash = structureHash(signedEntry.decode(entry).bytes);
      const root = st.tree.append(hash);
      st.roots.push(root);
      st.peerHead = { seq: fields.authorSeq, hash: entryHash(fields) };
      const ackFields = { serverId: server.id, sessionId: st.id, position: position + 1, entryHash: hash, root, time: ++time };
      const ack = signedAck.encode({ fields: ackFields, signature: await server.sign("cello-ack", ackBytes(ackFields)) });
      const item = { entry, ack, ciphertext: toB64(ct) };
      st.items.push(item);
      socket.send(JSON.stringify({ v: PROTOCOL_VERSION, push: "entry", agent: targetAgentHex, data: item }));
      await until("message stored", async () => {
        const inbox = await client!.call("inbox", { agent: targetAgentHex }) as { waiting: { session_id: string; unread: number }[] };
        return (inbox.waiting.find((w) => w.session_id === toHex(st.id))?.unread ?? 0) >= position + 1;
      });
    };

    // 1. With 0 unread messages: initiate-session and close-session emit NO reminder.
    const initZeroMcp = await client.call("initiate_session", toolParams({ agent: targetAgentHex, target: toHex(peerB.id), wait_seconds: 0.05 }, "mcp:test-1")) as Record<string, unknown>;
    assert.equal(initZeroMcp["inbox_unread"], undefined);
    assert.equal(initZeroMcp["inbox_reminder"], undefined);

    const closeZeroMcp = await client.call("close_session", toolParams({ agent: targetAgentHex, session_id: initZeroMcp["session_id"] as string }, "mcp:test-1")) as Record<string, unknown>;
    assert.equal(closeZeroMcp["closed"], true);
    assert.equal(closeZeroMcp["inbox_unread"], undefined);
    assert.equal(closeZeroMcp["inbox_reminder"], undefined);

    // 2. Deliver 2 unread messages on session A.
    const sessionA = await openInboundSession(peerA);
    await deliverInboundMessage(sessionA, peerA, "First waiting message");
    await deliverInboundMessage(sessionA, peerA, "Second waiting message");

    // 3. initiate-session as MCP caller gets structured inbox_unread + cello_inbox reminder.
    const initUnreadMcp = await client.call("initiate_session", toolParams({ agent: targetAgentHex, target: toHex(peerB.id), wait_seconds: 0.05, force: true }, "mcp:test-1")) as { session_id: string; inbox_unread?: { messages: number; conversations: number }; inbox_reminder?: string };
    assert.deepEqual(initUnreadMcp.inbox_unread, { messages: 2, conversations: 1 });
    assert.match(initUnreadMcp.inbox_reminder ?? "", /2 unread messages waiting across 1 conversation\. Call cello_inbox to check them\./);

    // 4. initiate-session as CLI caller gets structured inbox_unread + `cello inbox` reminder.
    const initUnreadCli = await client.call("initiate_session", { agent: targetAgentHex, target: toHex(peerB.id), wait_seconds: 0.05, caller: "cli", force: true }) as { session_id: string; inbox_unread?: { messages: number; conversations: number }; inbox_reminder?: string };
    assert.deepEqual(initUnreadCli.inbox_unread, { messages: 2, conversations: 1 });
    assert.match(initUnreadCli.inbox_reminder ?? "", /2 unread messages waiting across 1 conversation\. Run `cello inbox` to check them\./);

    // 5. close-session on session B (MCP) and session C (CLI) report the 2 unread messages waiting in session A.
    const closeUnreadMcp = await client.call("close_session", toolParams({ agent: targetAgentHex, session_id: initUnreadMcp.session_id, force: true }, "mcp:test-1")) as { closed: boolean; inbox_unread?: { messages: number; conversations: number }; inbox_reminder?: string };
    assert.equal(closeUnreadMcp.closed, true);
    assert.deepEqual(closeUnreadMcp.inbox_unread, { messages: 2, conversations: 1 });
    assert.match(closeUnreadMcp.inbox_reminder ?? "", /Call cello_inbox to check them\./);

    const closeUnreadCli = await client.call("close_session", { agent: targetAgentHex, session_id: initUnreadCli.session_id, caller: "cli", force: true }) as { closed: boolean; inbox_unread?: { messages: number; conversations: number }; inbox_reminder?: string };
    assert.equal(closeUnreadCli.closed, true);
    assert.deepEqual(closeUnreadCli.inbox_unread, { messages: 2, conversations: 1 });
    assert.match(closeUnreadCli.inbox_reminder ?? "", /Run `cello inbox` to check them\./);

    // 5b. When initiate-session is refused, no inbox reminder is attached even though session A has unread messages.
    refuseNextOffer = true;
    const initRefused = await client.call("initiate_session", toolParams({ agent: targetAgentHex, target: toHex(peerB.id), wait_seconds: 2, force: true }, "mcp:test-1")) as Record<string, unknown>;
    assert.equal(initRefused["state"], "refused");
    assert.equal(initRefused["inbox_unread"], undefined);
    assert.equal(initRefused["inbox_reminder"], undefined);

    // 5c. When close-session returns closed: false (not withdrawn), no inbox reminder is attached even though session A has unread messages.
    const initForFailedClose = await client.call("initiate_session", toolParams({ agent: targetAgentHex, target: toHex(peerB.id), wait_seconds: 0.05, force: true }, "mcp:test-1")) as { session_id: string };
    withdrawShouldFail = true;
    const closeNotClosed = await client.call("close_session", toolParams({ agent: targetAgentHex, session_id: initForFailedClose.session_id, force: true }, "mcp:test-1")) as Record<string, unknown>;
    withdrawShouldFail = false;
    assert.equal(closeNotClosed["closed"], false);
    assert.equal(closeNotClosed["inbox_unread"], undefined);
    assert.equal(closeNotClosed["inbox_reminder"], undefined);

    // 6. Closing session A itself (the only session with unread) reports NO other-conversation inbox reminder.
    const closeSessionA = await client.call("close_session", toolParams({ agent: targetAgentHex, session_id: toHex(sessionA.id), force: true }, "mcp:test-1")) as Record<string, unknown>;
    assert.equal(closeSessionA["closed"], true);
    assert.equal(closeSessionA["inbox_unread"], undefined);
    assert.equal(closeSessionA["inbox_reminder"], undefined);
  } finally {
    client?.close();
    daemon.kill("SIGKILL");
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
});
