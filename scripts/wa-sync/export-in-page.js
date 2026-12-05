// Runs INSIDE the web.whatsapp.com tab (scripts/wa-sync/run.jxa.js injects it).
// Reads the chats WhatsApp Web already holds in memory and returns the export
// shape lib/whatsapp-export-import.js reads, as a JSON string.
//
// It never opens a chat, so no read receipts are sent, and it changes nothing
// in WhatsApp. Only doctor chats leave the browser: a chat is kept when its
// name starts with "Dr", or it has a reply and doctor talk in it (the same
// rule the server applies). Groups, family and everything else stay here.
(function () {
  try {
    if (typeof window.require !== 'function') return JSON.stringify({ error: 'not_ready' });
    var C;
    try { C = window.require('WAWebCollections'); } catch (e) { return JSON.stringify({ error: 'not_ready' }); }
    if (!C || !C.Chat || typeof C.Chat.getModelsArray !== 'function') return JSON.stringify({ error: 'not_ready' });
    var chats = C.Chat.getModelsArray();
    if (!chats.length) return JSON.stringify({ error: 'no_chats' });

    var WINDOW_MS = 60 * 86400000, MAX_MSGS = 30, MAX_TEXT = 600;
    var DOCTOR = /\b(gp|g\.p\.|doctor|dr\.?|ahpra|mrcgp|rcgp|gmc|amc|practice|surgery|registration|visa|locum|cv|consult(ation)?|australia|clinic|medical)\b/i;
    var SYSTEM = /^(whatsapp business|whatsapp support|whatsapp|meta ai)$/i;
    var now = Date.now();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var local = function (ms) { var d = new Date(ms); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };
    var titleOf = function (ch) {
      var c = ch.contact || {};
      return String(ch.formattedTitle || ch.name || c.name || c.formattedName || c.pushname || (ch.id && ch.id.user ? '+' + ch.id.user : '') || '').trim();
    };

    var out = [], total = 0;
    chats.forEach(function (ch) {
      var id = ch.id && (ch.id._serialized || String(ch.id));
      if (!id || /@g\.us$|@broadcast$|@newsletter$/.test(id) || ch.isGroup === true || id === '0@c.us') return;
      var name = titleOf(ch);
      if (!name || SYSTEM.test(name)) return;
      var raw = (ch.msgs && typeof ch.msgs.getModelsArray === 'function') ? ch.msgs.getModelsArray() : [];
      var msgs = [];
      raw.forEach(function (m) {
        var t = Number(m.t) * 1000;
        if (!isFinite(t) || now - t > WINDOW_MS) return;
        var type = String(m.type || '');
        if (/^(e2e_notification|notification|notification_template|gp2|protocol|ciphertext)$/.test(type)) return;
        // Media messages keep a base64 thumbnail in body: text only for chats.
        var text = type === 'chat' ? String(m.body || '') : String(m.caption || '');
        if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
        var row = { t: t, time: local(t), from: (m.id && m.id.fromMe) ? 'Me' : name, type: type || 'chat', text: text };
        if (type !== 'chat') row.media = type;
        msgs.push(row);
      });
      if (!msgs.length) return;
      msgs.sort(function (a, b) { return a.t - b.t; });
      msgs = msgs.slice(-MAX_MSGS);
      var isDr = /^dr\.?(\s|$)/i.test(name);
      if (!isDr) {
        var replied = msgs.some(function (x) { return x.from !== 'Me'; });
        var talk = msgs.map(function (x) { return x.text; }).join(' ');
        if (!replied || !DOCTOR.test(talk)) return;
      }
      msgs.forEach(function (x) { delete x.t; });
      total += msgs.length;
      out.push({ chat: name, id: id, isGroup: false, messageCount: msgs.length, messages: msgs });
    });

    return JSON.stringify({ exportedAt: new Date().toString(), source: 'WhatsApp Web (Mac sync)', chatCount: out.length, messageCount: total, scanned: chats.length, chats: out });
  } catch (err) {
    return JSON.stringify({ error: 'script_failed', detail: String(err && err.message || err).slice(0, 200) });
  }
})();
