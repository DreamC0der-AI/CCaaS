// Four kinds of token let a request in:
// - the login token: one long-lived secret (`./ccaas token`). It belongs to the owner;
// - tokens issued after an email-link login: random, valid for 30 days, stored hashed. Also the owner;
// - client tokens: one per named client (a front end, a CLI, an agent), made and revoked
//   by the owner, stored hashed. The token routes refuse them. That holds as long as
//   Claude Code runs as a user of its own (the Docker image; config.claudeUser): a turn
//   then cannot read the data folder, where all of this is kept. Without that, a turn can
//   read the login token and the refusal only guards against accidents;
// - admin tokens: for looking after CCaaS from elsewhere, with little power (admin.ts).
// Browser: the token is kept in an HttpOnly cookie. Agents: Authorization: Bearer <token>.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { adminOf } from "./admin.js";
import { config } from "./config.js";

export const COOKIE = "ccaas_token";

let token = "";

export function initToken(): { token: string; source: "env" | "file" | "generated" } {
  if (config.token) {
    if (config.token.length < 16) throw new Error("CCAAS_TOKEN must be at least 16 characters");
    token = config.token;
    return { token, source: "env" };
  }
  mkdirSync(config.dataDir, { recursive: true });
  const file = join(config.dataDir, "token");
  if (existsSync(file)) {
    token = readFileSync(file, "utf8").trim();
    if (token.length >= 16) return { token, source: "file" };
  }
  token = randomBytes(32).toString("base64url");
  writeFileSync(file, token + "\n", { mode: 0o600 });
  return { token, source: "generated" };
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export function tokenMatches(candidate: unknown): boolean {
  if (typeof candidate !== "string" || !candidate || !token) return false;
  return timingSafeEqual(digest(candidate), digest(token));
}

// --- tokens issued by email-link login ---

export const ISSUED_TTL_SEC = 60 * 60 * 24 * 30;
const issuedFile = () => join(config.dataDir, "logins.json");
/** sha256 of the token → expiry time (ms). */
let issued: Record<string, number> | undefined;

function loadIssued(): Record<string, number> {
  if (!issued) {
    try { issued = JSON.parse(readFileSync(issuedFile(), "utf8")); } catch { issued = {}; }
  }
  return issued!;
}

function saveIssued(): void {
  const now = Date.now();
  for (const [hash, expires] of Object.entries(issued!)) if (expires < now) delete issued![hash];
  writeFileSync(issuedFile() + ".tmp", JSON.stringify(issued), { mode: 0o600 });
  renameSync(issuedFile() + ".tmp", issuedFile());
}

export function issueToken(): { token: string; expiresAt: string } {
  const value = randomBytes(32).toString("base64url");
  const expires = Date.now() + ISSUED_TTL_SEC * 1000;
  loadIssued()[digest(value).toString("hex")] = expires;
  saveIssued();
  return { token: value, expiresAt: new Date(expires).toISOString() };
}

function issuedTokenValid(candidate: string): boolean {
  const expires = loadIssued()[digest(candidate).toString("hex")];
  return expires !== undefined && expires > Date.now();
}

/** Ends an email-link login. The long-lived login token is not affected. */
export function revokeToken(candidate: string | undefined): void {
  if (!candidate || !(digest(candidate).toString("hex") in loadIssued())) return;
  delete issued![digest(candidate).toString("hex")];
  saveIssued();
}

// --- client tokens ---

/** Who a request comes from. `id` is "owner", or the id of a client or admin token. */
export type Identity = { kind: "owner" | "client"; id: string; name: string } | { kind: "admin"; id: string; name: string };
export const OWNER = { kind: "owner", id: "owner", name: "owner" } as const;

export interface ClientToken { id: string; name: string; createdAt: string; lastUsedAt?: string }
interface StoredClient extends ClientToken { hash: string }

const clientsFile = () => join(config.dataDir, "clients.json");
let clients: StoredClient[] | undefined;
let clientsSavedAt = 0;

function loadClients(): StoredClient[] {
  if (!clients) {
    try { clients = JSON.parse(readFileSync(clientsFile(), "utf8")); } catch { clients = []; }
    if (!Array.isArray(clients)) clients = [];
  }
  return clients!;
}

function saveClients(): void {
  writeFileSync(clientsFile() + ".tmp", JSON.stringify(clients, null, 2), { mode: 0o600 });
  renameSync(clientsFile() + ".tmp", clientsFile());
  clientsSavedAt = Date.now();
}

const publicClient = ({ id, name, createdAt, lastUsedAt }: StoredClient): ClientToken => ({ id, name, createdAt, lastUsedAt });

export const listClientTokens = (): ClientToken[] => loadClients().map(publicClient);

export const MAX_CLIENT_TOKENS = 200;

/** Makes a token for a named client. The secret is returned once and only its hash is kept. */
export function createClientToken(name: string): { token: ClientToken; secret: string } {
  const secret = `ccaas_${randomBytes(32).toString("base64url")}`;
  const entry: StoredClient = {
    id: `tok_${randomBytes(6).toString("hex")}`,
    name,
    createdAt: new Date().toISOString(),
    hash: digest(secret).toString("hex"),
  };
  loadClients().push(entry);
  saveClients();
  return { token: publicClient(entry), secret };
}

/**
 * Gives the client token of this name the secret the deployment chose (an application's
 * key from its file or environment), making the token when there is none. Only the hash
 * is kept. Returns the token's id; `changed` says whether anything was written.
 */
export function setClientTokenSecret(name: string, secret: string): { id: string; changed: boolean } {
  if (secret.length < 32) throw new Error("the key must be at least 32 characters");
  if (tokenMatches(secret)) throw new Error("the key must not be the owner's login token");
  const hash = digest(secret).toString("hex");
  const list = loadClients();
  if (list.some((c) => c.hash === hash && c.name !== name)) throw new Error("the key is already the key of another client");
  const have = list.find((c) => c.name === name);
  if (have) {
    if (have.hash === hash) return { id: have.id, changed: false };
    have.hash = hash;
    saveClients();
    return { id: have.id, changed: true };
  }
  if (list.length >= MAX_CLIENT_TOKENS) throw new Error(`no more than ${MAX_CLIENT_TOKENS} tokens`);
  const entry: StoredClient = { id: `tok_${randomBytes(6).toString("hex")}`, name, createdAt: new Date().toISOString(), hash };
  list.push(entry);
  saveClients();
  return { id: entry.id, changed: true };
}

/**
 * A new secret for a client token: the token keeps its id, and so its space (its tasks,
 * conversations and files), and the secret it had stops working at once. A token of this
 * id that is gone is made again under it. Only the hash of the new secret is kept.
 */
export function rotateClientToken(id: string, name: string): string {
  const secret = `ccaas_${randomBytes(32).toString("base64url")}`;
  const list = loadClients();
  const have = list.find((c) => c.id === id);
  if (have) have.hash = digest(secret).toString("hex");
  else list.push({ id, name, createdAt: new Date().toISOString(), hash: digest(secret).toString("hex") });
  saveClients();
  return secret;
}

export function revokeClientToken(id: string): boolean {
  const list = loadClients();
  const i = list.findIndex((c) => c.id === id);
  if (i < 0) return false;
  list.splice(i, 1);
  saveClients();
  return true;
}

function clientOf(candidate: string): StoredClient | undefined {
  const hash = digest(candidate).toString("hex");
  const client = loadClients().find((c) => c.hash === hash);
  if (client) {
    client.lastUsedAt = new Date().toISOString();
    // Written at most once a minute; the exact time of the last call is not worth a write per request.
    if (Date.now() - clientsSavedAt > 60_000) { try { saveClients(); } catch { /* next time */ } }
  }
  return client;
}

/** Whose token this is, or undefined when it is not a valid token. */
export function identifyToken(candidate: unknown): Identity | undefined {
  if (typeof candidate !== "string" || !candidate) return undefined;
  if (tokenMatches(candidate) || issuedTokenValid(candidate)) return OWNER;
  const admin = adminOf(candidate);
  if (admin) return { kind: "admin", id: admin.id, name: admin.name };
  const client = clientOf(candidate);
  return client ? { kind: "client", id: client.id, name: client.name } : undefined;
}

/**
 * A request from a page of another origin (the browser says so in `Origin`). Such a
 * request must carry its token in the Authorization header: the cookie is not taken
 * from it, so no other site can act with the login of this one.
 */
function crossOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host !== req.headers.host; } catch { return true; }
}

/** The token a request carries, from the Authorization header or the cookie. */
export function requestToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  if (crossOrigin(req)) return undefined;
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === COOKIE) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}

/** Who sent this request, or undefined when it carries no valid token. */
export const identify = (req: IncomingMessage): Identity | undefined => identifyToken(requestToken(req));

/** `https`: the request came in over HTTPS (Caddy says so), so the cookie is marked Secure. */
export function loginCookie(value: string, maxAgeSec: number, https = false): string {
  const secure = config.secureCookie || https ? "; Secure" : "";
  return `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure}`;
}

// Throttle for failed logins. A correct token is always accepted, so nobody can lock
// the owner out by guessing. Wrong guesses are counted per address (IPv6 per /64); past
// 10 a minute each wrong guess is answered slowly and with 429.
const WINDOW_MS = 60_000;
const failures = new Map<string, { count: number; resetAt: number }>();

function bucket(ip: string): string {
  const addr = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (!addr.includes(":")) return addr;
  // Expand "::" so the first four groups really are the /64 prefix.
  const [head = "", tail] = addr.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return groups.slice(0, 4).join(":");
}

/** Records a wrong guess. Returns true when this address is over its limit. */
export function recordLoginFailure(ip: string): boolean {
  const now = Date.now();
  if (failures.size > 5000) {
    for (const [key, f] of failures) if (f.resetAt < now) failures.delete(key);
    if (failures.size > 5000) failures.clear();
  }
  const key = bucket(ip);
  let f = failures.get(key);
  if (!f || f.resetAt < now) failures.set(key, (f = { count: 0, resetAt: now + WINDOW_MS }));
  f.count++;
  return f.count > 10;
}
