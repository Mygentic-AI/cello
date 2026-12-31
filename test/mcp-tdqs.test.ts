// TDQS & MCP tool definition invariants: every MCP tool declares a meaningful title, complete behavioral annotations,
// 100% parameter description coverage, and zero CLI --flag / hyphenated-command ghosts, while CLI --help retains CLI flags.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { OPERATIONS } from "../src/ipc/operations.ts";
import { MCP_SURFACE_TOOLS, TOOL_OPERATIONS, inputSchema, surfaceInputSchema } from "../src/mcp-tools.ts";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const mcpPath = fileURLToPath(new URL("../src/mcp.ts", import.meta.url));

void test("every MCP tool declares a meaningful title, non-contradictory annotations, and 100% parameter descriptions", () => {
  assert.ok(TOOL_OPERATIONS.length >= 90);
  const seenTitles = new Set<string>();
  for (const op of TOOL_OPERATIONS) {
    assert.equal(typeof op.title, "string", `${op.tool} must have a title`);
    const title = op.title ?? "";
    assert.ok(title.trim().length > op.tool.length, `${op.tool} title "${title}" must be longer than tool name for TDQS titleIsMeaningful`);
    assert.notEqual(title.toLowerCase(), op.tool.toLowerCase(), `${op.tool} title must not equal tool name`);
    assert.equal(seenTitles.has(title), false, `duplicate tool title "${title}" on ${op.tool}`);
    seenTitles.add(title);

    assert.ok(op.description.trim().length >= 40, `${op.tool} description is too short`);
    assert.notEqual(op.description.trim().toLowerCase(), title.toLowerCase(), `${op.tool} description must not restate title`);
    assert.notEqual(op.description.trim().toLowerCase(), op.tool.toLowerCase(), `${op.tool} description must not restate tool name`);

    assert.ok(op.annotations, `${op.tool} must declare MCP annotations`);
    const ann = op.annotations;
    assert.equal(typeof ann.readOnlyHint, "boolean", `${op.tool} readOnlyHint`);
    assert.equal(typeof ann.destructiveHint, "boolean", `${op.tool} destructiveHint`);
    assert.equal(typeof ann.idempotentHint, "boolean", `${op.tool} idempotentHint`);
    assert.equal(typeof ann.openWorldHint, "boolean", `${op.tool} openWorldHint`);
    assert.equal(ann.readOnlyHint && ann.destructiveHint, false, `${op.tool} cannot be both readOnlyHint and destructiveHint`);
    assert.equal(ann.readOnlyHint && op.acts, false, `${op.tool} cannot be readOnlyHint while acts: true claims attendance / exposes force`);
    assert.equal(op.description.includes("\u2014"), false, `${op.tool} description must not contain em-dashes`);
    assert.equal(/\bcello\s+[a-z-]+/i.test(op.description), false, `${op.tool} description must not reference CLI command syntax`);
    assert.equal(/\bCLI\b/.test(op.description), false, `${op.tool} description must stay mode-neutral (local & hosted) without 'CLI'`);

    const shape = inputSchema(op);
    for (const [paramName, schema] of Object.entries(shape)) {
      const desc = schema.description ?? ("unwrap" in schema && typeof schema.unwrap === "function" ? (schema.unwrap() as { description?: string }).description : undefined);
      assert.ok(typeof desc === "string" && desc.trim().length > 0, `${op.tool}.${paramName} must have a schema description`);
      assert.equal(desc.includes("\u2014"), false, `${op.tool}.${paramName} description must not contain em-dashes`);
      assert.equal(/\bCLI\b|standard input|stdin/i.test(desc), false, `${op.tool}.${paramName} description must not leak CLI/stdin syntax: ${desc}`);
    }
  }
});

void test("MCP tool descriptions and exposed parameters contain no CLI --flags or hyphenated CLI subcommands, while CLI --help preserves them", () => {
  const hyphenatedCommands = OPERATIONS.map((o) => o.command).filter((c) => c.includes("-"));
  const commandPattern = new RegExp(`\\b(${hyphenatedCommands.join("|")})\\b`);

  for (const op of TOOL_OPERATIONS) {
    assert.equal(/--[a-z0-9-]+/.test(op.description), false, `${op.tool} description leaks CLI flag: ${op.description}`);
    assert.equal(commandPattern.test(op.description), false, `${op.tool} description leaks hyphenated CLI command: ${op.description}`);
    for (const param of op.params) {
      if (param.programOnly) continue;
      assert.equal(/--[a-z0-9-]+/.test(param.description), false, `${op.tool}.${param.name} leaks CLI flag: ${param.description}`);
      assert.equal(commandPattern.test(param.description), false, `${op.tool}.${param.name} leaks hyphenated CLI command: ${param.description}`);
    }
  }

  // CLI --help still surfaces CLI-specific flag documentation via cliDescription
  assert.match(execFileSync(process.execPath, [cliPath, "agents", "--help"], { encoding: "utf8" }), /--labels/);
  assert.match(execFileSync(process.execPath, [cliPath, "invite", "--help"], { encoding: "utf8" }), /--two-way/);
  assert.match(execFileSync(process.execPath, [cliPath, "listing-show", "--help"], { encoding: "utf8" }), /--channel/);
});

void test("every cello_* tool cross-reference in descriptions resolves to a real registered MCP tool", () => {
  const validTools = new Set(TOOL_OPERATIONS.map((op) => op.tool));
  const mustRouteToSiblings = [
    "cello_signals_presented",
    "cello_reminder_set",
    "cello_channel_collect",
    "cello_discover_show",
    "cello_signals_enable",
    "cello_signals_lookup",
    "cello_verify_seal",
    "cello_verify_transcript",
    "cello_agent_status",
    "cello_channel_join",
    "cello_channel_leave",
    "cello_evidence",
    "cello_note_get",
    "cello_signal_rule_clear",
    "cello_signals_request",
    "cello_channel_add_poster",
    "cello_channel_history",
    "cello_channels",
    "cello_contact_set_moniker",
    "cello_note_query",
    "cello_channel_create",
    "cello_channel_requests",
    "cello_notifier_add",
  ];
  for (const requiredTool of mustRouteToSiblings) {
    assert.equal(validTools.has(requiredTool), true, `mustRouteToSiblings contains unknown tool "${requiredTool}"`);
  }
  for (const op of TOOL_OPERATIONS) {
    const refs = [...op.description.matchAll(/\bcello_[A-Za-z0-9_]+\b/g)].map((m) => m[0]);
    for (const ref of refs) {
      assert.equal(validTools.has(ref), true, `${op.tool} references unknown MCP tool "${ref}"`);
    }
    if (mustRouteToSiblings.includes(op.tool)) {
      const siblingRefs = refs.filter((ref) => ref !== op.tool);
      assert.ok(siblingRefs.length >= 1, `${op.tool} must reference at least one sibling MCP tool`);
    }
    for (const param of op.params) {
      if (param.programOnly) continue;
      for (const m of param.description.matchAll(/\bcello_[A-Za-z0-9_]+\b/g)) {
        assert.equal(validTools.has(m[0]), true, `${op.tool}.${param.name} references unknown MCP tool "${m[0]}"`);
      }
    }
  }
});

void test("cello-mcp default tools/list serves the 34 consolidated full-parity tools with titles, annotations, and zero dangling refs", async () => {
  const validSurfaceTools = new Set(MCP_SURFACE_TOOLS.map((t) => t.tool));
  assert.equal(MCP_SURFACE_TOOLS.length, 34);
  const seenTitles = new Set<string>();
  for (const tool of MCP_SURFACE_TOOLS) {
    assert.ok(tool.title.trim().length > tool.tool.length, `${tool.tool} title must be longer than tool name`);
    assert.equal(seenTitles.has(tool.title), false, `duplicate surface title "${tool.title}"`);
    seenTitles.add(tool.title);
    assert.equal(tool.annotations.readOnlyHint && tool.annotations.destructiveHint, false, `${tool.tool} cannot be both readOnly and destructive`);
    assert.equal(tool.annotations.readOnlyHint && tool.acts, false, `${tool.tool} cannot be readOnly while acts: true`);
    assert.equal(tool.description.includes("\u2014"), false, `${tool.tool} description must not contain em-dashes`);
    assert.equal(/\bcello\s+[a-z-]+/i.test(tool.description), false, `${tool.tool} description must not reference CLI command syntax`);
    assert.equal(/\bCLI\b/.test(tool.description), false, `${tool.tool} description must stay mode-neutral without 'CLI'`);
    for (const m of tool.description.matchAll(/\bcello_[A-Za-z0-9_]+\b/g)) {
      assert.equal(validSurfaceTools.has(m[0]), true, `${tool.tool} references unknown surface tool "${m[0]}"`);
    }
    const shape = surfaceInputSchema(tool);
    for (const [paramName, schema] of Object.entries(shape)) {
      const desc = schema.description ?? ("unwrap" in schema && typeof schema.unwrap === "function" ? (schema.unwrap() as { description?: string }).description : undefined);
      assert.ok(typeof desc === "string" && desc.trim().length > 0, `${tool.tool}.${paramName} must have a schema description`);
      assert.equal(desc.includes("\u2014"), false, `${tool.tool}.${paramName} description must not contain em-dashes`);
      for (const m of desc.matchAll(/\bcello_[A-Za-z0-9_]+\b/g)) {
        assert.equal(validSurfaceTools.has(m[0]), true, `${tool.tool}.${paramName} references unknown surface tool "${m[0]}"`);
      }
    }
  }

  const client = new Client({ name: "tdqs-test-default", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpPath],
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, MCP_SURFACE_TOOLS.length);
    for (const tool of tools) {
      assert.ok(typeof tool.title === "string" && tool.title.length > tool.name.length, `wire tool ${tool.name} missing title`);
      assert.ok(tool.annotations, `wire tool ${tool.name} missing annotations`);
      assert.equal(typeof tool.annotations.readOnlyHint, "boolean");
      assert.equal(typeof tool.annotations.destructiveHint, "boolean");
      assert.equal(typeof tool.annotations.idempotentHint, "boolean");
      assert.equal(typeof tool.annotations.openWorldHint, "boolean");
      const props = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [propName, propSchema] of Object.entries(props)) {
        assert.ok(typeof propSchema.description === "string" && propSchema.description.length > 0, `wire ${tool.name}.${propName} missing description`);
      }
    }
  } finally {
    await client.close();
  }
});

void test("cello-mcp --legacy-tools serves all legacy tools over the MCP wire protocol", async () => {
  const client = new Client({ name: "tdqs-test-legacy", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpPath, "--legacy-tools"],
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, TOOL_OPERATIONS.length);
  } finally {
    await client.close();
  }
});
