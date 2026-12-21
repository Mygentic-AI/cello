import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { signReleaseManifest } from "../src/updater/release-manifest.ts";
import {
  CLI_PACKAGE,
  MCP_HTTP_PACKAGE,
  markBootHealthy,
  readBlocklist,
  readUpdateState,
  recordBootStart,
  runUpdateCheck,
} from "../src/daemon/updater.ts";
import { updatePendingPath } from "../src/daemon/paths.ts";

function makeKeypair() {
  const seed = new Uint8Array(randomBytes(32));
  const publicKey = ed25519.getPublicKey(seed);
  return { seed, publicKey };
}

function fakeFetch(routes: Record<string, { status?: number; body: string }>): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const hit = routes[url];
    if (!hit) return new Response("not found", { status: 404 });
    return new Response(hit.body, { status: hit.status ?? 200 });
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

  void it("verifies signed manifest + npm integrity, installs exact version, updates co-located mcp-http, and triggers restart", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-ok-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliHash = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
      const mcpHash = "sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==";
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
          "http://127.0.0.1:9998/%40cello-protocol%2Fcli/0.0.350": { body: JSON.stringify({ dist: { integrity: cliHash } }) },
          "http://127.0.0.1:9998/%40cello-protocol%2Fmcp-http/0.2.5": { body: JSON.stringify({ dist: { integrity: mcpHash } }) },
        }),
        runCommand: async (cmd, args) => {
          commands.push(`${cmd} ${args.join(" ")}`);
          if (args[0] === "prefix") return { stdout: "/opt/homebrew\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
      });

      assert.equal(res.action, "updated");
      assert.equal(res.to, "0.0.350");
      assert.equal(res.mcpHttpUpdatedTo, "0.2.5");
      assert.equal(restarted, true);
      assert.ok(commands.some((c) => c.endsWith(`install -g ${CLI_PACKAGE}@0.0.350`)));
      assert.ok(commands.some((c) => c.endsWith(`install -g ${MCP_HTTP_PACKAGE}@0.2.5`)));
      assert.equal(existsSync(updatePendingPath(home)), true);
      assert.equal(readUpdateState(home).lastUpdatedTo, "0.0.350");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("refuses install when npm registry integrity does not match signed manifest", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-tamper-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliHash = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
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
          "http://127.0.0.1:9998/%40cello-protocol%2Fcli/0.0.350": { body: JSON.stringify({ dist: { integrity: "sha512-COMPROMISED==" } }) },
        }),
        runCommand: async (_cmd, args) => {
          if (args[0] === "prefix") return { stdout: "/opt/homebrew\n", stderr: "" };
          installed = true;
          return { stdout: "", stderr: "" };
        },
      });

      assert.equal(res.action, "error");
      assert.equal(installed, false);
      assert.match(res.reason ?? "", /integrity/i);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  void it("records permission warning without failing silently when npm prefix is not writable", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-perm-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliHash = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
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

  void it("blocklists a version that crashes before marking boot healthy", async () => {
    const home = mkdtempSync(join(tmpdir(), "cello-upd-crash-"));
    try {
      const { seed, publicKey } = makeKeypair();
      const cliHash = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
      const rawManifest = JSON.stringify({
        schema: 1,
        channel: "latest",
        issuedAt: "2026-12-21T16:00:00.000Z",
        packages: {
          [CLI_PACKAGE]: { version: "0.0.350", integrity: cliHash },
        },
      });
      const sig = signReleaseManifest(rawManifest, seed);

      await runUpdateCheck({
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
          "http://127.0.0.1:9998/%40cello-protocol%2Fcli/0.0.350": { body: JSON.stringify({ dist: { integrity: cliHash } }) },
        }),
        runCommand: async (_cmd, args) => ({ stdout: args[0] === "prefix" ? "/opt/homebrew\n" : "", stderr: "" }),
      });

      // Boot 1 starts and crashes before markBootHealthy
      assert.deepEqual(recordBootStart(home, "0.0.350"), {});
      // Boot 2 sees pending still present -> blocklists 0.0.350
      assert.deepEqual(recordBootStart(home, "0.0.350"), { blocklisted: "0.0.350" });
      assert.deepEqual(readBlocklist(home), ["0.0.350"]);

      // Healthy boot clears pending marker when present
      markBootHealthy(home);
      assert.equal(existsSync(updatePendingPath(home)), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
