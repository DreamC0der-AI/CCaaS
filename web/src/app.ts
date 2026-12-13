// CCaaS web client. Talks only to the public HTTP API (see docs/API.md).
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdownLang from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { marked } from "marked";

const LANGS: Record<string, any> = {
  bash, c, cpp, css, diff, dockerfile, go, ini, java, javascript, json, markdown: markdownLang,
  python, rust, sql, typescript, xml, yaml,
};
for (const [name, lang] of Object.entries(LANGS)) hljs.registerLanguage(name, lang);
const LANG_ALIAS: Record<string, string> = {
  sh: "bash", shell: "bash", zsh: "bash", console: "bash", js: "javascript", jsx: "javascript", mjs: "javascript",
  ts: "typescript", tsx: "typescript", py: "python", rs: "rust", yml: "yaml", html: "xml", svg: "xml",
  toml: "ini", md: "markdown", h: "c", hpp: "cpp", cc: "cpp", golang: "go",
};
const langOf = (name: string | undefined): string | undefined => {
  const n = (name ?? "").toLowerCase();
  const l = LANG_ALIAS[n] ?? n;
  return LANGS[l] ? l : undefined;
};
const langOfPath = (path: string) =>
  /(^|\/)Dockerfile[^/]*$/.test(path) ? "dockerfile" : langOf(path.split(".").pop());

interface Session {
  id: string; title: string; cwd: string; model?: string; permissionMode: string;
  systemPrompt?: string; disabledConnectors?: string[];
  status: "idle" | "running"; waiting?: boolean; updatedAt: string; lastSeq: number; turns: number; totalCostUsd: number;
}
interface Ev { seq: number; ts: string; type: string; [k: string]: any }
interface FileEntry { path: string; size: number; mtime: string }
interface Pending { name: string; size: number; path?: string; failed?: boolean; el: HTMLElement; xhr?: XMLHttpRequest }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// Icons: outlines drawn on a 24 by 24 grid (the lucide set), one path each.
const ICONS: Record<string, string> = {
  plus: "M5 12h14M12 5v14",
  arrowUp: "M12 19V5M5 12l7-7 7 7",
  arrowDown: "M12 5v14M19 12l-7 7-7-7",
  pencil: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497zM15 5l4 4",
  copy: "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2zM4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
  check: "M20 6 9 17l-5-5",
  refresh: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5",
  sliders: "M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4",
  braces: "M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1",
  x: "M18 6 6 18M6 6l12 12",
  external: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  download: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3",
  columns: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM12 3v18",
  menu: "M4 6h16M4 12h16M4 18h16",
  chevronRight: "m9 18 6-6-6-6",
  chevronLeft: "m15 18-6-6 6-6",
  file: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7zM14 2v4a2 2 0 0 0 2 2h4",
  panel: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM15 3v18",
  shield: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
  sparkle: "M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4",
  trash: "M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2",
  image: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM9 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM21 15l-3.09-3.09a2 2 0 0 0-2.82 0L6 21",
  page: "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM2 9h20M6 6.5h.01M9.5 6.5h.01",
  code: "m16 18 6-6-6-6M8 6l-6 6 6 6",
  grid: "M4 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM15 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM15 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1zM4 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1z",
  user: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41",
  key: "M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4zM16.5 7.5h.01",
  barChart: "M3 3v16a2 2 0 0 0 2 2h16M18 17V9M13 17V5M8 17v-3",
  logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  chevronsUpDown: "m7 15 5 5 5-5M7 9l5-5 5 5",
  table: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM3 9h18M3 15h18M9 3v18",
};
function icon(name: string, cls = "ic"): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", ICONS[name] ?? "");
  svg.append(path);
  return svg;
}
function iconButton(name: string, title: string, cls = "iconbtn"): HTMLButtonElement {
  const b = el("button", cls);
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.append(icon(name));
  return b;
}
// Buttons written in index.html name their icon in data-icon.
for (const n of document.querySelectorAll<HTMLElement>("[data-icon]")) {
  n.prepend(icon(n.dataset.icon!));
  if (!n.textContent && n.title) n.setAttribute("aria-label", n.title);
}

let sessions: Session[] = [];
let current: Session | undefined;
let stream: EventSource | undefined;
let draft: HTMLElement | undefined;
let replaying = false;
let pending: Pending[] = [];
let files: FileEntry[] = [];
/** The file shown in the viewer beside the chat, if any. */
let viewing: { path: string; source: boolean } | undefined;
let runningSince = 0;
const tools = new Map<string, HTMLDetailsElement>();

// ---------- small helpers ----------

const IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i;
const HTML = /\.html?$/i;
const fmtSize = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;
const pretty = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
const fileUrl = (path: string, mode?: "download" | "render") =>
  `${API}/sessions/${current!.id}/files/${path.split("/").map(encodeURIComponent).join("/")}${mode ? `?${mode}=1` : ""}`;

/**
 * A frame showing an .html file from the working folder. The server sends it with a
 * `Content-Security-Policy: sandbox` header, which puts the page in an origin of its own:
 * its scripts run, but cannot read this site's cookies or call its API.
 */
function htmlFrame(path: string): HTMLIFrameElement {
  const frame = el("iframe", "html-frame");
  frame.loading = "lazy";
  frame.src = `${fileUrl(path, "render")}&t=${Date.now()}`;
  frame.title = path;
  return frame;
}
/** A path inside the session's working folder, relative to it; otherwise undefined. */
const relPath = (p: unknown): string | undefined => {
  if (typeof p !== "string" || !current) return undefined;
  if (p.startsWith(current.cwd + "/")) return p.slice(current.cwd.length + 1);
  return p.startsWith("/") ? undefined : p.replace(/^\.\//, "");
};

let toastTimer = 0;
function toast(text: string): void {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), 2600);
}

async function copy(text: string, btn?: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    const old = btn?.querySelector("svg");
    if (btn && old) {
      const done = icon("check");
      old.replaceWith(done);
      setTimeout(() => done.replaceWith(old), 1200);
    }
  } catch { toast("Could not copy"); }
}

function highlighted(code: string, lang: string | undefined): HTMLElement {
  const node = el("code");
  if (lang && code.length < 200_000) {
    try {
      node.innerHTML = DOMPurify.sanitize(hljs.highlight(code, { language: lang, ignoreIllegals: true }).value);
      return node;
    } catch { /* fall through to plain text */ }
  }
  node.textContent = code;
  return node;
}

function codeBlock(code: string, lang?: string, label?: string): HTMLElement {
  const wrap = el("div", "codeblock");
  const pre = el("pre");
  pre.append(highlighted(code, lang));
  const btn = iconButton("copy", "Copy", "iconbtn small copy");
  btn.addEventListener("click", () => void copy(code, btn));
  if (label ?? lang) wrap.append(el("span", "lang", label ?? lang));
  wrap.append(pre, btn);
  return wrap;
}

// ---------- API ----------

/** Where the API lives. The version is part of the path. */
const API = "/api/v1";

class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/login") showLogin();
  if (!res.ok) throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`);
  return data as T;
}

// ---------- login ----------

function showLogin(): void {
  stream?.close();
  $("app").hidden = true;
  $("login").hidden = false;
  $<HTMLInputElement>("login-token").focus();
  // Email-link login is offered when the server has it switched on.
  void fetch(`${API}/health`).then((r) => r.json()).then((h) => {
    $("login-email-box").hidden = !h.emailLogin;
    if (h.emailLogin) $<HTMLInputElement>("login-email").focus();
  }).catch(() => {});
}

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

$("logout").addEventListener("click", async () => {
  await api("POST", "/logout", {});
  showLogin();
});

// ---------- status ----------

/** Whether Claude Code runs as a user of its own, shut out of the server's files (GET /status). */
let separateUser = false;
/** Where the Claude credential is: "shielded" (no turn can read it), "direct" (the owner's sessions hold the login), "none". */
let credentialMode = "none";

async function refreshStatus(): Promise<void> {
  try {
    const s = await api("GET", "/status");
    const c = s.claude;
    models = s.models ?? [];
    connectors = s.connectors ?? [];
    workspaceRoot = s.workspaceRoot ?? workspaceRoot;
    separateUser = s.isolation?.separateUser === true;
    credentialMode = s.isolation?.credential ?? "none";
    defaults = s.defaults;
    renderPickers();
    const status = $("claude-status");
    const banner = $("banner");
    if (c.loggedIn) {
      status.className = "menu-head status ok";
      status.textContent = `Claude Code ${String(c.version ?? "").split(" ")[0]} · logged in`;
      $("account-sub").textContent = "Claude Code logged in";
      banner.hidden = true;
    } else {
      status.className = "menu-head status bad";
      status.textContent = c.installed ? "Claude Code is not logged in" : "Claude Code not found";
      $("account-sub").textContent = status.textContent;
      banner.innerHTML = c.installed
        ? "Claude Code in the container is not logged in yet. On the machine that runs it, run <code>./ccaas login</code> and follow the link, or set <code>ANTHROPIC_API_KEY</code> in <code>.env</code> and restart."
        : "The <code>claude</code> command is missing in the container.";
      banner.hidden = false;
    }
  } catch { /* handled by api() */ }
}

// ---------- session list ----------

function groupOf(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.floor((today.getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000);
  return days <= 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? "Previous 7 days" : "Older";
}

function renderList(): void {
  const list = $("session-list");
  const filter = $<HTMLInputElement>("session-search").value.trim().toLowerCase();
  list.replaceChildren();
  let group = "";
  for (const s of sessions) {
    if (filter && !s.title.toLowerCase().includes(filter)) continue;
    const g = groupOf(s.updatedAt);
    if (g !== group) list.append(el("div", "group", (group = g)));
    const marked = boardOn ? boardIds.includes(s.id) : s.id === current?.id;
    const item = el("div", `session-item${marked ? " active" : ""}`);
    const acts = el("span", "acts");
    const rename = iconButton("pencil", "Rename", "iconbtn small");
    rename.addEventListener("click", (e) => { e.stopPropagation(); void renameSession(s); });
    const del = iconButton("trash", "Delete", "iconbtn small");
    del.addEventListener("click", (e) => { e.stopPropagation(); void deleteSession(s); });
    acts.append(rename, del);
    item.append(el("span", `dot${s.status === "running" ? (s.waiting ? " waiting" : " running") : ""}`), el("span", "name", s.title), acts);
    item.title = s.title;
    item.addEventListener("click", () => (boardOn ? toggleBoardSession(s.id) : void openSession(s.id)));
    list.append(item);
  }
  if (!list.children.length) list.append(el("div", "group", filter ? "No matches" : "No sessions yet"));
}

async function refreshList(): Promise<void> {
  // The list comes in pages; the page shows all of it.
  const all: Session[] = [];
  let cursor: string | null = null;
  do {
    const page: { sessions: Session[]; nextCursor: string | null } =
      await api("GET", `/sessions?limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    all.push(...page.sessions);
    cursor = page.nextCursor;
  } while (cursor);
  sessions = all;
  if (current) current = sessions.find((s) => s.id === current!.id) ?? current;
  renderList();
  if (boardOn) renderBoard();
}

async function renameSession(s: Session): Promise<void> {
  const title = prompt("Session title", s.title);
  if (!title?.trim()) return;
  await api("PATCH", `/sessions/${s.id}`, { title });
  await refreshList();
  renderHeader();
}

async function deleteSession(s: Session): Promise<void> {
  if (!confirm(`Delete "${s.title}" and its working folder?`)) return;
  if (s.id === current?.id) {
    stream?.close();
    current = undefined;
    history.replaceState(null, "", "#");
    showWelcome();
    showSide(undefined);
  }
  await api("DELETE", `/sessions/${s.id}`);
  await refreshList();
  renderHeader();
}

function renderHeader(): void {
  $("session-title").textContent = current?.title ?? "New session";
  $<HTMLButtonElement>("menu-settings").disabled = !current;
  messages.classList.toggle("busy", current?.status === "running");
  $("session-info").textContent = current?.totalCostUsd ? `$${current.totalCostUsd.toFixed(2)}` : "";
  renderPickers();
  const running = current?.status === "running";
  if (running && !runningSince) runningSince = Date.now();
  if (!running) runningSince = 0;
  $("stop").hidden = !running;
  $("send").hidden = running;
  $("working").hidden = !running;
  updateWorking();
  updateSend();
  document.title = current ? `${current.title} · CCaaS` : "CCaaS";
}

let workingNote = "";
function updateWorking(): void {
  if (!runningSince) return;
  const sec = Math.floor((Date.now() - runningSince) / 1000);
  $("working").classList.toggle("waiting", Boolean(current?.waiting));
  $("working-text").textContent = `${current?.waiting ? "Waiting for your approval" : workingNote || "Working"}… ${sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`}`;
}
setInterval(updateWorking, 1000);

// ---------- rendering events ----------

const messages = $("messages");
const nearBottom = () => messages.scrollHeight - messages.scrollTop - messages.clientHeight < 140;
const toBottom = () => { messages.scrollTop = messages.scrollHeight; };
const updateToBottom = () => { $("to-bottom").hidden = nearBottom(); };
messages.addEventListener("scroll", updateToBottom);
$("to-bottom").addEventListener("click", toBottom);

function add(node: HTMLElement): void {
  const stick = nearBottom();
  messages.querySelector(".welcome")?.remove();
  $("main").classList.remove("empty");
  // Keep the streaming draft last.
  if (draft && draft.parentElement === messages && node !== draft) messages.insertBefore(node, draft);
  else messages.append(node);
  if (stick && !replaying) toBottom();
  else updateToBottom();
}

const SUGGESTIONS = [
  "Write a Python script that prints the first 20 primes, then run it",
  "What tools and software are available in this sandbox?",
  "Summarise the files I attached",
];
for (const s of SUGGESTIONS) {
  const b = el("button", undefined, s);
  b.type = "button";
  b.addEventListener("click", () => { promptBox.value = s; autosize(); promptBox.focus(); });
  $("suggest").append(b);
}

/** A session with nothing in it: a heading, with the message box in the middle of the page. */
function showWelcome(): void {
  const w = el("div", "welcome");
  const mark = el("span", "mark");
  mark.append(icon("sparkle"));
  w.append(mark, el("h1", undefined, "What should Claude Code do?"));
  messages.replaceChildren(w);
  $("main").classList.add("empty");
}

/** A row of small icon buttons under a message, shown while the pointer is over it. */
function actionBar(...buttons: HTMLElement[]): HTMLElement {
  const bar = el("div", "msg-actions");
  bar.append(...buttons);
  return bar;
}

/** Text from Claude. `actions` adds the copy button that chat messages have. */
function markdown(text: string, actions = false): HTMLElement {
  const div = el("div", "msg assistant");
  div.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: false }) as string);
  for (const a of div.querySelectorAll("a")) {
    const rel = localRef(a.getAttribute("href"));
    if (rel) {
      a.removeAttribute("href");
      a.classList.add("path-link");
      a.addEventListener("click", () => void openPreview(rel));
    } else { a.target = "_blank"; a.rel = "noopener noreferrer"; }
  }
  for (const img of div.querySelectorAll("img")) {
    const rel = localRef(img.getAttribute("src"));
    if (rel) {
      img.src = fileUrl(rel);
      img.classList.add("thumb");
      img.addEventListener("click", () => void openPreview(rel));
    }
  }
  for (const pre of [...div.querySelectorAll("pre")]) {
    const code = pre.querySelector("code");
    const name = /language-([\w+-]+)/.exec(code?.className ?? "")?.[1];
    pre.replaceWith(codeBlock((code ?? pre).textContent?.replace(/\n$/, "") ?? "", langOf(name), name));
  }
  if (actions) {
    const btn = iconButton("copy", "Copy", "iconbtn small");
    btn.addEventListener("click", () => void copy(text, btn));
    div.append(actionBar(btn));
  }
  return div;
}

/** A link or image target that points into the working folder, as a relative path. */
function localRef(ref: string | null): string | undefined {
  if (!ref || !current || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return undefined;
  let path: string;
  try { path = decodeURIComponent(ref.split(/[?#]/)[0]!); } catch { return undefined; }
  const rel = relPath(path);
  return rel && !rel.split("/").includes("..") ? rel : undefined;
}

// --- artifacts ---
// What Claude made in a session: pages, pictures, documents, data. They show as cards in
// the chat and in the Artifacts list beside it, and open in the viewer. Files you attached
// and Claude Code's own dot-folders are not artifacts; "All files" lists everything.

interface Made { path: string; size: number }
/** The session's artifacts by path, oldest first. */
const produced = new Map<string, Made>();
const isArtifact = (f: Made) => !f.path.startsWith("uploads/") && !f.path.split("/").some((part) => part.startsWith("."));

function kindOf(path: string): { label: string; icon: string } {
  if (HTML.test(path)) return { label: "Page", icon: "page" };
  if (IMAGE.test(path)) return { label: "Image", icon: "image" };
  if (/\.(md|markdown|txt|pdf|docx?|rtf)$/i.test(path)) return { label: "Document", icon: "file" };
  if (/\.(csv|tsv|json|jsonl|xlsx?|ya?ml|xml|sqlite|db)$/i.test(path)) return { label: "Data", icon: "table" };
  if (langOfPath(path)) return { label: "Code", icon: "code" };
  return { label: "File", icon: "file" };
}

/** A card for one artifact. A click opens it beside the chat. */
function artifactCard(f: Made): HTMLElement {
  const card = el("button", "artifact");
  card.type = "button";
  card.title = f.path;
  const kind = kindOf(f.path);
  const box = el("span", "artifact-icon");
  box.append(icon(kind.icon));
  const text = el("span", "artifact-text");
  const i = f.path.lastIndexOf("/");
  text.append(el("span", "artifact-name", f.path.slice(i + 1)),
    el("span", "artifact-kind", `${kind.label} · ${fmtSize(f.size)}${i > 0 ? ` · ${f.path.slice(0, i)}` : ""}`));
  card.append(box, text);
  card.addEventListener("click", () => void openPreview(f.path));
  return card;
}

/** What a turn made: pictures inline, everything else as artifact cards. */
function outputFiles(list: Made[]): HTMLElement {
  const box = el("div", "outputs");
  const cards = el("div", "artifacts");
  const rest = list.filter((f) => !IMAGE.test(f.path));
  for (const f of list) {
    if (!IMAGE.test(f.path)) continue;
    const img = el("img", "thumb");
    img.src = `${fileUrl(f.path)}?t=${Date.now()}`;
    img.alt = img.title = f.path;
    img.loading = "lazy";
    img.addEventListener("click", () => void openPreview(f.path));
    img.addEventListener("error", () => img.remove());
    box.append(img);
  }
  const SHOWN = 6;
  for (const f of rest.slice(0, SHOWN)) cards.append(artifactCard(f));
  if (rest.length > SHOWN) {
    const more = el("button", "artifact more", `and ${rest.length - SHOWN} more`);
    more.type = "button";
    more.addEventListener("click", () => { sideTab = "artifacts"; setFilesOpen(true); });
    cards.append(more);
  }
  if (cards.children.length) box.append(cards);
  return box;
}

function attachmentChip(a: { path: string; size?: number }): HTMLElement {
  const chip = el("span", "chip");
  chip.append(icon("file"), el("span", "chip-name", a.path.split("/").pop()));
  if (a.size !== undefined) chip.append(el("span", "chip-size", fmtSize(a.size)));
  chip.title = a.path;
  chip.addEventListener("click", () => void openPreview(a.path));
  return chip;
}

/** Your message: a bubble on the right, with Edit (on the last one) and Copy under it. */
function userMessage(ev: Ev): HTMLElement {
  const wrap = el("div", "turn-user");
  const div = el("div", "msg user");
  if (ev.text) div.append(el("div", "text", ev.text));
  const atts: { path: string; size?: number }[] = ev.attachments ?? [];
  if (atts.length) {
    const chips = el("div", "chips");
    for (const a of atts) {
      if (IMAGE.test(a.path)) {
        const img = el("img", "thumb");
        img.src = fileUrl(a.path);
        img.alt = img.title = a.path;
        img.addEventListener("click", () => void openPreview(a.path));
        img.addEventListener("error", () => img.replaceWith(attachmentChip(a)));
        div.append(img);
      } else chips.append(attachmentChip(a));
    }
    if (chips.children.length) div.append(chips);
  }
  const edit = iconButton("pencil", "Change this message and send it again", "iconbtn small edit-btn");
  edit.addEventListener("click", () => setEditing(true, ev.text));
  const cp = iconButton("copy", "Copy", "iconbtn small");
  cp.addEventListener("click", () => void copy(ev.text ?? "", cp));
  wrap.append(div, actionBar(edit, cp));
  return wrap;
}

/** What closes a turn: Retry (on the last one) and how long it took. */
function turnFoot(note: string): HTMLElement {
  const foot = el("div", "turn-foot");
  const retry = iconButton("refresh", "Send the message again for a new reply", "iconbtn small retry-btn");
  retry.addEventListener("click", async () => {
    if (!current) return;
    try { await api("POST", `/sessions/${current.id}/messages`, { retry: true }); }
    catch (err) { toast((err as Error).message); }
  });
  foot.append(retry, el("span", undefined, note));
  return foot;
}

// --- activity blocks ---
// Everything Claude does between two pieces of text (tool calls, thinking) is one block:
// a summary line ("4 actions · Read, Write ×2") that unfolds into one slim row per step,
// and each row unfolds into the step's input and output. A block is open while Claude is
// working in it and folds when Claude moves on, unless you opened or closed it yourself.

let group: HTMLElement | undefined;

function openGroup(): HTMLElement {
  if (group) return group;
  const box = el("div", `activity${replaying ? "" : " open"}`);
  const head = el("button", "activity-head");
  head.type = "button";
  head.append(icon("chevronRight", "ic chev"), el("span", "activity-label"), el("span", "activity-state"));
  head.addEventListener("click", () => {
    box.dataset.userSet = "1";
    box.classList.toggle("open");
  });
  box.append(head, el("div", "activity-body"));
  add(box);
  return (group = box);
}

function closeGroup(): void {
  if (group && !group.dataset.userSet && !group.classList.contains("asking")) group.classList.remove("open");
  group = undefined;
}

/** Rewrites a block's summary line from the rows it holds. */
function summarize(box: HTMLElement): void {
  const rows = [...box.querySelectorAll<HTMLElement>(":scope > .activity-body > .row")];
  const toolRows = rows.filter((r) => r.classList.contains("tool"));
  const counts = new Map<string, number>();
  for (const r of toolRows.length ? toolRows : rows) counts.set(r.dataset.name!, (counts.get(r.dataset.name!) ?? 0) + 1);
  const names = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(", ");
  box.querySelector(".activity-label")!.textContent = toolRows.length
    ? (toolRows.length === 1
      ? `${names} ${toolRows[0]!.querySelector(":scope > summary > .tool-brief")?.textContent ?? ""}`.trim()
      : `${toolRows.length} steps · ${names}`)
    : names;
  // Rows of a subagent are nested inside its row, so look at all of them for the state.
  const all = [...box.querySelectorAll<HTMLElement>(".row.tool")];
  const count = (cls: string) => all.filter((r) => r.classList.contains(cls)).length;
  const asking = count("asking") > 0;
  const busy = all.some((r) => !r.matches(".done, .failed, .stopped, .denied, .asking"));
  box.classList.toggle("asking", asking);
  box.classList.toggle("busy", busy && !asking);
  box.classList.toggle("has-failed", count("failed") > 0);
  box.querySelector(".activity-state")!.textContent = asking ? "needs your approval"
    : busy ? ""
    : count("failed") ? `${count("failed")} failed`
    : count("denied") ? `${count("denied")} denied`
    : count("stopped") ? "stopped"
    : "";
}

/** One step of a block. `parentId` is set for steps of a subagent: they go inside its row. */
function addRow(row: HTMLElement, parentId?: string | null): void {
  const stick = nearBottom();
  const parent = parentId ? tools.get(parentId) : undefined;
  if (parent) subItems(parent).append(row);
  else openGroup().querySelector(".activity-body")!.append(row);
  const box = row.closest<HTMLElement>(".activity");
  if (box) summarize(box);
  if (stick && !replaying) messages.scrollTop = messages.scrollHeight;
}

function subItems(parent: HTMLElement): HTMLElement {
  const body = parent.querySelector(":scope > .tool-body")!;
  let box = body.querySelector<HTMLElement>(":scope > .sub-items");
  if (!box) {
    box = el("div", "sub-items");
    body.append(el("div", "label", "Subagent"), box);
  }
  return box;
}

function makeRow(cls: string, name: string, brief: string, state = ""): HTMLDetailsElement {
  const d = el("details", `row ${cls}`);
  const summary = el("summary");
  summary.append(icon("chevronRight", "ic chev"), el("span", "tool-name", name), el("span", "tool-brief", brief), el("span", "tool-state", state));
  d.append(summary, el("div", "tool-body"));
  d.dataset.name = name;
  return d;
}

/** A step that is not a tool call: thinking, or the note that Claude Code started. */
function noteRow(name: string, brief: string, text: string): HTMLDetailsElement {
  const d = makeRow("note", name, brief.replace(/\s+/g, " ").slice(0, 200));
  d.querySelector(".tool-body")!.append(el("pre", undefined, text));
  return d;
}

const STATES = ["done", "failed", "stopped", "asking", "denied"];
function setState(card: HTMLElement, state: string, text: string): void {
  card.classList.remove(...STATES);
  if (state) card.classList.add(state);
  card.querySelector(":scope > summary > .tool-state")!.textContent = text;
  const box = card.closest<HTMLElement>(".activity");
  if (box) summarize(box);
}

// --- tool rows ---

function toolBrief(name: string, input: any): string {
  if (!input || typeof input !== "object") return "";
  if (input.file_path) return relPath(input.file_path) ?? input.file_path;
  const v = input.command ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ?? input.skill;
  if (typeof v === "string") return v.replace(/\s+/g, " ").slice(0, 200);
  if (name === "TodoWrite" && Array.isArray(input.todos)) {
    return `${input.todos.filter((t: any) => t.status === "completed").length}/${input.todos.length} done`;
  }
  return "";
}

function diffView(oldText: string, newText: string): HTMLElement {
  const d = el("div", "diff");
  for (const line of oldText.split("\n")) d.append(el("div", "del", `- ${line}`));
  for (const line of newText.split("\n")) d.append(el("div", "add", `+ ${line}`));
  return d;
}

function pathLine(path: string): HTMLElement {
  const rel = relPath(path);
  const line = el("div");
  if (rel) {
    const link = el("span", "path-link", rel);
    link.title = "Open beside the chat";
    link.addEventListener("click", () => void openPreview(rel));
    line.append(link);
  } else line.append(el("code", undefined, path));
  return line;
}

function toolInput(name: string, input: any): HTMLElement[] {
  const label = (t: string) => el("div", "label", t);
  if (name === "Bash" && typeof input?.command === "string") {
    const out = [label(input.description ? `Command · ${input.description}` : "Command"), codeBlock(input.command, "bash")];
    return out;
  }
  if ((name === "Edit" || name === "MultiEdit") && input?.file_path) {
    const edits = Array.isArray(input.edits) ? input.edits : [input];
    return [label("File"), pathLine(input.file_path), label("Change"),
      ...edits.map((e: any) => diffView(String(e.old_string ?? ""), String(e.new_string ?? "")))];
  }
  if (name === "Write" && input?.file_path) {
    return [label("File"), pathLine(input.file_path), label("Content"),
      codeBlock(String(input.content ?? ""), langOfPath(input.file_path))];
  }
  if (name === "Read" && input?.file_path) {
    const range = input.offset || input.limit ? ` (from line ${input.offset ?? 1}${input.limit ? `, ${input.limit} lines` : ""})` : "";
    const line = pathLine(input.file_path);
    line.append(range);
    return [label("File"), line];
  }
  if (name === "TodoWrite" && Array.isArray(input?.todos)) {
    const ul = el("ul", "todos");
    for (const t of input.todos) ul.append(el("li", String(t.status ?? ""), String(t.content ?? "")));
    return [ul];
  }
  return [label("Input"), el("pre", undefined, pretty(input))];
}

function toolCard(block: any): HTMLDetailsElement {
  const d = makeRow("tool", block.name, toolBrief(block.name, block.input));
  d.querySelector(".tool-body")!.append(...toolInput(block.name, block.input));
  tools.set(block.id, d);
  return d;
}

function toolResult(block: any): void {
  const card = tools.get(block.tool_use_id);
  const content = Array.isArray(block.content)
    ? block.content.map((c: any) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n")
    : pretty(block.content ?? "");
  if (!card) return addRow(noteRow("Tool result", block.tool_use_id, content));
  if (card.classList.contains("denied")) return; // the row already says so
  setState(card, block.is_error ? "failed" : "done", block.is_error ? "failed" : "");
  if (card.dataset.name === "TodoWrite" && !block.is_error) return;
  card.querySelector(":scope > .tool-body")!
    .append(el("div", "label", block.is_error ? "Error" : "Output"), el("pre", undefined, content || "(no output)"));
}

// --- approvals (sessions in "Ask first" mode) ---

/** requestId → the Allow / Deny bar that is waiting for an answer. */
const asks = new Map<string, HTMLElement>();

function permissionRequest(ev: Ev): void {
  let card = tools.get(ev.toolUseId);
  if (!card) {
    card = toolCard({ id: ev.toolUseId ?? ev.requestId, name: ev.toolName, input: ev.input });
    addRow(card);
  }
  const bar = el("div", "ask");
  const answer = async (behavior: "allow" | "deny", always = false) => {
    const buttons = [...bar.querySelectorAll("button")];
    for (const b of buttons) b.disabled = true;
    try {
      await api("POST", `/sessions/${current!.id}/permissions/${ev.requestId}`, { behavior, always });
    } catch (err) {
      toast((err as Error).message);
      for (const b of buttons) b.disabled = false;
    }
  };
  const head = el("div", "ask-head");
  const text = el("div");
  text.append(el("div", "ask-title", `Allow Claude to use ${ev.toolName}?`));
  const brief = toolBrief(ev.toolName, ev.input);
  if (brief) text.append(el("div", "ask-desc", brief));
  head.append(icon("shield"), text);
  const foot = el("div", "ask-foot");
  const deny = el("button", undefined, "Deny");
  deny.addEventListener("click", () => void answer("deny"));
  foot.append(deny);
  if (ev.alwaysRule) {
    text.append(el("div", "ask-rule", ev.alwaysRule));
    const always = el("button", undefined, "Always allow");
    always.title = `Allow, and do not ask again in this session for: ${ev.alwaysRule}`;
    always.addEventListener("click", () => void answer("allow", true));
    foot.append(always);
  }
  const allow = el("button", "primary", "Allow");
  allow.addEventListener("click", () => void answer("allow"));
  foot.append(allow);
  bar.append(head, foot);
  card.querySelector(":scope > .tool-body")!.prepend(bar);
  asks.set(ev.requestId, bar);
  setState(card, "asking", "needs approval");
  // Make the question visible: open the row, the rows around it, and the block.
  for (let d: Element | null | undefined = card; d; d = d.parentElement?.closest("details")) (d as HTMLDetailsElement).open = true;
  card.closest(".activity")?.classList.add("open");
  if (!replaying) card.scrollIntoView({ block: "nearest" });
}

function permissionResponse(ev: Ev): void {
  const bar = asks.get(ev.requestId);
  if (!bar) return;
  asks.delete(ev.requestId);
  const card = bar.closest<HTMLDetailsElement>(".row")!;
  const allowed = ev.behavior === "allow";
  bar.replaceWith(el("div", "ask-done",
    allowed ? (ev.always ? "You allowed this, and will not be asked again for this kind of call." : "You allowed this.")
      : ev.behavior === "deny" ? "You denied this." : "Claude Code withdrew this question."));
  card.open = false;
  if (allowed) setState(card, "", "");
  else setState(card, "denied", ev.behavior === "deny" ? "denied" : "stopped");
}

function clearDraft(): void {
  draft?.remove();
  draft = undefined;
}

function renderClaude(m: any): void {
  const parent: string | null = m.parent_tool_use_id ?? null;
  if (m.type === "system") {
    if (m.subtype === "init") {
      const servers = (m.mcp_servers ?? []).map((s: any) => `${s.name} (${s.status})`).join(", ");
      addRow(noteRow("Claude Code started", `${m.model ?? "default model"} · ${m.permissionMode ?? ""} · ${(m.tools ?? []).length} tools`,
        `cwd: ${m.cwd}\nsession: ${m.session_id}\nversion: ${m.claude_code_version ?? "?"}\nconnectors: ${servers || "none"}\ntools: ${(m.tools ?? []).join(", ")}`));
    }
    return;
  }
  if (m.type === "assistant") {
    if (!parent) clearDraft();
    for (const block of m.message?.content ?? []) {
      if (block.type === "text" && block.text?.trim()) {
        const text = markdown(block.text, !parent);
        const card = parent ? tools.get(parent) : undefined;
        if (card) subItems(card).append(text);
        else { closeGroup(); add(text); }
      } else if (block.type === "thinking") thinkingDone(block, parent);
      else if (block.type === "tool_use") {
        addRow(toolCard(block), parent);
        workingNote = `Running ${block.name}`;
      }
    }
    if (m.error) {
      closeGroup();
      add(el("div", "result error", `Claude Code reported: ${m.error}`));
    }
    return;
  }
  if (m.type === "user") {
    const content = m.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) if (block.type === "tool_result") toolResult(block);
      workingNote = "";
      scheduleFilesRefresh();
    }
    return;
  }
  if (m.type === "result") {
    clearDraft();
    closeGroup();
    turnNote = [
      typeof m.duration_ms === "number" ? `${(m.duration_ms / 1000).toFixed(1)}s` : "",
      typeof m.num_turns === "number" ? `${m.num_turns} step${m.num_turns === 1 ? "" : "s"}` : "",
      typeof m.total_cost_usd === "number" ? `$${m.total_cost_usd.toFixed(4)}` : "",
    ].filter(Boolean).join(" · ");
    if (m.is_error) add(el("div", "result error", `Failed (${m.subtype})${m.result ? `: ${m.result}` : ""}`));
  }
}

/** Time, steps and cost of the turn being shown, from Claude Code's result message. */
let turnNote = "";

/** True for events that are shown inside the current activity block, not after it. */
function insideGroup(ev: Ev): boolean {
  if (ev.type === "permission_request" || ev.type === "permission_response") return true;
  if (ev.type !== "claude" || ev.message?.type === "result") return false;
  if (ev.message?.type !== "assistant" || ev.message.parent_tool_use_id) return true;
  return !(ev.message.message?.content ?? []).some((b: any) => b.type === "text" && b.text?.trim());
}

function renderEvent(ev: Ev): void {
  // The raw line goes where the event is shown, so "Raw" reads in order.
  if (ev.type === "rewind") rewind(ev.promptSeq);
  const raw = el("div", "raw", `#${ev.seq} ${ev.ts} ${JSON.stringify(ev.type === "claude" ? ev.message : ev)}`);
  raw.dataset.seq = String(ev.seq);
  if (group && insideGroup(ev)) group.querySelector(".activity-body")!.append(raw);
  else add(raw);
  if (ev.type === "prompt") {
    closeGroup();
    // Only the last message can be edited or retried.
    for (const b of messages.querySelectorAll(".edit-btn, .retry-btn")) b.remove();
    add(userMessage(ev));
    workingNote = "";
    turnNote = "";
  } else if (ev.type === "claude") renderClaude(ev.message);
  else if (ev.type === "permission_request") permissionRequest(ev);
  else if (ev.type === "permission_response") permissionResponse(ev);
  else if (ev.type === "stderr") {
    closeGroup();
    const d = el("div", "stderr");
    d.append(el("pre", undefined, ev.text));
    add(d);
  } else if (ev.type === "turn_end") {
    clearDraft();
    workingNote = "";
    for (const bar of asks.values()) bar.replaceWith(el("div", "ask-done", "The turn ended before this was answered."));
    asks.clear();
    for (const card of tools.values()) {
      if (!card.matches(".done, .failed, .denied, .stopped")) setState(card, "stopped", "stopped");
    }
    closeGroup();
    if (ev.error) add(el("div", "result error", ev.error));
    else if (!ev.interrupted && ev.exitCode !== 0) add(el("div", "result error", `Claude Code exited with code ${ev.exitCode}${ev.signal ? ` (${ev.signal})` : ""}.`));
    const made: Made[] = (Array.isArray(ev.files) ? ev.files : []).filter(isArtifact);
    for (const f of made) { produced.delete(f.path); produced.set(f.path, f); }
    if (made.length) add(outputFiles(made));
    add(turnFoot([ev.interrupted ? "Stopped" : "", turnNote].filter(Boolean).join(" · ")));
    turnNote = "";
    if (sideOpen() && !viewing) renderFiles();
    scheduleFilesRefresh();
    if (!replaying) showTurnOutput(made);
  }
}

/** After a live turn: reload the artifact being viewed, if the turn changed it. */
function showTurnOutput(made: { path: string }[]): void {
  if (viewing && made.some((f) => f.path === viewing!.path)) void openPreview(viewing.path, viewing.source);
}

// --- thinking ---
// Claude Code reports that the model is thinking and roughly how much, but for current
// models not the reasoning itself. A "Thinking" row shows what there is: live while it
// happens, then how long it took. If the text does arrive, the row holds it.

let thinking: { row: HTMLDetailsElement; started: number; tokens: number } | undefined;
const NO_THINKING_TEXT = "Claude Code does not pass on the text of this model's reasoning, only that it happened and roughly how long it was.";

function thinkingDone(block: any, parent: string | null): void {
  const text = String(block.thinking ?? "").trim();
  const live = parent ? undefined : thinking;
  const row = live?.row ?? noteRow("Thinking", "", "");
  const facts = live
    ? [`${((Date.now() - live.started) / 1000).toFixed(1)}s`, live.tokens ? `about ${live.tokens} tokens` : ""].filter(Boolean).join(" · ")
    : "";
  row.querySelector(".tool-brief")!.textContent = text ? text.replace(/\s+/g, " ").slice(0, 200) : facts;
  row.querySelector("pre")!.textContent = text || NO_THINKING_TEXT;
  row.querySelector(":scope > summary > .tool-state")!.textContent = text ? facts : "";
  row.classList.remove("live");
  if (!live) addRow(row, parent);
  if (!parent) thinking = undefined;
}

function renderDelta(d: any): void {
  if (d.parent_tool_use_id) return;
  const e = d.event;
  if (e?.type === "content_block_start" && e.content_block?.type === "thinking") {
    workingNote = "Thinking";
    const row = noteRow("Thinking", "", "");
    row.classList.add("live");
    thinking = { row, started: Date.now(), tokens: 0 };
    addRow(row);
  }
  if (e?.type === "content_block_delta" && e.delta?.type === "thinking_delta" && thinking) {
    thinking.tokens += Number(e.delta.estimated_tokens) || 0;
    const pre = thinking.row.querySelector("pre")!;
    if (e.delta.thinking) pre.append(e.delta.thinking);
    thinking.row.querySelector(".tool-brief")!.textContent = (pre.textContent ?? "").replace(/\s+/g, " ").slice(-200)
      || (thinking.tokens ? `about ${thinking.tokens} tokens so far` : "");
  }
  if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
    workingNote = "Writing";
    if (!draft) {
      closeGroup();
      draft = el("div", "msg assistant draft");
      add(draft);
    }
    const stick = nearBottom();
    draft.append(e.delta.text);
    if (stick) messages.scrollTop = messages.scrollHeight;
  }
}

// ---------- opening a session ----------

async function openSession(id: string): Promise<void> {
  stream?.close();
  current = sessions.find((s) => s.id === id);
  if (!current) return;
  history.replaceState(null, "", `#${id}`);
  $("app").classList.remove("sidebar-open");
  if (current.turns === 0) showWelcome();
  else { messages.replaceChildren(); $("main").classList.remove("empty"); }
  tools.clear();
  asks.clear();
  produced.clear();
  files = [];
  filesKnown = false;
  turnNote = "";
  thinking = undefined;
  setEditing(false);
  group = undefined;
  draft = undefined;
  runningSince = 0;
  workingNote = "";
  clearPending();
  renderList();
  renderHeader();
  showSide(undefined);

  // One stream replays the stored log and then stays open for live events.
  // EventSource reconnects by itself and sends Last-Event-ID, so nothing is repeated.
  const es = new EventSource(`${API}/sessions/${id}/events`);
  stream = es;
  replaying = true;
  es.addEventListener("event", (e) => renderEvent(JSON.parse((e as MessageEvent).data)));
  es.addEventListener("delta", (e) => renderDelta(JSON.parse((e as MessageEvent).data)));
  es.addEventListener("meta", (e) => {
    const meta = JSON.parse((e as MessageEvent).data) as Session;
    current = meta;
    const i = sessions.findIndex((s) => s.id === meta.id);
    if (i >= 0) sessions[i] = meta;
    renderList();
    renderHeader();
  });
  es.addEventListener("ready", () => {
    replaying = false;
    if (!messages.querySelector(".msg, .activity")) showWelcome();
    if (sideOpen() && !viewing) renderFiles();
    // A turn that is still running (or waiting for an approval) shows its steps.
    if (group && current?.status === "running") group.classList.add("open");
    messages.scrollTop = messages.scrollHeight;
  });
  es.addEventListener("deleted", () => { es.close(); void refreshList(); });
  es.onerror = () => {
    // A 401 or a deleted session closes the stream for good; check which.
    if (es.readyState === EventSource.CLOSED) void refreshList().catch(() => {});
  };
  promptBox.focus();
}

async function ensureSession(): Promise<Session> {
  if (current) return current;
  let disabledConnectors: string[] | undefined;
  try { disabledConnectors = JSON.parse(localStorage.getItem("ccaas.connectorsOff") ?? "[]"); } catch { /* none */ }
  const { session } = await api("POST", "/sessions", {
    model: modelPick.value || undefined, permissionMode: modePick.value, disabledConnectors,
    // Tells Claude that its user reads the chat on this page (pictures inline, pages rendered, uploads/).
    clientNote: "web",
  });
  sessions.unshift(session);
  await openSession(session.id);
  return current!;
}

// ---------- attachments and uploads ----------

function uploadFile(file: File, dir: string, onProgress?: (fraction: number) => void): { promise: Promise<FileEntry>; xhr: XMLHttpRequest } {
  const xhr = new XMLHttpRequest();
  const name = file.name.replace(/[\/\\\0]/g, "_") || "file";
  const promise = new Promise<FileEntry>((resolve, reject) => {
    xhr.open("PUT", `${fileUrl(dir ? `${dir}/${name}` : name)}?unique=1`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    xhr.onload = () => {
      let data: any = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status === 201) resolve(data.file);
      else reject(new Error(data.error ?? `upload failed (HTTP ${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("upload failed: connection lost"));
    xhr.onabort = () => reject(new Error("cancelled"));
    xhr.send(file);
  });
  return { promise, xhr };
}

function updateSend(): void {
  $<HTMLButtonElement>("send").disabled = pending.some((p) => !p.path && !p.failed);
  $("attachments").hidden = pending.length === 0;
}

function clearPending(): void {
  for (const p of pending) p.xhr?.abort();
  pending = [];
  $("attachments").replaceChildren();
  updateSend();
}

async function attachFiles(list: FileList | File[]): Promise<void> {
  const picked = [...list];
  if (!picked.length) return;
  await ensureSession();
  for (const file of picked) {
    const chip = el("div", "att");
    const bar = el("span", "bar");
    const remove = iconButton("x", "Remove", "");
    if (file.type.startsWith("image/")) {
      const img = el("img");
      img.src = URL.createObjectURL(file);
      chip.append(img);
    } else chip.append(icon("file"));
    chip.append(el("span", "att-name", file.name), remove, bar);
    chip.title = `${file.name} · ${fmtSize(file.size)}`;
    $("attachments").append(chip);
    const item: Pending = { name: file.name, size: file.size, el: chip };
    pending.push(item);
    remove.addEventListener("click", () => {
      item.xhr?.abort();
      pending = pending.filter((p) => p !== item);
      chip.remove();
      updateSend();
    });
    const { promise, xhr } = uploadFile(file, "uploads", (f) => (bar.style.width = `${Math.round(f * 100)}%`));
    item.xhr = xhr;
    promise.then((entry) => {
      item.path = entry.path;
      bar.remove();
      scheduleFilesRefresh();
    }).catch((err: Error) => {
      if (err.message === "cancelled") return;
      item.failed = true;
      chip.classList.add("failed");
      chip.title = err.message;
      bar.remove();
      toast(`${file.name}: ${err.message}`);
    }).finally(updateSend);
  }
  updateSend();
  promptBox.focus();
}

$("attach").addEventListener("click", () => $<HTMLInputElement>("file-input").click());
$<HTMLInputElement>("file-input").addEventListener("change", (e) => {
  const input = e.target as HTMLInputElement;
  if (input.files) void attachFiles(input.files);
  input.value = "";
});

const main = $("main");
let dragDepth = 0;
const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes("Files");
main.addEventListener("dragenter", (e) => { if (hasFiles(e)) { e.preventDefault(); dragDepth++; $("drop").hidden = false; } });
main.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
main.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("drop").hidden = true; } });
main.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("drop").hidden = true;
  if (e.dataTransfer?.files.length) void attachFiles(e.dataTransfer.files);
});

// ---------- artifacts page: the list of what Claude made, and a viewer for one artifact ----------
// Both take the place of the chat (there is no pane beside it) and lead back to it.

const side = $("side");
const MD = /\.(md|markdown)$/i;
const sideOpen = () => !side.hidden;

function showSide(view: "files" | "viewer" | undefined): void {
  if (!current) view = undefined;
  side.hidden = !view;
  $("app").classList.toggle("side-on", Boolean(view));
  $("app").classList.remove("sidebar-open");
  $("nav-artifacts").classList.toggle("active", Boolean(view));
  $("files-view").hidden = view !== "files";
  $("viewer").hidden = view !== "viewer";
  if (view !== "viewer") {
    viewing = undefined;
    $("viewer-body").replaceChildren();
  }
  if (view === "files") { renderFiles(); void refreshFiles(); }
}

function setFilesOpen(open: boolean): void {
  if (open && !current) return toast("Open a session first: artifacts belong to a session");
  showSide(open ? "files" : undefined);
}

let filesTimer = 0;
function scheduleFilesRefresh(): void {
  if (!sideOpen() || replaying) return;
  clearTimeout(filesTimer);
  filesTimer = window.setTimeout(() => void refreshFiles(), 700);
}

/** True once the working folder's full listing has arrived for the open session. */
let filesKnown = false;
async function refreshFiles(): Promise<void> {
  if (!current) return;
  const id = current.id;
  try {
    const data = await api("GET", `/sessions/${id}/files`);
    if (current?.id !== id) return;
    files = data.files;
    filesKnown = !data.truncated;
    renderFiles();
  } catch { /* shown elsewhere */ }
}

/** The list has two tabs: what Claude made, and everything in the working folder. */
let sideTab: "artifacts" | "files" = localStorage.getItem("ccaas.sideTab") === "files" ? "files" : "artifacts";
function setSideTab(tab: "artifacts" | "files"): void {
  sideTab = tab;
  localStorage.setItem("ccaas.sideTab", tab);
  renderFiles();
}
$("tab-artifacts").addEventListener("click", () => setSideTab("artifacts"));
$("tab-files").addEventListener("click", () => setSideTab("files"));

function renderFiles(): void {
  const list = $("files-list");
  list.replaceChildren();
  list.classList.toggle("cards", sideTab === "artifacts");
  $("tab-artifacts").classList.toggle("active", sideTab === "artifacts");
  $("tab-files").classList.toggle("active", sideTab === "files");
  if (sideTab === "artifacts") {
    // Newest first; an artifact that was deleted since drops out once the folder listing is in.
    const have = new Map(files.map((f) => [f.path, f]));
    const items = [...produced.values()].reverse()
      .map((a) => have.get(a.path) ?? (filesKnown ? undefined : a))
      .filter((a): a is Made => Boolean(a));
    if (!items.length) list.append(el("div", "files-empty", "Nothing yet. Pages, pictures, documents and other files Claude makes in this session are listed here."));
    for (const a of items) list.append(artifactCard(a));
    return;
  }
  if (!files.length) {
    list.append(el("div", "files-empty", "The working folder is empty."));
    return;
  }
  let dir = "";
  for (const f of files) {
    const i = f.path.lastIndexOf("/");
    const d = i < 0 ? "" : f.path.slice(0, i);
    if (d !== dir) { dir = d; if (d) list.append(el("div", "dir", `${d}/`)); }
    const row = el("div", "file");
    const acts = el("span", "acts");
    const dl = el("a", "iconbtn small");
    dl.append(icon("download"));
    dl.href = fileUrl(f.path, "download");
    dl.title = "Download";
    dl.addEventListener("click", (e) => e.stopPropagation());
    const del = iconButton("trash", "Delete", "iconbtn small");
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete ${f.path}?`)) return;
      await fetch(fileUrl(f.path), { method: "DELETE" });
      void refreshFiles();
    });
    acts.append(dl, del);
    row.append(icon(kindOf(f.path).icon), el("span", "fname", f.path.slice(i + 1)), el("span", "fsize", fmtSize(f.size)), acts);
    row.title = `${f.path} · ${fmtSize(f.size)} · ${new Date(f.mtime).toLocaleString()}`;
    row.addEventListener("click", () => void openPreview(f.path));
    list.append(row);
  }
}

/** Where the viewer was opened from, which is where its back arrow leads. */
let viewFrom: "chat" | "list" = "chat";

/** Opens a file from the working folder in the viewer. `source` shows the text of a page instead of rendering it. */
async function openPreview(path: string, source = false): Promise<void> {
  if (!current) return;
  if (!viewing) viewFrom = sideOpen() ? "list" : "chat";
  showSide("viewer");
  viewing = { path, source };
  const body = $("viewer-body");
  const isPage = HTML.test(path);
  const rendered = isPage || MD.test(path) || /\.svg$/i.test(path);
  $("viewer-name").textContent = $("viewer-name").title = path;
  $<HTMLAnchorElement>("viewer-download").href = fileUrl(path, "download");
  $<HTMLAnchorElement>("viewer-tab").href = fileUrl(path, "render");
  $("viewer-tab").hidden = !isPage;
  $("viewer-mode").hidden = !rendered;
  $("viewer-mode").textContent = source ? "Preview" : "Source";
  body.classList.toggle("flush", isPage && !source);
  body.replaceChildren(el("div", "info", "Loading…"));
  const stale = () => viewing?.path !== path || viewing.source !== source;

  if (isPage && !source) return body.replaceChildren(htmlFrame(path));
  if (IMAGE.test(path) && !source) {
    const img = el("img");
    img.src = `${fileUrl(path)}?t=${Date.now()}`;
    img.alt = path;
    img.addEventListener("error", () => { if (!stale()) body.replaceChildren(el("div", "info", "This file no longer exists.")); });
    return body.replaceChildren(img);
  }
  try {
    const res = await fetch(fileUrl(path));
    if (stale()) return;
    if (!res.ok) throw new Error(res.status === 404 ? "This file no longer exists." : `HTTP ${res.status}`);
    const size = Number(res.headers.get("Content-Length") ?? 0);
    if (size > 1024 * 1024) throw new Error(`Too large to preview (${fmtSize(size)}). Use Download.`);
    const text = await res.text();
    if (stale()) return;
    if (text.includes("\u0000")) throw new Error("This looks like a binary file. Use Download.");
    body.replaceChildren(MD.test(path) && !source ? markdown(text) : codeBlock(text, langOfPath(path)));
  } catch (err) {
    if (!stale()) body.replaceChildren(el("div", "info", (err as Error).message));
  }
}

const toggleArtifacts = () => setFilesOpen(!sideOpen() || Boolean(viewing));
$("toggle-files").addEventListener("click", toggleArtifacts);
$("nav-artifacts").addEventListener("click", () => {
  if (boardOn) return toast("Leave Side by side first, or use the Artifacts button in a column");
  toggleArtifacts();
});
$("files-close").addEventListener("click", () => setFilesOpen(false));
$("files-refresh").addEventListener("click", () => void refreshFiles());
$("viewer-back").addEventListener("click", () => showSide(viewFrom === "list" ? "files" : undefined));
$("viewer-close").addEventListener("click", () => showSide(undefined));
$("viewer-refresh").addEventListener("click", () => { if (viewing) void openPreview(viewing.path, viewing.source); });
$("viewer-mode").addEventListener("click", () => { if (viewing) void openPreview(viewing.path, !viewing.source); });
// ---------- model and permission mode ----------
// Both belong to the session and can be changed at any time; a change applies from the
// next message. The last choice is remembered and used for new sessions.

const modelPick = $<HTMLSelectElement>("model");
const modePick = $<HTMLSelectElement>("mode");
let models: { id: string; label: string }[] = [];
let defaults: { permissionMode: string; model: string | null } = { permissionMode: "bypassPermissions", model: null };

function setOptions(select: HTMLSelectElement, options: [string, string][], value: string): void {
  if (!options.some(([v]) => v === value)) options = [...options, [value, value]];
  const signature = JSON.stringify([options, value]);
  if (select.dataset.signature === signature) return; // do not rebuild a list that may be open
  select.dataset.signature = signature;
  select.replaceChildren(...options.map(([v, label]) => new Option(label, v)));
  select.value = value;
  fitPick(select);
}

/** A picker is as wide as the choice it shows, not as its longest option. */
function fitPick(select: HTMLSelectElement): void {
  const probe = el("span", "pick", select.selectedOptions[0]?.text ?? "");
  probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;max-width:none;height:auto";
  document.body.append(probe);
  select.style.width = `${Math.ceil(probe.getBoundingClientRect().width) + 2}px`;
  probe.remove();
}

function renderPickers(): void {
  const model = current ? current.model ?? "" : localStorage.getItem("ccaas.model") ?? defaults.model ?? "";
  const mode = current ? current.permissionMode : localStorage.getItem("ccaas.mode") ?? defaults.permissionMode;
  setOptions(modelPick, [["", "Default model"], ...models.map((m): [string, string] => [m.id, m.label])], model);
  setOptions(modePick, [["bypassPermissions", "Bypass permissions"], ["default", "Ask first"]], mode);
}

async function pick(field: "model" | "permissionMode", value: string): Promise<void> {
  localStorage.setItem(field === "model" ? "ccaas.model" : "ccaas.mode", value);
  if (!current) return;
  try {
    const { session } = await api("PATCH", `/sessions/${current.id}`, { [field]: value });
    if (current?.id === session.id) current = session;
    if (session.status === "running") toast("Applies from the next message");
  } catch (err) {
    toast((err as Error).message);
  }
  renderHeader();
}
modelPick.addEventListener("change", () => { fitPick(modelPick); void pick("model", modelPick.value); });
modePick.addEventListener("change", () => { fitPick(modePick); void pick("permissionMode", modePick.value); });

// ---------- actions ----------

$("new-session").addEventListener("click", async () => {
  current = undefined;
  const session = await ensureSession();
  if (boardOn) {
    stream?.close();
    history.replaceState(null, "", "#board");
    toggleBoardSession(session.id);
  }
});
$("backdrop").addEventListener("click", () => $("app").classList.remove("sidebar-open"));

$("session-search").addEventListener("input", renderList);
$("session-title").addEventListener("dblclick", () => { if (current) void renameSession(current); });

const promptBox = $<HTMLTextAreaElement>("prompt");
function autosize(): void {
  promptBox.style.height = "auto";
  promptBox.style.height = `${Math.min(promptBox.scrollHeight, 220)}px`;
}
promptBox.addEventListener("input", autosize);
promptBox.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $<HTMLFormElement>("composer").requestSubmit();
  }
});
promptBox.addEventListener("paste", (e) => {
  const pasted = [...(e.clipboardData?.files ?? [])];
  if (pasted.length) {
    e.preventDefault();
    void attachFiles(pasted);
  }
});

$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = promptBox.value.trim();
  const ready = pending.filter((p) => p.path);
  if (!text && !ready.length) return;
  if (pending.some((p) => !p.path && !p.failed)) return toast("Wait for the uploads to finish");
  const session = await ensureSession();
  if (session.status === "running") return toast("Claude is still working. Stop it first, or wait.");
  try {
    // An edit keeps the old message's attachments unless new ones were added.
    const body = editing
      ? { text, retry: true, attachments: ready.length ? ready.map((p) => p.path) : undefined }
      : { text, attachments: ready.map((p) => p.path) };
    await api("POST", `/sessions/${session.id}/messages`, body);
    setEditing(false);
    promptBox.value = "";
    autosize();
    pending = [];
    $("attachments").replaceChildren();
    updateSend();
    messages.scrollTop = messages.scrollHeight;
  } catch (err) {
    add(el("div", "result error", `Could not send: ${(err as Error).message}`));
  }
});

$("stop").addEventListener("click", () => {
  if (current) void api("POST", `/sessions/${current.id}/interrupt`, {});
});

$("menu-settings").addEventListener("click", () => openSettings());

// The account button at the foot of the session list opens a menu above it.
const accountMenu = $("account-menu");
function setMenu(open: boolean): void {
  accountMenu.hidden = !open;
  $("account-btn").setAttribute("aria-expanded", String(open));
}
$("account-btn").addEventListener("click", (e) => { e.stopPropagation(); setMenu(accountMenu.hidden); });
accountMenu.addEventListener("click", (e) => {
  // Theme steps through its choices, so the menu stays open for it.
  if ((e.target as HTMLElement).closest(".menu-item") && !(e.target as HTMLElement).closest("#theme")) setMenu(false);
});
document.addEventListener("click", (e) => { if (!accountMenu.contains(e.target as Node)) setMenu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") setMenu(false); });

$("raw").addEventListener("click", () => {
  const on = document.body.classList.toggle("show-raw");
  $("raw").classList.toggle("active", on);
  $("raw").setAttribute("aria-pressed", String(on));
});
$("toggle-sidebar").addEventListener("click", () => $("app").classList.toggle("sidebar-open"));

// ---------- edit and retry ----------
// Only the last prompt can be replaced. The server takes it and everything after it
// out of the conversation and runs the new prompt from there.

let editing = false;

function setEditing(on: boolean, text = ""): void {
  editing = on;
  $("editing").hidden = !on;
  if (on) {
    promptBox.value = text;
    autosize();
    promptBox.focus();
  }
}

/** A prompt was replaced: take it, and all that followed it, off the page. */
function rewind(promptSeq: number): void {
  const start = messages.querySelector(`:scope > .raw[data-seq="${promptSeq}"]`);
  if (!start) return;
  while (start.nextSibling) start.nextSibling.remove();
  start.remove();
  group = undefined;
  draft = undefined;
  thinking = undefined;
  asks.clear();
}

$("editing-cancel").addEventListener("click", () => {
  setEditing(false);
  promptBox.value = "";
  autosize();
});

// ---------- session settings ----------

const settings = $<HTMLDialogElement>("settings");
let workspaceRoot = "/workspace";
let connectors: { name: string; status: string }[] = [];

const shortFolder = (cwd: string) => (cwd.startsWith(workspaceRoot + "/") ? cwd.slice(workspaceRoot.length + 1) : cwd);

async function showGit(): Promise<void> {
  if (!current) return;
  const line = $("set-git");
  line.textContent = "Checking…";
  try {
    const g = await api("GET", `/sessions/${current.id}/git`);
    line.textContent = g.repo
      ? `On branch ${g.branch}${g.changed ? `, ${g.changed} changed file${g.changed === 1 ? "" : "s"}` : ", no changes"}${g.remote ? ` · ${g.remote}` : ""}`
      : "The working folder is not a git repository. Clone one into it:";
  } catch (err) { line.textContent = (err as Error).message; }
}

function openSettings(): void {
  if (!current) return;
  const s = current;
  $<HTMLInputElement>("set-title").value = s.title;
  $<HTMLTextAreaElement>("set-prompt").value = s.systemPrompt ?? "";
  const cwd = $<HTMLInputElement>("set-cwd");
  cwd.value = shortFolder(s.cwd);
  cwd.disabled = s.turns > 0;
  $("set-cwd-hint").textContent = s.turns > 0
    ? "Fixed after the first message, because Claude Code keeps the conversation with the folder."
    : `A folder inside ${workspaceRoot}. Give two sessions the same folder to let them share files.`;
  const off = new Set(s.disabledConnectors ?? []);
  const names = [...new Set([...connectors.map((c) => c.name), ...off])].sort();
  const box = $("set-connectors");
  box.replaceChildren();
  if (!names.length) {
    box.append(el("span", "hint", credentialMode === "shielded"
      ? "None. The connectors of your claude.ai account are not available to sessions, because the Claude login is kept out of their reach. CCAAS_OWNER_LOGIN=direct gives them back to your own sessions (see the README)."
      : "None known yet. Connectors of the Claude account are listed here after any session has run once."));
  }
  for (const name of names) {
    const label = el("label", "check");
    const input = el("input");
    input.type = "checkbox";
    input.value = name;
    input.checked = !off.has(name);
    const status = connectors.find((c) => c.name === name)?.status;
    label.append(input, ` ${name}`, el("span", "hint", status && status !== "connected" ? ` (${status})` : ""));
    box.append(label);
  }
  $("set-error").hidden = true;
  $<HTMLInputElement>("set-git-url").value = "";
  $<HTMLInputElement>("set-git-branch").value = "";
  settings.showModal();
  void showGit();
}

function settingsError(err: unknown): void {
  $("set-error").textContent = (err as Error).message;
  $("set-error").hidden = false;
}

$("settings-open").addEventListener("click", openSettings);
$("set-cancel").addEventListener("click", () => settings.close());
$("settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!current) return;
  const disabledConnectors = [...$("set-connectors").querySelectorAll<HTMLInputElement>("input")].filter((i) => !i.checked).map((i) => i.value);
  const body: Record<string, unknown> = {
    title: $<HTMLInputElement>("set-title").value.trim() || current.title,
    systemPrompt: $<HTMLTextAreaElement>("set-prompt").value,
    disabledConnectors,
  };
  const cwd = $<HTMLInputElement>("set-cwd").value.trim();
  if (current.turns === 0 && cwd && cwd !== shortFolder(current.cwd)) body.cwd = cwd;
  try {
    const { session } = await api("PATCH", `/sessions/${current.id}`, body);
    current = session;
    // New sessions start with the same connectors switched off.
    localStorage.setItem("ccaas.connectorsOff", JSON.stringify(disabledConnectors));
    settings.close();
    await refreshList();
    renderHeader();
    if (sideOpen()) void refreshFiles();
  } catch (err) { settingsError(err); }
});

$("set-git-clone").addEventListener("click", async () => {
  if (!current) return;
  const btn = $<HTMLButtonElement>("set-git-clone");
  const url = $<HTMLInputElement>("set-git-url").value.trim();
  if (!url) return;
  btn.disabled = true;
  btn.textContent = "Cloning…";
  $("set-error").hidden = true;
  try {
    const { session, path } = await api("POST", `/sessions/${current.id}/git/clone`, {
      url, branch: $<HTMLInputElement>("set-git-branch").value.trim() || undefined,
    });
    current = session;
    toast(`Cloned into ${shortFolder(path)}`);
    openSettings();
    renderHeader();
    if (sideOpen()) void refreshFiles();
  } catch (err) { settingsError(err); }
  btn.disabled = false;
  btn.textContent = "Clone";
});

// ---------- usage by day ----------

const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

$("usage-open").addEventListener("click", async () => {
  const body = $("usage-body");
  body.replaceChildren(el("div", "info", "Loading…"));
  $<HTMLDialogElement>("usage").showModal();
  try {
    const { days } = await api("GET", `/usage?days=30&tz=${new Date().getTimezoneOffset()}`);
    if (!days.length) return body.replaceChildren(el("div", "info", "No finished turns yet."));
    const table = el("table", "usage-table");
    const head = el("tr");
    for (const h of ["Day", "Cost", "", "Turns", "Sessions", "Input", "Output", "Cache read", "Models"]) head.append(el("th", undefined, h));
    table.append(head);
    const max = Math.max(...days.map((d: any) => d.costUsd), 0.000001);
    const total = { cost: 0, turns: 0 };
    for (const d of days) {
      total.cost += d.costUsd;
      total.turns += d.turns;
      const tr = el("tr");
      const bar = el("td", "usage-bar");
      const fill = el("span");
      fill.style.width = `${Math.round((d.costUsd / max) * 100)}%`;
      bar.append(fill);
      const models = Object.entries<number>(d.models).sort((a, b) => b[1] - a[1])
        .map(([name, cost]) => `${name.replace(/^claude-/, "")} $${cost.toFixed(2)}`).join(", ");
      tr.append(el("td", undefined, d.day), el("td", "num", `$${d.costUsd.toFixed(2)}`), bar, el("td", "num", String(d.turns)),
        el("td", "num", String(d.sessions)), el("td", "num", fmtTokens(d.inputTokens + d.cacheWriteTokens)), el("td", "num", fmtTokens(d.outputTokens)),
        el("td", "num", fmtTokens(d.cacheReadTokens)), el("td", "hint", models));
      table.append(tr);
    }
    body.replaceChildren(el("p", undefined, `Last ${days.length} day${days.length === 1 ? "" : "s"} with activity: $${total.cost.toFixed(2)} over ${total.turns} turns.`), table);
  } catch (err) { body.replaceChildren(el("div", "error", (err as Error).message)); }
});
$("usage-close").addEventListener("click", () => $<HTMLDialogElement>("usage").close());

// ---------- API tokens (one per client) ----------

async function renderTokens(fresh?: { name: string; secret: string }): Promise<void> {
  const body = $("tokens-body");
  try {
    const { tokens } = await api("GET", "/tokens");
    const parts: HTMLElement[] = [];
    if (fresh) {
      // The secret is shown this once; the server keeps only its hash.
      const box = el("div", "token-new");
      const code = el("code", undefined, fresh.secret);
      const btn = iconButton("copy", "Copy", "iconbtn small");
      btn.addEventListener("click", () => void copy(fresh.secret, btn));
      const line = el("div", "token-secret");
      line.append(code, btn);
      box.append(el("div", undefined, `Token for ${fresh.name}. Copy it now: it is not shown again.`), line);
      parts.push(box);
    }
    if (!tokens.length) parts.push(el("div", "info", "No client tokens yet."));
    else {
      const table = el("table", "usage-table");
      const head = el("tr");
      for (const h of ["Client", "Id", "Created", "Last used", ""]) head.append(el("th", undefined, h));
      table.append(head);
      const day = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "never");
      for (const t of tokens) {
        const tr = el("tr");
        const revoke = el("button", undefined, "Revoke");
        revoke.type = "button";
        revoke.addEventListener("click", async () => {
          if (!confirm(`Revoke the token of ${t.name}? That client can no longer call the API.`)) return;
          try { await api("DELETE", `/tokens/${t.id}`); } catch (err) { toast((err as Error).message); }
          void renderTokens();
        });
        const last = el("td");
        last.append(revoke);
        tr.append(el("td", undefined, t.name), el("td", "hint", t.id), el("td", undefined, day(t.createdAt)), el("td", undefined, day(t.lastUsedAt)), last);
        table.append(tr);
      }
      parts.push(table);
    }
    body.replaceChildren(...parts);
  } catch (err) { body.replaceChildren(el("div", "error", (err as Error).message)); }
}

$("tokens-open").addEventListener("click", () => {
  $("tokens-body").replaceChildren(el("div", "info", "Loading…"));
  $("tokens-error").hidden = true;
  $("tokens-reach").textContent = separateUser
    ? "A client gets a space of its own: its sessions run as a separate user, with a home and working folders of its own, and it sees only the sessions it created. Its turns cannot read your sessions and files, another client's, the server's own files (where the tokens are kept) or the Claude login: their model calls go through the server, which adds the login. A client still spends your Claude account's usage, and its turns can reach the network. You see every client's sessions."
    : "Give one only to a client you trust as much as yourself: on this server Claude Code runs as the server's own user, so a turn a client runs can read the server's files, your login token included.";
  $<HTMLDialogElement>("tokens").showModal();
  void renderTokens();
});
$("tokens-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>("tokens-name");
  const name = input.value.trim();
  const error = $("tokens-error");
  error.hidden = true;
  if (!name) return;
  try {
    const { secret } = await api("POST", "/tokens", { name });
    input.value = "";
    await renderTokens({ name, secret });
  } catch (err) {
    error.textContent = (err as Error).message;
    error.hidden = false;
  }
});
$("tokens-close").addEventListener("click", () => $<HTMLDialogElement>("tokens").close());

// ---------- console: applications, users and credit, costs, prices ----------

type ConsoleTab = "apps" | "credit" | "costs" | "prices";
let consoleTab: ConsoleTab = "apps";
/** The application the credit and costs pages are narrowed to, or "" for all. */
let consoleApp = "";
let consoleSeq = 0;

const consoleBody = () => $("console-body");
const when = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
const usd = (n: unknown) => (typeof n === "number" ? `$${n < 0.01 ? n.toFixed(5) : n < 1 ? n.toFixed(4) : n.toFixed(2)}` : "");

function tableOf(heads: string[], rows: (string | HTMLElement | [string, string])[][], cls = "usage-table console-table"): HTMLElement {
  const wrap = el("div", "table-wrap");
  const table = el("table", cls);
  const head = el("tr");
  for (const h of heads) head.append(el("th", undefined, h));
  table.append(head);
  for (const row of rows) {
    const tr = el("tr");
    for (const cell of row) {
      if (cell instanceof HTMLElement) { const td = el("td"); td.append(cell); tr.append(td); }
      else if (Array.isArray(cell)) tr.append(el("td", cell[1], cell[0]));
      else tr.append(el("td", undefined, cell));
    }
    table.append(tr);
  }
  wrap.append(table);
  return wrap;
}

function button(text: string, onClick: () => void | Promise<void>, cls?: string): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.addEventListener("click", async () => {
    b.disabled = true;
    try { await onClick(); } catch (err) { toast((err as Error).message); } finally { b.disabled = false; }
  });
  return b;
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const l = el("label", undefined, label);
  l.append(control);
  if (hint) l.append(el("span", "hint", hint));
  return l;
}
function textInput(value = "", placeholder = ""): HTMLInputElement {
  const i = el("input");
  i.type = "text";
  i.spellcheck = false;
  i.value = value;
  i.placeholder = placeholder;
  return i;
}

/** The select that narrows a page to one application. */
function appPicker(names: string[], onChange: () => void): HTMLElement {
  const select = el("select", "pick");
  setOptions(select, [["", "All applications"], ...names.map((n): [string, string] => [n, n])], names.includes(consoleApp) ? consoleApp : "");
  select.addEventListener("change", () => { consoleApp = select.value; onChange(); });
  return select;
}

async function showConsole(tab: ConsoleTab = consoleTab): Promise<void> {
  consoleTab = tab;
  const seq = ++consoleSeq;
  for (const t of document.querySelectorAll<HTMLElement>("#console-tabs .tab")) t.classList.toggle("active", t.dataset.tab === tab);
  const body = consoleBody();
  if (!body.childElementCount) body.replaceChildren(el("div", "info", "Loading…"));
  try {
    const parts = await (tab === "apps" ? appsPage() : tab === "credit" ? creditPage() : tab === "costs" ? costsPage() : pricesPage());
    // A slower answer for a page the owner has left is dropped.
    if (seq === consoleSeq) body.replaceChildren(...parts);
  } catch (err) {
    if (seq === consoleSeq) body.replaceChildren(el("div", "error", (err as Error).message));
  }
}

// ----- applications -----

const NEW_REQUESTS = {
  example: { credit: 1, systemPrompt: "Say what this request does and how the reply is shaped.", tools: [], subAgents: false, limits: { modelCalls: 5, costUsd: 0.05, minutes: 3 } },
};

async function appsPage(fresh?: { name: string; key: string }): Promise<HTMLElement[]> {
  const { applications } = await api("GET", "/applications");
  const parts: HTMLElement[] = [];
  if (fresh) {
    // The key is shown this once; the server keeps only its hash.
    const box = el("div", "token-new");
    const btn = iconButton("copy", "Copy", "iconbtn small");
    btn.addEventListener("click", () => void copy(fresh.key, btn));
    const line = el("div", "token-secret");
    line.append(el("code", undefined, fresh.key), btn);
    box.append(el("div", undefined, `Key of the application ${fresh.name}. Copy it now: it is not shown again. The application sends it as its Bearer token.`), line);
    parts.push(box);
  }
  parts.push(el("p", "hint", "Only a registered application can send tasks, only from its domain, only the requests listed here, and only with the models listed here. Each request has its price in credits."));
  if (!applications.length) parts.push(el("div", "info", "No applications yet."));
  else {
    parts.push(tableOf(["Application", "On", "Domain", "Models", "Requests (credits)", "Changed", ""], applications.map((a: any) => {
      const on = el("input");
      on.type = "checkbox";
      on.checked = a.enabled;
      on.title = a.enabled ? "Switch the application off: its key is refused until it is on again" : "Switch the application on";
      on.addEventListener("change", async () => {
        try { await api("PUT", `/applications/${encodeURIComponent(a.name)}`, { title: a.title, domain: a.domain, models: a.models, requests: a.requests, enabled: on.checked }); }
        catch (err) { toast((err as Error).message); }
        void showConsole("apps");
      });
      const acts = el("div", "acts");
      acts.append(
        button("Edit", () => consoleBody().replaceChildren(appEditor(a))),
        button("Credit", () => { consoleApp = a.name; return showConsole("credit"); }),
        button("Costs", () => { consoleApp = a.name; return showConsole("costs"); }),
        button("Delete", async () => {
          if (!confirm(`Delete the application ${a.name}? Its key stops working at once. Its users' credit and its record of runs are kept.`)) return;
          await api("DELETE", `/applications/${encodeURIComponent(a.name)}`);
          await showConsole("apps");
        }),
      );
      const name = el("div");
      name.append(el("strong", undefined, a.name));
      if (a.title) name.append(el("div", "hint", a.title));
      const requests = Object.entries<any>(a.requests).map(([n, r]) => `${n} (${r.credit})`).join(", ");
      return [name, on, [a.domain.join(", "), "wrap"], [a.models.map((m: string) => m.replace(/^claude-/, "")).join(", "), "wrap"], [requests, "wrap"], when(a.updatedAt), acts];
    })));
  }
  const foot = el("div", "console-foot");
  foot.append(button("New application", () => consoleBody().replaceChildren(appEditor()), "primary"));
  parts.push(foot);
  return parts;
}

function appEditor(app?: any): HTMLElement {
  const form = el("form", "console-form");
  const name = textInput(app?.name ?? "", "for example: bazi");
  name.disabled = Boolean(app);
  const title = textInput(app?.title ?? "", "optional");
  const domain = textInput((app?.domain ?? ["172.16.0.0/12"]).join(", "));
  const models = textInput((app?.models ?? ["claude-haiku-5-5"]).join(", "));
  const requests = el("textarea", "mono");
  requests.rows = 16;
  requests.spellcheck = false;
  requests.value = JSON.stringify(app?.requests ?? NEW_REQUESTS, null, 2);
  const enabled = el("input");
  enabled.type = "checkbox";
  enabled.checked = app?.enabled ?? true;
  const check = el("label", "check");
  check.append(enabled, " Switched on");
  const error = el("p", "error");
  error.hidden = true;
  const save = el("button", "primary", app ? "Save" : "Register");
  save.type = "submit";
  const foot = el("div", "dialog-foot");
  foot.append(button("Cancel", () => showConsole("apps")), save);
  form.append(
    el("h3", undefined, app ? `Application ${app.name}` : "New application"),
    field("Name (small letters, digits, . _ -). It cannot be changed later.", name),
    field("Title", title),
    field("Application domain", domain, "Where its calls may come from, separated by commas: IP addresses, ranges such as 10.0.0.0/8, domain names of a deployed site, or * for anywhere. From this Mac, calls reach the container as 172.16.0.0/12."),
    field("Allowed models", models, "Separated by commas. The first is the default."),
    field("Allowed requests", requests, "One entry per request name. credit is the price of one call. Optional: systemPrompt, model, tools (the only tools the agent may use, [] for none), subAgents (true to allow them), limits with modelCalls, costUsd and minutes."),
    check, error, foot,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.hidden = true;
    const list = (text: string) => text.split(",").map((s) => s.trim()).filter(Boolean);
    try {
      let parsed: unknown;
      try { parsed = JSON.parse(requests.value); } catch (err) { throw new Error(`Allowed requests is not valid JSON: ${(err as Error).message}`); }
      const body = { title: title.value.trim() || undefined, domain: list(domain.value), models: list(models.value), requests: parsed, enabled: enabled.checked };
      if (app) {
        await api("PUT", `/applications/${encodeURIComponent(app.name)}`, body);
        await showConsole("apps");
      } else {
        const made = await api("POST", "/applications", { name: name.value.trim(), ...body });
        consoleBody().replaceChildren(...await appsPage({ name: made.application.name, key: made.key }));
      }
    } catch (err) {
      error.textContent = (err as Error).message;
      error.hidden = false;
    }
  });
  return form;
}

// ----- users and credit -----

async function creditPage(): Promise<HTMLElement[]> {
  const { applications } = await api("GET", "/applications");
  const names: string[] = applications.map((a: any) => a.name);
  if (consoleApp && !names.includes(consoleApp)) consoleApp = "";
  const query = consoleApp ? `application=${encodeURIComponent(consoleApp)}` : "";
  const [{ quotas }, { entries }] = await Promise.all([api("GET", `/quotas?${query}`), api("GET", `/quotas/ledger?limit=50&${query}`)]);
  const parts: HTMLElement[] = [];
  const bar = el("div", "console-bar");
  bar.append(appPicker(names, () => void showConsole("credit")));
  parts.push(bar, el("p", "hint", "Credit is counted per application and per user token, the id the application sends for its end user. A request sets its price aside when it is accepted, spends it when it completes, and gives it back when it does not."));

  const topUpOf = (application: string, userToken: string, credits: number, note?: string) =>
    api("POST", "/quotas", { application, userToken, credits, note }).then(() => showConsole("credit"));
  // Credit of applications that were deleted stays on record, and cannot be topped up.
  const shown = quotas.filter((q: any) => consoleApp || names.includes(q.application));
  if (!shown.length) parts.push(el("div", "info", "No users with credit yet."));
  else {
    parts.push(tableOf(["Application", "User token", "Balance", "Set aside", "Available", "Top up"], shown.map((q: any) => {
      const amount = textInput("", "credits");
      amount.inputMode = "numeric";
      const add = el("div", "acts");
      add.append(amount, button("Add", async () => {
        const n = Number(amount.value);
        if (!Number.isFinite(n) || n === 0) return toast("Enter a number of credits. A negative number takes credit away.");
        await topUpOf(q.application, q.userToken, n);
      }));
      return [q.application, q.userToken, [String(q.balance), "num"], [String(q.reserved), "num"], [String(q.available), "num"], names.includes(q.application) ? add : ""];
    })));
  }

  if (names.length) {
    const form = el("form", "console-form inline");
    const app = el("select", "pick");
    setOptions(app, names.map((n): [string, string] => [n, n]), consoleApp || names[0]!);
    const user = textInput("", "user token");
    const credits = textInput("", "credits");
    credits.inputMode = "numeric";
    const note = textInput("", "note (optional)");
    const go = el("button", "primary", "Top up");
    go.type = "submit";
    form.append(el("strong", undefined, "Give credit to a user"), app, user, credits, note, go);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const n = Number(credits.value);
      if (!user.value.trim() || !Number.isFinite(n) || n === 0) return toast("Enter a user token and a number of credits.");
      try { await topUpOf(app.value, user.value.trim(), n, note.value.trim() || undefined); } catch (err) { toast((err as Error).message); }
    });
    parts.push(form);
  }

  parts.push(el("h3", undefined, "Latest movements"));
  if (!entries.length) parts.push(el("div", "info", "Nothing yet."));
  else {
    const KIND: Record<string, string> = { topup: "top up", spent: "spent", returned: "given back", refused: "refused" };
    parts.push(tableOf(["When", "What", "Application", "User token", "Credits", "Balance", "Request", "Note"], entries.map((e: any) => [
      when(e.ts), KIND[e.kind] ?? e.kind, e.application, e.userToken, [e.credits > 0 ? `+${e.credits}` : String(e.credits ?? ""), "num"], [String(e.balance ?? ""), "num"],
      e.request ?? "", [[e.outcome, e.note, e.source === "manual" ? "by hand" : e.source].filter(Boolean).join(", "), "hint"],
    ])));
  }
  return parts;
}

// ----- costs -----

async function costsPage(): Promise<HTMLElement[]> {
  const { applications } = await api("GET", "/applications");
  const names: string[] = applications.map((a: any) => a.name);
  const query = consoleApp ? `application=${encodeURIComponent(consoleApp)}` : "";
  const [{ summary }, { runs }] = await Promise.all([api("GET", `/runs/summary?${query}`), api("GET", `/runs?limit=50&${query}`)]);
  const parts: HTMLElement[] = [];
  const bar = el("div", "console-bar");
  bar.append(appPicker([...new Set([...names, ...summary.map((s: any) => s.application as string)])].sort(), () => void showConsole("costs")));
  parts.push(bar, el("p", "hint", "What each request would have cost through the API, counted from the tokens of every model call at the prices of the price table. On a Claude subscription this is not what you are billed. Compare the cost of a request with its price in credits to decide what a credit must sell for."));

  const creditOf = (application: string, request: string): number | undefined => applications.find((a: any) => a.name === application)?.requests?.[request]?.credit;
  if (!summary.length) parts.push(el("div", "info", "No runs yet."));
  else {
    parts.push(tableOf(["Application", "Request", "Runs", "Completed", "Over limit", "Other", "Average", "Median", "9 in 10 under", "Highest", "All runs", "Price", "Cost per credit"], summary.map((s: any) => {
      const credit = creditOf(s.application, s.request);
      return [
        s.application, s.request, [String(s.runs), "num"], [String(s.completed), "num"], [String(s.overLimit), "num"], [String(s.other), "num"],
        [usd(s.cost?.average), "num"], [usd(s.cost?.median), "num"], [usd(s.cost?.p90), "num"], [usd(s.cost?.max), "num"], [usd(s.costOfAllRuns), "num"],
        [credit === undefined ? "" : `${credit} cr`, "num"],
        [credit && typeof s.cost?.p90 === "number" ? usd(s.cost.p90 / credit) : "", "num"],
      ];
    })));
    parts.push(el("p", "hint", "Cost per credit is the cost that 9 in 10 runs stay under, divided by the request's price. Sell a credit for more than the highest figure in that column and 9 in 10 runs are covered."));
  }

  parts.push(el("h3", undefined, "Latest runs"));
  if (!runs.length) parts.push(el("div", "info", "Nothing yet."));
  else {
    const OUTCOME: Record<string, string> = { completed: "completed", over_limit: "over limit", timed_out: "timed out", not_started: "not started" };
    parts.push(tableOf(["When", "Application", "Request", "User token", "Model", "Backend", "Result", "Model calls", "Cost", "Charged", "Took"], runs.map((r: any) => {
      const result = el("span", r.outcome === "completed" ? undefined : "warn", OUTCOME[r.outcome] ?? r.outcome);
      if (r.overLimit) result.title = r.overLimit;
      return [
        when(r.ts), r.application, r.request, r.userToken, String(r.model ?? "").replace(/^claude-/, ""), r.backend ?? "", result,
        [String(r.cost?.modelCalls ?? ""), "num"], [usd(r.cost?.simulatedUsd), "num"], [`${r.charged} of ${r.credit}`, "num"],
        [typeof r.durationMs === "number" ? `${(r.durationMs / 1000).toFixed(1)}s` : "", "num"],
      ];
    })));
  }
  return parts;
}

// ----- prices -----

const PRICE_FIELDS: [string, string][] = [["input", "Input"], ["output", "Output"], ["cacheRead", "Cache read"], ["cacheWrite5m", "Cache write, 5 min"], ["cacheWrite1h", "Cache write, 1 hour"]];

async function pricesPage(): Promise<HTMLElement[]> {
  const [{ prices }, { backends }] = await Promise.all([api("GET", "/prices"), api("GET", "/backends")]);
  const parts: HTMLElement[] = [el("p", "hint", "Dollars per million tokens, for each model. The simulated cost of a run is counted with these. A price you set replaces the built-in one, and a model name also covers longer names that start with it.")];
  const editor = (line?: any) => {
    const form = el("form", "console-form inline");
    const model = textInput(line?.model ?? "", "model, for example gemini-3-pro");
    model.disabled = Boolean(line);
    const inputs = PRICE_FIELDS.map(([key, label]) => {
      const i = textInput(line ? String(line[key]) : "", label);
      i.title = label;
      i.inputMode = "decimal";
      return [key, i] as const;
    });
    const go = el("button", "primary", line ? "Save" : "Add price");
    go.type = "submit";
    form.append(el("strong", undefined, line ? `Price of ${line.model}` : "Price for another model"), model, ...inputs.map(([, i]) => i), go);
    if (line) form.append(button("Cancel", () => showConsole("prices")));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const body: Record<string, number> = {};
      for (const [key, i] of inputs) if (i.value.trim()) body[key] = Number(i.value);
      try {
        if (!model.value.trim()) throw new Error("Enter the model's name.");
        await api("PUT", `/prices/${encodeURIComponent(model.value.trim())}`, body);
        await showConsole("prices");
      } catch (err) { toast((err as Error).message); }
    });
    return form;
  };
  const slot = el("div");
  slot.append(editor());
  parts.push(tableOf(["Model", ...PRICE_FIELDS.map(([, label]) => label), "Set by", ""], prices.map((p: any) => {
    const acts = el("div", "acts");
    acts.append(button("Edit", () => { slot.replaceChildren(editor(p)); slot.scrollIntoView({ block: "nearest" }); }));
    if (p.source === "owner") acts.append(button("Reset", async () => { await api("DELETE", `/prices/${encodeURIComponent(p.model)}`); await showConsole("prices"); }));
    return [p.model, ...PRICE_FIELDS.map(([key]): [string, string] => [`$${p[key]}`, "num"]), p.source === "owner" ? "you" : "built in", acts];
  })), slot);
  parts.push(el("h3", undefined, "Backends"), tableOf(["Backend", "What it is", "Runs agents"], backends.map((b: any) => [b.name, [b.title ?? "", "wrap"], b.agent ? "yes" : "no"])));
  return parts;
}

$("console-open").addEventListener("click", () => {
  consoleBody().replaceChildren();
  $<HTMLDialogElement>("console").showModal();
  void showConsole();
});
for (const t of document.querySelectorAll<HTMLElement>("#console-tabs .tab")) {
  t.addEventListener("click", () => { consoleBody().replaceChildren(); void showConsole(t.dataset.tab as ConsoleTab); });
}
$("console-refresh").addEventListener("click", () => void showConsole());
$("console-close").addEventListener("click", () => $<HTMLDialogElement>("console").close());

// ---------- theme ----------

const THEMES = ["auto", "light", "dark"] as const;
function applyTheme(): void {
  const theme = localStorage.getItem("ccaas.theme") ?? "auto";
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  $("theme-label").textContent = `Theme: ${theme === "auto" ? "follow the system" : theme}`;
}
$("theme").addEventListener("click", () => {
  const now = localStorage.getItem("ccaas.theme") ?? "auto";
  localStorage.setItem("ccaas.theme", THEMES[(THEMES.indexOf(now as any) + 1) % THEMES.length]!);
  applyTheme();
});
// Other tabs and the side-by-side columns follow.
window.addEventListener("storage", (e) => { if (e.key === "ccaas.theme") applyTheme(); });
applyTheme();

// ---------- side by side ----------
// Up to four sessions next to each other. Each column is this same page in a frame
// (opened with ?embed=1, which hides the session list), so a column can do everything
// the normal view can: follow the stream, send messages, answer approvals.

const embedded = new URLSearchParams(location.search).has("embed");
if (embedded) document.body.classList.add("embed");
const boardEl = $("board");
const boardCols = $("board-cols");
$("board-menu").addEventListener("click", () => $("app").classList.toggle("sidebar-open"));
const BOARD_MAX = 4;
let boardOn = false;
let boardIds: string[] = [];
try { boardIds = JSON.parse(localStorage.getItem("ccaas.board") ?? "[]"); } catch { /* start empty */ }
const columns = new Map<string, HTMLElement>();

function renderBoard(): void {
  boardIds = boardIds.filter((id) => sessions.some((s) => s.id === id)).slice(0, BOARD_MAX);
  localStorage.setItem("ccaas.board", JSON.stringify(boardIds));
  for (const [id, col] of columns) {
    if (!boardIds.includes(id) || !boardOn) { col.remove(); columns.delete(id); }
  }
  if (!boardOn) return;
  boardCols.querySelector(".board-empty")?.remove();
  if (!boardIds.length) boardCols.append(el("div", "board-empty", "Click sessions in the list on the left to show them here, up to four."));
  for (const id of boardIds) {
    const s = sessions.find((x) => x.id === id)!;
    let col = columns.get(id);
    if (!col) {
      col = el("div", "board-col");
      const frame = el("iframe");
      frame.src = `/?embed=1#${id}`;
      frame.title = s.title;
      col.append(frame);
      columns.set(id, col);
    }
    boardCols.append(col); // keeps the columns in the chosen order
  }
}

function toggleBoardSession(id: string): void {
  if (boardIds.includes(id)) boardIds = boardIds.filter((x) => x !== id);
  else if (boardIds.length >= BOARD_MAX) return toast(`At most ${BOARD_MAX} sessions fit side by side`);
  else boardIds.push(id);
  renderBoard();
  renderList();
}

function setBoard(on: boolean): void {
  boardOn = on;
  $("app").classList.toggle("board-on", on);
  $("app").classList.remove("sidebar-open");
  boardEl.hidden = !on;
  $("main").hidden = on;
  $("toggle-board").classList.toggle("active", on);
  if (on) {
    // The columns hold the live streams; this page lets go of its own.
    stream?.close();
    showSide(undefined);
    history.replaceState(null, "", "#board");
  } else if (current) void openSession(current.id);
  else history.replaceState(null, "", "#");
  renderBoard();
  renderList();
}
$("toggle-board").addEventListener("click", () => setBoard(!boardOn));

// A column's own top bar has "open alone" and "remove" buttons; they ask the page around it.
const tellBoard = (what: "open" | "close") => { if (current) parent.postMessage({ ccaas: what, id: current.id }, location.origin); };
$("embed-open").addEventListener("click", () => tellBoard("open"));
$("embed-close").addEventListener("click", () => tellBoard("close"));
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || embedded || !boardOn || typeof e.data?.id !== "string") return;
  const id: string = e.data.id;
  if (e.data.ccaas === "open" && sessions.some((s) => s.id === id)) {
    current = sessions.find((s) => s.id === id);
    setBoard(false);
  } else if (e.data.ccaas === "close" && boardIds.includes(id)) toggleBoardSession(id);
});

// ---------- start ----------

async function start(): Promise<void> {
  await redeemLoginLink();
  try {
    await refreshList();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return;
    throw err;
  }
  $("login").hidden = true;
  $("app").hidden = false;
  showWelcome();
  renderHeader();
  void refreshStatus();
  const wanted = location.hash.slice(1);
  if (wanted === "board" && !embedded) return setBoard(true);
  if (wanted && sessions.some((s) => s.id === wanted)) await openSession(wanted);
}

setInterval(() => {
  if (!$("app").hidden) { void refreshList().catch(() => {}); void refreshStatus(); }
}, 15_000);

// A login link opened in a tab that already shows the login page.
window.addEventListener("hashchange", () => { if (location.hash.startsWith("#login=")) void start(); });

void start();
