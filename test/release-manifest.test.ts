import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  ReleaseManifestError,
  assertRegistryIntegrity,
  compareSemver,
  evaluateVersionPolicy,
  signReleaseManifest,
  verifyReleaseManifest,
} from "../src/updater/release-manifest.ts";

function makeKeypair() {
  const seed = new Uint8Array(randomBytes(32));
  const publicKey = ed25519.getPublicKey(seed);
  return { seed, publicKey };
}

function sampleManifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: 1,
    channel: "latest",
    issuedAt: "2026-12-21T16:00:00.000Z",
    packages: {
      "@cello-protocol/cli": {
        version: "0.0.350",
        integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
        recommendedVersion: "0.0.349",
        minVersion: "0.0.0",
      },
      "@cello-protocol/mcp-http": {
        version: "0.2.5",
        integrity: "sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==",
        recommendedVersion: "0.2.4",
        minVersion: "0.0.0",
      },
    },
    ...overrides,
  });
}

void describe("release-manifest", () => {
  void it("verifies a valid Ed25519-signed manifest", () => {
    const { seed, publicKey } = makeKeypair();
    const raw = sampleManifest();
    const sig = signReleaseManifest(raw, seed);

    const verified = verifyReleaseManifest(raw, sig, {
      expectedChannel: "latest",
      keys: [{ id: "test", publicKey }],
    });
    assert.equal(verified.schema, 1);
    assert.equal(verified.channel, "latest");
    assert.equal(verified.packages["@cello-protocol/cli"]?.version, "0.0.350");
  });

  void it("rejects tampered manifest bytes", () => {
    const { seed, publicKey } = makeKeypair();
    const raw = sampleManifest();
    const sig = signReleaseManifest(raw, seed);
    const tampered = raw.replace("0.0.350", "0.0.351");

    assert.throws(
      () => verifyReleaseManifest(tampered, sig, { keys: [{ id: "test", publicKey }] }),
      (err: unknown) => err instanceof ReleaseManifestError && err.code === "invalid_signature",
    );
  });

  void it("rejects signatures from an untrusted key", () => {
    const attacker = makeKeypair();
    const trusted = makeKeypair();
    const raw = sampleManifest();
    const sig = signReleaseManifest(raw, attacker.seed);

    assert.throws(
      () => verifyReleaseManifest(raw, sig, { keys: [{ id: "trusted", publicKey: trusted.publicKey }] }),
      (err: unknown) => err instanceof ReleaseManifestError && err.code === "invalid_signature",
    );
  });

  void it("rejects channel mismatch and issuedAt rollback", () => {
    const { seed, publicKey } = makeKeypair();
    const raw = sampleManifest({ channel: "beta", issuedAt: "2026-12-20T00:00:00.000Z" });
    const sig = signReleaseManifest(raw, seed);

    assert.throws(
      () => verifyReleaseManifest(raw, sig, { expectedChannel: "latest", keys: [{ id: "test", publicKey }] }),
      (err: unknown) => err instanceof ReleaseManifestError && err.code === "channel_mismatch",
    );

    assert.throws(
      () => verifyReleaseManifest(raw, sig, {
        expectedChannel: "beta",
        keys: [{ id: "test", publicKey }],
        notBeforeIssuedAt: "2026-12-21T00:00:00.000Z",
      }),
      (err: unknown) => err instanceof ReleaseManifestError && err.code === "manifest_rollback",
    );

    assert.throws(
      () => verifyReleaseManifest(raw, sig, {
        expectedChannel: "beta",
        keys: [{ id: "test", publicKey }],
        notBeforeIssuedAt: "not-a-date",
      }),
      (err: unknown) => err instanceof ReleaseManifestError && err.code === "invalid_not_before",
    );
  });

  void it("evaluates version policy across current, update_available, recommended, and blocked", () => {
    const entry = {
      version: "0.0.350",
      integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      recommendedVersion: "0.0.349",
      minVersion: "0.0.340",
    };

    assert.equal(evaluateVersionPolicy("0.0.350", entry).status, "current");
    assert.equal(evaluateVersionPolicy("0.0.351", entry).status, "current");
    assert.equal(evaluateVersionPolicy("0.0.349", entry).status, "update_available");
    assert.equal(evaluateVersionPolicy("0.0.345", entry).status, "recommended");
    assert.equal(evaluateVersionPolicy("0.0.339", entry).status, "blocked");

    // minVersion 0.0.0 disables hard blocking
    assert.equal(evaluateVersionPolicy("0.0.100", { ...entry, minVersion: "0.0.0" }).status, "recommended");
  });

  void it("compares prerelease semver correctly", () => {
    assert.equal(compareSemver("0.0.350-beta.1", "0.0.350"), -1);
    assert.equal(compareSemver("0.0.350-beta.2", "0.0.350-beta.10"), -1);
    assert.equal(compareSemver("0.0.350", "0.0.350"), 0);
  });

  void it("enforces exact npm dist.integrity match", () => {
    const entry = {
      version: "0.0.350",
      integrity: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
    };
    assert.doesNotThrow(() => assertRegistryIntegrity(entry, entry.integrity));
    assert.throws(
      () => assertRegistryIntegrity(entry, "sha512-DIFFERENT=="),
      (err: unknown) => err instanceof ReleaseManifestError && err.code === "integrity_mismatch",
    );
    assert.throws(
      () => assertRegistryIntegrity(entry, undefined),
      (err: unknown) => err instanceof ReleaseManifestError && err.code === "integrity_mismatch",
    );
  });
});
