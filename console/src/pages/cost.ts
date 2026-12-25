// What everything cost, per day, application and model, and the prices it is counted at.
import { get, type PriceLine, put } from "../api.js";
import { costOf, endOf, forgetCalls, recentCalls, spentToday, sumOf, tokensIn, tokensOut } from "../data.js";
import { columns, daysOf, daysSwitch, perDay } from "../parts.js";
import { at, go } from "../router.js";
import { button, card, count, dayStart, field, h, head, hint, link, openDialog, percent, stat, stats, table, textInput, tokens, usd } from "../ui.js";
import { cutNotice, todayOfCap } from "./home.js";

const FIELDS: [keyof Omit<PriceLine, "model" | "source">, string][] = [["input", "输入"], ["output", "输出"], ["cacheRead", "读缓存"], ["cacheWrite5m", "写缓存，留 5 分钟"], ["cacheWrite1h", "写缓存，留 1 小时"]];
const again = () => { forgetCalls(); go(location.hash.slice(1)); };

function priceDialog(line?: PriceLine): void {
  const model = textInput(line?.model ?? "", "例如 gemini-3-pro");
  model.disabled = Boolean(line);
  const inputs = FIELDS.map(([key, label]) => { const i = textInput(line ? String(line[key]) : ""); i.inputMode = "decimal"; return { key, label, i }; });
  openDialog({
    title: line ? `${line.model} 的价格` : "加一个模型的价格",
    body: [field("模型", model, line ? undefined : "名字以它开头的模型也用这个价格。"), hint("每百万 token 多少美元。"),
      h("div", "grid2", ...inputs.map(({ label, i }, n) => field(label, i, n > 1 && !line ? "留空就按输入价格算。" : undefined)))],
    submit: "保存", focus: line ? inputs[0]!.i : model,
    run: async () => {
      if (!model.value.trim()) throw new Error("请填模型的名字。");
      const body: Record<string, number> = {};
      for (const { key, label, i } of inputs) {
        if (!i.value.trim()) continue;
        const n = Number(i.value);
        if (!Number.isFinite(n) || n < 0) throw new Error(`${label}：请填 0 或更大的数。`);
        body[key] = n;
      }
      await put.price(model.value.trim(), body);
      again();
    },
  });
}

const COLORS = ["var(--blue)", "var(--c2)", "var(--c3)"];

export async function costPage(query: URLSearchParams): Promise<Node[]> {
  const days = daysOf(query);
  const [{ applications }, prices, calls] = await Promise.all([get.applications(), get.prices(), recentCalls()]);
  const from = dayStart(days - 1).getTime();
  const runs = calls.runs.filter((r) => endOf(r) >= from), all = sumOf(runs);
  const rows = applications.map((app) => ({ app, runs: runs.filter((r) => r.application === app.name) })).map((r) => ({ ...r, sum: sumOf(r.runs) })).sort((a, b) => b.sum.usd - a.sum.usd);
  const perApp = (r: (typeof rows)[number]) => perDay(r.runs, days, endOf, costOf);
  // Three colours tell applications apart; the ones after the third cost least and share a grey. The order is by name, so that a colour stays with its application.
  const own = rows.slice(0, 3).sort((a, b) => a.app.name.localeCompare(b.app.name)), others = rows.slice(3);
  const series = [...own.map((r, i) => ({ name: r.app.title || r.app.name, color: COLORS[i]!, values: perApp(r) })),
    ...(others.length ? [{ name: others.length === 1 ? others[0]!.app.title || others[0]!.app.name : `其他 ${others.length} 个`, color: "var(--mut)", values: others.map(perApp).reduce((a, b) => a.map((n, i) => n + b[i]!)) }] : [])];
  // A call names its model with or without a date at its end: the longest price line it starts with is its line.
  const lineOf = (model: string) => prices.filter((p) => model.startsWith(p.model)).sort((a, b) => b.model.length - a.model.length)[0]?.model ?? model;
  const models = [...new Set([...prices.map((p) => p.model), ...runs.map((r) => lineOf(r.model))])].sort().map((model) => {
    const mine = runs.filter((r) => lineOf(r.model) === model);
    return { model, price: prices.find((p) => p.model === model), calls: mine.length, usd: mine.reduce((n, r) => n + costOf(r), 0), in: mine.reduce((n, r) => n + tokensIn(r.cost?.tokens), 0), out: mine.reduce((n, r) => n + tokensOut(r.cost?.tokens), 0) };
  }).sort((a, b) => b.usd - a.usd);
  return [
    head({ title: "成本和模型价格", sub: "成本按 API 价格算，用订阅登录时不等于实际账单", right: [daysSwitch(days)] }), ...cutNotice(calls),
    card({ title: "合计", sub: `最近 ${days} 天` },
      stats(stat("成本", usd(all.usd), "所有应用"), stat("token", tokens(all.in + all.out), `输入 ${tokens(all.in)}，输出 ${tokens(all.out)}`), stat("今天", usd(applications.reduce((n, a) => n + spentToday(calls.runs, a.name), 0)), "所有应用")),
      series.length ? columns(series, usd) : null),
    card({ title: "按应用" }, table<(typeof rows)[number]>([
      { head: "应用", cell: (r) => link(at.app(r.app.name), r.app.title || r.app.name, "strong") },
      { head: "调用", num: true, cell: (r) => count(r.sum.calls) },
      { head: "token", num: true, cell: (r) => tokens(r.sum.in + r.sum.out) },
      { head: "成本", num: true, cell: (r) => usd(r.sum.usd) },
      { head: "占比", num: true, cell: (r) => (all.usd ? percent(r.sum.usd / all.usd) : "") },
      { head: "今天 / 每日上限", num: true, cell: (r) => todayOfCap(r.app, spentToday(calls.runs, r.app.name)) },
    ], rows, { href: (r) => at.app(r.app.name), empty: "还没有应用。" })),
    card({ title: "按模型", sub: "价格是每百万 token 的输入和输出", right: button("加一个模型", () => priceDialog(), "text") }, table<(typeof models)[number]>([
      { head: "模型", cell: (m) => h("div", null, h("b", null, m.model), m.price?.source === "owner" ? h("small", null, "你改过价格") : !m.price ? h("small", "minus", "没有价格，按 $0 算") : null) },
      { head: "调用", num: true, cell: (m) => count(m.calls) },
      { head: "输入 token", num: true, cell: (m) => tokens(m.in) },
      { head: "输出 token", num: true, cell: (m) => tokens(m.out) },
      { head: "成本", num: true, cell: (m) => usd(m.usd) },
      { head: "价格", num: true, cell: (m) => (m.price ? `$${m.price.input} / $${m.price.output}` : "") },
      { head: "", num: true, cell: (m) => h("span", "acts",
        button(m.price ? "改价格" : "设价格", () => priceDialog(m.price ?? { model: m.model, input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, source: "owner" }), "text"),
        m.price?.source === "owner" ? button("恢复原价", async () => { await put.resetPrice(m.model); again(); }, "text") : null) },
    ], models)),
    hint("输入 token 包括读缓存和写缓存的。"),
  ];
}
