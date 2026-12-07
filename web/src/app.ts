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
  status: "idle" | "running"; updatedAt: string; lastSeq: number; turns: number; totalCostUsd: number;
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
let previewPath: string | undefined;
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
    const item = el("div", `session-item${s.id === current?.id ? " active" : ""}`);
    const acts = el("span", "acts");
    const rename = el("button", undefined, "✎");
    rename.title = "Rename";
    rename.addEventListener("click", (e) => { e.stopPropagation(); void renameSession(s); });
    const del = el("button", undefined, "✕");
    del.title = "Delete";
    del.addEventListener("click", (e) => { e.stopPropagation(); void deleteSession(s); });
    acts.append(rename, del);
    item.append(el("span", `dot${s.status === "running" ? " running" : ""}`), el("span", "name", s.title), acts);
    item.title = s.title;
    item.addEventListener("click", () => void openSession(s.id));
    list.append(item);
  }
  if (!list.children.length) list.append(el("div", "group", filter ? "No matches" : "No sessions yet"));
}

async function refreshList(): Promise<void> {
  sessions = (await api("GET", "/sessions")).sessions;
  if (current) current = sessions.find((s) => s.id === current!.id) ?? current;
  renderList();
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
    setFilesOpen(false);
  }
  await api("DELETE", `/sessions/${s.id}`);
  await refreshList();
  renderHeader();
}

function renderHeader(): void {
  $("session-title").textContent = current?.title ?? "New session";
  $("toggle-files").hidden = !current;
  $("session-info").textContent = current
    ? [current.model, current.permissionMode, current.totalCostUsd ? `$${current.totalCostUsd.toFixed(2)}` : ""].filter(Boolean).join(" · ")
    : "";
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
  $("working-text").textContent = `${workingNote || "Working"}… ${sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`}`;
}
setInterval(updateWorking, 1000);

// ---------- rendering events ----------

const messages = $("messages");
const nearBottom = () => messages.scrollHeight - messages.scrollTop - messages.clientHeight < 140;
function add(node: HTMLElement, sub = false): void {
  const stick = nearBottom();
  if (sub) node.classList.add("sub");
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

/** What a turn produced: pictures shown inline, HTML pages rendered, other files as chips. */
function outputFiles(list: { path: string; size: number }[]): HTMLElement {
  const box = el("div", "outputs");
  box.append(el("div", "label", `Files from this turn (${list.length})`));
  const chips = el("div", "chips");
  let frames = 0;
  for (const f of list) {
    if (IMAGE.test(f.path)) {
      const img = el("img", "thumb");
      img.src = `${fileUrl(f.path)}?t=${Date.now()}`;
      img.alt = img.title = f.path;
      img.loading = "lazy";
      img.addEventListener("click", () => void openPreview(f.path));
      img.addEventListener("error", () => img.remove());
      box.append(img);
    } else if (HTML.test(f.path) && frames < 2) {
      frames++;
      const card = el("div", "html-card");
      const head = el("div", "html-head");
      const open = el("a", "ghost-link", "Open in new tab");
      open.href = fileUrl(f.path, "render");
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      const dl = el("a", "ghost-link", "Download");
      dl.href = fileUrl(f.path, "download");
      head.append(el("strong", undefined, f.path), el("span", "spacer"), open, dl);
      card.append(head, htmlFrame(f.path));
      box.append(card);
    }
    chips.append(attachmentChip(f));
  }
  box.append(chips);
  return box;
}

function note(summary: string, body?: string): HTMLDetailsElement {
  const d = el("details", "note");
  d.append(el("summary", undefined, summary));
  if (body) d.append(el("pre", undefined, body));
  return d;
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

// --- tool cards ---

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
    link.title = "Open in the Files panel";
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
  const d = el("details", "tool");
  const summary = el("summary");
  summary.append(el("span", "tool-name", block.name), el("span", "tool-brief", toolBrief(block.name, block.input)), el("span", "tool-state", "running…"));
  const body = el("div", "tool-body");
  body.append(...toolInput(block.name, block.input));
  d.append(summary, body);
  if (block.name === "TodoWrite") d.open = true;
  d.dataset.name = block.name;
  tools.set(block.id, d);
  return d;
}

function toolResult(block: any): void {
  const card = tools.get(block.tool_use_id);
  const content = Array.isArray(block.content)
    ? block.content.map((c: any) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n")
    : pretty(block.content ?? "");
  if (!card) return add(note(`Tool result ${block.tool_use_id}`, content));
  card.classList.add(block.is_error ? "failed" : "done");
  card.querySelector(".tool-state")!.textContent = block.is_error ? "failed" : "done";
  if (card.dataset.name === "TodoWrite" && !block.is_error) return;
  const body = card.querySelector(".tool-body")!;
  body.append(el("div", "label", block.is_error ? "Error" : "Output"), el("pre", undefined, content || "(no output)"));
  if (block.is_error) card.open = true;
}

function clearDraft(): void {
  draft?.remove();
  draft = undefined;
}

function renderClaude(m: any): void {
  const sub = Boolean(m.parent_tool_use_id);
  if (m.type === "system") {
    if (m.subtype === "init") {
      const servers = (m.mcp_servers ?? []).map((s: any) => `${s.name} (${s.status})`).join(", ");
      add(note(`Claude Code started · ${m.model ?? "default model"} · ${m.permissionMode ?? ""} · ${(m.tools ?? []).length} tools`,
        `cwd: ${m.cwd}\nsession: ${m.session_id}\nversion: ${m.claude_code_version ?? "?"}\nconnectors: ${servers || "none"}\ntools: ${(m.tools ?? []).join(", ")}`));
    }
    return;
  }
  if (m.type === "assistant") {
    if (!sub) clearDraft();
    for (const block of m.message?.content ?? []) {
      if (block.type === "text" && block.text?.trim()) add(markdown(block.text), sub);
      else if (block.type === "thinking" && block.thinking?.trim()) add(note("Thinking", block.thinking), sub);
      else if (block.type === "tool_use") {
        add(toolCard(block), sub);
        workingNote = `Running ${block.name}`;
      }
    }
    if (m.error) add(el("div", "result error", `Claude Code reported: ${m.error}`));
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

function renderEvent(ev: Ev): void {
  add(el("div", "raw", `#${ev.seq} ${ev.ts} ${JSON.stringify(ev.type === "claude" ? ev.message : ev)}`));
  if (ev.type === "prompt") {
    add(userMessage(ev));
    workingNote = "";
  } else if (ev.type === "claude") renderClaude(ev.message);
  else if (ev.type === "stderr") {
    const d = el("div", "stderr");
    d.append(el("pre", undefined, ev.text));
    add(d);
  } else if (ev.type === "turn_end") {
    clearDraft();
    workingNote = "";
    for (const card of tools.values()) {
      const state = card.querySelector(".tool-state")!;
      if (state.textContent === "running…") state.textContent = "stopped";
    }
    if (ev.interrupted) add(el("div", "result", "Stopped."));
    else if (ev.error) add(el("div", "result error", ev.error));
    else if (ev.exitCode !== 0) add(el("div", "result error", `Claude Code exited with code ${ev.exitCode}${ev.signal ? ` (${ev.signal})` : ""}.`));
    if (Array.isArray(ev.files) && ev.files.length) add(outputFiles(ev.files));
    scheduleFilesRefresh();
  }
}

function renderDelta(d: any): void {
  if (d.parent_tool_use_id) return;
  const e = d.event;
  if (e?.type === "content_block_start" && e.content_block?.type === "thinking") workingNote = "Thinking";
  if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
    workingNote = "Writing";
    if (!draft) {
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
  draft = undefined;
  runningSince = 0;
  workingNote = "";
  clearPending();
  closePreview();
  renderList();
  renderHeader();
  if (filesOpen()) void refreshFiles();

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
    if (!messages.querySelector(".msg, .tool")) showWelcome();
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
  const { session } = await api("POST", "/sessions", {});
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

// ---------- files panel ----------

const filesOpen = () => !$("files").hidden;

function setFilesOpen(open: boolean): void {
  $("files").hidden = !open || !current;
  localStorage.setItem("ccaas.files", open ? "1" : "0");
  if (open && current) void refreshFiles();
}

let filesTimer = 0;
function scheduleFilesRefresh(): void {
  if (!filesOpen() || replaying) return;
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
    const row = el("div", `file${f.path === previewPath ? " active" : ""}`);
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
      if (previewPath === f.path) closePreview();
      void refreshFiles();
    });
    acts.append(dl, del);
    row.append(el("span", "fname", f.path.slice(i + 1)), el("span", "fsize", fmtSize(f.size)), acts);
    row.title = `${f.path} · ${fmtSize(f.size)} · ${new Date(f.mtime).toLocaleString()}`;
    row.addEventListener("click", () => void openPreview(f.path));
    list.append(row);
  }
}

function closePreview(): void {
  previewPath = undefined;
  $("preview").hidden = true;
  $("preview-body").replaceChildren();
  for (const r of document.querySelectorAll(".file.active")) r.classList.remove("active");
}

async function openPreview(path: string, source = false): Promise<void> {
  if (!current) return;
  setFilesOpen(true);
  previewPath = path;
  const body = $("preview-body");
  $("preview-name").textContent = path;
  $<HTMLAnchorElement>("preview-download").href = fileUrl(path, "download");
  $("preview").hidden = false;
  body.replaceChildren(el("div", "info", "Loading…"));
  renderFiles();
  if (IMAGE.test(path)) {
    const img = el("img");
    img.src = `${fileUrl(path)}?t=${Date.now()}`;
    img.alt = path;
    img.addEventListener("error", () => body.replaceChildren(el("div", "info", "This file no longer exists.")));
    body.replaceChildren(img);
    return;
  }
  if (HTML.test(path) && !source) {
    const bar = el("div", "preview-bar");
    const src = el("button", "ghost", "View source");
    src.addEventListener("click", () => void openPreview(path, true));
    const open = el("a", "ghost-link", "Open in new tab");
    open.href = fileUrl(path, "render");
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    bar.append(src, open);
    body.replaceChildren(bar, htmlFrame(path));
    return;
  }
  try {
    const res = await fetch(fileUrl(path));
    if (previewPath !== path) return;
    if (!res.ok) throw new Error(res.status === 404 ? "This file no longer exists." : `HTTP ${res.status}`);
    const size = Number(res.headers.get("Content-Length") ?? 0);
    if (size > 1024 * 1024) throw new Error(`Too large to preview (${fmtSize(size)}). Use Download.`);
    const text = await res.text();
    if (previewPath !== path) return;
    if (text.includes("\u0000")) throw new Error("This looks like a binary file. Use Download.");
    const block = codeBlock(text, langOfPath(path));
    if (HTML.test(path)) {
      const bar = el("div", "preview-bar");
      const back = el("button", "ghost", "View rendered");
      back.addEventListener("click", () => void openPreview(path));
      bar.append(back);
      body.replaceChildren(bar, block);
    } else body.replaceChildren(block);
  } catch (err) {
    if (previewPath === path) body.replaceChildren(el("div", "info", (err as Error).message));
  }
}

$("toggle-files").addEventListener("click", () => setFilesOpen(!filesOpen()));
$("files-close").addEventListener("click", () => setFilesOpen(false));
$("files-refresh").addEventListener("click", () => void refreshFiles());
$("preview-close").addEventListener("click", closePreview);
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

// ---------- actions ----------

$("new-session").addEventListener("click", async () => {
  current = undefined;
  await ensureSession();
});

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
    await api("POST", `/sessions/${session.id}/messages`, { text, attachments: ready.map((p) => p.path) });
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

// ---------- start ----------

async function start(): Promise<void> {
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
  if (wanted && sessions.some((s) => s.id === wanted)) await openSession(wanted);
  if (localStorage.getItem("ccaas.files") === "1") setFilesOpen(true);
}

setInterval(() => {
  if (!$("app").hidden) { void refreshList().catch(() => {}); void refreshStatus(); }
}, 15_000);

void start();
