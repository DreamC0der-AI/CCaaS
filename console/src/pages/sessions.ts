// The sessions the owner started without an application, to read. What was said in an
// application's tasks is not here: only the application's own key reads that.
import { api, type Session, type SessionEvent } from "../api.js";
import { at } from "../router.js";
import { endingChip } from "../data.js";
import { card, chip, facts, h, head, hint, link, notice, seconds, shortModel, tokens, usd, when, type Column } from "../ui.js";

export const sessionColumns: Column<Session>[] = [
  { head: "标题", cell: (s) => link(at.session(s.id), s.title, "strong") },
  { head: "最后活动", cell: (s) => when(s.updatedAt) },
  { head: "模型", cell: (s) => shortModel(s.model) },
  { head: "轮次", num: true, cell: (s) => String(s.turns ?? 0) },
  { head: "成本", num: true, cell: (s) => usd(s.totalCostUsd ?? 0) },
  { head: "", cell: (s) => (s.status === "running" ? chip("正在跑", "warn") : "") },
];

// ---------- one session, read only ----------

const pretty = (v: unknown): string => { if (typeof v === "string") return v; try { return JSON.stringify(v, null, 2); } catch { return String(v); } };
const clip = (s: string, n = 6000) => (s.length > n ? `${s.slice(0, n)}\n… （还有 ${s.length - n} 个字符）` : s);

/** A tool call and, once it arrives, what the tool answered: one line that opens. */
function step(name: string, input: unknown): { box: HTMLElement; answer: (text: string, failed: boolean) => void } {
  const box = h("details", "step");
  const brief = typeof input === "object" && input ? Object.values(input as Record<string, unknown>).find((v) => typeof v === "string") as string | undefined : undefined;
  box.append(h("summary", null, h("span", "step-name", name), brief ? h("span", "sub", ` ${brief.slice(0, 120)}`) : ""), h("pre", "code", clip(pretty(input))));
  return { box, answer: (text, failed) => { box.append(h("div", "sub", failed ? "工具出错：" : "工具的回答："), h("pre", "code", clip(text))); if (failed) box.classList.add("bad"); } };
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
      box.append(h("div", "turn-head", h("span", "sub", `提问 · ${when(e.ts)}`)), h("div", "said", h("pre", "plain", clip(said, 20000))));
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
      box.append(h("div", "turn-end", endingChip(String(e.outcome ?? (e.exitCode === 0 ? "completed" : "failed"))),
        h("span", "sub", [
          cost?.modelCalls !== undefined && `${cost.modelCalls} 次模型调用`,
          t && `输入 ${tokens(t.input + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h)} token，输出 ${tokens(t.output)}`,
          cost?.simulatedUsd !== undefined && `${usd(cost.simulatedUsd)}`,
          typeof e.durationMs === "number" && seconds(e.durationMs),
        ].filter(Boolean).join(" · "))));
    } else if (e.type === "blocked") {
      // The sandbox refused a connection of the run (network_blocked): once per address and reason.
      box.append(h("div", "notice warn", `访问被沙箱挡住：${String(e.host)}:${String(e.port)}。${String(e.text ?? e.reason ?? "")}`));
    } else if (e.type === "error" || e.type === "stderr") {
      box.append(h("div", "notice bad", clip(String(e.text ?? e.message ?? e.error ?? e.type), 2000)));
    }
  }
  if (!box.childElementCount) box.append(h("p", "sub", "这个对话还没有内容。"));
  return box;
}

/** One session that belongs to no application. */
export async function sessionPage(id: string): Promise<Node[]> {
  const crumb = [link(at.system(), "系统"), "对话"];
  let got: { session: Session; events: SessionEvent[]; hasMore: boolean };
  try { got = await api("GET", `/sessions/${encodeURIComponent(id)}/events?limit=2000`); }
  catch (err) {
    return [head({ title: "对话", crumb }), notice("info", (err as { status?: number }).status === 403
      ? "这个对话属于一个应用，内容只有应用自己能读。"
      : "这个对话已经不在服务器上了。")];
  }
  const s = got.session;
  return [
    head({ title: s.title, crumb, right: s.status === "running" ? [chip("正在跑", "warn")] : [] }),
    card({ title: "用量" }, facts(["模型", s.model], ["轮次", String(s.turns ?? 0)], ["成本", usd(s.totalCostUsd ?? 0)], ["开始", when(s.createdAt)], ["最后活动", when(s.updatedAt)], ["说明", s.systemPrompt])),
    card({ title: "内容" }, conversation(got.events)),
    ...(got.hasMore ? [hint("只显示前 2,000 条。")] : []),
  ];
}
