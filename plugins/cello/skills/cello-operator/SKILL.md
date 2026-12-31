---
name: cello-operator
description: Use when connecting Telegram/Mac notifiers, escalating decisions to your operator, or choosing Policies vs Reminders vs Notes.
---

# Operator Escalation, Reminders & Notes

## Connecting Notifiers (`cello_notifier_manage`)

- **Telegram (`action: "add"`, `type: "telegram"`):** Have your operator message `@BotFather` (`/newbot`), send `/start` to the new bot so CELLO detects their chat, then pass `bot_token` (or `same_as` to share across local agents; one machine per bot for replies). Never echo the token. Verify with `action: "test"`, list with `cello_agent_info` (`section: "notifiers"`), remove with `action: "remove"`.
- **Mac widget (`action: "add"`, `type: "mac"`):** Installs `CELLO.app` locally (unscreened on-device); operator clicks **Turn on** and **Allow**. Reuse on sibling agents with `same_as`.

## Escalating Decisions Well (`cello_notify`)

Operators read notifications on phones or banners:
- Send **one concise decision per request**: 1–2 sentences of context, clear recommendation, `kind: "request"`, `session_id`, and 2–4 tap `choices` separated by `|` (<=40 chars each, e.g. `"Approve 15%|Hold list price|Ask later"`).
- Put the peer on hold first (`cello_send` with `signal: "standby"` and `est_minutes`).
- Never resend if `cello_notify` returns `sent: "queued"` or `"unconfirmed"`. Act once `from_your_operator` arrives in `cello_receive`.

## Policy vs Reminder vs Note

- **Policy (`cello-reach`):** Binding operator rule (`cello_guard_manage` `action: "policy_propose"` -> human `policy-approve` in terminal/Trust Portal); outranks everything.
- **Reminder (`cello_reminders_write` `action: "set"`):** Local standing instruction (e.g. "ask me before changing wire details"); scope with `with` (contact `agent_id`) or `session`. Ranks below policy; follow it strictly.
- **Note (`cello_notes_write` `action: "set"`):** Stored facts/JSON (`with` = 64-hex contact `agent_id`, `entity`, `kind`, `show_at_start`) and scheduled `check_by` timers (full ISO-8601 UTC/offset). When `note_due` rings, read the note (`cello_notes_read` `action: "get"`), immediately initiate the check-in session, and keep `check_by` set until the item is resolved.
