// The daemon: the local socket opens first, so a client never sees "failed" while it's coming up.
import { doorbellWarning } from "./doorbell-warning.ts";
import { inboxReminder } from "./inbox-reminder.ts";
import { hostedPortalUrl, isHostedMode } from "../hosted.ts";
import { verifyTranscript } from "../local-operations.ts";
import { verifySeal } from "../verify-seal.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { HELLO_METHOD, daemonProof, ipcHandshakeRequired, newIpcKey } from "../ipc/handshake.ts";
import { createServer, type Socket, createConnection } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { DEFAULT_WAIT_SECONDS } from "../ipc/operations.ts";
import { addCommand } from "../notifier-types.ts";
import type { IpcNotification, IpcRequest, IpcResponse } from "../ipc/protocol.ts";
import { CONFIG_SERVER_URL, type Doorbell, Engine, LocalError, ONCE_WRITTEN, type Signal } from "./engine.ts";
import { type RunningAccountPage, serveAccountPage } from "./account-page.ts";
import { Channels } from "./channels.ts";
import { Discovery } from "./discovery.ts";
import { requirePerson as requirePersonFor } from "./errors.ts";
import { NoteQueries } from "./note-query.ts";
import { Notes } from "./notes.ts";
import { Notifiers } from "./notifiers.ts";
import { logEvent } from "./log.ts";
import { currentSetting } from "./settings.ts";
import { celloHome, databasePath, endpointIsFile, holdsOldVersion, ipcKeyPath, oldVersionMessage, operatorSocketPath, socketPath } from "./paths.ts";
import { TELEGRAM } from "./telegram.ts";
import { Store } from "./store.ts";
import { daemonServiceStatus } from "./service.ts";
import { DaemonUpdater, currentCliVersion, readUpdateState, recordBootStart } from "./updater.ts";

const home = celloHome();
if (holdsOldVersion(home)) {
  logEvent("daemon.old_version_data", { message: oldVersionMessage(home) });
  process.exit(1);
}
mkdirSync(home, { recursive: true, mode: 0o700 });
// Record boot start before initializing Store/Engine so startup crashes on a bad upgrade are caught and blocklisted.
recordBootStart(home);
const path = socketPath(home);
const ipcKey = ipcHandshakeRequired() ? newIpcKey() : undefined;

// One daemon per home. A socket file nobody answers on is left over from a crash.
async function clearStaleSocket(): Promise<void> {
  if (endpointIsFile() && !existsSync(path)) return;
  const answered = await new Promise<boolean>((resolve) => {
    const probe = createConnection(path);
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
  if (answered) throw new Error(`a daemon is already running on ${path}`);
  if (endpointIsFile()) unlinkSync(path);
}

// Identity and state never live on a connection. Every call names its agent and its caller.
// A caller is a plain string, not a proof: only this machine's owner can open this socket, and the worst a caller
// can do by lying is pose as another caller of the same owner.
// The holder is a caller. Sockets here are only a way to reach a caller right now, and can vanish at any moment.
interface Holder { caller: string; since: number }
interface Listener { socket: Socket; caller: string; releaseOnClose: boolean; onBell?: (bell: Doorbell) => void; onRestart?: () => void }

await clearStaleSocket();
const store = new Store(databasePath(home));
// The server is named once, and then lives in the database, so moving the database and its key moves everything.
const serverUrl = process.argv[2] ?? store.getConfig(CONFIG_SERVER_URL);
if (!serverUrl) {
  logEvent("daemon.no_server", { message: "no server is set for this data yet. Run: cello setup, or cello login --server <url>" });
  process.exit(1);
}
const sockets = new Set<Socket>();
const holders = new Map<string, Holder>();
const listeners = new Map<string, Set<Listener>>();

function writeFrame(socket: Socket, frame: IpcNotification): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
}

function ring(agentHex: string, bell: Doorbell): void {
  for (const listener of listeners.get(agentHex) ?? []) {
    if (listener.onBell) listener.onBell(bell);
    else writeFrame(listener.socket, { notification: bell.type, data: { ...bell } });
  }
}

const engine = new Engine(store, serverUrl, { ring, channelPush: (frame) => channels.onPush(frame), reachable: (agent) => holders.has(agent), notesOnRead: (agent, sessions) => notes.onRead(agent, sessions), tick: () => ringNotes() });
const channels = new Channels(store, engine.channelHost());
const discovery = new Discovery({ ...engine.discoveryHost(), channelSigner: (agentHex, channelHex) => channels.adminSigner(agentHex, channelHex), lookupSignals: (agentHex, address) => engine.wallet.lookup(agentHex, address) });
const notifiers = new Notifiers(store, engine.notifierHost(), TELEGRAM, operatorSocketPath(home));
const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, "hex"));
const notes: Notes = new Notes(store, engine.governance.reach, {
  agentName: (agentHex) => engine.agentName(agentHex),
  holdsMessage: (agentHex, sessionHex, position) => store.entryAt(fromHex(agentHex), fromHex(sessionHex), position) !== undefined,
  holdsPost: (agentHex, channelHex, position) => channels.holdsPost(agentHex, channelHex, position),
  sessionOpen: (agentHex, sessionHex) => engine.sessionOpen(agentHex, sessionHex),
  isContact: (agentHex, contactHex) => engine.governance.contacts.get(fromHex(agentHex), fromHex(contactHex)) !== undefined,
  // A hold alone hears nothing: only a session set to be woken, or a wait in progress, gets a doorbell.
  heard: (agentHex) => (listeners.get(agentHex)?.size ?? 0) > 0,
  bell: (agentHex, noteHex) => ring(agentHex, { type: "note_due", agent: engine.agentName(agentHex), agent_id: agentHex, note_id: noteHex }),
  agents: () => engine.agentHexes(),
});
const noteQueries = new NoteQueries();
// Rings the notes whose check-by time has passed, each once. A failure is one agent's, and is logged by name.
function ringNotes(only?: string): void {
  for (const agentHex of only === undefined ? engine.agentHexes() : [only]) {
    try {
      notes.ringDue(agentHex);
    } catch (err: unknown) {
      logEvent("note.ring_check_failed", { agent: agentHex, message: err instanceof Error ? err.message : String(err) });
    }
  }
}
const STALL_RESOLUTION_MS = 5;
const mainThreadDelay = monitorEventLoopDelay({ resolution: STALL_RESOLUTION_MS });
mainThreadDelay.enable();

function text(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) throw new LocalError("bad_argument", `${key} must be a non-empty string`);
  return value;
}

function optionalText(params: Record<string, unknown>, key: string): string | undefined {
  return params[key] === undefined ? undefined : text(params, key);
}

function describeCaller(caller: string): string {
  if (caller === "cli") return "the command line on this machine";
  return caller.startsWith("mcp:") ? "another session" : `the caller "${caller}"`;
}

function takeHold(agentHex: string, caller: string, force: boolean): void {
  const holder = holders.get(agentHex);
  if (holder && holder.caller !== caller) {
    if (!force) throw new LocalError("agent_held", `${describeCaller(holder.caller)} is acting as ${engine.agentName(agentHex)}. Stop and ask your operator before passing force: true to take over.`);
    for (const listener of [...(listeners.get(agentHex) ?? [])]) {
      if (listener.caller === caller) continue;
      // A wait in progress ends now and says why, rather than running out its time.
      if (listener.onBell) listener.onBell({ type: "agent_displaced", agent: engine.agentName(agentHex), agent_id: agentHex });
      else writeFrame(listener.socket, { notification: "agent_displaced", data: { agent: engine.agentName(agentHex), agent_id: agentHex } });
      listeners.get(agentHex)?.delete(listener);
    }
  }
  if (holder?.caller !== caller) {
    holders.set(agentHex, { caller, since: Date.now() });
    // A new holder hasn't seen this agent's channel notes, whichever call it took the agent with.
    notes.takenUp(agentHex);
  }
}

// Every call that acts as an agent passes through here, with its identity in the call itself.
function acting(params: Record<string, unknown>): string {
  const agent = engine.resolveAgent(text(params, "agent"));
  takeHold(agent, text(params, "caller"), params["force"] === true);
  return agent;
}

// A send, new session, channel setup, or timed note from an MCP session no doorbell reaches says so, or it never hears the wakeups.
function withDoorbellWarning<T>(answer: T, agentHex: string, params: Record<string, unknown>): T {
  const warning = doorbellWarning(listeners.get(agentHex) ?? [], optionalText(params, "caller") ?? "", engine.agentName(agentHex));
  return warning && answer && typeof answer === "object" ? { ...answer, doorbell_warning: warning } : answer;
}

// After starting or closing a session, remind the caller when other conversations have unread messages waiting.
function withInboxReminder<T>(answer: T, agentHex: string, excludeSessionHex: string | undefined, params: Record<string, unknown>): T {
  const reminder = inboxReminder(engine.unreadInboxSummary(agentHex, excludeSessionHex), params);
  return reminder && answer && typeof answer === "object" ? { ...answer, ...reminder } : answer;
}

// Naming an agent is enough for what doesn't speak for it in a conversation, such as its wallet and its notifiers: no hold is taken.
function named(params: Record<string, unknown>): string {
  return engine.resolveAgent(text(params, "agent"));
}

// Read-only server-wide lookups (such as directory discovery) take no hold and need no --agent when one exists here.
function anyAgent(params: Record<string, unknown>): string {
  if (typeof params["agent"] === "string" && params["agent"].length > 0) return engine.resolveAgent(params["agent"]);
  const agents = (engine.agents() as { agents: { agent_id: string; online: boolean }[] }).agents;
  const chosen = agents.find((a) => a.online) ?? agents[0];
  if (!chosen) throw new LocalError("no_agent", "No agent is set up on this machine yet. Run: cello setup");
  return chosen.agent_id;
}

// One answer per agent this daemon holds, all at once, so a slow issuer costs the call one wait rather than one per agent.
// Every failure is that agent's line, with its code and words, and never the whole call's: one agent can't stop the rest.
async function eachAgent(work: (agentHex: string) => Promise<unknown>): Promise<unknown> {
  const agents = await Promise.all(engine.agentHexes().map(async (agentHex) => {
    let name = agentHex;
    try {
      name = engine.agentName(agentHex);
      return { agent: name, agent_id: agentHex, ok: true, ...(await work(agentHex) as object) };
    } catch (err: unknown) {
      if (err instanceof LocalError) return { agent: name, agent_id: agentHex, ok: false, error: err.code, message: err.message };
      const message = err instanceof Error ? err.message : String(err);
      logEvent("daemon.each_agent.failed", { agent: agentHex, message });
      return { agent: name, agent_id: agentHex, ok: false, error: "internal_error", message: `This agent's request failed inside the daemon: ${message}` };
    }
  }));
  return { agents };
}

function requirePerson(params: Record<string, unknown>): void {
  if (params["person_confirmed"] !== true) {
    if (isHostedMode()) {
      throw new LocalError("person_required", `This needs your human operator to approve it in the Trust Portal at ${hostedPortalUrl()}. Nothing changed.`);
    }
    throw new LocalError("person_required", "This needs a human operator at their own terminal, on this machine, with the cello command. Nothing changed.");
  }
}

// retire --forget, and remove-agent: retire, then drop everything this daemon keeps live for the agent.
async function removeAgent(agent: string, reason: unknown): Promise<unknown> {
  const answer = await engine.removeAgent(agent, reason);
  holders.delete(agent);
  notifiers.forget(agent);
  engine.reminders.forget(agent);
  notes.forget(agent);
  return answer;
}

// For a command a person will paste into a shell: single quotes, so nothing in an agent's text is run or expanded.
const shellQuoted = (value: unknown): string => `'${String(value ?? "").replaceAll("'", "'\\''")}'`;

// The whole command, options included, so what the person runs is what the agent asked for and not a plainer Reminder.
function reminderSetCommand(agent: string, params: Record<string, unknown>): string {
  const flags = [
    ...(params["at_start"] === true ? ["--at-start"] : []),
    ...(["every_messages", "every_minutes", "with", "session", "for_minutes"] as const).flatMap((name) => (params[name] === undefined ? [] : [`--${name.replace("_", "-")} ${shellQuoted(params[name])}`])),
  ];
  return ["cello reminder-set", shellQuoted(params["text"]), ...flags, `--agent ${agent}`].join(" ");
}

// Whose notes a call is about: the agent it names as itself, unless it names another as owner.
function noteOwner(writer: string, params: Record<string, unknown>): string {
  return params["owner"] === undefined ? writer : engine.resolveAgent(text(params, "owner"));
}

// Reminders and notifiers are open to anyone unless their agent's lock is on. Then a change takes a person, as governance does.
function unlessLocked(agent: string, key: string, params: Record<string, unknown>, what: string, command: string): void {
  if (engine.governance.reach.setting(new Uint8Array(Buffer.from(agent, "hex")), key) === "true") return;
  requirePersonFor(params, `${what} The lock is the setting ${key}.`, command);
}

function stopListening(socket: Socket): void {
  for (const [agent, set] of listeners) {
    // All of this socket's listeners go first, so a wait in progress on it can't keep a dead caller's hold alive.
    const gone = [...set].filter((listener) => listener.socket === socket);
    for (const listener of gone) set.delete(listener);
    for (const listener of gone) {
      const stillThere = [...set].some((other) => other.caller === listener.caller);
      // A session's hold lasts as long as it can be reached. The command line's lasts until it lets go.
      if (listener.releaseOnClose && !stillThere && holders.get(agent)?.caller === listener.caller) holders.delete(agent);
    }
  }
}

// A Claude session (caller mcp:<uuid>) talks over one long-lived connection, so when its last one closes the session is
// gone, and every hold it took goes with it, however it was taken. Identity still comes from each call; only the hold ends.
// The command line and named callers like hermes may connect per call, so their holds last until they let go.
const sessionSockets = new Map<string, Set<Socket>>();

function noteSessionSocket(socket: Socket, caller: unknown): void {
  if (typeof caller !== "string" || !caller.startsWith("mcp:")) return;
  const set = sessionSockets.get(caller) ?? new Set<Socket>();
  set.add(socket);
  sessionSockets.set(caller, set);
}

function releaseSessionHolds(socket: Socket): void {
  for (const [caller, set] of sessionSockets) {
    if (!set.delete(socket) || set.size > 0) continue;
    sessionSockets.delete(caller);
    for (const [agent, holder] of holders) if (holder.caller === caller) holders.delete(agent);
  }
}

let shuttingDown = false;
let inFlightRpcs = 0;

function shutdown(reason: "stop" | "upgrade" = "stop"): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logEvent("daemon.stopping", { reason });
  if (reason === "upgrade") {
    const notified = new Set<Socket>();
    for (const set of listeners.values()) {
      for (const listener of [...set]) {
        if (listener.onRestart) {
          listener.onRestart();
          notified.add(listener.socket);
        }
      }
    }
    for (const socket of sockets) {
      if (!notified.has(socket)) {
        writeFrame(socket, { notification: "daemon_restarting", data: {} });
        notified.add(socket);
      }
    }
  }
  const finish = (): void => {
    updater.stop();
    void accountPage?.close();
    channels.stop();
    notifiers.stop();
    engine.stop();
    for (const socket of sockets) socket.destroy();
    ipc.close(() => {
      store.close();
      process.exit(0);
    });
  };
  if (reason !== "upgrade") {
    finish();
    return;
  }
  // Give in-flight non-wait RPCs and restarting frames a brief window to flush before exiting cleanly for respawn.
  const deadline = Date.now() + 2000;
  const poll = (): void => {
    if (inFlightRpcs <= 0 || Date.now() >= deadline) {
      setTimeout(finish, 100);
      return;
    }
    setTimeout(poll, 50);
  };
  poll();
}

// A result that counts only once it's written to an open socket. That protects a caller that hung up first.
// It can't protect one killed after the write and before reading it: written isn't the same as read.
class AfterWrite {
  readonly result: unknown;
  readonly commit: () => void;
  constructor(result: unknown, commit: () => void) {
    this.result = result;
    this.commit = commit;
  }
}

// For a program passing a read on: it counts only when the program says it reached whoever asked. Tokens live in memory,
// so after a restart or this long the messages are simply still unread.
const DEFERRED_READ_MS = 5 * 60_000;
const deferredReads = new Map<string, { agent: string; commit: () => void; timer: NodeJS.Timeout }>();

function delivered(params: Record<string, unknown>, agent: string, read: { result: unknown; commit: () => void }): unknown {
  if (params["defer_commit"] !== true) return new AfterWrite(read.result, read.commit);
  const token = randomUUID();
  const timer = setTimeout(() => deferredReads.delete(token), DEFERRED_READ_MS);
  timer.unref();
  deferredReads.set(token, { agent, commit: read.commit, timer });
  return { ...(read.result as object), commit_token: token };
}

function waitForEvent(socket: Socket, agent: string, caller: string, seconds: number): Promise<unknown> {
  return new Promise((resolve) => {
    const set = listeners.get(agent) ?? new Set<Listener>();
    listeners.set(agent, set);
    const finish = (outcome: unknown): void => {
      clearTimeout(timer);
      socket.off("close", gone);
      set.delete(listener);
      resolve(outcome);
    };
    const listener: Listener = {
      socket,
      caller,
      releaseOnClose: false,
      onBell: (bell) => finish({ event: bell.type, ...bell }),
      onRestart: () => finish({ event: "restarting" }),
    };
    const gone = (): void => finish({ event: "caller_gone" });
    const timer = setTimeout(() => finish({ event: "timeout" }), seconds * 1000);
    socket.once("close", gone);
    set.add(listener);
  });
}

function governed(method: string, params: Record<string, unknown>): unknown {
  const named = params["agent"] === undefined ? undefined : engine.resolveAgent(text(params, "agent"));
  const id = named === undefined ? undefined : new Uint8Array(Buffer.from(named, "hex"));
  const g = engine.governance;
  if (method === "settings") return g.listSettings(id);
  if (method === "settings_set") {
    const answer = g.settingsSet(id, named, params);
    channels.settingsChanged();
    return answer;
  }
  if (!id || !named) throw new LocalError("no_current_agent", "name the agent");
  switch (method) {
    case "contacts": return g.listContacts(id);
    case "contact_add": return g.contactAdd(id, named, params);
    case "contact_remove": {
      // Remembered, so a note about this contact can tell it was removed from one that was never added. Written before the
      // contact goes: a daemon that stops between the two leaves a record that means nothing while the contact is still there.
      const contact = typeof params["contact"] === "string" && /^[0-9a-fA-F]{64}$/.test(params["contact"]) ? params["contact"].toLowerCase() : undefined;
      if (contact !== undefined && g.contacts.get(id, fromHex(contact)) !== undefined) notes.contactRemoved(named, contact);
      return g.contactRemove(id, named, params);
    }
    case "contact_set_tier": return g.contactSetTier(id, named, params);
    case "contact_set_away": return g.contactSetAway(id, params);
    case "contact_set_moniker": return g.contactSetMoniker(id, params);
    case "config": return g.listGuards(id, params["key"] as string | undefined);
    case "config_set": return g.guardSet(id, named, params);
    case "screening": return g.setScreening(id, named, params);
    case "screening_log": return g.screeningLog(id, params["limit"] as number | undefined);
    case "screening_rules": return g.screeningRules(id);
    case "signal_rules": return g.signalRules(id);
    case "signal_rule_set": return g.signalRuleSet(id, named, params);
    case "signal_rule_clear": return g.signalRuleClear(id, named, params);
    case "policy_list": return g.policyList(id);
    case "policy_pending": return g.policyPending(id);
    case "policy_propose": return g.policyPropose(id, named, params);
    case "policy_approve": return g.policyApprove(id, named, params);
    case "moniker": return g.setOwnMoniker(id, named, params);
    default: throw new LocalError("unknown_method", `no such method: ${method}`);
  }
}

// A call with no socket behind it can't be woken or kept waiting, so the two that need one refuse by name.
function needSocket(socket: Socket | undefined, method: string): Socket {
  if (!socket) throw new LocalError("needs_connection", `${method} needs the connection of a session, so it can't be asked this way.`);
  return socket;
}

async function handle(socket: Socket | undefined, method: string, params: Record<string, unknown>): Promise<unknown> {
  // Channel actions stop with everything else. The server refuses them too, so this only saves the trip and covers what's read from here.
  if (method.startsWith("channel_") && typeof params["agent"] === "string") engine.assertCanAct(engine.resolveAgent(params["agent"]));
  switch (method) {
    case HELLO_METHOD: {
      if (!ipcKey) throw new LocalError("not_supported", "this daemon doesn't prove itself on this platform");
      return { proof: daemonProof(ipcKey, text(params, "nonce")) };
    }
    case "status": {
      // A fact about this thread, measured here. It's the longest it has been held up since the last time anyone asked.
      const longestStallMs = Math.max(0, Math.round(mainThreadDelay.max / 1e6 - STALL_RESOLUTION_MS));
      mainThreadDelay.reset();
      const rawUpdate = readUpdateState(home);
      const runningVersion = currentCliVersion();
      const restartRequired = Boolean(rawUpdate.lastUpdatedTo && rawUpdate.lastUpdatedTo !== runningVersion);
      const update = {
        ...rawUpdate,
        runningVersion,
        serviceEnabled: daemonServiceStatus().installed,
        ...(restartRequired ? { restartRequired: true } : {}),
      };
      return { pid: process.pid, home, main_thread: { longest_stall_ms: longestStallMs }, account_page: accountPageState, update, ...(engine.status() as object) };
    }
    // The link carries the secret, so it goes only to a person at a terminal.
    case "dashboard": {
      requirePerson(params);
      if (!accountPage) throw new LocalError("account_page_unavailable", `The dashboard isn't running: ${accountPageState.problem ?? "it hasn't started yet"}.`);
      return { url: `http://127.0.0.1:${accountPage.port}/#${accountPageToken}` };
    }
    case "create_agent":
      return engine.createAgent(text(params, "name"));
    case "enroll_agent":
      return engine.enrollAgent(optionalText(params, "name"), optionalText(params, "code"), optionalText(params, "email_code"));
    case "invite": {
      const replace = params["new"] === true;
      const revoke = params["revoke"] === true;
      const twoWay = params["two_way"] === true;
      const code = optionalText(params, "code");
      const uses = params["uses"];
      const ttl = optionalText(params, "ttl");
      if (replace && revoke) throw new LocalError("bad_argument", "Give --new or --revoke, not both.");
      if (twoWay && (replace || revoke)) throw new LocalError("bad_argument", "Give --two-way on its own, without --new or --revoke.");
      if (!twoWay && (uses !== undefined || ttl !== undefined)) throw new LocalError("bad_argument", "--uses and --ttl apply only with --two-way.");
      if (!revoke && code !== undefined) throw new LocalError("bad_argument", "Give a code only with --revoke: cello invite --revoke <code>");
      return engine.inviteMake(engine.resolveAgent(text(params, "agent")), replace, revoke, { code, twoWay, uses, ttl });
    }
    case "invite_use":
      return engine.inviteUse(
        engine.resolveAgent(text(params, "agent")),
        text(params, "code"),
        { skipHandshake: params["skip_handshake"] === true },
      );
    case "enroll_start":
      return engine.enrollStart(optionalText(params, "name"), text(params, "email"));
    case "signals_list":
      return engine.wallet.list(named(params), params["all"] === true);
    case "signals_view":
      return engine.wallet.view(named(params), text(params, "hash"));
    case "signals_enable":
      return engine.wallet.enable(named(params), text(params, "hash"));
    case "signals_disable":
      return engine.wallet.disable(named(params), text(params, "hash"));
    // Named: that agent, answered as before. Not named: every agent on this daemon, one line each, and one failing stops none of the rest.
    case "signals_collect": {
      if (params["agent"] === undefined) return eachAgent((agent) => engine.wallet.collect(agent));
      const agent = named(params);
      const collected = await engine.wallet.collect(agent);
      if (!optionalText(params, "caller")?.startsWith("mcp:")) return collected;
      const listed = (await engine.wallet.list(agent, false)) as { signals: { signal_hash: string; consent_state?: string }[] };
      const readyHashes = listed.signals.filter((s) => s.consent_state === "accepted").map((s) => s.signal_hash.slice(0, 12));
      return {
        ...collected,
        accepted_signal_hashes: readyHashes,
        next: "Retry cello_initiate_session passing signals set to the comma-separated accepted_signal_hashes above (do NOT reuse older superseded hashes).",
      };
    }
    case "signals_request":
      if (text(params, "kind") !== "usage") throw new LocalError("bad_argument", "The only signal an agent can request is usage: cello signals request usage");
      if (params["agent"] === undefined) return eachAgent((agent) => engine.wallet.requestUsage(agent));
      return { agent: engine.agentName(named(params)), ...(await engine.wallet.requestUsage(named(params))) };
    case "signals_publish":
      return engine.wallet.publish(acting(params), text(params, "hash"));
    case "signals_unpublish":
      return engine.wallet.unpublish(acting(params), optionalText(params, "hash"), optionalText(params, "signal_id"));
    case "signals_endorse": {
      const agent = named(params);
      requirePersonFor(params, "Endorsing puts this agent's name behind another agent, in public, and an agent can be talked into it.", `cello signals endorse ${shellQuoted(params["subject"])} ${shellQuoted(params["statement"])} --agent ${agent}`);
      return engine.wallet.endorse(agent, text(params, "subject").toLowerCase(), text(params, "statement"));
    }
    case "signals_endorse_propose": {
      const agent = named(params);
      const proposedBy = params["caller"] === "cli" ? "operator" : "agent";
      return engine.wallet.endorsePropose(agent, text(params, "subject"), text(params, "statement"), proposedBy);
    }
    case "signals_endorse_pending":
      return engine.wallet.endorsePending(named(params));
    case "signals_endorse_approve": {
      const agent = named(params);
      const draftId = text(params, "draft_id");
      const draft = engine.wallet.endorseDraft(agent, draftId);
      requirePersonFor(
        params,
        `This signs and sends a public endorsement from ${agent} for ${draft.subject}, proposed by ${draft.proposed_by}.\nStatement: ${draft.statement}`,
        `cello signals endorse-approve ${shellQuoted(draftId)} --agent ${agent}`,
      );
      return engine.wallet.endorseApprove(agent, draftId);
    }
    case "signals_endorse_decline": {
      const agent = named(params);
      const draftId = text(params, "draft_id");
      const draft = engine.wallet.endorseDraft(agent, draftId);
      requirePersonFor(
        params,
        `This declines endorsement draft ${draftId} from ${agent} for ${draft.subject}, proposed by ${draft.proposed_by}.\nStatement: ${draft.statement}`,
        `cello signals endorse-decline ${shellQuoted(draftId)} --agent ${agent}`,
      );
      return engine.wallet.endorseDecline(agent, draftId);
    }
    case "signals_endorsements":
      return engine.wallet.given(named(params));
    case "signals_withdraw":
      return engine.wallet.withdrawGiven(named(params), text(params, "target"));
    case "signals_accept": {
      const agent = named(params);
      requirePersonFor(params, "Accepting puts another agent's words about this agent in front of others.", `cello signals accept ${shellQuoted(params["hash"])} --agent ${agent}`);
      return engine.wallet.accept(agent, text(params, "hash"));
    }
    case "signals_refuse":
      return engine.wallet.refuse(named(params), text(params, "hash"));
    case "signals_presented":
      return engine.presentedSignals(named(params), text(params, "session_id"));
    case "signals_lookup":
      return engine.wallet.lookup(named(params), text(params, "address"));
    case "discover_agents":
    case "discover_channels": {
      const options = { query: optionalText(params, "query"), tags: optionalText(params, "tags"), match: optionalText(params, "match"), cursor: optionalText(params, "cursor"), limit: typeof params["limit"] === "number" ? params["limit"] : undefined };
      return discovery.search(anyAgent(params), method === "discover_agents" ? "agent" : "channel", options);
    }
    case "listing_publish":
      return discovery.publish(acting(params), { channel: optionalText(params, "channel"), name: text(params, "name"), description: optionalText(params, "description"), tags: optionalText(params, "tags"), language: optionalText(params, "language") });
    case "listing_renew":
      return discovery.renew(acting(params), optionalText(params, "channel"));
    case "listing_unpublish":
      return discovery.unpublish(acting(params), optionalText(params, "channel"));
    case "listing_show": {
      // The owner's own view. An agent that isn't on this machine gets pointed to the command that shows anyone's listing.
      const namedAgent = text(params, "agent");
      let resolved: string;
      try {
        resolved = engine.resolveAgent(namedAgent);
      } catch (err: unknown) {
        if (!(err instanceof LocalError) || err.code !== "unknown_agent") throw err;
        if (/^[0-9a-f]{64}(@.+)?$/.test(namedAgent)) throw new LocalError("not_your_agent", `listing show is for agents on this machine, and ${namedAgent} isn't one. To see another agent's listing and its signals: cello discover show ${namedAgent}`);
        throw new LocalError("unknown_agent", `No agent on this machine is called ${namedAgent}: check the name with cello agents. To see another agent's listing and its signals, use its address: cello discover show <address>`);
      }
      return discovery.show(resolved, optionalText(params, "channel"));
    }
    case "discover_show":
      return discovery.showOne(anyAgent(params), text(params, "target"));
    case "issuer_trust": {
      const agent = named(params);
      if (params["person_confirmed"] !== true) {
        const who = engine.wallet.describeIssuerOf(agent, text(params, "hash"));
        const where = isHostedMode()
          ? `Only your human operator can approve this, in the Trust Portal at ${hostedPortalUrl()}.`
          : "Only a human operator at their own terminal can do this, with the cello command.";
        throw new LocalError("person_required", `This would count signals from ${who} as verified on this machine. Anyone can create an issuer, so this weakens a guard. Nothing changed. ${where}`);
      }
      return engine.wallet.trustIssuer(agent, text(params, "hash"));
    }
    case "issuer_untrust":
      return engine.wallet.untrustIssuer(named(params), text(params, "hash"));
    case "use_agent": {
      const agent = acting(params);
      return { name: engine.agentName(agent), agent_id: agent, unread: engine.unreadCount(agent) };
    }
    // Takes hold, and keeps this socket as the way to reach the caller with doorbells. Used by a session that can be woken.
    case "subscribe": {
      const agent = acting(params);
      const set = listeners.get(agent) ?? new Set<Listener>();
      listeners.set(agent, set);
      const caller = text(params, "caller");
      // Selecting an agent twice must not ring twice.
      const own = needSocket(socket, method);
      if (![...set].some((listener) => listener.socket === own && listener.caller === caller && !listener.onBell)) {
        set.add({ socket: own, caller, releaseOnClose: true });
      }
      // A ring that was waiting for someone to hear it goes now, not at the next check.
      ringNotes(agent);
      return { name: engine.agentName(agent), agent_id: agent, unread: engine.unreadCount(agent) };
    }
    case "stop_using_agent": {
      const agent = engine.resolveAgent(text(params, "agent"));
      const caller = text(params, "caller");
      if (holders.get(agent)?.caller === caller) holders.delete(agent);
      for (const listener of [...(listeners.get(agent) ?? [])]) {
        if (listener.caller === caller && !listener.onBell) listeners.get(agent)?.delete(listener);
      }
      return { released: true, agent_id: agent };
    }
    case "initiate_session": {
      const agent = acting(params);
      const initiated = await engine.initiate(agent, text(params, "target"), params);
      const onceWritten = (initiated as { [ONCE_WRITTEN]?: () => void })[ONCE_WRITTEN];
      let answer = withDoorbellWarning(initiated, agent, params);
      if (answer && typeof answer === "object" && (answer as { state?: string }).state !== "refused") {
        answer = withInboxReminder(answer, agent, (answer as { session_id?: string }).session_id, params);
      }
      return onceWritten ? new AfterWrite(answer, onceWritten) : answer;
    }
    case "send": {
      const agent = acting(params);
      return withDoorbellWarning(await engine.send(agent, text(params, "session_id"), text(params, "text"), params["signal"] as Signal, params["est_minutes"] as number | undefined, params["notice"] === true, params), agent, params);
    }
    case "receive": {
      const agent = acting(params);
      return delivered(params, agent, engine.receive(agent, params["session_id"] === undefined ? undefined : text(params, "session_id")));
    }
    case "commit_read": {
      const agent = acting(params);
      const token = text(params, "token");
      const read = deferredReads.get(token);
      if (read?.agent !== agent) throw new LocalError("read_token_unknown", "That read has expired or isn't this agent's. Nothing was marked as read, so the messages come back on the next read.");
      deferredReads.delete(token);
      clearTimeout(read.timer);
      read.commit();
      return { committed: true };
    }
    case "wait": {
      const agent = acting(params);
      const seconds = params["timeout_seconds"] === undefined ? DEFAULT_WAIT_SECONDS : params["timeout_seconds"];
      if (typeof seconds !== "number" || !(seconds > 0)) throw new LocalError("bad_argument", "timeout_seconds must be a positive number");
      engine.assertCanAct(agent);
      const unread = engine.unreadCount(agent);
      if (unread > 0) return { event: "unread", unread };
      return waitForEvent(needSocket(socket, method), agent, text(params, "caller"), seconds);
    }
    case "close_session": {
      const agent = acting(params);
      const sessionId = text(params, "session_id");
      const closed = await engine.close(agent, sessionId);
      return closed && typeof closed === "object" && (closed as { closed?: boolean }).closed === true
        ? withInboxReminder(closed, agent, sessionId, params)
        : closed;
    }
    case "seal":
      return engine.seal(acting(params), text(params, "session_id"), params["through"] as number | undefined);
    case "seals":
      return engine.seals(engine.resolveAgent(text(params, "agent")), params["session_id"] === undefined ? undefined : text(params, "session_id"));
    case "export_seal":
      return engine.exportSeal(engine.resolveAgent(text(params, "agent")), text(params, "seal_id"));
    case "export_transcript": {
      const hasOut = params["out"] !== undefined;
      const inline = params["inline"];
      if (hasOut && isHostedMode()) {
        throw new LocalError("bad_argument", "Writing to a file path with out is not available in hosted mode. Use inline: true (or omit out) to return the transcript JSON directly.");
      }
      if (hasOut && inline === true) {
        throw new LocalError("bad_argument", "Give either out or inline, not both.");
      }
      if (isHostedMode() && inline === false) {
        throw new LocalError("bad_argument", "Writing to a file path is not available in hosted mode. Use inline: true (or omit inline) to return the transcript JSON directly.");
      }
      const built = await engine.exportTranscript(engine.resolveAgent(text(params, "agent")), text(params, "session_id"), {
        reveal: params["reveal"] === undefined ? undefined : text(params, "reveal"),
        all: params["all"] === true,
        sealId: params["seal_id"] === undefined ? undefined : text(params, "seal_id"),
      }) as { file: unknown; summary: Record<string, unknown> };
      const wantsInline = inline === true || (inline !== false && !hasOut && isHostedMode());
      if (wantsInline) {
        return { ...built.summary, inline: true, transcript: built.file };
      }
      return built;
    }
    case "verify_seal":
      return verifySeal(params, { allowFile: false });
    case "verify_transcript":
      return verifyTranscript(params, { allowFile: false });
    // Only a person at a terminal, through the command line, which confirms first. These have no tools.
    case "suspend":
      requirePerson(params);
      return engine.suspend(engine.resolveAgent(text(params, "agent")), params["reason"]);
    case "retire":
      requirePerson(params);
      if (params["forget"] === true) return removeAgent(engine.resolveAgent(text(params, "agent")), params["reason"]);
      return engine.retire(engine.resolveAgent(text(params, "agent")), params["reason"]);
    // The same as retire --forget.
    case "remove_agent":
      requirePerson(params);
      return removeAgent(engine.resolveAgent(text(params, "agent")), undefined);
    case "agent_status":
      return engine.agentStatus(engine.resolveAgent(text(params, "agent")));
    // Reading a record acts as nobody, so these need no hold.
    case "agents":
      return engine.agents();
    case "rename_agent":
      return engine.renameAgent(engine.resolveAgent(text(params, "agent")), text(params, "name"));
    case "sessions":
      return engine.sessions(engine.resolveAgent(text(params, "agent")), params["all"] === true);
    case "greetings":
      return engine.greetings(engine.resolveAgent(text(params, "agent")));
    case "inbox":
      return engine.inbox(engine.resolveAgent(text(params, "agent")));
    case "transcript":
      return engine.transcript(engine.resolveAgent(text(params, "agent")), text(params, "session_id"), typeof params["after"] === "number" ? params["after"] : 0);
    case "evidence":
      return engine.evidence(engine.resolveAgent(text(params, "agent")), text(params, "session_id"));
    case "verify_session":
      return engine.verifySession(engine.resolveAgent(text(params, "agent")), text(params, "session_id"));
    // What a person decides. Each of these judges which way a change goes, and refuses a loosening that no person agreed to.
    case "contacts":
    case "contact_add":
    case "contact_remove":
    case "contact_set_tier":
    case "contact_set_away":
    case "contact_set_moniker":
    case "settings":
    case "settings_set":
    case "config":
    case "config_set":
    case "screening":
    case "screening_log":
    case "screening_rules":
    case "signal_rules":
    case "signal_rule_set":
    case "signal_rule_clear":
    case "policy_list":
    case "policy_pending":
    case "policy_propose":
    case "policy_approve":
    case "moniker":
      return governed(method, params);
    // Reaching the person. None of these acts as the agent in a conversation, so none takes the hold.
    case "notifier_add": {
      const agent = named(params);
      unlessLocked(agent, "notifiers.anyone_can_change", params, `This adds a notifier for ${agent}, and that agent's notifiers are locked.`, addCommand(params, agent, shellQuoted));
      // Named like any agent, and resolved here so the notifier only ever deals in ids.
      return notifiers.add(agent, params["same_as"] === undefined ? params : { ...params, same_as_agent: engine.resolveAgent(text(params, "same_as")) });
    }
    case "notifier_list":
      return notifiers.list(named(params));
    case "notifier_remove": {
      const agent = named(params);
      unlessLocked(agent, "notifiers.anyone_can_change", params, `This removes a notifier from ${agent}, and that agent's notifiers are locked.`, `cello notifier-remove ${shellQuoted(params["name"])} --agent ${agent}`);
      return notifiers.remove(agent, text(params, "name"));
    }
    case "notifier_test":
      return notifiers.test(named(params), optionalText(params, "name"));
    case "notify":
      return notifiers.notify(named(params), params);
    // Reminders aren't governance: anyone sets one, an agent included, for itself or for another of the owner's agents.
    case "reminder_set": {
      const agent = named(params);
      unlessLocked(agent, "reminders.anyone_can_change", params, `This sets a Reminder for ${agent}, and that agent's Reminders are locked.`, reminderSetCommand(agent, params));
      return engine.reminders.set(agent, params);
    }
    case "reminder_list":
      return engine.reminders.list(named(params));
    case "reminder_remove": {
      const agent = named(params);
      unlessLocked(agent, "reminders.anyone_can_change", params, `This removes a Reminder from ${agent}, and that agent's Reminders are locked.`, `cello reminder-remove ${String(params["reminder"])} --agent ${agent}`);
      return engine.reminders.remove(agent, params["reminder"]);
    }
    // Notes name two agents: the one writing, which is stamped on the note, and the owner, which is the same unless said.
    case "note_set": {
      const writer = named(params);
      const owner = noteOwner(writer, params);
      const saved = notes.set(writer, owner, params);
      return params["check_by"] !== undefined ? withDoorbellWarning(saved, owner, params) : saved;
    }
    case "note_get": {
      const reader = named(params);
      return notes.get(reader, noteOwner(reader, params), params["note"], params["history"] === true);
    }
    case "note_list": {
      const reader = named(params);
      return notes.list(reader, noteOwner(reader, params), params);
    }
    case "note_query":
      return notes.query(named(params), params["sql"], noteQueries, params["mine"]);
    case "note_remove": {
      const writer = named(params);
      const owner = noteOwner(writer, params);
      return notes.remove(writer, owner, params["note"]);
    }
    case "channel_create": {
      const agent = acting(params);
      return withDoorbellWarning(await channels.create(agent, text(params, "name"), text(params, "type"), optionalText(params, "posting"), params["retention_days"] as number | undefined), agent, params);
    }
    case "channel_join": {
      const agent = acting(params);
      return withDoorbellWarning(await channels.join(agent, text(params, "channel_id"), optionalText(params, "note")), agent, params);
    }
    case "channel_leave":
      return channels.leave(acting(params), text(params, "channel_id"));
    case "channel_requests":
      return channels.requests(engine.resolveAgent(text(params, "agent")), text(params, "channel_id"));
    case "channel_approve":
      return channels.approve(acting(params), text(params, "channel_id"), text(params, "member"));
    case "channel_refuse":
      return channels.refuse(acting(params), text(params, "channel_id"), text(params, "member"));
    case "channel_eject":
      return channels.eject(acting(params), text(params, "channel_id"), text(params, "member"));
    case "channel_add_poster":
      return channels.addPoster(acting(params), text(params, "channel_id"), text(params, "poster"));
    case "channel_remove_poster":
      return channels.removePoster(acting(params), text(params, "channel_id"), text(params, "poster"));
    case "channel_post":
      return channels.post(acting(params), text(params, "channel_id"), text(params, "text"), optionalText(params, "title"), params);
    case "channel_collect":
      return channels.collect(engine.resolveAgent(text(params, "agent")), optionalText(params, "channel_id"));
    case "channels":
      return channels.list(engine.resolveAgent(text(params, "agent")));
    case "channel_settings":
      return channels.settings(acting(params), text(params, "channel_id"), optionalText(params, "delivery"), optionalText(params, "screen_bodies"));
    case "channel_read": {
      const agent = acting(params);
      const read = await channels.read(agent, text(params, "channel_id"), params["titles_only"] === true);
      // The channel's notes ride on the first read after the agent is taken up, and count as shown once the answer is written.
      const noted = notes.atChannelRead(agent, text(params, "channel_id"));
      return delivered(params, agent, { result: { ...(read.result as object), ...(noted.shown ? { notes: noted.shown } : {}) }, commit: () => { read.commit(); noted.commit(); } });
    }
    case "channel_history":
      return channels.history(engine.resolveAgent(text(params, "agent")), text(params, "channel_id"), typeof params["after"] === "number" ? params["after"] : 0);
    case "screener_reload":
      return engine.reloadScreener();
    case "shutdown": {
      const reason = params["reason"] === "upgrade" ? "upgrade" : "stop";
      setImmediate(() => shutdown(reason));
      return { stopping: true, reason };
    }
    default:
      throw new LocalError("unknown_method", `no such method: ${method}`);
  }
}

// The page's secret lives in the encrypted database with everything else, so moving the database moves the link's meaning.
const ACCOUNT_PAGE_TOKEN_KEY = "account_page.token";
let accountPageToken = store.getConfig(ACCOUNT_PAGE_TOKEN_KEY);
if (!accountPageToken) {
  accountPageToken = randomBytes(32).toString("hex");
  store.setConfig(ACCOUNT_PAGE_TOKEN_KEY, accountPageToken);
}
let accountPage: RunningAccountPage | undefined;
// What status says about the page, from what happened when it tried to start.
let accountPageState: { listening: boolean; port?: number; problem?: string } = { listening: false };

// A port someone else holds costs the page, never the daemon.
async function startAccountPage(): Promise<void> {
  const port = currentSetting(store, "account_page_port");
  try {
    accountPage = await serveAccountPage({
      host: "127.0.0.1",
      port,
      token: accountPageToken as string,
      call: (method, params) => handle(undefined, method, params),
      allowedHosts: (bound) => [`127.0.0.1:${bound}`, `localhost:${bound}`],
    });
    accountPageState = { listening: true, port: accountPage.port };
    logEvent("account_page.listening", { port: accountPage.port });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    accountPageState = { listening: false, port, problem: `port ${port} could not be used (${reason}). Change it with: cello settings-set account_page_port <port>, then log in again` };
    logEvent("account_page.unavailable", { port, reason });
  }
}

const ipc = createServer((socket) => {
  sockets.add(socket);
  const respond = (response: IpcResponse, afterWrite?: () => void, onDone?: () => void): void => {
    if (socket.destroyed) {
      onDone?.();
      return;
    }
    socket.write(`${JSON.stringify(response)}\n`, (err) => {
      try {
        if (!err && afterWrite) afterWrite();
      } finally {
        onDone?.();
      }
    });
  };
  createInterface({ input: socket }).on("line", (line) => {
    let request: IpcRequest;
    try {
      request = JSON.parse(line) as IpcRequest;
    } catch {
      socket.destroy();
      return;
    }
    if (shuttingDown && request.method !== HELLO_METHOD) {
      respond({ id: request.id, ok: false, error: { code: "daemon_restarting", message: "The daemon is restarting; retry shortly." } });
      return;
    }
    noteSessionSocket(socket, request.params?.["caller"]);
    const tracked = request.method !== "wait" && request.method !== "shutdown";
    if (tracked) inFlightRpcs += 1;
    let released = false;
    const release = (): void => {
      if (!tracked || released) return;
      released = true;
      inFlightRpcs = Math.max(0, inFlightRpcs - 1);
    };
    handle(socket, request.method, request.params ?? {}).then(
      (result) => {
        if (result instanceof AfterWrite) respond({ id: request.id, ok: true, result: result.result }, result.commit, release);
        else respond({ id: request.id, ok: true, result }, undefined, release);
      },
      (err: unknown) => {
        if (err instanceof LocalError) {
          respond({ id: request.id, ok: false, error: { code: err.code, message: err.message } }, undefined, release);
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        logEvent("ipc.failed", { method: request.method, message });
        respond({ id: request.id, ok: false, error: { code: "internal_error", message } }, undefined, release);
      },
    );
  });
  socket.on("close", () => {
    stopListening(socket);
    sockets.delete(socket);
    releaseSessionHolds(socket);
  });
  socket.on("error", () => undefined);
});

// Written before the pipe opens, so a client that reaches this daemon can always read the key it proves itself with.
if (ipcKey) writeFileSync(ipcKeyPath(home), `${ipcKey}\n`, { mode: 0o600 });
await new Promise<void>((resolve) => ipc.listen({ path, readableAll: false, writableAll: false }, resolve));
logEvent("daemon.listening", { pid: process.pid, server: serverUrl });
const updater = new DaemonUpdater({
  home,
  onRestartNeeded: () => {
    if (daemonServiceStatus().installed) {
      shutdown("upgrade");
    } else {
      logEvent("updater.restart_required", { message: "Update installed; run `cello logout && cello login` or `cello daemon enable` to activate." });
    }
  },
});
await engine.start();
notifiers.start();
channels.start();
await startAccountPage();
updater.start();

process.on("SIGTERM", () => shutdown("stop"));
process.on("SIGINT", () => shutdown("stop"));
