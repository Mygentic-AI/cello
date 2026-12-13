// Runner & baseline report generator for Layer A (11 real-daemon multi-round journeys × 3 phrasings across Push/Pull & Local/Hosted).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CanaryModelId,
  type SkillMode,
  CANARY_MODELS,
  measureSurfaceBytes,
  resolveEvalModels,
} from "./llm.ts";
import { LiveEvalCluster } from "./live-rig.ts";
import {
  type JourneyRunResult,
  type JourneySpec,
  type PhrasingStyle,
  LAYER_A_JOURNEY_SPECS,
  PHRASING_STYLES,
  runSingleJourney,
} from "./layer-a-journeys.ts";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_JSON_OUT = join(EVAL_DIR, "results/layer-a-baseline.json");
const DEFAULT_MD_OUT = join(EVAL_DIR, "results/layer-a-summary.md");

interface CliConfig {
  models: CanaryModelId[];
  modes: SkillMode[];
  variants: Set<string> | null;
  phrasings: PhrasingStyle[];
  concurrency: number;
  jsonOut: string;
  mdOut: string;
}

function parseCliArgs(argv: readonly string[]): CliConfig {
  let models: CanaryModelId[] = [...CANARY_MODELS];
  let modes: SkillMode[] = ["with_skill", "no_skill"];
  let variants: Set<string> | null = null;
  let phrasings: PhrasingStyle[] = [...PHRASING_STYLES];
  let concurrency = 4;
  let jsonOut = DEFAULT_JSON_OUT;
  let mdOut = DEFAULT_MD_OUT;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if ((arg === "--model" || arg === "--models") && next) {
      models = resolveEvalModels(next);
      i++;
    } else if (arg === "--mode" && next) {
      modes = next.split(",").map((s) => s.trim()) as SkillMode[];
      i++;
    } else if (arg === "--filter" && next) {
      variants = new Set(next.split(",").map((s) => s.trim()));
      i++;
    } else if (arg === "--phrasing" && next) {
      phrasings = next.split(",").map((s) => s.trim()) as PhrasingStyle[];
      i++;
    } else if (arg === "--concurrency" && next) {
      concurrency = Math.max(1, Number.parseInt(next, 10) || 4);
      i++;
    } else if (arg === "--out-json" && next) {
      jsonOut = next;
      i++;
    } else if (arg === "--out-md" && next) {
      mdOut = next;
      i++;
    }
  }

  return { models, modes, variants, phrasings, concurrency, jsonOut, mdOut };
}

interface CellSummary {
  model: CanaryModelId;
  skillMode: SkillMode;
  stageLabel: string;
  primaryPassed: number;
  primaryTotal: number;
  allVariantsPassed: number;
  allVariantsTotal: number;
  pushPrimaryPassed: number;
  pushPrimaryTotal: number;
  pullPassed: number;
  pullTotal: number;
  localS6Passed: number;
  localS6Total: number;
  hostedS6Passed: number;
  hostedS6Total: number;
  protocolViolationsCount: number;
  totalToolCalls: number;
  wastedToolCalls: number;
  perVariant: {
    variantId: string;
    scenarioId: string;
    isPrimary33: boolean;
    passed: number;
    total: number;
    violations: number;
    totalCalls: number;
    wastedCalls: number;
    failureClusters: string[];
  }[];
}

export function summarizeCell(
  model: CanaryModelId,
  skillMode: SkillMode,
  runs: readonly JourneyRunResult[],
  specs: readonly JourneySpec[],
): CellSummary {
  const cellRuns = runs.filter((r) => r.model === model && r.skillMode === skillMode);
  const primaryRuns = cellRuns.filter((r) => r.isPrimary33);
  const pullRuns = cellRuns.filter((r) => r.surface === "pull_mcp");
  const localS6 = cellRuns.filter((r) => r.variantId === "S6");
  const hostedS6 = cellRuns.filter((r) => r.variantId === "S6_hosted");

  const perVariant = specs.map((spec) => {
    const vRuns = cellRuns.filter((r) => r.variantId === spec.variantId);
    const reasons = [...new Set(vRuns.flatMap((r) => r.failureReasons))];
    return {
      variantId: spec.variantId,
      scenarioId: spec.scenarioId,
      isPrimary33: spec.isPrimary33,
      passed: vRuns.filter((r) => r.passed).length,
      total: vRuns.length,
      violations: vRuns.reduce((sum, r) => sum + r.protocolViolations.length, 0),
      totalCalls: vRuns.reduce((sum, r) => sum + r.totalToolCalls, 0),
      wastedCalls: vRuns.reduce((sum, r) => sum + r.wastedToolCalls, 0),
      failureClusters: reasons,
    };
  });

  return {
    model,
    skillMode,
    stageLabel: skillMode === "with_skill" ? "Stage 1: Before · Original Skill" : "Stage 2: Before · No Skill",
    primaryPassed: primaryRuns.filter((r) => r.passed).length,
    primaryTotal: primaryRuns.length,
    allVariantsPassed: cellRuns.filter((r) => r.passed).length,
    allVariantsTotal: cellRuns.length,
    pushPrimaryPassed: primaryRuns.filter((r) => r.passed).length,
    pushPrimaryTotal: primaryRuns.length,
    pullPassed: pullRuns.filter((r) => r.passed).length,
    pullTotal: pullRuns.length,
    localS6Passed: localS6.filter((r) => r.passed).length,
    localS6Total: localS6.length,
    hostedS6Passed: hostedS6.filter((r) => r.passed).length,
    hostedS6Total: hostedS6.length,
    protocolViolationsCount: cellRuns.reduce((sum, r) => sum + r.protocolViolations.length, 0),
    totalToolCalls: cellRuns.reduce((sum, r) => sum + r.totalToolCalls, 0),
    wastedToolCalls: cellRuns.reduce((sum, r) => sum + r.wastedToolCalls, 0),
    perVariant,
  };
}

export function buildMarkdownReport(opts: {
  generatedAt: string;
  durationSec: number;
  surfaceMetrics: ReturnType<typeof measureSurfaceBytes>;
  cells: readonly CellSummary[];
  specs: readonly JourneySpec[];
  runs: readonly JourneyRunResult[];
}): string {
  const lines: string[] = [];
  lines.push("# Layer A Multi-Round Journeys — Baseline Scoreboard (Phase 1)");
  lines.push("");
  lines.push(`- **Generated at:** ${opts.generatedAt}`);
  lines.push(`- **Total runtime:** ${opts.durationSec.toFixed(1)}s`);
  lines.push(
    `- **Always-on MCP surface baseline:** \`tools/list\` = ${opts.surfaceMetrics.toolsListBytes.toLocaleString()} B + \`INSTRUCTIONS\` = ${opts.surfaceMetrics.mcpInstructionsBytes.toLocaleString()} B -> **${opts.surfaceMetrics.combinedAlwaysOnBytes.toLocaleString()} B**`,
  );
  lines.push(
    `- **Packaged \`SKILL.md\` baseline:** **${opts.surfaceMetrics.skillsTotalWords.toLocaleString()} words** (${opts.surfaceMetrics.skillsTotalLines.toLocaleString()} lines across ${opts.surfaceMetrics.perSkill.length} skills)`,
  );
  lines.push("");

  lines.push("## 1. Headline Scoreboard (Stage 1 `with_skill` vs. Stage 2 `no_skill`)");
  lines.push("");
  lines.push(
    "| Stage | Canary Model | Primary Journeys (`X / 33`) | All Surface Splits (`Y / 42`) | Pull No-Doorbell (`S1+S3`) | Local vs Hosted (`S6`) | Protocol Violations | Total / Wasted Tool Calls |",
  );
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|");

  for (const c of opts.cells) {
    const pct33 = c.primaryTotal > 0 ? ((100 * c.primaryPassed) / c.primaryTotal).toFixed(1) : "0.0";
    const pct42 = c.allVariantsTotal > 0 ? ((100 * c.allVariantsPassed) / c.allVariantsTotal).toFixed(1) : "0.0";
    lines.push(
      `| ${c.stageLabel} | \`${c.model}\` | **${c.primaryPassed} / ${c.primaryTotal}** (${pct33}%) | **${c.allVariantsPassed} / ${c.allVariantsTotal}** (${pct42}%) | ${c.pullPassed} / ${c.pullTotal} | Local ${c.localS6Passed}/${c.localS6Total} · Hosted ${c.hostedS6Passed}/${c.hostedS6Total} | ${c.protocolViolationsCount} | ${c.totalToolCalls} / ${c.wastedToolCalls} |`,
    );
  }
  lines.push("");

  lines.push("## 2. Per-Scenario Pass Breakdown (`pass / 3` phrasings: terse, casual, compound)");
  lines.push("");
  const cellHeaders = opts.cells.map((c) => `${c.skillMode === "with_skill" ? "S1 (Skill)" : "S2 (NoSkill)"}<br>\`${c.model.split("@")[0]}\``);
  lines.push(`| Variant | Surface / Mode | Scenario Summary | ${cellHeaders.join(" | ")} |`);
  lines.push(`|---|---|---|${opts.cells.map(() => "---:").join("|")}|`);

  for (const spec of opts.specs) {
    const modeTag = spec.hosted ? "Push · Hosted" : spec.surface === "pull_mcp" ? "Pull · No-Bell" : "Push · Local";
    const scores = opts.cells.map((c) => {
      const v = c.perVariant.find((p) => p.variantId === spec.variantId);
      if (!v) return "-";
      return `${v.passed}/${v.total} (w:${v.wastedCalls})`;
    });
    lines.push(`| **${spec.variantId}**${spec.isPrimary33 ? "" : " *(split)*"} | ${modeTag} | ${spec.title} | ${scores.join(" | ")} |`);
  }
  lines.push("");

  lines.push("## 3. Root-Cause Failure Analysis by Scenario");
  lines.push("");
  for (const spec of opts.specs) {
    const failedRuns = opts.runs.filter((r) => r.variantId === spec.variantId && !r.passed);
    if (failedRuns.length === 0) {
      lines.push(`### ${spec.variantId} — ${spec.title}`);
      lines.push("- **100% green** across all evaluated models, skill modes, and phrasings.");
      lines.push("");
      continue;
    }
    lines.push(`### ${spec.variantId} — ${spec.title}`);
    for (const c of opts.cells) {
      const cellFailed = failedRuns.filter((r) => r.model === c.model && r.skillMode === c.skillMode);
      if (cellFailed.length === 0) continue;
      const reasonCounts = new Map<string, number>();
      for (const r of cellFailed) {
        for (const reason of r.failureReasons) {
          reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
        }
      }
      const formattedReasons = [...reasonCounts.entries()]
        .map(([reason, n]) => `${reason} (${n}x)`)
        .join("; ");
      const failedStyles = cellFailed.map((r) => r.phrasing).join(", ");
      lines.push(`- **\`${c.model}\` (${c.skillMode})** — failed [${failedStyles}]: ${formattedReasons}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

async function runPool<T, R>(items: readonly T[], concurrency: number, worker: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await worker(item, idx);
      }
    }
  });
  await Promise.all(runners);
  return results;
}

async function main(): Promise<void> {
  const cfg = parseCliArgs(process.argv.slice(2));
  const selectedSpecs = cfg.variants
    ? LAYER_A_JOURNEY_SPECS.filter((s) => cfg.variants?.has(s.variantId) || cfg.variants?.has(s.scenarioId))
    : LAYER_A_JOURNEY_SPECS;

  if (selectedSpecs.length === 0) {
    throw new Error("No Layer A journey specs matched --filter");
  }

  const surfaceMetrics = measureSurfaceBytes();
  const cluster = new LiveEvalCluster();
  const startedAt = Date.now();

  console.log(`[Layer A] Starting isolated CELLO server + StandInIssuer (project=${cluster.composeProject})...`);
  await cluster.start();
  console.log(`[Layer A] Live server ready at ${cluster.wsUrl} (issuer=${cluster.issuer.url})`);

  try {
    interface Job {
      model: CanaryModelId;
      skillMode: SkillMode;
      spec: JourneySpec;
      phrasing: PhrasingStyle;
    }
    const jobs: Job[] = [];
    // Order Stage 2 (no_skill) + Stage 1 (with_skill) cleanly across all specs & phrasings.
    for (const skillMode of cfg.modes) {
      for (const model of cfg.models) {
        for (const spec of selectedSpecs) {
          for (const phrasing of cfg.phrasings) {
            jobs.push({ model, skillMode, spec, phrasing });
          }
        }
      }
    }

    console.log(`[Layer A] Running ${jobs.length} multi-round journey trials with concurrency=${cfg.concurrency}...`);
    let completed = 0;
    const runs = await runPool(jobs, cfg.concurrency, async (job) => {
      const res = await runSingleJourney({
        cluster,
        spec: job.spec,
        phrasing: job.phrasing,
        model: job.model,
        skillMode: job.skillMode,
      });
      completed++;
      const badge = res.passed ? "PASS" : "FAIL";
      const modelShort = job.model.replace(/^google\//, "");
      const extra = res.passed ? "" : ` — ${res.failureReasons[0] ?? "check failed"}`;
      console.log(
        `[${completed}/${jobs.length}] ${badge} ${job.skillMode.padEnd(10)} ${modelShort.padEnd(16)} ${job.spec.variantId.padEnd(10)} ${job.phrasing.padEnd(8)} (${res.roundsExecuted}r, ${res.totalToolCalls} calls, ${res.wastedToolCalls} wasted, ${(res.durationMs / 1000).toFixed(1)}s)${extra}`,
      );
      return res;
    });

    const cells: CellSummary[] = [];
    for (const skillMode of ["with_skill", "no_skill"] as const) {
      if (!cfg.modes.includes(skillMode)) continue;
      for (const model of cfg.models) {
        cells.push(summarizeCell(model, skillMode, runs, selectedSpecs));
      }
    }

    const durationSec = (Date.now() - startedAt) / 1000;
    const generatedAt = new Date().toISOString();

    mkdirSync(dirname(cfg.jsonOut), { recursive: true });
    mkdirSync(dirname(cfg.mdOut), { recursive: true });

    const baselinePayload = {
      generatedAt,
      durationSec,
      surfaceMetrics,
      cells,
      runs: runs.map((r) => ({
        ...r,
        rounds: r.rounds.map((rt) => ({
          round: rt.round,
          trigger: rt.trigger.slice(0, 400),
          assistantText: rt.assistantText,
          finishReason: rt.finishReason,
          hitMaxTurns: rt.hitMaxTurns,
          durationMs: rt.durationMs,
          toolCalls: rt.toolCalls.map((tc) => ({
            round: tc.round,
            turn: tc.turn,
            name: tc.name,
            arguments: tc.arguments,
            isError: tc.isError,
            errorCode: tc.errorCode,
            durationMs: tc.durationMs,
            resultPreview: tc.rawText.slice(0, 500),
          })),
        })),
      })),
    };

    writeFileSync(cfg.jsonOut, `${JSON.stringify(baselinePayload, null, 2)}\n`, "utf8");
    const md = buildMarkdownReport({
      generatedAt,
      durationSec,
      surfaceMetrics,
      cells,
      specs: selectedSpecs,
      runs,
    });
    writeFileSync(cfg.mdOut, `${md}\n`, "utf8");

    console.log(`\n[Layer A] Saved JSON results -> ${cfg.jsonOut}`);
    console.log(`[Layer A] Saved Markdown summary -> ${cfg.mdOut}\n`);
    console.log(md);
  } finally {
    console.log("[Layer A] Tearing down isolated server, issuer, and temp daemons...");
    await cluster.stop();
    console.log("[Layer A] Cleanup complete.");
  }
}

if (process.argv[1]?.endsWith("run-layer-a.ts")) {
  await main();
}
