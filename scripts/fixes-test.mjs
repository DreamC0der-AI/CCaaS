// Checks the fixes of the December 2026 audit against a CCaaS container of its own, made
// from a real image (scripts/fixes-test.sh starts it), with scripts/fake-claude.mjs as
// Claude Code, so nothing is sent to Claude:
//
//   - a run stopped at its request's limit is charged its price; a failed run is not;
//   - a track-id belongs to the end user who first used it;
//   - a new application key keeps the application's tasks and their conversations;
//   - a task's summary (how its last run ended, its answer) is kept with the task, and a
//     list of tasks does not read the event logs;
//   - a request through an untrusted proxy is warned about;
//   - a backup, and a restore of it;
//   - a stop lets a running run finish, and refuses new ones meanwhile;
//   - test mode: without an API key, applications are refused unless it is on.
//
//   node scripts/fixes-test.mjs <base url> <owner token> --dc="<docker compose command of the test project>"
import { execSync, spawn } from "node:child_process";

const [base, owner, ...flags] = process.argv.slice(2);
const dc = flags.find((f) => f.startsWith("--dc="))?.slice(5);
if (!base || !owner || !dc) {
  console.error('usage: node scripts/fixes-test.mjs <base url> <owner token> --dc="<docker compose command>"');
  process.exit(2);
}
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const run = Date.now().toString(36);
const APP = `fixes-${run}`;
const MODEL = "claude-fake";

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 700)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, { token = owner, body, headers = {} } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
const sh = (command, env = {}) => execSync(command, { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
const inside = (script) => sh(`${dc} exec -T -u ccaas ccaas sh -c ${JSON.stringify(script)}`);
async function healthy() {
  for (let i = 0; i < 90; i++) {
    try { if ((await fetch(`${API}/health`)).ok) return true; } catch { /* not yet */ }
    await sleep(1000);
  }
  return false;
}
/** Makes the container anew with these settings (the volumes stay). */
async function restartWith(env) {
  sh(`${dc} up -d --no-build ccaas`, env);
  await sleep(1500);
  return healthy();
}

let key;
const task = (body, token = key) => call("POST", "/tasks", { token, body: { request: "ask", ...body } });
const quota = async (userToken) => (await call("GET", `/quotas?application=${APP}&userToken=${userToken}`)).body.quotas?.[0] ?? { balance: 0, reserved: 0, available: 0 };
const topUp = (userToken, credits) => call("POST", "/quotas", { body: { application: APP, userToken, credits } });

try {
  const made = await call("POST", "/applications", { body: {
    name: APP, domain: ["*"],
    requests: {
      ask: { credit: 2, model: MODEL, tools: [], limits: { minutes: 0.05 } },
      // For the stop: a run long enough to still be going when the stop reaches the server.
      long: { credit: 2, model: MODEL, tools: [], limits: { minutes: 0.5 } },
    },
  } });
  if (made.status !== 201) throw new Error(`could not register the test application: ${JSON.stringify(made.body)}`);
  key = made.body.key;

  section("A run stopped at its request's limit is charged; a failed run is not");
  await topUp("alice", 20);
  let r = await task({ userToken: "alice", trackId: "t-limit", text: "sleep 20" });
  check("a run over its time limit: 409 over_limit", r.status === 409 && r.body.code === "over_limit", r.body);
  check("it is charged its price (2): the work was done", r.body.charged === 2 && r.body.creditLeft === 18, [r.body.charged, r.body.creditLeft]);
  r = await task({ userToken: "alice", trackId: "t-fail", text: "fail on purpose" });
  check("a failed run: 502 turn_failed", r.status === 502 && r.body.code === "turn_failed", r.body);
  check("it is not charged", r.body.charged === 0 && r.body.creditLeft === 18, [r.body.charged, r.body.creditLeft]);
  const ledger = (await call("GET", `/quotas/ledger?application=${APP}&userToken=alice`)).body.entries ?? [];
  check("the ledger's spent line says the run ended over its limit", ledger.some((e) => e.kind === "spent" && e.credits === -2 && e.outcome === "over_limit"), ledger);
  check("the ledger's returned line says the run failed", ledger.some((e) => e.kind === "returned" && e.outcome === "failed"), ledger);
  const runs = (await call("GET", `/runs?application=${APP}`)).body.runs ?? [];
  check("the record of runs has the over-limit run as charged", runs.some((x) => x.outcome === "over_limit" && x.charged === 2), runs.map((x) => [x.outcome, x.charged]));

  section("A track-id belongs to the end user who first used it");
  r = await task({ userToken: "alice", trackId: "t-shared", text: "hello" });
  check("alice's request on t-shared completes", r.status === 200 && r.body.outcome === "completed", r.body);
  await topUp("bob", 20);
  r = await task({ userToken: "bob", trackId: "t-shared", text: "what did alice say?" });
  check("bob on the same track-id: 409 track_id_taken", r.status === 409 && r.body.code === "track_id_taken", r.body);
  check("the error does not name the other user", !JSON.stringify(r.body).includes("alice"), r.body);
  const bob = await quota("bob");
  check("bob is not charged, and nothing is set aside", bob.balance === 20 && bob.reserved === 0, bob);
  r = await call("GET", "/tasks/t-shared", { token: key });
  check("the task is still alice's, with one request", r.body.task?.userToken === "alice" && r.body.task.turns === 1, r.body.task);
  r = await task({ userToken: "bob", trackId: "t-shared", text: "again", fresh: true });
  check("not with fresh: true either", r.status === 409 && r.body.code === "track_id_taken", r.body);

  section("A task's summary is kept with the task");
  r = await call("GET", "/tasks", { token: key });
  const byTrack = Object.fromEntries((r.body.tasks ?? []).map((t) => [t.trackId, t]));
  check("the completed task has its outcome and answer", byTrack["t-shared"]?.last?.outcome === "completed" && byTrack["t-shared"].last.result === "ok", byTrack["t-shared"]);
  check("the failed task has its outcome and no answer", byTrack["t-fail"]?.last?.outcome === "failed" && byTrack["t-fail"].last.result === null, byTrack["t-fail"]);
  check("the stopped task says over_limit", byTrack["t-limit"]?.last?.outcome === "over_limit", byTrack["t-limit"]);
  const id = byTrack["t-shared"]?.sessionId;
  inside(`mv /data/sessions/${id}/events.jsonl /data/sessions/${id}/events.away`);
  r = await call("GET", "/tasks", { token: key });
  const without = (r.body.tasks ?? []).find((t) => t.trackId === "t-shared");
  inside(`mv /data/sessions/${id}/events.away /data/sessions/${id}/events.jsonl`);
  check("with its event log moved away, the list still has the summary (it does not read the log)", without?.last?.result === "ok", without);

  section("A new application key keeps the tasks");
  r = await task({ userToken: "alice", trackId: "t-shared", text: "how many prompts before this one?" });
  check("before: the conversation has had one prompt", r.status === 200 && r.body.result === "1", r.body.result ?? r.body);
  const old = key;
  r = await call("POST", `/applications/${APP}/key`, { body: {} });
  check("a new key is made", r.status === 201 && typeof r.body.key === "string" && r.body.key !== old, r.body);
  key = r.body.key;
  r = await call("GET", "/tasks", { token: old });
  check("the old key stops working: 401", r.status === 401, r);
  r = await call("GET", "/tasks", { token: key });
  check("the new key sees the same three tasks", (r.body.tasks ?? []).length === 3, (r.body.tasks ?? []).map((t) => t.trackId));
  r = await task({ userToken: "alice", trackId: "t-shared", text: "how many prompts before this one?" });
  check("the conversation goes on with the new key", r.status === 200 && r.body.result === "2" && r.body.conversation === "continued", [r.body.result, r.body.conversation]);

  section("Deleting an end user's tasks");
  r = await call("DELETE", "/tasks?userToken=alice", { token: key });
  check("all three of alice's tasks are deleted", r.status === 200 && r.body.deletedTasks === 3, r.body);
  r = await call("GET", "/tasks", { token: key });
  check("none is left", (r.body.tasks ?? []).length === 0, r.body.tasks);

  section("A request through a proxy that is not trusted");
  r = await call("GET", "/status");
  check("no warning before", !(r.body.warnings ?? []).some((w) => /TRUSTED_PROXIES/.test(w)), r.body.warnings);
  await call("GET", "/status", { headers: { "X-Forwarded-For": "203.0.113.9" } });
  r = await call("GET", "/status");
  check("then GET /status warns about CCAAS_TRUSTED_PROXIES", (r.body.warnings ?? []).some((w) => /CCAAS_TRUSTED_PROXIES/.test(w)), r.body.warnings);
  check("and so does the server's log", /WARNING: requests come through a proxy/.test(inside("cat /data/logs/server.log")));

  section("Backup and restore");
  await topUp("carol", 52);
  r = await task({ userToken: "carol", trackId: "t-carol", text: "run:echo carols-secret" });
  const carols = r.body.sessionId;
  check("carol has a task with a reply", r.status === 200 && /carols-secret/.test(r.body.result), r.body);
  const owners = (await call("POST", "/sessions", { body: { title: "the owner's own" } })).body.session?.id;
  // Made by hand long ago: over the 30 days such a backup is kept.
  inside("cp /etc/hostname /backups/ccaas-manual-2001-01-01T00-00-00Z.tar.gz");
  const holds = (name) => inside(`tar -tzf /backups/${name}`);
  r = await call("POST", "/backups", { body: {} });
  check("POST /backups makes one", r.status === 201 && /^ccaas-manual-.*\.tar\.gz$/.test(r.body.backup?.name ?? "") && r.body.backup.bytes > 0, r.body);
  const backup = r.body.backup?.name;
  r = await call("GET", "/backups");
  check("GET /backups lists it", (r.body.backups ?? []).some((b) => b.name === backup), r.body);
  check("it holds the database and the applications", /\.\/ccaas\.db/.test(inside(`tar -tzf /backups/${backup}`)) && /applications\.json/.test(inside(`tar -tzf /backups/${backup}`)), inside(`tar -tzf /backups/${backup} | head -20`));
  check("it holds the owner's own session, and no task of an application", holds(backup).includes(owners) && !holds(backup).includes(carols), holds(backup));
  check("nothing of what carol was told is in it", inside(`tar -xzOf /backups/${backup} | grep -c carols-secret || true`).trim() === "0");
  check("the backup made by hand over 30 days ago is removed", !(r.body.backups ?? []).some((b) => b.name.includes("2001-01-01")), r.body.backups);
  r = await call("GET", "/backups", { token: key });
  check("an application's key cannot list backups: 403", r.status === 403, r);
  // A user who comes after the backup: the restored list does not know her folder.
  await topUp("erin", 10);
  r = await task({ userToken: "erin", trackId: "t-erin", text: "run:echo erins-secret > ~/note.txt; echo erins-secret > ~/../beside.txt; id -u" });
  const erinUid = /\d{5}/.exec(r.body.result ?? "")?.[0];
  check("erin has a user of her own", r.status === 200 && Boolean(erinUid), r.body);
  // Another whose folder cannot be emptied: a locked folder inside it.
  await topUp("ivan", 10);
  r = await task({ userToken: "ivan", trackId: "t-ivan", text: "run:mkdir ~/locked && echo ivans-secret > ~/locked/x && chmod 000 ~/locked; id -u" });
  const ivanUid = /\d{5}/.exec(r.body.result ?? "")?.[0];
  check("ivan has a user of his own", r.status === 200 && Boolean(ivanUid) && ivanUid !== erinUid, r.body);
  await topUp("carol", 25);
  check("carol has 75 now", (await quota("carol")).balance === 75);
  let out = "";
  try {
    sh(`${dc} stop ccaas`);
    // What a restore that was killed halfway leaves.
    sh(`${dc} run --rm --no-deps -T -u ccaas --entrypoint touch ccaas /data/.restoring`);
    let started = "";
    try { started = "it started: " + sh(`${dc} run --rm --no-deps -T ccaas`); } catch (err) { started = String(err.stdout ?? "") + String(err.stderr ?? err.message); }
    check("after a restore cut short the server does not start, and says why", /a restore was cut short/.test(started), started.slice(-600));
    out = sh(`${dc} run --rm --no-deps -T -u ccaas --entrypoint /opt/ccaas/restore.sh ccaas ${backup}`);
  } catch (err) { out = String(err.stdout ?? "") + String(err.stderr ?? err.message); }
  sh(`${dc} start ccaas`);
  check("the restore runs", /Done\./.test(out), out);
  check("the server comes back", await healthy());
  check("carol has 50 again, as in the backup", (await quota("carol")).balance === 50, await quota("carol"));
  r = await call("GET", "/backups");
  check("what was there before the restore is kept as a backup", (r.body.backups ?? []).filter((b) => b.kind === "manual").length >= 2, r.body.backups);
  const log = inside("cat /data/logs/server.log");
  const list = JSON.parse(inside("cat /data/spaces.json"));
  check("after the restore the folders of end users were emptied, and the mark is gone", /after a restore: emptied [1-9]/.test(log) && inside("ls /data/.restored 2>&1 || true").includes("No such file"), log.slice(-600));
  check("nothing is left beside erin's home folder either", !sh(`${dc} exec -T -u c${erinUid} ccaas ls /spaces/c${erinUid}`).includes("beside.txt") && inside("ls /data/.restoring 2>&1 || true").includes("No such file"));
  check("erin's emptied folder may be used again", list.free.includes(Number(erinUid)), list);
  check("ivan's, which could not be emptied, stays out of use", log.includes(`could not empty c${ivanUid}, which stays out of use`) && !list.free.includes(Number(ivanUid)) && list.next > Number(ivanUid), list);
  const kept = (r.body.backups ?? []).find((b) => b.kind === "manual" && b.name !== backup)?.name;
  check("that one too holds the owner's session and no task of an application", holds(kept).includes(owners) && !holds(kept).includes(carols), holds(kept));
  check("after the restore the owner's session is there, carol's task is not", (await call("GET", `/sessions/${owners}`)).status === 200 && (await call("GET", "/tasks/t-carol", { token: key })).status === 404);
  r = await task({ userToken: "carol", trackId: "t-carol", text: "how many prompts before this one?" });
  check("carol's next request starts a new conversation", r.status === 200 && r.body.conversation === "new" && r.body.result === "0", r.body);
  await topUp("carol", 2);
  for (const user of ["frank", "grace", "heidi"]) {
    await topUp(user, 10);
    r = await task({ userToken: user, trackId: `t-${user}`, text: "run:id -u; cat ~/note.txt ~/../beside.txt 2>&1" });
    check(`${user}, new after the restore, finds nobody's files`, r.status === 200 && !r.body.result.includes(ivanUid) && !/erins-secret/.test(r.body.result), r.body.result ?? r.body);
  }
  try { sh(`${dc} run --rm --no-deps -T -u ccaas --entrypoint /opt/ccaas/restore.sh ccaas ccaas-manual-1999-01-01T00-00-00Z.tar.gz`); check("a backup that is not there is refused", false); }
  catch (err) { check("a backup that is not there is refused", /there is no backup/.test(String(err.stderr)), String(err.stderr)); }

  section("A stop lets a running run finish");
  await topUp("dave", 20);
  r = await task({ userToken: "dave", trackId: "t-drain", text: "sleep 6", wait: false, request: "long" });
  check("a run is accepted", r.status === 202, r.body);
  await sleep(800);
  const started = Date.now();
  const stopping = new Promise((resolve) => spawn("sh", ["-c", `${dc} stop ccaas`], { stdio: "ignore" }).on("exit", resolve));
  await sleep(500);
  r = await task({ userToken: "dave", trackId: "t-drain-2", text: "hello" });
  check("meanwhile a new request: 503 server_stopping", r.status === 503 && r.body.code === "server_stopping", r.body);
  await stopping;
  check("the server stopped once the run was done, well within its 30 s", Date.now() - started < 20_000, `${Date.now() - started} ms`);
  sh(`${dc} start ccaas`);
  check("the server comes back", await healthy());
  r = await call("GET", "/tasks/t-drain", { token: key });
  check("the run finished (completed, not server_restarted)", r.body.task?.last?.outcome === "completed", r.body.task);
  check("and was charged", (await quota("dave")).balance === 18, await quota("dave"));
  check("the log says it waited for it", /stopping: 1 run still going/.test(inside("cat /data/logs/server.log")));

  section("Test mode");
  r = await call("GET", "/status");
  check("on (this test's default): GET /status says so", r.body.testMode === true && r.body.credentialKind === "subscription", [r.body.testMode, r.body.credentialKind]);
  check("off, without an API key: the server comes back", await restartWith({ CCAAS_TEST_MODE: "0", ANTHROPIC_API_KEY: "" }));
  r = await call("GET", "/status");
  check("GET /status says test mode is off, on a subscription login", r.body.testMode === false && r.body.credentialKind === "subscription", [r.body.testMode, r.body.credentialKind]);
  r = await task({ userToken: "dave", trackId: "t-mode", text: "hello" });
  check("a request: 503 api_key_required", r.status === 503 && r.body.code === "api_key_required", r.body);
  check("nothing is charged or set aside", (await quota("dave")).balance === 18 && (await quota("dave")).reserved === 0, await quota("dave"));
  check("the log says it at start", /Test mode is off and there is no API key/.test(inside("cat /data/logs/server.log")));
  check("off, with an API key: the server comes back", await restartWith({ CCAAS_TEST_MODE: "0", ANTHROPIC_API_KEY: "sk-ant-fixestest-not-a-real-key" }));
  r = await call("GET", "/status");
  check("GET /status says the calls are paid with an API key", r.body.testMode === false && r.body.credentialKind === "api-key", [r.body.testMode, r.body.credentialKind]);
  r = await task({ userToken: "dave", trackId: "t-mode", text: "hello" });
  check("a request runs", r.status === 200 && r.body.outcome === "completed", r.body);
} catch (err) {
  failures.push(String(err?.message ?? err));
  console.log(`\nStopped: ${err?.message ?? err}`);
} finally {
  await restartWith({}).catch(() => {});
  await call("DELETE", `/applications/${APP}`).catch(() => {});
  await call("DELETE", `/records/${APP}`).catch(() => {});
}

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
