// Background auto-updater for CELLO (@cello-protocol/cli and co-located @cello-protocol/mcp-http).
// Uses Option B: Ed25519-signed release manifest on top of npm distribution, downloading the exact tarball,
// verifying SHA-512 over the downloaded bytes before `npm install -g <verified.tgz>`, with token-owned locking,
// npm prefix writability preflight, crash-loop blocklisting, and independent mcp-http updates.
import { execFile as execFileCb } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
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
import { manifestUserAgent } from "./client-headers.ts";
import { logEvent } from "./log.ts";
import { celloHome, updateBlocklistPath, updateLockPath, updatePendingPath, updateStatePath } from "./paths.ts";

const execFile = promisify(execFileCb);

export const CLI_PACKAGE = "@cello-protocol/cli";
export const MCP_HTTP_PACKAGE = "@cello-protocol/mcp-http";
export const CHECK_INTERVAL_MS = 30 * 60_000;
export const HEALTHY_BOOT_MS = 10_000;
const STALE_EMPTY_LOCK_MS = 30_000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_SIG_BYTES = 1024;
const MAX_TARBALL_BYTES = 50 * 1024 * 1024;

export interface UpdateState {
  lastCheckedAt?: string;
  lastIssuedAtByChannel?: Partial<Record<UpdateChannel, string>>;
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
  action: "skipped" | "up_to_date" | "updated" | "permission_denied" | "prefix_mismatch" | "blocked" | "error";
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
  runningPackageRoot?: string;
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

export function assertSafeUrl(raw: string): URL {
  if (/[\x00-\x1F\x7F]/.test(raw)) {
    throw new Error(`Refusing URL containing control characters: ${JSON.stringify(raw)}`);
  }
  const parsed = new URL(raw);
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing URL containing embedded credentials: ${parsed.origin}`);
  }
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`Refusing insecure manifest/registry URL: ${raw}`);
  }
  return parsed;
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
    if (process.platform === "win32") {
      const modules = join(prefix, "node_modules");
      accessSync(existsSync(modules) ? modules : prefix, constants.W_OK);
      return true;
    }
    const libModules = join(prefix, "lib", "node_modules");
    const binDir = join(prefix, "bin");
    accessSync(existsSync(libModules) ? libModules : prefix, constants.W_OK);
    accessSync(existsSync(binDir) ? binDir : prefix, constants.W_OK);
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
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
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
  const token = `${process.pid}:${randomUUID()}`;
  let acquired = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(`${token}\n`);
      await handle.close();
      acquired = true;
      break;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const raw = await readFile(lock, "utf8").catch(() => "");
      const trimmed = raw.trim();
      const pidPart = trimmed.split(":")[0] ?? "";
      const holder = Number(pidPart);
      if (Number.isInteger(holder) && holder > 0) {
        if (!pidAlive(holder)) {
          await rm(lock, { force: true });
          continue;
        }
        return undefined;
      }
      // Empty or malformed lockfile: only reclaim if stale (older than 30s) to avoid racing a live writer.
      const info = await stat(lock).catch(() => undefined);
      if (info && Date.now() - info.mtimeMs > STALE_EMPTY_LOCK_MS) {
        await rm(lock, { force: true });
        continue;
      }
      return undefined;
    }
  }

  if (!acquired) return undefined;
  try {
    return await fn();
  } finally {
    const current = await readFile(lock, "utf8").catch(() => "");
    if (current.trim() === token) {
      await rm(lock, { force: true });
    }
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
 * Called at the very start of daemon startup (before Store/Engine). If a previous upgrade boot
 * crashed before marking healthy, record that target version in the blocklist so the updater won't crash-loop.
 */
export function recordBootStart(home = celloHome(), currentVersion = currentCliVersion()): { blocklisted?: string } {
  const pendingPath = updatePendingPath(home);
  if (!existsSync(pendingPath)) return {};
  const pending = readJsonFile<PendingBoot | undefined>(pendingPath, undefined);
  if (!pending || typeof pending.to !== "string" || typeof pending.boots !== "number" || !Number.isInteger(pending.boots) || pending.boots < 0) {
    rmSync(pendingPath, { force: true });
    return {};
  }
  // If the daemon booted on a different version (e.g., manual downgrade/upgrade), clear the stale pending marker.
  if (pending.to !== currentVersion) {
    rmSync(pendingPath, { force: true });
    return {};
  }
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
    return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function isPathInsidePrefix(packageRoot: string, prefix: string): boolean {
  const rel = relative(safeRealpath(prefix), safeRealpath(packageRoot));
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel);
}

async function fetchBoundedBytes(
  fetchFn: typeof fetch,
  url: string,
  maxBytes: number,
  headers?: Record<string, string>,
): Promise<Buffer> {
  assertSafeUrl(url);
  const res = await fetchFn(url, { redirect: "error", signal: AbortSignal.timeout(30_000), ...(headers ? { headers } : {}) });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const lenHeader = res.headers.get("content-length");
  if (lenHeader !== null && Number(lenHeader) > maxBytes) {
    throw new Error(`Response from ${url} exceeds size limit (${maxBytes} bytes).`);
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new Error(`Response from ${url} exceeds size limit (${maxBytes} bytes).`);
  }
  return Buffer.from(ab);
}

async function fetchText(
  fetchFn: typeof fetch,
  url: string,
  maxBytes: number,
  headers?: Record<string, string>,
): Promise<string> {
  return (await fetchBoundedBytes(fetchFn, url, maxBytes, headers)).toString("utf8");
}

async function fetchAndVerifyTarball(
  fetchFn: typeof fetch,
  registryBaseUrl: string,
  pkgName: string,
  entry: PackageReleaseEntry,
  tempDir: string,
): Promise<string> {
  const registryOrigin = assertSafeUrl(registryBaseUrl).origin;
  const encoded = encodeURIComponent(pkgName);
  const metaUrl = `${registryBaseUrl.replace(/\/+$/, "")}/${encoded}/${encodeURIComponent(entry.version)}`;
  const rawMeta = await fetchText(fetchFn, metaUrl, MAX_JSON_BYTES);
  const parsed = JSON.parse(rawMeta) as { dist?: { integrity?: string; tarball?: string } };
  assertRegistryIntegrity(entry, parsed.dist?.integrity);

  const tarballUrl = parsed.dist?.tarball;
  if (typeof tarballUrl !== "string" || !tarballUrl) {
    throw new Error(`npm registry metadata for ${pkgName}@${entry.version} is missing dist.tarball.`);
  }
  const parsedTarball = assertSafeUrl(tarballUrl);
  if (parsedTarball.origin !== registryOrigin) {
    throw new Error(`Refusing cross-origin tarball URL (${parsedTarball.origin}); expected ${registryOrigin}.`);
  }

  const bytes = await fetchBoundedBytes(fetchFn, tarballUrl, MAX_TARBALL_BYTES);
  const computedIntegrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  assertRegistryIntegrity(entry, computedIntegrity);

  const safeName = pkgName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const tgzPath = join(tempDir, `${safeName}-${entry.version}.tgz`);
  writeFileSync(tgzPath, bytes, { mode: 0o600 });
  return tgzPath;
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
    const prevIssuedAt = prevState.lastIssuedAtByChannel?.[channel];
    const ua = manifestUserAgent(currentVersion, channel);
    const manifestHeaders = ua ? { "User-Agent": ua } : undefined;
    let manifest: ReleaseManifest;
    try {
      const [rawJson, sigHex] = await Promise.all([
        fetchText(fetchFn, `${manifestBaseUrl}/${channel}.json`, MAX_JSON_BYTES, manifestHeaders),
        fetchText(fetchFn, `${manifestBaseUrl}/${channel}.json.sig`, MAX_SIG_BYTES, manifestHeaders),
      ]);
      manifest = verifyReleaseManifest(rawJson, sigHex, {
        expectedChannel: channel,
        keys: deps.keys,
        notBeforeIssuedAt: prevIssuedAt,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      writeJsonFile(updateStatePath(home), { ...prevState, lastCheckedAt: checkedAt, currentVersion, lastError: message });
      logEvent("updater.check_failed", { channel, message });
      return { action: "error", reason: message };
    }

    const updatedIssuedAtMap: Partial<Record<UpdateChannel, string>> = {
      ...prevState.lastIssuedAtByChannel,
      [channel]: manifest.issuedAt,
    };

    const cliEntry: PackageReleaseEntry | undefined = manifest.packages[CLI_PACKAGE];
    if (!cliEntry) {
      const message = `Signed manifest is missing ${CLI_PACKAGE}.`;
      writeJsonFile(updateStatePath(home), { ...prevState, lastCheckedAt: checkedAt, lastIssuedAtByChannel: updatedIssuedAtMap, currentVersion, lastError: message });
      return { action: "error", reason: message };
    }

    const policy = evaluateVersionPolicy(currentVersion, cliEntry);
    const baseState: UpdateState = {
      ...prevState,
      lastCheckedAt: checkedAt,
      lastIssuedAtByChannel: updatedIssuedAtMap,
      currentVersion,
      latestVersion: cliEntry.version,
      policyStatus: policy.status,
      recommendedVersion: policy.recommendedVersion,
      minVersion: policy.minVersion,
      lastError: undefined,
    };

    const blocklist = readBlocklist(home);
    const cliBlockedByCrash = policy.status !== "current" && !options.manual && blocklist.includes(cliEntry.version);
    const cliNeedsInstall = policy.status !== "current" && !cliBlockedByCrash;

    // Check co-located @cello-protocol/mcp-http independently so mcp-http-only releases still install.
    const mcpEntry = manifest.packages[MCP_HTTP_PACKAGE];
    let installedMcp: string | undefined;
    let mcpNeedsInstall = false;
    if (mcpEntry) {
      try {
        installedMcp = deps.installedMcpHttpVersion
          ? await deps.installedMcpHttpVersion()
          : await defaultInstalledMcpHttpVersion(runCommand);
        if (installedMcp && compareSemver(installedMcp, mcpEntry.version) < 0) {
          mcpNeedsInstall = true;
        }
      } catch (err: unknown) {
        logEvent("updater.mcp_http_probe_failed", { message: err instanceof Error ? err.message : String(err) });
      }
    }

    if (!cliNeedsInstall && !mcpNeedsInstall) {
      if (cliBlockedByCrash) {
        const reason = `Version ${cliEntry.version} is blocklisted after a previous failed boot.`;
        writeJsonFile(updateStatePath(home), { ...baseState, lastError: reason });
        return { action: "skipped", reason, from: currentVersion, to: cliEntry.version, policyStatus: policy.status };
      }
      writeJsonFile(updateStatePath(home), { ...baseState, permissionWarning: undefined });
      return { action: "up_to_date", from: currentVersion, to: cliEntry.version, policyStatus: policy.status };
    }

    // Verify npm global prefix is writable without sudo before downloading or installing.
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
      const targetPkg = cliNeedsInstall ? `${CLI_PACKAGE}@${cliEntry.version}` : `${MCP_HTTP_PACKAGE}@${mcpEntry?.version ?? ""}`;
      const warning = `Global npm directory (${prefix || "unknown"}) is not writable without sudo. Run: npm install -g ${targetPkg}`;
      writeJsonFile(updateStatePath(home), { ...baseState, permissionWarning: warning });
      logEvent("updater.permission_denied", { prefix, target: targetPkg });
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

    // Guard against restart loops when `npm prefix -g` points to a different directory than the running daemon binary
    // (e.g. daemon started from /usr/lib/node_modules while user's npm prefix -g is ~/.npm-global).
    const packageRoot = deps.runningPackageRoot ?? defaultPackageRoot();
    if (cliNeedsInstall && !isDevCheckout() && !isPathInsidePrefix(packageRoot, prefix)) {
      const warning = `Running CELLO from ${packageRoot} outside npm global prefix (${prefix}); auto-update skipped to avoid restart loop. Reinstall from one prefix and re-run: cello daemon enable`;
      writeJsonFile(updateStatePath(home), { ...baseState, permissionWarning: warning });
      logEvent("updater.prefix_mismatch", { packageRoot, prefix, target: `${CLI_PACKAGE}@${cliEntry.version}` });
      return {
        action: policy.status === "blocked" ? "blocked" : "prefix_mismatch",
        reason: warning,
        from: currentVersion,
        to: cliEntry.version,
        policyStatus: policy.status,
        recommendedVersion: policy.recommendedVersion,
        minVersion: policy.minVersion,
      };
    }

    const tempDir = mkdtempSync(join(tmpdir(), "cello-upd-"));
    try {
      if (cliNeedsInstall) {
        try {
          const verifiedTgz = await fetchAndVerifyTarball(fetchFn, registryBaseUrl, CLI_PACKAGE, cliEntry, tempDir);
          await runCommand(npmCommand(), ["install", "-g", verifiedTgz]);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          writeJsonFile(updateStatePath(home), { ...baseState, lastError: message });
          logEvent("updater.install_failed", { target: cliEntry.version, message });
          return { action: "error", reason: message, from: currentVersion, to: cliEntry.version, policyStatus: policy.status };
        }
      }

      let mcpHttpUpdatedTo: string | undefined;
      if (mcpNeedsInstall && mcpEntry) {
        try {
          const verifiedMcpTgz = await fetchAndVerifyTarball(fetchFn, registryBaseUrl, MCP_HTTP_PACKAGE, mcpEntry, tempDir);
          await runCommand(npmCommand(), ["install", "-g", verifiedMcpTgz]);
          mcpHttpUpdatedTo = mcpEntry.version;
          logEvent("updater.mcp_http_updated", { from: installedMcp, to: mcpEntry.version });
        } catch (err: unknown) {
          logEvent("updater.mcp_http_failed", { target: mcpEntry.version, message: err instanceof Error ? err.message : String(err) });
          if (!cliNeedsInstall) {
            const message = err instanceof Error ? err.message : String(err);
            writeJsonFile(updateStatePath(home), { ...baseState, lastError: message });
            return { action: "error", reason: message, from: currentVersion, to: cliEntry.version, policyStatus: policy.status };
          }
        }
      }

      if (cliNeedsInstall) {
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
      }

      // Only mcp-http was updated; daemon does not need to restart.
      writeJsonFile(updateStatePath(home), { ...baseState, permissionWarning: undefined, lastError: undefined });
      return {
        action: "updated",
        from: currentVersion,
        to: currentVersion,
        mcpHttpUpdatedTo,
        policyStatus: policy.status,
        restartRequired: false,
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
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
