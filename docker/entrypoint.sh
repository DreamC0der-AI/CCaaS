#!/bin/sh
# Starts the CCaaS server as the user "ccaas" and lets it run Claude Code as other users:
# "node" for the owner's sessions, and a user of its own for each client token. They are
# kept apart so that a turn cannot read or change the server's data (/data: tokens,
# session logs), the Claude Code login (/spaces/login, the user "claude-login"), or what
# belongs to another client (/spaces/c<id>).
#
# The container starts as root with a handful of capabilities (see compose.yaml) and no
# others. This script uses them once, to set the folders up, and then starts the server
# with only what it needs to switch to those users and to stop a turn: setuid, setgid,
# kill. Claude Code itself gets none.
set -eu

if [ "$(id -u)" != 0 ]; then
  echo "CCaaS: the container was started as uid $(id -u), not as root, so Claude Code cannot be given" >&2
  echo "CCaaS: users of its own: a turn can read the server's data. Use this version's compose.yaml." >&2
  exec "$@"
fi

# Data written before the users were apart belongs to "node": hand it over once.
if [ "$(stat -c %U /data)" != ccaas ]; then
  echo "CCaaS: handing /data to the server's user (one time)"
  find /data -mindepth 1 -exec chown -h ccaas:ccaas {} +
  chown ccaas:ccaas /data
fi
# Backups of /data (made by the server): the server's user only.
if [ -d /backups ] && [ "$(stat -c %U /backups)" != ccaas ]; then
  chown ccaas:ccaas /backups
  chmod 700 /backups
fi
# A folder mounted from the host can arrive owned by root.
for dir in /home/node /workspace; do
  if [ "$(stat -c %u "$dir")" = 0 ]; then chown node:node "$dir"; fi
done
# The owner's home and workspace are closed to the clients' users.
setpriv --reuid node --regid node --clear-groups chmod 700 /home/node /workspace 2>/dev/null || true

# /spaces: the server's group makes one folder per client in it; everyone else may only
# pass through. /spaces/login keeps the Claude Code login.
if [ "$(stat -c %u /spaces)" = 0 ]; then
  if ! mkdir -p /spaces/login 2>/dev/null; then
    echo "CCaaS: /spaces is not writable. This version keeps the Claude Code login and each client's" >&2
    echo "CCaaS: files there: start it with this version's compose.yaml, which mounts a volume on it." >&2
    exit 1
  fi
  chmod 771 /spaces
  chown ccaas:ccaas /spaces
fi
if [ "$(stat -c %u /spaces/login 2>/dev/null || echo 0)" = 0 ]; then
  setpriv --reuid ccaas --regid ccaas --clear-groups mkdir -p /spaces/login
  chown claude-login:claude-login /spaces/login
fi
setpriv --reuid claude-login --regid claude-login --clear-groups chmod 700 /spaces/login

export CCAAS_CLAUDE_USER=node
export CCAAS_LOGIN_USER=claude-login
caps=+setuid,+setgid,+kill
exec setpriv --reuid ccaas --regid ccaas --clear-groups \
  --inh-caps "$caps" --ambient-caps "$caps" --bounding-set "-all,$caps" -- "$@"
