// The gateway: the middleware between Claude Code and the Claude API.
// The server keeps the Claude credential (a Claude Code login, or an API key from the
// environment) where no turn can read it. Claude Code is started with the gateway's
// address and a key that is good for that one turn; it sends its model calls here, and
// the gateway puts the real credential on them on the way out. So a turn can use Claude
// but cannot read or copy the credential.
// The gateway knows which turn every call belongs to (the turn's key says so). For the
// dispatch manager it counts each turn's model calls and tokens, puts a price on them
// (prices.ts), and refuses the next call once the turn has reached a limit of its
// request. Calls of sub-agents carry the same key, so they count and are stopped too.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net from "node:net";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { costOf, noTokens, priceOf, type Tokens, tokensOfUsage } from "./prices.js";
import { gatewayOn, launch, runAs, type Space, spaceEnv } from "./spaces.js";

// ---------- where the Claude Code login is kept ----------

interface Place { user?: string; home: string }
const keeperPlace = (): Place => ({ user: config.loginUser, home: join(config.spacesDir, "login") });
const ownerPlace = (): Place => ({ user: config.claudeUser, home: config.ownerHome });
const loginFile = (p: Place) => join(p.home, ".claude", ".credentials.json");

/**
 * "shielded": the login (or the environment's credential) is out of reach of every turn.
 * "direct": the owner's own sessions keep the login in their home; clients go through the gateway.
 * "none": no gateway (a development run, or a cloud provider's credentials).
 */
export function loginMode(): "shielded" | "direct" | "none" {
  if (!gatewayOn()) return "none";
  if (config.credential) return "shielded";
  return config.ownerLogin === "shielded" && config.loginUser ? "shielded" : "direct";
}

/** Where Claude Code's own login lives now, and so where `claude auth` has to run. */
export const loginPlace = (): Place => (loginMode() === "shielded" ? keeperPlace() : ownerPlace());

/** Whether the turns of this space reach Claude through the gateway. */
export const usesGateway = (space: Space): boolean => loginMode() !== "none" && (space.id !== "owner" || loginMode() === "shielded");

/** Environment for a `claude` command that runs where the login is kept (never a turn). */
export function loginEnv(): NodeJS.ProcessEnv {
  const p = loginPlace();
  return spaceEnv({ id: "login", user: p.user, home: p.home, workspaceRoot: p.home });
}

/**
 * Moves the Claude Code login to where this server's settings want it. Runs once at
 * start. A login found in the owner's home while the login is to be shielded was made
 * there (by an earlier version, or by hand) and is taken as the current one.
 * The file's contents pass through this process and are never logged.
 */
export async function settleLogin(): Promise<void> {
  const mode = loginMode();
  if (mode === "none" || config.credential || !config.loginUser) return;
  const [from, to] = mode === "shielded" ? [ownerPlace(), keeperPlace()] : [keeperPlace(), ownerPlace()];
  const source = await runAs(from.user, "cat", [loginFile(from)]);
  if (!source.ok || !source.stdout.trim()) return;
  if (mode === "direct" && (await runAs(to.user, "test", ["-s", loginFile(to)])).ok) {
    // The owner's home has a login of its own: the shielded copy is the stale one.
    await runAs(from.user, "rm", ["-f", loginFile(from)]);
    return;
  }
  const write = await runAs(to.user, "sh", ["-c", 'umask 077 && mkdir -p "$(dirname "$1")" && cat > "$1.new" && mv "$1.new" "$1"', "sh", loginFile(to)], source.stdout);
  const back = await runAs(to.user, "cat", [loginFile(to)]);
  if (!write.ok || back.stdout !== source.stdout) {
    console.error(`Could not move the Claude Code login to ${to.home}: ${write.stderr.trim() || "the copy differs"}. It stays in ${from.home}.`);
    return;
  }
  await runAs(from.user, "rm", ["-f", loginFile(from)]);
  console.log(`The Claude Code login was moved from ${from.home} to ${to.home}`);
}

/**
 * What pays for model calls. "api-key": an API key (or another bearer token from the
 * environment), billed per token. "subscription": a Claude subscription login, meant for
 * the owner's own use. "cloud": Bedrock, Vertex or Foundry.
 */
export function credentialKind(): "api-key" | "subscription" | "cloud" {
  if (config.cloudProvider) return "cloud";
  if (config.credential) return config.credential.kind === "oauth" ? "subscription" : "api-key";
  // Without the gateway (a development run) Claude Code uses what the environment gives it.
  if (loginMode() === "none" && (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)) return "api-key";
  return "subscription";
}

// ---------- the credential that goes on outgoing calls ----------

const OAUTH_BETA = "oauth-2025-04-20";
interface Credential { headers: Record<string, string>; oauth: boolean; token: string; expiresAt?: number; fromLogin: boolean }

function fromEnvironment(): Credential | undefined {
  const c = config.credential;
  if (!c) return undefined;
  return c.kind === "api-key"
    ? { headers: { "x-api-key": c.value }, oauth: false, token: c.value, fromLogin: false }
    : { headers: { authorization: `Bearer ${c.value}` }, oauth: c.kind === "oauth", token: c.value, fromLogin: false };
}

let cached: { at: number; value: Credential | undefined } | undefined;

async function readLogin(): Promise<Credential | undefined> {
  const p = loginPlace();
  const r = await runAs(p.user, "cat", [loginFile(p)]);
  if (!r.ok) return undefined;
  try {
    const o = JSON.parse(r.stdout).claudeAiOauth;
    if (typeof o?.accessToken !== "string" || !o.accessToken) return undefined;
    return {
      headers: { authorization: `Bearer ${o.accessToken}` }, oauth: true, token: o.accessToken,
      expiresAt: typeof o.expiresAt === "number" ? o.expiresAt : undefined, fromLogin: true,
    };
  } catch { return undefined; }
}

let renewing: Promise<void> | undefined;
let renewedAt = 0;

/**
 * A login's access token lasts some hours. Claude Code renews it by itself whenever it
 * talks to the account, so the gateway lets Claude Code do that, where the login is
 * kept: `claude mcp list` asks the account for its connectors and costs no model usage.
 */
function renew(): Promise<void> {
  if (renewing) return renewing;
  if (Date.now() - renewedAt < 60_000) return Promise.resolve();
  const p = loginPlace();
  renewing = new Promise<void>((resolve) => {
    const how = launch(p.user, p.home, config.claudeBin, ["mcp", "list"]);
    const child = execFile(how.file, how.args, { env: loginEnv(), cwd: how.cwd, timeout: 120_000 }, (err, _stdout, stderr) => {
      if (err) console.error(`gateway: the command that renews the Claude Code login failed: ${(err as { killed?: boolean }).killed ? "timed out" : String(stderr).trim().slice(-300) || err.message}`);
      renewedAt = Date.now();
      renewing = undefined;
      resolve();
    });
    child.stdin?.on("error", () => { /* it does not read its input */ });
    child.stdin?.end();
  });
  return renewing;
}

const EXPIRY_MARGIN_MS = 5 * 60_000;

/** The credential to use now. `failed` is a token the API has just refused: it is not handed out again. */
async function credential(failed?: string): Promise<Credential | undefined> {
  const fixed = fromEnvironment();
  if (fixed) return fixed;
  const fresh = (c: Credential | undefined) => Boolean(c && c.token !== failed && (c.expiresAt === undefined || c.expiresAt - Date.now() > EXPIRY_MARGIN_MS));
  if (cached && Date.now() - cached.at < 30_000 && fresh(cached.value)) return cached.value;
  let value = await readLogin();
  if (value && !fresh(value)) {
    await renew();
    const before = value.token;
    value = await readLogin();
    if (value && !fresh(value)) console.error("gateway: the Claude Code login could not be renewed; log in again with ./ccaas login");
    else if (value && value.token !== before) console.log("gateway: the Claude Code login was renewed");
  }
  cached = { at: Date.now(), value };
  return value && value.token !== failed ? value : undefined;
}

/** Whether there is a credential at all, for the status page. */
export async function hasCredential(): Promise<boolean> {
  return Boolean(fromEnvironment() ?? (cached?.value && Date.now() - cached.at < 30_000 ? cached.value : await readLogin()));
}

// ---------- keys: what a turn is given instead of the credential ----------

/** What one turn has used so far, and where it has to stop. */
export interface Meter {
  modelCalls: number;
  tokens: Tokens;
  /** The cost at list prices, of the calls whose model has a price. */
  costUsd: number;
  /** Models that were called and have no line in the price table: their cost is not in costUsd. */
  unpriced: string[];
  /** Tokens and cost by model. */
  models: Record<string, { calls: number; tokens: Tokens; costUsd: number }>;
  limits: { modelCalls?: number; costUsd?: number };
  /** Set once a limit is reached: which one. From then on no call of the turn passes. */
  over?: string;
  /** Model calls of the turn that are on their way and not yet counted. */
  inFlight: number;
  onOver?: (reason: string) => void;
}
export const newMeter = (limits: Meter["limits"] = {}, onOver?: Meter["onOver"]): Meter => ({
  modelCalls: 0, tokens: noTokens(), costUsd: 0, unpriced: [], models: Object.create(null), limits, inFlight: 0, onOver,
});

/** With a cost limit, the most model calls of one turn that may be on their way at once. */
const MAX_CALLS_SIDE_BY_SIDE = 2;

/** Adds one model call's usage to the meter. */
function count(meter: Meter, model: string, usage: unknown): void {
  const t = tokensOfUsage(usage);
  const cost = costOf(model, t);
  const per = (meter.models[model] ??= { calls: 0, tokens: noTokens(), costUsd: 0 });
  per.calls++;
  for (const k of Object.keys(t) as (keyof Tokens)[]) { meter.tokens[k] += t[k]; per.tokens[k] += t[k]; }
  if (cost === undefined) { if (!meter.unpriced.includes(model)) meter.unpriced.push(model); }
  else { meter.costUsd += cost; per.costUsd += cost; }
}

/** Why the turn may not make another model call, or undefined when it may. */
function limitReached(meter: Meter): string | undefined {
  if (meter.over) return meter.over;
  const { modelCalls, costUsd } = meter.limits;
  if (modelCalls !== undefined && meter.modelCalls >= modelCalls) return `it has made ${meter.modelCalls} model calls, the limit of its request`;
  if (costUsd !== undefined && meter.costUsd >= costUsd) return `it has cost $${meter.costUsd.toFixed(4)} at list prices, over the limit of $${costUsd} of its request`;
  return undefined;
}

/**
 * Reads the usage out of a model answer as it passes: a JSON body, or a stream of
 * events (the input side is in message_start, the output count in the last message_delta).
 */
function watchUsage(answer: IncomingMessage, meter: Meter): void {
  const stream = String(answer.headers["content-type"] ?? "").includes("text/event-stream");
  let model = "";
  let usage: Record<string, unknown> | undefined;
  let pending = "";
  const body: Buffer[] = [];
  let size = 0;
  const line = (text: string) => {
    if (!text.startsWith("data:") || !(text.includes('"message_start"') || text.includes('"message_delta"'))) return;
    try {
      const event = JSON.parse(text.slice(5));
      if (event.type === "message_start") { model = String(event.message?.model ?? ""); usage = { ...event.message?.usage }; }
      else if (event.type === "message_delta" && event.usage) usage = { ...usage, ...event.usage };
    } catch { /* not ours to judge */ }
  };
  answer.on("data", (chunk: Buffer) => {
    if (stream) {
      pending += chunk.toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const one of lines) line(one.trimEnd());
      // A line that long is content, not one of the two small events looked for.
      if (pending.length > 4_000_000) pending = "";
    } else if (size < 16_000_000) { body.push(chunk); size += chunk.length; }
  });
  const done = () => {
    if (!stream) {
      try { const parsed = JSON.parse(Buffer.concat(body).toString("utf8")); model = String(parsed.model ?? ""); usage = parsed.usage; } catch { /* no usage to read */ }
    } else if (pending) line(pending.trimEnd());
    if (usage) count(meter, model || "unknown", usage);
    usage = undefined;
  };
  // A stream cut off in the middle (the turn was stopped) still counts what it had got to.
  answer.once("end", done);
  answer.once("close", done);
}

export interface KeyInfo { space: string; session?: string; expiresAt?: number; meter?: Meter }
const keys = new Map<string, KeyInfo>();

/** A key for the gateway. A turn's key is revoked when the turn ends. */
export function issueKey(info: KeyInfo): string {
  const key = `ccgw_${randomBytes(32).toString("base64url")}`;
  keys.set(key, info);
  return key;
}
export const revokeKey = (key: string | undefined): void => { if (key) keys.delete(key); };

function keyOf(req: IncomingMessage): KeyInfo | undefined {
  const auth = req.headers.authorization;
  const given = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined;
  const info = given ? keys.get(given) : undefined;
  if (info?.expiresAt && info.expiresAt < Date.now()) { keys.delete(given!); return undefined; }
  return info;
}

/** What Claude Code is given so that its model calls come here. */
export function gatewayEnv(key: string): Record<string, string> {
  const env: Record<string, string> = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${config.gatewayPort}`, ANTHROPIC_AUTH_TOKEN: key };
  // Calls to the gateway must not be sent to the machine's outgoing proxy.
  for (const name of ["NO_PROXY", "no_proxy"]) {
    const list = (process.env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!list.includes("127.0.0.1")) list.push("127.0.0.1");
    env[name] = list.join(",");
  }
  return env;
}

// ---------- the calls ----------

/** Model calls only. The credential is not lent to anything else of the API. */
const ALLOWED = new Set(["/v1/messages", "/v1/messages/count_tokens"]);
const MAX_BODY = 256 * 1024 * 1024;
// accept-encoding is dropped so that answers come uncompressed and their usage can be read.
const DROPPED = new Set(["host", "connection", "keep-alive", "authorization", "x-api-key", "content-length", "transfer-encoding", "proxy-authorization", "proxy-connection", "upgrade", "accept-encoding"]);

const upstream = new URL(config.gatewayUpstream);
// `proxyEnv` makes the agent follow HTTPS_PROXY and NO_PROXY (Node 22.21 and later).
const agent = upstream.protocol === "https:"
  ? new https.Agent({ keepAlive: true, proxyEnv: process.env } as https.AgentOptions)
  : new http.Agent({ keepAlive: true });

function fail(res: ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function send(req: IncomingMessage, path: string, body: Buffer, cred: Credential, onRequest: (r: http.ClientRequest) => void): Promise<IncomingMessage> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined && !DROPPED.has(name)) headers[name] = value;
  Object.assign(headers, cred.headers);
  if (cred.oauth) {
    const betas = String(headers["anthropic-beta"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!betas.includes(OAUTH_BETA)) betas.push(OAUTH_BETA);
    headers["anthropic-beta"] = betas.join(",");
  }
  headers["content-length"] = String(body.length);
  return new Promise((resolve, reject) => {
    const out = (upstream.protocol === "https:" ? https : http).request({
      protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined,
      path: upstream.pathname.replace(/\/+$/, "") + path, method: "POST", headers, agent,
    }, resolve);
    out.on("error", reject);
    onRequest(out);
    out.end(body);
  });
}

const refused = new Set<string>();

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const info = keyOf(req);
  if (!info) return fail(res, 401, "authentication_error", "this is not a valid key for the CCaaS gateway (a turn's key ends with the turn)");
  const url = new URL(req.url ?? "/", "http://gateway");
  if (req.method !== "POST" || !ALLOWED.has(url.pathname)) {
    const what = `${req.method} ${url.pathname}`;
    if (!refused.has(what) && refused.size < 100) { refused.add(what); console.log(`gateway: refused ${what} (only model calls pass)`); }
    return fail(res, 404, "not_found_error", "the CCaaS gateway passes model calls only");
  }
  let body: Buffer;
  try { body = await readBody(req); } catch { return fail(res, 413, "request_too_large", "the request is too large for the CCaaS gateway"); }

  // The hard stop: a turn that has reached a limit of its request gets no further model call.
  const meter = url.pathname === "/v1/messages" ? info.meter : undefined;
  if (meter) {
    const reason = limitReached(meter);
    if (reason) {
      if (!meter.over) { meter.over = reason; meter.onOver?.(reason); }
      return fail(res, 400, "invalid_request_error", `CCaaS stopped this request: ${reason}`);
    }
    if (meter.limits.costUsd !== undefined) {
      // A cost limit only holds for calls whose cost can be counted, and counted before the
      // next one starts: a model without a price is refused, and few calls run side by side.
      let model = "";
      try { model = String(JSON.parse(body.toString("utf8"))?.model ?? ""); } catch { /* refused below */ }
      if (!priceOf(model)) return fail(res, 400, "invalid_request_error", `CCaaS stopped this call: the model ${JSON.stringify(model.slice(0, 80))} has no price in the price table, and this request has a cost limit`);
      if (meter.inFlight >= MAX_CALLS_SIDE_BY_SIDE) return fail(res, 429, "rate_limit_error", "CCaaS: too many model calls of this request at once, try again");
    }
    meter.modelCalls++;
    meter.inFlight++;
    res.once("close", () => { meter.inFlight--; });
  }

  let current: http.ClientRequest | undefined;
  res.on("close", () => { if (!res.writableFinished) current?.destroy(); });
  let cred = await credential();
  if (!cred) return fail(res, 401, "authentication_error", "CCaaS has no Claude credential: log Claude Code in with ./ccaas login, or set ANTHROPIC_API_KEY");
  let answer = await send(req, url.pathname + url.search, body, cred, (r) => { current = r; });
  if (answer.statusCode === 401 && cred.fromLogin) {
    // The login's token was refused: let Claude Code renew it, and try once more.
    const again = await credential(cred.token);
    if (again) {
      answer.resume();
      answer = await send(req, url.pathname + url.search, body, again, (r) => { current = r; });
    }
  }
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(answer.headers)) {
    if (value !== undefined && !["connection", "keep-alive", "transfer-encoding"].includes(name)) headers[name] = value;
  }
  res.writeHead(answer.statusCode ?? 502, headers);
  if (meter && answer.statusCode === 200) watchUsage(answer, meter);
  answer.on("error", () => res.destroy());
  answer.pipe(res);
}

let server: http.Server | undefined;

export function startGateway(): Promise<void> {
  if (loginMode() === "none") return Promise.resolve();
  server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error("gateway:", (err as Error).message);
      fail(res, 502, "api_error", "the CCaaS gateway could not reach the Claude API");
    });
  });
  // Streams of long turns stay open for minutes.
  server.requestTimeout = 0;
  return new Promise((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(config.gatewayPort, "127.0.0.1", () => resolve());
  });
}

let local: net.Server | undefined;

/**
 * The gateway also listens on a socket, for runs in the sandbox, whose network of their
 * own does not reach this machine's 127.0.0.1 (sandbox.ts relays it to them). A call
 * still needs a turn's key.
 */
export function gatewayOnSocket(path: string): Promise<void> {
  if (!server) return Promise.resolve();
  try { rmSync(path, { force: true }); } catch { /* none */ }
  local = net.createServer((socket) => server!.emit("connection", socket));
  return new Promise((resolve, reject) => {
    local!.once("error", reject);
    local!.listen(path, () => { chmodSync(path, 0o666); resolve(); });
  });
}

export function stopGateway(): void { local?.close(); server?.close(); server?.closeAllConnections(); }
