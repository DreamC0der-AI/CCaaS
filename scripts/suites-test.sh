#!/usr/bin/env bash
# Runs the API, quota, top-up, registry, privacy, by-task and chat demo suites, which need no Claude, against
# a CCaaS server of their own: built from dist/ (npm run build), on port 8799, with
# folders of its own that are removed afterwards, and scripts/fake-claude.mjs as the
# claude command. For CI and for a quick check on this machine. The gateway suite needs
# a container: scripts/gateway-suite.sh <image>.
#
#   scripts/suites-test.sh
set -uo pipefail
cd "$(dirname "$0")/.."

port="${CCAAS_TEST_PORT:-8799}"
dir="$(mktemp -d)"
token="suites-owner-$(openssl rand -hex 24)"
mkdir -p "$dir/data" "$dir/workspace" "$dir/home/.claude"
PORT="$port" CCAAS_GATEWAY_PORT=$((port + 1)) CCAAS_DATA_DIR="$dir/data" CCAAS_WORKSPACE_DIR="$dir/workspace" \
  CCAAS_SPACES_DIR="$dir/spaces" CCAAS_OWNER_HOME="$dir/home" CLAUDE_CONFIG_DIR="$dir/home/.claude" \
  CCAAS_BACKUP_DIR="$dir/backups" CCAAS_BACKUP_KEEP=0 CCAAS_IDLE_DAYS=0 CCAAS_TEST_MODE=1 \
  CLAUDE_BIN="$PWD/scripts/fake-claude.mjs" CCAAS_TOKEN="$token" HOST=127.0.0.1 \
  node dist/server.js > "$dir/server.out" 2>&1 &
server=$!
cleanup() { kill "$server" 2>/dev/null; wait "$server" 2>/dev/null; rm -rf "$dir"; }
trap cleanup EXIT
for _ in $(seq 30); do curl -sf --noproxy '*' "http://127.0.0.1:$port/api/v1/health" >/dev/null && break; sleep 0.5; done

status=0
for suite in admin api quota topup registry privacy bytask chatdemo; do
  echo; echo "== $suite"
  node "scripts/$suite-test.mjs" "http://127.0.0.1:$port" "$token" | tail -n 25 || status=1
done
exit $status
