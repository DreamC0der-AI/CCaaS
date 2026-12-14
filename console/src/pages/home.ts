// The CCaaS level: what the whole service used in tokens, what that costs at each
// model's price, and the applications as the way in. Everything else is inside an application.
import { type Application, get, type PriceLine, put, type RunTotals, type Tokens } from "../api.js";
import { at, go } from "../router.js";
import { button, chip, credits, field, h, head, hint, link, notice, openDialog, section, select, stat, stats, table, textInput, tokens, usd, windowWords, WINDOWS } from "../ui.js";
import { sumTokens } from "./shared.js";

const PRICE_FIELDS: [keyof Omit<PriceLine, "model" | "source">, string][] = [
  ["input", "Input"], ["output", "Output"], ["cacheRead", "Read from cache"], ["cacheWrite5m", "Written to cache, kept 5 minutes"], ["cacheWrite1h", "Written to cache, kept 1 hour"],
];

function priceDialog(line?: PriceLine): void {
  const model = textInput(line?.model ?? "", "for example gemini-3-pro");
  model.disabled = Boolean(line);
  const inputs = PRICE_FIELDS.map(([key, label]) => {
    const i = textInput(line ? String(line[key]) : "");
    i.inputMode = "decimal";
    return { key, label, i };
  });
  openDialog({
    title: line ? `Price of ${line.model}` : "Price of another model",
    body: [
      field("Model", model, line ? undefined : "A model name also covers longer names that start with it."),
      hint("US dollars per million tokens."),
      h("div", "grid2", ...inputs.map(({ label, i }, n) => field(label, i, n > 1 && !line ? "Left empty, it follows from the input price." : undefined))),
    ],
    submit: "Save",
    focus: line ? inputs[0]!.i : model,
    run: async () => {
      if (!model.value.trim()) throw new Error("Enter the model's name.");
      const body: Record<string, number> = {};
      for (const { key, label, i } of inputs) {
        if (!i.value.trim()) continue;
        const n = Number(i.value);
        if (!Number.isFinite(n) || n < 0) throw new Error(`${label}: enter a number of dollars from 0.`);
        body[key] = n;
      }
      await put.price(model.value.trim(), body);
      go(location.hash.slice(1) || "/");
    },
  });
}

export async function homePage(query: URLSearchParams): Promise<Node[]> {
  const days = query.get("days") ?? "7";
  const [{ applications, files }, prices, totals] = await Promise.all([get.applications(), get.prices(), get.runTotals({ days })]);

  // A run names its model with or without a date at its end: the longest price line it starts with is its line.
  const lineOf = (model: string) => prices.filter((p) => model.startsWith(p.model)).sort((a, b) => b.model.length - a.model.length)[0]?.model ?? model;
  const empty = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
  const add = (into: Tokens, t: Tokens) => { for (const k of Object.keys(into) as (keyof Tokens)[]) into[k] += t[k]; };
  interface Sum { runs: number; costUsd: number; charged: number; tokens: Tokens }
  const sumOf = (rows: RunTotals[]): Sum => {
    const s: Sum = { runs: 0, costUsd: 0, charged: 0, tokens: empty() };
    for (const r of rows) { s.runs += r.runs; s.costUsd += r.costUsd; s.charged += r.charged; add(s.tokens, r.tokens); }
    return s;
  };
  const all = sumOf(totals);

  const pick = select(WINDOWS, days, "Time");
  pick.addEventListener("change", () => go(at.home({ days: pick.value === "7" ? undefined : pick.value })));
  const parts: Node[] = [head("Tokens and price", pick)];
  for (const p of files?.problems ?? []) parts.push(notice("warn", `Application file ${p.file}${p.application ? ` (${p.application})` : ""}: ${p.message}`));

  parts.push(stats(
    stat("Tokens used", tokens(sumTokens(all.tokens)), `${tokens(all.tokens.input)} input · ${tokens(all.tokens.output)} output · ${tokens(all.tokens.cacheRead)} read from cache`),
    stat("Cost at API prices", usd(all.costUsd), "tokens times the prices below"),
    stat("Runs", String(all.runs), `${windowWords(days)}, ${applications.length} ${applications.length === 1 ? "application" : "applications"}`),
  ));

  // Every model with a price, and every model that ran without one.
  const models = [...new Set([...prices.map((p) => p.model), ...totals.map((t) => lineOf(t.model))])].sort();
  const modelRows = models.map((model) => ({ model, price: prices.find((p) => p.model === model), sum: sumOf(totals.filter((t) => lineOf(t.model) === model)) }));
  parts.push(section("By model", h("span", "spacer"), button("Add a model", () => priceDialog())));
  parts.push(table<(typeof modelRows)[number]>([
    { head: "Model", cell: (r) => h("div", null, h("strong", null, r.model), r.price?.source === "owner" ? h("div", "hint", "price set by you") : !r.price ? h("div", "hint minus", "no price: its runs count as $0") : null) },
    { head: "Runs", num: true, cell: (r) => String(r.sum.runs) },
    { head: "Input tokens", num: true, cell: (r) => tokens(r.sum.tokens.input) },
    { head: "Output tokens", num: true, cell: (r) => tokens(r.sum.tokens.output) },
    { head: "Read from cache", num: true, cell: (r) => tokens(r.sum.tokens.cacheRead) },
    { head: "Written to cache", num: true, cell: (r) => tokens(r.sum.tokens.cacheWrite5m + r.sum.tokens.cacheWrite1h) },
    { head: "Price, input", num: true, cell: (r) => (r.price ? `$${r.price.input}` : "") },
    { head: "Price, output", num: true, cell: (r) => (r.price ? `$${r.price.output}` : "") },
    { head: "Cost", num: true, cls: "strong", cell: (r) => usd(r.sum.costUsd) },
    { head: "", cell: (r) => h("div", "acts",
      button(r.price ? "Edit price" : "Set price", () => priceDialog(r.price ?? { model: r.model, input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, source: "owner" })),
      r.price?.source === "owner" ? button("Reset", async () => { await put.resetPrice(r.model).catch(() => {}); go(location.hash.slice(1) || "/"); }) : null) },
  ], modelRows));
  parts.push(hint("Prices are US dollars per million tokens. The cost is what the same tokens would cost through the API; on a Claude subscription it is not what you are billed."));

  parts.push(section("Applications", h("span", "spacer"), link(at.newApp(), "New application", "btn primary")));
  const appRows = applications.map((app: Application) => ({ app, sum: sumOf(totals.filter((t) => t.application === app.name)) }));
  parts.push(table<(typeof appRows)[number]>([
    { head: "Application", cell: (r) => h("div", null, link(at.app(r.app.name), r.app.name, "strong"), r.app.title ? h("div", "hint", r.app.title) : null) },
    { head: "Status", cell: (r) => (r.app.enabled ? chip("On", "ok") : chip("Off")) },
    { head: "Requests", num: true, cell: (r) => String(Object.keys(r.app.requests).length) },
    { head: "Runs", num: true, cell: (r) => String(r.sum.runs) },
    { head: "Tokens", num: true, cell: (r) => tokens(sumTokens(r.sum.tokens)) },
    { head: "Cost", num: true, cell: (r) => usd(r.sum.costUsd) },
    { head: "Charged to users", num: true, cell: (r) => h("div", null,
      r.app.creditUsd ? usd(r.sum.charged * r.app.creditUsd) : credits(r.sum.charged, r.app.name),
      h("div", "hint", r.app.creditUsd ? `${credits(r.sum.charged, r.app.name)} at ${usd(r.app.creditUsd)}` : "no rate set, so not in dollars")) },
  ], appRows, { href: (r) => at.app(r.app.name), empty: "No applications yet. Register one to let it send tasks." }));
  parts.push(hint("Users, credit, requests and runs are inside each application. Each application counts in its own credit, so nothing here adds one application's credit to another's."));
  return parts;
}

// Kept next to the home page: the form for a new application is the other way in.
export async function newAppPage(): Promise<Node[]> {
  const prices = await get.prices();
  const name = textInput("", "for example chat-demo");
  const title = textInput("", "optional");
  const domain = textInput("172.16.0.0/12");
  const request = textInput("", "for example reading");
  const model = select(prices.map((p): [string, string] => [p.model, p.model]), prices.find((p) => p.model.includes("haiku"))?.model ?? prices[0]?.model ?? "", "Model");
  const price = textInput("1");
  price.inputMode = "numeric";
  const error = h("p", "error");
  error.hidden = true;
  const save = h("button", "primary", "Register");
  save.type = "submit";
  const form = h("form", "form card",
    h("div", "grid2", field("Name", name, "Small letters, digits and . _ - . It is part of every call and of the credit's name, so it cannot be changed later."), field("Title", title)),
    field("Allowed callers", domain, "Where its calls may come from, separated by commas: IP addresses, ranges such as 10.0.0.0/8, domain names of a deployed site, or * for anywhere. From this machine, calls reach the container as 172.16.0.0/12."),
    h("h2", null, "Its first request"),
    hint("An application needs at least one request. The prompt, tools and limits are set on the request's own page afterwards."),
    h("div", "grid3", field("Request name", request), field("Model", model), field("Price of one call, in credits", price)),
    error, h("div", "dialog-foot", link(at.home(), "Cancel", "btn"), save));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.hidden = true;
    try {
      const credit = Number(price.value);
      if (!request.value.trim()) throw new Error("Give the first request a name.");
      if (!Number.isInteger(credit) || credit < 0) throw new Error("The price is a whole number of credits from 0.");
      const made = await put.newApplication({
        name: name.value.trim(), title: title.value.trim() || undefined, domain: domain.value.split(",").map((s) => s.trim()).filter(Boolean),
        requests: { [request.value.trim()]: { credit, model: model.value, tools: [], limits: { modelCalls: 5, costUsd: 0.05, minutes: 3 } } },
      });
      sessionStorage.setItem("ccaas.newKey", JSON.stringify({ name: made.application.name, key: made.key }));
      go(at.settings(made.application.name));
    } catch (err) { error.textContent = (err as Error).message; error.hidden = false; }
  });
  return [head("New application"), form];
}
