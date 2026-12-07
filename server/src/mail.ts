// Email-link login. The owner asks for a link, it is mailed to the one address in
// CCAAS_LOGIN_EMAIL, and opening it (or posting its code) logs in. Without
// CCAAS_SMTP_URL nothing is sent: the mail is written to <data>/outbox instead, which
// is enough for trying it on one machine (`./ccaas mail` prints the newest one).
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import nodemailer from "nodemailer";
import { config } from "./config.js";

const CODE_TTL_MS = 15 * 60_000;
const MAX_REQUESTS = 5; // per CODE_TTL_MS, for everybody together

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
/** Hash of each code that can still be used → when it expires. Kept in memory only. */
const codes = new Map<string, number>();
let requests: number[] = [];

export const emailLoginEnabled = () => Boolean(config.loginEmail);

async function send(to: string, subject: string, text: string): Promise<void> {
  if (config.smtpUrl) {
    await nodemailer.createTransport(config.smtpUrl).sendMail({ from: config.mailFrom, to, subject, text });
    return;
  }
  const dir = join(config.dataDir, "outbox");
  mkdirSync(dir, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
  writeFileSync(join(dir, name), `From: ${config.mailFrom}\nTo: ${to}\nSubject: ${subject}\n\n${text}\n`, { mode: 0o600 });
  console.log(`Login mail written to ${dir}/${name} (no CCAAS_SMTP_URL is set)`);
}

/** Mails a login link if `email` is the owner's address. Says nothing about whether it was. */
export async function requestLoginLink(email: string): Promise<void> {
  const now = Date.now();
  for (const [hash, expires] of codes) if (expires < now) codes.delete(hash);
  requests = requests.filter((t) => t > now - CODE_TTL_MS);
  if (!config.loginEmail || email.trim().toLowerCase() !== config.loginEmail.toLowerCase()) return;
  if (requests.length >= MAX_REQUESTS) return;
  requests.push(now);
  const code = randomBytes(24).toString("base64url");
  codes.set(digest(code), now + CODE_TTL_MS);
  const link = `${config.publicUrl}/#login=${code}`;
  await send(config.loginEmail, "Your CCaaS login link", [
    "Open this link to log in to CCaaS:",
    "",
    link,
    "",
    "It works once and expires in 15 minutes.",
    `A program can log in with the same code: POST ${config.publicUrl}/api/login/code {"code":"${code}"}`,
    "If you did not ask for this, ignore it.",
  ].join("\n"));
}

/** True if the code is valid. A code works once. */
export function redeemLoginCode(code: unknown): boolean {
  if (typeof code !== "string" || !code) return false;
  const expires = codes.get(digest(code));
  if (!expires) return false;
  codes.delete(digest(code));
  return expires >= Date.now();
}
