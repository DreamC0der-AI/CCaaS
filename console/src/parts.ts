// The parts several pages show: the list of exceptions, the table of tasks, the columns
// per day, and the sums per request type and model.
import type { Run } from "./api.js";
import { type Issue, sumOf, type Task, taskStatus } from "./data.js";
import { at, go, place } from "./router.js";
import { chip, count, dayName, dayStart, h, link, percent, seconds, segments, shortModel, table, tokens, usd, when } from "./ui.js";

export const issueChip = (i: Issue) => (!i.open ? chip("已过去", "ok") : i.level === "bad" ? chip("严重", "bad") : chip("注意", "warn"));

export function issueList(issues: Issue[], empty: string): HTMLElement {
  if (!issues.length) return h("p", "sub", empty);
  return h("div", "issues", ...issues.map((i) => link(at.issue(i.id), h("span", "issue-row", issueChip(i), h("span", null, h("b", null, i.title), h("small", null, i.brief)), h("span", "issue-time", i.time ?? `${when(i.since)}${i.open ? " 起" : ""}`)), "issue")));
}

export function taskTable(tasks: Task[], empty = "没有符合的任务。"): HTMLElement {
  return table<Task>([
    { head: "TaskId", cls: "id", cell: (t) => { const a = link(at.task(t.app, t.id), t.id, "strong"); a.title = t.id; return a; } },
    { head: "开始", cell: (t) => when(t.start) },
    { head: "状态", cell: taskStatus },
    { head: "模型", cell: (t) => [...new Set(t.calls.map((r) => shortModel(r.model)))].join("、") },
    { head: "调用", num: true, cell: (t) => count(t.sum.calls) },
    { head: "token", num: true, cell: (t) => tokens(t.sum.in + t.sum.out) },
    { head: "美元", num: true, cell: (t) => usd(t.sum.usd) },
    { head: "用时", num: true, cell: (t) => seconds(t.busyMs) },
  ], tasks, { href: (t) => at.task(t.app, t.id), empty });
}

/** Calls summed over a name each call has: its request type, its model. */
export function sumTable(title: string, runs: Run[], nameOf: (r: Run) => string, names: string[] = []): HTMLElement {
  const groups = new Map<string, Run[]>(names.map((n) => [n, []]));
  for (const r of runs) { const g = groups.get(nameOf(r)); if (g) g.push(r); else groups.set(nameOf(r), [r]); }
  return table([
    { head: title, cls: "strong", cell: (r) => r.name },
    { head: "调用", num: true, cell: (r) => count(r.sum.calls) },
    { head: "没完成", num: true, cell: (r) => count(r.sum.bad) },
    { head: "输入 token", num: true, cell: (r) => tokens(r.sum.in) },
    { head: "输出 token", num: true, cell: (r) => tokens(r.sum.out) },
    { head: "成本", num: true, cell: (r) => usd(r.sum.usd) },
  ], [...groups].map(([name, g]) => ({ name, sum: sumOf(g) })).sort((a, b) => b.sum.usd - a.sum.usd), { empty: "这段时间没有调用。" });
}

// ---------- the time a page looks at ----------

export const daysOf = (query: URLSearchParams) => (query.get("days") === "30" ? 30 : 7);
/** The switch between 7 and 30 days, which keeps the rest of the address. */
export function daysSwitch(days: number): HTMLElement {
  const { path, query } = place();
  const to = (d: number) => { const q = new URLSearchParams(query); if (d === 7) q.delete("days"); else q.set("days", String(d)); const s = q.toString(); return `/${path.map(encodeURIComponent).join("/")}${s ? `?${s}` : ""}`; };
  return segments("时间", [7, 30].map((d) => ({ to: to(d), text: `最近 ${d} 天`, on: d === days })));
}

// ---------- columns per day ----------

export interface Series { name: string; color: string; values: number[] }
/** One value per day, the oldest first, of what `time` places in a day. */
export function perDay<T>(rows: T[], days: number, time: (row: T) => number, value: (row: T) => number = () => 1): number[] {
  const starts = Array.from({ length: days }, (_, i) => dayStart(days - 1 - i).getTime());
  const out = starts.map(() => 0);
  for (const r of rows) { const t = time(r); for (let i = days - 1; i >= 0; i--) if (t >= starts[i]!) { out[i]! += value(r); break; } }
  return out;
}

const HEIGHT = 144;
export function columns(series: Series[], write: (n: number) => string): HTMLElement {
  const days = series[0]!.values.length;
  const names = Array.from({ length: days }, (_, i) => (i === days - 1 ? "今天" : dayName(dayStart(days - 1 - i))));
  const most = Math.max(...names.map((_, i) => series.reduce((n, s) => n + s.values[i]!, 0)));
  if (most <= 0) return h("p", "sub", "这段时间没有调用。");
  const step = 10 ** Math.floor(Math.log10(most));
  const top = [1, 2, 4, 5, 10].map((k) => k * step).find((n) => n >= most * 0.999) ?? most;
  const block = (cls: string, color: string) => { const i = h("i", cls); i.style.background = color; return i; };
  const tip = h("div", "tip");
  tip.hidden = true;
  const plot = h("div", "plot", ...names.map((name, d) => {
    const column = h("div", "column", ...[...series].reverse().filter((s) => s.values[d]! > 0).map((s) => { const b = block("", s.color); b.style.height = `${Math.max(3, (s.values[d]! / top) * HEIGHT)}px`; return b; }));
    column.addEventListener("pointermove", (e) => {
      tip.textContent = [name, ...series.map((s) => `${s.name} ${write(s.values[d]!)}`)].join("\n");
      tip.hidden = false;
      tip.style.left = `${Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)}px`;
      tip.style.top = `${e.clientY - tip.offsetHeight - 10}px`;
    });
    column.addEventListener("pointerleave", () => { tip.hidden = true; });
    return column;
  }));
  plot.setAttribute("aria-hidden", "true");
  const axis = h("div", "axis", ...[top, top / 2, 0].map((n, i) => { const s = h("span", null, write(n)); s.style.top = `${i * 50}%`; return s; }));
  const data = table([{ head: "日期", cell: (d: number) => names[d]! }, ...series.map((s) => ({ head: s.name, num: true, cell: (d: number) => write(s.values[d]!) }))], names.map((_, i) => i));
  return h("div", "chart",
    series.length > 1 ? h("div", "legend", ...series.map((s) => h("span", null, block("", s.color), s.name))) : null,
    h("div", "chart-box", axis, plot, h("div", "chart-ends", h("span", null, names[0]!), h("span", null, "今天"))),
    h("details", null, h("summary", null, "看数据表"), data), tip);
}

/** The same, small enough for a table row. */
export function sparkline(good: number[], bad: number[]): HTMLElement {
  const most = Math.max(1, ...good.map((g, i) => g + bad[i]!));
  const bar = (n: number, cls: string | null, least: number) => { const u = h("u", cls); u.style.height = `${n ? Math.max(least, (n / most) * 26) : 0}px`; return u; };
  const box = h("span", "spark", ...good.map((g, i) => h("i", null, bar(bad[i]!, "bad", 3), bar(g, null, 1))));
  box.setAttribute("aria-hidden", "true");
  return box;
}

export const completedShare = (tasks: Task[], failed: number) => (tasks.length ? percent(1 - failed / tasks.length) : "–");

/** A search field that leads to an address when it is sent. */
export function searchField(label: string, value: string, to: (text: string) => string): HTMLInputElement {
  const input = h("input", "search");
  input.type = "search";
  input.value = value;
  input.placeholder = label;
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => go(to(input.value.trim())));
  return input;
}
