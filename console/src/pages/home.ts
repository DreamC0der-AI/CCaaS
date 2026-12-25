// The first page: what needs a look now, and how each application is doing.
import { type Application, get, put } from "../api.js";
import { endOf, forgetCalls, health, issuesOf, recentCalls, spentToday, sumOf, taskFailed, tasksOf } from "../data.js";
import { completedShare, daysOf, daysSwitch, issueList, perDay, sparkline } from "../parts.js";
import { at, go } from "../router.js";
import { card, chip, count, dayStart, field, h, head, hint, link, notice, select, stat, stats, table, textInput, tokens, usd } from "../ui.js";

/** Said when there are more calls than the page reads, so that no sum passes for the whole. */
export const cutNotice = (c: { runs: unknown[]; total: number }) => (c.total > c.runs.length ? [notice("info", `最近 30 天有 ${count(c.total)} 次调用，这里只算了最新的 ${count(c.runs.length)} 次。`)] : []);

export const todayOfCap = (app: Application, today: number) => h("span", null, app.dailyUsd && today >= app.dailyUsd * 0.8 ? h("span", "minus", usd(today)) : usd(today), app.dailyUsd ? ` / ${usd(app.dailyUsd)}` : " / 没设");

export async function homePage(query: URLSearchParams): Promise<Node[]> {
  const days = daysOf(query);
  const [{ applications, files }, calls, status, now] = await Promise.all([get.applications(), recentCalls(), get.status(), get.tasks()]);
  const from = dayStart(days - 1).getTime();
  const runs = calls.runs.filter((r) => endOf(r) >= from);
  const issues = issuesOf(applications, calls.runs);
  const open = issues.filter((i) => i.open);
  const tasks = tasksOf(runs), failed = tasks.filter(taskFailed).length, sum = sumOf(runs);
  const rows = applications.map((app) => {
    const mine = tasks.filter((t) => t.app === app.name);
    return { app, mine, failed: mine.filter(taskFailed), sum: sumOf(runs.filter((r) => r.application === app.name)), health: health(app, issues), today: spentToday(calls.runs, app.name) };
  });
  const works = status.claude?.installed !== false && status.claude?.loggedIn !== false;
  const parts: Node[] = [head({ title: "总览", sub: `${applications.length} 个应用，${works ? "服务正常运行" : "服务有问题，请看系统页"}`, right: [daysSwitch(days)] }), ...cutNotice(calls)];
  for (const p of files?.problems ?? []) parts.push(notice("warn", `应用文件 ${p.file}${p.application ? `（${p.application}）` : ""}有问题：${p.message}`));
  parts.push(card({ title: "现在要看的", sub: `${open.length} 件`, right: link(at.issues(), "全部异常") }, issueList(open, "没有异常。")));
  parts.push(card({ title: "应用", sub: "点一行看这个应用的任务", right: link(at.newApp(), "登记新应用") }, table<(typeof rows)[number]>([
    { head: "应用", cell: (r) => h("div", null, link(at.app(r.app.name), r.app.title || r.app.name, "strong"), r.app.title ? h("small", null, r.app.name) : null) },
    { head: "状态", cell: (r) => chip(r.health.text, r.health.dot || undefined) },
    { head: "每天的任务", cell: (r) => sparkline(perDay(r.mine.filter((t) => !taskFailed(t)), days, (t) => t.end), perDay(r.failed, days, (t) => t.end)) },
    { head: "任务", num: true, cell: (r) => count(r.mine.length) },
    { head: "完成率", num: true, cell: (r) => completedShare(r.mine, r.failed.length) },
    { head: "token", num: true, cell: (r) => tokens(r.sum.in + r.sum.out) },
    { head: "成本", num: true, cell: (r) => usd(r.sum.usd) },
    { head: "今天 / 每日上限", num: true, cell: (r) => todayOfCap(r.app, r.today) },
  ], rows, { href: (r) => at.app(r.app.name), empty: "还没有应用。登记一个，它才能发任务。" })));
  parts.push(h("div", "two",
    card({ title: "合计", sub: `最近 ${days} 天`, right: link(at.cost(), "成本和模型价格") }, stats(stat("任务", count(tasks.length), `${failed} 个没完成`), stat("成本", usd(sum.usd), "按 API 价格算"))),
    card({ title: "服务", right: link(at.system(), "系统") }, stats(stat("正在跑", `${now.running} / ${now.limit}`, "个位子在用"), stat("排队", count(now.queued), "个在等"))),
  ));
  return parts;
}

export async function newAppPage(): Promise<Node[]> {
  const prices = await get.prices();
  const name = textInput("", "例如 chat-demo");
  const title = textInput("", "例如 聊天演示");
  const domain = textInput("172.16.0.0/12");
  const cap = textInput("", "例如 10");
  cap.inputMode = "decimal";
  const request = textInput("", "例如 chat");
  const model = select(prices.map((p): [string, string] => [p.model, p.model]), prices.find((p) => p.model.includes("haiku"))?.model ?? prices[0]?.model ?? "", "模型");
  const each = textInput("0.05");
  each.inputMode = "decimal";
  const error = h("p", "error");
  error.hidden = true;
  const save = h("button", "primary", "登记并生成 key");
  save.type = "submit";
  const form = h("form", null,
    h("div", "two",
      card({ title: "接入" }, field("代号", name, "小写字母、数字和 . _ -，之后不能改。"), field("名字", title, "只在控制台里显示。"),
        field("从哪里调用", domain, "IP、地址段或域名，用逗号隔开。从这台机器调用，地址是 172.16.0.0/12。")),
      card({ title: "花费上限" }, field("每天最多花（美元）", cap, "必填。到了就拒绝新的调用，直到第二天。"))),
    card({ title: "第一个 request type", sub: "没登记的调用，CCaaS 直接拒绝" },
      h("div", "grid3", field("代号", request), field("模型", model), field("每次调用最多花（美元）", each)),
      hint("提示词、工具和能访问的地址，登记以后在这个 request type 的页面里填。")),
    error, h("div", "row", save, link(at.home(), "取消", "btn")));
  const dollars = (input: HTMLInputElement, what: string) => { const n = Number(input.value.trim().replace(/^\$/, "")); if (!Number.isFinite(n) || n <= 0) throw new Error(`${what}：请填一个大于 0 的数。`); return n; };
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.hidden = true;
    save.disabled = true;
    try {
      const daily = dollars(cap, "每天最多花"), costUsd = dollars(each, "每次调用最多花");
      if (!request.value.trim()) throw new Error("请填第一个 request type 的代号。");
      const made = await put.newApplication({
        name: name.value.trim(), title: title.value.trim() || undefined, domain: domain.value.split(",").map((s) => s.trim()).filter(Boolean),
        // The price in credits is the application's business and leaves CCaaS with the balances; until then 0 charges nobody.
        requests: { [request.value.trim()]: { credit: 0, model: model.value, tools: [], limits: { modelCalls: 5, costUsd, minutes: 3 } } },
      });
      sessionStorage.setItem("ccaas.newKey", JSON.stringify({ name: made.application.name, key: made.key }));
      try { await put.dailyCap(made.application.name, daily); }
      catch (err) { sessionStorage.setItem("ccaas.newKeyNote", `应用已登记，但是每日上限没有存上：${(err as Error).message}`); }
      forgetCalls();
      go(at.settings(made.application.name));
    } catch (err) { error.textContent = (err as Error).message; error.hidden = false; } finally { save.disabled = false; }
  });
  return [head({ title: "登记新应用", sub: "登记以后拿到一个 key，应用用它发任务" }), form];
}
