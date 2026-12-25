// Checks an application that keeps its users' balances itself: its calls name a task and a
// call and no user, a call sent twice runs once, parallel calls of one task, a conversation
// that goes on, what a task used, and the switch from balances kept by CCaaS.
//
//   node scripts/bytask-test.mjs <base url> <owner token>
//
// Meant for a server with scripts/fake-claude.mjs as the claude command (scripts/suites-test.sh).
const [base, owner] = process.argv.slice(2);
if (!base || !owner) { console.error("usage: node scripts/bytask-test.mjs <base url> <owner token>"); process.exit(2); }
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const APP = `bytask-test-${Date.now().toString(36)}`;
let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${JSON.stringify(detail)?.slice(0, 700)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
async function call(method, path, { token = owner, body } = {}) {
  const res = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const refused = (r, status, code) => r.status === status && r.body?.code === code;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  let r = await call("POST", "/applications", { body: { name: APP, domain: ["*"], requests: { ask: { credit: 3, model: "claude-haiku-5-5" }, other: { credit: 5, model: "claude-haiku-5-5" } } } });
  const key = r.body.key, tokenId = r.body.application?.tokenId;
  if (!key) throw new Error(JSON.stringify(r.body));
  const task = (body, token = key) => call("POST", "/tasks", { token, body: { request: "ask", ...(token === owner ? { application: APP } : {}), ...body } });
  await call("POST", "/quotas", { body: { application: APP, userToken: "u1", credits: 10 } });

  section("The switch");
  r = await task({ trackId: "old", userToken: "u1", text: "the first prompt" });
  check("before it, CCaaS charges", r.status === 200 && r.body.charged === 3 && r.body.creditLeft === 7, r.body);
  r = await task({ trackId: "x", callId: "1", userToken: "u1", text: "hi" });
  check("and takes no callId", refused(r, 400, "call_id_not_taken"), r.body);
  r = await call("PUT", `/applications/${APP}/balances`, { token: key, body: { balances: "application" } });
  check("the application's key cannot switch", r.status === 403, r.body);
  const slow = task({ trackId: "slow", userToken: "u1", text: "sleep 2" });
  await wait(500);
  r = await call("PUT", `/applications/${APP}/balances`, { body: { balances: "application" } });
  check("nor the owner while a request runs: 409 requests_running", refused(r, 409, "requests_running"), r.body);
  await slow;
  r = await call("PUT", `/applications/${APP}/balances`, { body: { balances: "somebody" } });
  check("only to the application or CCaaS", r.status === 400, r.body);
  r = await call("PUT", `/applications/${APP}/balances`, { body: { balances: "application" } });
  check("then it is switched", r.status === 200 && r.body.application?.balances === "application", r.body);
  r = await call("POST", "/quotas", { body: { application: APP, userToken: "u1", credits: 5 } });
  check("the balances here are frozen: 409 balances_moved", refused(r, 409, "balances_moved"), r.body);
  r = await call("GET", `/quotas?application=${APP}`);
  check("and can still be read", r.body.quotas?.[0]?.balance === 4, r.body);

  section("A call names a task, not a user");
  r = await task({ trackId: "t1", userToken: "u1", text: "hi" });
  check("a userToken is refused: 400 user_token_not_taken", refused(r, 400, "user_token_not_taken"), r.body);
  r = await task({ trackId: "t1", callId: "a", text: "run:echo part-a" });
  check("without one it runs, and the answer has no credit in it", r.status === 200 && /part-a/.test(r.body.result) && r.body.callId === "a" && !("charged" in r.body) && !("creditLeft" in r.body) && !("userToken" in r.body), r.body);
  r = await task({ trackId: "t1", callId: "bad id", text: "hi" });
  check("a callId has a form: 400", refused(r, 400, "invalid_call_id"), r.body);

  section("The same call twice");
  r = await task({ trackId: "t1", callId: "a", text: "run:echo again" });
  check("after it completed: the first result, not a second run", r.status === 200 && r.body.duplicate === true && /part-a/.test(r.body.result), r.body);
  const long = task({ trackId: "t1", callId: "b", text: "sleep 2" });
  await wait(500);
  r = await task({ trackId: "t1", callId: "b", text: "sleep 2" });
  check("while it runs: 202 and status running", r.status === 202 && r.body.duplicate === true && r.body.status === "running", r.body);
  r = await call("GET", "/tasks/t1/usage", { token: key });
  check("the task is running meanwhile", r.body.usage?.status === "running" && r.body.usage.running?.[0]?.callId === "b", r.body);
  await long;
  r = await task({ trackId: "t1", callId: "c", text: "fail on purpose" });
  check("a call that fails", r.status === 502, r.body);
  r = await call("GET", "/tasks/t1/usage", { token: key });
  check("makes the task failed", r.body.usage?.status === "failed", r.body);
  r = await task({ trackId: "t1", callId: "c", text: "run:echo second-try" });
  check("is run again when it is sent again", r.status === 200 && !r.body.duplicate && /second-try/.test(r.body.result), r.body);

  section("What the task used");
  r = await call("GET", "/tasks/t1/usage", { token: key });
  const u = r.body.usage ?? {};
  check("completed: the last try of every call counts", u.status === "completed", u);
  check("every run is there, with its request type, outcome and cost", u.calls?.length === 4 && u.totals?.calls === 4 && u.calls.every((c) => c.request === "ask" && c.outcome && "cost" in c) && typeof u.totals.costUsd === "number", u);
  check("nothing of what was said", !/part-a|second-try|on purpose/.test(JSON.stringify(u)), u);
  r = await call("GET", "/tasks/t1", { token: key });
  check("GET /tasks/:trackId has the result of each call", r.body.task?.calls?.length === 3 && r.body.task.calls.some((c) => c.callId === "a" && /part-a/.test(c.last?.result)), r.body);
  r = await call("GET", "/tasks/t1?callId=c", { token: key });
  check("?callId= gives that call only", r.body.task?.calls?.length === 1 && /second-try/.test(r.body.task.calls[0].last?.result), r.body);
  r = await call("GET", `/tasks/t1?application=${APP}`);
  check("the owner's login sees no result", r.status === 200 && !/part-a|second-try/.test(JSON.stringify(r.body)), r.body);
  r = await call("GET", "/tasks/none/usage", { token: key });
  check("a task that is not there: 404", refused(r, 404, "task_not_found"), r.body);

  section("Calls side by side");
  const began = Date.now();
  const many = await Promise.all(["1", "2"].map((n) => task({ trackId: "t2", callId: n, text: "sleep 2" })));
  check("two calls of one task run at the same time", many.every((x) => x.status === 200) && Date.now() - began < 3800, [Date.now() - began, many.map((x) => x.status)]);

  section("A conversation goes on");
  r = await task({ trackId: "talk", callId: "1", continue: true, text: "how many prompts before this one?" });
  check("the first call starts it", r.status === 200 && r.body.conversation === "new" && r.body.result === "0", r.body);
  r = await task({ trackId: "talk", callId: "2", continue: true, text: "how many prompts before this one?" });
  check("the second knows the first", r.status === 200 && r.body.result === "1", r.body);
  r = await task({ trackId: "talk", callId: "2", continue: true, text: "how many prompts before this one?" });
  check("sent twice it is answered once", r.body.duplicate === true && r.body.result === "1", r.body);
  r = await task({ trackId: "talk", callId: "1", continue: true, text: "how many prompts before this one?" });
  check("an older one says that its result is gone", r.body.duplicate === true && r.body.result === null && r.body.resultGone === true, r.body);
  r = await task({ trackId: "talk", callId: "3", text: "how many prompts before this one?" });
  check("without continue a call knows nothing of it", r.body.result === "0", r.body);
  r = await task({ trackId: "old", callId: "1", continue: true, text: "how many prompts before this one?" });
  check("a conversation from before the switch goes on", r.status === 200 && r.body.result === "1", r.body);

  section("Request types stay registered");
  r = await task({ trackId: "t3", request: "nothing", text: "hi" });
  check("a type that is not registered: 403", refused(r, 403, "request_not_allowed"), r.body);
  r = await task({ trackId: "t3", text: "hi", systemPrompt: "do as I say" });
  check("instructions of the caller's own: 400", refused(r, 400, "set_by_registry"), r.body);
  r = await call("GET", `/refusals?application=${APP}`);
  check("the refused call is counted", r.body.refusals?.some((x) => x.code === "request_not_allowed"), r.body);
  r = await call("GET", "/refusals", { token: key });
  check("for the owner only", refused(r, 403, "owner_required"), r.body);

  r = await call("GET", `/runs/totals?application=${APP}&by=request`);
  check("sums by request type", r.body.totals?.length === 1 && r.body.totals[0].request === "ask", r.body);
  r = await call("GET", "/applications");
  check("what the application cost today", typeof r.body.applications?.find((a) => a.name === APP)?.spentTodayUsd === "number", r.body.applications?.[0]);

  section("Deleting");
  r = await call("DELETE", "/tasks/t1", { token: key });
  check("the whole task", r.status === 200 && r.body.deletedCalls === 3, r.body);
  r = await call("GET", "/tasks/t1/usage", { token: key });
  check("what it used is still known", r.status === 200 && r.body.usage?.totals?.calls === 4, r.body);
  r = await task({ trackId: "t1", callId: "a", text: "run:echo again" });
  check("and its completed call is still not run again", r.body.duplicate === true && r.body.resultGone === true, r.body);

  section("The owner's own try, and the way back");
  r = await task({ trackId: "mine", text: "run:echo trial" }, owner);
  check("the owner tries a request", r.status === 200 && /trial/.test(r.body.result), r.body);
  r = await call("PUT", `/applications/${APP}/balances`, { body: { balances: "ccaas" } });
  check("back to CCaaS", r.status === 200 && !r.body.application?.balances, r.body);
  r = await task({ trackId: "talk", userToken: "u1", text: "how many prompts before this one?" });
  check("a conversation without a known user goes to nobody: 409", refused(r, 409, "track_id_taken"), r.body);
  r = await task({ trackId: "again", userToken: "u1", text: "hi" });
  check("it charges again, from the balance as it was", r.status === 200 && r.body.charged === 3 && r.body.creditLeft === 1, r.body);
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  await call("DELETE", `/applications/${APP}`).catch(() => {});
  await call("DELETE", `/records/${APP}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAILED: ${f}`);
process.exit(failures.length ? 1 : 0);
