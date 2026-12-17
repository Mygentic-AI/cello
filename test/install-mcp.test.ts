import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { antigravityFolder, connectAntigravity, installMcp } from "../src/install-mcp.ts";

test("installMcp skips Antigravity when ~/.gemini/config is absent and installs the plugin when present", () => {
  const emptyHome = mkdtempSync(join(tmpdir(), "cello-agy-empty-"));
  const skipped = installMcp(emptyHome).find((line) => line.app === "Antigravity");
  assert.equal(skipped?.outcome, "not_found");

  const home = mkdtempSync(join(tmpdir(), "cello-agy-"));
  mkdirSync(antigravityFolder(home), { recursive: true });
  const first = installMcp(home).find((line) => line.app === "Antigravity");
  assert.equal(first?.outcome, "installed");

  const pluginDir = join(antigravityFolder(home), "plugins", "cello");
  assert.ok(existsSync(join(pluginDir, "plugin.json")));
  assert.ok(existsSync(join(pluginDir, "skills", "cello", "SKILL.md")));
  assert.ok(existsSync(join(pluginDir, "skills", "cello", "apps", "antigravity.md")));
  assert.ok(existsSync(join(pluginDir, "agents", "cello-receptionist.md")));

  const mcp = JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")) as {
    mcpServers: { cello: { command: string; args: string[] } };
  };
  assert.equal(mcp.mcpServers.cello.command, process.execPath);
  assert.match(mcp.mcpServers.cello.args[0] ?? "", /mcp\.(ts|js)$/);

  const second = installMcp(home).find((line) => line.app === "Antigravity");
  assert.equal(second?.outcome, "unchanged");
});

test("connectAntigravity installs a hosted Streamable HTTP plugin without requiring pre-existing ~/.gemini/config", () => {
  const home = mkdtempSync(join(tmpdir(), "cello-agy-url-"));
  const url = "https://example.hosted.celloprotocol.com/mcp";
  const installed = connectAntigravity({ home, url });
  assert.equal(installed.outcome, "installed");

  const pluginDir = join(antigravityFolder(home), "plugins", "cello");
  const mcp = JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")) as {
    mcpServers: { cello: { url: string; headers?: Record<string, string> } };
  };
  assert.deepEqual(mcp.mcpServers.cello, { url });

  const withToken = connectAntigravity({ home, url, token: "secret-tok" });
  assert.equal(withToken.outcome, "updated");
  const updatedMcp = JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")) as {
    mcpServers: { cello: { url: string; headers?: Record<string, string> } };
  };
  assert.deepEqual(updatedMcp.mcpServers.cello, { url, headers: { Authorization: "Bearer secret-tok" } });
});

test("connectAntigravity rejects invalid URLs and --token without --url", () => {
  assert.throws(() => connectAntigravity({ url: "not-a-url" }), /valid URL/);
  assert.throws(() => connectAntigravity({ url: "ftp://example.com/mcp" }), /https:\/\/ or http:\/\//);
  assert.throws(() => connectAntigravity({ token: "only-token" }), /--token requires --url/);
});

test("cello connect antigravity works from the CLI and rejects bad flags", () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "cello-agy-cli-"));
  const run = spawnSync(process.execPath, [cli, "connect", "antigravity", "--url", "https://example.hosted.celloprotocol.com/mcp"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Antigravity: installed\./);
  assert.ok(existsSync(join(antigravityFolder(home), "plugins", "cello", "mcp_config.json")));

  const bad = spawnSync(process.execPath, [cli, "connect", "antigravity", "--url", "ftp://bad"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });
  assert.equal(bad.status, 2);
});
