// One request of an application: what it is, as a form, and whether its price covers
// what its runs cost.
import { type Application, get, put, type RequestDef, type RunSummary } from "../api.js";
import { at, go } from "../router.js";
import { button, checkbox, chip, credits, crumbs, field, h, head, hint, link, notice, openDialog, select, table, textInput, toast, unit, usd, windowWords, WINDOWS } from "../ui.js";
import { runColumns } from "./app.js";
import { costIn, margin, marginCell, runDialog } from "./shared.js";

const number = (text: string, what: string, whole: boolean): number | undefined => {
  if (!text.trim()) return undefined;
  const n = Number(text.replace(/^\$/, ""));
  if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) throw new Error(`${what}: enter a ${whole ? "whole " : ""}number above 0, or leave it empty for no limit.`);
  return n;
};

/** The form of a request. `read()` gives the definition it holds, or throws what is wrong. */
function requestForm(app: Application, def: RequestDef, models: string[], locked: boolean): { box: HTMLElement; read: () => RequestDef } {
  const model = select([...new Set([...models, def.model])].filter(Boolean).map((m): [string, string] => [m, m]), def.model, "Model");
  const price = textInput(String(def.credit));
  price.inputMode = "numeric";
  const priceHelp = h("span");
  const showPrice = () => { const n = Number(price.value); priceHelp.textContent = app.creditUsd && Number.isFinite(n) ? `= ${usd(n * app.creditUsd)} at ${usd(app.creditUsd)} per ${unit(app.name)}` : `in ${unit(app.name)}`; };
  price.addEventListener("input", showPrice);
  showPrice();
  const prompt = h("textarea");
  prompt.rows = 5;
  prompt.value = def.systemPrompt ?? "";
  const toolsKind = select([["none", "No tools"], ["list", "Only the tools listed"], ["any", "Whatever the backend allows"]], def.tools === undefined ? "any" : def.tools.length ? "list" : "none", "Tools");
  const tools = textInput((def.tools ?? []).join(", "), "for example Read, Grep");
  const showTools = () => { tools.hidden = toolsKind.value !== "list"; };
  toolsKind.addEventListener("change", showTools);
  showTools();
  const sub = select([["no", "Not allowed"], ["yes", "Allowed"]], def.subAgents ? "yes" : "no", "Sub-agents");
  const effort = select([["", "The model's default"], ["low", "Low (fastest)"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra high"], ["max", "Max"]], def.effort ?? "", "Thinking effort");
  const calls = textInput(def.limits?.modelCalls ? String(def.limits.modelCalls) : "", "no limit");
  const cost = textInput(def.limits?.costUsd ? String(def.limits.costUsd) : "", "no limit");
  const minutes = textInput(def.limits?.minutes ? String(def.limits.minutes) : "", "no limit");
  const netKind = select([["none", "Only the model"], ["list", "The model and the addresses listed"], ["public", "The public internet (and the addresses listed)"]],
    def.network?.publicInternet ? "public" : def.network?.allow?.length ? "list" : "none", "Network");
  const netList = textInput((def.network?.allow ?? []).join(", "), "for example api.github.com, *.example.com, db.internal:5432");
  const showNet = () => { netList.hidden = netKind.value === "none"; };
  netKind.addEventListener("change", showNet);
  showNet();
  const inputKind = select([["text", "Free text only"], ["format", "An input that fits a format"]], def.input ? "format" : "text", "What a call sends");
  const format = h("textarea", "mono");
  format.rows = 8;
  format.spellcheck = false;
  format.value = def.input ? JSON.stringify(def.input, null, 2) : '{\n  "type": "object",\n  "properties": {},\n  "required": []\n}';
  const freeText = checkbox("Free text is allowed next to the input", def.text !== false);
  const formatBox = h("div", "stack", field("Format of the input", format, "A small part of JSON Schema: type, properties, required, enum, items, minimum, maximum, pattern and a few more."), freeText.box);
  const showFormat = () => { formatBox.hidden = inputKind.value !== "format"; };
  inputKind.addEventListener("change", showFormat);
  showFormat();
  const box = h("div", "card stack",
    h("h2", null, "What it is"),
    h("div", "grid2", field("Model", model, "A request always runs on this one model. A request for another model is another request."), field("Price of one call", price, priceHelp)),
    field("System prompt", prompt, "What the agent is told before every call."),
    h("h2", null, "What it may use"),
    h("div", "grid2", field("Tools", h("div", "stack tight", toolsKind, tools)), field("Sub-agents", sub)),
    field("Network", h("div", "stack tight", netKind, netList),
      "A run reaches nothing but the model unless listed here. A name without a port means ports 80 and 443. A private address (another container, the office network) is reached only by its exact name in the list, even with the public internet on; this machine and cloud metadata never. What is refused shows in the session as network_blocked."),
    h("h2", null, "Limits of one run"),
    h("div", "grid3", field("Model calls", calls), field("Cost in dollars", cost), field("Minutes", minutes)),
    hint("A run that passes a limit is stopped and not charged."),
    h("h2", null, "What a call must send"),
    field("Input", inputKind, "With a format, a call that does not fit is refused before it runs or is charged."),
    formatBox,
  );
  if (locked) for (const c of box.querySelectorAll<HTMLInputElement>("input, select, textarea")) c.disabled = true;
  return {
    box,
    read: () => {
      const credit = Number(price.value);
      if (!Number.isInteger(credit) || credit < 0) throw new Error("The price is a whole number of credits from 0.");
      const out: RequestDef = { credit, model: model.value };
      if (prompt.value.trim()) out.systemPrompt = prompt.value.trim();
      if (toolsKind.value === "none") out.tools = [];
      else if (toolsKind.value === "list") {
        out.tools = tools.value.split(",").map((s) => s.trim()).filter(Boolean);
        if (!out.tools.length) throw new Error("List the tools, or choose No tools.");
      }
      if (sub.value === "yes") out.subAgents = true; else if (def.subAgents !== undefined) out.subAgents = false;
      if (effort.value) out.effort = effort.value as RequestDef["effort"];
      const limits = { modelCalls: number(calls.value, "Model calls", true), costUsd: number(cost.value, "Cost in dollars", false), minutes: number(minutes.value, "Minutes", false) };
      if (Object.values(limits).some((v) => v !== undefined)) out.limits = JSON.parse(JSON.stringify(limits));
      if (netKind.value !== "none") {
        const allow = netList.value.split(",").map((s) => s.trim()).filter(Boolean);
        if (netKind.value === "list" && !allow.length) throw new Error("List the addresses, or choose Only the model.");
        out.network = { ...(allow.length ? { allow } : {}), ...(netKind.value === "public" ? { publicInternet: true } : {}) };
      }
      if (inputKind.value === "format") {
        try { out.input = JSON.parse(format.value); } catch (err) { throw new Error(`The format is not valid JSON: ${(err as Error).message}`); }
        if (!freeText.input.checked) out.text = false;
      }
      return out;
    },
  };
}

/** The same definition as JSON, for whoever would rather write it. */
function jsonForm(def: RequestDef, locked: boolean): { box: HTMLElement; read: () => RequestDef } {
  const area = h("textarea", "mono");
  area.rows = 22;
  area.spellcheck = false;
  area.value = JSON.stringify(def, null, 2);
  area.disabled = locked;
  return {
    box: h("div", "card stack", field("The request as JSON", area, "credit, model, systemPrompt, tools, subAgents, effort, limits (modelCalls, costUsd, minutes), network (allow, publicInternet), input, text.")),
    read: () => { try { return JSON.parse(area.value); } catch (err) { throw new Error(`Not valid JSON: ${(err as Error).message}`); } },
  };
}

/** Price against what the runs cost: the average filled, nine in ten and the highest as marks. */
function priceCard(app: Application, def: RequestDef, s: RunSummary | undefined, days: string): HTMLElement {
  const card = h("div", "card stack", h("h2", null, "Is the price right?"));
  if (!s?.cost) { card.append(hint(`No completed run in the ${windowWords(days)}, so there is no cost to set against the price yet.`)); return card; }
  const rate = app.creditUsd;
  const price = rate ? def.credit * rate : undefined;
  const scale = Math.max(price ?? 0, s.cost.max) * 1.08 || 1;
  const at100 = (usdValue: number) => `${Math.min(100, (usdValue / scale) * 100).toFixed(2)}%`;
  const bar = h("div", "pricebar");
  const fill = h("div", "fill");
  fill.style.width = at100(s.cost.average);
  bar.append(fill);
  const mark = (value: number, cls: string, title: string) => { const m = h("div", `mark ${cls}`); m.style.left = at100(value); m.title = title; bar.append(m); };
  mark(s.cost.p90, "p90", "nine in ten runs cost less");
  mark(s.cost.max, "max", "the highest");
  if (price !== undefined) mark(price, "price", "the price");
  const m = margin(app, def.credit, s.cost.average);
  card.append(
    hint(`${s.completed} completed ${s.completed === 1 ? "run" : "runs"} in the ${windowWords(days)}, ${rate ? `in ${unit(app.name)}` : "in dollars"}`),
    bar,
    h("div", "legend", h("span", null, h("strong", null, costIn(app, s.cost.average)), " average"), h("span", "p90", h("strong", null, costIn(app, s.cost.p90)), " nine in ten under"),
      h("span", "max", h("strong", null, costIn(app, s.cost.max)), " highest"), h("span", "spacer"), rate ? h("span", null, h("strong", null, credits(def.credit, app.name)), " price") : null),
  );
  if (m === undefined) card.append(hint(rate ? "The price is 0, so there is no margin." : h("span", null, `Set what 1 ${unit(app.name)} is worth to compare the price with these costs. `, link(at.settings(app.name), "Settings"))));
  else {
    card.append(h("div", "kv big", h("span", null, "Margin on an average run"), h("strong", null, marginCell(m))));
    card.append(hint(price! < s.cost.average ? "An average run costs more than its price." : price! < s.cost.max ? "The price covers an average run, but not the most expensive one." : "The price covers even the most expensive run."));
  }
  if (def.limits?.costUsd) card.append(hint(`A run that would cost more than ${usd(def.limits.costUsd)} is stopped by the cost limit and not charged.`));
  return card;
}

export async function requestPage(appName: string, requestName: string | undefined, query: URLSearchParams): Promise<Node[]> {
  const days = query.get("days") ?? "7";
  const asJson = query.get("as") === "json";
  const [app, prices] = await Promise.all([get.application(appName), get.prices()]);
  const fresh = requestName === undefined;
  const existing = fresh ? undefined : app.requests[requestName];
  if (!fresh && !existing) return [crumbs(link(at.app(appName), "Overview"), requestName), notice("bad", `${appName} has no request named ${requestName}.`)];
  const filed = app.source === "file";
  const def: RequestDef = existing ?? { credit: 1, model: prices.find((p) => p.model.includes("haiku"))?.model ?? prices[0]?.model ?? "", tools: [], limits: { modelCalls: 5, costUsd: 0.05, minutes: 3 } };
  const form = asJson ? jsonForm(def, filed) : requestForm(app, def, prices.map((p) => p.model), filed);
  const name = textInput("", "for example reading");

  const save = button(fresh ? "Add request" : "Save", async () => {
    const key = fresh ? name.value.trim() : requestName;
    if (!key) throw new Error("Give the request a name.");
    if (fresh && app.requests[key]) throw new Error(`There is already a request named ${key}.`);
    await put.application(app, { requests: { ...app.requests, [key]: form.read() } });
    toast(fresh ? `Request ${key} added.` : "Saved.");
    go(at.request(appName, key, { as: asJson ? "json" : undefined }));
  }, "primary");
  const remove = button("Delete request", () => openDialog({
    title: `Delete the request ${requestName}?`,
    body: [h("p", null, `Calls for ${requestName} are refused from then on. The runs it made stay on record.`)],
    submit: "Delete", danger: true,
    run: async () => { const rest = { ...app.requests }; delete rest[requestName!]; await put.application(app, { requests: rest }); go(at.app(appName)); },
  }));
  const here = (q: Record<string, string | undefined>) => (fresh ? at.newRequest(appName) : at.request(appName, requestName, q));
  const swap = fresh ? null : link(here({ as: asJson ? undefined : "json", days: days === "7" ? undefined : days }), asJson ? "Edit as a form" : "Edit as JSON", "btn");

  const parts: Node[] = [
    crumbs(link(at.app(appName), "Overview"), fresh ? "New request" : requestName),
    head(fresh ? "New request" : requestName, ...(filed ? [chip("defined by a file")] : [swap, fresh || Object.keys(app.requests).length < 2 ? null : remove, save])),
  ];
  if (filed) parts.push(notice("info", `${appName} is defined by a file, so its requests are changed in the file, followed by a restart of CCaaS.`));
  if (fresh) {
    parts.push(h("div", "card stack", field("Name", name, "The name calls use for this request. It cannot be changed later; small letters, digits and - work everywhere.")), form.box);
    return parts;
  }

  const pick = select(WINDOWS, days, "Time");
  pick.addEventListener("change", () => go(here({ as: asJson ? "json" : undefined, days: pick.value === "7" ? undefined : pick.value })));
  const [summary, { runs }] = await Promise.all([get.runSummary(appName, days), get.runs({ application: appName, request: requestName, limit: 8 })]);
  const mine = summary.filter((s) => s.request === requestName);
  const s = mine.find((x) => x.model === def.model);
  const ended = mine.reduce((n, x) => ({ completed: n.completed + x.completed, over: n.over + x.overLimit, other: n.other + x.other }), { completed: 0, over: 0, other: 0 });
  const outcomes = h("div", "card stack", h("div", "section", h("h2", null, "How its runs ended"), h("span", "spacer"), pick),
    h("div", "kv", chip("completed", "ok"), h("span", null, `${ended.completed}, charged ${credits(def.credit, appName)} each`)),
    h("div", "kv", chip("over limit", "warn"), h("span", null, `${ended.over}, not charged`)),
    h("div", "kv", chip("failed, stopped or timed out"), h("span", null, `${ended.other}, not charged`)),
    link(at.runs(appName, { request: requestName, days: days === "7" ? undefined : days }), "See these runs"));
  parts.push(h("div", "two", form.box, h("div", "stack", priceCard(app, def, s, days), outcomes)));
  parts.push(h("div", "section", h("h2", null, "Latest runs"), h("span", "spacer"), link(at.runs(appName, { request: requestName }), "All runs of this request")));
  parts.push(table(runColumns(app, false), runs, { onRow: (r) => runDialog(app, r), empty: "No runs yet." }));
  return parts;
}
