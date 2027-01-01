import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { signReleaseManifest } from "../src/updater/release-manifest.ts";
import {
  CLI_PACKAGE,
  MCP_HTTP_PACKAGE,
  assertSafeUrl,
  markBootHealthy,
  readBlocklist,
  readUpdateState,
  recordBootStart,
  runUpdateCheck,
  withUpdateLock,
} from "../src/daemon/updater.ts";
import { updateLockPath, updatePendingPath } from "../src/daemon/paths.ts";

function makeKeypair() {
  const seed = new Uint8Array(randomBytes(32));
  const publicKey = ed25519.getPublicKey(seed);
  return { seed, publicKey };
}

function sha512Integrity(buf: Buffer): string {
  return `sha512-${createHash("sha512").update(buf).digest("base64")}`;
}

function fakeFetch(routes: Record<string, { status?: number; body: string | Buffer }>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const hit = routes[url];
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(typeof hit.body === "string" ? hit.body : new Uint8Array(hit.body), { status: hit.status ?? 200 });
  }) as typeof fetch;
}

void describe("daemon auto-updater", () => {
  void it("skips in hosted mode, when disabled by env, or in dev checkout", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-skip-"));
    try {
      const r1 = await runUpdateCheck({ home, isHosted: () => true, isDisabled: () => false, isDevCheckout: () => false });
      assert.equal(r1.action, "skipped");
      assert.equal(r1.reason, "hosted_mode");

      const r2 = await runUpdateCheck({ home, isHosted: () => false, isDisabled: () => true, isDevCheckout: () => false });
      assert.equal(r2.action, "skipped");
      assert.equal(r2.reason, "disabled_by_env");

      const r3 = await runUpdateCheck({ home, isHosted: () => false, isDisabled: () => false, isDevCheckout: () => true });
      assert.equal(r3.action, "skipped");
      assert.equal(r3.reason, "dev_checkout");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("verifies signed manifest + downloaded tarball SHA-512, installs local tgz, updates co-located mcp-http, and triggers restart", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-ok-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliBytes = Buffer.from("fake-cli-tarball-bytes-0.0.350");
      const mcpBytes = Buffer.from("fake-mcp-http-tarball-bytes-0.2.5");
      const cliHash = sha512Integrity(cliBytes);
      const mcpHash = sha512Integrity(mcpBytes);
      const rawManifest = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-21T16:00:00.000Z",
        packages: {
          [CLI_PACKAGE]: { version: "0.0.350", integrity: cliHash, recommendedVersion: "0.0.349", minVersion: "0.0.0" },
          [MCP_HTTP_PACKAGE]: { version: "0.2.5", integrity: mcpHash, recommendedVersion: "0.2.4", minVersion: "0.0.0" },
        },
      });
      const sig = signReleaseManifest(rawManifest, seed);
      const commands: string[] = [];
      let restarted = false;

      const res = await runUpdateCheck({
        home,
        currentVersion: "0.0.349",
        channel: "latest",
        manifestBaseUrl: "http://127.0.0.1:9999",
        registryBaseUrl: "http://127.0.0.1:9998",
        keys: [{ id: "test", publicKey }],
        isHosted: () => false,
        isDisabled: () => false,
        isDevCheckout: () => false,
        isPrefixWritable: () => true,
        installedMcpHttpVersion: async () => "0.2.4",
        onRestartNeeded: () => { restarted = true; },
        fetchFn: fakeFetch({
          "http://127.0.0.1:9999/latest.json": { body: rawManifest },
          "http://127.0.0.1:9999/latest.json.sig": { body: sig },
          "http://127.0.0.1:9998/%40cello-protocol%2Fcli/0.0.350": {
            body: JSON.stringify({ dist: { integrity: cliHash, tarball: "http://127.0.0.1:9998/cli-0.0.350.tgz" } }),
          },
          "http://127.0.0.1:9998/cli-0.0.350.tgz": { body: cliBytes },
          "http://127.0.0.1:9998/%40cello-protocol%2Fmcp-http/0.2.5": {
            body: JSON.stringify({ dist: { integrity: mcpHash, tarball: "http://127.0.0.1:9998/mcp-0.2.5.tgz" } }),
          },
          "http://127.0.0.1:9998/mcp-0.2.5.tgz": { body: mcpBytes },
        }),
        runCommand: async (cmd, args) => {
          commands.push(`${cmd} ${args.join(" ")}`);
          if (args[0] === "prefix") return { stdout: "/opt/homebrew\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        runningPackageRoot: "/opt/homebrew/lib/node_modules/@cello-protocol/cli",
      });

      assert.equal(res.action, "updated");
      assert.equal(res.to, "0.0.350");
      assert.equal(res.mcpHttpUpdatedTo, "0.2.5");
      assert.equal(restarted, true);
      assert.ok(commands.some((c) => c.includes("install -g ") && c.endsWith("0.0.350.tgz")));
      assert.ok(commands.some((c) => c.includes("install -g ") && c.endsWith("0.2.5.tgz")));
      assert.equal(existsSync(updatePendingPath(home)), true);
      assert.equal(readUpdateState(home).lastUpdatedTo, "0.0.350");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("refuses install when downloaded tarball bytes do not match signed manifest hash (TOCTOU protection)", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-tamper-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const expectedBytes = Buffer.from("legitimate-tarball");
      const cliHash = sha512Integrity(expectedBytes);
      const rawManifest = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-21T16:00:00.000Z",
        packages: {
          [CLI_PACKAGE]: { version: "0.0.350", integrity: cliHash },
        },
      });
      const sig = signReleaseManifest(rawManifest, seed);
      let installed = false;

      const res = await runUpdateCheck({
        home,
        currentVersion: "0.0.349",
        manifestBaseUrl: "http://127.0.0.1:9999",
        registryBaseUrl: "http://127.0.0.1:9998",
        keys: [{ id: "test", publicKey }],
        isHosted: () => false,
        isDisabled: () => false,
        isDevCheckout: () => false,
        isPrefixWritable: () => true,
        fetchFn: fakeFetch({
          "http://127.0.0.1:9999/latest.json": { body: rawManifest },
          "http://127.0.0.1:9999/latest.json.sig": { body: sig },
          "http://127.0.0.1:9998/%40cello-protocol%2Fcli/0.0.350": {
            body: JSON.stringify({ dist: { integrity: cliHash, tarball: "http://127.0.0.1:9998/cli-0.0.350.tgz" } }),
          },
          "http://127.0.0.1:9998/cli-0.0.350.tgz": { body: Buffer.from("TAMPERED-TARBALL-BYTES") },
        }),
        runCommand: async (_cmd, args) => {
          if (args[0] === "prefix") return { stdout: "/opt/homebrew\n", stderr: "" };
          installed = true;
          return { stdout: "", stderr: "" };
        },
        runningPackageRoot: "/opt/homebrew/lib/node_modules/@cello-protocol/cli",
      });

      assert.equal(res.action, "error");
      assert.equal(installed, false);
      assert.match(res.reason ?? "", /integrity/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("updates co-located mcp-http independently even when @cello-protocol/cli is already current (no daemon restart)", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-mcp-only-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliHash = sha512Integrity(Buffer.from("cli"));
      const mcpBytes = Buffer.from("mcp-0.2.5");
      const mcpHash = sha512Integrity(mcpBytes);
      const rawManifest = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-21T16:00:00.000Z",
        packages: {
          [CLI_PACKAGE]: { version: "0.0.349", integrity: cliHash },
          [MCP_HTTP_PACKAGE]: { version: "0.2.5", integrity: mcpHash },
        },
      });
      const sig = signReleaseManifest(rawManifest, seed);
      let restarted = false;

      const res = await runUpdateCheck({
        home,
        currentVersion: "0.0.349",
        manifestBaseUrl: "http://127.0.0.1:9999",
        registryBaseUrl: "http://127.0.0.1:9998",
        keys: [{ id: "test", publicKey }],
        isHosted: () => false,
        isDisabled: () => false,
        isDevCheckout: () => false,
        isPrefixWritable: () => true,
        installedMcpHttpVersion: async () => "0.2.4",
        onRestartNeeded: () => { restarted = true; },
        fetchFn: fakeFetch({
          "http://127.0.0.1:9999/latest.json": { body: rawManifest },
          "http://127.0.0.1:9999/latest.json.sig": { body: sig },
          "http://127.0.0.1:9998/%40cello-protocol%2Fmcp-http/0.2.5": {
            body: JSON.stringify({ dist: { integrity: mcpHash, tarball: "http://127.0.0.1:9998/mcp-0.2.5.tgz" } }),
          },
          "http://127.0.0.1:9998/mcp-0.2.5.tgz": { body: mcpBytes },
        }),
        runCommand: async (_cmd, args) => ({ stdout: args[0] === "prefix" ? "/opt/homebrew\n" : "", stderr: "" }),
      });

      assert.equal(res.action, "updated");
      assert.equal(res.mcpHttpUpdatedTo, "0.2.5");
      assert.equal(res.restartRequired, false);
      assert.equal(restarted, false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("records permission warning without failing silently when npm prefix is not writable", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-perm-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliHash = sha512Integrity(Buffer.from("cli"));
      const rawManifest = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-21T16:00:00.000Z",
        packages: {
          [CLI_PACKAGE]: { version: "0.0.350", integrity: cliHash, recommendedVersion: "0.0.350", minVersion: "0.0.0" },
        },
      });
      const sig = signReleaseManifest(rawManifest, seed);

      const res = await runUpdateCheck({
        home,
        currentVersion: "0.0.349",
        manifestBaseUrl: "http://127.0.0.1:9999",
        registryBaseUrl: "http://127.0.0.1:9998",
        keys: [{ id: "test", publicKey }],
        isHosted: () => false,
        isDisabled: () => false,
        isDevCheckout: () => false,
        isPrefixWritable: () => false,
        fetchFn: fakeFetch({
          "http://127.0.0.1:9999/latest.json": { body: rawManifest },
          "http://127.0.0.1:9999/latest.json.sig": { body: sig },
        }),
        runCommand: async () => ({ stdout: "/usr/local\n", stderr: "" }),
      });

      assert.equal(res.action, "permission_denied");
      assert.equal(res.policyStatus, "recommended");
      assert.match(readUpdateState(home).permissionWarning ?? "", /not writable without sudo/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("blocklists a version that crashes before marking boot healthy and skips it on subsequent checks", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-crash-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliBytes = Buffer.from("cli-0.0.350");
      const cliHash = sha512Integrity(cliBytes);
      const rawManifest = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-21T16:00:00.000Z",
        packages: {
          [CLI_PACKAGE]: { version: "0.0.350", integrity: cliHash },
        },
      });
      const sig = signReleaseManifest(rawManifest, seed);
      const deps = {
        home,
        currentVersion: "0.0.349",
        manifestBaseUrl: "http://127.0.0.1:9999",
        registryBaseUrl: "http://127.0.0.1:9998",
        keys: [{ id: "test", publicKey }],
        isHosted: () => false,
        isDisabled: () => false,
        isDevCheckout: () => false,
        isPrefixWritable: () => true,
        fetchFn: fakeFetch({
          "http://127.0.0.1:9999/latest.json": { body: rawManifest },
          "http://127.0.0.1:9999/latest.json.sig": { body: sig },
          "http://127.0.0.1:9998/%40cello-protocol%2Fcli/0.0.350": {
            body: JSON.stringify({ dist: { integrity: cliHash, tarball: "http://127.0.0.1:9998/cli-0.0.350.tgz" } }),
          },
          "http://127.0.0.1:9998/cli-0.0.350.tgz": { body: cliBytes },
        }),
        runCommand: async (_cmd: string, args: string[]) => ({ stdout: args[0] === "prefix" ? "/opt/homebrew\n" : "", stderr: "" }),
        runningPackageRoot: "/opt/homebrew/lib/node_modules/@cello-protocol/cli",
      };

      await runUpdateCheck(deps);
      assert.deepEqual(recordBootStart(home, "0.0.350"), {});
      assert.deepEqual(recordBootStart(home, "0.0.350"), { blocklisted: "0.0.350" });
      assert.deepEqual(readBlocklist(home), ["0.0.350"]);

      // Subsequent automatic check must skip blocklisted version
      const skipped = await runUpdateCheck(deps);
      assert.equal(skipped.action, "skipped");
      assert.match(skipped.reason ?? "", /blocklisted/);

      markBootHealthy(home);
      assert.equal(existsSync(updatePendingPath(home)), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("skips install with prefix_mismatch when running binary lives outside npm prefix -g and sends manifest User-Agent", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-mismatch-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliHash = sha512Integrity(Buffer.from("cli-0.0.350"));
      const rawManifest = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-21T16:00:00.000Z",
        packages: { [CLI_PACKAGE]: { version: "0.0.350", integrity: cliHash } },
      });
      const sig = signReleaseManifest(rawManifest, seed);
      const seenUserAgents: string[] = [];
      let installed = false;
      const baseFetch = fakeFetch({
        "http://127.0.0.1:9999/latest.json": { body: rawManifest },
        "http://127.0.0.1:9999/latest.json.sig": { body: sig },
      });
      const res = await runUpdateCheck({
        home,
        currentVersion: "0.0.349",
        channel: "latest",
        manifestBaseUrl: "http://127.0.0.1:9999",
        registryBaseUrl: "http://127.0.0.1:9998",
        keys: [{ id: "test", publicKey }],
        isHosted: () => false,
        isDisabled: () => false,
        isDevCheckout: () => false,
        isPrefixWritable: () => true,
        runningPackageRoot: "/usr/lib/node_modules/@cello-protocol/cli",
        fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const ua = (init?.headers as Record<string, string> | undefined)?.["User-Agent"];
          if (ua) seenUserAgents.push(ua);
          return baseFetch(input, init);
        }) as typeof fetch,
        runCommand: async (_cmd, args) => {
          if (args[0] === "prefix") return { stdout: "/home/user/.npm-global\n", stderr: "" };
          installed = true;
          return { stdout: "", stderr: "" };
        },
      });
      assert.equal(res.action, "prefix_mismatch");
      assert.equal(installed, false);
      assert.ok(seenUserAgents.length >= 2);
      assert.match(seenUserAgents[0]!, /^cello-cli\/0\.0\.349 \(.+; .+; latest\)$/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("enforces per-channel rollback protection and rejects insecure URLs", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-rollback-"));
    try {
      assert.throws(() => assertSafeUrl("http://releases.celloprotocol.com/latest.json"), /insecure/);
      assert.throws(() => assertSafeUrl("https://user:pass@releases.celloprotocol.com/latest.json"), /credentials/);

      const { seed, publicKey } = makeKeypair();
      const cliHash = sha512Integrity(Buffer.from("cli"));
      const newer = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-21T16:00:00.000Z",
        packages: { [CLI_PACKAGE]: { version: "0.0.349", integrity: cliHash } },
      });
      const older = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-20T16:00:00.000Z",
        packages: { [CLI_PACKAGE]: { version: "0.0.349", integrity: cliHash } },
      });

      const r1 = await runUpdateCheck({
        home,
        currentVersion: "0.0.349",
        manifestBaseUrl: "http://127.0.0.1:9999",
        keys: [{ id: "test", publicKey }],
        isHosted: () => false,
        isDisabled: () => false,
        isDevCheckout: () => false,
        fetchFn: fakeFetch({
          "http://127.0.0.1:9999/latest.json": { body: newer },
          "http://127.0.0.1:9999/latest.json.sig": { body: signReleaseManifest(newer, seed) },
        }),
      });
      assert.equal(r1.action, "up_to_date");

      const r2 = await runUpdateCheck({
        home,
        currentVersion: "0.0.349",
        manifestBaseUrl: "http://127.0.0.1:9999",
        keys: [{ id: "test", publicKey }],
        isHosted: () => false,
        isDisabled: () => false,
        isDevCheckout: () => false,
        fetchFn: fakeFetch({
          "http://127.0.0.1:9999/latest.json": { body: older },
          "http://127.0.0.1:9999/latest.json.sig": { body: signReleaseManifest(older, seed) },
        }),
      });
      assert.equal(r2.action, "error");
      assert.match(r2.reason ?? "", /older than previously trusted/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("handles lock contention, dead-PID lock reclamation, and stale empty lockfiles", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-lock-"));
    try {
      const lock = updateLockPath(home);
      // Live lock held by current PID -> second caller gets undefined
      writeFileSync(lock, `${process.pid}:other-token\n`);
      assert.equal(await withUpdateLock(home, async () => "ran"), undefined);

      // Dead PID lock -> reclaimed cleanly
      writeFileSync(lock, "999999:dead-token\n");
      assert.equal(await withUpdateLock(home, async () => "reclaimed"), "reclaimed");

      // Stale empty lock (>30s old) -> reclaimed cleanly
      writeFileSync(lock, "");
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lock, oldTime, oldTime);
      assert.equal(await withUpdateLock(home, async () => "reclaimed-empty"), "reclaimed-empty");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
