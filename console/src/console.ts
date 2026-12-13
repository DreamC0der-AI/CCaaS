// The CCaaS console: the owner's page for the application registry, the quota manager
// (users and credit), what runs cost, and the price table. It uses the HTTP API only.

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// Icons: outlines drawn on a 24 by 24 grid (the lucide set), one path each.
const ICONS: Record<string, string> = {
  copy: "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2zM4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
  check: "M20 6 9 17l-5-5",
  refresh: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5",
  sparkle: "M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4",
  logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  external: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41",
};
function icon(name: string, cls = "ic"): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", ICONS[name] ?? "");
  svg.append(path);
  return svg;
}
function iconButton(name: string, title: string, cls = "iconbtn"): HTMLButtonElement {
  const b = el("button", cls);
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.append(icon(name));
  return b;
}
// Elements written in index.html name their icon in data-icon.
for (const n of document.querySelectorAll<HTMLElement>("[data-icon]")) {
  n.prepend(icon(n.dataset.icon!));
  if (!n.textContent && n.title) n.setAttribute("aria-label", n.title);
}

let toastTimer = 0;
function toast(text: string): void {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), 3200);
}

async function copy(text: string, btn?: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    const old = btn?.querySelector("svg");
    if (btn && old) {
      const done = icon("check");
      old.replaceWith(done);
      setTimeout(() => done.replaceWith(old), 1200);
    }
  } catch { toast("Could not copy"); }
}

function setOptions(select: HTMLSelectElement, options: [string, string][], value: string): void {
  select.replaceChildren(...options.map(([v, label]) => new Option(label, v)));
  select.value = value;
}

/** Where the API lives. The version is part of the path. */
const API = "/api/v1";

class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith("/login")) showLogin();
  if (!res.ok) throw new ApiError(res.status, data.error ?? `HTTP ${res.status}`);
  return data as T;
}

// ---------- login (the owner's, the same one as the chat page) ----------

function showLogin(): void {
  $("app").hidden = true;
  $("login").hidden = false;
  $<HTMLInputElement>("login-token").focus();
  // Email-link login is offered when the server has it switched on.
  void fetch(`${API}/health`).then((r) => r.json()).then((h) => {
    $("login-email-box").hidden = !h.emailLogin;
    if (h.emailLogin) $<HTMLInputElement>("login-email").focus();
  }).catch(() => {});
}

$("login-email-send").addEventListener("click", async () => {
  const email = $<HTMLInputElement>("login-email").value.trim();
  if (!email) return;
  const note = $("login-email-note");
  await api("POST", "/login/email", { email }).catch(() => {});
  note.textContent = "If this is the owner's address, a login link is on its way. It works once and expires in 15 minutes.";
  note.hidden = false;
});

/** Opened from a login link (…/#login=CODE): trade the code for a login. */
async function redeemLoginLink(): Promise<void> {
  const code = /^#login=(.+)$/.exec(location.hash)?.[1];
  if (!code) return;
  history.replaceState(null, "", location.pathname);
  try { await api("POST", "/login/code", { code }); }
  catch (err) {
    $("login-error").textContent = (err as Error).message;
    $("login-error").hidden = false;
  }
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>("login-token");
  const error = $("login-error");
  error.hidden = true;
  try {
    await api("POST", "/login", { token: input.value.trim() });
    input.value = "";
    await start();
  } catch (err) {
    error.textContent = (err as Error).message;
    error.hidden = false;
  }
});

$("logout").addEventListener("click", async () => {
  await api("POST", "/logout", {});
  showLogin();
});

// ---------- the four pages ----------

type ConsoleTab = "apps" | "credit" | "costs" | "prices";
let consoleTab: ConsoleTab = "apps";
/** The application the credit and costs pages are narrowed to, or "" for all. */
let consoleApp = "";
/** The part of a user token the credit page is narrowed to. */
let consoleUser = "";
let consoleSeq = 0;

const consoleBody = () => $("body");
const when = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
const usd = (n: unknown) => (typeof n === "number" ? `$${n < 0.01 ? n.toFixed(5) : n < 1 ? n.toFixed(4) : n.toFixed(2)}` : "");

function tableOf(heads: string[], rows: (string | HTMLElement | [string, string])[][], cls = "table"): HTMLElement {
  const wrap = el("div", "table-wrap");
  const table = el("table", cls);
  const head = el("tr");
  // A heading sits on the same side as its column: numbers are on the right.
  heads.forEach((h, i) => { const first = rows[0]?.[i]; head.append(el("th", Array.isArray(first) && first[1] === "num" ? "num" : undefined, h)); });
  table.append(head);
  for (const row of rows) {
    const tr = el("tr");
    for (const cell of row) {
      if (cell instanceof HTMLElement) { const td = el("td"); td.append(cell); tr.append(td); }
      else if (Array.isArray(cell)) tr.append(el("td", cell[1], cell[0]));
      else tr.append(el("td", undefined, cell));
    }
    table.append(tr);
  }
  wrap.append(table);
  return wrap;
}

function button(text: string, onClick: () => void | Promise<void>, cls?: string): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.addEventListener("click", async () => {
    b.disabled = true;
    try { await onClick(); } catch (err) { toast((err as Error).message); } finally { b.disabled = false; }
  });
  return b;
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const l = el("label", undefined, label);
  l.append(control);
  if (hint) l.append(el("span", "hint", hint));
  return l;
}
function textInput(value = "", placeholder = ""): HTMLInputElement {
  const i = el("input");
  i.type = "text";
  i.spellcheck = false;
  i.value = value;
  i.placeholder = placeholder;
  return i;
}

/** The select that narrows a page to one application. */
function appPicker(names: string[], onChange: () => void): HTMLElement {
  const select = el("select", "pick");
  setOptions(select, [["", "All applications"], ...names.map((n): [string, string] => [n, n])], names.includes(consoleApp) ? consoleApp : "");
  select.addEventListener("change", () => { consoleApp = select.value; onChange(); });
  return select;
}

async function showConsole(tab: ConsoleTab = consoleTab): Promise<void> {
  consoleTab = tab;
  const seq = ++consoleSeq;
  for (const t of document.querySelectorAll<HTMLElement>("#tabs .tab")) t.classList.toggle("active", t.dataset.tab === tab);
  const body = consoleBody();
  if (!body.childElementCount) body.replaceChildren(el("div", "info", "Loading…"));
  try {
    const parts = await (tab === "apps" ? appsPage() : tab === "credit" ? creditPage() : tab === "costs" ? costsPage() : pricesPage());
    // A slower answer for a page the owner has left is dropped.
    if (seq === consoleSeq) body.replaceChildren(...parts);
  } catch (err) {
    if (seq === consoleSeq) body.replaceChildren(el("div", "error", (err as Error).message));
  }
}

// ----- applications -----

const NEW_REQUESTS = {
  example: { credit: 1, systemPrompt: "Say what this request does and how the reply is shaped.", tools: [], subAgents: false, limits: { modelCalls: 5, costUsd: 0.05, minutes: 3 } },
};

async function appsPage(fresh?: { name: string; key: string; topUp?: boolean }): Promise<HTMLElement[]> {
  const { applications, files } = await api("GET", "/applications");
  const parts: HTMLElement[] = [];
  // Application files that could not be used when the server started.
  for (const p of files?.problems ?? []) parts.push(el("div", "info", `Application file ${p.file}${p.application ? ` (${p.application})` : ""}: ${p.message}`));
  if (fresh) {
    // The key is shown this once; the server keeps only its hash.
    const box = el("div", "token-new");
    const btn = iconButton("copy", "Copy", "iconbtn small");
    btn.addEventListener("click", () => void copy(fresh.key, btn));
    const line = el("div", "token-secret");
    line.append(el("code", undefined, fresh.key), btn);
    box.append(el("div", undefined, fresh.topUp
      ? `Top-up key of the application ${fresh.name}. Copy it now: it is not shown again. Only the application's own server may hold it: after it has taken a payment it calls POST /api/v1/quotas with this key as its Bearer token and { userToken, credits, paymentId }. The key can add credit and read balances, nothing else.`
      : `Key of the application ${fresh.name}. Copy it now: it is not shown again. The application sends it as its Bearer token.`), line);
    parts.push(box);
  }
  parts.push(el("p", "hint", "Only a registered application can send tasks, only from its domain, only the requests listed here, and only with the models listed here. Each request has its price in credits."));
  if (!applications.length) parts.push(el("div", "info", "No applications yet."));
  else {
    parts.push(tableOf(["Application", "On", "Domain", "Models", "Requests (credits)", "Changed", ""], applications.map((a: any) => {
      const on = el("input");
      on.type = "checkbox";
      on.checked = a.enabled;
      const filed = a.source === "file";
      on.disabled = filed;
      on.title = filed ? "Defined by a file: change the file and restart CCaaS" : a.enabled ? "Switch the application off: its key is refused until it is on again" : "Switch the application on";
      on.addEventListener("change", async () => {
        try { await api("PUT", `/applications/${encodeURIComponent(a.name)}`, { title: a.title, domain: a.domain, models: a.models, requests: a.requests, enabled: on.checked }); }
        catch (err) { toast((err as Error).message); }
        void showConsole("apps");
      });
      const acts = el("div", "acts");
      if (!filed) acts.append(button("Edit", () => consoleBody().replaceChildren(appEditor(a))));
      acts.append(
        button("Credit", () => { consoleApp = a.name; return showConsole("credit"); }),
        button("Costs", () => { consoleApp = a.name; return showConsole("costs"); }),
        button(a.topupTokenId ? "New top-up key" : "Top-up key", async () => {
          if (a.topupTokenId && !confirm(`Make a new top-up key for ${a.name}? The one it has now stops working at once.`)) return;
          const made = await api("POST", `/applications/${encodeURIComponent(a.name)}/topup-key`, {});
          consoleBody().replaceChildren(...await appsPage({ name: a.name, key: made.key, topUp: true }));
        }),
      );
      if (!filed || a.fileMissing) acts.append(
        button("Delete", async () => {
          if (!confirm(`Delete the application ${a.name}? Its key stops working at once. Its users' credit and its record of runs are kept.`)) return;
          await api("DELETE", `/applications/${encodeURIComponent(a.name)}`);
          await showConsole("apps");
        }),
      );
      const name = el("div");
      name.append(el("strong", undefined, a.name));
      if (a.title) name.append(el("div", "hint", a.title));
      if (filed) name.append(el("div", "hint", a.fileMissing ? "from a file that is gone" : "from a file"));
      const requests = Object.entries<any>(a.requests).map(([n, r]) => `${n} (${r.credit})`).join(", ");
      return [name, on, [a.domain.join(", "), "wrap"], [a.models.map((m: string) => m.replace(/^claude-/, "")).join(", "), "wrap"], [requests, "wrap"], when(a.updatedAt), acts];
    })));
  }
  const foot = el("div", "console-foot");
  foot.append(button("New application", () => consoleBody().replaceChildren(appEditor()), "primary"));
  parts.push(foot);
  return parts;
}

function appEditor(app?: any): HTMLElement {
  const form = el("form", "console-form");
  const name = textInput(app?.name ?? "", "for example: bazi");
  name.disabled = Boolean(app);
  const title = textInput(app?.title ?? "", "optional");
  const domain = textInput((app?.domain ?? ["172.16.0.0/12"]).join(", "));
  const models = textInput((app?.models ?? ["claude-haiku-5-5"]).join(", "));
  const requests = el("textarea", "mono");
  requests.rows = 16;
  requests.spellcheck = false;
  requests.value = JSON.stringify(app?.requests ?? NEW_REQUESTS, null, 2);
  const enabled = el("input");
  enabled.type = "checkbox";
  enabled.checked = app?.enabled ?? true;
  const check = el("label", "check");
  check.append(enabled, " Switched on");
  const error = el("p", "error");
  error.hidden = true;
  const save = el("button", "primary", app ? "Save" : "Register");
  save.type = "submit";
  const foot = el("div", "dialog-foot");
  foot.append(button("Cancel", () => showConsole("apps")), save);
  form.append(
    el("h3", undefined, app ? `Application ${app.name}` : "New application"),
    field("Name (small letters, digits, . _ -). It cannot be changed later.", name),
    field("Title", title),
    field("Application domain", domain, "Where its calls may come from, separated by commas: IP addresses, ranges such as 10.0.0.0/8, domain names of a deployed site, or * for anywhere. From this Mac, calls reach the container as 172.16.0.0/12."),
    field("Allowed models", models, "Separated by commas. The first is the default."),
    field("Allowed requests", requests, "One entry per request name. credit is the price of one call. Optional: systemPrompt, model, tools (the only tools the agent may use, [] for none), subAgents (true to allow them), limits with modelCalls, costUsd and minutes, input (the format a call's input must fit: type, properties, required, enum, ...), text (false: no free text next to the input)."),
    check, error, foot,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.hidden = true;
    const list = (text: string) => text.split(",").map((s) => s.trim()).filter(Boolean);
    try {
      let parsed: unknown;
      try { parsed = JSON.parse(requests.value); } catch (err) { throw new Error(`Allowed requests is not valid JSON: ${(err as Error).message}`); }
      const body = { title: title.value.trim() || undefined, domain: list(domain.value), models: list(models.value), requests: parsed, enabled: enabled.checked };
      if (app) {
        await api("PUT", `/applications/${encodeURIComponent(app.name)}`, body);
        await showConsole("apps");
      } else {
        const made = await api("POST", "/applications", { name: name.value.trim(), ...body });
        consoleBody().replaceChildren(...await appsPage({ name: made.application.name, key: made.key }));
      }
    } catch (err) {
      error.textContent = (err as Error).message;
      error.hidden = false;
    }
  });
  return form;
}

// ----- users and credit -----

async function creditPage(): Promise<HTMLElement[]> {
  const { applications } = await api("GET", "/applications");
  const names: string[] = applications.map((a: any) => a.name);
  if (consoleApp && !names.includes(consoleApp)) consoleApp = "";
  const query = consoleApp ? `application=${encodeURIComponent(consoleApp)}` : "";
  const [{ quotas }, { entries }] = await Promise.all([api("GET", `/quotas?${query}`), api("GET", `/quotas/ledger?limit=500&${query}`)]);
  const parts: HTMLElement[] = [];
  // The two filters: one application, and a part of a user token. The user filter works
  // as it is typed, on the balances and on the movements.
  const bar = el("div", "console-bar filters");
  const userFilter = textInput(consoleUser, "part of a user token");
  const clear = button("Show all", () => { consoleApp = ""; consoleUser = ""; return showConsole("credit"); });
  bar.append(el("label", undefined, "Application"), appPicker(names, () => void showConsole("credit")), el("label", undefined, "User"), userFilter, clear);
  const balances = el("div");
  const movements = el("div");
  const wanted = (userToken: string) => !consoleUser || userToken.toLowerCase().includes(consoleUser.toLowerCase());
  parts.push(bar, el("p", "hint", "Credit is counted per application and per user token, the id the application sends for its end user. A request sets its price aside when it is accepted, spends it when it completes, and gives it back when it does not."));

  const topUpOf = (application: string, userToken: string, credits: number, note?: string) =>
    api("POST", "/quotas", { application, userToken, credits, note }).then(() => showConsole("credit"));
  // Credit of applications that were deleted stays on record, and cannot be topped up.
  const showBalances = () => {
  const shown = quotas.filter((q: any) => (consoleApp || names.includes(q.application)) && wanted(q.userToken));
  if (!shown.length) balances.replaceChildren(el("div", "info", consoleUser ? "No user token contains that." : "No users with credit yet."));
  else {
    balances.replaceChildren(tableOf(["Application", "User token", "Balance", "Set aside", "Available", "Top up"], shown.map((q: any) => {
      const amount = textInput("", "credits");
      amount.inputMode = "numeric";
      const add = el("div", "acts");
      add.append(amount, button("Add", async () => {
        const n = Number(amount.value);
        if (!Number.isFinite(n) || n === 0) return toast("Enter a number of credits. A negative number takes credit away.");
        await topUpOf(q.application, q.userToken, n);
      }));
      // A click on a user token narrows the page to that user.
      const token = el("button", "plain-link", q.userToken);
      token.type = "button";
      token.title = "Show only this user";
      token.addEventListener("click", () => { consoleUser = q.userToken; userFilter.value = q.userToken; showBalances(); showMovements(); });
      return [q.application, token, [String(q.balance), "num"], [String(q.reserved), "num"], [String(q.available), "num"], names.includes(q.application) ? add : ""];
    })));
  }
  };
  parts.push(balances);

  if (names.length) {
    const form = el("form", "console-form inline");
    const app = el("select", "pick");
    setOptions(app, names.map((n): [string, string] => [n, n]), consoleApp || names[0]!);
    const user = textInput("", "user token");
    const credits = textInput("", "credits");
    credits.inputMode = "numeric";
    const note = textInput("", "note (optional)");
    const go = el("button", "primary", "Top up");
    go.type = "submit";
    form.append(el("strong", undefined, "Give credit to a user"), app, user, credits, note, go);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const n = Number(credits.value);
      if (!user.value.trim() || !Number.isFinite(n) || n === 0) return toast("Enter a user token and a number of credits.");
      try { await topUpOf(app.value, user.value.trim(), n, note.value.trim() || undefined); } catch (err) { toast((err as Error).message); }
    });
    parts.push(form);
  }

  parts.push(el("h3", undefined, "Latest movements"), movements);
  const showMovements = () => {
  const some = entries.filter((e: any) => wanted(e.userToken)).slice(0, 50);
  if (!some.length) movements.replaceChildren(el("div", "info", "Nothing yet."));
  else {
    const KIND: Record<string, string> = { topup: "top up", spent: "spent", returned: "given back", refused: "refused" };
    movements.replaceChildren(tableOf(["When", "What", "Application", "User token", "Credits", "Balance", "Request", "Note"], some.map((e: any) => [
      when(e.ts), KIND[e.kind] ?? e.kind, e.application, e.userToken, [e.credits > 0 ? `+${e.credits}` : String(e.credits ?? ""), "num"], [String(e.balance ?? ""), "num"],
      e.request ?? "", [[e.outcome, e.note, e.source === "manual" ? "by hand" : e.source, e.paymentId ? `payment ${e.paymentId}` : ""].filter(Boolean).join(", "), "hint"],
    ])));
  }
  };
  userFilter.addEventListener("input", () => { consoleUser = userFilter.value.trim(); showBalances(); showMovements(); });
  showBalances();
  showMovements();
  return parts;
}

// ----- costs -----

async function costsPage(): Promise<HTMLElement[]> {
  const { applications } = await api("GET", "/applications");
  const names: string[] = applications.map((a: any) => a.name);
  const query = consoleApp ? `application=${encodeURIComponent(consoleApp)}` : "";
  const [{ summary }, { runs }] = await Promise.all([api("GET", `/runs/summary?${query}`), api("GET", `/runs?limit=50&${query}`)]);
  const parts: HTMLElement[] = [];
  const bar = el("div", "console-bar");
  bar.append(appPicker([...new Set([...names, ...summary.map((s: any) => s.application as string)])].sort(), () => void showConsole("costs")));
  parts.push(bar, el("p", "hint", "What each request would have cost through the API, counted from the tokens of every model call at the prices of the price table. On a Claude subscription this is not what you are billed. Compare the cost of a request with its price in credits to decide what a credit must sell for."));

  const creditOf = (application: string, request: string): number | undefined => applications.find((a: any) => a.name === application)?.requests?.[request]?.credit;
  if (!summary.length) parts.push(el("div", "info", "No runs yet."));
  else {
    parts.push(tableOf(["Application", "Request", "Runs", "Completed", "Over limit", "Other", "Average", "Median", "9 in 10 under", "Highest", "All runs", "Price", "Cost per credit"], summary.map((s: any) => {
      const credit = creditOf(s.application, s.request);
      return [
        s.application, s.request, [String(s.runs), "num"], [String(s.completed), "num"], [String(s.overLimit), "num"], [String(s.other), "num"],
        [usd(s.cost?.average), "num"], [usd(s.cost?.median), "num"], [usd(s.cost?.p90), "num"], [usd(s.cost?.max), "num"], [usd(s.costOfAllRuns), "num"],
        [credit === undefined ? "" : `${credit} cr`, "num"],
        [credit && typeof s.cost?.p90 === "number" ? usd(s.cost.p90 / credit) : "", "num"],
      ];
    })));
    parts.push(el("p", "hint", "Cost per credit is the cost that 9 in 10 runs stay under, divided by the request's price. Sell a credit for more than the highest figure in that column and 9 in 10 runs are covered."));
  }

  parts.push(el("h3", undefined, "Latest runs"));
  if (!runs.length) parts.push(el("div", "info", "Nothing yet."));
  else {
    const OUTCOME: Record<string, string> = { completed: "completed", over_limit: "over limit", timed_out: "timed out", not_started: "not started" };
    parts.push(tableOf(["When", "Application", "Request", "User token", "Model", "Backend", "Result", "Model calls", "Cost", "Charged", "Took"], runs.map((r: any) => {
      const result = el("span", r.outcome === "completed" ? undefined : "warn", OUTCOME[r.outcome] ?? r.outcome);
      if (r.overLimit) result.title = r.overLimit;
      return [
        when(r.ts), r.application, r.request, r.userToken, String(r.model ?? "").replace(/^claude-/, ""), r.backend ?? "", result,
        [String(r.cost?.modelCalls ?? ""), "num"], [usd(r.cost?.simulatedUsd), "num"], [`${r.charged} of ${r.credit}`, "num"],
        [typeof r.durationMs === "number" ? `${(r.durationMs / 1000).toFixed(1)}s` : "", "num"],
      ];
    })));
  }
  return parts;
}

// ----- prices -----

const PRICE_FIELDS: [string, string][] = [["input", "Input"], ["output", "Output"], ["cacheRead", "Cache read"], ["cacheWrite5m", "Cache write, 5 min"], ["cacheWrite1h", "Cache write, 1 hour"]];

async function pricesPage(): Promise<HTMLElement[]> {
  const [{ prices }, { backends }] = await Promise.all([api("GET", "/prices"), api("GET", "/backends")]);
  const parts: HTMLElement[] = [el("p", "hint", "Dollars per million tokens, for each model. The simulated cost of a run is counted with these. A price you set replaces the built-in one, and a model name also covers longer names that start with it.")];
  const editor = (line?: any) => {
    const form = el("form", "console-form inline");
    const model = textInput(line?.model ?? "", "model, for example gemini-3-pro");
    model.disabled = Boolean(line);
    const inputs = PRICE_FIELDS.map(([key, label]) => {
      const i = textInput(line ? String(line[key]) : "", label);
      i.title = label;
      i.inputMode = "decimal";
      return [key, i] as const;
    });
    const go = el("button", "primary", line ? "Save" : "Add price");
    go.type = "submit";
    form.append(el("strong", undefined, line ? `Price of ${line.model}` : "Price for another model"), model, ...inputs.map(([, i]) => i), go);
    if (line) form.append(button("Cancel", () => showConsole("prices")));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const body: Record<string, number> = {};
      for (const [key, i] of inputs) if (i.value.trim()) body[key] = Number(i.value);
      try {
        if (!model.value.trim()) throw new Error("Enter the model's name.");
        await api("PUT", `/prices/${encodeURIComponent(model.value.trim())}`, body);
        await showConsole("prices");
      } catch (err) { toast((err as Error).message); }
    });
    return form;
  };
  const slot = el("div");
  slot.append(editor());
  parts.push(tableOf(["Model", ...PRICE_FIELDS.map(([, label]) => label), "Set by", ""], prices.map((p: any) => {
    const acts = el("div", "acts");
    acts.append(button("Edit", () => { slot.replaceChildren(editor(p)); slot.scrollIntoView({ block: "nearest" }); }));
    if (p.source === "owner") acts.append(button("Reset", async () => { await api("DELETE", `/prices/${encodeURIComponent(p.model)}`); await showConsole("prices"); }));
    return [p.model, ...PRICE_FIELDS.map(([key]): [string, string] => [`$${p[key]}`, "num"]), p.source === "owner" ? "you" : "built in", acts];
  })), slot);
  parts.push(el("h3", undefined, "Backends"), tableOf(["Backend", "What it is", "Runs agents"], backends.map((b: any) => [b.name, [b.title ?? "", "wrap"], b.agent ? "yes" : "no"])));
  return parts;
}


// ---------- theme (shared with the chat page) ----------

const THEMES = ["auto", "light", "dark"] as const;
function applyTheme(): void {
  const theme = localStorage.getItem("ccaas.theme") ?? "auto";
  if (theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  $("theme").title = `Theme: ${theme === "auto" ? "follow the system" : theme}`;
}
$("theme").addEventListener("click", () => {
  const now = localStorage.getItem("ccaas.theme") ?? "auto";
  localStorage.setItem("ccaas.theme", THEMES[(THEMES.indexOf(now as any) + 1) % THEMES.length]!);
  applyTheme();
});
window.addEventListener("storage", (e) => { if (e.key === "ccaas.theme") applyTheme(); });
applyTheme();

// ---------- start ----------

const TABS: ConsoleTab[] = ["apps", "credit", "costs", "prices"];
const go = (tab: ConsoleTab) => {
  consoleBody().replaceChildren();
  history.replaceState(null, "", `#${tab}`);
  return showConsole(tab);
};
for (const t of document.querySelectorAll<HTMLElement>("#tabs .tab")) t.addEventListener("click", () => void go(t.dataset.tab as ConsoleTab));
$("refresh").addEventListener("click", () => void showConsole());

async function start(): Promise<void> {
  await redeemLoginLink();
  let status: any;
  try { status = await api("GET", "/status"); } catch { return; } // not logged in: the login screen is up
  $("login").hidden = true;
  $("app").hidden = false;
  $("who").textContent = status.claude?.loggedIn === false ? "Claude Code is not logged in" : "";
  const wanted = location.hash.slice(1) as ConsoleTab;
  await showConsole(TABS.includes(wanted) ? wanted : "apps");
}
window.addEventListener("hashchange", () => { if (location.hash.startsWith("#login=")) void start(); });
void start();
