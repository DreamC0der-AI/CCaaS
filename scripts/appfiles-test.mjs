// Checks that applications are registered from files when the server starts: a folder
// of JSON files (CCAAS_APPS_DIR), each with a key the deployment gives in
// CCAAS_APP_KEY_<NAME> or in <name>.key. The script starts servers of its own from
// dist/server.js, on a spare port and with folders it makes and removes; it needs no
// running CCaaS and sends nothing to Claude.
//
//   npm run build && node scripts/appfiles-test.mjs [--port=8795]

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = Number(process.argv.find((f) => f.startsWith("--port="))?.slice(7) || 8795);
const API = `http://127.0.0.1:${port}/api/v1`;
const root = mkdtempSync(join(tmpdir(), "ccaas-appfiles-"));
const apps = join(root, "apps");
const OWNER = "owner-token-for-the-appfiles-test";
const KEY_A = "key-a-0123456789abcdef0123456789abcdef";
const KEY_A2 = "key-a-second-0123456789abcdef0123456789";
const KEY_B = "key-b-0123456789abcdef0123456789abcdef";
const KEY_C = "key-c-0123456789abcdef0123456789abcdef";

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 700)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);

const definition = (name, over = {}) => ({
  name, title: `File test ${name}`, domain: ["*"], models: ["claude-haiku-5-5"],
  requests: { ask: { credit: 2, systemPrompt: "Answer in one sentence.", tools: [], subAgents: false, limits: { modelCalls: 2, costUsd: 0.01, minutes: 1 } } },
  ...over,
});
const put = (file, content) => writeFileSync(join(apps, file), typeof content === "string" ? content : JSON.stringify(content, null, 2));
const drop = (file) => rmSync(join(apps, file), { force: true });

let server;
let output = "";
let allOutput = "";
async function start(env = {}, { data = "data", appsDir = apps } = {}) {
  await stop();
  output = "";
  mkdirSync(join(root, data), { recursive: true });
  mkdirSync(join(root, "workspace"), { recursive: true });
  mkdirSync(join(root, "spaces"), { recursive: true });
  server = spawn(process.execPath, ["dist/server.js"], {
    env: {
      PATH: process.env.PATH, HOME: join(root, "home"), PORT: String(port), HOST: "127.0.0.1", CCAAS_TOKEN: OWNER,
      CCAAS_DATA_DIR: join(root, data), CCAAS_WORKSPACE_DIR: join(root, "workspace"), CCAAS_SPACES_DIR: join(root, "spaces"),
      CCAAS_GATEWAY_PORT: String(port + 1), CCAAS_APPS_DIR: appsDir, CCAAS_TEST_MODE: "1", ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { output += d; allOutput += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${API}/health`)).ok) return; } catch { /* not up yet */ }
    if (server.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the server did not start:\n${output}`);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const gone = new Promise((r) => server.once("exit", r));
  server.kill("SIGTERM");
  await gone;
}

async function call(method, path, { token = OWNER, body } = {}) {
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
const refused = (r, status, code) => r.status === status && r.body?.code === code;
const listed = async () => (await call("GET", "/applications")).body;
const appOf = (list, name) => list.applications.find((a) => a.name === name);
const problemOf = (list, file) => list.files.problems.find((p) => p.file === file);
const task = (key, request = "ask") => call("POST", "/tasks", { token: key, body: { request, userToken: "u1", trackId: `t-${Date.now()}`, text: "hello" } });

try {
  mkdirSync(apps, { recursive: true });

  section("Checking files without starting anything (check-apps)");
  put("alpha.json", definition("alpha"));
  let cli = spawnSync(process.execPath, ["dist/server.js", "check-apps", apps], { encoding: "utf8", env: { PATH: process.env.PATH } });
  check("a good file passes, exit 0", cli.status === 0 && /ok\s+alpha\.json \(alpha\)/.test(cli.stdout), cli.stdout + cli.stderr);
  check("it says which variable the key is expected in", cli.stdout.includes("CCAAS_APP_KEY_ALPHA"), cli.stdout);
  put("wrong.json", definition("wrong", { requests: { ask: { credit: -1 } } }));
  put("broken.json", "{ not json");
  cli = spawnSync(process.execPath, ["dist/server.js", "check-apps", apps], { encoding: "utf8", env: { PATH: process.env.PATH } });
  check("a wrong file fails, exit 1, and says what is wrong", cli.status === 1 && /WRONG wrong\.json: requests\.ask\.credit/.test(cli.stdout) && /WRONG broken\.json: it is not JSON/.test(cli.stdout), cli.stdout);
  cli = spawnSync(process.execPath, ["dist/server.js", "check-apps", join(root, "nowhere")], { encoding: "utf8", env: { PATH: process.env.PATH } });
  check("a folder that does not exist fails", cli.status === 1, cli.stdout);

  section("Starting with a folder of files");
  put("beta.json", definition("beta"));
  put("beta.key", KEY_B + "\n");
  put("nokey.json", definition("nokey"));
  put("twice.json", definition("alpha"));
  put("my-app.json", definition("my-app"));
  put("notes.txt", "not an application");
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A, CCAAS_APP_KEY_MY_APP: KEY_C });
  let list = await listed();
  const alpha = appOf(list, "alpha");
  check("alpha is registered from its file", alpha?.source === "file" && alpha.enabled === true && alpha.requests.ask.credit === 2, alpha);
  check("beta is registered with the key from beta.key", appOf(list, "beta")?.source === "file", appOf(list, "beta"));
  check("my-app takes its key from CCAAS_APP_KEY_MY_APP", appOf(list, "my-app")?.source === "file");
  check("the folder is named in the answer", list.files.folder === apps, list.files);
  check("the wrong file is reported and not registered", !appOf(list, "wrong") && /credit/.test(problemOf(list, "wrong.json")?.message ?? ""), list.files);
  check("the broken file is reported", /not JSON/.test(problemOf(list, "broken.json")?.message ?? ""), list.files);
  check("a file without a key is reported and not registered", !appOf(list, "nokey") && /CCAAS_APP_KEY_NOKEY/.test(problemOf(list, "nokey.json")?.message ?? ""), list.files);
  check("a second file for the same name is reported", /already defines/.test(problemOf(list, "twice.json")?.message ?? ""), list.files);
  check("only .json files are read", list.applications.length === 3 && list.files.problems.length === 4, list);
  check("the start log names each file", /Application file alpha\.json \(alpha\): registered/.test(output) && /Application file wrong\.json: NOT USED/.test(output), output);

  section("The key from the deployment works as the application's key");
  let who = await call("GET", "/whoami", { token: KEY_A });
  check("alpha's key is alpha", who.status === 200 && who.body.application === "alpha", who);
  who = await call("GET", "/whoami", { token: KEY_B });
  check("beta's key is beta", who.status === 200 && who.body.application === "beta", who);
  check("a key that was not given is refused", (await call("GET", "/whoami", { token: "x".repeat(40) })).status === 401);
  check("the key reaches the task checks (an unknown request is refused by name)", refused(await task(KEY_A, "nothing"), 403, "request_not_allowed"));
  check("a registered request gets as far as the user's credit", refused(await task(KEY_A), 402, "quota_exceeded"));
  check("the key cannot manage applications", refused(await call("GET", "/applications", { token: KEY_A }), 403, "owner_required"));

  section("A file application is changed in its file only");
  let r = await call("PUT", "/applications/alpha", { body: definition("alpha", { enabled: false }) });
  check("PUT is refused: defined_by_file", refused(r, 409, "defined_by_file"), r);
  r = await call("DELETE", "/applications/alpha");
  check("DELETE is refused while the file is there", refused(r, 409, "defined_by_file"), r);
  r = await call("DELETE", `/tokens/${alpha.tokenId}`);
  check("its key cannot be revoked on its own", refused(r, 409, "application_key"), r);
  r = await call("POST", "/applications", { body: definition("alpha") });
  check("the name is taken for the console", refused(r, 409, "name_taken"), r);
  r = await call("POST", "/applications", { body: definition("by-console") });
  check("the console still registers applications of its own", r.status === 201 && typeof r.body.key === "string" && r.body.application.source === undefined, r);
  const consoleKey = r.body.key;
  const consoleToken = r.body.application.tokenId;
  check("credit can be topped up for a file application", (await call("POST", "/quotas", { body: { application: "alpha", userToken: "u1", credits: 10 } })).status === 200);

  section("Starting again with nothing changed");
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A, CCAAS_APP_KEY_MY_APP: KEY_C });
  list = await listed();
  check("alpha is as it was (same key id, same time of change)", appOf(list, "alpha").tokenId === alpha.tokenId && appOf(list, "alpha").updatedAt === alpha.updatedAt, appOf(list, "alpha"));
  check("the log says unchanged", /alpha\.json \(alpha\): unchanged/.test(output), output);
  check("the console's application is untouched", appOf(list, "by-console")?.enabled === true && (await call("GET", "/whoami", { token: consoleKey })).body.application === "by-console");
  check("the user's credit is still there", (await call("GET", "/quotas?application=alpha")).body.quotas?.some((q) => q.userToken === "u1" && q.balance === 10));

  section("Changing the file and the key");
  put("alpha.json", definition("alpha", { title: "Changed", requests: { ask: { credit: 7 }, more: { credit: 1 } } }));
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A2, CCAAS_APP_KEY_MY_APP: KEY_C });
  list = await listed();
  check("the new definition is in force", appOf(list, "alpha").title === "Changed" && appOf(list, "alpha").requests.ask.credit === 7 && appOf(list, "alpha").requests.more?.credit === 1 && appOf(list, "alpha").requests.ask.systemPrompt === undefined, appOf(list, "alpha"));
  check("it is the same application (same key id, created as before)", appOf(list, "alpha").tokenId === alpha.tokenId && appOf(list, "alpha").createdAt === alpha.createdAt);
  check("the old key is refused", (await call("GET", "/whoami", { token: KEY_A })).status === 401);
  check("the new key works", (await call("GET", "/whoami", { token: KEY_A2 })).body.application === "alpha");

  section("Reading the files again without a restart");
  put("alpha.json", definition("alpha", { title: "Again", requests: { ask: { credit: 8 } } }));
  let again = await call("POST", "/applications/reload", { body: {} });
  check("a changed file is taken", again.status === 200 && again.body.files.some((f) => f.file === "alpha.json" && f.ok && /updated/.test(f.message)) && appOf(await listed(), "alpha").requests.ask.credit === 8, again);
  check("the same key still works", (await call("GET", "/whoami", { token: KEY_A2 })).body.application === "alpha");
  drop("twice.json"); // it names alpha too, and would take its place
  put("alpha.json", "{ not json");
  again = await call("POST", "/applications/reload", { body: {} });
  check("a wrong file is reported and what was there stays", again.body.files.some((f) => f.file === "alpha.json" && !f.ok) && appOf(await listed(), "alpha").requests.ask.credit === 8, again);
  put("alpha.json", definition("alpha", { title: "Changed", requests: { ask: { credit: 7 }, more: { credit: 1 } } }));
  put("twice.json", definition("alpha"));
  await call("POST", "/applications/reload", { body: {} });
  check("only the owner may ask for it", refused(await call("POST", "/applications/reload", { token: KEY_A2, body: {} }), 403, "tasks_only"));

  section("Keys that are not accepted");
  put("short.json", definition("short"));
  put("asowner.json", definition("asowner"));
  put("same.json", definition("same"));
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A2, CCAAS_APP_KEY_MY_APP: KEY_C, CCAAS_APP_KEY_SHORT: "only-twenty-chars-xx", CCAAS_APP_KEY_ASOWNER: OWNER, CCAAS_APP_KEY_SAME: KEY_A2 });
  list = await listed();
  check("a short key is refused", !appOf(list, "short") && /at least 32/.test(problemOf(list, "short.json")?.message ?? ""), list.files);
  check("the owner's login token is refused as a key", !appOf(list, "asowner") && /owner/.test(problemOf(list, "asowner.json")?.message ?? ""), list.files);
  check("one key for two applications is refused", !appOf(list, "same") && /another/.test(problemOf(list, "same.json")?.message ?? ""), list.files);
  for (const f of ["short.json", "asowner.json", "same.json"]) drop(f);

  section("A key that is taken away");
  await start({ CCAAS_APP_KEY_MY_APP: KEY_C });
  list = await listed();
  check("alpha is switched off and the problem is reported", appOf(list, "alpha")?.enabled === false && /switched off/.test(problemOf(list, "alpha.json")?.message ?? ""), list.files);
  check("its old key no longer sends tasks", refused(await task(KEY_A2), 403, "application_disabled"));
  await start({ CCAAS_APP_KEY_ALPHA: "too-short", CCAAS_APP_KEY_MY_APP: KEY_C });
  check("a key that is not accepted keeps it off", appOf(await listed(), "alpha")?.enabled === false);
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A2, CCAAS_APP_KEY_MY_APP: KEY_C });
  check("with the key back it is on again", appOf(await listed(), "alpha")?.enabled === true && (await call("GET", "/whoami", { token: KEY_A2 })).body.application === "alpha");

  section("A file that is gone");
  drop("beta.json");
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A2, CCAAS_APP_KEY_MY_APP: KEY_C });
  list = await listed();
  check("while another file is wrong, nothing is switched off", appOf(list, "beta")?.enabled === true && !appOf(list, "beta").fileMissing, appOf(list, "beta"));
  for (const f of ["wrong.json", "broken.json", "nokey.json", "twice.json"]) drop(f);
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A2, CCAAS_APP_KEY_MY_APP: KEY_C });
  list = await listed();
  check("beta is switched off and marked", appOf(list, "beta")?.enabled === false && appOf(list, "beta").fileMissing === true, appOf(list, "beta"));
  check("its key is refused as switched off", refused(await task(KEY_B), 403, "application_disabled"));
  check("the console's application is not switched off", appOf(list, "by-console")?.enabled === true);
  put("beta.json", definition("beta"));
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A2, CCAAS_APP_KEY_MY_APP: KEY_C });
  list = await listed();
  check("with the file back it is on again", appOf(list, "beta")?.enabled === true && appOf(list, "beta").fileMissing === undefined, appOf(list, "beta"));
  drop("beta.json");
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A2, CCAAS_APP_KEY_MY_APP: KEY_C });
  r = await call("DELETE", "/applications/beta");
  check("one whose file is gone can be removed", r.status === 200 && !appOf(await listed(), "beta"), r);
  check("its key then stops working", (await call("GET", "/whoami", { token: KEY_B })).status === 401);

  section("A file takes over an application of the same name made in the console");
  put("by-console.json", definition("by-console", { title: "Now from a file" }));
  await start({ CCAAS_APP_KEY_ALPHA: KEY_A2, CCAAS_APP_KEY_MY_APP: KEY_C, CCAAS_APP_KEY_BY_CONSOLE: KEY_B });
  list = await listed();
  check("it is the file's now, with the same key id", appOf(list, "by-console")?.source === "file" && appOf(list, "by-console").tokenId === consoleToken && appOf(list, "by-console").title === "Now from a file", appOf(list, "by-console"));
  check("the key the console made is replaced by the deployment's", (await call("GET", "/whoami", { token: consoleKey })).status === 401 && (await call("GET", "/whoami", { token: KEY_B })).body.application === "by-console");

  section("No folder");
  await start({}, { data: "data2", appsDir: join(root, "nowhere") });
  list = await listed();
  check("a folder that does not exist is no error", list.applications.length === 0 && list.files.problems.length === 0, list);
  r = await call("POST", "/applications", { body: definition("plain") });
  check("applications are registered by the console as before", r.status === 201, r);

  section("Secrets");
  check("no key was written to the log", ![KEY_A, KEY_A2, KEY_B, KEY_C, OWNER].some((k) => allOutput.includes(k)));
} catch (err) {
  failures.push("the script stopped");
  console.error(err);
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { for (const f of failures) console.log(`  failed: ${f}`); process.exit(1); }
