#!/usr/bin/env bash
# Real Claude Code runs in the sandbox, without touching the data of a running CCaaS.
#
#   scripts/sandbox-real-test.sh <image> [model]      default model: claude-haiku-5-5
#
# A throwaway container is made from <image> and shares the network of the running
# container ($CCAAS_CONTAINER, default ccaas-ccaas-1), so that its model calls can go
# through that container's gateway with a gateway key (POST /gateway/keys, good for 12
# hours, kept in memory only). The throwaway container has its own volumes and is removed
# with them afterwards; the running container keeps no data of the test.
set -uo pipefail
cd "$(dirname "$0")/.."

image="${1:?usage: scripts/sandbox-real-test.sh <image> [model]}"
model="${2:-claude-haiku-5-5}"
real="${CCAAS_CONTAINER:-ccaas-ccaas-1}"
name="ccaas-realtest-$$"
token="realtest-owner-$(openssl rand -hex 24)"
gwkey=$(docker exec -u ccaas "$real" sh -c 'curl -sS -X POST -H "Authorization: Bearer ${CCAAS_TOKEN:-$(cat /data/token)}" http://127.0.0.1:8787/api/v1/gateway/keys' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).env.ANTHROPIC_AUTH_TOKEN)}catch{process.exit(1)}})') \
  || { echo "could not get a gateway key from $real"; exit 1; }
cleanup() { docker rm -f -v "$name" >/dev/null 2>&1; }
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
docker exec -i -u ccaas "$name" node --input-type=module - http://127.0.0.1:8786 "$token" "$model" < scripts/sandbox-real-test.mjs
status=$?
echo; echo "The test server's log (last lines):"
docker exec -u ccaas "$name" tail -n 12 /data/logs/server.log 2>/dev/null
exit $status
