// Moves the users' balances from CCaaS into the chat demo's own database, one step at a time.
//
//   node balances.mjs pause     no new messages and payments; what is on its way finishes
//   node balances.mjs check     compares every user: the balance in CCaaS, the sum of its ledger there, and here
//   node balances.mjs take      brings the ledger over, compares, and switches; with one difference nothing changes
//   node balances.mjs resume    messages and payments again
//
// Between take and resume the owner switches CCaaS: ./ccaas balances chat-demo application.
// It writes users by number, never by name. It runs beside the server, in the same container.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Every page of the ledger CCaaS keeps, and every balance. */
async function there(url, key) {
  const get = async (path) => {
    const res = await fetch(`${url}${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`CCaaS answered ${res.status} to ${path.split("?")[0]}`);
    return res.json();
  };
  const entries = [];
  for (let before = ""; ;) {
    const page = (await get(`/quotas/ledger?limit=1000${before}`)).entries;
    entries.push(...page);
    if (page.length < 1000) break;
    before = `&before=${page.at(-1).id}`;
  }
  return { quotas: (await get("/quotas")).quotas, entries };
}

export async function step(db, what, { url, key }) {
  const get = (k) => db.prepare("SELECT value FROM meta WHERE key = ?").get(k)?.value;
  const set = (k, v) => db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(k, v);
  if (what === "pause" || what === "resume") { set("paused", what === "pause" ? "1" : "0"); return { ok: true, lines: [what === "pause" ? "paused" : "open again"] }; }
  if (what !== "check" && what !== "take") return { ok: false, lines: ["usage: node balances.mjs <pause|check|take|resume>"] };
  if (get("balances") === "own") return { ok: false, lines: ["the balances are here already"] };
  if (what === "take" && get("paused") !== "1") return { ok: false, lines: ["pause first"] };
  const { quotas, entries } = await there(url, key);
  const users = db.prepare("SELECT id, user_token FROM users ORDER BY id").all();
  const id = new Map(users.map((u) => [u.user_token, u.id]));
  const lines = [];
  let ok = true;
  db.exec("BEGIN IMMEDIATE");
  try {
    const add = db.prepare("INSERT OR IGNORE INTO ledger (user_id, at, kind, credits, ref) VALUES (?, ?, ?, ?, ?)");
    // A payment keeps its id, so that paying the same order again still counts once.
    for (const e of [...entries].reverse()) if (id.has(e.userToken) && e.credits) add.run(id.get(e.userToken), e.ts, e.kind, e.credits, e.paymentId ?? `ccaas:${e.id}`);
    for (const u of users) {
      const q = quotas.find((x) => x.userToken === u.user_token);
      const balance = q?.balance ?? 0;
      const sum = entries.filter((e) => e.userToken === u.user_token).reduce((n, e) => n + e.credits, 0);
      const here = db.prepare("SELECT coalesce(sum(credits), 0) AS n FROM ledger WHERE user_id = ?").get(u.id).n;
      const same = balance === sum && sum === here && !q?.reserved;
      if (!same) ok = false;
      lines.push(`user ${u.id}: balance in CCaaS ${balance}, its ledger ${sum}, here ${here}${q?.reserved ? `, ${q.reserved} still set aside` : ""}: ${same ? "same" : "DIFFERENT"}`);
    }
    const gone = quotas.filter((q) => !id.has(q.userToken)).length;
    if (gone) lines.push(`${gone} balances in CCaaS belong to nobody here; they stay there`);
    if (ok && what === "take") set("balances", "own");
    db.exec(ok && what === "take" ? "COMMIT" : "ROLLBACK");
  } catch (err) { db.exec("ROLLBACK"); throw err; }
  lines.push(!ok ? "Not the same: nothing was changed." : what === "take" ? "All the same: the balances are here now." : "All the same.");
  return { ok, lines };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { CCAAS_URL, APP_KEY, DATA_DIR } = await import("./settings.mjs");
  const db = new DatabaseSync(join(DATA_DIR, "chat.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  try {
    const { ok, lines } = await step(db, process.argv[2], { url: CCAAS_URL, key: APP_KEY });
    console.log(lines.join("\n"));
    process.exitCode = ok ? 0 : 1;
  } catch (err) { console.error(`nothing was changed: ${err.message}`); process.exitCode = 1; }
}
