// Ed25519-signed release manifest verification and semver version policy evaluation.
// Sits on top of npm distribution: even if an npm publish token is compromised, clients refuse to auto-update
// unless the manifest signature verifies against an embedded public key and the npm tarball dist.integrity matches.
import { ed25519 } from "@noble/curves/ed25519.js";
import { PRODUCTION_RELEASE_KEYS, type ReleaseSigningKey } from "./release-keys.ts";

export const RELEASE_MANIFEST_DOMAIN = "cello-release-manifest-v1\0";
export const DEFAULT_MANIFEST_BASE_URL = "https://releases.celloprotocol.com";

export type UpdateChannel = "latest" | "beta";

export interface PackageReleaseEntry {
  readonly version: string;
  readonly integrity: string;
  readonly recommendedVersion?: string;
  readonly minVersion?: string;
}

export interface ReleaseManifest {
  readonly schema: 1;
  readonly channel: UpdateChannel;
  readonly issuedAt: string;
  readonly packages: Readonly<Record<string, PackageReleaseEntry>>;
}

export type VersionPolicyStatus = "blocked" | "recommended" | "update_available" | "current";

export interface VersionPolicyResult {
  readonly status: VersionPolicyStatus;
  readonly current: string;
  readonly latest: string;
  readonly recommendedVersion?: string;
  readonly minVersion?: string;
}

export class ReleaseManifestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ReleaseManifestError";
    this.code = code;
  }
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const HEX_SIG_RE = /^[0-9a-f]{128}$/i;

function signingPayload(rawJson: string): Uint8Array {
  const domain = Buffer.from(RELEASE_MANIFEST_DOMAIN, "utf8");
  const body = Buffer.from(rawJson, "utf8");
  return new Uint8Array(Buffer.concat([domain, body]));
}

export function signReleaseManifest(rawJson: string, privateKeySeed: Uint8Array): string {
  if (privateKeySeed.length !== 32) {
    throw new ReleaseManifestError("bad_signing_key", "Ed25519 private key seed must be 32 bytes.");
  }
  const sig = ed25519.sign(signingPayload(rawJson), privateKeySeed);
  return Buffer.from(sig).toString("hex");
}

function parseSemver(version: string): { major: number; minor: number; patch: number; pre: string[] } {
  const m = SEMVER_RE.exec(version.trim());
  if (!m) throw new ReleaseManifestError("invalid_semver", `Invalid semver string: ${JSON.stringify(version)}`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split(".") : [],
  };
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (const [x, y] of [[pa.major, pb.major], [pa.minor, pb.minor], [pa.patch, pb.patch]] as const) {
    if (x < y) return -1;
    if (x > y) return 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function parsePackageEntry(name: string, raw: unknown): PackageReleaseEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ReleaseManifestError("invalid_manifest", `Package entry ${name} must be an object.`);
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec["version"] !== "string") {
    throw new ReleaseManifestError("invalid_manifest", `Package ${name} missing version string.`);
  }
  parseSemver(rec["version"]);
  if (typeof rec["integrity"] !== "string" || !INTEGRITY_RE.test(rec["integrity"])) {
    throw new ReleaseManifestError("invalid_manifest", `Package ${name} has invalid sha512 integrity hash.`);
  }
  const recommendedVersion = rec["recommendedVersion"];
  if (recommendedVersion !== undefined) {
    if (typeof recommendedVersion !== "string") {
      throw new ReleaseManifestError("invalid_manifest", `Package ${name} recommendedVersion must be a string.`);
    }
    parseSemver(recommendedVersion);
  }
  const minVersion = rec["minVersion"];
  if (minVersion !== undefined) {
    if (typeof minVersion !== "string") {
      throw new ReleaseManifestError("invalid_manifest", `Package ${name} minVersion must be a string.`);
    }
    parseSemver(minVersion);
  }
  return {
    version: rec["version"],
    integrity: rec["integrity"],
    ...(recommendedVersion !== undefined ? { recommendedVersion } : {}),
    ...(minVersion !== undefined ? { minVersion } : {}),
  };
}

export function verifyReleaseManifest(
  rawJson: string,
  signatureHex: string,
  options?: {
    expectedChannel?: UpdateChannel;
    keys?: readonly ReleaseSigningKey[];
    notBeforeIssuedAt?: string;
  },
): ReleaseManifest {
  const sigTrimmed = signatureHex.trim();
  if (!HEX_SIG_RE.test(sigTrimmed)) {
    throw new ReleaseManifestError("bad_signature_format", "Release manifest signature must be a 128-character hex Ed25519 signature.");
  }
  const sigBytes = new Uint8Array(Buffer.from(sigTrimmed, "hex"));
  const payload = signingPayload(rawJson);
  const keys = options?.keys ?? PRODUCTION_RELEASE_KEYS;
  if (keys.length === 0) {
    throw new ReleaseManifestError("no_trusted_keys", "No trusted release signing keys configured.");
  }

  let verified = false;
  for (const key of keys) {
    if (key.publicKey.length !== 32) {
      throw new ReleaseManifestError("bad_public_key", `Trusted release key ${key.id} must be 32 bytes.`);
    }
    // Enforce canonical Ed25519 verification ({ zip215: false }) matching protocol/identity.ts.
    if (ed25519.verify(sigBytes, payload, key.publicKey, { zip215: false })) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    throw new ReleaseManifestError("invalid_signature", "Release manifest Ed25519 signature verification failed.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new ReleaseManifestError("invalid_json", "Release manifest is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ReleaseManifestError("invalid_manifest", "Release manifest must be a JSON object.");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec["schema"] !== 1) {
    throw new ReleaseManifestError("unsupported_schema", `Unsupported release manifest schema: ${String(rec["schema"])}`);
  }
  const channel = rec["channel"];
  if (channel !== "latest" && channel !== "beta") {
    throw new ReleaseManifestError("invalid_channel", `Invalid release manifest channel: ${String(channel)}`);
  }
  if (options?.expectedChannel && channel !== options.expectedChannel) {
    throw new ReleaseManifestError("channel_mismatch", `Manifest channel ${channel} does not match requested channel ${options.expectedChannel}.`);
  }
  if (typeof rec["issuedAt"] !== "string" || Number.isNaN(Date.parse(rec["issuedAt"]))) {
    throw new ReleaseManifestError("invalid_manifest", "Release manifest issuedAt must be a valid ISO timestamp.");
  }
  if (options?.notBeforeIssuedAt !== undefined) {
    const floorMs = Date.parse(options.notBeforeIssuedAt);
    if (Number.isNaN(floorMs)) {
      throw new ReleaseManifestError("invalid_not_before", `Invalid notBeforeIssuedAt timestamp: ${JSON.stringify(options.notBeforeIssuedAt)}`);
    }
    if (Date.parse(rec["issuedAt"]) < floorMs) {
      throw new ReleaseManifestError("manifest_rollback", `Release manifest issuedAt (${rec["issuedAt"]}) is older than previously trusted manifest (${options.notBeforeIssuedAt}).`);
    }
  }
  const rawPackages = rec["packages"];
  if (typeof rawPackages !== "object" || rawPackages === null || Array.isArray(rawPackages)) {
    throw new ReleaseManifestError("invalid_manifest", "Release manifest packages must be an object.");
  }
  const packages: Record<string, PackageReleaseEntry> = {};
  for (const [name, entry] of Object.entries(rawPackages as Record<string, unknown>)) {
    packages[name] = parsePackageEntry(name, entry);
  }

  return {
    schema: 1,
    channel,
    issuedAt: rec["issuedAt"],
    packages,
  };
}

export function evaluateVersionPolicy(currentVersion: string, entry: PackageReleaseEntry): VersionPolicyResult {
  const minVersion = entry.minVersion;
  const recommendedVersion = entry.recommendedVersion;
  if (minVersion && minVersion !== "0.0.0" && compareSemver(currentVersion, minVersion) < 0) {
    return { status: "blocked", current: currentVersion, latest: entry.version, recommendedVersion, minVersion };
  }
  if (recommendedVersion && recommendedVersion !== "0.0.0" && compareSemver(currentVersion, recommendedVersion) < 0) {
    return { status: "recommended", current: currentVersion, latest: entry.version, recommendedVersion, minVersion };
  }
  if (compareSemver(currentVersion, entry.version) < 0) {
    return { status: "update_available", current: currentVersion, latest: entry.version, recommendedVersion, minVersion };
  }
  return { status: "current", current: currentVersion, latest: entry.version, recommendedVersion, minVersion };
}

export function assertRegistryIntegrity(entry: PackageReleaseEntry, registryIntegrity: string | undefined): void {
  if (!registryIntegrity || registryIntegrity !== entry.integrity) {
    throw new ReleaseManifestError(
      "integrity_mismatch",
      `npm registry integrity (${registryIntegrity ?? "missing"}) does not match signed manifest integrity (${entry.integrity}) for version ${entry.version}.`,
    );
  }
}
