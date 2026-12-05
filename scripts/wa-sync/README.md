# Personal WhatsApp sync (owner's Mac → Pipeline board)

The server cannot reach the owner's personal WhatsApp. This small job on the
owner's Mac reads the WhatsApp Web tab in Chrome every 4 hours and posts the
doctor chats to `POST /api/pipeline/whatsapp-sync`, which does exactly what the
board's "Upload new WhatsApp export" button does. The 12-hourly live refresh
(`lib/pipeline-live-refresh.js`) then reads those messages with email,
DoubleTick and Zoom.

- `export-in-page.js` runs inside the tab. It reads what WhatsApp Web already
  holds in memory. **It never opens a chat (no read receipts) and sends
  nothing.** Only chats named "Dr …", or with a reply and doctor talk, leave
  the browser; groups and personal chats do not.
- `run.jxa.js` finds the tab and runs the script. When there is no tab it opens
  one itself, in the background (starting Chrome if it is closed).
- `wa-sync.sh` runs both and uploads. `--dry-run` reads and prints counts only.
- `install.sh` copies the scripts to `~/.config/gplink-wa-sync/` and registers
  the launchd job `au.com.mygplink.wa-sync`. `install.sh uninstall` removes it.

Needs, once:
1. Chrome: View > Developer > **Allow JavaScript from Apple Events** (ticked).
2. WhatsApp Web signed in at web.whatsapp.com.
3. `~/.config/gplink-wa-sync/token` holding the same value as the production
   env var `PIPELINE_WA_SYNC_TOKEN` (at least 32 characters).
4. The first run asks macOS for permission to control Google Chrome: Allow.

Log: `~/.config/gplink-wa-sync/sync.log`. Off switch: `install.sh uninstall`,
or delete the env var (the address then answers 401 to everyone).
