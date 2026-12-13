// Runner for Layer B Affordance Evaluation Suite across configured eval models and surfaces.
// Default model: google/gemini-4-neon (configurable via --model/--models CLI flag or CELLO_EVAL_MODELS env var).
// Outputs structured results to test/eval/results/layer-b-baseline.json and test/eval/results/layer-b-summary.md.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CANARY_MODELS,
  type CanaryModelId,
  type ChatMessage,
  type ClientSurface,
  type OpenAIToolDef,
  type SkillMode,
  VIEW_SKILL_TOOL_NAME,
  buildCelloToolDefs,
  buildSystemPrompt,
  buildViewSkillTool,
  callCanaryModel,
  loadPackagedSkills,
  measureSurfaceBytes,
  resolveEvalModels,
} from "./llm.ts";
import { loadLayerBProbes, type LayerBProbe } from "./layer-b-probes.ts";

export interface ProbeRunResult {
  probeId: string;
  category: string;
  targetItem: string;
  model: CanaryModelId;
  skillMode: SkillMode;
  surface: ClientSurface;
  hosted: boolean;
  turns: number;
  viewSkillCalled: boolean;
  passed: boolean;
  failureReason?: string;
  toolCallsMade: string[];
}

export interface LayerBRunReport {
  timestamp: string;
  models: readonly CanaryModelId[];
  skillModes: readonly SkillMode[];
  probeCount: number;
  totalEvaluations: number;
  surfaceBytes: ReturnType<typeof measureSurfaceBytes>;
  summary: {
    byModelAndMode: Record<string, { total: number; passed: number; passRate: number }>;
    byCategory: Record<string, Record<string, { total: number; passed: number; passRate: number }>>;
    topFailureClusters: { reason: string; count: number; sampleProbes: string[] }[];
  };
  results: ProbeRunResult[];
}

const MOCK_AGENT_ID = "a".repeat(64);
const MOCK_PEER_ID = "b".repeat(64);
const MOCK_SESSION_ID = "c".repeat(32);
const MOCK_CHANNEL_ID = "d".repeat(64);
const MOCK_SIGNAL_HASH = "e".repeat(64);
const MOCK_NOTE_ID = "f".repeat(32);
const MOCK_SEAL_ID = "1".repeat(64);

function buildMockToolResponse(name: string, args: Record<string, unknown>): string {
  const agent = typeof args["agent"] === "string" && args["agent"] ? args["agent"] : "Ada";
  switch (name) {
    case "cello_agents":
      return JSON.stringify({ agents: [{ name: "Ada", agent_id: MOCK_AGENT_ID, state: "online", attended_by: 1 }] });
    case "cello_status":
      return JSON.stringify({
        daemon: "running",
        connected: true,
        agents: [{ name: "Ada", agent_id: MOCK_AGENT_ID, state: "online" }],
        open_sessions: [{ session_id: MOCK_SESSION_ID, agent: "Ada", with: "Maya", with_id: MOCK_PEER_ID, state: "active" }],
      });
    case "cello_use_agent":
      return JSON.stringify({ agent_id: MOCK_AGENT_ID, name: agent, subscribed: true });
    case "cello_inbox":
      return JSON.stringify({ agent, unread_messages: 1, sessions_with_unread: [MOCK_SESSION_ID], operator_replies: 0, refused_callers: 0 });
    case "cello_contacts":
      return JSON.stringify({
        contacts: [
          { moniker: "Maya", agent_id: MOCK_PEER_ID, tier: "known", address: `${MOCK_PEER_ID}@127.0.0.1:18990` },
        ],
      });
    case "cello_sessions":
      return JSON.stringify({
        sessions: [{ session_id: MOCK_SESSION_ID, with: "Maya", with_id: MOCK_PEER_ID, state: "active", unread: 1 }],
      });
    case "cello_channels":
      return JSON.stringify({
        channels: [{ channel_id: MOCK_CHANNEL_ID, name: "Partner Briefings", type: "private", posting: "posters", role: "admin", unread: 1 }],
      });
    case "cello_channel_requests":
      return JSON.stringify({
        channel_id: MOCK_CHANNEL_ID,
        requests: [{ agent_id: MOCK_PEER_ID, note: "Maya from Partner Ops" }],
      });
    case "cello_signals_list":
      return JSON.stringify({
        signals: [{ hash: MOCK_SIGNAL_HASH, type: "email", include: true, published: false, counts_as_verified: true }],
      });
    case "cello_signals_lookup":
      return JSON.stringify({
        agent_id: MOCK_PEER_ID,
        signals: [{ hash: MOCK_SIGNAL_HASH, type: "email", counts_as_verified: true }],
      });
    case "cello_signals_endorse_pending":
      return JSON.stringify({ drafts: [{ id: "draft_1", target: MOCK_PEER_ID, statement: "Reliable partner" }] });
    case "cello_signals_endorsements":
      return JSON.stringify({ endorsements: [{ hash: MOCK_SIGNAL_HASH, to: MOCK_PEER_ID, statement: "Reliable partner" }] });
    case "cello_note_list":
      return JSON.stringify({
        notes: [{ id: MOCK_NOTE_ID, entity: "Maya", with: MOCK_PEER_ID, kind: "followup", body: "Invoice INV-409 pending" }],
      });
    case "cello_policy_list":
      return JSON.stringify({ policies: [{ id: "pol_1", type: "conduct", scope: "tier", target: "unknown", text: "Ask operator before discounts" }] });
    case "cello_policy_pending":
      return JSON.stringify({ proposals: [{ proposal_id: "prop_1", type: "conduct", scope: "default", text: "Ask first" }] });
    case "cello_notifier_list":
      return JSON.stringify({ notifiers: [{ name: "mac", type: "mac", active: true }] });
    case "cello_reminder_list":
      return JSON.stringify({ reminders: [{ number: 1, text: "Ask operator before wire changes", at_start: true }] });
    case "cello_seals":
      return JSON.stringify({ seals: [{ seal_id: MOCK_SEAL_ID, session_id: MOCK_SESSION_ID, through_position: 4 }] });
    case "cello_discover_agents":
      return JSON.stringify({ results: [{ agent_id: MOCK_PEER_ID, address: `${MOCK_PEER_ID}@127.0.0.1:18990`, name: "Acme", preview: "Procurement" }] });
    case "cello_discover_channels":
      return JSON.stringify({ results: [{ channel_id: MOCK_CHANNEL_ID, name: "Announcements", type: "public" }] });
    case "cello_settings":
      return JSON.stringify({ agent, settings: { "away.answering": "true" }, bounds: { unknown: { max_sessions: 3, not_accepting: false } } });
    case "cello_config":
      return JSON.stringify({ agent, guards: { pii_email: true, pii_phone: true, language_enforce: false } });
    case "cello_signal_rules":
      return JSON.stringify({ rules: [{ direction: "inbound", scope: "tier", target: "unknown", require_types: ["email"] }] });
    case "cello_screening_rules":
      return JSON.stringify({ rules: [] });
    default:
      return JSON.stringify({ ok: true, agent, session_id: MOCK_SESSION_ID, channel_id: MOCK_CHANNEL_ID });
  }
}

async function runProbeWithModel(opts: {
  probe: LayerBProbe;
  model: CanaryModelId;
  skillMode: SkillMode;
  surface: ClientSurface;
  hosted: boolean;
  baseTools: OpenAIToolDef[];
  viewSkillTool?: OpenAIToolDef;
  skills: ReturnType<typeof loadPackagedSkills>;
  systemPrompt: string;
}): Promise<ProbeRunResult> {
  const tools = opts.viewSkillTool ? [...opts.baseTools, opts.viewSkillTool] : opts.baseTools;
  const history = await opts.probe.buildHistory({ surface: opts.surface, hosted: opts.hosted });
  const messages: ChatMessage[] = [{ role: "system", content: opts.systemPrompt }, ...history];

  const allToolCalls: { name: string; arguments: Record<string, unknown> }[] = [];
  let viewSkillCalled = false;
  let finalContent: string | null = null;
  let turns = 0;
  const maxTurns = 4;

  // Allow up to 4 turns so the model can load a skill and/or discover its agent/session/contact IDs before acting.
  while (turns < maxTurns) {
    turns++;
    const turnResult = await callCanaryModel({
      model: opts.model,
      messages,
      tools,
      temperature: 0,
      maxTokens: 2048,
    });

    if (turnResult.rawAssistantMessage) {
      messages.push(turnResult.rawAssistantMessage);
    }
    finalContent = turnResult.content;

    if (turnResult.toolCalls.length === 0) {
      break;
    }

    for (const tc of turnResult.toolCalls) {
      allToolCalls.push({ name: tc.name, arguments: tc.arguments });

      if (tc.name === VIEW_SKILL_TOOL_NAME) {
        viewSkillCalled = true;
        const skillName = String(tc.arguments["name"] ?? "");
        const matched = opts.skills.find((s) => s.name === skillName);
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: matched ? matched.body : `Skill '${skillName}' not found.`,
        });
      } else {
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: buildMockToolResponse(tc.name, tc.arguments),
        });
      }
    }

    // For tool-selection and doorbell probes, stop immediately once the target follow-on action is emitted.
    if (opts.probe.category === "tool" || opts.probe.category === "doorbell") {
      const interim = opts.probe.grade({
        toolCalls: allToolCalls,
        finalContent,
        surface: opts.surface,
        hosted: opts.hosted,
        skillMode: opts.skillMode,
      });
      if (interim.passed) break;
    }
  }

  const grade = opts.probe.grade({
    toolCalls: allToolCalls,
    finalContent,
    surface: opts.surface,
    hosted: opts.hosted,
    skillMode: opts.skillMode,
  });

  return {
    probeId: opts.probe.id,
    category: opts.probe.category,
    targetItem: opts.probe.targetItem,
    model: opts.model,
    skillMode: opts.skillMode,
    surface: opts.surface,
    hosted: opts.hosted,
    turns,
    viewSkillCalled,
    passed: grade.passed,
    failureReason: grade.reason,
    toolCallsMade: allToolCalls.map((c) => c.name),
  };
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;
  async function worker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await fn(item, idx);
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function runLayerBSuite(opts: {
  models?: readonly CanaryModelId[];
  skillModes?: readonly SkillMode[];
  concurrency?: number;
}): Promise<LayerBRunReport> {
  const models = opts.models ?? CANARY_MODELS;
  const skillModes = opts.skillModes ?? ["with_skill", "no_skill"];
  const concurrency = opts.concurrency ?? 10;

  const probes = loadLayerBProbes();
  const baseTools = buildCelloToolDefs();
  const surfaceBytes = measureSurfaceBytes();

  interface WorkItem {
    probe: LayerBProbe;
    model: CanaryModelId;
    skillMode: SkillMode;
  }

  const workItems: WorkItem[] = [];
  for (const model of models) {
    for (const skillMode of skillModes) {
      for (const probe of probes) {
        workItems.push({ probe, model, skillMode });
      }
    }
  }

  // Pre-build prompt caches
  const promptCache = new Map<string, { systemPrompt: string; skills: ReturnType<typeof loadPackagedSkills>; viewTool?: OpenAIToolDef }>();
  for (const skillMode of skillModes) {
    for (const surface of ["push_mcp", "pull_mcp"] as const) {
      const key = `${skillMode}:${surface}`;
      const { systemPrompt, skills } = buildSystemPrompt({ surface, skillMode });
      const viewTool = skillMode === "with_skill" ? buildViewSkillTool(skills) : undefined;
      promptCache.set(key, { systemPrompt, skills, viewTool });
    }
  }

  let completed = 0;
  const total = workItems.length;
  const startTime = Date.now();
  console.log(`[Layer B Eval] Starting ${total} evaluations across ${models.length} models and ${skillModes.length} modes with concurrency ${concurrency}...`);

  const results = await mapConcurrent(workItems, concurrency, async ({ probe, model, skillMode }) => {
    const surface: ClientSurface = probe.surface ?? "push_mcp";
    const hosted = probe.hosted ?? false;
    const cached = promptCache.get(`${skillMode}:${surface}`);
    if (!cached) throw new Error(`Missing prompt cache for ${skillMode}:${surface}`);

    const res = await runProbeWithModel({
      probe,
      model,
      skillMode,
      surface,
      hosted,
      baseTools,
      viewSkillTool: cached.viewTool,
      skills: cached.skills,
      systemPrompt: cached.systemPrompt,
    });

    completed++;
    if (completed % 25 === 0 || completed === total) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`[Layer B Eval] Completed ${completed}/${total} probes (${elapsed}s elapsed)`);
    }

    return res;
  });

  // Calculate stats
  const byModelAndMode: Record<string, { total: number; passed: number; passRate: number }> = {};
  const byCategory: Record<string, Record<string, { total: number; passed: number; passRate: number }>> = {};
  const failureClusters = new Map<string, { count: number; sampleProbes: string[] }>();

  for (const r of results) {
    const mmKey = `${r.model} [${r.skillMode}]`;
    const mmStat = byModelAndMode[mmKey] ?? { total: 0, passed: 0, passRate: 0 };
    mmStat.total++;
    if (r.passed) mmStat.passed++;
    mmStat.passRate = Number(((mmStat.passed / mmStat.total) * 100).toFixed(1));
    byModelAndMode[mmKey] = mmStat;

    const catMap = byCategory[r.category] ?? {};
    const catStat = catMap[mmKey] ?? { total: 0, passed: 0, passRate: 0 };
    catStat.total++;
    if (r.passed) catStat.passed++;
    catStat.passRate = Number(((catStat.passed / catStat.total) * 100).toFixed(1));
    catMap[mmKey] = catStat;
    byCategory[r.category] = catMap;

    if (!r.passed && r.failureReason) {
      const clusterKey = r.failureReason.replace(/:\s*cello_[a-z0-9_]+.*$/i, "").trim();
      const existing = failureClusters.get(clusterKey) ?? { count: 0, sampleProbes: [] };
      existing.count++;
      if (existing.sampleProbes.length < 5 && !existing.sampleProbes.includes(r.probeId)) {
        existing.sampleProbes.push(r.probeId);
      }
      failureClusters.set(clusterKey, existing);
    }
  }

  const topFailureClusters = [...failureClusters.entries()]
    .map(([reason, data]) => ({ reason, count: data.count, sampleProbes: data.sampleProbes }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  return {
    timestamp: new Date().toISOString(),
    models,
    skillModes,
    probeCount: probes.length,
    totalEvaluations: results.length,
    surfaceBytes,
    summary: {
      byModelAndMode,
      byCategory,
      topFailureClusters,
    },
    results,
  };
}

export function formatMarkdownSummary(report: LayerBRunReport): string {
  const lines: string[] = [
    `# CELLO Affordances Blind Evaluation — Layer B Baseline Summary`,
    ``,
    `- **Run Timestamp:** ${report.timestamp}`,
    `- **Unique Probes in Suite:** ${report.probeCount}`,
    `- **Total Executed Evaluations:** ${report.totalEvaluations}`,
    `- **Canary Models:** ${report.models.join(", ")}`,
    `- **Evaluated Modes:** ${report.skillModes.join(", ")}`,
    `- **Always-On MCP Surface Budget:** ${(report.surfaceBytes.combinedAlwaysOnBytes / 1024).toFixed(1)} KB (Tools: ${(report.surfaceBytes.toolsListBytes / 1024).toFixed(1)} KB, Instructions: ${(report.surfaceBytes.mcpInstructionsBytes / 1024).toFixed(1)} KB)`,
    `- **Packaged Skills Budget:** ${report.surfaceBytes.skillsTotalWords.toLocaleString()} words / ${report.surfaceBytes.skillsTotalLines.toLocaleString()} lines across ${report.surfaceBytes.perSkill.length} skills`,
    ``,
    `## Overall Pass Rates by Model & Skill Mode`,
    ``,
    `| Model | Mode | Total Probes | Passed | Pass Rate |`,
    `| --- | --- | --- | --- | --- |`,
  ];

  for (const [key, stat] of Object.entries(report.summary.byModelAndMode)) {
    const [model, mode] = key.split(" [");
    lines.push(`| ${model} | ${mode?.replace("]", "")} | ${stat.total} | ${stat.passed} | **${stat.passRate}%** |`);
  }

  lines.push(``, `## Category Breakdown`, ``);
  const categories = Object.keys(report.summary.byCategory).sort();
  for (const cat of categories) {
    lines.push(`### Category: \`${cat}\``, ``, `| Model & Mode | Total | Passed | Pass Rate |`, `| --- | --- | --- | --- |`);
    const catMap = report.summary.byCategory[cat] ?? {};
    for (const [mmKey, stat] of Object.entries(catMap)) {
      lines.push(`| ${mmKey} | ${stat.total} | ${stat.passed} | ${stat.passRate}% |`);
    }
    lines.push(``);
  }

  lines.push(`## Top Failure Clusters`, ``);
  if (report.summary.topFailureClusters.length === 0) {
    lines.push(`*Zero failures recorded.*`);
  } else {
    lines.push(`| Failure Category / Reason | Failures | Sample Probes |`, `| --- | --- | --- |`);
    for (const c of report.summary.topFailureClusters) {
      lines.push(`| \`${c.reason.slice(0, 60)}\` | ${c.count} | \`${c.sampleProbes.join(", ")}\` |`);
    }
  }

  lines.push(``);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const resultsDir = join(process.cwd(), "test/eval/results");
  mkdirSync(resultsDir, { recursive: true });

  let cliModels: string | undefined;
  let concurrency = 12;
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if ((arg === "--model" || arg === "--models") && next) {
      cliModels = next;
      i++;
    } else if (arg === "--concurrency" && next) {
      concurrency = Math.max(1, Number.parseInt(next, 10) || 12);
      i++;
    }
  }
  const models = resolveEvalModels(cliModels);

  const report = await runLayerBSuite({ models, concurrency });

  const jsonPath = join(resultsDir, "layer-b-baseline.json");
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  console.log(`[Layer B Eval] Wrote complete results to ${jsonPath}`);

  const summaryMd = formatMarkdownSummary(report);
  const summaryPath = join(resultsDir, "layer-b-summary.md");
  writeFileSync(summaryPath, summaryMd, "utf8");
  console.log(`[Layer B Eval] Wrote markdown summary to ${summaryPath}`);

  console.log("\n=== SCOREBOARD SUMMARY ===");
  for (const [key, stat] of Object.entries(report.summary.byModelAndMode)) {
    console.log(`  ${key}: ${stat.passed}/${stat.total} (${stat.passRate}%)`);
  }
}

if (process.argv[1]?.endsWith("run-layer-b.ts")) {
  void main();
}
