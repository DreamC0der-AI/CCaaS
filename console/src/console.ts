// The CCaaS console: the owner's page. It manages applications and finds exceptions: which
// application, which request type, which TaskId, how many tokens and dollars. What a task
// was for, for whom, and what was said in it is the application's business and not here.
// It uses the HTTP API only. This file is the frame: login, the menu, and which page an
// address leads to.
import { api, type Application, get, health as serverHealth, whenLoggedOut } from "./api.js";
import { forgetCalls, health, type Issue, issuesOf, recentCalls } from "./data.js";
import { appPage, taskPage } from "./pages/app.js";
import { costPage } from "./pages/cost.js";
import { homePage, newAppPage } from "./pages/home.js";
import { issuePage, issuesPage } from "./pages/issues.js";
import { requestPage } from "./pages/request.js";
import { sessionPage } from "./pages/sessions.js";
import { settingsPage } from "./pages/settings.js";
import { systemPage } from "./pages/system.js";
import { at, place } from "./router.js";
import { $, chip, h, icon, link, notice } from "./ui.js";

// Elements written in index.html name their icon in data-icon.
for (const n of document.querySelectorAll<HTMLElement>("[data-icon]")) {
  n.prepend(icon(n.dataset.icon!));
  if (!n.textContent && n.title) n.setAttribute("aria-label", n.title);
}

// ---------- login (the owner's) ----------

function showLogin(): void {
  $("app").hidden = true;
  $("login").hidden = false;
  $<HTMLInputElement>("login-token").focus();
  // Email-link login is offered when the server has it switched on.
  void serverHealth().then((s) => {
    $("login-email-box").hidden = !s.emailLogin;
    if (s.emailLogin) $<HTMLInputElement>("login-email").focus();
  }).catch(() => {});
}
whenLoggedOut(showLogin);

$("login-email-send").addEventListener("click", async () => {
  const email = $<HTMLInputElement>("login-email").value.trim();
  if (!email) return;
  const note = $("login-email-note");
  await api("POST", "/login/email", { email }).catch(() => {});
  note.textContent = "如果这是管理员的邮箱，登录链接已经发出，只能用一次，15 分钟内有效。";
  note.hidden = false;
});

/** Opened from a login link (…/#login=CODE): trade the code for a login. */
async function redeemLoginLink(): Promise<void> {
  const code = /^#login=(.+)$/.exec(location.hash)?.[1];
  if (!code) return;
  history.replaceState(null, "", location.pathname);
  try { await api("POST", "/login/code", { code }); }
  catch (err) {
    $("login-error").textContent = (err as Error).message;
    $("login-error").hidden = false;
  }
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>("login-token");
  const error = $("login-error");
  error.hidden = true;
  try {
    await api("POST", "/login", { token: input.value.trim() });
    input.value = "";
    await start();
  } catch (err) {
    error.textContent = (err as Error).message;
    error.hidden = false;
  }
});

// ---------- the menu ----------

let claude: { installed?: boolean; loggedIn?: boolean } = {};
let version = "";
/** Test mode (CCAAS_TEST_MODE=1): applications may run on a subscription login. Marked in the menu. */
let testMode = false;

/** The menu is the same on every page. `on`: the entry of this page, an application's as "app:<name>". */
function menu(apps: Application[], issues: Issue[], on: string): void {
  const item = (key: string, to: string, ...content: (Node | string | null)[]) => {
    const a = link(to, h("span", null, ...content), `nav${key === on ? " on" : ""}`);
    if (key === on) a.setAttribute("aria-current", "page");
    return a;
  };
  const open = issues.filter((i) => i.open).length;
  const nav = $("side-nav");
  const seen = nav.scrollLeft;
  nav.replaceChildren(
    item("home", at.home(), "总览"),
    item("issues", at.issues(), "异常", open ? h("i", null, String(open)) : null),
    h("div", "side-label", "应用"),
    ...apps.map((a) => { const state = health(a, issues); const dot = h("span", `dot ${state.dot}`); dot.title = state.text; return item(`app:${a.name}`, at.app(a.name), dot, h("span", "name", a.title || a.name)); }),
    item("new", at.newApp(), "登记新应用"),
    h("div", "side-label", "服务"),
    item("cost", at.cost(), "成本和模型价格"),
    item("system", at.system(), "系统"),
  );
  // On a phone the menu is a line that scrolls: it stays where it was, with this page's entry in sight.
  nav.scrollLeft = seen;
  const here = nav.querySelector<HTMLElement>(".on");
  if (here && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = here.offsetLeft - nav.offsetLeft - 60;
  const ok = claude.installed !== false && claude.loggedIn !== false;
  $("side-status").replaceChildren(testMode ? chip("测试模式", "warn") : "", h("div", null, h("span", `dot ${ok ? "ok" : "bad"}`), ok ? "Claude 已登录" : claude.installed === false ? "没有安装 Claude" : "Claude 没有登录"), version ? h("div", null, `版本 ${version}`) : "");
}

// ---------- which page an address leads to ----------

let seq = 0;
const nowhere = async () => [notice("bad", "没有这个页面。"), link(at.home(), "回到总览")];

function route(): { on: string; page: () => Promise<Node[]> } {
  const { path, query } = place();
  const [first, name, what, item] = path;
  if (!first) return { on: "home", page: () => homePage(query) };
  if (first === "issues") return { on: "issues", page: () => (name ? issuePage(name) : issuesPage()) };
  if (first === "cost") return { on: "cost", page: () => costPage(query) };
  if (first === "new") return { on: "new", page: newAppPage };
  if (first === "system") return { on: "system", page: () => (name === "sessions" && what ? sessionPage(what) : systemPage()) };
  if (first === "apps" && name) {
    const page = !what ? () => appPage(name, query)
      : what === "tasks" && item ? () => taskPage(name, item)
        : what === "settings" ? () => settingsPage(name)
          : what === "requests" && item ? () => requestPage(name, item)
            : what === "new-request" ? () => requestPage(name, undefined) : nowhere;
    return { on: `app:${name}`, page };
  }
  return { on: "", page: nowhere };
}

let shownAt = "";
async function show(): Promise<void> {
  if (location.hash.startsWith("#login=")) return void start();
  if (!location.hash) history.replaceState(null, "", `#${at.home()}`);
  const mine = ++seq;
  const { on, page } = route();
  const body = $("body");
  if (!body.childElementCount) body.replaceChildren(h("p", "sub", "正在读取…"));
  body.classList.add("loading");
  let parts: Node[];
  try { parts = await page(); } catch (err) { parts = [notice("bad", (err as Error).message), link(at.home(), "回到总览")]; }
  const [apps, calls] = await Promise.all([get.applications().then((r) => r.applications).catch(() => [] as Application[]), recentCalls().catch(() => ({ runs: [], total: 0, refused: [], refusedLately: [] }))]);
  // A slower answer for a page the owner has left is dropped.
  if (mine !== seq) return;
  menu(apps, issuesOf(apps, calls), on);
  body.replaceChildren(...parts);
  body.classList.remove("loading");
  // Another page starts at its top; the same page with another filter stays where it was.
  const path = place().path.join("/");
  if (path !== shownAt) { scrollTo(0, 0); shownAt = path; }
  // Which drawing of the page this is: a test waits for the next one.
  body.dataset.drawn = String(mine);
  document.title = `${body.querySelector("h1")?.textContent ?? "控制台"} · CCaaS`;
}

window.addEventListener("hashchange", () => { if (!$("app").hidden || location.hash.startsWith("#login=")) void show(); });
$("refresh").addEventListener("click", () => { forgetCalls(); void show(); });
$("logout").addEventListener("click", async () => { await api("POST", "/logout", {}); showLogin(); });

// ---------- theme ----------

const THEMES = ["auto", "light", "dark"] as const;
function applyTheme(): void {
  const theme = localStorage.getItem("ccaas.theme") ?? "auto";
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  $("theme").title = `外观：${theme === "auto" ? "跟随系统" : theme === "light" ? "浅色" : "深色"}`;
  $("theme").setAttribute("aria-label", $("theme").title);
}
$("theme").addEventListener("click", () => {
  const now = localStorage.getItem("ccaas.theme") ?? "auto";
  localStorage.setItem("ccaas.theme", THEMES[(THEMES.indexOf(now as (typeof THEMES)[number]) + 1) % THEMES.length]!);
  applyTheme();
});
window.addEventListener("storage", (e) => { if (e.key === "ccaas.theme") applyTheme(); });
applyTheme();

// ---------- start ----------

async function start(): Promise<void> {
  await redeemLoginLink();
  let status: any;
  try { status = await get.status(); } catch { return; } // not logged in: the login screen is up
  claude = status.claude ?? {};
  version = status.version ?? "";
  testMode = status.testMode === true;
  $("login").hidden = true;
  $("app").hidden = false;
  await show();
}
void start();
