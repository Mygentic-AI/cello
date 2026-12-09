// Hosted affordances (CELLO_HOSTED=1 + CELLO_PORTAL_URL): human-only refusals, next hints,
// and pending-approval guidance direct callers to the Trust Portal URL instead of local CLI commands,
// while preserving local CLI behavior and confirmPerson() prompt format.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { encodeCbor } from "../src/protocol/cbor.ts";
import { toHex } from "../src/protocol/encode.ts";
import { generateIdentitySeeds, signerFromSeeds } from "../src/protocol/identity.ts";
import { RootKeysNotConfigured } from "../src/protocol/issuer-list.ts";
import { issuerPubkeyField, readSignedSignal, signSignal } from "../src/protocol/signal.ts";
import { LocalError, requirePerson } from "../src/daemon/errors.ts";
import { Governance } from "../src/daemon/governance.ts";
import { OutboundRateLimiter } from "../src/daemon/rate-limit.ts";
import { changeSetting } from "../src/daemon/settings.ts";
import { Store } from "../src/daemon/store.ts";
import { Wallet, type WalletHooks } from "../src/daemon/wallet.ts";
import { DEFAULT_PORTAL_URL, hostedPortalUrl, isHostedMode } from "../src/hosted.ts";

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = (): void => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const res = fn();
    if (res instanceof Promise) return res.finally(restore) as T;
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

const fill = (byte: number, length = 32): Uint8Array => new Uint8Array(length).fill(byte);

test("isHostedMode and hostedPortalUrl read strictly from env with safe defaults", () => {
  withEnv({ CELLO_HOSTED: undefined, CELLO_PORTAL_URL: undefined }, () => {
    assert.equal(isHostedMode(), false);
    assert.equal(hostedPortalUrl(), DEFAULT_PORTAL_URL);
  });
  withEnv({ CELLO_HOSTED: "0", CELLO_PORTAL_URL: "https://custom.example.com/" }, () => {
    assert.equal(isHostedMode(), false);
    assert.equal(hostedPortalUrl(), "https://custom.example.com");
  });
  withEnv({ CELLO_HOSTED: "1", CELLO_PORTAL_URL: "  " }, () => {
    assert.equal(isHostedMode(), true);
    assert.equal(hostedPortalUrl(), DEFAULT_PORTAL_URL);
  });
  withEnv({ CELLO_HOSTED: "1", CELLO_PORTAL_URL: "https://portal.example.org/trust///" }, () => {
    assert.equal(isHostedMode(), true);
    assert.equal(hostedPortalUrl(), "https://portal.example.org/trust");
  });
  withEnv({ CELLO_HOSTED: "1", CELLO_PORTAL_URL: "http://localhost:3000/" }, () => {
    assert.equal(hostedPortalUrl(), "http://localhost:3000");
  });
  withEnv({ CELLO_HOSTED: "1", CELLO_PORTAL_URL: "http://127.0.0.1:8080/portal/" }, () => {
    assert.equal(hostedPortalUrl(), "http://127.0.0.1:8080/portal");
  });
  // Invalid, unsafe, or non-HTTPS non-localhost URLs fall back to DEFAULT_PORTAL_URL.
  for (const invalid of [
    "javascript:alert(1)",
    "http://evil.com",
    "http://localhost.evil.com",
    "https://user:pass@trust.celloprotocol.com",
    "https://user@trust.celloprotocol.com",
    "https://trust.celloprotocol.com\nEvil",
    "https://trust.celloprotocol.com\r\nInjected",
    "ftp://trust.celloprotocol.com",
    "not a url",
  ]) {
    withEnv({ CELLO_HOSTED: "1", CELLO_PORTAL_URL: invalid }, () => {
      assert.equal(hostedPortalUrl(), DEFAULT_PORTAL_URL, `expected fallback for ${JSON.stringify(invalid)}`);
    });
  }
});

test("requirePerson points to Trust Portal when hosted, local CLI when local, and still allows confirmed CLI", () => {
  withEnv({ CELLO_HOSTED: undefined, CELLO_PORTAL_URL: undefined }, () => {
    assert.throws(
      () => requirePerson({ caller: "mcp:1" }, "Loosens guard.", "cello config-set foo bar"),
      (err: unknown) => err instanceof LocalError && err.code === "person_required" && err.message.includes("cello config-set foo bar") && !err.message.includes("Trust Portal"),
    );
  });

  withEnv({ CELLO_HOSTED: "1", CELLO_PORTAL_URL: "https://portal.test" }, () => {
    assert.throws(
      () => requirePerson({ caller: "mcp:1" }, "Loosens guard.", "cello config-set foo bar"),
      (err: unknown) => {
        assert.ok(err instanceof LocalError);
        assert.equal(err.code, "person_required");
        assert.match(err.message, /^Loosens guard\. Nothing changed\./);
        assert.match(err.message, /https:\/\/portal\.test/);
        assert.doesNotMatch(err.message, /cello config-set/);
        assert.doesNotMatch(err.message, /\u2014/);
        return true;
      },
    );
    // Container-side owner-actions driving CLI with person_confirmed=true still succeeds.
    assert.doesNotThrow(() => requirePerson({ caller: "cli", person_confirmed: true }, "Loosens guard.", "cello config-set foo bar"));
  });
});

test("governance refusals, policy proposals, pending hints, and knocks adapt to CELLO_HOSTED=1", async () => {
  const store = new Store(join(mkdtempSync(join(tmpdir(), "cello-hosted-gov-")), "cello.db"));
  const agent = await signerFromSeeds(generateIdentitySeeds());
  const peer = await signerFromSeeds(generateIdentitySeeds());
  store.insertAgent(agent.id, "Hosted", fill(1), fill(2));
  const notes: string[] = [];
  const gov = new Governance(store, {
    notify: (_id, text) => { notes.push(text); },
    isLocalAgent: () => false,
  });
  gov.writeDefaults(agent.id);
  const agentHex = toHex(agent.id);
  const peerHex = toHex(peer.id);

  // Local mode: policy-propose points to local CLI
  withEnv({ CELLO_HOSTED: undefined, CELLO_PORTAL_URL: undefined }, () => {
    const proposed = gov.policyPropose(agent.id, agentHex, { scope: "default", type: "admission", text: "Be polite.", caller: "mcp:1" }) as { next: string };
    assert.match(proposed.next, /cello policy-approve/);
    const pending = gov.policyPending(agent.id) as { pending: unknown[]; next?: string };
    assert.equal(pending.pending.length, 1);
    assert.equal(pending.next, undefined);
  });

  // Hosted mode: policy-propose, policy-pending, contactSetTier, guardSet, daemon settingsSet, knocks
  withEnv({ CELLO_HOSTED: "1", CELLO_PORTAL_URL: "https://trust.custom.test" }, () => {
    const proposed = gov.policyPropose(agent.id, agentHex, { scope: "default", type: "conduct", text: "Stay concise.", caller: "mcp:1" }) as { next: string };
    assert.match(proposed.next, /https:\/\/trust\.custom\.test/);
    assert.doesNotMatch(proposed.next, /cello policy-approve/);

    const pending = gov.policyPending(agent.id) as { pending: unknown[]; next?: string };
    assert.ok(pending.pending.length >= 1);
    assert.match(pending.next ?? "", /https:\/\/trust\.custom\.test/);

    assert.throws(
      () => gov.contactSetTier(agent.id, agentHex, { contact: peerHex, tier: "whitelisted", caller: "mcp:1" }),
      (err: unknown) => err instanceof LocalError && err.code === "person_required" && err.message.includes("https://trust.custom.test") && !err.message.includes("cello contact-set-tier"),
    );

    assert.throws(
      () => gov.guardSet(agent.id, agentHex, { key: "autonomous_override", value: "true", caller: "mcp:1" }),
      (err: unknown) => err instanceof LocalError && err.code === "person_required" && err.message.includes("https://trust.custom.test") && !err.message.includes("cello config-set"),
    );

    assert.throws(
      () => gov.settingsSet(agent.id, agentHex, { name: "issuer_url", value: "https://other.example", caller: "mcp:1" }),
      (err: unknown) => err instanceof LocalError && err.code === "person_required" && err.message.includes("https://trust.custom.test") && !err.message.includes("cello settings-set"),
    );

    gov.noteRefusal(agent.id, agentHex, peerHex, "busy");
    assert.match(notes.at(-1) ?? "", /https:\/\/trust\.custom\.test/);
    assert.doesNotMatch(notes.at(-1) ?? "", /cello contact-set-tier/);
    const knocks = gov.knocks(agent.id, agentHex) as { let_through: string }[];
    assert.match(knocks[0]?.let_through ?? "", /https:\/\/trust\.custom\.test/);
    assert.doesNotMatch(knocks[0]?.let_through ?? "", /cello contact-set-tier/);

    // Operator notification on setScreening references Trust Portal rather than local terminal.
    gov.setScreening(agent.id, agentHex, { sender: peerHex, level: "deterministic", caller: "cli", person_confirmed: true });
    assert.match(notes.at(-1) ?? "", /https:\/\/trust\.custom\.test/);
    assert.doesNotMatch(notes.at(-1) ?? "", /at this machine's terminal/);
  });

  store.close();
});

test("wallet pending endorsements and rate limiter guidance adapt to CELLO_HOSTED=1", async () => {
  const issuer = await signerFromSeeds({ ed: fill(11), pq: fill(12) });
  const annSeeds = { ed: fill(13), pq: fill(14) };
  const ann = await signerFromSeeds(annSeeds);
  const carol = await signerFromSeeds(generateIdentitySeeds());
  const annHex = toHex(ann.id);
  const now = Math.floor(Date.now() / 1000);
  const file = await signSignal({
    subject_kind: "agent",
    subject: annHex,
    issuer_kind: "issuer",
    issuer_pubkey: issuerPubkeyField(issuer.publicIdentity),
    type: "endorsement",
    schema_version: 1,
    payload: new Uint8Array(encodeCbor({ claim: "verified", statement: "Reliable partner.", statement_is_untrusted: true, statement_author_pubkey: toHex(carol.id) })),
    issued_at: now - 10,
    expires_at: now + 86_400,
    supersedes_hash: null,
    same_operator: false,
    issuer_address: "127.0.0.1",
    signal_id: fill(9, 16),
  }, issuer);
  const hash = toHex(readSignedSignal(file).hash);

  const server: Server = createServer((req: IncomingMessage, res) => {
    req.resume();
    req.on("end", () => {
      if ((req.url ?? "").endsWith("/list")) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, signals: [Buffer.from(file).toString("base64")] }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;

  const store = new Store(join(mkdtempSync(join(tmpdir(), "cello-hosted-wallet-")), "cello.db"));
  store.insertAgent(ann.id, "Ann", fill(1), fill(2));
  changeSetting(store, "issuer_url", `http://127.0.0.1:${port}`);
  const notes: string[] = [];
  const hooks: WalletHooks = {
    keys: () => ({ identity: ann.publicIdentity, seeds: annSeeds }),
    screen: async (_a, _i, text) => ({ verdict: "allowed", delivered: text }) as never,
    notify: (_a, text) => { notes.push(text); },
    roots: () => { throw new RootKeysNotConfigured("none"); },
    shippedList: null,
    publishToServer: async () => [],
    unpublishFromServer: async () => undefined,
    readPublic: async () => { throw new Error("unused"); },
    usageFacts: async () => { throw new Error("unused"); },
  };
  const wallet = new Wallet(store, hooks);

  await withEnv({ CELLO_HOSTED: "1", CELLO_PORTAL_URL: "https://portal.hosted.test" }, async () => {
    await wallet.collect(annHex);
    assert.match(notes[0] ?? "", /https:\/\/portal\.hosted\.test/);
    assert.doesNotMatch(notes[0] ?? "", /cello signals accept/);

    const listed = (await wallet.list(annHex, false)) as { signals: { waiting_for?: string }[] };
    assert.match(listed.signals[0]?.waiting_for ?? "", /https:\/\/portal\.hosted\.test/);
    assert.doesNotMatch(listed.signals[0]?.waiting_for ?? "", /cello signals accept/);

    assert.throws(
      () => wallet.enable(annHex, hash),
      (err: unknown) => err instanceof LocalError && err.code === "consent_pending" && err.message.includes("https://portal.hosted.test") && !err.message.includes("cello signals accept"),
    );
    await assert.rejects(
      wallet.publish(annHex, hash),
      (err: unknown) => err instanceof LocalError && err.code === "consent_pending" && err.message.includes("https://portal.hosted.test") && !err.message.includes("cello signals accept"),
    );

    const draft = wallet.endorsePropose(annHex, toHex(carol.id), "Great collaborator.", "agent") as { next: string };
    assert.match(draft.next, /https:\/\/portal\.hosted\.test/);
    assert.doesNotMatch(draft.next, /cello signals endorse-approve/);

    const limiter = new OutboundRateLimiter({ maxPerWindow: 1, windowMs: 60_000 }, () => 10_000);
    assert.equal(limiter.check(annHex).limited, false);
    const limited = limiter.check(annHex);
    assert.equal(limited.limited, true);
    assert.match(limited.guidance ?? "", /https:\/\/portal\.hosted\.test/);
    assert.doesNotMatch(limited.guidance ?? "", /cello config-set/);
    assert.doesNotMatch(limited.guidance ?? "", /\u2014/);

    // Operator notification on trustIssuer references Trust Portal rather than local terminal.
    wallet.trustIssuer(annHex, hash);
    assert.match(notes.at(-1) ?? "", /https:\/\/portal\.hosted\.test/);
    assert.doesNotMatch(notes.at(-1) ?? "", /at this machine's terminal/);
  });

  store.close();
  server.closeAllConnections();
  server.close();
});

test("cli confirmPerson preserves exact trailing confirmation prompt format and omits local terminal hint when hosted", () => {
  const cliSource = readFileSync(fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "utf8");
  assert.match(cliSource, /askTerminal\(`To go ahead, type \$\{code\}: `\)/);
  assert.match(cliSource, /formatConfirmPreview\(refusal\)/);
  assert.match(cliSource, /isHostedMode\(\)\s*\?\s*`\$\{refusal\} This shell has CELLO_CALLER set, so it's an agent's shell\.`/);
});
