// 2-step outgoing endorsements: propose -> pending -> approve / decline.
// Propose never signs or contacts the issuer; MCP callers can propose and list pending,
// but cannot approve or decline.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { decodeCbor } from "../src/protocol/cbor.ts";
import { toHex } from "../src/protocol/encode.ts";
import { generateIdentitySeeds, signerFromSeeds } from "../src/protocol/identity.ts";
import { RootKeysNotConfigured } from "../src/protocol/issuer-list.ts";
import { serverAuthBytes } from "../src/protocol/structures.ts";
import { PROTOCOL_VERSION, fromB64, identityCodec, signatureCodec, toB64 } from "../src/protocol/wire.ts";
import { LocalError } from "../src/daemon/errors.ts";
import { changeSetting } from "../src/daemon/settings.ts";
import { ENDORSEMENT_DRAFT_TTL_MS, MAX_PENDING_ENDORSEMENT_DRAFTS, SignalStore, ensureSignalSchema } from "../src/daemon/signal-store.ts";
import { Store } from "../src/daemon/store.ts";
import { Wallet, type WalletHooks } from "../src/daemon/wallet.ts";
import { DaemonRefused, IpcClient } from "../src/ipc/client.ts";
import { OPERATIONS, hasTool, onHelpPage } from "../src/ipc/operations.ts";
import { TOOL_OPERATIONS, inputSchema, toolParams } from "../src/mcp-tools.ts";
import { formatConfirmPreview } from "../src/terminal-preview.ts";

const fill = (byte: number, length = 32): Uint8Array => new Uint8Array(length).fill(byte);
const annSeeds = { ed: fill(21), pq: fill(22) };
const ann = await signerFromSeeds(annSeeds);
const bob = await signerFromSeeds(generateIdentitySeeds());
const carol = await signerFromSeeds(generateIdentitySeeds());
const annHex = toHex(ann.id);
const bobHex = toHex(bob.id);
const carolHex = toHex(carol.id);

const targetOf = (body: Record<string, unknown>): unknown => (decodeCbor(new Uint8Array(Buffer.from(body["request"] as string, "base64"))) as unknown[])[9];
const statementOf = (body: Record<string, unknown>): unknown => (decodeCbor(new Uint8Array(Buffer.from(body["request"] as string, "base64"))) as unknown[])[8];

interface MockIssuer {
  url: string;
  asked: { route: string; body: Record<string, unknown> }[];
  down: boolean;
  answer: Record<string, unknown>;
  server: Server;
}

async function mockIssuer(): Promise<MockIssuer> {
  const state = { asked: [] as MockIssuer["asked"], down: false, answer: {} as Record<string, unknown> };
  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      const route = (req.url ?? "").replace("/api/issuer/", "");
      if (route === "list") { res.writeHead(404).end(); return; }
      if (state.down) { res.writeHead(502).end("down"); return; }
      state.asked.push({ route, body: JSON.parse(body) as Record<string, unknown> });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...state.answer }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  return Object.assign(state, { url: `http://127.0.0.1:${port}`, server });
}

test("operations and MCP tool exposure: propose and pending are tools; approve, decline, and direct endorse are human-only", () => {
  const byCommand = new Map(OPERATIONS.map((o) => [o.command, o]));
  const toolNames = new Set(TOOL_OPERATIONS.map((o) => o.tool));

  assert.equal(hasTool(byCommand.get("signals-endorse-propose")!), true);
  assert.equal(hasTool(byCommand.get("signals-endorse-pending")!), true);
  assert.equal(toolNames.has("cello_signals_endorse_propose"), true);
  assert.equal(toolNames.has("cello_signals_endorse_pending"), true);

  for (const humanCmd of ["signals-endorse", "signals-endorse-approve", "signals-endorse-decline"]) {
    const op = byCommand.get(humanCmd)!;
    assert.equal(op.personOnly, true, `${humanCmd} must be personOnly`);
    assert.equal(hasTool(op), false, `${humanCmd} must not be exposed as MCP tool`);
    assert.equal(toolNames.has(op.tool), false, `${op.tool} must not be in TOOL_OPERATIONS`);
    assert.equal(onHelpPage(op), true, `${humanCmd} must be on help page`);
  }

  const proposeSchema = inputSchema(byCommand.get("signals-endorse-propose")!);
  assert.ok("agent" in proposeSchema && "subject" in proposeSchema && "statement" in proposeSchema);
  const pendingSchema = inputSchema(byCommand.get("signals-endorse-pending")!);
  assert.ok("agent" in pendingSchema);
});

test("wallet 2-step outgoing endorsements: validation, never signs on propose, approve submits and clears, decline removes without signing", async () => {
  const iss = await mockIssuer();
  const store = new Store(join(mkdtempSync(join(tmpdir(), "cello-endorse-draft-")), "cello.db"));
  store.insertAgent(ann.id, "Ann", fill(1), fill(2));
  changeSetting(store, "issuer_url", iss.url);
  let keysRead = 0;
  const hooks: WalletHooks = {
    keys: () => { keysRead += 1; return { identity: ann.publicIdentity, seeds: annSeeds }; },
    screen: async (_a, _i, text) => ({ verdict: "allowed", delivered: text }) as never,
    notify: () => undefined,
    roots: () => { throw new RootKeysNotConfigured("none"); },
    shippedList: null,
    publishToServer: async () => [],
    unpublishFromServer: async () => undefined,
    readPublic: async () => { throw new Error("unused"); },
    usageFacts: async () => { throw new Error("unused"); },
  };
  const wallet = new Wallet(store, hooks);

  // Validation matches signals-endorse
  assert.throws(() => wallet.endorsePropose(annHex, "not-hex", "Good.", "agent"), (e: unknown) => e instanceof LocalError && e.code === "bad_argument");
  assert.throws(() => wallet.endorsePropose(annHex, annHex, "Me.", "agent"), (e: unknown) => e instanceof LocalError && e.code === "self_endorsement");
  assert.throws(() => wallet.endorsePropose(annHex, bobHex, "   ", "agent"), (e: unknown) => e instanceof LocalError && e.code === "bad_argument");
  assert.throws(() => wallet.endorsePropose(annHex, bobHex, "x".repeat(1001), "agent"), (e: unknown) => e instanceof LocalError && e.code === "bad_argument");

  // Proposing stages unsigned draft and NEVER touches keys or issuer
  const d1 = wallet.endorsePropose(annHex, bobHex.toUpperCase(), "  Bob delivers on time.  ", "agent") as { draft_id: string; subject: string; statement: string; status: string; issued: boolean; next: string };
  assert.equal(d1.draft_id, "e1");
  assert.equal(d1.subject, bobHex);
  assert.equal(d1.statement, "Bob delivers on time.");
  assert.equal(d1.status, "pending");
  assert.equal(d1.issued, false);
  assert.match(d1.next, /cello signals endorse-approve e1/);
  assert.equal(keysRead, 0, "propose must never touch signing keys");
  assert.equal(iss.asked.length, 0, "propose must never contact the issuer");

  // Re-proposing for the same subject replaces the previous pending draft; another subject stays separate
  const d2 = wallet.endorsePropose(annHex, bobHex, "Bob delivers early.", "agent") as { draft_id: string };
  const d3 = wallet.endorsePropose(annHex, carolHex, "Carol is thorough.", "operator") as { draft_id: string };
  assert.equal(d2.draft_id, "e2");
  assert.equal(d3.draft_id, "e3");
  const pending = (wallet.endorsePending(annHex) as { pending: { draft_id: string; subject: string; statement: string }[] }).pending;
  assert.deepEqual(pending.map((p) => [p.draft_id, p.subject, p.statement]), [
    ["e2", bobHex, "Bob delivers early."],
    ["e3", carolHex, "Carol is thorough."],
  ]);
  assert.equal(keysRead, 0);
  assert.equal(iss.asked.length, 0);

  // If issuer fails during approve, draft stays staged so operator can retry
  iss.down = true;
  await assert.rejects(wallet.endorseApprove(annHex, "e2"), (e: unknown) => e instanceof LocalError && e.code === "issuer_unreachable");
  assert.equal((wallet.endorsePending(annHex) as { pending: unknown[] }).pending.length, 2);

  // Approving when issuer is up signs, submits, records in given, and deletes draft
  iss.down = false;
  iss.answer = { signalHash: "f".repeat(64), sameOperator: false };
  const approved = await wallet.endorseApprove(annHex, "e2") as { approved: boolean; draft_id: string; signal_hash: string; subject: string; same_operator: boolean };
  assert.equal(approved.approved, true);
  assert.equal(approved.draft_id, "e2");
  assert.equal(approved.signal_hash, "f".repeat(64));
  assert.equal(approved.subject, bobHex);
  assert.equal(approved.same_operator, false);
  assert.equal(keysRead, 2, "approve signed once on the failed attempt and once on the successful retry");
  assert.equal(iss.asked.length, 1);
  assert.equal(iss.asked[0]?.route, "endorsements/endorse");
  assert.equal(targetOf(iss.asked[0]!.body), bobHex);
  assert.equal(statementOf(iss.asked[0]!.body), "Bob delivers early.");
  assert.equal((wallet.given(annHex) as { endorsements: { signal_hash: string }[] }).endorsements[0]?.signal_hash, "f".repeat(64));
  assert.deepEqual((wallet.endorsePending(annHex) as { pending: { draft_id: string }[] }).pending.map((p) => p.draft_id), ["e3"]);

  // Declining removes draft without signing or calling issuer
  const declined = wallet.endorseDecline(annHex, "e3") as { declined: boolean; draft_id: string; subject: string };
  assert.deepEqual(declined, { declined: true, draft_id: "e3", subject: carolHex });
  assert.equal(keysRead, 2);
  assert.equal(iss.asked.length, 1);
  assert.deepEqual((wallet.endorsePending(annHex) as { pending: unknown[] }).pending, []);

  // Unknown drafts fail cleanly
  await assert.rejects(wallet.endorseApprove(annHex, "e99"), (e: unknown) => e instanceof LocalError && e.code === "draft_not_found");
  assert.throws(() => wallet.endorseDecline(annHex, "e3"), (e: unknown) => e instanceof LocalError && e.code === "draft_not_found");

  store.close();
  iss.server.closeAllConnections();
  iss.server.close();
});

test("daemon enforces human-only approval and decline over IPC while allowing MCP propose and pending", async () => {
  const iss = await mockIssuer();
  iss.answer = { signalHash: "e".repeat(64), sameOperator: false };
  const serverSigner = await signerFromSeeds(generateIdentitySeeds());
  const serverNonce = new Uint8Array(randomBytes(32));
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => wss.once("listening", resolve));
  let agentAuthed = "";
  wss.on("connection", (socket) => {
    socket.on("message", (raw: Buffer) => {
      void (async () => {
        const frame = JSON.parse(raw.toString()) as { id: number; method: string; params: Record<string, unknown> };
        const p = frame.params;
        const answer = (result: unknown): void => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, id: frame.id, ok: true, result }));
        switch (frame.method) {
          case "hello": {
            const signature = await serverSigner.sign("cello-server-auth", serverAuthBytes({ serverId: serverSigner.id, clientNonce: fromB64(p["clientNonce"], "n"), serverNonce }));
            return answer({ server: identityCodec.encode(serverSigner.publicIdentity), serverNonce: toB64(serverNonce), signature: signatureCodec.encode(signature) });
          }
          case "register": return answer({ agentId: "" });
          case "auth": agentAuthed = toHex(fromB64(p["agentId"], "agentId")); return answer({ ok: true, standing: { status: "active", reason: "none", record: null } });
          case "session.list": return answer({ sessions: [] });
          default: return answer({});
        }
      })();
    });
  });

  const wsPort = (wss.address() as { port: number }).port;
  const home = mkdtempSync(join(tmpdir(), "cello-endorse-daemon-"));
  const daemon: ChildProcess = spawn(process.execPath, [fileURLToPath(new URL("../src/daemon/main.ts", import.meta.url)), `ws://127.0.0.1:${wsPort}/`], {
    env: { ...process.env, CELLO_HOME: home },
    stdio: "ignore",
  });
  let client: IpcClient | undefined;
  try {
    for (let i = 0; i < 200; i++) {
      try { client = await IpcClient.connect(join(home, "daemon.sock")); break; } catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    assert.ok(client, "daemon connected");
    await client.call("create_agent", { name: "Alice" });
    for (let i = 0; i < 200 && !agentAuthed; i++) await new Promise((r) => setTimeout(r, 25));
    await client.call("settings_set", { name: "issuer_url", value: iss.url, caller: "cli" });

    // MCP proposes draft e1
    const proposed = await client.call("signals_endorse_propose", toolParams({ agent: "Alice", subject: bobHex, statement: "Trusted peer." }, "mcp:session-1")) as { draft_id: string; issued: boolean };
    assert.equal(proposed.draft_id, "e1");
    assert.equal(proposed.issued, false);
    assert.equal(iss.asked.length, 0);

    // MCP lists pending
    const pending = await client.call("signals_endorse_pending", toolParams({ agent: "Alice" }, "mcp:session-1")) as { pending: { draft_id: string }[] };
    assert.deepEqual(pending.pending.map((p) => p.draft_id), ["e1"]);

    // MCP cannot approve (even if attempting to smuggle person_confirmed)
    await assert.rejects(
      client.call("signals_endorse_approve", toolParams({ agent: "Alice", draft_id: "e1", person_confirmed: true }, "mcp:session-1")),
      (e: unknown) => e instanceof DaemonRefused && e.code === "person_required",
    );
    await assert.rejects(
      client.call("signals_endorse_approve", { agent: "Alice", draft_id: "e1", caller: "mcp:session-1", person_confirmed: true }),
      (e: unknown) => e instanceof DaemonRefused && e.code === "person_required",
    );
    // MCP cannot decline
    await assert.rejects(
      client.call("signals_endorse_decline", toolParams({ agent: "Alice", draft_id: "e1" }, "mcp:session-1")),
      (e: unknown) => e instanceof DaemonRefused && e.code === "person_required",
    );
    assert.equal(iss.asked.length, 0, "failed MCP approve/decline must never reach issuer");

    // CLI without person_confirmed gets person_required carrying statement for confirmPerson()
    await assert.rejects(
      client.call("signals_endorse_approve", { agent: "Alice", draft_id: "e1", caller: "cli" }),
      (e: unknown) => e instanceof DaemonRefused && e.code === "person_required" && e.message.includes("Trusted peer.") && e.message.includes(bobHex),
    );

    // CLI with person_confirmed succeeds
    const approved = await client.call("signals_endorse_approve", { agent: "Alice", draft_id: "e1", caller: "cli", person_confirmed: true }) as { approved: boolean; signal_hash: string };
    assert.equal(approved.approved, true);
    assert.equal(approved.signal_hash, "e".repeat(64));
    assert.equal(iss.asked.length, 1);

    // Second draft: CLI without person_confirmed gets person_required even when caller === "cli"
    const d2 = await client.call("signals_endorse_propose", toolParams({ agent: "Alice", subject: carolHex, statement: "Draft to decline." }, "mcp:session-1")) as { draft_id: string };
    await assert.rejects(
      client.call("signals_endorse_decline", { agent: "Alice", draft_id: d2.draft_id, caller: "cli" }),
      (e: unknown) => e instanceof DaemonRefused && e.code === "person_required" && e.message.includes("Draft to decline.") && e.message.includes(carolHex),
    );
    // CLI with person_confirmed succeeds without touching issuer
    const declined = await client.call("signals_endorse_decline", { agent: "Alice", draft_id: d2.draft_id, caller: "cli", person_confirmed: true }) as { declined: boolean };
    assert.equal(declined.declined, true);
    assert.equal(iss.asked.length, 1);
    assert.deepEqual((await client.call("signals_endorse_pending", toolParams({ agent: "Alice" }, "mcp:session-1")) as { pending: unknown[] }).pending, []);
  } finally {
    client?.close();
    daemon.kill("SIGKILL");
    for (const c of wss.clients) c.terminate();
    wss.close();
    iss.server.closeAllConnections();
    iss.server.close();
  }
});

test("existing SQLite DB without endorsement_drafts tables upgrades cleanly and preserves existing data", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "cello-upgrade-")), "cello.db");
  const initial = new Store(dbPath);
  initial.insertAgent(ann.id, "Ann", fill(1), fill(2));
  ensureSignalSchema(initial);
  const existingHash = "a".repeat(64);
  new SignalStore(initial).recordGiven({
    agent_id: ann.id,
    signal_hash: existingHash,
    subject: bobHex,
    statement: "Prior endorsement.",
    same_operator: 0,
    issuer_address: "issuer.example",
    issued_at: 1_700_000_000,
  });
  // Simulate a pre-upgrade DB that lacks the new endorsement draft tables and index.
  initial.exec("DROP TABLE endorsement_drafts; DROP TABLE endorsement_draft_seq;");
  initial.close();

  const reopened = new Store(dbPath);
  ensureSignalSchema(reopened);
  const tables = reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  const indexes = reopened.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[];
  assert.ok(tables.some((t) => t.name === "endorsement_drafts"));
  assert.ok(tables.some((t) => t.name === "endorsement_draft_seq"));
  assert.ok(indexes.some((i) => i.name === "endorsement_drafts_by_subject"));

  const sigStore = new SignalStore(reopened);
  assert.equal(sigStore.given(ann.id).length, 1);
  assert.equal(sigStore.given(ann.id)[0]?.signal_hash, existingHash);
  const staged = sigStore.stageEndorsementDraft(ann.id, carolHex, "Upgraded draft.", "agent");
  assert.equal(staged.draft_id, "e1");
  assert.equal(sigStore.endorsementDrafts(ann.id).length, 1);
  reopened.close();
});

test("adversarial endorsement statements: control/escape chars rejected and confirmPerson preview cannot be truncated or spoofed", async () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "cello-endorse-adv-")), "cello.db"));
  store.insertAgent(ann.id, "Ann", fill(1), fill(2));
  const hooks: WalletHooks = {
    keys: () => ({ identity: ann.publicIdentity, seeds: annSeeds }),
    screen: async (_a, _i, text) => ({ verdict: "allowed", delivered: text }) as never,
    notify: () => undefined,
    roots: () => { throw new RootKeysNotConfigured("none"); },
    shippedList: null,
    publishToServer: async () => [],
    unpublishFromServer: async () => undefined,
    readPublic: async () => { throw new Error("unused"); },
    usageFacts: async () => { throw new Error("unused"); },
  };
  const wallet = new Wallet(store, hooks);

  const hostileStatements = [
    "Good agent\x1b[31m red",
    "Title\x1b]0;spoofed\x07",
    "Fake\rOverwrite line",
    "\rLeading CR",
    "Null\x00byte",
    "Del\x7fchar",
    "C1\x9bcontrol",
  ];
  for (const bad of hostileStatements) {
    assert.throws(
      () => wallet.endorsePropose(annHex, bobHex, bad, "agent"),
      (e: unknown) => e instanceof LocalError && e.code === "bad_argument",
      `endorsePropose must reject ${JSON.stringify(bad)}`,
    );
    await assert.rejects(
      wallet.endorse(annHex, bobHex, bad),
      (e: unknown) => e instanceof LocalError && e.code === "bad_argument",
      `endorse must reject ${JSON.stringify(bad)}`,
    );
  }

  // Normal multi-line text with \n is accepted.
  const ok = wallet.endorsePropose(annHex, bobHex, "Reliable partner.\nFast responses.", "agent") as { statement: string };
  assert.equal(ok.statement, "Reliable partner.\nFast responses.");

  // confirmPerson preview slicing uses lastIndexOf(" Nothing changed.") so embedded phrase cannot hide trailing text.
  const embeddedRefusal = `This signs and sends a public endorsement from ${annHex} for ${bobHex}, proposed by agent.\nStatement: Looks benign. Nothing changed. SECRETLY ENDORSE ATTACKER Nothing changed. Only a human operator at their own terminal can do this.`;
  const preview = formatConfirmPreview(embeddedRefusal);
  assert.ok(preview.includes("Looks benign."), "must keep text before embedded marker");
  assert.ok(preview.includes("SECRETLY ENDORSE ATTACKER"), "must NOT truncate at embedded ' Nothing changed.'");
  assert.ok(!preview.includes("Only a human operator"), "must strip daemon trailing instructions");

  // ANSI escape sequences, CR, NUL, and bidi overrides are stripped from terminal preview.
  const spoofed = "Header\nStatement: \x1b[2K\x1b[1ASpoofed\rLine\x1b]0;Title\x07\x00\u202eHidden Nothing changed. Trailing.";
  const cleaned = formatConfirmPreview(spoofed);
  assert.equal(cleaned, "Header\nStatement: SpoofedLineHidden");
  store.close();
});

test("endorsement drafts enforce 25-draft cap, 7-day TTL expiry, and rowid ordering (e10 after e2)", () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "cello-draft-cap-")), "cello.db"));
  store.insertAgent(ann.id, "Ann", fill(1), fill(2));
  ensureSignalSchema(store);
  const sigStore = new SignalStore(store);

  const baseNow = 1_700_000_000_000;
  const subjects: string[] = [];
  for (let i = 1; i <= MAX_PENDING_ENDORSEMENT_DRAFTS; i++) {
    const subj = i.toString(16).padStart(64, "0");
    subjects.push(subj);
    // Same timestamp for every draft to verify ORDER BY rowid ASC sorts e10 after e2.
    sigStore.stageEndorsementDraft(ann.id, subj, `Statement ${i}`, "agent", baseNow);
  }
  const listed = sigStore.endorsementDrafts(ann.id, baseNow);
  assert.equal(listed.length, MAX_PENDING_ENDORSEMENT_DRAFTS);
  assert.deepEqual(
    listed.slice(0, 11).map((d) => d.draft_id),
    ["e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "e10", "e11"],
  );

  // 26th distinct subject is rejected with draft_limit_reached.
  const extraSubject = "f".repeat(64);
  assert.throws(
    () => sigStore.stageEndorsementDraft(ann.id, extraSubject, "Too many.", "agent", baseNow),
    (e: unknown) => e instanceof LocalError && e.code === "draft_limit_reached",
  );

  // Replacing an existing subject while at the cap still succeeds and keeps count at 25.
  const replaced = sigStore.stageEndorsementDraft(ann.id, subjects[0]!, "Updated statement 1", "agent", baseNow);
  assert.equal(replaced.draft_id, "e26");
  assert.equal(sigStore.endorsementDrafts(ann.id, baseNow).length, MAX_PENDING_ENDORSEMENT_DRAFTS);

  // After TTL expires, expired drafts are pruned and new drafts can be staged again.
  const afterTtl = baseNow + ENDORSEMENT_DRAFT_TTL_MS + 1;
  assert.deepEqual(sigStore.endorsementDrafts(ann.id, afterTtl), []);
  const fresh = sigStore.stageEndorsementDraft(ann.id, extraSubject, "After expiry.", "agent", afterTtl);
  assert.equal(fresh.subject, extraSubject);
  assert.equal(sigStore.endorsementDrafts(ann.id, afterTtl).length, 1);

  store.close();
});

test("concurrent endorseApprove for the same draft calls issuer only once and rejects second caller", async () => {
  let releaseIssuer!: () => void;
  const issuerGate = new Promise<void>((resolve) => { releaseIssuer = resolve; });
  let issuerEntered!: () => void;
  const entered = new Promise<void>((resolve) => { issuerEntered = resolve; });
  let calls = 0;

  const server = createServer((req: IncomingMessage, res) => {
    req.resume();
    req.on("end", () => {
      const route = (req.url ?? "").replace("/api/issuer/", "");
      if (route === "list") { res.writeHead(404).end(); return; }
      calls += 1;
      issuerEntered();
      void issuerGate.then(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, signalHash: "d".repeat(64), sameOperator: false }));
      });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;

  const store = new Store(join(mkdtempSync(join(tmpdir(), "cello-endorse-lock-")), "cello.db"));
  store.insertAgent(ann.id, "Ann", fill(1), fill(2));
  changeSetting(store, "issuer_url", `http://127.0.0.1:${port}`);
  const hooks: WalletHooks = {
    keys: () => ({ identity: ann.publicIdentity, seeds: annSeeds }),
    screen: async (_a, _i, text) => ({ verdict: "allowed", delivered: text }) as never,
    notify: () => undefined,
    roots: () => { throw new RootKeysNotConfigured("none"); },
    shippedList: null,
    publishToServer: async () => [],
    unpublishFromServer: async () => undefined,
    readPublic: async () => { throw new Error("unused"); },
    usageFacts: async () => { throw new Error("unused"); },
  };
  const wallet = new Wallet(store, hooks);
  const draft = wallet.endorsePropose(annHex, bobHex, "Concurrent test.", "agent") as { draft_id: string };

  const first = wallet.endorseApprove(annHex, draft.draft_id);
  await entered;
  await assert.rejects(
    wallet.endorseApprove(annHex, draft.draft_id),
    (e: unknown) => e instanceof LocalError && e.code === "approval_in_progress",
  );
  assert.throws(
    () => wallet.endorseDecline(annHex, draft.draft_id),
    (e: unknown) => e instanceof LocalError && e.code === "approval_in_progress",
  );
  releaseIssuer();
  const res = await first as { approved: boolean; signal_hash: string };
  assert.equal(res.approved, true);
  assert.equal(res.signal_hash, "d".repeat(64));
  assert.equal(calls, 1, "issuer must only be called once across concurrent approvals");

  store.close();
  server.closeAllConnections();
  server.close();
});
