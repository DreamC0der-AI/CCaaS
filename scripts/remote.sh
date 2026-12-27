#!/usr/bin/env bash
# ./ccaas remote: looks after a CCaaS on another machine, over HTTPS, with an admin token
# (docs/API.md, Admin tokens). The address is kept in ~/.config/ccaas/remote; the token in
# the macOS keychain, or elsewhere in ~/.config/ccaas/remote-token, which only you can read.
set -euo pipefail

folder="${CCAAS_REMOTE_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/ccaas}"
service="ccaas-remote"
keychain() { [ "$(uname)" = Darwin ] && [ -z "${CCAAS_REMOTE_CONFIG:-}" ]; }

usage() {
  cat <<'TEXT'
Usage: ./ccaas remote <command>

  login <https address>    keep the address and the admin token (asked for, or read from stdin)
  logout                   forget them on this machine
  status                   version, Claude login, sandbox, what is running
  apps                     the applications: requests, models, daily cap, spent today
  costs [application]      cost for each request
  refusals [application]   calls that were refused, by reason
  prices                   the price table
  daily-cap <application> <dollars>   the most its runs may cost in a day
  backup                   make a backup now
  backups                  list the backups
  log                      what was done with admin tokens

Changing an application, its prices or a program is a release, not a remote command (README).
TEXT
}

token() {
  if keychain; then security find-generic-password -s "$service" -a "$1" -w 2>/dev/null
  else cat "$folder/remote-token" 2>/dev/null; fi
}

call() { # METHOD PATH [JSON]
  local url secret out code
  url=$(cat "$folder/remote" 2>/dev/null) || { echo "No server yet: ./ccaas remote login https://ccaas.example.com" >&2; exit 1; }
  secret=$(token "$url") || { echo "No token for $url: ./ccaas remote login $url" >&2; exit 1; }
  # The token goes in through a file descriptor, so it is in no command line.
  out=$(curl -sS --max-time 60 -w '\n%{http_code}' -X "$1" -H @<(printf 'Authorization: Bearer %s\n' "$secret") \
    ${3:+-H "Content-Type: application/json" --data-binary "$3"} "$url/api/v1$2") || exit 1
  code=${out##*$'\n'}; out=${out%$'\n'*}
  if command -v python3 >/dev/null 2>&1; then printf '%s' "$out" | python3 -m json.tool --no-ensure-ascii 2>/dev/null || printf '%s\n' "$out"
  else printf '%s\n' "$out"; fi
  case "$code" in 2*) ;; *) echo "The server answered $code." >&2; exit 1 ;; esac
}

app() { printf '%s' "$1" | grep -Eq '^[a-z0-9][a-z0-9._-]{0,39}$' || { echo "That is not an application's name: $1" >&2; exit 1; }; }

case "${1:-help}" in
  login)
    url="${2:-}"; url="${url%/}"
    printf '%s' "$url" | grep -Eq '^(https://[A-Za-z0-9.-]+(:[0-9]+)?|http://(localhost|127\.0\.0\.1)(:[0-9]+)?)$' || { echo "Usage: ./ccaas remote login https://ccaas.example.com" >&2; exit 1; }
    if [ -t 0 ]; then printf 'Admin token: ' >&2; read -rs secret; echo >&2; else read -r secret; fi
    printf '%s' "$secret" | grep -Eq '^ccaas_admin_[A-Za-z0-9_-]{20,}$' || { echo "That is not an admin token (ccaas_admin_...). Nothing was kept." >&2; exit 1; }
    mkdir -p "$folder"; chmod 700 "$folder"
    if keychain; then printf 'add-generic-password -U -s %s -a "%s" -w "%s"\n' "$service" "$url" "$secret" | security -i
    else (umask 077; printf '%s\n' "$secret" > "$folder/remote-token"); fi
    printf '%s\n' "$url" > "$folder/remote"
    call GET /whoami ;;
  logout)
    if keychain; then security delete-generic-password -s "$service" -a "$(cat "$folder/remote" 2>/dev/null)" >/dev/null 2>&1 || true; fi
    rm -f "$folder/remote" "$folder/remote-token"
    echo "Forgotten here. End the token on the server too: ./ccaas revoke-admin-token <id>" ;;
  status) call GET /status ;;
  apps) call GET /applications ;;
  prices) call GET /prices ;;
  costs) [ -z "${2:-}" ] || app "$2"; call GET "/runs/summary${2:+?application=$2}" ;;
  refusals) [ -z "${2:-}" ] || app "$2"; call GET "/refusals${2:+?application=$2}" ;;
  daily-cap)
    app "${2:-}"
    printf '%s' "${3:-}" | grep -Eq '^[0-9]{1,7}(\.[0-9]{1,4})?$' || { echo "Usage: ./ccaas remote daily-cap <application> <dollars>" >&2; exit 1; }
    call PUT "/applications/$2/daily-cap" "{\"dailyUsd\":$3}" ;;
  backup) call POST /backups "{}" ;;
  backups) call GET /backups ;;
  log) call GET /admin-log ;;
  help|-h|--help) usage ;;
  *) usage >&2; exit 1 ;;
esac
