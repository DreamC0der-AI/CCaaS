#!/bin/sh
# Puts the updater on this server, or a newer one in its place. Run as root in the folder
# deploy/updater. It writes no settings: /etc/ccaas-updater must be ready (README.md).
set -eu
cd "$(dirname "$0")"
[ -f /etc/ccaas-updater/config.json ] || { echo "Write /etc/ccaas-updater/config.json first (README.md)." >&2; exit 1; }
chmod 700 /etc/ccaas-updater
install -m 755 ccaas-updater /usr/local/bin/ccaas-updater
install -m 644 ccaas-updater.service ccaas-updater.timer /etc/systemd/system/
systemctl daemon-reload
echo "Installed. One round by hand:  ccaas-updater tick"
echo "Then switch the timer on:      systemctl enable --now ccaas-updater.timer"
