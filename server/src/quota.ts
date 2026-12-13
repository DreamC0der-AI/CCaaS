// The quota manager: how much credit each end user of each application has left.
// Credit is counted per request, never per token. A request's price is set aside when
// the request is accepted, spent when it finishes well, and given back otherwise.
// See docs/DESIGN.md.
//
// A user token is the id an application gives one of its own end users. The balance of
// a pair (application, user token) is kept in <data>/quotas.json; everything that
// changes or tries a balance is one line in <data>/credits.jsonl.
//
// What is set aside lives in memory only. When the server stops, running requests stop
// with it, and what was set aside for them is simply not spent.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export class QuotaError extends Error {
  constructor(public status: number, message: string, public code: string, public details?: Record<string, unknown>) { super(message); }
}

export interface Quota { application: string; userToken: string; balance: number; reserved: number; available: number }

type Row = [application: string, userToken: string, balance: number];
const file = () => join(config.dataDir, "quotas.json");
const ledgerFile = () => join(config.dataDir, "credits.jsonl");
const MAX_BALANCE = 1_000_000_000;

// Maps, not plain objects: a user token is the caller's own text and may be any name.
let balances: Map<string, Map<string, number>> | undefined;
const reserved = new Map<string, number>();
const pair = (application: string, userToken: string) => `${application}\n${userToken}`;

function load(): Map<string, Map<string, number>> {
  if (!balances) {
    let text: string | undefined;
    try { text = readFileSync(file(), "utf8"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const loaded = new Map<string, Map<string, number>>();
    if (text !== undefined) {
      // Balances that cannot be read must not count as zero and be written over.
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { /* reported below */ }
      if (!Array.isArray(parsed)) throw new QuotaError(500, `${file()} cannot be read: it holds the credit balances. Restore it, or rebuild it from credits.jsonl.`, "quota_unavailable");
      for (const [application, userToken, balance] of parsed as Row[]) {
        if (typeof application !== "string" || typeof userToken !== "string" || !Number.isSafeInteger(balance)) continue;
        if (!loaded.has(application)) loaded.set(application, new Map());
        loaded.get(application)!.set(userToken, balance);
      }
    }
    balances = loaded;
  }
  return balances;
}

function save(): void {
  const rows: Row[] = [];
  for (const [application, users] of load()) for (const [userToken, balance] of users) rows.push([application, userToken, balance]);
  writeFileSync(file() + ".tmp", JSON.stringify(rows), { mode: 0o600 });
  renameSync(file() + ".tmp", file());
}

export interface LedgerEntry {
  ts: string;
  /** topup: the owner changed the balance. spent: a request finished well. returned: it did not, nothing was charged. refused: there was too little credit. */
  kind: "topup" | "spent" | "returned" | "refused";
  application: string;
  userToken: string;
  /** How the balance changed: above 0 for a top-up, below for spending, 0 otherwise. */
  credits: number;
  /** The balance after this line. */
  balance: number;
  /** Where a top-up came from. "manual" for now; a payment later. */
  source?: string;
  note?: string;
  request?: string;
  trackId?: string;
  /** The price of the request, for lines that did not change the balance. */
  price?: number;
  /** How the request ended, on a returned line. */
  outcome?: string;
}

function record(entry: Omit<LedgerEntry, "ts">): void {
  try { appendFileSync(ledgerFile(), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 }); }
  catch (err) { console.error("could not write the credit ledger:", err); }
}

const balanceOf = (application: string, userToken: string) => load().get(application)?.get(userToken) ?? 0;

function describe(application: string, userToken: string): Quota {
  const balance = balanceOf(application, userToken);
  const held = reserved.get(pair(application, userToken)) ?? 0;
  return { application, userToken, balance, reserved: held, available: balance - held };
}

export const quotaOf = describe;

/** The pairs that have a balance, of one application or of all. */
export function listQuotas(application?: string, userToken?: string): Quota[] {
  const out: Quota[] = [];
  for (const [app, users] of load()) {
    if (application !== undefined && app !== application) continue;
    for (const user of users.keys()) if (userToken === undefined || user === userToken) out.push(describe(app, user));
  }
  return out;
}

/**
 * Adds credit to a balance, or with a number below 0 takes some back. A balance does
 * not go below zero, nor below what is set aside for running requests.
 */
export function topUp(application: string, userToken: string, credits: number, source: string, note?: string): Quota {
  if (!Number.isSafeInteger(credits) || credits === 0) throw new QuotaError(400, "credits must be a whole number, not 0", "invalid_quota");
  const now = describe(application, userToken);
  const next = now.balance + credits;
  if (next > MAX_BALANCE) throw new QuotaError(400, `a balance cannot be more than ${MAX_BALANCE}`, "invalid_quota");
  if (next < now.reserved) throw new QuotaError(409, `only ${now.available} credits can be taken back: the balance is ${now.balance}${now.reserved ? `, and ${now.reserved} are set aside for running requests` : ""}`, "not_enough_credit", { ...now });
  const all = load();
  if (!all.has(application)) all.set(application, new Map());
  all.get(application)!.set(userToken, next);
  save();
  record({ kind: "topup", application, userToken, credits, balance: next, source, note });
  return describe(application, userToken);
}

/** A request's credit, set aside. Settle it once: `spend` when the request finished well, `giveBack` otherwise. */
export interface Hold { price: number; spend(): Quota; giveBack(outcome: string): Quota; settled(): { charged: number } | undefined }

/**
 * Sets a request's price aside, or refuses with 402 when the user has too little
 * left. Checking and setting aside happen in one step, so requests arriving together
 * cannot spend more than is there.
 */
export function setAside(application: string, userToken: string, price: number, about: { request: string; trackId: string }): Hold {
  const key = pair(application, userToken);
  const now = describe(application, userToken);
  if (price > now.available) {
    record({ kind: "refused", application, userToken, credits: 0, balance: now.balance, price, ...about });
    throw new QuotaError(402, `not enough credit: ${about.request} costs ${price}, and this user has ${now.available} left${now.reserved ? ` (${now.reserved} more are set aside for requests that are running)` : ""}`, "quota_exceeded", { price, ...now });
  }
  if (price > 0) reserved.set(key, now.reserved + price);
  let done: { charged: number } | undefined;
  const release = () => {
    const left = (reserved.get(key) ?? 0) - price;
    if (left > 0) reserved.set(key, left); else reserved.delete(key);
  };
  return {
    price,
    settled: () => done,
    spend() {
      if (!done) {
        done = { charged: price };
        release();
        if (price > 0) {
          const next = balanceOf(application, userToken) - price;
          load().get(application)!.set(userToken, next);
          save();
        }
        record({ kind: "spent", application, userToken, credits: -price, balance: balanceOf(application, userToken), ...about });
      }
      return describe(application, userToken);
    },
    giveBack(outcome: string) {
      if (!done) {
        done = { charged: 0 };
        release();
        record({ kind: "returned", application, userToken, credits: 0, balance: balanceOf(application, userToken), price, outcome, ...about });
      }
      return describe(application, userToken);
    },
  };
}

/** The newest ledger lines first, of one application or user token or of all. */
export function readLedger(filter: { application?: string; userToken?: string }, limit: number): LedgerEntry[] {
  if (!existsSync(ledgerFile())) return [];
  const out: LedgerEntry[] = [];
  const lines = readFileSync(ledgerFile(), "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    if (!lines[i]) continue;
    let entry: LedgerEntry;
    try { entry = JSON.parse(lines[i]!); } catch { continue; }
    if (filter.application !== undefined && entry.application !== filter.application) continue;
    if (filter.userToken !== undefined && entry.userToken !== filter.userToken) continue;
    out.push(entry);
  }
  return out;
}
