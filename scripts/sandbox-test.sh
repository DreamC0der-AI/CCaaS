#!/usr/bin/env bash
# Runs scripts/sandbox-test.mjs in containers made from a real image: an end user's own
# space, the settings CCaaS writes, and the sandbox around each run (files, processes,
# network rules). Claude Code is replaced by scripts/fake-claude.mjs, so it needs no
# Claude login and sends nothing to Claude. The machine needs the AppArmor profile
# (./ccaas sandbox-setup). Set SANDBOX_TEST_PROXY when the machine reaches the internet
# only through a proxy (on the Mac: http://192.168.5.2:7897).
#
#   scripts/sandbox-test.sh [image]        default image: ccaas:latest
#
# It runs under a compose project of its own (ccaas-sandboxtest, port 8795) and removes
# it, with its volumes, afterwards.
set -uo pipefail
cd "$(dirname "$0")/.."

export CCAAS_IMAGE="${1:-ccaas:latest}"
export CCAAS_PORT="${CCAAS_TEST_PORT:-8795}"
export CCAAS_TOKEN="sandboxtest-owner-$(openssl rand -hex 24)"
dc="docker compose -p ccaas-sandboxtest -f compose.yaml -f scripts/sandbox-test.compose.yaml"
cleanup() { $dc down -v --remove-orphans >/dev/null 2>&1; }
trap cleanup EXIT
cleanup
$dc up -d --no-build --wait neighbour || exit 1
$dc up -d --no-build ccaas || exit 1
for _ in $(seq 60); do curl -sf --noproxy '*' "http://127.0.0.1:$CCAAS_PORT/api/v1/health" >/dev/null && break; sleep 1; done
node scripts/sandbox-test.mjs "http://127.0.0.1:$CCAAS_PORT" "$CCAAS_TOKEN" --dc="$dc" ${SANDBOX_TEST_PROXY:+--proxy}
status=$?
echo; echo "The server's log file (last lines):"
docker exec -u ccaas "$($dc ps -q ccaas)" tail -n 15 /data/logs/server.log 2>/dev/null
exit $status
