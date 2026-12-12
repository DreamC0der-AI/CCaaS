#!/bin/sh
# Runs a `claude` command where the Claude Code login is kept: ./ccaas login, logout and
# status use it. By default that is the user "claude-login" in /spaces/login, out of
# reach of every turn. With CCAAS_OWNER_LOGIN=direct it is the owner's own home.
# Started as root by `docker exec`; it drops to that user with no capabilities.
set -eu
if [ "${CCAAS_OWNER_LOGIN:-shielded}" = direct ]; then user=node home=/home/node; else user=claude-login home=/spaces/login; fi
# The folder is entered after the switch: root here has no right to enter other users' folders.
exec setpriv --reuid "$user" --regid "$user" --clear-groups --inh-caps=-all --bounding-set=-all \
  env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN HOME="$home" USER="$user" LOGNAME="$user" \
  sh -c 'cd "$HOME" && exec claude "$@"' sh "$@"
