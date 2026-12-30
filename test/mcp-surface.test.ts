import assert from "node:assert/strict";
import { test } from "node:test";
import { DaemonRefused } from "../src/ipc/client.ts";
import { OPERATIONS } from "../src/ipc/operations.ts";
import { MCP_SURFACE_TOOLS, dispatchSurfaceTool, legacyToolMigrationHint, surfaceInputSchema, type McpSurfaceContext, type McpSurfaceTool } from "../src/mcp-tools.ts";

function findTool(name: string): McpSurfaceTool {
  const tool = MCP_SURFACE_TOOLS.find((t) => t.tool === name);
  assert.ok(tool, `expected tool ${name} in MCP_SURFACE_TOOLS`);
  return tool;
}

function makeRecorder(handler?: (method: string, params: Record<string, unknown>) => unknown): {
  events: string[];
  calls: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }>;
  acted: Array<{ agent: string; force?: boolean }>;
  ctx: McpSurfaceContext;
} {
  const events: string[] = [];
  const calls: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
  const acted: Array<{ agent: string; force?: boolean }> = [];
  const ctx: McpSurfaceContext = {
    async call(method, params, timeoutMs) {
      events.push(`call:${method}`);
      calls.push({ method, params, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      return handler ? handler(method, params) : { ok: true };
    },
    async defaultAgent() {
      return "sole-agent";
    },
    async onAct(agent, force) {
      events.push(`onAct:${agent}:${Boolean(force)}`);
      acted.push({ agent, ...(force !== undefined ? { force } : {}) });
    },
  };
  return { events, calls, acted, ctx };
}

void test("surfaceInputSchema makes agent optional by default and omits it when omitAgent is true", () => {
  const inbox = findTool("cello_inbox");
  const defaultShape = surfaceInputSchema(inbox);
  assert.ok("agent" in defaultShape);
  assert.equal(defaultShape["agent"]?.isOptional(), true);

  const singleAgentShape = surfaceInputSchema(inbox, { omitAgent: true });
  assert.equal("agent" in singleAgentShape, false);
});

void test("dispatchSurfaceTool subscribes pre-dispatch, resolves defaultAgent, sets caller_surface=mcp, and strips person_confirmed", async () => {
  const send = findTool("cello_send");
  const rec = makeRecorder();
  await dispatchSurfaceTool(
    send,
    { session_id: "a".repeat(32), text: "hello", signal: "over", force: true, person_confirmed: true },
    "mcp:test",
    rec.ctx,
  );
  // onAct MUST run before call:send so the daemon sees the doorbell listener on the first acting call.
  assert.deepEqual(rec.events, ["onAct:sole-agent:true", "call:send"]);
  assert.equal(rec.calls.length, 1);
  assert.deepEqual(rec.calls[0]?.params, {
    caller: "mcp:test",
    caller_surface: "mcp",
    agent: "sole-agent",
    force: true,
    session_id: "a".repeat(32),
    text: "hello",
    signal: "over",
  });
});

void test("cello_signals_manage only claims attendance on publish/unpublish, and cello_notes_write subscribes when check_by is set", async () => {
  const sig = findTool("cello_signals_manage");
  const rec = makeRecorder();
  await dispatchSurfaceTool(sig, { agent: "ann", action: "collect" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(sig, { agent: "ann", action: "enable", hash: "a".repeat(64) }, "mcp:1", rec.ctx);
  assert.equal(rec.acted.length, 0);

  await dispatchSurfaceTool(sig, { agent: "ann", action: "publish", hash: "a".repeat(64) }, "mcp:1", rec.ctx);
  assert.deepEqual(rec.acted, [{ agent: "ann", force: false }]);

  await assert.rejects(
    () => dispatchSurfaceTool(sig, { agent: "ann", action: "unpublish" }, "mcp:1", rec.ctx),
    (err: unknown) => err instanceof DaemonRefused && err.code === "bad_argument",
  );

  const notes = findTool("cello_notes_write");
  rec.acted.length = 0;
  await dispatchSurfaceTool(notes, { agent: "ann", action: "set", body: "plain" }, "mcp:1", rec.ctx);
  assert.equal(rec.acted.length, 0);
  await dispatchSurfaceTool(notes, { agent: "ann", action: "set", body: "follow up", check_by: "2026-12-30T15:00:00Z" }, "mcp:1", rec.ctx);
  assert.deepEqual(rec.acted, [{ agent: "ann", force: false }]);
});

void test("cello_channels returns flat shape, filters private admin channels, surfaces errors, and rejects blank channel_id", async () => {
  const ch = findTool("cello_channels");
  const rec = makeRecorder((method, params) => {
    if (method === "channels") {
      return {
        channels: [
          { channel_id: "c1", role: "admin", type: "private" },
          { channel_id: "c2", role: "admin", type: "public" },
          { channel_id: "c3", role: "admin", type: "private" },
          { channel_id: "c4", role: "member", type: "private" },
        ],
      };
    }
    if (method === "channel_requests") {
      if (params["channel_id"] === "c3") throw new Error("server unreachable");
      return { requests: [{ agent_id: "b".repeat(64) }] };
    }
    return {};
  });

  const withReq = await dispatchSurfaceTool(ch, { agent: "ann", include_requests: true }, "mcp:1", rec.ctx) as {
    channels: unknown[];
    pending_requests: Record<string, unknown>;
  };
  assert.equal(Array.isArray(withReq.channels), true, "channels must stay flat, never double-nested");
  assert.deepEqual(Object.keys(withReq.pending_requests).sort(), ["c1", "c3"]);
  assert.deepEqual(withReq.pending_requests["c3"], { error: "server unreachable" });

  await assert.rejects(
    () => dispatchSurfaceTool(ch, { agent: "ann", channel_id: "   " }, "mcp:1", rec.ctx),
    (err: unknown) => err instanceof DaemonRefused && err.code === "bad_argument",
  );
});

void test("cello_channel_read syncs via channel_collect, surfaces transient sync_error, and rethrows bad_channel", async () => {
  const tool = findTool("cello_channel_read");
  const rec = makeRecorder((method) => {
    if (method === "channel_collect") throw new Error("transient network error");
    return { posts: [] };
  });
  const res = await dispatchSurfaceTool(tool, { agent: "ann", channel_id: "c1", titles_only: true }, "mcp:1", rec.ctx) as Record<string, unknown>;
  assert.deepEqual(rec.calls.map((c) => c.method), ["channel_collect", "channel_read"]);
  assert.equal(res["sync_error"], "transient network error");

  const badRec = makeRecorder((method) => {
    if (method === "channel_collect") throw new DaemonRefused("bad_channel", "unknown channel");
    return { posts: [] };
  });
  await assert.rejects(
    () => dispatchSurfaceTool(tool, { agent: "ann", channel_id: "bad" }, "mcp:1", badRec.ctx),
    (err: unknown) => err instanceof DaemonRefused && err.code === "bad_channel",
  );

  rec.calls.length = 0;
  await dispatchSurfaceTool(tool, { agent: "ann", channel_id: "c1", sync: false }, "mcp:1", rec.ctx);
  assert.deepEqual(rec.calls.map((c) => c.method), ["channel_read"]);
});

void test("cello_channel_membership and cello_channel_moderate validate required per-action params and dispatch cleanly", async () => {
  const mem = findTool("cello_channel_membership");
  const mod = findTool("cello_channel_moderate");
  const rec = makeRecorder();

  await dispatchSurfaceTool(mem, { agent: "ann", action: "create", name: "ops", type: "private", posting: "posters" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(mod, { agent: "ann", action: "approve", channel_id: "c1", member: "a".repeat(64) }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(mod, { agent: "ann", action: "eject", channel_id: "c1", member: "b".repeat(64) }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(mod, { agent: "ann", action: "settings", channel_id: "c1", delivery: "follow", screen_bodies: "arrival" }, "mcp:1", rec.ctx);
  assert.deepEqual(rec.calls.map((c) => c.method), ["channel_create", "channel_approve", "channel_eject", "channel_settings"]);

  await assert.rejects(
    () => dispatchSurfaceTool(mod, { agent: "ann", action: "approve", channel_id: "c1" }, "mcp:1", rec.ctx),
    (err: unknown) => err instanceof DaemonRefused && err.code === "bad_argument",
  );
});

void test("cello_contacts returns flat shape and cello_contact_manage strips empty strings on clear", async () => {
  const contacts = findTool("cello_contacts");
  const manage = findTool("cello_contact_manage");
  const rec = makeRecorder((method) => {
    if (method === "contacts") return { contacts: [{ agent_id: "a".repeat(64) }] };
    if (method === "invite") return { code: "ABCDEFG" };
    return { ok: true };
  });

  const merged = await dispatchSurfaceTool(contacts, { agent: "ann", include_invite: true }, "mcp:1", rec.ctx) as {
    contacts: unknown[];
    invite: { code: string };
  };
  assert.equal(Array.isArray(merged.contacts), true, "contacts must stay flat, never double-nested");
  assert.equal(merged.invite.code, "ABCDEFG");

  await dispatchSurfaceTool(manage, { agent: "ann", action: "set_moniker", contact: "a".repeat(64), moniker: "" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(manage, { agent: "ann", action: "set_away", contact: "a".repeat(64), text: "   " }, "mcp:1", rec.ctx);
  assert.equal("moniker" in (rec.calls[2]?.params ?? {}), false);
  assert.equal("text" in (rec.calls[3]?.params ?? {}), false);

  await dispatchSurfaceTool(manage, { agent: "ann", action: "create_two_way_invite", uses: 3, ttl: "7d" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(manage, { agent: "ann", action: "use_invite", code: "ABCDEFG" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(manage, { agent: "ann", action: "rotate_invite" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(manage, { agent: "ann", action: "revoke_invite", code: "ABCDEFG" }, "mcp:1", rec.ctx);
  assert.equal(rec.calls[4]?.params["two_way"], true);
  assert.equal(rec.calls[6]?.params["new"], true);
  assert.equal(rec.calls[7]?.params["revoke"], true);
});

void test("cello_discover, cello_listing, cello_signals_*, cello_notes_*, cello_reminders_*, cello_agent_info, cello_proof_read dispatch all actions", async () => {
  const rec = makeRecorder();

  await dispatchSurfaceTool(findTool("cello_discover"), { agent: "ann", action: "agents", tags: "cello" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_discover"), { agent: "ann", action: "my_listing" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_listing"), { agent: "ann", action: "publish", name: "Ann" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_signals_read"), { agent: "ann", action: "lookup", address: "a@b" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_signals_manage"), { agent: "ann", action: "request", kind: "usage" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_signals_endorse"), { agent: "ann", action: "propose", subject: "a".repeat(64), statement: "solid" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_notes_read"), { agent: "ann", action: "query", sql: "SELECT id FROM notes" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_notes_write"), { agent: "ann", action: "set", body: "hi", kind: "state" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_reminders_read"), { agent: "ann" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_reminders_write"), { agent: "ann", action: "remove", reminder: 3 }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_agent_info"), { section: "agents" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_agent_info"), { agent: "ann", section: "policies" }, "mcp:1", rec.ctx);
  await dispatchSurfaceTool(findTool("cello_proof_read"), { agent: "ann", action: "verify_session", session_id: "a".repeat(32) }, "mcp:1", rec.ctx);

  assert.deepEqual(rec.calls.map((c) => c.method), [
    "discover_agents",
    "listing_show",
    "listing_publish",
    "signals_lookup",
    "signals_request",
    "signals_endorse_propose",
    "note_query",
    "note_set",
    "reminder_list",
    "reminder_remove",
    "agents",
    "policy_list",
    "verify_session",
  ]);
  // section: "agents" still forwards caller + caller_surface without requiring agent.
  assert.deepEqual(rec.calls[10]?.params, { caller: "mcp:1", caller_surface: "mcp" });

  await assert.rejects(
    () => dispatchSurfaceTool(findTool("cello_reminders_write"), { agent: "ann", action: "remove", reminder: 0 }, "mcp:1", rec.ctx),
    (err: unknown) => err instanceof DaemonRefused && err.code === "bad_argument",
  );
});

void test("every MCP_SURFACE_TOOLS parameter matches kind and allowed enum values of its covered OPERATIONS", () => {
  const opByMethod = new Map(OPERATIONS.map((o) => [o.method, o]));
  for (const tool of MCP_SURFACE_TOOLS) {
    assert.ok(tool.covers.length >= 1, `${tool.tool} must cover at least one daemon operation`);
    const coveredParams = new Map<string, { kind: string; allowed?: readonly string[] }>();
    for (const method of tool.covers) {
      const op = opByMethod.get(method);
      assert.ok(op, `${tool.tool} covers unknown operation ${method}`);
      for (const p of op.params) {
        if (!p.programOnly) coveredParams.set(p.name, { kind: p.kind, ...(p.allowed ? { allowed: p.allowed } : {}) });
      }
    }
    for (const p of tool.params) {
      const orig = coveredParams.get(p.name);
      if (!orig) continue;
      assert.equal(p.kind, orig.kind, `${tool.tool}.${p.name} kind mismatch: ${p.kind} vs ${orig.kind}`);
      if (orig.allowed) {
        assert.deepEqual(
          [...(p.allowed ?? [])].sort(),
          [...orig.allowed].sort(),
          `${tool.tool}.${p.name} allowed enum drift`,
        );
      }
    }
  }
});

void test("legacyToolMigrationHint maps removed 0.0.354 tool names to their consolidated 28-tool replacement", () => {
  assert.match(legacyToolMigrationHint("cello_contact_add") ?? "", /cello_contact_manage/);
  assert.match(legacyToolMigrationHint("cello_channel_create") ?? "", /cello_channel_membership/);
  assert.match(legacyToolMigrationHint("cello_note_set") ?? "", /cello_notes_write/);
  assert.match(legacyToolMigrationHint("cello_discover_agents") ?? "", /cello_discover/);
  // Unchanged core tools and unknown names return undefined.
  assert.equal(legacyToolMigrationHint("cello_send"), undefined);
  assert.equal(legacyToolMigrationHint("cello_channel_post"), undefined);
  assert.equal(legacyToolMigrationHint("totally_unknown_tool"), undefined);
});
