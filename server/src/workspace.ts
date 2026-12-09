// The server's side of the workspace worker (worker.ts). The server never opens a
// path in the workspace itself: it asks the worker, which runs as Claude's user.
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
import { type FileEntry, FileError, fileHeaders, type SendMode } from "./files.js";
import { GitError, type GitInfo } from "./git.js";

/**
 * The command that runs `command` as Claude's user (CCAAS_CLAUDE_USER), with no
 * capabilities left. Without that setting (a development run) it is the command itself.
 */
export function asClaude(command: string, args: string[]): [string, string[]] {
  if (!config.claudeUser) return [command, args];
  return ["setpriv", [
    "--reuid", config.claudeUser, "--regid", config.claudeUser, "--clear-groups",
    "--inh-caps=-all", "--ambient-caps=-all", "--", command, ...args,
  ]];
}

/** Environment for Claude Code and the worker: ours, minus every setting of our own (some are secrets). */
export function claudeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("CCAAS_")) delete env[key];
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    if (!env[key]) delete env[key];
  }
  if (config.claudeUser) env.USER = env.LOGNAME = config.claudeUser;
  env.DISABLE_AUTOUPDATER = "1";
  return env;
}

// --- the worker process ---

let worker: { child: ChildProcess; socket: string; ready: Promise<void> } | undefined;
let stopping = false;

function start(): NonNullable<typeof worker> {
  const socket = join(tmpdir(), `ccaas-worker-${randomBytes(6).toString("hex")}`, "sock");
  const script = join(dirname(fileURLToPath(import.meta.url)), "worker.js");
  const [command, args] = asClaude(process.execPath, [script, socket]);
  // The worker reads the same settings as the server, but only the two folders, not the secrets.
  const env = { ...claudeEnv(), CCAAS_WORKSPACE_DIR: config.workspaceRoot, CCAAS_MAX_UPLOAD_MB: String(config.maxUploadMb), CCAAS_DATA_DIR: "/nonexistent" };
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] });
  const ready = new Promise<void>((ok, fail) => {
    createInterface({ input: child.stdout! }).on("line", (line) => { if (line === "ready") ok(); else console.log(line); });
    child.on("error", fail);
    child.on("exit", (code) => fail(new Error(`the workspace worker stopped (exit ${code})`)));
  });
  ready.catch(() => { /* reported by whoever waits */ });
  child.on("exit", () => {
    if (worker?.child !== child) return;
    worker = undefined;
    if (!stopping) console.error("the workspace worker stopped; it is started again on the next request");
  });
  return (worker = { child, socket, ready });
}

export async function startWorker(): Promise<void> { await (worker ?? start()).ready; }
export function stopWorker(): void { stopping = true; worker?.child.kill(); }

/** One request to the worker. With `body`, that stream is sent as the request body. */
async function call(op: string, args: unknown, body?: IncomingMessage): Promise<IncomingMessage> {
  const w = worker ?? start();
  await w.ready.catch(() => { throw new FileError(503, "the workspace worker is not running", "worker_unavailable"); });
  const res = await new Promise<IncomingMessage>((ok, fail) => {
    const headers: Record<string, string> = {};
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

const ask = async (op: string, args: unknown) => readJson(await call(op, args));

// --- what the server asks for ---

const entry = (f: any): FileEntry => ({ path: String(f?.path), size: Number(f?.size) || 0, mtime: String(f?.mtime) });

export async function listFiles(root: string): Promise<{ files: FileEntry[]; truncated: boolean }> {
  const r = await ask("list", { root });
  return { files: Array.isArray(r.files) ? r.files.map(entry) : [], truncated: r.truncated === true };
}

/** Sends a file of the folder as the response. The headers are decided here, from the name that was asked for. */
export async function sendFile(res: ServerResponse, root: string, segments: string[], mode: SendMode): Promise<void> {
  const from = await call("read", { root, segments });
  res.writeHead(200, fileHeaders(segments[segments.length - 1] ?? "file", Number(from.headers["content-length"]) || 0, mode));
  from.on("error", () => res.destroy());
  res.on("close", () => from.destroy());
  from.pipe(res);
}

export async function receiveFile(req: IncomingMessage, root: string, segments: string[], unique: boolean): Promise<FileEntry> {
  return entry(await readJson(await call("write", { root, segments, unique }, req)));
}

export async function removeFile(root: string, segments: string[]): Promise<void> { await ask("remove", { root, segments }); }

export async function checkAttachments(root: string, paths: unknown): Promise<FileEntry[]> {
  if (paths === undefined || paths === null) return [];
  const list: unknown = await ask("attachments", { root, paths });
  return Array.isArray(list) ? list.map(entry) : [];
}

export async function gitInfo(root: string): Promise<GitInfo> {
  const r = await ask("gitInfo", { root });
  const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 1000) : undefined);
  return { repo: r.repo === true, branch: text(r.branch), remote: text(r.remote), changed: typeof r.changed === "number" ? r.changed : undefined };
}

/** Clones `url` into a new folder inside `root` and returns that folder's path. */
export async function gitClone(root: string, url: string, branch?: string): Promise<string> {
  const r = await ask("gitClone", { root, url, branch });
  const path = typeof r.path === "string" ? resolve(r.path) : "";
  if (!path.startsWith(root + sep)) throw new GitError(502, "git clone reported an unexpected folder");
  return path;
}

/** Makes a folder inside the workspace (and its parents). Fails when a link leads it outside. */
export async function makeFolder(path: string): Promise<void> { await ask("makeFolder", { path }); }

export async function removeFolder(path: string): Promise<void> { await ask("removeFolder", { path }); }

/** Whether Claude Code has a stored conversation of this id (it can then be resumed). */
export async function conversationExists(id: string): Promise<boolean> {
  return (await ask("conversationExists", { id })).exists === true;
}
