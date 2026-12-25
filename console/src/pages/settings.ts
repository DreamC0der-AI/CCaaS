// One application's settings: who may call it, its request types, its daily limit, its
// keys, and deleting it. Credit is the application's business: only for an application whose
// balances CCaaS still keeps, a panel is the one place to give some.
import { type Application, get, put, type RequestDef } from "../api.js";
import { forgetCalls, health, issuesOf, recentCalls } from "../data.js";
import { at, go } from "../router.js";
import { button, card, checkbox, chip, dayName, facts, field, h, head, hint, link, notice, openDialog, showSecret, shortModel, table, textInput, toast, usd } from "../ui.js";
import { views } from "./app.js";

/** What a request type may reach on the network, in a few words. */
export const reach = (r: RequestDef) => [r.network?.publicInternet ? "整个公网" : "", ...(r.network?.allow ?? [])].filter(Boolean).join("、") || "不能访问";
const limitsOf = (r: RequestDef) => [r.limits?.costUsd && usd(r.limits.costUsd), r.limits?.minutes && `${r.limits.minutes} 分钟`, r.limits?.modelCalls && `${r.limits.modelCalls} 次模型调用`].filter(Boolean).join("，");

const listOf = (text: string) => text.split(",").map((s) => s.trim()).filter(Boolean);

function creditDialog(app: Application, take: boolean): void {
  const user = textInput("", "应用给这个用户的编号");
  const amount = textInput("", "例如 50");
  amount.inputMode = "numeric";
  const note = textInput("", "可以不填");
  openDialog({
    title: take ? "收回 credit" : "加 credit", body: [field("用户编号", user), field("多少 credit", amount, take ? "最多收回还没用掉的。" : undefined), field("备注", note)], submit: take ? "收回" : "加上", focus: user,
    run: async () => {
      const n = Number(amount.value), token = user.value.trim();
      if (!token) throw new Error("请填用户编号。");
      if (!Number.isInteger(n) || n <= 0) throw new Error("请填一个大于 0 的整数。");
      await put.credit(app.name, token, take ? -n : n, note.value.trim() || undefined);
      toast(take ? `收回了 ${n} credit。` : `加了 ${n} credit。`);
    },
  });
}

export async function settingsPage(name: string): Promise<Node[]> {
  const [app, calls] = await Promise.all([get.application(name), recentCalls()]);
  const filed = app.source === "file";
  const state = health(app, issuesOf([app], calls));
  const again = () => { forgetCalls(); go(at.settings(name)); };

  // The key of an application that was just registered is shown here, once.
  const made = sessionStorage.getItem("ccaas.newKey"), note = sessionStorage.getItem("ccaas.newKeyNote");
  if (made) {
    sessionStorage.removeItem("ccaas.newKey");
    sessionStorage.removeItem("ccaas.newKeyNote");
    try { const { name: n, key } = JSON.parse(made); if (n === name && key) showSecret(`${name} 的 key`, "应用每次调用时，用它做 Bearer token。", key); } catch { /* nothing to show */ }
  }

  const title = textInput(app.title ?? "", "只在控制台里显示");
  const domain = textInput(app.domain.join(", "));
  const origins = textInput((app.origins ?? []).join(", "), "没有");
  const enabled = checkbox("启用。关掉以后，它的 key 不能用。", app.enabled);
  if (filed) for (const c of [title, domain, origins, enabled.input]) c.disabled = true;
  const save = button("保存", async () => {
    await put.application(app, { title: title.value.trim() || undefined, enabled: enabled.input.checked, domain: listOf(domain.value), origins: listOf(origins.value) });
    toast("已保存。");
    again();
  }, "primary");
  const cap = textInput(app.dailyUsd ? String(app.dailyUsd) : "", "没有设");
  cap.inputMode = "decimal";
  const saveCap = button("保存上限", async () => {
    const text = cap.value.trim().replace(/^\$/, ""), n = Number(text);
    if (text && (!Number.isFinite(n) || n <= 0)) throw new Error("请填一个大于 0 的数，留空就是没有上限。");
    await put.dailyCap(name, text ? n : null);
    toast(text ? `每天最多花 ${usd(n)}。` : "每日上限已去掉。");
    again();
  }, "primary");
  const newKey = (what: string, warning: string, run: () => Promise<{ key: string }>, shown: string) => button(what, () => openDialog({
    title: `${what}？`, body: [h("p", null, warning)], submit: "生成 key", run: async () => { const { key } = await run(); again(); showSecret(what, shown, key); },
  }));

  const parts: Node[] = [head({ title: app.title || app.name, sub: h("span", null, `${app.name} · `, chip(state.text, state.dot || undefined)), right: [views(name, "set")] })];
  if (note) parts.push(notice("warn", note));
  if (filed) parts.push(notice("info", app.fileMissing ? "登记这个应用的文件已经不在了。它还按原来的样子工作，可以在这里删除。" : "这个应用登记在文件里。名字、来源地址、request type 和 key 在文件里改，改完重启 CCaaS。每日上限在这里改。"));
  parts.push(h("div", "two",
    card({ title: "接入" }, facts(["代号", app.name], ["登记于", dayName(new Date(app.createdAt))]), field("名字", title), field("从哪里调用", domain, "IP、地址段或域名，用逗号隔开。* 是任何地方。"), field("哪些网页可以直接调用", origins, "网页的域名，用逗号隔开。只从服务器调用就留空。"), enabled.box,
      h("div", "row", filed ? null : save, filed ? null : newKey("换一个 key", "现在的 key 马上失效，用它的程序都要换成新的。任务不受影响。", () => put.newKey(name), "应用每次调用时，用它做 Bearer token。"))),
    card({ title: "花费上限", sub: "按应用算" }, field("每天最多花（美元）", cap, "到了就拒绝新的调用，直到第二天（按服务器的时间）。"), h("div", "row", saveCap),
      hint("每次调用的上限在各个 request type 里设。"))));

  const types = Object.entries(app.requests).map(([code, def]) => ({ code, def }));
  parts.push(card({ title: "request type", sub: "没登记的调用，CCaaS 直接拒绝" }, table<(typeof types)[number]>([
    { head: "代号", cell: (r) => link(at.request(name, r.code), r.code, "strong") },
    { head: "模型", cell: (r) => shortModel(r.def.model) },
    { head: "工具", cls: "wrap", cell: (r) => (r.def.tools === undefined ? "没有限制" : r.def.tools.join("、") || "没有") },
    { head: "能访问的地址", cls: "wrap", cell: (r) => reach(r.def) },
    { head: "每次调用的上限", cell: (r) => limitsOf(r.def) || h("span", "minus", "没有") },
  ], types, { href: (r) => at.request(name, r.code) }),
  filed ? null : h("div", "row", link(at.newRequest(name), "加一个 request type", "btn")),
  h("p", "note", "提示词跟着 request type 登记，这里只显示代号，不显示内容。")));

  if (app.balances !== "application") parts.push(card({ title: "credit", sub: "临时保留，余额搬到应用以后去掉" },
    hint("这里只能给用户加或收回 credit，不显示谁有多少。新的 request type 不收 credit。"),
    h("div", "row", button("加 credit", () => creditDialog(app, false)), button("收回 credit", () => creditDialog(app, true)),
      filed ? null : button("改每次收多少 credit", () => {
        const inputs = types.map((r) => { const i = textInput(String(r.def.credit)); i.inputMode = "numeric"; return { ...r, i }; });
        openDialog({ title: "每次调用收多少 credit", body: inputs.map((r) => field(r.code, r.i)), submit: "保存", run: async () => {
          const requests = { ...app.requests };
          for (const { code, def, i } of inputs) { const n = Number(i.value); if (!i.value.trim() || !Number.isInteger(n) || n < 0) throw new Error(`${code}：请填 0 或更大的整数。`); requests[code] = { ...def, credit: n }; }
          await put.application(app, { requests });
          toast("已保存。");
          again();
        } });
      }),
      newKey(app.topupTokenId ? "换充值 key" : "生成充值 key", app.topupTokenId ? "现在的充值 key 马上失效。" : "只给应用自己的服务器用：收款以后加 credit。", () => put.newTopupKey(name), "它只能加 credit 和查余额。"),
      app.topupTokenId ? button("去掉充值 key", () => openDialog({ title: "去掉充值 key？", body: [h("p", null, "应用的服务器不能再加 credit，直到生成新的。")], submit: "去掉", danger: true, run: async () => { await put.removeTopupKey(name); again(); } })) : null)));

  if (!filed || app.fileMissing) parts.push(card({ title: "删除应用" }, hint("key 马上失效，任务一起删除。调用记录留着，可以在系统页清掉。"),
    h("div", "row", button("删除应用", () => openDialog({ title: `删除 ${name}？`, body: [h("p", null, "它的 key 马上失效，正在跑的任务会停掉，任务的内容会删除，不能恢复。")], submit: "删除", danger: true,
      run: async () => { await put.deleteApplication(name); forgetCalls(); go(at.home()); } }), "danger-line"))));
  return parts;
}
