#!/bin/sh
# Runs a command as the owner's Claude user ("node"): ./ccaas claude and ./ccaas shell
# use it. `docker exec` hands the container's whole environment to what it starts, and
# that holds the server's settings and, when set in .env, the Claude credential. This
# script takes them out first, so that an interactive Claude Code has no more than a
# turn has. For `claude` it asks the server for a gateway key (good for 12 hours), unless
# the owner's Claude Code holds its own login (CCAAS_OWNER_LOGIN=direct).
# Started as root by `docker exec`; it drops to "node" with no capabilities.
set -eu
drop="--clear-groups --inh-caps=-all --bounding-set=-all"

gateway=""
if [ "${1:-}" = claude ]; then
  # Asked as the server's user, which alone can read the owner's token. The token goes to
  # curl on its input (printf is part of the shell), never on a command line.
  gateway=$(setpriv --reuid ccaas --regid ccaas $drop sh -c \
    'printf "Authorization: Bearer %s\n" "${CCAAS_TOKEN:-$(cat /data/token)}" | curl -sS --noproxy "*" -X POST -H @- -H "Content-Type: application/json" -d "{}" "http://127.0.0.1:${PORT:-8787}/api/v1/gateway/keys"' \
    | jq -r '(.env // {}) | to_entries[] | "\(.key)=\(.value)"' 2>/dev/null || true)
fi

for name in $(env | sed -n 's/^\(CCAAS_[A-Za-z0-9_]*\)=.*/\1/p') ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_BASE_URL; do
  unset "$name"
done
# The key travels in the environment, not on a command line, which other users could read.
old_ifs=$IFS; IFS='
'
for line in $gateway; do export "$line"; done
IFS=$old_ifs
export HOME=/home/node USER=node LOGNAME=node
# The folder is entered after the switch: root here has no right to enter other users' folders.
exec setpriv --reuid node --regid node $drop sh -c 'cd /workspace && exec "$@"' sh "$@"
