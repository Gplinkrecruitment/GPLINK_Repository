// osascript -l JavaScript run.jxa.js <path to export-in-page.js> [open]
// Finds the web.whatsapp.com tab in Google Chrome and runs the export script
// in it. Prints the script's JSON (or {"error": …}) on stdout.
//   - never starts Chrome and never brings it to the front;
//   - with "open", opens web.whatsapp.com in a background tab when none exists
//     and reports {"error":"opened_tab"} (the page needs a minute to load; the
//     caller tries again).
// Needs Chrome's View > Developer > "Allow JavaScript from Apple Events".
ObjC.import('Foundation');
function run(argv) {
  var out = function (o) { return JSON.stringify(o); };
  var path = argv[0];
  if (!path) return out({ error: 'usage' });
  var src = $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null);
  if (!src || src.isNil()) return out({ error: 'no_script' });
  var se = Application('System Events');
  if (!se.processes.whose({ name: 'Google Chrome' }).length) return out({ error: 'chrome_not_running' });
  var chrome = Application('Google Chrome');
  var tab = null;
  var wins = chrome.windows();
  for (var i = 0; i < wins.length && !tab; i++) {
    var tabs = wins[i].tabs();
    for (var j = 0; j < tabs.length; j++) {
      var url = '';
      try { url = String(tabs[j].url()); } catch (e) { url = ''; }
      if (/^https:\/\/web\.whatsapp\.com\//.test(url)) { tab = tabs[j]; break; }
    }
  }
  if (!tab) {
    if (argv[1] !== 'open' || !wins.length) return out({ error: 'no_whatsapp_tab' });
    // A new tab at the end of the first window, without switching to it.
    var w = wins[0];
    var keep = w.activeTabIndex();
    w.tabs.push(chrome.Tab({ url: 'https://web.whatsapp.com/' }));
    w.activeTabIndex = keep;
    return out({ error: 'opened_tab' });
  }
  try {
    var res = tab.execute({ javascript: ObjC.unwrap(src) });
    return (typeof res === 'string' && res) ? res : out({ error: 'no_result' });
  } catch (e) {
    var msg = String((e && e.message) || e);
    return out({ error: /Apple ?Events|JavaScript/i.test(msg) ? 'apple_events_off' : 'execute_failed', detail: msg.slice(0, 200) });
  }
}
