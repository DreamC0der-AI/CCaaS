#!/usr/bin/env bash
# Releases CCaaS: signs the tag v<version of package.json> on main and pushes it. GitHub then
# tests and publishes the image; a server with the updater (deploy/updater) takes it by itself.
#
#   scripts/release.sh           sign, push, and wait until the server runs it
#   scripts/release.sh --no-wait
#
# The signing key is ~/.config/ccaas/release_key (CCAAS_RELEASE_KEY names another). The
# server's address is the one of ./ccaas remote; without one it does not wait.
set -euo pipefail
cd "$(dirname "$0")/.."
key="${CCAAS_RELEASE_KEY:-$HOME/.config/ccaas/release_key}"
fail() { echo "$1" >&2; exit 1; }

[ -f "$key" ] || fail "No signing key at $key (deploy/updater/README.md, The signing key)."
[ -z "$(git status --porcelain)" ] || fail "There are changes that are not committed."
git fetch -q --tags origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || fail "Release from the newest main: git checkout main && git pull"
version=$(node -p "require('./package.json').version")
grep -q "const VERSION = \"$version\"" server/src/main.ts || fail "VERSION in server/src/main.ts is not $version."
grep -q "^\*\*$version\*\*" docs/API.md || fail "docs/API.md, Changes, says nothing of $version."
tag="v$version"
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && fail "$tag exists already: raise the version first."

git -c gpg.format=ssh -c user.signingkey="$key" tag -s -m "CCaaS $version" "$tag"
git push -q origin "refs/tags/$tag"
echo "$tag is pushed."
[ "${1:-}" = --no-wait ] && exit 0
url=$(cat "${XDG_CONFIG_HOME:-$HOME/.config}/ccaas/remote" 2>/dev/null) || { echo "No server to wait for (./ccaas remote login)."; exit 0; }
echo "Waiting for the server (the tests and the image take a while; Ctrl-C only stops the waiting)."
last=""
for _ in $(seq 240); do
  now=$(curl -fsS -m 10 "$url/updates.json" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).apps.ccaas??{};console.log([a.state,a.running,a.release,a.step].map(v=>v??"-").join(" "))})' 2>/dev/null) || now=""
  [ -z "$now" ] || [ "$now" = "$last" ] || { echo "  $now"; last="$now"; }
  read -r state running release _ <<< "$now"
  [ "$state" = ok ] && [ "$running" = "$version" ] && { echo "The server runs $version."; exit 0; }
  case "$state" in went_back|refused|needs_person) [ "$release" = "$version" ] && fail "The server did not take $version ($now). On it: journalctl -u ccaas-updater" ;; esac
  sleep 15
done
fail "The server does not run $version yet: look at $url/updates.json"
