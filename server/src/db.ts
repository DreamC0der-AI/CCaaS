// The database of the quota manager and the dispatch manager's record: credit balances,
// the credit ledger, and the record of runs. One SQLite file, <data>/ccaas.db.
//
// Everything that reads or writes these records goes through this file, so that another
// database (Postgres, once CCaaS runs as more than one server process) can take its
// place here without the quota manager or the dispatch manager changing what they mean.
// The calls would become asynchronous then; today the server is one process and SQLite
// answers within it.
//
// A balance and the ledger line that explains it are written in one transaction: after
// a crash either both are there or neither is.
import { chmodSync, existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { config } from "./config.js";

export class DbError extends Error {}
/** A payment id that was used before for this application: the ledger line it made. */
export class DuplicatePayment extends Error { constructor(public entry: LedgerEntry) { super("this payment was counted before"); } }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

-- What each end user of each application has left.
CREATE TABLE IF NOT EXISTS balances (
  application TEXT NOT NULL,
  user_token  TEXT NOT NULL,
  balance     INTEGER NOT NULL CHECK (balance >= 0),
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (application, user_token)
) STRICT, WITHOUT ROWID;

-- Everything that changed or tried a balance, in order. Never updated, never deleted.
CREATE TABLE IF NOT EXISTS ledger (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('topup', 'spent', 'returned', 'refused')),
  application TEXT NOT NULL,
  user_token  TEXT NOT NULL,
  credits     INTEGER NOT NULL,
  balance     INTEGER NOT NULL,
  source      TEXT,
  note        TEXT,
  request     TEXT,
  track_id    TEXT,
  price       INTEGER,
  outcome     TEXT,
  -- The payment a top-up is for, as the application names it. One top-up per payment.
  payment_id  TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ledger_by_user ON ledger (application, user_token, id);

-- One request of one task, from acceptance to its end.
CREATE TABLE IF NOT EXISTS runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            TEXT NOT NULL,
  application   TEXT NOT NULL,
  request       TEXT NOT NULL,
  user_token    TEXT NOT NULL,
  track_id      TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  model         TEXT NOT NULL,
  backend       TEXT NOT NULL,
  outcome       TEXT NOT NULL,
  over_limit    TEXT,
  duration_ms   INTEGER,
  credit        INTEGER NOT NULL,
  charged       INTEGER NOT NULL,
  model_calls   INTEGER,
  simulated_usd REAL,
  -- The whole cost object (tokens by kind, by model) as JSON.
  cost          TEXT,
  -- What the sandbox refused the run (network_blocked), as JSON: [{ host, port, reason, count }].
  blocked       TEXT,
  -- The caller's own number for this call within its task. user_token is '' for an
  -- application that keeps its users' balances itself and names no user.
  call_id       TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS runs_by_request ON runs (application, request, id);
CREATE INDEX IF NOT EXISTS runs_by_user ON runs (application, user_token, id);
CREATE INDEX IF NOT EXISTS runs_by_track ON runs (application, track_id, id);

-- Calls of an application that were refused before they became a run: how many, by day and reason.
CREATE TABLE IF NOT EXISTS refusals (
  application TEXT NOT NULL,
  day         TEXT NOT NULL,
  code        TEXT NOT NULL,
  count       INTEGER NOT NULL,
  last_at     TEXT NOT NULL,
  PRIMARY KEY (application, day, code)
) STRICT, WITHOUT ROWID;
`;

let handle: DatabaseSync | undefined;

function open(): DatabaseSync {
  if (handle) return handle;
  const file = join(config.dataDir, "ccaas.db");
  const db = new DatabaseSync(file);
  // WAL: readers do not wait for the writer. FULL: a committed change survives a power cut.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // Databases made before a column existed get it here.
  const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name));
  if (!columns("ledger").includes("payment_id")) db.exec("ALTER TABLE ledger ADD COLUMN payment_id TEXT");
  if (!columns("runs").includes("blocked")) db.exec("ALTER TABLE runs ADD COLUMN blocked TEXT");
  if (!columns("runs").includes("call_id")) db.exec("ALTER TABLE runs ADD COLUMN call_id TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ledger_by_payment ON ledger (application, payment_id) WHERE payment_id IS NOT NULL");
  try { chmodSync(file, 0o600); } catch { /* not ours to change */ }
  handle = db;
  try { importFiles(db); } catch (err) { handle = undefined; db.close(); throw err; }
  return db;
}

/** Runs `work` in one transaction: all of it is written, or none. */
function transaction<T>(work: (db: DatabaseSync) => T): T {
  const db = open();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* nothing was begun */ }
    throw err;
  }
}

/** Writes a copy of the database as it is now to `file` (which must not exist): consistent also while it is being written to. */
export function snapshotDb(file: string): void {
  open().exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
}

/** For tests and a clean stop. */
export function closeDb(): void { handle?.close(); handle = undefined; }

// ---------- balances and the ledger ----------

export interface LedgerEntry {
  /** Its place in the ledger: larger is later. */
  id?: number;
  ts: string;
  /** topup: the owner changed the balance. spent: a request was charged (it finished, or ran into a limit; `outcome` says which when it did not finish). returned: it was not, nothing was charged. refused: there was too little credit. */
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
  /** The payment a top-up is for, as the application's server named it. */
  paymentId?: string;
}

const INSERT_LEDGER = `INSERT INTO ledger (ts, kind, application, user_token, credits, balance, source, note, request, track_id, price, outcome, payment_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const ledgerValues = (e: LedgerEntry): SQLInputValue[] =>
  [e.ts, e.kind, e.application, e.userToken, e.credits, e.balance, e.source ?? null, e.note ?? null, e.request ?? null, e.trackId ?? null, e.price ?? null, e.outcome ?? null, e.paymentId ?? null];

const readBalance = (db: DatabaseSync, application: string, userToken: string): number =>
  Number((db.prepare("SELECT balance FROM balances WHERE application = ? AND user_token = ?").get(application, userToken) as { balance: number } | undefined)?.balance ?? 0);

export function balanceOf(application: string, userToken: string): number {
  return readBalance(open(), application, userToken);
}

/** The pairs that have a balance, of one application, of one user token, or of all. */
export function listBalances(application?: string, userToken?: string): { application: string; userToken: string; balance: number }[] {
  const where: string[] = [];
  const values: SQLInputValue[] = [];
  if (application !== undefined) { where.push("application = ?"); values.push(application); }
  if (userToken !== undefined) { where.push("user_token = ?"); values.push(userToken); }
  const rows = open().prepare(`SELECT application, user_token, balance FROM balances ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY application, user_token`).all(...values);
  return rows.map((r) => ({ application: String(r.application), userToken: String(r.user_token), balance: Number(r.balance) }));
}

/**
 * Removes every record of an application: its balances, its ledger lines and its runs.
 * The ledger is otherwise never changed; this is for an application that was deleted
 * and whose records are not wanted, such as one a test made. The caller checks that the
 * application is not registered.
 */
export function forgetApplication(application: string): { balances: number; ledger: number; runs: number } {
  return transaction((db) => {
    db.prepare("DELETE FROM refusals WHERE application = ?").run(application);
    return {
    balances: Number(db.prepare("DELETE FROM balances WHERE application = ?").run(application).changes),
    ledger: Number(db.prepare("DELETE FROM ledger WHERE application = ?").run(application).changes),
    runs: Number(db.prepare("DELETE FROM runs WHERE application = ?").run(application).changes),
    };
  });
}

/** Counts a call that was refused before it became a run. */
export function countRefusal(application: string, code: string): void {
  const now = new Date().toISOString();
  open().prepare(`INSERT INTO refusals (application, day, code, count, last_at) VALUES (?, ?, ?, 1, ?)
    ON CONFLICT (application, day, code) DO UPDATE SET count = count + 1, last_at = excluded.last_at`).run(application, now.slice(0, 10), code, now);
}

/** Refused calls by application and reason, from a day on (UTC). */
export function listRefusals(filter: { application?: string; since?: string }): { application: string; code: string; count: number; lastAt: string }[] {
  const where: string[] = [];
  const values: SQLInputValue[] = [];
  if (filter.application !== undefined) { where.push("application = ?"); values.push(filter.application); }
  if (filter.since !== undefined) { where.push("day >= ?"); values.push(filter.since.slice(0, 10)); }
  return open().prepare(`SELECT application, code, SUM(count) AS count, MAX(last_at) AS last_at FROM refusals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} GROUP BY application, code ORDER BY last_at DESC`)
    .all(...values).map((r) => ({ application: String(r.application), code: String(r.code), count: Number(r.count), lastAt: String(r.last_at) }));
}

/** The applications that have any record: a balance, a ledger line or a run. */
export function applicationsWithRecords(): string[] {
  const rows = open().prepare("SELECT application FROM balances UNION SELECT application FROM ledger UNION SELECT application FROM runs ORDER BY 1").all();
  return rows.map((r) => String(r.application));
}

export type BalanceOrder = "recent" | "most" | "least" | "token";

/**
 * One page of balances, for a list that may be long: narrowed to an application and to
 * user tokens that contain `search`, in the order asked for. `total` and `sum` count the
 * whole list, not only the page.
 */
export function pageOfBalances(filter: { application?: string; applications?: string[]; search?: string }, order: BalanceOrder, limit: number, offset: number):
  { rows: { application: string; userToken: string; balance: number; updatedAt: string }[]; total: number; sum: number; byApplication: { application: string; users: number; balance: number }[] } {
  const where: string[] = [];
  const values: SQLInputValue[] = [];
  if (filter.application !== undefined) { where.push("application = ?"); values.push(filter.application); }
  if (filter.applications !== undefined) { where.push(`application IN (${filter.applications.map(() => "?").join(",") || "NULL"})`); values.push(...filter.applications); }
  if (filter.search) { where.push("instr(lower(user_token), lower(?)) > 0"); values.push(filter.search); }
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const by = { recent: "updated_at DESC", most: "balance DESC", least: "balance ASC", token: "user_token" }[order];
  const db = open();
  const count = db.prepare(`SELECT count(*) AS n, coalesce(sum(balance), 0) AS s FROM balances ${w}`).get(...values) as { n: number; s: number };
  const rows = db.prepare(`SELECT application, user_token, balance, updated_at FROM balances ${w} ORDER BY ${by}, application, user_token LIMIT ? OFFSET ?`).all(...values, limit, offset);
  return {
    rows: rows.map((r) => ({ application: String(r.application), userToken: String(r.user_token), balance: Number(r.balance), updatedAt: String(r.updated_at) })),
    total: Number(count.n), sum: Number(count.s),
    // Each application counts in its own credits: sums are only meaningful per application.
    byApplication: db.prepare(`SELECT application, count(*) AS n, coalesce(sum(balance), 0) AS s FROM balances ${w} GROUP BY application ORDER BY application`).all(...values)
      .map((r) => ({ application: String(r.application), users: Number(r.n), balance: Number(r.s) })),
  };
}

/**
 * Changes a balance by `credits` (0 for a line that only records) and writes the ledger
 * line for it, in one transaction. `allowed` sees the balance as it is inside the
 * transaction and throws to refuse the change. Returns the balance afterwards.
 */
export function changeBalance(entry: Omit<LedgerEntry, "ts" | "balance">, allowed?: (balance: number) => void): number {
  return transaction((db) => {
    if (entry.paymentId !== undefined) {
      // Looked up inside the transaction that would add the credit: a payment counts once.
      const earlier = db.prepare("SELECT * FROM ledger WHERE application = ? AND payment_id = ?").get(entry.application, entry.paymentId);
      if (earlier) throw new DuplicatePayment(ledgerEntry(earlier));
    }
    const before = readBalance(db, entry.application, entry.userToken);
    allowed?.(before);
    const after = before + entry.credits;
    if (after < 0) throw new DbError(`the balance of ${entry.application} / ${entry.userToken} would go below zero`);
    const ts = new Date().toISOString();
    if (entry.credits !== 0) {
      db.prepare(`INSERT INTO balances (application, user_token, balance, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (application, user_token) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at`)
        .run(entry.application, entry.userToken, after, ts);
    }
    db.prepare(INSERT_LEDGER).run(...ledgerValues({ ...entry, ts, balance: after }));
    return after;
  });
}

/** The newest ledger lines first, of one application or user token or of all. */
export function readLedger(filter: { application?: string; applications?: string[]; userToken?: string; search?: string; before?: number; kind?: string; since?: string }, limit: number): LedgerEntry[] {
  const where: string[] = [];
  const values: SQLInputValue[] = [];
  if (filter.applications !== undefined) { where.push(`application IN (${filter.applications.map(() => "?").join(",") || "NULL"})`); values.push(...filter.applications); }
  if (filter.application !== undefined) { where.push("application = ?"); values.push(filter.application); }
  if (filter.userToken !== undefined) { where.push("user_token = ?"); values.push(filter.userToken); }
  if (filter.search) { where.push("instr(lower(user_token), lower(?)) > 0"); values.push(filter.search); }
  if (filter.before !== undefined) { where.push("id < ?"); values.push(filter.before); }
  if (filter.kind !== undefined) { where.push("kind = ?"); values.push(filter.kind); }
  if (filter.since !== undefined) { where.push("ts >= ?"); values.push(filter.since); }
  const rows = open().prepare(`SELECT * FROM ledger ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`).all(...values, limit);
  return rows.map(ledgerEntry);
}

function ledgerEntry(r: Record<string, unknown>): LedgerEntry {
  {
    const entry: LedgerEntry = { id: Number(r.id), ts: String(r.ts), kind: r.kind as LedgerEntry["kind"], application: String(r.application), userToken: String(r.user_token), credits: Number(r.credits), balance: Number(r.balance) };
    if (r.source !== null) entry.source = String(r.source);
    if (r.note !== null) entry.note = String(r.note);
    if (r.request !== null) entry.request = String(r.request);
    if (r.track_id !== null) entry.trackId = String(r.track_id);
    if (r.price !== null) entry.price = Number(r.price);
    if (r.outcome !== null) entry.outcome = String(r.outcome);
    if (r.payment_id !== null && r.payment_id !== undefined) entry.paymentId = String(r.payment_id);
    return entry;
  }
}

// ---------- the record of runs ----------

/** A run as it is kept. `cost` is whatever the dispatch manager counted. */
export interface StoredRun {
  ts: string;
  application: string;
  request: string;
  userToken: string;
  trackId: string;
  sessionId: string;
  model: string;
  backend: string;
  outcome: string;
  overLimit?: string;
  durationMs?: number;
  credit: number;
  charged: number;
  cost?: { modelCalls?: number; simulatedUsd?: number };
  /** What the sandbox refused the run: each address once, with how often. */
  blocked?: { host: string; port: number; reason: string; count: number }[];
  /** The caller's own number for this call within its task. */
  callId?: string;
}

const INSERT_RUN = `INSERT INTO runs (ts, application, request, user_token, track_id, session_id, model, backend, outcome, over_limit, duration_ms, credit, charged, model_calls, simulated_usd, cost, blocked, call_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const whole = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) ? Math.round(n) : null);
const runValues = (r: StoredRun): SQLInputValue[] => [
  r.ts, r.application, r.request, r.userToken, r.trackId, r.sessionId, r.model, r.backend, r.outcome, r.overLimit ?? null, whole(r.durationMs),
  whole(r.credit) ?? 0, whole(r.charged) ?? 0, whole(r.cost?.modelCalls), typeof r.cost?.simulatedUsd === "number" ? r.cost.simulatedUsd : null, r.cost ? JSON.stringify(r.cost) : null,
  r.blocked?.length ? JSON.stringify(r.blocked) : null, r.callId ?? null,
];

export function insertRun(run: StoredRun): void {
  open().prepare(INSERT_RUN).run(...runValues(run));
}

export interface RunFilter {
  application?: string; applications?: string[]; request?: string; userToken?: string;
  /** completed, over_limit, timed_out, or other for every other ending. */
  outcome?: string;
  /** Only runs that the sandbox refused something (network_blocked). */
  blocked?: boolean;
  /** Only runs from this time on (an ISO time). */
  since?: string;
  /** A part of a user token or of a track id. */
  search?: string;
}

const NAMED_OUTCOMES = ["completed", "over_limit", "timed_out"];

function runWhere(filter: RunFilter): { w: string; values: SQLInputValue[] } {
  const where: string[] = [];
  const values: SQLInputValue[] = [];
  if (filter.application !== undefined) { where.push("application = ?"); values.push(filter.application); }
  if (filter.applications !== undefined) { where.push(`application IN (${filter.applications.map(() => "?").join(",") || "NULL"})`); values.push(...filter.applications); }
  if (filter.request !== undefined) { where.push("request = ?"); values.push(filter.request); }
  if (filter.userToken !== undefined) { where.push("user_token = ?"); values.push(filter.userToken); }
  if (filter.outcome === "other") where.push(`outcome NOT IN (${NAMED_OUTCOMES.map((o) => `'${o}'`).join(",")})`);
  else if (filter.outcome !== undefined) { where.push("outcome = ?"); values.push(filter.outcome); }
  if (filter.blocked) where.push("blocked IS NOT NULL");
  if (filter.since !== undefined) { where.push("ts >= ?"); values.push(filter.since); }
  if (filter.search) { where.push("(instr(lower(user_token), lower(?)) > 0 OR instr(lower(track_id), lower(?)) > 0)"); values.push(filter.search, filter.search); }
  return { w: where.length ? `WHERE ${where.join(" AND ")}` : "", values };
}

/** How many runs the filter selects. */
export function countRuns(filter: RunFilter): number {
  const { w, values } = runWhere(filter);
  return Number((open().prepare(`SELECT count(*) AS n FROM runs ${w}`).get(...values) as { n: number }).n);
}

export interface RunTotals {
  application: string; request?: string; model: string; runs: number; completed: number; overLimit: number; timedOut: number;
  charged: number; costUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };
}

/** Sums over the runs the filter selects, for each application and model, and with `byRequest` for each request too: how they ended, credits charged, cost and tokens. */
export function runTotals(filter: RunFilter, byRequest = false): RunTotals[] {
  const { w, values } = runWhere(filter);
  const token = (kind: string) => `coalesce(sum(CASE WHEN json_valid(cost) THEN json_extract(cost, '$.tokens.${kind}') END), 0) AS t_${kind}`;
  const group = byRequest ? "application, request, model" : "application, model";
  const rows = open().prepare(`SELECT ${group}, count(*) AS runs,
      sum(outcome = 'completed') AS completed, sum(outcome = 'over_limit') AS over_limit, sum(outcome = 'timed_out') AS timed_out,
      coalesce(sum(charged), 0) AS charged, coalesce(sum(simulated_usd), 0) AS usd,
      ${["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"].map(token).join(", ")}
    FROM runs ${w} GROUP BY ${group} ORDER BY ${group}`).all(...values);
  return rows.map((r) => ({
    application: String(r.application), ...(byRequest ? { request: String(r.request) } : {}), model: String(r.model), runs: Number(r.runs), completed: Number(r.completed), overLimit: Number(r.over_limit), timedOut: Number(r.timed_out),
    charged: Number(r.charged), costUsd: Number(r.usd),
    tokens: { input: Number(r.t_input), output: Number(r.t_output), cacheRead: Number(r.t_cacheRead), cacheWrite5m: Number(r.t_cacheWrite5m), cacheWrite1h: Number(r.t_cacheWrite1h) },
  }));
}

/** What an application's runs have cost since a time, in US dollars at API prices. */
export function costSince(application: string, since: string): number {
  const r = open().prepare("SELECT coalesce(sum(simulated_usd), 0) AS usd FROM runs WHERE application = ? AND ts >= ?").get(application, since) as { usd: number };
  return Number(r.usd);
}

/** What each of these users of one application did since a time: runs, credits charged, cost, the last run. */
export function useByUser(application: string, userTokens: string[], since?: string): Map<string, { runs: number; charged: number; costUsd: number; lastRun: string }> {
  const out = new Map<string, { runs: number; charged: number; costUsd: number; lastRun: string }>();
  if (!userTokens.length) return out;
  const rows = open().prepare(`SELECT user_token, count(*) AS runs, coalesce(sum(charged), 0) AS charged, coalesce(sum(simulated_usd), 0) AS usd, max(ts) AS last
    FROM runs WHERE application = ? AND user_token IN (${userTokens.map(() => "?").join(",")}) ${since ? "AND ts >= ?" : ""} GROUP BY user_token`)
    .all(application, ...userTokens, ...(since ? [since] : []));
  for (const r of rows) out.set(String(r.user_token), { runs: Number(r.runs), charged: Number(r.charged), costUsd: Number(r.usd), lastRun: String(r.last) });
  return out;
}

/** How many ledger lines of each kind an application or one of its users has since a time, and the credits they moved. */
export function ledgerTotals(filter: { application: string; userToken?: string; since?: string }): Record<string, { lines: number; credits: number }> {
  const where = ["application = ?"];
  const values: SQLInputValue[] = [filter.application];
  if (filter.userToken !== undefined) { where.push("user_token = ?"); values.push(filter.userToken); }
  if (filter.since !== undefined) { where.push("ts >= ?"); values.push(filter.since); }
  const out: Record<string, { lines: number; credits: number }> = {};
  for (const r of open().prepare(`SELECT kind, count(*) AS n, coalesce(sum(credits), 0) AS c FROM ledger WHERE ${where.join(" AND ")} GROUP BY kind`).all(...values)) {
    out[String(r.kind)] = { lines: Number(r.n), credits: Number(r.c) };
  }
  return out;
}

/** The runs of one application that belong to these track ids. */
export function runsOfTracks(application: string, trackIds: string[]): StoredRun[] {
  if (!trackIds.length) return [];
  return open().prepare(`SELECT * FROM runs WHERE application = ? AND track_id IN (${trackIds.map(() => "?").join(",")}) ORDER BY id DESC`).all(application, ...trackIds).map(storedRun);
}

/** The newest runs first, up to `limit` of them (all when it is left out), after the first `offset`. */
export function selectRuns(filter: RunFilter, limit?: number, offset = 0): StoredRun[] {
  const { w, values } = runWhere(filter);
  const rows = open().prepare(`SELECT * FROM runs ${w} ORDER BY id DESC ${limit === undefined ? "" : "LIMIT ? OFFSET ?"}`)
    .all(...values, ...(limit === undefined ? [] : [limit, offset]));
  return rows.map(storedRun);
}

function storedRun(r: Record<string, unknown>): StoredRun {
  {
    const run: StoredRun = {
      ts: String(r.ts), application: String(r.application), request: String(r.request), userToken: String(r.user_token), trackId: String(r.track_id),
      sessionId: String(r.session_id), model: String(r.model), backend: String(r.backend), outcome: String(r.outcome), credit: Number(r.credit), charged: Number(r.charged),
    };
    if (r.call_id !== null && r.call_id !== undefined) run.callId = String(r.call_id);
    if (r.over_limit !== null) run.overLimit = String(r.over_limit);
    if (r.duration_ms !== null) run.durationMs = Number(r.duration_ms);
    if (r.cost !== null) { try { run.cost = JSON.parse(String(r.cost)); } catch { /* kept without its cost */ } }
    if (r.blocked !== null && r.blocked !== undefined) { try { run.blocked = JSON.parse(String(r.blocked)); } catch { /* kept without it */ } }
    return run;
  }
}

// ---------- the files these records were kept in before ----------

/**
 * Before the database, balances were in quotas.json, the ledger in credits.jsonl and
 * the runs in runs.jsonl. They are brought over once, in one transaction, and then
 * renamed to <name>.imported so that they are not read again.
 */
function importFiles(db: DatabaseSync): void {
  const path = (name: string) => join(config.dataDir, name);
  const names = ["quotas.json", "credits.jsonl", "runs.jsonl"].filter((n) => existsSync(path(n)));
  if (!names.length) return;
  const lines = (name: string): any[] => readFileSync(path(name), "utf8").split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const count = { balances: 0, ledger: 0, runs: 0 };
  transaction(() => {
    const empty = (table: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n) === 0;
    if (names.includes("quotas.json") && empty("balances")) {
      let rows: unknown;
      try { rows = JSON.parse(readFileSync(path("quotas.json"), "utf8")); } catch { /* reported below */ }
      // Balances that cannot be read must not count as zero.
      if (!Array.isArray(rows)) throw new DbError(`${path("quotas.json")} cannot be read: it holds the credit balances. Restore it, or remove it to start from the database as it is.`);
      const insert = db.prepare("INSERT INTO balances (application, user_token, balance, updated_at) VALUES (?, ?, ?, ?)");
      const now = new Date().toISOString();
      for (const row of rows) {
        const [application, userToken, balance] = Array.isArray(row) ? row : [];
        if (typeof application !== "string" || typeof userToken !== "string" || !Number.isSafeInteger(balance) || balance < 0) continue;
        insert.run(application, userToken, balance, now);
        count.balances++;
      }
    }
    if (names.includes("credits.jsonl") && empty("ledger")) {
      const insert = db.prepare(INSERT_LEDGER);
      for (const e of lines("credits.jsonl")) {
        if (typeof e?.ts !== "string" || !["topup", "spent", "returned", "refused"].includes(e.kind) || typeof e.application !== "string" || typeof e.userToken !== "string") continue;
        insert.run(...ledgerValues({ ...e, credits: whole(e.credits) ?? 0, balance: whole(e.balance) ?? 0, price: whole(e.price) ?? undefined }));
        count.ledger++;
      }
    }
    if (names.includes("runs.jsonl") && empty("runs")) {
      const insert = db.prepare(INSERT_RUN);
      for (const r of lines("runs.jsonl")) {
        if (typeof r?.ts !== "string" || typeof r.application !== "string" || typeof r.request !== "string") continue;
        const text = (v: unknown) => (typeof v === "string" ? v : "");
        insert.run(...runValues({ ...r, userToken: text(r.userToken), trackId: text(r.trackId), sessionId: text(r.sessionId), model: text(r.model), backend: text(r.backend), outcome: text(r.outcome) || "failed" }));
        count.runs++;
      }
    }
  });
  for (const name of names) renameSync(path(name), path(`${name}.imported`));
  console.log(`database: brought over ${count.balances} balances, ${count.ledger} ledger lines and ${count.runs} runs from ${names.join(", ")} (kept as <name>.imported)`);
}
