import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isVersionHeaderDisabled, manifestUserAgent, serverConnectionHeaders } from "../src/daemon/client-headers.ts";
import { isPathInsidePrefix } from "../src/daemon/updater.ts";

test("manifestUserAgent formats version, platform, arch, and channel", () => {
  assert.equal(
    manifestUserAgent("0.0.358", "latest", {}, "darwin", "arm64"),
    "cello-cli/0.0.358 (darwin; arm64; latest)",
  );
  assert.equal(
    manifestUserAgent("0.0.359", "beta", {}, "linux", "x64"),
    "cello-cli/0.0.359 (linux; x64; beta)",
  );
});

test("serverConnectionHeaders sends X-Cello-Version and X-Cello-OS", () => {
  assert.deepEqual(serverConnectionHeaders("0.0.358", {}, "linux"), {
    "X-Cello-Version": "0.0.358",
    "X-Cello-OS": "linux",
  });
});

test("CELLO_NO_VERSION_HEADER=1 suppresses both manifest User-Agent and server headers", () => {
  const env = { CELLO_NO_VERSION_HEADER: "1" };
  assert.equal(isVersionHeaderDisabled(env), true);
  assert.equal(manifestUserAgent("0.0.358", "latest", env, "darwin", "arm64"), undefined);
  assert.deepEqual(serverConnectionHeaders("0.0.358", env, "darwin"), {});
});

test("isPathInsidePrefix detects running package inside vs outside npm global prefix", () => {
  const root = mkdtempSync(join(tmpdir(), "cello-prefix-test-"));
  try {
    const userPrefix = join(root, "home-npm-global");
    const sysPrefix = join(root, "usr");
    const sysPkg = join(sysPrefix, "lib", "node_modules", "@cello-protocol", "cli");
    const userPkg = join(userPrefix, "lib", "node_modules", "@cello-protocol", "cli");
    mkdirSync(sysPkg, { recursive: true });
    mkdirSync(userPkg, { recursive: true });

    assert.equal(isPathInsidePrefix(userPkg, userPrefix), true);
    assert.equal(isPathInsidePrefix(sysPkg, sysPrefix), true);
    assert.equal(isPathInsidePrefix(sysPkg, userPrefix), false);
    assert.equal(isPathInsidePrefix(userPkg, sysPrefix), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
