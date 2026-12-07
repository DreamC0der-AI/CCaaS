// Two kinds of token let a request in:
// - the login token: one long-lived secret (`./ccaas token`);
// - tokens issued after an email-link login: random, valid for 30 days, stored hashed.
// Browser: the token is kept in an HttpOnly cookie. Agents: Authorization: Bearer <token>.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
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

/** The token a request carries, from the Authorization header or the cookie. */
export function requestToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === COOKIE) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}

export function isAuthorized(req: IncomingMessage): boolean {
  const candidate = requestToken(req);
  return Boolean(candidate) && (tokenMatches(candidate) || issuedTokenValid(candidate!));
}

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
