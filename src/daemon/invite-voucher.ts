import { createHash, randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { openSessionContent, sealSessionContent } from "../protocol/aead.ts";
import { decodeCbor, encodeCbor } from "../protocol/cbor.ts";
import { equalBytes, exact, toHex } from "../protocol/encode.ts";
import { mlKemDecapsulate, mlKemEncapsulate } from "../protocol/ml-kem.ts";
import {
  MAX_PRESENTED_BYTES,
  MAX_PRESENTED_SIGNALS,
  PRESENTED_SIGNALS_LABEL,
  PresentedTooMany,
  sealToKey,
} from "../protocol/presented-signals.ts";
import { ML_KEM_CIPHERTEXT_BYTES } from "../protocol/ml-kem.ts";
import { assertFlat } from "../protocol/structures.ts";
import { LocalError } from "./errors.ts";

// Domain-separated Ed25519 context ("cello-invite-voucher\0"), distinct from every entry in protocol/identity.ts CONTEXTS.
// Vouchers intentionally use a single Ed25519 signature (~155 bytes wire) so they fit comfortably alongside 8 PQ signals
// inside the 64 KB ML-KEM-768 offer box, and are always cross-checked against a live 128-bit `grant_id` row in local SQLCipher.
export const VOUCHER_CONTEXT = "cello-invite-voucher";
export const VOUCHER_TAG = "cello-invite-voucher-v1";
export const PRESENTED_VOUCHER_LABEL = "cello-presented-v2";
const VOUCHER_DOMAIN = new TextEncoder().encode(`${VOUCHER_CONTEXT}\0`);

export const DEFAULT_TWO_WAY_USES = 1;
export const MAX_TWO_WAY_USES = 100;
export const MIN_TWO_WAY_TTL_MS = 60 * 1000; // 1 minute
export const DEFAULT_TWO_WAY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const MAX_TWO_WAY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const VOUCHER_CLOCK_SKEW_MS = 60 * 1000; // 60s skew leeway on 30d ceiling

const MAX_VOUCHER_WIRE_BYTES = 512;
const MAX_VOUCHER_PAYLOAD_BYTES = 256;

const requestSignalsKey = (sharedSecret: Uint8Array): Uint8Array =>
  new Uint8Array(createHash("sha256").update("cello-request-signals").update(sharedSecret).digest());

export interface SignedInviteVoucher {
  grantId: Uint8Array;
  grantIdHex: string;
  maxUses: number;
  expiresAtMs: number;
  wireBytes: Uint8Array;
  voucherB64: string;
}

export interface VerifiedInviteVoucher {
  inviterId: Uint8Array;
  grantId: Uint8Array;
  grantIdHex: string;
  tier: "known";
  maxUses: number;
  expiresAtMs: number;
}

function safePositiveInt(val: unknown): number | null {
  const n = typeof val === "bigint" && val <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(val) : val;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

export function parseInviteUses(raw: unknown): number {
  if (raw === undefined) return DEFAULT_TWO_WAY_USES;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_TWO_WAY_USES) {
    throw new LocalError("bad_argument", `--uses must be a whole number between 1 and ${MAX_TWO_WAY_USES}.`);
  }
  return raw;
}

export function parseInviteTtl(raw: unknown): number {
  if (raw === undefined) return DEFAULT_TWO_WAY_TTL_MS;
  if (typeof raw !== "string") {
    throw new LocalError("bad_argument", "--ttl must be a duration like 30m, 24h, or 7d (up to 30d).");
  }
  const match = /^(\d+)\s*([mhdw])$/i.exec(raw.trim());
  if (!match) {
    throw new LocalError("bad_argument", "--ttl must be a duration like 30m, 24h, or 7d (up to 30d).");
  }
  const amount = Number(match[1]);
  const unit = (match[2] as string).toLowerCase();
  const mult =
    unit === "m"
      ? 60_000
      : unit === "h"
        ? 3_600_000
        : unit === "d"
          ? 86_400_000
          : 7 * 86_400_000;
  const ms = amount * mult;
  if (!Number.isSafeInteger(ms) || ms < MIN_TWO_WAY_TTL_MS || ms > MAX_TWO_WAY_TTL_MS) {
    throw new LocalError("bad_argument", "--ttl must be between 1m and 30d.");
  }
  return ms;
}

export function signInviteVoucher(opts: {
  inviterId: Uint8Array;
  edSeed: Uint8Array;
  grantId?: Uint8Array;
  maxUses: number;
  expiresAtMs: number;
}): SignedInviteVoucher {
  exact("inviterId", opts.inviterId, 32);
  exact("edSeed", opts.edSeed, 32);
  const grantId = opts.grantId ? exact("grantId", opts.grantId, 16) : new Uint8Array(randomBytes(16));
  const maxUses = parseInviteUses(opts.maxUses);
  if (!Number.isSafeInteger(opts.expiresAtMs) || opts.expiresAtMs <= 0) {
    throw new RangeError("expiresAtMs must be a positive safe integer");
  }
  const cborExpires = opts.expiresAtMs > 0xffffffff ? BigInt(opts.expiresAtMs) : opts.expiresAtMs;
  const payload = new Uint8Array(
    encodeCbor([VOUCHER_TAG, opts.inviterId, grantId, "known", maxUses, cborExpires]),
  );
  const framed = new Uint8Array(VOUCHER_DOMAIN.length + payload.length);
  framed.set(VOUCHER_DOMAIN, 0);
  framed.set(payload, VOUCHER_DOMAIN.length);
  const sig = ed25519.sign(framed, opts.edSeed);
  const wireBytes = new Uint8Array(encodeCbor([payload, sig]));
  return {
    grantId,
    grantIdHex: toHex(grantId),
    maxUses,
    expiresAtMs: opts.expiresAtMs,
    wireBytes,
    voucherB64: Buffer.from(wireBytes).toString("base64url"),
  };
}

export function decodeVoucherWire(voucherB64: unknown): Uint8Array | null {
  if (typeof voucherB64 !== "string" || voucherB64.length === 0 || voucherB64.length > 1024) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(voucherB64)) return null;
  const bytes = new Uint8Array(Buffer.from(voucherB64, "base64url"));
  if (bytes.length === 0 || bytes.length > MAX_VOUCHER_WIRE_BYTES) return null;
  return bytes;
}

function parseVoucherPayload(
  payloadBytes: Uint8Array,
  expectedInviterId: Uint8Array,
): VerifiedInviteVoucher | null {
  assertFlat(payloadBytes, 6);
  const items = decodeCbor(payloadBytes) as unknown[];
  if (items[0] !== VOUCHER_TAG) return null;
  const inviterId = items[1];
  const grantId = items[2];
  const tier = items[3];
  const maxUses = safePositiveInt(items[4]);
  const expiresAtMs = safePositiveInt(items[5]);
  if (!(inviterId instanceof Uint8Array) || inviterId.length !== 32) return null;
  if (!equalBytes(new Uint8Array(inviterId), expectedInviterId)) return null;
  if (!(grantId instanceof Uint8Array) || grantId.length !== 16) return null;
  // Hard guard: never accept any tier other than "known".
  if (tier !== "known") return null;
  if (maxUses === null || maxUses < 1 || maxUses > MAX_TWO_WAY_USES) return null;
  if (expiresAtMs === null) return null;

  const cleanGrant = new Uint8Array(grantId);
  return {
    inviterId: new Uint8Array(inviterId),
    grantId: cleanGrant,
    grantIdHex: toHex(cleanGrant),
    tier: "known",
    maxUses,
    expiresAtMs,
  };
}

/**
 * Inspects a received voucher wire blob on the invitee side (before the inviter's Ed25519 public key is known),
 * ensuring well-formed CBOR, matching `expectedInviterId`, `"known"` tier, valid `maxUses`, and unexpired TTL bounds.
 */
export function inspectInviteVoucher(
  wireBytes: Uint8Array,
  expectedInviterId: Uint8Array,
  nowMs = Date.now(),
): VerifiedInviteVoucher | null {
  try {
    if (wireBytes.length === 0 || wireBytes.length > MAX_VOUCHER_WIRE_BYTES) return null;
    assertFlat(wireBytes, 2);
    const outer = decodeCbor(wireBytes) as unknown[];
    const payload = outer[0];
    const sig = outer[1];
    if (!(payload instanceof Uint8Array) || !(sig instanceof Uint8Array)) return null;
    if (payload.length === 0 || payload.length > MAX_VOUCHER_PAYLOAD_BYTES || sig.length !== 64) return null;
    const parsed = parseVoucherPayload(new Uint8Array(payload), expectedInviterId);
    if (!parsed) return null;
    if (parsed.expiresAtMs <= nowMs || parsed.expiresAtMs > nowMs + MAX_TWO_WAY_TTL_MS + VOUCHER_CLOCK_SKEW_MS) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function verifyInviteVoucher(
  wireBytes: Uint8Array,
  expectedInviterId: Uint8Array,
  inviterEdPublic: Uint8Array,
): VerifiedInviteVoucher | null {
  try {
    if (wireBytes.length === 0 || wireBytes.length > MAX_VOUCHER_WIRE_BYTES) return null;
    assertFlat(wireBytes, 2);
    const outer = decodeCbor(wireBytes) as unknown[];
    const payload = outer[0];
    const sig = outer[1];
    if (!(payload instanceof Uint8Array) || !(sig instanceof Uint8Array)) return null;
    if (payload.length === 0 || payload.length > MAX_VOUCHER_PAYLOAD_BYTES || sig.length !== 64) return null;

    const payloadBytes = new Uint8Array(payload);
    const sigBytes = new Uint8Array(sig);
    const framed = new Uint8Array(VOUCHER_DOMAIN.length + payloadBytes.length);
    framed.set(VOUCHER_DOMAIN, 0);
    framed.set(payloadBytes, VOUCHER_DOMAIN.length);
    if (!ed25519.verify(sigBytes, framed, inviterEdPublic, { zip215: false })) return null;

    return parseVoucherPayload(payloadBytes, expectedInviterId);
  } catch {
    return null;
  }
}

/**
 * Seals presented signal files and an optional invite capability voucher to the callee's published ML-KEM key.
 * When `voucher` is null, delegates directly to `sealToKey` so the wire bytes are 100% identical to v1.
 */
export async function sealOfferBox(
  calleeMlKemPublic: Uint8Array,
  files: readonly Uint8Array[],
  voucher: Uint8Array | null,
): Promise<{ signalsCiphertext: Uint8Array; sealedSignals: Uint8Array }> {
  if (!voucher || voucher.length === 0) {
    return sealToKey(calleeMlKemPublic, files);
  }
  if (files.length > MAX_PRESENTED_SIGNALS) {
    throw new PresentedTooMany(`at most ${MAX_PRESENTED_SIGNALS} signals go with a call, and this set has ${files.length}`);
  }
  if (voucher.length > MAX_VOUCHER_WIRE_BYTES) {
    throw new RangeError(`voucher exceeds ${MAX_VOUCHER_WIRE_BYTES} bytes`);
  }
  const plain = new Uint8Array(encodeCbor([PRESENTED_VOUCHER_LABEL, voucher, ...files]));
  const { ciphertext, sharedSecret } = await mlKemEncapsulate(calleeMlKemPublic);
  const box = sealSessionContent(requestSignalsKey(sharedSecret), plain);
  sharedSecret.fill(0);
  if (box.length > MAX_PRESENTED_BYTES) {
    throw new PresentedTooMany(`these signals total ${box.length} bytes sealed, and the limit is ${MAX_PRESENTED_BYTES}`);
  }
  return { signalsCiphertext: ciphertext, sealedSignals: box };
}

function decodeOfferPlaintext(plain: Uint8Array): { files: Uint8Array[]; voucher: Uint8Array | null } | null {
  try {
    assertFlat(plain, null);
    const items = decodeCbor(plain) as unknown[];
    if (!Array.isArray(items) || items.length < 1) return null;
    if (items[0] === PRESENTED_SIGNALS_LABEL) {
      if (items.length - 1 > MAX_PRESENTED_SIGNALS) return null;
      const files = items.slice(1);
      if (!files.every((f): f is Uint8Array => f instanceof Uint8Array)) return null;
      return { files: files.map((f) => new Uint8Array(f)), voucher: null };
    }
    if (items[0] === PRESENTED_VOUCHER_LABEL) {
      if (items.length < 2 || items.length - 2 > MAX_PRESENTED_SIGNALS) return null;
      const voucher = items[1];
      if (!(voucher instanceof Uint8Array) || voucher.length === 0 || voucher.length > MAX_VOUCHER_WIRE_BYTES) {
        return null;
      }
      const files = items.slice(2);
      if (!files.every((f): f is Uint8Array => f instanceof Uint8Array)) return null;
      return { files: files.map((f) => new Uint8Array(f)), voucher: new Uint8Array(voucher) };
    }
    return null;
  } catch {
    return null;
  }
}

export async function openOfferBox(
  mlKemSeeds: readonly Uint8Array[],
  signalsCiphertext: Uint8Array,
  sealedSignals: Uint8Array,
): Promise<{ files: Uint8Array[]; voucher: Uint8Array | null } | "unreadable"> {
  if (signalsCiphertext.length === 0 && sealedSignals.length === 0) {
    return { files: [], voucher: null };
  }
  if (signalsCiphertext.length !== ML_KEM_CIPHERTEXT_BYTES || sealedSignals.length === 0) {
    return "unreadable";
  }
  for (const seed of mlKemSeeds) {
    const sharedSecret = await mlKemDecapsulate(seed, signalsCiphertext);
    const plain = openSessionContent(requestSignalsKey(sharedSecret), sealedSignals);
    sharedSecret.fill(0);
    const decoded = plain ? decodeOfferPlaintext(plain) : null;
    if (decoded) return decoded;
  }
  return "unreadable";
}
