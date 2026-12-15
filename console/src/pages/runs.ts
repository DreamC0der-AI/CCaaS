// Every run of one application, narrowed by request, result, user or track id, and time.
import { get } from "../api.js";
import { at, go } from "../router.js";
import { credits, h, head, hint, link, pager, select, stat, stats, table, textInput, unit, usd, windowWords, WINDOWS } from "../ui.js";
import { runColumns } from "./app.js";
import { costIn, OUTCOME_CHOICES, runDialog } from "./shared.js";

const PAGE = 25;

export async function runsPage(name: string, query: URLSearchParams): Promise<Node[]> {
  const q = { request: query.get("request") ?? "", outcome: query.get("outcome") ?? "", search: query.get("search") ?? "", days: query.get("days") ?? "7" };
  const offset = Math.max(0, Number(query.get("offset")) || 0);
  // "Network blocked" is not an outcome: it picks the runs the sandbox refused something, however they ended.
  const blocked = q.outcome === "blocked";
  const filter = { application: name, request: q.request || undefined, outcome: (!blocked && q.outcome) || undefined, blocked: blocked ? "1" as const : undefined, search: q.search || undefined, days: q.days };
  const [app, page, totals, ledger] = await Promise.all([
    get.application(name), get.runs({ ...filter, limit: PAGE, offset }),
    get.runTotals({ application: name, request: filter.request, days: q.days }), get.ledgerTotals({ application: name, days: q.days }),
  ]);
  const to = (change: Record<string, string | number | undefined>) => at.runs(name, { ...q, days: q.days === "7" ? undefined : q.days, ...change });

  const request = select([["", "All requests"], ...Object.keys(app.requests).map((r): [string, string] => [r, r])], q.request in app.requests ? q.request : "", "Request");
  if (q.request && !(q.request in app.requests)) { request.add(new Option(q.request, q.request)); request.value = q.request; }
  const outcome = select(OUTCOME_CHOICES, q.outcome, "Result");
  const days = select(WINDOWS, q.days, "Time");
  const search = textInput(q.search, "User token or track id");
  search.type = "search";
  search.classList.add("search");
  search.setAttribute("aria-label", "User token or track id");
  request.addEventListener("change", () => go(to({ request: request.value })));
  outcome.addEventListener("change", () => go(to({ outcome: outcome.value })));
  days.addEventListener("change", () => go(to({ days: days.value === "7" ? undefined : days.value })));
  search.addEventListener("change", () => go(to({ search: search.value.trim() })));

  const sum = totals.reduce((s, t) => ({ runs: s.runs + t.runs, completed: s.completed + t.completed, stopped: s.stopped + t.overLimit + t.timedOut, charged: s.charged + t.charged, usd: s.usd + t.costUsd }), { runs: 0, completed: 0, stopped: 0, charged: 0, usd: 0 });
  const refused = ledger.refused?.lines ?? 0;
  return [
    head("Runs"),
    h("div", "bar", request, outcome, search, days, h("span", "spacer"), h("span", "hint", `${page.total} ${page.total === 1 ? "run" : "runs"}`)),
    stats(
      stat("Completed", String(sum.completed), `charged ${credits(sum.charged, name)}`),
      stat("Over limit or timed out", String(sum.stopped), "not charged"),
      stat("Refused for no credit", String(refused), refused ? link(at.ledger(name, { kind: "refused" }), "see the calls") : "calls that never ran"),
      stat("Cost of runs", costIn(app, sum.usd), app.creditUsd ? `${usd(sum.usd)} at API prices` : "at API prices"),
    ),
    table(runColumns(app), page.runs, { onRow: (r) => runDialog(app, r), empty: "No run matches." }),
    pager(offset, page.runs.length, page.total, PAGE, (o) => to({ offset: o || undefined })),
    hint(`The boxes count the ${windowWords(q.days)}${q.request ? `, for ${q.request}` : ""}. A row opens the run: its tokens, the limit it hit, the addresses the sandbox refused, its track id. A call that was refused for no credit never became a run; it is a line in the ledger. Costs are in ${app.creditUsd ? unit(name) : "dollars"}.`),
  ];
}
