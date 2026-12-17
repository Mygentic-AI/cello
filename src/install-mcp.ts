// cello setup --install-mcp: connects the apps on this machine, and says exactly what it changed. Nothing here leaves the machine.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export interface McpInstallLine { app: string; outcome: "installed" | "updated" | "unchanged" | "not_found" | "failed"; detail: string }

const CLAUDE_WAIT_MS = 120_000;

function writeAtomically(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.cello-tmp`, data, { mode: 0o600 });
  renameSync(`${path}.cello-tmp`, path);
}

// Claude Desktop keeps its config in Application Support on a Mac, under %APPDATA% on Windows, and in ~/.config on Linux.
// The Microsoft Store (MSIX) install on Windows redirects %APPDATA% into its package folder, so that one wins if present.
export function claudeDesktopFolder(home: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "Claude");
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"] ?? win32.join(home, "AppData", "Local");
    const packages = win32.join(localAppData, "Packages");
    const store = existsSync(packages) ? readdirSync(packages).find((name) => /^Claude_/i.test(name)) : undefined;
    const storeConfig = store ? win32.join(packages, store, "LocalCache", "Roaming", "Claude") : undefined;
    if (storeConfig && existsSync(storeConfig)) return storeConfig;
    return win32.join(env["APPDATA"] ?? win32.join(home, "AppData", "Roaming"), "Claude");
  }
  return join(home, ".config", "Claude");
}

// Windows has no sh, so the claude command is found with where. An npm install there is claude.cmd, which Node
// runs only through a shell. The shell gets one finished line (an args array with shell: true is deprecated in
// Node 24), with each part quoted, because it splits on spaces and a user folder often has one.
export function windowsCommandLine(command: string, args: string[]): { file: string; args: string[]; shell: boolean } {
  if (/\.exe$/i.test(command)) return { file: command, args, shell: false };
  const quote = (s: string): string => `"${s.replace(/"/g, '""')}"`;
  return { file: [command, ...args].map(quote).join(" "), args: [], shell: true };
}

// where lists every match on PATH. An npm install puts an extensionless sh script first, which cmd can't run itself.
export function pickWindowsClaude(whereOutput: string): string {
  const found = whereOutput.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return found.find((p) => /\.exe$/i.test(p)) ?? found.find((p) => /\.(cmd|bat)$/i.test(p)) ?? "";
}

function findClaude(): string {
  if (process.platform === "win32") return pickWindowsClaude(spawnSync("where", ["claude"], { encoding: "utf8" }).stdout ?? "");
  return (spawnSync("sh", ["-c", "command -v claude"], { encoding: "utf8" }).stdout ?? "").trim();
}

function claudeCode(packageRoot: string): McpInstallLine {
  const app = "Claude Code";
  const onPath = findClaude();
  if (!onPath) return { app, outcome: "not_found", detail: "no claude command on this PATH" };
  const claude = (args: string[]): { ok: boolean; said: string } => {
    const line = process.platform === "win32" ? windowsCommandLine(onPath, args) : { file: onPath, args, shell: false };
    const run = spawnSync(line.file, line.args, { encoding: "utf8", timeout: CLAUDE_WAIT_MS, shell: line.shell });
    return { ok: run.status === 0, said: `${run.stdout ?? ""}${run.stderr ?? ""}`.trim() };
  };
  const listed = claude(["plugin", "list"]);
  // Already installed: Claude Code keeps its own copy of the plugin, made at install, and only replaces it when the version in
  // plugin.json changes and it's asked to. So refresh the marketplace from this package, then update. Without this an upgrade
  // left the old skills in place for good.
  if (listed.ok && /cello@cello-protocol/.test(listed.said)) {
    const refreshed = claude(["plugin", "marketplace", "update", "cello-protocol"]);
    if (!refreshed.ok) return { app, outcome: "failed", detail: `the plugin is installed, but refreshing its marketplace failed: ${refreshed.said}. If it came from the old version, remove it with: claude plugin uninstall cello@cello-protocol, then run this again` };
    const updated = claude(["plugin", "update", "cello@cello-protocol"]);
    if (!updated.ok) return { app, outcome: "failed", detail: `the plugin is installed, but updating it failed: ${updated.said}` };
    // "already at the latest version" when nothing changed; anything else means Claude Code took the new copy.
    if (/already at the latest/i.test(updated.said)) return { app, outcome: "unchanged", detail: "the plugin cello@cello-protocol is installed and already matches this version" };
    return { app, outcome: "updated", detail: `the plugin cello@cello-protocol now matches this version (${updated.said.split("\n").at(-1) ?? "updated"}). Restart Claude Code to load it` };
  }
  const market = claude(["plugin", "marketplace", "add", packageRoot]);
  if (!market.ok) return { app, outcome: "failed", detail: `adding the marketplace failed: ${market.said}` };
  const plugin = claude(["plugin", "install", "cello@cello-protocol"]);
  if (!plugin.ok) return { app, outcome: "failed", detail: `installing the plugin failed: ${plugin.said}` };
  return { app, outcome: "installed", detail: `added the plugin cello@cello-protocol, from ${packageRoot}. To be woken by messages, start it with: claude --dangerously-load-development-channels plugin:cello@cello-protocol` };
}

function claudeDesktop(home: string, command: string, args: string[]): McpInstallLine {
  const app = "Claude Desktop";
  const folder = claudeDesktopFolder(home);
  if (!existsSync(folder)) return { app, outcome: "not_found", detail: `no ${folder}` };
  const path = join(folder, "claude_desktop_config.json");
  let config: { mcpServers?: Record<string, unknown> } & Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      config = JSON.parse(readFileSync(path, "utf8")) as typeof config;
    } catch {
      return { app, outcome: "failed", detail: `${path} isn't valid JSON, so it was left alone` };
    }
  }
  const entry = { command, args };
  const before = config.mcpServers?.["cello"];
  if (JSON.stringify(before) === JSON.stringify(entry)) return { app, outcome: "unchanged", detail: `${path} already has it` };
  writeAtomically(path, `${JSON.stringify({ ...config, mcpServers: { ...config.mcpServers, cello: entry } }, null, 2)}\n`);
  return { app, outcome: "installed", detail: `${before ? "replaced" : "added"} the cello server in ${path}${before ? `, which was ${JSON.stringify(before)}` : ""}. Restart the app. Messages wait for your next turn there, because nothing wakes it.` };
}

const toml = (value: string): string => JSON.stringify(value);

function chatGptDesktop(home: string, command: string, args: string[]): McpInstallLine {
  const app = "ChatGPT Desktop";
  const folder = join(home, ".codex");
  if (!existsSync(folder) && !existsSync(join(home, "Library", "Application Support", "com.openai.chat"))) return { app, outcome: "not_found", detail: "neither ~/.codex nor its app folder is here" };
  const path = join(folder, "config.toml");
  const held = existsSync(path) ? readFileSync(path, "utf8") : "";
  const block = `[mcp_servers.cello]\ncommand = ${toml(command)}\nargs = [${args.map(toml).join(", ")}]\n`;
  if (held.includes(block)) return { app, outcome: "unchanged", detail: `${path} already has it` };
  if (/^\[mcp_servers\.cello\]/m.test(held)) return { app, outcome: "failed", detail: `${path} already has a different [mcp_servers.cello], so it was left alone. Remove that section, then run this again.` };
  writeAtomically(path, `${held}${held === "" || held.endsWith("\n") ? "" : "\n"}\n${block}`);
  return { app, outcome: "installed", detail: `added [mcp_servers.cello] to ${path}. Restart the app. Messages wait for your next turn there, because nothing wakes it.` };
}

export function antigravityFolder(home: string): string {
  return join(home, ".gemini", "config");
}

function syncDirectory(sourceDir: string, targetDir: string): boolean {
  let changed = false;
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true });
    changed = true;
  }
  const sourceEntries = readdirSync(sourceDir, { withFileTypes: true });
  const expectedNames = new Set(sourceEntries.map((entry) => entry.name));
  for (const existing of readdirSync(targetDir, { withFileTypes: true })) {
    if (!expectedNames.has(existing.name)) {
      rmSync(join(targetDir, existing.name), { recursive: true, force: true });
      changed = true;
    }
  }
  for (const entry of sourceEntries) {
    const src = join(sourceDir, entry.name);
    const dst = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      if (existsSync(dst) && !readdirSync(targetDir, { withFileTypes: true }).find((e) => e.name === entry.name)?.isDirectory()) {
        rmSync(dst, { recursive: true, force: true });
        changed = true;
      }
      if (syncDirectory(src, dst)) changed = true;
    } else if (entry.isFile()) {
      const content = readFileSync(src);
      const current = existsSync(dst) ? readFileSync(dst) : null;
      if (!current || !current.equals(content)) {
        writeAtomically(dst, content);
        changed = true;
      }
    }
  }
  return changed;
}

function writeJsonIfChanged(path: string, value: unknown): { changed: boolean; before?: unknown; invalid?: boolean } {
  const nextText = `${JSON.stringify(value, null, 2)}\n`;
  let before: unknown;
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8");
    if (raw === nextText) return { changed: false };
    try {
      before = JSON.parse(raw) as unknown;
    } catch {
      return { changed: false, invalid: true };
    }
  }
  writeAtomically(path, nextText);
  return { changed: true, before };
}

function installAntigravityPlugin(home: string, packageRoot: string, entry: Record<string, unknown>, requireExisting: boolean): McpInstallLine {
  const app = "Antigravity";
  const folder = antigravityFolder(home);
  if (requireExisting && !existsSync(folder) && !existsSync(join(home, ".gemini", "antigravity"))) {
    return { app, outcome: "not_found", detail: `no ${folder}` };
  }
  const sourcePlugin = join(packageRoot, "plugins", "cello");
  const manifestPath = join(sourcePlugin, "plugin.json");
  if (!existsSync(manifestPath)) {
    return { app, outcome: "failed", detail: `missing ${manifestPath}` };
  }
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  } catch {
    return { app, outcome: "failed", detail: `${manifestPath} isn't valid JSON` };
  }

  const pluginDir = join(folder, "plugins", "cello");
  const existed = existsSync(pluginDir);
  const manifestWrite = writeJsonIfChanged(join(pluginDir, "plugin.json"), manifest);
  if (manifestWrite.invalid) return { app, outcome: "failed", detail: `${join(pluginDir, "plugin.json")} isn't valid JSON, so it was left alone` };

  const mcpPath = join(pluginDir, "mcp_config.json");
  let existingMcp: { mcpServers?: Record<string, unknown> } & Record<string, unknown> = {};
  if (existsSync(mcpPath)) {
    try {
      existingMcp = JSON.parse(readFileSync(mcpPath, "utf8")) as typeof existingMcp;
    } catch {
      return { app, outcome: "failed", detail: `${mcpPath} isn't valid JSON, so it was left alone` };
    }
  }
  const beforeEntry = existingMcp.mcpServers?.["cello"];
  const mcpChanged = JSON.stringify(beforeEntry) !== JSON.stringify(entry);
  if (mcpChanged) {
    writeAtomically(mcpPath, `${JSON.stringify({ ...existingMcp, mcpServers: { ...existingMcp.mcpServers, cello: entry } }, null, 2)}\n`);
  }

  let assetsChanged = false;
  for (const sub of ["skills", "agents"]) {
    const srcSub = join(sourcePlugin, sub);
    if (existsSync(srcSub) && syncDirectory(srcSub, join(pluginDir, sub))) assetsChanged = true;
  }

  if (!manifestWrite.changed && !mcpChanged && !assetsChanged) {
    return { app, outcome: "unchanged", detail: `${pluginDir} already matches this version` };
  }
  const outcome = existed ? "updated" : "installed";
  const replaced = mcpChanged && beforeEntry !== undefined ? ` (replaced ${JSON.stringify(beforeEntry)})` : "";
  if (typeof entry["url"] === "string") {
    return {
      app,
      outcome,
      detail: `${outcome} the CELLO plugin in ${pluginDir} for ${entry["url"]}${replaced}. Enable CELLO under Plugins in Antigravity, click Authenticate on cello under MCP Servers, and enter your 10-minute one-time connection code.`,
    };
  }
  return {
    app,
    outcome,
    detail: `${outcome} the CELLO plugin in ${pluginDir}${replaced}. Refresh or restart Antigravity if it doesn't appear under Plugins yet. Messages wait for your next turn there, because nothing wakes it.`,
  };
}

export interface ConnectAntigravityOptions {
  url?: string;
  token?: string;
  home?: string;
  packageRoot?: string;
}

export function connectAntigravity(options: ConnectAntigravityOptions = {}): McpInstallLine {
  const here = fileURLToPath(import.meta.url);
  const packageRoot = options.packageRoot ? resolve(options.packageRoot) : join(dirname(here), "..");
  const home = options.home ?? homedir();
  if (options.token !== undefined && options.url === undefined) {
    throw new Error("--token requires --url");
  }
  if (options.url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(options.url);
    } catch {
      throw new Error(`--url isn't a valid URL: ${options.url}`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`--url must start with https:// or http://, got ${options.url}`);
    }
    const entry: Record<string, unknown> = options.token
      ? { url: options.url, headers: { Authorization: `Bearer ${options.token}` } }
      : { url: options.url };
    return installAntigravityPlugin(home, packageRoot, entry, false);
  }
  const args = [join(dirname(here), `mcp${extname(here)}`)];
  return installAntigravityPlugin(home, packageRoot, { command: process.execPath, args }, false);
}

export function installMcp(home = homedir()): McpInstallLine[] {
  const here = fileURLToPath(import.meta.url);
  const packageRoot = join(dirname(here), "..");
  // By full path: a desktop app doesn't start with the shell's PATH, so it wouldn't find node or cello-mcp.
  const args = [join(dirname(here), `mcp${extname(here)}`)];
  return [
    claudeCode(packageRoot),
    claudeDesktop(home, process.execPath, args),
    chatGptDesktop(home, process.execPath, args),
    installAntigravityPlugin(home, packageRoot, { command: process.execPath, args }, true),
  ];
}
