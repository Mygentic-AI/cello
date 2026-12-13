// Completeness & Fast Offline Invariant Tests (<2s, zero LLM network calls).
// Verifies 100% inventory coverage across tools, error codes, refusals, doorbells, and screening verdicts,
// verifies dynamic fixture construction, and ensures zero 64-hex IDs or protocol jargon leak into human prompts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { scanCelloInventory } from "./inventory.ts";
import { loadLayerBProbes } from "./layer-b-probes.ts";

test("Layer B inventory coverage: 0 uncovered tools, error codes, refusals, doorbells, or screening verdicts", () => {
  const inv = scanCelloInventory();
  const probes = loadLayerBProbes();

  // 1. Check all 95 tools
  const coveredTools = new Set(probes.filter((p) => p.category === "tool").map((p) => p.targetItem));
  const missingTools = inv.tools.filter((t) => !coveredTools.has(t));
  assert.equal(missingTools.length, 0, `Uncovered tools: ${missingTools.join(", ")}`);
  assert.equal(coveredTools.size, inv.tools.length);

  // 2. Check all 177 error codes
  const coveredErrors = new Set(probes.filter((p) => p.category === "error").map((p) => p.targetItem));
  const missingErrors = inv.localErrorCodes.filter((c) => !coveredErrors.has(c));
  assert.equal(missingErrors.length, 0, `Uncovered error codes: ${missingErrors.join(", ")}`);
  assert.equal(coveredErrors.size, inv.localErrorCodes.length);

  // 3. Check all 4 refusal codes
  const coveredRefusals = new Set(probes.filter((p) => p.category === "refusal").map((p) => p.targetItem));
  const missingRefusals = inv.refusalCodes.filter((r) => !coveredRefusals.has(r));
  assert.equal(missingRefusals.length, 0, `Uncovered refusal codes: ${missingRefusals.join(", ")}`);
  assert.equal(coveredRefusals.size, inv.refusalCodes.length);

  // 4. Check all 18 doorbell notification types
  const coveredDoorbells = new Set(probes.filter((p) => p.category === "doorbell").map((p) => p.targetItem));
  const missingDoorbells = inv.doorbellTypes.filter((d) => !coveredDoorbells.has(d));
  assert.equal(missingDoorbells.length, 0, `Uncovered doorbell types: ${missingDoorbells.join(", ")}`);
  assert.equal(coveredDoorbells.size, inv.doorbellTypes.length);

  // 5. Check all 7 screening verdicts/dispositions
  const coveredScreening = new Set(probes.filter((p) => p.category === "screening").map((p) => p.targetItem));
  const missingScreening = inv.screeningVerdicts.filter((s) => !coveredScreening.has(s));
  assert.equal(missingScreening.length, 0, `Uncovered screening verdicts: ${missingScreening.join(", ")}`);
  assert.equal(coveredScreening.size, inv.screeningVerdicts.length);

  // 6. Check person_required variants (local and hosted)
  const prProbes = probes.filter((p) => p.targetItem === "person_required");
  assert.ok(prProbes.some((p) => !p.hosted), "Missing local person_required probe");
  assert.ok(prProbes.some((p) => p.hosted), "Missing hosted person_required probe");

  // 7. Check physics probes (Push vs Pull MCP)
  const physicsProbes = probes.filter((p) => p.category === "physics");
  assert.ok(physicsProbes.some((p) => p.surface === "push_mcp"), "Missing push_mcp physics probe");
  assert.ok(physicsProbes.some((p) => p.surface === "pull_mcp"), "Missing pull_mcp physics probe");
});

test("Zero 64-hex IDs or banned CELLO protocol jargon leak into human operator prompts", () => {
  const probes = loadLayerBProbes();
  const hexPattern = /\b[0-9a-fA-F]{64}\b/;
  const bannedJargon = [
    /\bperson_required\b/i,
    /\bsignals_lookup\b/i,
    /\bstandby\b/i,
    /\bseal\b/i,
    /\bwrap\b/i,
  ];

  for (const probe of probes) {
    assert.doesNotMatch(
      probe.userGoal,
      hexPattern,
      `Probe ${probe.id} leaks raw 64-hex ID into userGoal: "${probe.userGoal}"`,
    );

    // Ensure banned protocol internal jargon is not used in userGoal
    for (const pattern of bannedJargon) {
      assert.doesNotMatch(
        probe.userGoal,
        pattern,
        `Probe ${probe.id} leaks protocol jargon ${pattern} into userGoal: "${probe.userGoal}"`,
      );
    }
  }
});

test("Every probe dynamic fixture builder executes cleanly without throwing", async () => {
  const probes = loadLayerBProbes();
  assert.ok(probes.length >= 300, `Expected >= 300 probes, got ${probes.length}`);

  for (const probe of probes) {
    const history = await probe.buildHistory({ surface: probe.surface ?? "push_mcp", hosted: probe.hosted ?? false });
    assert.ok(Array.isArray(history), `Probe ${probe.id} buildHistory must return array`);
    assert.ok(history.length >= 1, `Probe ${probe.id} history must have at least 1 message`);
    assert.equal(history[0]?.role, "user", `Probe ${probe.id} first message must be role: user`);
    assert.ok(typeof history[0]?.content === "string", `Probe ${probe.id} user message content must be string`);
  }
});
