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

// Small in-memory limiter for failed logins: 10 failures per address per minute.
const failures = new Map<string, { count: number; resetAt: number }>();

export function loginAllowed(ip: string): boolean {
  const f = failures.get(ip);
  return !f || f.resetAt < Date.now() || f.count < 10;
}

export function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const f = failures.get(ip);
  if (!f || f.resetAt < now) failures.set(ip, { count: 1, resetAt: now + 60_000 });
  else f.count++;
  if (failures.size > 10_000) failures.clear();
}
