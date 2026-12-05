#!/bin/sh
# Installs the personal-WhatsApp sync on this Mac:
#   - copies the three scripts to ~/.config/gplink-wa-sync/ (so it keeps
#     working when this checkout moves),
#   - registers a launchd job that runs it at login and every 4 hours
#     (launchd runs a missed turn when the Mac wakes).
# The upload token (~/.config/gplink-wa-sync/token, the same value as the
# server's PIPELINE_WA_SYNC_TOKEN) is NOT created here.
#   install.sh            install / update
#   install.sh uninstall  remove the job (keeps the folder)
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
CONF="$HOME/.config/gplink-wa-sync"
LABEL="au.com.mygplink.wa-sync"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

/bin/launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
if [ "$1" = "uninstall" ]; then rm -f "$PLIST"; echo "removed $LABEL"; exit 0; fi

mkdir -p "$CONF" "$HOME/Library/LaunchAgents"
chmod 700 "$CONF"
cp "$DIR/export-in-page.js" "$DIR/run.jxa.js" "$DIR/wa-sync.sh" "$CONF/"
chmod 700 "$CONF/wa-sync.sh"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>$CONF/wa-sync.sh</string></array>
  <key>StartInterval</key><integer>14400</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>/dev/null</string>
</dict>
</plist>
EOF
/bin/launchctl bootstrap "$DOMAIN" "$PLIST"
echo "installed $LABEL (every 4 hours); log: $CONF/sync.log"
