// The workspace worker: a process that does everything the server needs done inside
// a space's workspace (files, folders, git) and in Claude Code's own folder there.
// In the Docker image it runs as the space's user, not as the server's. So a link that a
// turn plants in a working folder can lead the worker only to what Claude could reach
// anyway, never to the server's data. The server starts it and talks to it over a
// socket (workspace.ts); it treats what comes back as data from Claude's side.
import { timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join, resolve, sep } from "node:path";
import { config } from "./config.js";
import { checkAttachments, FileError, listFiles, openFile, receiveFile, removeFile } from "./files.js";
import { GitError, gitClone, gitInfo } from "./git.js";

const socketPath = process.argv[2];
if (!socketPath) throw new Error("usage: worker.js <socket path>");
// Every request has to carry this key: the socket is open to all users of the machine,
// and other spaces must not get this space's files through it.
const key = Buffer.from(process.env.CCAAS_WORKER_KEY ?? "");
delete process.env.CCAAS_WORKER_KEY;
const keyMatches = (v: unknown) => typeof v === "string" && key.length > 0 && v.length === key.length && timingSafeEqual(Buffer.from(v), key);

/** Where the system prompt texts of this space's sessions are kept (see savePrompt in workspace.ts). */
const promptFile = (name: unknown): string => {
  if (typeof name !== "string" || !/^[0-9a-f-]{36}$/.test(name)) throw new FileError(400, "bad prompt name");
  return join(homedir(), ".ccaas", "prompts", `${name}.txt`);
};

/** A folder named by the server: it has to be inside the workspace. */
function inWorkspace(v: unknown): string {
  const path = typeof v === "string" ? resolve(v) : "";
  if (path !== config.workspaceRoot && !path.startsWith(config.workspaceRoot + sep)) throw new FileError(400, "not a workspace folder");
  return path;
}

/** Makes a folder inside the workspace and checks that it really is inside, also through links. */
async function makeFolder(v: unknown): Promise<{ path: string }> {
  const path = inWorkspace(v);
  await mkdir(path, { recursive: true });
  const [root, real] = await Promise.all([realpath(config.workspaceRoot), realpath(path)]);
  if (real !== root && !real.startsWith(root + sep)) throw new FileError(400, `cwd must be inside ${config.workspaceRoot}`);
  return { path };
}

/** Claude Code keeps each conversation as <config>/projects/<cwd-slug>/<session-id>.jsonl. */
function conversationExists(id: unknown): boolean {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) return false;
  const projects = join(config.claudeConfigDir, "projects");
  if (!existsSync(projects)) return false;
  return readdirSync(projects).some((p) => existsSync(join(projects, p, `${id}.jsonl`)));
}

type Args = Record<string, any>;
const ops: Record<string, (a: Args, req: IncomingMessage, res: ServerResponse) => Promise<unknown>> = {
  list: (a) => listFiles(inWorkspace(a.root)),
  read: async (a, _req, res) => {
    const { size, stream } = await openFile(inWorkspace(a.root), a.segments);
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": size });
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  },
  write: (a, req) => receiveFile(req, inWorkspace(a.root), a.segments, a.unique === true),
  remove: async (a) => { await removeFile(inWorkspace(a.root), a.segments); return {}; },
  attachments: (a) => checkAttachments(inWorkspace(a.root), a.paths),
  gitInfo: (a) => gitInfo(inWorkspace(a.root)),
  gitClone: async (a) => ({ path: await gitClone(inWorkspace(a.root), a.url, a.branch) }),
  makeFolder: (a) => makeFolder(a.path),
  removeFolder: async (a) => {
    const path = inWorkspace(a.path);
    if (path !== config.workspaceRoot) await rm(path, { recursive: true, force: true });
    return {};
  },
  conversationExists: async (a) => ({ exists: conversationExists(a.id) }),
  savePrompt: async (a) => {
    const path = promptFile(a.name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, String(a.text ?? ""), { mode: 0o600 });
    return { path };
  },
  removePrompt: async (a) => { await rm(promptFile(a.name), { force: true }); return {}; },
};

async function readArgs(req: IncomingMessage): Promise<Args> {
  // An upload carries the file as its body, so its arguments travel in a header.
  const header = req.headers["x-args"];
  if (typeof header === "string") return JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const server = createServer({ maxHeaderSize: 256 * 1024 }, (req, res) => {
  const op = ops[(req.url ?? "").slice(1)];
  const reply = (status: number, body: unknown) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (!keyMatches(req.headers["x-key"])) return reply(403, { error: "not for you" });
  if (!op || req.method !== "POST") return reply(404, { error: "no such operation" });
  readArgs(req).then((args) => op(args, req, res)).then(
    (result) => { if (result !== undefined) reply(200, result); },
    (err) => {
      const known = err instanceof FileError || err instanceof GitError;
      if (!known) console.error("workspace worker:", err);
      reply(known ? err.status : 500, { error: known ? err.message : "internal error", code: known ? err.code : undefined });
    },
  );
});

mkdirSync(config.workspaceRoot, { recursive: true });
mkdirSync(dirname(socketPath), { recursive: true });
// The server is another user and has to reach the socket, whatever this process's umask is.
chmodSync(dirname(socketPath), 0o755);
server.listen(socketPath, () => {
  // The server is another user and has to be able to connect. Anyone who connects gets
  // only what Claude's user can do anyway.
  chmodSync(socketPath, 0o666);
  console.log("ready");
});
// The worker lives exactly as long as the server that started it, and takes its socket with it.
process.on("exit", () => { try { rmSync(dirname(socketPath), { recursive: true, force: true }); } catch { /* left behind */ } });
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));
