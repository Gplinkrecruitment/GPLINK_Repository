// Runs INSIDE the web.whatsapp.com tab (scripts/wa-sync/run.jxa.js injects it).
// Reads the chats WhatsApp Web holds and resolves to the export shape
// lib/whatsapp-export-import.js reads, as a JSON string.
//
// It never opens a chat and never marks anything as read, so no read receipts
// are sent, and it changes nothing in WhatsApp. WhatsApp Web keeps only the
// last message of a chat in memory until the chat is opened, so for doctor
// chats it asks WhatsApp to load the recent history too (the same local load
// the app does when you scroll up; it does not mark the chat as seen). The
// export reports "unreadChanged" so a WhatsApp update that broke that promise
// would show up in the log.
//
// Only doctor chats leave the browser: a chat is kept when its name starts
// with "Dr", or it has a reply and doctor talk in it (the same rule the server
// applies). Groups, family and everything else stay here.
(async function () {
  try {
    if (typeof window.require !== 'function') return JSON.stringify({ error: 'not_ready' });
    var C;
    try { C = window.require('WAWebCollections'); } catch (e) { return JSON.stringify({ error: 'not_ready' }); }
    if (!C || !C.Chat || typeof C.Chat.getModelsArray !== 'function') return JSON.stringify({ error: 'not_ready' });
    var chats = C.Chat.getModelsArray();
    if (!chats.length) return JSON.stringify({ error: 'no_chats' });

    var WINDOW_MS = 60 * 86400000, MAX_MSGS = 30, MAX_TEXT = 600;
    var WANT_MSGS = 12, LOAD_TIMEOUT_MS = 8000, LOAD_BUDGET_MS = 75000, LOAD_AT_ONCE = 4;
    var DOCTOR = /\b(gp|g\.p\.|doctor|dr\.?|ahpra|mrcgp|rcgp|gmc|amc|practice|surgery|registration|visa|locum|cv|consult(ation)?|australia|clinic|medical)\b/i;
    var SYSTEM = /^(whatsapp business|whatsapp support|whatsapp|meta ai)$/i;
    var SKIP_TYPE = /^(e2e_notification|notification|notification_template|gp2|protocol|ciphertext)$/;
    var now = Date.now();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var local = function (ms) { var d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };
    var titleOf = function (ch) {
      var c = ch.contact || {};
      return String(ch.formattedTitle || ch.name || c.name || c.formattedName || c.pushname || (ch.id && ch.id.user ? '+' + ch.id.user : '') || '').trim();
    };
    var idOf = function (ch) { return ch.id && (ch.id._serialized || String(ch.id)); };
    var rawOf = function (ch) { return (ch.msgs && typeof ch.msgs.getModelsArray === 'function') ? ch.msgs.getModelsArray() : []; };
    var recentOf = function (ch) {
      return rawOf(ch).filter(function (m) { var t = Number(m.t) * 1000; return isFinite(t) && now - t <= WINDOW_MS && !SKIP_TYPE.test(String(m.type || '')); });
    };
    var textOf = function (m) { return String(m.type || '') === 'chat' ? String(m.body || '') : String(m.caption || ''); };
    // Chats the board already tracks (the runner sets this from the server's
    // list): always included, whatever the chat is called in the phone.
    var known = {};
    (Array.isArray(window.__gpWaKnown) ? window.__gpWaKnown : []).forEach(function (k) { known[String(k)] = true; });
    try { delete window.__gpWaKnown; } catch (e) { window.__gpWaKnown = null; }
    var isDoctorChat = function (ch, name) {
      if (known[idOf(ch)]) return true;
      if (/^dr\.?(\s|$)/i.test(name)) return true;
      var ms = recentOf(ch);
      return ms.some(function (m) { return !(m.id && m.id.fromMe); }) && DOCTOR.test(ms.map(textOf).join(' '));
    };

    var mine = [];
    chats.forEach(function (ch) {
      var id = idOf(ch);
      if (!id || /@g\.us$|@broadcast$|@newsletter$/.test(id) || ch.isGroup === true || id === '0@c.us') return;
      var name = titleOf(ch);
      if (!name || SYSTEM.test(name)) return;
      mine.push({ ch: ch, id: id, name: name });
    });

    // Recent history for the doctor chats that have talked in the window.
    var loaded = 0, loadFailed = 0, unreadChanged = 0;
    var Loader = null;
    try { Loader = window.require('WAWebChatLoadMessages'); } catch (e) { Loader = null; }
    if (Loader && typeof Loader.loadEarlierMsgs === 'function') {
      var queue = mine.filter(function (x) {
        var ms = recentOf(x.ch);
        return ms.length > 0 && ms.length < WANT_MSGS && isDoctorChat(x.ch, x.name);
      });
      var deadline = Date.now() + LOAD_BUDGET_MS;
      var one = async function (x) {
        var before = x.ch.unreadCount;
        try {
          await Promise.race([Loader.loadEarlierMsgs({ chat: x.ch }), new Promise(function (_, rej) { setTimeout(function () { rej(new Error('timeout')); }, LOAD_TIMEOUT_MS); })]);
          loaded++;
        } catch (e) { loadFailed++; }
        if (x.ch.unreadCount !== before) unreadChanged++;
      };
      var worker = async function () { while (queue.length && Date.now() < deadline) { await one(queue.shift()); } };
      var workers = [];
      for (var w = 0; w < LOAD_AT_ONCE; w++) workers.push(worker());
      await Promise.all(workers);
    }

    var out = [], total = 0;
    mine.forEach(function (x) {
      var msgs = recentOf(x.ch).map(function (m) {
        var t = Number(m.t) * 1000;
        var type = String(m.type || '') || 'chat';
        var text = textOf(m);
        if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
        var row = { t: t, time: local(t), from: (m.id && m.id.fromMe) ? 'Me' : x.name, type: type, text: text };
        if (type !== 'chat') row.media = type;
        return row;
      });
      if (!msgs.length) return;
      msgs.sort(function (a, b) { return a.t - b.t; });
      msgs = msgs.slice(-MAX_MSGS);
      if (!known[x.id] && !/^dr\.?(\s|$)/i.test(x.name)) {
        var replied = msgs.some(function (m) { return m.from !== 'Me'; });
        if (!replied || !DOCTOR.test(msgs.map(function (m) { return m.text; }).join(' '))) return;
      }
      msgs.forEach(function (m) { delete m.t; });
      total += msgs.length;
      out.push({ chat: x.name, id: x.id, isGroup: false, messageCount: msgs.length, messages: msgs });
    });

    return JSON.stringify({ exportedAt: new Date().toString(), source: 'WhatsApp Web (Mac sync)', chatCount: out.length, messageCount: total, scanned: chats.length,
      historyLoaded: loaded, historyFailed: loadFailed, unreadChanged: unreadChanged, knownOnBoard: Object.keys(known).length, chats: out });
  } catch (err) {
    return JSON.stringify({ error: 'script_failed', detail: String(err && err.message || err).slice(0, 200) });
  }
})();
