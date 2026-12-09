// osascript -l JavaScript run.jxa.js <path to export-in-page.js> [open]
// Finds the web.whatsapp.com tab in Google Chrome and runs the export script
// in it. Prints the script's JSON (or {"error": …}) on stdout.
//
// With "open" it makes sure there is a tab to read, so the owner never has to:
//   - Chrome closed            → starts it in the background on WhatsApp Web;
//   - Chrome open, no window   → opens a window on WhatsApp Web (background);
//   - window but no WhatsApp   → adds a tab at the end without switching to it.
// Each of those reports {"error":"opened_tab"}: the page needs a minute to
// load, and the caller tries again. Nothing is ever brought to the front.
//
// Chrome runs Apple-Events JavaScript in a sealed-off world that cannot see
// WhatsApp's own objects, so the export script is handed to the page as a
// <script> (with the page's own CSP nonce) and its answer is read back from an
// attribute. Needs View > Developer > "Allow JavaScript from Apple Events".
ObjC.import('Foundation');
function run(argv) {
  var out = function (o) { return JSON.stringify(o); };
  var path = argv[0];
  var mayOpen = argv[1] === 'open';
  if (!path) return out({ error: 'usage' });
  var src = $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null);
  if (!src || src.isNil()) return out({ error: 'no_script' });
  var app = Application.currentApplication();
  app.includeStandardAdditions = true;
  var openBackground = function () {
    // -g: do not bring Chrome to the front.
    app.doShellScript('/usr/bin/open -g -a "Google Chrome" "https://web.whatsapp.com/"');
    return out({ error: 'opened_tab' });
  };
  var se = Application('System Events');
  if (!se.processes.whose({ name: 'Google Chrome' }).length) return mayOpen ? openBackground() : out({ error: 'chrome_not_running' });
  var chrome = Application('Google Chrome');
  var found = [];
  var wins = chrome.windows();
  for (var i = 0; i < wins.length; i++) {
    var tabs = wins[i].tabs();
    for (var j = 0; j < tabs.length; j++) {
      var url = '';
      try { url = String(tabs[j].url()); } catch (e) { url = ''; }
      if (/^https:\/\/web\.whatsapp\.com\//.test(url)) found.push(tabs[j]);
    }
  }
  if (!found.length) {
    if (!mayOpen) return out({ error: 'no_whatsapp_tab' });
    if (!wins.length) return openBackground();
    // A new tab at the end of the first window, without switching to it.
    var w = wins[0];
    var keep = w.activeTabIndex();
    w.tabs.push(chrome.Tab({ url: 'https://web.whatsapp.com/' }));
    w.activeTabIndex = keep;
    return out({ error: 'opened_tab' });
  }
  // The export file is one expression "(function () { … })();": drop the
  // closing semicolon and store its value where this world can read it.
  var expr = String(ObjC.unwrap(src)).replace(/;\s*$/, '');
  var ATTR = 'data-gp-wa-export';
  // The export is async (it loads recent history first), so it is started
  // here and its answer is collected by polling the attribute.
  var fail = 'function(e){document.documentElement.setAttribute("' + ATTR + '",JSON.stringify({error:"script_failed",detail:String(e&&e.message||e).slice(0,200)}));}';
  // argv[2]: optional file holding the server's {"ids":[…]} (chats the board
  // already tracks). Only well-formed chat ids are passed into the page.
  var knownIds = [];
  if (argv[2]) {
    try {
      var kraw = $.NSString.stringWithContentsOfFileEncodingError(argv[2], $.NSUTF8StringEncoding, null);
      var kobj = JSON.parse(ObjC.unwrap(kraw));
      knownIds = (kobj && Array.isArray(kobj.ids) ? kobj.ids : []).filter(function (s) { return typeof s === 'string' && /^[0-9A-Za-z._-]{3,60}@[a-z.]{2,20}$/.test(s); }).slice(0, 5000);
    } catch (e) { knownIds = []; }
  }
  var pageCode = 'window.__gpWaKnown=' + JSON.stringify(knownIds) + ';try{Promise.resolve(\n' + expr + '\n).then(function(r){document.documentElement.setAttribute("' + ATTR + '",String(r));},' + fail + ');}catch(e){(' + fail + ')(e);}';
  var starter = '(function(){var d=document.documentElement;d.removeAttribute("' + ATTR + '");' +
    'var s=document.createElement("script");var n=document.querySelector("script[nonce]");' +
    'if(n)s.nonce=n.nonce||n.getAttribute("nonce")||"";s.textContent=' + JSON.stringify(pageCode) + ';' +
    '(document.head||d).appendChild(s);s.remove();' +
    'return (document.readyState==="complete"&&n)?"started":JSON.stringify({error:"not_ready"});})();';
  var collect = '(function(){var d=document.documentElement;var r=d.getAttribute("' + ATTR + '");if(r)d.removeAttribute("' + ATTR + '");return r||"";})();';
  var WAIT_MS = 150000;
  // Try every WhatsApp tab: the Apple-Events setting is per Chrome profile, so
  // a tab in another profile's window can refuse while another one works.
  // Chrome's own words are kept in "detail" so the log says what really happened.
  var last = out({ error: 'no_result' });
  for (var k = 0; k < found.length; k++) {
    try {
      var res = found[k].execute({ javascript: starter });
      if (res === 'started') {
        res = '';
        var until = Date.now() + WAIT_MS;
        while (!res && Date.now() < until) { delay(2); res = found[k].execute({ javascript: collect }); }
        if (!res) res = out({ error: 'timed_out' });
      }
      if (typeof res === 'string' && /"chats":\[/.test(res)) return res;
      if (typeof res === 'string' && res) last = res;
    } catch (e) {
      var msg = String((e && e.message) || e);
      last = out({ error: /through AppleScript is turned off|Allow JavaScript from Apple Events/i.test(msg) ? 'apple_events_off' : 'execute_failed', detail: msg.replace(/["\\]/g, "'").slice(0, 300), tabs: found.length });
    }
  }
  return last;
}
