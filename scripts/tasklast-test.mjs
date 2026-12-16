// Checks what a task tells a caller that did not wait (wait: false), the share of each
// application in the places to run, the warning about a model that has no price, and
// the daily cap of an application.
// It starts a server of its own from dist/server.js with scripts/fake-claude.mjs as the
// claude command, on a spare port and with folders it makes and removes; it needs no
// running CCaaS and sends nothing to Claude.
//
//   npm run build && node scripts/tasklast-test.mjs [--port=8793]

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";

const port = Number(process.argv.find((f) => f.startsWith("--port="))?.slice(7) || 8793);
const API = `http://127.0.0.1:${port}/api/v1`;
const root = mkdtempSync(join(tmpdir(), "ccaas-tasklast-"));
const OWNER = "owner-token-for-the-tasklast-test";

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 900)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server;
let output = "";
async function start() {
  for (const d of ["data", "workspace", "spaces", "home/.claude"]) mkdirSync(join(root, d), { recursive: true });
  server = spawn(process.execPath, ["dist/server.js"], {
    env: {
      PATH: process.env.PATH, HOME: join(root, "home"), PORT: String(port), HOST: "127.0.0.1", CCAAS_TOKEN: OWNER,
      CCAAS_DATA_DIR: join(root, "data"), CCAAS_WORKSPACE_DIR: join(root, "workspace"), CCAAS_SPACES_DIR: join(root, "spaces"),
      CCAAS_OWNER_HOME: join(root, "home"), CLAUDE_CONFIG_DIR: join(root, "home/.claude"), CCAAS_BACKUP_DIR: join(root, "backups"),
      CCAAS_BACKUP_KEEP: "0", CCAAS_IDLE_DAYS: "0", CCAAS_GATEWAY_PORT: String(port + 1), CCAAS_TEST_MODE: "1",
      CLAUDE_BIN: resolve("scripts/fake-claude.mjs"), CCAAS_MAX_CONCURRENT_TURNS: "2",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { output += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${API}/health`)).ok) return; } catch { /* not up yet */ }
    if (server.exitCode !== null) break;
    await sleep(100);
  }
  throw new Error(`the server did not start:\n${output}`);
}

async function call(method, path, { token = OWNER, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const request = (credit, over = {}) => ({ credit, model: "claude-haiku-5-5", tools: [], subAgents: false, ...over });
async function register(name, requests) {
  const r = await call("POST", "/applications", { body: { name, domain: ["*"], requests } });
  if (r.status !== 201) throw new Error(`registering ${name}: ${JSON.stringify(r.body)}`);
  return r.body.key;
}
async function topUp(application, userToken, credits) {
  const r = await call("POST", "/quotas", { body: { application, userToken, credits } });
  if (r.status !== 200) throw new Error(`topping up ${application}: ${JSON.stringify(r.body)}`);
}
const send = (key, body) => call("POST", "/tasks", { token: key, body: { userToken: "u1", ...body } });
const task = async (key, trackId) => (await call("GET", `/tasks/${encodeURIComponent(trackId)}`, { token: key })).body.task;
async function settled(key, trackId) {
  for (let i = 0; i < 200; i++) {
    const t = await task(key, trackId);
    if (t && t.status === "idle" && !t.queued && t.last) return t;
    await sleep(100);
  }
  return task(key, trackId);
}

try {
  section("A model with no price is warned about by check-apps");
  const apps = join(root, "apps");
  mkdirSync(apps, { recursive: true });
  writeFileSync(join(apps, "typo.json"), JSON.stringify({ name: "typo", domain: ["*"], requests: { ask: request(1, { model: "claude-haiku-5-55", limits: { costUsd: 0.01 } }) } }));
  const checked = spawnSync(process.execPath, ["dist/server.js", "check-apps", apps], { encoding: "utf8", env: { ...process.env, CCAAS_DATA_DIR: join(root, "data") } });
  check("check-apps still says ok (a warning, not an error)", checked.status === 0 && /ok\s+typo\.json/.test(checked.stdout), checked.stdout + checked.stderr);
  check("it warns that the model has no price", /warning: ask: the model claude-haiku-5-55 has no price/.test(checked.stdout), checked.stdout);
  check("it says a cost limit stops such runs", /stopped at the first model call/.test(checked.stdout), checked.stdout);
  writeFileSync(join(apps, "typo.json"), JSON.stringify({ name: "typo", domain: ["*"], requests: { ask: request(1) } }));
  const clean = spawnSync(process.execPath, ["dist/server.js", "check-apps", apps], { encoding: "utf8", env: { ...process.env, CCAAS_DATA_DIR: join(root, "data") } });
  check("a known model gives no warning", clean.status === 0 && !/warning/.test(clean.stdout), clean.stdout);

  await start();
  const keyA = await register("share-a", { ask: request(3), short: request(2, { limits: { minutes: 0.02 } }) });
  const keyB = await register("share-b", { ask: request(1) });
  await topUp("share-a", "u1", 100);
  await topUp("share-b", "u1", 100);

  section("wait: false: the task keeps what the run was charged");
  let r = await send(keyA, { request: "ask", trackId: "nw-ok", text: "hello", wait: false });
  check("the call is accepted at once", r.status === 202 && r.body.status === "accepted", r);
  let t = await settled(keyA, "nw-ok");
  check("last says completed, with the answer", t?.last?.outcome === "completed" && t.last.result === "ok", t);
  check("last has the request, its price and what was charged", t?.last?.request === "ask" && t.last.credit === 3 && t.last.charged === 3, t?.last);
  check("last has the credit left", t?.last?.creditLeft === 97, t?.last);
  check("a completed run has no code or error", t?.last && !("code" in t.last) && !("error" in t.last), t?.last);
  check("the task has queued: 0", t?.queued === 0, t);

  r = await send(keyA, { request: "ask", trackId: "nw-fail", text: "fail on purpose", wait: false });
  t = await settled(keyA, "nw-fail");
  check("a failed run: outcome failed, code turn_failed", t?.last?.outcome === "failed" && t.last.code === "turn_failed", t?.last);
  check("it has an error", typeof t?.last?.error === "string" && t.last.error.length > 0, t?.last);
  check("it was not charged, and the credit is back", t?.last?.charged === 0 && t.last.creditLeft === 97, t?.last);

  r = await send(keyA, { request: "short", trackId: "nw-limit", text: "sleep 5", wait: false });
  t = await settled(keyA, "nw-limit");
  check("a run past its limit: over_limit, with the limit in error", t?.last?.outcome === "over_limit" && t.last.code === "over_limit" && /minutes, the limit of its request/.test(t.last.error ?? ""), t?.last);
  check("it was charged", t?.last?.charged === 2 && t.last.creditLeft === 95, t?.last);

  r = await send(keyA, { request: "ask", trackId: "w-same", text: "fail on purpose" });
  t = await task(keyA, "w-same");
  check("a waiting call and the task say the same", r.status === 502 && t?.last?.code === r.body.code && t.last.error === r.body.error && t.last.charged === r.body.charged && t.last.creditLeft === r.body.creditLeft, { reply: r.body, last: t?.last });

  section("Each application gets its share of the places (2 places, a share of 1)");
  // share-a fills both places and has a third request waiting; then share-b asks.
  await send(keyA, { request: "ask", trackId: "a1", text: "sleep 2", wait: false });
  await send(keyA, { request: "ask", trackId: "a2", text: "sleep 7", wait: false });
  await sleep(500);
  await send(keyA, { request: "ask", trackId: "a3", text: "sleep 1", wait: false });
  await sleep(300);
  await send(keyB, { request: "ask", trackId: "b1", text: "sleep 3", wait: false });
  await sleep(300);
  const before = await Promise.all([task(keyA, "a3"), task(keyB, "b1")]);
  check("both places taken: a3 and b1 wait", before[0]?.queued === 1 && before[1]?.queued === 1, before);
  check("the queue is shown", before.every((x) => x?.turns === 0), before);
  // a1 ends after 2 s. The free place goes to share-b, which runs nothing, not to a3.
  await sleep(2200);
  const after = await Promise.all([task(keyA, "a3"), task(keyB, "b1")]);
  check("b1 got the place a1 left", after[1]?.status === "running" && after[1].turns === 1, after[1]);
  check("a3 still waits: share-a already runs its share while share-b waited", after[0]?.queued === 1 && after[0].turns === 0, after[0]);
  const b1 = await settled(keyB, "b1");
  const a3 = await settled(keyA, "a3");
  check("b1 completed", b1?.last?.outcome === "completed", b1);
  check("a3 ran after all", a3?.last?.outcome === "completed", a3);

  await settled(keyA, "a2");

  section("Alone, an application uses every place");
  await send(keyA, { request: "ask", trackId: "c1", text: "sleep 2", wait: false });
  await send(keyA, { request: "ask", trackId: "c2", text: "sleep 2", wait: false });
  await sleep(600);
  const both = await Promise.all([task(keyA, "c1"), task(keyA, "c2")]);
  check("two requests of one application run at once", both.every((x) => x?.status === "running"), both);
  await Promise.all([settled(keyA, "c1"), settled(keyA, "c2")]);

  section("The daily cap of an application");
  r = await call("PUT", "/applications/share-b/daily-cap", { body: { dailyUsd: 2 } });
  check("the owner sets a daily cap", r.status === 200 && r.body.application?.dailyUsd === 2, r);
  r = await call("PUT", "/applications/share-b/daily-cap", { token: keyB, body: { dailyUsd: 1000 } });
  check("the application's own key cannot", r.status === 403, r);
  r = await call("PUT", "/applications/share-b/daily-cap", { body: { dailyUsd: -1 } });
  check("a cap must be above 0", r.status === 400, r);
  r = await send(keyB, { request: "ask", trackId: "cap1", text: "hello" });
  check("below the cap a request runs", r.status === 200, r);
  // Runs of fake-claude cost nothing: a run that cost $2.50 today is written straight into the record.
  const db = new DatabaseSync(join(root, "data", "ccaas.db"));
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO runs (ts, application, request, user_token, track_id, session_id, model, backend, outcome, credit, charged, simulated_usd)
    VALUES (?, 'share-b', 'ask', 'u1', 'cap0', 'x', 'claude-haiku-5-5', 'claude-code', 'completed', 1, 1, 2.5)`).run(now);
  const yesterday = new Date(Date.now() - 2 * 86400_000).toISOString();
  db.prepare(`INSERT INTO runs (ts, application, request, user_token, track_id, session_id, model, backend, outcome, credit, charged, simulated_usd)
    VALUES (?, 'share-a', 'ask', 'u1', 'cap0', 'x', 'claude-haiku-5-5', 'claude-code', 'completed', 1, 1, 9)`).run(yesterday);
  db.close();
  const capBefore = (await call("GET", "/quotas?application=share-b&userToken=u1")).body.quotas?.[0]?.available;
  r = await send(keyB, { request: "ask", trackId: "cap2", text: "hello" });
  check("past the cap: 429 daily_cap_reached", r.status === 429 && r.body.code === "daily_cap_reached", r);
  check("it says the cap, what was spent and when it starts again", r.body.dailyUsd === 2 && r.body.spentUsd === 2.5 && typeof r.body.resetsAt === "string" && Date.parse(r.body.resetsAt) > Date.now(), r.body);
  check("nothing is charged", (await call("GET", "/quotas?application=share-b&userToken=u1")).body.quotas?.[0]?.available === capBefore);
  r = await send(keyB, { request: "ask", trackId: "cap3", text: "hello", wait: false });
  check("wait: false is refused the same way", r.status === 429 && r.body.code === "daily_cap_reached", r);
  r = await call("PUT", "/applications/share-a/daily-cap", { body: { dailyUsd: 5 } });
  r = await send(keyA, { request: "ask", trackId: "cap4", text: "hello" });
  check("another day's runs do not count, nor another application's", r.status === 200, r);
  r = await call("PUT", "/applications/share-b/daily-cap", { body: { dailyUsd: 3 } });
  r = await send(keyB, { request: "ask", trackId: "cap5", text: "hello" });
  check("a higher cap lets requests run again", r.status === 200, r);
  r = await call("PUT", "/applications/share-b/daily-cap", { body: { dailyUsd: null } });
  check("null clears the cap", r.status === 200 && r.body.application?.dailyUsd === undefined, r);
} catch (err) {
  failures.push(String(err));
  console.log(`  FAIL  ${(err && err.stack) || err}`);
} finally {
  if (server && server.exitCode === null) { const gone = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await gone; }
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join("\n")); process.exit(1); }
