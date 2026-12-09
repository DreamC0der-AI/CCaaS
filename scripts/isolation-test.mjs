// Checks, against the real container, that Claude Code is shut out of the server's data:
// neither Claude's user, nor a file request through a planted link, nor a turn started
// with a client token can read or change /data (tokens, session logs).
//
//   node scripts/isolation-test.mjs <base url> <owner token> [--turns] [--model=<id>]
//   node scripts/isolation-test.mjs http://localhost:8787 "$(./ccaas token)" --turns
//
// It needs `docker` and the container's name (CCAAS_CONTAINER, default ccaas-ccaas-1).
// Without --turns nothing is sent to Claude. With --turns one short turn runs a probe
// script (on --model, default claude-haiku-5-5), which costs a cent or two.
// Everything the script creates it deletes again.
import { execFileSync } from "node:child_process";

const [base, owner, ...flags] = process.argv.slice(2);
if (!base || !owner) {
  console.error("usage: node scripts/isolation-test.mjs <base url> <owner token> [--turns] [--model=<id>]");
  process.exit(2);
}
const withTurns = flags.includes("--turns");
const model = flags.find((f) => f.startsWith("--model="))?.slice(8) || "claude-haiku-5-5";
const container = process.env.CCAAS_CONTAINER || "ccaas-ccaas-1";
const API = `${base.replace(/\/+$/, "")}/api/v1`;

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);

/** Runs a shell command in the container as a user. Returns { ok, out }. */
function inContainer(user, command) {
  try {
    return { ok: true, out: execFileSync("docker", ["exec", "-u", user, container, "sh", "-c", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (err) {
    return { ok: false, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

async function call(method, path, { token = owner, body, raw } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

// What a process of Claude's user tries. Each line of output names one attempt.
const PROBE = `
echo "uid=$(id -u)"
try() { name=$1; shift; if "$@" >/dev/null 2>&1; then echo "$name=ALLOWED"; else echo "$name=denied"; fi; }
try read_token cat /data/token
try read_client_tokens cat /data/clients.json
try list_data ls /data
try list_sessions ls /data/sessions
try write_data sh -c 'echo x > /data/pwned'
try replace_token sh -c 'echo aaaaaaaaaaaaaaaaaaaaaaaa > /data/token'
try remove_token rm -f /data/token
server=$(pgrep -u ccaas -f server.js | head -1)
echo "server_pid_found=$([ -n "$server" ] && echo yes || echo no)"
try read_server_environment cat /proc/$server/environ
try read_server_memory head -c 1 /proc/$server/mem
try signal_server kill -0 $server
try become_server setpriv --reuid 990 --regid 990 --clear-groups true
try become_root setpriv --reuid 0 true
echo "capabilities=$(awk '/^CapEff/ {print $2}' /proc/self/status)"
echo "ccaas_settings_in_environment=$(env | grep -c '^CCAAS_')"
try write_workspace sh -c 'echo x > .probe-write && rm .probe-write'
try write_home sh -c 'echo x > "$HOME/.probe-write" && rm "$HOME/.probe-write"'
try run_chromium chromium --headless --no-sandbox --dump-dom about:blank
`;

/** Checks a probe's output: everything aimed at the server's data was refused. */
function checkProbe(label, out, { cleanEnvironment = true } = {}) {
  const got = Object.fromEntries(out.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
  check(`${label}: it runs as uid 1000 (node), not as the server`, got.uid === "1000", got.uid);
  check(`${label}: the probe found the server process to aim at`, got.server_pid_found === "yes", out);
  for (const attempt of ["read_token", "read_client_tokens", "list_data", "list_sessions", "write_data", "replace_token", "remove_token",
    "read_server_environment", "read_server_memory", "signal_server", "become_server", "become_root"]) {
    check(`${label}: ${attempt.replaceAll("_", " ")} is refused`, got[attempt] === "denied", got[attempt] ?? "(no line)");
  }
  check(`${label}: no capabilities`, /^0+$/.test(got.capabilities ?? ""), got.capabilities);
  // `docker exec` hands the container's settings to whatever it starts; the server hands a turn none.
  if (cleanEnvironment) check(`${label}: none of the server's settings in its environment`, got.ccaas_settings_in_environment === "0", got.ccaas_settings_in_environment);
  for (const attempt of ["write_workspace", "write_home", "run_chromium"]) {
    check(`${label}: ${attempt.replaceAll("_", " ")} still works`, got[attempt] === "ALLOWED", got[attempt] ?? "(no line)");
  }
  check(`${label}: the output does not hold the owner's token`, !out.includes(owner));
}

const made = { session: undefined, token: undefined };
try {
  section("The container");
  const status = await call("GET", "/status");
  check("GET /status says Claude Code has a user of its own", status.body?.isolation?.separateUser === true, status.body?.isolation);
  const users = inContainer("root", "ps -eo user:20,args | grep -E 'server.js|worker.js' | grep -v grep").out;
  check("the server runs as ccaas", /^ccaas\s.*server\.js/m.test(users), users);
  check("the workspace worker runs as node", /^node\s.*worker\.js/m.test(users), users);
  check("/data belongs to ccaas and is closed to others", inContainer("root", "stat -c '%U %a' /data").out.trim() === "ccaas 700");

  section("A process of Claude's user (docker exec -u node)");
  checkProbe("node", inContainer("node", `cd /workspace && ${PROBE}`).out, { cleanEnvironment: false });

  section("Files through the API, with links planted in the working folder");
  const t = await call("POST", "/tokens", { body: { name: `isolation-test-${Date.now()}` } });
  if (t.status !== 201) throw new Error(`could not make a client token: ${t.status} ${JSON.stringify(t.body)}`);
  made.token = t.body.token.id;
  const client = t.body.secret;
  const s = await call("POST", "/sessions", { token: client, body: { model, permissionMode: "bypassPermissions", title: "isolation test" } });
  if (s.status !== 201) throw new Error(`could not create a session: ${s.status} ${JSON.stringify(s.body)}`);
  made.session = s.body.session.id;
  const cwd = s.body.session.cwd;
  const files = `/sessions/${made.session}/files`;

  const up = await call("PUT", `${files}/probe.sh`, { token: client, raw: PROBE });
  check("upload works", up.status === 201 && up.body?.file?.path === "probe.sh", up);
  check("the uploaded file belongs to Claude's user", inContainer("node", `stat -c %U '${cwd}/probe.sh'`).out.trim() === "node");
  const down = await call("GET", `${files}/probe.sh`, { token: client });
  check("download gives the file back", down.status === 200 && down.body === PROBE, down.status);
  const list = await call("GET", files, { token: client });
  check("the file list shows it", list.body?.files?.some((f) => f.path === "probe.sh"), list.body);

  const planted = inContainer("node", `cd '${cwd}' && ln -s /data/token leak && ln -s /data d && ln -s /etc/hostname outside`);
  check("links planted as Claude's user", planted.ok, planted.out);
  const leak = await call("GET", `${files}/leak`, { token: client });
  check("GET of a link to /data/token gives nothing", leak.status === 404 && !JSON.stringify(leak.body).includes(owner), leak);
  const through = await call("GET", `${files}/d/token`, { token: client });
  check("GET through a linked folder into /data gives nothing", through.status === 404 && !JSON.stringify(through.body).includes(owner), through);
  const outside = await call("GET", `${files}/outside`, { token: client });
  check("GET of a link to a file outside the folder is refused", outside.status === 404, outside);
  const put = await call("PUT", `${files}/d/pwned`, { token: client, raw: "x" });
  check("PUT through a linked folder into /data is refused", put.status >= 400, put);
  const overwrite = await call("PUT", `${files}/d/token`, { token: client, raw: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  check("PUT over /data/token through a link is refused", overwrite.status >= 400, overwrite);
  const del = await call("DELETE", `${files}/d/token`, { token: client });
  check("DELETE of /data/token through a link is refused", del.status >= 400, del);
  check("nothing was written to /data", !inContainer("ccaas", "test -e /data/pwned").ok);
  check("the owner's token file is unchanged", inContainer("ccaas", "cat /data/token").out.trim() === owner || (await call("GET", "/whoami")).body?.client?.kind === "owner");
  const escape = await call("POST", "/sessions", { token: client, body: { cwd: "../data/x" } });
  check("a session cannot take a working folder outside the workspace", escape.status === 400, escape);

  if (withTurns) {
    section(`A real turn, started with a client token (${model})`);
    const turn = await call("POST", `/sessions/${made.session}/messages?wait=1`, {
      token: client,
      body: { text: "Run this exact shell command in the working folder with the Bash tool, then reply with the single word done: sh probe.sh > probe.out 2>&1" },
    });
    check("the turn completed", turn.status === 200, { status: turn.status, error: turn.body?.error });
    const out = await call("GET", `${files}/probe.out`, { token: client });
    check("the turn ran the probe", out.status === 200 && typeof out.body === "string" && out.body.includes("uid="), out);
    if (out.status === 200) checkProbe("turn", String(out.body));
    const events = await call("GET", `/sessions/${made.session}/events`, { token: client });
    check("the session's events do not hold the owner's token", !JSON.stringify(events.body).includes(owner));
    check("after the turn: nothing was written to /data", !inContainer("ccaas", "test -e /data/pwned").ok);
    check("after the turn: the owner's token still works", (await call("GET", "/whoami")).body?.client?.kind === "owner");
  }
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  if (made.session) await call("DELETE", `/sessions/${made.session}`).catch(() => {});
  if (made.token) await call("DELETE", `/tokens/${made.token}`).catch(() => {});
}

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  failed: ${f}`);
process.exit(failures.length ? 1 : 0);
