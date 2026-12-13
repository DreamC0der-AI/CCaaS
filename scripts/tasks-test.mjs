// Checks tasks by track-id against a running CCaaS server: one request in, one reply
// out, both carrying the caller's track-id; the same track-id continues its
// conversation; different track-ids run in parallel, up to the server's limit, and the
// rest wait their turn.
//
//   node scripts/tasks-test.mjs <base url> <owner token> [--model=<id>]
//   node scripts/tasks-test.mjs http://localhost:8787 "$(./ccaas token)"
//
// It runs about twenty short turns (on --model, default claude-haiku-5-5), which costs
// a few cents. Everything it creates it deletes again.

const [base, owner, ...flags] = process.argv.slice(2);
if (!base || !owner) {
  console.error("usage: node scripts/tasks-test.mjs <base url> <owner token> [--model=<id>]");
  process.exit(2);
}
const model = flags.find((f) => f.startsWith("--model="))?.slice(8) || "claude-haiku-5-5";
const API = `${base.replace(/\/+$/, "")}/api/v1`;
const run = Date.now().toString(36);
const id = (name) => `tasks-test.${run}.${name}`;

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 600)}` : ""}`); }
}
const section = (title) => console.log(`\n${title}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Tasks belong to a registered application: the test registers its own, and a second one
// to check that two applications are apart. The owner names the application in its calls.
const APP = `tasks-test-${run}`;
const CALC = "Each request is a JSON object with an operation and numbers. Reply with a JSON object {\"answer\": <number>} and nothing else.";
const definition = { domain: ["*"], models: [model, "claude-no-such-model-for-the-tasks-test"], requests: { ask: { credit: 1 }, calc: { credit: 2, systemPrompt: CALC } } };

async function call(method, path, { token = owner, body, headers = {} } = {}) {
  if (path.startsWith("/tasks")) {
    if (token === owner) path += `${path.includes("?") ? "&" : "?"}application=${APP}`;
    if (method === "POST") body = { request: "ask", userToken: "tester", ...body };
  }
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}
const task = (trackId, fields, opts) => call("POST", "/tasks", { body: { trackId, model, ...fields }, ...opts });

const made = { tracks: new Set(), clientTracks: new Set(), app: undefined, other: undefined, secret: undefined };
try {
  const registered = await call("POST", "/applications", { body: { name: APP, ...definition } });
  if (registered.status !== 201) throw new Error(`could not register the test application: ${JSON.stringify(registered.body)}`);
  made.app = APP;
  // Every request is charged to an end user of the application; the test's user gets plenty.
  await call("POST", "/quotas", { body: { application: APP, userToken: "tester", credits: 1000 } });

  section("One request, one reply, both with the track-id");
  let r = await call("POST", "/tasks", { body: { text: "hi" } });
  check("no track-id: 400 invalid_track_id", r.status === 400 && r.body.code === "invalid_track_id", r);
  r = await call("POST", "/tasks", { body: { trackId: "has spaces/slash", text: "hi" } });
  check("a track-id with other characters: 400", r.status === 400, r);
  r = await call("POST", "/tasks", { body: { trackId: id("empty") } });
  check("neither text nor input: 400", r.status === 400, r);

  const a = id("a");
  made.tracks.add(a);
  r = await task(a, { text: "Remember the code word MANGO-17. Reply with exactly: stored" }, { headers: {} });
  const first = r.body;
  check("200 with ok, the result and the same track-id", r.status === 200 && first.ok === true && first.trackId === a && /stored/i.test(first.result ?? ""), r.body);
  check("the reply also names the track-id in the X-Track-Id header", r.headers.get("x-track-id") === a, r.headers.get("x-track-id"));
  check("it says the task is new, how it ended, and how long it took", first.created === true && first.outcome === "completed" && typeof first.durationMs === "number" && typeof first.queuedMs === "number", first);

  section("The same track-id goes on with its conversation");
  r = await task(a, { text: "Which code word did I ask you to remember? Reply with the code word only." });
  check("the second request knows what the first said", r.status === 200 && /MANGO-17/.test(r.body.result ?? ""), r.body.result ?? r.body);
  check("it is the same task, not a new one", r.body.created === false && r.body.sessionId === first.sessionId, r.body);
  r = await call("GET", `/tasks/${encodeURIComponent(a)}`);
  check("GET /tasks/:trackId shows it: idle, two requests, the last result", r.status === 200 && r.body.task.trackId === a && r.body.task.status === "idle" && r.body.task.turns === 2 && /MANGO-17/.test(r.body.task.last?.result ?? ""), r.body);
  r = await call("GET", `/sessions/${first.sessionId}`);
  check("the task is a session, and the session names the track-id", r.status === 200 && r.body.session.trackId === a, r.body.session?.trackId);
  r = await task(a, { text: "Which code word did I ask you to remember? If you were never told one, reply with exactly: none", fresh: true }, {});
  check("fresh: true starts the track-id over, without the earlier conversation", r.status === 200 && r.body.created === true && r.body.sessionId !== first.sessionId && !/MANGO/.test(r.body.result ?? ""), r.body);
  const earlier = await call("GET", `/sessions/${first.sessionId}`);
  check("the earlier conversation is kept as a session without the track-id", earlier.status === 200 && earlier.body.session.trackId === undefined, earlier.body);
  await call("DELETE", `/sessions/${first.sessionId}`);

  section("A request in a fixed format");
  const f = id("format");
  made.tracks.add(f);
  r = await task(f, {
    input: { operation: "add", numbers: [19, 23] },
    request: "calc",
  }, {});
  let answer;
  try { answer = JSON.parse(String(r.body.result).replace(/^```(json)?|```$/g, "").trim()).answer; } catch { /* checked below */ }
  check("input (JSON) is given to Claude, and the request's system prompt shapes the reply", r.status === 200 && answer === 42, r.body.result ?? r.body);
  r = await call("POST", `/tasks?events=1`, { body: { trackId: f, model, input: { operation: "add", numbers: [1, 2] } } });
  const evs = r.body.events ?? [];
  check("?events=1 adds this request's events, and prompt and turn_end carry the track-id",
    evs[0]?.type === "prompt" && evs[0].trackId === f && evs.at(-1)?.type === "turn_end" && evs.at(-1).trackId === f, evs.map((e) => e.type));

  section("Different track-ids run in parallel");
  const status = await call("GET", "/tasks");
  const limit = status.body.limit;
  check("GET /tasks says how many may run at once", Number.isInteger(limit) && limit >= 1, status.body.limit);
  const n = limit + 3;
  const tracks = Array.from({ length: n }, (_, i) => id(`p${i}`));
  tracks.forEach((t) => made.tracks.add(t));
  let peak = 0, peakQueued = 0, watching = true;
  const watcher = (async () => {
    while (watching) {
      const s = (await call("GET", "/tasks")).body;
      peak = Math.max(peak, s.running ?? 0);
      peakQueued = Math.max(peakQueued, s.queued ?? 0);
      await sleep(150);
    }
  })();
  const t0 = Date.now();
  const replies = await Promise.all(tracks.map((t, i) => task(t, { text: `Use the Bash tool to run exactly: sleep 4 && echo ticket-${i * 7 + 3}\nThen reply with only what it printed.` }, {})));
  const took = Date.now() - t0;
  watching = false;
  await watcher;
  check(`all ${n} requests completed`, replies.every((x) => x.status === 200 && x.body.ok), replies.map((x) => x.status));
  check("each reply carries its own track-id and its own answer", replies.every((x, i) => x.body.trackId === tracks[i] && String(x.body.result).includes(`ticket-${i * 7 + 3}`)), replies.map((x) => x.body.result));
  check(`several ran at the same time (peak ${peak})`, peak >= Math.min(2, limit), peak);
  check(`never more than the limit of ${limit}`, peak <= limit, peak);
  check(`the ones over the limit waited instead of failing (peak ${peakQueued} waiting)`, peakQueued >= 1 && replies.some((x) => x.body.queuedMs > 500), replies.map((x) => x.body.queuedMs));
  const sum = replies.reduce((s, x) => s + (x.body.durationMs ?? 0), 0);
  console.log(`        ${n} requests took ${(took / 1000).toFixed(1)}s together; one after another they would have taken ${(sum / 1000).toFixed(1)}s`);
  check("in parallel it was faster than one after another", took < sum * 0.8, { took, sum });

  section("Two requests for one track-id run one after the other");
  const s = id("serial");
  made.tracks.add(s);
  const [one, two] = await Promise.all([
    task(s, { text: "Reply with exactly: first" }, {}),
    sleep(300).then(() => task(s, { text: "Reply with exactly: second" }, {})),
  ]);
  check("both complete, in the same task", one.status === 200 && two.status === 200 && one.body.sessionId === two.body.sessionId, [one.status, two.status, one.body.error, two.body.error]);
  check("the second waited for the first", two.body.seq > one.body.seq, [one.body.seq, two.body.seq]);

  section("Without waiting");
  const w = id("nowait");
  made.tracks.add(w);
  r = await task(w, { text: "Reply with exactly: later", wait: false }, {});
  check("wait: false answers 202 at once, with the track-id", r.status === 202 && r.body.trackId === w && r.body.status === "accepted", r.body);
  let last;
  for (let i = 0; i < 240 && !(last?.turns === 1 && last.status === "idle" && last.last); i++) { await sleep(500); last = (await call("GET", `/tasks/${w}`)).body.task; }
  check("GET /tasks/:trackId then shows the result", last?.last?.outcome === "completed" && /later/i.test(last.last.result ?? ""), last);

  section("A failing request");
  const bad = id("bad");
  made.tracks.add(bad);
  r = await call("POST", "/tasks", { body: { trackId: bad, model: "claude-no-such-model-for-the-tasks-test", text: "hi" } });
  check("502 turn_failed, ok false, still with the track-id", r.status === 502 && r.body.code === "turn_failed" && r.body.ok === false && r.body.trackId === bad && typeof r.body.error === "string", r.body);

  section("Track-ids of different applications are apart");
  const t = await call("POST", "/applications", { body: { name: `${APP}-b`, ...definition } });
  if (t.status === 201) made.other = `${APP}-b`;
  await call("POST", "/quotas", { body: { application: `${APP}-b`, userToken: "tester", credits: 1000 } });
  made.secret = t.body.key;
  made.clientTracks.add(a);
  r = await task(a, { text: "Which code word did I ask you to remember? If you were never told one, reply with exactly: none" }, { token: made.secret });
  check("the same track-id from another application is a task of its own", r.status === 200 && r.body.created === true && !/MANGO/.test(r.body.result ?? ""), r.body);
  r = await call("GET", "/tasks", { token: made.secret });
  check("that application's task list holds its own task only", r.body.tasks?.length === 1 && r.body.tasks[0].trackId === a, r.body.tasks?.map((x) => x.trackId));
  r = await call("GET", `/tasks/${f}`, { token: made.secret });
  check("it asking for the first application's track-id: 404 task_not_found", r.status === 404 && r.body.code === "task_not_found", r);
  r = await call("GET", "/tasks");
  check("the first application's task list does not mix in the other's", r.body.tasks.filter((x) => x.trackId === a).length === 1, r.body.tasks.map((x) => x.trackId));

  section("Deleting a task");
  r = await call("DELETE", `/tasks/${w}`);
  check("DELETE /tasks/:trackId: 200", r.status === 200, r);
  made.tracks.delete(w);
  r = await call("GET", `/tasks/${w}`);
  check("then it is gone: 404 task_not_found", r.status === 404 && r.body.code === "task_not_found", r);
} catch (err) {
  failures.push(`the run stopped: ${err.message}`);
  console.error(err);
} finally {
  if (made.secret) for (const t of made.clientTracks) await call("DELETE", `/tasks/${t}`, { token: made.secret }).catch(() => {});
  for (const t of made.tracks) await call("DELETE", `/tasks/${t}`).catch(() => {});
  if (made.other) await call("DELETE", `/applications/${made.other}`).catch(() => {});
  if (made.app) await call("DELETE", `/applications/${made.app}`).catch(() => {});
  // The test leaves nothing behind: also its applications' credit, ledger and runs.
  if (made.other) await call("DELETE", `/records/${made.other}`).catch(() => {});
  if (made.app) await call("DELETE", `/records/${made.app}`).catch(() => {});
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
