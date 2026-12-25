// The chat demo's own server: a small example of an application that runs beside CCaaS.
//
// It shows the three things an application's server does:
//   1. It has its own users, and CCaaS is told nothing of them: a call names the task
//      (the conversation, a random id) and the call, never a user.
//   2. It holds the key CCaaS gave the application, which sends tasks. The browser never gets it.
//   3. It keeps its users' credit itself, in its own ledger: it takes the payment (here a
//      simulated one: no money moves), sets its own prices, and charges for a reply
//      that came, or for a run that used up its limits.
//
// A demo set up before CCaaS 0.6 has its users' balances in CCaaS until balances.mjs moved
// them here; until then CCaaS charges, by user token, and the top-up key adds credit.
//
// No dependencies: Node 22.13 or later, with its built-in SQLite.
//
//   node applications/chat/server.mjs        settings from the environment or applications/chat/.env
//
//   CHAT_PORT            8790
//   CHAT_HOST            127.0.0.1 (0.0.0.0 in a container)
//   CHAT_DATA_DIR        applications/chat/data
//   CCAAS_URL            http://localhost:8787/api/v1: the API's address, as in docs/DEPLOY.md
//                        (an address without /api/v1 still works: it is added)
//   CCAAS_KEY            the application's key (from registering applications/chat/application.json).
//                        CCAAS_APP_KEY, the name in .env, is read when CCAAS_KEY is not set
//   CCAAS_TOPUP_KEY      the application's top-up key; only while the balances are still in CCaaS
//   CHAT_REQUEST         chat: the registered request a plain chat's messages are sent as
//   CHAT_WEB_REQUEST     web: the registered request of a chat with web access (tools and a few
//                        allowed sites, see application.json); empty to offer plain chat only
//   CHAT_FREE_CREDITS    0: credits a new user starts with, as a gift from the application
//   CHAT_SHOP            on: users buy credits themselves (simulated payment). off: no shop;
//                        new users get CHAT_FREE_CREDITS and no more
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { extname, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APP_KEY, CCAAS_URL, DATA_DIR, here, HOST, PORT, setting, TOPUP_KEY } from "./settings.mjs";

const REQUEST = setting("CHAT_REQUEST", "chat");
const WEB_REQUEST = setting("CHAT_WEB_REQUEST", "web");
const FREE_CREDITS = Math.max(0, Math.floor(Number(setting("CHAT_FREE_CREDITS", "0")) || 0));
const SHOP = setting("CHAT_SHOP", "on") !== "off";

/**
 * The kinds of conversation a user can start. Each is one registered request of the
 * application (application.json): a plain chat with no tools, and a chat that may read
 * web pages, but only of the sites its request lists. The sandbox of CCaaS refuses the
 * rest, and the reply says which sites it refused.
 */
const definition = (() => { try { return JSON.parse(readFileSync(join(here, "application.json"), "utf8")); } catch { return { requests: {} }; } })();
const MODES = [
  { id: "chat", request: REQUEST, title: "Chat", about: "No tools: Claude only answers." },
  ...(WEB_REQUEST ? [{
    id: "web", request: WEB_REQUEST, title: "Chat with web access",
    about: "Claude may read web pages, but the sandbox lets through only the sites listed.",
    sites: definition.requests?.[WEB_REQUEST]?.network?.allow ?? [],
  }] : []),
];
const modeOf = (id) => MODES.find((m) => m.id === id) ?? MODES[0];

/** What a user can buy. Prices are for show: the payment is simulated. */
const PACKS = [
  { id: "small", credits: 10, price: "$1.00" },
  { id: "medium", credits: 60, price: "$5.00" },
  { id: "large", credits: 150, price: "$10.00" },
];

// ---------- this application's own records ----------

mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(join(DATA_DIR, "chat.db"));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password   TEXT NOT NULL,          -- salt:hash (scrypt)
  user_token TEXT NOT NULL UNIQUE,   -- the id CCaaS knew this user by while it kept the balances
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logins (
  id         TEXT PRIMARY KEY,       -- the cookie's value
  user_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id         TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  title      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  role            TEXT NOT NULL,     -- user, assistant
  text            TEXT NOT NULL,
  charged         INTEGER,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages (conversation_id, id);
CREATE TABLE IF NOT EXISTS orders (
  id         TEXT PRIMARY KEY,       -- also the payment's id in the ledger
  user_id    INTEGER NOT NULL,
  pack       TEXT NOT NULL,
  credits    INTEGER NOT NULL,
  price      TEXT NOT NULL,
  status     TEXT NOT NULL,          -- pending, paid
  created_at TEXT NOT NULL,
  paid_at    TEXT
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- Every change of a user's credit; the balance is the sum. Lines are only added.
CREATE TABLE IF NOT EXISTS ledger (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  at      TEXT NOT NULL,
  kind    TEXT NOT NULL,             -- topup, spent (and what CCaaS called its own lines)
  credits INTEGER NOT NULL,
  ref     TEXT NOT NULL UNIQUE       -- the payment or the call it is for: each counts once
);
CREATE INDEX IF NOT EXISTS ledger_by_user ON ledger (user_id);
PRAGMA busy_timeout = 5000;
`);
// Databases made before a column existed get it here.
const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
// The kind of conversation (MODES): chat or web.
if (!columns("conversations").includes("mode")) db.exec("ALTER TABLE conversations ADD COLUMN mode TEXT NOT NULL DEFAULT 'chat'");
// The sites the sandbox refused while this reply was made, as JSON: [{ host, port, reason, count }].
if (!columns("messages").includes("blocked")) db.exec("ALTER TABLE messages ADD COLUMN blocked TEXT");

const now = () => new Date().toISOString();
const newId = (prefix, bytes = 9) => `${prefix}_${randomBytes(bytes).toString("base64url")}`;

class Refusal extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

// ---------- credit ----------

// Who keeps the balances: this server ("own"), or CCaaS until balances.mjs moved them. A new demo keeps its own.
const meta = (key) => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value;
if (!meta("balances") && !db.prepare("SELECT 1 FROM users LIMIT 1").get()) db.prepare("INSERT INTO meta (key, value) VALUES ('balances', 'own')").run();
const own = () => meta("balances") === "own";
function open() {
  if (meta("paused") === "1") throw new Refusal(503, "The demo is being updated. Try again in a few minutes. You were not charged.", "updating");
}
/** What one message of each kind costs, in credits. */
const PRICES = { [REQUEST]: 1, ...(WEB_REQUEST ? { [WEB_REQUEST]: 3 } : {}) };
/** Endings without a reply that are charged all the same: the run used up what its request allows. */
const USED_UP = new Set(["over_limit", "turn_timed_out"]);
/** What messages on their way will cost, by user: credit that cannot be spent twice. */
const held = new Map();
const hold = (user, credits) => held.set(user.id, (held.get(user.id) ?? 0) + credits);
const available = (user) => db.prepare("SELECT coalesce(sum(credits), 0) AS n FROM ledger WHERE user_id = ?").get(user.id).n - (held.get(user.id) ?? 0);
const record = (user, kind, credits, ref) => db.prepare("INSERT OR IGNORE INTO ledger (user_id, at, kind, credits, ref) VALUES (?, ?, ?, ?, ?)").run(user.id, now(), kind, credits, ref);

// What a user is told when CCaaS gave no reply, in plain words, by the error type CCaaS
// returned (docs/API.md, Outcomes and Tasks by track-id). Some endings are charged: a run
// stopped at its limit or at the time limit did the work, so CCaaS charges its price.
const NO_REPLY = {
  over_limit: "That needed more work than one message allows, so it was stopped.",
  turn_timed_out: "That took too long, so it was stopped.",
  turn_failed: "Claude ran into an error and gave no reply.",
  turn_interrupted: "The reply was stopped before it was finished.",
  session_deleted: "This conversation was deleted while it was being answered.",
  api_key_required: "The chat is not open to users yet: the service has no API key for Claude. The owner of this demo has to set one up.",
  sandbox_unavailable: "The chat service cannot run requests safely on this server right now (its sandbox is not available). The owner of this demo has to fix the server.",
  server_stopping: "The chat service is restarting. Try again in a minute.",
  server_restarted: "The chat service restarted while answering. Try again.",
  not_started: "The chat service could not start on your message. Try again.",
  queue_full: "The chat service is busy. Try again in a minute.",
  server_busy: "The chat service is busy. Try again in a minute.",
  no_free_space: "The chat service has no room for more users right now. Try again later.",
  application_disabled: "The chat is switched off by the owner of this demo.",
  no_backend: "The chat service cannot run the model this chat uses yet.",
};
const SETUP_ERRORS = new Set(["unauthorized", "domain_not_allowed", "application_not_registered", "request_not_allowed", "model_fixed", "set_by_registry", "invalid_input", "invalid_track_id", "invalid_user_token", "tasks_only"]);
function noReply(data) {
  const code = data.code ?? "";
  const why = NO_REPLY[code]
    ?? (SETUP_ERRORS.has(code) ? `This demo is not set up right for the chat service (${code}). The owner of this demo has to fix it.`
      : `No reply came back${code ? ` (${code})` : ""}.`);
  const charged = typeof data.charged === "number" ? data.charged : 0;
  return `${why} ${charged > 0 ? `It used ${charged} ${charged === 1 ? "credit" : "credits"}.` : "You were not charged."}`;
}

// ---------- users and logins ----------

function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  return `${salt}:${scryptSync(password, salt, 32).toString("hex")}`;
}
function passwordMatches(password, stored) {
  const [salt, hash] = stored.split(":");
  const a = Buffer.from(hash ?? "", "hex");
  const b = scryptSync(password, salt ?? "", 32);
  return a.length === b.length && timingSafeEqual(a, b);
}

const LOGIN_DAYS = 30;
function loginCookie(id, seconds, secure) {
  return `chat_login=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? "; Secure" : ""}`;
}
function startLogin(userId) {
  const id = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO logins (id, user_id, expires_at) VALUES (?, ?, ?)").run(id, userId, Date.now() + LOGIN_DAYS * 86_400_000);
  return id;
}
function cookieOf(req) {
  return /(?:^|;\s*)chat_login=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? "")?.[1];
}
function userOf(req) {
  const id = cookieOf(req);
  if (!id) return undefined;
  const row = db.prepare("SELECT u.* FROM logins l JOIN users u ON u.id = l.user_id WHERE l.id = ? AND l.expires_at > ?").get(id, Date.now());
  return row ?? undefined;
}

// A few wrong passwords from one address slow the next ones down.
const failures = new Map();
function tooManyFailures(address) {
  const f = failures.get(address);
  return Boolean(f && f.count >= 8 && Date.now() - f.at < 60_000);
}
function noteFailure(address) {
  const f = failures.get(address);
  if (!f || Date.now() - f.at > 60_000) failures.set(address, { count: 1, at: Date.now() });
  else f.count++;
  if (failures.size > 10_000) failures.clear();
}

// ---------- talking to CCaaS ----------

/** One call to CCaaS with one of the application's two keys. */
async function ccaas(key, method, path, body) {
  if (!key) throw new Refusal(503, "This demo is not set up yet: its keys for CCaaS are missing. See applications/chat/README.md.", "not_set_up");
  let res;
  try {
    res = await fetch(`${CCAAS_URL}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // A task waits for the model; everything else answers at once.
      signal: AbortSignal.timeout(path === "/tasks" ? 600_000 : 15_000),
    });
  } catch (err) {
    console.error(`CCaaS did not answer ${method} ${path.split("?")[0]}: ${err.name}`);
    throw new Refusal(502, "The chat service cannot be reached right now.", "ccaas_unreachable");
  }
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/** What the user has left. */
async function creditsOf(user) {
  if (own()) return available(user);
  const { status, data } = await ccaas(APP_KEY, "GET", `/quotas?userToken=${encodeURIComponent(user.user_token)}`);
  if (status !== 200) throw new Refusal(502, "The credit balance cannot be read right now.", "ccaas_error");
  return data.quotas?.[0]?.available ?? 0;
}

/** Adds credit for a payment. A payment id counts once, so calling again is safe. */
async function topUp(user, credits, paymentId, note) {
  open();
  if (own()) {
    record(user, "topup", credits, paymentId);
    return available(user);
  }
  const { status, data } = await ccaas(TOPUP_KEY, "POST", "/quotas", { userToken: user.user_token, credits, paymentId, note });
  if (status !== 200) {
    console.error(`top-up refused by CCaaS: ${status} ${data.code ?? ""} ${data.error ?? ""}`);
    throw new Refusal(502, "The credit could not be added. Nothing was lost: try again.", "topup_failed");
  }
  return data.quota.available;
}

// ---------- the routes ----------

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};

async function readJson(req) {
  // A JSON body cannot be sent by a plain cross-site form: with the SameSite cookie this keeps other sites out.
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new Refusal(415, "send JSON", "json_required");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100_000) throw new Refusal(413, "that is too long", "too_large");
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* refused below */ }
  throw new Refusal(400, "the body is not a JSON object", "bad_json");
}

const busy = new Set(); // conversations with a message on its way

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  const secure = req.headers["x-forwarded-proto"] === "https";
  const address = req.socket.remoteAddress ?? "";

  if (route === "GET /api/health") return json(res, 200, { ok: true, setUp: Boolean(APP_KEY && (own() || TOPUP_KEY)) });

  if (route === "POST /api/signup" || route === "POST /api/login") {
    if (tooManyFailures(address)) throw new Refusal(429, "Too many tries. Wait a minute.", "slow_down");
    const body = await readJson(req);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (route === "POST /api/signup") {
      if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,30}$/u.test(name)) throw new Refusal(400, "A name is 2 to 31 letters, digits, spaces or . _ -", "bad_name");
      if (password.length < 8 || password.length > 200) throw new Refusal(400, "A password is at least 8 characters.", "bad_password");
      if (db.prepare("SELECT 1 FROM users WHERE name = ?").get(name)) throw new Refusal(409, "That name is taken.", "name_taken");
      // Only used while CCaaS keeps the balances.
      const userToken = newId("u", 12);
      const { lastInsertRowid } = db.prepare("INSERT INTO users (name, password, user_token, created_at) VALUES (?, ?, ?, ?)").run(name, hashPassword(password), userToken, now());
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(lastInsertRowid);
      if (FREE_CREDITS > 0) await topUp(user, FREE_CREDITS, `welcome:${userToken}`, "welcome gift").catch(() => {});
      return json(res, 201, { ok: true, name: user.name }, { "Set-Cookie": loginCookie(startLogin(user.id), LOGIN_DAYS * 86_400, secure) });
    }
    const user = db.prepare("SELECT * FROM users WHERE name = ?").get(name);
    if (!user || !passwordMatches(password, user.password)) {
      noteFailure(address);
      throw new Refusal(401, "Wrong name or password.", "wrong_login");
    }
    return json(res, 200, { ok: true, name: user.name }, { "Set-Cookie": loginCookie(startLogin(user.id), LOGIN_DAYS * 86_400, secure) });
  }
  if (route === "POST /api/logout") {
    const id = cookieOf(req);
    if (id) db.prepare("DELETE FROM logins WHERE id = ?").run(id);
    return json(res, 200, { ok: true }, { "Set-Cookie": loginCookie("", 0, secure) });
  }

  const user = userOf(req);
  if (!user) throw new Refusal(401, "Log in first.", "login_required");

  if (route === "GET /api/me") {
    return json(res, 200, {
      name: user.name, credits: await creditsOf(user), pricePerMessage: PRICES[REQUEST], shop: SHOP, packs: SHOP ? PACKS : [],
      modes: MODES.map(({ id, title, about, sites, request }) => ({ id, title, about, sites, price: PRICES[request] ?? null })),
    });
  }

  // ----- conversations -----
  if (route === "GET /api/conversations") {
    return json(res, 200, { conversations: db.prepare("SELECT id, title, mode, updated_at AS updatedAt FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200").all(user.id) });
  }
  if (parts[1] === "conversations" && parts[2]) {
    // A user reaches their own conversations only.
    const conversation = db.prepare("SELECT * FROM conversations WHERE id = ? AND user_id = ?").get(parts[2], user.id);
    if (!conversation) throw new Refusal(404, "No such conversation.", "not_found");
    // The track-id of a conversation: one task in CCaaS per conversation, continued by every message.
    const trackId = `chat.${conversation.id}`;
    if (parts.length === 3 && req.method === "GET") {
      const messages = db.prepare("SELECT role, text, charged, blocked, created_at AS at FROM messages WHERE conversation_id = ? ORDER BY id").all(conversation.id)
        .map((m) => ({ ...m, blocked: m.blocked ? JSON.parse(m.blocked) : undefined }));
      return json(res, 200, { id: conversation.id, title: conversation.title, mode: modeOf(conversation.mode).id, messages, busy: busy.has(conversation.id) });
    }
    if (parts.length === 3 && req.method === "DELETE") {
      if (busy.has(conversation.id)) throw new Refusal(409, "Wait for the reply first.", "busy");
      db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(conversation.id);
      db.prepare("DELETE FROM conversations WHERE id = ?").run(conversation.id);
      await ccaas(APP_KEY, "DELETE", `/tasks/${encodeURIComponent(trackId)}`).catch(() => {});
      return json(res, 200, { ok: true });
    }
    if (parts.length === 4 && parts[3] === "messages" && req.method === "POST") {
      const text = String((await readJson(req)).text ?? "").trim();
      if (!text || text.length > 8000) throw new Refusal(400, "A message is 1 to 8000 characters.", "bad_message");
      if (busy.has(conversation.id)) throw new Refusal(409, "Wait for the reply to your last message.", "busy");
      open();
      // A conversation keeps its kind: every message of it is sent as the same request.
      const request = modeOf(conversation.mode).request;
      const mine = own(), price = mine ? PRICES[request] : 0, callId = newId("m");
      const noCredit = () => new Refusal(402, SHOP ? "You have no credit left. Buy credits to go on." : "You have no credit left. Ask the owner of this demo for more.", "no_credit");
      if (mine && available(user) < price) throw noCredit();
      busy.add(conversation.id);
      hold(user, price);
      try {
        const { status, data } = await ccaas(APP_KEY, "POST", "/tasks", mine
          ? { request, trackId, callId, continue: true, text }
          : { request, userToken: user.user_token, trackId, text });
        if (status === 402) throw noCredit();
        if (status !== 200 || !data.ok) {
          console.error(`CCaaS did not answer a message: ${status} ${data.code ?? ""} ${data.error ?? ""}`);
          // A run stopped at its limits did the work and is charged, or it could be repeated for nothing.
          const used = mine && USED_UP.has(data.code) ? price : 0;
          if (used) record(user, "spent", -used, `${trackId}/${callId}`);
          throw new Refusal(502, noReply(mine ? { ...data, charged: used } : data), data.code ?? "no_reply");
        }
        const at = now(), reply = String(data.result ?? ""), charged = mine ? price : data.charged ?? 0;
        // The sites the sandbox refused for this reply (network_blocked), to show under it.
        const blocked = Array.isArray(data.blocked) && data.blocked.length ? data.blocked : undefined;
        // The reply and its price are written together.
        db.exec("BEGIN");
        try {
          const insert = db.prepare("INSERT INTO messages (conversation_id, role, text, charged, blocked, created_at) VALUES (?, ?, ?, ?, ?, ?)");
          insert.run(conversation.id, "user", text, null, null, at);
          insert.run(conversation.id, "assistant", reply, charged, blocked ? JSON.stringify(blocked) : null, at);
          const first = !db.prepare("SELECT 1 FROM messages WHERE conversation_id = ? LIMIT 1 OFFSET 2").get(conversation.id);
          db.prepare("UPDATE conversations SET updated_at = ?, title = ? WHERE id = ?").run(at, first ? text.slice(0, 60) : conversation.title, conversation.id);
          if (mine) record(user, "spent", -price, `${trackId}/${callId}`);
          db.exec("COMMIT");
        } catch (err) { db.exec("ROLLBACK"); throw err; }
        // available() still counts this message as held; its price is in the ledger now.
        return json(res, 200, { reply, charged, credits: mine ? available(user) + price : data.creditLeft ?? null, blocked });
      } finally {
        hold(user, -price);
        busy.delete(conversation.id);
      }
    }
  }
  if (route === "POST /api/conversations") {
    const wanted = (await readJson(req)).mode ?? "chat";
    const mode = MODES.find((m) => m.id === wanted);
    if (!mode) throw new Refusal(400, "No such kind of conversation.", "bad_mode");
    const id = newId("c");
    db.prepare("INSERT INTO conversations (id, user_id, title, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, user.id, "New conversation", mode.id, now(), now());
    return json(res, 201, { id, title: "New conversation", mode: mode.id });
  }

  // ----- buying credits (simulated) -----
  if (!SHOP && parts[1] === "orders") throw new Refusal(403, "Buying credits is switched off here. Ask the owner of this demo for credits.", "shop_off");
  if (route === "GET /api/orders") {
    return json(res, 200, { orders: db.prepare("SELECT id, pack, credits, price, status, created_at AS createdAt, paid_at AS paidAt FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").all(user.id) });
  }
  if (route === "POST /api/orders") {
    const wanted = (await readJson(req)).pack;
    const pack = PACKS.find((p) => p.id === wanted);
    if (!pack) throw new Refusal(400, "No such pack.", "bad_pack");
    const id = newId("order");
    db.prepare("INSERT INTO orders (id, user_id, pack, credits, price, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)").run(id, user.id, pack.id, pack.credits, pack.price, now());
    return json(res, 201, { order: { id, pack: pack.id, credits: pack.credits, price: pack.price, status: "pending" } });
  }
  if (parts[1] === "orders" && parts[2] && parts[3] === "pay" && parts.length === 4 && req.method === "POST") {
    // Here a real application would be told by its payment provider that the money
    // arrived (a signed webhook), not by the browser. This demo takes the user's click
    // as the payment: no money moves.
    await readJson(req);
    const order = db.prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?").get(parts[2], user.id);
    if (!order) throw new Refusal(404, "No such order.", "not_found");
    if (order.status === "paid") return json(res, 200, { ok: true, credits: await creditsOf(user), added: 0 });
    // The order's id is the payment id: if this runs again, nothing is added the second time.
    const credits = await topUp(user, order.credits, order.id, `${order.pack} pack, simulated payment`);
    db.prepare("UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ?").run(now(), order.id);
    return json(res, 200, { ok: true, credits, added: order.credits });
  }

  throw new Refusal(404, "not found", "not_found");
}

// ---------- the page ----------

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2" };
const PUBLIC = join(here, "public");
function page(res, path) {
  const file = join(PUBLIC, normalize(path === "/" ? "/index.html" : path));
  if (!file.startsWith(PUBLIC) || !existsSync(file) || !statSync(file).isFile()) throw new Refusal(404, "not found", "not_found");
  res.writeHead(200, {
    "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
    "Cache-Control": "no-cache",
    "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  createReadStream(file).pipe(res);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  // One line per call of the API, so that "nothing happened" can be looked up.
  if (url.pathname.startsWith("/api/") && url.pathname !== "/api/health") {
    const began = Date.now();
    res.on("close", () => console.log(`${new Date().toISOString()} ${req.method} ${url.pathname} ${res.writableFinished ? res.statusCode : "gone"} ${Date.now() - began}ms`));
  }
  const handle = async () => {
    if (url.pathname.startsWith("/api/")) return api(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") throw new Refusal(405, "method not allowed", "method_not_allowed");
    page(res, url.pathname);
  };
  handle().catch((err) => {
    if (!(err instanceof Refusal)) console.error(err);
    if (res.headersSent) return res.destroy();
    json(res, err instanceof Refusal ? err.status : 500, { error: err instanceof Refusal ? err.message : "Something went wrong.", code: err.code ?? "error" });
  });
});
// A reply can take a while: the model is working.
server.requestTimeout = 0;
server.listen(PORT, HOST, () => {
  console.log(`Chat demo on http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}, CCaaS at ${CCAAS_URL}`);
  if (!APP_KEY || !(own() || TOPUP_KEY)) console.log("Its key for CCaaS is not set yet. Run: node applications/chat/setup.mjs <CCaaS address> <owner token>");
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { server.close(); db.close(); process.exit(0); });
