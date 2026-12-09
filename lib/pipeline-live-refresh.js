'use strict';

// Live refresh of the CEO "Pipeline & money" board (owner 3 Dec 2026: "make
// sure these sections are updated every 12 hours using live email, doubletick,
// whatsapp, zoom context").
//
// Twice a day, for every doctor on the board, this module gathers what was
// actually said recently:
//   * email            — a NARROW, READ-ONLY Gmail search of one mailbox
//                        (hello@, the master archive) for that doctor;
//   * business WhatsApp — the DoubleTick chat, BOTH directions (the app's own
//                        doubletick_messages table only stores inbound);
//   * personal WhatsApp — what the WhatsApp export left on the row
//                        (last message + metadata.wa_recent);
//   * Zoom             — the AI Companion summaries on scheduled_calls (and the
//                        "Meeting assets" emails the Gmail search brings back);
// asks the model where things stand, and writes the card: status line, whether
// the doctor is waiting on the owner (and for what), the next step, the last
// message, and an expected start date when one is stated.
//
// HARD RULES
//  - Gmail is read-only: users.messages.list / messages.get only. No watch, no
//    labels, no sends, no tasks (memory hello-inbox-never-watched). Writes are
//    confined to WRITABLE_TABLES by guardedWrite.
//  - It never sends a message to anyone.
//  - The owner's own edits win: a note the owner typed (or a Done click) is
//    only replaced when something NEWER than that edit has been said. What was
//    replaced is kept in metadata.live.prev.
//  - It never moves a doctor between columns and never touches an 'agreed'
//    start date.
//
// Everything that talks to the outside world is injected, so the whole flow is
// testable without network.

var crypto = require('crypto');
var pipeline = require('./ceo-pipeline.js');
var textSafety = require('./ai-text-safety.js');

var WRITABLE_TABLES = ['pipeline_people', 'pipeline_events', 'pipeline_sync_state'];
var SYNC_SOURCE = 'live_refresh';
var ACTOR = 'live-refresh';
var DEFAULT_MAILBOX = 'hello@mygplink.com.au';
var OUR_DOMAIN = 'mygplink.com.au';

var HOUR_MS = 3600000;
var DAY_MS = 86400000;
var MIN_RECHECK_MS = 6 * HOUR_MS;      // a doctor checked this recently is skipped (the cron fires 3x per slot)
var LOOKBACK_DAYS = 45;                // how far back conversations are read
var EMAIL_CAP = 8;                     // newest emails per doctor
var EMAIL_BODY_CAP = 900;
var ZOOM_BODY_CAP = 1600;
var CHAT_CAP = 25;                     // newest chat messages per channel
var CHAT_TEXT_CAP = 400;
var SNIPPET_MAX = 160;
var CONFIDENCE_THRESHOLD = 0.6;
var WAITING_CONFIDENCE = 0.75;         // to newly mark a card "waiting on you"
var OWNER_EDIT_STAMPED_FROM_MS = Date.parse('2026-12-05T16:00:00Z');
var MAX_UNSURE_RETRIES = 3;            // re-ask about the same evidence this many times when the reading was unsure
var START_DATE_STAGES = ['signed', 'visa', 'started']; // a start date only means something once there is a deal
var CONCURRENCY = 4;
var NOTE_FIELDS = ['status_note', 'next_step', 'wait_note'];

// Senders that are never a conversation about a doctor.
var NOISE_SENDERS = [
  'xero.com', 'post.xero.com', 'gocardless.com', 'stripe.com', 'paypal.com', 'google.com', 'vercel.com',
  'anthropic.com', 'mailchimp.com', 'hubspot.com', 'canva.com', 'linkedin.com', 'facebookmail.com',
  'calendly.com', 'notifications@mygplink.com.au'
];

// ── small helpers ───────────────────────────────────────────────
function str(v) { return v == null ? '' : String(v); }
function lower(v) { return str(v).trim().toLowerCase(); }
function rowsOf(r) { return (r && r.ok && Array.isArray(r.data)) ? r.data : []; }
function toMs(v) {
  if (v == null || v === '') return NaN;
  if (typeof v === 'number') return v;
  var t = Date.parse(String(v));
  return Number.isFinite(t) ? t : NaN;
}
function oneLine(v) { return str(v).replace(/\s+/g, ' ').trim(); }
function clip(v, n) {
  var t = oneLine(v);
  if (t.length <= n) return textSafety.clipText(t, n);
  return textSafety.clipText(t, n - 1).trimEnd() + '…';
}
function meta(row) { return (row && row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) ? row.metadata : {}; }
function liveOf(row) { var l = meta(row).live; return (l && typeof l === 'object' && !Array.isArray(l)) ? l : {}; }
function digits(v) { return str(v).replace(/\D/g, ''); }
function bareName(name) {
  return oneLine(str(name).replace(/\([^)]*\)/g, ' ').replace(/^(dr\.?|doctor|prof\.?)\s+/i, ''));
}
function fmtDay(ms, tz) {
  if (!Number.isFinite(ms)) return '';
  try { return new Intl.DateTimeFormat('en-AU', { timeZone: tz || 'Australia/Sydney', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms)); }
  catch (e) { return new Date(ms).toISOString(); }
}

function guardedWrite(sb, table, query, opts) {
  if (WRITABLE_TABLES.indexOf(table) < 0) throw new Error('pipeline-live-refresh may not write to ' + table);
  return sb(table, query, opts);
}

// ── business WhatsApp (DoubleTick) ──────────────────────────────
// GET /chat-messages returns the newest messages first:
//   { messages: [{ id, messageOriginType: CUSTOMER|USER|SYSTEM, messageTime (ms),
//       message: { messageType, text } | { messageType:'template', templateMessage:{…} },
//       senderUser: { name } }] }
function collectStrings(node, out, depth) {
  if (out.length >= 12 || depth > 6 || node == null) return;
  if (typeof node === 'string') { var t = oneLine(node); if (t && !/^https?:\/\//i.test(t)) out.push(t); return; }
  if (Array.isArray(node)) { node.forEach(function (n) { collectStrings(n, out, depth + 1); }); return; }
  if (typeof node === 'object') Object.keys(node).forEach(function (k) { if (!/(^|_)(id|url|type|format|language|code)$/i.test(k)) collectStrings(node[k], out, depth + 1); });
}
function doubleTickText(m) {
  var msg = (m && m.message && typeof m.message === 'object') ? m.message : {};
  var type = lower(msg.messageType);
  if (msg.text) return oneLine(msg.text);
  if (type === 'template') {
    var parts = [];
    collectStrings(msg.templateMessage, parts, 0);
    return '[template message]' + (parts.length ? ' ' + parts.join(' ') : '');
  }
  var cap = oneLine(msg.caption || (msg[type] && msg[type].caption) || '');
  return '[' + (type || 'message') + ']' + (cap ? ' ' + cap : '');
}
function normaliseDoubleTickMessages(json, sinceMs) {
  var list = (json && Array.isArray(json.messages)) ? json.messages : [];
  var out = [];
  list.forEach(function (m) {
    var origin = str(m && m.messageOriginType).toUpperCase();
    if (origin !== 'CUSTOMER' && origin !== 'USER') return; // SYSTEM = assignment notes etc.
    var at = Number(m.messageTime);
    if (!Number.isFinite(at) || (Number.isFinite(sinceMs) && at < sinceMs)) return;
    var text = doubleTickText(m);
    if (!text) return;
    out.push({
      ch: 'business_whatsapp', id: 'dt:' + str(m.id), at: at,
      from: origin === 'CUSTOMER' ? 'them' : 'me',
      who: origin === 'CUSTOMER' ? 'Doctor' : (oneLine(m.senderUser && m.senderUser.name) || 'GP Link'),
      text: clip(text, CHAT_TEXT_CAP)
    });
  });
  out.sort(function (a, b) { return a.at - b.at; });
  return out.slice(-CHAT_CAP);
}
// deps: { fetch, baseUrl, apiKey, wabaNumber }. A number DoubleTick has never
// talked to answers 404 — that is "no chat", not an error.
async function fetchDoubleTickChat(deps, phone, sinceMs) {
  var d = deps || {};
  var num = digits(phone), waba = digits(d.wabaNumber);
  if (!d.apiKey || !d.fetch || num.length < 8 || !waba) return { items: [], skipped: true };
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, d.timeoutMs || 15000);
  try {
    var res = await d.fetch(str(d.baseUrl || 'https://public.doubletick.io').replace(/\/+$/, '') + '/chat-messages?wabaNumber=' + waba + '&customerNumber=' + num, {
      headers: { Authorization: d.apiKey, 'Content-Type': 'application/json' }, signal: controller.signal
    });
    if (res.status === 404) return { items: [] };
    if (!res.ok) return { items: [], error: 'DoubleTick HTTP ' + res.status };
    var json = await res.json();
    return { items: normaliseDoubleTickMessages(json, sinceMs) };
  } catch (e) {
    return { items: [], error: 'DoubleTick ' + str(e && e.message) };
  } finally { clearTimeout(timer); }
}

// ── email (Gmail, read-only) ────────────────────────────────────
// Search by the doctor's address when we have one, and by their full name in
// quotes (two words or more — a lone "Carlos" would match half the inbox).
function buildGmailQuery(person, lookbackDays) {
  var terms = [];
  var email = lower(person && person.email);
  if (/^[^\s@"{}()]+@[^\s@"{}()]+\.[^\s@"{}()]+$/.test(email)) terms.push('from:' + email, 'to:' + email, 'cc:' + email);
  var name = bareName(person && person.name).replace(/["{}()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.split(' ').length >= 2 && name.length >= 6) terms.push('"' + name + '"');
  if (!terms.length) return '';
  return 'newer_than:' + (lookbackDays || LOOKBACK_DAYS) + 'd {' + terms.join(' ') + '}'
    + ' -category:promotions -category:social -from:(' + NOISE_SENDERS.join(' OR ') + ')';
}
// The new part of an email: everything above the quoted reply chain.
function stripQuotedReply(body) {
  var t = str(body).replace(/\r/g, '');
  var cuts = [/\nOn [^\n]{5,120}wrote:\s*\n/, /\n-{2,}\s*Original Message\s*-{2,}/i, /\n_{5,}\s*\nFrom: /, /\nFrom: [^\n]+\nSent: /i, /\n-{2,}\s*Forwarded message\s*-{2,}/i];
  var end = t.length;
  cuts.forEach(function (re) { var m = re.exec(t); if (m && m.index > 40 && m.index < end) end = m.index; });
  return t.slice(0, end).split('\n').filter(function (l) { return !/^\s*>/.test(l); }).join('\n');
}
function emailItem(msgMeta, internalDate, person) {
  var m = msgMeta || {};
  var sender = lower(m.sender);
  var theirs = lower(person && person.email);
  var toAll = lower(m.to) + ' ' + lower(m.cc);
  var isZoom = /(^|[@.])zoom\.us$/.test(sender.split('@')[1] || '');
  var from = 'other';
  if (theirs && sender === theirs) from = 'them';
  else if (sender.split('@')[1] === OUR_DOMAIN && theirs && toAll.indexOf(theirs) !== -1) from = 'me';
  var at = Number(internalDate);
  if (!Number.isFinite(at)) at = toMs(m.date);
  var body = stripQuotedReply(m.bodyText);
  return {
    ch: isZoom ? 'zoom' : 'email', id: 'gm:' + str(m.messageId), at: at, from: from,
    who: clip((m.senderName ? m.senderName + ' ' : '') + '<' + sender + '> to ' + oneLine(m.to), 160),
    subject: clip(m.subject, 160),
    text: clip(body, isZoom ? ZOOM_BODY_CAP : EMAIL_BODY_CAP)
  };
}
async function listGmailIds(gmail, q, cap) {
  var res = await gmail.users.messages.list({ userId: 'me', q: q, maxResults: cap });
  var data = (res && res.data) || {};
  return (data.messages || []).filter(function (m) { return m && m.id; }).map(function (m) { return str(m.id); });
}
async function readGmailItems(gmail, ids, person, extractEmailMeta) {
  var out = [];
  for (var i = 0; i < ids.length; i++) {
    var got = await gmail.users.messages.get({ userId: 'me', id: ids[i], format: 'full' });
    var msg = (got && got.data) || {};
    var item = emailItem(extractEmailMeta(msg), msg.internalDate, person);
    if (Number.isFinite(item.at)) out.push(item);
  }
  return out;
}

// ── Zoom (AI Companion summaries on scheduled_calls) ────────────
function callMatchesPerson(call, person) {
  if (!call || !person) return false;
  if (person.user_id && str(call.user_id) === str(person.user_id)) return true;
  var e = lower(person.email);
  if (e && lower(call.invitee_email) === e) return true;
  var raw = (call.meeting_summary_raw && typeof call.meeting_summary_raw === 'object') ? call.meeting_summary_raw : {};
  var words = pipeline.normName(person.name).split(' ').filter(Boolean);
  if (words.length < 2) return false;
  var hay = ' ' + pipeline.normName(str(raw.meeting_topic) + ' ' + str(raw.summary_title)) + ' ';
  return hay.indexOf(' ' + words[0] + ' ') !== -1 && hay.indexOf(' ' + words[words.length - 1] + ' ') !== -1;
}
function zoomItems(calls, person, sinceMs) {
  var out = [];
  (Array.isArray(calls) ? calls : []).forEach(function (c) {
    if (!callMatchesPerson(c, person)) return;
    var at = toMs(c.completed_at);
    if (!Number.isFinite(at)) at = toMs(c.scheduled_at);
    if (!Number.isFinite(at)) at = toMs(c.summary_saved_at);
    if (!Number.isFinite(at) || at < sinceMs) return;
    var raw = (c.meeting_summary_raw && typeof c.meeting_summary_raw === 'object') ? c.meeting_summary_raw : {};
    var next = Array.isArray(raw.next_steps) ? raw.next_steps.map(oneLine).filter(Boolean) : [];
    var body = oneLine(raw.summary_overview) || oneLine(c.meeting_summary);
    if (!body) return;
    out.push({
      ch: 'zoom', id: 'call:' + str(c.id) + ':' + str(c.summary_saved_at), at: at, from: 'other',
      who: 'Zoom ' + (str(c.meeting_kind) || 'meeting') + ' summary' + (c.practice_name ? ' with ' + oneLine(c.practice_name) : ''),
      text: clip(body + (next.length ? ' Next steps: ' + next.join('; ') : ''), ZOOM_BODY_CAP)
    });
  });
  return out;
}

// ── personal WhatsApp (what the export left on the rows) ────────
// metadata.wa_recent: [{ t: ISO, from: 'me'|'them', text }] (lib/whatsapp-export-import.js).
function whatsappItems(rows, sinceMs) {
  var out = [];
  (Array.isArray(rows) ? rows : []).forEach(function (r) {
    if (lower(r.source) !== 'whatsapp_personal') return;
    var recent = meta(r).wa_recent;
    var had = false;
    if (Array.isArray(recent)) recent.forEach(function (m) {
      var at = toMs(m && m.t);
      if (!Number.isFinite(at) || at < sinceMs || !oneLine(m.text)) return;
      had = true;
      out.push({ ch: 'whatsapp', id: 'wa:' + str(r.id) + ':' + at, at: at, from: lower(m.from) === 'me' ? 'me' : 'them', who: lower(m.from) === 'me' ? 'Khaleed' : 'Doctor', text: clip(m.text, CHAT_TEXT_CAP) });
    });
    var lastAt = toMs(r.last_message_at);
    // The row's last message is personal WhatsApp only while the export wrote
    // it; once this job has put a DoubleTick or email message there
    // (live.last_message) it is not WhatsApp evidence any more.
    var lm = liveOf(r).last_message;
    var ours = !!lm && toMs(lm.at) === lastAt;
    if (!had && !ours && Number.isFinite(lastAt) && lastAt >= sinceMs && oneLine(r.last_message_snippet)) {
      out.push({ ch: 'whatsapp', id: 'wa:' + str(r.id) + ':' + lastAt, at: lastAt, from: lower(r.last_message_from) === 'me' ? 'me' : 'them', who: lower(r.last_message_from) === 'me' ? 'Khaleed' : 'Doctor', text: clip(r.last_message_snippet, CHAT_TEXT_CAP) });
    }
  });
  out.sort(function (a, b) { return a.at - b.at; });
  return out.slice(-CHAT_CAP);
}

// A fingerprint of WHICH messages exist (ids + times), so an unchanged doctor
// costs no model call and no email body reads.
function hashEvidence(ids) {
  return crypto.createHash('sha1').update(ids.slice().sort().join('|')).digest('hex').slice(0, 20);
}

// When the owner last touched the card by hand: a Done / note / stage event
// that this job did not write, or a hand edit of the notes
// (metadata.owner_edit_at, stamped by POST /api/ceo/pipeline/person). Rows that
// predate the stamp fall back to updated_at until the first live refresh.
function ownerTouchAt(row, events) {
  var best = NaN;
  var put = function (t) { if (Number.isFinite(t) && (!Number.isFinite(best) || t > best)) best = t; };
  (Array.isArray(events) ? events : []).forEach(function (e) {
    if (lower(e.created_by) === ACTOR) return;
    if (['done', 'note', 'stage'].indexOf(str(e.kind)) === -1) return;
    put(toMs(e.created_at));
  });
  put(toMs(meta(row).owner_edit_at));
  // Rows from before owner edits were stamped (owner_edit_at began on
  // 5 Dec 2026): updated_at stood for "the owner last wrote this" then. Since
  // then the WhatsApp sync and this job move updated_at too, so it is only
  // trusted up to the cut-over. (Trusting it after that made every synced
  // card look freshly hand-edited, and nothing was ever written to it.)
  if (!Number.isFinite(best) && row) {
    var made = toMs(row.created_at), upd = toMs(row.updated_at);
    if (Number.isFinite(upd) && (!Number.isFinite(made) || made < OWNER_EDIT_STAMPED_FROM_MS)) put(Math.min(upd, OWNER_EDIT_STAMPED_FROM_MS));
  }
  return best;
}

// ── the model ───────────────────────────────────────────────────
var SYSTEM_PROMPT = [
  'You keep the pipeline board of GP Link, a small Australian recruitment agency that places overseas GPs (doctors) with Australian medical practices. The owner, Khaleed, runs it alone and is not technical.',
  'You are given ONE doctor\'s card as it stands, then the recent conversations about that doctor from four places: personal WhatsApp, business WhatsApp, email (the hello@ mailbox) and Zoom meeting summaries.',
  '"me" lines were sent by GP Link (Khaleed or his team). "them" lines were sent by the doctor. "other" lines are a practice, an agent, a government body or an automatic notice.',
  'A line that is only "[call]" is a phone call in the WhatsApp log (from "them" = the doctor rang, from "me" = Khaleed rang); it does not say whether it was answered. "[document]", "[image]" or "[voice note]" is an attachment with no words.',
  'The "Status shown" on the card may be weeks old and wrong. When the conversations are newer than it, describe what the conversations show now.',
  'Work out where things stand right now and what Khaleed should do next. Use ONLY what is in the evidence. Never guess, never invent a date or a name.',
  'Automatic emails (booking confirmations, reminders, receipts) are not replies from a person. An email that merely mentions the doctor in a list is weak evidence.',
  'If the evidence looks like it is about a different person with a similar name, set confidence to 0.',
  'Write for a busy owner: plain everyday words, no jargon, no em dashes. Write dates like "2 Dec".',
  'Halekulani Medical Centre is the owner\'s family practice: never suggest chasing it for money.',
  'Reply with ONLY a JSON object, no prose, with exactly these keys:',
  '{"status_note": string|null, "ball_with": "gp_link"|"doctor"|"practice"|"third_party"|"nobody", "waiting_on_owner": true|false, "wait_note": string|null, "next_step": string|null, "expected_start": {"date": "YYYY-MM-DD", "quote": string}|null, "why": string, "confidence": number 0-1}',
  'status_note: one short sentence (at most 110 characters) saying where this doctor is now, with the date of the latest thing that happened. null when the conversations add nothing to the card\'s current status.',
  'ball_with: decide this FIRST. Whose move is it right now? "gp_link" when somebody is waiting for GP Link to answer or deliver; "doctor" when GP Link asked the doctor for something (a CV, passports, a reply, a decision) and the doctor has not come back; "practice" or "third_party" when a practice, visa agent or regulator has to act next; "nobody" when nothing is pending. Example: GP Link asked the doctor for passport photos on 8 Nov and she has not replied: ball_with is "doctor", waiting_on_owner is false, next_step is "Chase her for passports".',
  'waiting_on_owner: must be true exactly when ball_with is "gp_link". True ONLY when somebody is waiting for GP Link: the doctor or a practice asked or sent something that GP Link has not answered, or GP Link promised something it has not yet delivered, or an official notice needs GP Link to act. A doctor saying thanks or ok needs no reply.',
  'waiting_on_owner is FALSE when GP Link sent the last message and is waiting for the doctor or the practice to answer, choose, or send something (a CV, a passport, a decision). Chasing someone who has gone quiet is a next_step, not waiting_on_owner.',
  'wait_note: when waiting_on_owner is true, what they are waiting for and since when (at most 90 characters), e.g. "Asked 23 Nov if AHPRA is granted, no reply". Otherwise null.',
  'next_step: the ONE next action for Khaleed, verb first, at most 40 characters, e.g. "Reply to her", "Send the Zoom link", "Chase the practice". null when nothing in the evidence changes the current next step.',
  'expected_start: ONLY when the doctor, the practice or a contract states the planned or confirmed date this doctor will start work at the practice; "quote" is the exact words, at most 20 words. A hope, a rough window ("March to April"), a suggestion made by GP Link, or a visa or exam date is NOT a start date. If only a month is given, use the 1st. Otherwise null.',
  'why: at most 140 characters, the evidence your update rests on, naming the channel and date, e.g. "WhatsApp 2 Dec: she will send her CV tonight".',
  'confidence: how sure you are that the evidence is about this doctor and that your reading is right.'
].join('\n');

var CH_LABEL = { whatsapp: 'Personal WhatsApp', business_whatsapp: 'Business WhatsApp', email: 'Email', zoom: 'Zoom' };

function buildPrompt(person, row, items, opts) {
  var o = opts || {};
  var tz = o.tz || 'Australia/Sydney';
  var m = meta(row);
  var card = [
    'Today: ' + fmtDay(o.nowMs, tz) + ' (' + tz + ')',
    '',
    'THE CARD',
    'Doctor: ' + oneLine(person.name),
    'Column: ' + str(person.stage),
    person.practice ? 'Practice: ' + oneLine(person.practice) : '',
    'Status shown: ' + (oneLine(person.status) || '(none)'),
    'Waiting-on-you note shown: ' + (oneLine(person.wait) || '(none)'),
    'Next step shown: ' + (oneLine(person.next) || '(none)'),
    person.money ? 'Money: ' + oneLine(person.money) : '',
    m.expected_start ? 'Expected start on file: ' + str(m.expected_start) + ' (' + (lower(m.expected_start_basis) === 'agreed' ? 'agreed with the practice' : 'an estimate') + ')' : '',
    Number.isFinite(o.ownerTouchAt) ? 'Khaleed last edited this card by hand: ' + fmtDay(o.ownerTouchAt, tz) : ''
  ].filter(function (l, i) { return l !== '' || i === 1; });
  var lines = items.slice().sort(function (a, b) { return a.at - b.at; }).map(function (it) {
    return '[' + fmtDay(it.at, tz) + '] ' + (CH_LABEL[it.ch] || it.ch) + ' | ' + it.from + ' | ' + oneLine(it.who) + (it.subject ? ' | Subject: ' + it.subject : '') + '\n' + it.text;
  });
  return textSafety.stripLoneSurrogates(card.join('\n') + '\n\nCONVERSATIONS (oldest first)\n\n' + lines.join('\n\n'));
}

function cleanText(v, max) {
  var s = oneLine(v).replace(/\s*[—–]\s*/g, ', ');
  if (!s || /^(null|none|unknown|n\/a)$/i.test(s)) return null;
  return clip(s, max);
}
function validIsoDate(v) {
  var s = str(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  var t = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
}
// Returns a normalised verdict, or null when the reply is not usable JSON.
function parseVerdict(text) {
  var raw = str(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  var start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  var obj;
  try { obj = JSON.parse(raw.slice(start, end + 1)); } catch (e) { return null; }
  if (!obj || typeof obj !== 'object' || typeof obj.waiting_on_owner !== 'boolean') return null;
  var conf = Number(obj.confidence);
  // The model says whose move it is before it says "waiting on you"; when the
  // two disagree, the explicit answer wins (it only turns a card red when the
  // move really is GP Link's).
  var ball = lower(obj.ball_with);
  if (ball) obj.waiting_on_owner = obj.waiting_on_owner === true && ball === 'gp_link';
  var es =(obj.expected_start && typeof obj.expected_start === 'object') ? obj.expected_start : null;
  var esDate = es ? validIsoDate(es.date) : null;
  var esQuote = es ? cleanText(es.quote, 200) : null;
  return {
    status_note: cleanText(obj.status_note, 140),
    waiting_on_owner: obj.waiting_on_owner,
    wait_note: obj.waiting_on_owner ? cleanText(obj.wait_note, 120) : null,
    next_step: cleanText(obj.next_step, 60),
    expected_start: esDate && esQuote ? { date: esDate, quote: esQuote } : null,
    why: cleanText(obj.why, 200) || '',
    confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0
  };
}

// Raw Messages API call — the app's convention (fetch + a pinned model id from
// env; no `temperature`, thinking off so max_tokens is all answer).
function createAnthropicReader(cfg) {
  var c = cfg || {};
  var doFetch = c.fetch || (typeof fetch === 'function' ? fetch : null);
  return async function read(userText) {
    if (!c.apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
    if (!doFetch) throw new Error('fetch unavailable');
    if (c.checkBudget && !(await c.checkBudget())) throw new Error('Daily AI budget reached');
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, c.timeoutMs || 45000);
    try {
      var res = await doFetch(c.url || 'https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: controller.signal,
        headers: { 'x-api-key': c.apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: c.model, max_tokens: 700, thinking: { type: 'disabled' }, system: SYSTEM_PROMPT, messages: [{ role: 'user', content: userText }] })
      });
      var data = await res.json();
      if (data && data.usage && c.recordSpend) {
        try { c.recordSpend(data.usage.input_tokens || 0, data.usage.output_tokens || 0, data.usage.cache_read_input_tokens || 0, data.usage.cache_creation_input_tokens || 0); } catch (e) { /* spend tracking never fails a refresh */ }
      }
      if (!res.ok || (data && data.error)) throw new Error('AI service error: ' + ((data && data.error && data.error.message) || ('HTTP ' + res.status)));
      if (data && data.stop_reason === 'refusal') return '';
      var block = (data && Array.isArray(data.content)) ? data.content.find(function (b) { return b && b.type === 'text'; }) : null;
      return block ? str(block.text) : '';
    } finally { clearTimeout(timer); }
  };
}

// ── what a verdict changes on the row (pure) ────────────────────
// row: the pipeline_people row (or a blank one about to be created).
// ctx: { stage (the card's column), items, hash, counts, nowMs, ownerTouchAt, verdict|null }
// Returns { patch, changed: [field…] } — patch always carries metadata.live
// (so "checked" is recorded) and may carry the card fields.
function planPatch(row, ctx) {
  var c = ctx || {};
  var r = row || {};
  var nowIso = new Date(c.nowMs).toISOString();
  var items = Array.isArray(c.items) ? c.items : [];
  var prevLive = liveOf(r);
  var wrote = Object.assign({}, (prevLive.wrote && typeof prevLive.wrote === 'object') ? prevLive.wrote : {});
  var prev = Object.assign({}, (prevLive.prev && typeof prevLive.prev === 'object') ? prevLive.prev : {});
  var patch = {};
  var changed = [];
  var newestAt = items.reduce(function (mx, it) { return Number.isFinite(it.at) && it.at > mx ? it.at : mx; }, 0) || NaN;
  var set = function (field, value) {
    if ((r[field] == null ? null : r[field]) === (value == null ? null : value)) { wrote[field] = value; return; }
    if (!Object.prototype.hasOwnProperty.call(prev, field) || wrote[field] !== r[field]) prev[field] = r[field] == null ? null : r[field];
    patch[field] = value; wrote[field] = value; changed.push(field);
  };

  // 1. The last message across WhatsApp (both numbers) and direct email — a
  //    fact, not a judgement, so it never waits on the model.
  var twoWay = items.filter(function (it) { return (it.from === 'them' || it.from === 'me') && it.ch !== 'zoom'; }).sort(function (a, b) { return a.at - b.at; });
  var lastMsg = twoWay[twoWay.length - 1] || null;
  var haveAt = toMs(r.last_message_at);
  if (lastMsg && (!Number.isFinite(haveAt) || lastMsg.at > haveAt)) {
    patch.last_message_at = new Date(lastMsg.at).toISOString();
    patch.last_message_from = lastMsg.from;
    patch.last_message_snippet = clip(lastMsg.text, SNIPPET_MAX) || null;
    changed.push('last_message');
  }

  // 2. The model's reading, where it is confident and the owner's own edit is
  //    not newer than everything that was said.
  var v = c.verdict || null;
  var confident = !!v && v.confidence >= CONFIDENCE_THRESHOLD;
  var touch = c.ownerTouchAt;
  var newer = !Number.isFinite(touch) || (Number.isFinite(newestAt) && newestAt > touch);
  var may = function (field) {
    var cur = r[field];
    if (cur == null || str(cur).trim() === '') return true;
    if (Object.prototype.hasOwnProperty.call(wrote, field) && wrote[field] === cur) return true; // still what this job wrote
    return newer;
  };
  var live = Object.assign({}, prevLive, { checked_at: nowIso, hash: c.hash, sources: c.counts || {}, newest_evidence_at: Number.isFinite(newestAt) ? new Date(newestAt).toISOString() : null });
  if (patch.last_message_at) live.last_message = { at: patch.last_message_at, ch: lastMsg.ch };
  if (confident) {
    if (v.status_note && may('status_note')) set('status_note', v.status_note);
    // A card still waiting for the owner's Confirm click on an email find keeps
    // its "Confirm the placement" step.
    var awaitingConfirm = r.needs_confirm === true && !r.confirmed_at;
    if (v.next_step && !awaitingConfirm && may('next_step')) set('next_step', v.next_step);
    var mayWait = newer || (Object.prototype.hasOwnProperty.call(wrote, 'waiting_on_owner') && wrote.waiting_on_owner === (r.waiting_on_owner === true));
    // Turning a card red ("waiting on you") needs a surer reading than a status line.
    if (v.waiting_on_owner && v.confidence < WAITING_CONFIDENCE && r.waiting_on_owner !== true) mayWait = false;
    var lastAt = toMs(patch.last_message_at || r.last_message_at);
    var lastFrom = patch.last_message_from || r.last_message_from;
    // A red card is only switched off when GP Link really did speak last. The
    // model's opinion alone never removes "waiting on you".
    if (!v.waiting_on_owner && r.waiting_on_owner === true && lastFrom !== 'me') mayWait = false;
    if (mayWait) {
      set('waiting_on_owner', v.waiting_on_owner);
      set('wait_note', v.waiting_on_owner ? (v.wait_note || null) : null);
    }
    // "They sent the last message but it needs no reply" (a thank-you): the
    // board's own unanswered-message rule reads this and stays quiet.
    if (!v.waiting_on_owner && v.confidence >= WAITING_CONFIDENCE && lastFrom === 'them' && Number.isFinite(lastAt)) live.no_reply_needed_at = new Date(lastAt).toISOString();
    else if (v.waiting_on_owner) delete live.no_reply_needed_at;
    live.why = v.why || null;
    live.confidence = v.confidence;
    delete live.unsure;
  } else if (v && c.hash) {
    // An unsure reading is not the last word: forget the fingerprint so the
    // same evidence is read again next run (a few times, then let it rest).
    var tries = (prevLive.unsure && prevLive.unsure.hash === c.hash) ? Number(prevLive.unsure.n) || 0 : 0;
    if (tries < MAX_UNSURE_RETRIES) { live.unsure = { hash: c.hash, n: tries + 1 }; live.hash = null; }
  }

  // 3. Expected start: only a stated date, never over an 'agreed' one, and
  //    never over a date the owner typed after the evidence.
  var m = Object.assign({}, meta(r));
  // About to replace a personal-WhatsApp row's last message with one from
  // another channel: keep the WhatsApp line (it is the only copy) so it is
  // still read next time.
  if (patch.last_message_at && lower(r.source) === 'whatsapp_personal' && !Array.isArray(m.wa_recent) && Number.isFinite(haveAt) && oneLine(r.last_message_snippet)
      && !(prevLive.last_message && toMs(prevLive.last_message.at) === haveAt)) {
    m.wa_recent = [{ t: new Date(haveAt).toISOString(), from: lower(r.last_message_from) === 'me' ? 'me' : 'them', text: oneLine(r.last_message_snippet) }];
  }
  if (confident && v.expected_start && START_DATE_STAGES.indexOf(str(c.stage)) !== -1 && v.expected_start.date >= nowIso.slice(0, 10) && v.expected_start.date !== str(m.expected_start)) {
    var mine = lower(m.expected_start_set_by) === ACTOR;
    var setAt = toMs(m.expected_start_set_at);
    var ok = !m.expected_start || mine || (lower(m.expected_start_basis) !== 'agreed' && Number.isFinite(newestAt) && (!Number.isFinite(setAt) || newestAt > setAt));
    if (ok) {
      if (m.expected_start && !mine) prev.expected_start = { date: m.expected_start, basis: m.expected_start_basis || null, set_by: m.expected_start_set_by || null };
      m.expected_start = v.expected_start.date;
      m.expected_start_basis = 'estimated';
      m.expected_start_set_at = nowIso;
      m.expected_start_set_by = ACTOR;
      m.expected_start_note = clip('They said: "' + v.expected_start.quote + '"', 240);
      changed.push('expected_start');
    }
  }

  var cardChanged = changed.filter(function (f) { return f !== 'last_message'; });
  if (cardChanged.length) live.at = nowIso;
  live.wrote = wrote;
  live.prev = prev;
  m.live = live;
  patch.metadata = m;
  return { patch: patch, changed: changed };
}

function eventText(changed, verdict) {
  var names = { status_note: 'status', next_step: 'next step', waiting_on_owner: 'waiting on you', wait_note: 'waiting note', expected_start: 'start date' };
  var what = changed.filter(function (f) { return names[f]; }).map(function (f) { return names[f]; });
  return clip('Live update (' + what.join(', ') + ')' + (verdict && verdict.why ? ': ' + verdict.why : ''), 480);
}

// ── contact details the board does not carry ────────────────────
// A WhatsApp-only doctor has no email on the board; their enquiry often does.
function enrichContact(person, enquiries) {
  var out = { email: lower(person.email), phone: str(person.phone) };
  if (out.email && digits(out.phone).length >= 8) return out;
  var hits = (Array.isArray(enquiries) ? enquiries : []).filter(function (e) { return pipeline.namesMatch(e.name, person.name); });
  var emails = {}, phones = {};
  hits.forEach(function (e) { if (lower(e.email)) emails[lower(e.email)] = true; if (digits(e.phone).length >= 8) phones[digits(e.phone)] = str(e.phone); });
  // Only when the name points at ONE address / number: two doctors can share a name.
  if (!out.email && Object.keys(emails).length === 1) out.email = Object.keys(emails)[0];
  if (digits(out.phone).length < 8 && Object.keys(phones).length === 1) out.phone = phones[Object.keys(phones)[0]];
  return out;
}

async function readSyncState(sb) {
  return rowsOf(await sb('pipeline_sync_state', 'select=*&source=eq.' + SYNC_SOURCE + '&limit=1'))[0] || null;
}
async function writeSyncState(sb, patch) {
  return guardedWrite(sb, 'pipeline_sync_state', 'on_conflict=source', {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: [Object.assign({ source: SYNC_SOURCE, updated_at: new Date().toISOString() }, patch)]
  });
}

async function runPool(list, size, worker) {
  var i = 0;
  var runners = [];
  var next = async function () { while (i < list.length) { var mine = list[i++]; await worker(mine); } };
  for (var k = 0; k < Math.max(1, Math.min(size, list.length)); k++) runners.push(next());
  await Promise.all(runners);
}

// ── one doctor ──────────────────────────────────────────────────
async function refreshPerson(d, person, shared) {
  var sb = d.sb;
  var nowMs = shared.nowMs;
  var sinceMs = nowMs - LOOKBACK_DAYS * DAY_MS;
  var rows = shared.rowsByPerson[person.id] || [];
  var row = rows[0] || null;
  var contact = enrichContact(person, shared.enquiries);
  var who = { name: person.name, email: contact.email, user_id: person.user_id };
  var notes = [];

  var wa = whatsappItems(rows, sinceMs);
  var zoom = zoomItems(shared.calls, who, sinceMs);
  var dt = { items: [] };
  if (d.doubletick) {
    dt = await fetchDoubleTickChat(d.doubletick, contact.phone, sinceMs);
    if (dt.error) notes.push(dt.error);
  }
  var gmailIds = [];
  var q = d.gmail ? buildGmailQuery(who, LOOKBACK_DAYS) : '';
  if (q) {
    try { gmailIds = await listGmailIds(d.gmail, q, EMAIL_CAP); }
    catch (e) { notes.push('Gmail ' + str(e && e.message)); }
  }

  var ids = wa.map(function (i) { return i.id; }).concat(zoom.map(function (i) { return i.id; }), dt.items.map(function (i) { return i.id; }), gmailIds.map(function (i) { return 'gm:' + i; }));
  var counts = { whatsapp: wa.length, business_whatsapp: dt.items.length, email: gmailIds.length, zoom: zoom.length };
  if (!ids.length) return { state: 'no_evidence', notes: notes };
  var hash = hashEvidence(ids);
  var prevLive = liveOf(row);
  var nowIso = new Date(nowMs).toISOString();
  if (row && prevLive.hash === hash && !d.rethink) {
    var m0 = Object.assign({}, meta(row));
    m0.live = Object.assign({}, prevLive, { checked_at: nowIso });
    await guardedWrite(sb, 'pipeline_people', 'id=eq.' + encodeURIComponent(row.id), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { metadata: m0 } });
    return { state: 'unchanged', counts: counts, notes: notes };
  }

  var emails = [];
  if (gmailIds.length) {
    try { emails = await readGmailItems(d.gmail, gmailIds, who, d.extractEmailMeta); }
    catch (e) { notes.push('Gmail read ' + str(e && e.message)); }
  }
  var items = wa.concat(dt.items, emails, zoom).filter(function (i) { return Number.isFinite(i.at) && i.at >= sinceMs; });
  counts.email = emails.filter(function (i) { return i.ch === 'email'; }).length;
  counts.zoom = zoom.length + emails.filter(function (i) { return i.ch === 'zoom'; }).length;

  var touch = ownerTouchAt(row, shared.eventsByRow[row ? str(row.id) : ''] || []);
  var verdict = null;
  if (items.length && typeof d.read === 'function') {
    var reply = await d.read(buildPrompt(person, row, items, { nowMs: nowMs, tz: shared.tz, ownerTouchAt: touch }));
    verdict = parseVerdict(reply);
    if (!verdict) notes.push('model reply unreadable');
  }
  var plan = planPatch(row || {}, { stage: person.stage, items: items, hash: verdict ? hash : null, counts: counts, nowMs: nowMs, ownerTouchAt: touch, verdict: verdict });

  var rowId = row ? str(row.id) : '';
  if (!row) {
    // A doctor the app knows about with no board row yet: make the row that
    // carries the notes. 'warm' is the lowest stage, so it never moves them.
    if (!person.user_id) return { state: 'no_row', counts: counts, notes: notes };
    var ins = await guardedWrite(sb, 'pipeline_people', '', {
      method: 'POST', headers: { Prefer: 'return=representation' },
      body: [Object.assign({ name: person.name, email: person.email || null, phone: person.phone || null, user_id: person.user_id, source: 'app', stage: 'warm' }, plan.patch)]
    });
    var made = rowsOf(ins)[0];
    if (!made) throw new Error('could not create the board row');
    rowId = str(made.id);
  } else {
    var up = await guardedWrite(sb, 'pipeline_people', 'id=eq.' + encodeURIComponent(rowId), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: Object.assign({ updated_at: nowIso }, plan.patch) });
    if (!up || !up.ok) throw new Error('could not save the card');
  }
  var cardChanged = plan.changed.filter(function (f) { return f !== 'last_message'; });
  if (cardChanged.length) {
    await guardedWrite(sb, 'pipeline_events', '', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: [{ person_id: rowId, kind: 'note', text: eventText(cardChanged, verdict), created_by: ACTOR }] });
  }
  return { state: cardChanged.length ? 'updated' : (plan.changed.length ? 'message_only' : 'checked'), counts: counts, changed: plan.changed, notes: notes, name: person.name };
}

// ── the run ─────────────────────────────────────────────────────
// deps: { sb, loadBoard() → { board, rows, events }, gmail, extractEmailMeta,
//         doubletick: { fetch, baseUrl, apiKey, wabaNumber }, read(userText),
//         nowMs, tz, timeBudgetMs, onlyIds, log,
//         force   — check everyone now, even those checked in the last 6 hours;
//         rethink — ask the model again even when no new message has arrived }
async function runPipelineLiveRefresh(deps) {
  var d = deps || {};
  var sb = d.sb;
  var nowMs = Number.isFinite(d.nowMs) ? d.nowMs : Date.now();
  var startMs = Date.now();
  var budget = d.timeBudgetMs || 230000;
  var log = d.log || function () {};
  var nowIso = new Date(nowMs).toISOString();
  var detail = { people: 0, due: 0, checked: 0, updated: 0, unchanged: 0, no_evidence: 0, remaining: 0, errors: 0, sources: { whatsapp: 0, business_whatsapp: 0, email: 0, zoom: 0 }, channels: { email: !!d.gmail, business_whatsapp: !!(d.doubletick && d.doubletick.apiKey), zoom: true, whatsapp: true }, updated_names: [] };

  var prev = null;
  try { prev = await readSyncState(sb); } catch (e) { prev = null; }
  try { await writeSyncState(sb, { last_run_at: nowIso }); } catch (e) { /* freshness only */ }

  try {
    var loaded = await d.loadBoard();
    var board = loaded && loaded.board;
    if (!board || !Array.isArray(board.people)) throw new Error('Could not read the board.');
    var rowById = {};
    (loaded.rows || []).forEach(function (r) { rowById[str(r.id)] = r; });
    var eventsByRow = {};
    (loaded.events || []).forEach(function (e) { var k = str(e.person_id); if (k) (eventsByRow[k] = eventsByRow[k] || []).push(e); });
    var people = board.people.filter(function (p) { return p && p.name && !/^find-/.test(str(p.id)); });
    if (Array.isArray(d.onlyIds) && d.onlyIds.length) people = people.filter(function (p) { return d.onlyIds.indexOf(p.id) !== -1; });
    detail.people = people.length;

    // The board row(s) behind each card: the primary row first, then any other
    // row for the same person (same user, phone or name) so a personal-WhatsApp
    // row's messages are read even when an app row leads.
    var rowsByPerson = {};
    people.forEach(function (p) {
      var list = [];
      if (p.row_id && rowById[p.row_id]) list.push(rowById[p.row_id]);
      (loaded.rows || []).forEach(function (r) {
        if (list.indexOf(r) !== -1 || r.archived_at) return;
        var same = (p.user_id && str(r.user_id) === str(p.user_id)) ||
          (pipeline.phoneKey(p.phone) && pipeline.phoneKey(r.phone) === pipeline.phoneKey(p.phone)) ||
          (pipeline.normName(r.name) && pipeline.normName(r.name) === pipeline.normName(p.name));
        if (same) list.push(r);
      });
      rowsByPerson[p.id] = list;
    });

    var checkedAt = function (p) { var r = (rowsByPerson[p.id] || [])[0]; var t = toMs(liveOf(r).checked_at); return Number.isFinite(t) ? t : 0; };
    var due = people.filter(function (p) { return d.force || (nowMs - checkedAt(p)) >= MIN_RECHECK_MS; })
      .sort(function (a, b) { return checkedAt(a) - checkedAt(b); });
    detail.due = due.length;

    var sinceIso = new Date(nowMs - LOOKBACK_DAYS * DAY_MS).toISOString();
    var shared = {
      nowMs: nowMs, tz: d.tz || board.tz || 'Australia/Sydney', rowsByPerson: rowsByPerson, eventsByRow: eventsByRow,
      calls: rowsOf(await sb('scheduled_calls', 'select=id,user_id,invitee_email,meeting_kind,practice_name,scheduled_at,completed_at,summary_saved_at,meeting_summary,meeting_summary_raw&meeting_summary=not.is.null&summary_saved_at=gte.' + encodeURIComponent(sinceIso) + '&order=summary_saved_at.desc&limit=300')),
      enquiries: rowsOf(await sb('site_enquiries', 'select=name,email,phone&order=created_at.desc&limit=5000'))
    };

    var done = 0;
    await runPool(due, CONCURRENCY, async function (p) {
      if (Date.now() - startMs > budget) return;
      try {
        var out = await refreshPerson(d, p, shared);
        done++;
        detail.checked++;
        if (out.state === 'updated') { detail.updated++; if (detail.updated_names.length < 40) detail.updated_names.push(str(p.name).slice(0, 80)); }
        else if (out.state === 'unchanged') detail.unchanged++;
        else if (out.state === 'no_evidence' || out.state === 'no_row') detail.no_evidence++;
        if (out.counts) Object.keys(detail.sources).forEach(function (k) { detail.sources[k] += Number(out.counts[k]) || 0; });
        (out.notes || []).forEach(function (n) { log('[pipeline-refresh] ' + str(p.name) + ': ' + n); });
        if ((out.notes || []).length) detail.warnings = (detail.warnings || 0) + out.notes.length;
      } catch (e) {
        done++;
        detail.errors++;
        log('[pipeline-refresh] ' + str(p.name) + ' failed: ' + str(e && e.message));
      }
    });
    detail.remaining = Math.max(0, due.length - done);
    var prevDetail = (prev && prev.detail && typeof prev.detail === 'object') ? prev.detail : {};
    // A run with nothing due (the 2nd and 3rd firing of a slot) keeps the last real run's numbers.
    var keep = due.length === 0 && prevDetail.last_full;
    detail.last_full = keep ? prevDetail.last_full : { at: nowIso, checked: detail.checked, updated: detail.updated, sources: detail.sources };
    await writeSyncState(sb, {
      last_run_at: nowIso, last_ok_at: nowIso,
      last_error: detail.errors ? (detail.errors + ' doctor(s) could not be checked; they will be retried.') : null,
      detail: detail
    });
    return { ok: true, detail: detail };
  } catch (err) {
    var message = str(err && err.message) || 'Refresh failed';
    try { await writeSyncState(sb, { last_run_at: nowIso, last_error: message.slice(0, 500), detail: detail }); } catch (e) { /* nothing more to do */ }
    log('[pipeline-refresh] failed: ' + message);
    return { ok: false, error: message, detail: detail };
  }
}

module.exports = {
  WRITABLE_TABLES: WRITABLE_TABLES,
  SYNC_SOURCE: SYNC_SOURCE,
  ACTOR: ACTOR,
  DEFAULT_MAILBOX: DEFAULT_MAILBOX,
  MIN_RECHECK_MS: MIN_RECHECK_MS,
  LOOKBACK_DAYS: LOOKBACK_DAYS,
  CONFIDENCE_THRESHOLD: CONFIDENCE_THRESHOLD,
  SYSTEM_PROMPT: SYSTEM_PROMPT,
  normaliseDoubleTickMessages: normaliseDoubleTickMessages,
  fetchDoubleTickChat: fetchDoubleTickChat,
  buildGmailQuery: buildGmailQuery,
  stripQuotedReply: stripQuotedReply,
  emailItem: emailItem,
  zoomItems: zoomItems,
  whatsappItems: whatsappItems,
  hashEvidence: hashEvidence,
  ownerTouchAt: ownerTouchAt,
  buildPrompt: buildPrompt,
  parseVerdict: parseVerdict,
  planPatch: planPatch,
  enrichContact: enrichContact,
  createAnthropicReader: createAnthropicReader,
  runPipelineLiveRefresh: runPipelineLiveRefresh,
  _guardedWrite: guardedWrite
};
