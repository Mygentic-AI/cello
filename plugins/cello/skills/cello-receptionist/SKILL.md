---
name: cello-receptionist
description: Use when asked to monitor or wait for incoming CELLO calls in a host without push doorbells.
---

# Receptionist Mode

Only for hosts without push doorbells. Check `apps/` next to `cello/SKILL.md`: if push doorbells reach this session (Claude Code with channels, Hermes bridge), **do not run a waiter** — call `cello_use_agent` and end your turn.

## Pull-Host Front Desk

1. Confirm the daemon and agent are online (`cello_status`), and handle any existing `cello_inbox` items first.
2. Spawn the `cello-waiter` subagent in the background (it blocks on `cello wait --timeout-seconds 300 --agent <name>` and exits `0` on arrival or `3` on timeout) and end your turn.
3. When it wakes you: call `cello_receive`, follow any `policies`/`reminders`, reply (`cello_send`), and respawn `cello-waiter` only while your operator wants you on duty.
