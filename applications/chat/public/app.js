// The chat demo's page. It talks to its own server only (/api/...): it never sees a
// key of CCaaS, and it does not know its own user token.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(path.endsWith("/messages") ? 300000 : 30000),
  }).catch((err) => { throw new Error(err.name === "TimeoutError" ? "The server did not answer in time." : "The server cannot be reached."); });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !["/login", "/signup"].includes(path)) showDoor();
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { status: res.status, code: data.code });
  return data;
}

let current; // the open conversation's id
let sending = false;
let modes = []; // the kinds of conversation: plain chat, and chat with web access
let mode = "chat"; // the kind of the open conversation, or of the next one to start

// ----- the door -----
function showDoor() { $("app").hidden = true; $("door").hidden = false; $("door-name").focus(); }
async function enter(path) {
  const error = $("door-error");
  error.hidden = true;
  try {
    await api("POST", path, { name: $("door-name").value, password: $("door-password").value });
    $("door-password").value = "";
    await start();
  } catch (err) { error.textContent = err.message; error.hidden = false; }
}
$("door-form").addEventListener("submit", (e) => { e.preventDefault(); void enter("/login"); });
$("door-signup").addEventListener("click", () => { if ($("door-form").reportValidity()) void enter("/signup"); });
$("logout").addEventListener("click", async () => { await api("POST", "/logout", {}); current = undefined; showDoor(); });

// ----- credit -----
function showCredits(n) { if (typeof n === "number") $("credits").textContent = String(n); }
async function refreshMe() {
  const me = await api("GET", "/me");
  $("name").textContent = me.name;
  showCredits(me.credits);
  $("buy").hidden = me.shop === false;
  $("price").textContent = me.pricePerMessage ? `${me.pricePerMessage} credit${me.pricePerMessage === 1 ? "" : "s"} per message` : "";
  modes = me.modes ?? [];
  showMode();
  return me;
}

// ----- conversations -----
async function refreshList() {
  const { conversations } = await api("GET", "/conversations");
  $("list").replaceChildren(...conversations.map((c) => {
    const row = el("div", `item${c.id === current ? " active" : ""}`);
    const open = el("button", "quiet title", c.title);
    if (c.mode === "web") { const tag = el("span", "tag", "web"); tag.title = "Chat with web access"; open.prepend(tag); }
    open.addEventListener("click", () => void openConversation(c.id));
    const remove = el("button", "quiet remove", "×");
    remove.title = "Delete this conversation";
    remove.addEventListener("click", async () => {
      if (!confirm("Delete this conversation?")) return;
      try { await api("DELETE", `/conversations/${c.id}`); } catch (err) { return note(err.message); }
      if (current === c.id) { current = undefined; showMode(); showMessages([]); }
      void refreshList();
    });
    row.append(open, remove);
    return row;
  }));
}
const creditWord = (n) => (n ? `${n} credit${n === 1 ? "" : "s"}` : undefined);
function bubble(role, text, extra, blocked) {
  const b = el("div", `msg ${role}`);
  b.append(el("div", "text", text));
  // What the sandbox of CCaaS refused while this reply was made (network_blocked).
  if (blocked?.length) {
    const sites = [...new Set(blocked.map((x) => (x.port === 443 || x.port === 80 ? x.host : `${x.host}:${x.port}`)))];
    const n = el("div", "blocked small");
    n.append(el("strong", undefined, "Blocked by the sandbox: "), document.createTextNode(`${sites.join(", ")}. This conversation may reach only the sites listed above.`));
    b.append(n);
  }
  if (extra) b.append(el("div", "muted small", extra));
  return b;
}

// ----- the kind of conversation -----
// A new conversation starts with a choice of two cards: a plain chat, or a chat with web
// access. The choice is remembered for the next new conversation. Once a conversation has
// begun its kind stays, and the bar above the messages says which it is.
let nextMode = "chat"; // what a new conversation will be
const modeById = (id) => modes.find((m) => m.id === id) ?? modes[0];
function sitesLine(m) {
  const list = el("div", "sites small");
  list.append(el("span", "muted", "Allowed sites:"), ...m.sites.map((site) => el("code", undefined, site)));
  return list;
}
function showMode() {
  const bar = $("mode-bar");
  const fresh = !current;
  if (fresh) mode = nextMode;
  const chosen = modeById(mode);
  $("text").placeholder = chosen && modes.length > 1 ? `Write a message · ${chosen.title}` : "Write a message";
  if (!chosen || modes.length < 2 || fresh) { bar.hidden = true; return; }
  bar.hidden = false;
  const parts = [el("div", "mode-title", chosen.title), el("div", "muted small", chosen.about)];
  if (chosen.sites?.length) parts.push(sitesLine(chosen));
  bar.replaceChildren(...parts);
}
/** The two cards a new conversation starts with. */
function chooser() {
  const box = el("div", "chooser");
  box.append(el("h2", undefined, "What kind of conversation?"));
  const cards = el("div", "mode-cards");
  cards.setAttribute("role", "radiogroup");
  cards.setAttribute("aria-label", "Kind of conversation");
  for (const m of modes) {
    const on = m.id === mode;
    const b = el("button", `mode-card${on ? " on" : ""}`);
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(on));
    b.append(el("strong", undefined, m.title), el("span", "muted small", m.about));
    if (m.sites?.length) b.append(sitesLine(m));
    if (m.price) b.append(el("span", "muted small", `${creditWord(m.price)} per message`));
    b.addEventListener("click", () => { nextMode = m.id; showMode(); showMessages([]); $("text").focus(); });
    cards.append(b);
  }
  box.append(cards, el("p", "muted small", "Each reply costs credits, counted by CCaaS for your account in this application."));
  return box;
}
function showMessages(messages) {
  const box = $("messages");
  if (!messages.length) {
    if (!current && modes.length > 1) return box.replaceChildren(chooser());
    return box.replaceChildren(el("div", "empty muted", "Ask something. Each reply costs credits, counted by CCaaS for your account in this application."));
  }
  box.replaceChildren(...messages.map((m) => bubble(m.role, m.text, m.role === "assistant" ? creditWord(m.charged) : undefined, m.blocked)));
  box.scrollTop = box.scrollHeight;
}
async function openConversation(id) {
  current = id;
  const c = await api("GET", `/conversations/${id}`);
  mode = c.mode ?? "chat";
  showMode();
  showMessages(c.messages);
  void refreshList();
  $("text").focus();
}
$("new").addEventListener("click", () => { current = undefined; showMode(); showMessages([]); void refreshList(); $("text").focus(); });

const note = (text) => { $("note").textContent = text ?? ""; };

$("composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("text");
  const text = input.value.trim();
  if (!text || sending) return;
  sending = true;
  $("send").disabled = true;
  note("");
  try {
    if (!current) { current = (await api("POST", "/conversations", { mode })).id; showMode(); }
    const box = $("messages");
    if (box.querySelector(".empty, .chooser")) box.replaceChildren();
    const mine = bubble("user", text);
    const waiting = bubble("assistant", "…");
    waiting.classList.add("waiting");
    box.append(mine, waiting);
    box.scrollTop = box.scrollHeight;
    input.value = "";
    try {
      const r = await api("POST", `/conversations/${current}/messages`, { text });
      waiting.replaceWith(bubble("assistant", r.reply, creditWord(r.charged), r.blocked));
      showCredits(r.credits);
      box.scrollTop = box.scrollHeight;
      void refreshList();
      void refreshMe();
    } catch (err) {
      // No reply: the message goes back into the box. A run stopped at a limit is still
      // charged (the note says so), so the credit shown is read again.
      mine.remove();
      waiting.remove();
      input.value = text;
      note(err.message);
      void refreshMe().catch(() => {});
      if (err.code === "no_credit") void openShop().catch(() => {});
    }
  } catch (err) { note(err.message); }
  finally { sending = false; $("send").disabled = false; }
});
$("text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composer").requestSubmit(); }
});

// ----- buying credits (simulated) -----
// One click pays: choosing a pack makes an order and pays it. An order that was made
// but not paid (the page was closed, or the payment failed) can be paid from the list.
let paying = false;
function shopNote(text, kind) {
  const n = $("shop-note");
  n.textContent = text ?? "";
  n.className = `shop-note${kind ? ` ${kind}` : ""}`;
}
async function pay(make) {
  if (paying) return;
  paying = true;
  for (const b of $("shop").querySelectorAll(".pack, .order button")) b.disabled = true;
  shopNote("Paying…");
  try {
    const order = await make();
    const r = await api("POST", `/orders/${order.id}/pay`, {});
    showCredits(r.credits);
    shopNote(r.added ? `Paid. ${r.added} credits were added: you now have ${r.credits}.` : `This order was paid already. You have ${r.credits} credits.`, "ok");
    note("");
  } catch (err) {
    shopNote(`The payment did not go through: ${err.message}`, "error");
  } finally {
    paying = false;
    for (const b of $("shop").querySelectorAll(".pack")) b.disabled = false;
    await showOrders().catch(() => {});
  }
}
async function showOrders() {
  const { orders } = await api("GET", "/orders");
  $("orders").replaceChildren(...(orders.length ? orders.map((o) => {
    const row = el("div", "order");
    row.append(el("span", undefined, `${o.credits} credits, ${o.price}`), el("span", "muted small", new Date(o.createdAt).toLocaleString()), el("span", o.status === "paid" ? "ok" : "muted", o.status === "paid" ? "paid" : "not paid"));
    if (o.status !== "paid") {
      const again = el("button", undefined, "Pay");
      again.addEventListener("click", () => void pay(async () => o));
      row.append(again);
    }
    return row;
  }) : [el("div", "muted small", "None yet.")]));
}
async function openShop() {
  const me = await refreshMe();
  shopNote("");
  $("packs").replaceChildren(...me.packs.map((p) => {
    const b = el("button", "pack");
    b.append(el("strong", undefined, `${p.credits} credits`), el("span", "muted", p.price), el("span", "pay-word", "Pay (simulated)"));
    b.addEventListener("click", () => void pay(async () => (await api("POST", "/orders", { pack: p.id })).order));
    return b;
  }));
  await showOrders();
  if (!$("shop").open) $("shop").showModal();
}
$("buy").addEventListener("click", () => void openShop().catch((err) => note(err.message)));
$("shop-close").addEventListener("click", () => $("shop").close());

// ----- start -----
async function start() {
  try { await refreshMe(); } catch { return; } // not logged in: the door is up
  $("door").hidden = true;
  $("app").hidden = false;
  showMessages([]);
  await refreshList();
  $("text").focus();
}
void start();
