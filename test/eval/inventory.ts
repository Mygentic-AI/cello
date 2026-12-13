// Programmatic source-tree inventory of every MCP tool, LocalError/IPC error code,
// inbound refusal sentence, doorbell notification type, and screening verdict/disposition in src/.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REFUSAL_SENTENCES } from "../../src/daemon/governance.ts";
import { TOOL_OPERATIONS } from "../../src/mcp-tools.ts";
import { REPO_ROOT } from "./llm.ts";

export type ScreeningVerdictId =
  | "inbound:allow"
  | "inbound:flagged"
  | "inbound:blocked"
  | "outbound:allow"
  | "outbound:redact"
  | "outbound:block"
  | "outbound:hold";

export interface ErrorCodeEntry {
  code: string;
  sources: string[];
}

export interface CelloInventory {
  tools: string[];
  localErrorCodes: string[];
  errorCodeDetails: ErrorCodeEntry[];
  refusalCodes: string[];
  doorbellTypes: string[];
  screeningVerdicts: ScreeningVerdictId[];
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function addCode(map: Map<string, Set<string>>, code: string, relFile: string): void {
  if (!/^[a-z][a-z0-9_]*$/.test(code)) return;
  let set = map.get(code);
  if (!set) {
    set = new Set<string>();
    map.set(code, set);
  }
  set.add(relFile);
}

function scanErrorCodes(srcRoot: string): ErrorCodeEntry[] {
  const map = new Map<string, Set<string>>();
  for (const fullPath of walkTsFiles(srcRoot)) {
    const rel = relative(REPO_ROOT, fullPath).replaceAll("\\", "/");
    const text = readFileSync(fullPath, "utf8");

    for (const m of text.matchAll(/new\s+LocalError\s*\(\s*["']([a-z0-9_]+)["']/g)) {
      if (m[1]) addCode(map, m[1], rel);
    }
    for (const m of text.matchAll(/new\s+DaemonRefused\s*\(\s*["']([a-z0-9_]+)["']/g)) {
      if (m[1]) addCode(map, m[1], rel);
    }
    for (const m of text.matchAll(/new\s+PolicyValidationError\s*\(\s*["']([a-z0-9_]+)["']/g)) {
      if (m[1]) addCode(map, m[1], rel);
    }
    for (const m of text.matchAll(/readonly\s+code\s*=\s*["']([a-z0-9_]+)["']/g)) {
      if (m[1]) addCode(map, m[1], rel);
    }

    if (rel === "src/mac-app.ts" || rel === "src/protocol/transcript.ts") {
      for (const m of text.matchAll(/\brefuse\s*\(\s*["']([a-z0-9_]+)["']/g)) {
        if (m[1]) addCode(map, m[1], rel);
      }
    }

    if (rel === "src/daemon/wallet.ts") {
      const nextStepBlock = /const\s+NEXT_STEP\s*:\s*Record<string,\s*string>\s*=\s*\{([\s\S]*?)\};/.exec(text);
      if (nextStepBlock?.[1]) {
        for (const m of nextStepBlock[1].matchAll(/^\s*([a-z0-9_]+)\s*:/gm)) {
          if (m[1]) addCode(map, m[1], rel);
        }
      }
    }

    if (rel === "src/daemon/notifier-adapter.ts") {
      const choiceBlock = /export\s+type\s+ChoiceOutcome\s*=\s*([^;]+);/.exec(text);
      if (choiceBlock?.[1]) {
        for (const m of choiceBlock[1].matchAll(/["']([a-z0-9_]+)["']/g)) {
          if (m[1] && m[1] !== "passed") addCode(map, m[1], rel);
        }
      }
    }
  }

  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, sources]) => ({ code, sources: [...sources].sort() }));
}

function scanDoorbellTypes(srcRoot: string): string[] {
  const found = new Set<string>();

  const engineSrc = readFileSync(join(srcRoot, "daemon/engine.ts"), "utf8");
  const doorbellInterface = /export\s+interface\s+Doorbell\s*\{([\s\S]*?)\n\}/.exec(engineSrc);
  if (!doorbellInterface?.[1]) {
    throw new Error("Could not locate Doorbell interface in src/daemon/engine.ts");
  }
  const typeLine = /\btype\s*:\s*([^;]+);/.exec(doorbellInterface[1]);
  if (!typeLine?.[1]) {
    throw new Error("Could not locate Doorbell.type union in src/daemon/engine.ts");
  }
  for (const m of typeLine[1].matchAll(/["']([a-z0-9_]+)["']/g)) {
    if (m[1]) found.add(m[1]);
  }

  const mcpSrc = readFileSync(join(srcRoot, "mcp.ts"), "utf8");
  for (const m of mcpSrc.matchAll(/\bring\s*\([^;]*?\{\s*type\s*:\s*["']([a-z0-9_]+)["']/g)) {
    if (m[1]) found.add(m[1]);
  }

  return [...found].sort();
}

function scanScreeningVerdicts(srcRoot: string): ScreeningVerdictId[] {
  const verdicts: ScreeningVerdictId[] = [];

  const inboundSrc = readFileSync(join(srcRoot, "screener/inbound.ts"), "utf8");
  const inboundMatch = /export\s+interface\s+InboundVerdict\s*\{[\s\S]*?\bverdict\s*:\s*([^;]+);/.exec(inboundSrc);
  if (!inboundMatch?.[1]) {
    throw new Error("Could not parse InboundVerdict.verdict in src/screener/inbound.ts");
  }
  for (const m of inboundMatch[1].matchAll(/["']([a-z_]+)["']/g)) {
    if (m[1]) verdicts.push(`inbound:${m[1]}` as ScreeningVerdictId);
  }

  const outboundSrc = readFileSync(join(srcRoot, "screener/outbound.ts"), "utf8");
  const outboundMatch = /export\s+interface\s+OutboundVerdict\s*\{[\s\S]*?\bdisposition\s*:\s*([^;]+);/.exec(outboundSrc);
  if (!outboundMatch?.[1]) {
    throw new Error("Could not parse OutboundVerdict.disposition in src/screener/outbound.ts");
  }
  for (const m of outboundMatch[1].matchAll(/["']([a-z_]+)["']/g)) {
    if (m[1]) verdicts.push(`outbound:${m[1]}` as ScreeningVerdictId);
  }

  return verdicts;
}

export function scanCelloInventory(): CelloInventory {
  const srcRoot = join(REPO_ROOT, "src");
  const errorCodeDetails = scanErrorCodes(srcRoot);
  return {
    tools: TOOL_OPERATIONS.map((op) => op.tool),
    localErrorCodes: errorCodeDetails.map((e) => e.code),
    errorCodeDetails,
    refusalCodes: Object.keys(REFUSAL_SENTENCES).sort(),
    doorbellTypes: scanDoorbellTypes(srcRoot),
    screeningVerdicts: scanScreeningVerdicts(srcRoot),
  };
}
