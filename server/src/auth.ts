// Login token: one shared secret for the web client and for API callers.
// Browser: POST /api/login stores it in an HttpOnly cookie. Agents: Authorization: Bearer <token>.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export function isAuthorized(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return tokenMatches(header.slice(7).trim());
  const cookies = req.headers.cookie;
  if (!cookies) return false;
  for (const part of cookies.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === COOKIE) {
      return tokenMatches(decodeURIComponent(part.slice(i + 1).trim()));
    }
  }
  return false;
}

export function loginCookie(value: string, maxAgeSec: number): string {
  const secure = config.secureCookie ? "; Secure" : "";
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
