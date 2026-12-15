#!/usr/bin/env node
// A stand-in for the `claude` command, for testing CCaaS in a container without a Claude
// login and without sending anything to Claude (scripts/reclaim-test.sh). It speaks
// just enough of `claude -p --input-format stream-json --output-format stream-json`:
//
//   - it keeps a conversation file where Claude Code keeps it,
//     <home>/.claude/projects/<working folder, every other character a "-">/<id>.jsonl;
//   - a prompt with "sleep <n>" runs `sleep <n>` and waits for it, like a long Bash call,
//     and with "nohup" also in it starts the sleep in the background and answers at once;
//   - a prompt with "how many" answers how many prompts its conversation had before;
//   - a prompt with "fail on purpose" ends with an error result, like a run that failed;
//   - a prompt that starts with "run:" runs the rest with sh, like a Bash call, and answers
//     with what it printed and its exit code (scripts/sandbox-test.sh looks around the sandbox so);
//   - anything else is answered "ok".
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.0.0 (fake claude for tests)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "fake" })); process.exit(0); }
if (args[0] === "mcp") process.exit(0);

const after = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const id = after("--session-id") ?? after("--resume") ?? "00000000-0000-4000-8000-000000000000";
const folder = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
const file = join(folder, `${id}.jsonl`);
const out = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const result = (text) => out({ type: "result", subtype: "success", is_error: false, result: text, total_cost_usd: 0, duration_ms: 1, modelUsage: {} });

process.on("SIGINT", () => process.exit(130));
const lines = createInterface({ input: process.stdin });
let answered = false;
lines.on("line", (line) => {
  if (answered) return;
  let text = "";
  try { const m = JSON.parse(line); text = String(m?.message?.content ?? ""); } catch { return; }
  answered = true;
  const before = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
  mkdirSync(folder, { recursive: true });
  appendFileSync(file, JSON.stringify({ type: "user", text }) + "\n");
  out({ type: "system", subtype: "init", session_id: id, mcp_servers: [] });
  const sleep = /sleep (\d+)/.exec(text);
  if (sleep && /nohup/.test(text)) {
    spawn("sleep", [sleep[1]], { stdio: "ignore" }).unref();
    result("started");
  } else if (sleep) {
    spawn("sleep", [sleep[1]], { stdio: "ignore" }).on("exit", () => result("done"));
  } else if (/^run:/.test(text)) {
    const r = spawnSync("sh", ["-c", text.slice(4)], { encoding: "utf8", timeout: 60_000 });
    result(`${r.stdout ?? ""}${r.stderr ?? ""}[exit ${r.status ?? r.signal}]`);
  } else if (/fail on purpose/i.test(text)) {
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "failed on purpose", total_cost_usd: 0, duration_ms: 1, modelUsage: {} });
  } else if (/how many/i.test(text)) {
    result(String(before));
  } else {
    result("ok");
  }
});
// Like Claude Code: when its input ends after the answer, it is done.
lines.on("close", () => { if (answered) setTimeout(() => process.exit(0), 50); });
