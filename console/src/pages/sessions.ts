// Sessions: the conversations behind an application's runs, to read. A session is one
// track id: every request an application sent with it, what Claude did, and what it answered.
// Nothing here writes: work starts only from an application.
import { api, get, type Application, type Session, type SessionEvent } from "../api.js";
import { at, go } from "../router.js";
import { ago, chip, crumbs, h, head, hint, link, notice, seconds, shortModel, table, textInput, tokens, usd, when, type Column } from "../ui.js";
import { outcomeChip } from "./shared.js";

const LIMIT = 200;

export const sessionColumns = (app: Application | undefined): Column<Session>[] => [
  { head: "Last active", cell: (s) => { const t = h("span", null, ago(s.updatedAt)); t.title = when(s.updatedAt); return t; } },
  { head: app ? "Track id" : "Title", cls: app ? "mono strong" : "strong", cell: (s) => s.trackId ?? s.title },
  ...(app ? [
    { head: "User", cls: "mono", cell: (s: Session) => s.userToken ?? "" },
    { head: "Last request", cell: (s: Session) => s.request ?? "" },
  ] : []),
  { head: "Model", cell: (s) => shortModel(s.model) },
  { head: "Turns", cls: "num", cell: (s) => String(s.turns ?? 0) },
  { head: "Cost", cls: "num", cell: (s) => usd(s.totalCostUsd ?? 0) },
  { head: "", cell: (s) => (s.status === "running" ? chip("running", "warn") : "") },
];

export async function sessionsPage(name: string, query: URLSearchParams): Promise<Node[]> {
  const search = (query.get("search") ?? "").trim();
  const [app, page] = await Promise.all([get.application(name), get.sessions(name, LIMIT)]);
  const needle = search.toLowerCase();
  const rows = needle ? page.sessions.filter((s) => `${s.trackId ?? ""} ${s.userToken ?? ""} ${s.title}`.toLowerCase().includes(needle)) : page.sessions;
  const box = textInput(search, "User token or track id");
  box.type = "search";
  box.classList.add("search");
  box.setAttribute("aria-label", "User token or track id");
  box.addEventListener("change", () => go(at.sessions(name, { search: box.value.trim() })));
  return [
    head("Sessions"),
    h("div", "bar", box, h("span", "spacer"), h("span", "hint", `${rows.length} ${rows.length === 1 ? "session" : "sessions"}${page.nextCursor ? ` of the latest ${LIMIT}` : ""}`)),
    table(sessionColumns(app), rows, { href: (s) => at.session(name, s.id), empty: search ? "No session matches." : "No sessions yet. One appears when the application sends its first request." }),
    hint("A session is the conversation behind one track id: every request the application sent with it and what Claude answered. A row opens it to read. Sessions cannot be started or changed here; work starts only from the application. Cost is in dollars at API prices."),
  ];
}

// ---------- one session, read only ----------

const pretty = (v: unknown): string => { if (typeof v === "string") return v; try { return JSON.stringify(v, null, 2); } catch { return String(v); } };
const clip = (s: string, n = 6000) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);

/** A tool call and, once it arrives, what the tool answered: one line that opens. */
function step(name: string, input: unknown): { box: HTMLElement; answer: (text: string, failed: boolean) => void } {
  const box = h("details", "step");
  const brief = typeof input === "object" && input ? Object.values(input as Record<string, unknown>).find((v) => typeof v === "string") as string | undefined : undefined;
  box.append(h("summary", null, h("span", "step-name", name), brief ? h("span", "hint", ` ${brief.slice(0, 120)}`) : ""), h("pre", "code", clip(pretty(input))));
  return { box, answer: (text, failed) => { box.append(h("div", "hint", failed ? "The tool failed:" : "The tool answered:"), h("pre", "code", clip(text))); if (failed) box.classList.add("bad"); } };
}

function toolText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? String((c as { text?: unknown }).text ?? "") : `[${(c as { type?: string })?.type ?? "content"}]`)).join("\n");
  return pretty(content);
}

/** The events of a session as a conversation: each request, the steps Claude took, its reply, and how the turn ended. */
export function conversation(events: SessionEvent[]): HTMLElement {
  const box = h("div", "talk");
  const steps = new Map<string, ReturnType<typeof step>>();
  for (const e of events) {
    if (e.type === "prompt") {
      const said = e.text ? String(e.text) : e.input !== undefined ? pretty(e.input) : "";
      box.append(h("div", "turn-head", h("span", "hint", `Request${e.request ? ` ${e.request}` : ""} · ${when(e.ts)}`)), h("div", "said", h("pre", "plain", clip(said, 20000))));
    } else if (e.type === "claude") {
      const m = e.message as { type?: string; message?: { content?: unknown } } | undefined;
      const content = Array.isArray(m?.message?.content) ? (m!.message!.content as Record<string, unknown>[]) : [];
      if (m?.type === "assistant") {
        for (const c of content) {
          if (c.type === "text" && String(c.text ?? "").trim()) box.append(h("div", "reply", h("pre", "plain", String(c.text))));
          else if (c.type === "tool_use") { const s = step(String(c.name ?? "tool"), c.input); steps.set(String(c.id), s); box.append(s.box); }
        }
      } else if (m?.type === "user") {
        for (const c of content) if (c.type === "tool_result") steps.get(String(c.tool_use_id))?.answer(toolText(c.content), c.is_error === true);
      }
    } else if (e.type === "turn_end") {
      const cost = e.cost as { modelCalls?: number; simulatedUsd?: number; tokens?: { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number } } | undefined;
      const t = cost?.tokens;
      box.append(h("div", "turn-end", outcomeChip(String(e.outcome ?? (e.exitCode === 0 ? "completed" : "failed"))),
        h("span", "hint", [
          cost?.modelCalls !== undefined && `${cost.modelCalls} model ${cost.modelCalls === 1 ? "call" : "calls"}`,
          t && `${tokens(t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h)} tokens in, ${tokens(t.output)} out`,
          cost?.simulatedUsd !== undefined && `${usd(cost.simulatedUsd)} at API prices`,
          typeof e.durationMs === "number" && seconds(e.durationMs),
        ].filter(Boolean).join(" · "))));
    } else if (e.type === "blocked") {
      // The sandbox refused a connection of the run (network_blocked): once per address and reason.
      box.append(h("div", "notice warn", `Network blocked: ${String(e.host)}:${String(e.port)}. ${String(e.text ?? e.reason ?? "")}`));
    } else if (e.type === "error" || e.type === "stderr") {
      box.append(h("div", "notice bad", clip(String(e.text ?? e.message ?? e.error ?? e.type), 2000)));
    }
  }
  if (!box.childElementCount) box.append(h("p", "hint", "Nothing was said in this session yet."));
  return box;
}

/** One session. `name`: the application it is read under; none for a session that belongs to no application. */
export async function sessionPage(name: string | undefined, id: string): Promise<Node[]> {
  const back = name ? link(at.sessions(name), "Sessions") : link(at.system(), "System");
  let got: { session: Session; events: SessionEvent[]; hasMore: boolean };
  try { got = await api("GET", `/sessions/${encodeURIComponent(id)}/events?limit=2000`); }
  catch { return [crumbs(back, "Session"), notice("info", "This session is no longer on the server. Its runs and what they cost are still in the record of runs.")]; }
  const s = got.session;
  if ((s.application ?? undefined) !== name) return [crumbs(back, "Session"), notice("bad", name ? `This session does not belong to ${name}.` : "This session belongs to an application; open it there.")];
  const row = (label: string, value: Node | string | undefined | false) => (value ? h("div", "kv", h("span", "hint", label), h("span", null, value)) : null);
  return [
    crumbs(back, s.trackId ?? s.title),
    head(s.trackId ?? s.title, s.status === "running" ? chip("running", "warn") : ""),
    h("div", "card kvs",
      row("User", name && s.userToken ? link(at.user(name, s.userToken), s.userToken) : undefined),
      row("Last request", name && s.request ? link(at.request(name, s.request), s.request) : undefined),
      row("Model", s.model), row("Turns", String(s.turns ?? 0)), row("Cost at API prices", usd(s.totalCostUsd ?? 0)),
      row("Started", when(s.createdAt)), row("Last active", when(s.updatedAt)),
      row("Instructions", s.systemPrompt ? h("span", "wrap", s.systemPrompt) : undefined),
      row("Runs", name && s.trackId ? link(at.runs(name, { search: s.trackId, days: "0" }), "the runs of this track id") : undefined),
    ),
    conversation(got.events),
    got.hasMore ? hint("Only the first 2,000 events are shown.") : null,
  ].filter((n): n is HTMLElement => n !== null);
}
