// The chat demo's own server against CCaaS: a demo whose balances are in CCaaS moves them
// into its own ledger (applications/chat/balances.mjs), user by user, and then charges itself.
//
//   node scripts/chatdemo-test.mjs <base url> <owner token>
//
// Meant for a server with scripts/fake-claude.mjs as the claude command (scripts/suites-test.sh).
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [base, owner] = process.argv.slice(2);
if (!base || !owner) { console.error("usage: node scripts/chatdemo-test.mjs <base url> <owner token>"); process.exit(2); }
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const APP = `chatdemo-test-${Date.now().toString(36)}`;
const dir = mkdtempSync(join(tmpdir(), "chatdemo-"));
let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${JSON.stringify(detail)?.slice(0, 700)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
async function ccaas(method, path, body) {
  const res = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const freePort = () => new Promise((ok) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const servers = [];
async function demo(data, env) {
  const port = await freePort();
  const settings = { ...process.env, CHAT_PORT: String(port), CHAT_HOST: "127.0.0.1", CHAT_DATA_DIR: data, CCAAS_URL: API, CHAT_SHOP: "on", CHAT_FREE_CREDITS: "0", ...env };
  const child = spawn("node", ["applications/chat/server.mjs"], { env: settings, stdio: "ignore" });
  servers.push(child);
  const at = `http://127.0.0.1:${port}/api`;
  for (let i = 0; i < 50; i++) { if (await fetch(`${at}/health`).then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 100)); }
  const call = async (method, path, cookie, body) => {
    const res = await fetch(`${at}${path}`, { method, headers: { Cookie: cookie ?? "", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})), cookie: res.headers.get("set-cookie")?.split(";")[0] };
  };
  const user = async (name) => {
    const { cookie } = await call("POST", "/signup", undefined, { name, password: "a long test password" });
    const me = async () => (await call("GET", "/me", cookie)).body.credits;
    const buy = async () => { const o = await call("POST", "/orders", cookie, { pack: "small" }); return call("POST", `/orders/${o.body.order.id}/pay`, cookie, {}); };
    const talk = async (mode = "chat") => (await call("POST", "/conversations", cookie, { mode })).body.id;
    const say = (id, text) => call("POST", `/conversations/${id}/messages`, cookie, { text });
    return { cookie, me, buy, talk, say };
  };
  const step = (what) => { const r = spawnSync("node", ["applications/chat/balances.mjs", what], { env: settings, encoding: "utf8" }); return { ok: r.status === 0, out: r.stdout + r.stderr }; };
  return { call, user, step };
}

try {
  const def = JSON.parse(readFileSync("applications/chat/application.json", "utf8"));
  def.requests.web.limits.minutes = 0.05;
  const made = await ccaas("POST", "/applications", { ...def, name: APP, domain: ["*"] });
  const key = made.body.key;
  const topup = (await ccaas("POST", `/applications/${APP}/topup-key`, {})).body.key;
  if (!key || !topup) throw new Error(JSON.stringify(made.body));

  section("A demo from before: the balances are in CCaaS");
  const data = join(dir, "old");
  const d = await demo(data, { CCAAS_KEY: key, CCAAS_TOPUP_KEY: topup });
  const db = new DatabaseSync(join(data, "chat.db"));
  db.exec("PRAGMA busy_timeout = 5000; UPDATE meta SET value = 'ccaas' WHERE key = 'balances'");
  const ann = await d.user("ann"), ben = await d.user("ben");
  await ann.buy(); await ben.buy();
  const talk = await ann.talk();
  let r = await ann.say(talk, "the first prompt");
  check("CCaaS charges a message", r.status === 200 && r.body.charged === 1 && r.body.credits === 9 && await ann.me() === 9, r.body);

  section("Moving them");
  check("not before a pause", !d.step("take").ok);
  d.step("pause");
  r = await ann.say(talk, "hi");
  check("paused: no messages", r.status === 503 && r.body.code === "updating", r.body);
  check("and no payments", (await ann.buy()).status === 503);
  const token = db.prepare("SELECT user_token FROM users WHERE name = 'ben'").get().user_token;
  db.prepare("INSERT INTO ledger (user_id, at, kind, credits, ref) VALUES (2, '', 'topup', 1, 'odd')").run();
  let s = d.step("take");
  check("one user that differs stops it, and nothing is changed", !s.ok && /user 2: .*DIFFERENT/.test(s.out) && db.prepare("SELECT count(*) AS n FROM ledger").get().n === 1, s.out);
  check("it names no user", !s.out.includes("ben") && !s.out.includes(token), s.out);
  db.exec("DELETE FROM ledger");
  s = d.step("take");
  check("all the same: moved", s.ok && /user 1: balance in CCaaS 9, its ledger 9, here 9: same/.test(s.out), s.out);
  r = await ccaas("PUT", `/applications/${APP}/balances`, { balances: "application" });
  check("the owner switches CCaaS", r.status === 200, r.body);
  d.step("resume");
  check("everybody has what they had", await ann.me() === 9 && await ben.me() === 10);

  const paid = db.prepare("SELECT id FROM orders WHERE user_id = 1 AND status = 'paid'").get().id;
  r = await d.call("POST", `/orders/${paid}/pay`, ann.cookie, {});
  check("an order paid before the move adds nothing when it is paid again", r.status === 200 && r.body.added === 0 && await ann.me() === 9, r.body);
  db.prepare("UPDATE orders SET status = 'pending' WHERE id = ?").run(paid);
  await d.call("POST", `/orders/${paid}/pay`, ann.cookie, {});
  check("not even when its answer had been lost: the ledger knows the payment", await ann.me() === 9);

  section("The demo charges itself");
  r = await ann.say(talk, "how many prompts before this one?");
  check("the old conversation goes on, for one credit", r.status === 200 && r.body.reply === "1" && r.body.charged === 1 && r.body.credits === 8, r.body);
  r = await ann.say(talk, "fail on purpose");
  check("a reply that did not come costs nothing", r.status === 502 && await ann.me() === 8, r.body);
  r = await ann.say(await ann.talk("web"), "sleep 8");
  check("one that used up its limits does, and says so", r.status === 502 && r.body.code === "over_limit" && /used 3 credits/.test(r.body.error) && await ann.me() === 5, r.body);
  r = await ann.buy();
  check("a payment adds to its own ledger", r.status === 200 && r.body.credits === 15, r.body);
  db.prepare("INSERT INTO ledger (user_id, at, kind, credits, ref) VALUES (2, '', 'spent', -9, 'spent')").run();
  const two = [await ben.talk(), await ben.talk()];
  const got = await Promise.all(two.map((id) => ben.say(id, "sleep 1")));
  check("the last credit is spent once", got.map((x) => x.status).sort().join() === "200,402" && await ben.me() === 0, got.map((x) => x.body));
  const runs = (await ccaas("GET", `/runs?application=${APP}`)).body.runs;
  check("CCaaS is told no user after the move", runs.filter((x) => x.callId).length >= 3 && runs.filter((x) => x.callId).every((x) => !x.userToken), runs);
  check("and its frozen balance stayed as it was", (await ccaas("GET", `/quotas?application=${APP}`)).body.quotas.find((q) => q.userToken !== token)?.balance === 9);

  section("A new demo");
  const fresh = await demo(join(dir, "new"), { CCAAS_KEY: key, CCAAS_TOPUP_KEY: "", CHAT_FREE_CREDITS: "2" });
  const cat = await fresh.user("cat");
  check("keeps the balances itself from the start, with a welcome gift", await cat.me() === 2);
  r = await cat.say(await cat.talk("web"), "hi");
  check("a web message costs 3: 402 with 2 credits", r.status === 402, r.body);
  r = await cat.say(await cat.talk(), "hi");
  check("a plain one goes through", r.status === 200 && r.body.credits === 1, r.body);
  db.close();
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  for (const s of servers) s.kill();
  await ccaas("DELETE", `/applications/${APP}`).catch(() => {});
  await ccaas("DELETE", `/records/${APP}`).catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAILED: ${f}`);
process.exit(failures.length ? 1 : 0);
