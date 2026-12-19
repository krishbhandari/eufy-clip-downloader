#!/usr/bin/env bash
# Stops the hourly downloads. Your saved clips are not touched.
set -uo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LABEL="org.radhamadhavdham.eufy-clips"
if [ "$(uname -s)" = "Darwin" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || launchctl unload "$HOME/Library/LaunchAgents/$LABEL.plist" >/dev/null 2>&1 || true
  rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
else
  ( crontab -l 2>/dev/null | grep -v "$APP_DIR/run.sh" ) | crontab - || true
fi
echo "The hourly download is stopped. Clips you already have were kept."
echo "To remove the app completely, delete the folder: $APP_DIR"
