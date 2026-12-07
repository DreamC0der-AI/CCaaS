// CCaaS web client. Talks only to the public HTTP API (see docs/API.md).
import DOMPurify from "dompurify";
import { marked } from "marked";

interface Session {
  id: string; title: string; cwd: string; model?: string; permissionMode: string;
  status: "idle" | "running"; updatedAt: string; lastSeq: number; turns: number; totalCostUsd: number;
}
interface Ev { seq: number; ts: string; type: string; [k: string]: any }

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
const tools = new Map<string, HTMLDetailsElement>();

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

function renderList(): void {
  const list = $("session-list");
  list.replaceChildren();
  for (const s of sessions) {
    const item = el("button", `session-item${s.id === current?.id ? " active" : ""}`);
    item.append(el("span", `dot${s.status === "running" ? " running" : ""}`), el("span", "name", s.title));
    item.title = s.title;
    item.addEventListener("click", () => void openSession(s.id));
    list.append(item);
  }
}

async function refreshList(): Promise<void> {
  sessions = (await api("GET", "/sessions")).sessions;
  if (current) current = sessions.find((s) => s.id === current!.id) ?? current;
  renderList();
}

function renderHeader(): void {
  $("session-title").textContent = current?.title ?? "No session selected";
  $("delete-session").hidden = !current;
  $("session-info").textContent = current
    ? [current.model, current.permissionMode, current.totalCostUsd ? `$${current.totalCostUsd.toFixed(4)}` : ""].filter(Boolean).join(" · ")
    : "";
  const running = current?.status === "running";
  $("send").hidden = running;
  $("stop").hidden = !running;
  document.title = current ? `${current.title} · CCaaS` : "CCaaS";
}

// ---------- rendering events ----------

const messages = $("messages");
const nearBottom = () => messages.scrollHeight - messages.scrollTop - messages.clientHeight < 120;
function add(node: HTMLElement, sub = false): void {
  const stick = nearBottom();
  if (sub) node.classList.add("sub");
  // Keep the streaming draft last.
  if (draft && draft.parentElement === messages && node !== draft) messages.insertBefore(node, draft);
  else messages.append(node);
  if (stick) messages.scrollTop = messages.scrollHeight;
}

const pretty = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

function markdown(text: string): HTMLElement {
  const div = el("div", "msg assistant");
  div.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: false }) as string);
  for (const a of div.querySelectorAll("a")) { a.target = "_blank"; a.rel = "noopener noreferrer"; }
  return div;
}

function note(summary: string, body?: string): HTMLDetailsElement {
  const d = el("details", "note");
  d.append(el("summary", undefined, summary));
  if (body) d.append(el("pre", undefined, body));
  return d;
}

function toolBrief(input: any): string {
  if (!input || typeof input !== "object") return "";
  const v = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt;
  return typeof v === "string" ? v.replace(/\s+/g, " ").slice(0, 200) : "";
}

function toolCard(block: any): HTMLDetailsElement {
  const d = el("details", "tool");
  const summary = el("summary");
  summary.append(el("span", "tool-name", block.name), el("span", "tool-brief", toolBrief(block.input)), el("span", "tool-state", "running…"));
  const body = el("div", "tool-body");
  body.append(el("div", "label", "Input"), el("pre", undefined, pretty(block.input)));
  d.append(summary, body);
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
  const body = card.querySelector(".tool-body")!;
  body.append(el("div", "label", block.is_error ? "Error" : "Output"), el("pre", undefined, content || "(no output)"));
}

function clearDraft(): void {
  draft?.remove();
  draft = undefined;
}

function renderClaude(m: any): void {
  const sub = Boolean(m.parent_tool_use_id);
  if (m.type === "system") {
    if (m.subtype === "init") {
      add(note(`Claude Code started · ${m.model ?? "default model"} · ${m.permissionMode ?? ""} · ${(m.tools ?? []).length} tools`,
        `cwd: ${m.cwd}\nsession: ${m.session_id}\nversion: ${m.claude_code_version ?? "?"}\ntools: ${(m.tools ?? []).join(", ")}`));
    }
    return;
  }
  if (m.type === "assistant") {
    if (!sub) clearDraft();
    for (const block of m.message?.content ?? []) {
      if (block.type === "text" && block.text?.trim()) add(markdown(block.text), sub);
      else if (block.type === "thinking" && block.thinking?.trim()) add(note("Thinking", block.thinking), sub);
      else if (block.type === "tool_use") add(toolCard(block), sub);
    }
    if (m.error) add(el("div", "result error", `Claude Code reported: ${m.error}`));
    return;
  }
  if (m.type === "user") {
    const content = m.message?.content;
    if (Array.isArray(content)) for (const block of content) if (block.type === "tool_result") toolResult(block);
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
  if (ev.type === "prompt") add(el("div", "msg user", ev.text));
  else if (ev.type === "claude") renderClaude(ev.message);
  else if (ev.type === "stderr") {
    const d = el("div", "stderr");
    d.append(el("pre", undefined, ev.text));
    add(d);
  } else if (ev.type === "turn_end") {
    clearDraft();
    for (const card of tools.values()) {
      const state = card.querySelector(".tool-state")!;
      if (state.textContent === "running…") state.textContent = "stopped";
    }
    if (ev.interrupted) add(el("div", "result", "Stopped."));
    else if (ev.error) add(el("div", "result error", ev.error));
    else if (ev.exitCode !== 0) add(el("div", "result error", `Claude Code exited with code ${ev.exitCode}${ev.signal ? ` (${ev.signal})` : ""}.`));
  }
}

function renderDelta(d: any): void {
  if (d.parent_tool_use_id) return;
  const e = d.event;
  if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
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
  renderList();
  renderHeader();

  // One stream replays the stored log and then stays open for live events.
  // EventSource reconnects by itself and sends Last-Event-ID, so nothing is repeated.
  const es = new EventSource(`/api/sessions/${id}/events`);
  stream = es;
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
    if (!messages.querySelector(".msg, .tool")) {
      messages.prepend(el("div", "empty", "Send a message to start this session."));
    }
    messages.scrollTop = messages.scrollHeight;
  });
  es.addEventListener("deleted", () => { es.close(); void refreshList(); });
  es.onerror = () => {
    // A 401 or a deleted session closes the stream for good; check which.
    if (es.readyState === EventSource.CLOSED) void refreshList().catch(() => {});
  };
  $<HTMLTextAreaElement>("prompt").focus();
}

// ---------- actions ----------

$("new-session").addEventListener("click", async () => {
  const { session } = await api("POST", "/sessions", {});
  sessions.unshift(session);
  await openSession(session.id);
});

$("delete-session").addEventListener("click", async () => {
  if (!current || !confirm(`Delete "${current.title}" and its workspace files?`)) return;
  const id = current.id;
  stream?.close();
  await api("DELETE", `/sessions/${id}`);
  current = undefined;
  history.replaceState(null, "", "#");
  messages.replaceChildren(el("div", "empty", "Create a session, or pick one on the left."));
  await refreshList();
  renderHeader();
});

$("session-title").addEventListener("dblclick", async () => {
  if (!current) return;
  const title = prompt("Session title", current.title);
  if (title?.trim()) await api("PATCH", `/sessions/${current.id}`, { title });
});

const promptBox = $<HTMLTextAreaElement>("prompt");
const autosize = () => {
  promptBox.style.height = "auto";
  promptBox.style.height = `${Math.min(promptBox.scrollHeight, 220)}px`;
};
promptBox.addEventListener("input", autosize);
promptBox.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $<HTMLFormElement>("composer").requestSubmit();
  }
});

$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = promptBox.value.trim();
  if (!text) return;
  if (!current) {
    const { session } = await api("POST", "/sessions", {});
    sessions.unshift(session);
    await openSession(session.id);
  }
  if (current!.status === "running") return;
  messages.querySelector(".empty")?.remove();
  try {
    await api("POST", `/sessions/${current!.id}/messages`, { text });
    promptBox.value = "";
    autosize();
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
  renderHeader();
  void refreshStatus();
  const wanted = location.hash.slice(1);
  if (wanted && sessions.some((s) => s.id === wanted)) await openSession(wanted);
}

setInterval(() => {
  if (!$("app").hidden) { void refreshList().catch(() => {}); void refreshStatus(); }
}, 15_000);

void start();
