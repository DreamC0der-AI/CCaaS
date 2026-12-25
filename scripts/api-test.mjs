// Checks a running CCaaS server over HTTP, the way another client would use it.
//
//   node scripts/api-test.mjs <base url> <owner token> [--turns] [--cors=<allowed origin>] [--model=<id>]
//   node scripts/api-test.mjs http://localhost:8787 "$(./ccaas token)" --turns
//
// Without --turns nothing is sent to Claude, so the run is free. With --turns it runs a
// few short turns (on --model, default claude-haiku-5-5), which costs a few cents.
// --cors names an origin the server allows (CCAAS_CORS_ORIGINS); without it only the
// refusal of other origins is checked. Everything the script creates it deletes again.

const [base, owner, ...flags] = process.argv.slice(2);
if (!base || !owner) {
  console.error("usage: node scripts/api-test.mjs <base url> <owner token> [--turns] [--cors=<origin>] [--model=<id>]");
  process.exit(2);
}
const flag = (name) => flags.find((f) => f === `--${name}` || f.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const withTurns = flags.includes("--turns");
const corsOrigin = flag("cors");
const model = flag("model") || "claude-haiku-5-5";
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const host = new URL(base).host;

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);

/** One call. `token` null sends none. Returns { status, body, headers }. */
async function call(method, path, { token = owner, body, headers = {}, url } = {}) {
  const res = await fetch(url ?? `${API}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, seconds = 60) {
  for (let i = 0; i < seconds * 4; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const made = { sessions: [], tokens: [] };
async function newSession(fields = {}, token = owner) {
  const r = await call("POST", "/sessions", { token, body: { model, ...fields } });
  if (r.status !== 201) throw new Error(`could not create a session: ${r.status} ${JSON.stringify(r.body)}`);
  made.sessions.push(r.body.session.id);
  return r.body.session;
}

async function run() {
  // ---------------------------------------------------------------- version in the path
  const released = JSON.parse((await import("node:fs")).readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  check("the server names the version in package.json", health.body.version === released, [health.body.version, released]);
  section("Version in the path");
  const health = await call("GET", "/health", { token: null });
  check("GET /api/v1/health answers and names apiVersion v1", health.status === 200 && health.body.apiVersion === "v1", health.body);
  const oldHealth = await call("GET", "", { token: null, url: `${base}/api/health` });
  check("the old path /api/health still answers the same", oldHealth.status === 200 && oldHealth.body.version === health.body.version, oldHealth.body);
  const status = await call("GET", "/status");
  check("GET /status names apiVersion and clientNotes", status.body.apiVersion === "v1" && Array.isArray(status.body.clientNotes), status.body);
  const oldStatus = await call("GET", "", { url: `${base}/api/status` });
  check("the old path /api/status works with the token", oldStatus.status === 200, oldStatus.status);

  // ---------------------------------------------------------------- error codes
  section("Errors carry a code");
  let r = await call("GET", "/status", { token: null });
  check("no token: 401 unauthorized", r.status === 401 && r.body.code === "unauthorized" && typeof r.body.error === "string", r);
  r = await call("GET", "/status", { token: "not-a-token" });
  check("wrong token: 401 unauthorized", r.status === 401 && r.body.code === "unauthorized", r);
  r = await call("GET", "/sessions/00000000-0000-4000-8000-000000000000");
  check("unknown session: 404 session_not_found", r.status === 404 && r.body.code === "session_not_found", r);
  r = await call("GET", "/nothing-here");
  check("unknown route: 404 not_found", r.status === 404 && r.body.code === "not_found", r);
  r = await call("POST", "/sessions", { headers: { "Content-Type": "text/plain" } });
  check("no JSON content type: 415 unsupported_media_type", r.status === 415 && r.body.code === "unsupported_media_type", r);
  r = await call("POST", "/sessions", { body: { permissionMode: "nonsense" } });
  check("bad field: 400 invalid_request", r.status === 400 && r.body.code === "invalid_request", r);
  r = await call("POST", "/login", { token: null, body: { token: "wrong" } });
  check("wrong login token: 401 wrong_token", r.status === 401 && r.body.code === "wrong_token", r);

  // ---------------------------------------------------------------- other origins
  section("Other origins (CORS)");
  const evil = "https://evil.example";
  r = await call("OPTIONS", "/sessions", { token: null, headers: { Origin: evil, "Access-Control-Request-Method": "POST" } });
  check("preflight from an origin that is not allowed: 403, no allow header",
    r.status === 403 && r.body.code === "origin_not_allowed" && !r.headers.get("access-control-allow-origin"), { status: r.status, body: r.body });
  r = await call("GET", "/status", { headers: { Origin: evil } });
  check("a call from an origin that is not allowed gets no allow header", !r.headers.get("access-control-allow-origin"), r.headers.get("access-control-allow-origin"));
  if (corsOrigin) {
    r = await call("OPTIONS", "/sessions", {
      token: null,
      headers: { Origin: corsOrigin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization, content-type" },
    });
    check("preflight from the allowed origin: 204 with allow headers",
      r.status === 204 && r.headers.get("access-control-allow-origin") === corsOrigin
      && /POST/.test(r.headers.get("access-control-allow-methods") ?? "") && /Authorization/i.test(r.headers.get("access-control-allow-headers") ?? ""),
      { status: r.status, origin: r.headers.get("access-control-allow-origin") });
    check("the preflight never allows cookies", !r.headers.get("access-control-allow-credentials"), r.headers.get("access-control-allow-credentials"));
    r = await call("GET", "/status", { headers: { Origin: corsOrigin } });
    check("a call with a token from the allowed origin: 200 with allow header",
      r.status === 200 && r.headers.get("access-control-allow-origin") === corsOrigin && /Origin/.test(r.headers.get("vary") ?? ""), r.status);
    r = await call("GET", "/status", { token: null, headers: { Origin: corsOrigin } });
    check("an error for the allowed origin is readable too (401 with allow header)",
      r.status === 401 && r.headers.get("access-control-allow-origin") === corsOrigin, r.status);
  } else console.log("  skip  allowed-origin checks (no --cors given)");
  // The cookie belongs to the page of this server only.
  r = await call("POST", "/login", { token: null, body: { token: owner } });
  const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  check("POST /login sets the cookie", r.status === 200 && cookie.startsWith("ccaas_token="), r.status);
  r = await call("GET", "/status", { token: null, headers: { Cookie: cookie } });
  check("the cookie alone works (no Origin, as on a same-origin GET)", r.status === 200, r.status);
  r = await call("POST", "/sessions", { token: null, body: { permissionMode: "nonsense" }, headers: { Cookie: cookie, Origin: new URL(base).origin } });
  check("the cookie works with this server's own Origin", r.status === 400, r.status);
  r = await call("GET", "/status", { token: null, headers: { Cookie: cookie, Origin: corsOrigin ?? evil } });
  check("the cookie is not taken from another origin: 401", r.status === 401, r.status);

  // ---------------------------------------------------------------- client tokens
  section("Client tokens");
  r = await call("GET", "/whoami");
  check("the login token is the owner", r.body.client?.kind === "owner" && r.body.client.id === "owner", r.body);
  const name = `api-test-${Date.now()}`;
  r = await call("POST", "/tokens", { body: { name } });
  const client = r.body;
  if (client.token?.id) made.tokens.push(client.token.id);
  check("POST /tokens: 201 with id, name and the secret", r.status === 201 && client.token?.name === name && /^tok_/.test(client.token.id) && typeof client.secret === "string" && client.secret.length > 30, r.body);
  r = await call("POST", "/tokens", { body: { name } });
  check("the same name again: 409 name_taken", r.status === 409 && r.body.code === "name_taken", r);
  r = await call("GET", "/tokens");
  const listed = r.body.tokens?.find((t) => t.id === client.token.id);
  check("GET /tokens lists it, without the secret", Boolean(listed) && !JSON.stringify(r.body).includes(client.secret) && !("hash" in listed), r.body);
  r = await call("GET", "/whoami", { token: client.secret });
  check("the client token is that client", r.body.client?.kind === "client" && r.body.client.id === client.token.id && r.body.client.name === name, r.body);
  r = await call("GET", "/tokens", { token: client.secret });
  check("a client token cannot list tokens: 403 owner_required", r.status === 403 && r.body.code === "owner_required", r);
  r = await call("POST", "/tokens", { token: client.secret, body: { name: `${name}-2` } });
  check("a client token cannot make tokens: 403", r.status === 403, r);
  const mine = await newSession({ title: "api-test: by a client" }, client.secret);
  check("a session made with the client token records who made it", mine.createdBy?.id === client.token.id && mine.createdBy.name === name, mine.createdBy);
  check("and lives in that client's space", mine.space === client.token.id, mine.space);
  const owners = await newSession({ title: "api-test: by the owner" });
  check("a session made by the owner has no space of a client", owners.space === undefined, owners.space);
  r = await call("GET", "/sessions?limit=500", { token: client.secret });
  check("the client's session list holds its own sessions only", r.status === 200 && r.body.sessions.length === 1 && r.body.sessions[0].id === mine.id, r.body.sessions?.map((x) => x.id));
  r = await call("GET", `/sessions/${owners.id}`, { token: client.secret });
  check("the client asking for the owner's session: 404 session_not_found", r.status === 404 && r.body.code === "session_not_found", r);
  r = await call("POST", `/sessions/${owners.id}/messages`, { token: client.secret, body: { text: "hi" } });
  check("the client prompting the owner's session: 404", r.status === 404, r);
  r = await call("GET", `/sessions/${owners.id}/files`, { token: client.secret });
  check("the client listing the owner's files: 404", r.status === 404, r);
  r = await call("DELETE", `/sessions/${owners.id}`, { token: client.secret });
  check("the client deleting the owner's session: 404, and it is still there", r.status === 404 && (await call("GET", `/sessions/${owners.id}`)).status === 200, r);
  r = await call("GET", `/sessions/${mine.id}`);
  check("the owner sees the client's session", r.status === 200 && r.body.session.id === mine.id, r);
  r = await call("POST", "/gateway/keys", { token: client.secret, body: {} });
  check("a client token cannot ask for a gateway key: 403 owner_required", r.status === 403 && r.body.code === "owner_required", r);
  r = await call("GET", "/tokens");
  check("lastUsedAt is filled after use", Boolean(r.body.tokens.find((t) => t.id === client.token.id)?.lastUsedAt), r.body);

  // ---------------------------------------------------------------- the note about the client
  section("What Claude is told about the client");
  check("a new session has clientNote none", mine.clientNote === "none", mine.clientNote);
  const web = await newSession({ title: "api-test: web note", clientNote: "web" });
  check("clientNote web can be asked for", web.clientNote === "web", web.clientNote);
  r = await call("POST", "/sessions", { body: { clientNote: "terminal" } });
  check("an unknown clientNote: 400", r.status === 400, r);
  r = await call("PATCH", `/sessions/${web.id}`, { body: { clientNote: "none" } });
  check("PATCH changes clientNote", r.status === 200 && r.body.session.clientNote === "none", r.body);
  await call("PATCH", `/sessions/${web.id}`, { body: { clientNote: "web" } });

  // ---------------------------------------------------------------- paging of sessions
  section("Paging of the session list");
  await newSession({ title: "api-test: third" });
  const everything = [];
  let cursor = null, pages = 0, tooBig = false;
  do {
    r = await call("GET", `/sessions?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (r.body.sessions.length > 2) tooBig = true;
    everything.push(...r.body.sessions.map((s) => s.id));
    cursor = r.body.nextCursor;
    pages++;
  } while (cursor && pages < 1000);
  check("pages hold at most `limit` sessions", !tooBig);
  check("following nextCursor gives every session once", new Set(everything).size === everything.length && made.sessions.every((id) => everything.includes(id)),
    { total: everything.length, unique: new Set(everything).size });
  check("it took more than one page, and the last has nextCursor null", pages >= 2 && cursor === null, { pages, cursor });
  r = await call("GET", "/sessions?cursor=garbage");
  check("a made-up cursor: 400 invalid_cursor", r.status === 400 && r.body.code === "invalid_cursor", r);
  r = await call("GET", "/sessions?limit=0");
  check("limit=0: 400", r.status === 400, r);

  // ---------------------------------------------------------------- open approvals, without a turn
  section("Open tool approvals");
  r = await call("GET", `/sessions/${mine.id}/permissions`);
  check("GET /sessions/:id/permissions on an idle session: empty list", r.status === 200 && Array.isArray(r.body.permissions) && r.body.permissions.length === 0, r);
  r = await call("GET", "/permissions");
  check("GET /permissions (all sessions) answers a list", r.status === 200 && Array.isArray(r.body.permissions), r);
  r = await call("POST", `/sessions/${mine.id}/permissions/nope`, { body: { behavior: "allow" } });
  check("answering a request that does not exist: 404 permission_not_found", r.status === 404 && r.body.code === "permission_not_found", r);

  if (withTurns) await turns(client, mine, web);
  else console.log("\n(turns not run: pass --turns to also check waiting, failures, approvals and event paging)");

  // ---------------------------------------------------------------- revoking
  section("Revoking a client token");
  r = await call("DELETE", `/tokens/${client.token.id}`);
  check("DELETE /tokens/:id: 200", r.status === 200, r);
  made.tokens = made.tokens.filter((id) => id !== client.token.id);
  r = await call("GET", "/whoami", { token: client.secret });
  check("the revoked token is refused: 401", r.status === 401, r);
  r = await call("DELETE", `/tokens/${client.token.id}`);
  check("revoking it again: 404 token_not_found", r.status === 404 && r.body.code === "token_not_found", r);
  r = await call("GET", "/whoami");
  check("the owner's token still works", r.status === 200, r.status);
}

// A prompt that keeps a turn busy for a while. (A plain `sleep` is refused by Claude Code and then run in the background.)
const SLOW = "Use the Bash tool once, in the foreground, to run exactly this command, and wait for it: node -e \"setTimeout(()=>{},100000)\"";

async function turns(client, mine, web) {
  // ---------------------------------------------------------------- a turn that works
  section("A turn that finishes (wait=1)");
  let r = await call("POST", `/sessions/${mine.id}/messages?wait=1`, {
    token: client.secret,
    body: { text: "Does your system prompt say that you are running inside CCaaS, a web chat client? Answer with exactly one word: yes or no." },
  });
  const end = r.body.events?.findLast((e) => e.type === "turn_end");
  check("200, ok true, with a result", r.status === 200 && r.body.ok === true && typeof r.body.result === "string", { status: r.status, error: r.body.error });
  check("turn_end says outcome completed", end?.outcome === "completed", end);
  check("the prompt event records the client that sent it", r.body.events?.[0]?.type === "prompt" && r.body.events[0].by?.id === client.token.id, r.body.events?.[0]);
  check("with clientNote none Claude is not told about the web page", /^\W*no\b/i.test(r.body.result ?? ""), r.body.result);

  r = await call("POST", `/sessions/${web.id}/messages?wait=1`, {
    body: { text: "Does your system prompt say that you are running inside CCaaS, a web chat client? Answer with exactly one word: yes or no." },
  });
  check("with clientNote web Claude is told about the web page", r.status === 200 && /^\W*yes\b/i.test(r.body.result ?? ""), r.body.result ?? r.body);
  check("the owner's prompt is recorded as owner", r.body.events?.[0]?.by?.id === "owner", r.body.events?.[0]);

  // ---------------------------------------------------------------- event paging
  section("Paging of the event log");
  const full = await call("GET", `/sessions/${mine.id}/events?limit=5000`);
  const total = full.body.events.length;
  check("the whole log in one call says hasMore false", full.body.hasMore === false && total > 3, { total, hasMore: full.body.hasMore });
  const seqs = [];
  let after = 0, more = true, firstMore, calls = 0;
  while (more && calls < 1000) {
    r = await call("GET", `/sessions/${mine.id}/events?after=${after}&limit=3`);
    if (firstMore === undefined) firstMore = r.body.hasMore;
    if (r.body.events.length > 3) seqs.push(-1);
    seqs.push(...r.body.events.map((e) => e.seq));
    after = seqs[seqs.length - 1];
    more = r.body.hasMore;
    calls++;
  }
  check("limit=3 says hasMore true on the first page", firstMore === true, firstMore);
  check("following `after` page by page gives the same log, in order", JSON.stringify(seqs) === JSON.stringify(full.body.events.map((e) => e.seq)), { paged: seqs.length, total });

  // ---------------------------------------------------------------- a turn that fails
  section("A turn that fails (wait=1)");
  const broken = await newSession({ title: "api-test: fails", model: "no-such-model-for-the-api-test" });
  r = await call("POST", `/sessions/${broken.id}/messages?wait=1`, { body: { text: "Say hi." } });
  check("not 200 any more: 502 with code turn_failed, ok false, a message, and the events",
    r.status === 502 && r.body.code === "turn_failed" && r.body.ok === false && typeof r.body.error === "string" && r.body.error.length > 0 && Array.isArray(r.body.events),
    { status: r.status, code: r.body.code, error: r.body.error });
  console.log(`        message was: ${String(r.body.error).slice(0, 160)}`);
  check("its turn_end says outcome failed", r.body.events?.findLast((e) => e.type === "turn_end")?.outcome === "failed", r.body.events?.at(-1));

  // ---------------------------------------------------------------- a turn that is stopped
  section("A turn that is stopped (wait=1)");
  const slow = await newSession({ title: "api-test: stopped" });
  const waiting = call("POST", `/sessions/${slow.id}/messages?wait=1`, { body: { text: SLOW } });
  await until("the turn to run", async () => (await call("GET", `/sessions/${slow.id}`)).body.session.status === "running", 20);
  r = await call("POST", `/sessions/${slow.id}/messages`, { body: { text: "second" } });
  check("a second prompt while it runs: 409 session_busy", r.status === 409 && r.body.code === "session_busy", r);
  await sleep(4000);
  r = await call("POST", `/sessions/${slow.id}/interrupt`);
  check("POST /interrupt: interrupted true", r.body.interrupted === true, r.body);
  r = await waiting;
  check("the waiting call answers 409 with code turn_interrupted", r.status === 409 && r.body.code === "turn_interrupted" && r.body.ok === false, { status: r.status, code: r.body.code });
  check("its turn_end says outcome interrupted", r.body.events?.findLast((e) => e.type === "turn_end")?.outcome === "interrupted", r.body.events?.at(-1));

  // ---------------------------------------------------------------- an approval, found without the log
  section("A tool approval, found without reading the log");
  const asking = await newSession({ title: "api-test: approval", permissionMode: "default" }, client.secret);
  r = await call("POST", `/sessions/${asking.id}/messages`, { body: { text: "Use the Bash tool to run exactly this command and nothing else: touch approved-by-test.txt" } });
  check("the prompt is accepted: 202", r.status === 202, r);
  const open = await until("an open approval", async () => {
    const first = (await call("GET", `/sessions/${asking.id}/permissions`)).body.permissions?.[0];
    if (!first && (await call("GET", `/sessions/${asking.id}`)).body.session.status === "idle") throw new Error("the turn ended without asking for approval");
    return first;
  }, 90);
  check("GET /sessions/:id/permissions shows the open request with its tool and input",
    typeof open.requestId === "string" && open.toolName === "Bash" && open.sessionId === asking.id && typeof open.seq === "number" && open.input !== undefined, open);
  r = await call("GET", "/permissions");
  check("GET /permissions shows it too, with its session", r.body.permissions.some((p) => p.requestId === open.requestId && p.sessionId === asking.id), r.body);
  r = await call("GET", `/sessions/${asking.id}`);
  check("the session says waiting", r.body.session.waiting === true, r.body.session.waiting);
  r = await call("GET", "/permissions", { token: client.secret });
  check("the client sees the open request of its own session", r.body.permissions.some((p) => p.requestId === open.requestId), r.body);
  r = await call("POST", `/sessions/${asking.id}/permissions/${open.requestId}`, { token: client.secret, body: { behavior: "allow" } });
  check("answering it: 200", r.status === 200, r);
  r = await call("GET", `/sessions/${asking.id}/permissions`);
  check("after the answer the list is empty", r.body.permissions.length === 0, r.body);
  await until("the turn to end", async () => (await call("GET", `/sessions/${asking.id}`)).body.session.status === "idle", 120);
  r = await call("GET", `/sessions/${asking.id}/events?limit=5000`);
  const answer = r.body.events.find((e) => e.type === "permission_response");
  check("the permission_response records the client that answered", answer?.behavior === "allow" && answer.by?.id === client.token.id, answer);
  check("the turn completed", r.body.events.findLast((e) => e.type === "turn_end")?.outcome === "completed", r.body.events.at(-1));
  r = await call("GET", `/sessions/${asking.id}/files`);
  check("and the allowed command really ran", r.body.files.some((f) => f.path === "approved-by-test.txt"), r.body.files);
}

try {
  await run();
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  for (const id of made.sessions) await call("DELETE", `/sessions/${id}`).catch(() => {});
  for (const id of made.tokens) await call("DELETE", `/tokens/${id}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
