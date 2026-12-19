#!/usr/bin/env bash
# One-step setup for the Eufy clip downloader. Works on macOS (Mac mini) and Linux (Raspberry Pi).
#
#  1. Copies the app to ~/EufyClipDownloader (a folder macOS lets background jobs read).
#  2. Downloads its own copy of Node.js 24 if this computer doesn't have one (nothing system-wide changes).
#  3. Installs the app's libraries, including its own copy of ffmpeg.
#  4. Asks for the Eufy account, signs in and lets you pick the camera.
#  5. Schedules a download every hour (launchd on macOS, cron on Linux).
#
# Safe to run again: it updates the app and keeps your settings.

set -euo pipefail

INSTALL_DIR="${EUFY_INSTALL_DIR:-$HOME/EufyClipDownloader}"
NODE_MAJOR=24
NODE_MIN="24.5.0"
LABEL="org.radhamadhavdham.eufy-clips"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[31mSetup stopped: %s\033[0m\n' "$*"; exit 1; }

# ---- 1. copy the app into place ----
say "Step 1 of 5: Putting the app in $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
if [ "$SRC_DIR" != "$INSTALL_DIR" ]; then
  for f in download-clips.mjs package.json package-lock.json setup.sh run.sh uninstall.sh README.md; do
    [ -f "$SRC_DIR/$f" ] && cp "$SRC_DIR/$f" "$INSTALL_DIR/"
  done
fi
[ -d "$SRC_DIR/google-sheet" ] && [ "$SRC_DIR" != "$INSTALL_DIR" ] && cp -R "$SRC_DIR/google-sheet" "$INSTALL_DIR/"
chmod +x "$INSTALL_DIR"/*.sh
cd "$INSTALL_DIR"

# ---- 2. Node.js ----
say "Step 2 of 5: Checking for Node.js $NODE_MAJOR"
version_ok() { # $1 = version like v24.6.0
  local v="${1#v}"
  [ "$(printf '%s\n%s\n' "$NODE_MIN" "$v" | sort -V | head -1)" = "$NODE_MIN" ]
}
NODE_BIN=""
if [ -x "$INSTALL_DIR/runtime/node/bin/node" ]; then
  NODE_BIN="$INSTALL_DIR/runtime/node/bin/node"
elif command -v node >/dev/null 2>&1 && version_ok "$(node --version)"; then
  NODE_BIN="$(command -v node)"
fi

if [ -z "$NODE_BIN" ]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) PLATFORM="darwin-arm64"; EXT="tar.gz" ;;
    Darwin-x86_64) PLATFORM="darwin-x64"; EXT="tar.gz" ;;
    Linux-aarch64 | Linux-arm64) PLATFORM="linux-arm64"; EXT="tar.xz" ;;
    Linux-x86_64) PLATFORM="linux-x64"; EXT="tar.xz" ;;
    *) fail "This computer type ($(uname -s) $(uname -m)) isn't supported. A 64-bit Mac or Raspberry Pi OS is needed." ;;
  esac
  BASE="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  echo "Downloading Node.js for $PLATFORM (this computer only, about 50 MB)..."
  TMP="$(mktemp -d)"
  curl -fsSL "$BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt" || fail "Couldn't reach nodejs.org. Check the internet connection."
  FILE="$(grep -E "node-v[0-9.]+-${PLATFORM}\.${EXT}\$" "$TMP/SHASUMS256.txt" | awk '{print $2}' | head -1)"
  [ -n "$FILE" ] || fail "Couldn't find a Node.js download for $PLATFORM."
  curl -fSL --progress-bar "$BASE/$FILE" -o "$TMP/$FILE" || fail "The Node.js download failed."
  EXPECTED="$(grep " $FILE\$" "$TMP/SHASUMS256.txt" | awk '{print $1}')"
  if command -v shasum >/dev/null 2>&1; then ACTUAL="$(shasum -a 256 "$TMP/$FILE" | awk '{print $1}')"
  else ACTUAL="$(sha256sum "$TMP/$FILE" | awk '{print $1}')"; fi
  [ "$EXPECTED" = "$ACTUAL" ] || fail "The Node.js download was damaged (checksum mismatch). Please run setup again."
  rm -rf "$INSTALL_DIR/runtime/node"
  mkdir -p "$INSTALL_DIR/runtime/node"
  tar -xf "$TMP/$FILE" -C "$INSTALL_DIR/runtime/node" --strip-components 1
  rm -rf "$TMP"
  NODE_BIN="$INSTALL_DIR/runtime/node/bin/node"
fi
echo "Using Node.js $("$NODE_BIN" --version) at $NODE_BIN"
export PATH="$(dirname "$NODE_BIN"):$PATH"

# ---- 3. libraries ----
say "Step 3 of 5: Installing the app's libraries (includes ffmpeg)"
if [ -f package-lock.json ]; then
  npm ci --omit=dev --no-audit --no-fund --loglevel=error || fail "Installing libraries failed. Check the internet connection and try again."
else
  npm install --omit=dev --no-audit --no-fund --loglevel=error || fail "Installing libraries failed. Check the internet connection and try again."
fi

# Remember which Node to use, for the scheduled runs.
printf '%s\n' "$NODE_BIN" > "$INSTALL_DIR/.node-path"

# ---- 4. sign in and choose the camera ----
say "Step 4 of 5: Signing in to Eufy"
echo "Use the separate Eufy account that was shared from the temple's main account."
"$NODE_BIN" download-clips.mjs --setup </dev/tty || fail "Sign-in or camera selection didn't finish. Run setup again to retry."

# ---- 5. schedule ----
say "Step 5 of 5: Scheduling a download every hour"
mkdir -p "$INSTALL_DIR/data/logs"
if [ "$(uname -s)" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$INSTALL_DIR/run.sh</string></array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$INSTALL_DIR/data/logs/scheduler.log</string>
  <key>StandardErrorPath</key><string>$INSTALL_DIR/data/logs/scheduler.log</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST" || launchctl load -w "$PLIST"
  echo "Scheduled with launchd. The first download starts now in the background."
else
  CRON_LINE="0 * * * * /bin/bash $INSTALL_DIR/run.sh >> $INSTALL_DIR/data/logs/scheduler.log 2>&1"
  ( crontab -l 2>/dev/null | grep -v "$INSTALL_DIR/run.sh" || true; echo "$CRON_LINE" ) | crontab -
  echo "Scheduled with cron (at the start of every hour)."
  ( /bin/bash "$INSTALL_DIR/run.sh" >> "$INSTALL_DIR/data/logs/scheduler.log" 2>&1 & )
  echo "The first download has started in the background."
fi

OUT="$("$NODE_BIN" -e 'const c=require(process.argv[1]);let d=c.outputDir||"~/Camera Clips";if(d.startsWith("~"))d=require("os").homedir()+d.slice(1);console.log(d)' "$INSTALL_DIR/data/config.json")"
say "All set!"
echo "New clips will appear in: $OUT"
echo "Progress is written to: $INSTALL_DIR/data/logs/"
if [ "$(uname -s)" = "Darwin" ]; then
  echo
  echo "Important: keep this Mac awake. In System Settings > Energy (or Energy Saver),"
  echo "turn on \"Prevent automatic sleeping when the display is off\"."
  mkdir -p "$OUT" && open "$OUT" || true
fi
