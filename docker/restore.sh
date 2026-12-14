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
# restore can be undone by restoring that one. The server's log stays as it is.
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
tar -czf "$before.tmp" --exclude=./logs -C /data .
chmod 600 "$before.tmp"
mv "$before.tmp" "$before"

echo "Restoring $name"
find /data -mindepth 1 -maxdepth 1 ! -name logs -exec rm -rf {} +
tar -xzf "$file" -C /data
echo "Done. Start the server again; to undo, restore $(basename "$before")."
