// One application's first page: what its runs cost against what its users were charged,
// its requests with their prices, and its latest runs.
import { type Application, get, type Run, type RunSummary } from "../api.js";
import { at, go } from "../router.js";
import { button, credits, h, head, hint, link, notice, percent, section, seconds, select, stat, stats, table, tokens, unit, usd, when, windowWords, WINDOWS } from "../ui.js";
import { costIn, creditDialog, margin, marginCell, modelCell, outcomeChip, runDialog, sumTokens } from "./shared.js";

export const runColumns = (app: Application, withRequest = true) => [
  { head: "When", cell: (r: Run) => when(r.ts) },
  ...(withRequest ? [{ head: "Request", cell: (r: Run) => (app.requests[r.request] ? link(at.request(app.name, r.request), r.request) : r.request) }] : []),
  { head: "User token", cell: (r: Run) => link(at.user(app.name, r.userToken), r.userToken, "mono") },
  { head: "Result", cell: (r: Run) => outcomeChip(r.outcome, r.overLimit) },
  { head: "Took", num: true, cell: (r: Run) => seconds(r.durationMs) },
  { head: "Tokens", num: true, cell: (r: Run) => (r.cost?.tokens ? tokens(sumTokens(r.cost.tokens)) : "") },
  { head: "Cost", num: true, cell: (r: Run) => costIn(app, r.cost?.simulatedUsd) },
  { head: "Charged", num: true, cell: (r: Run) => credits(r.charged, app.name) },
];

export async function appPage(name: string, query: URLSearchParams): Promise<Node[]> {
  const days = query.get("days") ?? "7";
  const [app, summary, totals, held, ledger, { runs }] = await Promise.all([
    get.application(name), get.runSummary(name, days), get.runTotals({ application: name, days }),
    get.users({ application: name, sort: "recent", limit: 1, offset: 0, days }), get.ledgerTotals({ application: name, days }),
    get.runs({ application: name, limit: 8 }),
  ]);
  const sum = totals.reduce((s, t) => ({ runs: s.runs + t.runs, completed: s.completed + t.completed, over: s.over + t.overLimit, timed: s.timed + t.timedOut, charged: s.charged + t.charged, usd: s.usd + t.costUsd, tokens: s.tokens + sumTokens(t.tokens) }),
    { runs: 0, completed: 0, over: 0, timed: 0, charged: 0, usd: 0, tokens: 0 });
  const m = margin(app, sum.charged, sum.usd);
  const refused = ledger.refused?.lines ?? 0;

  const pick = select(WINDOWS, days, "Time");
  pick.addEventListener("change", () => go(at.app(name, { days: pick.value === "7" ? undefined : pick.value })));
  const parts: Node[] = [head("Overview", pick, button("Give credit", () => creditDialog(app), "primary"))];
  if (!app.enabled) parts.push(notice("warn", "This application is switched off: its key is refused until it is on again. ", link(at.settings(name), "Settings")));
  if (!app.creditUsd) parts.push(notice("info", `${unit(name)} has no rate yet, so costs are shown in dollars and there is no margin. `, link(at.settings(name), "Set what 1 credit is worth")));

  parts.push(stats(
    stat("Runs", String(sum.runs), `${sum.completed} completed · ${sum.over} over limit · ${sum.timed} timed out`),
    stat("Charged to users", credits(sum.charged, name), app.creditUsd ? `${usd(sum.charged * app.creditUsd)} at ${usd(app.creditUsd)} per ${unit(name)}` : "what completed runs took from their credit"),
    stat("Cost of runs", costIn(app, sum.usd), app.creditUsd ? `${usd(sum.usd)} at API prices` : "at API prices"),
    stat("Margin", m === undefined ? "–" : marginCell(m), "what is charged, less the cost"),
    stat("Credit users hold", credits(held.totals.available, name), link(at.users(name), `${held.total} ${held.total === 1 ? "user" : "users"}`)),
    stat("Refused for no credit", String(refused), refused ? link(at.ledger(name, { kind: "refused" }), "see the calls") : "calls that never ran"),
  ));

  // One row per request, on its one model; runs from before a request changed its model, or of requests that are gone, come after.
  interface Row { request: string; current: boolean; s?: RunSummary }
  const rows: Row[] = Object.keys(app.requests).map((request) => ({ request, current: true, s: summary.find((x) => x.request === request && x.model === app.requests[request]!.model) }));
  for (const s of summary) if (!rows.some((r) => r.s === s)) rows.push({ request: s.request, current: false, s });
  const filed = app.source === "file";
  parts.push(section("Requests", h("span", "hint", "what this application may ask for; each runs on one model at one price"), h("span", "spacer"), filed ? null : link(at.newRequest(name), "Add request", "btn")));
  parts.push(table<Row>([
    { head: "Request", cell: (r) => (r.current ? link(at.request(name, r.request), r.request, "strong") : h("div", null, r.request, h("div", "hint", app.requests[r.request] ? `earlier runs on ${r.s!.model.replace(/^claude-/, "")}` : "no longer a request"))) },
    { head: "Model", cell: (r) => modelCell(r.current ? app.requests[r.request]!.model : r.s!.model) },
    { head: "Price", num: true, cell: (r) => (r.current ? credits(app.requests[r.request]!.credit, name) : "") },
    { head: "Runs", num: true, cell: (r) => String(r.s?.runs ?? 0) },
    { head: "Completed", num: true, cell: (r) => (r.s?.runs ? percent(r.s.completed / r.s.runs) : "") },
    { head: "Average cost", num: true, cls: "strong", cell: (r) => costIn(app, r.s?.cost?.average) },
    { head: "Highest cost", num: true, cell: (r) => costIn(app, r.s?.cost?.max) },
    { head: "Margin", num: true, cell: (r) => (r.current && r.s?.cost ? marginCell(margin(app, app.requests[r.request]!.credit, r.s.cost.average)) : "") },
  ], rows, { href: (r) => (r.current ? at.request(name, r.request) : undefined) }));
  parts.push(hint(`Cost is what a completed run would cost through the API at the model's price${app.creditUsd ? `, shown in ${unit(name)} at ${usd(app.creditUsd)} each` : ""}. Margin is the price less the average cost, as a share of the price. Numbers are for the ${windowWords(days)}.`));

  parts.push(section("Latest runs", h("span", "spacer"), link(at.runs(name), "All runs")));
  parts.push(table<Run>(runColumns(app), runs, { onRow: (r) => runDialog(app, r), empty: "No runs yet." }));
  return parts;
}
