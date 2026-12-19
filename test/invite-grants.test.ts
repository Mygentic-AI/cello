import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { equalBytes } from "../src/protocol/encode.ts";
import { generateIdentitySeeds, signerFromSeeds } from "../src/protocol/identity.ts";
import { Contacts } from "../src/daemon/contacts.ts";
import { InviteGrants } from "../src/daemon/invite-grants.ts";
import { signInviteVoucher } from "../src/daemon/invite-voucher.ts";
import { Store } from "../src/daemon/store.ts";
import { TIER } from "../src/daemon/tiers.ts";

async function makeHarness() {
  const dir = mkdtempSync(join(tmpdir(), "cello-grants-"));
  const store = new Store(join(dir, "cello.db"));
  const contacts = new Contacts(store);
  const grants = new InviteGrants(store);
  const inviterSeeds = generateIdentitySeeds();
  const inviter = await signerFromSeeds(inviterSeeds);
  store.insertAgent(inviter.id, "Mateusz", inviterSeeds.ed, inviterSeeds.pq);
  return {
    dir,
    store,
    contacts,
    grants,
    inviter,
    inviterSeeds,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("admits single-use voucher once, is idempotent on repeat calls by the same peer, and rejects a 2nd caller", async () => {
  const h = await makeHarness();
  try {
    const jan = await signerFromSeeds(generateIdentitySeeds());
    const karol = await signerFromSeeds(generateIdentitySeeds());
    const now = 1_800_000_000_000;

    const v = signInviteVoucher({
      inviterId: h.inviter.id,
      edSeed: h.inviterSeeds.ed,
      maxUses: 1,
      expiresAtMs: now + 60_000,
    });
    h.grants.record(h.inviter.id, {
      grantId: v.grantId,
      code: "K7QM4TX",
      maxUses: 1,
      expiresAtMs: v.expiresAtMs,
      nowMs: now,
    });

    // Jan arrives as unknown: canAdmitVoucher returns "promotable" WITHOUT mutating remaining_uses or contacts
    assert.equal(h.contacts.tierOf(h.inviter.id, jan.id), TIER.UNKNOWN);
    assert.equal(
      h.grants.canAdmitVoucher({
        agentId: h.inviter.id,
        edPublicKey: h.inviter.publicIdentity.ed,
        callerId: jan.id,
        voucherBytes: v.wireBytes,
        contacts: h.contacts,
        nowMs: now + 500,
      }),
      "promotable",
    );
    assert.equal(h.contacts.tierOf(h.inviter.id, jan.id), TIER.UNKNOWN);
    assert.equal(h.grants.get(h.inviter.id, v.grantId)?.remaining_uses, 1);

    // Jan admitted => promoted to KNOWN, remaining_uses 1 -> 0
    const first = h.grants.admitVoucher({
      agentId: h.inviter.id,
      edPublicKey: h.inviter.publicIdentity.ed,
      callerId: jan.id,
      voucherBytes: v.wireBytes,
      contacts: h.contacts,
      nowMs: now + 1_000,
    });
    assert.equal(first, "promoted");
    assert.equal(h.contacts.tierOf(h.inviter.id, jan.id), TIER.KNOWN);
    assert.equal(h.contacts.get(h.inviter.id, jan.id)?.provenance, "invite_voucher");
    assert.equal(h.grants.get(h.inviter.id, v.grantId)?.remaining_uses, 0);

    // Jan calls a second time carrying the same voucher => idempotent ("already_known"), stays KNOWN
    const repeat = h.grants.admitVoucher({
      agentId: h.inviter.id,
      edPublicKey: h.inviter.publicIdentity.ed,
      callerId: jan.id,
      voucherBytes: v.wireBytes,
      contacts: h.contacts,
      nowMs: now + 2_000,
    });
    assert.equal(repeat, "already_known");

    // Karol presents the forwarded single-use voucher => rejected, stays UNKNOWN
    const secondCaller = h.grants.admitVoucher({
      agentId: h.inviter.id,
      edPublicKey: h.inviter.publicIdentity.ed,
      callerId: karol.id,
      voucherBytes: v.wireBytes,
      contacts: h.contacts,
      nowMs: now + 3_000,
    });
    assert.equal(secondCaller, "rejected");
    assert.equal(h.contacts.tierOf(h.inviter.id, karol.id), TIER.UNKNOWN);

    // If operator explicitly forgets Jan (`contact-remove`), the already-spent voucher cannot re-promote Jan
    h.contacts.remove(h.inviter.id, jan.id);
    assert.equal(
      h.grants.admitVoucher({
        agentId: h.inviter.id,
        edPublicKey: h.inviter.publicIdentity.ed,
        callerId: jan.id,
        voucherBytes: v.wireBytes,
        contacts: h.contacts,
        nowMs: now + 4_000,
      }),
      "rejected",
    );
  } finally {
    h.cleanup();
  }
});

test("hard guards: never unblocks BLOCKED, never downgrades VIP/WHITELISTED, and rejects expired or revoked grants", async () => {
  const h = await makeHarness();
  try {
    const blockedPeer = await signerFromSeeds(generateIdentitySeeds());
    const vipPeer = await signerFromSeeds(generateIdentitySeeds());
    const latePeer = await signerFromSeeds(generateIdentitySeeds());
    const now = 1_800_000_000_000;

    const v = signInviteVoucher({
      inviterId: h.inviter.id,
      edSeed: h.inviterSeeds.ed,
      maxUses: 3,
      expiresAtMs: now + 60_000,
    });
    h.grants.record(h.inviter.id, {
      grantId: v.grantId,
      code: "R8N2P5W",
      maxUses: 3,
      expiresAtMs: v.expiresAtMs,
      nowMs: now,
    });

    // Blocked peer presenting a valid voucher is NEVER lifted and burns 0 slots
    h.contacts.put(h.inviter.id, blockedPeer.id, { tier: TIER.BLOCKED, provenance: "blocked" });
    assert.equal(
      h.grants.admitVoucher({
        agentId: h.inviter.id,
        edPublicKey: h.inviter.publicIdentity.ed,
        callerId: blockedPeer.id,
        voucherBytes: v.wireBytes,
        contacts: h.contacts,
        nowMs: now + 1_000,
      }),
      "rejected",
    );
    assert.equal(h.contacts.tierOf(h.inviter.id, blockedPeer.id), TIER.BLOCKED);
    assert.equal(h.grants.get(h.inviter.id, v.grantId)?.remaining_uses, 3);

    // VIP peer presenting a voucher stays VIP (never downgraded to KNOWN) and burns 0 slots
    h.contacts.put(h.inviter.id, vipPeer.id, { tier: TIER.VIP, provenance: "operator" });
    assert.equal(
      h.grants.admitVoucher({
        agentId: h.inviter.id,
        edPublicKey: h.inviter.publicIdentity.ed,
        callerId: vipPeer.id,
        voucherBytes: v.wireBytes,
        contacts: h.contacts,
        nowMs: now + 2_000,
      }),
      "already_known",
    );
    assert.equal(h.contacts.tierOf(h.inviter.id, vipPeer.id), TIER.VIP);
    assert.equal(h.grants.get(h.inviter.id, v.grantId)?.remaining_uses, 3);

    // Expired voucher rejected
    assert.equal(
      h.grants.admitVoucher({
        agentId: h.inviter.id,
        edPublicKey: h.inviter.publicIdentity.ed,
        callerId: latePeer.id,
        voucherBytes: v.wireBytes,
        contacts: h.contacts,
        nowMs: now + 60_001,
      }),
      "rejected",
    );

    // Revoked grant rejected immediately even before expiry
    const rev = h.grants.revokeByCode(h.inviter.id, "R8N2P5W", now + 5_000);
    assert.equal(rev.revoked, true);
    assert.equal(rev.grantIdHex, v.grantIdHex);
    assert.equal(
      h.grants.admitVoucher({
        agentId: h.inviter.id,
        edPublicKey: h.inviter.publicIdentity.ed,
        callerId: latePeer.id,
        voucherBytes: v.wireBytes,
        contacts: h.contacts,
        nowMs: now + 6_000,
      }),
      "rejected",
    );
  } finally {
    h.cleanup();
  }
});

test("contacts table upgrades existing SQLite DBs with inbound_voucher and clears cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cello-contacts-upgrade-"));
  const dbPath = join(dir, "legacy.db");
  const store1 = new Store(dbPath);
  try {
    // Simulate a legacy contacts table created without inbound_voucher
    store1.exec(`
      CREATE TABLE contacts (
        agent_id BLOB NOT NULL REFERENCES agents(agent_id),
        contact_id BLOB NOT NULL,
        tier INTEGER NOT NULL CHECK (tier BETWEEN 0 AND 4),
        moniker TEXT,
        last_offered_moniker TEXT,
        away_message TEXT,
        provenance TEXT,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (agent_id, contact_id)
      );
    `);
    const meSeeds = generateIdentitySeeds();
    const me = await signerFromSeeds(meSeeds);
    const peer = await signerFromSeeds(generateIdentitySeeds());
    store1.insertAgent(me.id, "Jan", meSeeds.ed, meSeeds.pq);

    const contacts = new Contacts(store1);
    const blob = new Uint8Array([1, 2, 3, 4]);
    contacts.put(me.id, peer.id, { tier: TIER.KNOWN, provenance: "added", inbound_voucher: blob });
    const saved = contacts.get(me.id, peer.id);
    assert.ok(saved?.inbound_voucher && equalBytes(new Uint8Array(saved.inbound_voucher), blob));

    contacts.put(me.id, peer.id, { inbound_voucher: null });
    assert.equal(contacts.get(me.id, peer.id)?.inbound_voucher, null);
  } finally {
    store1.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("record + setCode normalizes codes, listActive surfaces live grants, and pruneExpired removes old expired rows", async () => {
  const h = await makeHarness();
  try {
    const now = 1_800_000_000_000;
    const oldV = signInviteVoucher({
      inviterId: h.inviter.id,
      edSeed: h.inviterSeeds.ed,
      maxUses: 1,
      expiresAtMs: now - 40 * 86_400_000,
    });
    h.grants.record(h.inviter.id, {
      grantId: oldV.grantId,
      code: "2345678",
      maxUses: 1,
      expiresAtMs: oldV.expiresAtMs,
      nowMs: now - 41 * 86_400_000,
    });

    const liveV = signInviteVoucher({
      inviterId: h.inviter.id,
      edSeed: h.inviterSeeds.ed,
      maxUses: 5,
      expiresAtMs: now + 86_400_000,
    });
    h.grants.record(h.inviter.id, {
      grantId: liveV.grantId,
      code: null,
      maxUses: 5,
      expiresAtMs: liveV.expiresAtMs,
      nowMs: now,
    });
    h.grants.setCode(h.inviter.id, liveV.grantId, "k7q-m4tx");

    // Old expired row >31d ago was pruned on record()
    assert.equal(h.grants.get(h.inviter.id, oldV.grantId), undefined);

    const active = h.grants.listActive(h.inviter.id, now + 1_000);
    assert.equal(active.length, 1);
    assert.equal(active[0]?.code, "K7QM4TX");
    assert.equal(active[0]?.remaining_uses, 5);

    const rev = h.grants.revokeByCode(h.inviter.id, "k7q m4tx", now + 2_000);
    assert.equal(rev.revoked, true);
    assert.equal(h.grants.listActive(h.inviter.id, now + 3_000).length, 0);
  } finally {
    h.cleanup();
  }
});
