// The server's side of the workspace workers (worker.ts). The server never opens a
// path in a workspace itself: it asks the worker of that space, which runs as the
// space's user (Claude's user for the owner, a user of its own for each client token).
// Whatever the worker answers is treated as data from Claude's side: the server sets
// response headers itself and checks paths it is given back.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { type IncomingMessage, request, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { endUserOf, launch, prepareSpace, type Space, spaceEnv } from "./spaces.js";
import { type FileEntry, FileError, fileHeaders, type SendMode } from "./files.js";
import { GitError, type GitInfo } from "./git.js";

// --- the worker processes: one per space, started when first needed ---

interface Worker { child?: ChildProcess; socket: string; key: string; ready: Promise<void>; idle?: NodeJS.Timeout; stopped?: boolean; used: number }
const workers = new Map<string, Worker>();
let stopping = false;
/** A client's worker is stopped when nothing was asked of it for this long. The owner's stays. */
const IDLE_MS = 10 * 60_000;
/** An end user's, sooner: there can be many end users, and each worker is a Node process of some 40 MB. */
const END_USER_IDLE_MS = 2 * 60_000;
/** At most this many workers of clients and end users at once; past it the one unused longest is stopped. */
const MAX_WORKERS = 6;

function start(space: Space): Worker {
  const socket = join(tmpdir(), `ccaas-worker-${randomBytes(6).toString("hex")}`, "sock");
  const script = join(dirname(fileURLToPath(import.meta.url)), "worker.js");
  // Anyone in the container can connect to the socket, so each request carries this key.
  // Only the worker's own user can read it (from the worker's environment).
  const key = randomBytes(24).toString("base64url");
  // The worker reads the same settings as the server, but only the folders, not the secrets.
  const env = {
    ...spaceEnv(space), CCAAS_WORKSPACE_DIR: space.workspaceRoot, CCAAS_MAX_UPLOAD_MB: String(config.maxUploadMb),
    CCAAS_DATA_DIR: "/nonexistent", CCAAS_WORKER_KEY: key,
  };
  const worker: Worker = { socket, key, ready: Promise.resolve(), used: Date.now() };
  worker.ready = prepareSpace(space).then(() => new Promise<void>((ok, fail) => {
    if (worker.stopped) return fail(new Error("the workspace worker was stopped"));
    const how = launch(space.user, "/", process.execPath, [script, socket]);
    const child = worker.child = spawn(how.file, how.args, { env, cwd: how.cwd, stdio: ["pipe", "pipe", "inherit"] });
    createInterface({ input: child.stdout! }).on("line", (line) => { if (line === "ready") ok(); else console.log(line); });
    child.on("error", fail);
    child.on("exit", (code) => {
      fail(new Error(`the workspace worker stopped (exit ${code})`));
      if (workers.get(space.id) !== worker) return;
      workers.delete(space.id);
      if (!stopping) console.error(`the workspace worker of ${space.id} stopped; it is started again on the next request`);
    });
  }));
  worker.ready.catch(() => { if (workers.get(space.id) === worker) workers.delete(space.id); });
  workers.set(space.id, worker);
  return worker;
}

function stop(w: Worker): void { w.stopped = true; w.child?.kill(); }

function workerOf(space: Space): Worker {
  let w = workers.get(space.id);
  if (!w) {
    // Room for one more: the worker of a client or end user that was asked nothing for the longest goes (it starts again when needed).
    const others = [...workers.entries()].filter(([id]) => id !== "owner");
    if (others.length >= MAX_WORKERS) {
      const [id, oldest] = others.reduce((a, b) => (b[1].used < a[1].used ? b : a));
      if (Date.now() - oldest.used > 30_000) { workers.delete(id); stop(oldest); }
    }
    w = start(space);
  }
  w.used = Date.now();
  if (space.id !== "owner") {
    const worker = w;
    clearTimeout(worker.idle);
    worker.idle = setTimeout(() => { if (workers.get(space.id) === worker) { workers.delete(space.id); stop(worker); } }, endUserOf(space.id) ? END_USER_IDLE_MS : IDLE_MS);
    worker.idle.unref();
  }
  return w;
}

export async function startWorker(space: Space): Promise<void> { await workerOf(space).ready; }
/** Stops the worker of one space, for example when its client's token is revoked. It starts again when needed. */
export function stopWorker(spaceId: string): void {
  const w = workers.get(spaceId);
  if (w) { workers.delete(spaceId); stop(w); }
}
export function stopWorkers(): void { stopping = true; for (const w of workers.values()) stop(w); }

/** One request to the worker. With `body`, that stream is sent as the request body. */
async function call(space: Space, op: string, args: unknown, body?: IncomingMessage): Promise<IncomingMessage> {
  const w = workerOf(space);
  await w.ready.catch(() => { throw new FileError(503, "the workspace worker is not running", "worker_unavailable"); });
  const res = await new Promise<IncomingMessage>((ok, fail) => {
    const headers: Record<string, string> = { "x-key": w.key };
    if (body) {
      headers["x-args"] = Buffer.from(JSON.stringify(args)).toString("base64url");
      if (body.headers["content-length"]) headers["content-length"] = body.headers["content-length"];
    }
    const req = request({ socketPath: w.socket, path: `/${op}`, method: "POST", headers, maxHeaderSize: 256 * 1024 }, ok);
    req.on("error", fail);
    if (!body) return req.end(JSON.stringify(args));
    body.pipe(req);
    body.on("close", () => { if (!body.complete) req.destroy(); });
  }).catch((err) => { throw err instanceof FileError ? err : new FileError(503, "the workspace worker did not answer", "worker_unavailable"); });
  if (res.statusCode === 200) return res;
  const failure: Record<string, any> = await readJson(res).catch(() => ({}));
  const status = Number.isInteger(res.statusCode) && res.statusCode! >= 400 && res.statusCode! < 600 ? res.statusCode! : 502;
  const message = typeof failure.error === "string" ? failure.error.slice(0, 2000) : "the workspace worker failed";
  const code = typeof failure.code === "string" && /^[a-z_]{1,40}$/.test(failure.code) ? failure.code : undefined;
  throw op.startsWith("git") ? new GitError(status, message, code) : new FileError(status, message, code);
}

async function readJson(res: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += (chunk as Buffer).length;
    if (size > 8 * 1024 * 1024) throw new FileError(502, "the workspace worker answered too much");
    chunks.push(chunk as Buffer);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object") throw new FileError(502, "the workspace worker gave an unexpected answer");
  return parsed;
}

const ask = async (space: Space, op: string, args: unknown) => readJson(await call(space, op, args));

// --- what the server asks for ---

const entry = (f: any): FileEntry => ({ path: String(f?.path), size: Number(f?.size) || 0, mtime: String(f?.mtime) });

export async function listFiles(space: Space, root: string): Promise<{ files: FileEntry[]; truncated: boolean }> {
  const r = await ask(space, "list", { root });
  return { files: Array.isArray(r.files) ? r.files.map(entry) : [], truncated: r.truncated === true };
}

/** Sends a file of the folder as the response. The headers are decided here, from the name that was asked for. */
export async function sendFile(space: Space, res: ServerResponse, root: string, segments: string[], mode: SendMode): Promise<void> {
  const from = await call(space, "read", { root, segments });
  res.writeHead(200, fileHeaders(segments[segments.length - 1] ?? "file", Number(from.headers["content-length"]) || 0, mode));
  from.on("error", () => res.destroy());
  res.on("close", () => from.destroy());
  from.pipe(res);
}

export async function receiveFile(space: Space, req: IncomingMessage, root: string, segments: string[], unique: boolean): Promise<FileEntry> {
  return entry(await readJson(await call(space, "write", { root, segments, unique }, req)));
}

export async function removeFile(space: Space, root: string, segments: string[]): Promise<void> { await ask(space, "remove", { root, segments }); }

export async function checkAttachments(space: Space, root: string, paths: unknown): Promise<FileEntry[]> {
  if (paths === undefined || paths === null) return [];
  const list: unknown = await ask(space, "attachments", { root, paths });
  return Array.isArray(list) ? list.map(entry) : [];
}

export async function gitInfo(space: Space, root: string): Promise<GitInfo> {
  const r = await ask(space, "gitInfo", { root });
  const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 1000) : undefined);
  return { repo: r.repo === true, branch: text(r.branch), remote: text(r.remote), changed: typeof r.changed === "number" ? r.changed : undefined };
}

/** Clones `url` into a new folder inside `root` and returns that folder's path. */
export async function gitClone(space: Space, root: string, url: string, branch?: string): Promise<string> {
  const r = await ask(space, "gitClone", { root, url, branch });
  const path = typeof r.path === "string" ? resolve(r.path) : "";
  if (!path.startsWith(root + sep)) throw new GitError(502, "git clone reported an unexpected folder");
  return path;
}

/** Makes a folder inside the workspace (and its parents). Fails when a link leads it outside. */
export async function makeFolder(space: Space, path: string): Promise<void> { await ask(space, "makeFolder", { path }); }

export async function removeFolder(space: Space, path: string): Promise<void> { await ask(space, "removeFolder", { path }); }

/** Whether Claude Code has a stored conversation of this id (it can then be resumed). */
export async function conversationExists(space: Space, id: string): Promise<boolean> {
  return (await ask(space, "conversationExists", { id })).exists === true;
}

/**
 * Keeps the text that is added to Claude's system prompt in a file of the space, and
 * returns its path. A command line can be read by every user of the machine; a file in
 * the space's home only by the space.
 */
export async function savePrompt(space: Space, name: string, text: string): Promise<string> {
  const r = await ask(space, "savePrompt", { name, text });
  if (typeof r.path !== "string") throw new FileError(502, "the workspace worker gave an unexpected answer");
  return r.path;
}

/** Writes Claude Code's settings file of a space anew (see writeSettings in worker.ts). */
export async function writeSettings(space: Space, settings: Record<string, unknown>): Promise<void> { await ask(space, "writeSettings", { settings }); }

export async function removePrompt(space: Space, name: string): Promise<void> { await ask(space, "removePrompt", { name }); }

/**
 * Removes Claude Code's record of these conversations from the space. With `ownFolder`
 * (the session's own working folder), also all Claude Code keeps about that folder.
 */
export async function removeConversations(space: Space, ids: string[], ownFolder?: string): Promise<number> {
  return Number((await ask(space, "removeConversations", { ids, cwd: ownFolder })).removed) || 0;
}

/** Removes what Claude Code keeps for sessions' own folders whose session is gone; `known` are the session ids that exist. */
export async function removeOrphanProjects(space: Space, known: string[]): Promise<number> {
  return Number((await ask(space, "removeOrphanProjects", { known })).removed) || 0;
}

/** Empties a client space for good. Never the owner's. */
export async function wipeSpace(space: Space): Promise<number> {
  if (space.id === "owner" || !space.user) throw new FileError(400, "only a client space can be emptied");
  return Number((await ask(space, "wipeSpace", {})).removed) || 0;
}
