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
  put(SESSION, { title: "trk_1000", trackId: "trk_1000", application: "chat", request: "chat-haiku", userToken: "alice@example.com", model: "claude-haiku-5-5", systemPrompt: "Be brief." }, [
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
  const users = { chat: ["alice@example.com", "bob@example.com", "carol@example.com"], memo: ["u_1", "u_2"] };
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
  db.prepare("INSERT INTO ledger (ts, kind, application, user_token, credits, balance, request, track_id, price) VALUES (?,?,?,?,?,?,?,?,?)").run(new Date(now).toISOString(), "refused", "chat", "bob@example.com", 0, 1, "chat-opus", "trk_refused", 40);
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
    check("totals count every run, by application and model", sum === 80 && totals.length === 3 && totals.every((t) => t.tokens.input > 0 && t.costUsd > 0), totals.map((t) => [t.application, t.model, t.runs]));
    const use = (await api("GET", "/quotas?application=chat&limit=10&use=1")).body.quotas;
    check("users come with their runs", use.length === 3 && use.every((u) => u.use?.runs === 20), use.map((u) => u.use));
    const ledger = (await api("GET", "/quotas/ledger?application=chat&userToken=alice%40example.com&runs=1&limit=5")).body.entries;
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
    await page.waitForFunction((w) => { const b = document.querySelector("#body"); return b && b.dataset.drawn && b.dataset.drawn !== w && !b.classList.contains("loading"); }, was);
  };
  const open = (path) => after(async () => { await page.evaluate((to) => { if (location.hash === "#" + to) window.dispatchEvent(new HashChangeEvent("hashchange")); else location.hash = to; }, path); });
  const text = (selector) => page.locator(selector).innerText();
  const shot = async (name) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true }); } };
  const dialogSubmit = async () => { await page.locator("dialog[open] button[type=submit]").click(); await page.waitForSelector("dialog[open]", { state: "detached" }).catch(() => {}); };

  section("Login and the CCaaS level");
  await page.goto(`${BASE}/`);
  await page.fill("#login-token", TOKEN);
  await page.click("#login-submit");
  await page.waitForFunction(() => document.querySelector("#body")?.dataset.drawn);
  check("after login the page is Tokens and price", (await text("#body h1")) === "Tokens and price" && page.url().endsWith("#/"), page.url());
  check("the sidebar lists the applications as the way in", (await text("#side-nav")).includes("chat") && (await text("#side-nav")).includes("memo") && (await text("#side-nav")).includes("System"));
  check("every model with a price has a row", (await page.locator("#body table").first().locator("tbody tr").count()) >= 4);
  check("the cost of all runs is shown in dollars", /^\$\d/.test(await text(".stat:nth-child(2) .stat-value")), await text(".stat:nth-child(2) .stat-value"));
  check("no user or run is listed at the CCaaS level", !(await text("#body")).includes("alice@example.com") && !(await text("#body")).includes("trk_"));
  await shot("ccaas");
  await page.locator("#body table").first().locator("tbody tr", { hasText: "claude-haiku-5-5" }).getByRole("button", { name: "Edit price" }).click();
  await page.locator("dialog[open] input").nth(1).fill("0.2");
  await after(dialogSubmit);
  check("a model's price can be changed", (await text("#body table >> nth=0")).includes("price set by you"));
  await after(() => page.locator("#body table").first().locator("tbody tr", { hasText: "claude-haiku-5-5" }).getByRole("button", { name: "Reset" }).click());
  await page.waitForFunction(() => !document.querySelector("#body table").innerText.includes("price set by you"));
  check("and reset to the built-in one", true);
  await open("/system");
  check("System shows the version and the backend", (await text("#body")).includes("version") && (await text("#body")).includes("claude-code"));
  await shot("system");

  section("Inside an application");
  await open("/");
  await after(() => page.locator("#body table").nth(1).locator("a", { hasText: "chat" }).click());
  check("an application opens at its own address", page.url().endsWith("#/apps/chat") && (await text("#body h1")) === "Overview", page.url());
  const side = await text("#side-nav");
  check("its sidebar is its own: Overview, Users, Runs, Sessions, Settings, and the way back", ["CCaaS", "Overview", "Users", "Runs", "Sessions", "Settings"].every((w) => side.includes(w)) && !side.includes("memo"), side);
  check("requests are listed with price and margin", (await text("#body table >> nth=0")).includes("chat-opus") && /\d+%/.test(await text("#body table >> nth=0")));
  await shot("application");
  await after(() => page.goBack());
  check("Back leads to the page before", (await text("#body h1")) === "Tokens and price");
  await after(() => page.goForward());
  check("and Forward to the application again", (await text("#body h1")) === "Overview");

  await after(() => page.locator("#side-nav a", { hasText: "Users" }).click());
  check("Users lists this application's users only", (await page.locator("#body tbody tr").count()) === 3 && !(await text("#body")).includes("u_1"));
  await page.fill("#body input[type=search]", "ali");
  await after(() => page.press("#body input[type=search]", "Enter"));
  check("a search narrows the list and is in the address", (await page.locator("#body tbody tr").count()) === 1 && page.url().includes("search=ali"), page.url());
  await after(() => page.locator("#body tbody tr").first().click());
  check("a row opens the user's own page", page.url().endsWith("/users/alice%40example.com") && (await text("#body h1")).includes("alice@example.com"), page.url());
  await after(() => page.reload());
  check("a reload stays on the user's page", (await text("#body h1")).includes("alice@example.com"));
  await page.waitForSelector("#body .moves table");
  const activity = await text("#body .moves");
  check("the user's activity joins credit lines with their runs", activity.includes("spent") && activity.includes("completed in") && activity.includes("trk_"), activity.slice(0, 200));
  await shot("user");
  const before = await text(".stat:nth-child(1) .stat-value");
  await page.getByRole("button", { name: "Give credit" }).click();
  await page.locator("dialog[open] input:not([disabled])").first().fill("25");
  await dialogSubmit();
  await page.waitForFunction((b) => document.querySelector(".stat .stat-value")?.textContent !== b, before);
  const num = (s) => Number(s.replace(/[^\d.]/g, ""));
  check("giving credit raises what is available", num(await text(".stat:nth-child(1) .stat-value")) === num(before) + 25, [before, await text(".stat:nth-child(1) .stat-value")]);
  await page.locator("#body .moves tbody tr", { hasText: "spent" }).first().click();
  check("a spent line opens its run", (await text("dialog[open]")).includes("Track id") && (await text("dialog[open]")).includes("Tokens"));
  await page.locator("dialog[open] button", { hasText: "Close" }).click();

  await open("/apps/chat/ledger?kind=refused");
  await page.waitForSelector("#body .moves table");
  check("the ledger can show only refused calls", (await page.locator("#body .moves tbody tr").count()) === 1 && (await text("#body .moves")).includes("refused, no credit"));

  await open("/apps/chat/runs");
  check("Runs shows a page of this application's runs", (await page.locator("#body tbody tr").count()) === 25 && (await text(".pager")).includes("1 to 25 of 60"), await text(".pager"));
  await after(() => page.locator(".pager a", { hasText: "Next" }).click());
  check("Next shows the next page, by address", page.url().includes("offset=25") && (await text(".pager")).includes("26 to 50 of 60"), await text(".pager"));
  await after(() => page.selectOption("select[aria-label=Result]", "over_limit"));
  check("the result filter narrows the runs", (await page.locator("#body tbody tr").count()) > 0 && (await page.locator("#body tbody tr .chip").allInnerTexts()).every((t) => t === "over limit"));
  await shot("runs");

  section("Changing things");
  await open("/apps/chat/requests/chat-haiku");
  check("a request is a form, with its model and price", (await page.locator("select[aria-label=Model]").inputValue()) === "claude-haiku-5-5" && (await text("#body")).includes("Is the price right?"));
  await shot("request");
  const price = page.locator("label.field", { hasText: "Price of one call" }).locator("input");
  await price.fill("3");
  await after(() => page.getByRole("button", { name: "Save" }).click());
  check("a changed price is kept", (await api("GET", "/applications/chat")).body.application.requests["chat-haiku"].credit === 3);
  check("and nothing else of the request changed", JSON.stringify((await api("GET", "/applications/chat")).body.application.requests["chat-haiku"]) === JSON.stringify({ ...apps.chat.requests["chat-haiku"], credit: 3 }), (await api("GET", "/applications/chat")).body.application.requests["chat-haiku"]);
  await price.fill("two");
  await page.getByRole("button", { name: "Save" }).click();
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("whole number"));
  check("a wrong price is said, not saved", (await api("GET", "/applications/chat")).body.application.requests["chat-haiku"].credit === 3);
  await open("/apps/chat/requests/chat-haiku?as=json");
  check("the same request can be edited as JSON", (await page.locator("#body textarea").inputValue()).includes('"credit": 3'));

  await open("/apps/chat/new-request");
  await page.getByRole("textbox", { name: /^Name/ }).fill("summarize");
  await after(() => page.getByRole("button", { name: "Add request" }).click());
  check("a request can be added", Boolean((await api("GET", "/applications/chat")).body.application.requests.summarize));

  await open("/apps/chat/settings");
  await page.locator("label.field", { hasText: "is worth" }).locator("input").fill("0.02");
  await page.getByRole("button", { name: "Change rate" }).click();
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("0.02"));
  check("the rate can be changed", (await api("GET", "/applications/chat")).body.application.creditUsd === 0.02);
  const oldKey = (await api("GET", "/applications/chat")).body.application.tokenId;
  await page.getByRole("button", { name: "New application key" }).click();
  await page.locator("dialog[open] button[type=submit]").click();
  await page.waitForSelector("dialog[open] .secret code");
  const key = await text("dialog[open] .secret code");
  // A new key keeps the application's token id, so its end users keep their spaces.
  check("a new application key is shown once", key.length > 20 && (await api("GET", "/applications/chat")).body.application.tokenId === oldKey);
  const who = await fetch(`${BASE}/api/v1/whoami`, { headers: { Authorization: `Bearer ${key}` } }).then((r) => r.json());
  check("and it is the application's key", who.application === "chat", who);
  await page.locator("dialog[open] button", { hasText: "I have copied it" }).click();
  await shot("settings");

  await open("/new");
  await page.locator("label.field", { hasText: "Name" }).first().locator("input").fill("notes");
  await page.locator("label.field", { hasText: "Allowed callers" }).locator("input").fill("127.0.0.1");
  await page.locator("label.field", { hasText: "Request name" }).locator("input").fill("tidy");
  await page.getByRole("button", { name: "Register" }).click();
  await page.waitForSelector("dialog[open] .secret code");
  check("a new application is registered and its key shown", page.url().endsWith("#/apps/notes/settings") && (await text("dialog[open]")).includes("notes"));
  await page.locator("dialog[open] button", { hasText: "I have copied it" }).click();
  await page.getByRole("button", { name: "Delete application" }).click();
  await after(dialogSubmit);
  check("an application can be deleted, which leads back to CCaaS", !(await text("#side-nav")).includes("notes"));
  await api("POST", "/applications", { name: "gone", domain: ["127.0.0.1"], requests: { r: { credit: 1, model: "claude-haiku-5-5" } } });
  await api("POST", "/quotas", { application: "gone", userToken: "u", credits: 5 });
  await api("DELETE", "/applications/gone");
  await open("/system");
  check("System lists the records a deleted application left", (await text("#body")).includes("gone"));
  await page.getByRole("button", { name: "Remove its records" }).click();
  await dialogSubmit();
  await page.waitForFunction(() => !document.querySelector("#body").innerText.includes("gone"));
  check("and removes them", !(await api("GET", "/records")).body.applications.some((a) => a.name === "gone"));

  section("Sessions");
  {
    const mine = await api("GET", "/sessions?application=chat"), none = await api("GET", "/sessions?application=");
    check("sessions can be asked for by application, or for those of none", mine.body.sessions?.length === 1 && mine.body.sessions[0].id === SESSION && none.body.sessions?.length === 1 && none.body.sessions[0].id === LOOSE, { mine: mine.body.sessions?.length, none: none.body.sessions?.length });
  }
  await open("/apps/chat/sessions");
  check("an application has a Sessions tab with its own sessions only", (await text("#side-nav")).includes("Sessions") && (await text("#body table")).includes("trk_1000") && !(await text("#body")).includes("The owner tried"));
  await after(() => page.locator("#body table tbody tr").first().click());
  const talk = await text("#body .talk");
  check("a session opens as the conversation: request, step, reply, how it ended", page.url().endsWith(`#/apps/chat/sessions/${SESSION}`) && ["What is in the notes folder?", "Bash", "One file: plan.md <b>not markup</b>", "completed", "2 model calls"].every((w) => talk.includes(w)), talk);
  await page.locator("#body .talk details.step summary").click();
  check("a step opens to what the tool was given and what it answered", (await text("#body .talk details.step")).includes("ls notes") && (await text("#body .talk details.step")).includes("plan.md"));
  check("a session is only read: nothing to type into, nothing to press", (await page.locator("#body textarea, #body input, #body button").count()) === 0);
  await shot("session");
  await open(`/apps/memo/sessions/${SESSION}`);
  check("a session is not shown under another application", (await text("#body")).includes("does not belong to memo"));
  await open("/apps/chat/runs?search=trk_1000&days=0");
  await page.locator("#body table tbody tr").first().click();
  await after(() => page.locator("dialog[open] a", { hasText: "read the conversation" }).click());
  check("a run leads to its session", page.url().endsWith(`#/apps/chat/sessions/${SESSION}`) && (await text("#body .talk")).includes("plan.md"), page.url());
  await open("/system");
  check("System lists the sessions that belong to no application", (await text("#body")).includes("The owner tried something") && !(await text("#body")).includes("trk_1000"));
  await after(() => page.locator("#body tr", { hasText: "The owner tried something" }).click());
  check("and opens them to read", page.url().endsWith(`#/system/sessions/${LOOSE}`) && (await text("#body .talk")).includes("Hello back"));
  {
    const old = await fetch(`${BASE}/apps/workbench/`, { redirect: "manual" });
    check("the old session page's address leads to the console", old.status === 302 && old.headers.get("location") === "/", old.status);
  }

  section("Other");
  await open("/apps/nothere");
  check("an unknown application says so", (await text("#body")).includes("no application named nothere"));
  await page.setViewportSize({ width: 390, height: 800 });
  await open("/apps/chat");
  check("on a phone the page is not wider than the screen", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), await page.evaluate(() => document.documentElement.scrollWidth));
  await shot("phone");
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
