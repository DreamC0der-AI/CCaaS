// Backups of the data folder: credit balances and their ledger, the record of runs, the
// applications, the tokens, and the owner's own sessions. One archive per backup,
// <backups>/ccaas-<auto|manual>-<time>.tar.gz, made while the server runs: the database
// goes in as a consistent copy (snapshotDb), the other files as they are.
//
// Not in a backup: the tasks of applications (what their users sent and got back belongs to
// the application, which keeps its own copy), the server's log, the working folders and Claude Code's own record of
// conversations (/spaces, /workspace, /home/node), and the Claude Code login.
//
// Automatic: once a day at CCAAS_BACKUP_HOUR, and at start when the newest is more than a
// day and a half old. The newest CCAAS_BACKUP_KEEP automatic ones are kept, and as many made
// by hand, those for MANUAL_DAYS days at most. Restoring: ./ccaas restore <name>, with the server stopped (see docs/DEPLOY.md).
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { config } from "./config.js";
import { snapshotDb } from "./db.js";
import { isTask } from "./privacy.js";
import { listSessions } from "./store.js";

/** How long a backup made by hand is kept. */
export const MANUAL_DAYS = 30;

export interface Backup { name: string; kind: "auto" | "manual"; createdAt: string; bytes: number }

export class BackupError extends Error {
  constructor(message: string, public status = 500, public code = "backup_failed") { super(message); }
}

const NAME = /^ccaas-(auto|manual)-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.tar\.gz$/;

/** The backups there are, newest first. */
export function listBackups(): Backup[] {
  let names: string[];
  try { names = readdirSync(config.backupDir); } catch { return []; }
  const list: Backup[] = [];
  for (const name of names) {
    const m = NAME.exec(name);
    if (!m) continue;
    let bytes = 0;
    try { bytes = statSync(join(config.backupDir, name)).size; } catch { continue; }
    list.push({ name, kind: m[1] as Backup["kind"], createdAt: `${m[2]}T${m[3]}:${m[4]}:${m[5]}Z`, bytes });
  }
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
}

function run(file: string, args: string[], okCodes = [0]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 30 * 60_000, maxBuffer: 1024 * 1024 }, (err, _out, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      if (!err || (typeof code === "number" && okCodes.includes(code))) resolve();
      else reject(new BackupError(`${file} failed: ${String(stderr).trim().slice(-300) || (err as Error).message}`));
    });
  });
}

let busy: Promise<Backup> | undefined;

/** Makes a backup now. Only one is made at a time; a second ask meanwhile gets the same one. */
export function makeBackup(kind: Backup["kind"]): Promise<Backup> {
  busy ??= make(kind).finally(() => { busy = undefined; });
  return busy;
}

async function make(kind: Backup["kind"]): Promise<Backup> {
  const dir = config.backupDir;
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (err) {
    throw new BackupError(`the backup folder ${dir} cannot be made: ${(err as Error).message}`);
  }
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, "Z").replace(/:/g, "-");
  const name = `ccaas-${kind}-${stamp}.tar.gz`;
  const work = join(dir, `.making-${stamp}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { mode: 0o700 });
  try {
    snapshotDb(join(work, "ccaas.db"));
    const tar = join(work, "backup.tar");
    // Everything in the data folder but the live database files, the log and the sessions, then
    // the sessions that are no application's, then the copy of the database. Sessions are named
    // one by one, so that a task that starts meanwhile cannot slip in.
    const skip = ["./ccaas.db", "./ccaas.db-wal", "./ccaas.db-shm", "./logs", "./sessions"];
    const inside = relative(config.dataDir, dir);
    if (inside && !inside.startsWith("..")) skip.push(`./${inside}`);
    // 1 from GNU tar: a file changed while it was read (an event log being written). The copy is still good.
    await run("tar", ["-cf", tar, ...skip.map((s) => `--exclude=${s}`), "-C", config.dataDir, "."], [0, 1]);
    for (const s of listSessions().filter((x) => !isTask(x))) {
      const folder = `./sessions/${s.id}`;
      try { await run("tar", ["-rf", tar, "-C", config.dataDir, folder], [0, 1]); }
      catch (err) { if (existsSync(join(config.dataDir, folder))) throw err; } // deleted meanwhile
    }
    await run("tar", ["-rf", tar, "-C", work, "./ccaas.db"]);
    await run("gzip", ["-6", tar]);
    chmodSync(`${tar}.gz`, 0o600);
    renameSync(`${tar}.gz`, join(dir, name));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  prune();
  const made = listBackups().find((b) => b.name === name);
  if (!made) throw new BackupError(`the backup ${name} was made but cannot be found in ${dir}`);
  console.log(`backup: made ${name} (${(made.bytes / 1024 / 1024).toFixed(1)} MB) in ${dir}`);
  return made;
}

/** Keeps the newest CCAAS_BACKUP_KEEP of each kind (at least one of those made by hand), and none made by hand for longer than MANUAL_DAYS. */
function prune(): void {
  const keep = { auto: config.backupKeep, manual: Math.max(1, config.backupKeep) };
  const seen = { auto: 0, manual: 0 };
  const oldest = Date.now() - MANUAL_DAYS * 86_400_000;
  for (const b of listBackups()) {
    const tooOld = b.kind === "manual" && Date.parse(b.createdAt) < oldest;
    if (++seen[b.kind] <= keep[b.kind] && !tooOld) continue;
    try { rmSync(join(config.backupDir, b.name), { force: true }); console.log(`backup: removed ${b.name}, ${tooOld ? `older than ${MANUAL_DAYS} days` : `older than the newest ${keep[b.kind]}`}`); }
    catch (err) { console.error(`backup: could not remove ${b.name}:`, (err as Error).message); }
  }
}

/** The automatic backups, and the age of those made by hand: checked every hour, and once soon after start. */
export function startBackups(): void {
  const tick = () => {
    prune();
    if (!config.backupKeep) return;
    const newest = listBackups().find((b) => b.kind === "auto");
    const age = newest ? Date.now() - Date.parse(newest.createdAt) : Infinity;
    const now = new Date();
    const due = age > 36 * 3600_000 || (now.getHours() === config.backupHour && age > 2 * 3600_000);
    if (due) makeBackup("auto").catch((err) => console.error("backup failed:", (err as Error).message));
  };
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 3600_000).unref();
}
