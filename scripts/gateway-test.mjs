// Checks the gateway (the middleware that adds the Claude credential to model calls)
// with a credential from the environment and a stand-in for the Claude API, so that what
// the gateway sends out can be looked at. Nothing is sent to Claude and no real
// credential is involved.
//
//   scripts/gateway-suite.sh [image]      (a throwaway container; the usual way)
//   CCAAS_CONTAINER=<name> node scripts/gateway-test.mjs
//
// It needs `docker` and a running container named in CCAAS_CONTAINER; there is no
// default, so that it never runs in the real one by accident.
// Inside it, it starts a stand-in API on port 8795 and a second CCaaS server on port
// 8790 (gateway on 8791) with data of its own under /tmp/gateway-test, once with an API
// key and once with a long-lived token, and stops and removes them again.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const container = process.env.CCAAS_CONTAINER;
if (!container) { console.error("Set CCAAS_CONTAINER, or use scripts/gateway-suite.sh <image>."); process.exit(2); }
const DIR = "/tmp/gateway-test";
const FAKE_KEY = "sk-test-not-a-real-key";
const FAKE_TOKEN = "test-not-a-real-oauth-token";

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sh(user, command, { input, env = {}, detach = false } = {}) {
  const args = ["exec", ...(detach ? ["-d"] : ["-i"]), "-u", user, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), container, "sh", "-c", command];
  const r = spawnSync("docker", args, { input, encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** A request from inside the container. Returns { status, body, headers }. */
function request(url, { method = "GET", headers = {}, body } = {}) {
  const args = ["-sS", "--noproxy", "*", "-X", method, "-D", "-", ...Object.entries(headers).flatMap(([k, v]) => ["-H", `${k}: ${v}`]), ...(body !== undefined ? ["--data-binary", "@-"] : []), url];
  const out = execFileSync("docker", ["exec", "-i", "-u", "node", container, "curl", ...args], { input: body ?? "", encoding: "utf8" });
  const split = out.indexOf("\r\n\r\n");
  const head = out.slice(0, split).split("\r\n");
  const text = out.slice(split + 4);
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: Number(head[0].split(" ")[1]), headers: Object.fromEntries(head.slice(1).map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()])), body: parsed };
}

// The stand-in for the Claude API: it answers with what it received.
const UPSTREAM = `
import http from "node:http";
import { appendFileSync } from "node:fs";
http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString();
    appendFileSync("${DIR}/calls.log", req.method + " " + req.url + "\\n");
    if (req.url.includes("refuse")) { res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "stand-in says no" } })); }
    if (req.url.includes("stream")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: one\\ndata: " + Date.now() + "\\n\\n");
      return setTimeout(() => res.end("event: two\\ndata: " + Date.now() + "\\n\\n"), 1500);
    }
    res.writeHead(200, { "content-type": "application/json", "request-id": "req_stand_in" });
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
  });
}).listen(8795, "127.0.0.1");
`;

function stop(...what) {
  sh("root", `for f in ${what.map((w) => `${DIR}/${w}.pid`).join(" ")}; do [ -f $f ] && kill $(cat $f) 2>/dev/null; done; true`);
}

async function round(label, credentialEnv, expect) {
  section(`${label}: start a second server with this credential`);
  const ownerToken = randomBytes(24).toString("base64url");
  sh("ccaas", `rm -rf ${DIR}/data ${DIR}/spaces; mkdir -p ${DIR}/data ${DIR}/spaces/login; : > ${DIR}/calls.log; chmod 666 ${DIR}/calls.log`);
  sh("root", `echo $$ > ${DIR}/server.pid; exec /opt/ccaas/entrypoint.sh node /opt/ccaas/server.js > ${DIR}/server.log 2>&1`, {
    detach: true,
    env: {
      PORT: 8790, HOST: "127.0.0.1", CCAAS_GATEWAY_PORT: 8791, CCAAS_DATA_DIR: `${DIR}/data`, CCAAS_SPACES_DIR: `${DIR}/spaces`, CCAAS_TOKEN: ownerToken,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:8795", ...credentialEnv,
    },
  });
  const api = (method, path, body) => request(`http://127.0.0.1:8790/api/v1${path}`, {
    method, headers: { Authorization: `Bearer ${ownerToken}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let status;
  for (let i = 0; i < 40 && !status; i++) {
    await sleep(500);
    try { const r = api("GET", "/status"); if (r.status === 200) status = r.body; } catch { /* not up yet */ }
  }
  check("the second server is up", Boolean(status), sh("root", `tail -5 ${DIR}/server.log`).out);
  if (!status) return;
  check("GET /status: the credential is shielded", status.isolation?.credential === "shielded" && status.claude?.credential === "shielded", status.isolation);
  check(`GET /status: logged in, by ${expect.method}`, status.claude?.loggedIn === true && status.claude?.authMethod === expect.method, status.claude);

  section(`${label}: what Claude Code would be given`);
  const key = api("POST", "/gateway/keys", {});
  const env = key.body?.env ?? {};
  check("POST /gateway/keys gives the gateway's address and a key", key.status === 201 && env.ANTHROPIC_BASE_URL === "http://127.0.0.1:8791" && /^ccgw_/.test(env.ANTHROPIC_AUTH_TOKEN ?? ""), key.body);
  check("the key is not the credential", ![FAKE_KEY, FAKE_TOKEN].includes(env.ANTHROPIC_AUTH_TOKEN));
  check("calls to the gateway are kept off the outgoing proxy", String(env.NO_PROXY).split(",").includes("127.0.0.1"), env.NO_PROXY);

  section(`${label}: a model call through the gateway`);
  const sent = JSON.stringify({ model: "claude-test", max_tokens: 5, messages: [{ role: "user", content: "héllo ✓" }] });
  const calls = () => sh("node", `cat ${DIR}/calls.log`).out.trim().split("\n").filter(Boolean);
  const r = request(`${env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
    method: "POST", body: sent,
    headers: { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`, "Content-Type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219", "x-app": "cli" },
  });
  const got = r.body?.headers ?? {};
  check("the call reaches the API and its answer comes back, with status and headers", r.status === 200 && r.headers["request-id"] === "req_stand_in", r);
  check("path and query are kept", r.body?.url === "/v1/messages?beta=true" && r.body?.method === "POST", r.body?.url);
  check("the body is kept, byte for byte", r.body?.body === sent, r.body?.body);
  check("the gateway key is not sent on", !JSON.stringify(got).includes(env.ANTHROPIC_AUTH_TOKEN));
  expect.headers(got);
  check("Claude Code's other headers are kept", got["anthropic-version"] === "2023-06-01" && got["x-app"] === "cli" && String(got["anthropic-beta"]).includes("claude-code-20250219"), got);

  const viaApiKeyHeader = request(`${env.ANTHROPIC_BASE_URL}/v1/messages/count_tokens`, { method: "POST", body: sent, headers: { "x-api-key": env.ANTHROPIC_AUTH_TOKEN, "Content-Type": "application/json" } });
  check("the key is also taken from x-api-key, and count_tokens passes", viaApiKeyHeader.status === 200 && viaApiKeyHeader.body?.url === "/v1/messages/count_tokens", viaApiKeyHeader);

  const stream = request(`${env.ANTHROPIC_BASE_URL}/v1/messages?stream`, { method: "POST", body: sent, headers: { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`, "Content-Type": "application/json" } });
  check("a streamed answer comes back whole", stream.status === 200 && typeof stream.body === "string" && stream.body.includes("event: one") && stream.body.includes("event: two"), stream);

  const refused = request(`${env.ANTHROPIC_BASE_URL}/v1/messages?refuse`, { method: "POST", body: sent, headers: { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`, "Content-Type": "application/json" } });
  check("an error of the API is passed back as it is", refused.status === 401 && refused.body?.error?.message === "stand-in says no", refused);

  section(`${label}: what the gateway refuses`);
  const before = calls().length;
  for (const [what, url, headers, method, status] of [
    ["no key", "/v1/messages", {}, "POST", 401],
    ["a made-up key", "/v1/messages", { Authorization: "Bearer ccgw_made-up" }, "POST", 401],
    ["the credential itself as the key", "/v1/messages", { "x-api-key": expect.value }, "POST", 401],
    ["the owner's CCaaS token as the key", "/v1/messages", { Authorization: `Bearer ${ownerToken}` }, "POST", 401],
    ["another path of the API", "/v1/files", { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` }, "POST", 404],
    ["the account's profile", "/api/oauth/profile", { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` }, "GET", 404],
    ["a GET of the model call path", "/v1/messages", { Authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` }, "GET", 404],
  ]) {
    const x = request(`${env.ANTHROPIC_BASE_URL}${url}`, { method, headers: { ...headers, "Content-Type": "application/json" }, body: method === "POST" ? "{}" : undefined });
    check(`${what}: ${status}, in the API's error shape`, x.status === status && x.body?.type === "error" && typeof x.body.error?.message === "string" && !JSON.stringify(x.body).includes(expect.value), x);
  }
  check("none of those reached the API", calls().length === before, calls().slice(before));
  const outside = sh("node", "curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://$(hostname -i | cut -d' ' -f1):8791/v1/messages -X POST -d '{}'");
  check("the gateway listens on loopback only", outside.out.trim() === "000", outside.out);

  const log = sh("ccaas", `cat ${DIR}/server.log`).out;
  check("the server's log does not hold the credential or a gateway key", !log.includes(expect.value) && !log.includes("ccgw_"), log.slice(0, 500));
  stop("server");
  await sleep(1500);
}

try {
  sh("root", `mkdir -p ${DIR} && chmod 777 ${DIR}`);
  stop("server", "upstream");
  sh("node", `cat > ${DIR}/upstream.mjs`, { input: UPSTREAM });
  sh("node", `echo $$ > ${DIR}/upstream.pid; exec node ${DIR}/upstream.mjs`, { detach: true });
  await sleep(800);

  await round("An API key", { ANTHROPIC_API_KEY: FAKE_KEY }, {
    method: "api key", value: FAKE_KEY,
    headers: (got) => {
      check("the API key is put on as x-api-key", got["x-api-key"] === FAKE_KEY, Object.keys(got));
      check("no Authorization header goes out", got.authorization === undefined, got.authorization);
      check("no login marker is added for an API key", !String(got["anthropic-beta"]).includes("oauth"), got["anthropic-beta"]);
    },
  });
  await round("A long-lived token (claude setup-token)", { CLAUDE_CODE_OAUTH_TOKEN: FAKE_TOKEN }, {
    method: "token", value: FAKE_TOKEN,
    headers: (got) => {
      check("the token is put on as Authorization: Bearer", got.authorization === `Bearer ${FAKE_TOKEN}`, Object.keys(got));
      check("no x-api-key goes out", got["x-api-key"] === undefined, got["x-api-key"]);
      check("the login marker is added to anthropic-beta", String(got["anthropic-beta"]).split(",").includes("oauth-2025-04-20"), got["anthropic-beta"]);
    },
  });
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  stop("server", "upstream");
  await sleep(500);
  // Each user removes what it made; root here has no right to remove other users' files.
  sh("ccaas", `rm -rf ${DIR}/data ${DIR}/spaces ${DIR}/calls.log 2>/dev/null; true`);
  sh("node", `rm -f ${DIR}/upstream.mjs ${DIR}/upstream.pid 2>/dev/null; true`);
  sh("root", `rm -rf ${DIR} 2>/dev/null; true`);
}

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  failed: ${f}`);
process.exit(failures.length ? 1 : 0);
