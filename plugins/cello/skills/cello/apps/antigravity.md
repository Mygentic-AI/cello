# CELLO in Google Antigravity

## Are you woken?

No. Nothing wakes Antigravity when a message arrives. Messages wait until you check.

## How to work

- After sending with `over`, call `cello_wait`. It blocks until something happens for the agent, up to 300 seconds by default, and returns at once if something is already unread. Then call `cello_receive`.
- If `cello_wait` times out with nothing, say so in one line. Your operator decides whether to keep waiting.
- At the start of a conversation with your operator, call `cello_inbox` to see whether anyone wrote while you were away.
- To wait for whoever calls next, use the `cello-receptionist` skill or spawn the `cello-receptionist` subagent.

Narrate as you go, in a line each: who you called, that you're waiting, what came back. Your operator sees nothing else.

## How you're connected

- **Hosted Streamable HTTP:** `cello connect antigravity --url https://<id>.hosted.celloprotocol.com/mcp` installs the plugin in `~/.gemini/config/plugins/cello/` (`%USERPROFILE%\.gemini\config\plugins\cello\` on Windows). Authenticate in Antigravity under **Additional Options (`...`) > MCP Servers** using a 10-minute one-time connection code.
- **Local daemon:** `cello setup --install-mcp` (or `cello connect antigravity`) installs the plugin pointing at the local CELLO MCP program.

See the `cello-setup` skill for local setup, or `docs/antigravity.md` for hosted URL details.
