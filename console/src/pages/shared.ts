// What several pages of one application share: how a run's ending is written, the run's
// own dialog, the dialog that gives credit, and the sums of margin.
import { type Application, type LedgerEntry, put, type Run } from "../api.js";
import { chip, credits, field, h, hint, link, openDialog, seconds, shortModel, textInput, toast, tokens, unit, usd, when } from "../ui.js";
import { at, go, place } from "../router.js";

const OUTCOME: Record<string, [string, "ok" | "warn" | "bad" | undefined]> = {
  completed: ["completed", "ok"], over_limit: ["over limit", "warn"], timed_out: ["timed out", "warn"],
  failed: ["failed", "bad"], interrupted: ["stopped", undefined], deleted: ["deleted", undefined], not_started: ["not started", undefined],
};
export function outcomeChip(outcome: string, title?: string): HTMLElement {
  const [text, kind] = OUTCOME[outcome] ?? [outcome.replace(/_/g, " "), undefined];
  const c = chip(text, kind);
  if (title) c.title = title;
  return c;
}
export const OUTCOME_CHOICES: [string, string][] = [["", "Every result"], ["completed", "Completed"], ["over_limit", "Over limit"], ["timed_out", "Timed out"], ["other", "Failed or stopped"]];

/** A cost in dollars, in the application's credit when it has a rate. */
export const costIn = (app: Application, dollars: unknown) =>
  typeof dollars !== "number" ? "" : app.creditUsd ? credits(dollars / app.creditUsd, app.name) : usd(dollars);

/** What is left of what was charged once the cost is paid, as a share; undefined without a rate or without charges. */
export function margin(app: Application, chargedCredits: number, costUsd: number): number | undefined {
  if (!app.creditUsd || chargedCredits <= 0) return undefined;
  const charged = chargedCredits * app.creditUsd;
  return (charged - costUsd) / charged;
}
export function marginCell(m: number | undefined): HTMLElement | string {
  if (m === undefined) return "";
  const text = `${Math.round(m * 100)}%`;
  return m < 0 ? h("span", "minus", text) : text;
}

export const sumTokens = (t?: { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }) =>
  (t ? t.input + t.output + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h : 0);

/** Everything the record holds about one run. */
export function runDialog(app: Application, run: Run, entry?: LedgerEntry): void {
  const t = run.cost?.tokens;
  const row = (label: string, value: Node | string | undefined | false) => (value ? h("div", "kv", h("span", "hint", label), h("span", null, value)) : null);
  const dialog = h("dialog", "dialog wide");
  const close = h("button", "primary", "Close");
  close.type = "button";
  close.addEventListener("click", () => dialog.close());
  const session = link(at.session(app.name, run.sessionId), "read the conversation");
  session.addEventListener("click", () => dialog.close());
  dialog.append(h("div", "form",
    h("h2", null, `${run.request} for ${run.userToken}`),
    h("div", "kvs",
      row("When", when(run.ts)), row("Result", outcomeChip(run.outcome)), row("Limit it hit", run.overLimit),
      row("Took", seconds(run.durationMs)), row("Model", run.model), row("Backend", run.backend),
      row("Model calls", run.cost?.modelCalls !== undefined && String(run.cost.modelCalls)),
      row("Tokens", t && `${tokens(t.input)} input, ${tokens(t.output)} output, ${tokens(t.cacheRead)} read from cache, ${tokens(t.cacheWrite5m + t.cacheWrite1h)} written to cache`),
      row("Cost at API prices", run.cost?.simulatedUsd !== undefined && `${usd(run.cost.simulatedUsd)}${app.creditUsd ? `, which is ${costIn(app, run.cost.simulatedUsd)}` : ""}`),
      row("Models without a price", run.cost?.unpriced?.join(", ")),
      row("Price", credits(run.credit, app.name)), row("Charged", credits(run.charged, app.name)),
      row("Balance after", entry && credits(entry.balance, app.name)),
      row("Track id", h("code", null, run.trackId)), row("Session", run.sessionId && session),
    ),
    h("div", "dialog-foot", close)));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/** The form that gives credit to a user of this application, or takes some back. */
export function creditDialog(app: Application, userToken?: string, take = false): void {
  const user = textInput(userToken ?? "", "the application's id for the user");
  const amount = textInput("", take ? "for example 10" : "for example 50");
  amount.inputMode = "numeric";
  const note = textInput("", "optional, kept in the ledger");
  if (userToken) user.disabled = true;
  openDialog({
    title: take ? `Take credit back from ${userToken}` : userToken ? `Give credit to ${userToken}` : `Give credit to a user of ${app.name}`,
    body: [
      field("User token", user, userToken ? undefined : "A user who has no credit yet appears in the list once given some."),
      field(`Credits, in ${unit(app.name)}`, amount, take ? "Only what is available can be taken back." : undefined),
      field("Note", note),
    ],
    submit: take ? "Take back" : "Give credit",
    focus: userToken ? amount : user,
    run: async () => {
      const n = Number(amount.value);
      const token = user.value.trim();
      if (!token) throw new Error("Enter the user token.");
      if (!Number.isInteger(n) || n <= 0) throw new Error("Enter a whole number of credits above 0.");
      await put.credit(app.name, token, take ? -n : n, note.value.trim() || undefined);
      toast(take ? `${credits(n, app.name)} taken back.` : `${credits(n, app.name)} given.`);
      const here = place().path;
      // On the user's own page the page is drawn again; from a list the user's page opens.
      if (here[2] === "users" && here[3] === token) go(location.hash.slice(1));
      else go(`/apps/${encodeURIComponent(app.name)}/users/${encodeURIComponent(token)}`);
    },
  });
}

export const modelCell = (model: string) => h("span", null, shortModel(model));
export { hint };
