// Checks admin tokens against a running CCaaS server: what one may do, that it reaches
// nothing else, that every ask is recorded, and ./ccaas remote with one.
//
//   node scripts/admin-test.mjs <base url> <owner token>
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [base, owner] = process.argv.slice(2);
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const app = `admin-test-${Date.now().toString(36)}`;
let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}\n        got: ${JSON.stringify(detail)?.slice(0, 600)}`); }
}
async function call(method, path, token, body) {
  const res = await fetch(`${API}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}
const folder = mkdtempSync(join(tmpdir(), "ccaas-remote-"));
let id, key;
try {
  const PROMPT = "a prompt nobody else reads";
  const made = await call("POST", "/applications", owner, { name: app, domain: ["*"], requests: { ask: { credit: 2, model: "claude-haiku-5-5", systemPrompt: PROMPT } } });
  key = made.body.key;
  const token = await call("POST", "/admin-tokens", owner, { name: app, days: 1 });
  id = token.body.token?.id;
  const secret = token.body.secret;
  check("the owner makes an admin token that expires", token.status === 201 && /^ccaas_admin_/.test(secret) && Date.parse(token.body.token.expiresAt) - Date.now() < 86_400_001, token);
  check("a token of 0 or 9999 days is refused", (await call("POST", "/admin-tokens", owner, { name: "x", days: 0 })).status === 400 && (await call("POST", "/admin-tokens", owner, { name: "x", days: 9999 })).status === 400);
  check("the list shows no secret and no hash", !/hash|ccaas_admin_/.test((await call("GET", "/admin-tokens", owner)).text));

  for (const path of ["/whoami", "/status", "/applications", "/prices", "/runs/summary", "/runs/totals", "/refusals", "/backups", "/admin-log"]) {
    const r = await call("GET", path, secret);
    check(`it reads ${path}`, r.status === 200, r);
  }
  const apps = await call("GET", "/applications", secret);
  check("the applications come without prompts and token ids", apps.text.includes(app) && !apps.text.includes(PROMPT) && !/tok_|tokenId/.test(apps.text), apps.text);
  const cap = await call("PUT", `/applications/${app}/daily-cap`, secret, { dailyUsd: 7 });
  check("it sets a daily cap", cap.status === 200 && cap.body.dailyUsd === 7 && cap.body.before === null, cap);
  check("it cannot take a cap away", (await call("PUT", `/applications/${app}/daily-cap`, secret, { dailyUsd: null })).status === 400);
  const backup = await call("POST", "/backups", secret);
  check("it makes a backup, and not two at once", [201, 429].includes(backup.status) && (await call("POST", "/backups", secret)).status === 429, backup);

  const closed = [
    ["GET", "/quotas"], ["GET", "/quotas/ledger"], ["POST", "/quotas"], ["GET", "/runs"], ["GET", "/sessions"], ["POST", "/sessions"], ["GET", "/tasks"], ["POST", "/tasks"],
    ["GET", "/tokens"], ["POST", "/tokens"], ["DELETE", `/admin-tokens/${id}`], ["GET", "/admin-tokens"], ["POST", "/admin-tokens"], ["POST", "/applications"], ["POST", "/applications/reload"],
    ["GET", `/applications/${app}`], ["PUT", `/applications/${app}`], ["DELETE", `/applications/${app}`], ["POST", `/applications/${app}/key`], ["POST", `/applications/${app}/topup-key`], ["PUT", `/applications/${app}/balances`],
    ["GET", "/records"], ["DELETE", "/records/x"], ["PUT", "/prices/claude-haiku-5-5"], ["POST", "/gateway/keys"], ["GET", "/permissions"], ["GET", "/usage"], ["GET", "/backends"],
  ];
  const open = [];
  for (const [m, p] of closed) { const r = await call(m, p, secret, m === "GET" || m === "DELETE" ? undefined : {}); if (r.status !== 403 || r.body.code !== "admin_only") open.push([m, p, r.status]); }
  check(`the other ${closed.length} routes are closed to it`, open.length === 0, open);
  check("it does not log in to the console", (await call("POST", "/login", secret, { token: secret })).status === 403);
  check("an application's key does not reach the admin routes", (await call("GET", "/admin-log", key)).status === 403 && (await call("GET", "/admin-tokens", key)).status === 403);

  const log = (await call("GET", "/admin-log?limit=200", secret)).body.entries;
  check("what it did is recorded, with the change", log.some((e) => e.by === id && e.action === `PUT /applications/${app}/daily-cap` && e.status === 200 && e.detail?.dailyUsd === 7), log.slice(0, 3));
  check("what it was refused is recorded too", log.some((e) => e.by === id && e.action === "GET /sessions" && e.status === 403));
  check("the record holds no secret", !JSON.stringify(log).includes("ccaas_admin_"));

  // Not on the keychain: a folder of its own.
  const env = { ...process.env, CCAAS_REMOTE_CONFIG: folder, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
  const remote = (...args) => spawnSync("./ccaas", ["remote", ...args], { env, encoding: "utf8", input: `${secret}\n` });
  const login = remote("login", base);
  check("./ccaas remote login keeps the token", login.status === 0 && login.stdout.includes(id), login.stderr + login.stdout);
  check("the token file is the user's alone", execFileSync("ls", ["-l", join(folder, "remote-token")], { encoding: "utf8" }).startsWith("-rw-------"));
  check("./ccaas remote status", JSON.parse(remote("status").stdout).version !== undefined);
  check("./ccaas remote daily-cap", JSON.parse(remote("daily-cap", app, "9.5").stdout).dailyUsd === 9.5);
  check("./ccaas remote refuses plain http elsewhere", remote("login", "http://example.com").status === 1);

  check("a revoked token is worth nothing", (await call("DELETE", `/admin-tokens/${id}`, owner)).status === 200 && (await call("GET", "/status", secret)).status === 401);
  check("./ccaas remote says so", remote("status").status === 1);
  id = undefined;
} finally {
  if (id) await call("DELETE", `/admin-tokens/${id}`, owner);
  await call("DELETE", `/applications/${app}`, owner);
  rmSync(folder, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
