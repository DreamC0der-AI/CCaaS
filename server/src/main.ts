// CCaaS server: a small HTTP API over Claude Code sessions, plus the web client.
// See docs/API.md for the API. The web client uses exactly this API.
// First: from here on, what the server prints also goes to its log file (log.ts).
import "./log.js";
import { chmodSync, createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { ADMIN_DAYS, createAdminToken, listAdminTokens, MAX_ADMIN_DAYS, MAX_ADMIN_TOKENS, readAdminLog, recordAdmin, revokeAdminToken } from "./admin.js";
import {
  createClientToken, identify, identifyToken, initToken, ISSUED_TTL_SEC, issueToken, listClientTokens, loginCookie,
  MAX_CLIENT_TOKENS, recordLoginFailure, requestToken, revokeClientToken, revokeToken, rotateClientToken, setClientTokenSecret,
  type Identity,
} from "./auth.js";
import { BackupError, listBackups, makeBackup, startBackups } from "./backup.js";
import { anyLive, callBegins, isLive, lastRunOf, usageOf } from "./calls.js";
import { cleanAfterRestore, purgeSession, purgeSpace, sweepIdle, sweepOrphans, sweepSpaces } from "./cleanup.js";
import { config, MODELS, PERMISSION_MODES } from "./config.js";
import { outcomeOf } from "./outcomes.js";
import { applicationsWithRecords, costSince, countRefusal, listRefusals, forgetApplication, ledgerTotals, useByUser } from "./db.js";
import { backendFor, countRuns, listBackends, readRuns, recordRun, runTotals, summarizeRuns } from "./dispatch.js";
import { FileError } from "./files.js";
import { inputProblem } from "./format.js";
import { credentialKind, gatewayEnv, gatewayOnSocket, issueKey, loginMode, settleLogin, startGateway, stopGateway, usesGateway } from "./gateway.js";
import { GitError } from "./git.js";
import { listPrices, PriceError, priceOf, resetPrice, setPrice } from "./prices.js";
import { closedToOwner, forOwner, ownersTrial, spaceOfTask, withoutContent } from "./privacy.js";
import { listQuotas, pageOfQuotas, type Hold, noHold, QuotaError, quotaOf, readLedger, setAside, topUp, topUpForPayment, withRuns } from "./quota.js";
import {
  applicationOfToken, callerAddress, checkDomainsForPublicUse, checkedName, filterWarnings, comesFromDomain, createApplication, deleteApplication, getApplication, listApplications,
  givenKey, keyVariable, originIsRegistered, setBalances, setCreditRate, setDailyCap, readApplicationFiles, RegistryError, replaceApplication, setTopupToken, syncApplicationFiles, topupApplicationOfToken,
  type Application, type FileReport,
} from "./registry.js";
import { emailLoginEnabled, redeemLoginCode, requestLoginLink } from "./mail.js";
import type { RunCost } from "./runner.js";
import type { Blocked } from "./sandbox.js";
import {
  answerPermission, claudeStatus, drain, interruptTurn, isRunning, isStopping, runningCount, knownConnectors, lastPrompt, openPermissions, queuedTasks, startTurn,
  startTurnWhenFree, stopAll, TurnError,
} from "./runner.js";
import {
  appendEvent, CLIENT_NOTES, clientOf, createSession, deleteSession, getSession, isSessionId, lastTurn, listSessions, loadStore, ownFolder, pageSessions, readEvents,
  subscribe, updateMeta, type ClientNote, type LiveMessage, type SessionMeta, type StoredEvent,
} from "./store.js";
import { endUserSpace, ownerSpace, separated, type Space, SpaceError, spaceOf, spaceOfSession } from "./spaces.js";
import { checkSandbox, cleanSandboxFolder, gatewaySocket, SandboxError, sandboxOn, sandboxProblem, sandboxStatus } from "./sandbox.js";
import { backfillUsage, usageByDay } from "./usage.js";
import {
  checkAttachments, conversationExists, gitClone, gitInfo, listFiles, makeFolder, receiveFile, removeFile,
  sendFile, startWorker, stopWorker, stopWorkers,
} from "./workspace.js";

const VERSION = "0.7.0";
/** The API version in the path: /api/v1/… . The same routes without it (/api/…) are kept as an alias. */
const API_VERSION = "v1";

/**
 * What may be wrong with the models of an application's requests, without being an
 * error: a model no backend serves is refused at every call (501 no_backend), and a
 * model with no line in the price table has no cost, so a cost limit stops its runs at
 * the first model call. Mostly a model id spelled wrong.
 */
function modelWarnings(requests: Record<string, { model: string; limits?: { costUsd?: number } }>): string[] {
  const out: string[] = [];
  for (const [name, r] of Object.entries(requests)) {
    if (!backendFor(r.model)) out.push(`${name}: no backend serves the model ${r.model}; every call will be refused (no_backend)`);
    // A line of the price table counts for the same id, or with a date or a [1m] after it (not claude-haiku-5-55 for claude-haiku-5-5).
    else if (!priceOf(r.model) || !listPrices().some((p) => r.model === p.model || r.model.startsWith(`${p.model}-`) || r.model.startsWith(`${p.model}[`))) {
      out.push(`${name}: the model ${r.model} has no price in the price table (is it spelled right? the known models: ${listPrices().map((p) => p.model).join(", ")}). ` +
        (r.limits?.costUsd !== undefined ? "With a cost limit, its runs are stopped at the first model call" : "Its runs cannot be costed"));
    }
  }
  return out;
}

// `node server.js check-apps [folder]` reads the application files of a folder and says
// what is wrong with each, without starting anything. For whoever writes such a file.
if (process.argv[2] === "check-apps") {
  const dir = resolve(process.argv[3] || config.appsDir || "/apps");
  let failed = false;
  try {
    const { reports, found } = readApplicationFiles(dir);
    if (!reports.length) { console.log(`${dir}: no application files (*.json)`); failed = true; }
    for (const r of reports) {
      console.log(`${r.ok ? "ok   " : "WRONG"} ${r.file}${r.application ? ` (${r.application})` : ""}: ${r.message}`);
      if (r.ok && !givenKey(dir, r.application!)) console.log(`      no key yet: CCaaS will need ${keyVariable(r.application!)} (at least 32 random characters) when it starts`);
      for (const w of r.ok ? modelWarnings(found.find((f) => f.file === r.file)!.def.requests) : []) console.log(`      warning: ${w}`);
      if (!r.ok) failed = true;
    }
  } catch (err) { console.log(`${dir} cannot be read: ${(err as Error).message}`); failed = true; }
  process.exit(failed ? 1 : 0);
}

/** What reading the applications folder gave when the server started. */
let fileReports: FileReport[] = [];
const MAX_BODY = 1024 * 1024;

class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

/** The `code` of an error that was thrown without one of its own. */
const DEFAULT_CODES: Record<number, string> = {
  400: "invalid_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed",
  409: "conflict", 410: "gone", 413: "too_large", 415: "unsupported_media_type", 429: "rate_limited",
  500: "internal", 502: "upstream_failed", 504: "timeout",
};

/** A whole number from the query string, within bounds; `fallback` when absent. */
function intParam(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new HttpError(400, `${name} must be a whole number of at least ${min}`);
  return Math.min(n, max);
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Requiring JSON keeps cross-site form posts out (on top of the SameSite=Strict cookie).
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new HttpError(415, "send Content-Type: application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* fall through */ }
  throw new HttpError(400, "body must be a JSON object");
}

const optString = (v: unknown, name: string): string | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new HttpError(400, `${name} must be a string`);
  return v;
};

const checkedMode = (v: unknown): string | undefined => {
  const mode = optString(v, "permissionMode");
  if (mode && !(PERMISSION_MODES as readonly string[]).includes(mode)) {
    throw new HttpError(400, `permissionMode must be one of ${PERMISSION_MODES.join(", ")}`);
  }
  return mode;
};

const checkedModel = (v: unknown): string | undefined => {
  const model = optString(v, "model");
  if (model && !/^[\w.\-\[\]:]{1,100}$/.test(model)) throw new HttpError(400, "model has unexpected characters");
  return model;
};

const checkedPrompt = (v: unknown): string | undefined => {
  const text = optString(v, "systemPrompt")?.trim();
  if (text && text.length > 20_000) throw new HttpError(400, "systemPrompt is longer than 20000 characters");
  return text || undefined;
};

/** When today began in the server's time zone (TZ): the day of the daily cap. */
const startOfDay = (): Date => { const day = new Date(); day.setHours(0, 0, 0, 0); return day; };

/** What a new id may be; and what one from before 0.5.0 may be, which can still be read and deleted. */
const ID = /^[\w.:-]{1,200}$/, OLDER_ID = /^[\w.:@-]{1,200}$/;

/** A user token: the id an application gives one of its own end users. Letters, digits and . _ : - , up to 200: no @, so that an email address is never one. */
const checkedUserToken = (v: unknown, older = false): string => {
  if (typeof v !== "string" || !(older ? OLDER_ID : ID).test(v)) throw new HttpError(400, "userToken is required: the application's id for the end user, 1 to 200 letters, digits or . _ : - (no email address)", "invalid_user_token");
  return v;
};

/** A call-id: the caller's own number for one call of a task. */
const checkedCallId = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !/^[\w.:-]{1,100}$/.test(v)) throw new HttpError(400, "callId is 1 to 100 letters, digits or . _ : -", "invalid_call_id");
  return v;
};

/** The application a call is for, once known, so that a refusal can be counted for it (GET /refusals). */
const calledFor = new WeakMap<IncomingMessage, string>();
/** Refusals that say something is wrong with the application or its key, not with one user's request. */
const COUNTED = new Set(["application_disabled", "domain_not_allowed", "request_not_allowed", "invalid_input", "daily_cap_reached", "tasks_only"]);

/** A track-id: the caller's own name for a task. Letters, digits and . _ : - , up to 200: no @, so that an email address is never one. */
const checkedTrackId = (v: unknown, older = false): string => {
  if (typeof v !== "string" || !(older ? OLDER_ID : ID).test(v)) throw new HttpError(400, "trackId is required: 1 to 200 letters, digits or . _ : - (no email address)", "invalid_track_id");
  return v;
};

const checkedNote = (v: unknown): ClientNote | undefined => {
  const note = optString(v, "clientNote");
  if (note && !(CLIENT_NOTES as readonly string[]).includes(note)) {
    throw new HttpError(400, `clientNote must be one of ${CLIENT_NOTES.join(", ")}`);
  }
  return note as ClientNote | undefined;
};

const checkedConnectors = (v: unknown): string[] | undefined => {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 100 || v.some((n) => typeof n !== "string" || !n || n.length > 200)) {
    throw new HttpError(400, "disabledConnectors must be a list of connector names");
  }
  return v.length ? [...new Set(v as string[])] : undefined;
};

/**
 * A working folder chosen for a session: a path inside the workspace of the session's
 * space (relative paths count from that workspace's root). It is created if missing. Sessions may share one.
 */
async function checkedFolder(space: Space, v: unknown): Promise<string | undefined> {
  const given = optString(v, "cwd")?.trim();
  if (!given) return undefined;
  if (given.length > 500 || given.includes("\0")) throw new HttpError(400, "cwd is not a usable path");
  const path = resolve(space.workspaceRoot, given);
  if (!path.startsWith(space.workspaceRoot + sep)) throw new HttpError(400, `cwd must be inside ${space.workspaceRoot}`);
  await makeFolder(space, path);
  return path;
}

// ---------- static files (the web client) ----------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function serveStatic(res: ServerResponse, path: string): void {
  // The console is at /, each application that comes with CCaaS in a folder of its own under /apps.
  // The owner's session page (the workbench, at /apps/chat before that) is gone: sessions are read in the console.
  if (/^\/apps\/(chat|workbench)(\/.*)?$/.test(path)) {
    res.writeHead(302, { Location: "/", ...SECURITY_HEADERS });
    return void res.end();
  }
  const rel = normalize(path.endsWith("/") ? `${path}index.html` : path);
  const file = join(config.webDir, rel);
  if (file.startsWith(config.webDir) && existsSync(file) && statSync(file).isDirectory()) {
    res.writeHead(302, { Location: `${rel}/`, ...SECURITY_HEADERS });
    return void res.end();
  }
  if (!file.startsWith(config.webDir) || !existsSync(file) || !statSync(file).isFile()) {
    throw new HttpError(404, "not found");
  }
  res.writeHead(200, {
    "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
    ...SECURITY_HEADERS,
  });
  createReadStream(file).pipe(res);
}

// ---------- event stream (SSE) ----------

// ---------- other origins (CORS) ----------

/**
 * Lets a web front end of an allowed origin (CCAAS_CORS_ORIGINS) read the answer. Such a
 * front end sends its token in the Authorization header; cookies are not part of this,
 * so Access-Control-Allow-Credentials is never sent. Returns true when the request was
 * a preflight and has been answered.
 */
function cors(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = req.headers.origin;
  const preflight = req.method === "OPTIONS" && req.headers["access-control-request-method"] !== undefined;
  const allowed = origin !== undefined && (config.corsOrigins.includes("*") || config.corsOrigins.includes(origin) || originIsRegistered(origin));
  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, Content-Length");
  }
  if (!preflight) return false;
  if (!allowed) throw new HttpError(403, "this origin is not allowed to call the API (it is not in CCAAS_CORS_ORIGINS and not the domain of a registered application)", "origin_not_allowed");
  res.writeHead(204, {
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Last-Event-ID, Cache-Control",
    "Access-Control-Max-Age": "600",
    // Chrome asks this before a public page may call a server on a private network or this machine.
    ...(req.headers["access-control-request-private-network"] ? { "Access-Control-Allow-Private-Network": "true" } : {}),
  });
  res.end();
  return true;
}

function streamEvents(req: IncomingMessage, res: ServerResponse, id: string, after: number): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (name: string, data: unknown, seq?: number) => {
    res.write(`${seq !== undefined ? `id: ${seq}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Subscribe first and buffer, then replay the log, so nothing falls between the two.
  let replaying = true;
  let sent = after;
  const buffered: LiveMessage[] = [];
  const deliver = (m: LiveMessage) => {
    if (m.kind === "event") {
      if (m.event.seq <= sent) return;
      sent = m.event.seq;
      send("event", m.event, m.event.seq);
    } else if (m.kind === "delta") send("delta", m.data);
    else if (m.kind === "meta") send("meta", m.meta);
    else { send("deleted", {}); res.end(); }
  };
  const unsubscribe = subscribe(id, (m) => (replaying ? buffered.push(m) : deliver(m)));
  for (const event of readEvents(id, after)) deliver({ kind: "event", event });
  send("meta", getSession(id));
  replaying = false;
  for (const m of buffered) deliver(m);
  send("ready", { lastSeq: sent });

  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
  req.on("close", () => { clearInterval(heartbeat); unsubscribe(); });
}

/** Resolves when the turn that is running on this session ends; returns its events. */
function waitForTurn(id: string, fromSeq: number, signal: AbortSignal): Promise<{ events: StoredEvent[]; deleted: boolean }> {
  return new Promise((resolve) => {
    const events: StoredEvent[] = [];
    let deleted = false;
    const done = () => { unsubscribe(); resolve({ events, deleted }); };
    const unsubscribe = subscribe(id, (m) => {
      if (m.kind === "deleted") { deleted = true; return done(); }
      if (m.kind !== "event" || m.event.seq <= fromSeq) return;
      events.push(m.event);
      if (m.event.type === "turn_end") done();
    });
    signal.addEventListener("abort", done);
  });
}

// ---------- API ----------

/** ?since= as an ISO time, or ?days= as so many days back from now. */
function sinceParam(url: URL): string | undefined {
  const since = url.searchParams.get("since");
  if (since) {
    const t = Date.parse(since);
    if (!Number.isFinite(t)) throw new HttpError(400, "since must be a time, for example 2026-12-01T00:00:00Z", "invalid_since");
    return new Date(t).toISOString();
  }
  const days = Number(url.searchParams.get("days"));
  return Number.isFinite(days) && days > 0 ? new Date(Date.now() - Math.min(days, 3660) * 86_400_000).toISOString() : undefined;
}

/**
 * Everything an admin token may ask for (admin.ts). A list of its own, so that a route added
 * for the owner is never open to it by accident; every answer is put together field by field,
 * without user tokens, track-ids, prompts or keys.
 */
async function admin(req: IncomingMessage, res: ServerResponse, url: URL, who: Identity, method: string, parts: string[]): Promise<void> {
  const route = `${method} /${parts.slice(1).join("/")}`;
  let detail: unknown;
  res.on("finish", () => recordAdmin({ by: who.id, name: who.name, action: route.slice(0, 200), status: res.statusCode, from: callerAddress(req) || undefined, detail }));
  // Only these narrow a sum: a user token or a search must not be looked up through one.
  const filter = { application: url.searchParams.get("application") ?? undefined, since: sinceParam(url) };

  if (route === "GET /whoami") return json(res, 200, { client: who, application: null, topUpFor: null });
  if (route === "GET /status") {
    const claude = await claudeStatus();
    return json(res, 200, {
      version: VERSION, apiVersion: API_VERSION,
      claude: { version: claude.version ?? null, loggedIn: claude.loggedIn },
      testMode: config.testMode, credentialKind: credentialKind(),
      sandbox: { on: sandboxOn(), problem: sandboxStatus().problem ?? null },
      running: runningCount(), waiting: queuedTasks(),
      warnings: [...filterWarnings],
    });
  }
  if (route === "GET /applications") {
    return json(res, 200, {
      applications: listApplications().map((a) => ({
        name: a.name, title: a.title ?? null, enabled: a.enabled, source: a.source ?? null, balances: a.balances ?? "ccaas",
        dailyUsd: a.dailyUsd ?? null, spentTodayUsd: costSince(a.name, startOfDay().toISOString()), busy: anyLive(a.name), updatedAt: a.updatedAt,
        requests: Object.fromEntries(Object.entries(a.requests).map(([name, r]) => [name, { credit: r.credit, model: r.model, effort: r.effort ?? null, limits: r.limits ?? null }])),
      })),
      problems: fileReports.filter((r) => !r.ok),
    });
  }
  if (parts[1] === "applications" && parts[2] && parts[3] === "daily-cap" && parts.length === 4 && method === "PUT") {
    const name = decodeURIComponent(parts[2]);
    const { dailyUsd } = await readJson(req);
    // Taking the cap away altogether is left to the owner's login.
    if (typeof dailyUsd !== "number") throw new HttpError(400, "dailyUsd must be a number of dollars; only the owner's login takes a cap away", "invalid_application");
    const before = getApplication(name)?.dailyUsd ?? null;
    const app = setDailyCap(name, dailyUsd);
    detail = { before, dailyUsd };
    return json(res, 200, { application: app.name, before, dailyUsd: app.dailyUsd });
  }
  if (route === "GET /prices") return json(res, 200, { prices: listPrices() });
  if (route === "GET /runs/summary") return json(res, 200, { summary: summarizeRuns(filter) });
  if (route === "GET /runs/totals") return json(res, 200, { totals: runTotals(filter, url.searchParams.get("by") === "request") });
  if (route === "GET /refusals") return json(res, 200, { refusals: listRefusals(filter) });
  if (route === "GET /backups") return json(res, 200, { keep: config.backupKeep, hour: config.backupHour, backups: listBackups() });
  if (route === "POST /backups") {
    // Backups by hand push out older ones, so an admin token may make one every ten minutes.
    const newest = listBackups().find((b) => b.kind === "manual");
    if (newest && Date.now() - Date.parse(newest.createdAt) < 600_000) throw new HttpError(429, `the backup ${newest.name} is less than ten minutes old`, "too_soon");
    const backup = await makeBackup("manual");
    detail = { backup: backup.name };
    return json(res, 201, { backup });
  }
  if (route === "GET /admin-log") return json(res, 200, { entries: readAdminLog(intParam(url, "limit", 50, 1, 1000)) });
  throw new HttpError(403, "an admin token cannot do this", "admin_only");
}

/** Reads the application files (CCAAS_APPS_DIR): when the server starts, and again on POST /applications/reload. */
function readAppFiles(): FileReport[] {
  if (!config.appsDir) return [];
  fileReports = syncApplicationFiles(config.appsDir, (name, key) => setClientTokenSecret(`app:${name}`, key).id);
  // A key is never logged.
  for (const r of fileReports) console[r.ok ? "log" : "error"](`Application file ${r.file}${r.application ? ` (${r.application})` : ""}: ${r.ok ? r.message : `NOT USED. ${r.message}`}`);
  return fileReports;
}
function warnOfModels(): void {
  for (const app of listApplications()) if (app.enabled) for (const w of modelWarnings(app.requests)) console.warn(`Application ${app.name}: ${w}`);
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? "GET";
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "v1", ...]
  if (parts[1] === API_VERSION) parts.splice(1, 1); // /api/… without a version means the same
  if (cors(req, res)) return;
  const route = `${method} /${parts.slice(1).join("/")}`;
  const ip = req.socket.remoteAddress ?? "?";

  const https = req.headers["x-forwarded-proto"] === "https";
  if (route === "GET /health") {
    return json(res, 200, { ok: true, version: VERSION, apiVersion: API_VERSION, emailLogin: emailLoginEnabled() });
  }

  if (route === "POST /login") {
    const body = await readJson(req);
    const found = identifyToken(body.token);
    if (found?.kind === "admin") throw new HttpError(403, "an admin token is for ./ccaas remote, not for the console", "admin_only");
    if (!found) {
      if (recordLoginFailure(ip)) {
        await new Promise((r) => setTimeout(r, 1000));
        throw new HttpError(429, "too many wrong tokens, slow down", "too_many_attempts");
      }
      throw new HttpError(401, "wrong token", "wrong_token");
    }
    return json(res, 200, { ok: true }, { "Set-Cookie": loginCookie(String(body.token), 60 * 60 * 24 * 30, https) });
  }
  if (route === "POST /login/email") {
    // The answer is the same whether or not the address is the owner's.
    const email = optString((await readJson(req)).email, "email");
    if (emailLoginEnabled() && email) {
      await requestLoginLink(email).catch((err) => console.error("could not send the login mail:", err));
    }
    return json(res, 200, { ok: true });
  }
  if (route === "POST /login/code") {
    const body = await readJson(req);
    if (!redeemLoginCode(body.code)) {
      if (recordLoginFailure(ip)) await new Promise((r) => setTimeout(r, 1000));
      throw new HttpError(401, "this login link is wrong, used already, or older than 15 minutes", "wrong_code");
    }
    const login = issueToken();
    return json(res, 200, { ok: true, ...login }, { "Set-Cookie": loginCookie(login.token, ISSUED_TTL_SEC, https) });
  }
  if (route === "POST /logout") {
    revokeToken(requestToken(req));
    return json(res, 200, { ok: true }, { "Set-Cookie": loginCookie("", 0, https) });
  }

  const who = identify(req);
  if (!who) throw new HttpError(401, "login required", "unauthorized");
  if (who.kind === "admin") return admin(req, res, url, who, method, parts);
  /** Recorded on what this request creates, so clients can be told apart afterwards. */
  const by = { id: who.id, name: who.name };
  /** A client token sees and reaches the sessions of its own space; the owner all of them. */
  const visible = (s: SessionMeta) => who.kind === "owner" || clientOf(s) === who.id;

  /** A session as this caller may see it: the owner's login sees an application's task without its content (privacy.ts). */
  const seen = (s: SessionMeta) => (who.kind === "owner" ? forOwner(s) : s);

  /** The application this caller's token is the key of. Such a caller sends tasks and reads what they made, nothing else. */
  const keyOf = who.kind === "client" ? applicationOfToken(who.id) : undefined;
  /** The application this caller's token is the top-up key of. Such a caller adds credit after a payment, nothing else. */
  const topupOf = who.kind === "client" ? topupApplicationOfToken(who.id) : undefined;
  if (route === "GET /whoami") return json(res, 200, { client: who, application: keyOf?.name ?? null, topUpFor: topupOf?.name ?? null });
  const fromAddress = callerAddress(req);
  /** An application's calls count only while it is switched on and when they come from a place in its domain. */
  const gate = async (app: Application): Promise<void> => {
    calledFor.set(req, app.name);
    if (!app.enabled) throw new HttpError(403, `the application ${app.name} is switched off`, "application_disabled");
    if (!(await comesFromDomain(app, fromAddress, req.headers.origin))) {
      throw new HttpError(403, `calls for the application ${app.name} may not come from ${fromAddress || "this address"}${req.headers.origin ? ` (origin ${String(req.headers.origin).slice(0, 200)})` : ""}`, "domain_not_allowed");
    }
  };
  if (topupOf) {
    await gate(topupOf);
    if (parts[1] !== "quotas" || (method !== "GET" && route !== "POST /quotas")) {
      throw new HttpError(403, "a top-up key adds credit after a payment (POST /quotas) and reads balances; it cannot do this", "topup_only");
    }
  }
  if (keyOf) {
    // Every call with an application's key is held to this, the reading ones too.
    await gate(keyOf);
    if (parts[1] !== "tasks" && method !== "GET") {
      throw new HttpError(403, "an application key sends tasks (POST /tasks) and reads their results; it cannot do this", "tasks_only");
    }
  }

  // The application registry: which programs may send tasks, and what each may ask for. Only the owner changes it.
  if (parts[1] === "applications") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can manage applications", "owner_required");
    if (route === "GET /applications") return json(res, 200, { applications: listApplications().map((a) => ({ ...a, spentTodayUsd: costSince(a.name, startOfDay().toISOString()), busy: anyLive(a.name) })), files: { folder: config.appsDir ?? null, problems: fileReports.filter((r) => !r.ok) } });
    // Reads the application files again, so that a changed file needs no restart. Runs go on.
    if (route === "POST /applications/reload") {
      if (!config.appsDir) throw new HttpError(409, "this server reads no application files (CCAAS_APPS_DIR)", "no_application_files");
      const files = readAppFiles();
      warnOfModels();
      return json(res, 200, { files });
    }
    if (route === "POST /applications") {
      const body = await readJson(req);
      let key: string | undefined;
      const application = createApplication(body, (name) => {
        const tokenName = `app:${name}`;
        if (listClientTokens().some((t) => t.name === tokenName)) throw new HttpError(409, `there is already a token named ${tokenName}; revoke it first`, "name_taken");
        if (listClientTokens().length >= MAX_CLIENT_TOKENS) throw new HttpError(409, `no more than ${MAX_CLIENT_TOKENS} tokens`, "too_many_tokens");
        const made = createClientToken(tokenName);
        key = made.secret;
        return made.token.id;
      });
      // The key is shown this once; only its hash is kept.
      return json(res, 201, { application, key });
    }
    if (parts[2] && parts[3] === "credit-rate" && parts.length === 4 && req.method === "PUT") {
      // What one credit of the application is worth in dollars: an owner's setting, kept
      // also for an application defined by a file.
      if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can set a credit rate", "owner_required");
      const body = await readJson(req);
      const usd = body.creditUsd === null ? undefined : body.creditUsd;
      return json(res, 200, { application: setCreditRate(decodeURIComponent(parts[2]), usd as number | undefined) });
    }
    // Who keeps the balances of the application's users. Changed only while nothing of it runs,
    // so that no credit is set aside on one side and charged on the other.
    if (parts[2] && parts[3] === "balances" && parts.length === 4 && req.method === "PUT") {
      const name = decodeURIComponent(parts[2]);
      const body = await readJson(req);
      if (anyLive(name)) throw new HttpError(409, `requests of ${name} are running or waiting: wait until they are done and try again`, "requests_running");
      return json(res, 200, { application: setBalances(name, body.balances as "application" | "ccaas") });
    }
    if (parts[2] && parts[3] === "daily-cap" && parts.length === 4 && req.method === "PUT") {
      // The most the application's runs may cost in a day: an owner's setting, kept also for an application defined by a file.
      if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can set a daily cap", "owner_required");
      const body = await readJson(req);
      const usd = body.dailyUsd === null ? undefined : body.dailyUsd;
      return json(res, 200, { application: setDailyCap(decodeURIComponent(parts[2]), usd as number | undefined) });
    }
    if (parts[2] && parts[3] === "key" && parts.length === 4 && method === "POST") {
      // A new key for the application: the one it had stops working at once.
      const app = getApplication(decodeURIComponent(parts[2]));
      if (!app) throw new HttpError(404, "no such application", "application_not_found");
      if (app.source === "file") throw new HttpError(409, `the application ${app.name} is defined by a file: its key is the one the deployment gives it`, "defined_by_file");
      // The same token gets a new secret: its id stays, and with it the application's space,
      // so its tasks, conversations and files go on as before. Only the old key stops working.
      const key = rotateClientToken(app.tokenId, `app:${app.name}`);
      return json(res, 201, { application: getApplication(app.name), key });
    }
    if (parts[2] && parts[3] === "topup-key" && parts.length === 4) {
      // The key the application's server uses to add credit after it took a payment.
      // Making one again replaces the one before, which stops working.
      const app = getApplication(decodeURIComponent(parts[2]));
      if (!app) throw new HttpError(404, "no such application", "application_not_found");
      const drop = (id: string | undefined) => { if (id) { revokeClientToken(id); stopWorker(id); } };
      if (method === "POST") {
        const tokenName = `topup:${app.name}`;
        drop(app.topupTokenId);
        if (listClientTokens().some((t) => t.name === tokenName)) throw new HttpError(409, `there is already a token named ${tokenName}; revoke it first`, "name_taken");
        if (listClientTokens().length >= MAX_CLIENT_TOKENS) throw new HttpError(409, `no more than ${MAX_CLIENT_TOKENS} tokens`, "too_many_tokens");
        const made = createClientToken(tokenName);
        setTopupToken(app.name, made.token.id);
        // Shown this once; only its hash is kept.
        return json(res, 201, { application: getApplication(app.name), key: made.secret });
      }
      if (method === "DELETE") {
        drop(setTopupToken(app.name, undefined));
        return json(res, 200, { ok: true, application: getApplication(app.name) });
      }
      throw new HttpError(404, "not found");
    }
    if (parts[2] && parts.length === 3) {
      let name: string;
      try { name = checkedName(decodeURIComponent(parts[2])); } catch { throw new HttpError(404, "no such application", "application_not_found"); }
      if (method === "GET") {
        const application = getApplication(name);
        if (!application) throw new HttpError(404, "no such application", "application_not_found");
        return json(res, 200, { application });
      }
      if (method === "PUT") return json(res, 200, { application: replaceApplication(name, await readJson(req)) });
      if (method === "DELETE") {
        const gone = deleteApplication(name);
        if (!gone) throw new HttpError(404, "no such application", "application_not_found");
        // Its key stops working with it, and its tasks go with it: their runs are stopped and
        // its space (conversations, working folders) is emptied. Its credit, ledger and record
        // of runs stay, for the owner's accounts (DELETE /records/:name removes them).
        revokeClientToken(gone.tokenId);
        if (gone.topupTokenId) { revokeClientToken(gone.topupTokenId); stopWorker(gone.topupTokenId); }
        const tasks = await purgeSpace(gone.tokenId);
        stopWorker(gone.tokenId);
        return json(res, 200, { ok: true, deletedTasks: tasks });
      }
    }
    throw new HttpError(404, "not found");
  }

  // Client tokens: one per named client. Only the owner makes, lists and revokes them.
  if (parts[1] === "tokens") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can manage tokens", "owner_required");
    if (route === "GET /tokens") return json(res, 200, { tokens: listClientTokens().map((t) => ({ ...t, application: applicationOfToken(t.id)?.name, topUpFor: topupApplicationOfToken(t.id)?.name })) });
    if (route === "POST /tokens") {
      const name = optString((await readJson(req)).name, "name")?.trim();
      if (!name || name.length > 60) throw new HttpError(400, "name is required, up to 60 characters");
      const tokens = listClientTokens();
      if (tokens.some((t) => t.name === name)) throw new HttpError(409, `there is already a token named ${name}`, "name_taken");
      if (tokens.length >= MAX_CLIENT_TOKENS) throw new HttpError(409, `no more than ${MAX_CLIENT_TOKENS} tokens`, "too_many_tokens");
      return json(res, 201, createClientToken(name));
    }
    if (method === "DELETE" && parts[2] && parts.length === 3) {
      const topsUp = topupApplicationOfToken(parts[2]);
      if (topsUp) throw new HttpError(409, `this token is the top-up key of the application ${topsUp.name}; remove it there (DELETE /applications/${topsUp.name}/topup-key)`, "application_key");
      const used = applicationOfToken(parts[2]);
      if (used) throw new HttpError(409, `this token is the key of the application ${used.name}; delete the application instead`, "application_key");
      if (!revokeClientToken(parts[2])) throw new HttpError(404, "no such token", "token_not_found");
      stopWorker(parts[2]);
      return json(res, 200, { ok: true });
    }
    throw new HttpError(404, "not found");
  }

  // Admin tokens, for ./ccaas remote, and the record of what was done with them.
  if (parts[1] === "admin-tokens" || parts[1] === "admin-log") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can manage admin tokens", "owner_required");
    if (route === "GET /admin-log") return json(res, 200, { entries: readAdminLog(intParam(url, "limit", 50, 1, 1000)) });
    if (route === "GET /admin-tokens") return json(res, 200, { tokens: listAdminTokens() });
    if (route === "POST /admin-tokens") {
      const body = await readJson(req);
      const name = optString(body.name, "name")?.trim();
      if (!name || name.length > 60) throw new HttpError(400, "name is required, up to 60 characters");
      const days = body.days ?? ADMIN_DAYS;
      if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_ADMIN_DAYS) throw new HttpError(400, `days must be a whole number from 1 to ${MAX_ADMIN_DAYS}`);
      if (listAdminTokens().some((t) => t.name === name)) throw new HttpError(409, `there is already an admin token named ${name}`, "name_taken");
      if (listAdminTokens().length >= MAX_ADMIN_TOKENS) throw new HttpError(409, `no more than ${MAX_ADMIN_TOKENS} admin tokens`, "too_many_tokens");
      const made = createAdminToken(name, days as number);
      recordAdmin({ by: "owner", name: "owner", action: "made an admin token", status: 201, detail: { id: made.token.id, name } });
      return json(res, 201, made);
    }
    if (method === "DELETE" && parts[2] && parts.length === 3) {
      if (!revokeAdminToken(parts[2])) throw new HttpError(404, "no such admin token", "token_not_found");
      recordAdmin({ by: "owner", name: "owner", action: "revoked an admin token", status: 200, detail: { id: parts[2] } });
      return json(res, 200, { ok: true });
    }
    throw new HttpError(404, "not found");
  }

  // The quota manager: credit per application and user token. The owner tops up; an application's key may look at its own users.
  if (parts[1] === "quotas") {
    const ownApp = keyOf ?? topupOf;
    if (who.kind !== "owner" && !ownApp) throw new HttpError(403, "only the owner's login can manage quotas", "owner_required");
    const application = ownApp ? ownApp.name : url.searchParams.get("application") ?? undefined;
    const userToken = url.searchParams.get("userToken") ?? undefined;
    const search = url.searchParams.get("search")?.trim().slice(0, 200) || undefined;
    // ?registered=1 leaves out the credit of applications that were deleted: it stays on record.
    const applications = url.searchParams.get("registered") === "1" && application === undefined ? listApplications().map((a) => a.name) : undefined;
    // What runs cost is for the owner and the application's own key, as on GET /runs: a top-up key reads balances and the ledger only.
    const mayReadRuns = who.kind === "owner" || keyOf !== undefined;
    const whole = (name: string) => { const v = url.searchParams.get(name); if (v === null) return undefined; const n = Number.parseInt(v, 10); return Number.isSafeInteger(n) && n >= 0 ? n : undefined; };
    if (route === "GET /quotas") {
      // With ?limit= the answer is one page of a list that may be long, with its total.
      const limit = whole("limit");
      if (limit === undefined || userToken !== undefined) return json(res, 200, { quotas: listQuotas(application, userToken) });
      const sort = url.searchParams.get("sort") ?? "recent";
      if (!["recent", "most", "least", "token"].includes(sort)) throw new HttpError(400, "sort is recent, most, least or token", "invalid_sort");
      const page = pageOfQuotas({ application, applications, search }, sort as "recent", Math.min(Math.max(limit, 1), 200), whole("offset") ?? 0);
      // ?use=1, for one application: what each user on the page did since ?since=.
      if (url.searchParams.get("use") !== "1" || application === undefined || !mayReadRuns) return json(res, 200, page);
      const use = useByUser(application, page.quotas.map((q) => q.userToken), sinceParam(url));
      return json(res, 200, { ...page, quotas: page.quotas.map((q) => ({ ...q, use: use.get(q.userToken) ?? null })) });
    }
    if (route === "GET /quotas/totals") {
      // The ledger of one application or one of its users, summed by kind of line.
      if (application === undefined) throw new HttpError(400, "application is required", "application_required");
      return json(res, 200, { application, userToken: userToken ?? null, totals: ledgerTotals({ application, userToken, since: sinceParam(url) }) });
    }
    if (route === "GET /quotas/ledger") {
      const limit = Math.min(Math.max(whole("limit") || 100, 1), 1000);
      const kind = url.searchParams.get("kind") ?? undefined;
      if (kind !== undefined && !["topup", "spent", "returned", "refused"].includes(kind)) throw new HttpError(400, "kind is topup, spent, returned or refused", "invalid_kind");
      const entries = readLedger({ application, applications, userToken, search, before: whole("before"), kind, since: sinceParam(url) }, limit);
      // ?runs=1, for one application: each spent or returned line comes with its run.
      return json(res, 200, { entries: url.searchParams.get("runs") === "1" && application !== undefined && mayReadRuns ? withRuns(application, entries) : entries });
    }
    if (route === "POST /quotas") {
      if (who.kind !== "owner" && !topupOf) throw new HttpError(403, "only the owner's login or the application's top-up key can top up", "owner_required");
      const body = await readJson(req);
      const note = optString(body.note, "note")?.slice(0, 200);
      const paymentId = optString(body.paymentId, "paymentId")?.trim();
      const kept = topupOf ?? (typeof body.application === "string" ? getApplication(body.application) : undefined);
      if (kept?.balances === "application") throw new HttpError(409, `${kept.name} keeps its users' balances itself; the ones here are frozen as they were when it took them over`, "balances_moved");
      if (paymentId !== undefined && (!paymentId || paymentId.length > 200)) throw new HttpError(400, "paymentId must be 1 to 200 characters", "invalid_quota");
      if (topupOf) {
        // The application's server, after it took a payment: credit for its own users only,
        // only added, and each payment once.
        if (body.application !== undefined && body.application !== topupOf.name) throw new HttpError(403, `this key tops up the application ${topupOf.name} only`, "topup_only");
        if (!paymentId) throw new HttpError(400, "paymentId is required: the id of the payment this credit is for. The same payment is counted once", "payment_id_required");
        if (!Number.isSafeInteger(body.credits) || (body.credits as number) <= 0) throw new HttpError(400, "credits must be a whole number above 0; only the owner takes credit back", "invalid_quota");
        return json(res, 200, topUpForPayment(topupOf.name, checkedUserToken(body.userToken), body.credits as number, paymentId, "payment", note));
      }
      const app = typeof body.application === "string" ? getApplication(body.application) : undefined;
      if (!app) throw new HttpError(404, "application is required: the name of a registered application", "application_not_found");
      if (paymentId) return json(res, 200, topUpForPayment(app.name, checkedUserToken(body.userToken), body.credits as number, paymentId, "manual", note));
      return json(res, 200, { quota: topUp(app.name, checkedUserToken(body.userToken), body.credits as number, "manual", note) });
    }
    throw new HttpError(404, "not found");
  }

  // The dispatch manager's side for the owner: the backends, the price table, and the record of runs.
  if (route === "GET /backends") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can see the backends", "owner_required");
    return json(res, 200, { backends: listBackends() });
  }
  if (parts[1] === "prices") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can see and set prices", "owner_required");
    if (route === "GET /prices") return json(res, 200, { prices: listPrices() });
    if (parts[2] && parts.length === 3) {
      const model = decodeURIComponent(parts[2]);
      if (method === "PUT") return json(res, 200, { price: setPrice(model, await readJson(req)) });
      if (method === "DELETE") {
        if (!resetPrice(model)) throw new HttpError(404, "the owner has set no price for this model", "price_not_found");
        return json(res, 200, { ok: true, price: listPrices().find((p) => p.model === model) ?? null });
      }
    }
    throw new HttpError(404, "not found");
  }
  // The records of applications that were deleted: their credit, ledger lines and runs stay
  // until the owner removes them here.
  if (parts[1] === "records") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can remove records", "owner_required");
    const registered = new Set(listApplications().map((a) => a.name));
    if (route === "GET /records") return json(res, 200, { applications: applicationsWithRecords().map((name) => ({ name, registered: registered.has(name) })) });
    if (parts.length === 3 && req.method === "DELETE") {
      const name = decodeURIComponent(parts[2]!);
      if (registered.has(name)) throw new HttpError(409, `${name} is registered: delete the application first`, "application_registered");
      const removed = forgetApplication(name);
      if (!removed.balances && !removed.ledger && !removed.runs) throw new HttpError(404, `no records of ${name}`, "not_found");
      return json(res, 200, { application: name, removed });
    }
    throw new HttpError(404, "not found");
  }
  // Calls that were refused before they became a run, by application and reason.
  if (route === "GET /refusals") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can see refused calls", "owner_required");
    return json(res, 200, { refusals: listRefusals({ application: url.searchParams.get("application") ?? undefined, since: sinceParam(url) }) });
  }
  if (parts[1] === "runs") {
    if (who.kind !== "owner" && !keyOf) throw new HttpError(403, "only the owner's login can see the record of runs", "owner_required");
    const filter = {
      application: keyOf ? keyOf.name : url.searchParams.get("application") ?? undefined,
      // ?registered=1 leaves out the runs of applications that were deleted.
      applications: !keyOf && url.searchParams.get("registered") === "1" && !url.searchParams.get("application") ? listApplications().map((a) => a.name) : undefined,
      request: url.searchParams.get("request") ?? undefined,
      userToken: url.searchParams.get("userToken") ?? undefined,
      outcome: url.searchParams.get("outcome") ?? undefined,
      since: sinceParam(url),
      search: url.searchParams.get("search")?.trim().slice(0, 200) || undefined,
      // ?blocked=1: only runs that the sandbox refused something (network_blocked).
      blocked: url.searchParams.get("blocked") === "1" || undefined,
    };
    if (filter.outcome !== undefined && !/^[a-z_]{1,40}$/.test(filter.outcome)) throw new HttpError(400, "outcome is completed, over_limit, timed_out or other", "invalid_outcome");
    const number = (name: string, fallback: number | undefined, max: number) => {
      const n = Number.parseInt(url.searchParams.get(name) ?? "", 10);
      return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
    };
    if (route === "GET /runs") {
      const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "", 10) || 0);
      return json(res, 200, { runs: readRuns(filter, number("limit", 100, 1000)!, offset), total: countRuns(filter) });
    }
    // Sums for each application and model: how runs ended, credits charged, cost and tokens.
    if (route === "GET /runs/totals") return json(res, 200, { totals: runTotals(filter, url.searchParams.get("by") === "request") });
    if (route === "GET /runs/summary") return json(res, 200, { summary: summarizeRuns(filter, number("last", undefined, 100_000)) });
    throw new HttpError(404, "not found");
  }

  // Backups of the data folder (backup.ts). Only the owner makes and lists them.
  if (parts[1] === "backups") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can make and list backups", "owner_required");
    if (route === "GET /backups") return json(res, 200, { folder: config.backupDir, keep: config.backupKeep, hour: config.backupHour, backups: listBackups() });
    if (route === "POST /backups") return json(res, 201, { backup: await makeBackup("manual") });
    throw new HttpError(404, "not found");
  }

  if (route === "GET /status") {
    return json(res, 200, {
      version: VERSION,
      apiVersion: API_VERSION,
      claude: await claudeStatus(),
      defaults: { permissionMode: config.permissionMode, model: config.model ?? null },
      permissionModes: PERMISSION_MODES,
      clientNotes: CLIENT_NOTES,
      models: MODELS,
      // Connectors belong to the owner's claude.ai account; a client's turns have none.
      // The account's connectors (named "claude.ai ...") need the login in the session's reach.
      connectors: who.kind === "owner" ? knownConnectors().filter((c) => loginMode() !== "shielded" || !c.name.startsWith("claude.ai ")) : [],
      workspaceRoot: spaceOf(who).workspaceRoot,
      isolation: {
        // Claude Code runs as a user of its own, shut out of the server's data (tokens, logs).
        separateUser: separated(),
        // Each client token has a user, home and workspace of its own, and sees only its own sessions.
        clientSpaces: separated(),
        // Where the Claude credential is: "shielded" (no turn can read it), "direct" (the owner's
        // sessions hold the login, clients do not), "none" (every turn holds it).
        credential: loginMode(),
      },
      // Test mode: requests of applications may run on a subscription login (CCAAS_TEST_MODE=1).
      testMode: config.testMode,
      // What pays for model calls: "api-key", "subscription" or "cloud".
      credentialKind: credentialKind(),
      // The sandbox around runs of applications: whether it is on, and if not, why.
      // "refused": requests of applications are refused (sandbox_unavailable); the owner is told why.
      sandbox: { on: sandboxOn(), refused: sandboxProblem() !== undefined, problem: who.kind === "owner" ? sandboxStatus().problem : undefined },
      // Things the owner should know about the setup, such as the address filter behind a proxy.
      warnings: who.kind === "owner" ? [...filterWarnings] : [],
    });
  }

  // A key for the gateway, for a Claude Code that the owner starts by hand in the container
  // (./ccaas claude). It is good for 12 hours or until the server restarts.
  if (route === "POST /gateway/keys") {
    if (who.kind !== "owner") throw new HttpError(403, "only the owner's login can ask for a gateway key", "owner_required");
    if (!usesGateway(ownerSpace())) throw new HttpError(409, "the owner's Claude Code holds its own login: no gateway key is needed", "gateway_not_used");
    const expiresAt = Date.now() + 12 * 3600_000;
    return json(res, 201, { env: gatewayEnv(issueKey({ space: "owner", expiresAt })), expiresAt: new Date(expiresAt).toISOString() });
  }

  if (route === "GET /usage") {
    const tz = Number(url.searchParams.get("tz")) || 0;
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 30, 1), 366);
    return json(res, 200, { days: usageByDay(Math.max(-900, Math.min(900, tz)), days, who.kind === "owner" ? undefined : who.id) });
  }

  if (route === "GET /sessions") {
    // ?application=<name> narrows to the sessions of one application; an empty one, to those of none.
    const of = url.searchParams.get("application");
    const shown = of === null ? visible : (m: SessionMeta) => visible(m) && (of === "" ? !m.application : m.application === of);
    const page = pageSessions(intParam(url, "limit", 100, 1, 500), url.searchParams.get("cursor") || undefined, shown);
    if (!page) throw new HttpError(400, "cursor is not one this server gave out", "invalid_cursor");
    return json(res, 200, { ...page, sessions: page.sessions.map(seen) });
  }

  // Every tool approval that is waiting for an answer, over all sessions.
  if (route === "GET /permissions") {
    return json(res, 200, { permissions: openPermissions().filter((p) => { const s = getSession(p.sessionId); return s !== undefined && visible(s) && !(who.kind === "owner" && closedToOwner(s)); }) });
  }

  if (route === "POST /sessions") {
    const body = await readJson(req);
    const space = spaceOf(who);
    const session = createSession({
        title: optString(body.title, "title"),
        model: checkedModel(body.model),
        permissionMode: checkedMode(body.permissionMode),
        systemPrompt: checkedPrompt(body.systemPrompt),
        disabledConnectors: checkedConnectors(body.disabledConnectors),
        clientNote: checkedNote(body.clientNote),
        cwd: await checkedFolder(space, body.cwd),
        createdBy: by,
        // Also without separate users (a development run): the API keeps clients to their own sessions.
        space: who.kind === "client" ? who.id : undefined,
        workspaceRoot: space.workspaceRoot,
    });
    try { await makeFolder(space, session.cwd); } catch (err) { deleteSession(session.id); throw err; }
    return json(res, 201, { session });
  }

  // ---------- tasks: one call in, one reply out, both named by the caller's track-id ----------
  if (parts[1] === "tasks") {
    // Whose tasks: the application the caller's key belongs to, or, for the owner, the one named.
    const admit = async (name: unknown): Promise<Application> => {
      let app = keyOf;
      if (who.kind === "owner") {
        if (typeof name !== "string" || !name) throw new HttpError(400, "application is required: the name of a registered application", "application_required");
        app = getApplication(name);
      }
      if (!app) throw new HttpError(403, who.kind === "owner" ? `no application named ${String(name).slice(0, 60)} is registered` : "this token is not the key of a registered application", "application_not_registered");
      if (who.kind === "owner") await gate(app);
      return app;
    };
    // The owner may also look at and delete tasks from before there was a registry: those have no application.
    const named = url.searchParams.get("application");
    const scope = route === "POST /tasks" || (who.kind === "owner" && !named) ? undefined : await admit(named);
    const scopeId = (app: Application | undefined) => app?.tokenId ?? "owner";
    const mine = (app: Application | undefined) => (s: SessionMeta) => s.trackId !== undefined && (clientOf(s) ?? "owner") === scopeId(app);
    const find = (app: Application | undefined, trackId: string) => listSessions().find((s) => mine(app)(s) && s.trackId === trackId);
    // From the task's record only: a list of tasks never reads the event logs.
    const describe = (s: SessionMeta) => {
      const last = lastTurn(s.id);
      return {
        trackId: s.trackId, callId: s.callId, application: s.application ?? null, request: s.request ?? null, userToken: s.userToken || null,
        sessionId: s.id, status: s.status, turns: s.turns, queued: s.pending ?? 0, model: s.model ?? null, createdAt: s.createdAt, updatedAt: s.updatedAt,
        totalCostUsd: s.totalCostUsd,
        // The last finished request of this track-id; for the owner's login without the reply.
        last: who.kind === "owner" && closedToOwner(s) ? withoutContent(last) : last,
      };
    };

    if (route === "GET /tasks") {
      // The owner without ?application= gets the tasks of every application.
      const shown = who.kind === "owner" && !named ? (s: SessionMeta) => s.trackId !== undefined : mine(scope);
      return json(res, 200, { tasks: listSessions().filter(shown).map(describe), running: listSessions().filter((s) => s.status === "running").length, limit: config.maxConcurrentTurns, queued: queuedTasks() });
    }

    if (route === "DELETE /tasks") {
      // Everything of one end user of an application: each task whose last request was for that user token.
      if (!scope) throw new HttpError(400, "application is required: the name of a registered application", "application_required");
      const userToken = checkedUserToken(url.searchParams.get("userToken") ?? undefined, true);
      const theirs = listSessions().filter((s) => mine(scope)(s) && s.userToken === userToken);
      for (const s of theirs) await purgeSession(s);
      return json(res, 200, { ok: true, application: scope.name, userToken, deletedTasks: theirs.length });
    }

    if (route === "POST /tasks") {
      if (isStopping()) throw new HttpError(503, "the server is stopping: it lets the running runs finish and starts no new ones. Try again in a minute", "server_stopping");
      const body = await readJson(req);
      // The registry first: an undefined call is refused before anything else is looked at.
      const app = await admit(body.application ?? named);
      const requestName = optString(body.request, "request");
      const def = requestName !== undefined && Object.hasOwn(app.requests, requestName) ? app.requests[requestName] : undefined;
      if (!requestName || !def) {
        throw new HttpError(403, `${requestName ? `${requestName.slice(0, 60)} is not a request of the application ${app.name}` : "request is required"}; its requests are: ${Object.keys(app.requests).join(", ")}`, "request_not_allowed");
      }
      // A request always runs on its own model; a call may name it, but not another.
      const model = def.model;
      const asked = "model" in body ? checkedModel(body.model) : undefined;
      if (asked && asked !== model) throw new HttpError(400, `the request ${requestName} always runs on ${model}. A request for another model is another request in the application's definition`, "model_fixed");
      // The dispatch manager: the model decides which backend runs the request.
      const backend = backendFor(model);
      if (!backend) throw new HttpError(501, `no backend serves the model ${model} yet; the backends are: ${listBackends().map((b) => b.name).join(", ")}`, "no_backend");
      for (const field of ["systemPrompt", "permissionMode"]) {
        if (field in body) throw new HttpError(400, `${field} is set by the registered request, not by the caller`, "set_by_registry");
      }
      const trackId = checkedTrackId(body.trackId ?? req.headers["x-track-id"]);
      res.setHeader("X-Track-Id", trackId);
      // A request is a question in words (`text`), a fixed format (`input`, any JSON), or both.
      const words = optString(body.text, "text")?.trim();
      const input = body.input === undefined || body.input === null ? undefined : JSON.stringify(body.input, null, 2);
      if (input && input.length > 500_000) throw new HttpError(413, "input is too large");
      // A request with a format: the input must fit it, before a task exists or credit is touched.
      if (def.input) {
        const problem = body.input === undefined || body.input === null ? `input is required for the request ${requestName}` : inputProblem(def.input, body.input);
        if (problem) throw new HttpError(400, `${problem} (the format of ${requestName} is in the application's definition)`, "invalid_input");
        if (def.text === false && words) throw new HttpError(400, `the request ${requestName} takes its input only; text is not allowed`, "invalid_input");
      }
      const text = [words, input].filter(Boolean).join("\n\n");
      if (!text) throw new HttpError(400, "text or input is required");
      // How the request runs is the registry's word.
      // An application that keeps its users' balances itself names no user: CCaaS charges nothing,
      // and what keeps things apart is the task. Its calls are numbered within the task.
      const byTask = app.balances === "application";
      if (byTask && body.userToken !== undefined) throw new HttpError(400, `${app.name} keeps its users itself: a call names the task (trackId), and no userToken`, "user_token_not_taken");
      if (!byTask && (body.callId !== undefined || body.continue !== undefined)) throw new HttpError(400, `callId and continue are for applications that keep their users' balances themselves`, "call_id_not_taken");
      if (body.continue !== undefined && typeof body.continue !== "boolean") throw new HttpError(400, "continue must be true or false");
      const userToken = byTask ? "" : checkedUserToken(body.userToken);
      const callId = checkedCallId(body.callId);
      const goesOn = byTask && body.continue === true;
      const price = byTask ? 0 : def.credit;
      const settings: Partial<SessionMeta> = { model, systemPrompt: def.systemPrompt, permissionMode: config.permissionMode, application: app.name, request: requestName, userToken, callId };

      // Same track-id: the same conversation goes on. `fresh` starts it over; the earlier
      // conversation is deleted with all its files.
      if ("fresh" in body && typeof body.fresh !== "boolean") throw new HttpError(400, "fresh must be true or false");
      let session = byTask ? listSessions().find((s) => mine(app)(s) && s.trackId === trackId && (goesOn ? !s.oneCall : s.oneCall && callId !== undefined && s.callId === callId)) : find(app, trackId);
      if (byTask && who.kind !== "owner" && callId !== undefined) {
        // The same call again: it is not run a second time unless it failed.
        if (isLive(app.name, trackId, callId)) return json(res, 202, { ok: true, trackId, callId, application: app.name, request: requestName, status: "running", duplicate: true });
        const before = lastRunOf(app.name, trackId, callId);
        if (before?.outcome === "completed") {
          const kept = session && (session.last?.callId === callId) ? session.last : undefined;
          return json(res, 200, {
            ok: true, trackId, callId, application: app.name, request: before.request, model: before.model, outcome: before.outcome, duplicate: true,
            // null with resultGone: the call completed, and its result was deleted since.
            result: kept?.result ?? null, resultGone: kept ? undefined : true, cost: before.cost, durationMs: before.durationMs, sessionId: before.sessionId,
          });
        }
        // Another try of a failed call starts from nothing.
        if (session?.oneCall) { void purgeSession(session); session = undefined; }
      }
      // A track-id belongs to the end user who first used it: another user's request never
      // goes on with that conversation, nor takes the task over.
      // A task made while the application kept its users itself has "" here and is nobody's: after
      // a switch back it is refused to every user, since CCaaS cannot tell whose it was.
      if (!byTask && session?.userToken !== undefined && session.userToken !== userToken) {
        throw new HttpError(409, `the track-id ${trackId} belongs to another end user of ${app.name}; use a track-id of this user's own`, "track_id_taken");
      }
      // Nor does the owner's login go on with an application's task (it would read the user's
      // conversation in the reply), or the application with one the owner's login tried.
      if (session && closedToOwner(session) !== (who.kind !== "owner")) {
        throw new HttpError(409, who.kind === "owner" ? `the track-id ${trackId} is a task of ${app.name} itself; use another one to try a request` : `the track-id ${trackId} was used by the owner's login to try a request; use another one`, "track_id_taken");
      }
      // Requests of applications are for end users, and a subscription login is for the owner's own use.
      if (!config.testMode && credentialKind() === "subscription") {
        throw new HttpError(503, "CCaaS runs on a Claude subscription login, which is not for end users: set ANTHROPIC_API_KEY, or switch test mode on (CCAAS_TEST_MODE=1) for trying it yourself", "api_key_required");
      }
      // Runs of applications are kept apart in the sandbox; without it they do not start.
      const unsafe = sandboxProblem();
      if (unsafe) throw new HttpError(503, unsafe, "sandbox_unavailable");
      if (session && body.fresh === true && session.status === "running") throw new HttpError(409, "this track-id is running a request; it cannot be started over now", "session_busy");
      const title = optString(body.title, "title");
      // The application's daily cap: once today's runs have cost it, no new request starts until tomorrow.
      if (app.dailyUsd !== undefined) {
        const day = startOfDay();
        const spent = costSince(app.name, day.toISOString());
        if (spent >= app.dailyUsd) {
          const tomorrow = new Date(day); tomorrow.setDate(day.getDate() + 1);
          throw new QuotaError(429, `${app.name} has used its daily cap: its runs today cost $${spent.toFixed(2)} of $${app.dailyUsd}. New requests start again at ${tomorrow.toISOString()}`, "daily_cap_reached", { dailyUsd: app.dailyUsd, spentUsd: spent, resetsAt: tomorrow.toISOString() });
        }
      }
      // The quota: the request's price is set aside now, or the call is refused (402) and no task is made.
      const hold: Hold = byTask ? noHold(app.name) : setAside(app.name, userToken, price, { request: requestName, trackId });
      const callEnded = callBegins(app.name, trackId, requestName, callId);
      let created: boolean;
      try {
        if (session && body.fresh === true) {
          // The record goes at once (purgeSession removes it before its first wait), the files after.
          void purgeSession(session);
          session = undefined;
        }
        created = !session;
        if (!session) {
          // Each end user has a space of their own: an operating-system user, a home and a workspace.
          // What the owner's login tries runs in another one, out of reach of the user's files.
          const space = endUserSpace(app.tokenId, who.kind === "owner" ? ownersTrial(byTask ? trackId : userToken) : byTask ? spaceOfTask(trackId) : userToken);
          session = createSession({
            title: title ?? trackId, ...settings, createdBy: by,
            space: separated() ? space.id : app.tokenId, client: app.tokenId, workspaceRoot: space.workspaceRoot, trackId,
            ownerTrial: who.kind === "owner" ? true : undefined,
            callId, oneCall: byTask && !goesOn ? true : undefined,
          });
          try { await makeFolder(space, session.cwd); } catch (err) { deleteSession(session.id); throw err; }
        } else updateMeta(session.id, settings);
      } catch (err) { callEnded(); hold.giveBack("not_started"); throw err; }
      const id = session.id;
      // What the request costs, what was charged for this run (0 unless it completed), and what the
      // user has left. Nothing of it for an application that keeps the balances itself.
      const charge = () => (byTask ? {} : { credit: price, charged: hold.settled()?.charged ?? 0, creditLeft: quotaOf(app.name, userToken).available });
      const ids = { trackId, callId, application: app.name, request: requestName, userToken: byTask ? undefined : userToken };

      const wait = !(body.wait === false || url.searchParams.get("wait") === "0");
      const since = Date.now();
      const abort = new AbortController();
      if (wait) res.on("close", () => { if (!res.writableFinished) abort.abort(); });
      // Listen before the turn starts, so that none of its events is missed.
      const events: StoredEvent[] = [];
      let ended: (() => void) | undefined;
      let deleted = false;
      const unsubscribe = subscribe(id, (m) => {
        if (m.kind === "deleted") { deleted = true; ended?.(); }
        else if (m.kind === "event") { events.push(m.event); if (m.event.type === "turn_end") ended?.(); }
      });
      // Until it starts, the request is counted as waiting, so that a restart can say it was lost.
      const pendingBy = (n: number) => { const s = getSession(id); if (s) updateMeta(id, { pending: Math.max(0, (s.pending ?? 0) + n) || undefined }); };
      pendingBy(1);
      const started = backend.start({ sessionId: id, text, by, signal: abort.signal });
      started.then(() => pendingBy(-1), () => pendingBy(-1));
      // Settling the credit does not depend on the caller still waiting: it is spent when
      // the work was done (the turn completed, or ran into its request's limit or the
      // server's time limit) and given back when it fails, is stopped or never starts. A task deleted while its request runs is charged: otherwise a caller could
      // read the answer as it comes and delete the task just before the end.
      {
        let startSeq: number | undefined;
        let startedAt: number | undefined;
        let gone = false;
        let recorded = false;
        const ends: StoredEvent[] = [];
        // Every request leaves one line in the dispatch manager's record of runs, written when its credit is settled.
        const record = (outcome: string, end?: StoredEvent) => {
          if (recorded) return;
          recorded = true;
          callEnded();
          recordRun({
            application: app.name, request: requestName, userToken, trackId, sessionId: id, model, backend: backend.name, outcome,
            overLimit: end?.overLimit as string | undefined, durationMs: startedAt === undefined ? undefined : Date.now() - startedAt,
            credit: price, charged: hold.settled()?.charged ?? 0, cost: end?.cost as RunCost | undefined,
            blocked: end?.blocked as Blocked[] | undefined, callId,
          });
        };
        const settle = (end: StoredEvent) => {
          stop();
          const outcome = outcomeOf(end.outcome).name;
          // Charged when the work was done: it completed, or ran into a limit (outcomes.ts).
          if (outcomeOf(outcome).charged) hold.spend(outcome); else hold.giveBack(outcome);
          record(outcome, end);
          // The task keeps what this request was charged, for GET /tasks/:trackId (and a caller that did not wait).
          const last = getSession(id)?.last;
          if (last) updateMeta(id, { last: { ...last, ...billing() } });
        };
        const billing = () => ({ callId, request: requestName, ...charge() });
        const deletedWhileRunning = () => { hold.spend("deleted"); record("deleted"); };
        const stop = subscribe(id, (m) => {
          if (m.kind === "deleted") { stop(); gone = true; if (startSeq !== undefined) deletedWhileRunning(); }
          else if (m.kind === "event" && m.event.type === "turn_end") { if (startSeq === undefined) ends.push(m.event); else if (m.event.seq > startSeq) settle(m.event); }
        });
        started.then(({ seq, queuedMs }) => {
          startSeq = seq;
          startedAt = since + queuedMs;
          const end = ends.find((e) => e.seq > seq);
          if (end) settle(end);
          else if (gone) deletedWhileRunning();
        }, (err) => {
          stop(); hold.giveBack("not_started"); record("not_started");
          if (getSession(id)) {
            updateMeta(id, { last: { outcome: "not_started", result: null, endedAt: new Date().toISOString(), code: outcomeOf("not_started").code,
              error: (err as Error)?.message || outcomeOf("not_started").text, ...billing() } });
          }
        });
      }
      if (!wait) {
        unsubscribe();
        // The request is accepted; it starts when there is a free place. GET /tasks/:trackId tells how it went.
        started.catch((err) => { if (getSession(id)) appendEvent(id, "stderr", { text: `The request could not be started: ${(err as Error).message}`, trackId }); });
        return json(res, 202, { ok: true, ...ids, ...(byTask ? {} : { credit: price }), sessionId: id, created, status: "accepted" });
      }
      let seq: number, queuedMs: number;
      try { ({ seq, queuedMs } = await started); } catch (err) {
        unsubscribe();
        if (abort.signal.aborted) return;
        throw err;
      }
      const finished = () => deleted || events.some((e) => e.type === "turn_end" && e.seq > seq);
      while (!finished() && !abort.signal.aborted) {
        await new Promise<void>((resolve) => { ended = resolve; abort.signal.addEventListener("abort", () => resolve(), { once: true }); });
      }
      unsubscribe();
      if (abort.signal.aborted) return;
      const own = events.filter((e) => e.seq >= seq);
      const message = own.findLast((e) => e.type === "claude" && (e.message as any)?.type === "result")?.message as any;
      const end = own.findLast((e) => e.type === "turn_end");
      const outcome = outcomeOf(deleted ? "deleted" : end?.outcome).name;
      const reply = {
        ...ids, model, backend: backend.name,
        // What the run used, at list prices: see "Cost" in docs/API.md.
        cost: end?.cost,
        ...charge(),
        sessionId: id, created, outcome,
        // "new": this request started the conversation; "continued": it went on with what was said
        // before; "lost": the track-id had a conversation, but it was gone, and this request started with nothing.
        conversation: created ? "new" : (end?.conversation as string | undefined) ?? "continued",
        result: message?.result ?? null, seq, queuedMs,
        durationMs: typeof message?.duration_ms === "number" ? message.duration_ms : undefined,
        costUsd: typeof message?.total_cost_usd === "number" ? message.total_cost_usd : undefined,
        files: end?.files,
        // What the sandbox refused this run (network_blocked): host, port, reason and how often.
        blocked: end?.blocked,
        ...(url.searchParams.get("events") === "1" ? { events: own } : {}),
      };
      if (outcome === "completed") return json(res, 200, { ok: true, ...reply });
      const lastStderr = own.findLast((e) => e.type === "stderr")?.text as string | undefined;
      // The status and code come with the outcome (outcomes.ts); the words say what happened here.
      const { status, code, text: said } = outcomeOf(outcome);
      const error = outcome === "timed_out" ? `the request ran longer than ${config.turnTimeoutSec}s and was stopped`
        : outcome === "over_limit" ? `the request was stopped: ${String(end?.overLimit ?? "it reached a limit of its request")}`
        : outcome === "failed" ? String((message?.is_error && (message.result || message.subtype)) || end?.error || lastStderr?.slice(-2000) || said)
        : String(end?.error ?? said);
      return json(res, status, { ok: false, error, code, ...reply });
    }

    // What a task used and how it stands, from the record of runs: no content, and kept after the task is deleted.
    if (parts[2] && parts[3] === "usage" && parts.length === 4 && method === "GET") {
      if (!scope) throw new HttpError(400, "application is required: the name of a registered application", "application_required");
      let usage;
      try { usage = usageOf(scope.name, checkedTrackId(decodeURIComponent(parts[2]), true)); } catch { /* not an id: no such task */ }
      if (!usage) throw new HttpError(404, "no such task", "task_not_found");
      return json(res, 200, { usage });
    }

    if (parts[2] && parts.length === 3) {
      let trackId: string;
      try { trackId = checkedTrackId(decodeURIComponent(parts[2]), true); } catch { throw new HttpError(404, "no such task", "task_not_found"); }
      const session = find(scope, trackId);
      if (!session) throw new HttpError(404, "no such task", "task_not_found");
      res.setHeader("X-Track-Id", trackId);
      if (scope?.balances === "application") {
        // Every call of the task that still has a result here; with ?callId= only that one.
        const callId = checkedCallId(url.searchParams.get("callId") ?? undefined);
        const all = listSessions().filter((s) => mine(scope)(s) && s.trackId === trackId && (callId === undefined || s.callId === callId));
        if (!all.length) throw new HttpError(404, "no such call", "task_not_found");
        if (method === "GET") return json(res, 200, { task: { trackId, application: scope.name, status: usageOf(scope.name, trackId)?.status ?? "running", calls: all.map(describe) } });
        if (method === "DELETE") {
          for (const s of all) await purgeSession(s);
          return json(res, 200, { ok: true, deletedCalls: all.length });
        }
      }
      if (method === "GET") return json(res, 200, { task: describe(session) });
      if (method === "DELETE") {
        await purgeSession(session);
        return json(res, 200, { ok: true });
      }
    }
    throw new HttpError(404, "not found");
  }

  if (parts[1] === "sessions" && parts[2]) {
    const id = parts[2];
    const session = isSessionId(id) ? getSession(id) : undefined;
    // Another client's session is answered like one that does not exist.
    if (!session || !visible(session)) throw new HttpError(404, "no such session", "session_not_found");
    const space = spaceOfSession(session);
    const sub = `${method} ${parts.slice(3).join("/")}`;

    // The owner's login sees that an application's task is there, and may stop or delete it. Nothing else.
    if (who.kind === "owner" && closedToOwner(session) && !["GET ", "DELETE ", "POST interrupt"].includes(sub)) {
      throw new HttpError(403, "this is a task of an application: what was said in it, and its files, are read with the application's own key only", "content_private");
    }

    if (sub === "GET ") return json(res, 200, { session: seen(session) });

    if (sub === "PATCH ") {
      // Any of the settings below. They apply from the next turn.
      const body = await readJson(req);
      const patch: Partial<SessionMeta> = {};
      if ("title" in body) {
        const title = optString(body.title, "title")?.trim();
        if (!title) throw new HttpError(400, "title cannot be empty");
        patch.title = title.slice(0, 120);
      }
      if ("model" in body) patch.model = checkedModel(body.model); // null or "" means Claude Code's default
      if ("permissionMode" in body) {
        patch.permissionMode = checkedMode(body.permissionMode);
        if (!patch.permissionMode) throw new HttpError(400, "permissionMode cannot be empty");
      }
      if ("systemPrompt" in body) patch.systemPrompt = checkedPrompt(body.systemPrompt);
      if ("disabledConnectors" in body) patch.disabledConnectors = checkedConnectors(body.disabledConnectors);
      if ("clientNote" in body) patch.clientNote = checkedNote(body.clientNote) ?? "none"; // null or "" means none
      if ("cwd" in body) {
        // Claude Code keeps a conversation per folder, so the folder is fixed once the conversation exists.
        if (session.turns > 0) throw new HttpError(409, "the working folder can only be changed before the first message", "folder_fixed");
        patch.cwd = await checkedFolder(space, body.cwd);
        if (!patch.cwd) throw new HttpError(400, "cwd cannot be empty");
      }
      if (Object.keys(patch).length === 0) throw new HttpError(400, "nothing to change");
      return json(res, 200, { session: updateMeta(id, patch) });
    }

    if (sub === "DELETE ") {
      // Only the session's own folder goes. A folder that was chosen for it may be shared.
      await purgeSession(session, { keepWorkspace: url.searchParams.get("keepWorkspace") === "1" });
      return json(res, 200, { ok: true });
    }

    if (sub === "GET events") {
      const after = Number(url.searchParams.get("after") ?? req.headers["last-event-id"] ?? 0) || 0;
      if ((req.headers.accept ?? "").includes("text/event-stream")) return streamEvents(req, res, id, after);
      // One more than asked for is read, to know whether there are more.
      const limit = intParam(url, "limit", 1000, 1, 5000);
      const events = readEvents(id, after, limit + 1);
      const hasMore = events.length > limit;
      if (hasMore) events.pop();
      return json(res, 200, { session, events, hasMore });
    }

    if (sub === "POST messages") {
      const body = await readJson(req);
      const attachments = await checkAttachments(space, session.cwd, body.attachments);
      // retry: replace the session's last prompt. Without text, the same prompt is sent again.
      const retry = body.retry === true;
      const old = retry ? lastPrompt(id) : undefined;
      if (retry && !old) throw new HttpError(409, "there is no prompt to retry yet", "nothing_to_retry");
      if (old && body.attachments === undefined) attachments.push(...await checkAttachments(space, session.cwd, old.attachments.map((a) => a.path)).catch(() => []));
      const text = optString(body.text, "text")?.trim() || old?.text || (attachments.length ? "See the attached files." : "");
      if (!text) throw new HttpError(400, "text is required");
      const wait = url.searchParams.get("wait") === "1" || body.wait === true;
      const abort = new AbortController();
      req.on("close", () => abort.abort());
      const fromSeq = session.lastSeq;
      const resume = await conversationExists(space, session.claudeSessionId ?? id);
      const waiting = wait ? waitForTurn(id, fromSeq, abort.signal) : undefined;
      let seq: number;
      try {
        seq = await startTurn(id, text, attachments, retry, resume, by);
      } catch (err) {
        abort.abort();
        throw err;
      }
      if (!waiting) return json(res, 202, { ok: true, seq });
      const { events, deleted } = await waiting;
      if (abort.signal.aborted) return;
      const message = events.findLast((e) => e.type === "claude" && (e.message as any)?.type === "result")?.message as any;
      const result = message?.result ?? null;
      const end = events.findLast((e) => e.type === "turn_end");
      const outcome = outcomeOf(deleted ? "deleted" : end?.outcome).name;
      if (outcome === "completed") return json(res, 200, { ok: true, outcome, result, seq, events });
      // The turn did not finish well: the status says so, and the body still carries what there is.
      const lastStderr = events.findLast((e) => e.type === "stderr")?.text as string | undefined;
      const { status, code, text: said } = outcomeOf(outcome);
      const error = outcome === "timed_out" ? `the turn ran longer than ${config.turnTimeoutSec}s and was stopped`
        : outcome === "failed" ? String((message?.is_error && (result || message.subtype)) || end?.error || lastStderr?.slice(-2000) || said)
        : outcome === "over_limit" ? `the turn was stopped: ${String(end?.overLimit ?? said)}`
        : String(end?.error ?? said);
      return json(res, status, { ok: false, outcome, error, code, result, seq, events });
    }

    if (parts[3] === "files") {
      let segments: string[];
      try { segments = parts.slice(4).map(decodeURIComponent); } catch { throw new HttpError(400, "bad file path"); }
      if (method === "GET" && segments.length === 0) return json(res, 200, await listFiles(space, session.cwd));
      if (method === "GET") {
        const q = url.searchParams;
        return sendFile(space, res, session.cwd, segments, q.get("download") === "1" ? "download" : q.get("render") === "1" ? "render" : "inline");
      }
      if (method === "PUT") {
        const file = await receiveFile(space, req, session.cwd, segments, url.searchParams.get("unique") === "1");
        return json(res, 201, { file });
      }
      if (method === "DELETE") {
        await removeFile(space, session.cwd, segments);
        return json(res, 200, { ok: true });
      }
    }

    if (sub === "GET permissions") return json(res, 200, { permissions: openPermissions(id) });

    if (method === "POST" && parts[3] === "permissions" && parts[4] && parts.length === 5) {
      const body = await readJson(req);
      if (body.behavior !== "allow" && body.behavior !== "deny") throw new HttpError(400, 'behavior must be "allow" or "deny"');
      answerPermission(id, parts[4], body.behavior === "allow", {
        always: body.always === true,
        message: optString(body.message, "message"),
        by,
      });
      return json(res, 200, { ok: true });
    }

    if (sub === "GET git") return json(res, 200, await gitInfo(space, session.cwd));

    if (sub === "POST git/clone") {
      const body = await readJson(req);
      const repoUrl = optString(body.url, "url")?.trim();
      if (!repoUrl) throw new HttpError(400, "url is required");
      if (isRunning(id)) throw new HttpError(409, "wait for the running turn to end", "session_busy");
      const dest = await gitClone(space, session.cwd, repoUrl, optString(body.branch, "branch")?.trim());
      // Before the first message the session moves into the repository, so Claude works in it.
      if (session.turns === 0) updateMeta(id, { cwd: dest });
      return json(res, 201, { path: dest, session: getSession(id) });
    }

    if (sub === "POST interrupt") return json(res, 200, { ok: true, interrupted: interruptTurn(id) });
  }

  throw new HttpError(404, "not found");
}

// ---------- server ----------

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const handle = async () => {
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return api(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
    serveStatic(res, url.pathname);
  };
  handle().catch((err) => {
    const status = err instanceof HttpError || err instanceof TurnError || err instanceof FileError || err instanceof GitError || err instanceof SpaceError || err instanceof RegistryError || err instanceof QuotaError || err instanceof PriceError || err instanceof BackupError || err instanceof SandboxError ? err.status : 500;
    if (status === 500) console.error(err);
    const refusedFor = calledFor.get(req), why = String((err as { code?: unknown }).code);
    if (refusedFor && COUNTED.has(why)) try { countRefusal(refusedFor, why); } catch (e) { console.error("could not count a refused call:", e); }
    if (res.headersSent) return res.end();
    // `error` is for a person; `code` is for a program and does not change with the wording.
    const code = (status !== 500 && (err as { code?: unknown }).code) || DEFAULT_CODES[status] || "error";
    json(res, status, { error: status === 500 ? "internal error" : (err as Error).message, code, ...(err instanceof QuotaError ? err.details : {}) });
  });
});

// With Claude Code under a user of its own, the data folder is closed to everyone but the server.
if (config.claudeUser) chmodSync(config.dataDir, 0o700);
const { source } = initToken();
const cutShort = loadStore();
readAppFiles();
warnOfModels();
checkDomainsForPublicUse();
await settleLogin();
await startGateway();
cleanSandboxFolder();
await checkSandbox();
if (sandboxOn()) await gatewayOnSocket(gatewaySocket());
await startWorker(ownerSpace());
// Requests of applications that the last stop cut short leave a line in the record of runs, like every other.
for (const { meta, running, waiting } of cutShort) {
  if (!meta.application || !meta.request || meta.userToken === undefined || !meta.trackId) continue;
  const byTask = meta.userToken === "";
  const credit = byTask ? 0 : getApplication(meta.application)?.requests[meta.request]?.credit ?? 0;
  for (let i = 0; i < (running ? 1 : 0) + waiting; i++) {
    recordRun({
      application: meta.application, request: meta.request, userToken: meta.userToken, trackId: meta.trackId, sessionId: meta.id,
      model: meta.model ?? "", backend: "claude-code", outcome: "server_restarted", credit, charged: 0, callId: meta.callId,
    });
  }
  const last = getSession(meta.id)?.last;
  if (running && last?.outcome === "server_restarted") {
    updateMeta(meta.id, { last: { ...last, request: meta.request, callId: meta.callId, ...(byTask ? {} : { credit, charged: 0, creditLeft: quotaOf(meta.application, meta.userToken).available }) } });
  }
  console.log(`run server_restarted: session ${meta.id}, track-id ${meta.trackId}: ${running ? "its running request" : ""}${running && waiting ? " and " : ""}${waiting ? `${waiting} waiting` : ""} cut short by the restart`);
}
// The idle cleanup: now, and once a day. Also what Claude Code still keeps of sessions deleted before.
const cleanup = async () => {
  try {
    await sweepIdle();
    for (const a of listApplications()) await sweepSpaces(a.tokenId);
    await sweepOrphans([ownerSpace(), ...(separated() ? listApplications().map((a) => spaceOf({ kind: "client", id: a.tokenId })) : [])]);
  } catch (err) { console.error("cleanup failed:", err); }
};
await cleanAfterRestore();
void cleanup();
startBackups();
setInterval(() => void cleanup(), 86_400_000).unref();
backfillUsage(listSessions().map((s) => ({ sessionId: s.id, events: readEvents(s.id) })));
server.listen(config.port, config.host, () => {
  console.log(`CCaaS ${VERSION} listening on http://${config.host}:${config.port}`);
  console.log(`Turns at once: ${config.maxConcurrentTurns}${config.turnsFromMemory ? " (from the memory; CCAAS_MAX_CONCURRENT_TURNS sets it)" : ""}. ` +
    (config.idleDays ? `Sessions unused for ${config.idleDays} days are deleted (CCAAS_IDLE_DAYS).` : "Unused sessions are kept (CCAAS_IDLE_DAYS=0)."));
  // The token itself is never logged. `./ccaas token` prints it.
  console.log(config.testMode ? "Test mode is on (CCAAS_TEST_MODE=1): requests of applications may run on a Claude subscription login"
    : credentialKind() === "subscription" ? "Test mode is off and there is no API key: requests of applications are refused (api_key_required) until ANTHROPIC_API_KEY is set"
    : `Model calls are paid with: ${credentialKind()}`);
  console.log(sandboxOn() ? "Sandbox: on. Each run of an application has its own files, processes and network; the network is what its request lists"
    : `Sandbox: OFF, ${sandboxStatus().problem}. ${sandboxProblem() ? "Requests of applications are refused (sandbox_unavailable)" : "Requests of applications run without it (test mode)"}`);
  console.log(config.backupKeep ? `Backups: ${config.backupDir}, one a day at ${config.backupHour}:00 (time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}), the newest ${config.backupKeep} kept` : `Automatic backups are off (CCAAS_BACKUP_KEEP=0); ./ccaas backup still makes one in ${config.backupDir}`);
  console.log(`Login token: ${source === "env" ? "taken from CCAAS_TOKEN" : `${source === "generated" ? "generated, " : ""}stored in ${config.dataDir}/token`}`);
  console.log(config.claudeUser
    ? `Claude Code runs as the user "${config.claudeUser}"; ${config.dataDir} is closed to it`
    : "Claude Code runs as the server's own user and can read the server's data (no separate user configured)");
  const mode = loginMode();
  console.log(mode === "shielded" ? `The Claude credential is kept from every turn; model calls go through the gateway on 127.0.0.1:${config.gatewayPort}`
    : mode === "direct" ? `The owner's sessions hold the Claude Code login (CCAAS_OWNER_LOGIN=direct); client tokens go through the gateway on 127.0.0.1:${config.gatewayPort}`
    : "No gateway: Claude Code holds its credential in every turn");
  void claudeStatus().then((s) => {
    console.log(`Claude Code: ${s.installed ? s.version : "NOT INSTALLED"}; ${s.loggedIn ? `logged in (${s.authMethod ?? "ok"})` : "not logged in yet"}`);
  });
});

// Stopping: running runs may finish first (up to CCAAS_STOP_GRACE_SEC), while new ones are
// refused with 503 server_stopping. What still runs after that is stopped, and closed as
// server_restarted when the server starts again. A second signal stops at once.
let stopRequested = false;
const stopNow = () => {
  stopAll();
  stopWorkers();
  stopGateway();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (stopRequested) return stopNow();
    stopRequested = true;
    const busy = runningCount();
    if (busy) console.log(`stopping: ${busy} run${busy === 1 ? "" : "s"} still going; waiting up to ${config.stopGraceSec}s for them to finish, and starting no new ones`);
    void drain(config.stopGraceSec * 1000).then((left) => {
      if (left) console.log(`stopping: ${left} run${left === 1 ? "" : "s"} did not finish in ${config.stopGraceSec}s and ${left === 1 ? "is" : "are"} stopped (server_restarted)`);
      stopNow();
    });
  });
}
