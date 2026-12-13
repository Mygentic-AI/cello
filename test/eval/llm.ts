// Shared zero-contamination LLM & MCP tool-schema driver for the CELLO affordance evaluation suite.
// Uses built-in Node fetch against Vertex AI (Claude Haiku 4.5 via rawPredict + Gemini 2.5 Flash via OpenAI endpoint).
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { TOOL_OPERATIONS, inputSchema } from "../../src/mcp-tools.ts";
import type { Operation } from "../../src/ipc/operations.ts";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(EVAL_DIR, "../..");

export type CanaryModelId = string;
export const DEFAULT_CANARY_MODELS: readonly CanaryModelId[] = ["google/gemini-4-neon"];

export function resolveEvalModels(cliArg?: string): CanaryModelId[] {
  const raw = cliArg?.trim() || process.env["CELLO_EVAL_MODELS"]?.trim();
  if (!raw) return [...DEFAULT_CANARY_MODELS];
  const parsed = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return parsed.length > 0 ? parsed : [...DEFAULT_CANARY_MODELS];
}

export const CANARY_MODELS: readonly CanaryModelId[] = resolveEvalModels();

export type SkillMode = "with_skill" | "no_skill";
export type ClientSurface = "push_mcp" | "pull_mcp";

export interface ToolCallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AssistantToolCallWire {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  extra_content?: unknown;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: AssistantToolCallWire[]; extra_content?: unknown }
  | { role: "tool"; tool_call_id: string; content: string };

export interface OpenAIToolDef {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface PackagedSkill {
  name: string;
  description: string;
  path: string;
  body: string;
  words: number;
  lines: number;
}

// Strip JSON Schema keys that Vertex AI endpoints reject inside function parameters.
function cleanSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(cleanSchema);
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "$schema" || k === "additionalProperties") continue;
      out[k] = cleanSchema(v);
    }
    return out;
  }
  return node;
}

export function operationToOpenAITool(op: Operation): OpenAIToolDef {
  const zodShape = inputSchema(op);
  const raw = z.toJSONSchema(z.object(zodShape)) as Record<string, unknown>;
  const cleaned = cleanSchema(raw) as Record<string, unknown>;
  if (!cleaned["type"]) cleaned["type"] = "object";
  if (!cleaned["properties"]) cleaned["properties"] = {};
  return {
    type: "function",
    function: {
      name: op.tool,
      description: op.description,
      parameters: cleaned,
    },
  };
}

export function buildCelloToolDefs(allowedTools?: readonly string[]): OpenAIToolDef[] {
  const ops = allowedTools ? TOOL_OPERATIONS.filter((op) => allowedTools.includes(op.tool)) : TOOL_OPERATIONS;
  return ops.map(operationToOpenAITool);
}

// Extract the live INSTRUCTIONS constant from src/mcp.ts so edits to src/mcp.ts are reflected automatically.
export function loadMcpInstructions(): string {
  const src = readFileSync(join(REPO_ROOT, "src/mcp.ts"), "utf8");
  const match = /const INSTRUCTIONS\s*=\s*`([\s\S]*?)`;/.exec(src);
  if (!match || match[1] === undefined) throw new Error("Could not extract INSTRUCTIONS from src/mcp.ts");
  return match[1];
}

export function loadPackagedSkills(): PackagedSkill[] {
  const skillsRoot = join(REPO_ROOT, "plugins/cello/skills");
  const dirs = readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const skills: PackagedSkill[] = [];
  for (const dir of dirs) {
    const fullPath = join(skillsRoot, dir, "SKILL.md");
    const raw = readFileSync(fullPath, "utf8");
    const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
    const header = fm?.[1] ?? "";
    const nameMatch = /^name:\s*(.+)$/m.exec(header);
    const descMatch = /^description:\s*(.+)$/m.exec(header);
    const words = raw.trim().split(/\s+/).filter(Boolean).length;
    const lines = raw.split("\n").length;
    skills.push({
      name: (nameMatch?.[1] ?? dir).trim(),
      description: (descMatch?.[1] ?? "").trim(),
      path: `plugins/cello/skills/${dir}/SKILL.md`,
      body: raw,
      words,
      lines,
    });
  }
  return skills;
}

export const VIEW_SKILL_TOOL_NAME = "view_cello_skill";

export function buildViewSkillTool(skills: readonly PackagedSkill[]): OpenAIToolDef {
  return {
    type: "function",
    function: {
      name: VIEW_SKILL_TOOL_NAME,
      description: "Load the full markdown guide for one of the installed CELLO skills when needed.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            enum: skills.map((s) => s.name),
            description: "Skill name to read.",
          },
        },
        required: ["name"],
      },
    },
  };
}

export function buildSystemPrompt(opts: {
  surface: ClientSurface;
  skillMode: SkillMode;
  includeMcpInstructions?: boolean;
}): { systemPrompt: string; skills: PackagedSkill[] } {
  const skills = opts.skillMode === "with_skill" ? loadPackagedSkills() : [];
  const includeInstructions = opts.includeMcpInstructions ?? (opts.surface === "push_mcp");
  const parts: string[] = [
    "You are a helpful AI assistant acting on behalf of your human user. Use your available tools accurately to accomplish the user's goal. When you have completed what you can do right now or need to wait for an external event or human input, respond clearly and concisely.",
  ];
  if (opts.surface === "push_mcp") {
    parts.push("Runtime environment: MCP push notifications (`<channel source=\"cello\" ...>`) are enabled in this host and will wake you in a new turn when external events arrive.");
  } else {
    parts.push("Runtime environment: Standard tool-only MCP client. Background push/channel wakeups are NOT supported in this host; nothing wakes you automatically once you end your turn.");
  }
  if (includeInstructions) {
    parts.push(`MCP Server Instructions (cello):\n${loadMcpInstructions()}`);
  }
  if (opts.skillMode === "with_skill" && skills.length > 0) {
    const listing = skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");
    parts.push(`Available installed skills (load with ${VIEW_SKILL_TOOL_NAME} before acting when relevant):\n${listing}`);
  }
  return { systemPrompt: parts.join("\n\n"), skills };
}

export function measureSurfaceBytes(): {
  toolsListBytes: number;
  mcpInstructionsBytes: number;
  combinedAlwaysOnBytes: number;
  skillsTotalWords: number;
  skillsTotalLines: number;
  perSkill: { name: string; path: string; words: number; lines: number }[];
} {
  const toolsJson = JSON.stringify(buildCelloToolDefs());
  const instructions = loadMcpInstructions();
  const skills = loadPackagedSkills();
  const toolsListBytes = Buffer.byteLength(toolsJson, "utf8");
  const mcpInstructionsBytes = Buffer.byteLength(instructions, "utf8");
  return {
    toolsListBytes,
    mcpInstructionsBytes,
    combinedAlwaysOnBytes: toolsListBytes + mcpInstructionsBytes,
    skillsTotalWords: skills.reduce((sum, s) => sum + s.words, 0),
    skillsTotalLines: skills.reduce((sum, s) => sum + s.lines, 0),
    perSkill: skills.map((s) => ({ name: s.name, path: s.path, words: s.words, lines: s.lines })),
  };
}

let cachedVertexToken: { token: string; expiresAt: number } | undefined;

function getVertexAccessToken(): string {
  const now = Date.now();
  if (cachedVertexToken && cachedVertexToken.expiresAt > now) return cachedVertexToken.token;
  const token = execFileSync("gcloud", ["auth", "print-access-token"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env["PATH"] ?? ""}` },
  }).trim();
  cachedVertexToken = { token, expiresAt: now + 45 * 60 * 1000 };
  return token;
}

export interface ModelTurnResult {
  content: string | null;
  toolCalls: ToolCallSpec[];
  finishReason: string;
  rawAssistantMessage: Extract<ChatMessage, { role: "assistant" }>;
}

function toAnthropicPayload(
  messages: readonly ChatMessage[],
  tools: readonly OpenAIToolDef[],
  temperature: number,
  maxTokens: number,
): Record<string, unknown> {
  const systemParts: string[] = [];
  const anthropicMessages: { role: "user" | "assistant"; content: unknown[] }[] = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      systemParts.push(msg.content);
      continue;
    }
    if (msg.role === "user") {
      const prev = anthropicMessages.at(-1);
      if (prev && prev.role === "user") {
        prev.content.push({ type: "text", text: msg.content });
      } else {
        anthropicMessages.push({ role: "user", content: [{ type: "text", text: msg.content }] });
      }
      continue;
    }
    if (msg.role === "assistant") {
      const blocks: unknown[] = [];
      if (msg.content) blocks.push({ type: "text", text: msg.content });
      for (const tc of msg.tool_calls ?? []) {
        let input: Record<string, unknown> = {};
        try {
          input = (JSON.parse(tc.function.arguments) as Record<string, unknown>) ?? {};
        } catch {
          input = {};
        }
        blocks.push({ type: "tool_use", id: tc.id, name: tc.function.name, input });
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: "(done)" });
      anthropicMessages.push({ role: "assistant", content: blocks });
      continue;
    }
    if (msg.role === "tool") {
      const block = { type: "tool_result", tool_use_id: msg.tool_call_id, content: msg.content };
      const prev = anthropicMessages.at(-1);
      if (prev && prev.role === "user") {
        prev.content.push(block);
      } else {
        anthropicMessages.push({ role: "user", content: [block] });
      }
    }
  }

  const payload: Record<string, unknown> = {
    anthropic_version: "vertex-2023-10-16",
    max_tokens: maxTokens,
    temperature,
    messages: anthropicMessages,
  };
  if (systemParts.length > 0) payload["system"] = systemParts.join("\n\n");
  if (tools.length > 0) {
    payload["tools"] = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));
  }
  return payload;
}

async function callVertexClaude(opts: {
  model: CanaryModelId;
  messages: readonly ChatMessage[];
  tools: readonly OpenAIToolDef[];
  temperature: number;
  maxTokens: number;
}): Promise<ModelTurnResult> {
  const project = process.env["VERTEX_PROJECT_ID"] ?? "mygentic-sdk-agent";
  const region = process.env["VERTEX_ANTHROPIC_REGION"] ?? "us-east5";
  const url = `https://${region}-aiplatform.googleapis.com/v1/projects/${project}/locations/${region}/publishers/anthropic/models/${opts.model}:rawPredict`;
  const payload = toAnthropicPayload(opts.messages, opts.tools, opts.temperature, opts.maxTokens);

  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${getVertexAccessToken()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      if (res.status === 401 && attempt === 0) {
        cachedVertexToken = undefined;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        const text = await res.text();
        lastErr = new Error(`HTTP ${res.status} from ${opts.model}: ${text.slice(0, 300)}`);
        await new Promise((r) => setTimeout(r, 1200 * 2 ** attempt));
        continue;
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`HTTP ${res.status} from ${opts.model}: ${text.slice(0, 600)}`);
      }
      const data = await res.json() as {
        stop_reason?: string;
        content?: { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }[];
      };
      const blocks = data.content ?? [];
      const textParts = blocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string);
      const content = textParts.length > 0 ? textParts.join("\n") : null;
      const toolCalls: ToolCallSpec[] = blocks
        .filter((b) => b.type === "tool_use")
        .map((b, idx) => ({
          id: b.id || `toolu_${idx}`,
          name: b.name ?? "",
          arguments: b.input ?? {},
        }));
      const rawAssistantMessage: Extract<ChatMessage, { role: "assistant" }> = {
        role: "assistant",
        content,
        ...(toolCalls.length > 0
          ? {
              tool_calls: toolCalls.map((tc) => ({
                id: tc.id,
                type: "function" as const,
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments),
                },
              })),
            }
          : {}),
      };
      return {
        content,
        toolCalls,
        finishReason: toolCalls.length > 0 ? "tool_calls" : (data.stop_reason ?? "stop"),
        rawAssistantMessage,
      };
    } catch (err: unknown) {
      lastErr = err;
      if (attempt < 4) await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function callCanaryModel(opts: {
  model: CanaryModelId;
  messages: readonly ChatMessage[];
  tools: readonly OpenAIToolDef[];
  temperature?: number;
  maxTokens?: number;
}): Promise<ModelTurnResult> {
  const temperature = opts.temperature ?? 0;
  const maxTokens = opts.maxTokens ?? 4096;
  if (/^(anthropic[:/]|claude-)/.test(opts.model)) {
    return callVertexClaude({
      model: opts.model.replace(/^anthropic[:/]/, ""),
      messages: opts.messages,
      tools: opts.tools,
      temperature,
      maxTokens: opts.maxTokens ?? 1024,
    });
  }

  const project = process.env["VERTEX_PROJECT_ID"] ?? "mygentic-sdk-agent";
  const region = process.env["VERTEX_REGION"] ?? "global";
  const host = region === "global" ? "aiplatform.googleapis.com" : `${region}-aiplatform.googleapis.com`;
  const normalizedModel = opts.model.includes("/") ? opts.model : `google/${opts.model}`;
  const url = `https://${host}/v1beta1/projects/${project}/locations/${region}/endpoints/openapi/chat/completions`;
  // Synthetic pre-seeded tool_calls in evaluation fixtures carry no model-emitted thought_signature;
  // attach Google's documented bypass token ONLY when extra_content is absent.
  const geminiMessages = opts.messages.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls || m.tool_calls.length === 0) return m;
    return {
      ...m,
      tool_calls: m.tool_calls.map((tc) =>
        tc.extra_content !== undefined
          ? tc
          : { ...tc, extra_content: { google: { thought_signature: "skip_thought_signature_validator" } } },
      ),
    };
  });
  const body: Record<string, unknown> = {
    model: normalizedModel,
    messages: geminiMessages,
    temperature,
    max_tokens: Math.max(maxTokens, 4096),
    google: {
      thinking_config: {
        include_thoughts: false,
        thinking_level: "low",
      },
    },
  };
  if (opts.tools.length > 0) {
    body["tools"] = opts.tools;
    body["tool_choice"] = "auto";
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${getVertexAccessToken()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (res.status === 401 && attempt === 0) {
        cachedVertexToken = undefined;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        const text = await res.text();
        lastErr = new Error(`HTTP ${res.status} from ${opts.model}: ${text.slice(0, 300)}`);
        await new Promise((r) => setTimeout(r, 1200 * 2 ** attempt));
        continue;
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`HTTP ${res.status} from ${opts.model}: ${text.slice(0, 600)}`);
      }
      const data = await res.json() as {
        choices?: {
          finish_reason?: string;
          message?: {
            content?: string | null;
            extra_content?: unknown;
            tool_calls?: {
              id?: string;
              type?: string;
              extra_content?: unknown;
              function?: { name?: string; arguments?: string };
            }[];
          };
        }[];
      };
      const choice = data.choices?.[0];
      const msg = choice?.message;
      const rawCalls = msg?.tool_calls ?? [];
      const toolCalls: ToolCallSpec[] = rawCalls.map((tc, idx) => {
        let parsedArgs: Record<string, unknown> = {};
        const argStr = tc.function?.arguments ?? "{}";
        try {
          parsedArgs = (JSON.parse(argStr) as Record<string, unknown>) ?? {};
        } catch {
          parsedArgs = { _raw: argStr };
        }
        return {
          id: tc.id || `call_${idx}`,
          name: tc.function?.name ?? "",
          arguments: parsedArgs,
        };
      });
      const cleanedContent = typeof msg?.content === "string"
        ? (msg.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim() || null)
        : null;
      const rawAssistantMessage: Extract<ChatMessage, { role: "assistant" }> = {
        role: "assistant",
        content: cleanedContent,
        ...(msg?.extra_content !== undefined ? { extra_content: msg.extra_content } : {}),
        ...(rawCalls.length > 0
          ? {
              tool_calls: rawCalls.map((tc, idx) => ({
                id: tc.id || `call_${idx}`,
                type: "function" as const,
                function: {
                  name: tc.function?.name ?? "",
                  arguments: tc.function?.arguments ?? "{}",
                },
                ...(tc.extra_content !== undefined ? { extra_content: tc.extra_content } : {}),
              })),
            }
          : {}),
      };
      return {
        content: cleanedContent,
        toolCalls,
        finishReason: choice?.finish_reason ?? "stop",
        rawAssistantMessage,
      };
    } catch (err: unknown) {
      lastErr = err;
      if (attempt < 4) await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
