import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeCbor } from "../src/protocol/cbor.ts";
import { equalBytes, toHex } from "../src/protocol/encode.ts";
import { CONTEXTS, generateIdentitySeeds, signerFromSeeds } from "../src/protocol/identity.ts";
import { mlKemGenerateSeed, mlKemKeypairFromSeed } from "../src/protocol/ml-kem.ts";
import { openFromKey } from "../src/protocol/presented-signals.ts";
import { LocalError } from "../src/daemon/errors.ts";
import {
  DEFAULT_TWO_WAY_TTL_MS,
  DEFAULT_TWO_WAY_USES,
  MAX_TWO_WAY_TTL_MS,
  VOUCHER_CONTEXT,
  decodeVoucherWire,
  inspectInviteVoucher,
  openOfferBox,
  parseInviteTtl,
  parseInviteUses,
  sealOfferBox,
  signInviteVoucher,
  verifyInviteVoucher,
} from "../src/daemon/invite-voucher.ts";

test("signs and verifies a capability voucher with the inviter's Ed25519 key, and rejects tampering or tier escalation", async () => {
  const inviterSeeds = generateIdentitySeeds();
  const inviter = await signerFromSeeds(inviterSeeds);
  const attackerSeeds = generateIdentitySeeds();
  const attacker = await signerFromSeeds(attackerSeeds);

  const now = 1_800_000_000_000;
  const grantId = new Uint8Array(randomBytes(16));
  const minted = signInviteVoucher({
    inviterId: inviter.id,
    edSeed: inviterSeeds.ed,
    grantId,
    maxUses: 3,
    expiresAtMs: now + 7 * 86_400_000,
  });

  assert.equal(minted.grantIdHex, toHex(grantId));
  assert.ok(minted.wireBytes.length < 256);

  const decoded = decodeVoucherWire(minted.voucherB64);
  assert.ok(decoded !== null && equalBytes(decoded, minted.wireBytes));

  const verified = verifyInviteVoucher(minted.wireBytes, inviter.id, inviter.publicIdentity.ed);
  assert.ok(verified !== null);
  assert.equal(verified.grantIdHex, toHex(grantId));
  assert.equal(verified.tier, "known");
  assert.equal(verified.maxUses, 3);
  assert.equal(verified.expiresAtMs, now + 7 * 86_400_000);

  // Wrong expected inviter or wrong public key
  assert.equal(verifyInviteVoucher(minted.wireBytes, attacker.id, inviter.publicIdentity.ed), null);
  assert.equal(verifyInviteVoucher(minted.wireBytes, inviter.id, attacker.publicIdentity.ed), null);

  // Tampered wire byte
  const flipped = new Uint8Array(minted.wireBytes);
  flipped[flipped.length - 1] = (flipped[flipped.length - 1] as number) ^ 0x01;
  assert.equal(verifyInviteVoucher(flipped, inviter.id, inviter.publicIdentity.ed), null);

  // Forged tier escalation ("vip" / "whitelisted") signed with the real inviter key is still rejected
  const vipPayload = new Uint8Array(
    encodeCbor(["cello-invite-voucher-v1", inviter.id, grantId, "vip", 1, BigInt(now + 60_000)]),
  );
  const domain = new TextEncoder().encode("cello-invite-voucher\0");
  const framed = new Uint8Array(domain.length + vipPayload.length);
  framed.set(domain, 0);
  framed.set(vipPayload, domain.length);
  const vipSig = ed25519.sign(framed, inviterSeeds.ed);
  const vipWire = new Uint8Array(encodeCbor([vipPayload, vipSig]));
  assert.equal(verifyInviteVoucher(vipWire, inviter.id, inviter.publicIdentity.ed), null);
});

test("parses --uses and --ttl with safe defaults and hard ceilings", () => {
  assert.equal(parseInviteUses(undefined), DEFAULT_TWO_WAY_USES);
  assert.equal(DEFAULT_TWO_WAY_USES, 1);
  assert.equal(parseInviteUses(5), 5);
  assert.equal(parseInviteUses(100), 100);
  assert.throws(() => parseInviteUses(0), LocalError);
  assert.throws(() => parseInviteUses(-2), LocalError);
  assert.throws(() => parseInviteUses(101), LocalError);
  assert.throws(() => parseInviteUses(1.5), LocalError);

  assert.equal(parseInviteTtl(undefined), DEFAULT_TWO_WAY_TTL_MS);
  assert.equal(DEFAULT_TWO_WAY_TTL_MS, 7 * 86_400_000);
  assert.equal(parseInviteTtl("30m"), 30 * 60_000);
  assert.equal(parseInviteTtl("24h"), 24 * 3_600_000);
  assert.equal(parseInviteTtl("7d"), 7 * 86_400_000);
  assert.equal(parseInviteTtl("30d"), 30 * 86_400_000);
  assert.throws(() => parseInviteTtl("0m"), LocalError);
  assert.throws(() => parseInviteTtl("31d"), LocalError);
  assert.throws(() => parseInviteTtl("forever"), LocalError);
});

test("seals and opens offer boxes backward-compatibly without voucher and with voucher", async () => {
  const oldSeed = mlKemGenerateSeed();
  const newSeed = mlKemGenerateSeed();
  const { publicKey } = await mlKemKeypairFromSeed(oldSeed);
  const sigFile = new Uint8Array(randomBytes(200));

  // Empty signals + no voucher => 0 bytes on wire
  const empty = await sealOfferBox(publicKey, [], null);
  assert.equal(empty.signalsCiphertext.length + empty.sealedSignals.length, 0);
  const openedEmpty = await openOfferBox([newSeed, oldSeed], empty.signalsCiphertext, empty.sealedSignals);
  assert.notEqual(openedEmpty, "unreadable");
  if (openedEmpty !== "unreadable") {
    assert.equal(openedEmpty.files.length, 0);
    assert.equal(openedEmpty.voucher, null);
  }

  // Signals only (no voucher) => 100% compatible with legacy openFromKey
  const legacyCompatible = await sealOfferBox(publicKey, [sigFile], null);
  const viaLegacy = await openFromKey([oldSeed], legacyCompatible.signalsCiphertext, legacyCompatible.sealedSignals);
  assert.notEqual(viaLegacy, "unreadable");
  assert.equal((viaLegacy as Uint8Array[]).length, 1);

  // Voucher + 0 signals => sealed inside offer box, opens cleanly via openOfferBox
  const voucherBytes = new Uint8Array(randomBytes(150));
  const withVoucherOnly = await sealOfferBox(publicKey, [], voucherBytes);
  assert.equal(withVoucherOnly.signalsCiphertext.length, 1088);
  const openedVoucherOnly = await openOfferBox(
    [newSeed, oldSeed],
    withVoucherOnly.signalsCiphertext,
    withVoucherOnly.sealedSignals,
  );
  assert.notEqual(openedVoucherOnly, "unreadable");
  if (openedVoucherOnly !== "unreadable") {
    assert.equal(openedVoucherOnly.files.length, 0);
    assert.ok(openedVoucherOnly.voucher && equalBytes(openedVoucherOnly.voucher, voucherBytes));
  }

  // Voucher + signals together
  const both = await sealOfferBox(publicKey, [sigFile], voucherBytes);
  const openedBoth = await openOfferBox([oldSeed], both.signalsCiphertext, both.sealedSignals);
  assert.notEqual(openedBoth, "unreadable");
  if (openedBoth !== "unreadable") {
    assert.equal(openedBoth.files.length, 1);
    assert.ok(equalBytes(openedBoth.files[0] as Uint8Array, sigFile));
    assert.ok(openedBoth.voucher && equalBytes(openedBoth.voucher, voucherBytes));
  }

  // Wrong key returns "unreadable", and malformed ciphertext lengths return "unreadable" without throwing PqCryptoError
  assert.equal(await openOfferBox([newSeed], both.signalsCiphertext, both.sealedSignals), "unreadable");
  assert.equal(await openOfferBox([oldSeed], new Uint8Array(17), both.sealedSignals), "unreadable");
  assert.equal(await openOfferBox([oldSeed], both.signalsCiphertext, new Uint8Array(0)), "unreadable");
});

test("voucher domain never collides with protocol CONTEXTS, enforces strict RFC 8032 (zip215:false), and inspects TTL with skew leeway", async () => {
  assert.equal(Object.prototype.hasOwnProperty.call(CONTEXTS, VOUCHER_CONTEXT), false);

  const inviterSeeds = generateIdentitySeeds();
  const inviter = await signerFromSeeds(inviterSeeds);
  const other = await signerFromSeeds(generateIdentitySeeds());
  const now = 1_800_000_000_000;

  // --ttl 30d minted when client clock is +30s ahead of server/peer clock still passes inspectInviteVoucher
  const maxTtlMinted = signInviteVoucher({
    inviterId: inviter.id,
    edSeed: inviterSeeds.ed,
    maxUses: 2,
    expiresAtMs: now + 30_000 + MAX_TWO_WAY_TTL_MS,
  });
  assert.notEqual(inspectInviteVoucher(maxTtlMinted.wireBytes, inviter.id, now), null);
  assert.equal(inspectInviteVoucher(maxTtlMinted.wireBytes, other.id, now), null);
  assert.equal(inspectInviteVoucher(maxTtlMinted.wireBytes, inviter.id, maxTtlMinted.expiresAtMs), null);
  assert.equal(inspectInviteVoucher(new Uint8Array([1, 2, 3]), inviter.id, now), null);

  // Non-canonical scalar S + L (rejected under zip215:false, accepted under zip215:true)
  const L = (1n << 252n) + 27742317777372353535851937790883648493n;
  const payload = new Uint8Array(
    encodeCbor(["cello-invite-voucher-v1", inviter.id, maxTtlMinted.grantId, "known", 2, BigInt(now + 60_000)]),
  );
  const domain = new TextEncoder().encode("cello-invite-voucher\0");
  const framed = new Uint8Array(domain.length + payload.length);
  framed.set(domain, 0);
  framed.set(payload, domain.length);
  const sig = ed25519.sign(framed, inviterSeeds.ed);
  let s = 0n;
  for (let i = 0; i < 32; i++) s |= BigInt(sig[32 + i] as number) << BigInt(8 * i);
  const sPlusL = s + L;
  const malleableSig = new Uint8Array(sig);
  for (let i = 0; i < 32; i++) malleableSig[32 + i] = Number((sPlusL >> BigInt(8 * i)) & 0xffn);
  const malleableWire = new Uint8Array(encodeCbor([payload, malleableSig]));
  assert.equal(verifyInviteVoucher(malleableWire, inviter.id, inviter.publicIdentity.ed), null);
});
