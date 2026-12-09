#!/bin/sh
# Sends the doctor chats from WhatsApp Web (the owner's own number) to the
# Pipeline board. Run by launchd (see install.sh); safe to run by hand.
#   wa-sync.sh            read and upload
#   wa-sync.sh --dry-run  read only: prints counts, uploads nothing
# Reads nothing but the WhatsApp Web tab, opens no chat, sends no message.
DIR="$(cd "$(dirname "$0")" && pwd)"
CONF="${GPLINK_WA_SYNC_HOME:-$HOME/.config/gplink-wa-sync}"
URL="${GPLINK_WA_SYNC_URL:-https://www.mygplink.com.au/api/pipeline/whatsapp-sync}"
ORIGIN="$(printf '%s' "$URL" | sed -E 's#^(https?://[^/]+).*#\1#')"
OUT="$CONF/last-export.json"
LOG="$CONF/sync.log"
mkdir -p "$CONF" && chmod 700 "$CONF"
umask 077
say() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" | tee -a "$LOG"; }
# Keep the log small.
if [ -f "$LOG" ] && [ "$(wc -l < "$LOG")" -gt 400 ]; then tail -200 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; fi

# Which chats does the board already track? (ids only; a doctor saved in the
# phone as a bare number is otherwise left out.) Kept from the last good answer
# when the server cannot be reached.
KNOWN="$CONF/known.json"
if [ -s "$CONF/token" ]; then
  /usr/bin/curl -sS -m 30 -o "$KNOWN.tmp" -H "Authorization: Bearer $(cat "$CONF/token")" "$URL" 2>/dev/null
  if grep -q '"ids":\[' "$KNOWN.tmp" 2>/dev/null; then mv "$KNOWN.tmp" "$KNOWN"; else rm -f "$KNOWN.tmp"; fi
fi
[ -f "$KNOWN" ] || printf '{"ids":[]}' > "$KNOWN"

read_tab() { /usr/bin/osascript -l JavaScript "$DIR/run.jxa.js" "$DIR/export-in-page.js" "${1:-none}" "$KNOWN" > "$OUT" 2>"$CONF/last-error.txt"; }
detail_of() { sed -n 's/.*"detail":"\([^"]*\)".*/\1/p' "$OUT" 2>/dev/null | head -1 | cut -c1-240; }
err_of() { sed -n 's/^{"error":"\([a-z_]*\)".*/\1/p' "$OUT" | head -1; }

read_tab open
E="$(err_of)"
# A tab that was just opened, or is still loading, needs a little time.
TRIES=0
while [ "$E" = "opened_tab" ] || [ "$E" = "not_ready" ] || [ "$E" = "no_chats" ]; do
  TRIES=$((TRIES + 1))
  [ "$TRIES" -gt 6 ] && break
  /bin/sleep 20
  read_tab ""
  E="$(err_of)"
done
# A tab that has only just loaded is still filling in messages: read it once more.
if [ "$TRIES" -gt 0 ] && [ -z "$E" ]; then /bin/sleep 25; read_tab ""; E="$(err_of)"; fi

if ! grep -q '"chats":\[' "$OUT" 2>/dev/null; then
  case "$E" in
    chrome_not_running) say "skipped: Chrome is not open" ;;
    no_whatsapp_tab)    say "skipped: no WhatsApp Web tab and no Chrome window to open one in" ;;
    apple_events_off)   say "BLOCKED: Chrome refused. Check View > Developer > Allow JavaScript from Apple Events in the profile that has WhatsApp open. Chrome said: $(detail_of)" ;;
    execute_failed)     say "failed: Chrome would not run the reader. Chrome said: $(detail_of)" ;;
    not_ready|no_chats|opened_tab) say "skipped: WhatsApp Web is not loaded or not signed in (open web.whatsapp.com and link the phone)" ;;
    *) say "failed: ${E:-no output} $(head -c 200 "$CONF/last-error.txt" 2>/dev/null)" ;;
  esac
  rm -f "$OUT"
  exit 0
fi

COUNTS="$(sed -n 's/.*"chatCount":\([0-9]*\),"messageCount":\([0-9]*\),"scanned":\([0-9]*\),"historyLoaded":\([0-9]*\),"historyFailed":\([0-9]*\),"unreadChanged":\([0-9]*\),"knownOnBoard":\([0-9]*\).*/\1 doctor chats, \2 messages (of \3 chats; history loaded for \4, failed \5, unread changed \6; board tracks \7)/p' "$OUT" | head -1)"
if [ "$1" = "--dry-run" ]; then say "dry run: read $COUNTS; nothing uploaded"; rm -f "$OUT"; exit 0; fi

if [ ! -s "$CONF/token" ]; then say "BLOCKED: no token at $CONF/token"; rm -f "$OUT"; exit 0; fi
CODE="$(/usr/bin/curl -sS -m 90 -o "$CONF/last-response.json" -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $(cat "$CONF/token")" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  --data-binary @"$OUT" "$URL" 2>>"$CONF/last-error.txt")"
rm -f "$OUT"
if [ "$CODE" = "200" ]; then
  say "ok: read $COUNTS; $(sed -n 's/.*"message":"\([^"]*\)".*/\1/p' "$CONF/last-response.json" | head -1)"
else
  say "upload failed: HTTP $CODE $(head -c 200 "$CONF/last-response.json" 2>/dev/null)"
fi
exit 0
