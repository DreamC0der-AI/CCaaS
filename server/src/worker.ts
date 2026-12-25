// The workspace worker: a process that does everything the server needs done inside
// a space's workspace (files, folders, git) and in Claude Code's own folder there.
// In the Docker image it runs as the space's user, not as the server's. So a link that a
// turn plants in a working folder can lead the worker only to what Claude could reach
// anyway, never to the server's data. The server starts it and talks to it over a
// socket (workspace.ts); it treats what comes back as data from Claude's side.
import { randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, join, resolve, sep } from "node:path";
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

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Claude Code names the folder of a working folder's conversations after its path, every other character a "-". */
const projectName = (cwd: string) => resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
const entries = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

/**
 * Removes Claude Code's own record of conversations: the conversation (projects/<folder>/<id>.jsonl),
 * its sub-agents (projects/<folder>/<id>/), the file history and session environment of each,
 * and with `cwd` (a session's own working folder) everything Claude Code keeps for that folder.
 */
async function removeConversations(a: Args): Promise<{ removed: number }> {
  const ids = (Array.isArray(a.ids) ? a.ids : []).filter((id: unknown): id is string => typeof id === "string" && SESSION_ID.test(id));
  const base = config.claudeConfigDir;
  const projects = join(base, "projects");
  const gone: string[] = [];
  for (const folder of entries(projects)) {
    for (const id of ids) gone.push(join(projects, folder, `${id}.jsonl`), join(projects, folder, id));
  }
  for (const id of ids) {
    gone.push(join(base, "file-history", id), join(base, "session-env", id));
    for (const f of entries(join(base, "todos"))) if (f.startsWith(id)) gone.push(join(base, "todos", f));
  }
  if (a.cwd !== undefined) gone.push(join(projects, projectName(inWorkspace(a.cwd))));
  let removed = 0;
  for (const path of gone) {
    if (!existsSync(path)) continue;
    await rm(path, { recursive: true, force: true });
    removed++;
  }
  return { removed };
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
  // The settings an end user's run starts with are CCaaS's alone: Claude Code's settings
  // file of the space is written anew before each run, so nothing a run wrote there (a
  // hook, a permission, an MCP server) is still in force at the next one.
  writeSettings: async (a) => {
    if (typeof a.settings !== "object" || a.settings === null || Array.isArray(a.settings)) throw new FileError(400, "settings must be an object");
    const dir = config.claudeConfigDir;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "settings.json");
    // A link planted in its place must not be followed: it is replaced, not written through.
    // Written beside it under a name of its own and moved into place, because several runs
    // of one space may start at the same moment (an application that sends requests side by
    // side for one user): each replaces the file whole, and none finds it half written or
    // meets another's file where it wanted to create its own.
    const mine = join(dir, `.settings.${randomUUID()}.tmp`);
    await writeFile(mine, JSON.stringify(a.settings, null, 2), { mode: 0o600, flag: "wx" });
    try {
      await rename(mine, file);
    } catch {
      // A folder planted in its place: remove it, then move.
      await rm(file, { force: true, recursive: true });
      await rename(mine, file).catch(async (err) => { await rm(mine, { force: true }); throw err; });
    }
    for (const other of ["settings.local.json"]) await rm(join(dir, other), { force: true, recursive: true });
    return { path: file };
  },
  removeConversations: (a) => removeConversations(a),
  // The folders Claude Code keeps for sessions' own working folders (<workspace>/<session id>)
  // whose session the server no longer has: left from before deleting removed them.
  removeOrphanProjects: async (a) => {
    const known = new Set((Array.isArray(a.known) ? a.known : []).filter((x: unknown) => typeof x === "string"));
    const projects = join(config.claudeConfigDir, "projects");
    const prefix = projectName(config.workspaceRoot) + "-";
    let removed = 0;
    for (const folder of entries(projects)) {
      if (!folder.startsWith(prefix)) continue;
      const rest = folder.slice(prefix.length);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(rest) || known.has(rest)) continue;
      await rm(join(projects, folder), { recursive: true, force: true });
      removed++;
    }
    return { removed };
  },
  // Empties a client space for good: its home (Claude Code's settings and conversations),
  // its workspace and its temporary folder. Only for the space of a deleted application.
  wipeSpace: async () => {
    // A client space is <spaces>/c<uid>/{home,work,tmp}: anything else is not one, and is left alone.
    const dirs = [homedir(), config.workspaceRoot, process.env.TMPDIR ?? ""].map((d) => (d ? resolve(d) : ""));
    const base = dirname(dirs[0]!);
    if (dirs.some((d) => !d || dirname(d) !== base) || base === "/" || !/^c\d+$/.test(basename(base))) throw new FileError(400, "this is not a client space");
    let removed = 0;
    // Its user may go to somebody else next, so what cannot be listed or removed is an error, not an empty folder.
    const own = new Set(dirs.map((d) => basename(d)));
    // Anything beside the three folders, and a link in the place of one.
    const strange = () => readdirSync(base).filter((f) => !own.has(f) || !lstatSync(join(base, f), { throwIfNoEntry: false })?.isDirectory());
    for (const f of strange()) { await rm(join(base, f), { recursive: true, force: true }); removed++; }
    // Such as a name that is not UTF-8, which cannot be removed by the name read here.
    if (strange().length) throw new FileError(500, "the space could not be emptied");
    for (const dir of dirs) {
      let names: string[];
      try { chmodSync(dir, 0o700); names = readdirSync(dir); }
      catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; throw err; }
      for (const f of names) { await rm(join(dir, f), { recursive: true, force: true }); removed++; }
      if (readdirSync(dir).length) throw new FileError(500, "the space could not be emptied");
    }
    return { removed };
  },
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
