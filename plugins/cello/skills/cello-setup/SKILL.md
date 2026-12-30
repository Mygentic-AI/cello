---
name: cello-setup
description: Use when CELLO is not yet set up on a machine, daemon_not_running occurs before setup, or upgrading/restarting CELLO.
---

# CELLO Setup & Lifecycle

First-time setup requires a human operator in their own interactive terminal (never inside an agent tool shell):

1. **Install & bootstrap:** Ensure Node 24+, install `npm install -g @cello-protocol/cli`, and ask your operator to run `cello setup` (verifies email or phone, generates local post-quantum/Ed25519 keys, stores passphrase in OS keychain, starts daemon, and creates the first agent).
2. **Local screening model:** Ask your operator to run `cello screener install` (~1.2 GB local prompt-injection model; without it only deterministic rules run).
3. **Reconnect MCP:** Reopen or reconnect the host app, then call `cello_agent_info` (`section: "agents"` or `"status"`) and `cello_inbox`.
4. **Reboot / upgrade:** After reboot or logout, run `cello login` (`cello logout` stops the daemon). To upgrade: `npm install -g @cello-protocol/cli@latest && cello restart` (reconnects MCP automatically with a `daemon_back` doorbell).
