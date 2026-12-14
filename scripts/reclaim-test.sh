#!/usr/bin/env bash
# Runs scripts/reclaim-test.mjs in a container made from a real image: the processes
# a run starts are those of the space's own user, and are looked at inside the container.
# Claude Code is replaced by scripts/fake-claude.mjs, so it needs no Claude login and sends
# nothing to Claude. It also checks the idle cleanup and a restart.
#
#   scripts/reclaim-test.sh [image]        default image: ccaas:latest
#
# It runs under a compose project of its own (ccaas-reclaimtest, port 8797) and removes it,
# with its volumes, afterwards.
set -uo pipefail
cd "$(dirname "$0")/.."

export CCAAS_IMAGE="${1:-ccaas:latest}"
export CCAAS_PORT="${CCAAS_TEST_PORT:-8797}"
export CCAAS_TOKEN="reclaimtest-owner-$(openssl rand -hex 24)"
dc() { docker compose -p ccaas-reclaimtest -f compose.yaml -f scripts/reclaim-test.compose.yaml "$@"; }
cleanup() { dc down -v --remove-orphans >/dev/null 2>&1; }
trap cleanup EXIT
cleanup
dc up -d --no-build ccaas || exit 1
for _ in $(seq 60); do curl -sf "http://127.0.0.1:$CCAAS_PORT/api/v1/health" >/dev/null && break; sleep 1; done
container="$(dc ps -q ccaas)"
node scripts/reclaim-test.mjs "http://127.0.0.1:$CCAAS_PORT" "$CCAAS_TOKEN" --model=claude-fake \
  --container="$container" --restart="docker restart $container >/dev/null"
status=$?
echo; echo "The server's log file (last lines):"
docker exec -u ccaas "$container" tail -n 12 /data/logs/server.log
exit $status
