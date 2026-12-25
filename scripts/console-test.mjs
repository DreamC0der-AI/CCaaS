// Tests the console in a real browser, against a server of its own.
//
//   node scripts/console-test.mjs [--keep] [--shots=<folder>]
//
// It starts dist/server.js on a free port with an empty data folder in the system's
// temporary folder, fills it with sample applications, users and runs, walks every page,
// and removes the folder again. It never touches a running CCaaS or its database.
// Build first (npm run build). It needs Chrome, or a Chromium that Playwright installed.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright-core";

const keep = process.argv.includes("--keep");
const shots = process.argv.find((a) => a.startsWith("--shots="))?.slice(8);
const freePort = () => new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

let passed = 0;
const failures = [];
const check = (name, ok, detail) => {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
};
const section = (title) => console.log(`\n${title}`);

// ---------- a server of its own ----------

const root = mkdtempSync(join(tmpdir(), "ccaas-console-test-"));
for (const d of ["data", "ws", "spaces", "home", "claude"]) mkdirSync(join(root, d));

// Two sessions that are on disk when the server starts: one an application made, one the owner's own.
const SESSION = "11111111-1111-4111-8111-111111111111", LOOSE = "22222222-2222-4222-8222-222222222222";
{
  const ts = new Date(Date.now() - 3_600_000).toISOString();
  const put = (id, meta, events) => {
    mkdirSync(join(root, "data", "sessions", id), { recursive: true });
    writeFileSync(join(root, "data", "sessions", id, "meta.json"), JSON.stringify({ id, cwd: join(root, "ws", id), permissionMode: "bypassPermissions", clientNote: "none", status: "idle", createdAt: ts, updatedAt: ts, lastSeq: events.length, turns: 1, totalCostUsd: 0.0042, waiting: false, ...meta }));
    writeFileSync(join(root, "data", "sessions", id, "events.jsonl"), events.map((e, i) => JSON.stringify({ ...e, seq: i + 1, ts })).join("\n") + "\n");
  };
  const said = (content) => ({ type: "claude", message: { type: "assistant", message: { role: "assistant", content } } });
  put(SESSION, { title: "trk_1000", trackId: "trk_1000", application: "chat", request: "chat-haiku", userToken: "user:alice", model: "claude-haiku-5-5", systemPrompt: "Be brief." }, [
    { type: "prompt", text: "What is in the notes folder?", trackId: "trk_1000" },
    said([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls notes" } }]),
    { type: "claude", message: { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "plan.md" }] } } },
    said([{ type: "text", text: "One file: plan.md <b>not markup</b>" }]),
    { type: "turn_end", exitCode: 0, outcome: "completed", cost: { modelCalls: 2, simulatedUsd: 0.0042, tokens: { input: 900, output: 40, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } } },
  ]);
  put(LOOSE, { title: "The owner tried something" }, [{ type: "prompt", text: "Hello" }, said([{ type: "text", text: "Hello back" }]), { type: "turn_end", exitCode: 0, outcome: "completed" }]);
}
const port = await freePort(), gateway = await freePort();
const TOKEN = "console-test-token";
const BASE = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ["dist/server.js"], {
  env: {
    ...process.env, PORT: String(port), HOST: "127.0.0.1", CCAAS_GATEWAY_PORT: String(gateway), CCAAS_TOKEN: TOKEN,
    CCAAS_DATA_DIR: join(root, "data"), CCAAS_WORKSPACE_DIR: join(root, "ws"), CCAAS_SPACES_DIR: join(root, "spaces"),
    CCAAS_OWNER_HOME: join(root, "home"), CLAUDE_CONFIG_DIR: join(root, "claude"), CCAAS_APPS_DIR: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
let browser;
const stop = () => {
  server.kill();
  if (keep) console.log(`\nkept: ${root}`); else rmSync(root, { recursive: true, force: true });
};

try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${BASE}/api/v1/health`)).ok) break; } catch { /* not up yet */ }
    if (i > 50) throw new Error(`the server did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }

  // ---------- sample data ----------

  let cookie = "";
  const api = async (method, path, body) => {
    const res = await fetch(`${BASE}/api/v1${path}`, { method, headers: { "Content-Type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  await api("POST", "/login", { token: TOKEN });
  const limits = { modelCalls: 5, costUsd: 0.05, minutes: 3 };
  const apps = {
    chat: { title: "Chat demo", rate: 0.01, requests: { "chat-haiku": { credit: 2, model: "claude-haiku-5-5", tools: [], limits }, "chat-opus": { credit: 40, model: "claude-opus-5-5", tools: [], limits: { modelCalls: 10, costUsd: 1, minutes: 5 } } } },
    memo: { title: "Memo", rate: 0.1, requests: { reading: { credit: 5, model: "claude-haiku-5-5", systemPrompt: "Tidy the note.", tools: [], limits } } },
  };
  for (const [name, a] of Object.entries(apps)) {
    await api("POST", "/applications", { name, title: a.title, domain: ["127.0.0.1"], requests: a.requests, enabled: true });
    await api("PUT", `/applications/${name}/credit-rate`, { creditUsd: a.rate });
  }
  const users = { chat: ["user:alice", "user:bob", "user:carol"], memo: ["u_1", "u_2"] };
  for (const [app, list] of Object.entries(users)) for (const u of list) await api("POST", "/quotas", { application: app, userToken: u, credits: 500, note: "welcome" });
  // Runs cannot be made without a model, so they and their ledger lines are written into this server's own database.
  const db = new DatabaseSync(join(root, "data", "ccaas.db"));
  const usd = { "claude-haiku-5-5": 0.004, "claude-opus-5-5": 0.22 };
  const now = Date.now();
  for (let i = 0; i < 80; i++) {
    const app = i % 4 === 3 ? "memo" : "chat";
    const names = Object.keys(apps[app].requests);
    const request = names[i % names.length], def = apps[app].requests[request];
    const user = users[app][i % users[app].length];
    const ts = new Date(now - (80 - i) * 45 * 60_000).toISOString();
    const outcome = i % 10 === 4 ? "over_limit" : i % 17 === 9 ? "timed_out" : "completed";
    const cost = usd[def.model] * (0.6 + (i % 7) / 6);
    const charged = outcome === "completed" ? def.credit : 0;
    const track = `trk_${1000 + i}`;
    const balance = db.prepare("SELECT balance FROM balances WHERE application = ? AND user_token = ?").get(app, user).balance - charged;
    db.prepare("INSERT INTO runs (ts, application, request, user_token, track_id, session_id, model, backend, outcome, over_limit, duration_ms, credit, charged, model_calls, simulated_usd, cost) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(ts, app, request, user, track, i === 0 ? SESSION : `s${i}`, def.model, "claude-code", outcome, outcome === "over_limit" ? "costUsd" : null, 4000 + i * 310, def.credit, charged, 2, cost,
        JSON.stringify({ modelCalls: 2, simulatedUsd: cost, realUsd: 0, countedBy: "gateway", tokens: { input: 1000 + i, output: 100, cacheRead: 2000, cacheWrite5m: 50, cacheWrite1h: 0 } }));
    if (charged) db.prepare("UPDATE balances SET balance = ?, updated_at = ? WHERE application = ? AND user_token = ?").run(balance, ts, app, user);
    db.prepare("INSERT INTO ledger (ts, kind, application, user_token, credits, balance, request, track_id, price, outcome) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(ts, charged ? "spent" : "returned", app, user, -charged, balance, request, track, charged ? null : def.credit, charged ? null : outcome);
  }
  // Tasks of several calls: one whose failed call was tried again, one the sandbox refused an address, one that a restart cut off days ago.
  const call = (track, request, outcome, minutesAgo, seconds, blocked) => db.prepare("INSERT INTO runs (ts, application, request, user_token, track_id, session_id, model, backend, outcome, over_limit, duration_ms, credit, charged, model_calls, simulated_usd, cost, blocked) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(new Date(now - minutesAgo * 60_000).toISOString(), "memo", request, "u_secret", track, `s-${track}`, "claude-haiku-5-5", "claude-code", outcome, null, seconds * 1000, 5, 0, 1, 0.01, JSON.stringify({ modelCalls: 1, simulatedUsd: 0.01, tokens: { input: 1000, output: 200, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } }), blocked ? JSON.stringify(blocked) : null);
  call("task-retried", "reading", "failed", 20, 10); call("task-retried", "reading", "completed", 19, 30); call("task-retried", "tidy", "completed", 19, 45);
  call("task-blocked", "reading", "completed", 12, 8, [{ host: "fonts.example.com", port: 443, reason: "not_listed", count: 2 }]);
  call("task-restart", "reading", "server_restarted", 5 * 1440, 6);
  // A task whose calls are numbered: call 1 failed and was tried again, call 2 of the same request type did not come right.
  const numbered = db.prepare("INSERT INTO runs (ts, application, request, user_token, track_id, session_id, model, backend, outcome, duration_ms, credit, charged, model_calls, simulated_usd, call_id) VALUES (?, 'memo', 'reading', '', 'task-numbered', ?, 'claude-haiku-5-5', 'claude-code', ?, 5000, 0, 0, 1, 0.01, ?)");
  for (const [minutesAgo, outcome, callId] of [[9, "failed", "part-1"], [8, "timed_out", "part-2"], [7, "completed", "part-1"]]) numbered.run(new Date(now - minutesAgo * 60_000).toISOString(), `s-numbered-${minutesAgo}`, outcome, callId);
  const refuse = db.prepare("INSERT INTO refusals (application, day, code, count, last_at) VALUES (?,?,?,?,?)");
  for (const [code, count, ago] of [["domain_not_allowed", 7, 60_000], ["invalid_input", 3, 5 * 86_400_000]]) { const at = new Date(now - ago).toISOString(); refuse.run("memo", at.slice(0, 10), code, count, at); }
  db.prepare("INSERT INTO ledger (ts, kind, application, user_token, credits, balance, request, track_id, price) VALUES (?,?,?,?,?,?,?,?,?)").run(new Date(now).toISOString(), "refused", "chat", "user:bob", 0, 1, "chat-opus", "trk_refused", 40);
  db.close();

  // ---------- the API the pages read ----------

  section("API for the pages");
  {
    const page = await api("GET", "/runs?application=chat&limit=10&offset=10");
    check("runs come in pages with their total", page.body.runs?.length === 10 && page.body.total === 60, { runs: page.body.runs?.length, total: page.body.total });
    const over = await api("GET", "/runs?application=chat&outcome=over_limit&limit=100");
    check("runs can be narrowed to a result", over.body.total > 0 && over.body.runs.every((r) => r.outcome === "over_limit"), over.body.total);
    const found = await api("GET", "/runs?application=chat&search=trk_1001&limit=10");
    check("runs can be found by track id", found.body.total === 1 && found.body.runs[0].trackId === "trk_1001", found.body.total);
    const recent = await api("GET", "/runs?application=chat&days=1&limit=1");
    check("runs can be narrowed to a time", recent.body.total > 0 && recent.body.total < 60, recent.body.total);
    check("a wrong time is refused", (await api("GET", "/runs?since=yesterday")).status === 400);
    const totals = (await api("GET", "/runs/totals?registered=1")).body.totals;
    const sum = totals.reduce((n, t) => n + t.runs, 0);
    check("totals count every run, by application and model", sum === 88 && totals.length === 3 && totals.every((t) => t.tokens.input > 0 && t.costUsd > 0), totals.map((t) => [t.application, t.model, t.runs]));
    const use = (await api("GET", "/quotas?application=chat&limit=10&use=1")).body.quotas;
    check("users come with their runs", use.length === 3 && use.every((u) => u.use?.runs === 20), use.map((u) => u.use));
    const ledger = (await api("GET", "/quotas/ledger?application=chat&userToken=user%3Aalice&runs=1&limit=5")).body.entries;
    check("a spent line comes with its run", ledger.some((e) => e.kind === "spent" && e.run?.trackId === e.trackId && e.run?.request === e.request), ledger[0]);
    const refused = (await api("GET", "/quotas/ledger?application=chat&kind=refused")).body.entries;
    check("the ledger can be narrowed to a kind", refused.length === 1 && refused[0].kind === "refused", refused.length);
    const lt = (await api("GET", "/quotas/totals?application=chat")).body.totals;
    check("ledger totals by kind", lt.topup?.credits === 1500 && lt.refused?.lines === 1 && lt.spent?.credits < 0, lt);
    const topup = (await api("POST", "/applications/chat/topup-key", {})).body.key;
    const asTopup = (path) => fetch(`${BASE}/api/v1${path}`, { headers: { Authorization: `Bearer ${topup}` } }).then((r) => r.json());
    const seen = [await asTopup("/quotas/ledger?runs=1&limit=50"), await asTopup("/quotas?limit=10&use=1")];
    check("a top-up key is not shown runs or their cost", seen[0].entries.length > 0 && seen[0].entries.every((e) => !e.run) && seen[1].quotas.every((q) => q.use === undefined), seen[1].quotas?.[0]);
    check("ledger totals need an application", (await api("GET", "/quotas/totals")).status === 400);
  }

  // ---------- the pages ----------

  browser = await chromium.launch(process.env.CCAAS_TEST_BROWSER ? { executablePath: process.env.CCAAS_TEST_BROWSER } : { channel: "chrome" }).catch(() => chromium.launch());
  const page = await (await browser.newContext({ viewport: { width: 1360, height: 900 } })).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/401/.test(m.text())) errors.push(m.text()); });
  /** Does something that leads to a page being drawn, and waits for that drawing. */
  const after = async (action) => {
    const was = await page.evaluate(() => document.querySelector("#body")?.dataset.drawn ?? "");
    await action();
    await page.waitForFunction((w) => { const b = document.querySelector("#body"); return b && b.dataset.drawn && b.dataset.drawn !== w && !b.classList.contains("loading"); }, was, { timeout: 8000 });
  };
  const open = (path) => after(async () => { await page.evaluate((to) => { if (location.hash === "#" + to) window.dispatchEvent(new HashChangeEvent("hashchange")); else location.hash = to; }, path); });
  const text = (selector) => page.locator(selector).innerText();
  const shot = async (name) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true }); } };
  const dialogSubmit = async () => { await page.locator("dialog[open] button[type=submit]").click(); await page.waitForSelector("dialog[open]", { state: "detached" }).catch(() => {}); };

  section("Login and the overview");
  await page.goto(`${BASE}/`);
  await page.fill("#login-token", TOKEN);
  await page.click("#login-submit");
  await page.waitForFunction(() => document.querySelector("#body")?.dataset.drawn);
  const PRIVATE = /user:alice|user:bob|user:carol|u_1|u_2|u_secret|\$chat|\$memo|Tidy the note/;
  /** Every page is looked at for what belongs to an application's users or business. */
  const clean = async (name) => check(`${name}: no user, credit unit or prompt on the page`, !PRIVATE.test(await page.evaluate(() => document.documentElement.outerHTML)));
  check("after login the page is the overview", (await text("#body h1")) === "总览" && page.url().endsWith("#/"), page.url());
  const side = await text("#side-nav");
  check("the menu has the applications and the service", ["总览", "异常", "Chat demo", "Memo", "登记新应用", "成本和模型价格", "系统"].every((w) => side.includes(w)), side);
  check("every application has a row, with its dollars", (await page.locator("#body .table tbody tr").count()) === 2 && /\$\d/.test(await text("#body .table")));
  check("what needs a look is listed with application and error", /Chat demo：\d+ 个任务超出用量上限/.test(await text("#body .issues")), await text("#body .issues"));
  await clean("overview");
  await shot("overview");

  section("Exceptions");
  await after(() => page.locator("#side-nav a", { hasText: "异常" }).click());
  const issues = await text("#body");
  check("an address the sandbox refused is an exception", issues.includes("Memo：1 个任务访问了没有允许的地址") && issues.includes("fonts.example.com:443"), issues);
  check("a restart is over once later calls completed", /已过去[\s\S]*Memo：1 个任务被服务重启打断/.test(issues), issues);
  check("calls from an unknown address are an exception, refusals of days ago are not", issues.includes("Memo：7 次调用被拒绝") && issues.includes("来源地址没有登记") && !issues.includes("输入格式不对"), issues);
  await shot("exceptions");
  await after(() => page.locator("#body .issue", { hasText: "没有允许的地址" }).click());
  check("an exception names the request type and lists its tasks", (await text("#body")).includes("reading") && (await text("#body .table")).includes("task-blocked"));
  await after(() => page.reload());
  check("a reload stays on the exception", (await text("#body h1")).includes("没有允许的地址"));
  await clean("exception");
  await shot("exception");

  section("An application and its tasks");
  await open("/");
  await after(() => page.locator("#body .table a", { hasText: "Memo" }).click());
  check("an application opens at its own address", page.url().endsWith("#/apps/memo") && (await text("#body h1")) === "Memo", page.url());
  const taskRows = page.locator("#body .card", { hasText: "点一行看用量" }).locator("tbody tr");
  check("calls with one TaskId are one task", (await taskRows.filter({ hasText: "task-retried" }).count()) === 1);
  check("a failure that was made up for leaves the task completed, and is counted", /完成[\s\S]*中间 1 次没完成/.test(await taskRows.filter({ hasText: "task-retried" }).innerText()));
  check("a list of ten can be made longer", (await taskRows.count()) === 10);
  await page.getByRole("button", { name: "再看 20 个" }).click();
  check("and is", (await taskRows.count()) > 10);
  check("with numbered calls each number has to come right", /超时/.test(await taskRows.filter({ hasText: "task-numbered" }).innerText()), await taskRows.filter({ hasText: "task-numbered" }).innerText());
  const refusedCard = await page.locator("#body .card", { hasText: "被拒绝的调用" }).last().innerText();
  check("refused calls are counted by reason", /来源地址没有登记\s+7/.test(refusedCard) && /输入格式不对\s+3/.test(refusedCard), refusedCard);
  const sums = await page.locator("#body .card", { hasText: "应用登记过的调用方式" }).innerText();
  check("sums per request type include one that is no longer registered", ["reading", "tidy"].every((w) => sums.includes(w)));
  await clean("application");
  await shot("application");
  await page.fill("#body input[type=search]", "retried");
  await after(() => page.press("#body input[type=search]", "Enter"));
  check("a TaskId can be searched, and the search is in the address", (await taskRows.count()) === 1 && page.url().includes("search=retried"), page.url());
  await after(() => taskRows.first().click());
  check("a task shows its three calls by request type", page.url().endsWith("/apps/memo/tasks/task-retried") && (await page.locator("#body .table tbody tr").count()) === 3 && (await text("#body .table")).includes("tidy"), page.url());
  check("its tokens and dollars are the sums of its calls", (await text("#body .stats")).includes("3,600") && (await text("#body .stats")).includes("$0.030"), await text("#body .stats"));
  check("its time counts calls side by side once", (await text("#body .stats")).includes("55 秒"), await text("#body .stats"));
  await clean("task");
  await shot("task");
  await after(() => page.goBack());
  check("Back leads to the search again", (await page.locator("#body input[type=search]").inputValue()) === "retried");
  await open("/apps/memo/tasks/task-");
  check("a part of a TaskId is not a task", (await text("#body")).includes("没有这个 TaskId 的记录"));
  await open("/apps/memo/tasks/task-numbered");
  check("a numbered call shows its number", (await text("#body .table")).includes("part-2"));
  // The browser reports the 404 of the unknown task as an error of the page; it is the point here.
  const at404 = errors.findIndex((e) => /status of 404/.test(String(e)));
  check("the server knows no such task (404)", at404 >= 0 && errors.splice(at404, 1).length === 1);
  await open("/apps/chat?show=bad&days=30");
  check("only the tasks with a problem can be shown", (await taskRows.count()) > 0 && (await taskRows.locator(".pill").allInnerTexts()).every((t) => t !== "完成"));

  section("Cost and prices");
  await open("/cost");
  check("every model with a price has a row", (await page.locator("#body .card", { hasText: "按模型" }).locator("tbody tr").count()) >= 4);
  const haiku = page.locator("#body .card", { hasText: "按模型" }).locator("tbody tr", { hasText: "claude-haiku-5-5" });
  await clean("cost");
  await shot("cost");
  await haiku.getByRole("button", { name: "改价格" }).click();
  await page.locator("dialog[open] input").nth(1).fill("0.2");
  await after(dialogSubmit);
  check("a model's price can be changed", (await haiku.innerText()).includes("你改过价格"));
  await after(() => haiku.getByRole("button", { name: "恢复原价" }).click());
  check("and reset to the built-in one", !(await haiku.innerText()).includes("你改过价格"));

  section("Settings");
  const appNow = async (name) => (await api("GET", `/applications/${name}`)).body.application;
  await open("/apps/memo/settings");
  await clean("settings");
  await shot("settings");
  await page.locator("label.field", { hasText: "哪些网页可以直接调用" }).locator("input").fill("notes.example.com");
  await after(() => page.getByRole("button", { name: "保存", exact: true }).click());
  check("web pages that may call are saved", (await appNow("memo")).origins?.join() === "notes.example.com", (await appNow("memo")).origins);
  await page.locator("label.field", { hasText: "每天最多花" }).locator("input").fill("0.01");
  await after(() => page.getByRole("button", { name: "保存上限" }).click());
  check("the daily limit can be set", (await appNow("memo")).dailyUsd === 0.01);
  await open("/issues");
  check("spending near the limit is an exception", (await text("#body")).includes("Memo：今天的花费"), await text("#body"));
  await open("/apps/memo/requests/reading");
  await clean("request type");
  await shot("request");
  const was = (await appNow("memo")).requests.reading;
  await page.locator("label.field", { hasText: "最多跑" }).locator("input").fill("4");
  await after(() => page.getByRole("button", { name: "保存" }).click());
  check("a limit can be changed, and nothing else changes with it", JSON.stringify((await appNow("memo")).requests.reading) === JSON.stringify({ ...was, limits: { ...was.limits, minutes: 4 } }), (await appNow("memo")).requests.reading);
  await page.locator("label.field", { hasText: "最多跑" }).locator("input").fill("four");
  await page.getByRole("button", { name: "保存" }).click();
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("请填大于 0 的数"));
  check("a wrong limit is said, not saved", (await appNow("memo")).requests.reading.limits.minutes === 4);
  await page.locator("label.field", { hasText: "最多跑" }).locator("input").fill("4");
  await page.selectOption("select[aria-label=提示词]", "new");
  await page.locator("textarea[aria-label=提示词的内容]").fill("Another prompt.");
  await after(() => page.getByRole("button", { name: "保存" }).click());
  check("a prompt can be replaced without being shown", (await appNow("memo")).requests.reading.systemPrompt === "Another prompt." && !(await page.content()).includes("Another prompt."));
  await open("/apps/memo/new-request");
  await page.locator("label.field", { hasText: "代号" }).locator("input").fill("tidy");
  await after(() => page.getByRole("button", { name: "登记" }).click());
  check("a request type can be added", Boolean((await appNow("memo")).requests.tidy) && page.url().endsWith("/apps/memo/settings"));
  await page.getByRole("button", { name: "加 credit" }).click();
  await page.locator("dialog[open] input").nth(0).fill("u_1");
  await page.locator("dialog[open] input").nth(1).fill("25");
  const held = async () => (await api("GET", "/quotas?application=memo&userToken=u_1")).body.quotas[0].balance;
  const had = await held();
  await dialogSubmit();
  check("credit can still be given while it lives in CCaaS", (await held()) === had + 25);
  check("the web pages stay when something else is saved", (await appNow("memo")).origins?.join() === "notes.example.com");
  await api("PUT", "/applications/memo/balances", { balances: "application" });
  await open("/apps/memo/settings");
  check("an application that keeps its balances has nothing about credit", !(await text("#body")).includes("credit"));
  const oldKey = (await appNow("chat")).tokenId;
  await open("/apps/chat/settings");
  await page.getByRole("button", { name: "换一个 key" }).click();
  await page.locator("dialog[open] button[type=submit]").click();
  await page.waitForSelector("dialog[open] .secret code");
  const key = await text("dialog[open] .secret code");
  // A new key keeps the application's token id, so its end users keep their spaces.
  check("a new application key is shown once", key.length > 20 && (await appNow("chat")).tokenId === oldKey);
  const who = await fetch(`${BASE}/api/v1/whoami`, { headers: { Authorization: `Bearer ${key}` } }).then((r) => r.json());
  check("and it is the application's key", who.application === "chat", who);
  await page.locator("dialog[open] button", { hasText: "我已经复制好了" }).click();

  await open("/new");
  await shot("new");
  const fill = (label, value, nth = 0) => page.locator("label.field", { hasText: label }).nth(nth).locator("input").fill(value);
  await fill("代号", "notes"); await fill("从哪里调用", "127.0.0.1"); await fill("代号", "tidy", 1);
  await page.getByRole("button", { name: "登记并生成 key" }).click();
  await page.waitForSelector("#body .error:not([hidden])");
  check("an application needs a daily limit", (await text("#body .error")).includes("每天最多花") && !(await api("GET", "/applications/notes")).body.application);
  await fill("每天最多花", "5");
  await page.getByRole("button", { name: "登记并生成 key" }).click();
  await page.waitForSelector("dialog[open] .secret code");
  check("a new application is registered with its limits and its key shown", page.url().endsWith("#/apps/notes/settings") && (await appNow("notes")).dailyUsd === 5 && (await appNow("notes")).requests.tidy.limits.costUsd === 0.05);
  await page.locator("dialog[open] button", { hasText: "我已经复制好了" }).click();
  await page.getByRole("button", { name: "删除应用" }).click();
  await after(dialogSubmit);
  check("an application can be deleted, which leads back to the overview", !(await text("#side-nav")).includes("notes") && (await text("#body h1")) === "总览");

  section("System");
  await api("POST", "/applications", { name: "gone", domain: ["127.0.0.1"], requests: { r: { credit: 1, model: "claude-haiku-5-5" } } });
  await api("POST", "/quotas", { application: "gone", userToken: "u", credits: 5 });
  await api("DELETE", "/applications/gone");
  await open("/system");
  check("System shows the version and the backend", (await text("#body")).includes("claude-code") && (await text("#body")).includes("个位子"));
  check("System lists the records a deleted application left", (await text("#body")).includes("gone"));
  await clean("system");
  await shot("system");
  await page.getByRole("button", { name: "清掉记录" }).click();
  await after(dialogSubmit);
  check("and removes them", !(await api("GET", "/records")).body.applications.some((a) => a.name === "gone") && !(await text("#body")).includes("gone"));
  {
    const mine = await api("GET", "/sessions?application=chat"), none = await api("GET", "/sessions?application=");
    check("sessions can be asked for by application, or for those of none", mine.body.sessions?.length === 1 && mine.body.sessions[0].id === SESSION && none.body.sessions?.length === 1 && none.body.sessions[0].id === LOOSE, { mine: mine.body.sessions?.length, none: none.body.sessions?.length });
  }
  for (const path of [`/apps/chat/sessions/${SESSION}`, "/apps/chat/sessions", "/apps/chat/tasks/trk_1000", `/system/sessions/${SESSION}`]) {
    await open(path);
    check(`${path.replace(SESSION, ":id")} shows nothing of an application's session`, !/notes folder|plan\.md/.test(await text("#body")), await text("#body"));
  }
  // The browser reports the refusal (403) of the last one as an error of the page; it is the point here.
  const at403 = errors.findIndex((e) => /status of 403/.test(String(e)));
  check("the server refuses the page its content (403)", at403 >= 0 && errors.splice(at403, 1).length === 1);
  await open("/system");
  check("System lists the sessions that belong to no application", (await text("#body")).includes("The owner tried something") && !(await text("#body")).includes("trk_1000"));
  await after(() => page.locator("#body tr", { hasText: "The owner tried something" }).click());
  check("and opens them to read", page.url().endsWith(`#/system/sessions/${LOOSE}`) && (await text("#body .talk")).includes("Hello back"));
  check("a session is only read: nothing to type into, nothing to press", (await page.locator("#body textarea, #body input, #body button").count()) === 0);
  await shot("session");
  {
    const old = await fetch(`${BASE}/apps/workbench/`, { redirect: "manual" });
    check("the old session page's address leads to the console", old.status === 302 && old.headers.get("location") === "/", old.status);
  }

  section("Other");
  await open("/apps/nothere");
  check("an unknown application says so", (await text("#body")).includes("没有叫 nothere 的应用"));
  for (const [name, width] of [["phone", 375], ["tablet", 800]]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ["/", "/issues", "/apps/chat", "/apps/memo/tasks/task-retried", "/apps/memo/settings", "/apps/memo/requests/reading", "/cost", "/new", "/system"]) {
      await open(path);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth);
      check(`${path} is not wider than a ${name}`, wide <= width, wide);
      await shot(`${name}${path.replace(/\//g, "-")}`);
    }
  }
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  await open("/apps/chat");
  await shot("dark");
  check("no page raised an error", errors.length === 0, errors);
} catch (err) {
  failures.push("the test itself");
  console.error(err);
} finally {
  await browser?.close();
  stop();
}

console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
