// Claude Code keeps its own copy of the plugin and replaces it only when plugin.json's version changes. It stayed at 0.0.1 from
// 7 November, so no skill written after that reached anyone who had installed it. Each release has to carry a new plugin version,
// and the package's version is the one that already changes every release.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const versionOf = (path: string): string => (JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as { version: string }).version;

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
    packages?: Array<{ identifier: string; version: string }>;
  };
  assert.equal(server.version, pkgVersion);
  assert.equal(server.packages?.[0]?.identifier, "@cello-protocol/cli");
  assert.equal(server.packages?.[0]?.version, pkgVersion);
});

test("release workflows publish a GitHub pre-release on beta tags and promote it to latest without shell-interpolating expressions", () => {
  const publishYml = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
  const promoteYml = readFileSync(new URL("../.github/workflows/npm-promote-latest.yml", import.meta.url), "utf8");

  assert.match(publishYml, /^permissions:\n  contents: read$/m);
  assert.match(publishYml, /permissions:\n      contents: write/);
  assert.match(publishYml, /gh release create "\$TAG" -R "\$GITHUB_REPOSITORY" --verify-tag --title "\$TAG" --generate-notes --prerelease/);

  assert.match(promoteYml, /^permissions:\n  contents: read$/m);
  assert.match(promoteYml, /permissions:\n      contents: write/);
  assert.match(promoteYml, /gh release edit "\$tag" -R "\$GITHUB_REPOSITORY" --prerelease=false --latest/);
  assert.match(promoteYml, /gh release create "\$tag" -R "\$GITHUB_REPOSITORY" --verify-tag --title "\$tag" --generate-notes --latest/);

  // Guard against GitHub Actions expression injection inside run: blocks.
  for (const [name, yml] of [["publish.yml", publishYml], ["npm-promote-latest.yml", promoteYml]] as const) {
    const runLines = yml.split("\n").filter((l) => /^\s{8,}(?!#).*\$\{\{/.test(l) && !/^\s+\w+:\s*\$\{\{/.test(l));
    assert.deepEqual(runLines, [], `${name} must pass GitHub expressions via env:, not inline in run: lines`);
  }
});
