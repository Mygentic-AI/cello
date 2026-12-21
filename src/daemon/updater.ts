// Background auto-updater for CELLO (@cello-protocol/cli and co-located @cello-protocol/mcp-http).
// Uses Option B: Ed25519-signed release manifest on top of npm distribution, with cross-process locking,
// npm prefix writability preflight, crash-loop blocklisting, and independent mcp-http updates.
import { execFile as execFileCb } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isHostedMode } from "../hosted.ts";
import {
  DEFAULT_MANIFEST_BASE_URL,
  type PackageReleaseEntry,
  type ReleaseManifest,
  type UpdateChannel,
  type VersionPolicyStatus,
  assertRegistryIntegrity,
  compareSemver,
  evaluateVersionPolicy,
  verifyReleaseManifest,
} from "../updater/release-manifest.ts";
import type { ReleaseSigningKey } from "../updater/release-keys.ts";
import { logEvent } from "./log.ts";
import { celloHome, updateBlocklistPath, updateLockPath, updatePendingPath, updateStatePath } from "./paths.ts";

const execFile = promisify(execFileCb);

export const CLI_PACKAGE = "@cello-protocol/cli";
export const MCP_HTTP_PACKAGE = "@cello-protocol/mcp-http";
export const CHECK_INTERVAL_MS = 30 * 60_000;
export const HEALTHY_BOOT_MS = 10_000;

export interface UpdateState {
  lastCheckedAt?: string;
  lastIssuedAt?: string;
  currentVersion?: string;
  latestVersion?: string;
  policyStatus?: VersionPolicyStatus;
  recommendedVersion?: string;
  minVersion?: string;
  lastError?: string;
  permissionWarning?: string;
  lastUpdatedTo?: string;
  lastUpdatedAt?: string;
}

export interface PendingBoot {
  from: string;
  to: string;
  ts: number;
  boots: number;
}

export interface UpdateCheckResult {
  action: "skipped" | "up_to_date" | "updated" | "permission_denied" | "blocked" | "error";
  reason?: string;
  from?: string;
  to?: string;
  mcpHttpUpdatedTo?: string;
  policyStatus?: VersionPolicyStatus;
  recommendedVersion?: string;
  minVersion?: string;
  restartRequired?: boolean;
}

export interface UpdaterDeps {
  home?: string;
  currentVersion?: string;
  channel?: UpdateChannel;
  manifestBaseUrl?: string;
  registryBaseUrl?: string;
  keys?: readonly ReleaseSigningKey[];
  isDevCheckout?: () => boolean;
  isHosted?: () => boolean;
  isDisabled?: () => boolean;
  fetchFn?: typeof fetch;
  runCommand?: (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
  isPrefixWritable?: (prefix: string) => boolean;
  installedMcpHttpVersion?: () => Promise<string | undefined>;
  onRestartNeeded?: () => void;
  now?: () => number;
}

function defaultPackageRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function currentCliVersion(): string {
  const pkg = JSON.parse(readFileSync(join(defaultPackageRoot(), "package.json"), "utf8")) as { version: string };
  return pkg.version;
}

function defaultIsDevCheckout(): boolean {
  return existsSync(join(defaultPackageRoot(), ".git"));
}

function defaultChannel(): UpdateChannel {
  return process.env["CELLO_UPDATE_CHANNEL"] === "beta" ? "beta" : "latest";
}

function defaultManifestBaseUrl(): string {
  return (process.env["CELLO_RELEASE_MANIFEST_URL"] ?? DEFAULT_MANIFEST_BASE_URL).replace(/\/+$/, "");
}

function assertSafeUrl(raw: string): void {
  const parsed = new URL(raw);
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`Refusing insecure manifest/registry URL: ${raw}`);
  }
}

function npmCommand(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

async function defaultRunCommand(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFile(cmd, args, { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 });
  return { stdout: String(stdout), stderr: String(stderr) };
}

function defaultIsPrefixWritable(prefix: string): boolean {
  try {
    accessSync(prefix, constants.W_OK);
    const libModules = join(prefix, "lib", "node_modules");
    if (existsSync(libModules)) accessSync(libModules, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function readJsonFile<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function withUpdateLock<T>(home: string, fn: () => Promise<T>): Promise<T | undefined> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = updateLockPath(home);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      break;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const raw = await readFile(lock, "utf8").catch(() => "");
      const holder = Number(raw.trim());
      if (Number.isInteger(holder) && holder > 0 && !pidAlive(holder)) {
        await rm(lock, { force: true });
        continue;
      }
      return undefined;
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}

export function readUpdateState(home = celloHome()): UpdateState {
  return readJsonFile<UpdateState>(updateStatePath(home), {});
}

export function readBlocklist(home = celloHome()): string[] {
  const raw = readJsonFile<unknown>(updateBlocklistPath(home), []);
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Called at daemon startup. If a previous upgrade boot crashed before marking healthy,
 * record that target version in the blocklist so the updater won't crash-loop into it.
 */
export function recordBootStart(home = celloHome(), currentVersion = currentCliVersion()): { blocklisted?: string } {
  const pendingPath = updatePendingPath(home);
  if (!existsSync(pendingPath)) return {};
  const pending = readJsonFile<PendingBoot | undefined>(pendingPath, undefined);
  if (!pending || typeof pending.to !== "string") {
    rmSync(pendingPath, { force: true });
    return {};
  }
  // If we've already attempted booting this pending upgrade once and it's still pending, blocklist it.
  if (pending.boots >= 1) {
    const list = readBlocklist(home);
    if (!list.includes(pending.to)) {
      list.push(pending.to);
      writeJsonFile(updateBlocklistPath(home), list);
    }
    rmSync(pendingPath, { force: true });
    logEvent("updater.version_blocklisted", { version: pending.to, current: currentVersion });
    return { blocklisted: pending.to };
  }
  writeJsonFile(pendingPath, { ...pending, boots: pending.boots + 1 });
  return {};
}

export function markBootHealthy(home = celloHome()): void {
  const pendingPath = updatePendingPath(home);
  if (existsSync(pendingPath)) {
    rmSync(pendingPath, { force: true });
    logEvent("updater.boot_healthy");
  }
}

async function defaultInstalledMcpHttpVersion(
  runCommand: (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>,
): Promise<string | undefined> {
  try {
    const { stdout } = await runCommand(process.platform === "win32" ? "cello-mcp-http.cmd" : "cello-mcp-http", ["--version"]);
    const trimmed = stdout.trim();
    return /^\d+\.\d+\.\d+/.test(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function fetchText(fetchFn: typeof fetch, url: string): Promise<string> {
  assertSafeUrl(url);
  const res = await fetchFn(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.text();
}

async function fetchRegistryIntegrity(
  fetchFn: typeof fetch,
  registryBaseUrl: string,
  pkgName: string,
  version: string,
): Promise<string | undefined> {
  const encoded = encodeURIComponent(pkgName);
  const url = `${registryBaseUrl.replace(/\/+$/, "")}/${encoded}/${encodeURIComponent(version)}`;
  const raw = await fetchText(fetchFn, url);
  const parsed = JSON.parse(raw) as { dist?: { integrity?: string } };
  return parsed.dist?.integrity;
}

export async function runUpdateCheck(
  deps: UpdaterDeps = {},
  options: { manual?: boolean } = {},
): Promise<UpdateCheckResult> {
  const home = deps.home ?? celloHome();
  const currentVersion = deps.currentVersion ?? currentCliVersion();
  const channel = deps.channel ?? defaultChannel();
  const manifestBaseUrl = (deps.manifestBaseUrl ?? defaultManifestBaseUrl()).replace(/\/+$/, "");
  const registryBaseUrl = (deps.registryBaseUrl ?? "https://registry.npmjs.org").replace(/\/+$/, "");
  const fetchFn = deps.fetchFn ?? fetch;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const isPrefixWritable = deps.isPrefixWritable ?? defaultIsPrefixWritable;
  const isHosted = deps.isHosted ?? isHostedMode;
  const isDisabled = deps.isDisabled ?? (() => process.env["CELLO_DISABLE_AUTOUPDATE"] === "1");
  const isDevCheckout = deps.isDevCheckout ?? defaultIsDevCheckout;
  const now = deps.now ?? Date.now;

  if (!options.manual) {
    if (isHosted()) return { action: "skipped", reason: "hosted_mode" };
    if (isDisabled()) return { action: "skipped", reason: "disabled_by_env" };
    if (isDevCheckout()) return { action: "skipped", reason: "dev_checkout" };
  }

  const locked = await withUpdateLock(home, async (): Promise<UpdateCheckResult> => {
    const prevState = readUpdateState(home);
    const checkedAt = new Date(now()).toISOString();
    let manifest: ReleaseManifest;
    try {
      const [rawJson, sigHex] = await Promise.all([
        fetchText(fetchFn, `${manifestBaseUrl}/${channel}.json`),
        fetchText(fetchFn, `${manifestBaseUrl}/${channel}.json.sig`),
      ]);
      manifest = verifyReleaseManifest(rawJson, sigHex, {
        expectedChannel: channel,
        keys: deps.keys,
        notBeforeIssuedAt: prevState.lastIssuedAt,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      writeJsonFile(updateStatePath(home), { ...prevState, lastCheckedAt: checkedAt, currentVersion, lastError: message });
      logEvent("updater.check_failed", { channel, message });
      return { action: "error", reason: message };
    }

    const cliEntry: PackageReleaseEntry | undefined = manifest.packages[CLI_PACKAGE];
    if (!cliEntry) {
      const message = `Signed manifest is missing ${CLI_PACKAGE}.`;
      writeJsonFile(updateStatePath(home), { ...prevState, lastCheckedAt: checkedAt, lastIssuedAt: manifest.issuedAt, currentVersion, lastError: message });
      return { action: "error", reason: message };
    }

    const policy = evaluateVersionPolicy(currentVersion, cliEntry);
    const baseState: UpdateState = {
      ...prevState,
      lastCheckedAt: checkedAt,
      lastIssuedAt: manifest.issuedAt,
      currentVersion,
      latestVersion: cliEntry.version,
      policyStatus: policy.status,
      recommendedVersion: policy.recommendedVersion,
      minVersion: policy.minVersion,
      lastError: undefined,
    };

    if (policy.status === "current") {
      writeJsonFile(updateStatePath(home), { ...baseState, permissionWarning: undefined });
      return { action: "up_to_date", from: currentVersion, to: cliEntry.version, policyStatus: policy.status };
    }

    const blocklist = readBlocklist(home);
    if (!options.manual && blocklist.includes(cliEntry.version)) {
      const reason = `Version ${cliEntry.version} is blocklisted after a previous failed boot.`;
      writeJsonFile(updateStatePath(home), { ...baseState, lastError: reason });
      return { action: "skipped", reason, from: currentVersion, to: cliEntry.version, policyStatus: policy.status };
    }

    // Verify npm global prefix is writable without sudo before attempting install.
    let prefix = "";
    try {
      const { stdout } = await runCommand(npmCommand(), ["prefix", "-g"]);
      prefix = stdout.trim();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      writeJsonFile(updateStatePath(home), { ...baseState, lastError: `npm prefix -g failed: ${message}` });
      return { action: "error", reason: message };
    }

    if (!prefix || !isPrefixWritable(prefix)) {
      const warning = `Global npm directory (${prefix || "unknown"}) is not writable without sudo. Run: npm install -g ${CLI_PACKAGE}@${cliEntry.version}`;
      writeJsonFile(updateStatePath(home), { ...baseState, permissionWarning: warning });
      logEvent("updater.permission_denied", { prefix, target: cliEntry.version });
      return {
        action: policy.status === "blocked" ? "blocked" : "permission_denied",
        reason: warning,
        from: currentVersion,
        to: cliEntry.version,
        policyStatus: policy.status,
        recommendedVersion: policy.recommendedVersion,
        minVersion: policy.minVersion,
      };
    }

    // Verify npm registry dist.integrity matches the Ed25519-signed manifest hash before installing.
    try {
      const registryIntegrity = await fetchRegistryIntegrity(fetchFn, registryBaseUrl, CLI_PACKAGE, cliEntry.version);
      assertRegistryIntegrity(cliEntry, registryIntegrity);
      await runCommand(npmCommand(), ["install", "-g", `${CLI_PACKAGE}@${cliEntry.version}`]);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      writeJsonFile(updateStatePath(home), { ...baseState, lastError: message });
      logEvent("updater.install_failed", { target: cliEntry.version, message });
      return { action: "error", reason: message, from: currentVersion, to: cliEntry.version, policyStatus: policy.status };
    }

    // Optionally update co-located @cello-protocol/mcp-http in the same loop only if installed and outdated.
    let mcpHttpUpdatedTo: string | undefined;
    const mcpEntry = manifest.packages[MCP_HTTP_PACKAGE];
    if (mcpEntry) {
      const installedMcp = deps.installedMcpHttpVersion
        ? await deps.installedMcpHttpVersion()
        : await defaultInstalledMcpHttpVersion(runCommand);
      if (installedMcp && compareSemver(installedMcp, mcpEntry.version) < 0) {
        try {
          const mcpIntegrity = await fetchRegistryIntegrity(fetchFn, registryBaseUrl, MCP_HTTP_PACKAGE, mcpEntry.version);
          assertRegistryIntegrity(mcpEntry, mcpIntegrity);
          await runCommand(npmCommand(), ["install", "-g", `${MCP_HTTP_PACKAGE}@${mcpEntry.version}`]);
          mcpHttpUpdatedTo = mcpEntry.version;
          logEvent("updater.mcp_http_updated", { from: installedMcp, to: mcpEntry.version });
        } catch (err: unknown) {
          logEvent("updater.mcp_http_failed", { target: mcpEntry.version, message: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    writeJsonFile(updatePendingPath(home), { from: currentVersion, to: cliEntry.version, ts: now(), boots: 0 } satisfies PendingBoot);
    writeJsonFile(updateStatePath(home), {
      ...baseState,
      permissionWarning: undefined,
      lastError: undefined,
      lastUpdatedTo: cliEntry.version,
      lastUpdatedAt: checkedAt,
    });
    logEvent("updater.updated", { from: currentVersion, to: cliEntry.version, mcpHttpUpdatedTo });
    deps.onRestartNeeded?.();
    return {
      action: "updated",
      from: currentVersion,
      to: cliEntry.version,
      mcpHttpUpdatedTo,
      policyStatus: policy.status,
      restartRequired: true,
    };
  });

  if (locked === undefined) {
    return { action: "skipped", reason: "lock_held" };
  }
  return locked;
}

export class DaemonUpdater {
  readonly #deps: UpdaterDeps;
  #bootTimer: NodeJS.Timeout | undefined;
  #interval: NodeJS.Timeout | undefined;

  constructor(deps: UpdaterDeps) {
    this.#deps = deps;
  }

  start(): void {
    const home = this.#deps.home ?? celloHome();
    recordBootStart(home, this.#deps.currentVersion ?? currentCliVersion());
    this.#bootTimer = setTimeout(() => {
      markBootHealthy(home);
      void runUpdateCheck(this.#deps).catch((err: unknown) => {
        logEvent("updater.unhandled", { message: err instanceof Error ? err.message : String(err) });
      });
      this.#interval = setInterval(() => {
        void runUpdateCheck(this.#deps).catch((err: unknown) => {
          logEvent("updater.unhandled", { message: err instanceof Error ? err.message : String(err) });
        });
      }, CHECK_INTERVAL_MS);
      this.#interval.unref();
    }, HEALTHY_BOOT_MS);
    this.#bootTimer.unref();
  }

  stop(): void {
    if (this.#bootTimer) clearTimeout(this.#bootTimer);
    if (this.#interval) clearInterval(this.#interval);
    this.#bootTimer = undefined;
    this.#interval = undefined;
  }
}
