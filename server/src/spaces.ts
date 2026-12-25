// Spaces: who a turn runs as, and where. The owner's sessions run as Claude's user
// (CCAAS_CLAUDE_USER, "node" in the Docker image) in the owner's home and workspace.
// Each client token gets a space of its own: an operating-system user (c20001, ...), a
// home folder (Claude Code's settings and conversation history) and a workspace, all
// closed to every other user. So a turn started by one client cannot read what belongs
// to another client or to the owner. Each end user of an application (its user token)
// gets a space of its own in the same way, so end users of one application are kept
// apart from each other too.
// Without a separate user for Claude Code (a development run) there is one space for all.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export interface Space {
  /** "owner", the id of the client token it belongs to, or an end user's (endUserSpaceId). */
  id: string;
  /** The operating-system user its processes run as. Unset: the server's own user. */
  user?: string;
  home: string;
  workspaceRoot: string;
  /** A folder for temporary files of its own (clients), instead of the shared /tmp. */
  tmp?: string;
}

/** Whether Claude Code runs under users of its own (the Docker image), so that spaces are really apart. */
export const separated = () => Boolean(config.claudeUser);

export const ownerSpace = (): Space => ({ id: "owner", user: config.claudeUser, home: config.ownerHome, workspaceRoot: config.workspaceRoot });

// --- client spaces ---
// The Docker image has a user for each of these ids, named c<id>. An id is given to one
// token and never to another, also after the token is revoked: its files stay its own.
// An end user's id is given back when that end user's space has been emptied and removed
// (releaseSpace), and may then go to another end user.
const FIRST_CLIENT_UID = 20001;
const LAST_CLIENT_UID = 24999;

/**
 * The space id of one end user of an application: the application's token id and a hash
 * of the user token (the user token itself is not written into file names or lists).
 */
export const endUserSpaceId = (tokenId: string, userToken: string): string =>
  `${tokenId}/u/${createHash("sha256").update(userToken).digest("base64url").slice(0, 22)}`;
/** Whether a space id is an end user's, and of which application token. */
export const endUserOf = (spaceId: string | undefined): string | undefined => (spaceId?.includes("/u/") ? spaceId.split("/u/")[0] : undefined);

interface Allocation { next: number; users: Record<string, number>; free?: number[] }
const file = () => join(config.dataDir, "spaces.json");
let allocation: Allocation | undefined;

function load(): Allocation {
  if (!allocation) {
    let text: string | undefined;
    try { text = readFileSync(file(), "utf8"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (text === undefined) allocation = { next: FIRST_CLIENT_UID, users: {} };
    else {
      // A list that cannot be read must not be started over: users would be given out a second time.
      let parsed: Allocation | undefined;
      try { parsed = JSON.parse(text); } catch { /* reported below */ }
      if (!parsed || typeof parsed.next !== "number" || !parsed.users || typeof parsed.users !== "object") {
        throw new SpaceError(`${file()} cannot be read: it says which user each client token has. Restore it, or remove it together with the folders in ${config.spacesDir}.`);
      }
      allocation = parsed;
    }
  }
  return allocation;
}

export class SpaceError extends Error {
  constructor(message: string, public status = 500, public code = "space_unavailable") { super(message); }
}

function save(a: Allocation): void {
  writeFileSync(file() + ".tmp", JSON.stringify(a, null, 2), { mode: 0o600 });
  renameSync(file() + ".tmp", file());
}

function clientSpace(tokenId: string, create: boolean): Space | undefined {
  const a = load();
  let uid = a.users[tokenId];
  if (uid === undefined) {
    if (!create) return undefined;
    if (a.next <= LAST_CLIENT_UID) uid = a.next++;
    else if (a.free?.length) uid = a.free.shift()!;
    else throw new SpaceError("every user of this installation has been given out: delete unused end users' tasks to free some", 503, "no_free_space");
    a.users[tokenId] = uid;
    save(a);
  }
  const user = `c${uid}`;
  const base = join(config.spacesDir, user);
  return { id: tokenId, user, home: join(base, "home"), workspaceRoot: join(base, "work"), tmp: join(base, "tmp") };
}

/** The space of one end user of an application, made on first use. Without users of their own (a development run) the owner's. */
export function endUserSpace(tokenId: string, userToken: string): Space {
  if (!separated()) return ownerSpace();
  return clientSpace(endUserSpaceId(tokenId, userToken), true)!;
}

/** Whether there is a list of who has which user. Without one, folders that are there belong to nobody known. */
export const hasSpaceList = (): boolean => existsSync(file());

/** Forgets which user each end user has, so that their folders become strays (takeStraySpaces). */
export function forgetEndUsers(): void {
  const a = load();
  for (const id of Object.keys(a.users)) if (endUserOf(id)) delete a.users[id];
  save(a);
}

/**
 * The folders whose user the list gives to nobody, as after a restore, whose list is older
 * than the folders. Their users are taken out of circulation: a new user must not find what
 * somebody else left. Once a folder is empty its user is given back with returnUser.
 */
export function takeStraySpaces(): Space[] {
  if (!separated()) return [];
  const a = load();
  const known = new Set(Object.values(a.users));
  const stray = readdirSync(config.spacesDir).map((d) => Number(/^c(\d+)$/.exec(d)?.[1] ?? NaN))
    .filter((uid) => uid >= FIRST_CLIENT_UID && uid <= LAST_CLIENT_UID && !known.has(uid));
  a.free = (a.free ?? []).filter((uid) => !stray.includes(uid));
  a.next = Math.max(a.next, ...stray.map((uid) => uid + 1));
  save(a);
  return stray.map((uid) => {
    const base = join(config.spacesDir, `c${uid}`);
    return { id: `stray/${uid}`, user: `c${uid}`, home: join(base, "home"), workspaceRoot: join(base, "work"), tmp: join(base, "tmp") };
  });
}

/** Gives the user of an emptied stray space back. */
export function returnUser(space: Space): void {
  const a = load();
  (a.free ??= []).push(Number(space.user!.slice(1)));
  save(a);
}

/** The end users' spaces of an application token that have a user now. */
export function endUserSpacesOf(tokenId: string): Space[] {
  if (!separated()) return [];
  return Object.keys(load().users).filter((id) => endUserOf(id) === tokenId).map((id) => clientSpace(id, false)!);
}

/**
 * Gives an end user's operating-system user back once its space was emptied, so that it
 * can go to another end user later. Only for end users' spaces: a client token's user
 * stays its own for good.
 */
export function releaseSpace(spaceId: string): void {
  if (!endUserOf(spaceId)) return;
  const a = load();
  const uid = a.users[spaceId];
  if (uid === undefined) return;
  delete a.users[spaceId];
  (a.free ??= []).push(uid);
  save(a);
  prepared.delete(spaceId);
}

/** The space of whoever sends a request. A client token's space is made on first use. */
export function spaceOf(who: { kind: "owner" | "client"; id: string }): Space {
  if (who.kind === "owner" || !separated()) return ownerSpace();
  return clientSpace(who.id, true)!;
}

/** The space a session lives in: the one of the client that created it, or the owner's. */
export function spaceOfSession(session: { space?: string }): Space {
  if (!session.space || !separated()) return ownerSpace();
  // Never the owner's space instead: a client's session must not run as the owner's user.
  const space = clientSpace(session.space, false);
  if (!space) throw new SpaceError(`the space of ${session.space} is not known to this server`);
  return space;
}

// --- running something as a space's user ---

/**
 * The command that runs `command` as an operating-system user, with no capabilities
 * left. Without a user (a development run) it is the command itself.
 */
export function asUser(user: string | undefined, command: string, args: string[], group = user): [string, string[]] {
  if (!user) return [command, args];
  return ["setpriv", [
    "--reuid", user, "--regid", group!, "--clear-groups",
    "--inh-caps=-all", "--ambient-caps=-all", "--", command, ...args,
  ]];
}

/**
 * How to start `command` in the folder `cwd` as an operating-system user. The folder is
 * entered after the switch to that user, because the server's own user cannot enter
 * another user's folders. What the command creates is readable by its user only (all
 * users share /tmp). Without a user (a development run) it is a plain start in `cwd`.
 */
export function launch(user: string | undefined, cwd: string, command: string, args: string[]): { file: string; args: string[]; cwd?: string } {
  if (!user) return { file: command, args, cwd };
  const [file, all] = asUser(user, "sh", ["-c", 'umask 077; cd "$1" || exit 126; shift; exec "$@"', "sh", cwd, command, ...args]);
  return { file, args: all };
}

const CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/** Whether the server keeps the Claude credential to itself and adds it in the gateway (gateway.ts). */
export const gatewayOn = () => separated() && !config.cloudProvider;

/**
 * Environment for a process of a space: the server's, minus every setting of the
 * server's own (some are secrets), with the space's home in place of the server's.
 * With the gateway on, also minus the Claude credential.
 */
export function spaceEnv(space: Space): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("CCAAS_")) delete env[key];
  for (const key of CREDENTIALS) if (!env[key] || gatewayOn()) delete env[key];
  if (gatewayOn()) { delete env.ANTHROPIC_BASE_URL; delete env.ANTHROPIC_CUSTOM_HEADERS; }
  if (space.user) {
    env.USER = env.LOGNAME = space.user;
    if (env.HOME && env.HOME !== space.home && env.PATH) {
      // The image puts <home>/.local/bin (pip install --user) on the PATH.
      env.PATH = env.PATH.split(":").map((p) => (p.startsWith(env.HOME + "/") ? space.home + p.slice(env.HOME!.length) : p)).join(":");
    }
    env.HOME = space.home;
    delete env.CLAUDE_CONFIG_DIR;
    if (space.tmp) env.TMPDIR = space.tmp;
  }
  env.DISABLE_AUTOUPDATER = "1";
  return env;
}

function run(command: string, args: string[], input?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(command, args, { timeout: 30_000, maxBuffer: 1024 * 1024, env: { PATH: process.env.PATH } },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr) }));
    // A command that does not read its input may be gone before it is written.
    child.stdin?.on("error", () => { /* nothing to do */ });
    child.stdin?.end(input ?? "");
  });
}

/** Runs a short command as an operating-system user, with nothing of the server's environment. */
export const runAs = (user: string | undefined, command: string, args: string[], input?: string, group?: string) =>
  run(...asUser(user, command, args, group ?? user), input);

const prepared = new Map<string, Promise<void>>();

/**
 * Makes a client space's folders. The folder itself is created inside the spaces folder,
 * which only the server's group can write to: so it is made as the client's user with
 * the server's group, by this one fixed command. Everything in it is the client's alone.
 */
export function prepareSpace(space: Space): Promise<void> {
  if (!space.tmp || !space.user) return Promise.resolve();
  let p = prepared.get(space.id);
  if (!p) {
    const base = join(config.spacesDir, space.user);
    p = runAs(space.user, "sh", ["-c", 'umask 077 && mkdir -p "$1" && chmod 700 "$1" && mkdir -p "$1/home" "$1/work" "$1/tmp"', "sh", base], "", String(process.getgid!()))
      .then((r) => {
        if (!r.ok) { prepared.delete(space.id); throw new Error(`could not make the folders of ${space.user}: ${r.stderr.trim()}`); }
      });
    prepared.set(space.id, p);
  }
  return p;
}
