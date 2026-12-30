// Claude Code keeps its own copy of the plugin and replaces it only when plugin.json's version changes. It stayed at 0.0.1 from
// 7 November, so no skill written after that reached anyone who had installed it. Each release has to carry a new plugin version,
// and the package's version is the one that already changes every release.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const versionOf = (path: string): string => (JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as { version: string }).version;

export function findExpressionsInRunSteps(yml: string): string[] {
  const hits: string[] = [];
  let runKeyIndent: number | null = null;
  for (const [idx, line] of yml.split("\n").entries()) {
    if (runKeyIndent !== null) {
      if (line.trim() === "") continue;
      const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
      if (indent > runKeyIndent) {
        if (line.includes("${{")) hits.push(`L${idx + 1}: ${line.trim()}`);
        continue;
      }
      runKeyIndent = null;
    }
    const m = line.match(/^(\s*(?:-\s+)?)["']?run["']?:(?:\s*(.*))?$/);
    if (!m) continue;
    runKeyIndent = m[1]?.length ?? 0;
    if ((m[2] ?? "").includes("${{")) hits.push(`L${idx + 1}: ${line.trim()}`);
  }
  return hits;
}

test("the plugin's version is the package's, so every release reaches an installed plugin", () => {
  assert.equal(versionOf("../plugin.json"), versionOf("../package.json"));
  assert.equal(versionOf("../plugins/cello/.claude-plugin/plugin.json"), versionOf("../package.json"));
  assert.equal(versionOf("../plugins/cello/plugin.json"), versionOf("../package.json"));
});

// The Mac app speaks the daemon's operator socket, so it ships with each release. pnpm writes workspace:* as the mac
// package's own version, so a release that bumps only the cli would name a mac package that was never published.
test("the Mac app package has the cli's version, is the cli's optional dependency, and installs only on a Mac", () => {
  const cli = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { optionalDependencies?: Record<string, string> };
  const mac = JSON.parse(readFileSync(new URL("../mac-app/package.json", import.meta.url), "utf8")) as { name: string; os?: string[]; files?: string[]; dependencies?: unknown };
  assert.equal(versionOf("../mac-app/package.json"), versionOf("../package.json"));
  assert.deepEqual(cli.optionalDependencies, { [mac.name]: "workspace:*" });
  assert.deepEqual([mac.os, mac.files, mac.dependencies], [["darwin"], ["CELLO.app"], undefined]);
});

test("server.json matches package.json version for MCP registry publishing", () => {
  const pkgVersion = versionOf("../package.json");
  const server = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8")) as {
    version: string;
    packages?: Array<{
      identifier: string;
      version: string;
      runtimeArguments?: Array<{ type: string; name?: string; value?: string }>;
    }>;
  };
  assert.equal(server.version, pkgVersion);
  assert.equal(server.packages?.[0]?.identifier, "@cello-protocol/cli");
  assert.equal(server.packages?.[0]?.version, pkgVersion);
  const rtArgs = server.packages?.[0]?.runtimeArguments ?? [];
  assert.ok(rtArgs.some((a) => a.type === "positional" && a.value === "cello-mcp"), "server.json must launch cello-mcp binary, not cello CLI");
  assert.ok(
    rtArgs.some((a) => a.type === "named" && a.name === "--package" && a.value === `@cello-protocol/cli@${pkgVersion}`),
    "server.json --package runtimeArgument must match package.json version",
  );
});

test("findExpressionsInRunSteps catches inline, multiline, key-shaped, and commented expressions in run steps while ignoring env", () => {
  assert.deepEqual(
    findExpressionsInRunSteps("steps:\n  - env:\n      FOO: \"${{ inputs.x }}\"\n    run: |\n      echo \"$FOO\"\n"),
    [],
  );
  assert.deepEqual(findExpressionsInRunSteps("steps:\n  - run: echo ${{ inputs.x }}\n"), ["L2: - run: echo ${{ inputs.x }}"]);
  assert.deepEqual(findExpressionsInRunSteps("steps:\n  - name: s\n    run: ${{ inputs.x }}\n"), ["L3: run: ${{ inputs.x }}"]);
  assert.deepEqual(
    findExpressionsInRunSteps("steps:\n  - name: s\n    run: |\n      header: ${{ inputs.x }}\n      # ${{ inputs.y }}\n"),
    ["L4: header: ${{ inputs.x }}", "L5: # ${{ inputs.y }}"],
  );
});

test("release workflows isolate contents:write to dedicated GitHub release jobs and never shell-interpolate expressions", () => {
  const publishYml = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
  const promoteYml = readFileSync(new URL("../.github/workflows/npm-promote-latest.yml", import.meta.url), "utf8");

  assert.match(publishYml, /^permissions:\n  contents: read$/m);
  assert.match(publishYml, /release:\n    name: Create GitHub pre-release \(beta\)[\s\S]*?permissions:\n      contents: write/);
  assert.match(publishYml, /gh release create -R "\$GITHUB_REPOSITORY" --verify-tag --title "\$TAG" --generate-notes --prerelease -- "\$TAG"/);

  assert.match(promoteYml, /^permissions:\n  contents: read$/m);
  assert.match(promoteYml, /github-release:\n    name: Mark GitHub release as latest[\s\S]*?permissions:\n      contents: write/);
  assert.match(promoteYml, /gh release edit -R "\$GITHUB_REPOSITORY" --verify-tag --draft=false --prerelease=false --latest -- "\$tag"/);
  assert.match(promoteYml, /gh release create -R "\$GITHUB_REPOSITORY" --verify-tag --title "\$tag" --generate-notes --latest -- "\$tag"/);

  const workflowsDir = new URL("../.github/workflows/", import.meta.url);
  for (const file of readdirSync(workflowsDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))) {
    const content = readFileSync(new URL(file, workflowsDir), "utf8");
    assert.deepEqual(findExpressionsInRunSteps(content), [], `${file} must pass GitHub expressions via env:, not inline in run: steps`);
  }
});
