// Sets the chat demo up against a CCaaS server: registers the application described in
// application.json, tells CCaaS that the demo keeps its users' balances itself, and writes
// its key to applications/chat/.env (which git ignores). Run it once, with the owner's token:
//
//   node applications/chat/setup.mjs http://localhost:8787 "$(./ccaas token)"
//
// Run again, it replaces the application's definition and keeps the key it wrote before. A demo
// whose balances are still in CCaaS keeps them there, and its top-up key: see balances.mjs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [base, owner] = process.argv.slice(2);
if (!base || !owner) {
  console.error('usage: node applications/chat/setup.mjs <CCaaS address> <owner token>');
  process.exit(2);
}
const url = base.replace(/\/+$/, "");
async function call(method, path, body) {
  const res = await fetch(`${url}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${owner}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const fail = (what, r) => { console.error(`${what}: ${r.status} ${r.data.error ?? ""}`); process.exit(1); };

const definition = JSON.parse(readFileSync(join(here, "application.json"), "utf8"));
const envFile = join(here, ".env");
const before = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
let appKey = /^CCAAS_APP_KEY=(.+)$/m.exec(before)?.[1];

let r = await call("POST", "/applications", definition);
if (r.status === 201) appKey = r.data.key;
else if (r.status === 409) {
  const { name, ...rest } = definition;
  r = await call("PUT", `/applications/${name}`, rest);
  if (r.status !== 200) fail("could not update the application", r);
  if (!appKey) {
    console.error(`The application ${name} is registered already, and its key is not in ${envFile}. A key is shown once only: delete the application in the console and run this again.`);
    process.exit(1);
  }
} else fail("could not register the application", r);

// A new demo keeps its users' balances itself. One that has users in CCaaS is moved with balances.mjs.
const quotas = await call("GET", `/quotas?application=${definition.name}`);
if (quotas.status === 200 && !quotas.data.quotas.length) {
  r = await call("PUT", `/applications/${definition.name}/balances`, { balances: "application" });
  if (r.status !== 200) fail("could not say that the demo keeps its balances (this needs CCaaS 0.6)", r);
}

const topup = /^CCAAS_TOPUP_KEY=(.+)$/m.exec(before)?.[1];
writeFileSync(envFile, `# Written by setup.mjs. Keep this file on the server: the browser never gets the key.\nCCAAS_URL=${url}\nCCAAS_APP_KEY=${appKey}\n${topup ? `CCAAS_TOPUP_KEY=${topup}\n` : ""}`, { mode: 0o600 });
console.log(`The application ${definition.name} is registered, and its key is in ${envFile}.`);
console.log("Start the demo with: node applications/chat/server.mjs");
