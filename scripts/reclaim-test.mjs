// Checks that CCaaS gives back what a run and a session hold, against a running server:
//
//   - stopping a run, or deleting its session, also stops what it started (a long shell
//     command), and nothing a finished run left in the background survives it;
//   - deleting a session removes Claude Code's record of its conversation too;
//   - a task answers whether its conversation is new, continued or lost;
//   - `fresh: true` deletes the earlier conversation; DELETE /tasks?userToken= deletes one
//     user's tasks; deleting an application deletes its tasks;
//   - every ending has its name (outcome), and the server's log file names it too;
//   - with --restart, a run cut short by a restart is closed as server_restarted.
//
//   node scripts/reclaim-test.mjs <base url> <owner token> [--model=<id>] [--container=<name>]
//        [--data=<data folder, for a server on this machine>] [--restart="<command>"]
//
// With --container the processes and files are looked at inside that container (docker
// exec); without it, on this machine. On a real Claude Code it runs about ten short turns
// on --model (default claude-haiku-5-5), a few cents. With scripts/fake-claude.mjs as the
// claude command (scripts/reclaim-test.sh does this in a container of its own) nothing
// is sent to Claude. Everything it creates it deletes again.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [base, owner, ...flags] = process.argv.slice(2);
if (!base || !owner) {
  console.error('usage: node scripts/reclaim-test.mjs <base url> <owner token> [--model=<id>] [--container=<name>] [--data=<folder>] [--restart="<command>"]');
  process.exit(2);
}
const flag = (name) => flags.find((f) => f.startsWith(`--${name}=`))?.slice(name.length + 3);
const model = flag("model") || "claude-haiku-5-5";
const container = flag("container");
const dataDir = flag("data");
const restart = flag("restart");
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const run = Date.now().toString(36);
const APP = `reclaim-test-${run}`;

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 600)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${owner}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

// --- looking at processes and files, here or in the container ---
const inContainer = (user, script) => execFileSync("docker", ["exec", "-u", user, container, "sh", "-c", script], { encoding: "utf8" });
function processes() {
  return container ? inContainer("ccaas", "ps -eo args") : execFileSync("ps", ["-Ao", "args"], { encoding: "utf8" });
}
const sleeping = (n) => processes().split("\n").some((l) => new RegExp(`^(\\S*/)?sleep ${n}$`).test(l.trim()));
async function until(what, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) if (await what()) return true;
  return what();
}
/** The user and Claude Code folder of a session's space. */
function placeOf(space) {
  if (!container) return { user: undefined, claude: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude") };
  if (!space) return { user: "node", claude: "/home/node/.claude" };
  const uid = JSON.parse(inContainer("ccaas", "cat /data/spaces.json")).users[space];
  // An end user's space whose last task was deleted is emptied and its user given back: nothing is there.
  if (uid === undefined) return { user: undefined, claude: undefined };
  return { user: `c${uid}`, claude: `/spaces/c${uid}/home/.claude` };
}
function conversationThere(session) {
  const id = session.claudeSessionId ?? session.id;
  const { user, claude } = placeOf(session.space);
  if (container) return claude !== undefined && inContainer(user, `ls ${claude}/projects/*/${id}.jsonl 2>/dev/null || true`).trim() !== "";
  const projects = join(claude, "projects");
  return existsSync(projects) && readdirSync(projects).some((p) => existsSync(join(projects, p, `${id}.jsonl`)));
}
function removeConversation(session) {
  const id = session.claudeSessionId ?? session.id;
  const { user, claude } = placeOf(session.space);
  if (container) return claude === undefined ? "" : inContainer(user, `rm -f ${claude}/projects/*/${id}.jsonl`);
  const projects = join(claude, "projects");
  for (const p of readdirSync(projects)) rmSync(join(projects, p, `${id}.jsonl`), { force: true });
}
function serverLog() {
  if (container) return inContainer("ccaas", "cat /data/logs/server.log 2>/dev/null || true");
  return dataDir && existsSync(join(dataDir, "logs", "server.log")) ? readFileSync(join(dataDir, "logs", "server.log"), "utf8") : undefined;
}

const sessions = new Set();
async function newSession() {
  const r = await call("POST", "/sessions", { model, permissionMode: "bypassPermissions" });
  if (r.status !== 201) throw new Error(`could not make a session: ${JSON.stringify(r.body)}`);
  sessions.add(r.body.session.id);
  return r.body.session;
}
const getSession = async (id) => (await call("GET", `/sessions/${id}`)).body.session;
const lastEnd = async (id) => (await call("GET", `/sessions/${id}/events`)).body.events?.findLast((e) => e.type === "turn_end");
const number = () => 400000 + Math.floor(Math.random() * 99999);
const LONG = (n) => `Use the Bash tool to run exactly this command and wait for it to finish (it takes long, that is expected): sleep ${n}`;
const BACKGROUND = (n) => `Use the Bash tool to run exactly this command, which starts a job in the background: nohup sleep ${n} > /dev/null 2>&1 & — then reply with exactly: started`;

try {
  section("Stopping a run stops what it started");
  const s1 = await newSession();
  let n = number();
  await call("POST", `/sessions/${s1.id}/messages`, { text: LONG(n) });
  check("the run's shell command is running", await until(() => sleeping(n), 120_000), processes().split("\n").filter((l) => /sleep|claude/.test(l)).join(" | "));
  const stopped = await call("POST", `/sessions/${s1.id}/interrupt`);
  check("the run is stopped", stopped.body?.interrupted === true, stopped.body);
  check("its shell command is gone within ten seconds", await until(() => !sleeping(n), 10_000));
  await until(async () => (await getSession(s1.id)).status === "idle", 10_000);
  await sleep(1000);
  const end1 = await lastEnd(s1.id);
  check("the run ended as interrupted", end1?.outcome === "interrupted", end1);
  const log = serverLog();
  if (log !== undefined) check("the server's log file names the ending", log.includes(`run interrupted (stopped): session ${s1.id}`), log.split("\n").slice(-5).join(" | "));
  else console.log("  (not checked: the log file; pass --data or --container)");

  section("Nothing a finished run left in the background survives it");
  n = number();
  const bg = await call("POST", `/sessions/${s1.id}/messages?wait=1`, { text: BACKGROUND(n) });
  check("the run completed", bg.status === 200 && bg.body.outcome === "completed", bg.body);
  // Claude Code runs a shell command in a process group of its own, and a background job
  // lives on after its shell. In the Docker image every space has a user of its own, and
  // what that user left running is stopped when its turns end. A server on this machine
  // runs every turn as one user, its own, and cannot tell them apart.
  if (container) check("its background job is gone", await until(() => !sleeping(n), 5000));
  else console.log(`  (not checked without users of their own: the background job ${sleeping(n) ? "is still running" : "is gone"})`);
  if (!container && sleeping(n)) execFileSync("pkill", ["-f", `^sleep ${n}$`]);

  section("Deleting a session while it runs");
  const s2 = await newSession();
  n = number();
  await call("POST", `/sessions/${s2.id}/messages`, { text: LONG(n) });
  check("the run's shell command is running", await until(() => sleeping(n), 120_000));
  const s2now = await getSession(s2.id);
  check("Claude Code has its conversation", conversationThere(s2now));
  const del = await call("DELETE", `/sessions/${s2.id}`);
  sessions.delete(s2.id);
  check("the session is deleted", del.status === 200, del.body);
  check("its shell command is gone within three seconds", await until(() => !sleeping(n), 3000));
  check("Claude Code's record of the conversation is gone", await until(() => !conversationThere(s2now), 3000));

  section("Tasks");
  const registered = await call("POST", "/applications", { name: APP, domain: ["*"], models: [model], requests: { ask: { credit: 1 } } });
  if (registered.status !== 201) throw new Error(`could not register the test application: ${JSON.stringify(registered.body)}`);
  for (const user of ["u1", "u2"]) await call("POST", "/quotas", { application: APP, userToken: user, credits: 100 });
  const task = (trackId, fields) => call("POST", `/tasks?application=${APP}`, { trackId, request: "ask", userToken: "u1", text: "Reply with exactly: ok", ...fields });
  const t = `t.${run}`;
  const a = await task(t);
  check("a new track-id: conversation \"new\"", a.status === 200 && a.body.created === true && a.body.conversation === "new" && a.body.outcome === "completed", a.body);
  const b = await task(t);
  check("the same track-id again: conversation \"continued\"", b.status === 200 && b.body.conversation === "continued" && b.body.sessionId === a.body.sessionId, b.body);
  const first = await getSession(a.body.sessionId);
  check("Claude Code has the task's conversation", conversationThere(first));
  const c = await task(t, { fresh: true });
  check("fresh: a new session, conversation \"new\"", c.status === 200 && c.body.sessionId !== a.body.sessionId && c.body.conversation === "new", c.body);
  check("fresh: the earlier session is deleted", (await call("GET", `/sessions/${a.body.sessionId}`)).status === 404);
  check("fresh: Claude Code's record of the earlier conversation is gone", await until(() => !conversationThere(first), 3000));
  removeConversation(await getSession(c.body.sessionId));
  const d = await task(t);
  check("a conversation that is gone: conversation \"lost\"", d.status === 200 && d.body.conversation === "lost" && d.body.created === false, d.body);

  const t2 = `t2.${run}`;
  await task(t2, { userToken: "u2" });
  const gone = await call("DELETE", `/tasks?application=${APP}&userToken=u2`);
  check("DELETE /tasks?userToken= deletes that user's tasks", gone.status === 200 && gone.body.deletedTasks === 1, gone.body);
  check("the user's task is gone", (await call("GET", `/tasks/${t2}?application=${APP}`)).status === 404);
  check("the other user's task stays", (await call("GET", `/tasks/${t}?application=${APP}`)).status === 200);

  if (restart) {
    section("A restart");
    n = number();
    // A session nobody used for longer than the idle days, as the cleanup at start-up sees it.
    const idle = await newSession();
    await call("POST", `/sessions/${idle.id}/messages?wait=1`, { text: "Reply with exactly: ok" });
    const idleNow = await getSession(idle.id);
    check("an idle session has its conversation", conversationThere(idleNow));
    inContainer("ccaas", `sed -i 's/"updatedAt": "[^"]*"/"updatedAt": "2001-01-01T00:00:00.000Z"/' /data/sessions/${idle.id}/meta.json`);
    const r = await call("POST", `/tasks?application=${APP}`, { trackId: t, request: "ask", userToken: "u1", text: LONG(n), wait: false });
    check("the request is accepted", r.status === 202, r.body);
    check("its shell command is running", await until(() => sleeping(n), 120_000));
    execFileSync("sh", ["-c", restart], { stdio: "inherit" });
    for (const end = Date.now() + 90_000; Date.now() < end; await sleep(1000)) {
      try { if ((await fetch(`${API}/health`)).ok) break; } catch { /* still starting */ }
    }
    check("the shell command did not survive the restart", !sleeping(n));
    const after = await call("GET", `/tasks/${t}?application=${APP}`);
    check("the task's last request ended as server_restarted", after.body?.task?.last?.outcome === "server_restarted", after.body);
    const runs = await call("GET", `/runs?application=${APP}`);
    check("the record of runs has it as server_restarted", runs.body?.runs?.some((x) => x.outcome === "server_restarted" && x.charged === 0), runs.body);
    check("the idle cleanup deleted the session unused for long", await until(async () => (await call("GET", `/sessions/${idle.id}`)).status === 404, 10_000));
    check("and Claude Code's record of its conversation", await until(() => !conversationThere(idleNow), 5000));
  } else console.log('\n(not checked: a restart; pass --restart="<command>")');

  section("Deleting an application deletes its tasks");
  const last = await getSession(c.body.sessionId);
  const app = await call("DELETE", `/applications/${APP}`);
  check("the application is deleted with its tasks", app.status === 200 && app.body.deletedTasks === 1, app.body);
  check("its session is gone", (await call("GET", `/sessions/${last.id}`)).status === 404);
  check("Claude Code's record of its conversation is gone", await until(() => !conversationThere(last), 3000));
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  for (const id of sessions) await call("DELETE", `/sessions/${id}`).catch(() => {});
  await call("DELETE", `/applications/${APP}`).catch(() => {});
  await call("DELETE", `/records/${APP}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
