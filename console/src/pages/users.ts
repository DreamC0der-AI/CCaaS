// The users of one application: the list, one user's page, and the ledger of every
// change to anyone's credit. A user is the application's own id for one of its users.
import { type Application, get, type LedgerEntry } from "../api.js";
import { at, go } from "../router.js";
import { ago, button, chip, credits, crumbs, h, head, hint, link, notice, pager, seconds, select, stat, stats, table, textInput, toast, type Column, when } from "../ui.js";
import { costIn, creditDialog, runDialog } from "./shared.js";

const PAGE = 25;
const MOVES = 50;
const SORTS: [string, string][] = [["recent", "Last change first"], ["most", "Most credit first"], ["least", "Least credit first"], ["token", "By user token"]];
const KINDS: [string, string][] = [["", "Everything"], ["topup", "Top-ups"], ["spent", "Spent"], ["returned", "Not charged"], ["refused", "Refused"]];

/** Users or Ledger: the two views of the same credit. */
const views = (name: string, on: "users" | "ledger") => h("div", "seg",
  link(at.users(name), "Users", on === "users" ? "on" : undefined), link(at.ledger(name), "Ledger", on === "ledger" ? "on" : undefined));

export async function usersPage(name: string, query: URLSearchParams): Promise<Node[]> {
  const q = { search: query.get("search") ?? "", sort: query.get("sort") ?? "recent" };
  const offset = Math.max(0, Number(query.get("offset")) || 0);
  const [app, page, ledger] = await Promise.all([
    get.application(name), get.users({ application: name, search: q.search || undefined, sort: q.sort, limit: PAGE, offset, days: "7" }), get.ledgerTotals({ application: name, days: "7" }),
  ]);
  const to = (change: Record<string, string | number | undefined>) => at.users(name, { search: q.search, sort: q.sort === "recent" ? undefined : q.sort, ...change });
  const search = textInput(q.search, "Search user tokens");
  search.type = "search";
  search.classList.add("search");
  search.setAttribute("aria-label", "Search user tokens");
  search.addEventListener("change", () => go(to({ search: search.value.trim() })));
  const sort = select(SORTS, q.sort, "Order");
  sort.addEventListener("change", () => go(to({ sort: sort.value === "recent" ? undefined : sort.value })));
  const cheapest = Math.min(...Object.values(app.requests).map((r) => r.credit));
  const refused = ledger.refused?.lines ?? 0;
  return [
    head("Users", button("Give credit", () => creditDialog(app), "primary")),
    h("div", "bar", views(name, "users"), search, sort),
    stats(
      stat("Users", String(page.total), q.search ? `tokens with “${q.search}”` : `with credit in ${name}`),
      stat("Credit they hold", credits(page.totals.available, name), "what these users can still spend"),
      stat("Set aside", credits(page.totals.reserved, name), "held for requests that are running"),
      stat("Refused for no credit", String(refused), refused ? link(at.ledger(name, { kind: "refused" }), "in the last 7 days") : "in the last 7 days"),
    ),
    table<(typeof page.quotas)[number]>([
      { head: "User token", cell: (u) => link(at.user(name, u.userToken), u.userToken, "mono") },
      { head: "Available", num: true, cell: (u) => h("span", null, h("strong", null, credits(u.available, name)), u.available < cheapest ? " " : null, u.available < cheapest ? chip("low", "bad") : null) },
      { head: "Set aside", num: true, cell: (u) => (u.reserved ? credits(u.reserved, name) : "") },
      { head: "Runs, 7 days", num: true, cell: (u) => String(u.use?.runs ?? 0) },
      { head: "Spent, 7 days", num: true, cell: (u) => credits(u.use?.charged ?? 0, name) },
      { head: "Last change", cls: "hint", cell: (u) => ago(u.updatedAt) },
    ], page.quotas, { href: (u) => at.user(name, u.userToken), empty: q.search ? "No user token matches." : "No user has credit yet. Users appear here once credit is given to them, by hand or after a payment." }),
    pager(offset, page.quotas.length, page.total, PAGE, (o) => to({ offset: o || undefined })),
    hint(`A user token is the name ${name} gives one of its own users. The same token in another application is a different user with a different credit.`),
  ];
}

const WHAT = (e: LedgerEntry) =>
  e.kind === "topup" ? (e.credits < 0 ? chip("taken back") : chip("top-up", "ok"))
    : e.kind === "spent" ? chip("spent")
      : e.kind === "returned" ? chip("not charged", "warn")
        : chip("refused, no credit", "bad");

function details(app: Application, e: LedgerEntry): string {
  if (e.kind === "topup") return [e.paymentId ? `payment ${e.paymentId}` : e.source === "manual" ? "by hand" : e.source, e.note ? `note: ${e.note}` : ""].filter(Boolean).join(" · ");
  if (e.kind === "refused") return `price ${credits(e.price, app.name)}`;
  const outcome = (e.run?.outcome ?? e.outcome ?? "").replace(/_/g, " ");
  return [outcome && e.run?.durationMs !== undefined ? `${outcome} in ${seconds(e.run.durationMs)}` : outcome, e.run?.overLimit ? `limit: ${e.run.overLimit}` : ""].filter(Boolean).join(" · ");
}

/** Ledger lines, each with the run that caused it, and a way to fetch older ones. */
function activity(app: Application, query: { userToken?: string; search?: string; kind?: string }, withUser: boolean): HTMLElement {
  const box = h("div", "moves", h("div", "hint", "Loading…"));
  const more = button("Show older", () => load());
  let rows: LedgerEntry[] = [];
  let before: number | undefined;
  const signed = (e: LedgerEntry) => (e.credits > 0 ? h("span", "plus", `+${e.credits}`) : e.credits < 0 ? h("span", "minus", `−${-e.credits}`) : "0");
  const columns: Column<LedgerEntry>[] = [
    { head: "When", cell: (e) => when(e.ts) },
    { head: "What", cell: WHAT },
    ...(withUser ? [{ head: "User token", cell: (e: LedgerEntry) => link(at.user(app.name, e.userToken), e.userToken, "mono") }] : []),
    { head: "Request", cell: (e) => (e.request ? (app.requests[e.request] ? link(at.request(app.name, e.request), e.request) : e.request) : "") },
    { head: "Credit", num: true, cell: signed },
    { head: "Balance after", num: true, cell: (e) => credits(e.balance, app.name) },
    { head: "Run cost", num: true, cell: (e) => costIn(app, e.run?.cost?.simulatedUsd) },
    { head: "Details", cls: "hint wrap", cell: (e) => details(app, e) },
    { head: "Track id", cls: "mono hint", cell: (e) => e.trackId ?? "" },
  ];
  async function load() {
    const entries = await get.ledger({ application: app.name, ...query, before, limit: MOVES });
    rows = rows.concat(entries);
    before = entries.length ? entries[entries.length - 1]!.id : before;
    more.hidden = entries.length < MOVES;
    box.replaceChildren(table(columns, rows, { onRow: (e) => { if (e.run) runDialog(app, e.run, e); else toast(e.kind === "topup" ? "A top-up has no run." : "This call never ran, so there is no run to show."); }, empty: "Nothing yet." }), more);
  }
  void load().catch((err) => box.replaceChildren(h("div", "error", (err as Error).message)));
  return box;
}

export async function ledgerPage(name: string, query: URLSearchParams): Promise<Node[]> {
  const q = { kind: query.get("kind") ?? "", search: query.get("search") ?? "" };
  const app = await get.application(name);
  const kind = select(KINDS, q.kind, "Show");
  kind.addEventListener("change", () => go(at.ledger(name, { ...q, kind: kind.value })));
  const search = textInput(q.search, "Search user tokens");
  search.type = "search";
  search.classList.add("search");
  search.setAttribute("aria-label", "Search user tokens");
  search.addEventListener("change", () => go(at.ledger(name, { ...q, search: search.value.trim() })));
  return [
    head("Users", button("Give credit", () => creditDialog(app), "primary")),
    h("div", "bar", views(name, "ledger"), search, kind),
    activity(app, { kind: q.kind || undefined, search: q.search || undefined }, true),
    hint("Every change to anyone's credit, newest first, and every call that was refused for having too little. A spent or not-charged line opens its run."),
  ];
}

export async function userPage(name: string, token: string, query: URLSearchParams): Promise<Node[]> {
  const kindNow = query.get("kind") ?? "";
  const [app, user, totals, use] = await Promise.all([
    get.application(name), get.user(name, token), get.ledgerTotals({ application: name, userToken: token }), get.runTotals({ application: name, userToken: token, days: "0" }),
  ]);
  const c = (n: number) => credits(n, name);
  const runs = use.reduce((n, t) => n + t.runs, 0), cost = use.reduce((n, t) => n + t.costUsd, 0);
  const short = Object.entries(app.requests).filter(([, r]) => r.credit > user.available).map(([n, r]) => `${n} (${r.credit})`);
  const refused = totals.refused?.lines ?? 0;
  const kind = select(KINDS, kindNow, "Show");
  kind.addEventListener("change", () => go(at.user(name, token, { kind: kind.value })));
  const parts: Node[] = [
    crumbs(link(at.users(name), "Users"), token),
    head(h("span", "mono", token), user.available > 0 ? button("Take back credit", () => creditDialog(app, token, true)) : null, button("Give credit", () => creditDialog(app, token), "primary")),
  ];
  if (short.length) parts.push(notice(short.length === Object.keys(app.requests).length ? "bad" : "warn",
    `${c(user.available)} left: not enough for ${short.join(", ")}.${refused ? ` Refused ${refused} ${refused === 1 ? "time" : "times"} so far.` : ""}`));
  parts.push(stats(
    stat("Available", c(user.available), "what this user can still spend"),
    stat("Set aside", c(user.reserved), "held for requests that are running"),
    stat("Given in total", c(totals.topup?.credits ?? 0), `${totals.topup?.lines ?? 0} ${totals.topup?.lines === 1 ? "top-up" : "top-ups"}, less what was taken back`),
    stat("Spent in total", c(-(totals.spent?.credits ?? 0)), `${runs} ${runs === 1 ? "run" : "runs"}${runs ? `, which cost ${costIn(app, cost)} to run` : ""}`),
  ));
  parts.push(h("div", "section", h("h2", null, "Activity"), h("span", "hint", "every change to the credit, with the run that caused it"), h("span", "spacer"), kind));
  parts.push(activity(app, { userToken: token, kind: kindNow || undefined }, false));
  return parts;
}
