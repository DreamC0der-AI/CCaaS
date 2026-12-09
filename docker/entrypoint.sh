#!/bin/sh
# Starts the CCaaS server as the user "ccaas" and lets it run Claude Code as the user
# "node". The two are kept apart so that a turn cannot read or change the server's
# data (/data: tokens, session logs). Claude's user keeps /home/node and /workspace.
#
# The container starts as root with a handful of capabilities (see compose.yaml) and no
# others. This script uses them once, to hand /data to the server's user, and then
# starts the server with only what it needs to switch to Claude's user and to stop a
# turn: setuid, setgid, kill. Claude Code itself gets none.
set -eu

if [ "$(id -u)" != 0 ]; then
  echo "CCaaS: the container was started as uid $(id -u), not as root, so Claude Code cannot be given" >&2
  echo "CCaaS: a user of its own: a turn can read the server's data. Use this version's compose.yaml." >&2
  exec "$@"
fi

# Data written before the two users were apart belongs to "node": hand it over once.
if [ "$(stat -c %U /data)" != ccaas ]; then
  echo "CCaaS: handing /data to the server's user (one time)"
  find /data -mindepth 1 -exec chown -h ccaas:ccaas {} +
  chown ccaas:ccaas /data
fi
# A folder mounted from the host can arrive owned by root.
for dir in /home/node /workspace; do
  if [ "$(stat -c %u "$dir")" = 0 ]; then chown node:node "$dir"; fi
done

export CCAAS_CLAUDE_USER=node
caps=+setuid,+setgid,+kill
exec setpriv --reuid ccaas --regid ccaas --clear-groups \
  --inh-caps "$caps" --ambient-caps "$caps" --bounding-set "-all,$caps" -- "$@"
