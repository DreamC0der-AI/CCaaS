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
  `/api/sessions/${current!.id}/files/${path.split("/").map(encodeURIComponent).join("/")}${mode ? `?${mode}=1` : ""}`;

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
    if (btn) {
      const old = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = old), 1200);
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
  const btn = el("button", "ghost copy", "Copy");
  btn.addEventListener("click", () => void copy(code, btn));
  if (label ?? lang) wrap.append(el("span", "lang", label ?? lang));
  wrap.append(pre, btn);
  return wrap;
}

// ---------- API ----------

class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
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
  void fetch("/api/health").then((r) => r.json()).then((h) => {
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

async function refreshStatus(): Promise<void> {
  try {
    const s = await api("GET", "/status");
    const c = s.claude;
    models = s.models ?? [];
    connectors = s.connectors ?? [];
    workspaceRoot = s.workspaceRoot ?? workspaceRoot;
    defaults = s.defaults;
    renderPickers();
    const status = $("claude-status");
    const banner = $("banner");
    if (c.loggedIn) {
      status.className = "status ok";
      status.textContent = `Claude Code ${String(c.version ?? "").split(" ")[0]} · logged in`;
      banner.hidden = true;
    } else {
      status.className = "status bad";
      status.textContent = c.installed ? "Claude Code is not logged in" : "Claude Code not found";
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
    const rename = el("button", undefined, "✎");
    rename.title = "Rename";
    rename.addEventListener("click", (e) => { e.stopPropagation(); void renameSession(s); });
    const del = el("button", undefined, "✕");
    del.title = "Delete";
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
  sessions = (await api("GET", "/sessions")).sessions;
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
  $("toggle-files").hidden = !current;
  $("settings-open").hidden = !current;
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
function add(node: HTMLElement): void {
  const stick = nearBottom();
  messages.querySelector(".welcome")?.remove();
  // Keep the streaming draft last.
  if (draft && draft.parentElement === messages && node !== draft) messages.insertBefore(node, draft);
  else messages.append(node);
  if (stick && !replaying) messages.scrollTop = messages.scrollHeight;
}

const SUGGESTIONS = [
  "Write a Python script that prints the first 20 primes, then run it",
  "What tools and software are available in this sandbox?",
  "Summarise the files I attached",
];

function showWelcome(): void {
  const w = el("div", "welcome");
  w.append(el("h2", undefined, "What should Claude Code do?"),
    el("div", undefined, "Each session has its own working folder in the sandbox. Attach files with the ＋ button, or drop or paste them."));
  const row = el("div", "suggest");
  for (const s of SUGGESTIONS) {
    const b = el("button", undefined, s);
    b.addEventListener("click", () => { promptBox.value = s; autosize(); promptBox.focus(); });
    row.append(b);
  }
  w.append(row);
  messages.replaceChildren(w);
}

function markdown(text: string): HTMLElement {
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
  const btn = el("button", "ghost msg-copy", "Copy");
  btn.addEventListener("click", () => void copy(text, btn));
  div.append(btn);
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

/** A page a turn wrote: a compact card that opens the page beside the chat. */
function artifactCard(f: { path: string; size: number }): HTMLElement {
  const card = el("div", "artifact");
  const head = el("div", "artifact-head");
  const open = el("button", "ghost", "Open beside chat");
  const inline = el("button", "ghost", "Show here");
  const tab = el("a", "ghost-link", "New tab");
  tab.href = fileUrl(f.path, "render");
  tab.target = "_blank";
  tab.rel = "noopener noreferrer";
  const name = el("strong", "artifact-name", f.path);
  head.append(el("span", "artifact-icon", "◧"), name, el("span", "chip-size", fmtSize(f.size)), el("span", "spacer"), open, inline, tab);
  card.append(head);
  open.addEventListener("click", () => void openPreview(f.path));
  name.addEventListener("click", () => void openPreview(f.path));
  inline.addEventListener("click", () => {
    const frame = card.querySelector(".html-frame");
    if (frame) frame.remove();
    else card.append(htmlFrame(f.path));
    inline.textContent = frame ? "Show here" : "Hide";
  });
  return card;
}

/** What a turn produced: pictures inline, pages as cards that open beside the chat, other files as chips. */
function outputFiles(list: { path: string; size: number }[]): HTMLElement {
  const box = el("div", "outputs");
  box.append(el("div", "label", `Files from this turn (${list.length})`));
  const chips = el("div", "chips");
  for (const f of list) {
    if (IMAGE.test(f.path)) {
      const img = el("img", "thumb");
      img.src = `${fileUrl(f.path)}?t=${Date.now()}`;
      img.alt = img.title = f.path;
      img.loading = "lazy";
      img.addEventListener("click", () => void openPreview(f.path));
      img.addEventListener("error", () => img.remove());
      box.append(img);
      chips.append(attachmentChip(f));
    } else if (HTML.test(f.path)) box.append(artifactCard(f));
    else chips.append(attachmentChip(f));
  }
  if (chips.children.length) box.append(chips);
  return box;
}

function attachmentChip(a: { path: string; size?: number }): HTMLElement {
  const chip = el("span", "chip");
  chip.append(el("span", undefined, "📄"), el("span", "chip-name", a.path.split("/").pop()));
  if (a.size !== undefined) chip.append(el("span", "chip-size", fmtSize(a.size)));
  chip.title = a.path;
  chip.addEventListener("click", () => void openPreview(a.path));
  return chip;
}

function userMessage(ev: Ev): HTMLElement {
  const div = el("div", "msg user");
  div.append(el("div", "text", ev.text));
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
  return div;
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
  head.append(el("span", "activity-label"), el("span", "activity-state"));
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
    ? `${toolRows.length} action${toolRows.length === 1 ? "" : "s"} · ${names}`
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
    : busy ? "running…"
    : count("failed") ? `${count("failed")} failed`
    : count("denied") ? `${count("denied")} denied`
    : count("stopped") ? "stopped"
    : toolRows.length ? "done" : "";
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
  summary.append(el("span", "tool-name", name), el("span", "tool-brief", brief), el("span", "tool-state", state));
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
  const d = makeRow("tool", block.name, toolBrief(block.name, block.input), "running…");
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
  setState(card, block.is_error ? "failed" : "done", block.is_error ? "failed" : "done");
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
  const allow = el("button", "primary", "Allow");
  allow.addEventListener("click", () => void answer("allow"));
  const deny = el("button", undefined, "Deny");
  deny.addEventListener("click", () => void answer("deny"));
  bar.append(el("span", "ask-text", `Claude wants to use ${ev.toolName}.`), allow);
  if (ev.alwaysRule) {
    const always = el("button", undefined, "Always allow");
    always.title = `Allow, and do not ask again in this session for: ${ev.alwaysRule}`;
    always.addEventListener("click", () => void answer("allow", true));
    bar.append(always);
  }
  bar.append(deny);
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
  if (allowed) setState(card, "", "running…");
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
        const text = markdown(block.text);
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
    const bits = [
      m.is_error ? `Failed (${m.subtype})` : "Done",
      typeof m.duration_ms === "number" ? `${(m.duration_ms / 1000).toFixed(1)}s` : "",
      typeof m.num_turns === "number" ? `${m.num_turns} step${m.num_turns === 1 ? "" : "s"}` : "",
      typeof m.total_cost_usd === "number" ? `$${m.total_cost_usd.toFixed(4)}` : "",
    ].filter(Boolean);
    const div = el("div", `result${m.is_error ? " error" : ""}`, bits.join(" · "));
    if (m.is_error && m.result) div.append(el("div", undefined, String(m.result)));
    add(div);
  }
}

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
    add(userMessage(ev));
    add(promptActions(ev));
    workingNote = "";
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
    if (ev.interrupted) add(el("div", "result", "Stopped."));
    else if (ev.error) add(el("div", "result error", ev.error));
    else if (ev.exitCode !== 0) add(el("div", "result error", `Claude Code exited with code ${ev.exitCode}${ev.signal ? ` (${ev.signal})` : ""}.`));
    const made: { path: string; size: number }[] = Array.isArray(ev.files) ? ev.files : [];
    if (made.length) add(outputFiles(made));
    scheduleFilesRefresh();
    if (!replaying) showTurnOutput(made);
  }
}

/** After a live turn: open the page it wrote beside the chat, or reload the file being viewed. */
function showTurnOutput(made: { path: string }[]): void {
  if (viewing && made.some((f) => f.path === viewing!.path)) return void openPreview(viewing.path, viewing.source);
  const page = made.find((f) => HTML.test(f.path));
  if (page && !viewing && window.innerWidth >= 1100) void openPreview(page.path);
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
  messages.replaceChildren();
  tools.clear();
  asks.clear();
  thinking = undefined;
  setEditing(false);
  group = undefined;
  draft = undefined;
  runningSince = 0;
  workingNote = "";
  clearPending();
  renderList();
  renderHeader();
  showSide(localStorage.getItem("ccaas.files") === "1" && !embedded ? "files" : undefined);

  // One stream replays the stored log and then stays open for live events.
  // EventSource reconnects by itself and sends Last-Event-ID, so nothing is repeated.
  const es = new EventSource(`/api/sessions/${id}/events`);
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
    const chip = el("span", "chip");
    const bar = el("span", "bar");
    const remove = el("button", undefined, "✕");
    remove.type = "button";
    if (file.type.startsWith("image/")) {
      const img = el("img");
      img.src = URL.createObjectURL(file);
      chip.append(img);
    } else chip.append(el("span", undefined, "📄"));
    chip.append(el("span", "chip-name", file.name), el("span", "chip-size", fmtSize(file.size)), remove, bar);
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
      chip.title = entry.path;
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

// ---------- side panel: the file list, and a viewer that shows one file beside the chat ----------

const side = $("side");
const MD = /\.(md|markdown)$/i;
const sideOpen = () => !side.hidden;

function showSide(view: "files" | "viewer" | undefined): void {
  if (!current) view = undefined;
  side.hidden = !view;
  side.classList.toggle("viewing", view === "viewer");
  $("files-view").hidden = view !== "files";
  $("viewer").hidden = view !== "viewer";
  if (view !== "viewer") {
    viewing = undefined;
    $("viewer-body").replaceChildren();
  }
  if (view === "files") void refreshFiles();
}

/** The file list is remembered as open or closed; the viewer opens on demand. */
function setFilesOpen(open: boolean): void {
  localStorage.setItem("ccaas.files", open ? "1" : "0");
  showSide(open ? "files" : undefined);
}

let filesTimer = 0;
function scheduleFilesRefresh(): void {
  if (!sideOpen() || replaying) return;
  clearTimeout(filesTimer);
  filesTimer = window.setTimeout(() => void refreshFiles(), 700);
}

async function refreshFiles(): Promise<void> {
  if (!current) return;
  const id = current.id;
  try {
    const data = await api("GET", `/sessions/${id}/files`);
    if (current?.id !== id) return;
    files = data.files;
    $("files-count").textContent = `${files.length}${data.truncated ? "+" : ""}`;
    renderFiles();
  } catch { /* shown elsewhere */ }
}

function renderFiles(): void {
  const list = $("files-list");
  list.replaceChildren();
  if (!files.length) {
    list.append(el("div", "files-empty", "The working folder is empty. Upload files here, or attach them to a message."));
    return;
  }
  let dir = "";
  for (const f of files) {
    const i = f.path.lastIndexOf("/");
    const d = i < 0 ? "" : f.path.slice(0, i);
    if (d !== dir) { dir = d; if (d) list.append(el("div", "dir", `${d}/`)); }
    const row = el("div", "file");
    const acts = el("span", "acts");
    const dl = el("a", undefined, "⬇");
    dl.href = fileUrl(f.path, "download");
    dl.title = "Download";
    dl.addEventListener("click", (e) => e.stopPropagation());
    const del = el("button", undefined, "✕");
    del.title = "Delete";
    del.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete ${f.path}?`)) return;
      await fetch(fileUrl(f.path), { method: "DELETE" });
      void refreshFiles();
    });
    acts.append(dl, del);
    row.append(el("span", "fname", f.path.slice(i + 1)), el("span", "fsize", fmtSize(f.size)), acts);
    row.title = `${f.path} · ${fmtSize(f.size)} · ${new Date(f.mtime).toLocaleString()}`;
    row.addEventListener("click", () => void openPreview(f.path));
    list.append(row);
  }
}

/** Opens a file from the working folder in the viewer. `source` shows the text of a page instead of rendering it. */
async function openPreview(path: string, source = false): Promise<void> {
  if (!current) return;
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

$("toggle-files").addEventListener("click", () => setFilesOpen(!sideOpen() || Boolean(viewing)));
$("files-close").addEventListener("click", () => setFilesOpen(false));
$("files-refresh").addEventListener("click", () => void refreshFiles());
$("viewer-back").addEventListener("click", () => showSide("files"));
$("viewer-close").addEventListener("click", () => showSide(localStorage.getItem("ccaas.files") === "1" ? "files" : undefined));
$("viewer-refresh").addEventListener("click", () => { if (viewing) void openPreview(viewing.path, viewing.source); });
$("viewer-mode").addEventListener("click", () => { if (viewing) void openPreview(viewing.path, !viewing.source); });
$("files-upload").addEventListener("click", () => $<HTMLInputElement>("files-input").click());
$<HTMLInputElement>("files-input").addEventListener("change", async (e) => {
  const input = e.target as HTMLInputElement;
  const picked = [...(input.files ?? [])];
  input.value = "";
  let done = 0;
  for (const file of picked) {
    try {
      await uploadFile(file, "").promise;
      done++;
    } catch (err) { toast(`${file.name}: ${(err as Error).message}`); }
  }
  if (done) toast(`Uploaded ${done} file${done === 1 ? "" : "s"} to the working folder`);
  void refreshFiles();
});

// The viewer's width: drag its left edge. The pointer is captured, so the drag keeps
// working while the pointer is over the page shown in the viewer.
const resizer = $("side-resize");
const savedWidth = localStorage.getItem("ccaas.sideWidth");
if (savedWidth) side.style.setProperty("--side-w", savedWidth);
resizer.addEventListener("pointerdown", (e) => {
  resizer.setPointerCapture(e.pointerId);
  side.classList.add("resizing");
  e.preventDefault();
});
resizer.addEventListener("pointermove", (e) => {
  if (!resizer.hasPointerCapture(e.pointerId)) return;
  const width = Math.max(320, Math.min(window.innerWidth - e.clientX, window.innerWidth * 0.8));
  side.style.setProperty("--side-w", `${Math.round(width)}px`);
});
resizer.addEventListener("pointerup", () => {
  side.classList.remove("resizing");
  localStorage.setItem("ccaas.sideWidth", side.style.getPropertyValue("--side-w"));
});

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
modelPick.addEventListener("change", () => void pick("model", modelPick.value));
modePick.addEventListener("change", () => void pick("permissionMode", modePick.value));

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

$<HTMLInputElement>("raw").addEventListener("change", (e) => {
  document.body.classList.toggle("show-raw", (e.target as HTMLInputElement).checked);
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

/** The Edit and Retry buttons under the session's last prompt. */
function promptActions(ev: Ev): HTMLElement {
  messages.querySelector(".turn-actions")?.remove();
  const bar = el("div", "turn-actions");
  const edit = el("button", "ghost", "Edit");
  edit.title = "Change this message and send it again";
  edit.addEventListener("click", () => setEditing(true, ev.text));
  const retry = el("button", "ghost", "Retry");
  retry.title = "Send this message again for a new reply";
  retry.addEventListener("click", async () => {
    if (!current) return;
    try { await api("POST", `/sessions/${current.id}/messages`, { retry: true }); }
    catch (err) { toast((err as Error).message); }
  });
  bar.append(edit, retry);
  return bar;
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
  if (!names.length) box.append(el("span", "hint", "None known yet. Connectors of the Claude account are listed here after any session has run once."));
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

// ---------- theme ----------

const THEMES = ["auto", "light", "dark"] as const;
function applyTheme(): void {
  const theme = localStorage.getItem("ccaas.theme") ?? "auto";
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  $("theme").textContent = `Theme: ${theme}`;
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
      const head = el("div", "board-head");
      const open = el("button", "ghost", "Open");
      open.title = "Open this session alone";
      open.addEventListener("click", () => { setBoard(false); void openSession(id); });
      const close = el("button", "ghost", "✕");
      close.title = "Remove from this view";
      close.addEventListener("click", () => toggleBoardSession(id));
      head.append(el("span", "dot"), el("strong", "board-title"), el("span", "spacer"), open, close);
      const frame = el("iframe");
      frame.src = `/?embed=1#${id}`;
      frame.title = s.title;
      col.append(head, frame);
      columns.set(id, col);
    }
    col.querySelector(".board-title")!.textContent = s.title;
    col.querySelector(".dot")!.className = `dot${s.status === "running" ? (s.waiting ? " waiting" : " running") : ""}`;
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
  if (localStorage.getItem("ccaas.files") === "1" && !embedded) setFilesOpen(true);
}

setInterval(() => {
  if (!$("app").hidden) { void refreshList().catch(() => {}); void refreshStatus(); }
}, 15_000);

// A login link opened in a tab that already shows the login page.
window.addEventListener("hashchange", () => { if (location.hash.startsWith("#login=")) void start(); });

void start();
