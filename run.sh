#!/usr/bin/env bash
# Runs one download pass. The hourly schedule calls this; you can also run it by hand.
set -uo pipefail
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"
NODE_BIN="$(cat "$APP_DIR/.node-path" 2>/dev/null || command -v node)"
mkdir -p "$APP_DIR/data/logs"
LOG="$APP_DIR/data/logs/$(date +%Y-%m-%d).log"
"$NODE_BIN" "$APP_DIR/download-clips.mjs" "$@" </dev/null 2>&1 | tee -a "$LOG"
STATUS=${PIPESTATUS[0]}
# Keep 30 days of logs.
find "$APP_DIR/data/logs" -name '20*.log' -mtime +30 -delete 2>/dev/null || true
exit "$STATUS"
