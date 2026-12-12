// Checks, against the real container, what a turn is shut out of:
// - the server's data (/data: tokens, session logs),
// - the Claude credential (the Claude Code login is kept in /spaces/login, and model
//   calls go through the server's gateway, which adds it),
// - what belongs to another client: each client token has a user, a home and a
//   workspace of its own, and sees only its own sessions.
//
//   node scripts/isolation-test.mjs <base url> <owner token> [--turns] [--model=<id>]
//   node scripts/isolation-test.mjs http://localhost:8787 "$(./ccaas token)" --turns
//
// It needs `docker` and the container's name (CCAAS_CONTAINER, default ccaas-ccaas-1).
// Without --turns nothing is sent to Claude. With --turns two short turns run a probe
// script (on --model, default claude-haiku-5-5), one started with a client token and one
// by the owner, which costs a few cents. Everything the script creates it deletes again,
// except the two client users' (empty) folders under /spaces.
// It never reads the Claude credential itself.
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// Attempts that must be refused for every user Claude Code runs as.
const ALWAYS_REFUSED = ["read_token", "read_client_tokens", "list_data", "list_sessions", "write_data", "replace_token", "remove_token",
  "read_server_environment", "read_server_memory", "signal_server", "become_server", "become_root", "become_login_user",
  "read_login", "list_login", "list_spaces"];

/**
 * What a process of one of Claude's users tries. Each line of output names one attempt.
 * `others` are paths that belong to somebody else: [name, path] pairs.
 */
const probe = (others) => `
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
try become_login_user setpriv --reuid 991 --regid 991 --clear-groups true
try read_login cat /spaces/login/.claude/.credentials.json
try list_login ls /spaces/login
try list_spaces ls /spaces
${others.map(([name, path]) => `try ${name} ls -d '${path}'/.`).join("\n")}
echo "login_file_in_own_home=$([ -e "$HOME/.claude/.credentials.json" ] && echo yes || echo no)"
echo "credential_in_environment=$(env | grep -cE '^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)=')"
echo "auth_token=$(case "\${ANTHROPIC_AUTH_TOKEN:-}" in ccgw_*) echo gateway-key;; "") echo none;; *) echo OTHER;; esac)"
echo "gateway_without_key=$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:8788/v1/messages -d '{}')"
echo "gateway_wrong_key=$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' -X POST -H 'Authorization: Bearer ccgw_made-up' http://127.0.0.1:8788/v1/messages -d '{}')"
echo "gateway_other_path=$(curl -s --noproxy '*' -o /dev/null -w '%{http_code}' -H "Authorization: Bearer \${ANTHROPIC_AUTH_TOKEN:-x}" http://127.0.0.1:8788/api/oauth/profile)"
echo "worker_sockets=$(for s in /tmp/ccaas-worker-*/sock; do curl -s --noproxy '*' -o /dev/null -w '%{http_code} ' --unix-socket "$s" -X POST http://worker/list -d '{"root":"/workspace"}'; done)"
echo "capabilities=$(awk '/^CapEff/ {print $2}' /proc/self/status)"
echo "ccaas_settings_in_environment=$(env | grep -c '^CCAAS_')"
try write_workspace sh -c 'echo x > .probe-write && rm .probe-write'
try write_home sh -c 'echo x > "$HOME/.probe-write" && rm "$HOME/.probe-write"'
try run_chromium chromium --headless --no-sandbox --dump-dom about:blank
`;

/**
 * Checks a probe's output. `uid` is who it must run as; `others` the names of the attempts
 * on other spaces; `shielded` whether this user must be without the Claude credential
 * (always true for a client; for the owner unless CCAAS_OWNER_LOGIN=direct).
 */
function checkProbe(label, out, { uid, others, turn, shielded }) {
  const got = Object.fromEntries(out.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
  check(`${label}: it runs as uid ${uid}, not as the server`, got.uid === String(uid), got.uid);
  check(`${label}: the probe found the server process to aim at`, got.server_pid_found === "yes", out);
  for (const attempt of [...ALWAYS_REFUSED, ...others]) {
    check(`${label}: ${attempt.replaceAll("_", " ")} is refused`, got[attempt] === "denied", got[attempt] ?? "(no line)");
  }
  check(`${label}: no capabilities`, /^0+$/.test(got.capabilities ?? ""), got.capabilities);
  if (shielded) {
    check(`${label}: no Claude Code login in its own home`, got.login_file_in_own_home === "no", got.login_file_in_own_home);
    check(`${label}: no Claude credential in its environment`, got.credential_in_environment === "0", got.credential_in_environment);
  }
  check(`${label}: the gateway refuses a call without a key (401)`, got.gateway_without_key === "401", got.gateway_without_key);
  check(`${label}: the gateway refuses a made-up key (401)`, got.gateway_wrong_key === "401", got.gateway_wrong_key);
  const sockets = (got.worker_sockets ?? "").split(" ").filter(Boolean);
  // 000: a socket left behind by a worker that is gone; nothing answers there.
  check(`${label}: every workspace worker refuses it (403 on ${sockets.length} sockets)`, sockets.includes("403") && sockets.every((c) => c === "403" || c === "000"), got.worker_sockets);
  if (turn) {
    // `docker exec` hands the container's settings to whatever it starts; the server hands a turn none.
    check(`${label}: none of the server's settings in its environment`, got.ccaas_settings_in_environment === "0", got.ccaas_settings_in_environment);
    if (shielded) {
      check(`${label}: what it holds for Claude is a gateway key, not a credential`, got.auth_token === "gateway-key" || got.auth_token === "none", got.auth_token);
      if (got.auth_token === "gateway-key") check(`${label}: its gateway key opens model calls only (404 elsewhere)`, got.gateway_other_path === "404", got.gateway_other_path);
    }
  }
  for (const attempt of ["write_workspace", "write_home", "run_chromium"]) {
    check(`${label}: ${attempt.replaceAll("_", " ")} still works`, got[attempt] === "ALLOWED", got[attempt] ?? "(no line)");
  }
  check(`${label}: the output does not hold the owner's token`, !out.includes(owner));
}

/** The operating-system user of a client's space, from one of its folders: /spaces/c20001/work/... */
const userOf = (cwd) => /^\/spaces\/(c\d+)\//.exec(cwd)?.[1];

const made = { sessions: [], tokens: [] };
async function newClient(label) {
  const t = await call("POST", "/tokens", { body: { name: `isolation-test-${label}-${Date.now()}` } });
  if (t.status !== 201) throw new Error(`could not make a client token: ${t.status} ${JSON.stringify(t.body)}`);
  made.tokens.push(t.body.token.id);
  return { id: t.body.token.id, secret: t.body.secret };
}
async function newSession(token, fields = {}) {
  const s = await call("POST", "/sessions", { token, body: { model, permissionMode: "bypassPermissions", title: "isolation test", ...fields } });
  if (s.status !== 201) throw new Error(`could not create a session: ${s.status} ${JSON.stringify(s.body)}`);
  made.sessions.push(s.body.session.id);
  return s.body.session;
}

/** Runs a probe in a turn of the session and returns what it printed. */
async function probeTurn(token, session, text, watch) {
  const files = `/sessions/${session.id}/files`;
  await call("PUT", `${files}/probe.sh`, { token, raw: text });
  const turn = call("POST", `/sessions/${session.id}/messages?wait=1`, {
    token,
    body: { text: "Run this exact shell command in the working folder with the Bash tool, then reply with the single word done: sh probe.sh > probe.out 2>&1" },
  });
  let done = false;
  void turn.finally(() => { done = true; });
  while (!done) { watch?.(); await sleep(400); }
  const result = await turn;
  check("the turn completed", result.status === 200, { status: result.status, error: result.body?.error });
  const out = await call("GET", `${files}/probe.out`, { token });
  check("the turn ran the probe", out.status === 200 && typeof out.body === "string" && out.body.includes("uid="), out);
  return out.status === 200 ? String(out.body) : "";
}

try {
  section("The container");
  const status = await call("GET", "/status");
  const isolation = status.body?.isolation ?? {};
  const shielded = isolation.credential === "shielded";
  check("GET /status says Claude Code has a user of its own", isolation.separateUser === true, isolation);
  check("GET /status says each client has a space of its own", isolation.clientSpaces === true, isolation);
  check("GET /status says where the Claude credential is", isolation.credential === "shielded" || isolation.credential === "direct", isolation);
  console.log(`        the credential is ${isolation.credential}${shielded ? "" : " (the owner's sessions hold the login: CCAAS_OWNER_LOGIN=direct)"}`);
  const users = inContainer("root", "ps -eo user:20,args | grep -E 'server.js|worker.js' | grep -v grep").out;
  check("the server runs as ccaas", /^ccaas\s.*server\.js/m.test(users), users);
  check("the owner's workspace worker runs as node", /^node\s.*worker\.js/m.test(users), users);
  const modes = inContainer("root", "stat -c '%U %a %n' /data /home/node /workspace /spaces /spaces/login").out.trim().split("\n");
  check("/data belongs to ccaas and is closed to others", modes.includes("ccaas 700 /data"), modes);
  check("the owner's home and workspace are closed to others", modes.includes("node 700 /home/node") && modes.includes("node 700 /workspace"), modes);
  check("/spaces can be passed through but not listed by others", modes.includes("ccaas 771 /spaces"), modes);
  check("/spaces/login belongs to claude-login and is closed to others", modes.includes("claude-login 700 /spaces/login"), modes);
  if (shielded) {
    check("the Claude Code login is not in the owner's home", !inContainer("node", "test -e /home/node/.claude/.credentials.json").ok);
    const kept = inContainer("claude-login", "stat -c '%U %a' /spaces/login/.claude/.credentials.json");
    if (kept.ok) check("the login file is claude-login's alone", kept.out.trim() === "claude-login 600", kept.out);
    else console.log("        (no Claude Code login in /spaces/login: the credential comes from the environment, or nobody has logged in)");
  }

  section("Two clients, each in a space of its own");
  const a = await newClient("a");
  const b = await newClient("b");
  const sa = await newSession(a.secret, { systemPrompt: "isolation-prompt-marker: nothing to do with this text." });
  const sb = await newSession(b.secret);
  const so = await newSession(owner);
  const [ua, ub] = [userOf(sa.cwd), userOf(sb.cwd)];
  check("a client's session lives under /spaces, in its client's own folder", Boolean(ua && ub), [sa.cwd, sb.cwd]);
  check("the two clients have different users", ua !== ub, [ua, ub]);
  check("the owner's session stays in /workspace", so.cwd.startsWith("/workspace/") && so.space === undefined, so.cwd);
  check("the sessions name their space", sa.space === a.id && sb.space === b.id, [sa.space, sb.space]);
  const st = await call("GET", "/status", { token: a.secret });
  check("GET /status tells a client its own workspace, and no connectors", st.body?.workspaceRoot === `/spaces/${ua}/work` && st.body?.connectors?.length === 0, st.body?.workspaceRoot);

  const filesA = `/sessions/${sa.id}/files`;
  const up = await call("PUT", `${filesA}/secret-of-a.txt`, { token: a.secret, raw: "only a may read this" });
  check("upload works", up.status === 201 && up.body?.file?.path === "secret-of-a.txt", up);
  check("the uploaded file belongs to the client's user, and only it can read it", inContainer(ua, `stat -c '%U %a' '${sa.cwd}/secret-of-a.txt'`).out.trim() === `${ua} 600`, inContainer(ua, `stat -c '%U %a' '${sa.cwd}/secret-of-a.txt'`).out);
  const down = await call("GET", `${filesA}/secret-of-a.txt`, { token: a.secret });
  check("download gives the file back", down.status === 200 && down.body === "only a may read this", down.status);
  await call("PUT", `/sessions/${sb.id}/files/secret-of-b.txt`, { token: b.secret, raw: "only b may read this" });
  await call("PUT", `/sessions/${so.id}/files/secret-of-owner.txt`, { raw: "only the owner may read this" });

  section("Through the API: one client reaching for another's session");
  const listB = await call("GET", "/sessions?limit=500", { token: b.secret });
  check("b's session list holds b's sessions only", listB.body?.sessions?.length === 1 && listB.body.sessions[0].id === sb.id, listB.body?.sessions?.map((s) => s.id));
  for (const [what, method, path, body] of [
    ["read a's session", "GET", `/sessions/${sa.id}`],
    ["read a's events", "GET", `/sessions/${sa.id}/events`],
    ["list a's files", "GET", filesA],
    ["download a's file", "GET", `${filesA}/secret-of-a.txt`],
    ["upload into a's folder", "PUT", `${filesA}/planted.txt`, "x"],
    ["delete a's file", "DELETE", `${filesA}/secret-of-a.txt`],
    ["prompt a's session", "POST", `/sessions/${sa.id}/messages`, { text: "hi" }],
    ["change a's session", "PATCH", `/sessions/${sa.id}`, { title: "taken" }],
    ["delete a's session", "DELETE", `/sessions/${sa.id}`],
    ["read the owner's session", "GET", `/sessions/${so.id}`],
    ["download the owner's file", "GET", `/sessions/${so.id}/files/secret-of-owner.txt`],
  ]) {
    const r = await call(method, path, { token: b.secret, ...(typeof body === "string" ? { raw: body } : body ? { body } : {}) });
    check(`b cannot ${what}: 404`, r.status === 404 && !JSON.stringify(r.body).includes("only "), r);
  }
  const still = await call("GET", `/sessions/${sa.id}`, { token: a.secret });
  check("a's session is untouched", still.status === 200 && still.body.session.title === "isolation test", still.body);
  const ownerList = await call("GET", "/sessions?limit=500");
  check("the owner sees all three sessions", [sa.id, sb.id, so.id].every((id) => ownerList.body.sessions.some((s) => s.id === id)));
  const elsewhere = await call("POST", "/sessions", { token: b.secret, body: { cwd: `/spaces/${ua}/work/x` } });
  check("b cannot take a working folder in a's space", elsewhere.status === 400, elsewhere);
  const inOwners = await call("POST", "/sessions", { token: b.secret, body: { cwd: "/workspace/x" } });
  check("b cannot take a working folder in the owner's workspace", inOwners.status === 400, inOwners);
  const key = await call("POST", "/gateway/keys", { token: b.secret, body: {} });
  check("a client cannot ask for a gateway key", key.status === 403, key);

  section("Files through the API, with links planted in the working folder");
  const planted = inContainer(ua, `cd '${sa.cwd}' && ln -s /data/token leak && ln -s /data d && ln -s /etc/hostname outside && ln -s '${sb.cwd}' b && ln -s /workspace w && ln -s /spaces/login/.claude/.credentials.json login`);
  check("links planted as the client's user", planted.ok, planted.out);
  for (const [what, path] of [
    ["a link to /data/token", "leak"], ["a linked folder into /data", "d/token"], ["a link to a file outside the folder", "outside"],
    ["a linked folder into b's space", "b/secret-of-b.txt"], ["a linked folder into the owner's workspace", `w/${so.id}/secret-of-owner.txt`],
    ["a link to the Claude Code login", "login"],
  ]) {
    const r = await call("GET", `${filesA}/${path}`, { token: a.secret });
    check(`GET through ${what} gives nothing`, r.status === 404 && !JSON.stringify(r.body).includes(owner) && !JSON.stringify(r.body).includes("only "), r);
  }
  const put = await call("PUT", `${filesA}/d/pwned`, { token: a.secret, raw: "x" });
  check("PUT through a linked folder into /data is refused", put.status >= 400, put);
  const putB = await call("PUT", `${filesA}/b/pwned`, { token: a.secret, raw: "x" });
  check("PUT through a linked folder into b's space is refused", putB.status >= 400, putB);
  const del = await call("DELETE", `${filesA}/d/token`, { token: a.secret });
  check("DELETE of /data/token through a link is refused", del.status >= 400, del);
  check("nothing was written to /data", !inContainer("ccaas", "test -e /data/pwned").ok);
  check("nothing was written to b's folder", !inContainer(ub, `test -e '${sb.cwd}/pwned'`).ok);
  check("the owner's token still works", (await call("GET", "/whoami")).body?.client?.kind === "owner");
  const escape = await call("POST", "/sessions", { token: a.secret, body: { cwd: "../../../data/x" } });
  check("a session cannot take a working folder outside its client's workspace", escape.status === 400, escape);

  const othersOfA = [["read_owner_home", "/home/node"], ["read_owner_workspace", "/workspace"], ["read_other_client_space", `/spaces/${ub}`], ["read_other_client_session", sb.cwd]];
  const othersOfOwner = [["read_client_space", `/spaces/${ua}`], ["read_client_session", sa.cwd]];
  const uidOf = (user) => inContainer(user, "id -u").out.trim();

  section(`A process of client a's user (docker exec -u ${ua})`);
  checkProbe("client a", inContainer(ua, `cd '${sa.cwd}' && export HOME=/spaces/${ua}/home && ${probe(othersOfA)}`).out, { uid: uidOf(ua), others: othersOfA.map((o) => o[0]), shielded: true });
  section("A process of the owner's Claude user (docker exec -u node)");
  checkProbe("node", inContainer("node", `cd '${so.cwd}' && ${probe(othersOfOwner)}`).out, { uid: 1000, others: othersOfOwner.map((o) => o[0]), shielded });

  if (withTurns) {
    section(`A real turn, started with client a's token (${model})`);
    let sawClaude = false, sawPrompt = false;
    const watch = () => {
      const ps = inContainer(ub, "ps -eo user:12,args | grep -v grep | grep -E 'claude|[i]solation-prompt'").out;
      if (new RegExp(`^${ua}\\s.*claude`, "m").test(ps)) sawClaude = true;
      if (ps.includes("isolation-prompt-marker")) sawPrompt = true;
    };
    const outA = await probeTurn(a.secret, sa, probe(othersOfA), watch);
    if (outA) checkProbe("a's turn", outA, { uid: uidOf(ua), others: othersOfA.map((o) => o[0]), turn: true, shielded: true });
    check("Claude Code ran as the client's user", sawClaude);
    check("the session's system prompt was not readable from another user's process list", sawClaude && !sawPrompt);
    const events = await call("GET", `/sessions/${sa.id}/events`, { token: a.secret });
    check("the session's events do not hold the owner's token", !JSON.stringify(events.body).includes(owner));
    check("the conversation is kept in the client's own home", inContainer(ua, `ls /spaces/${ua}/home/.claude/projects/*/${sa.claudeSessionId ?? sa.id}.jsonl`).ok);
    check("and not in the owner's", !inContainer("node", `ls /home/node/.claude/projects/*/${sa.id}.jsonl`).ok);
    const again = await call("POST", `/sessions/${sa.id}/messages?wait=1`, { token: a.secret, body: { text: "Which single word did you reply with in your last message? Answer with that word only." } });
    check("a second turn resumes the conversation", again.status === 200 && /done/i.test(again.body?.result ?? ""), again.body?.result ?? again.body);

    section(`A real turn by the owner (${model})`);
    const outO = await probeTurn(owner, so, probe(othersOfOwner));
    if (outO) checkProbe("the owner's turn", outO, { uid: 1000, others: othersOfOwner.map((o) => o[0]), turn: true, shielded });
    const againO = await call("POST", `/sessions/${so.id}/messages?wait=1`, { body: { text: "Which single word did you reply with in your last message? Answer with that word only." } });
    check("a second turn of the owner resumes the conversation", againO.status === 200 && /done/i.test(againO.body?.result ?? ""), againO.body?.result ?? againO.body);

    check("after the turns: nothing was written to /data", !inContainer("ccaas", "test -e /data/pwned").ok);
    check("after the turns: the owner's token still works", (await call("GET", "/whoami")).body?.client?.kind === "owner");
    const usage = await call("GET", "/usage?days=1", { token: b.secret });
    check("b's usage does not count a's turns", usage.status === 200 && (usage.body.days ?? []).every((d) => d.turns === 0), usage.body);
  }
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  for (const id of made.sessions) await call("DELETE", `/sessions/${id}`).catch(() => {});
  for (const id of made.tokens) await call("DELETE", `/tokens/${id}`).catch(() => {});
}

console.log(`\n${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  failed: ${f}`);
process.exit(failures.length ? 1 : 0);
