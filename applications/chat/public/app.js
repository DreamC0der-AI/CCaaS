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
  $("price").textContent = me.pricePerMessage ? `${me.pricePerMessage} credit${me.pricePerMessage === 1 ? "" : "s"} per message` : "";
  return me;
}

// ----- conversations -----
async function refreshList() {
  const { conversations } = await api("GET", "/conversations");
  $("list").replaceChildren(...conversations.map((c) => {
    const row = el("div", `item${c.id === current ? " active" : ""}`);
    const open = el("button", "quiet title", c.title);
    open.addEventListener("click", () => void openConversation(c.id));
    const remove = el("button", "quiet remove", "×");
    remove.title = "Delete this conversation";
    remove.addEventListener("click", async () => {
      if (!confirm("Delete this conversation?")) return;
      try { await api("DELETE", `/conversations/${c.id}`); } catch (err) { return note(err.message); }
      if (current === c.id) { current = undefined; showMessages([]); }
      void refreshList();
    });
    row.append(open, remove);
    return row;
  }));
}
function bubble(role, text, extra) {
  const b = el("div", `msg ${role}`);
  b.append(el("div", "text", text));
  if (extra) b.append(el("div", "muted small", extra));
  return b;
}
function showMessages(messages) {
  const box = $("messages");
  if (!messages.length) return box.replaceChildren(el("div", "empty muted", "Ask something. Each reply costs credits, counted by CCaaS for your account in this application."));
  box.replaceChildren(...messages.map((m) => bubble(m.role, m.text, m.role === "assistant" && m.charged ? `${m.charged} credit${m.charged === 1 ? "" : "s"}` : undefined)));
  box.scrollTop = box.scrollHeight;
}
async function openConversation(id) {
  current = id;
  const c = await api("GET", `/conversations/${id}`);
  showMessages(c.messages);
  void refreshList();
  $("text").focus();
}
$("new").addEventListener("click", () => { current = undefined; showMessages([]); void refreshList(); $("text").focus(); });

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
    if (!current) current = (await api("POST", "/conversations", {})).id;
    const box = $("messages");
    if (box.querySelector(".empty")) box.replaceChildren();
    const mine = bubble("user", text);
    const waiting = bubble("assistant", "…");
    waiting.classList.add("waiting");
    box.append(mine, waiting);
    box.scrollTop = box.scrollHeight;
    input.value = "";
    try {
      const r = await api("POST", `/conversations/${current}/messages`, { text });
      waiting.replaceWith(bubble("assistant", r.reply, r.charged ? `${r.charged} credit${r.charged === 1 ? "" : "s"}` : undefined));
      showCredits(r.credits);
      box.scrollTop = box.scrollHeight;
      void refreshList();
      void refreshMe();
    } catch (err) {
      // Not sent: the message goes back into the box, and nothing was charged.
      mine.remove();
      waiting.remove();
      input.value = text;
      note(err.message);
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
