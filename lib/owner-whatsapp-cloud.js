'use strict';

// The owner's OWN WhatsApp on Meta's WhatsApp Cloud API, direct with Meta
// (owner 12 Dec 2026: connect his personal number through an API). DoubleTick
// stays only for the GP Link business number; nothing here touches it.
//
// His number runs on the WhatsApp Business APP. Meta's "coexistence" lets the
// same number join the Cloud API while he keeps using the app. He connects it
// once from the CEO dashboard (js/ceo-owner-whatsapp.js): Meta's Embedded
// Signup popup hands back a 5-minute code and the WhatsApp Business Account id,
// and connect() below turns that into a stored connection:
//   1. GET  /oauth/access_token?client_id&client_secret&code  -> business token
//   2. GET  /{waba_id}/phone_numbers                          -> which number
//   3. POST /{waba_id}/subscribed_apps                        -> webhooks arrive
//   4. save
//   5. POST /{waba_id}/message_templates  gp_link_khaleed_call_reminder
//   4b. POST /{phone_number_id}/smb_app_data  smb_app_state_sync, then history
// There is NO /register call: a coexistence number is already registered.
// Step 4b is there because Meta requires it: "you have 24 hours to synchronize
// their messaging history, otherwise they must be offboarded" (coexistence
// page). It only STARTS Meta's sync; whatever Meta then sends (fields history /
// smb_app_state_sync) is logged in one line and never stored, because his chats
// include friends and family. His phone also asks whether to share history; he
// can say no (Meta then sends error 2593109 instead of chats).
//
// What is stored (pipeline_sync_state, no migration; service-role only):
//   source 'owner_whatsapp_cloud'   the connection. detail: { waba_id,
//       phone_number_id, number (digits), verified_name, token_enc (the
//       business token, AES-256-GCM under a key derived from the app secret),
//       connected_at, connected_by, templates: { <name>: { status, reason, at } } }
//       Written only by connect, disconnect (deletes the row) and a template
//       status webhook (a PATCH conditioned on connected_at, so it can never
//       bring back a connection that was removed or replaced meanwhile).
//   source 'owner_whatsapp_inbound' when each sender last wrote to his number,
//       for WhatsApp's 24-hour window. detail: { v, senders: { <hash>: ISO } }.
//       <hash> = HMAC-SHA256(app secret, last 9 digits of the sender), so no
//       friend's number is ever kept in the clear; never a message body or a
//       name. Entries older than 48 hours are dropped on every write.
//       Read-modify-write, retried on a version check. A write that is lost
//       anyway only ever leaves an OLDER time (or none) for a sender, which
//       makes the window look closed, never open: every time written is a
//       real inbound message's time.
// The token never leaves the server: no endpoint returns it and it is never
// logged (Meta's error text is passed through with the token scrubbed out).
//
// Pure apart from the injected io: { sb, fetch, sendFetch?, now?, log?,
// stopConsultChaseOnReply? }. No env reads (server.js reads them once).

var crypto = require('crypto');

var CONNECTION_SOURCE = 'owner_whatsapp_cloud';
var INBOUND_SOURCE = 'owner_whatsapp_inbound';
var GRAPH_BASE = 'https://graph.facebook.com';
// The owner's warm call reminder, created on HIS WhatsApp Business Account at
// connect time (the same name and wording the business number uses). Positional
// placeholders: [first name, 'on ' + the call time, Zoom link].
var REMINDER_TEMPLATE = 'gp_link_khaleed_call_reminder';
var REMINDER_TEMPLATE_BODY = 'Hi {{1}}, looking forward to our chat {{2}} 😊\n\nHere\'s the Zoom link: {{3}}\n\nSpeak soon!';
var REMINDER_TEMPLATE_EXAMPLE = ['Kanza', 'on Saturday 12 Dec at 11pm UK time', 'https://us06web.zoom.us/j/85394853907'];
var INBOUND_KEEP_MS = 48 * 3600000;
var INBOUND_MAX_SENDERS = 5000;
var CONNECTION_CACHE_MS = 30000;
var CHASE_STOP_GAP_MS = 15 * 60000;   // one consult-chase check per sender per 15 min per instance
var GRAPH_TIMEOUT_MS = 15000;
// Message types that are a person writing to him. Reactions, system notices
// and unsupported types are left out: when unsure, the window stays closed.
var NOT_A_MESSAGE = ['reaction', 'system', 'unsupported', 'unknown', 'errors', 'ephemeral', 'request_welcome'];
// Webhook fields that are his app's own traffic (his replies, his history, his
// contacts, account events): one log line each, nothing stored.
var LOG_ONLY_FIELDS = ['smb_message_echoes', 'history', 'smb_app_state_sync', 'account_update'];

function str(v) { return v == null ? '' : String(v); }
function digits(v) { return str(v).replace(/\D/g, ''); }
function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
function arr(v) { return Array.isArray(v) ? v : []; }
function rowsOf(r) { return (r && r.ok && Array.isArray(r.data)) ? r.data : []; }
function last9(v) { return digits(v).slice(-9); }
// '+•••••••••243': every digit but the last three hidden.
function maskNumber(v) {
  var d = digits(v);
  if (d.length < 4) return '';
  return '+' + new Array(d.length - 2).join('•') + d.slice(-3);
}
// For log lines: never more than the last two digits of anyone's number.
function maskForLog(v) { var d = digits(v); return d ? '••••' + d.slice(-2) : 'unknown'; }

// ── config ───────────────────────────────────────────────────────
// env: the four values server.js read once. graphVersion: FB_GRAPH_VERSION.
function makeConfig(env, graphVersion, businessNumber) {
  var e = obj(env);
  return {
    appId: str(e.appId).trim(),
    configId: str(e.configId).trim(),
    appSecret: str(e.appSecret).trim(),
    verifyToken: str(e.verifyToken).trim(),
    graphVersion: str(graphVersion).trim() || 'v26.0',
    businessNumber: digits(businessNumber)
  };
}
// Connecting and the webhook need the app, the Login configuration and the
// app secret. The verify token is only for Meta's one-off GET handshake.
function isEnabled(cfg) { return !!(cfg && cfg.appId && cfg.configId && cfg.appSecret); }

// ── the stored token, sealed ─────────────────────────────────────
function tokenKey(secret) { return crypto.createHmac('sha256', str(secret)).update('gplink:owner-whatsapp-token:v1').digest(); }
function b64u(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
function unb64u(s) { return Buffer.from(str(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
function sealToken(token, secret) {
  var iv = crypto.randomBytes(12);
  var c = crypto.createCipheriv('aes-256-gcm', tokenKey(secret), iv);
  var ct = Buffer.concat([c.update(str(token), 'utf8'), c.final()]);
  return 'v1.' + b64u(iv) + '.' + b64u(c.getAuthTag()) + '.' + b64u(ct);
}
// '' when it cannot be opened (another app secret, or a damaged value).
function openToken(sealed, secret) {
  var p = str(sealed).split('.');
  if (p.length !== 4 || p[0] !== 'v1') return '';
  try {
    var d = crypto.createDecipheriv('aes-256-gcm', tokenKey(secret), unb64u(p[1]));
    d.setAuthTag(unb64u(p[2]));
    return Buffer.concat([d.update(unb64u(p[3])), d.final()]).toString('utf8');
  } catch (e) { return ''; }
}

// A sender's key in the inbound map: HMAC of the last 9 digits.
function senderKey(phone, secret) {
  var k = last9(phone);
  if (k.length < 8 || !secret) return '';
  return crypto.createHmac('sha256', str(secret)).update('gplink:owner-whatsapp-sender:v1:' + k).digest('hex').slice(0, 32);
}

// X-Hub-Signature-256: 'sha256=' + hex HMAC-SHA256(app secret, the RAW body).
function verifySignature(rawBody, header, secret) {
  if (!secret || typeof header !== 'string') return false;
  var m = header.trim().match(/^sha256=([0-9a-fA-F]{64})$/);
  if (!m) return false;
  var body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(str(rawBody), 'utf8');
  var expected = crypto.createHmac('sha256', secret).update(body).digest();
  var got = Buffer.from(m[1], 'hex');
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

// Meta's handshake: hub.mode=subscribe and our verify token -> echo hub.challenge.
function verifyHandshake(params, cfg) {
  var get = function (k) { return params && typeof params.get === 'function' ? str(params.get(k)) : str(obj(params)[k]); };
  var want = Buffer.from(str(cfg && cfg.verifyToken), 'utf8');
  var got = Buffer.from(get('hub.verify_token'), 'utf8');
  var same = want.length > 0 && got.length === want.length && crypto.timingSafeEqual(got, want);
  if (get('hub.mode') === 'subscribe' && same) return { status: 200, body: get('hub.challenge').slice(0, 200) };
  return { status: 403, body: 'Verification failed' };
}

// Meta's own words for a refused call, with the token scrubbed out.
function metaError(data, status, token) {
  var e = obj(obj(data).error);
  var bits = [];
  if (e.error_user_title) bits.push(str(e.error_user_title));
  if (e.error_user_msg) bits.push(str(e.error_user_msg));
  if (!bits.length && e.message) bits.push(str(e.message));
  var details = str(obj(e.error_data).details);
  if (details && bits.join(' ').indexOf(details) === -1) bits.push(details);
  var text = bits.join(': ') || ('HTTP ' + (status || 'error'));
  if (e.code) text += ' (code ' + e.code + (e.error_subcode ? '/' + e.error_subcode : '') + ')';
  if (token) text = text.split(token).join('[token]');
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}
function isAlreadyExists(data) {
  var e = obj(obj(data).error);
  var text = [e.message, e.error_user_title, e.error_user_msg].map(str).join(' ');
  return /already exists?/i.test(text) || Number(e.error_subcode) === 2388024;
}

function create(cfgIn, ioIn) {
  var cfg = cfgIn || makeConfig({}, '', '');
  var io = ioIn || {};
  var now = typeof io.now === 'function' ? io.now : function () { return Date.now(); };
  var log = typeof io.log === 'function' ? io.log : function (m) { console.log(m); };
  var cache = null;              // { at, conn }
  var chaseChecked = {};          // senderKey -> ms (per instance)

  function graphUrl(path, query) {
    var q = query ? '?' + Object.keys(query).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]); }).join('&') : '';
    return GRAPH_BASE + '/' + cfg.graphVersion + '/' + path + q;
  }
  // One Graph call. Returns { ok, status, data }; never throws.
  async function graph(method, path, opt) {
    var o = opt || {};
    var f = o.send && typeof io.sendFetch === 'function' ? io.sendFetch : io.fetch;
    var init = { method: method, headers: { Accept: 'application/json' } };
    if (o.token) init.headers.Authorization = 'Bearer ' + o.token;
    if (o.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(o.body); }
    try { if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(GRAPH_TIMEOUT_MS); } catch (e) { /* no timeout */ }
    try {
      var r = await f(graphUrl(path, o.query), init);
      var data = null;
      try { data = await r.json(); } catch (e) { data = null; }
      var ok = !!r.ok && !(data && data.error);
      return { ok: ok, status: r.status, data: data };
    } catch (e) {
      return { ok: false, status: 0, data: { error: { message: 'Could not reach Meta: ' + str(e && e.message).slice(0, 120) } } };
    }
  }

  // ── the connection ────────────────────────────────────────────
  async function readRow(source) {
    var r = await io.sb('pipeline_sync_state', 'select=source,detail,updated_at&source=eq.' + source + '&limit=1');
    if (!r || !r.ok) throw new Error('could not read the saved connection');
    return rowsOf(r)[0] || null;
  }
  function connFromRow(row) {
    var d = obj(row && row.detail);
    if (!d.waba_id || !d.phone_number_id) return null;
    var token = openToken(d.token_enc, cfg.appSecret);
    return {
      waba_id: str(d.waba_id), phone_number_id: str(d.phone_number_id), number: digits(d.number), verified_name: str(d.verified_name),
      connected_at: str(d.connected_at), connected_by: str(d.connected_by), templates: obj(d.templates), token: token,
      // Saved, but the token cannot be opened (the app secret changed): connect again.
      needs_reconnect: !token
    };
  }
  // The stored connection or null. Cached briefly; fresh: read it again.
  async function loadConnection(o) {
    if (!isEnabled(cfg)) return null;
    var t = now();
    if (!(o && o.fresh) && cache && t - cache.at < CONNECTION_CACHE_MS) return cache.conn;
    var conn = connFromRow(await readRow(CONNECTION_SOURCE));
    cache = { at: t, conn: conn };
    return conn;
  }
  function forget() { cache = null; }
  function templateStatus(conn) {
    var t = obj(obj(conn && conn.templates)[REMINDER_TEMPLATE]);
    return t.status ? str(t.status) : null;
  }
  function publicConnection(conn) {
    if (!conn) return null;
    return { number: maskNumber(conn.number), verified_name: conn.verified_name || null, connected_at: conn.connected_at || null,
      template_status: templateStatus(conn), needs_reconnect: !!conn.needs_reconnect };
  }
  // GET /api/ceo/owner-whatsapp. Never the token.
  async function status() {
    var base = { ok: true, enabled: isEnabled(cfg), appId: cfg.appId || null, configId: cfg.configId || null, graphVersion: cfg.graphVersion, connected: null };
    if (!base.enabled) return base;
    try { base.connected = publicConnection(await loadConnection({ fresh: true })); }
    catch (e) { base.ok = false; base.message = 'Could not read the saved connection just now.'; }
    return base;
  }

  // Save the template's status on the connection, only if the connection is
  // still the one that was read (same connected_at).
  async function saveTemplateStatus(conn, name, st) {
    var detail = Object.assign({}, conn._detail || {});
    detail.templates = Object.assign({}, obj(detail.templates));
    detail.templates[name] = { status: str(st.status).toUpperCase().slice(0, 40), reason: st.reason ? str(st.reason).slice(0, 200) : null, at: new Date(now()).toISOString() };
    var r = await io.sb('pipeline_sync_state', 'source=eq.' + CONNECTION_SOURCE + '&detail->>connected_at=eq.' + encodeURIComponent(str(detail.connected_at)), {
      method: 'PATCH', body: { detail: detail, updated_at: new Date(now()).toISOString() }, headers: { Prefer: 'return=representation' }
    });
    forget();
    return !!(r && r.ok && rowsOf(r).length);
  }
  async function connectionWithDetail() {
    var row = await readRow(CONNECTION_SOURCE);
    var conn = connFromRow(row);
    if (conn) conn._detail = obj(row.detail);
    return conn;
  }

  // POST /api/ceo/owner-whatsapp/connect { code, waba_id, phone_number_id? }
  // Returns { status, json: { ok, steps: [{ step, ok, message }], connected?, message } }.
  async function connect(input, by) {
    var b = obj(input);
    var steps = [];
    var add = function (step, ok, message) { steps.push({ step: step, ok: !!ok, message: message }); };
    var out = function (statusCode, ok, message, extra) { return { status: statusCode, json: Object.assign({ ok: ok, steps: steps, message: message }, extra || {}) }; };
    if (!isEnabled(cfg)) return out(503, false, 'Connecting your WhatsApp is not set up yet: META_WA_APP_ID, META_WA_CONFIG_ID and META_WA_APP_SECRET must be set on the server.');
    var code = str(b.code).trim();
    var wabaId = str(b.waba_id).trim();
    var phoneId = str(b.phone_number_id).trim();
    if (!code || code.length > 4000 || /\s/.test(code)) return out(400, false, 'Meta did not hand back a sign-in code. Try Connect again.');
    if (!/^\d{5,30}$/.test(wabaId)) return out(400, false, 'Meta did not say which WhatsApp account was connected. Try Connect again and press Finish at the end.');
    if (phoneId && !/^\d{5,30}$/.test(phoneId)) return out(400, false, 'Bad phone number id.');

    // 1. The code (5 minutes) for a business token.
    var ex = await graph('GET', 'oauth/access_token', { query: { client_id: cfg.appId, client_secret: cfg.appSecret, code: code } });
    var token = ex.ok ? str(obj(ex.data).access_token) : '';
    if (!token) {
      add('exchange', false, 'Meta did not accept the sign-in code: ' + metaError(ex.data, ex.status, cfg.appSecret));
      return out(502, false, 'Not connected. ' + steps[0].message + '. The code lasts 5 minutes; try Connect again.');
    }
    add('exchange', true, 'Signed in with Meta.');

    // 2. Which number on that account.
    var pn = await graph('GET', wabaId + '/phone_numbers', { token: token, query: { fields: 'id,display_phone_number,verified_name,is_on_biz_app,platform_type' } });
    if (!pn.ok) {
      add('phone', false, 'Meta did not list the numbers on that WhatsApp account: ' + metaError(pn.data, pn.status, token));
      return out(502, false, 'Not connected. ' + steps[1].message + '. Nothing was saved.');
    }
    var list = arr(obj(pn.data).data).filter(function (p) { return p && /^\d{5,30}$/.test(str(p.id)); });
    var pick = null;
    if (phoneId) {
      pick = list.filter(function (p) { return str(p.id) === phoneId; })[0] || null;
      if (!pick) { add('phone', false, 'The number Meta named is not on that WhatsApp account.'); return out(409, false, 'Not connected. ' + steps[1].message + ' Nothing was saved.'); }
    } else if (list.length === 1) pick = list[0];
    else if (list.length > 1) {
      // Several numbers: the one on the WhatsApp Business app is his.
      var onApp = list.filter(function (p) { return p.is_on_biz_app === true; });
      if (onApp.length === 1) pick = onApp[0];
      else { add('phone', false, 'That WhatsApp account has ' + list.length + ' numbers and Meta did not say which one you connected.'); return out(409, false, 'Not connected. ' + steps[1].message + ' Nothing was saved.'); }
    } else { add('phone', false, 'That WhatsApp account has no phone number on it.'); return out(409, false, 'Not connected. ' + steps[1].message + ' Nothing was saved.'); }
    var number = digits(pick.display_phone_number);
    if (number.length < 8) { add('phone', false, 'Meta did not give the number itself.'); return out(502, false, 'Not connected. ' + steps[1].message + ' Nothing was saved.'); }
    // Never the business number: that one is DoubleTick's.
    if (cfg.businessNumber && last9(number) === last9(cfg.businessNumber)) {
      add('phone', false, 'That is the GP Link business number, which stays on DoubleTick.');
      return out(409, false, 'Not connected. ' + steps[1].message + ' Connect your own WhatsApp number instead. Nothing was saved.');
    }
    add('phone', true, 'Your number ending ' + number.slice(-3) + (pick.verified_name ? ' (' + str(pick.verified_name).slice(0, 80) + ')' : '') + '.');

    // 3. Webhooks for that account (messages to his number, template decisions).
    var sub = await graph('POST', wabaId + '/subscribed_apps', { token: token });
    if (!sub.ok) {
      add('subscribe', false, 'Meta did not let GP Link listen for messages to your number: ' + metaError(sub.data, sub.status, token));
      return out(502, false, 'Not connected. ' + steps[2].message + '. Nothing was saved.');
    }
    add('subscribe', true, 'GP Link now hears when someone writes to your number (only when they last wrote, never what they said).');

    // 4. Save.
    var nowIso = new Date(now()).toISOString();
    var detail = {
      waba_id: wabaId, phone_number_id: str(pick.id), number: number, verified_name: str(pick.verified_name).slice(0, 120),
      token_enc: sealToken(token, cfg.appSecret), connected_at: nowIso, connected_by: str(by).slice(0, 200), templates: {}
    };
    var saved = await io.sb('pipeline_sync_state', 'on_conflict=source', {
      method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: [{ source: CONNECTION_SOURCE, last_run_at: nowIso, last_ok_at: nowIso, last_error: null, detail: detail, updated_at: nowIso }]
    });
    forget();
    if (!saved || !saved.ok) {
      add('save', false, 'The connection could not be saved.');
      return out(500, false, 'Not connected: Meta said yes but the connection could not be saved. Try Connect again.');
    }
    add('save', true, 'Saved.');

    // 4b. Start the sync Meta requires within 24 hours (contacts first, then
    // history; each may be requested only once). Not fatal: the connection
    // works without it, but Meta may disconnect the number after 24 hours.
    var syncOk = true, syncErr = '';
    var syncTypes = ['smb_app_state_sync', 'history'];
    for (var si = 0; si < syncTypes.length; si++) {
      var sy = await graph('POST', str(pick.id) + '/smb_app_data', { token: token, body: { messaging_product: 'whatsapp', sync_type: syncTypes[si] } });
      if (!sy.ok) { syncOk = false; syncErr = syncErr || (syncTypes[si] + ': ' + metaError(sy.data, sy.status, token)); }
    }
    add('sync', syncOk, syncOk
      ? 'Started the chat sync Meta requires within 24 hours. GP Link keeps none of it; if your phone asks whether to share chat history, you can say no.'
      : 'Meta did not start the chat sync it requires within 24 hours (' + syncErr + '). Meta may disconnect your number after 24 hours; connect again if it does.');
    var conn = { waba_id: wabaId, phone_number_id: detail.phone_number_id, number: number, verified_name: detail.verified_name, connected_at: nowIso, templates: {}, token: token, _detail: detail };

    // 5. The call reminder template on HIS account (needs Meta's approval
    // before it can be sent; an existing one is fine).
    var tpl = await graph('POST', wabaId + '/message_templates', { token: token, body: {
      name: REMINDER_TEMPLATE, language: 'en', category: 'MARKETING', parameter_format: 'positional',
      components: [{ type: 'BODY', text: REMINDER_TEMPLATE_BODY, example: { body_text: [REMINDER_TEMPLATE_EXAMPLE.slice()] } }]
    } });
    var tStatus = null;
    if (tpl.ok) {
      tStatus = str(obj(tpl.data).status).toUpperCase() || 'PENDING';
      add('template', true, tStatus === 'APPROVED' ? 'The call reminder message is approved.' : 'The call reminder message was sent to Meta for approval (usually minutes to a day).');
    } else if (isAlreadyExists(tpl.data)) {
      var look = await graph('GET', wabaId + '/message_templates', { token: token, query: { name: REMINDER_TEMPLATE, fields: 'name,status,language' } });
      var found = arr(obj(look.data).data).filter(function (t) { return t && str(t.name) === REMINDER_TEMPLATE && /^en/.test(str(t.language)); })[0];
      tStatus = found ? str(found.status).toUpperCase() : 'EXISTS';
      add('template', true, 'The call reminder message was already on your account' + (found ? ' (' + tStatus.toLowerCase() + ')' : '') + '.');
    } else {
      add('template', false, 'Meta did not accept the call reminder message: ' + metaError(tpl.data, tpl.status, token));
    }
    if (tStatus) { try { await saveTemplateStatus(conn, REMINDER_TEMPLATE, { status: tStatus }); } catch (e) { /* shown on the next connect */ } }
    log('[owner-whatsapp] connected ' + maskForLog(number) + ' (waba ' + wabaId + ')' + (tStatus ? ', reminder template ' + tStatus : ', reminder template not created'));
    var shown = await loadConnection({ fresh: true }).catch(function () { return null; });
    return out(200, true, 'Connected: your WhatsApp ending ' + number.slice(-3) + ' now sends from the dashboard.', { connected: publicConnection(shown || conn) });
  }

  // POST /api/ceo/owner-whatsapp/disconnect. Clears what is stored; best-effort
  // unsubscribe. His number stays on the Cloud API until he disconnects it in
  // the WhatsApp Business app (Meta: the Deregister API cannot do it).
  async function disconnect() {
    var steps = [];
    var conn = null;
    try { conn = await connectionWithDetail(); } catch (e) { conn = null; }
    if (conn && conn.token) {
      var un = await graph('DELETE', conn.waba_id + '/subscribed_apps', { token: conn.token });
      steps.push({ step: 'unsubscribe', ok: un.ok, message: un.ok ? 'GP Link stopped listening for messages to your number.' : 'Meta did not confirm GP Link stopped listening: ' + metaError(un.data, un.status, conn.token) });
    }
    var del = await io.sb('pipeline_sync_state', 'source=in.(' + CONNECTION_SOURCE + ',' + INBOUND_SOURCE + ')', { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    forget();
    if (!del || !del.ok) return { status: 500, json: { ok: false, steps: steps, message: 'The connection could not be removed. Try again.' } };
    steps.push({ step: 'clear', ok: true, message: 'The saved connection was removed.' });
    log('[owner-whatsapp] disconnected' + (conn ? ' ' + maskForLog(conn.number) : ''));
    return { status: 200, json: { ok: true, steps: steps, message: 'Disconnected. Nothing will be sent from your own WhatsApp until you connect it again.' } };
  }

  // ── the 24-hour window ────────────────────────────────────────
  // senders: { key: ms }. One read-modify-write of the inbound row, retried on
  // the version check. Returns true when written.
  async function recordInbound(senders) {
    var keys = Object.keys(senders);
    if (!keys.length) return true;
    for (var attempt = 0; attempt < 3; attempt++) {
      var row = await readRow(INBOUND_SOURCE);
      var d = obj(row && row.detail);
      var v = Number.isInteger(d.v) ? d.v : null;
      var t = now();
      var cut = t - INBOUND_KEEP_MS;
      var map = {};
      Object.keys(obj(d.senders)).forEach(function (k) { var ms = Date.parse(str(d.senders[k])); if (Number.isFinite(ms) && ms >= cut && ms <= t + 60000) map[k] = ms; });
      keys.forEach(function (k) { var ms = senders[k]; if (Number.isFinite(ms) && ms >= cut && (!map[k] || ms > map[k])) map[k] = ms; });
      var kept = Object.keys(map).sort(function (a, b2) { return map[b2] - map[a]; }).slice(0, INBOUND_MAX_SENDERS);
      var out = {};
      kept.forEach(function (k) { out[k] = new Date(map[k]).toISOString(); });
      var nowIso = new Date(t).toISOString();
      var body = { detail: { v: (v || 0) + 1, senders: out }, updated_at: nowIso, last_run_at: nowIso, last_ok_at: nowIso };
      var r;
      if (!row) {
        r = await io.sb('pipeline_sync_state', '', { method: 'POST', headers: { Prefer: 'return=representation' }, body: [Object.assign({ source: INBOUND_SOURCE }, body)] });
      } else {
        r = await io.sb('pipeline_sync_state', 'source=eq.' + INBOUND_SOURCE + '&' + (v === null ? 'detail->>v=is.null' : 'detail->>v=eq.' + v), {
          method: 'PATCH', headers: { Prefer: 'return=representation' }, body: body
        });
      }
      if (r && r.ok && rowsOf(r).length) return true;
    }
    log('[owner-whatsapp] inbound times not saved after 3 tries (the window stays closed for those senders)');
    return false;
  }
  // When did this phone last write to his number? ISO or null. Throws when the
  // record cannot be read (the caller treats that as closed and says so).
  async function lastInboundAt(phone) {
    var k = senderKey(phone, cfg.appSecret);
    if (!k) return null;
    var row = await readRow(INBOUND_SOURCE);
    var at = str(obj(obj(row && row.detail).senders)[k]);
    var ms = Date.parse(at);
    return Number.isFinite(ms) && ms <= now() + 60000 ? new Date(ms).toISOString() : null;
  }

  // ── the webhook ───────────────────────────────────────────────
  // A signed, parsed payload. Never throws; returns a summary for the log/tests.
  async function handleWebhook(payload) {
    var p = obj(payload);
    var sum = { inbound: 0, senders: 0, ignored: 0, statuses_failed: 0, template_updates: 0, logged: [] };
    if (p.object !== 'whatsapp_business_account') { log('[owner-whatsapp] webhook for object ' + str(p.object).slice(0, 40) + ', ignored'); sum.ignored++; return sum; }
    var conn = null;
    try { conn = await loadConnection(); } catch (e) { log('[owner-whatsapp] webhook: could not read the connection, nothing recorded'); return sum; }
    var senders = {};        // key -> latest ms
    var phones = {};         // key -> '+digits' (in memory only, for the consult check)
    arr(p.entry).slice(0, 50).forEach(function (entry) {
      arr(entry && entry.changes).slice(0, 100).forEach(function (ch) {
        var field = str(ch && ch.field);
        var value = obj(ch && ch.value);
        if (field === 'messages') {
          var pnid = str(obj(value.metadata).phone_number_id);
          if (!conn || !pnid || pnid !== conn.phone_number_id) {
            sum.ignored++;
            log('[owner-whatsapp] messages for a number that is not his connected one (' + (pnid ? '…' + pnid.slice(-4) : 'none') + '), ignored');
            return;
          }
          arr(value.messages).slice(0, 500).forEach(function (m) {
            if (!m || NOT_A_MESSAGE.indexOf(str(m.type)) !== -1) return;
            var from = digits(m.from);
            var key = senderKey(from, cfg.appSecret);
            if (!key) return;
            var ts = Number(m.timestamp) * 1000;
            var t = now();
            if (!Number.isFinite(ts) || ts <= 0) ts = t;
            if (ts > t) ts = t;
            sum.inbound++;
            if (!senders[key] || ts > senders[key]) senders[key] = ts;
            phones[key] = '+' + from;
          });
          arr(value.statuses).slice(0, 500).forEach(function (s) {
            if (!s || str(s.status) !== 'failed') return;
            sum.statuses_failed++;
            var e0 = obj(arr(s.errors)[0]);
            log('[owner-whatsapp] message to ' + maskForLog(s.recipient_id) + ' failed: ' + (e0.code ? e0.code + ' ' : '') + str(e0.title || e0.message).slice(0, 120));
          });
          return;
        }
        if (field === 'message_template_status_update') {
          var name = str(value.message_template_name);
          if (!conn || name !== REMINDER_TEMPLATE || (entry && str(entry.id) && str(entry.id) !== conn.waba_id)) {
            log('[owner-whatsapp] template update for ' + (name ? name.slice(0, 60) : 'a template') + ' not ours, ignored');
            sum.ignored++;
            return;
          }
          sum.template_updates++;
          sum._template = { status: str(value.event), reason: value.reason && str(value.reason) !== 'NONE' ? str(value.reason) : null };
          return;
        }
        if (LOG_ONLY_FIELDS.indexOf(field) !== -1) {
          sum.logged.push(field);
          log('[owner-whatsapp] ' + field + ' received, nothing stored');
          return;
        }
        sum.logged.push(field || 'unknown');
        log('[owner-whatsapp] unhandled field ' + (field || 'unknown').slice(0, 60) + ', nothing stored');
      });
    });
    var keys = Object.keys(senders);
    sum.senders = keys.length;
    if (keys.length) {
      try { if (await recordInbound(senders)) log('[owner-whatsapp] ' + sum.inbound + ' inbound message(s) from ' + keys.length + ' sender(s): times recorded'); }
      catch (e) { log('[owner-whatsapp] inbound times not saved: ' + str(e && e.message).slice(0, 120)); }
    }
    if (sum._template) {
      try {
        var withDetail = await connectionWithDetail();
        if (withDetail && withDetail.phone_number_id === conn.phone_number_id) await saveTemplateStatus(withDetail, REMINDER_TEMPLATE, sum._template);
        log('[owner-whatsapp] reminder template is now ' + str(sum._template.status).slice(0, 40));
      } catch (e) { log('[owner-whatsapp] template status not saved'); }
    }
    delete sum._template;
    // A lead who replies to his own WhatsApp has replied: stop an automated
    // consult chase. Once per sender per 15 minutes per instance (his personal
    // chats are busy, and most senders are not leads).
    if (typeof io.stopConsultChaseOnReply === 'function') {
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i], t2 = now();
        if (chaseChecked[k] && t2 - chaseChecked[k] < CHASE_STOP_GAP_MS) continue;
        try { await io.stopConsultChaseOnReply(phones[k]); chaseChecked[k] = t2; }
        catch (e) { log('[owner-whatsapp] consult reply check failed: ' + str(e && e.message).slice(0, 120)); }
      }
      Object.keys(chaseChecked).forEach(function (k) { if (now() - chaseChecked[k] > CHASE_STOP_GAP_MS) delete chaseChecked[k]; });
    }
    return sum;
  }

  // ── sending from his number ───────────────────────────────────
  // Meta's 200 means ACCEPTED, not delivered: a failure later arrives as a
  // 'failed' status on the webhook (logged above).
  async function send(phone, message) {
    var conn;
    try { conn = await loadConnection(); } catch (e) { return { ok: false, error: 'the saved connection could not be read' }; }
    if (!conn || !conn.token) return { ok: false, error: 'your own WhatsApp is not connected' };
    var to = digits(phone);
    if (to.length < 8) return { ok: false, error: 'no phone number' };
    var r = await graph('POST', conn.phone_number_id + '/messages', { token: conn.token, send: true, body: Object.assign({ messaging_product: 'whatsapp', recipient_type: 'individual', to: to }, message) });
    var id = str(obj(arr(obj(r.data).messages)[0]).id);
    if (!r.ok || !id) return { ok: false, error: metaError(r.data, r.status, conn.token) };
    return { ok: true, id: id };
  }
  function sendText(m) {
    var o = obj(m);
    return send(o.phone, { type: 'text', text: { body: str(o.text), preview_url: true } });
  }
  function sendTemplate(m) {
    var o = obj(m);
    return send(o.phone, { type: 'template', template: { name: str(o.template), language: { code: 'en' },
      components: [{ type: 'body', parameters: arr(o.placeholders).map(function (t) { return { type: 'text', text: str(t) }; }) }] } });
  }

  return {
    config: cfg,
    enabled: function () { return isEnabled(cfg); },
    status: status,
    loadConnection: loadConnection,
    forget: forget,
    connect: connect,
    disconnect: disconnect,
    handshake: function (params) { return verifyHandshake(params, cfg); },
    verifySignature: function (raw, header) { return verifySignature(raw, header, cfg.appSecret); },
    handleWebhook: handleWebhook,
    recordInbound: recordInbound,
    lastInboundAt: lastInboundAt,
    sendText: sendText,
    sendTemplate: sendTemplate
  };
}

module.exports = {
  CONNECTION_SOURCE: CONNECTION_SOURCE,
  INBOUND_SOURCE: INBOUND_SOURCE,
  REMINDER_TEMPLATE: REMINDER_TEMPLATE,
  REMINDER_TEMPLATE_BODY: REMINDER_TEMPLATE_BODY,
  REMINDER_TEMPLATE_EXAMPLE: REMINDER_TEMPLATE_EXAMPLE,
  INBOUND_KEEP_MS: INBOUND_KEEP_MS,
  makeConfig: makeConfig,
  isEnabled: isEnabled,
  sealToken: sealToken,
  openToken: openToken,
  senderKey: senderKey,
  verifySignature: verifySignature,
  verifyHandshake: verifyHandshake,
  maskNumber: maskNumber,
  metaError: metaError,
  create: create
};
