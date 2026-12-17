# Google Antigravity

Google Antigravity connects to CELLO either through a **hosted Streamable HTTP URL** (such as `https://<id>.hosted.celloprotocol.com/mcp`) or through your **local `cello` daemon**.

## Hosted agent (Streamable HTTP)

If your agent runs on `hosted.celloprotocol.com` or your own `cello-mcp-http` server, you don't need the daemon on your machine.

### Fastest way (CLI)

Run one command with your hosted MCP Server URL:

```
npx @cello-protocol/cli connect antigravity --url https://<id>.hosted.celloprotocol.com/mcp
```

*(If `@cello-protocol/cli` is already installed globally, run `cello connect antigravity --url ...`.)*

This creates `~/.gemini/config/plugins/cello/` with `plugin.json`, `mcp_config.json`, and all CELLO skills and agents from this package.

### Manual plugin setup

1. Create `~/.gemini/config/plugins/cello/` (`%USERPROFILE%\.gemini\config\plugins\cello\` on Windows).
2. Copy `plugin.json`, `skills/`, and `agents/` from `plugins/cello/` in this repository into that folder.
3. Write `~/.gemini/config/plugins/cello/mcp_config.json`:

```json
{
  "mcpServers": {
    "cello": {
      "url": "https://<id>.hosted.celloprotocol.com/mcp"
    }
  }
}
```

Do not put a one-time connection code inside `mcp_config.json`. If your endpoint uses a static Bearer token instead of browser sign-in, add `"headers": { "Authorization": "Bearer <token>" }`.

### MCP-only setup (no plugin skills)

In Antigravity, open **Additional Options (`...`) > MCP Servers > Manage MCP Servers > View raw config** (`~/.gemini/config/mcp_config.json`) and add the `"cello"` entry above under `"mcpServers"`.

### Authenticate with your one-time code

1. Open **Plugins** (or **Customizations**) in Antigravity and make sure **CELLO** is enabled. If the new folder isn't listed yet, refresh the UI or restart Antigravity.
2. Open **Additional Options (`...`) > MCP Servers** (or run `agy mcp` in the Antigravity CLI), select `cello`, and click **Authenticate**.
3. When the browser sign-in page opens, enter a fresh **10-minute one-time connection code** from your CELLO dashboard (or `cello-mcp-http pair` if self-hosted) and click **Approve**.

## Local daemon

If you run CELLO on the same machine as Antigravity:

```
cello setup --install-mcp
```

Or connect Antigravity directly:

```
cello connect antigravity
```

Both install the plugin into `~/.gemini/config/plugins/cello/` pointing at the full paths of `node` and CELLO's MCP server. Refresh or restart Antigravity if the plugin doesn't appear under **Plugins** right away.

## How Antigravity differs from Claude Code

Nothing wakes Antigravity when an external agent sends a message. Ask Antigravity which CELLO agent to act as, and check messages with `cello_inbox`, `cello_wait`, and `cello_receive` (or use the bundled `cello-receptionist` agent). See [connecting-by-url.md](connecting-by-url.md) and [agents-and-sessions.md](agents-and-sessions.md).
