// One request type of an application, as a form: its model, what it may use, and its
// limits. Its prompt and its input format belong to the application's business: the form
// says whether there is one and can replace it, and does not show it.
import { get, put, type RequestDef } from "../api.js";
import { forgetCalls } from "../data.js";
import { at, go } from "../router.js";
import { button, card, field, h, head, notice, openDialog, select, textInput, toast } from "../ui.js";

const number = (text: string, what: string, whole: boolean): number | undefined => {
  if (!text.trim()) return undefined;
  const n = Number(text.trim().replace(/^\$/, ""));
  if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) throw new Error(`${what}：请填大于 0 的${whole ? "整数" : "数"}，留空就是没有上限。`);
  return n;
};
const listOf = (text: string) => text.split(",").map((s) => s.trim()).filter(Boolean);

/** Something registered that is not shown: it stays as it is until replaced or taken away. */
function hidden(label: string, has: boolean, rows: number, help: string, locked: boolean): { box: HTMLElement; read: () => string | null | undefined } {
  const kind = select(has ? [["keep", "已登记，保持不变"], ["new", "换成新的"], ["none", "去掉"]] : [["keep", "没有"], ["new", "填一个"]], "keep", label);
  const area = h("textarea");
  area.rows = rows;
  area.setAttribute("aria-label", `${label}的内容`);
  area.hidden = true;
  area.disabled = kind.disabled = locked;
  kind.addEventListener("change", () => { area.hidden = kind.value !== "new"; });
  return {
    box: h("div", "field", h("span", "field-label", label), kind, area, h("span", "sub", help)),
    read: () => { if (kind.value === "keep") return undefined; if (kind.value === "none") return null; if (!area.value.trim()) throw new Error(`${label}：请填内容，或者选保持不变。`); return area.value.trim(); },
  };
}

export async function requestPage(appName: string, code: string | undefined): Promise<Node[]> {
  const [app, prices] = await Promise.all([get.application(appName), get.prices()]);
  const crumb = [h("a", null, app.title || app.name), "request type"];
  (crumb[0] as HTMLAnchorElement).href = `#${at.settings(appName)}`;
  const fresh = code === undefined;
  const existing = !fresh && Object.hasOwn(app.requests, code) ? app.requests[code] : undefined;
  if (!fresh && !existing) return [head({ title: code, crumb }), notice("bad", `${appName} 没有登记这个 request type。`)];
  const filed = app.source === "file";
  const def: RequestDef = existing ?? { credit: 0, model: prices.find((p) => p.model.includes("haiku"))?.model ?? prices[0]?.model ?? "", tools: [], limits: { modelCalls: 5, costUsd: 0.05, minutes: 3 } };

  const name = textInput("", "例如 summarize");
  const model = select([...new Set([...prices.map((p) => p.model), def.model])].filter(Boolean).map((m): [string, string] => [m, m]), def.model, "模型");
  const effort = select([["", "模型默认"], ["low", "低（最快）"], ["medium", "中"], ["high", "高"], ["xhigh", "很高"], ["max", "最高"]], def.effort ?? "", "思考程度");
  const toolsKind = select([["none", "不用工具"], ["list", "只用列出的工具"], ["any", "没有限制"]], def.tools === undefined ? "any" : def.tools.length ? "list" : "none", "工具");
  const tools = textInput((def.tools ?? []).join(", "), "例如 Read, Grep");
  tools.setAttribute("aria-label", "工具的名字");
  const sub = select([["no", "不允许"], ["yes", "允许"]], def.subAgents ? "yes" : "no", "子 agent");
  const netKind = select([["none", "只能访问模型"], ["list", "模型和列出的地址"], ["public", "整个公网，加上列出的地址"]], def.network?.publicInternet ? "public" : def.network?.allow?.length ? "list" : "none", "能访问的地址");
  const net = textInput((def.network?.allow ?? []).join(", "), "例如 api.github.com, *.example.com, db.internal:5432");
  net.setAttribute("aria-label", "地址");
  const showLists = () => { tools.hidden = toolsKind.value !== "list"; net.hidden = netKind.value === "none"; };
  toolsKind.addEventListener("change", showLists);
  netKind.addEventListener("change", showLists);
  showLists();
  const cost = textInput(def.limits?.costUsd ? String(def.limits.costUsd) : "", "没有上限");
  const minutes = textInput(def.limits?.minutes ? String(def.limits.minutes) : "", "没有上限");
  const calls = textInput(def.limits?.modelCalls ? String(def.limits.modelCalls) : "", "没有上限");
  for (const i of [cost, minutes, calls]) i.inputMode = "decimal";
  const prompt = hidden("提示词", Boolean(def.systemPrompt), 8, "不显示已登记的内容，只能换掉。", filed);
  const format = hidden("输入格式", Boolean(def.input), 10, "JSON Schema 的一部分。不符合格式的调用会被拒绝。", filed);
  if (filed) for (const c of [model, effort, toolsKind, tools, sub, netKind, net, cost, minutes, calls]) c.disabled = true;

  const read = (): RequestDef => {
    // Everything the form does not show stays as it was: the credit, and what `text` says.
    const out: RequestDef = { ...def, model: model.value };
    if (effort.value) out.effort = effort.value as RequestDef["effort"]; else delete out.effort;
    if (toolsKind.value === "any") delete out.tools;
    else { out.tools = toolsKind.value === "list" ? listOf(tools.value) : []; if (toolsKind.value === "list" && !out.tools.length) throw new Error("请列出工具，或者选不用工具。"); }
    if (sub.value === "yes") out.subAgents = true; else if (def.subAgents !== undefined) out.subAgents = false;
    const limits = { modelCalls: number(calls.value, "模型调用次数", true), costUsd: number(cost.value, "花费", false), minutes: number(minutes.value, "时间", false) };
    if (Object.values(limits).some((v) => v !== undefined)) out.limits = JSON.parse(JSON.stringify(limits)); else delete out.limits;
    if (netKind.value === "none") delete out.network;
    else {
      const allow = listOf(net.value);
      if (netKind.value === "list" && !allow.length) throw new Error("请列出地址，或者选只能访问模型。");
      out.network = { ...(allow.length ? { allow } : {}), ...(netKind.value === "public" ? { publicInternet: true } : {}) };
    }
    const newPrompt = prompt.read(), newFormat = format.read();
    if (newPrompt === null) delete out.systemPrompt; else if (newPrompt !== undefined) out.systemPrompt = newPrompt;
    if (newFormat === null) { delete out.input; delete out.text; }
    else if (newFormat !== undefined) { try { out.input = JSON.parse(newFormat); } catch (err) { throw new Error(`输入格式不是正确的 JSON：${(err as Error).message}`); } }
    return out;
  };
  const save = button(fresh ? "登记" : "保存", async () => {
    const key = fresh ? name.value.trim() : code;
    if (!key) throw new Error("请填代号。");
    if (fresh && Object.hasOwn(app.requests, key)) throw new Error(`已经有叫 ${key} 的 request type。`);
    await put.application(app, { requests: { ...app.requests, [key]: read() } });
    toast(fresh ? `登记了 ${key}。` : "已保存。");
    go(fresh ? at.settings(appName) : at.request(appName, key));
  }, "primary");
  const remove = fresh || filed || Object.keys(app.requests).length < 2 ? null : button("删除", () => openDialog({
    title: `删除 ${code}？`, body: [h("p", null, "之后这种调用会被拒绝。以前的调用记录还在。")], submit: "删除", danger: true,
    run: async () => { const rest = { ...app.requests }; delete rest[code]; await put.application(app, { requests: rest }); forgetCalls(); go(at.settings(appName)); },
  }), "danger-line");

  return [
    head({ title: fresh ? "加一个 request type" : code, crumb }),
    ...(filed ? [notice("info", "这个应用登记在文件里，request type 在文件里改，改完重启 CCaaS。")] : []),
    h("div", "two",
      card({ title: "用什么跑" }, fresh ? field("代号", name, "应用调用时用的名字，之后不能改。") : null, field("模型", model, "同一个 request type 只用一个模型。"), field("思考程度", effort)),
      card({ title: "每次调用的上限", sub: "到了就停掉这次调用" }, field("最多花（美元）", cost), field("最多跑（分钟）", minutes), field("最多调用模型（次）", calls))),
    h("div", "two",
      card({ title: "允许什么" }, field("工具", h("div", "stack", toolsKind, tools)), field("子 agent", sub),
        field("能访问的地址", h("div", "stack", netKind, net), "不写端口就是 80 和 443。内网地址要写全名才能访问。")),
      card({ title: "应用登记的内容", sub: "只能换，不显示" }, prompt.box, format.box)),
    filed ? h("span") : h("div", "row foot", save, remove),
  ];
}
