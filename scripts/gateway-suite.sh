#!/usr/bin/env bash
# Runs scripts/gateway-test.mjs in a throwaway container made from an image, never in
# the real one. The container and its volumes are removed afterwards.
#
#   scripts/gateway-suite.sh [image]     (default ccaas:latest)
set -uo pipefail
cd "$(dirname "$0")/.."
image="${1:-ccaas:latest}"
name="ccaas-gatewaytest-$$"
docker run -d --name "$name" "$image" >/dev/null || exit 1
trap 'docker rm -f -v "$name" >/dev/null 2>&1' EXIT
for _ in $(seq 60); do
  docker exec "$name" curl -sf --noproxy '*' http://127.0.0.1:8787/api/v1/health >/dev/null 2>&1 && break
  sleep 1
done
CCAAS_CONTAINER="$name" node scripts/gateway-test.mjs
