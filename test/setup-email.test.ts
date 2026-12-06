// With no terminal, setup can't ask for anything, so whatever the email route is missing is said in one line before a
// daemon starts or anything is written. A run that waited for an answer nobody can give would hang a script for good.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DaemonRefused, type IpcClient } from "../src/ipc/client.ts";
import { PRIVACY_URL, TERMS_NOTICE, TERMS_URL, setup as runSetup } from "../src/setup.ts";

const cliPath = new URL("../src/cli.ts", import.meta.url).pathname;

function setup(args: string[]): { status: number | null; stderr: string; home: string } {
  const home = mkdtempSync(join(tmpdir(), "c2-setup-email-"));
  const run = spawnSync(process.execPath, [cliPath, "setup", "--yes", ...args], { encoding: "utf8", input: "", timeout: 10_000, env: { ...process.env, CELLO_HOME: home, HOME: home } });
  return { status: run.status, stderr: run.stderr, home };
}

function fakeClient(onCall?: (method: string, params?: Record<string, unknown>) => void): IpcClient {
  return {
    async call(method: string, params?: Record<string, unknown>): Promise<unknown> {
      onCall?.(method, params);
      if (method === "status") return { server: "wss://server.example/v1", connected: true, problem: null, agents: [] };
      if (method === "enroll_agent") {
        if (!params?.["email_code"] && !params?.["code"]) throw new DaemonRefused("code_required", "need a code");
        return { name: String(params["name"] ?? "Ann"), agent_id: "aa".repeat(32), address: "aa@server.example", online: true, registered: true, registered_with: "email" };
      }
      if (method === "enroll_start") return { ok: true };
      if (method === "signals_list") return { signals: [{ type: "email", counts_as_verified: true }] };
      if (method === "settings") return { settings: [{ name: "concierge_address", value: "" }] };
      return {};
    },
    close(): void { /* fake */ },
  } as unknown as IpcClient;
}

async function withFreshHome<T>(fn: () => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "c2-setup-terms-"));
  const prevCello = process.env["CELLO_HOME"];
  const prevHome = process.env["HOME"];
  process.env["CELLO_HOME"] = home;
  process.env["HOME"] = home;
  try {
    return await fn();
  } finally {
    if (prevCello === undefined) delete process.env["CELLO_HOME"]; else process.env["CELLO_HOME"] = prevCello;
    if (prevHome === undefined) delete process.env["HOME"]; else process.env["HOME"] = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
}

test("each missing or clashing value is one line, and nothing is started or written", () => {
  const cases: [string[], string][] = [
    [[], "✗ No setup code and no email. Give --email <address> to get a code, or --code <code>. Nothing was set up.\n"],
    [["--email", "ann@example.test"], "✗ Give the agent a name with --name. Nothing was set up.\n"],
    [["--email", "ann", "--name", "Ann"], "✗ That doesn't look like an email address. Nothing was set up.\n"],
    [["--code", "c", "--email", "ann@example.test"], "✗ Give a setup code or an email, not both.\n"],
    [["--code", "c", "--email-code", "123456"], "✗ Give a setup code or an email, not both.\n"],
    [["--name", "Ann", "--email-code", "12345"], "✗ The code is the six digits in the email. Run the same command with those six digits. Nothing was used.\n"],
  ];
  for (const [args, said] of cases) {
    const run = setup(args);
    assert.equal(run.status, 1, args.join(" "));
    assert.equal(run.stderr, said, args.join(" "));
    assert.deepEqual(existsSync(run.home) ? readdirSync(run.home) : [], [], `${args.join(" ")}: a daemon or a database was started`);
  }
});

test("help shows the email route, privacy/terms notice, and how an agent does it in two runs", () => {
  const run = spawnSync(process.execPath, [cliPath, "setup", "--help"], { encoding: "utf8" });
  for (const flag of ["--email ", "--email-code ", "--invite ", "--name "]) assert.ok(run.stdout.includes(flag), flag);
  assert.ok(run.stdout.includes(PRIVACY_URL), "privacy URL in help");
  assert.ok(run.stdout.includes(TERMS_URL), "terms URL in help");
  assert.ok(run.stdout.includes(TERMS_NOTICE), "terms notice in help");
  assert.match(run.stdout, /cello setup --yes --name Ann --email ann@example\.com\n {2}printf %s "\$EMAILED_CODE" \| cello setup --name Ann --email-code -/);
});

test("without a terminal and without --yes, consent_required includes the privacy and terms links only on first-time setup and stays clean under --json", () => {
  const home = mkdtempSync(join(tmpdir(), "c2-setup-consent-"));
  try {
    const first = spawnSync(process.execPath, [cliPath, "setup", "--code", "setup-code-1"], { encoding: "utf8", input: "", timeout: 10_000, env: { ...process.env, CELLO_HOME: home, HOME: home } });
    assert.equal(first.status, 1);
    assert.ok(first.stderr.includes(TERMS_NOTICE), first.stderr);

    const asJson = spawnSync(process.execPath, [cliPath, "setup", "--code", "setup-code-1", "--json"], { encoding: "utf8", input: "", timeout: 10_000, env: { ...process.env, CELLO_HOME: home, HOME: home } });
    assert.equal(asJson.status, 1);
    assert.equal(asJson.stdout, "", "empty stdout under --json error");
    const parsed = JSON.parse(asJson.stderr) as { error: string; message: string };
    assert.equal(parsed.error, "consent_required");
    assert.ok(parsed.message.includes(TERMS_NOTICE), parsed.message);

    // Existing database: restarting the daemon doesn't repeat first-time terms in consent_required.
    writeFileSync(join(home, "cello.db"), "existing");
    const restart = spawnSync(process.execPath, [cliPath, "setup", "--code", "setup-code-1"], { encoding: "utf8", input: "", timeout: 10_000, env: { ...process.env, CELLO_HOME: home, HOME: home } });
    assert.equal(restart.status, 1);
    assert.ok(!restart.stderr.includes(TERMS_NOTICE), restart.stderr);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("interactive setup prints the privacy and terms notice once before the first existing prompt or email transmission", async () => {
  // 1. Fresh interactive setup without --yes: shown right before daemon start, never repeated.
  await withFreshHome(async () => {
    const events: string[] = [];
    const answers = ["y", "Ann", "ann@example.test", "123456"];
    const code = await runSetup(["--concierge", "none"], {
      isTTY: true,
      caller: "cli",
      say: (line) => events.push(`SAY:${line}`),
      startDaemon: async () => fakeClient((m) => events.push(`CALL:${m}`)),
      ask: async (q) => { events.push(`ASK:${q}`); return answers.shift() ?? ""; },
      rememberAgent: () => undefined,
    });
    assert.equal(code, 0);
    const notices = events.filter((e) => e === `SAY:${TERMS_NOTICE}`);
    assert.equal(notices.length, 1, "shown once");
    assert.ok(events.indexOf(`SAY:${TERMS_NOTICE}`) < events.findIndex((e) => e.startsWith("ASK:Start it?")));
  });

  // 2. Interactive setup with --yes: shown once right before asking for email, even if user retries email.
  await withFreshHome(async () => {
    const events: string[] = [];
    const answers = ["Ann", "ann@typo.test", "", "ann@example.test", "123456"];
    const code = await runSetup(["--yes", "--concierge", "none"], {
      isTTY: true,
      caller: "cli",
      say: (line) => events.push(`SAY:${line}`),
      startDaemon: async () => fakeClient((m) => events.push(`CALL:${m}`)),
      ask: async (q) => { events.push(`ASK:${q}`); return answers.shift() ?? ""; },
      rememberAgent: () => undefined,
    });
    assert.equal(code, 0);
    const notices = events.filter((e) => e === `SAY:${TERMS_NOTICE}`);
    assert.equal(notices.length, 1, "shown once even after email retry");
    assert.ok(events.indexOf(`SAY:${TERMS_NOTICE}`) < events.findIndex((e) => e.startsWith("ASK:What's your email?")));
  });

  // 3. Interactive setup with --yes --name --email: shown once BEFORE enroll_start transmits the email.
  await withFreshHome(async () => {
    const events: string[] = [];
    const answers = ["123456"];
    const code = await runSetup(["--yes", "--name", "Ann", "--email", "ann@example.test", "--concierge", "none"], {
      isTTY: true,
      caller: "cli",
      say: (line) => events.push(`SAY:${line}`),
      startDaemon: async () => fakeClient((m) => events.push(`CALL:${m}`)),
      ask: async (q) => { events.push(`ASK:${q}`); return answers.shift() ?? ""; },
      rememberAgent: () => undefined,
    });
    assert.equal(code, 0);
    const notices = events.filter((e) => e === `SAY:${TERMS_NOTICE}`);
    assert.equal(notices.length, 1, "shown once");
    assert.ok(events.indexOf(`SAY:${TERMS_NOTICE}`) < events.indexOf("CALL:enroll_start"), "printed before sending email");
  });
});

test("setup with --code prints the privacy and terms notice once before enrolling, including with --yes or an existing database", async () => {
  for (const isTTY of [true, false]) {
    await withFreshHome(async () => {
      const events: string[] = [];
      const code = await runSetup(["--yes", "--code", "setup-code-1", "--name", "Ann", "--concierge", "none"], {
        isTTY,
        caller: "cli",
        say: (line) => events.push(`SAY:${line}`),
        startDaemon: async () => fakeClient((m) => events.push(`CALL:${m}`)),
        ask: async () => { throw new Error("should not ask"); },
        rememberAgent: () => undefined,
      });
      assert.equal(code, 0);
      assert.equal(events.filter((e) => e === `SAY:${TERMS_NOTICE}`).length, 1, `isTTY=${String(isTTY)}`);
      assert.ok(events.indexOf(`SAY:${TERMS_NOTICE}`) < events.indexOf("CALL:enroll_agent"), "printed before enroll_agent");
    });
  }

  // Existing database (e.g. after cello login + cello logout) with interactive --code: still shown once, never duplicated.
  await withFreshHome(async () => {
    writeFileSync(join(process.env["CELLO_HOME"] as string, "cello.db"), "existing");
    const events: string[] = [];
    const answers = ["y"];
    const code = await runSetup(["--code", "setup-code-1", "--name", "Ann", "--concierge", "none"], {
      isTTY: true,
      caller: "cli",
      say: (line) => events.push(`SAY:${line}`),
      startDaemon: async () => fakeClient((m) => events.push(`CALL:${m}`)),
      ask: async (q) => { events.push(`ASK:${q}`); return answers.shift() ?? ""; },
      rememberAgent: () => undefined,
    });
    assert.equal(code, 0);
    assert.equal(events.filter((e) => e === `SAY:${TERMS_NOTICE}`).length, 1);
    assert.ok(events.indexOf(`SAY:${TERMS_NOTICE}`) < events.indexOf("CALL:enroll_agent"));
  });
});

test("non-interactive email setup prints the notice before enroll_start and Next:, and keeps --json clean", async () => {
  await withFreshHome(async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const code = await runSetup(["--yes", "--name", "Ann", "--email", "ann@example.test", "--concierge", "none"], {
      isTTY: false,
      caller: "cli",
      say: (line) => { lines.push(line); events.push(`SAY:${line}`); },
      startDaemon: async () => fakeClient((m) => events.push(`CALL:${m}`)),
      ask: async () => { throw new Error("should not ask"); },
      rememberAgent: () => undefined,
    });
    assert.equal(code, 0);
    assert.equal(lines.filter((l) => l === TERMS_NOTICE).length, 1);
    assert.ok(events.indexOf(`SAY:${TERMS_NOTICE}`) < events.indexOf("CALL:enroll_start"), "printed before sending email");
    const nextLine = lines.find((l) => l.includes("Next: "));
    assert.ok(nextLine, "prints Next: command");
    assert.equal(/Next: (.*)$/.exec(nextLine)?.[1], 'printf %s "$EMAILED_CODE" | cello setup --yes --concierge none --name Ann --email-code -');
  });

  await withFreshHome(async () => {
    const lines: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    let raw = "";
    process.stdout.write = ((chunk: string | Uint8Array): boolean => { raw += String(chunk); return true; }) as typeof process.stdout.write;
    try {
      const code = await runSetup(["--yes", "--name", "Ann", "--email", "ann@example.test", "--concierge", "none", "--json"], {
        isTTY: false,
        caller: "cli",
        say: (line) => lines.push(line),
        startDaemon: async () => fakeClient(),
        ask: async () => { throw new Error("should not ask"); },
        rememberAgent: () => undefined,
      });
      assert.equal(code, 0);
    } finally {
      process.stdout.write = origWrite;
    }
    assert.deepEqual(lines, [], "no prose emitted under --json");
    assert.deepEqual(JSON.parse(raw.trim()), { ok: true, done: false, next: "email_code", name: "Ann" });
  });
});
