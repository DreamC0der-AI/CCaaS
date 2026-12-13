// Checks the rule for track-ids against a running CCaaS server:
//
//   - the same track-id goes on with its conversation, request after request;
//   - a track-id not used before starts with nothing;
//   - "fresh": true starts a track-id over, and later requests go on from there;
//   - track-ids running at the same time never see each other's conversation;
//   - a deleted track-id starts with nothing when it is used again;
//   - with --restart, a track-id goes on with its conversation after the server restarts.
//
//   node scripts/trackid-test.mjs <base url> <owner token> [--model=<id>] [--restart="<command>"]
//   node scripts/trackid-test.mjs http://localhost:8787 "$(./ccaas token)" --restart="./ccaas restart"
//
// It runs about thirty short turns (on --model, default claude-haiku-5-5), which costs a
// few cents. Everything it creates it deletes again.

import { execSync } from "node:child_process";

const [base, owner, ...flags] = process.argv.slice(2);
if (!base || !owner) {
  console.error('usage: node scripts/trackid-test.mjs <base url> <owner token> [--model=<id>] [--restart="<command>"]');
  process.exit(2);
}
const flag = (name) => flags.find((f) => f.startsWith(`--${name}=`))?.slice(name.length + 3);
const model = flag("model") || "claude-haiku-5-5";
const restart = flag("restart");
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const run = Date.now().toString(36);
const id = (name) => `trackid-test.${run}.${name}`;

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 600)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Tasks belong to a registered application: the test registers its own and names it in every call.
const APP = `trackid-test-${run}`;

async function call(method, path, { body } = {}) {
  if (path.startsWith("/tasks")) path += `${path.includes("?") ? "&" : "?"}application=${APP}`;
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${owner}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
const tracks = new Set();
const task = (trackId, fields) => { tracks.add(trackId); return call("POST", "/tasks", { body: { trackId, model, request: "ask", userToken: "tester", ...fields } }); };

// The questions. A code word is told in one request and asked for in a later one.
const remember = (word) => `Remember this code word for later: ${word}. Reply with exactly: stored`;
const ASK = "List every code word I asked you to remember in this conversation, separated by commas. If I never told you one, reply with exactly: none";
const said = (r) => String(r.body?.result ?? "");
const knows = (r, word) => r.status === 200 && said(r).includes(word);
const knowsNothing = (r) => r.status === 200 && /\bnone\b/i.test(said(r)) && !/[A-Z]+-\d+/.test(said(r));

try {
  const registered = await call("POST", "/applications", { body: { name: APP, domain: ["*"], models: [model], requests: { ask: { credit: 1 } } } });
  if (registered.status !== 201) throw new Error(`could not register the test application: ${JSON.stringify(registered.body)}`);
  await call("POST", "/quotas", { body: { application: APP, userToken: "tester", credits: 1000 } });

  section("The same track-id goes on with its conversation");
  const a = id("a");
  const a1 = await task(a, { text: remember("MANGO-17") });
  check("first request: a new task", a1.status === 200 && a1.body.created === true, a1.body);
  const a2 = await task(a, { text: remember("LEMON-42") });
  check("second request: the same task, not a new one", a2.status === 200 && a2.body.created === false && a2.body.sessionId === a1.body.sessionId, a2.body);
  const a3 = await task(a, { text: ASK });
  check("third request knows what the first two said", knows(a3, "MANGO-17") && knows(a3, "LEMON-42"), said(a3) || a3.body);
  check("still the same task", a3.body.created === false && a3.body.sessionId === a1.body.sessionId, a3.body);
  let r = await call("GET", `/tasks/${a}`);
  check("the task counts three requests", r.body.task?.turns === 3, r.body.task?.turns);
  r = await task(a, { text: ASK, fresh: false });
  check('"fresh": false is the same as leaving it out: the conversation goes on', knows(r, "MANGO-17") && r.body.created === false, said(r) || r.body);

  section("A track-id not used before starts with nothing");
  const b = id("b");
  const b1 = await task(b, { text: ASK });
  check("it knows no code word", knowsNothing(b1), said(b1) || b1.body);
  check("it is a new task of its own", b1.body.created === true && b1.body.sessionId !== a1.body.sessionId, b1.body);
  const upper = id("CASE"), lower = id("case");
  await task(upper, { text: remember("OLIVE-64") });
  r = await task(lower, { text: ASK });
  check("track-ids are exact: one that differs only in capitals is another task", knowsNothing(r) && r.body.created === true, said(r) || r.body);

  section('"fresh": true starts the track-id over');
  const f1 = await task(a, { text: ASK, fresh: true });
  check("it knows nothing of the earlier conversation", knowsNothing(f1), said(f1) || f1.body);
  check("it is a new task under the same track-id", f1.body.created === true && f1.body.trackId === a && f1.body.sessionId !== a1.body.sessionId, f1.body);
  await task(a, { text: remember("GRAPE-88") });
  const f3 = await task(a, { text: ASK });
  check("later requests go on from the new start, not from the old conversation", knows(f3, "GRAPE-88") && !said(f3).includes("MANGO") && !said(f3).includes("LEMON") && f3.body.sessionId === f1.body.sessionId, said(f3) || f3.body);
  r = await call("GET", `/sessions/${a1.body.sessionId}`);
  check("the old conversation is kept as a session, no longer under the track-id", r.status === 200 && r.body.session.trackId === undefined && r.body.session.turns === 4, r.body.session ?? r.body);
  const old = r.status === 200 ? a1.body.sessionId : undefined;
  r = await call("GET", "/tasks");
  check("the track-id names one task only", r.body.tasks.filter((t) => t.trackId === a).length === 1, r.body.tasks.map((t) => t.trackId));
  const n1 = await task(id("new-fresh"), { text: "Reply with exactly: hello", fresh: true });
  check('"fresh": true on a track-id not used before simply starts it', n1.status === 200 && n1.body.created === true, n1.body);
  r = await task(a, { text: "hi", fresh: "true" });
  check('"fresh" that is not true or false: 400, nothing is started over', r.status === 400, r);
  r = await call("GET", `/tasks/${a}`);
  check("after that the track-id still has its conversation", r.body.task?.sessionId === f1.body.sessionId && r.body.task.turns === 3, r.body.task);

  section("Track-ids running at the same time stay apart");
  const words = ["APPLE-11", "BERRY-22", "CHERRY-33", "DATE-44", "FIG-55"];
  const ps = words.map((_, i) => id(`p${i}`));
  const told = await Promise.all(words.map((w, i) => task(ps[i], { text: remember(w) })));
  check("five track-ids at once: all completed", told.every((x) => x.status === 200 && x.body.ok), told.map((x) => x.status));
  check("each is a task of its own", new Set(told.map((x) => x.body.sessionId)).size === words.length, told.map((x) => x.body.sessionId));
  const asked = await Promise.all(ps.map((p) => task(p, { text: ASK })));
  check("asked at once, each knows its own code word", asked.every((x, i) => knows(x, words[i])), asked.map(said));
  check("and none knows another's", asked.every((x, i) => words.every((w, j) => j === i || !said(x).includes(w))), asked.map(said));
  check("each reply carries its own track-id", asked.every((x, i) => x.body.trackId === ps[i] && x.body.sessionId === told[i].body.sessionId), asked.map((x) => x.body.trackId));

  section("Two requests for one track-id at the same time");
  const s = id("serial");
  const [one, two] = await Promise.all([
    task(s, { text: remember("PLUM-5") }),
    sleep(400).then(() => task(s, { text: ASK })),
  ]);
  check("both complete, in the same task", one.status === 200 && two.status === 200 && one.body.sessionId === two.body.sessionId, [one.body, two.body]);
  check("they run in the order they arrived: the second knows what the first said", knows(two, "PLUM-5") && two.body.seq > one.body.seq, said(two) || two.body);

  section("A deleted track-id starts with nothing");
  const d = id("d");
  const d1 = await task(d, { text: remember("KIWI-73") });
  r = await call("DELETE", `/tasks/${d}`);
  check("DELETE /tasks/:trackId: 200", r.status === 200, r);
  const d2 = await task(d, { text: ASK });
  check("used again, it knows nothing and is a new task", knowsNothing(d2) && d2.body.created === true && d2.body.sessionId !== d1.body.sessionId, said(d2) || d2.body);

  if (restart) {
    section("After the server restarts");
    const k = id("restart");
    const k1 = await task(k, { text: remember("PEACH-91") });
    console.log(`  running: ${restart}`);
    execSync(restart, { stdio: "ignore" });
    let up = false;
    for (let i = 0; i < 120 && !up; i++) { await sleep(1000); up = await call("GET", "/tasks").then((x) => x.status === 200, () => false); }
    check("the server is back", up);
    const k2 = await task(k, { text: ASK });
    check("the track-id goes on with its conversation", knows(k2, "PEACH-91") && k2.body.created === false && k2.body.sessionId === k1.body.sessionId, said(k2) || k2.body);
    r = await task(a, { text: ASK });
    check("a track-id started over before the restart stays started over", knows(r, "GRAPE-88") && !said(r).includes("MANGO"), said(r) || r.body);
  } else console.log('\n(not checked: a track-id after a server restart; pass --restart="./ccaas restart")');

  if (old) await call("DELETE", `/sessions/${old}`);
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  for (const t of tracks) await call("DELETE", `/tasks/${t}`).catch(() => {});
  await call("DELETE", `/applications/${APP}`).catch(() => {});
  // The test leaves nothing behind: also the application's credit, ledger and runs.
  await call("DELETE", `/records/${APP}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
