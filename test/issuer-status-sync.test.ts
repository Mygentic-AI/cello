// Retiring, removing (`retire --forget`), or suspending an agent in the CLI must also tell the issuer
// (`POST /api/issuer/status`) via the durable status_outbox — including a one-time backfill for agents
// already removed before this version shipped.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { IpcClient } from "../src/ipc/client.ts";
import { IssuerClient, IssuerRefused, IssuerUnreachable } from "../src/daemon/issuer-client.ts";
import { Store } from "../src/daemon/store.ts";
import { toHex } from "../src/protocol/encode.ts";
import { generateIdentitySeeds, signerFromSeeds, verifySignature, type PublicIdentity } from "../src/protocol/identity.ts";
import { STATUS_DOMAIN } from "../src/protocol/status.ts";
import { AgentStatus, StatusIssuer, StatusReason, serverAuthBytes } from "../src/protocol/structures.ts";
import { PROTOCOL_VERSION, fromB64, identityCodec, signatureCodec, signedStatusStatement, toB64 } from "../src/protocol/wire.ts";

async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < 160; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test("IssuerClient.reportStatus classifies retryable 5xx/429 vs permanent 4xx refusals", async () => {
  let mode: "ok" | "503" | "429" | "404_json" | "404_bare" = "ok";
  const http = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/api/issuer/status");
      const parsed = JSON.parse(body) as { statement?: unknown };
      assert.ok(parsed.statement);
      if (mode === "ok") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, status: "retired" }));
      } else if (mode === "503") {
        res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, reason: "unavailable" }));
      } else if (mode === "429") {
        res.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, reason: "rate_limited" }));
      } else if (mode === "404_json") {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, reason: "unknown_agent", guidance: "No record." }));
      } else {
        res.writeHead(404).end("Not Found");
      }
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  const client = new IssuerClient(`http://127.0.0.1:${port}`);

  try {
    await client.reportStatus({ dummy: true });

    mode = "503";
    await assert.rejects(() => client.reportStatus({ dummy: true }), IssuerUnreachable);

    mode = "429";
    await assert.rejects(() => client.reportStatus({ dummy: true }), IssuerUnreachable);

    mode = "404_json";
    await assert.rejects(() => client.reportStatus({ dummy: true }), (err: unknown) => err instanceof IssuerRefused && err.reason === "unknown_agent");

    mode = "404_bare";
    await assert.rejects(() => client.reportStatus({ dummy: true }), (err: unknown) => err instanceof IssuerRefused && err.reason === "status_not_offered");
  } finally {
    http.close();
  }
});

test("daemon syncs suspend and remove-agent to issuer, retries offline outbox across restart, and backfills already-removed agents", async () => {
  const serverSigner = await signerFromSeeds(generateIdentitySeeds());
  const serverNonce = new Uint8Array(randomBytes(32));
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((resolve) => wss.once("listening", resolve));
  const wsPort = (wss.address() as { port: number }).port;
  const serverUrl = `ws://127.0.0.1:${wsPort}/`;

  const registeredKeys = new Map<string, PublicIdentity>();
  wss.on("connection", (socket) => {
    socket.on("message", (raw: Buffer) => {
      void (async () => {
        const frame = JSON.parse(raw.toString()) as { id: number; method: string; params: Record<string, unknown> };
        const answer = (result: unknown): void => socket.send(JSON.stringify({ v: PROTOCOL_VERSION, id: frame.id, ok: true, result }));
        if (frame.method === "hello") {
          const clientNonce = fromB64(frame.params["clientNonce"], "clientNonce");
          const signature = await serverSigner.sign("cello-server-auth", serverAuthBytes({ serverId: serverSigner.id, clientNonce, serverNonce }));
          answer({ server: identityCodec.encode(serverSigner.publicIdentity), serverNonce: toB64(serverNonce), signature: signatureCodec.encode(signature) });
        } else if (frame.method === "register") {
          const id = identityCodec.decode(frame.params["identity"], "identity");
          const hex = Buffer.from(fromB64(frame.params["agentId"] ?? toB64(new Uint8Array(32)), "agentId")).toString("hex");
          void hex;
          const { identityId } = await import("../src/protocol/identity.ts");
          registeredKeys.set(toHex(identityId(id)), id);
          answer({ agentId: toB64(identityId(id)) });
        } else if (frame.method === "auth") {
          answer({ ok: true });
        } else if (frame.method === "session.list") {
          answer({ sessions: [] });
        } else if (frame.method === "agent.status") {
          answer({ record: {} });
        } else {
          answer({});
        }
      })();
    });
  });

  let issuerOffline = false;
  const receivedByIssuer: { agentHex: string; status: number; reason: number; raw: unknown }[] = [];
  const issuerHttp = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      if (req.url === "/api/issuer/list") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST" && req.url === "/api/issuer/status") {
        if (issuerOffline) {
          res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, reason: "offline" }));
          return;
        }
        const parsed = JSON.parse(body) as { statement: unknown };
        const decoded = signedStatusStatement.decode(parsed.statement, "statement");
        receivedByIssuer.push({
          agentHex: toHex(decoded.fields.agentId),
          status: decoded.fields.status,
          reason: decoded.fields.reason,
          raw: parsed.statement,
        });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => issuerHttp.listen(0, "127.0.0.1", resolve));
  const issuerPort = (issuerHttp.address() as { port: number }).port;
  const issuerUrl = `http://127.0.0.1:${issuerPort}`;

  const home = mkdtempSync(join(tmpdir(), "cello-issuer-sync-"));
  const entry = fileURLToPath(new URL("../src/daemon/main.ts", import.meta.url));

  // Pre-seed a historical removed agent (before issuer status sync existed) directly in SQLCipher!
  const legacySeeds = generateIdentitySeeds();
  const legacySigner = await signerFromSeeds(legacySeeds);
  const legacyHex = toHex(legacySigner.id);
  registeredKeys.set(legacyHex, legacySigner.publicIdentity);
  {
    const dbPath = join(home, "cello.db");
    const preStore = new Store(dbPath);
    preStore.setConfig("setting.issuer_url", issuerUrl);
    preStore.insertAgent(legacySigner.id, "LegacyGhost", legacySeeds.ed, legacySeeds.pq);
    preStore.markRegistered(legacySigner.id);
    preStore.setStatus(legacySigner.id, { server_url: serverUrl, status: "retired", reason: "compromise", everywhere: 1 });
    preStore.markRemoved(legacySigner.id);
    preStore.close();
  }

  const startDaemon = async () => {
    const proc = spawn(process.execPath, [entry, serverUrl], { env: { ...process.env, CELLO_HOME: home }, stdio: "ignore" });
    const daemonClient = await until("daemon.sock", async () => {
      try { return await IpcClient.connect(join(home, "daemon.sock")); } catch { return false; }
    });
    return { proc, daemonClient };
  };

  let running = await startDaemon();
  try {
    // 1. Backfill: the pre-existing removed agent is automatically signed and delivered to issuer on startup!
    const backfilled = await until("backfill of LegacyGhost", () => receivedByIssuer.find((r) => r.agentHex === legacyHex));
    assert.equal(backfilled.status, AgentStatus.retired);
    assert.equal(backfilled.reason, StatusReason.compromise);
    const decodedBackfill = signedStatusStatement.decode(backfilled.raw, "statement");
    assert.equal(decodedBackfill.fields.issuer, StatusIssuer.agent);
    assert.equal(await verifySignature(legacySigner.publicIdentity, STATUS_DOMAIN, decodedBackfill.bytes, decodedBackfill.signature), true);

    // 2. Live suspend + remove_agent deliver immediately to issuer!
    const createdPause = await running.daemonClient.call("create_agent", { name: "PausedOne" }) as { agent_id: string };
    const createdGhost = await running.daemonClient.call("create_agent", { name: "GhostOne" }) as { agent_id: string };
    const createdOffline = await running.daemonClient.call("create_agent", { name: "OfflineOne" }) as { agent_id: string };
    await until("all three registered", () => registeredKeys.has(createdPause.agent_id) && registeredKeys.has(createdGhost.agent_id) && registeredKeys.has(createdOffline.agent_id));

    await running.daemonClient.call("suspend", { agent: "PausedOne", reason: "compromise", person_confirmed: true });
    const suspended = receivedByIssuer.find((r) => r.agentHex === createdPause.agent_id);
    assert.ok(suspended, "suspend delivered to issuer before command returned");
    assert.equal(suspended.status, AgentStatus.suspended);
    assert.equal(suspended.reason, StatusReason.compromise);
    const decodedSuspend = signedStatusStatement.decode(suspended.raw, "statement");
    assert.equal(await verifySignature(registeredKeys.get(createdPause.agent_id)!, STATUS_DOMAIN, decodedSuspend.bytes, decodedSuspend.signature), true);

    await running.daemonClient.call("remove_agent", { agent: "GhostOne", person_confirmed: true });
    const removed = receivedByIssuer.find((r) => r.agentHex === createdGhost.agent_id);
    assert.ok(removed, "remove_agent delivered retirement to issuer before command returned");
    assert.equal(removed.status, AgentStatus.retired);
    assert.equal(removed.reason, StatusReason.owner_request);
    const decodedRemove = signedStatusStatement.decode(removed.raw, "statement");
    assert.equal(await verifySignature(registeredKeys.get(createdGhost.agent_id)!, STATUS_DOMAIN, decodedRemove.bytes, decodedRemove.signature), true);

    // 3. Offline issuer during remove_agent: succeeds locally and flushes from durable status_outbox on reconnect/restart!
    issuerOffline = true;
    await running.daemonClient.call("remove_agent", { agent: "OfflineOne", person_confirmed: true });
    assert.equal(receivedByIssuer.find((r) => r.agentHex === createdOffline.agent_id), undefined);

    // Stop daemon, bring issuer back online, restart daemon -> OfflineOne flushes from status_outbox, and LegacyGhost is NOT duplicated!
    running.daemonClient.close();
    running.proc.kill("SIGTERM");
    await new Promise((resolve) => running.proc.once("exit", resolve));

    const legacyCountBeforeRestart = receivedByIssuer.filter((r) => r.agentHex === legacyHex).length;
    issuerOffline = false;
    running = await startDaemon();

    const flushedOffline = await until("OfflineOne outbox flush after restart", () => receivedByIssuer.find((r) => r.agentHex === createdOffline.agent_id));
    assert.equal(flushedOffline.status, AgentStatus.retired);
    assert.equal(receivedByIssuer.filter((r) => r.agentHex === legacyHex).length, legacyCountBeforeRestart, "backfill runs only once");
  } finally {
    running.daemonClient.close();
    running.proc.kill("SIGTERM");
    await new Promise((resolve) => running.proc.once("exit", resolve));
    wss.close();
    issuerHttp.close();
    rmSync(home, { recursive: true, force: true });
  }
});
