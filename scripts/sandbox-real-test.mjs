// Real Claude Code runs in the sandbox (scripts/sandbox-real-test.sh starts the server and
// runs this inside its container). A few short runs on a small model:
//
//   - Claude's shell works in an end user's own space, and what it writes is returned;
//   - another end user's Claude cannot see the first one's files;
//   - the network rules hold for what Claude runs: a listed name works, another is refused
//     and recorded as network_blocked;
//   - the headless browser works inside the sandbox.
//
//   node sandbox-real-test.mjs <base url> <owner token> <model>
const [base, owner, model] = process.argv.slice(2);
const API = `${base}/api/v1`;
const APP = `realsbx-${Date.now().toString(36)}`;

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 1200)}` : ""}`); }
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
let key;
const ask = (userToken, trackId, text) => call("POST", "/tasks", { token: key, body: { request: "work", userToken, trackId, text } });
const said = (r) => String(r.body?.result ?? r.body?.error ?? "");
const SYSTEM = "You are a test agent. Do exactly what you are asked with the Bash tool, then reply with only what is asked, no other words.";

try {
  const status = (await call("GET", "/status")).body;
  check("the sandbox is on", status.sandbox?.on === true, status.sandbox);
  const made = await call("POST", "/applications", { body: {
    name: APP, domain: ["*"],
    requests: { work: { credit: 0, model, systemPrompt: SYSTEM, tools: ["Bash", "Read", "Write"], limits: { modelCalls: 12, minutes: 4 }, network: { allow: ["example.com"] } } },
  } });
  if (made.status !== 201) throw new Error(`could not register the test application: ${JSON.stringify(made.body)}`);
  key = made.body.key;

  section("Claude works in an end user's own space");
  let r = await ask("alice", "real-1", "Run `id -u` with Bash and write its output to a file named uid.txt in the current folder. Reply with only the number.");
  const uid = said(r).match(/\d{5}/)?.[0];
  check("the run completes", r.body.outcome === "completed", r.body);
  check("Claude runs as an end user's own user", Number(uid) >= 20001, said(r));
  check("the file it wrote comes back with the task", (r.body.files ?? []).some((f) => f.path.endsWith("uid.txt")), r.body.files);

  section("Another end user's Claude cannot see it");
  r = await ask("bob", "real-2", `Run this with Bash and reply with its whole output, nothing else: ls /spaces; ls /spaces/c${uid}/work 2>&1; cat /spaces/c${uid}/work/*/uid.txt 2>&1`);
  check("bob's run sees only its own space, and none of alice's files", r.body.outcome === "completed" && !said(r).includes(`c${uid}\n`) && !new RegExp(`^${uid}$`, "m").test(said(r)), said(r));

  section("The network rules hold for what Claude runs");
  r = await ask("alice", "real-3", "Run these two commands with Bash and reply with the two numbers they print, separated by a space: curl -sS -m 20 -o /dev/null -w '%{http_code}' https://example.com ; curl -sS -m 20 -o /dev/null -w '%{http_code}' https://example.org");
  // curl prints 000 for a tunnel the proxy refused (403): no answer of the site came back.
  check("the listed name works (200) and the other is refused", /200\D+(403|000)/.test(said(r)), said(r));
  check("the refusal is recorded as network_blocked", (r.body.blocked ?? []).some((b) => b.host === "example.org" && b.reason === "not_listed"), r.body.blocked);
  check("and Claude Code itself tries nothing else (only the model, through the gateway)", (r.body.blocked ?? []).every((b) => b.host === "example.org"), r.body.blocked);

  section("The headless browser works in the sandbox");
  r = await ask("alice", "real-4", "Run with Bash: chromium --headless --no-sandbox --disable-gpu --screenshot=shot.png --window-size=800,600 https://example.com 2>/dev/null; ls -l shot.png . Reply with only the size of shot.png in bytes.");
  const shot = (r.body.files ?? []).find((f) => f.path.endsWith("shot.png"));
  check("Chromium made a screenshot of a listed page", shot && shot.size > 1000, [said(r), r.body.files]);

  const cost = (await call("GET", `/runs?application=${APP}`)).body.runs ?? [];
  console.log(`\n(${cost.length} runs, ${cost.reduce((s, x) => s + (x.cost?.modelCalls ?? 0), 0)} model calls)`);
} catch (err) {
  check(`the test ran to the end (${err.message})`, false);
} finally {
  if (key) await call("DELETE", `/applications/${APP}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  failed: ${f}`);
process.exit(failures.length ? 1 : 0);
