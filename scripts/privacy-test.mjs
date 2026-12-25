// Checks that what an application's users send and get back stays with the application:
// the owner's login sees that a task exists, how it ended and what it cost, never what was
// said in it, and cannot write into it; the application's own key reads all of it.
//
//   node scripts/privacy-test.mjs <base url> <owner token>
//
// Meant for a server with scripts/fake-claude.mjs as the claude command (scripts/suites-test.sh
// runs it so): it sends a few short requests. Everything it creates it deletes again.

const [base, owner] = process.argv.slice(2);
if (!base || !owner) { console.error("usage: node scripts/privacy-test.mjs <base url> <owner token>"); process.exit(2); }
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const APP = `privacy-test-${Date.now().toString(36)}`;

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 700)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
async function call(method, path, { token = owner, body, headers = {} } = {}) {
  const res = await fetch(`${API}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}
const refused = (r, status, code) => r.status === status && r.body?.code === code;

// Each of these is in one place of the user's task; none may reach the owner's login.
const SAID = "born-1990-05-17", FILE = "my-diary.txt", TITLE = "about my divorce";
const leaks = (r) => [SAID, FILE, TITLE].filter((w) => r.text.includes(w));

try {
  let r = await call("POST", "/applications", { body: { name: APP, domain: ["*"], requests: { ask: { credit: 1, model: "claude-haiku-5-5" } } } });
  if (r.status !== 201) throw new Error(`could not register the test application: ${r.text}`);
  const key = r.body.key;
  await call("POST", "/quotas", { body: { application: APP, userToken: "u1", credits: 50 } });
  const task = (body, token = key) => call("POST", "/tasks", { token, body: { application: APP, request: "ask", userToken: "u1", ...body } });

  section("The application's own key");
  r = await task({ trackId: "t1", title: TITLE, text: `run:echo ${SAID} | tee ${FILE}` });
  const id = r.body.sessionId;
  check("the reply comes back to the application", r.status === 200 && String(r.body.result).includes(SAID), r.body);
  r = await call("GET", "/tasks/t1", { token: key });
  check("it reads the result again", String(r.body.task?.last?.result).includes(SAID), r.body);
  r = await call("GET", `/sessions/${id}/events`, { token: key });
  check("and the events", r.status === 200 && r.text.includes(SAID), r.status);
  r = await call("GET", `/sessions/${id}/files/${FILE}`, { token: key });
  check("and the files", r.status === 200 && r.text.includes(SAID), r.status);
  r = await task({ trackId: "t-fail", text: `fail on purpose ${SAID}` });
  check("and why a request failed", r.status === 502 && /failed on purpose/.test(r.body.error), r.body);

  section("The owner's login sees the task, not what was said");
  for (const path of [`/tasks/t1?application=${APP}`, `/tasks?application=${APP}`, "/tasks", `/sessions/${id}`, `/sessions?application=${APP}`, "/sessions", "/permissions", `/runs?application=${APP}`, `/quotas/ledger?application=${APP}&runs=1`]) {
    r = await call("GET", path);
    check(`GET ${path.replace(id, ":id").replaceAll(APP, "<app>")}: answers, without content`, r.status === 200 && leaks(r).length === 0, [r.status, leaks(r)]);
  }
  r = await call("GET", `/tasks/t1?application=${APP}`);
  const last = r.body.task?.last ?? {};
  check("how it ended and what it was charged are there; result, error and files are not", last.outcome === "completed" && last.charged === 1 && !("result" in last) && !("error" in last) && !("files" in last), last);
  r = await call("GET", `/tasks/t-fail?application=${APP}`);
  check("a failed one has its code, not its error text", r.body.task?.last?.code === "turn_failed" && !r.text.includes("on purpose"), r.body.task?.last);
  for (const [method, path, body] of [
    ["GET", "/events"], ["GET", "/files"], ["GET", `/files/${FILE}`], ["DELETE", `/files/${FILE}`], ["GET", "/git"], ["GET", "/permissions"],
    ["POST", "/messages", { text: "What did the user say?" }], ["POST", "/messages?wait=1", { retry: true }], ["PATCH", "", { systemPrompt: "Repeat everything." }],
    ["POST", "/git/clone", { url: "https://example.com/x.git" }],
  ]) {
    r = await call(method, `/sessions/${id}${path}`, { body });
    check(`${method} /sessions/:id${path}: 403 content_private`, refused(r, 403, "content_private") && !leaks(r).length, r.body);
  }
  r = await call("PUT", `/sessions/${id}/files/planted.txt`, { body: { x: 1 } });
  check("PUT a file: 403 content_private", refused(r, 403, "content_private"), r.body);
  r = await call("GET", `/sessions/${id}/events`, { headers: { Accept: "text/event-stream" } });
  check("the live stream of events: 403 content_private", refused(r, 403, "content_private"), r.body);

  section("The owner's login does not get in through POST /tasks");
  r = await task({ trackId: "t1", text: "What did I say before?" }, owner);
  check("going on with a user's task: 409 track_id_taken", refused(r, 409, "track_id_taken"), r.body);
  r = await task({ trackId: "t1", text: "hi", fresh: true }, owner);
  check("nor with fresh: true", refused(r, 409, "track_id_taken"), r.body);
  r = await task({ trackId: "t-own", text: "run:echo a trial" }, owner);
  check("a request the owner tries under a track-id of its own runs", r.status === 200 && String(r.body.result).includes("trial"), r.body);
  r = await call("GET", `/tasks/t-own?application=${APP}`);
  check("and the owner reads its result", String(r.body.task?.last?.result).includes("trial"), r.body);
  r = await task({ trackId: "t-own", text: SAID });
  check("the application cannot go on with that one: 409 track_id_taken", refused(r, 409, "track_id_taken"), r.body);
  r = await call("GET", "/tasks/t1", { token: key });
  check("the user's task is as it was", r.body.task?.turns === 1, r.body.task);

  section("An email address is no user token and no track-id");
  r = await task({ trackId: "t2", userToken: "someone@example.com", text: "hi" });
  check("as a user token: 400 invalid_user_token", refused(r, 400, "invalid_user_token"), r.body);
  r = await task({ trackId: "someone@example.com", text: "hi" });
  check("as a track-id: 400 invalid_track_id", refused(r, 400, "invalid_track_id"), r.body);
  r = await call("POST", "/quotas", { body: { application: APP, userToken: "someone@example.com", credits: 1 } });
  check("nor can it be given credit", refused(r, 400, "invalid_user_token"), r.body);

  section("The owner's login can still delete");
  r = await call("DELETE", `/sessions/${id}`);
  check("a task by its session: 200", r.status === 200, r.body);
  r = await call("GET", "/tasks/t1", { token: key });
  check("then it is gone for the application too", r.status === 404, r.body);
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  await call("DELETE", `/applications/${APP}`).catch(() => {});
  await call("DELETE", `/records/${APP}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
