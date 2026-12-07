// Session store. Each session is a folder under <data>/sessions/<id>/ holding
// meta.json and events.jsonl (an append-only log, one JSON event per line).
import { randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export interface SessionMeta {
  id: string;
  /**
   * The Claude Code conversation behind this session; `claude --resume <it>` opens it in
   * the container. Unset means it is the same as `id`. It changes when a prompt is edited
   * or retried, because that continues from a copy of the conversation.
   */
  claudeSessionId?: string;
  title: string;
  cwd: string;
  model?: string;
  permissionMode: string;
  /** Extra instructions for Claude, added to its system prompt on every turn. */
  systemPrompt?: string;
  /** Names of connectors (MCP servers) whose tools this session may not use. */
  disabledConnectors?: string[];
  status: "idle" | "running";
  /** True while the running turn is waiting for the user to allow or deny a tool call. */
  waiting?: boolean;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
  turns: number;
  totalCostUsd: number;
}

/** A stored event. See docs/API.md for what each type carries. */
export interface StoredEvent {
  seq: number;
  ts: string;
  type: "prompt" | "claude" | "stderr" | "turn_end" | "permission_request" | "permission_response" | "rewind";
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

export function loadStore(): void {
  mkdirSync(sessionsDir(), { recursive: true });
  mkdirSync(config.workspaceRoot, { recursive: true });
  for (const id of readdirSync(sessionsDir())) {
    if (!isSessionId(id)) continue;
    try {
      const meta = JSON.parse(readFileSync(join(dirOf(id), "meta.json"), "utf8")) as SessionMeta;
      sessions.set(id, meta);
      if (meta.status === "running") {
        // The server stopped in the middle of a turn. Close it in the log so clients see why.
        appendEvent(id, "turn_end", { exitCode: null, error: "The server restarted while this turn was running." });
        updateMeta(id, { status: "idle", waiting: false });
      }
    } catch (err) {
      console.error(`skipping unreadable session ${id}:`, err);
    }
  }
}

export function listSessions(): SessionMeta[] {
  return [...sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export const getSession = (id: string) => sessions.get(id);

export interface SessionOptions {
  title?: string; model?: string; permissionMode?: string; systemPrompt?: string; disabledConnectors?: string[];
  /** A folder that already exists, instead of a new one of the session's own. */
  cwd?: string;
}

/** The folder a session gets when none is chosen. It is deleted together with the session. */
export const ownFolder = (id: string) => join(config.workspaceRoot, id);

export function createSession(opts: SessionOptions): SessionMeta {
  const id = randomUUID();
  const now = new Date().toISOString();
  const cwd = opts.cwd ?? ownFolder(id);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dirOf(id), { recursive: true });
  const meta: SessionMeta = {
    id,
    title: opts.title?.trim().slice(0, 120) || "New session",
    cwd,
    model: opts.model || config.model,
    permissionMode: opts.permissionMode || config.permissionMode,
    systemPrompt: opts.systemPrompt || undefined,
    disabledConnectors: opts.disabledConnectors?.length ? opts.disabledConnectors : undefined,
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

export function deleteSession(id: string, removeWorkspace: boolean): void {
  const meta = sessions.get(id);
  if (!meta) return;
  sessions.delete(id);
  emit(id, { kind: "deleted" });
  listeners.delete(id);
  rmSync(dirOf(id), { recursive: true, force: true });
  // Only the session's own folder goes. A folder that was chosen for it may be shared.
  if (removeWorkspace) rmSync(ownFolder(id), { recursive: true, force: true });
}

export function appendEvent(id: string, type: StoredEvent["type"], fields: Record<string, unknown>): StoredEvent {
  const meta = sessions.get(id);
  if (!meta) throw new Error("no such session");
  const event: StoredEvent = { ...fields, seq: meta.lastSeq + 1, ts: new Date().toISOString(), type };
  appendFileSync(join(dirOf(id), "events.jsonl"), JSON.stringify(event) + "\n");
  meta.lastSeq = event.seq;
  emit(id, { kind: "event", event });
  return event;
}

export function emitDelta(id: string, data: unknown): void {
  emit(id, { kind: "delta", data });
}

export function readEvents(id: string, afterSeq = 0): StoredEvent[] {
  const file = join(dirOf(id), "events.jsonl");
  if (!existsSync(file)) return [];
  const out: StoredEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      const ev = JSON.parse(line) as StoredEvent;
      if (ev.seq > afterSeq) out.push(ev);
    } catch { /* a torn last line after a crash */ }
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
