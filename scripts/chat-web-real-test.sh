#!/usr/bin/env bash
# The chat demo's "Chat with web access" with real Claude Code runs, end to end, without
# touching the data of a running CCaaS or of the running chat demo.
#
#   scripts/chat-web-real-test.sh <image> [model]      default model: the one in application.json
#
# A throwaway CCaaS is made from <image> beside the running container ($CCAAS_CONTAINER,
# default ccaas-ccaas-1), sharing its network, so that its model calls go through that
# container's gateway with a gateway key (12 hours, kept in memory only). A throwaway chat
# demo from applications/chat of this folder is started beside it. The test signs up,
# pays (simulated), opens a web conversation, asks for a listed site and for one that is
# not listed, and checks the reply, the chat demo's note and the console's record of runs.
# Both containers are removed with their volumes afterwards. A few cents of model use.
set -uo pipefail
cd "$(dirname "$0")/.."

image="${1:?usage: scripts/chat-web-real-test.sh <image> [model]}"
model="${2:-}"
real="${CCAAS_CONTAINER:-ccaas-ccaas-1}"
name="ccaas-webtest-$$"
chat="chat-webtest-$$"
token="webtest-owner-$(openssl rand -hex 24)"
gwkey=$(docker exec -u ccaas "$real" sh -c 'curl -sS -X POST -H "Authorization: Bearer ${CCAAS_TOKEN:-$(cat /data/token)}" http://127.0.0.1:8787/api/v1/gateway/keys' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).env.ANTHROPIC_AUTH_TOKEN)}catch{process.exit(1)}})') \
  || { echo "could not get a gateway key from $real"; exit 1; }
cleanup() { docker rm -f -v "$chat" "$name" >/dev/null 2>&1; }
trap cleanup EXIT
docker run -d --name "$name" --network "container:$real" --init \
  --user 0:0 --cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID --cap-add SETPCAP --cap-add KILL \
  --read-only --tmpfs /tmp:size=1g,mode=1777 --shm-size 512m --memory 3g --pids-limit 1024 \
  --security-opt no-new-privileges:true --security-opt apparmor=ccaas-sandbox \
  --security-opt "seccomp=$PWD/docker/seccomp-ccaas.json" --security-opt systempaths=unconfined \
  -e PORT=8786 -e CCAAS_GATEWAY_PORT=8789 -e CCAAS_TOKEN="$token" -e CCAAS_TEST_MODE=1 \
  -e ANTHROPIC_BASE_URL=http://127.0.0.1:8788 -e ANTHROPIC_API_KEY="$gwkey" \
  -e HTTPS_PROXY="$(docker exec "$real" printenv HTTPS_PROXY 2>/dev/null)" -e HTTP_PROXY="$(docker exec "$real" printenv HTTP_PROXY 2>/dev/null)" \
  -e NO_PROXY=localhost,127.0.0.1,::1 \
  "$image" >/dev/null || exit 1
for _ in $(seq 60); do docker exec "$name" curl -sf --noproxy '*' http://127.0.0.1:8786/api/v1/health >/dev/null 2>&1 && break; sleep 1; done

# Register the chat demo there from its application.json, as setup.mjs does, and keep the two keys in memory.
keys=$(DEF="$(cat applications/chat/application.json)" docker exec -i -u ccaas -e DEF "$name" node --input-type=module - http://127.0.0.1:8786 "$token" "$model" <<'EOF'
const [base, owner, model] = process.argv.slice(2);
const def = JSON.parse(process.env.DEF);
if (model) for (const r of Object.values(def.requests)) r.model = model;
const call = async (method, path, body) => {
  const res = await fetch(`${base}/api/v1${path}`, { method, headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
const made = await call("POST", "/applications", def);
if (made.status !== 201) { console.error("could not register:", JSON.stringify(made.data)); process.exit(1); }
const topup = await call("POST", `/applications/${def.name}/topup-key`, {});
if (topup.status !== 201) { console.error("no top-up key:", JSON.stringify(topup.data)); process.exit(1); }
process.stdout.write(`${made.data.key} ${topup.data.key}`);
EOF
) || exit 1
read -r appkey topupkey <<<"$keys"

docker run -d --name "$chat" --network "container:$real" --init --user 1000:1000 --read-only --cap-drop ALL \
  --tmpfs /data:size=64m,uid=1000 --entrypoint node -w /app -v "$PWD/applications/chat:/app:ro" \
  -e CHAT_HOST=127.0.0.1 -e CHAT_PORT=8785 -e CHAT_DATA_DIR=/data -e CCAAS_URL=http://127.0.0.1:8786 \
  -e CCAAS_APP_KEY="$appkey" -e CCAAS_TOPUP_KEY="$topupkey" \
  "$image" server.mjs >/dev/null || exit 1
for _ in $(seq 30); do docker exec "$chat" node -e 'fetch("http://127.0.0.1:8785/api/health").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' 2>/dev/null && break; sleep 1; done

docker exec -i "$chat" node --input-type=module - http://127.0.0.1:8785 http://127.0.0.1:8786 "$token" <<'EOF'
const [chat, ccaas, owner] = process.argv.slice(2);
let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  ok    ${name}`); }
  else { failures.push(name); console.log(`  FAIL  ${name}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 1500)}` : ""}`); }
}
let cookie = "";
async function call(method, path, body) {
  const res = await fetch(`${chat}/api${path}`, { method, headers: { Cookie: cookie, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0];
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
try {
  console.log("\nThe chat demo offers a chat with web access");
  let r = await call("POST", "/signup", { name: "webtester", password: "a long test password" });
  check("sign up", r.status === 201, r);
  r = await call("GET", "/me");
  const web = (r.data.modes ?? []).find((m) => m.id === "web");
  check("two kinds of conversation, the second with its allowed sites", r.data.modes?.length === 2 && web?.sites?.includes("example.com"), r.data.modes);
  const order = await call("POST", "/orders", { pack: "small" });
  r = await call("POST", `/orders/${order.data.order.id}/pay`, {});
  check("buy 10 credits (simulated)", r.status === 200 && r.data.credits === 10, r);
  r = await call("POST", "/conversations", { mode: "nope" });
  check("an unknown kind is refused", r.status === 400, r);
  const conv = (await call("POST", "/conversations", { mode: "web" })).data;
  check("a web conversation is made", conv.mode === "web", conv);

  console.log("\nA listed site works");
  r = await call("POST", `/conversations/${conv.id}/messages`, { text: "Fetch https://example.com and tell me the page's main heading, in a few words." });
  check("the reply comes back", r.status === 200 && r.data.reply, r);
  check("it read the page (its heading is Example Domain)", /example domain/i.test(r.data.reply ?? ""), r.data.reply);
  check("nothing of it was blocked", !r.data.blocked, r.data.blocked);

  r = await call("POST", `/conversations/${conv.id}/messages`, { text: "Fetch https://en.wikipedia.org/wiki/Sandbox_(computer_security) and give me its first sentence." });
  check("the other listed site works too (Wikipedia)", r.status === 200 && /sandbox/i.test(r.data.reply ?? "") && !r.data.blocked, r.data);

  console.log("\nA site that is not listed is refused, and the user is told");
  r = await call("POST", `/conversations/${conv.id}/messages`, { text: "Now fetch https://example.org and tell me its main heading." });
  check("the reply comes back", r.status === 200 && r.data.reply, r);
  check("the reply names example.org as blocked", (r.data.blocked ?? []).some((b) => b.host === "example.org" && b.reason === "not_listed"), r.data);
  console.log(`        Claude said: ${String(r.data.reply ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
  r = await call("GET", `/conversations/${conv.id}`);
  check("the conversation keeps the note under the reply that was refused", r.data.messages?.[5]?.blocked?.[0]?.host === "example.org" && !r.data.messages?.[1]?.blocked && !r.data.messages?.[3]?.blocked, r.data.messages);

  console.log("\nThe console's record of runs shows it");
  const runs = await fetch(`${ccaas}/api/v1/runs?application=chat-demo&blocked=1`, { headers: { Authorization: `Bearer ${owner}` } }).then((x) => x.json());
  check("?blocked=1 lists exactly the run with the refusal", runs.total === 1 && runs.runs[0].blocked?.[0]?.host === "example.org", runs);
  const all = await fetch(`${ccaas}/api/v1/runs?application=chat-demo`, { headers: { Authorization: `Bearer ${owner}` } }).then((x) => x.json());
  check("all three runs were of the request web", all.total === 3 && all.runs.every((x) => x.request === "web"), all.runs?.map((x) => [x.request, x.outcome]));
  console.log(`        (${all.runs?.reduce((s, x) => s + (x.cost?.modelCalls ?? 0), 0)} model calls, $${all.runs?.reduce((s, x) => s + (x.cost?.simulatedUsd ?? 0), 0).toFixed(4)} at API prices)`);
} catch (err) {
  check(`the test ran to the end (${err.message})`, false);
}
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
EOF
status=$?
echo; echo "The test server's log (last lines):"
docker exec -u ccaas "$name" tail -n 8 /data/logs/server.log 2>/dev/null
exit $status
