#!/usr/bin/env bash
# Checks the side-by-side deployment of deploy/ with a real image: an application
# container and CCaaS next to it, the application registered from its file with the key
# of the deployment, calls let in from the application's container and from nowhere
# else. Also checks that the image holds no login, key or data.
#
#   scripts/deploy-test.sh [image]        default image: ccaas:latest
#
# It runs under a compose project of its own (ccaas-deploytest, port 8796) and removes
# it afterwards. It needs no Claude login and sends nothing to Claude.
set -uo pipefail
cd "$(dirname "$0")/.."

export CCAAS_IMAGE="${1:-ccaas:latest}"
export CCAAS_PORT="${CCAAS_TEST_PORT:-8796}"
export CCAAS_APP_KEY="deploytest-key-$(openssl rand -hex 24)"
export CCAAS_TOKEN="deploytest-owner-$(openssl rand -hex 24)"
export ANTHROPIC_API_KEY=""
dc() { docker compose -p ccaas-deploytest -f deploy/compose.yaml -f scripts/deploy-test.compose.yaml "$@"; }
API=http://ccaas:8787/api/v1

passed=0; failed=0
check() { # check <name> <expected text> <actual>
  if printf '%s' "$3" | grep -q -- "$2"; then passed=$((passed+1)); echo "  ok    $1"
  else failed=$((failed+1)); echo "  FAIL  $1"; echo "        got: $(printf '%s' "$3" | head -c 600)"; fi
}
from() { # from <service> <method> <path> <token> [json]   -> "<body> <status>"
  dc exec -T "$1" curl -sS -m 20 -w ' %{http_code}' -X "$2" -H "Authorization: Bearer $4" ${5:+-H "Content-Type: application/json" -d "$5"} "$API$3" 2>&1
}
cleanup() { dc down -v --remove-orphans >/dev/null 2>&1; }
trap cleanup EXIT
cleanup

echo; echo "The image holds nothing private"
inside=$(docker run --rm --entrypoint sh "$CCAAS_IMAGE" -c '
  echo "data:[$(ls -A /data)] workspace:[$(ls -A /workspace)] login:[$(ls -A /spaces/login)] claude:[$(ls -A /home/node/.claude 2>/dev/null)]"
  echo "envfiles:[$(find / -xdev \( -name ".env" -o -name ".env.*" -o -name "*.key" -o -name ".credentials.json" -o -name "compose.override.yaml" -o -name "ccaas.db" \) -not -path "/proc/*" -not -path "/usr/lib/node_modules/*" -not -path "/usr/local/lib/node_modules/*" 2>/dev/null | tr "\n" " ")]"
  echo "secretenv:[$(env | grep -Ei "ANTHROPIC|TOKEN|SECRET|PASSWORD|PROXY|CCAAS_APP_KEY" | tr "\n" " ")]"
  echo "opt:$(ls /opt/ccaas | tr "\n" " ")"')
check "no data, workspace, login or Claude settings" "data:\[\] workspace:\[\] login:\[\] claude:\[\]" "$inside"
check "no .env, key, credential, override or database file" "envfiles:\[\]" "$inside"
check "no credential, token or proxy in its environment" "secretenv:\[\]" "$inside"
check "the server is there" "opt:.*server.js" "$inside"
history=$(docker history --no-trunc --format '{{.CreatedBy}}' "$CCAAS_IMAGE" | grep -Eic 'sk-ant|ghp_|gho_|password=' || true)
check "no secret in the build history" "^0$" "$history"

echo; echo "The template's application file passes the check command"
out=$(docker run --rm -v "$PWD/deploy/ccaas/apps:/apps:ro" "$CCAAS_IMAGE" node /opt/ccaas/server.js check-apps 2>&1; echo "exit:$?")
check "check-apps says ok" "ok    myapp.json (myapp)" "$out"
check "check-apps exits 0" "exit:0" "$out"

echo; echo "Starting the application and CCaaS side by side"
if ! dc up -d --wait --no-build >/tmp/ccaas-deploytest.log 2>&1; then
  failed=$((failed+1)); echo "  FAIL  the deployment starts"; tail -20 /tmp/ccaas-deploytest.log; dc logs --tail=40 ccaas
else
  passed=$((passed+1)); echo "  ok    the deployment starts and CCaaS is healthy"
  logs=$(dc logs ccaas 2>&1)
  check "CCaaS registered the application from its file" "Application file myapp.json (myapp): registered" "$logs"
  check "the sandbox is on with the template's settings" "Sandbox: on" "$logs"
  check "the health call answers from the application's container" '"ok":true' "$(from myapp GET /health x)"
  check "the key of the deployment is the application's key" '"application":"myapp".* 200' "$(from myapp GET /whoami "$CCAAS_APP_KEY")"
  check "a wrong key is refused" " 401$" "$(from myapp GET /whoami "not-the-key-000000000000000000000000")"
  check "a request that is not registered is refused" "request_not_allowed.* 403" "$(from myapp POST /tasks "$CCAAS_APP_KEY" '{"request":"other","userToken":"u1","trackId":"t1","text":"hi"}')"
  # deploy/compose.yaml has test mode off, and this test sets no API key.
  check "without an API key a request is refused before it runs" "api_key_required.* 503" "$(from myapp POST /tasks "$CCAAS_APP_KEY" '{"request":"answer","userToken":"u1","trackId":"t1","input":{"question":"hi"}}')"
  check "an input that does not fit the request's format is refused" "input.question is required.*invalid_input.* 400" "$(from myapp POST /tasks "$CCAAS_APP_KEY" '{"request":"answer","userToken":"u1","trackId":"t2","input":{"q":"hi"}}')"
  check "another container with the same key is refused by the domain" "domain_not_allowed.* 403" "$(from other GET /tasks "$CCAAS_APP_KEY")"
  host=$(curl -sS -m 20 --noproxy '*' -w ' %{http_code}' -H "Authorization: Bearer $CCAAS_APP_KEY" "http://127.0.0.1:$CCAAS_PORT/api/v1/tasks" 2>&1)
  check "the machine outside with the same key is refused by the domain" "domain_not_allowed.* 403" "$host"
  check "the owner tops up credit" '"balance":10.* 200' "$(from other POST /quotas "$CCAAS_TOKEN" '{"application":"myapp","userToken":"u1","credits":10}')"
  check "the owner cannot change a file application through the API" "defined_by_file.* 409" "$(from other DELETE /applications/myapp "$CCAAS_TOKEN")"

  echo; echo "The application's container is made anew (new address)"
  address() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(dc ps -q myapp)"; }
  before=$(address)
  dc rm -sf myapp other >/dev/null 2>&1
  dc up -d --no-build --no-deps myapp >/dev/null 2>&1
  dc up -d --no-build --no-deps other >/dev/null 2>&1
  after=$(address)
  check "it has another address now ($before, then $after)" "changed" "$([ -n "$after" ] && [ "$before" != "$after" ] && echo changed)"
  sleep 6
  check "its calls are let in again" '"application":"myapp".* 200' "$(from myapp GET /whoami "$CCAAS_APP_KEY")"

  echo; echo "CCaaS is made anew; credit is kept"
  dc up -d --wait --no-build --force-recreate --no-deps ccaas >/dev/null 2>&1
  check "the application is unchanged after the restart" "Application file myapp.json (myapp): unchanged" "$(dc logs ccaas 2>&1)"
  check "the credit is still there" '"balance":10' "$(from other GET '/quotas?application=myapp' "$CCAAS_TOKEN")"
  check "no key in the log" "^0$" "$(dc logs 2>&1 | grep -c -e "$CCAAS_APP_KEY" -e "$CCAAS_TOKEN" || true)"
fi

echo; echo "$passed passed, $failed failed"
[ "$failed" = 0 ]
