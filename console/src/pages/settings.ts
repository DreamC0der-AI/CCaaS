// One application's settings: what it is called, who may call it, its keys, what its
// credit is worth, and deleting it.
import { get, put } from "../api.js";
import { at, go } from "../router.js";
import { button, checkbox, field, h, head, hint, notice, openDialog, showSecret, textInput, toast, unit, usd } from "../ui.js";

const part = (title: string, about: string, ...controls: (Node | null)[]) =>
  h("div", "card setting", h("div", null, h("h2", null, title), h("p", "hint", about)), h("div", "stack", ...controls));

export async function settingsPage(name: string): Promise<Node[]> {
  const app = await get.application(name);
  const filed = app.source === "file";
  const again = () => go(at.settings(name));

  // The key of an application that was just registered is shown here, once.
  const made = sessionStorage.getItem("ccaas.newKey");
  if (made) {
    sessionStorage.removeItem("ccaas.newKey");
    try {
      const { name: n, key } = JSON.parse(made);
      if (n === name && key) showSecret(`Key of ${name}`, `${name} is registered. It sends this key as its Bearer token with every call.`, key);
    } catch { /* nothing to show */ }
  }

  const title = textInput(app.title ?? "", "optional");
  const enabled = checkbox("Switched on. Off: its key is refused until it is on again.", app.enabled);
  const domain = textInput(app.domain.join(", "));
  const nameBox = textInput(app.name);
  nameBox.disabled = true;
  if (filed) for (const c of [title, enabled.input, domain]) c.disabled = true;
  const saving = () => button("Save", async () => {
    await put.application(app, { title: title.value.trim() || undefined, enabled: enabled.input.checked, domain: domain.value.split(",").map((s) => s.trim()).filter(Boolean) });
    toast("Saved.");
    again();
  }, "primary");

  const rate = textInput(app.creditUsd ? String(app.creditUsd) : "", "for example 0.10");
  rate.inputMode = "decimal";
  const saveRate = button(app.creditUsd ? "Change rate" : "Set rate", async () => {
    const text = rate.value.trim().replace(/^\$/, "");
    const n = Number(text);
    if (text && (!Number.isFinite(n) || n <= 0)) throw new Error("Enter a number of dollars above 0, or leave it empty for no rate.");
    await put.rate(name, text ? n : null);
    toast(text ? `1 ${unit(name)} is worth ${usd(n)}.` : "Rate cleared.");
    again();
  }, "primary");

  const cap = textInput(app.dailyUsd ? String(app.dailyUsd) : "", "for example 50");
  cap.inputMode = "decimal";
  const saveCap = button(app.dailyUsd ? "Change cap" : "Set cap", async () => {
    const text = cap.value.trim().replace(/^\$/, "");
    const n = Number(text);
    if (text && (!Number.isFinite(n) || n <= 0)) throw new Error("Enter a number of dollars above 0, or leave it empty for no cap.");
    await put.dailyCap(name, text ? n : null);
    toast(text ? `${name} may spend ${usd(n)} a day.` : "Daily cap cleared.");
    again();
  }, "primary");

  const newKey = (what: string, warning: string, run: () => Promise<{ key: string }>, shown: string) => button(what, () => openDialog({
    title: `${what}?`, body: [h("p", null, warning)], submit: "Make the key",
    run: async () => { const { key } = await run(); again(); showSecret(what, shown, key); },
  }));
  const keyRow = (label: string, about: string, ...buttons: (Node | null)[]) => h("div", "keyrow", h("div", "grow", h("strong", null, label), h("div", "hint", about)), ...buttons);

  const parts: Node[] = [head("Settings")];
  if (filed) parts.push(notice("info", app.fileMissing
    ? `${name} was defined by a file that is gone. It keeps working as it was; it can be deleted here.`
    : `${name} is defined by a file in the applications folder. Its title, callers, requests and key are changed there, followed by a restart of CCaaS. The rate, the daily cap and the top-up key are set here.`));
  parts.push(
    part("General", "The name is part of every call and of the credit's name, so it cannot change.",
      field("Name", nameBox), field("Title", title), enabled.box, filed ? null : h("div", "row end", saving())),
    part("Who may call", "Calls are accepted only with the application's key, and only from these callers.",
      field("Allowed callers", domain, "IP addresses, ranges such as 10.0.0.0/8, domain names of a deployed site, or * for anywhere, separated by commas. From this machine, calls reach the container as 172.16.0.0/12."),
      filed ? null : h("div", "row end", saving()),
      keyRow("Application key", filed ? "Given by the deployment, next to the application's file." : "Sent with every call as the Bearer token. It is shown once, when it is made.",
        filed ? null : newKey("New application key", `The key ${name} has now stops working at once. Every program that calls as ${name} needs the new one. Its tasks and their conversations stay as they are.`, () => put.newKey(name), `The new key of ${name}. It sends this key as its Bearer token with every call.`)),
      keyRow("Top-up key", app.topupTokenId ? "Set. Only for the application's own server: it adds credit after a payment, and nothing else." : "Not made yet. With it, the application's own server adds credit after it has taken a payment.",
        app.topupTokenId ? button("Remove", () => openDialog({ title: "Remove the top-up key?", body: [h("p", null, `The server of ${name} can no longer add credit until a new key is made.`)], submit: "Remove", danger: true, run: async () => { await put.removeTopupKey(name); again(); } })) : null,
        newKey(app.topupTokenId ? "New top-up key" : "Make a top-up key", app.topupTokenId ? "The top-up key it has now stops working at once." : `Only the server of ${name} should hold this key.`, () => put.newTopupKey(name),
          `The top-up key of ${name}. Its server calls POST /api/v1/quotas with this key as the Bearer token and { userToken, credits, paymentId }. The key can add credit and read balances, nothing else.`)),
    ),
    part("Credit", `${name} counts in its own credit, ${unit(name)}. The rate turns what runs cost in dollars into ${unit(name)}, so that cost and price can be compared.`,
      field(`1 ${unit(name)} is worth, in US dollars`, rate, "Usually what you sell one credit for. Empty: no rate."), h("div", "row end", saveRate)),
    part("Daily cap", `The most the runs of ${name} may cost in one day, at API prices. Once today's runs cost that much, new requests are refused (429 daily_cap_reached) until midnight on the server's clock. Users are not charged for a refused request.`,
      field("Per day, in US dollars", cap, "Empty: no cap."), h("div", "row end", saveCap)),
  );
  if (!filed || app.fileMissing) parts.push(part("Delete", "Deleting stops the key at once. The users' credit and the record of runs stay until you remove them on the System page.",
    h("div", "row", button("Delete application", () => openDialog({
      title: `Delete the application ${name}?`,
      body: [h("p", null, "Its key stops working at once. Its users' credit and its record of runs are kept.")],
      submit: "Delete", danger: true,
      run: async () => { await put.deleteApplication(name); go(at.home()); },
    }), "danger-line"))));
  parts.push(hint(`Registered ${new Date(app.createdAt).toLocaleDateString([], { dateStyle: "medium" })}, last changed ${new Date(app.updatedAt).toLocaleDateString([], { dateStyle: "medium" })}.`));
  return parts;
}
