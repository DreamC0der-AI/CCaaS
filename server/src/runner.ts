// Runs one turn of a session: a headless `claude -p` process whose stream-json
// output is copied into the session's event log and pushed to live subscribers.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { config } from "./config.js";
import { changedFiles } from "./files.js";
import { appendEvent, emitDelta, getSession, liveEvents, updateMeta } from "./store.js";
import { recordUsage } from "./usage.js";
import { gatewayEnv, hasCredential, issueKey, loginEnv, loginMode, loginPlace, type Meter, newMeter, revokeKey, usesGateway } from "./gateway.js";
import { costOf, noTokens, type Tokens } from "./prices.js";
import { requestOfTask } from "./registry.js";
import { launch, spaceEnv, spaceOfSession } from "./spaces.js";
import { conversationExists, listFiles, savePrompt } from "./workspace.js";

/** A tool call that Claude Code asked permission for and that nobody has answered yet. */
interface Ask { input: unknown; suggestions: any[]; open: OpenPermission }

/** An open permission request, as the API lists it. The fields are those of its `permission_request` event. */
export interface OpenPermission {
  sessionId: string; requestId: string; toolUseId?: string; toolName?: string; input: unknown; alwaysRule?: string;
  seq: number; ts: string;
}
/** Who did something: "owner" or a client token's id, with its name. */
export interface Actor { id: string; name: string }
interface Turn { child: ChildProcess; interrupted: boolean; asks: Map<string, Ask>; overLimit?: string }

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

const running = new Map<string, Turn>();
/** Tasks that wait for a free place are woken when a turn ends. */
const turnEnded = new EventEmitter();
turnEnded.setMaxListeners(0);
let queued = 0;
export const queuedTasks = () => queued;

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
  try {
    for (;;) {
      try {
        const resume = await conversationExists(spaceOfSession(getSession(id) ?? {}), getSession(id)?.claudeSessionId ?? id);
        return { seq: await startTurn(id, text, [], false, resume, by), queuedMs: Date.now() - since };
      } catch (err) {
        if (!(err instanceof TurnError) || (err.code !== "server_busy" && err.code !== "session_busy")) throw err;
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
  const session = getSession(id);
  if (!session) throw new TurnError(404, "no such session", "session_not_found");
  if (running.has(id)) throw new TurnError(409, "this session is already running a turn", "session_busy");
  if (running.size >= config.maxConcurrentTurns) {
    throw new TurnError(429, `too many turns running (limit ${config.maxConcurrentTurns})`, "server_busy");
  }
  const replaced = retry ? lastPrompt(id) : undefined;
  if (retry && !replaced) throw new TurnError(409, "there is no prompt to retry yet", "nothing_to_retry");
  const claudeId = session.claudeSessionId ?? id;
  const space = spaceOfSession(session);
  // The text added to the system prompt goes in a file of the space, not on the command
  // line, which every user of the machine can read. Nothing else is awaited after this,
  // so the checks above still hold when the turn is registered below.
  const appended = appendedPrompt(session);
  const promptFile = appended && space.user ? await savePrompt(space, id, appended) : undefined;
  if (!getSession(id)) throw new TurnError(404, "no such session", "session_not_found");
  if (running.has(id)) throw new TurnError(409, "this session is already running a turn", "session_busy");
  if (running.size >= config.maxConcurrentTurns) {
    throw new TurnError(429, `too many turns running (limit ${config.maxConcurrentTurns})`, "server_busy");
  }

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
    updateMeta(id, { claudeSessionId: fresh });
    args.push("--session-id", fresh);
  } else {
    // First turn creates the Claude Code conversation; later turns resume it.
    args.push(resume ? "--resume" : "--session-id", claudeId);
  }
  // A task of a registered application runs by its request: only the listed tools, no
  // sub-agents unless the request allows them, and inside the request's limits.
  const def = requestOfTask(session);
  const limits = def?.limits ?? {};
  if (def?.tools) args.push("--tools", def.tools.join(","));
  if (limits.costUsd !== undefined) args.push("--max-budget-usd", String(limits.costUsd));
  // Last, because the option takes a list.
  const denied = [...(session.disabledConnectors ?? []).map(toolPrefix), ...(def && def.subAgents !== true ? SUB_AGENT_TOOLS : [])];
  if (denied.length) args.push("--disallowedTools", ...denied);

  if (replaced) appendEvent(id, "rewind", { promptSeq: replaced.seq });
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
    child.kill("SIGINT");
    setTimeout(() => { if (running.get(id) === state) child.kill("SIGKILL"); }, 5000).unref();
  };
  const meter = usesGateway(space) ? newMeter({ modelCalls: limits.modelCalls, costUsd: limits.costUsd }, overLimit) : undefined;
  const gatewayKey = meter ? issueKey({ space: space.id, session: id, meter }) : undefined;
  const how = launch(space.user, session.cwd, config.claudeBin, args);
  const child = spawn(how.file, how.args, {
    cwd: how.cwd,
    env: { ...spaceEnv(space), ...(gatewayKey ? gatewayEnv(gatewayKey) : {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const state: Turn = { child, interrupted: false, asks: new Map() };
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
    revokeKey(gatewayKey);
    void (async () => {
      let files: { path: string; size: number }[] = [];
      try { files = changedFiles(await before, (await listFiles(space, session.cwd)).files); } catch { /* folder gone */ }
      running.delete(id);
      turnEnded.emit("end");
      if (!getSession(id)) return; // deleted while running
      // Claude Code's own budget stop counts as the request's limit too.
      if (!state.overLimit && result?.is_error && /budget/i.test(String(result.subtype ?? ""))) state.overLimit = `it cost more than the limit of $${limits.costUsd} of its request`;
      appendEvent(id, "turn_end", {
        ...fields,
        trackId: session.trackId,
        // One word for how the turn went, so a client need not work it out from the log.
        outcome: state.overLimit ? "over_limit" : result && !result.is_error ? "completed" : timedOut ? "timed_out" : state.interrupted ? "interrupted" : "failed",
        overLimit: state.overLimit,
        cost: meter ? costFromMeter(meter) : costFromResult(result),
        interrupted: state.interrupted || undefined,
        files: files.length ? files : undefined,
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
    child.kill("SIGKILL");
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
        updateMeta(id, { claudeSessionId: msg.session_id });
      }
    }
    if (msg?.type === "result") {
      result = msg;
      // With stream-json input Claude Code waits for another prompt. One turn per process: close stdin.
      child.stdin!.end();
      try { recordUsage(id, msg, session.space); } catch (err) { console.error("could not record usage:", err); }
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
  state.child.kill("SIGINT");
  setTimeout(() => { if (running.get(id) === state) state.child.kill("SIGKILL"); }, 5000).unref();
  return true;
}

export function stopAll(): void {
  for (const [, state] of running) state.child.kill("SIGKILL");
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
