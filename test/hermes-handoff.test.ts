// A Desktop chat on a remote connection lives in a 'hermes serve' backend, apart from the gateway that holds the agent.
// Two real processes with the real plugin in a real Hermes: the backend binds the session its chat opened, and the
// gateway hands that chat its reply. The desktop's table of live chats is the one stand-in, a function that records.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const checkout = process.env["HERMES_CHECKOUT"] ?? join(process.env["HOME"] as string, ".hermes", "hermes-agent");
const python = process.env["HERMES_PYTHON"] ?? join(checkout, "venv", "bin", "python3");
const driver = new URL("./hermes-handoff-driver.py", import.meta.url).pathname;
const plugin = new URL("../hermes/plugin/", import.meta.url).pathname;
const CHAT = "20261109_165416_46dc25";
const SESSION = "0123456789abcdef0123456789abcdef";

const launch = (mode: string, ...extra: string[]): string[] => ["-I", "-c", `import sys, runpy; sys.path.insert(0, ${JSON.stringify(checkout)}); sys._hermes_relaunched = True; sys.argv = [${[driver, mode, ...extra].map((a) => JSON.stringify(a)).join(", ")}]; runpy.run_path(${JSON.stringify(driver)}, run_name="__main__")`];

const findInstallStateDir = (): string | undefined => {
  const installsRoot = join(checkout, "..", "installs");
  if (!existsSync(installsRoot)) return undefined;
  const entry = readdirSync(installsRoot).find((name) => existsSync(join(installsRoot, name, "facts.json")));
  return entry ? join(installsRoot, entry) : undefined;
};

const envOf = (home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERMES_HOME: home,
    HERMES_INSTALL_STATE_DIR: findInstallStateDir(),
    ...extra,
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith("HERMES_SESSION_") || key === "HERMES_SESSION_ID" || key === "HERMES_SESSION_KEY") {
      delete env[key];
    }
  }
  return env;
};

test("a reply reaches the Desktop chat that opened the session, through the backend that holds it", { skip: existsSync(python) ? false : `no Hermes python at ${python}: set HERMES_PYTHON` }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cello-ho-")));
  mkdirSync(join(home, "plugins", "cello"), { recursive: true });
  for (const file of ["plugin.yaml", "__init__.py"]) copyFileSync(join(plugin, file), join(home, "plugins", "cello", file));
  writeFileSync(join(home, "config.yaml"), "plugins:\n  enabled:\n    - cello\n  entries:\n    cello:\n      allow_gateway_injection: true\n");
  writeFileSync(join(home, ".env"), "CELLO_AGENT_NAME=Desk\n");
  const env = envOf(home, { CELLO_AGENT_NAME: "Desk" });

  const client = spawn(python, launch("client"), { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  client.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  client.stderr.on("data", (d: Buffer) => { err += d.toString(); });
  try {
    for (let i = 0; i < 300 && !out.includes("\"ready\""); i++) {
      if (client.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(out, /"ready"/, `the backend didn't start: ${err}`);
    const bindings = JSON.parse(readFileSync(join(home, "cello", "session-bindings.json"), "utf8")) as Record<string, string>;
    assert.equal(bindings[SESSION], CHAT, "the session is bound to the chat that opened it");

    const gateway = spawnSync(python, launch("gateway"), { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(gateway.status, 0, gateway.stderr);
    const result = JSON.parse(gateway.stdout.trim().split("\n").at(-1) as string) as Record<string, unknown>;
    assert.deepEqual(result, { landing: CHAT, fallback: [], refused: false }, "the reply went to the Desktop chat, not the agent's own");
    assert.match(gateway.stderr, /chat_not_live_here/, "a refusal is logged with its reason");
    assert.equal(existsSync(join(home, "cello", "clients", "4000000000.sock")), false, "a dead backend's socket is cleared");

    // spawnSync held this loop, so the backend's lines are read now.
    for (let i = 0; i < 50 && !out.includes("content"); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    const queued = out.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => "content" in line);
    assert.deepEqual(queued[0], { session_key: CHAT, content: `[CELLO] a reply on session ${SESSION}` });
  } finally {
    client.kill();
  }
});

test("under a multiplexed v0.23+ gateway, a secondary profile wakes its own local-* Desktop chat without permission_denied", { skip: existsSync(python) ? false : `no Hermes python at ${python}: set HERMES_PYTHON` }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cello-mux-")));
  const elleHome = join(home, "profiles", "elle");
  for (const dir of [home, elleHome]) {
    mkdirSync(join(dir, "plugins", "cello"), { recursive: true });
    for (const file of ["plugin.yaml", "__init__.py"]) copyFileSync(join(plugin, file), join(dir, "plugins", "cello", file));
  }
  const cfg = "plugins:\n  enabled:\n    - cello\n  entries:\n    cello:\n      allow_gateway_injection: true\n";
  writeFileSync(join(home, "config.yaml"), `gateway:\n  multiplex_profiles: true\n${cfg}`);
  writeFileSync(join(home, ".env"), "CELLO_AGENT_NAME=Main\n");
  writeFileSync(join(elleHome, "config.yaml"), cfg);
  writeFileSync(join(elleHome, ".env"), "CELLO_AGENT_NAME=Elle\n");

  const run = spawnSync(python, launch("multiplex", home), {
    env: envOf(home),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout.trim().split("\n").at(-1) as string) as {
    elle_admitted: Array<{ chat_id: string; text: string; session_key: string }>;
    main_admitted: Array<unknown>;
    fallback: string[];
  };
  const elleChat = `local-${"e".repeat(64)}`;
  assert.deepEqual(result.elle_admitted, [{
    chat_id: elleChat,
    text: "[CELLO] for Elle Desktop",
    session_key: `agent:elle:local:dm:${elleChat}`,
  }], "Elle's local-* Desktop chat (even post-compression) receives the wake on Elle's LocalSessionAdapter");
  assert.deepEqual(result.main_admitted, [], "another profile's local-* chat is never touched");
  assert.deepEqual(result.fallback, [
    "[CELLO] wrong profile chat",
    "[CELLO] closed Desktop chat",
  ], "cross-profile or closed local-* chats safely fall back to Elle's own CELLO chat");
});

test("detached Telegram sessions and compressed sessions resolve via Hermes storage interface without falling back", { skip: existsSync(python) ? false : `no Hermes python at ${python}: set HERMES_PYTHON` }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cello-det-")));
  mkdirSync(join(home, "plugins", "cello"), { recursive: true });
  for (const file of ["plugin.yaml", "__init__.py"]) copyFileSync(join(plugin, file), join(home, "plugins", "cello", file));
  writeFileSync(join(home, "config.yaml"), "plugins:\n  enabled:\n    - cello\n  entries:\n    cello:\n      allow_gateway_injection: true\n");
  writeFileSync(join(home, ".env"), "CELLO_AGENT_NAME=Lord_Hermes\n");

  const run = spawnSync(python, launch("detached_and_compressed", home), {
    env: envOf(home),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /get_compression_tip|AttributeError/, "never triggers deprecated SessionDB.get_compression_tip");
  const result = JSON.parse(run.stdout.trim().split("\n").at(-1) as string) as {
    resolved_tip: string;
    admitted: Array<{ session_key: string; session_id: string; content: string; plugin_id: string; adapter: string }>;
    fallback: string[];
  };
  assert.equal(result.resolved_tip, "20261227_140000_comp01");
  assert.deepEqual(result.fallback, ["[CELLO] denied detached reply"], "authorized detached/compressed replies route without fallback, while disallowed injection fails closed");
  assert.equal(result.admitted.length, 2);
  assert.deepEqual(result.admitted[0], {
    session_key: "agent:main:detached:20261208_110843_2557379c",
    session_id: "20261227_140000_comp01",
    content: "[CELLO] detached reply",
    plugin_id: "cello",
    adapter: "LocalSessionAdapter",
  });
  assert.equal(result.admitted[1]?.session_id, "20261227_141000_comp02");
  assert.equal(result.admitted[1]?.content, "[CELLO] compressed reply");
});
