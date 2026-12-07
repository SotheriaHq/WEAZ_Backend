#!/usr/bin/env bash
set -euo pipefail

ARCHIVE_DIR="${ARCHIVE_DIR:-$HOME/log-archive}"
JOURNAL_MAX="${JOURNAL_MAX:-200M}"

echo "==> [1/4] PM2 log rotation via system logrotate"
if pm2 ls -m 2>/dev/null | grep -q 'pm2-logrotate'; then
  echo "    removing the pm2-logrotate module (64MB resident, redundant)"
  pm2 uninstall pm2-logrotate || true
fi

sudo tee /etc/logrotate.d/pm2-weaz >/dev/null <<'CONF'
/home/ec2-user/.pm2/logs/*.log {
    size 10M
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
    su ec2-user ec2-user
}
CONF
sudo logrotate --debug /etc/logrotate.d/pm2-weaz >/dev/null
echo "    configured: 10M per file, 14 retained, compressed, no extra process"

echo "==> [2/4] Archiving oversized existing logs (not deleting)"
mkdir -p "$ARCHIVE_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
for log in "$HOME"/.pm2/logs/*.log; do
  [ -f "$log" ] || continue
  size="$(stat -c %s "$log")"
  if [ "$size" -gt 10485760 ]; then
    name="$(basename "$log")"
    echo "    archiving $name ($((size / 1048576))MB)"
    gzip -c "$log" > "$ARCHIVE_DIR/${name%.log}-${stamp}.log.gz"
    : > "$log"
  fi
done
echo "    archives in $ARCHIVE_DIR"

echo "==> [3/4] Capping journald at $JOURNAL_MAX"
sudo mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=%s\n' "$JOURNAL_MAX" |
  sudo tee /etc/systemd/journald.conf.d/00-weaz-size.conf >/dev/null
sudo systemctl restart systemd-journald
sudo journalctl --vacuum-size="$JOURNAL_MAX"

echo "==> [4/4] PM2 resurrect on reboot"
pm2 startup systemd -u "$USER" --hp "$HOME" | tail -1 | grep '^sudo' | bash || true
pm2 save

echo
echo "==> Done. Current footprint:"
du -sh "$HOME/.pm2/logs" "$ARCHIVE_DIR" 2>/dev/null || true
sudo du -sh /var/log/journal 2>/dev/null || true
df -h / | tail -1
