#!/bin/sh
# Puts a backup of /data (made by the server into /backups) back in place. It runs as the
# server's user in a container of its own while the server is stopped:
#
#   ./ccaas restore <name>                      (does all of this)
#   docker compose stop ccaas
#   docker compose run --rm --no-deps -u ccaas --entrypoint /opt/ccaas/restore.sh ccaas <name>
#   docker compose start ccaas
#
# What /data holds now is first kept as a backup of its own (ccaas-manual-<time>), so a
# restore can be undone by restoring that one. Like every backup it leaves out the tasks of
# applications: what their users sent and got back. The server's log stays as it is.
set -eu
# The image's working folder (/workspace) is closed to the server's user.
cd /data
name="${1:-}"
case "$name" in
  ccaas-auto-*.tar.gz|ccaas-manual-*.tar.gz) ;;
  *) echo "usage: restore.sh <backup name>   (one of these:)" >&2; ls -1 /backups >&2 2>/dev/null || true; exit 2 ;;
esac
file="/backups/$name"
if [ ! -f "$file" ]; then echo "there is no backup $name in /backups. There are:" >&2; ls -1 /backups >&2; exit 1; fi
if ! gzip -t "$file" 2>/dev/null; then echo "the backup $name is damaged (gzip -t fails); nothing was changed" >&2; exit 1; fi
if ! tar -tzf "$file" ./ccaas.db >/dev/null 2>&1; then echo "the backup $name holds no ccaas.db; nothing was changed" >&2; exit 1; fi

stamp=$(date -u +%Y-%m-%dT%H-%M-%SZ)
before="/backups/ccaas-manual-$stamp.tar.gz"
echo "Keeping what /data holds now as $(basename "$before")"
skip=$(mktemp)
for dir in /data/sessions/*/; do
  [ -d "$dir" ] || continue
  # An application's task has "application" or "trackId" in its record; without a readable record it is left out too.
  if [ ! -r "$dir/meta.json" ] || grep -Eq '"(application|trackId)"[[:space:]]*:' "$dir/meta.json"; then echo "./sessions/$(basename "$dir")" >> "$skip"; fi
done
tar -czf "$before.tmp" --exclude=./logs --exclude=./.restoring --exclude-from="$skip" -C /data .
rm -f "$skip"
chmod 600 "$before.tmp"
mv "$before.tmp" "$before"

echo "Restoring $name"
# The mark goes first, so that a restore cut short leaves it too: at its next start the server
# empties the folders of end users before it takes requests (cleanup.ts). While .restoring is
# there /data is not whole, and the server does not start. A failure from here on is exit code 3.
touch /data/.restoring /data/.restored
trap 'exit 3' EXIT
find /data -mindepth 1 -maxdepth 1 ! -name logs ! -name .restored ! -name .restoring -exec rm -rf {} +
tar -xzf "$file" -C /data
touch /data/.restored
rm -f /data/.restoring
trap - EXIT
echo "Done. Start the server again; to undo, restore $(basename "$before")."
