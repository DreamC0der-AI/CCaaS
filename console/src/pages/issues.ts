// The exceptions of every application, and one of them with its tasks.
import { get } from "../api.js";
import { type Issue, issuesOf, recentCalls, tasksOf } from "../data.js";
import { issueChip, issueList, taskTable } from "../parts.js";
import { at } from "../router.js";
import { button, card, h, head, hint, link, notice, toast, when } from "../ui.js";
import { cutNotice } from "./home.js";

const read = async () => { const [{ applications }, calls] = await Promise.all([get.applications(), recentCalls()]); return { calls, applications, issues: issuesOf(applications, calls) }; };

export async function issuesPage(): Promise<Node[]> {
  const { issues, calls } = await read();
  const open = issues.filter((i) => i.open), past = issues.filter((i) => !i.open);
  return [head({ title: "异常", sub: "同一个应用、同一个 request type 的同一种错误并成一条" }), ...cutNotice(calls),
    card({ title: "还没解决", sub: `${open.length} 件` }, issueList(open, "没有异常。")),
    card({ title: "已过去", sub: `最近 30 天，${past.length} 件` }, issueList(past, "没有。"))];
}

export async function issuePage(id: string): Promise<Node[]> {
  const { issues, calls, applications } = await read();
  const i: Issue | undefined = issues.find((x) => x.id === id);
  const crumb = [link(at.issues(), "异常")];
  if (!i) return [head({ title: "没有这条异常", crumb }), notice("info", "它可能已经超过 30 天，或者应用已经删除。")];
  // The tasks it touched, whole: what else ran in them shows whether they came right.
  const touched = new Set(i.runs.map((r) => r.trackId));
  const tasks = tasksOf(calls.runs.filter((r) => r.application === i.app && touched.has(r.trackId)));
  const app = applications.find((a) => a.name === i.app)!;
  const limited = i.request !== undefined && app.requests[i.request] && i.id.includes("~over_limit~") || i.id.includes("~blocked~") && i.request !== undefined && app.requests[i.request];
  return [
    head({ title: i.title, sub: i.time ?? `${when(i.since)}${i.open ? " 起" : `，最后一次 ${when(i.last)}`}`, crumb, right: [issueChip(i)] }),
    h("div", "two",
      card({ title: "怎么回事" }, h("p", null, i.why), h("p", "note", i.brief)),
      card({ title: "该做什么" }, h("p", null, i.todo), h("div", "row",
        link(at.app(i.app), "打开这个应用", "btn primary"),
        limited ? link(at.request(i.app, i.request!), `看 ${i.request} 的设置`, "btn") : null,
        i.id.endsWith("~cap") || i.id.includes("~refused~") ? link(at.settings(i.app), "看应用的设置", "btn") : null,
        tasks.length ? button("复制 TaskId", async () => { await navigator.clipboard.writeText(tasks.map((t) => t.id).join("\n")); toast(`复制了 ${tasks.length} 个 TaskId。`); }, "btn") : null))),
    ...(tasks.length ? [card({ title: "涉及的任务", sub: `${tasks.length} 个` }, taskTable(tasks.slice(0, 200)), tasks.length > 200 ? hint("只列出最新的 200 个，复制会复制全部。") : null)] : []),
    hint(`判断规则：${i.rule}`),
  ];
}
