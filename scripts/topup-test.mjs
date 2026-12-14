// Checks the top-up key against a running CCaaS server: an application's server adds
// credit for its own users after a payment, each payment once, and can do nothing else
// with that key; the application's task key still cannot top up.
//
//   node scripts/topup-test.mjs <base url> <owner token>
//   node scripts/topup-test.mjs http://localhost:8787 "$(./ccaas token)"
//
// Nothing is sent to Claude. The test applications are deleted again; the balances and
// ledger lines stay in the server's data.

const [base, owner] = process.argv.slice(2);
if (!base || !owner) {
  console.error("usage: node scripts/topup-test.mjs <base url> <owner token>");
  process.exit(2);
}
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const run = Date.now().toString(36);

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 700)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);

async function call(method, path, { token = owner, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const definition = (name) => ({ name, domain: ["*"], models: ["claude-haiku-5-5"], requests: { ask: { credit: 2 } } });
const A = `topup-test-a-${run}`;
const B = `topup-test-b-${run}`;

try {
  const a = await call("POST", "/applications", { body: definition(A) });
  const b = await call("POST", "/applications", { body: definition(B) });
  if (a.status !== 201 || b.status !== 201) throw new Error(`could not register the test applications: ${JSON.stringify(a.body)}`);
  const taskKey = a.body.key;

  section("Making the key");
  let r = await call("POST", `/applications/${A}/topup-key`, { body: {} });
  check("the owner makes a top-up key, shown once", r.status === 201 && typeof r.body.key === "string" && r.body.key !== taskKey && typeof r.body.application?.topupTokenId === "string", r);
  const first = r.body.key;
  r = await call("POST", `/applications/${A}/topup-key`, { token: taskKey, body: {} });
  check("the application's task key cannot make one", r.status === 403, r);
  r = await call("POST", "/applications/no-such-app/topup-key", { body: {} });
  check("no key for an application that is not registered", r.status === 404, r);
  r = await call("GET", "/whoami", { token: first });
  check("the key says what it is for", r.status === 200 && r.body.topUpFor === A && r.body.application === null, r);

  section("Topping up after a payment");
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: 100, paymentId: `pay-${run}-1`, note: "order 1" } });
  check("credit is added", r.status === 200 && r.body.quota?.balance === 100 && r.body.duplicate === false, r);
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: 100, paymentId: `pay-${run}-1` } });
  check("the same payment sent again adds nothing and says so", r.status === 200 && r.body.quota?.balance === 100 && r.body.duplicate === true, r);
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-2", credits: 100, paymentId: `pay-${run}-1` } });
  check("the same payment for another user is refused", r.status === 409 && r.body.code === "payment_id_used", r);
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: 500, paymentId: `pay-${run}-1` } });
  check("the same payment for more credits is refused", r.status === 409 && r.body.code === "payment_id_used", r);
  const many = await Promise.all(Array.from({ length: 8 }, () => call("POST", "/quotas", { token: first, body: { userToken: "u-3", credits: 10, paymentId: `pay-${run}-race` } })));
  r = await call("GET", "/quotas?userToken=u-3", { token: first });
  check("a payment sent eight times at once counts once", many.every((m) => m.status === 200) && many.filter((m) => m.body.duplicate === false).length === 1 && r.body.quotas?.[0]?.balance === 10, { many: many.map((m) => [m.status, m.body.duplicate]), r });
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: 5, paymentId: `pay-${run}-2` } });
  check("another payment adds to the balance", r.status === 200 && r.body.quota?.balance === 105, r);
  r = await call("GET", `/quotas/ledger?application=${A}&userToken=u-1`);
  const line = r.body.entries?.find((e) => e.paymentId === `pay-${run}-1`);
  check("the ledger names the payment and where the credit came from", line?.kind === "topup" && line.source === "payment" && line.credits === 100 && line.note === "order 1", r.body.entries);

  section("What the key cannot do");
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: 10 } });
  check("no top-up without a payment id", r.status === 400 && r.body.code === "payment_id_required", r);
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: -10, paymentId: `pay-${run}-3` } });
  check("it cannot take credit back", r.status === 400 && r.body.code === "invalid_quota", r);
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: 1.5, paymentId: `pay-${run}-4` } });
  check("credits are whole numbers", r.status === 400, r);
  r = await call("POST", "/quotas", { token: first, body: { application: B, userToken: "u-1", credits: 10, paymentId: `pay-${run}-5` } });
  check("it cannot top up another application", r.status === 403 && r.body.code === "topup_only", r);
  r = await call("GET", `/quotas?application=${B}`, { token: first });
  check("it reads its own application's balances only", r.status === 200 && r.body.quotas.every((q) => q.application === A) && r.body.quotas.length >= 2, r);
  r = await call("POST", "/tasks", { token: first, body: { request: "ask", userToken: "u-1", trackId: `topup-test.${run}.1`, input: "hi", wait: false } });
  check("it cannot send tasks", r.status === 403 && r.body.code === "topup_only", r);
  r = await call("GET", "/sessions", { token: first });
  check("it cannot read sessions", r.status === 403 && r.body.code === "topup_only", r);
  r = await call("POST", "/sessions", { token: first, body: {} });
  check("it cannot create sessions", r.status === 403 && r.body.code === "topup_only", r);
  r = await call("GET", "/applications", { token: first });
  check("it cannot read the registry", r.status === 403, r);
  r = await call("POST", "/quotas", { token: taskKey, body: { userToken: "u-1", credits: 1000, paymentId: `pay-${run}-6` } });
  check("the task key still cannot top up", r.status === 403, r);

  section("The owner");
  r = await call("POST", "/quotas", { body: { application: A, userToken: "u-1", credits: 3, paymentId: `pay-${run}-1` } });
  check("a payment id is counted once for the owner too", r.status === 409 && r.body.code === "payment_id_used", r);
  r = await call("POST", "/quotas", { body: { application: B, userToken: "u-1", credits: 7, paymentId: `pay-${run}-1` } });
  check("the same payment id in another application is its own", r.status === 200 && r.body.quota?.balance === 7, r);
  r = await call("POST", "/quotas", { body: { application: A, userToken: "u-1", credits: -5 } });
  check("the owner still tops up and takes back by hand", r.status === 200 && r.body.quota?.balance === 100, r);
  const tokens = await call("GET", "/tokens");
  const row = tokens.body.tokens?.find((t) => t.topUpFor === A);
  check("the token list says which token is a top-up key", Boolean(row) && row.name === `topup:${A}`, tokens.body.tokens?.slice(-4));
  r = await call("DELETE", `/tokens/${row?.id}`);
  check("it is not revoked from the token list by mistake", r.status === 409 && r.body.code === "application_key", r);

  section("Switching off, replacing, removing");
  await call("PUT", `/applications/${A}`, { body: { ...definition(A), name: undefined, enabled: false } });
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: 1, paymentId: `pay-${run}-7` } });
  check("no top-up while the application is switched off", r.status === 403 && r.body.code === "application_disabled", r);
  r = await call("PUT", `/applications/${A}`, { body: { ...definition(A), name: undefined, enabled: true } });
  check("changing the application keeps its top-up key", r.status === 200 && typeof r.body.application?.topupTokenId === "string", r);
  r = await call("POST", `/applications/${A}/topup-key`, { body: {} });
  const second = r.body.key;
  check("a new key can be made", r.status === 201 && second !== first, r);
  r = await call("POST", "/quotas", { token: first, body: { userToken: "u-1", credits: 1, paymentId: `pay-${run}-8` } });
  check("the key before stops working", r.status === 401, r);
  r = await call("POST", "/quotas", { token: second, body: { userToken: "u-1", credits: 1, paymentId: `pay-${run}-8` } });
  check("the new one works", r.status === 200 && r.body.quota?.balance === 101, r);
  r = await call("DELETE", `/applications/${A}/topup-key`);
  check("the owner removes the key", r.status === 200 && r.body.application?.topupTokenId === undefined, r);
  r = await call("GET", "/whoami", { token: second });
  check("a removed key is no login", r.status === 401, r);
  r = await call("POST", `/applications/${B}/topup-key`, { body: {} });
  const ofB = r.body.key;
  await call("DELETE", `/applications/${B}`);
  r = await call("GET", "/whoami", { token: ofB });
  check("deleting an application ends its top-up key", r.status === 401, r);

  // The records of a deleted application can be removed; a registered one's cannot.
  r = await call("DELETE", `/records/${A}`);
  check("DELETE /records of a registered application: 409", r.status === 409 && r.body.code === "application_registered", r);
  r = await call("GET", "/records");
  check("GET /records lists B, deleted, with its records", r.status === 200 && r.body.applications.some((a) => a.name === B && !a.registered), r);
  r = await call("DELETE", `/records/${B}`);
  check("DELETE /records of a deleted application removes its credit and ledger", r.status === 200 && r.body.removed.balances >= 1 && r.body.removed.ledger >= 1, r);
  r = await call("GET", `/quotas/ledger?application=${B}`);
  check("its ledger is empty afterwards", r.status === 200 && r.body.entries.length === 0, r);
  r = await call("DELETE", `/records/${B}`);
  check("again: 404", r.status === 404, r);
} finally {
  // The test leaves nothing behind: its applications, then their credit, ledger and runs.
  await call("DELETE", `/applications/${A}`);
  await call("DELETE", `/applications/${B}`);
  await call("DELETE", `/records/${A}`).catch(() => {});
  await call("DELETE", `/records/${B}`).catch(() => {});
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join("\n")); process.exit(1); }
