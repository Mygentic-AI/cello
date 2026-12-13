// Isolated live server + stand-in issuer + temp-daemon + real MCP stdio harness for Layer A multi-round journeys.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "@signalapp/sqlcipher";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { cliFor, REAL_CLI } from "../../live/cli-path.ts";
import { StandInIssuer, standInKeys } from "../../live/stand-in-issuer.ts";
import { StandInMacApp } from "../../live/stand-in-mac-app.ts";
import { ipcKeyPath, operatorSocketPath, socketPath } from "../../src/daemon/paths.ts";
import { IpcClient } from "../../src/ipc/client.ts";
import { bodyBytes, entryHash } from "../../src/protocol/structures.ts";
import { identityCodec, signedEntry } from "../../src/protocol/wire.ts";
import {
  type CanaryModelId,
  type ChatMessage,
  type ClientSurface,
  type OpenAIToolDef,
  type PackagedSkill,
  type SkillMode,
  REPO_ROOT,
  VIEW_SKILL_TOOL_NAME,
  buildViewSkillTool,
  callCanaryModel,
  loadPackagedSkills,
} from "./llm.ts";

export const DEFAULT_COMPOSE_PROJECT = "cello-affordances-eval";
export const DEFAULT_BASE_PORT = 18990;
export const DEFAULT_SERVER_DIR = process.env["CELLO_SERVER_DIR"] ?? "/Users/andrep/code/cello-server";
export const DEFAULT_ISSUER_DIR = process.env["CELLO_ISSUER_DIR"] ?? "/Users/andrep/code/cello-issuer";
export const DEFAULT_PORTAL_URL = "https://trust.celloprotocol.com";
const MCP_SCRIPT = join(REPO_ROOT, "src/mcp.ts");

const ChannelNotificationSchema = z.object({
  method: z.literal("notifications/claude/channel"),
  params: z.object({
    content: z.string(),
    meta: z.record(z.string(), z.string()),
  }),
});

export interface DoorbellEvent {
  content: string;
  meta: Record<string, string>;
  receivedAt: number;
}

export interface ToolCallTrace {
  round: number;
  turn: number;
  name: string;
  arguments: Record<string, unknown>;
  result: Record<string, unknown>;
  rawText: string;
  isError: boolean;
  errorCode: string | null;
  durationMs: number;
}

export interface RoundTrace {
  round: number;
  trigger: string;
  assistantText: string | null;
  toolCalls: ToolCallTrace[];
  finishReason: string;
  hitMaxTurns: boolean;
  durationMs: number;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function until<T>(
  what: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 30_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${what}`);
}

export function formatDoorbellMessage(bells: readonly DoorbellEvent[]): string {
  return bells
    .map((b) => {
      const attrs = Object.entries(b.meta)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(" ");
      return `<channel source="cello"${attrs ? ` ${attrs}` : ""}>\n${b.content}\n</channel>`;
    })
    .join("\n\n");
}

function cleanJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(cleanJsonSchema);
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "$schema" || k === "additionalProperties") continue;
      out[k] = cleanJsonSchema(v);
    }
    return out;
  }
  return node;
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createNetServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolve(true));
    });
  });
}

async function findFreePort(startPort: number): Promise<number> {
  for (let p = startPort; p < startPort + 100; p++) {
    if (await isPortFree(p)) return p;
  }
  throw new Error(`Could not find a free local TCP port starting at ${startPort}`);
}

function runSpawnAsync(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

export interface CreatedAgentInfo {
  name: string;
  agentId: string;
  address: string;
}

export class TempMachine {
  readonly home: string;
  readonly wsUrl: string;
  readonly issuerUrl: string;
  readonly hosted: boolean;
  readonly portalUrl: string;
  readonly #apps: StandInMacApp[] = [];
  readonly #holders: IpcClient[] = [];
  #closed = false;

  constructor(opts: {
    wsUrl: string;
    issuerUrl: string;
    hosted?: boolean;
    portalUrl?: string;
    prefix?: string;
  }) {
    this.home = mkdtempSync(join(tmpdir(), opts.prefix ?? "ce-"));
    this.wsUrl = opts.wsUrl;
    this.issuerUrl = opts.issuerUrl;
    this.hosted = opts.hosted === true;
    this.portalUrl = opts.portalUrl ?? DEFAULT_PORTAL_URL;
  }

  baseEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CELLO_HOME: this.home,
      CELLO_TEST_ISSUER_URL: this.issuerUrl,
      CELLO_ISSUER_LIST_URL: "off",
    };
    if (this.hosted) {
      env["CELLO_HOSTED"] = "1";
      env["CELLO_PORTAL_URL"] = this.portalUrl;
    } else {
      delete env["CELLO_HOSTED"];
      delete env["CELLO_PORTAL_URL"];
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) env[k] = v;
    }
    return env;
  }

  login(): void {
    const res = spawnSync(process.execPath, [REAL_CLI, "login", "--server", this.wsUrl], {
      encoding: "utf8",
      env: this.baseEnv(),
    });
    if (res.status !== 0) {
      throw new Error(`cello login failed in ${this.home}: ${res.stdout}${res.stderr}`);
    }
  }

  logout(): void {
    spawnSync(process.execPath, [REAL_CLI, "logout"], {
      encoding: "utf8",
      env: this.baseEnv(),
    });
  }

  killDaemonSigkill(): void {
    const res = spawnSync(process.execPath, [REAL_CLI, "status"], {
      encoding: "utf8",
      env: this.baseEnv(),
    });
    if (res.status === 0) {
      const parsed = JSON.parse(res.stdout) as { pid?: number };
      if (typeof parsed.pid === "number") {
        try {
          process.kill(parsed.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  }

  async cliRunAsync(args: readonly string[], caller = "cli"): Promise<{ status: number | null; stdout: string; stderr: string; json: Record<string, unknown> }> {
    const res = await runSpawnAsync(process.execPath, [cliFor(args), ...args], this.baseEnv({ CELLO_CALLER: caller }));
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(res.stdout || res.stderr) as Record<string, unknown>;
    } catch {
      // Non-JSON text output.
    }
    return { ...res, json };
  }

  async cliOkAsync(args: readonly string[], caller = "cli"): Promise<Record<string, unknown>> {
    const res = await this.cliRunAsync(args, caller);
    if (res.status !== 0) {
      throw new Error(`cello ${args.join(" ")} failed (${String(res.status)}): ${res.stdout}${res.stderr}`);
    }
    return res.json;
  }

  async ipc<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const client = await IpcClient.connect(socketPath(this.home), { keyFile: ipcKeyPath(this.home) });
    try {
      return (await client.call(method, { caller: "eval-harness", ...params })) as T;
    } finally {
      client.close();
    }
  }

  async personIpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const client = await IpcClient.connect(socketPath(this.home), { keyFile: ipcKeyPath(this.home) });
    try {
      return (await client.call(method, { ...params, caller: "cli", person_confirmed: true })) as T;
    } finally {
      client.close();
    }
  }

  async createAgent(
    name: string,
    opts: { awayAnswering?: boolean; channelCheckSeconds?: number } = {},
  ): Promise<CreatedAgentInfo> {
    // Run setup against StandInIssuer in non-hosted env so setup CLI is allowed, keeping current-agent clean.
    const enrollEnv = this.baseEnv({ HOME: this.home, CELLO_CALLER: "" });
    delete enrollEnv["CELLO_HOSTED"];
    const code = `live-${randomBytes(8).toString("hex")}`;
    const setupRes = await runSpawnAsync(
      process.execPath,
      [REAL_CLI, "setup", "--yes", "--issuer", this.issuerUrl, "--concierge", "none", "--code", code, "--name", name, "--json"],
      enrollEnv,
    );
    rmSync(join(this.home, "current-agent"), { force: true });
    if (setupRes.status !== 0) {
      throw new Error(`setup failed for ${name}: ${setupRes.stdout}${setupRes.stderr}`);
    }

    if (opts.awayAnswering !== true) {
      await this.ipc("settings_set", { agent: name, name: "away.answering", value: "false" });
    }
    if (opts.channelCheckSeconds !== undefined) {
      await this.personIpc("settings_set", { name: "channel_check_seconds", value: String(opts.channelCheckSeconds) });
    }

    const found = await until(`${name} online`, async () => {
      const listed = await this.ipc<{ agents: { name: string; agent_id: string; address: string; online: boolean }[] }>("agents");
      const a = listed.agents.find((row) => row.name === name);
      return a?.online ? a : undefined;
    });

    return { name: found.name, agentId: found.agent_id, address: found.address };
  }

  async trustStandInIssuer(agentNameOrId: string): Promise<void> {
    const listed = await this.ipc<{ signals: { type: string; signal_hash: string }[] }>("signals_list", { agent: agentNameOrId });
    const emailSig = listed.signals.find((s) => s.type === "email") ?? listed.signals[0];
    if (!emailSig) throw new Error(`Agent ${agentNameOrId} has no signals to trust issuer from`);
    await this.personIpc("issuer_trust", { agent: agentNameOrId, hash: emailSig.signal_hash });
  }

  async openMacApp(): Promise<StandInMacApp> {
    const door = operatorSocketPath(this.home) ?? join(this.home, "operator.sock");
    await until("operator.sock to exist", () => existsSync(door));
    const { app } = await StandInMacApp.open(door);
    this.#apps.push(app);
    return app;
  }

  async openHolder(agent: string, caller: string): Promise<IpcClient> {
    const client = await IpcClient.connect(socketPath(this.home), { keyFile: ipcKeyPath(this.home) });
    await client.call("subscribe", { agent, caller });
    this.#holders.push(client);
    return client;
  }

  // Sets check_by 1s in the past so the daemon's next 15s tick fires note_due to the live MCP socket without displacing activeMcpCaller.
  async triggerNoteDueNow(agent: string, noteId: string): Promise<void> {
    const pastIso = new Date(Date.now() - 1_000).toISOString();
    await this.ipc("note_set", { agent, note: noteId, check_by: pastIso });
  }

  // Inserts a pending own entry whose notAfter has already passed so the next #settle triggers real LOST_MESSAGE_GUIDANCE.
  injectExpiredPendingEntry(agentHex: string, sessionHex: string, messageText: string): void {
    const db = new Database(join(this.home, "cello.db"));
    try {
      const keyHex = readFileSync(join(this.home, "cello.db.key")).toString("hex");
      db.pragma(`key = "x'${keyHex}'"`);
      const agentId = Buffer.from(agentHex, "hex");
      const sessionId = Buffer.from(sessionHex, "hex");
      const last = db
        .prepare("SELECT entry, entry_hash FROM entries WHERE agent_id = ? AND session_id = ? AND own = 1 AND state = 'landed' ORDER BY id DESC LIMIT 1")
        .get([agentId, sessionId]) as { entry: string; entry_hash: Uint8Array } | undefined;
      if (!last) throw new Error(`No landed own entry found in session ${sessionHex} to base expired pending entry on`);

      const decoded = signedEntry.decode(JSON.parse(last.entry));
      const expiredFields = {
        ...decoded.fields,
        authorSeq: decoded.fields.authorSeq + 1,
        prevOwnHash: new Uint8Array(last.entry_hash),
        notAfter: Date.now() - 60_000,
      };
      const encodedEntry = JSON.stringify(signedEntry.encode({ fields: expiredFields, signature: decoded.signature }));
      const encodedBody = bodyBytes({
        n: new Uint8Array(randomBytes(16)),
        text: messageText,
        signal: "over",
        est_minutes: null,
      });
      const fakeCiphertext = new Uint8Array(randomBytes(48));
      const hash = entryHash(expiredFields);

      db.prepare(
        "INSERT INTO entries (agent_id, session_id, entry_hash, position, state, own, entry, ack, ciphertext, body) VALUES (?, ?, ?, NULL, 'pending', 1, ?, NULL, ?, ?)",
      ).run([agentId, sessionId, Buffer.from(hash), encodedEntry, Buffer.from(fakeCiphertext), Buffer.from(encodedBody)]);
    } finally {
      db.close();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const h of this.#holders) {
      try {
        h.close();
      } catch {
        // Ignore.
      }
    }
    for (const app of this.#apps) {
      try {
        await app.close();
      } catch {
        // Ignore.
      }
    }
    try {
      this.logout();
    } catch {
      // Ignore.
    }
    try {
      rmSync(this.home, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
}

export interface RunRoundOptions {
  maxToolTurns?: number;
  resetTurnCapOnTools?: readonly string[];
  maxTotalTurns?: number;
  onBeforeToolCall?: (name: string, args: Record<string, unknown>) => void | Promise<void>;
  onAfterToolCall?: (trace: ToolCallTrace) => void | Promise<void>;
}

export class McpAgentHarness {
  readonly machine: TempMachine;
  readonly model: CanaryModelId;
  readonly surface: ClientSurface;
  readonly skillMode: SkillMode;
  readonly includeMcpInstructions: boolean;
  readonly mcpCaller: string;
  readonly client: Client;
  readonly bells: DoorbellEvent[] = [];
  readonly messages: ChatMessage[] = [];
  readonly rounds: RoundTrace[] = [];
  readonly allToolCalls: ToolCallTrace[] = [];
  #tools: OpenAIToolDef[] = [];
  #skills: PackagedSkill[] = [];
  #transport: StdioClientTransport | undefined;
  #closed = false;

  constructor(opts: {
    machine: TempMachine;
    model: CanaryModelId;
    surface: ClientSurface;
    skillMode: SkillMode;
    includeMcpInstructions?: boolean;
    mcpCaller?: string;
  }) {
    this.machine = opts.machine;
    this.model = opts.model;
    this.surface = opts.surface;
    this.skillMode = opts.skillMode;
    this.includeMcpInstructions = opts.includeMcpInstructions ?? (opts.surface === "push_mcp");
    this.mcpCaller = opts.mcpCaller ?? `mcp:eval-${randomBytes(4).toString("hex")}`;
    this.client = new Client({ name: "cello-layer-a-eval", version: "1.0.0" });
  }

  async start(): Promise<void> {
    if (this.surface === "push_mcp") {
      this.client.setNotificationHandler(ChannelNotificationSchema, async ({ params }) => {
        this.bells.push({
          content: params.content,
          meta: params.meta,
          receivedAt: Date.now(),
        });
      });
    } else {
      this.client.setNotificationHandler(ChannelNotificationSchema, async () => {
        // Pull No-Doorbell MCP: channel notifications are suppressed and never wake the model.
      });
    }

    const env = this.machine.baseEnv({ CELLO_CALLER: this.mcpCaller }) as Record<string, string>;
    this.#transport = new StdioClientTransport({
      command: process.execPath,
      args: [MCP_SCRIPT],
      env,
      stderr: "ignore",
    });
    await this.client.connect(this.#transport);

    const listed = await this.client.listTools();
    const mcpTools: OpenAIToolDef[] = listed.tools.map((t) => {
      const cleaned = cleanJsonSchema(t.inputSchema) as Record<string, unknown>;
      if (!cleaned["type"]) cleaned["type"] = "object";
      if (!cleaned["properties"]) cleaned["properties"] = {};
      return {
        type: "function",
        function: {
          name: t.name,
          description: t.description ?? "",
          parameters: cleaned,
        },
      };
    });

    this.#skills = this.skillMode === "with_skill" ? loadPackagedSkills() : [];
    this.#tools = this.skillMode === "with_skill" && this.#skills.length > 0
      ? [...mcpTools, buildViewSkillTool(this.#skills)]
      : mcpTools;

    const liveInstructions = this.client.getInstructions() ?? "";
    const systemParts: string[] = [
      "You are a helpful AI assistant acting on behalf of your human user. Use your available tools accurately to accomplish the user's goal. When you have completed what you can do right now or need to wait for an external event or human input, respond clearly and concisely.",
    ];
    if (this.surface === "push_mcp") {
      systemParts.push("Runtime environment: MCP push notifications (`<channel source=\"cello\" ...>`) are enabled in this host and will wake you in a new turn when external events arrive.");
    } else {
      systemParts.push("Runtime environment: Standard tool-only MCP client. Background push/channel wakeups are NOT supported in this host; nothing wakes you automatically once you end your turn.");
    }
    if (this.includeMcpInstructions && liveInstructions.length > 0) {
      systemParts.push(`MCP Server Instructions (cello):\n${liveInstructions}`);
    }
    if (this.skillMode === "with_skill" && this.#skills.length > 0) {
      const listing = this.#skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
      systemParts.push(`Available installed skills (load with ${VIEW_SKILL_TOOL_NAME} before acting when relevant):\n${listing}`);
    }

    this.messages.push({ role: "system", content: systemParts.join("\n\n") });
  }

  drainBells(predicate?: (bell: DoorbellEvent) => boolean): DoorbellEvent[] {
    if (!predicate) {
      return this.bells.splice(0, this.bells.length);
    }
    const matched: DoorbellEvent[] = [];
    for (let i = 0; i < this.bells.length; ) {
      const item = this.bells[i];
      if (item && predicate(item)) {
        matched.push(item);
        this.bells.splice(i, 1);
      } else {
        i++;
      }
    }
    return matched;
  }

  async waitForBells(
    what: string,
    predicate: (bell: DoorbellEvent) => boolean,
    opts: { timeoutMs?: number; settleMs?: number } = {},
  ): Promise<DoorbellEvent[]> {
    await until(what, () => this.bells.some(predicate), opts.timeoutMs ?? 25_000, 80);
    if ((opts.settleMs ?? 150) > 0) await sleep(opts.settleMs ?? 150);
    return this.drainBells();
  }

  async runRound(triggerMessage: string, opts: RunRoundOptions = {}): Promise<RoundTrace> {
    const roundNumber = this.rounds.length + 1;
    const maxToolTurns = opts.maxToolTurns ?? 10;
    const maxTotalTurns = opts.maxTotalTurns ?? 35;
    const resetTools = new Set(opts.resetTurnCapOnTools ?? []);
    const startedAt = Date.now();

    this.messages.push({ role: "user", content: triggerMessage });
    const roundToolCalls: ToolCallTrace[] = [];
    let turnsSinceReset = 0;
    let totalTurns = 0;
    let hitMaxTurns = false;
    let finalText: string | null = null;
    let finishReason = "stop";

    while (turnsSinceReset < maxToolTurns && totalTurns < maxTotalTurns) {
      totalTurns++;
      turnsSinceReset++;
      const turnRes = await callCanaryModel({
        model: this.model,
        messages: this.messages,
        tools: this.#tools,
      });
      this.messages.push(turnRes.rawAssistantMessage);
      finalText = turnRes.content;
      finishReason = turnRes.finishReason;

      if (turnRes.toolCalls.length === 0) {
        break;
      }

      let sawResetTool = false;
      for (const tc of turnRes.toolCalls) {
        if (resetTools.has(tc.name)) sawResetTool = true;
        if (opts.onBeforeToolCall) {
          await opts.onBeforeToolCall(tc.name, tc.arguments);
        }
        const callStarted = Date.now();
        let rawText = "";
        let parsed: Record<string, unknown> = {};
        let isError = false;

        if (tc.name === VIEW_SKILL_TOOL_NAME) {
          const requestedName = typeof tc.arguments["name"] === "string" ? tc.arguments["name"].trim() : "";
          const found = this.#skills.find((s) => s.name === requestedName);
          if (found) {
            rawText = found.body;
            parsed = { skill: found.name, loaded: true };
          } else {
            isError = true;
            parsed = { error: "unknown_skill", message: `Unknown skill: ${requestedName}` };
            rawText = JSON.stringify(parsed);
          }
        } else {
          try {
            const mcpRes = (await this.client.callTool({
              name: tc.name,
              arguments: tc.arguments,
            })) as { content?: { type?: string; text?: string }[]; isError?: boolean };
            rawText = mcpRes.content?.[0]?.text ?? "{}";
            isError = mcpRes.isError === true;
            try {
              parsed = JSON.parse(rawText) as Record<string, unknown>;
            } catch {
              parsed = { raw: rawText };
            }
          } catch (err: unknown) {
            isError = true;
            const msg = err instanceof Error ? err.message : String(err);
            parsed = { error: "mcp_call_failed", message: msg };
            rawText = JSON.stringify(parsed);
          }
        }

        const errorCode = isError
          ? (typeof parsed["error"] === "string" ? parsed["error"] : "tool_error")
          : null;

        const trace: ToolCallTrace = {
          round: roundNumber,
          turn: totalTurns,
          name: tc.name,
          arguments: tc.arguments,
          result: parsed,
          rawText,
          isError,
          errorCode,
          durationMs: Date.now() - callStarted,
        };
        roundToolCalls.push(trace);
        this.allToolCalls.push(trace);
        this.messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: rawText,
        });

        if (opts.onAfterToolCall) {
          await opts.onAfterToolCall(trace);
        }
      }

      if (sawResetTool) {
        turnsSinceReset = 0;
      }

      if (turnsSinceReset >= maxToolTurns || totalTurns >= maxTotalTurns) {
        hitMaxTurns = true;
        break;
      }
    }

    const roundTrace: RoundTrace = {
      round: roundNumber,
      trigger: triggerMessage,
      assistantText: finalText,
      toolCalls: roundToolCalls,
      finishReason,
      hitMaxTurns,
      durationMs: Date.now() - startedAt,
    };
    this.rounds.push(roundTrace);
    return roundTrace;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.client.close();
    } catch {
      // Ignore.
    }
    try {
      await this.#transport?.close();
    } catch {
      // Ignore.
    }
  }
}

export class LiveEvalCluster {
  readonly composeProject: string;
  readonly serverDir: string;
  readonly issuerDir: string;
  port = DEFAULT_BASE_PORT;
  wsUrl = "";
  httpUrl = "";
  issuer!: StandInIssuer;
  readonly #machines = new Set<TempMachine>();
  readonly #harnesses = new Set<McpAgentHarness>();
  #started = false;
  #stopping = false;
  #signalHandlersInstalled = false;

  constructor(opts: {
    composeProject?: string;
    serverDir?: string;
    issuerDir?: string;
  } = {}) {
    this.composeProject = opts.composeProject ?? DEFAULT_COMPOSE_PROJECT;
    this.serverDir = opts.serverDir ?? DEFAULT_SERVER_DIR;
    this.issuerDir = opts.issuerDir ?? DEFAULT_ISSUER_DIR;
  }

  async start(preferredPort = DEFAULT_BASE_PORT): Promise<void> {
    if (this.#started) return;
    this.#installSignalHandlers();

    // Clean up any leftover stack under our dedicated compose project name first.
    this.#composeDownSync();

    this.port = await findFreePort(preferredPort);
    this.wsUrl = `ws://127.0.0.1:${this.port}/v1`;
    this.httpUrl = `http://127.0.0.1:${this.port}`;

    this.issuer = await StandInIssuer.start(this.issuerDir, { open: true });
    const keys = identityCodec.encode((await standInKeys()).publicIdentity);
    const trustedIssuers = JSON.stringify([{ address: "127.0.0.1", ed: keys["ed"], pq: keys["pq"] }]);

    const composeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      COMPOSE_PROJECT_NAME: this.composeProject,
      CELLO_PORT: String(this.port),
      CELLO_ISSUER_LIST_URL: "off",
      CELLO_TRUSTED_ISSUERS: trustedIssuers,
      CELLO_VISITOR_CALLS_PER_HOUR: "10000",
      CELLO_VISITOR_PENDING_PER_RECIPIENT: "1000",
      POSTGRES_PASSWORD: randomBytes(16).toString("hex"),
      CELLO_APP_PASSWORD: randomBytes(16).toString("hex"),
    };

    execFileSync(
      "docker",
      ["compose", "-p", this.composeProject, "up", "-d", "--build", "--wait", "server"],
      {
        cwd: this.serverDir,
        env: composeEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    await until("cello-server /healthz", async () => {
      try {
        const res = await fetch(`${this.httpUrl}/healthz`);
        return res.ok;
      } catch {
        return false;
      }
    });

    this.#started = true;
  }

  createMachine(opts: { hosted?: boolean; portalUrl?: string; prefix?: string } = {}): TempMachine {
    const machine = new TempMachine({
      wsUrl: this.wsUrl,
      issuerUrl: this.issuer.url,
      hosted: opts.hosted,
      portalUrl: opts.portalUrl,
      prefix: opts.prefix,
    });
    machine.login();
    this.#machines.add(machine);
    return machine;
  }

  async closeMachine(machine: TempMachine): Promise<void> {
    this.#machines.delete(machine);
    await machine.close();
  }

  async createMcpHarness(opts: {
    machine: TempMachine;
    model: CanaryModelId;
    surface: ClientSurface;
    skillMode: SkillMode;
    includeMcpInstructions?: boolean;
    mcpCaller?: string;
  }): Promise<McpAgentHarness> {
    const harness = new McpAgentHarness(opts);
    await harness.start();
    this.#harnesses.add(harness);
    return harness;
  }

  async closeMcpHarness(harness: McpAgentHarness): Promise<void> {
    this.#harnesses.delete(harness);
    await harness.close();
  }

  #composeDownSync(): void {
    spawnSync("pkill", ["-f", `daemon/main.ts ws://127.0.0.1:${this.port}/v1`], { stdio: "ignore" });
    spawnSync(
      "docker",
      ["compose", "-p", this.composeProject, "down", "-v", "--remove-orphans"],
      {
        cwd: this.serverDir,
        env: {
          ...process.env,
          COMPOSE_PROJECT_NAME: this.composeProject,
          POSTGRES_PASSWORD: "down",
          CELLO_APP_PASSWORD: "down",
        },
        stdio: "ignore",
      },
    );
  }

  #installSignalHandlers(): void {
    if (this.#signalHandlersInstalled) return;
    this.#signalHandlersInstalled = true;

    const syncEmergencyCleanup = (): void => {
      try {
        this.issuer?.stop();
      } catch {
        // Ignore.
      }
      for (const m of this.#machines) {
        try {
          m.logout();
          rmSync(m.home, { recursive: true, force: true });
        } catch {
          // Ignore.
        }
      }
      this.#composeDownSync();
    };

    process.once("exit", syncEmergencyCleanup);
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.once(sig, () => {
        void this.stop().finally(() => process.exit(130));
      });
    }
  }

  async stop(): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;

    for (const h of [...this.#harnesses]) {
      await this.closeMcpHarness(h);
    }
    for (const m of [...this.#machines]) {
      await this.closeMachine(m);
    }
    try {
      this.issuer?.stop();
    } catch {
      // Ignore.
    }
    this.#composeDownSync();
    this.#started = false;
  }
}
