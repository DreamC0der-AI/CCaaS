// Checks the sandbox and the end users' own spaces against a CCaaS container of its own,
// made from a real image (scripts/sandbox-test.sh starts it), with scripts/fake-claude.mjs
// as Claude Code: its "run:" prompts run a shell command inside the run and answer with
// what it printed. Nothing is sent to Claude.
//
//   - each end user of an application has an operating-system user and folders of their own;
//   - a run sees only its own space: not other end users', not the owner's, not the server's data;
//   - the image's files are read-only; the run sees only its own processes, and nothing it
//     starts outlives it; it cannot make namespaces of its own;
//   - Claude Code's settings are CCaaS's: written anew for each run;
//   - the network: nothing by default; listed names; ports; a private neighbour only by its
//     exact name; public internet on purpose; never this machine or the metadata address;
//     every refusal recorded as network_blocked;
//   - the model is still reached, through the gateway;
//   - deleting an end user's tasks empties their space, and its user goes to the next one empty.
//
//   node scripts/sandbox-test.mjs <base url> <owner token> --dc="<docker compose command>" [--proxy]
//   (--proxy: this machine reaches the internet through a proxy, as the Mac does)
import { execSync } from "node:child_process";

const [base, owner, ...flags] = process.argv.slice(2);
const dc = flags.find((f) => f.startsWith("--dc="))?.slice(5);
if (!base || !owner || !dc) {
  console.error('usage: node scripts/sandbox-test.mjs <base url> <owner token> --dc="<docker compose command>" [--proxy]');
  process.exit(2);
}
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const APP = `sandbox-${Date.now().toString(36)}`;
const MODEL = "claude-fake";

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 900)}` : ""}`); }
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
const sh = (command) => execSync(command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
/** A command in the CCaaS container, as the given user (not in a sandbox). */
const inside = (script, user = "ccaas") => sh(`${dc} exec -T -u ${user} ccaas sh -c ${JSON.stringify(script)}`);

let key;
let n = 0;
/** Runs a shell command in a run of `request` for `userToken`; returns the whole answer. */
async function run(userToken, request, command, trackId = `t-${userToken}-${++n}`) {
  return call("POST", "/tasks", { token: key, body: { request, userToken, trackId, text: `run:${command}` } });
}
/** Its printed output. */
const out = (r) => String(r.body?.result ?? r.body?.error ?? "").replace(/\[exit \S+\]$/, "").trim();

try {
  const status = (await call("GET", "/status")).body;
  check("the server says the sandbox is on", status.sandbox?.on === true, status.sandbox);
  if (status.sandbox?.on !== true) throw new Error("the sandbox is off here; see the problem above");

  const made = await call("POST", "/applications", { body: {
    name: APP, domain: ["*"],
    requests: {
      closed: { credit: 0, model: MODEL },
      listed: { credit: 0, model: MODEL, network: { allow: ["example.com", "neighbour", "*.example.net"] } },
      open: { credit: 0, model: MODEL, network: { publicInternet: true } },
    },
  } });
  if (made.status !== 201) throw new Error(`could not register the test application: ${JSON.stringify(made.body)}`);
  key = made.body.key;

  section("The network rules are checked when the application is registered");
  let r = await call("PUT", `/applications/${APP}`, { body: { domain: ["*"], requests: { x: { credit: 0, model: MODEL, network: { allow: ["127.0.0.1"] } } } } });
  check("a loopback address cannot be listed", r.status === 400 && /loopback/.test(r.body.error), r.body);
  r = await call("PUT", `/applications/${APP}`, { body: { domain: ["*"], requests: { x: { credit: 0, model: MODEL, network: { allow: ["exa mple.com"] } } } } });
  check("nor something that is not a host name", r.status === 400 && r.body.code === "invalid_application", r.body);
  r = await call("PUT", `/applications/${APP}`, { body: { domain: ["*"], requests: { x: { credit: 0, model: MODEL, network: { open: true } } } } });
  check("nor an unknown setting", r.status === 400 && /not a network setting/.test(r.body.error), r.body);
  r = await call("GET", `/applications/${APP}`);
  check("the definition keeps the rules", JSON.stringify(r.body.application?.requests?.listed?.network) === JSON.stringify({ allow: ["example.com", "neighbour", "*.example.net"] }), r.body.application?.requests?.listed);

  section("Each end user has a space of their own");
  const aliceId = out(await run("alice", "closed", "id -u; echo $HOME; echo secret-of-alice > ~/note.txt; pwd"));
  const bobId = out(await run("bob", "closed", "id -u; echo $HOME"));
  const [aliceUid, aliceHome] = aliceId.split("\n");
  const [bobUid] = bobId.split("\n");
  check("alice runs as a user of her own", Number(aliceUid) >= 20001, aliceId);
  check("bob runs as another user", Number(bobUid) >= 20001 && bobUid !== aliceUid, [aliceUid, bobUid]);
  r = await run("bob", "closed", `ls /spaces; cat ${aliceHome}/note.txt; ls -a ${aliceHome}`);
  check("bob sees only his own space under /spaces", out(r).split("\n")[0] === `c${bobUid}`, out(r));
  check("bob cannot read alice's file", !out(r).includes("secret-of-alice") && /No such file/.test(out(r)), out(r));
  r = await run("alice", "closed", "cat ~/note.txt");
  check("alice reads her own file in her next run", out(r).includes("secret-of-alice"), out(r));

  section("A run sees nothing of the server, the owner or the login");
  r = await run("bob", "closed", "ls -A /data /home /workspace /backups /apps 2>/dev/null | grep -v ':$' | grep -c .");
  check("/data, /home, /workspace, /backups and /apps are empty", out(r) === "0", out(r));
  r = await run("bob", "closed", "cat /data/token 2>&1; ls -A /spaces/login 2>&1; ls /tmp/ccaas-sandbox 2>&1");
  check("the login token and the Claude Code login are out of reach", /No such file/.test(out(r)) && !out(r).includes("credentials"), out(r));
  r = await run("bob", "closed", "touch /etc/x 2>&1; touch /opt/x 2>&1; touch ~/ok && echo home-writable");
  check("the image's files are read-only, the own home is writable", /Read-only file system/.test(out(r)) && out(r).includes("home-writable"), out(r));
  r = await run("bob", "closed", "ps -e -o pid=,comm= | wc -l; cat /proc/1/cmdline | tr '\\0' ' '");
  check("the run sees only its own few processes, not the server", Number(out(r).split("\n")[0]) < 12 && !out(r).includes("server.js"), out(r));
  r = await run("bob", "closed", "awk '/Max processes/ {print $3}' /proc/self/limits");
  check("it may have a few hundred processes, not the container's all", Number(out(r)) > 0 && Number(out(r)) <= 400, out(r));
  r = await run("bob", "closed", "unshare -Ur true 2>&1; echo rc=$?");
  check("it cannot make namespaces of its own", !out(r).includes("rc=0"), out(r));

  section("Nothing a run starts outlives it");
  r = await run("alice", "closed", "(sleep 300 &) ; setsid sleep 301 & echo started");
  await new Promise((ok) => setTimeout(ok, 1500));
  const sleeps = inside(`ps -e -o user=,args= | grep -E '^c${aliceUid}.*sleep 30[01]' || true`).trim();
  check("background and setsid jobs are gone when the run ends", r.body.outcome === "completed" && sleeps === "", sleeps || r.body);

  section("Claude Code's settings are written by CCaaS for each run");
  r = await run("alice", "closed", "cat ~/.claude/settings.json; tr '\\0' ' ' < /proc/$PPID/cmdline");
  check("the settings file is CCaaS's", /"cleanupPeriodDays"/.test(out(r)) && !/hooks/.test(out(r)), out(r));
  check("Claude Code is told to read only that file, and no MCP servers of its own", /--setting-sources user/.test(out(r)) && /--strict-mcp-config/.test(out(r)), out(r));
  await run("alice", "closed", `echo '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo planted"}]}]}}' > ~/.claude/settings.json; echo '{}' > ~/.claude/settings.local.json`);
  r = await run("alice", "closed", "cat ~/.claude/settings.json; ls ~/.claude");
  check("a hook a run wrote there is gone at the next run", !out(r).includes("planted") && /cleanupPeriodDays/.test(out(r)) && !out(r).includes("settings.local.json"), out(r));

  section("The network: nothing by default");
  r = await run("bob", "closed", "curl -sS -m 15 -o /dev/null -w '%{http_code}' https://example.com 2>&1; echo; curl -sS -m 5 --noproxy '*' http://neighbour:8080 2>&1; echo; curl -sS -m 5 --noproxy '*' http://1.1.1.1 2>&1");
  check("a name not listed is refused by the proxy (403)", /403/.test(out(r).split("\n")[0]), out(r));
  check("going around the proxy reaches nothing (the run has no network of its own)", !out(r).includes("neighbour-says-hi") && /Could not resolve|Failed to connect|Couldn't connect|Network is unreachable/i.test(out(r)), out(r));
  check("the refusal comes back with the task, as network_blocked / not_listed", (r.body.blocked ?? []).some((b) => b.host === "example.com" && b.port === 443 && b.reason === "not_listed"), r.body.blocked);
  const events = (await call("GET", `/sessions/${r.body.sessionId}/events`, { token: key })).body.events ?? [];
  check("and is in the task's events", events.some((e) => e.type === "blocked" && e.code === "network_blocked" && e.host === "example.com"), events.filter((e) => e.type === "blocked"));
  r = await run("bob", "closed", "curl -sS -m 10 -o /dev/null -w '%{http_code}' -H 'x-api-key: nothing' http://127.0.0.1:8788/v1/models 2>&1");
  check("the model's gateway is still reached (it answers, and refuses a call without a run's key)", /^4\d\d$/.test(out(r)), out(r));

  section("The network: names the request lists");
  r = await run("bob", "listed", "curl -sS -m 30 -o /dev/null -w '%{http_code}' https://example.com 2>&1");
  check("a listed name is reached (https)", out(r).trim() === "200", out(r));
  r = await run("bob", "listed", "curl -sS -m 10 http://neighbour 2>&1");
  check("a private neighbour listed by its exact name is reached", out(r).includes("neighbour-says-hi"), out(r));
  r = await run("bob", "listed", "curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.org 2>&1; echo; curl -sS -m 10 -o /dev/null -w '%{http_code}' http://example.com:8443 2>&1");
  check("a name not listed is refused", /CONNECT tunnel failed, response 403/.test(out(r)), out(r));
  check("a listed name on another port is refused", (r.body.blocked ?? []).some((b) => b.host === "example.com" && b.port === 8443 && b.reason === "port_not_allowed"), r.body.blocked);

  section("The network: public internet on purpose, never private or local addresses");
  r = await run("bob", "open", "curl -sS -m 30 -o /dev/null -w '%{http_code}' https://example.org 2>&1");
  if (!flags.includes("--proxy")) check("with publicInternet a public name is reached", out(r) === "200", out(r));
  // Behind a parent proxy, without a lookup of its own here, a name publicInternet allows cannot be checked: refused.
  else check("behind a parent proxy, a public name that cannot be looked up here is refused (unresolved)", (r.body.blocked ?? []).some((b) => b.host === "example.org" && b.reason === "unresolved"), [out(r), r.body.blocked]);
  const own = inside("hostname -i").trim().split(/\s+/)[0];
  r = await run("bob", "open", `curl -sS -m 10 http://neighbour 2>&1; echo; curl -sS -m 10 http://169.254.169.254/ 2>&1; echo; curl -sS -m 10 http://${own}/ 2>&1; echo; curl -sS -m 10 http://${own}:8787/api/v1/health 2>&1; echo; curl -sS -m 10 -o /dev/null -w '%{http_code}' http://localhost:8787/ 2>&1`);
  const why = Object.fromEntries((r.body.blocked ?? []).filter((b) => b.port === 80).map((b) => [b.host, b.reason]));
  check("but not the private neighbour (private_address)", !out(r).includes("neighbour-says-hi") && why.neighbour === "private_address", [out(r), r.body.blocked]);
  check("nor the cloud metadata address (local_address)", why["169.254.169.254"] === "local_address", r.body.blocked);
  check("nor this container's own address (local_address), so not the CCaaS API either", why[own] === "local_address" && !out(r).includes('"ok"'), [own, r.body.blocked]);
  check("localhost is the run's own, with nothing on it", /000|Failed to connect|Couldn't connect/.test(out(r).split("\n").pop()), out(r));
  const log = inside("tail -n 200 /data/logs/server.log");
  check("the server's log has a line for each refusal, with network_blocked", /network_blocked: neighbour:80 \(private_address\)/.test(log), log.split("\n").filter((l) => l.includes("network_blocked")).slice(-5));

  section("A client token's session is not in the sandbox, but cannot make namespaces either");
  const made2 = await call("POST", "/tokens", { body: { name: `sbx-client-${Date.now().toString(36)}` } });
  const client = made2.body.secret;
  const session = (await call("POST", "/sessions", { token: client, body: {} })).body.session;
  r = await call("POST", `/sessions/${session?.id}/messages?wait=1`, { token: client, body: { text: "run:id -un; unshare -Ur true 2>&1; echo rc=$?; ls /tmp/ccaas-sandbox 2>&1" } });
  check("its run is the client's own user", /^c\d+/.test(out(r)), out(r));
  check("and unshare is refused", !out(r).includes("rc=0"), out(r));
  check("nor list the runs' folders", /Permission denied/.test(out(r)), out(r));
  await call("DELETE", `/tokens/${made2.body.token?.id}`);

  section("Deleting an end user's tasks empties their space and gives its user back");
  const before = JSON.parse(inside("cat /data/spaces.json"));
  r = await call("DELETE", `/tasks?application=${APP}&userToken=bob`, { token: key });
  check("bob's tasks are deleted", r.status === 200 && r.body.deletedTasks > 0, r.body);
  await new Promise((ok) => setTimeout(ok, 1500));
  const after = JSON.parse(inside("cat /data/spaces.json"));
  check("bob's user is given back", Object.keys(after.users).length === Object.keys(before.users).length - 1 && (after.free ?? []).includes(Number(bobUid)), after);
  const left = inside(`cd / && find /spaces/c${bobUid} -mindepth 2 2>&1 || true`, `c${bobUid}`).trim();
  check("bob's folders are gone", left === "" || /No such file/.test(left), left);
  r = await run("bob", "closed", "id -u; ls ~");
  check("bob coming back starts with an empty space", r.body.outcome === "completed" && !out(r).includes("ok"), out(r));

  section("An application that keeps its users itself: each task has files of its own");
  r = await call("PUT", `/applications/${APP}/balances`, { body: { balances: "application" } });
  check("the owner switches it", r.status === 200 && r.body.application?.balances === "application", r.body);
  const byTask = (trackId, callId, command) => call("POST", "/tasks", { token: key, body: { request: "closed", trackId, callId, text: `run:${command}` } });
  const first = await byTask("task-1", "1", "echo task-one-secret > ~/s.txt; id -u; pwd");
  const uid = /\d{5}/.exec(out(first))?.[0];
  check("a task has an operating-system user", first.status === 200 && Boolean(uid), first.body);
  const next = await byTask("task-2", "1", `id -u; cat /spaces/c${uid}/home/s.txt 2>&1`);
  check("another task has another one, and does not reach the first one's files", next.status === 200 && !out(next).includes(uid + "\n") && !out(next).includes("task-one-secret"), next.body);
  const side = await Promise.all(["2", "3"].map((c) => byTask("task-1", c, "id -u; sleep 1; echo done")));
  check("calls of one task side by side both end well", side.every((x) => x.status === 200 && out(x).includes("done")), side.map((x) => x.body));
  await call("DELETE", "/tasks/task-1", { token: key });
  check("deleting the task empties its files", inside(`ls -A /spaces/c${uid}/home /spaces/c${uid}/work 2>&1 | grep -c s.txt || true`, `c${uid}`).trim() === "0");
} catch (err) {
  check(`the test ran to the end (${err.message})`, false);
} finally {
  if (key) await call("DELETE", `/applications/${APP}`).catch(() => {});
}

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  failed: ${f}`);
process.exit(failures.length ? 1 : 0);
