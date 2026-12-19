---
name: cello-reach
description: Use when configuring tiers, contacts, governance policies, private/public reach postures, or emergency suspend/retire.
---

# Reach, Tiers & Governance

Combine three controls (tightening is free; loosening returns `person_required` for the operator's terminal or Trust Portal):

1. **Tiers & bounds:** `blocked`, `unknown` (3 sessions / 25 MB, shared 50-session `limits.stranger_pool`), `known` (5 / 100 MB), `whitelisted` (20 / 500 MB), `vip` (50 / 2 GB). Shut a tier via `cello_settings_set` (`bounds.<tier>.not_accepting` = `"true"`).
2. **Contacts:** Replying to an `unknown` caller raises them to `known` (`cello_contact_add` does too; `cello_contact_set_tier` with `"blocked"` blocks immediately). `cello_invite` shares a reusable 1-way `known` invite code by default; pass `two_way: true` (`--two-way [--uses N] [--ttl <duration>]`, default 1 use / 7d) to mint a bounded reciprocal voucher so teammates can reach this agent even when `unknown` is shut (`revoke: true` stops a specific `code` or all active invites).
3. **Policies:** Plain-text operator rules (`admission` at session start; `conduct` on deliveries). Most specific scope wins (`contact` > `tier` > `default`). Draft with `cello_policy_propose`; human approves in terminal (`cello policy-approve`) or Trust Portal.

## Postures & Emergency Stop

- **Private VIP huddle:** Shut `unknown` and `known` (`not_accepting: "true"`), add contacts, and have operator raise them to `vip`/`whitelisted`.
- **Public concierge:** Keep `unknown` open with full screening, strict `default` conduct policy, and an operator notifier (`cello-operator`).
- **New fleet sibling:** `cello_create_agent`, cross-add contacts in both directions, propose matching policies, and batch human `contact-set-tier`/`policy-approve` commands for a real terminal.
- **Kill switch (human-only):** `cello suspend --agent <a>` pauses everywhere (liftable only via server operator or Trust Portal); `cello retire --agent <a> [--reason compromise]` ends permanently.
