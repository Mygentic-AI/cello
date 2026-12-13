// Unified CLI entry point for the CELLO Affordances Blind Evaluation Suite (Layer B + Layer A).
// Configurable models: pass `--models modelA,modelB` or set `CELLO_EVAL_MODELS=...` (defaults to google/gemini-4-neon).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEvalModels } from "./llm.ts";

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));

function main(): void {
  const argv = process.argv.slice(2);
  let layer: "all" | "a" | "b" = "all";
  let modelsArg: string | undefined;
  const passthrough: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--layer" && next) {
      const l = next.toLowerCase();
      if (l === "a" || l === "b" || l === "all") layer = l;
      i++;
    } else if ((arg === "--model" || arg === "--models") && next) {
      modelsArg = next;
      i++;
    } else if (arg !== undefined) {
      passthrough.push(arg);
    }
  }

  const models = resolveEvalModels(modelsArg);
  const modelFlag = ["--models", models.join(",")];
  console.log(`[CELLO Affordances Eval] Active model(s): ${models.join(", ")} | Layer: ${layer}`);

  if (layer === "all" || layer === "b") {
    const resB = spawnSync(process.execPath, [join(EVAL_DIR, "run-layer-b.ts"), ...modelFlag, ...passthrough], {
      stdio: "inherit",
      env: { ...process.env, CELLO_EVAL_MODELS: models.join(",") },
    });
    if (resB.status !== 0) process.exit(resB.status ?? 1);
  }

  if (layer === "all" || layer === "a") {
    const resA = spawnSync(process.execPath, [join(EVAL_DIR, "run-layer-a.ts"), ...modelFlag, ...passthrough], {
      stdio: "inherit",
      env: { ...process.env, CELLO_EVAL_MODELS: models.join(",") },
    });
    if (resA.status !== 0) process.exit(resA.status ?? 1);
  }
}

main();
