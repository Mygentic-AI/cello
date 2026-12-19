import { toHex } from "../protocol/encode.ts";
import type { Contacts } from "./contacts.ts";
import { verifyInviteVoucher } from "./invite-voucher.ts";
import { logEvent } from "./log.ts";
import type { Store } from "./store.ts";
import { TIER } from "./tiers.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS invite_grants (
  agent_id       BLOB NOT NULL REFERENCES agents(agent_id),
  grant_id       BLOB NOT NULL,
  code           TEXT,
  max_uses       INTEGER NOT NULL CHECK (max_uses >= 1),
  remaining_uses INTEGER NOT NULL CHECK (remaining_uses >= 0),
  expires_at     INTEGER NOT NULL,
  revoked_at     INTEGER,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (agent_id, grant_id)
);
CREATE INDEX IF NOT EXISTS invite_grants_code_idx ON invite_grants(agent_id, code);

CREATE TABLE IF NOT EXISTS invite_grant_redemptions (
  agent_id    BLOB NOT NULL,
  grant_id    BLOB NOT NULL,
  caller_id   BLOB NOT NULL,
  redeemed_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, grant_id, caller_id),
  FOREIGN KEY (agent_id, grant_id) REFERENCES invite_grants(agent_id, grant_id) ON DELETE CASCADE
);
`;

export interface InviteGrantRow {
  agent_id: Uint8Array;
  grant_id: Uint8Array;
  code: string | null;
  max_uses: number;
  remaining_uses: number;
  expires_at: number;
  revoked_at: number | null;
  created_at: number;
}

const PRUNE_GRACE_MS = 31 * 24 * 60 * 60 * 1000; // Prune expired grants 31d after expiry

function normalizeCode(code: string | null): string | null {
  if (code === null) return null;
  const cleaned = code.toUpperCase().replace(/[\s-]+/g, "");
  return /^[2-9A-HJKMNP-Z]{7}$/.test(cleaned) ? cleaned : null;
}

export interface ActiveInviteGrantView {
  grant_id: string;
  code: string | null;
  max_uses: number;
  remaining_uses: number;
  expires_at: string;
  created_at: string;
}

export class InviteGrants {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
    store.exec(SCHEMA);
  }

  get(agentId: Uint8Array, grantId: Uint8Array): InviteGrantRow | undefined {
    return this.#store
      .prepare("SELECT * FROM invite_grants WHERE agent_id = ? AND grant_id = ?")
      .get(agentId, grantId) as InviteGrantRow | undefined;
  }

  pruneExpired(nowMs = Date.now()): void {
    this.#store
      .prepare("DELETE FROM invite_grants WHERE expires_at <= ?")
      .run(nowMs - PRUNE_GRACE_MS);
  }

  listActive(agentId: Uint8Array, nowMs = Date.now()): ActiveInviteGrantView[] {
    const rows = this.#store
      .prepare(
        `SELECT * FROM invite_grants
         WHERE agent_id = ? AND revoked_at IS NULL AND expires_at > ? AND remaining_uses > 0
         ORDER BY created_at DESC`,
      )
      .all(agentId, nowMs) as InviteGrantRow[];
    return rows.map((r) => ({
      grant_id: toHex(new Uint8Array(r.grant_id)),
      code: r.code,
      max_uses: r.max_uses,
      remaining_uses: r.remaining_uses,
      expires_at: new Date(r.expires_at).toISOString(),
      created_at: new Date(r.created_at).toISOString(),
    }));
  }

  record(
    agentId: Uint8Array,
    grant: {
      grantId: Uint8Array;
      code: string | null;
      maxUses: number;
      expiresAtMs: number;
      nowMs?: number;
    },
  ): void {
    const now = grant.nowMs ?? Date.now();
    this.pruneExpired(now);
    const normalized = normalizeCode(grant.code);
    this.#store
      .prepare(
        `INSERT INTO invite_grants (agent_id, grant_id, code, max_uses, remaining_uses, expires_at, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT (agent_id, grant_id) DO UPDATE SET code = COALESCE(excluded.code, invite_grants.code)`,
      )
      .run(agentId, grant.grantId, normalized, grant.maxUses, grant.maxUses, grant.expiresAtMs, now);
  }

  setCode(agentId: Uint8Array, grantId: Uint8Array, code: string): void {
    const normalized = normalizeCode(code);
    if (!normalized) return;
    this.#store
      .prepare("UPDATE invite_grants SET code = ? WHERE agent_id = ? AND grant_id = ?")
      .run(normalized, agentId, grantId);
  }

  removeUnbound(agentId: Uint8Array, grantId: Uint8Array): void {
    this.#store
      .prepare("DELETE FROM invite_grants WHERE agent_id = ? AND grant_id = ? AND code IS NULL")
      .run(agentId, grantId);
  }

  revokeByCode(
    agentId: Uint8Array,
    code: string,
    nowMs = Date.now(),
  ): { revoked: boolean; grantIdHex: string | null } {
    const normalized = normalizeCode(code);
    if (!normalized) return { revoked: false, grantIdHex: null };
    const row = this.#store
      .prepare("SELECT grant_id, revoked_at FROM invite_grants WHERE agent_id = ? AND code = ?")
      .get(agentId, normalized) as { grant_id: Uint8Array; revoked_at: number | null } | undefined;
    if (!row) return { revoked: false, grantIdHex: null };
    const grantIdHex = toHex(new Uint8Array(row.grant_id));
    if (row.revoked_at !== null) return { revoked: false, grantIdHex };
    this.#store
      .prepare("UPDATE invite_grants SET revoked_at = ? WHERE agent_id = ? AND grant_id = ? AND revoked_at IS NULL")
      .run(nowMs, agentId, row.grant_id);
    logEvent("invite.grant_revoked", { agent: toHex(agentId), grant_id: grantIdHex });
    return { revoked: true, grantIdHex };
  }

  revokeByGrantId(agentId: Uint8Array, grantId: Uint8Array, nowMs = Date.now()): boolean {
    const row = this.get(agentId, grantId);
    if (!row || row.revoked_at !== null) return false;
    this.#store
      .prepare("UPDATE invite_grants SET revoked_at = ? WHERE agent_id = ? AND grant_id = ? AND revoked_at IS NULL")
      .run(nowMs, agentId, grantId);
    logEvent("invite.grant_revoked", { agent: toHex(agentId), grant_id: toHex(grantId) });
    return true;
  }

  revokeAll(agentId: Uint8Array, nowMs = Date.now()): string[] {
    const active = this.#store
      .prepare("SELECT grant_id FROM invite_grants WHERE agent_id = ? AND revoked_at IS NULL")
      .all(agentId) as { grant_id: Uint8Array }[];
    if (active.length === 0) return [];
    this.#store
      .prepare("UPDATE invite_grants SET revoked_at = ? WHERE agent_id = ? AND revoked_at IS NULL")
      .run(nowMs, agentId);
    const ids = active.map((r) => toHex(new Uint8Array(r.grant_id)));
    for (const id of ids) logEvent("invite.grant_revoked", { agent: toHex(agentId), grant_id: id });
    return ids;
  }

  /**
   * Read-only preflight check before `governance.admit` and inbound signal-rule evaluation.
   * Never mutates `remaining_uses` or `contacts`, so a session refused by `known` bounds or `signal_rules`
   * never burns a voucher slot or leaves an unauthorized `known` contact row behind.
   */
  canAdmitVoucher(opts: {
    agentId: Uint8Array;
    edPublicKey: Uint8Array;
    callerId: Uint8Array;
    voucherBytes: Uint8Array;
    contacts: Contacts;
    nowMs?: number;
  }): "promotable" | "already_known" | "rejected" {
    const now = opts.nowMs ?? Date.now();
    const verified = verifyInviteVoucher(opts.voucherBytes, opts.agentId, opts.edPublicKey);
    if (!verified || verified.tier !== "known" || verified.expiresAtMs <= now) {
      return "rejected";
    }
    const currentTier = opts.contacts.tierOf(opts.agentId, opts.callerId);
    if (currentTier === TIER.BLOCKED) return "rejected";
    const row = this.get(opts.agentId, verified.grantId);
    if (!row || row.revoked_at !== null || row.expires_at <= now) {
      return "rejected";
    }
    if (currentTier >= TIER.KNOWN) return "already_known";
    const alreadySpent = this.#store
      .prepare("SELECT 1 FROM invite_grant_redemptions WHERE agent_id = ? AND grant_id = ? AND caller_id = ?")
      .get(opts.agentId, verified.grantId, opts.callerId);
    if (alreadySpent) return "rejected";
    if (row.remaining_uses <= 0) return "rejected";
    return "promotable";
  }

  /**
   * Verifies the daemon's own Ed25519 signature over an inbound capability voucher and, if valid,
   * atomically promotes an UNKNOWN caller to KNOWN before `governance.admit` evaluates `bounds.unknown.not_accepting`.
   *
   * Hard guards:
   * - Never lifts a BLOCKED contact.
   * - Never promotes above KNOWN (and never downgrades WHITELISTED or VIP).
   * - Rejects expired, revoked, or exhausted grants.
   * - Idempotent if the caller is already >= KNOWN; refuses re-promotion if the caller previously spent this grant
   *   and was subsequently removed by the operator.
   */
  admitVoucher(opts: {
    agentId: Uint8Array;
    edPublicKey: Uint8Array;
    callerId: Uint8Array;
    voucherBytes: Uint8Array;
    contacts: Contacts;
    nowMs?: number;
  }): "promoted" | "already_known" | "rejected" {
    const now = opts.nowMs ?? Date.now();
    const verified = verifyInviteVoucher(opts.voucherBytes, opts.agentId, opts.edPublicKey);
    if (!verified || verified.tier !== "known" || verified.expiresAtMs <= now) {
      return "rejected";
    }

    return this.#store.transaction(() => {
      const currentTier = opts.contacts.tierOf(opts.agentId, opts.callerId);
      // Hard guard 1: a voucher can never lift a block.
      if (currentTier === TIER.BLOCKED) return "rejected";

      const row = this.get(opts.agentId, verified.grantId);
      if (!row || row.revoked_at !== null || row.expires_at <= now) {
        return "rejected";
      }

      // Already >= KNOWN: idempotent, consumes 0 slots, preserves WHITELISTED/VIP.
      if (currentTier >= TIER.KNOWN) {
        return "already_known";
      }

      const alreadySpent = this.#store
        .prepare("SELECT 1 FROM invite_grant_redemptions WHERE agent_id = ? AND grant_id = ? AND caller_id = ?")
        .get(opts.agentId, verified.grantId, opts.callerId);
      if (alreadySpent) {
        // Previously promoted by this grant and later forgotten by the operator: do not resurrect.
        return "rejected";
      }

      if (row.remaining_uses <= 0) {
        return "rejected";
      }

      this.#store
        .prepare("UPDATE invite_grants SET remaining_uses = remaining_uses - 1 WHERE agent_id = ? AND grant_id = ? AND remaining_uses > 0")
        .run(opts.agentId, verified.grantId);
      this.#store
        .prepare("INSERT INTO invite_grant_redemptions (agent_id, grant_id, caller_id, redeemed_at) VALUES (?, ?, ?, ?)")
        .run(opts.agentId, verified.grantId, opts.callerId, now);
      opts.contacts.put(opts.agentId, opts.callerId, {
        tier: TIER.KNOWN,
        provenance: "invite_voucher",
      });
      logEvent("invite.voucher_admitted", {
        agent: toHex(opts.agentId),
        caller: toHex(opts.callerId),
        grant_id: verified.grantIdHex,
        remaining_uses: row.remaining_uses - 1,
      });
      return "promoted";
    });
  }
}
