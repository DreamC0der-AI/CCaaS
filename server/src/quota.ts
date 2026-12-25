// The quota manager: how much credit each end user of each application has left.
// Credit is counted per request, never per token. A request's price is set aside when
// the request is accepted, spent when it finishes well, and given back otherwise.
// See docs/DESIGN.md.
//
// A user token is the id an application gives one of its own end users. The balance of
// a pair (application, user token) and the ledger of everything that changed or tried
// it are in the database (db.ts); a balance and its ledger line are written together.
//
// What is set aside lives in memory only. When the server stops, running requests stop
// with it, and what was set aside for them is simply not spent.
import { balanceOf, type BalanceOrder, changeBalance, DuplicatePayment, listBalances, type LedgerEntry, pageOfBalances, readLedger as readLedgerRows, runsOfTracks, type StoredRun } from "./db.js";

export type { LedgerEntry } from "./db.js";

export class QuotaError extends Error {
  constructor(public status: number, message: string, public code: string, public details?: Record<string, unknown>) { super(message); }
}

export interface Quota { application: string; userToken: string; balance: number; reserved: number; available: number }

const MAX_BALANCE = 1_000_000_000;

const reserved = new Map<string, number>();
const pair = (application: string, userToken: string) => `${application}\n${userToken}`;

/** A ledger line that changes no balance. Losing one must not fail the request it is about. */
function note(entry: Omit<LedgerEntry, "ts" | "balance" | "credits">): void {
  try { changeBalance({ ...entry, credits: 0 }); } catch (err) { console.error("could not write the credit ledger:", err); }
}

function describe(application: string, userToken: string): Quota {
  const balance = balanceOf(application, userToken);
  const held = reserved.get(pair(application, userToken)) ?? 0;
  return { application, userToken, balance, reserved: held, available: balance - held };
}

export const quotaOf = describe;

/** One page of balances with what is set aside, and the count and sums of the whole list. */
export function pageOfQuotas(filter: { application?: string; applications?: string[]; search?: string }, order: BalanceOrder, limit: number, offset: number) {
  const { rows, total, sum, byApplication } = pageOfBalances(filter, order, limit, offset);
  let held = 0;
  const heldBy = new Map<string, number>();
  for (const [key, n] of reserved) {
    const cut = key.indexOf("\n");
    const application = key.slice(0, cut), userToken = key.slice(cut + 1);
    if (filter.application !== undefined && application !== filter.application) continue;
    if (filter.applications !== undefined && !filter.applications.includes(application)) continue;
    if (filter.search && !userToken.toLowerCase().includes(filter.search.toLowerCase())) continue;
    held += n;
    heldBy.set(application, (heldBy.get(application) ?? 0) + n);
  }
  return {
    quotas: rows.map((r) => ({ ...describe(r.application, r.userToken), updatedAt: r.updatedAt })),
    total, totals: { balance: sum, reserved: held, available: sum - held },
    byApplication: byApplication.map((b) => ({ ...b, reserved: heldBy.get(b.application) ?? 0, available: b.balance - (heldBy.get(b.application) ?? 0) })),
  };
}

/** The pairs that have a balance, of one application or of all. */
export function listQuotas(application?: string, userToken?: string): Quota[] {
  return listBalances(application, userToken).map((b) => describe(b.application, b.userToken));
}

/**
 * Adds credit to a balance, or with a number below 0 takes some back. A balance does
 * not go below zero, nor below what is set aside for running requests.
 */
export function topUp(application: string, userToken: string, credits: number, source: string, note?: string, paymentId?: string): Quota {
  if (!Number.isSafeInteger(credits) || credits === 0) throw new QuotaError(400, "credits must be a whole number, not 0", "invalid_quota");
  const held = reserved.get(pair(application, userToken)) ?? 0;
  // Checked against the balance as it is inside the transaction that changes it.
  changeBalance({ kind: "topup", application, userToken, credits, source, note, paymentId }, (balance) => {
    const next = balance + credits;
    if (next > MAX_BALANCE) throw new QuotaError(400, `a balance cannot be more than ${MAX_BALANCE}`, "invalid_quota");
    if (next < held) throw new QuotaError(409, `only ${balance - held} credits can be taken back: the balance is ${balance}${held ? `, and ${held} are set aside for running requests` : ""}`, "not_enough_credit", { application, userToken, balance, reserved: held, available: balance - held });
  });
  return describe(application, userToken);
}

/**
 * A top-up for a payment the application took. A payment counts once: sent again for
 * the same user and credits (a retry after a lost answer) it changes nothing and says
 * so; sent again for anything else it is refused.
 */
export function topUpForPayment(application: string, userToken: string, credits: number, paymentId: string, source: string, note?: string): { quota: Quota; duplicate: boolean } {
  try { return { quota: topUp(application, userToken, credits, source, note, paymentId), duplicate: false }; }
  catch (err) {
    if (!(err instanceof DuplicatePayment)) throw err;
    if (err.entry.userToken === userToken && err.entry.credits === credits) return { quota: describe(application, userToken), duplicate: true };
    throw new QuotaError(409, `the payment ${JSON.stringify(paymentId)} was counted before, for another user or another number of credits`, "payment_id_used");
  }
}

/**
 * A request's credit, set aside. Settle it once: `spend` when the request is charged (it
 * finished, or ran into a limit), `giveBack` otherwise. `outcome` goes on the ledger line.
 */
export interface Hold { price: number; spend(outcome?: string): Quota; giveBack(outcome: string): Quota; settled(): { charged: number } | undefined }

/**
 * Sets a request's price aside, or refuses with 402 when the user has too little
 * left. Checking and setting aside happen in one step, so requests arriving together
 * cannot spend more than is there.
 */
export function setAside(application: string, userToken: string, price: number, about: { request: string; trackId: string }): Hold {
  const key = pair(application, userToken);
  const now = describe(application, userToken);
  if (price > now.available) {
    note({ kind: "refused", application, userToken, price, ...about });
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
    spend(outcome?: string) {
      if (!done) {
        done = { charged: price };
        release();
        // The balance and its ledger line, in one transaction.
        changeBalance({ kind: "spent", application, userToken, credits: -price, ...(outcome && outcome !== "completed" ? { outcome } : {}), ...about });
      }
      return describe(application, userToken);
    },
    giveBack(outcome: string) {
      if (!done) {
        done = { charged: 0 };
        release();
        note({ kind: "returned", application, userToken, price, outcome, ...about });
      }
      return describe(application, userToken);
    },
  };
}

/** For an application that keeps its users' balances itself: nothing is set aside, charged or written down. */
export function noHold(application: string): Hold {
  let done: { charged: number } | undefined;
  const settle = () => { done ??= { charged: 0 }; return { application, userToken: "", balance: 0, reserved: 0, available: 0 }; };
  return { price: 0, settled: () => done, spend: settle, giveBack: settle };
}

/** The newest ledger lines first, of one application or user token or of all. */
export const readLedger = readLedgerRows;

/**
 * Ledger lines of one application, each with the run it is about: a spent or returned
 * line and its run carry the same track id and request, and were written together.
 */
export function withRuns(application: string, entries: LedgerEntry[]): (LedgerEntry & { run?: StoredRun })[] {
  const tracks = [...new Set(entries.filter((e) => e.trackId && (e.kind === "spent" || e.kind === "returned")).map((e) => e.trackId!))];
  const runs = runsOfTracks(application, tracks);
  return entries.map((e) => {
    if (!e.trackId || (e.kind !== "spent" && e.kind !== "returned")) return e;
    let best: StoredRun | undefined;
    for (const r of runs) {
      if (r.trackId !== e.trackId || r.request !== e.request || r.userToken !== e.userToken) continue;
      if (!best || Math.abs(Date.parse(r.ts) - Date.parse(e.ts)) < Math.abs(Date.parse(best.ts) - Date.parse(e.ts))) best = r;
    }
    return best ? { ...e, run: best } : e;
  });
}
