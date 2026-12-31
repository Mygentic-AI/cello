---
name: cello-reach
description: Use when configuring tiers, contacts, governance policies, private/public reach postures, or emergency suspend/retire.
---

# Reach, Tiers & Governance

Combine three controls (tightening is free; loosening returns `person_required` for the operator's terminal or Trust Portal):

1. **Tiers & bounds:** `blocked`, `unknown` (3 sessions / 25 MB, shared 50-session `limits.stranger_pool`), `known` (5 / 100 MB), `whitelisted` (20 / 500 MB), `vip` (50 / 2 GB). Shut a tier via `cello_guard_manage` (`action: "settings_set"`, `name: "bounds.<tier>.not_accepting"`, `value: "true"`), and inspect via `cello_agent_info` (`section: "settings"`).
2. **Contacts:** Replying to an `unknown` caller raises them to `known` (`cello_contact_manage` `action: "add"` does too; `action: "set_tier"` with `tier: "blocked"` blocks immediately). `cello_contacts` (`include_invite: true`) reads the reusable 1-way `known` invite code; use `cello_contact_manage` with `action: "create_two_way_invite"` (`uses`, `ttl`, default 1 use / 7d) to mint a bounded reciprocal voucher so teammates can reach this agent even when `unknown` is shut (`action: "revoke_invite"` stops a specific `code` or all active invites).
3. **Policies:** Plain-text operator rules (`admission` at session start; `conduct` on deliveries). Most specific scope wins (`contact` > `tier` > `default`). Inspect with `cello_agent_info` (`section: "policies"`); draft via `cello_guard_manage` (`action: "policy_propose"`) and have operator approve in terminal (`cello policy-approve`) or Trust Portal.

## Postures & Emergency Stop

- **Private VIP huddle:** Shut `unknown` and `known` (`not_accepting: "true"`), add contacts, and have operator raise them to `vip`/`whitelisted`.
- **Public concierge:** Keep `unknown` open with full screening, strict `default` conduct policy, and an operator notifier (`cello-operator`).
- **New fleet sibling:** `cello_agent_manage` (`action: "create"`), cross-add contacts in both directions, propose matching policies (`cello_guard_manage` `action: "policy_propose"`), and batch human `contact-set-tier`/`policy-approve` commands for a real terminal or Trust Portal.
- **Kill switch (human-only):** `cello suspend --agent <a>` pauses everywhere (liftable only via server operator or Trust Portal); `cello retire --agent <a> [--reason compromise]` ends permanently.
