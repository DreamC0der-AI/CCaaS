// One application: how it runs, its tasks, and where its errors and dollars come from.
// And one task: its calls, by request type and number.
import { get, type Refusal, type Run } from "../api.js";
import { blockedAddresses, endingChip, endingLabel, endOf, health, isBad, issuesOf, limitName, recentCalls, refusalLabel, startOf, sumOf, type Task, taskFailed, tasksOf, taskStatus, tokensIn, tokensOut } from "../data.js";
import { columns, completedShare, daysOf, daysSwitch, issueList, perDay, searchField, sumTable, taskTable } from "../parts.js";
import { at } from "../router.js";
import { button, card, chip, count, dayStart, h, head, hint, link, notice, seconds, segments, shortModel, stat, stats, table, toast, tokens, usd, when } from "../ui.js";
import { cutNotice } from "./home.js";

/** Running or settings: the two views of an application. */
export const views = (name: string, on: "run" | "set") => segments("这个应用的页面", [{ to: at.app(name), text: "运行情况", on: on === "run" }, { to: at.settings(name), text: "设置", on: on === "set" }]);

const STEP = 20;

export async function appPage(name: string, query: URLSearchParams): Promise<Node[]> {
  const days = daysOf(query);
  const show = query.get("show") === "bad" ? "bad" : "all", search = query.get("search") ?? "";
  const [app, calls] = await Promise.all([get.application(name), recentCalls()]);
  const from = dayStart(days - 1).getTime();
  const runs = calls.runs.filter((r) => r.application === name && endOf(r) >= from);
  const tasks = tasksOf(runs), failed = tasks.filter(taskFailed), sum = sumOf(runs), today = app.spentTodayUsd;
  const issues = issuesOf([app], calls), open = issues.filter((i) => i.open), state = health(app, issues);
  const here = (q: Record<string, string | undefined>) => at.app(name, { days: days === 7 ? undefined : String(days), show: show === "all" ? undefined : show, search, ...q });

  const found = tasks.filter((t) => (show === "all" || taskFailed(t) || t.retried || t.blocked) && t.id.toLowerCase().includes(search.toLowerCase()));
  let shown = 10;
  const list = h("div");
  const draw = () => list.replaceChildren(taskTable(found.slice(0, shown), tasks.length ? "没有符合的任务。" : "这段时间没有任务。"),
    found.length > shown ? h("div", "row", button(`再看 ${STEP} 个`, () => { shown += STEP; draw(); }), h("span", "sub", `共 ${count(found.length)} 个`)) : "");
  draw();

  const wrong = [...new Set(runs.filter((r) => isBad(r.outcome)).map((r) => r.outcome))].map((o) => ({ label: endingLabel(o), runs: runs.filter((r) => r.outcome === o) }));
  const blocked = runs.filter((r) => r.blocked?.length);
  if (blocked.length) wrong.push({ label: "访问被挡", runs: blocked });
  return [
    head({ title: app.title || app.name, sub: h("span", null, `${app.name} · `, chip(state.text, state.dot || undefined)), right: [views(name, "run"), daysSwitch(days)] }),
    ...cutNotice(calls),
    ...(app.enabled ? [] : [notice("warn", "这个应用已停用，它的 key 现在不能用。")]),
    ...(open.length ? [card({ title: "现在要看的", sub: `${open.length} 件` }, issueList(open, ""))] : []),
    card({ title: "运行情况", sub: `最近 ${days} 天` },
      stats(stat("任务", count(tasks.length), `${failed.length} 个没完成`), stat("完成率", completedShare(tasks, failed.length), "没有出错的任务占比"),
        stat("token", tokens(sum.in + sum.out), `输入 ${tokens(sum.in)}，输出 ${tokens(sum.out)}`), stat("成本", usd(sum.usd), tasks.length ? `平均每个任务 ${usd(sum.usd / tasks.length)}` : "按 API 价格算"),
        stat("今天已用", usd(today), app.dailyUsd ? `每日上限 ${usd(app.dailyUsd)}` : link(at.settings(name), "没有设每日上限"))),
      columns([{ name: "完成", color: "var(--blue)", values: perDay(tasks.filter((t) => !taskFailed(t)), days, (t) => t.end) }, { name: "没完成", color: "var(--red)", values: perDay(failed, days, (t) => t.end) }], (n) => String(Math.round(n * 10) / 10))),
    card({ title: "任务", sub: "点一行看用量" },
      h("div", "row tools", segments("哪些任务", [{ to: here({ show: undefined }), text: "全部", on: show === "all" }, { to: here({ show: "bad" }), text: "有问题的", on: show === "bad" }]),
        searchField("搜 TaskId", search, (text) => here({ search: text }))), list),
    h("div", "two",
      card({ title: "错误类型", sub: "按调用算" }, table([
        { head: "错误", cls: "strong", cell: (w: { label: string; runs: Run[] }) => w.label },
        { head: "调用", num: true, cell: (w) => count(w.runs.length) },
        { head: "最近一次", cell: (w) => when(w.runs[0]!.ts) },
      ], wrong, { empty: "没有错误。" })),
      card({ title: "按模型" }, sumTable("模型", runs, (r) => shortModel(r.model)))),
    card({ title: "被拒绝的调用", sub: "最近 30 天，没有跑，也不花钱" }, table<Refusal>([
      { head: "原因", cls: "strong", cell: (r) => refusalLabel(r.code) },
      { head: "次数", num: true, cell: (r) => count(r.count) },
      { head: "最近一次", cell: (r) => when(r.lastAt) },
    ], calls.refused.filter((r) => r.application === name), { empty: "没有被拒绝的调用。" })),
    card({ title: "按 request type", sub: "应用登记过的调用方式" }, sumTable("request type", runs, (r) => r.request, Object.keys(app.requests))),
  ];
}

export async function taskPage(name: string, id: string): Promise<Node[]> {
  const [app, usage] = await Promise.all([get.application(name), get.usage(name, id)]);
  const task: Task | undefined = tasksOf((usage?.calls ?? []).map((c): Run => ({ ...c, ts: c.endedAt, application: name, trackId: id, callId: c.callId ?? undefined, durationMs: c.durationMs ?? undefined, cost: c.cost ?? undefined })))[0];
  const live = usage?.running ?? [];
  const crumb = [link(at.app(name), app.title || app.name), "任务"];
  const running = live.length ? chip(`正在跑 ${live.length} 次调用`, "warn") : null;
  if (!task) return [head({ title: id, crumb, sub: running }), notice("info", running ? "第一次调用还没有结束，结束后这里才有用量。" : "没有这个 TaskId 的记录。")];
  const start = task.start, span = Math.max(1, task.end - start);
  // Calls close together lie on one time line; a task that goes on for hours shows only how long each took.
  const line = span <= 30 * 60_000;
  const longest = Math.max(1, ...task.calls.map((r) => r.durationMs ?? 0));
  const bar = (r: Run) => {
    const b = h("span", "bar");
    if (line) b.style.marginLeft = `${((startOf(r) - start) / span) * 100}%`;
    b.style.width = `${Math.max(1, ((r.durationMs ?? 0) / (line ? span : longest)) * 100)}%`;
    return h("span", "bar-line", h("span", null, b), seconds(r.durationMs));
  };
  const said = task.calls.flatMap((r, i) => [
    ...(isBad(r.outcome) ? [`第 ${i + 1} 次调用（${r.request}）：${endingLabel(r.outcome)}${r.overLimit ? `，到了${limitName(r.overLimit)}上限` : ""}。`] : []),
    ...(r.blocked?.length ? [`第 ${i + 1} 次调用（${r.request}）：访问 ${blockedAddresses([r]).join("、")} 被沙箱挡住。`] : []),
  ]);
  const unpriced = [...new Set(task.calls.flatMap((r) => r.cost?.unpriced ?? []))];
  return [
    head({ title: h("span", "id", id), crumb, sub: h("span", null, `${when(start)} · `, running ?? taskStatus(task)), right: [button("复制 TaskId", async () => { await navigator.clipboard.writeText(id); toast("已复制。"); })] }),
    card({ title: "用量" }, stats(stat("token", tokens(task.sum.in + task.sum.out), `输入 ${tokens(task.sum.in)}，输出 ${tokens(task.sum.out)}`), stat("成本", usd(task.sum.usd), "按 API 价格算"),
      stat("用时", seconds(task.busyMs), `${count(task.calls.length)} 次调用`))),
    card({ title: "调用", sub: "只有 request type 的代号，没有内容" }, table<Run>([
      { head: "次序", cell: (r) => String(task.calls.indexOf(r) + 1) },
      { head: "request type", cls: "strong", cell: (r) => r.request },
      ...(task.calls.some((r) => r.callId !== undefined) ? [{ head: "调用编号", cell: (r: Run) => r.callId ?? "" }] : []),
      { head: "模型", cell: (r) => shortModel(r.model) },
      ...(line ? [] : [{ head: "开始", cell: (r: Run) => when(startOf(r)) }]),
      { head: line ? "时间线" : "用时", cls: "bar-cell", cell: bar },
      { head: "输入 token", num: true, cell: (r) => tokens(tokensIn(r.cost?.tokens)) },
      { head: "输出 token", num: true, cell: (r) => tokens(tokensOut(r.cost?.tokens)) },
      { head: "美元", num: true, cell: (r) => usd(r.cost?.simulatedUsd) },
      { head: "结果", cell: (r) => h("span", "pills", endingChip(r.outcome), r.blocked?.length ? chip("访问被挡", "warn") : null) },
    ], task.calls)),
    ...(said.length ? [card({ title: "错误" }, ...said.map((s) => h("p", null, s)))] : []),
    ...(unpriced.length ? [hint(`这些模型没有价格，按 $0 算：${unpriced.join("、")}。`)] : []),
  ];
}
