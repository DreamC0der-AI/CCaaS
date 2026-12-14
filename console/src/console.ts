// The CCaaS console: the owner's page. At the CCaaS level it shows what the service used
// in tokens and what that costs, the applications as the way in, and the system. Every
// working view (requests, users, credit, runs, settings) is inside one application.
// It uses the HTTP API only. This file is the frame: login, the sidebar, and which page
// an address leads to.
import { sessionPage, sessionsPage } from "./pages/sessions.js";
import { api, type Application, get, health, whenLoggedOut } from "./api.js";
import { at, place } from "./router.js";
import { $, chip, h, icon, link } from "./ui.js";
import { appPage } from "./pages/app.js";
import { homePage, newAppPage } from "./pages/home.js";
import { requestPage } from "./pages/request.js";
import { runsPage } from "./pages/runs.js";
import { settingsPage } from "./pages/settings.js";
import { systemPage } from "./pages/system.js";
import { ledgerPage, userPage, usersPage } from "./pages/users.js";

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
  void health().then((s) => {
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
  note.textContent = "If this is the owner's address, a login link is on its way. It works once and expires in 15 minutes.";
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

// ---------- the sidebar ----------

let claude: { installed?: boolean; loggedIn?: boolean } = {};
let version = "";
/** Test mode (CCAAS_TEST_MODE=1): applications may run on a subscription login. Marked in the sidebar. */
let testMode = false;

function sidebar(apps: Application[], inApp: Application | undefined, tab: string): void {
  const item = (to: string, text: Node | string, on: boolean, cls = "") => { const a = link(to, text, `nav${on ? " on" : ""}${cls ? ` ${cls}` : ""}`); if (on) a.setAttribute("aria-current", "page"); return a; };
  const dot = (on: boolean) => { const d = h("span", `dot${on ? " on" : ""}`); d.title = on ? "On" : "Off"; return d; };
  const nav = $("side-nav");
  if (inApp) {
    // Inside an application the sidebar is that application's, and leads back to CCaaS.
    nav.setAttribute("aria-label", `Application ${inApp.name}`);
    nav.replaceChildren(
      item(at.home(), h("span", "navline", icon("back"), "CCaaS"), false, "quiet"),
      h("div", "side-app",
        h("div", "side-app-name", dot(inApp.enabled), h("span", "side-app-text", inApp.name)),
        inApp.title ? Object.assign(h("div", "side-app-line", inApp.title), { title: inApp.title }) : null,
        h("div", "side-app-line", `counts in $${inApp.name}`)),
      item(at.app(inApp.name), "Overview", tab === "overview"),
      item(at.users(inApp.name), "Users", tab === "users"),
      item(at.runs(inApp.name), "Runs", tab === "runs"),
      item(at.sessions(inApp.name), "Sessions", tab === "sessions"),
      item(at.settings(inApp.name), "Settings", tab === "settings"),
    );
  } else {
    nav.setAttribute("aria-label", "CCaaS");
    nav.replaceChildren(
      item(at.home(), "Tokens and price", tab === "home"),
      item(at.system(), "System", tab === "system"),
      h("div", "side-label", "Applications"),
      ...apps.map((a) => item(at.app(a.name), h("span", "navline", dot(a.enabled), a.name), false)),
      item(at.newApp(), h("span", "navline", icon("plus"), "New application"), tab === "new", "quiet"),
    );
  }
  const ok = claude.installed !== false && claude.loggedIn !== false;
  $("side-status").replaceChildren(
    testMode ? h("div", "testmode", chip("Test mode", "warn"), h("span", "hint", "applications run on the subscription login")) : "",
    h("span", `dot${ok ? " on" : " bad"}`), ok ? "Claude Code logged in" : claude.installed === false ? "Claude Code is not installed" : "Claude Code is not logged in",
    version ? h("div", "hint", `CCaaS ${version}`) : "");
}

// ---------- which page an address leads to ----------

let seq = 0;

async function show(): Promise<void> {
  if (location.hash.startsWith("#login=")) return void start();
  // An address from before pages had their own: the old tabs.
  if (/^(#(apps|credit|models)?)?$/.test(location.hash)) history.replaceState(null, "", `#${at.home()}`);
  const mine = ++seq;
  const { path, query } = place();
  const body = $("body");
  let tab = "home";
  let appName: string | undefined;
  let page: () => Promise<Node[]>;
  if (path[0] === "apps" && path[1]) {
    appName = path[1];
    const [, name, what, item] = path as [string, string, string | undefined, string | undefined];
    if (!what) { tab = "overview"; page = () => appPage(name, query); }
    else if (what === "requests" && item) { tab = "overview"; page = () => requestPage(name, item, query); }
    else if (what === "new-request") { tab = "overview"; page = () => requestPage(name, undefined, query); }
    else if (what === "users" && item) { tab = "users"; page = () => userPage(name, item, query); }
    else if (what === "users") { tab = "users"; page = () => usersPage(name, query); }
    else if (what === "ledger") { tab = "users"; page = () => ledgerPage(name, query); }
    else if (what === "runs") { tab = "runs"; page = () => runsPage(name, query); }
    else if (what === "sessions" && item) { tab = "sessions"; page = () => sessionPage(name, item); }
    else if (what === "sessions") { tab = "sessions"; page = () => sessionsPage(name, query); }
    else if (what === "settings") { tab = "settings"; page = () => settingsPage(name); }
    else page = async () => [h("div", "notice bad", "There is no such page.")];
  } else if (path[0] === "system" && path[1] === "sessions" && path[2]) { tab = "system"; const id = path[2]; page = () => sessionPage(undefined, id); }
  else if (path[0] === "system") { tab = "system"; page = systemPage; }
  else if (path[0] === "new") { tab = "new"; page = newAppPage; }
  else if (!path.length) page = () => homePage(query);
  else page = async () => [h("div", "notice bad", "There is no such page.")];

  if (!body.childElementCount) body.replaceChildren(h("div", "hint", "Loading…"));
  body.classList.add("loading");
  try {
    const [{ applications }, parts] = await Promise.all([get.applications(), page()]);
    // A slower answer for a page the owner has left is dropped.
    if (mine !== seq) return;
    sidebar(applications, appName ? applications.find((a) => a.name === appName) : undefined, tab);
    body.replaceChildren(...parts);
    // Which drawing of the page this is: a test waits for the next one.
    body.dataset.drawn = String(mine);
    document.title = appName ? `${appName} · CCaaS console` : "CCaaS console";
  } catch (err) {
    if (mine !== seq) return;
    const { applications } = await get.applications().catch(() => ({ applications: [] as Application[] }));
    sidebar(applications, undefined, "");
    body.replaceChildren(h("div", "notice bad", (err as Error).message), link(at.home(), "Back to CCaaS"));
    body.dataset.drawn = String(mine);
  } finally { if (mine === seq) body.classList.remove("loading"); }
}

window.addEventListener("hashchange", () => { if (!$("app").hidden || location.hash.startsWith("#login=")) void show(); });
$("refresh").addEventListener("click", () => void show());
$("logout").addEventListener("click", async () => { await api("POST", "/logout", {}); showLogin(); });

// ---------- theme ----------

const THEMES = ["auto", "light", "dark"] as const;
function applyTheme(): void {
  const theme = localStorage.getItem("ccaas.theme") ?? "auto";
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  $("theme").title = `Theme: ${theme === "auto" ? "follow the system" : theme}`;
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
