// Runs one turn of a session: a headless `claude -p` process whose stream-json
// output is copied into the session's event log and pushed to live subscribers.
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { config } from "./config.js";
import { changedFiles } from "./files.js";
import { appendEvent, clientOf, emitDelta, getSession, liveEvents, setClaudeSessionId, updateMeta } from "./store.js";
import { OUTCOMES, type OutcomeName } from "./outcomes.js";
import { recordUsage } from "./usage.js";
import { gatewayEnv, hasCredential, issueKey, loginEnv, loginMode, loginPlace, type Meter, newMeter, revokeKey, usesGateway } from "./gateway.js";
import { costOf, noTokens, type Tokens } from "./prices.js";
import { requestOfTask } from "./registry.js";
import { BLOCK_REASONS } from "./netpolicy.js";
import { lockedLaunch, type RunNet, sandboxEnv, sandboxLaunch, sandboxOn, sandboxProblem, startRunNet } from "./sandbox.js";
import { launch, spaceEnv, spaceOfSession } from "./spaces.js";
import { conversationExists, listFiles, savePrompt, writeSettings } from "./workspace.js";

/** A tool call that Claude Code asked permission for and that nobody has answered yet. */
interface Ask { input: unknown; suggestions: any[]; open: OpenPermission }

/** An open permission request, as the API lists it. The fields are those of its `permission_request` event. */
export interface OpenPermission {
  sessionId: string; requestId: string; toolUseId?: string; toolName?: string; input: unknown; alwaysRule?: string;
  seq: number; ts: string;
}
/** Who did something: "owner" or a client token's id, with its name. */
export interface Actor { id: string; name: string }
interface Turn { child: ChildProcess; interrupted: boolean; asks: Map<string, Ask>; overLimit?: string; family: Map<number, string>; space: string }

/** What a turn used, at list prices: the dispatch manager's record of the real cost of a run. */
export interface RunCost {
  /** Calls to the model, sub-agents and Claude Code's own small helper calls included. Unset when the gateway did not count them. */
  modelCalls?: number;
  tokens: Tokens;
  /** The cost as if every call had been paid at the provider's list price. */
  simulatedUsd: number;
  /** What was really paid: the same on an API key, 0 on a subscription login. */
  realUsd: number;
  /** Models without a line in the price table; their cost is missing from simulatedUsd. */
  unpriced?: string[];
  /** Who counted: the gateway, as the calls passed, or Claude Code's own report at the end of the turn. */
  countedBy: "gateway" | "claude-code";
}

/** Whether model calls are paid per token (an API key) or covered by a subscription login. */
const paidPerToken = () => Boolean(config.credential?.kind === "api-key" || process.env.ANTHROPIC_API_KEY);

function costFromMeter(meter: Meter): RunCost {
  return {
    modelCalls: meter.modelCalls, tokens: meter.tokens, simulatedUsd: meter.costUsd, realUsd: paidPerToken() ? meter.costUsd : 0,
    unpriced: meter.unpriced.length ? meter.unpriced : undefined, countedBy: "gateway",
  };
}

/** Without the gateway (a development run): the token counts Claude Code reports, priced by the same table. */
function costFromResult(result: any): RunCost | undefined {
  if (!result?.modelUsage || typeof result.modelUsage !== "object") return undefined;
  const tokens = noTokens();
  const unpriced: string[] = [];
  let simulatedUsd = 0;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  for (const [model, u] of Object.entries<any>(result.modelUsage)) {
    const hour = n(u.cacheCreationEphemeral1hInputTokens);
    const t: Tokens = {
      input: n(u.inputTokens), output: n(u.outputTokens), cacheRead: n(u.cacheReadInputTokens),
      cacheWrite1h: hour, cacheWrite5m: "cacheCreationEphemeral5mInputTokens" in u ? n(u.cacheCreationEphemeral5mInputTokens) : Math.max(0, n(u.cacheCreationInputTokens) - hour),
    };
    for (const k of Object.keys(t) as (keyof Tokens)[]) tokens[k] += t[k];
    const cost = costOf(model, t);
    if (cost === undefined) unpriced.push(model); else simulatedUsd += cost;
  }
  return { tokens, simulatedUsd, realUsd: paidPerToken() ? simulatedUsd : 0, unpriced: unpriced.length ? unpriced : undefined, countedBy: "claude-code" };
}

/** The tool that starts a sub-agent, and the ones that start work of their own in other ways. */
const SUB_AGENT_TOOLS = ["Task", "Agent", "Workflow"];

// --- stopping a turn and everything it started ---
// Each turn is started in a process group of its own (spawn with `detached`), so a
// signal to the group reaches Claude Code and what it started. But Claude Code runs each
// shell command in a group of its own, and a background job (`cmd &`) stays alive after
// its shell, and after Claude Code, has gone. So the processes below Claude Code are
// written down while the turn runs (every few seconds, and when the answer comes), and
// whatever of them is still alive when the turn ends or is stopped is stopped with it.
// A process is known by its pid and its start time, so a pid that was given to another
// process meanwhile is never hit.

interface Proc { ppid: number; start: string }

/** Every process, as `ps` sees them now: pid → parent and start time. */
function processTable(): Map<number, Proc> {
  const table = new Map<number, Proc>();
  let out: string;
  try { out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,lstart="], { encoding: "utf8", timeout: 5000 }); } catch { return table; }
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), start: m[3]! });
  }
  return table;
}

/** Writes down every process below a turn's Claude Code that is there now. */
function noteFamily(state: Turn, table = processTable()): void {
  const pid = state.child.pid;
  if (!pid) return;
  const children = new Map<number, number[]>();
  for (const [p, { ppid }] of table) {
    const list = children.get(ppid);
    if (list) list.push(p); else children.set(ppid, [p]);
  }
  const todo = [pid];
  while (todo.length) {
    for (const c of children.get(todo.pop()!) ?? []) { state.family.set(c, table.get(c)!.start); todo.push(c); }
  }
}

/** Sends `signal` to a turn's process, its group, and every process of its family that is still the same process. */
function signalTurn(state: Turn, signal: NodeJS.Signals): void {
  const pid = state.child.pid;
  if (!pid) return;
  const table = processTable();
  noteFamily(state, table);
  try { process.kill(-pid, signal); } catch { /* the group is empty */ }
  for (const [p, start] of state.family) {
    if (table.get(p)?.start !== start) { state.family.delete(p); continue; }
    try { process.kill(p, signal); } catch { /* already gone */ }
  }
}

/**
 * With a user of its own for each space (the Docker image), a space's processes are known
 * by their user. A process of that user whose parent is gone (its parent is now process 1,
 * the container's init) was left by a turn: a background job whose shell has ended. When
 * no turn of the space runs any more, nothing of the space may go on running but its
 * workspace worker, whose parent is the server: those left behind are stopped.
 */
function stopLeftovers(spaceId: string, user: string | undefined): void {
  if (!user || [...running.values()].some((t) => t.space === spaceId)) return;
  let out: string;
  try { out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,user="], { encoding: "utf8", timeout: 5000 }); } catch { return; }
  for (const line of out.split("\n")) {
    const [pid, ppid, owner] = line.trim().split(/\s+/);
    if (owner !== user || ppid !== "1" || !pid) continue;
    try { process.kill(Number(pid), "SIGKILL"); console.log(`stopped process ${pid} of ${user}, left running by a turn that has ended`); } catch { /* gone */ }
  }
}

/** Asks a turn to stop (SIGINT), and makes sure it does five seconds later (SIGKILL). */
function stopTurn(id: string, state: Turn): void {
  signalTurn(state, "SIGINT");
  setTimeout(() => { if (running.get(id) === state) signalTurn(state, "SIGKILL"); }, 5000).unref();
}

const running = new Map<string, Turn>();
/** Whether a turn runs in this space now. */
export const isRunningIn = (spaceId: string): boolean => [...running.values()].some((t) => t.space === spaceId);
/** Tasks that wait for a free place are woken when a turn ends. */
const turnEnded = new EventEmitter();
turnEnded.setMaxListeners(0);
let queued = 0;
export const queuedTasks = () => queued;
/** Requests waiting for a place (not for their own track-id's turn), and the application each is for. */
const waitingForPlace = new Set<{ application: string | undefined }>();

/**
 * Why a request of this application may not take a free place now: it already runs its
 * share (CCAAS_MAX_TURNS_PER_APPLICATION) while a request of another application, which
 * runs less than its share, waits for one.
 */
function overShare(application: string | undefined): string | undefined {
  if (!application) return undefined;
  const runs = (app: string) => [...running.keys()].filter((rid) => getSession(rid)?.application === app).length;
  const mine = runs(application);
  if (mine < config.maxTurnsPerApplication) return undefined;
  const others = [...waitingForPlace].some((w) => w.application !== undefined && w.application !== application && runs(w.application) < config.maxTurnsPerApplication);
  return others
    ? `the application ${application} runs ${mine} requests, its share (CCAAS_MAX_TURNS_PER_APPLICATION=${config.maxTurnsPerApplication}) while other applications wait`
    : undefined;
}

/**
 * Starts a turn like startTurn, but waits instead of failing when the session is busy
 * or every place is taken (CCAAS_MAX_CONCURRENT_TURNS). Whoever waits tries again each
 * time a turn ends, so the order is roughly, not strictly, first come first served.
 * `signal` gives up the wait. Returns the prompt's seq and how
 * long the wait was.
 */
export async function startTurnWhenFree(id: string, text: string, by: Actor | undefined, signal: AbortSignal): Promise<{ seq: number; queuedMs: number }> {
  const since = Date.now();
  let waiting = false;
  // While it waits for a place, other applications' requests are held to their share (overShare).
  const place = { application: getSession(id)?.application };
  try {
    for (;;) {
      try {
        const resume = await conversationExists(spaceOfSession(getSession(id) ?? {}), getSession(id)?.claudeSessionId ?? id);
        return { seq: await startTurn(id, text, [], false, resume, by), queuedMs: Date.now() - since };
      } catch (err) {
        if (!(err instanceof TurnError) || (err.code !== "server_busy" && err.code !== "session_busy")) throw err;
        if (err.code === "server_busy") waitingForPlace.add(place); else waitingForPlace.delete(place);
      }
      if (!waiting) {
        if (queued >= config.maxQueuedTasks) throw new TurnError(429, `too many tasks are waiting (limit ${config.maxQueuedTasks})`, "queue_full");
        waiting = true;
        queued++;
      }
      await new Promise<void>((resolve) => {
        const done = () => { turnEnded.off("end", done); signal.removeEventListener("abort", done); resolve(); };
        turnEnded.on("end", done);
        signal.addEventListener("abort", done);
      });
      if (signal.aborted) throw new TurnError(499, "the caller went away while the task was waiting", "caller_gone");
    }
  } finally {
    if (waiting) queued--;
    // Requests of other applications that were held back for this one may go now.
    if (waitingForPlace.delete(place)) turnEnded.emit("end");
  }
}

export class TurnError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

// What Claude is told about its surroundings, added to its system prompt on every turn.
// WEB_NOTE describes the web page that ships with CCaaS and is only given to sessions
// that ask for it (clientNote "web"); another client describes itself in systemPrompt.
const WEB_NOTE = [
  "You are running inside CCaaS, a web chat client. The user sees this conversation in a browser and has no terminal or direct access to this machine.",
  "Files you create or change in the working folder are shown to the user after your turn: images (png, jpg, gif, webp, svg) appear inline in the chat, .html files are rendered in a sandboxed frame, and every file can be previewed and downloaded.",
  "So to show a chart, picture or page, write it to a file in the working folder and mention its name; do not ask the user to open a path themselves.",
  "An .html file is rendered on its own: inline scripts and styles and scripts from public CDNs work, but it cannot load other files from the working folder, so keep it self-contained (embed data and images in the file).",
  "Files the user attaches arrive in the uploads/ folder.",
].join(" ");

// About the machine, not the client, so every session gets it.
// The Docker image has a headless browser; a development run on a laptop may not.
const MACHINE_NOTE = existsSync("/usr/bin/chromium") ? [
  "A headless Chromium is installed at /usr/bin/chromium. Use it to turn a page or chart into a PNG or PDF, or to look at a page you wrote before you call it done.",
  "It needs --headless --no-sandbox, for example: chromium --headless --no-sandbox --hide-scrollbars --window-size=1200,800 --screenshot=out.png page.html.",
  "Puppeteer finds it through PUPPETEER_EXECUTABLE_PATH; give Playwright executable_path=/usr/bin/chromium.",
].join(" ") : "";

/** The text added to Claude's system prompt for a session, or "" when there is none. */
export function appendedPrompt(session: { clientNote?: string; systemPrompt?: string }): string {
  const about = [session.clientNote === "web" ? WEB_NOTE : "", MACHINE_NOTE].filter(Boolean).join(" ");
  return [about, session.systemPrompt ?? ""].filter(Boolean).join("\n\n");
}

// --- connectors (MCP servers) ---
// Claude Code reports its connectors when a turn starts. The last report is kept, so
// the web client can offer them as switches before a session has run.

export interface Connector { name: string; status: string }
const connectorsFile = () => join(config.dataDir, "connectors.json");
let connectors: Connector[] | undefined;

export function knownConnectors(): Connector[] {
  if (!connectors) {
    try { connectors = JSON.parse(readFileSync(connectorsFile(), "utf8")); } catch { connectors = []; }
  }
  return connectors!;
}

function rememberConnectors(reported: unknown): void {
  if (!Array.isArray(reported)) return;
  // Claude Code sometimes reports none, or only some, while they are still connecting:
  // names seen before are kept, and only what is reported now is updated.
  const byName = new Map(knownConnectors().map((c) => [c.name, c]));
  for (const c of reported) {
    if (typeof c?.name === "string") byName.set(c.name, { name: c.name, status: String(c.status ?? "") });
  }
  const list = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  if (JSON.stringify(list) === JSON.stringify(knownConnectors())) return;
  connectors = list;
  try { writeFileSync(connectorsFile(), JSON.stringify(list, null, 2)); } catch { /* only a cache */ }
}

/** A connector's tools are named mcp__<name>__<tool>, with the name written like this. */
const toolPrefix = (connector: string) => `mcp__${connector.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

export const isRunning = (id: string) => running.has(id);

export interface Attachment { path: string; size: number }

/** What Claude Code is given: the prompt, plus where the attached files are. */
function promptWithAttachments(text: string, attachments: Attachment[]): string {
  if (attachments.length === 0) return text;
  const list = attachments.map((a) => `- ${a.path}`).join("\n");
  return `${text}\n\n[Files attached to this message, relative to the working folder. Read them as needed:\n${list}]`;
}

/** The last prompt of a session and where the conversation stood just before it. */
export function lastPrompt(id: string): { seq: number; text: string; attachments: Attachment[]; resumeAt?: string } | undefined {
  const live = liveEvents(id);
  const prompt = live.findLast((e) => e.type === "prompt");
  if (!prompt) return undefined;
  // Claude Code names each message by a uuid; the last reply before the prompt is where a retry continues from.
  const before = live.findLast((e) => e.seq < prompt.seq && e.type === "claude"
    && (e.message as any)?.type === "assistant" && !(e.message as any).parent_tool_use_id);
  return {
    seq: prompt.seq,
    text: String(prompt.text ?? ""),
    attachments: (prompt.attachments as Attachment[] | undefined) ?? [],
    resumeAt: (before?.message as any)?.uuid,
  };
}

/**
 * Starts a turn. With `retry`, the session's last prompt and everything after it are
 * taken out of the conversation first, and this prompt takes its place.
 * `resume` says whether Claude Code already has the session's conversation
 * (conversationExists); the first turn creates it, later turns resume it.
 */
export async function startTurn(id: string, text: string, attachments: Attachment[], retry: boolean, resume: boolean, by?: Actor): Promise<number> {
  if (stopping) throw new TurnError(503, "the server is stopping: it lets the running runs finish and starts no new ones. Try again in a minute", "server_stopping");
  const session = getSession(id);
  if (!session) throw new TurnError(404, "no such session", "session_not_found");
  if (running.has(id)) throw new TurnError(409, "this session is already running a turn", "session_busy");
  if (running.size >= config.maxConcurrentTurns) {
    throw new TurnError(429, `too many turns running (limit ${config.maxConcurrentTurns})`, "server_busy");
  }
  const share = overShare(session.application);
  if (share) throw new TurnError(429, share, "server_busy");
  const replaced = retry ? lastPrompt(id) : undefined;
  if (retry && !replaced) throw new TurnError(409, "there is no prompt to retry yet", "nothing_to_retry");
  const claudeId = session.claudeSessionId ?? id;
  const space = spaceOfSession(session);
  // A task of a registered application runs by its request (see below), and in the
  // sandbox (sandbox.ts) when its space has a user of its own.
  const def = requestOfTask(session);
  const problem = def ? sandboxProblem() : undefined;
  if (problem) throw new TurnError(503, problem, "sandbox_unavailable");
  const sandboxed = def !== undefined && sandboxOn() && space.user !== undefined;
  if (sandboxed && !usesGateway(space)) throw new TurnError(503, "the sandbox reaches the model only through the CCaaS gateway, which is not used with a cloud provider", "sandbox_unavailable");
  // The text added to the system prompt goes in a file of the space, not on the command
  // line, which every user of the machine can read. Nothing else is awaited after this,
  // so the checks above still hold when the turn is registered below.
  const appended = appendedPrompt(session);
  // The settings of Claude Code: CCaaS's own, written anew for each run of an application
  // (Claude Code reads only that file and no MCP servers of its own; see writeSettings).
  const keepDays = config.idleDays ? config.idleDays + 30 : 3650;
  const [promptFile] = await Promise.all([
    appended && space.user ? savePrompt(space, id, appended) : undefined,
    def && space.user ? writeSettings(space, { cleanupPeriodDays: keepDays }) : undefined,
  ]);
  // The run's own network: a proxy that lets through only what its request lists.
  let net: RunNet | undefined;
  if (sandboxed) {
    net = await startRunNet(def!.network, (b) => {
      const s = getSession(id);
      console.log(`network_blocked: ${b.host}:${b.port} (${b.reason}), session ${id}${s?.trackId ? `, track-id ${s.trackId}` : ""}${s?.application ? `, application ${s.application}, request ${s.request}` : ""}`);
      if (s) appendEvent(id, "blocked", { code: "network_blocked", host: b.host, port: b.port, reason: b.reason, text: `network_blocked: ${b.host}:${b.port}: ${BLOCK_REASONS[b.reason]}` });
    });
  }
  const refuse = (status: number, message: string, code: string) => { net?.close(); return new TurnError(status, message, code); };
  if (!getSession(id)) throw refuse(404, "no such session", "session_not_found");
  if (running.has(id)) throw refuse(409, "this session is already running a turn", "session_busy");
  if (running.size >= config.maxConcurrentTurns) {
    throw refuse(429, `too many turns running (limit ${config.maxConcurrentTurns})`, "server_busy");
  }
  const shareNow = overShare(getSession(id)?.application);
  if (shareNow) throw refuse(429, shareNow, "server_busy");

  const args = [
    "-p",
    "--output-format", "stream-json",
    // The prompt goes in as a JSON line and stdin stays open, so that permission
    // questions ("may I run this tool?") can be asked on stdout and answered on stdin.
    "--input-format", "stream-json",
    "--permission-prompt-tool", "stdio",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode", session.permissionMode,
  ];
  // "snapshot off": the system prompt is built on every turn, so a change in the session's settings applies.
  args.push("--system-prompt-snapshot", "off");
  if (promptFile) args.push("--append-system-prompt-file", promptFile);
  else if (appended) args.push("--append-system-prompt", appended);
  const model = session.model || config.model;
  if (model) args.push("--model", model);
  if (replaced?.resumeAt) {
    // Continue from a copy of the conversation that ends just before the replaced prompt.
    // The copy gets an id of its own, which the "init" message below reports.
    args.push("--resume", claudeId, "--resume-session-at", replaced.resumeAt, "--fork-session");
  } else if (replaced) {
    // The first prompt is being replaced: start a new conversation.
    const fresh = randomUUID();
    setClaudeSessionId(id, fresh);
    args.push("--session-id", fresh);
  } else {
    // First turn creates the Claude Code conversation; later turns resume it.
    args.push(resume ? "--resume" : "--session-id", claudeId);
  }
  // Whether this turn goes on with what was said before. "lost": the session had turns,
  // but Claude Code no longer has their conversation, so Claude starts with nothing.
  const conversation: "new" | "continued" | "lost" = replaced ? (replaced.resumeAt ? "continued" : "new")
    : resume ? "continued" : session.turns > 0 ? "lost" : "new";
  // Claude Code deletes its own conversations after cleanupPeriodDays (30 by default).
  // CCaaS removes unused sessions itself (CCAAS_IDLE_DAYS), so Claude Code is told to
  // keep them longer than that and never empties a session that CCaaS still has.
  // A task of a registered application: WebFetch does not first ask api.anthropic.com whether a
  // site may be read. The sandbox refuses that call (only the model is reached, through the
  // gateway), so every fetch would fail; what a run may reach is its request's network list.
  args.push("--settings", JSON.stringify({ cleanupPeriodDays: keepDays, ...(def ? { skipWebFetchPreflight: true } : {}) }));
  // A task of a registered application: only the settings CCaaS wrote, and no MCP servers.
  if (def && space.user) args.push("--setting-sources", "user", "--strict-mcp-config");
  // A task of a registered application runs by its request: only the listed tools, no
  // sub-agents unless the request allows them, and inside the request's limits.
  const limits = def?.limits ?? {};
  if (def?.tools) args.push("--tools", def.tools.join(","));
  // How hard the model thinks: the request's own setting, when it has one.
  if (def?.effort) args.push("--effort", def.effort);
  if (limits.costUsd !== undefined) args.push("--max-budget-usd", String(limits.costUsd));
  // Last, because the option takes a list.
  const denied = [...(session.disabledConnectors ?? []).map(toolPrefix), ...(def && def.subAgents !== true ? SUB_AGENT_TOOLS : [])];
  if (denied.length) args.push("--disallowedTools", ...denied);

  if (replaced) appendEvent(id, "rewind", { promptSeq: replaced.seq });
  if (conversation === "lost") {
    appendEvent(id, "stderr", { text: "Claude Code no longer has the earlier conversation of this session, so this turn starts with nothing said before." });
  }
  const prompt = appendEvent(id, "prompt", {
    text,
    attachments: attachments.length ? attachments.map(({ path, size }) => ({ path, size })) : undefined,
    by,
    trackId: session.trackId,
  });
  if (session.turns === 0 && session.title === "New session") {
    updateMeta(id, { title: text.replace(/\s+/g, " ").trim().slice(0, 60) || "New session" });
  }
  updateMeta(id, { status: "running", turns: session.turns + (replaced ? 0 : 1) });

  // Through the gateway, Claude Code gets a key that is good for this turn instead of a credential.
  // The gateway counts the turn's model calls and stops it at the request's limits.
  const overLimit = (reason: string) => {
    if (state.overLimit) return;
    state.overLimit = reason;
    if (getSession(id)) appendEvent(id, "stderr", { text: `Request stopped: ${reason}.` });
    stopTurn(id, state);
  };
  const meter = usesGateway(space) ? newMeter({ modelCalls: limits.modelCalls, costUsd: limits.costUsd }, overLimit) : undefined;
  const gatewayKey = meter ? issueKey({ space: space.id, session: id, meter }) : undefined;
  const how: { file: string; args: string[]; cwd?: string } = net ? sandboxLaunch(space, session.cwd, config.claudeBin, args, net)
    // A client token's session is not in the sandbox, but may not make namespaces either (lockedLaunch).
    : space.user && space.id !== "owner" && sandboxOn() ? lockedLaunch(space, session.cwd, config.claudeBin, args)
    : launch(space.user, session.cwd, config.claudeBin, args);
  const child = spawn(how.file, how.args, {
    cwd: how.cwd,
    env: { ...spaceEnv(space), ...(gatewayKey ? gatewayEnv(gatewayKey) : {}), ...(net ? sandboxEnv() : {}) },
    stdio: ["pipe", "pipe", "pipe"],
    // A process group of its own: see signalTurn.
    detached: true,
  });
  const state: Turn = { child, interrupted: false, asks: new Map(), family: new Map(), space: space.id };
  // What the turn starts is written down as it runs: see noteFamily.
  const watch = setInterval(() => noteFamily(state), 3000);
  watch.unref();
  let timedOut = false;
  /** Claude Code's `result` message, when the turn got that far. */
  let result: any;
  running.set(id, state);
  const send = (msg: unknown) => { if (child.stdin!.writable) child.stdin!.write(JSON.stringify(msg) + "\n"); };

  // Listing the working folder before and after shows which files the turn produced.
  const before = listFiles(space, session.cwd).then((r) => r.files, () => []);
  let finished = false;
  const finish = (fields: Record<string, unknown>) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearInterval(watch);
    revokeKey(gatewayKey);
    const blocked = net?.blocked() ?? [];
    net?.close();
    void (async () => {
      let files: { path: string; size: number }[] = [];
      try { files = changedFiles(await before, (await listFiles(space, session.cwd)).files); } catch { /* folder gone */ }
      running.delete(id);
      stopLeftovers(space.id, space.user);
      turnEnded.emit("end");
      if (!getSession(id)) { // deleted while running
        console.log(`run deleted (${OUTCOMES.deleted.label}): session ${id}${session.trackId ? `, track-id ${session.trackId}` : ""}`);
        return;
      }
      // Claude Code's own budget stop counts as the request's limit too.
      if (!state.overLimit && result?.is_error && /budget/i.test(String(result.subtype ?? ""))) state.overLimit = `it cost more than the limit of $${limits.costUsd} of its request`;
      // One word for how the turn went, so a client need not work it out from the log (outcomes.ts).
      const outcome: OutcomeName = state.overLimit ? "over_limit" : result && !result.is_error ? "completed" : timedOut ? "timed_out" : state.interrupted ? "interrupted" : "failed";
      const s = getSession(id);
      console.log(`run ${outcome} (${OUTCOMES[outcome].label}): session ${id}${s?.trackId ? `, track-id ${s.trackId}` : ""}${s?.application ? `, application ${s.application}` : ""}`);
      appendEvent(id, "turn_end", {
        ...fields,
        trackId: session.trackId,
        outcome,
        conversation,
        overLimit: state.overLimit,
        cost: meter ? costFromMeter(meter) : costFromResult(result),
        interrupted: state.interrupted || undefined,
        files: files.length ? files : undefined,
        // What the sandbox refused (network_blocked), with how often.
        blocked: blocked.length ? blocked : undefined,
      });
      updateMeta(id, { status: "idle", waiting: false });
    })();
  };

  // The request's own time limit, when it is shorter than the server's.
  const ownSeconds = limits.minutes !== undefined && limits.minutes * 60 < config.turnTimeoutSec ? limits.minutes * 60 : undefined;
  const timer = setTimeout(() => {
    if (ownSeconds !== undefined) {
      state.overLimit ??= `it ran longer than ${limits.minutes} minutes, the limit of its request`;
      if (getSession(id)) appendEvent(id, "stderr", { text: `Request stopped: ${state.overLimit}.` });
    } else {
      state.interrupted = true;
      timedOut = true;
      appendEvent(id, "stderr", { text: `Turn stopped: it ran longer than ${config.turnTimeoutSec}s.` });
    }
    stopTurn(id, state);
  }, (ownSeconds ?? config.turnTimeoutSec) * 1000);

  child.on("error", (err) => {
    finish({ exitCode: null, error: `could not start Claude Code: ${err.message}` });
  });

  createInterface({ input: child.stdout! }).on("line", (line) => {
    if (!line.trim() || !getSession(id)) return;
    let msg: any;
    try { msg = JSON.parse(line); } catch {
      appendEvent(id, "stderr", { text: line });
      return;
    }
    if (msg?.type === "stream_event") {
      // Token-by-token deltas: pushed live, not stored. The full message follows as its own event.
      emitDelta(id, { event: msg.event, parent_tool_use_id: msg.parent_tool_use_id ?? null });
      return;
    }
    if (msg?.type === "control_request") {
      const request = msg.request ?? {};
      if (request.subtype !== "can_use_tool") {
        send({ type: "control_response", response: { subtype: "error", request_id: msg.request_id, error: "not supported by CCaaS" } });
        return;
      }
      const suggestions = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : [];
      const asked = {
        requestId: msg.request_id as string,
        toolUseId: request.tool_use_id,
        toolName: request.tool_name,
        input: request.input,
        alwaysRule: ruleLabel(suggestions),
      };
      const stored = appendEvent(id, "permission_request", asked);
      state.asks.set(msg.request_id, { input: request.input, suggestions, open: { sessionId: id, ...asked, seq: stored.seq, ts: stored.ts } });
      updateMeta(id, { waiting: true });
      return;
    }
    if (msg?.type === "control_cancel_request") {
      // Claude Code withdrew the question, for example because the turn was stopped.
      if (state.asks.delete(msg.request_id)) {
        appendEvent(id, "permission_response", { requestId: msg.request_id, behavior: "cancelled" });
        updateMeta(id, { waiting: state.asks.size > 0 });
      }
      return;
    }
    if (msg?.type === "control_response") return;
    appendEvent(id, "claude", { message: msg });
    if (msg?.type === "system" && msg.subtype === "init") {
      // Connectors come with the owner's account: a client's turn has none, and is not asked.
      if (space.id === "owner") rememberConnectors(msg.mcp_servers);
      const s = getSession(id);
      if (s && typeof msg.session_id === "string" && msg.session_id !== (s.claudeSessionId ?? id)) {
        setClaudeSessionId(id, msg.session_id);
      }
    }
    if (msg?.type === "result") {
      result = msg;
      // Background jobs are started before the answer: write them down while Claude Code is still their parent.
      noteFamily(state);
      // With stream-json input Claude Code waits for another prompt. One turn per process: close stdin.
      child.stdin!.end();
      try { recordUsage(id, msg, clientOf(session)); } catch (err) { console.error("could not record usage:", err); }
      if (typeof msg.total_cost_usd === "number") {
        const s = getSession(id);
        if (s) updateMeta(id, { totalCostUsd: s.totalCostUsd + msg.total_cost_usd });
      }
    }
  });

  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
  });

  child.on("close", (code, signal) => {
    // Nothing a turn started outlives it: what is left of it (a background job) goes too.
    clearInterval(watch);
    signalTurn(state, "SIGKILL");
    if (stderr.trim() && getSession(id)) appendEvent(id, "stderr", { text: stderr.trim() });
    finish({ exitCode: code, signal: signal ?? undefined });
  });

  child.stdin!.on("error", () => { /* the process may exit before reading the prompt */ });
  send({ type: "user", message: { role: "user", content: promptWithAttachments(text, attachments) } });
  return prompt.seq;
}

/** The "always allow" rules Claude Code suggests for a tool call, as text: `Bash(npm test *)`. */
function ruleLabel(suggestions: any[]): string | undefined {
  const rules = suggestions
    .filter((s) => s?.type === "addRules" && s.behavior === "allow" && Array.isArray(s.rules))
    .flatMap((s) => s.rules.map((r: any) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : String(r.toolName))));
  return rules.length ? rules.join(", ") : undefined;
}

/**
 * Answers a permission question of the running turn. `always` also stores the rule
 * Claude Code suggested (in the working folder's .claude/settings.local.json), so the
 * same kind of call is not asked about again in this session.
 */
export function answerPermission(id: string, requestId: string, allow: boolean, opts: { always?: boolean; message?: string; by?: Actor } = {}): void {
  const state = running.get(id);
  const ask = state?.asks.get(requestId);
  if (!state || !ask) throw new TurnError(404, "no such permission request (already answered, or the turn ended)", "permission_not_found");
  state.asks.delete(requestId);
  const rules = ask.suggestions.filter((s) => s?.type === "addRules" && s.behavior === "allow");
  const always = Boolean(allow && opts.always && rules.length);
  const response = allow
    ? { behavior: "allow", updatedInput: ask.input, ...(always ? { updatedPermissions: rules } : {}) }
    : { behavior: "deny", message: opts.message || "The user denied this tool call." };
  state.child.stdin!.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response } }) + "\n");
  appendEvent(id, "permission_response", { requestId, behavior: allow ? "allow" : "deny", always: always || undefined, by: opts.by });
  updateMeta(id, { waiting: state.asks.size > 0 });
}

/** The permission requests nobody has answered yet: of one session, or of all. Oldest first. */
export function openPermissions(id?: string): OpenPermission[] {
  const turns = id ? [running.get(id)] : [...running.values()];
  return turns.flatMap((t) => (t ? [...t.asks.values()].map((a) => a.open) : [])).sort((a, b) => a.ts.localeCompare(b.ts));
}

export function interruptTurn(id: string): boolean {
  const state = running.get(id);
  if (!state) return false;
  state.interrupted = true;
  stopTurn(id, state);
  return true;
}

/** Stops a turn at once, with everything it started: for a session that is being deleted. */
export function killTurn(id: string): boolean {
  const state = running.get(id);
  if (!state) return false;
  state.interrupted = true;
  signalTurn(state, "SIGKILL");
  return true;
}

// --- stopping the server without cutting runs off ---

let stopping = false;
export const isStopping = () => stopping;

/**
 * The server is stopping: no new turn starts (503 server_stopping), and those waiting in
 * the queue are told so. Resolves when no turn runs any more, or after `graceMs`, with
 * how many are still running then.
 */
export function drain(graceMs: number): Promise<number> {
  stopping = true;
  turnEnded.emit("end"); // the queue wakes up, and each waiting task is refused
  return new Promise((resolve) => {
    const check = () => { if (running.size === 0) done(); };
    // A moment more, so that the last run's end is written and its waiting caller answered.
    const done = () => { clearTimeout(timer); turnEnded.off("end", check); setTimeout(() => resolve(running.size), 300); };
    const timer = setTimeout(done, graceMs);
    turnEnded.on("end", check);
    check();
  });
}

export const runningCount = () => running.size;

export function stopAll(): void {
  for (const [, state] of running) signalTurn(state, "SIGKILL");
}

// --- Claude Code status (version and whether it is logged in), cached briefly ---

/** Runs a `claude` command where the login is kept. Not a turn: it gets no prompt. */
function run(args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const place = loginPlace();
  const user = loginMode() === "none" ? config.claudeUser : place.user;
  return new Promise((resolve) => {
    const how = launch(user, place.home, config.claudeBin, args);
    execFile(how.file, how.args, { env: loginEnv(), timeout: timeoutMs, cwd: how.cwd }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

export interface ClaudeStatus {
  installed: boolean;
  version?: string;
  loggedIn: boolean;
  authMethod?: string;
  apiKeyInEnv: boolean;
  /**
   * Where the credential is: "shielded" (the server keeps it and adds it in the gateway; no turn
   * can read it), "direct" (the owner's sessions hold the login; clients go through the gateway),
   * "none" (no gateway: Claude Code holds the credential in every turn).
   */
  credential: "shielded" | "direct" | "none";
  detail?: string;
}

let cached: { at: number; value: ClaudeStatus } | undefined;

export async function claudeStatus(): Promise<ClaudeStatus> {
  if (cached && Date.now() - cached.at < 5000) return cached.value;
  const apiKeyInEnv = Boolean(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN);
  const value: ClaudeStatus = { installed: false, loggedIn: false, apiKeyInEnv, credential: loginMode() };
  const version = await run(["--version"], 15_000);
  if (version.ok) {
    value.installed = true;
    value.version = version.stdout.trim();
    const auth = config.credential && loginMode() !== "none"
      // Claude Code is not asked: the credential is the server's, and Claude Code never has it.
      ? { stdout: JSON.stringify({ loggedIn: await hasCredential(), authMethod: config.credential.kind === "api-key" ? "api key" : "token" }), stderr: "" }
      : await run(["auth", "status", "--json"], 15_000);
    try {
      const parsed = JSON.parse(auth.stdout);
      value.loggedIn = Boolean(parsed.loggedIn);
      value.authMethod = typeof parsed.authMethod === "string" ? parsed.authMethod : undefined;
    } catch {
      value.loggedIn = apiKeyInEnv;
      value.detail = (auth.stderr || auth.stdout).trim().slice(0, 300) || undefined;
    }
  } else {
    value.detail = "the claude command was not found or failed to run";
  }
  cached = { at: Date.now(), value };
  return value;
}
