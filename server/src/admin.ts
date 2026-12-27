// Remote administration with little power. The owner's login token can do everything, so it
// should not leave the server. An admin token is for looking after CCaaS from elsewhere
// (./ccaas remote): it reads how the service is doing, sets an application's daily cap and
// makes a backup. It reaches nothing else: no task, session or file, no user token or
// balance, no key, and no definition of an application (who can change a prompt or a network
// rule could send what users write to a place of their own).
//
// Tokens are stored hashed in <data>/admin-tokens.json and always expire. What was asked
// with one is written to <data>/logs/admin.jsonl, also when it was refused.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export interface AdminToken { id: string; name: string; createdAt: string; expiresAt: string; lastUsedAt?: string }
interface Stored extends AdminToken { hash: string }

export const ADMIN_DAYS = 90;
export const MAX_ADMIN_DAYS = 366;
export const MAX_ADMIN_TOKENS = 20;

const file = () => join(config.dataDir, "admin-tokens.json");
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");
let tokens: Stored[] | undefined;
let savedAt = 0;

function load(): Stored[] {
  if (!tokens) {
    try { tokens = JSON.parse(readFileSync(file(), "utf8")); } catch { tokens = []; }
    if (!Array.isArray(tokens)) tokens = [];
  }
  return tokens!;
}

function save(): void {
  writeFileSync(file() + ".tmp", JSON.stringify(tokens, null, 2), { mode: 0o600 });
  renameSync(file() + ".tmp", file());
  savedAt = Date.now();
}

const shown = ({ hash: _hash, ...rest }: Stored): AdminToken => rest;
export const listAdminTokens = (): AdminToken[] => load().map(shown);

/** Makes an admin token. The secret is returned once and only its hash is kept. */
export function createAdminToken(name: string, days: number): { token: AdminToken; secret: string } {
  const secret = `ccaas_admin_${randomBytes(32).toString("base64url")}`;
  const now = Date.now();
  const entry: Stored = {
    id: `adm_${randomBytes(6).toString("hex")}`, name,
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + days * 86_400_000).toISOString(), hash: hashOf(secret),
  };
  load().push(entry);
  save();
  return { token: shown(entry), secret };
}

export function revokeAdminToken(id: string): boolean {
  const i = load().findIndex((t) => t.id === id);
  if (i < 0) return false;
  tokens!.splice(i, 1);
  save();
  return true;
}

/** The admin token this secret is, when it is one that has not expired. */
export function adminOf(secret: string): AdminToken | undefined {
  const hash = hashOf(secret);
  const token = load().find((t) => t.hash === hash);
  if (!token || Date.parse(token.expiresAt) <= Date.now()) return undefined;
  token.lastUsedAt = new Date().toISOString();
  if (Date.now() - savedAt > 60_000) { try { save(); } catch { /* next time */ } }
  return shown(token);
}

// ---------- what was done ----------

export interface AdminEntry { ts: string; by: string; name: string; action: string; status: number; from?: string; detail?: unknown }
const logFile = () => join(config.dataDir, "logs", "admin.jsonl");
const LOG_BYTES = 5 * 1024 * 1024;

export function recordAdmin(entry: Omit<AdminEntry, "ts">): void {
  try {
    mkdirSync(join(config.dataDir, "logs"), { recursive: true, mode: 0o700 });
    if (existsSync(logFile()) && statSync(logFile()).size > LOG_BYTES) renameSync(logFile(), `${logFile()}.1`);
    appendFileSync(logFile(), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
  } catch (err) { console.error("the admin log cannot be written:", (err as Error).message); }
}

/** The newest entries, newest first. */
export function readAdminLog(limit: number): AdminEntry[] {
  const out: AdminEntry[] = [];
  for (const f of [logFile(), `${logFile()}.1`]) {
    let lines: string[];
    try { lines = readFileSync(f, "utf8").split("\n"); } catch { continue; }
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      if (lines[i]) try { out.push(JSON.parse(lines[i]!)); } catch { /* a line cut short */ }
    }
  }
  return out;
}
