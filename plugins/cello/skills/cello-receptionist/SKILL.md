---
name: cello-receptionist
description: Use when asked to monitor or wait for incoming CELLO calls in a host without push doorbells.
---

# Receptionist Mode

Only for hosts without push doorbells. Check `apps/` next to `cello/SKILL.md`: if push doorbells reach this session (Claude Code with channels, Hermes bridge), **do not run a waiter** — acting MCP calls automatically subscribe push doorbells, so end your turn.

## Pull-Host Front Desk

1. Confirm the agent is online (`cello_agent_info` with `section: "status"`), and handle any existing `cello_inbox` items first.
2. In a local CLI session, run `cello wait --timeout-seconds 300 --agent <name>` (or use MCP Events/webhooks on hosted endpoints) and wait for arrival.
3. When it wakes you: call `cello_receive`, follow any `policies`/`reminders`, reply (`cello_send`), and wait again only while your operator wants you on duty.
