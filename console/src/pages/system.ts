// The service itself: whether it can run, how busy it is, its backups, application files
// that could not be read, and the records that deleted applications left behind.
import { get, put } from "../api.js";
import { forgetCalls } from "../data.js";
import { at, go } from "../router.js";
import { button, card, chip, count, facts, h, head, hint, notice, openDialog, table, when } from "../ui.js";
import { sessionColumns } from "./sessions.js";

export async function systemPage(): Promise<Node[]> {
  const [status, backends, { files }, records, loose, backups, now] = await Promise.all([get.status(), get.backends(), get.applications(), get.records(), get.ownSessions(200), get.backups(), get.tasks()]);
  const claude = status.claude ?? {};
  const parts: Node[] = [head({ title: "系统", sub: "CCaaS 自己的状态" })];
  if (!claude.installed) parts.push(notice("bad", "容器里没有 Claude Code，任何调用都跑不了。"));
  else if (!claude.loggedIn) parts.push(notice("bad", "Claude Code 没有登录，任何调用都跑不了。在运行容器的机器上执行 ./ccaas login。"));
  for (const w of status.warnings ?? []) parts.push(notice("warn", String(w)));
  if (status.sandbox && !status.sandbox.on && status.sandbox.problem) parts.push(notice(status.testMode ? "warn" : "bad", `沙箱没有打开：${status.sandbox.problem}${status.testMode ? " 测试模式下应用仍然可以跑。" : " 应用的调用会被拒绝，直到沙箱恢复，见 docs/DEPLOY.md。"}`));
  if (!status.testMode && status.credentialKind === "subscription") parts.push(notice("bad", "没有 API key，也没有打开测试模式，应用的调用会被拒绝。请设置 ANTHROPIC_API_KEY，自己试用可以设 CCAAS_TEST_MODE=1。"));
  const paid: Record<string, string> = { "api-key": "API key，按 token 付费", subscription: "Claude 订阅登录", cloud: "云服务商（Bedrock、Vertex 或 Foundry）" };
  const login: Record<string, string> = { shielded: "由服务器保管，调用读不到", direct: "只有你自己的对话能用，应用的调用读不到", none: "每次调用都能读到（开发环境）" };
  parts.push(h("div", "two",
    card({ title: "能不能跑" }, facts(
      ["Claude 登录", claude.loggedIn ? chip("已登录", "ok") : chip("没有登录", "bad")],
      ["沙箱", status.sandbox?.on ? chip("开着", "ok") : chip("没有打开", status.testMode ? "warn" : "bad")],
      ["应用之间", status.isolation?.clientSpaces ? "互相隔开" : "没有隔开（开发环境）"],
      ["付费方式", paid[status.credentialKind] ?? String(status.credentialKind ?? "")],
      ["登录信息", login[status.isolation?.credential] ?? String(status.isolation?.credential ?? "")],
      ["测试模式", status.testMode ? h("span", null, chip("开着", "warn"), " 应用可以用订阅登录") : "关着"])),
    card({ title: "忙不忙" }, facts(["正在跑", `${now.running} / ${now.limit} 个位子`], ["排队", count(now.queued)], ["CCaaS", `${status.version}，API ${status.apiVersion}`], ["Claude Code", claude.installed ? String(claude.version ?? "已安装") : "没有安装"],
      ["后端", backends.map((b) => b.name).join("、")]))));

  parts.push(card({ title: "备份", sub: backups.keep ? `每天 ${String(backups.hour).padStart(2, "0")}:00 自动做一次（按服务器的时间），留最近 ${backups.keep} 份` : "没有打开自动备份" },
    table<(typeof backups.backups)[number]>([
      { head: "时间", cell: (b) => when(b.createdAt) },
      { head: "方式", cell: (b) => (b.kind === "auto" ? "自动" : "手动") },
      { head: "大小", num: true, cell: (b) => `${(b.bytes / 1024 / 1024).toFixed(1)} MB` },
      { head: "名字", cls: "mono", cell: (b) => b.name },
    ], backups.backups, { empty: "还没有备份。" }),
    h("div", "row", button("现在备份一次", async () => { await put.backup(); go(at.system()); })),
    hint(`备份里有应用、key、调用记录和 credit，没有应用用户的内容。放在服务器的 ${backups.folder}。恢复用 ./ccaas restore <名字>。`)));

  parts.push(card({ title: "应用文件" }, !files?.folder ? hint("没有设置应用文件夹，应用都在控制台或通过 API 登记。")
    : !files.problems.length ? hint(`启动时会从 ${files.folder} 读应用，文件都没有问题。`)
      : table<(typeof files.problems)[number]>([{ head: "文件", cls: "mono", cell: (p) => p.file }, { head: "应用", cell: (p) => p.application ?? "" }, { head: "问题", cls: "wrap", cell: (p) => p.message }], files.problems)));

  parts.push(card({ title: "你自己的对话", sub: "用控制台登录开始的，不属于任何应用" }, table(sessionColumns, loose.sessions, { href: (s) => at.session(s.id), empty: "没有。" })));

  const left = records.filter((r) => !r.registered);
  if (left.length) parts.push(card({ title: "已删除应用留下的记录" }, table<(typeof left)[number]>([
    { head: "应用", cls: "strong", cell: (r) => r.name },
    { head: "", num: true, cell: (r) => button("清掉记录", () => openDialog({
      title: `清掉 ${r.name} 的记录？`, body: [h("p", null, "它的调用记录、credit 和流水会全部删除，不能恢复。")], submit: "清掉", danger: true,
      run: async () => { await put.forget(r.name); forgetCalls(); go(at.system()); },
    }), "text") },
  ], left)));
  return parts;
}
