// OS service manager integration for the CELLO daemon:
// - macOS: user LaunchAgent (~/Library/LaunchAgents/io.cello.daemon.plist)
// - Linux: user systemd unit (~/.config/systemd/user/cello-daemon.service)
// Solves both auto-start on reboot/login and automatic respawn after a clean upgrade exit.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { celloHome, logPath } from "./paths.ts";

export const MACOS_SERVICE_LABEL = "io.cello.daemon";
export const LINUX_SERVICE_NAME = "cello-daemon.service";

export interface ServiceEnv {
  platform?: NodeJS.Platform;
  userHome?: string;
  celloHome?: string;
  nodePath?: string;
  daemonScript?: string;
  pathEnv?: string;
  uid?: number;
  exec?: (cmd: string, args: string[]) => void;
}

export interface ServiceStatus {
  supported: boolean;
  platform: NodeJS.Platform;
  installed: boolean;
  unitPath?: string;
  label: string;
}

function assertNoControlChars(label: string, value: string): void {
  // Reject XML 1.0 illegal control characters and newlines that could inject directives.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\r\n]/.test(value)) {
    throw new Error(`Invalid control character in ${label}.`);
  }
}

function xmlEscape(label: string, value: string): string {
  assertNoControlChars(label, value);
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

function escapeSystemdExecArg(label: string, value: string): string {
  assertNoControlChars(label, value);
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("%", "%%")
    .replaceAll("$", () => "$$");
  return `"${escaped}"`;
}

function escapeSystemdEnvPair(label: string, key: string, value: string): string {
  assertNoControlChars(label, value);
  const escaped = `${key}=${value}`
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("%", "%%");
  return `"${escaped}"`;
}

function defaultDaemonScript(): string {
  const here = fileURLToPath(import.meta.url);
  return join(dirname(here), `main${extname(here)}`);
}

function defaultExec(cmd: string, args: string[]): void {
  execFileSync(cmd, args, { stdio: "pipe" });
}

export function serviceUnitPath(env: ServiceEnv = {}): string | undefined {
  const platform = env.platform ?? process.platform;
  const home = env.userHome ?? homedir();
  if (platform === "darwin") return join(home, "Library", "LaunchAgents", `${MACOS_SERVICE_LABEL}.plist`);
  if (platform === "linux") return join(home, ".config", "systemd", "user", LINUX_SERVICE_NAME);
  return undefined;
}

export function renderLaunchAgentPlist(env: ServiceEnv = {}): string {
  const home = env.celloHome ?? celloHome();
  const nodePath = env.nodePath ?? process.execPath;
  const daemonScript = env.daemonScript ?? defaultDaemonScript();
  const log = logPath(home);
  const pathEnv = env.pathEnv ?? process.env["PATH"] ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape("label", MACOS_SERVICE_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape("nodePath", nodePath)}</string>
    <string>${xmlEscape("daemonScript", daemonScript)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CELLO_HOME</key>
    <string>${xmlEscape("celloHome", home)}</string>
    <key>PATH</key>
    <string>${xmlEscape("pathEnv", pathEnv)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape("logPath", log)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape("logPath", log)}</string>
</dict>
</plist>
`;
}

export function renderSystemdUnit(env: ServiceEnv = {}): string {
  const home = env.celloHome ?? celloHome();
  const nodePath = env.nodePath ?? process.execPath;
  const daemonScript = env.daemonScript ?? defaultDaemonScript();
  const pathEnv = env.pathEnv ?? process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";

  return `[Unit]
Description=CELLO daemon
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${escapeSystemdExecArg("nodePath", nodePath)} ${escapeSystemdExecArg("daemonScript", daemonScript)}
Environment=${escapeSystemdEnvPair("celloHome", "CELLO_HOME", home)}
Environment=${escapeSystemdEnvPair("pathEnv", "PATH", pathEnv)}
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
}

export function daemonServiceStatus(env: ServiceEnv = {}): ServiceStatus {
  const platform = env.platform ?? process.platform;
  const unitPath = serviceUnitPath(env);
  const label = platform === "darwin" ? MACOS_SERVICE_LABEL : LINUX_SERVICE_NAME;
  if (!unitPath) {
    return { supported: false, platform, installed: false, label };
  }
  return { supported: true, platform, installed: existsSync(unitPath), unitPath, label };
}

function macDomain(env: ServiceEnv): string {
  const uid = env.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  return `gui/${uid}`;
}

export function enableDaemonService(env: ServiceEnv = {}): ServiceStatus {
  const platform = env.platform ?? process.platform;
  const unitPath = serviceUnitPath(env);
  const run = env.exec ?? defaultExec;
  if (!unitPath) {
    throw new Error(`OS service management is not supported on ${platform} yet.`);
  }
  mkdirSync(dirname(unitPath), { recursive: true, mode: 0o755 });
  if (platform === "darwin") {
    writeFileSync(unitPath, renderLaunchAgentPlist(env), { mode: 0o644 });
    const domain = macDomain(env);
    try {
      run("launchctl", ["bootout", `${domain}/${MACOS_SERVICE_LABEL}`]);
    } catch {
      // Not loaded yet.
    }
    run("launchctl", ["bootstrap", domain, unitPath]);
  } else if (platform === "linux") {
    writeFileSync(unitPath, renderSystemdUnit(env), { mode: 0o644 });
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", "--now", LINUX_SERVICE_NAME]);
  }
  return daemonServiceStatus(env);
}

export function disableDaemonService(env: ServiceEnv = {}): ServiceStatus {
  const platform = env.platform ?? process.platform;
  const unitPath = serviceUnitPath(env);
  const run = env.exec ?? defaultExec;
  if (!unitPath) {
    throw new Error(`OS service management is not supported on ${platform} yet.`);
  }
  if (platform === "darwin") {
    const domain = macDomain(env);
    try {
      run("launchctl", ["bootout", `${domain}/${MACOS_SERVICE_LABEL}`]);
    } catch {
      // Already unloaded.
    }
    if (existsSync(unitPath)) unlinkSync(unitPath);
  } else if (platform === "linux") {
    try {
      run("systemctl", ["--user", "disable", "--now", LINUX_SERVICE_NAME]);
    } catch {
      // Already disabled.
    }
    if (existsSync(unitPath)) unlinkSync(unitPath);
    try {
      run("systemctl", ["--user", "daemon-reload"]);
    } catch {
      // Ignore if user systemd bus isn't active.
    }
  }
  return daemonServiceStatus(env);
}

export function stopDaemonService(env: ServiceEnv = {}): boolean {
  const status = daemonServiceStatus(env);
  if (!status.installed) return false;
  const run = env.exec ?? defaultExec;
  if (status.platform === "darwin") {
    try {
      run("launchctl", ["bootout", `${macDomain(env)}/${MACOS_SERVICE_LABEL}`]);
    } catch {
      return false;
    }
    return true;
  }
  if (status.platform === "linux") {
    try {
      run("systemctl", ["--user", "stop", LINUX_SERVICE_NAME]);
    } catch {
      return false;
    }
    return true;
  }
  return false;
}

export function startDaemonService(env: ServiceEnv = {}): boolean {
  const status = daemonServiceStatus(env);
  if (!status.installed || !status.unitPath) return false;
  const run = env.exec ?? defaultExec;
  if (status.platform === "darwin") {
    try {
      run("launchctl", ["bootstrap", macDomain(env), status.unitPath]);
    } catch {
      run("launchctl", ["kickstart", "-k", `${macDomain(env)}/${MACOS_SERVICE_LABEL}`]);
    }
    return true;
  }
  if (status.platform === "linux") {
    run("systemctl", ["--user", "start", LINUX_SERVICE_NAME]);
    return true;
  }
  return false;
}
