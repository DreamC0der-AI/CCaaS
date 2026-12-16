// Checks the dispatch manager against a running CCaaS server: a registered request
// gets only its listed tools and no sub-agents unless allowed; every run is counted
// and priced at list prices; a run that reaches a limit of its request is stopped and
// charged its price (the work was done); and every run leaves a line in the record of runs.
//
//   node scripts/dispatch-test.mjs <base url> <owner token> [--model=<id>]
//   node scripts/dispatch-test.mjs http://localhost:8787 "$(./ccaas token)"
//
// It runs about ten short turns (on --model, default claude-haiku-5-5). The limits on
// model calls and cost are enforced by the gateway, so those checks need the Docker
// container; on a development run without the gateway they are skipped and said so.
// Everything it creates it deletes again; its lines in the record of runs stay.

const [base, owner, ...flags] = process.argv.slice(2);
if (!base || !owner) {
  console.error("usage: node scripts/dispatch-test.mjs <base url> <owner token> [--model=<id>]");
  process.exit(2);
}
const model = flags.find((f) => f.startsWith("--model="))?.slice(8) || "claude-haiku-5-5";
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const run = Date.now().toString(36);

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 900)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);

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

const A = `dispatch-test-${run}`;
const OTHER_MODEL = "gemini-not-served-yet";
const FAKE_MODEL = `dispatch-test-model-${run}`;
const MANY = "Use the Bash tool six times, one call after the other and never two in one step: run `echo 1`, then `echo 2`, and so on up to `echo 6`. Then reply with exactly: done";
const definition = {
  domain: ["*"],
  requests: {
    "open": { credit: 1, model },
    "elsewhere": { credit: 1, model: OTHER_MODEL },
    "no-tools": { credit: 1, model, tools: [] },
    "shell": { credit: 1, model, tools: ["Bash"] },
    "team": { credit: 1, model, subAgents: true },
    "two-calls": { credit: 5, model, tools: ["Bash"], limits: { modelCalls: 2 } },
    "tiny-budget": { credit: 5, model, tools: ["Bash"], limits: { costUsd: 0.000001 } },
    "three-seconds": { credit: 5, model, tools: ["Bash"], limits: { minutes: 0.05 } },
  },
};
const made = { apps: new Set(), sessions: new Set(), prices: new Set() };

try {
  section("The price table");
  let r = await call("GET", "/prices");
  const line = r.body.prices?.find((p) => p.model === "claude-haiku-5-5");
  check("GET /prices has a line per model, in dollars per million tokens", r.status === 200 && line?.source === "default" && line.input > 0 && line.output > line.input && line.cacheRead < line.input && line.cacheWrite1h > line.cacheWrite5m, line ?? r.body);
  r = await call("PUT", `/prices/${FAKE_MODEL}`, { body: { input: 3, output: 15 } });
  made.prices.add(FAKE_MODEL);
  check("PUT /prices/:model sets the owner's price; cache prices follow from the input price", r.status === 200 && r.body.price?.source === "owner" && r.body.price.cacheRead === 0.3 && r.body.price.cacheWrite5m === 3.75 && r.body.price.cacheWrite1h === 6, r.body);
  r = await call("PUT", `/prices/${FAKE_MODEL}`, { body: { input: -1, output: 15 } });
  check("a price below 0: 400 invalid_price", refused(r, 400, "invalid_price"), r);
  r = await call("PUT", `/prices/${FAKE_MODEL}`, { body: { input: 1, output: 2, perImage: 3 } });
  check("a part that is no price: 400 invalid_price", refused(r, 400, "invalid_price"), r);
  r = await call("DELETE", `/prices/${FAKE_MODEL}`);
  made.prices.delete(FAKE_MODEL);
  check("DELETE /prices/:model takes the owner's price away", r.status === 200 && !(await call("GET", "/prices")).body.prices.some((p) => p.model === FAKE_MODEL), r);
  r = await call("DELETE", `/prices/${FAKE_MODEL}`);
  check("again: 404 price_not_found", refused(r, 404, "price_not_found"), r);

  section("Backends");
  r = await call("GET", "/backends");
  check("GET /backends lists Claude Code, an agent", r.status === 200 && r.body.backends?.some((b) => b.name === "claude-code" && b.agent === true), r.body);

  r = await call("POST", "/applications", { body: { name: A, ...definition } });
  if (r.status !== 201) throw new Error(`could not register the test application: ${JSON.stringify(r.body)}`);
  made.apps.add(A);
  const key = r.body.key;
  await call("POST", "/quotas", { body: { application: A, userToken: "tester", credits: 1000 } });
  const left = async () => (await call("GET", `/quotas?application=${A}&userToken=tester`)).body.quotas?.[0]?.balance;
  let n = 0;
  const task = async (request, text, extra = {}) => {
    const x = await call("POST", "/tasks?events=1", { token: key, body: { request, userToken: "tester", trackId: `dispatch-test.${run}.${++n}`, text, ...extra } });
    if (x.body?.sessionId) made.sessions.add(x.body.sessionId);
    return x;
  };
  const toolsOf = (x) => (x.body.events ?? []).map((e) => e.message).find((m) => m?.type === "system" && m.subtype === "init")?.tools?.filter((t) => !t.startsWith("mcp__"));
  const used = (x) => (x.body.events ?? []).flatMap((e) => (e.message?.type === "assistant" ? e.message.message?.content ?? [] : [])).filter((b) => b.type === "tool_use").map((b) => b.name);

  r = await call("GET", "/prices", { token: key });
  check("an application's key cannot see the price table: 403 owner_required", refused(r, 403, "owner_required"), r);
  r = await task("elsewhere", "hi");
  check("a model no backend serves yet: 501 no_backend, nothing charged", refused(r, 501, "no_backend") && (await left()) === 1000, [r.status, r.body, await left()]);

  section("A request gets its listed tools, and sub-agents only when allowed");
  const open = await task("open", "Reply with exactly: ok");
  check("the run completes", open.status === 200, open.body.error ?? open.body.outcome);
  check("no tools listed: the usual tools, without the ones that start sub-agents", toolsOf(open)?.includes("Bash") && !toolsOf(open).some((t) => ["Task", "Agent", "Workflow"].includes(t)), toolsOf(open));
  const none = await task("no-tools", "Use the Bash tool to run `echo hello` and reply with what it printed. If you have no such tool, reply with exactly: no tool");
  // Connectors (mcp__...) are not tools of the list: on a development server they are the
  // machine's own Claude Code connectors. In the image an application's runs have none.
  const builtIn = (x) => toolsOf(x)?.filter((t) => !t.startsWith("mcp__"));
  check("an empty list: no tools at all, and none is used", none.status === 200 && builtIn(none)?.length === 0 && used(none).length === 0, [toolsOf(none), used(none), none.body.result]);
  const shell = await task("shell", "Use the Bash tool to run `echo ticket-4471` and reply with only what it printed.");
  check("a list of one: that tool only, and it works", shell.status === 200 && JSON.stringify(toolsOf(shell)) === '["Bash"]' && /ticket-4471/.test(shell.body.result ?? ""), [toolsOf(shell), shell.body.result]);
  const team = await task("team", "Reply with exactly: ok");
  check("subAgents: true: the sub-agent tool is there", team.status === 200 && toolsOf(team)?.some((t) => t === "Task" || t === "Agent"), toolsOf(team));

  // An application may send several requests for one user side by side (one report written
  // in parts). In the image they share the user's space: each must start, none may trip over
  // the settings file another is writing at that moment.
  const together = await Promise.all([1, 2, 3, 4].map(() => task("no-tools", "Reply with exactly: ok")));
  check("four requests for one user at the same moment: all of them run", together.every((x) => x.status === 200 && /ok/.test(x.body.result ?? "")), together.map((x) => [x.status, x.body.code ?? x.body.result]));

  section("Every run is counted and priced");
  const cost = shell.body.cost;
  check("the reply carries the run's cost", cost && cost.simulatedUsd > 0 && cost.tokens?.output > 0 && typeof cost.realUsd === "number", cost);
  check("the reply names the backend", shell.body.backend === "claude-code", shell.body.backend);
  const gateway = cost?.countedBy === "gateway";
  if (gateway) {
    check("the gateway counted the model calls, at least two for a run that used a tool", cost.modelCalls >= 2, cost);
    const own = shell.body.costUsd;
    check("its price agrees with what Claude Code reports for the turn, within 15%", typeof own === "number" && Math.abs(cost.simulatedUsd - own) <= 0.15 * Math.max(own, cost.simulatedUsd), { gateway: cost.simulatedUsd, claudeCode: own });
  } else console.log("        (no gateway here: the cost comes from Claude Code's own report, and model calls are not counted)");
  const end = (shell.body.events ?? []).findLast((e) => e.type === "turn_end");
  check("the turn_end event carries the same cost", end?.cost?.simulatedUsd === cost?.simulatedUsd && end?.outcome === "completed", end);

  section("A run that reaches a limit of its request is stopped and charged its price");
  const before = await left();
  const slow = await task("three-seconds", "Use the Bash tool to run exactly: sleep 30 && echo done\nThen reply with only what it printed.");
  check("the time limit: 409 over_limit", refused(slow, 409, "over_limit") && slow.body.outcome === "over_limit" && /minutes/.test(slow.body.error), slow.body);
  check("it is charged its price: the work was done", slow.body.charged === slow.body.credit && slow.body.credit > 0 && (await left()) === before - slow.body.credit, [slow.body.charged, slow.body.credit, await left(), before]);
  if (gateway) {
    const two = await task("two-calls", MANY);
    check("the limit on model calls: 409 over_limit", refused(two, 409, "over_limit") && /model calls/.test(two.body.error), two.body.error ?? two.body);
    check("the run made no more model calls than its limit", two.body.cost?.modelCalls === 2, two.body.cost);
    check("it has a cost, and its price is charged", two.body.cost?.simulatedUsd > 0 && two.body.charged === two.body.credit, [two.body.cost, two.body.charged]);
    const tiny = await task("tiny-budget", MANY);
    check("the limit on cost: 409 over_limit", refused(tiny, 409, "over_limit"), tiny.body.error ?? tiny.body);
    check("it was stopped after the call that went over, not later", tiny.body.cost?.modelCalls <= 2, tiny.body.cost);
    check("each was charged its price", (await left()) === before - slow.body.credit - two.body.credit - tiny.body.credit, [await left(), before]);
  } else console.log("        (not checked: the limits on model calls and cost; they are enforced by the gateway in the Docker container)");

  section("The record of runs");
  r = await call("GET", `/runs?application=${A}`);
  const runs = r.body.runs ?? [];
  check("GET /runs has a line for every request, newest first", r.status === 200 && runs.length === n - 1 && runs[0].ts >= runs.at(-1).ts, runs.map((x) => [x.request, x.outcome]));
  const done = runs.find((x) => x.request === "shell");
  check("a line names the request, user, model, backend, outcome, credits and cost", done?.outcome === "completed" && done.userToken === "tester" && done.model === model && done.backend === "claude-code" && done.credit === 1 && done.charged === 1 && done.cost?.simulatedUsd > 0 && done.durationMs > 0, done);
  const stopped = runs.find((x) => x.request === "three-seconds");
  check("a stopped run's line says which limit stopped it", stopped?.outcome === "over_limit" && /minutes/.test(stopped.overLimit ?? "") && stopped.charged === stopped.credit, stopped);
  r = await call("GET", `/runs/summary?application=${A}`);
  const sum = r.body.summary?.find((x) => x.request === "shell");
  check("GET /runs/summary gives cost against credit per request", r.status === 200 && sum?.runs === 1 && sum.completed === 1 && sum.creditsCharged === 1 && sum.cost?.average > 0 && sum.cost.max >= sum.cost.median, sum ?? r.body);
  const sumStopped = r.body.summary?.find((x) => x.request === "three-seconds");
  check("and counts the runs that were stopped at a limit", sumStopped?.overLimit === 1 && sumStopped.creditsCharged === slow.body.credit && sumStopped.cost === null, sumStopped);
  r = await call("GET", "/runs", { token: key });
  check("an application's key reads its own runs only", r.status === 200 && r.body.runs.length === n - 1 && r.body.runs.every((x) => x.application === A), r.body.runs?.length);
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  for (const id of made.sessions) await call("DELETE", `/sessions/${id}`).catch(() => {});
  // The test leaves nothing behind: its applications, then their credit, ledger and runs.
  for (const name of made.apps) await call("DELETE", `/applications/${name}`).catch(() => {});
  for (const name of made.apps) await call("DELETE", `/records/${name}`).catch(() => {});
  for (const m of made.prices) await call("DELETE", `/prices/${m}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
