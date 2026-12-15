#!/usr/bin/env bash
# Runs scripts/fixes-test.mjs in a container made from a real image: what is charged when
# a run reaches a limit, track-ids that belong to one end user, a new key that keeps the
# tasks, task summaries, test mode, the proxy warning, a stop that lets runs finish, and
# backups with a restore. Claude Code is replaced by scripts/fake-claude.mjs, so it needs
# no Claude login and sends nothing to Claude.
#
#   scripts/fixes-test.sh [image]        default image: ccaas:latest
#
# It runs under a compose project of its own (ccaas-fixestest, port 8798) and removes it,
# with its volumes, afterwards.
set -uo pipefail
cd "$(dirname "$0")/.."

export CCAAS_IMAGE="${1:-ccaas:latest}"
export CCAAS_PORT="${CCAAS_TEST_PORT:-8798}"
export CCAAS_TOKEN="fixestest-owner-$(openssl rand -hex 24)"
dc="docker compose -p ccaas-fixestest -f compose.yaml -f scripts/fixes-test.compose.yaml"
cleanup() { $dc down -v --remove-orphans >/dev/null 2>&1; }
trap cleanup EXIT
cleanup
$dc up -d --no-build ccaas || exit 1
for _ in $(seq 60); do curl -sf --noproxy '*' "http://127.0.0.1:$CCAAS_PORT/api/v1/health" >/dev/null && break; sleep 1; done
node scripts/fixes-test.mjs "http://127.0.0.1:$CCAAS_PORT" "$CCAAS_TOKEN" --dc="$dc"
status=$?
echo; echo "The server's log file (last lines):"
docker exec -u ccaas "$($dc ps -q ccaas)" tail -n 15 /data/logs/server.log 2>/dev/null
exit $status
