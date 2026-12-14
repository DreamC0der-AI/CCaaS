// Checks the quota manager against a running CCaaS server: credit is kept per
// application and user token, topped up by the owner, set aside when a request is
// accepted, spent when it finishes well and given back when it does not; a user with
// too little credit is refused before a task exists.
//
//   node scripts/quota-test.mjs <base url> <owner token> [--turns] [--model=<id>]
//   node scripts/quota-test.mjs http://localhost:8787 "$(./ccaas token)" --turns
//
// Without --turns nothing is sent to Claude. With it, about six short turns run (on
// --model, default claude-haiku-5-5). Everything it creates it deletes again; the
// balances and ledger lines of its test application stay in the server's data.

const [base, owner, ...flags] = process.argv.slice(2);
if (!base || !owner) {
  console.error("usage: node scripts/quota-test.mjs <base url> <owner token> [--turns] [--model=<id>]");
  process.exit(2);
}
const turns = flags.includes("--turns");
const model = flags.find((f) => f.startsWith("--model="))?.slice(8) || "claude-haiku-5-5";
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const run = Date.now().toString(36);

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 700)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, { token = owner, body } = {}) {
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
const refused = (r, status, code) => r.status === status && r.body?.code === code;

const A = `quota-test-${run}`;
const B = `${A}-b`;
const BAD_MODEL = "claude-no-such-model-for-the-quota-test";
const definition = { domain: ["*"], requests: { ask: { credit: 3, model }, broken: { credit: 3, model: BAD_MODEL }, free: { credit: 0, model } } };
const made = { apps: new Set(), tokens: new Set(), sessions: new Set() };
const topUp = (application, userToken, credits, note) => call("POST", "/quotas", { body: { application, userToken, credits, note } });
const quota = async (application, userToken) => (await call("GET", `/quotas?application=${application}&userToken=${userToken}`)).body.quotas?.[0];
const ledger = async (application, userToken) => (await call("GET", `/quotas/ledger?application=${application}&userToken=${userToken}`)).body.entries ?? [];

try {
  let r = await call("POST", "/applications", { body: { name: A, ...definition } });
  if (r.status !== 201) throw new Error(`could not register the test application: ${JSON.stringify(r.body)}`);
  made.apps.add(A);
  const keyA = r.body.key;
  r = await call("POST", "/applications", { body: { name: B, ...definition } });
  if (r.status === 201) made.apps.add(B);
  const keyB = r.body.key;
  const task = (body, token = keyA) => call("POST", "/tasks", { token, body: { request: "ask", text: "Reply with exactly: ok", ...body } });
  const id = (name) => `quota-test.${run}.${name}`;

  section("Topping up");
  r = await topUp(`${A}-none`, "alice", 5);
  check("an application that is not registered: 404 application_not_found", refused(r, 404, "application_not_found"), r);
  for (const [what, credits] of [["0 credits", 0], ["half a credit", 1.5], ["no number", "ten"], ["nothing", undefined]]) {
    r = await topUp(A, "alice", credits);
    check(`${what}: 400 invalid_quota`, refused(r, 400, "invalid_quota"), r);
  }
  r = await topUp(A, "has spaces", 5);
  check("a user token with other characters: 400 invalid_user_token", refused(r, 400, "invalid_user_token"), r);
  r = await topUp(A, "alice", 10, "first top-up");
  check("POST /quotas adds to the balance", r.status === 200 && r.body.quota?.balance === 10 && r.body.quota.available === 10 && r.body.quota.reserved === 0, r.body);
  r = await topUp(A, "alice", -3);
  check("a number below 0 takes credit back", r.status === 200 && r.body.quota?.balance === 7, r.body);
  r = await topUp(A, "alice", -8);
  check("more than is there cannot be taken back: 409 not_enough_credit", refused(r, 409, "not_enough_credit"), r);
  check("the balance is unchanged", (await quota(A, "alice"))?.balance === 7, await quota(A, "alice"));
  await topUp(A, "__proto__", 2);
  check("a user token may be any name, also one that means something to JavaScript", (await quota(A, "__proto__"))?.balance === 2 && (await quota(A, "alice"))?.balance === 7, await quota(A, "__proto__"));

  section("Per application and per user token");
  await topUp(B, "alice", 50);
  check("the same user token in another application has its own balance", (await quota(A, "alice"))?.balance === 7 && (await quota(B, "alice"))?.balance === 50, [await quota(A, "alice"), await quota(B, "alice")]);
  check("a user token that was never topped up has none", (await quota(A, "bob")) === undefined, await quota(A, "bob"));
  r = await call("GET", `/quotas?application=${A}`);
  check("GET /quotas?application= lists that application's users", r.status === 200 && r.body.quotas.length === 2 && r.body.quotas.every((q) => q.application === A), r.body);

  section("Who may do what");
  r = await call("GET", "/quotas", { token: keyA });
  check("an application's key sees its own users' balances", r.status === 200 && r.body.quotas.length === 2 && r.body.quotas.every((q) => q.application === A), r.body);
  r = await call("GET", `/quotas?application=${B}`, { token: keyA });
  check("and not another application's, whatever it asks for", r.status === 200 && r.body.quotas.every((q) => q.application === A), r.body);
  r = await call("POST", "/quotas", { token: keyA, body: { application: A, userToken: "alice", credits: 1000 } });
  check("it cannot top up: 403", r.status === 403, r);
  check("and the balance is unchanged", (await quota(A, "alice"))?.balance === 7, await quota(A, "alice"));
  const plain = await call("POST", "/tokens", { body: { name: `quota-test-${run}` } });
  if (plain.body.token?.id) made.tokens.add(plain.body.token.id);
  r = await call("GET", "/quotas", { token: plain.body.secret });
  check("a token that is no application's key sees no quotas: 403 owner_required", refused(r, 403, "owner_required"), r);

  section("Refused before a task exists");
  r = await task({ trackId: id("nouser") });
  check("a task call without a user token: 400 invalid_user_token", refused(r, 400, "invalid_user_token"), r);
  r = await task({ trackId: id("poor"), userToken: "bob" });
  check("a user with no credit: 402 quota_exceeded", refused(r, 402, "quota_exceeded"), r);
  check("the refusal says the price and what is left", r.body.price === 3 && r.body.available === 0 && r.body.balance === 0, r.body);
  r = await task({ trackId: id("short"), userToken: "__proto__" });
  check("a user with less than the price: 402 quota_exceeded", refused(r, 402, "quota_exceeded") && r.body.available === 2, r);
  r = await call("GET", `/tasks/${id("poor")}`, { token: keyA });
  check("no task was made", refused(r, 404, "task_not_found"), r);
  const refusedLine = (await ledger(A, "bob"))[0];
  check("the ledger has the refusal", refusedLine?.kind === "refused" && refusedLine.price === 3 && refusedLine.request === "ask" && refusedLine.trackId === id("poor"), refusedLine);

  if (turns) {
    section("Spent when a request finishes well");
    r = await task({ trackId: id("a1"), userToken: "alice" });
    if (r.body.sessionId) made.sessions.add(r.body.sessionId);
    check("the request runs", r.status === 200 && r.body.ok === true, r.body);
    check("the reply says what was charged and what is left", r.body.credit === 3 && r.body.charged === 3 && r.body.creditLeft === 4 && r.body.userToken === "alice", r.body);
    check("the balance went down by the price", (await quota(A, "alice"))?.balance === 4 && (await quota(A, "alice")).reserved === 0, await quota(A, "alice"));
    check("the other application's balance of the same user did not move", (await quota(B, "alice"))?.balance === 50, await quota(B, "alice"));
    r = await call("GET", `/tasks/${id("a1")}`, { token: keyA });
    check("the task names the user token", r.body.task?.userToken === "alice", r.body.task);

    section("Given back when it does not");
    r = await task({ trackId: id("a2"), userToken: "alice", request: "broken" });
    if (r.body.sessionId) made.sessions.add(r.body.sessionId);
    check("a failing request: 502, nothing charged", r.status === 502 && r.body.charged === 0 && r.body.creditLeft === 4, r.body);
    check("the balance is as before", (await quota(A, "alice"))?.balance === 4 && (await quota(A, "alice")).reserved === 0, await quota(A, "alice"));

    section("Requests arriving together cannot spend more than is there");
    const both = await Promise.all([task({ trackId: id("p1"), userToken: "alice" }), task({ trackId: id("p2"), userToken: "alice" })]);
    both.forEach((x) => x.body.sessionId && made.sessions.add(x.body.sessionId));
    const codes = both.map((x) => x.status).sort();
    check("with 4 left and a price of 3, one of two runs and the other is refused", codes[0] === 200 && codes[1] === 402, both.map((x) => [x.status, x.body.code]));
    check("1 credit is left", (await quota(A, "alice"))?.balance === 1, await quota(A, "alice"));

    section("A request that costs nothing");
    r = await task({ trackId: id("free"), userToken: "carol", request: "free" });
    if (r.body.sessionId) made.sessions.add(r.body.sessionId);
    check("runs for a user without any credit", r.status === 200 && r.body.charged === 0 && r.body.creditLeft === 0, r.body);

    section("Without waiting");
    await topUp(A, "dave", 3);
    r = await task({ trackId: id("nowait"), userToken: "dave", wait: false });
    if (r.body.sessionId) made.sessions.add(r.body.sessionId);
    check("202, and the credit is set aside at once", r.status === 202 && (await quota(A, "dave"))?.available === 0, [r.body, await quota(A, "dave")]);
    let q;
    for (let i = 0; i < 240 && !((q = await quota(A, "dave"))?.reserved === 0); i++) await sleep(500);
    check("when the request has finished the credit is spent", q?.balance === 0 && q.reserved === 0, q);

    section("Deleting a task while its request runs");
    await topUp(A, "erin", 3);
    r = await task({ trackId: id("del"), userToken: "erin", wait: false, text: "Use the Bash tool to run exactly: sleep 20 && echo done\nThen reply with only what it printed." });
    let running;
    for (let i = 0; i < 120 && !running; i++) { await sleep(250); running = (await call("GET", `/tasks/${id("del")}`, { token: keyA })).body.task?.status === "running"; }
    await sleep(1500);
    r = await call("DELETE", `/tasks/${id("del")}`, { token: keyA });
    await sleep(500);
    q = await quota(A, "erin");
    check("is charged: the caller could have read the answer as it came", r.status === 200 && running && q?.balance === 0 && q.reserved === 0, [r.status, running, q]);

    section("The ledger");
    const lines = (await ledger(A, "alice")).reverse();
    const kinds = lines.map((l) => l.kind);
    check("it has every step for the user, oldest to newest", JSON.stringify(kinds.filter((k) => k !== "refused")) === JSON.stringify(["topup", "topup", "spent", "returned", "spent"]) && kinds.filter((k) => k === "refused").length === 1, kinds);
    const spent = lines.find((l) => l.kind === "spent");
    check("a spent line names the request, the track-id, the credits and the balance after", spent?.request === "ask" && spent.trackId === id("a1") && spent.credits === -3 && spent.balance === 4, spent);
    const returned = lines.find((l) => l.kind === "returned");
    check("a returned line says how the request ended", returned?.outcome === "failed" && returned.credits === 0 && returned.price === 3 && returned.balance === 4, returned);
    check("a top-up line says where it came from", lines[0].source === "manual" && lines[0].note === "first top-up" && lines[0].credits === 10, lines[0]);
    r = await call("GET", "/quotas/ledger", { token: keyB });
    check("another application's key reads only its own ledger", r.status === 200 && r.body.entries.every((l) => l.application === B), r.body.entries?.map((l) => l.application));
  } else console.log("\n(not checked: spending and giving back; pass --turns)");
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  for (const id of made.sessions) await call("DELETE", `/sessions/${id}`).catch(() => {});
  // The test leaves nothing behind: its applications, then their credit, ledger and runs.
  for (const name of made.apps) await call("DELETE", `/applications/${name}`).catch(() => {});
  for (const name of made.apps) await call("DELETE", `/records/${name}`).catch(() => {});
  for (const id of made.tokens) await call("DELETE", `/tokens/${id}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
