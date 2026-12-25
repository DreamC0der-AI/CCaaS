// The sessions the owner started without an application, to read. What was said in an
// application's tasks is not here: only the application's own key reads that.
import { api, type Session, type SessionEvent } from "../api.js";
import { at } from "../router.js";
import { ago, chip, crumbs, h, head, hint, link, notice, seconds, shortModel, tokens, usd, when, type Column } from "../ui.js";
import { outcomeChip } from "./shared.js";

export const sessionColumns: Column<Session>[] = [
  { head: "Last active", cell: (s) => { const t = h("span", null, ago(s.updatedAt)); t.title = when(s.updatedAt); return t; } },
  { head: "Title", cls: "strong", cell: (s) => s.title },
  { head: "Model", cell: (s) => shortModel(s.model) },
  { head: "Turns", cls: "num", cell: (s) => String(s.turns ?? 0) },
  { head: "Cost", cls: "num", cell: (s) => usd(s.totalCostUsd ?? 0) },
  { head: "", cell: (s) => (s.status === "running" ? chip("running", "warn") : "") },
];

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

/** One session that belongs to no application. */
export async function sessionPage(id: string): Promise<Node[]> {
  const back = link(at.system(), "System");
  let got: { session: Session; events: SessionEvent[]; hasMore: boolean };
  try { got = await api("GET", `/sessions/${encodeURIComponent(id)}/events?limit=2000`); }
  catch (err) {
    return [crumbs(back, "Session"), notice("info", (err as { status?: number }).status === 403
      ? "This session belongs to an application. What was said in it is read by the application only."
      : "This session is no longer on the server.")];
  }
  const s = got.session;
  const row = (label: string, value: Node | string | undefined | false) => (value ? h("div", "kv", h("span", "hint", label), h("span", null, value)) : null);
  return [
    crumbs(back, s.title),
    head(s.title, s.status === "running" ? chip("running", "warn") : ""),
    h("div", "card kvs",
      row("Model", s.model), row("Turns", String(s.turns ?? 0)), row("Cost at API prices", usd(s.totalCostUsd ?? 0)),
      row("Started", when(s.createdAt)), row("Last active", when(s.updatedAt)),
      row("Instructions", s.systemPrompt ? h("span", "wrap", s.systemPrompt) : undefined),
    ),
    conversation(got.events),
    got.hasMore ? hint("Only the first 2,000 events are shown.") : null,
  ].filter((n): n is HTMLElement => n !== null);
}
