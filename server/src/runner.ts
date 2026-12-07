// Runs one turn of a session: a headless `claude -p` process whose stream-json
// output is copied into the session's event log and pushed to live subscribers.
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { config } from "./config.js";
import { changedFiles, listFiles } from "./files.js";
import { appendEvent, emitDelta, getSession, updateMeta } from "./store.js";

/** A tool call that Claude Code asked permission for and that nobody has answered yet. */
interface Ask { input: unknown; suggestions: any[] }
interface Turn { child: ChildProcess; interrupted: boolean; asks: Map<string, Ask> }

const running = new Map<string, Turn>();

export class TurnError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Environment for Claude Code: ours, minus our own secrets and minus empty credentials. */
function claudeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CCAAS_TOKEN;
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    if (!env[key]) delete env[key];
  }
  env.DISABLE_AUTOUPDATER = "1";
  return env;
}

/** Claude Code keeps each conversation as <config>/projects/<cwd-slug>/<session-id>.jsonl. */
function claudeSessionExists(id: string): boolean {
  const projects = join(config.claudeConfigDir, "projects");
  if (!existsSync(projects)) return false;
  return readdirSync(projects).some((p) => existsSync(join(projects, p, `${id}.jsonl`)));
}

const UI_NOTE = [
  "You are running inside CCaaS, a web chat client. The user sees this conversation in a browser and has no terminal or direct access to this machine.",
  "Files you create or change in the working folder are shown to the user after your turn: images (png, jpg, gif, webp, svg) appear inline in the chat, .html files are rendered in a sandboxed frame, and every file can be previewed and downloaded.",
  "So to show a chart, picture or page, write it to a file in the working folder and mention its name; do not ask the user to open a path themselves.",
  "An .html file is rendered on its own: inline scripts and styles and scripts from public CDNs work, but it cannot load other files from the working folder, so keep it self-contained (embed data and images in the file).",
  "Files the user attaches arrive in the uploads/ folder.",
].join(" ");

export const isRunning = (id: string) => running.has(id);

export interface Attachment { path: string; size: number }

/** What Claude Code is given: the prompt, plus where the attached files are. */
function promptWithAttachments(text: string, attachments: Attachment[]): string {
  if (attachments.length === 0) return text;
  const list = attachments.map((a) => `- ${a.path}`).join("\n");
  return `${text}\n\n[Files attached to this message, relative to the working folder. Read them as needed:\n${list}]`;
}

export function startTurn(id: string, text: string, attachments: Attachment[] = []): number {
  const session = getSession(id);
  if (!session) throw new TurnError(404, "no such session");
  if (running.has(id)) throw new TurnError(409, "this session is already running a turn");
  if (running.size >= config.maxConcurrentTurns) {
    throw new TurnError(429, `too many turns running (limit ${config.maxConcurrentTurns})`);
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
  args.push("--append-system-prompt", UI_NOTE);
  const model = session.model || config.model;
  if (model) args.push("--model", model);
  // First turn creates the Claude session under our id; later turns resume it.
  args.push(claudeSessionExists(id) ? "--resume" : "--session-id", id);

  const prompt = appendEvent(id, "prompt", {
    text,
    attachments: attachments.length ? attachments.map(({ path, size }) => ({ path, size })) : undefined,
  });
  if (session.turns === 0 && session.title === "New session") {
    updateMeta(id, { title: text.replace(/\s+/g, " ").trim().slice(0, 60) || "New session" });
  }
  updateMeta(id, { status: "running", turns: session.turns + 1 });

  const child = spawn(config.claudeBin, args, {
    cwd: session.cwd,
    env: claudeEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const state: Turn = { child, interrupted: false, asks: new Map() };
  running.set(id, state);
  const send = (msg: unknown) => { if (child.stdin!.writable) child.stdin!.write(JSON.stringify(msg) + "\n"); };

  // Listing the working folder before and after shows which files the turn produced.
  const before = listFiles(session.cwd).then((r) => r.files, () => []);
  let finished = false;
  const finish = (fields: Record<string, unknown>) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    void (async () => {
      let files: { path: string; size: number }[] = [];
      try { files = changedFiles(await before, (await listFiles(session.cwd)).files); } catch { /* folder gone */ }
      running.delete(id);
      if (!getSession(id)) return; // deleted while running
      appendEvent(id, "turn_end", {
        ...fields,
        interrupted: state.interrupted || undefined,
        files: files.length ? files : undefined,
      });
      updateMeta(id, { status: "idle", waiting: false });
    })();
  };

  const timer = setTimeout(() => {
    state.interrupted = true;
    appendEvent(id, "stderr", { text: `Turn stopped: it ran longer than ${config.turnTimeoutSec}s.` });
    child.kill("SIGKILL");
  }, config.turnTimeoutSec * 1000);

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
      state.asks.set(msg.request_id, { input: request.input, suggestions });
      appendEvent(id, "permission_request", {
        requestId: msg.request_id,
        toolUseId: request.tool_use_id,
        toolName: request.tool_name,
        input: request.input,
        alwaysRule: ruleLabel(suggestions),
      });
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
    if (msg?.type === "result") {
      // With stream-json input Claude Code waits for another prompt. One turn per process: close stdin.
      child.stdin!.end();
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
export function answerPermission(id: string, requestId: string, allow: boolean, opts: { always?: boolean; message?: string } = {}): void {
  const state = running.get(id);
  const ask = state?.asks.get(requestId);
  if (!state || !ask) throw new TurnError(404, "no such permission request (already answered, or the turn ended)");
  state.asks.delete(requestId);
  const rules = ask.suggestions.filter((s) => s?.type === "addRules" && s.behavior === "allow");
  const always = Boolean(allow && opts.always && rules.length);
  const response = allow
    ? { behavior: "allow", updatedInput: ask.input, ...(always ? { updatedPermissions: rules } : {}) }
    : { behavior: "deny", message: opts.message || "The user denied this tool call." };
  state.child.stdin!.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response } }) + "\n");
  appendEvent(id, "permission_response", { requestId, behavior: allow ? "allow" : "deny", always: always || undefined });
  updateMeta(id, { waiting: state.asks.size > 0 });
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

function run(args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(config.claudeBin, args, { env: claudeEnv(), timeout: timeoutMs }, (err, stdout, stderr) => {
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
  detail?: string;
}

let cached: { at: number; value: ClaudeStatus } | undefined;

export async function claudeStatus(): Promise<ClaudeStatus> {
  if (cached && Date.now() - cached.at < 5000) return cached.value;
  const apiKeyInEnv = Boolean(process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN);
  const value: ClaudeStatus = { installed: false, loggedIn: false, apiKeyInEnv };
  const version = await run(["--version"], 15_000);
  if (version.ok) {
    value.installed = true;
    value.version = version.stdout.trim();
    const auth = await run(["auth", "status", "--json"], 15_000);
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
