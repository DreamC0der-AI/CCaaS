// Session store. Each session is a folder under <data>/sessions/<id>/ holding
// meta.json and events.jsonl (an append-only log, one JSON event per line).
import { randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { outcomeOf } from "./outcomes.js";

export interface SessionMeta {
  id: string;
  /**
   * The Claude Code conversation behind this session; `claude --resume <it>` opens it in
   * the container. Unset means it is the same as `id`. It changes when a prompt is edited
   * or retried, because that continues from a copy of the conversation.
   */
  claudeSessionId?: string;
  /** Claude Code conversations this session had before (edits and retries fork one), so that deleting it removes them too. */
  formerClaudeSessionIds?: string[];
  title: string;
  cwd: string;
  model?: string;
  permissionMode: string;
  /** Extra instructions for Claude, added to its system prompt on every turn. */
  systemPrompt?: string;
  /** Names of connectors (MCP servers) whose tools this session may not use. */
  disabledConnectors?: string[];
  /**
   * What Claude is told about the client it talks to. "web": the note for the web page
   * that ships with CCaaS (inline images, rendered pages, uploads/). "none": nothing.
   */
  clientNote: ClientNote;
  /** Who created the session: "owner" or a client token's id, with its name at that time. */
  createdBy?: { id: string; name: string };
  /**
   * The space the session lives in: its turns run as that space's user, in its home and
   * workspace. The id of a client token, or an end user's space of an application
   * (endUserSpaceId in spaces.ts). Unset: the owner's space.
   */
  space?: string;
  /**
   * The client token the session belongs to: the client sees only such sessions. Unset:
   * the same as `space` (sessions from before end users had spaces of their own).
   */
  client?: string;
  /** The registered application this task belongs to, the request it last made, and the end user that was for. */
  application?: string;
  request?: string;
  userToken?: string;
  /** The owner's login sent this task itself, to try a request, in a space apart from the user's (privacy.ts). */
  ownerTrial?: true;
  /**
   * The track-id of the task this session is the conversation of (POST /tasks). A
   * track-id names one session within its space; requests with the same track-id
   * continue it.
   */
  trackId?: string;
  /**
   * The caller's number of the call this session is of, or last was of. `oneCall`: the
   * session is of that call only and no conversation, so it is deleted after RESULT_DAYS.
   */
  callId?: string;
  oneCall?: true;
  status: "idle" | "running";
  /** Requests accepted for this session that wait for a free place and have not started. */
  pending?: number;
  /** True while the running turn is waiting for the user to allow or deny a tool call. */
  waiting?: boolean;
  /**
   * How the last turn ended and its answer, kept when it ends, so that a list of tasks
   * never has to read the event logs. null: no turn has ended yet.
   */
  last?: TurnSummary | null;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
  turns: number;
  totalCostUsd: number;
}

/**
 * The last turn of a session: how it ended, its answer when it gave one, and when. A turn
 * that did not complete also has the `code` and `error` a waiting call answers with. A
 * request of an application adds what it was charged, so that a caller that did not wait
 * (`wait: false`) learns the same as one that did.
 */
export interface TurnSummary {
  outcome: string; result: string | null; endedAt: string;
  code?: string; error?: string;
  cost?: unknown; files?: unknown; blocked?: unknown;
  callId?: string; request?: string; credit?: number; charged?: number; creditLeft?: number;
}

/** The `error` of a turn that did not complete: the same words a waiting call answers with. */
export function turnError(outcome: string, end: Record<string, unknown> | undefined, resultError?: string, lastStderr?: string): string {
  const { text } = outcomeOf(outcome);
  if (outcome === "timed_out") return `the request ran longer than ${config.turnTimeoutSec}s and was stopped`;
  if (outcome === "over_limit") return `the request was stopped: ${String(end?.overLimit ?? "it reached a limit of its request")}`;
  if (outcome === "failed") return String(resultError || end?.error || lastStderr?.slice(-2000) || text);
  return String(end?.error ?? text);
}

export const CLIENT_NOTES = ["none", "web"] as const;
export type ClientNote = (typeof CLIENT_NOTES)[number];

/** A stored event. See docs/API.md for what each type carries. */
export interface StoredEvent {
  seq: number;
  ts: string;
  type: "prompt" | "claude" | "stderr" | "turn_end" | "permission_request" | "permission_response" | "rewind" | "blocked";
  [key: string]: unknown;
}

/** What a live subscriber receives: stored events, streaming deltas (not stored), meta changes. */
export type LiveMessage =
  | { kind: "event"; event: StoredEvent }
  | { kind: "delta"; data: unknown }
  | { kind: "meta"; meta: SessionMeta }
  | { kind: "deleted" };

type Listener = (m: LiveMessage) => void;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isSessionId = (s: string) => UUID.test(s);

const sessionsDir = () => join(config.dataDir, "sessions");
const dirOf = (id: string) => join(sessionsDir(), id);

const sessions = new Map<string, SessionMeta>();
const listeners = new Map<string, Set<Listener>>();

function saveMeta(meta: SessionMeta): void {
  const file = join(dirOf(meta.id), "meta.json");
  writeFileSync(file + ".tmp", JSON.stringify(meta, null, 2));
  renameSync(file + ".tmp", file);
}

function emit(id: string, m: LiveMessage): void {
  for (const l of listeners.get(id) ?? []) {
    try { l(m); } catch { /* a broken subscriber must not break the turn */ }
  }
}

/** A session whose run, or waiting requests, the last stop of the server cut short. */
export interface CutShort { meta: SessionMeta; running: boolean; waiting: number }

export function loadStore(): CutShort[] {
  mkdirSync(sessionsDir(), { recursive: true });
  const cut: CutShort[] = [];
  for (const id of readdirSync(sessionsDir())) {
    if (!isSessionId(id)) continue;
    try {
      const meta = JSON.parse(readFileSync(join(dirOf(id), "meta.json"), "utf8")) as SessionMeta;
      sessions.set(id, meta);
      // Sessions from before clientNote existed were all made by the web page.
      if (!meta.clientNote) { meta.clientNote = "web"; saveMeta(meta); }
      const running = meta.status === "running";
      const waiting = meta.pending ?? 0;
      if (running) {
        // The server stopped in the middle of a turn. Close it in the log so clients see why.
        appendEvent(id, "turn_end", { exitCode: null, outcome: "server_restarted", trackId: meta.trackId, error: "The server restarted while this turn was running." });
      }
      for (let i = 0; i < waiting; i++) {
        // Requests that waited for a free place were lost with the server: each is closed in the log.
        appendEvent(id, "turn_end", { exitCode: null, outcome: "server_restarted", trackId: meta.trackId, error: "The server restarted before this request could start; it never ran." });
      }
      if (running || waiting) {
        updateMeta(id, { status: "idle", waiting: false, pending: undefined });
        cut.push({ meta, running, waiting });
      }
    } catch (err) {
      console.error(`skipping unreadable session ${id}:`, err);
    }
  }
  return cut;
}

export function listSessions(): SessionMeta[] {
  return [...sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
}

/**
 * One page of the session list. The cursor names the last session of the page before
 * (its updatedAt and id), so the next page starts right after it in the same order.
 */
export function pageSessions(limit: number, cursor?: string, visible: (s: SessionMeta) => boolean = () => true): { sessions: SessionMeta[]; nextCursor: string | null } | undefined {
  let all = listSessions().filter(visible);
  if (cursor) {
    let at: unknown;
    try { at = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { return undefined; }
    if (!Array.isArray(at) || typeof at[0] !== "string" || typeof at[1] !== "string") return undefined;
    const [updatedAt, id] = at as [string, string];
    all = all.filter((s) => s.updatedAt < updatedAt || (s.updatedAt === updatedAt && s.id < id));
  }
  const page = all.slice(0, limit);
  const last = page[page.length - 1];
  return {
    sessions: page,
    nextCursor: all.length > limit && last ? Buffer.from(JSON.stringify([last.updatedAt, last.id])).toString("base64url") : null,
  };
}

export const getSession = (id: string) => sessions.get(id);

/** The client token a session belongs to; undefined for the owner's. */
export const clientOf = (s: { space?: string; client?: string }): string | undefined => s.client ?? s.space;

export interface SessionOptions {
  title?: string; model?: string; permissionMode?: string; systemPrompt?: string; disabledConnectors?: string[];
  clientNote?: ClientNote; createdBy?: { id: string; name: string };
  /** The space the session lives in; unset for the owner's. */
  space?: string;
  /** The client token it belongs to, when that is not `space`. */
  client?: string;
  /** The workspace of that space. */
  workspaceRoot: string;
  trackId?: string;
  application?: string;
  request?: string;
  userToken?: string;
  ownerTrial?: true;
  callId?: string;
  oneCall?: true;
  /** A folder chosen for the session, instead of one of its own. */
  cwd?: string;
}

/** The folder a session gets when none is chosen. It is deleted together with the session. */
// Folders in the workspace are made and removed by the caller, through workspace.ts.
export const ownFolder = (workspaceRoot: string, id: string) => join(workspaceRoot, id);

export function createSession(opts: SessionOptions): SessionMeta {
  const id = randomUUID();
  const now = new Date().toISOString();
  const cwd = opts.cwd ?? ownFolder(opts.workspaceRoot, id);
  mkdirSync(dirOf(id), { recursive: true });
  const meta: SessionMeta = {
    id,
    title: opts.title?.trim().slice(0, 120) || "New session",
    cwd,
    model: opts.model || config.model,
    permissionMode: opts.permissionMode || config.permissionMode,
    systemPrompt: opts.systemPrompt || undefined,
    disabledConnectors: opts.disabledConnectors?.length ? opts.disabledConnectors : undefined,
    clientNote: opts.clientNote ?? "none",
    createdBy: opts.createdBy,
    space: opts.space,
    client: opts.client && opts.client !== opts.space ? opts.client : undefined,
    trackId: opts.trackId,
    application: opts.application,
    request: opts.request,
    userToken: opts.userToken,
    ownerTrial: opts.ownerTrial,
    callId: opts.callId,
    oneCall: opts.oneCall,
    status: "idle",
    createdAt: now,
    updatedAt: now,
    lastSeq: 0,
    turns: 0,
    totalCostUsd: 0,
  };
  sessions.set(id, meta);
  saveMeta(meta);
  return meta;
}

export function updateMeta(id: string, patch: Partial<SessionMeta>): SessionMeta | undefined {
  const meta = sessions.get(id);
  if (!meta) return undefined;
  Object.assign(meta, patch, { updatedAt: new Date().toISOString() });
  saveMeta(meta);
  emit(id, { kind: "meta", meta });
  return meta;
}

/** Records a new Claude Code conversation for a session, and keeps the one before it for deletion. */
export function setClaudeSessionId(id: string, claudeId: string): void {
  const meta = sessions.get(id);
  if (!meta) return;
  const before = meta.claudeSessionId ?? meta.id;
  if (before === claudeId) return;
  const former = [...new Set([...(meta.formerClaudeSessionIds ?? []), before])].filter((x) => x !== claudeId);
  updateMeta(id, { claudeSessionId: claudeId, formerClaudeSessionIds: former });
}

/** Every Claude Code conversation a session has had: the one it has now and the ones before. */
export const claudeIdsOf = (meta: SessionMeta): string[] =>
  [...new Set([meta.id, meta.claudeSessionId ?? meta.id, ...(meta.formerClaudeSessionIds ?? [])])];

export function deleteSession(id: string): void {
  const meta = sessions.get(id);
  if (!meta) return;
  sessions.delete(id);
  answers.delete(id);
  emit(id, { kind: "deleted" });
  listeners.delete(id);
  rmSync(dirOf(id), { recursive: true, force: true });
}

/** The answer of the turn that is running, per session, until its turn_end is written: its result, or the error it reported, and the last stderr line. */
const answers = new Map<string, { result: string | null; error?: string; stderr?: string }>();

export function appendEvent(id: string, type: StoredEvent["type"], fields: Record<string, unknown>): StoredEvent {
  const meta = sessions.get(id);
  if (!meta) throw new Error("no such session");
  const event: StoredEvent = { ...fields, seq: meta.lastSeq + 1, ts: new Date().toISOString(), type };
  appendFileSync(join(dirOf(id), "events.jsonl"), JSON.stringify(event) + "\n");
  meta.lastSeq = event.seq;
  // The turn's summary is kept as it goes: its answer, then how it ended.
  if (type === "prompt") answers.delete(id);
  else if (type === "claude" && (fields.message as any)?.type === "result") {
    const m = fields.message as any;
    const ok = m.is_error !== true && typeof m.result === "string";
    answers.set(id, { ...answers.get(id), result: ok ? m.result : null, error: ok ? undefined : String(m.result || m.subtype || "") || undefined });
  } else if (type === "stderr" && typeof fields.text === "string") {
    answers.set(id, { result: null, ...answers.get(id), stderr: fields.text });
  } else if (type === "turn_end") {
    const outcome = outcomeOf(fields.outcome).name;
    const kept = answers.get(id);
    meta.last = {
      outcome, result: kept?.result ?? null, endedAt: event.ts,
      ...(outcome === "completed" ? {} : { code: outcomeOf(outcome).code, error: turnError(outcome, fields, kept?.error, kept?.stderr) }),
      ...(fields.cost !== undefined ? { cost: fields.cost } : {}),
      ...(fields.files !== undefined ? { files: fields.files } : {}),
      ...(fields.blocked !== undefined ? { blocked: fields.blocked } : {}),
    };
    answers.delete(id);
    saveMeta(meta);
  }
  emit(id, { kind: "event", event });
  return event;
}

export function emitDelta(id: string, data: unknown): void {
  emit(id, { kind: "delta", data });
}

/**
 * How a session's last turn ended. Sessions from before this was kept get it worked out
 * from their event log once, and kept from then on.
 */
export function lastTurn(id: string): TurnSummary | null {
  const meta = sessions.get(id);
  if (!meta) return null;
  if (meta.last === undefined) {
    const live = liveEvents(id);
    const end = live.findLast((e) => e.type === "turn_end");
    const result = live.findLast((e) => e.type === "claude" && (e.message as any)?.type === "result")?.message as any;
    meta.last = end ? { outcome: String(end.outcome ?? "failed"), result: result && result.is_error !== true && typeof result.result === "string" ? result.result : null, endedAt: end.ts } : null;
    saveMeta(meta);
  }
  return meta.last;
}

/** Events after `afterSeq`, oldest first; with `limit`, at most that many. */
export function readEvents(id: string, afterSeq = 0, limit = Infinity): StoredEvent[] {
  const file = join(dirOf(id), "events.jsonl");
  if (!existsSync(file)) return [];
  const out: StoredEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const ev = JSON.parse(line) as StoredEvent;
      if (ev.seq > afterSeq) out.push(ev);
    } catch { /* a torn last line after a crash */ }
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * The events that are still part of the conversation: a `rewind` event (written when a
 * prompt is edited or retried) drops the prompt it names and everything after it.
 */
export function liveEvents(id: string): StoredEvent[] {
  let live: StoredEvent[] = [];
  for (const ev of readEvents(id)) {
    if (ev.type === "rewind") live = live.filter((e) => e.seq < (ev.promptSeq as number));
    else live.push(ev);
  }
  return live;
}

export function subscribe(id: string, listener: Listener): () => void {
  let set = listeners.get(id);
  if (!set) listeners.set(id, (set = new Set()));
  set.add(listener);
  return () => { set.delete(listener); };
}
