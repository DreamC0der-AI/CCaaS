// The parts every page of the console is built from: elements, icons, tables with named
// columns, dialogs, form fields, and how amounts are written.

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}
export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// Icons: outlines drawn on a 24 by 24 grid (the lucide set), one path each.
const ICONS: Record<string, string> = {
  copy: "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2zM4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
  check: "M20 6 9 17l-5-5",
  refresh: "M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8M21 3v5h-5",
  sparkle: "M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4",
  logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  external: "M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41",
  back: "M19 12H5M12 19l-7-7 7-7",
  plus: "M12 5v14M5 12h14",
};
export function icon(name: string, cls = "ic"): SVGSVGElement {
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

let toastTimer = 0;
export function toast(text: string): void {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), 3200);
}

/** A link to a page of the console. `to` is the address after the #. */
export function link(to: string, text: Child, cls?: string): HTMLAnchorElement {
  const a = h("a", cls, text);
  a.href = `#${to}`;
  return a;
}

/** A button that runs `onClick`, is off while it runs, and says what went wrong. */
export function button(text: string, onClick: () => void | Promise<void>, cls?: string): HTMLButtonElement {
  const b = h("button", cls, text);
  b.type = "button";
  b.addEventListener("click", async () => {
    b.disabled = true;
    try { await onClick(); } catch (err) { toast((err as Error).message); } finally { b.disabled = false; }
  });
  return b;
}

export function chip(text: string, kind?: "ok" | "warn" | "bad"): HTMLElement {
  return h("span", `chip${kind ? ` ${kind}` : ""}`, text);
}

export function stat(label: string, value: Child, sub?: Child): HTMLElement {
  // A figure with its unit ("926 $chat-demo") shows the number large and the unit small beside it, so it never wraps.
  const parts = typeof value === "string" ? /^(\S+) (\$\S+)$/.exec(value) : null;
  const shown = parts ? [parts[1]!, " ", h("span", "stat-unit", parts[2]!)] : [value];
  const box = h("div", "stat-value", ...shown);
  if (typeof value === "string") box.title = value;
  return h("div", "stat", h("div", "stat-label", label), box, sub ? h("div", "stat-sub", sub) : null);
}
export const stats = (...boxes: Child[]) => h("div", "stats", ...boxes);

/** The line on top of a page: its title, and what can be done on it at the right. */
export function head(title: Child, ...right: Child[]): HTMLElement {
  return h("div", "head", h("h1", null, title), h("span", "spacer"), ...right);
}
export function crumbs(...parts: Child[]): HTMLElement {
  const box = h("div", "crumbs");
  parts.forEach((p, i) => { if (i) box.append(h("span", "sep", "/")); box.append(p as Node | string); });
  return box;
}
export const section = (title: string, ...right: Child[]) => h("div", "section", h("h2", null, title), ...right);
export const hint = (...text: Child[]) => h("p", "hint", ...text);
export const notice = (kind: "info" | "warn" | "bad", ...content: Child[]) => h("div", `notice ${kind}`, ...content);

// ---------- tables ----------

export interface Column<T> {
  head: string;
  /** A column of numbers: it sits on the right, heading included. */
  num?: boolean;
  cls?: string;
  cell: (row: T) => Child;
}

/** A table whose columns are named. With `href`, a whole row leads to that page. */
export function table<T>(columns: Column<T>[], rows: T[], opts: { href?: (row: T) => string | undefined; onRow?: (row: T) => void; empty?: string } = {}): HTMLElement {
  if (!rows.length) return h("div", "empty", opts.empty ?? "Nothing here yet.");
  const t = h("table", "table");
  const cls = (c: Column<T>) => [c.num ? "num" : "", c.cls ?? ""].filter(Boolean).join(" ") || null;
  t.append(h("thead", null, h("tr", null, ...columns.map((c) => { const th = h("th", c.num ? "num" : null, c.head); th.scope = "col"; return th; }))));
  const body = h("tbody");
  for (const row of rows) {
    const tr = h("tr", null, ...columns.map((c) => h("td", cls(c), c.cell(row))));
    const to = opts.href?.(row);
    const open = to ? () => { location.hash = to; } : opts.onRow ? () => opts.onRow!(row) : undefined;
    if (open) {
      tr.classList.add("go");
      tr.tabIndex = 0;
      // A link or button inside the row keeps its own click.
      tr.addEventListener("click", (e) => { if (!(e.target as HTMLElement).closest("a, button, input, select")) open(); });
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target === tr) open(); });
    }
    body.append(tr);
  }
  t.append(body);
  return h("div", "table-wrap", t);
}

export function pager(offset: number, shown: number, total: number, size: number, to: (offset: number) => string): HTMLElement {
  const prev = link(to(Math.max(0, offset - size)), "Previous", "btn");
  const next = link(to(offset + size), "Next", "btn");
  if (offset === 0) prev.classList.add("off");
  if (offset + shown >= total) next.classList.add("off");
  return h("div", "pager", h("span", "hint", total ? `${offset + 1} to ${offset + shown} of ${total}` : ""), h("span", "spacer"), prev, next);
}

// ---------- forms and dialogs ----------

export function field(label: string, control: HTMLElement, help?: Child): HTMLLabelElement {
  return h("label", "field", h("span", "field-label", label), control, help ? h("span", "hint", help) : null);
}
export function textInput(value = "", placeholder = ""): HTMLInputElement {
  const i = h("input");
  i.type = "text";
  i.spellcheck = false;
  i.value = value;
  i.placeholder = placeholder;
  return i;
}
export function select(options: [string, string][], value: string, label?: string): HTMLSelectElement {
  const s = h("select", "pick");
  s.replaceChildren(...options.map(([v, text]) => new Option(text, v)));
  s.value = value;
  if (label) s.setAttribute("aria-label", label);
  return s;
}
export function checkbox(text: string, checked: boolean): { box: HTMLLabelElement; input: HTMLInputElement } {
  const input = h("input");
  input.type = "checkbox";
  input.checked = checked;
  return { box: h("label", "check", input, ` ${text}`), input };
}

/**
 * A form in a dialog over the page. `run` does the work when the form is sent: when it
 * throws, the dialog stays and says why; otherwise it closes.
 */
export function openDialog(o: { title: string; body: Child[]; submit: string; danger?: boolean; run: () => void | Promise<void>; focus?: HTMLElement }): void {
  const dialog = h("dialog", "dialog");
  const error = h("p", "error");
  error.hidden = true;
  const go = h("button", o.danger ? "danger" : "primary", o.submit);
  go.type = "submit";
  const cancel = button("Cancel", () => dialog.close());
  const form = h("form", "form", h("h2", null, o.title), ...o.body, error, h("div", "dialog-foot", cancel, go));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.hidden = true;
    go.disabled = true;
    try { await o.run(); dialog.close(); }
    catch (err) { error.textContent = (err as Error).message; error.hidden = false; }
    finally { go.disabled = false; }
  });
  dialog.append(form);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  (o.focus ?? go).focus();
}

/** A key that is shown this once: the server keeps only its hash. */
export function showSecret(title: string, text: string, secret: string): void {
  const dialog = h("dialog", "dialog");
  const copyBtn = h("button", "iconbtn", icon("copy"));
  copyBtn.type = "button";
  copyBtn.title = "Copy";
  copyBtn.setAttribute("aria-label", "Copy");
  copyBtn.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(secret); copyBtn.replaceChildren(icon("check")); setTimeout(() => copyBtn.replaceChildren(icon("copy")), 1200); }
    catch { toast("Could not copy"); }
  });
  const done = button("I have copied it", () => dialog.close(), "primary");
  dialog.append(h("div", "form", h("h2", null, title), h("p", null, text), h("div", "secret", h("code", null, secret), copyBtn),
    hint("Copy it now: it is not shown again."), h("div", "dialog-foot", done)));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  done.focus();
}

// ---------- how amounts are written ----------

export const when = (iso?: string) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
export const ago = (iso?: string) => {
  if (!iso) return "";
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString([], { dateStyle: "medium" });
};
/** Dollars: cents as they are written, smaller amounts with the digits that tell them apart. */
export const usd = (n: unknown) => (typeof n === "number" ? `$${n === 0 ? "0.00" : n < 0.01 ? n.toPrecision(2) : n < 1 ? n.toFixed(4).replace(/0{1,2}$/, "") : n.toFixed(2)}` : "");
/** Each application counts in a credit of its own, written $ and its name. */
export const unit = (application: string) => `$${application}`;
const plain = (n: number) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n < 0.01 ? n.toPrecision(2) : n < 10 ? n.toFixed(2).replace(/\.?0+$/, "") : n < 1000 ? n.toFixed(1).replace(/\.0$/, "") : Math.round(n).toLocaleString("en-US"));
export const credits = (n: unknown, application: string) => (typeof n === "number" ? `${plain(n)} ${unit(application)}` : "");
export const tokens = (n: unknown) => {
  if (typeof n !== "number") return "";
  return n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)} k` : n.toLocaleString("en-US");
};
export const percent = (share: number) => `${Math.round(share * 100)}%`;
export const seconds = (ms?: number) => (typeof ms === "number" ? `${(ms / 1000).toFixed(1)} s` : "");
export const shortModel = (m: unknown) => String(m ?? "").replace(/^claude-/, "");

/** The choice of how far back a page looks. "0" is everything. */
export const WINDOWS: [string, string][] = [["1", "Last 24 hours"], ["7", "Last 7 days"], ["30", "Last 30 days"], ["0", "All time"]];
export const windowWords = (days: string) => (WINDOWS.find(([v]) => v === days)?.[1] ?? "Last 7 days").toLowerCase();
