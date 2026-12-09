'use strict';

// Which doctor is an invoice for, when Xero names nobody on it?
// (owner 9 Dec 2026, looking at "$12,375 No doctor named ... Second 50% after
// INV-852: no doctor named on the invoice": "the AI agent has all the
// connections it needs to establish the name of the doctor even though he is
// not on the app, e.g. email conversations. Ensure the AI agent stays on top
// of this for all GPs and future GPs.")
//
// The Xero sync reads a doctor's name only off the invoice's own text
// (lib/xero.js). When the text names nobody, nothing ever linked the invoice to
// a doctor, so the forecast had no start date for the second 50%. This module
// is a step of the 12-hourly live refresh (lib/pipeline-live-refresh.js). For
// each such invoice that still matters (unpaid, or a first 50% whose second
// 50% is still to come) it gathers, narrowly and capped:
//   * the invoice itself;
//   * email: ONE read-only Gmail search of hello@ for the exact invoice number
//     or the exact payer name, in a window around the invoice date;
//   * doctors on the board whose practice looks like the payer, and signed
//     contracts the email scan found for a practice like the payer;
//   * stored personal-WhatsApp chats, inbound business WhatsApp and Zoom
//     summaries that mention the payer or the invoice number;
// asks the model who the invoice is for, and when it is sure (0.75 or more):
//   * links the invoice to the doctor's board row (xero_invoices.pipeline_person_id,
//     the one column the Xero sync never wipes and the board reads first), or
//   * when the doctor is not on the board at all, adds them (stage 'signed',
//     amber "Named from INV-852 emails, confirm it is right") and links that.
// When it is not sure, its best guess is kept so the board can say
// "might be Dr X, check".
//
// HARD RULES
//  - Gmail is read-only (list + get), one search per invoice.
//  - It only ever writes pipeline_person_id on xero_invoices (guardedWrite in
//    lib/pipeline-live-refresh.js refuses any other column), never doctor_name.
//  - It never overwrites a link that is already there, never overrides the
//    owner's choice, and never names again a doctor the owner removed from an
//    invoice.
//  - It never sends anything to anyone.
//
// What it did per invoice is kept in pipeline_sync_state, source
// 'invoice_doctors', detail: { [invoice_id]: { hash, n, at, checked_at, result,
//   name, confidence, quote, source, why, person_id, by, dismissed } }.
// The owner's own choice (POST /api/ceo/xero/invoice/:id/doctor) is recorded in
// the same place with by: 'owner'.
//
// Everything that talks to the outside world is injected.

var lr = require('./pipeline-live-refresh.js');
var pipeline = require('./ceo-pipeline.js');
var incomeForecast = require('./income-forecast.js');
var textSafety = require('./ai-text-safety.js');

var SYNC_SOURCE = 'invoice_doctors';
var ACTOR = lr.ACTOR;                    // 'live-refresh'
var APPLY_CONFIDENCE = 0.75;             // link (or add the doctor) at this or surer
var MAX_PER_RUN = 6;                     // invoices looked at per run
var MAX_RETRIES = lr.MAX_UNSURE_RETRIES; // asks about the same evidence, then it rests
var MIN_RECHECK_MS = lr.MIN_RECHECK_MS;  // the cron fires 3x per slot
var EMAIL_DAYS_BEFORE = 60;              // the Gmail search window: about 120 days
var EMAIL_DAYS_AFTER = 60;               //   around the invoice date
var NO_DATE_LOOKBACK_DAYS = 120;
var BOARD_LIST_CAP = 12;
var FINDS_CAP = 8;
var OWN_CHAT_CAP = 20;
var NAME_MAX = 120;
var PRACTICE_MAX = 200;
var DAY_MS = 86400000;
var SOURCES = ['email', 'whatsapp', 'zoom', 'board', 'invoice'];
var SOURCE_WORDS = { email: 'email', whatsapp: 'WhatsApp', zoom: 'a Zoom summary', board: 'the board', invoice: 'the invoice' };
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Words that say "a practice" without saying which one.
var GENERIC = ['the', 'medical', 'centre', 'center', 'clinic', 'clinics', 'practice', 'family', 'health', 'healthcare', 'surgery', 'group', 'general',
  'doctors', 'doctor', 'care', 'services', 'service', 'trust', 'trustee', 'limited', 'holdings', 'super', 'superclinic', 'hospital', 'australia', 'north', 'south', 'east', 'west', 'street', 'road'];

// ── small helpers ───────────────────────────────────────────────
function str(v) { return v == null ? '' : String(v); }
function lower(v) { return str(v).trim().toLowerCase(); }
function oneLine(v) { return str(v).replace(/\s+/g, ' ').trim(); }
function rowsOf(r) { return (r && r.ok && Array.isArray(r.data)) ? r.data : []; }
function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
function num(v) { var n = Number(v); return Number.isFinite(n) ? n : null; }
function toMs(v) { var t = Date.parse(str(v)); return Number.isFinite(t) ? t : NaN; }
function isoDate(v) { var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(v).trim()); return m && Number.isFinite(Date.parse(m[0] + 'T00:00:00Z')) ? m[0] : ''; }
function money(n) { return '$' + String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function cleanText(v, max) {
  var s = oneLine(v).replace(/\s*[—–]\s*/g, ', ');
  if (!s || /^(null|none|unknown|n\/a)$/i.test(s)) return null;
  return lr.clip(s, max);
}
function invNo(v) { return str(v).trim().toUpperCase().replace(/\s+/g, ''); }
function invLabel(inv) { return oneLine(inv && inv.invoice_number) || 'the invoice'; }
// 'dr. ada  obi' -> 'Dr Ada Obi' (the title is dropped the way the board compares names).
function displayName(name) {
  var bare = oneLine(str(name).replace(/\([^)]*\)/g, ' ').replace(/^((dr|doctor|prof|professor)\.?\s+)+/i, ''));
  return bare ? 'Dr ' + bare : '';
}
// The words that tell one practice (or payer) from another.
function distinctWords(text) {
  var seen = {}, out = [];
  pipeline.normName(str(text).replace(/&/g, ' and ').replace(/\b(pty|ltd|p\/l|atf|t\/a|t\/as)\b\.?/gi, ' ')).split(' ').forEach(function (w) {
    if (w.length < 4 || GENERIC.indexOf(w) !== -1 || seen[w]) return;
    seen[w] = true; out.push(w);
  });
  return out;
}
function sharesWord(a, b) {
  var x = distinctWords(a), y = distinctWords(b);
  return x.some(function (w) { return y.indexOf(w) !== -1; });
}

// ── which invoices to look at (pure) ────────────────────────────
// in: { board (the built board: invoices[] + forecast), invoices (raw
//       xero_invoices rows), state (the 'invoice_doctors' detail), nowMs,
//       force, max, onlyIds }
// An invoice is a candidate when the board itself shows no doctor for it AND
// it still matters: it is unpaid (a row in the board's invoice list), or it is
// a first 50% whose second 50% the forecast is still waiting for.
function selectCandidates(input) {
  var inp = input || {};
  var board = obj(inp.board);
  var state = obj(inp.state);
  var nowMs = Number.isFinite(inp.nowMs) ? inp.nowMs : Date.now();
  var raw = {}, byNumber = {};
  (Array.isArray(inp.invoices) ? inp.invoices : []).forEach(function (i) {
    if (!i || !i.invoice_id) return;
    raw[str(i.invoice_id)] = i;
    var no = invNo(i.invoice_number);
    if (no && !byNumber[no]) byNumber[no] = i;
  });
  var want = {};
  var add = function (id, why) { if (id && raw[id] && !want[id]) want[id] = why; };
  (Array.isArray(board.invoices) ? board.invoices : []).forEach(function (r) {
    if (!r || !r.id || /^plan-/.test(str(r.id)) || r.state === 'not_invoiced' || r.state === 'xero_fix') return;
    if (oneLine(r.doctor) || r.person_id) return;
    // A payment plan is named once, on its root invoice.
    var root = r.plan ? byNumber[invNo(r.plan)] : null;
    add(str(root ? root.invoice_id : r.id), 'unpaid');
  });
  var buckets = board.forecast && Array.isArray(board.forecast.buckets) ? board.forecast.buckets : [];
  buckets.forEach(function (b) {
    (Array.isArray(b && b.items) ? b.items : []).forEach(function (it) {
      if (!it || it.kind !== 'second_half' || !it.invoice_id || oneLine(it.doctor) || it.person_id) return;
      add(str(it.invoice_id), 'second_half');
    });
  });
  var only = Array.isArray(inp.onlyIds) && inp.onlyIds.length ? inp.onlyIds.map(str) : null;
  var out = [];
  Object.keys(want).forEach(function (id) {
    var i = raw[id];
    if (only && only.indexOf(id) === -1 && only.indexOf(str(i.invoice_number)) === -1) return;
    if (str(i.type || 'ACCREC').toUpperCase() !== 'ACCREC') return;
    if (['VOIDED', 'DELETED', 'DRAFT'].indexOf(str(i.status).toUpperCase()) !== -1) return;
    if (oneLine(i.doctor_name) || str(i.user_id)) return;                 // Xero or the sync already knows
    if (lower(i.owner_status) === 'not_owed') return;
    var rec = state[id] && typeof state[id] === 'object' ? state[id] : null;
    if (rec && rec.by === 'owner' && rec.result !== 'cleared') return;    // the owner's choice stands
    // A link this job (or the owner) made whose doctor has since left the
    // board: never linked a second time.
    if (str(i.pipeline_person_id) && rec && (rec.result === 'linked' || rec.result === 'created')) return;
    var last = rec ? toMs(rec.checked_at || rec.at) : NaN;
    if (!inp.force && Number.isFinite(last) && (nowMs - last) < MIN_RECHECK_MS) return;
    out.push({ invoice: i, why: want[id], rec: rec, _last: Number.isFinite(last) ? last : 0 });
  });
  // Least recently looked at first, then the oldest invoice.
  out.sort(function (a, b) { return (a._last - b._last) || str(a.invoice.invoice_date).localeCompare(str(b.invoice.invoice_date)); });
  return out.slice(0, Number(inp.max) > 0 ? Number(inp.max) : MAX_PER_RUN).map(function (c) { return { invoice: c.invoice, why: c.why, rec: c.rec }; });
}

// ── email (Gmail, read-only): one narrow search per invoice ─────
// The exact invoice number in quotes OR the exact payer name in quotes, within
// about 120 days around the invoice date. Never the whole inbox.
function gmailDay(ms) { return new Date(ms).toISOString().slice(0, 10).replace(/-/g, '/'); }
function buildInvoiceGmailQuery(inv) {
  var i = inv || {};
  var terms = [];
  var no = oneLine(str(i.invoice_number).replace(/["{}()]/g, ' '));
  if (/^[A-Za-z]{2,8}-?\d{2,}$/.test(no)) terms.push('"' + no + '"');
  var contact = oneLine(str(i.contact_name).replace(/["{}()]/g, ' '));
  if (contact.length >= 6 && (contact.split(' ').length >= 2 || contact.length >= 8)) terms.push('"' + contact + '"');
  if (!terms.length) return '';
  var d = isoDate(i.invoice_date);
  var t = d ? Date.parse(d + 'T00:00:00Z') : NaN;
  var range = Number.isFinite(t)
    ? 'after:' + gmailDay(t - EMAIL_DAYS_BEFORE * DAY_MS) + ' before:' + gmailDay(t + EMAIL_DAYS_AFTER * DAY_MS)
    : 'newer_than:' + NO_DATE_LOOKBACK_DAYS + 'd';
  return range + ' {' + terms.join(' ') + '} -category:promotions -category:social -from:(' + lr.NOISE_SENDERS.join(' OR ') + ')';
}
// Follow-up search (owner, 9 Dec 2026: the agent "has all the connections it
// needs to establish the name"). The payer's emails often say only "Dr
// Surname"; one more narrow, read-only search for that exact surname usually
// turns up the full name (a CV, a contract, an AHPRA letter). A year before
// the invoice to six months after; a surname under 5 letters is not searched.
var NAME_DAYS_BEFORE = 365;
var NAME_DAYS_AFTER = 180;
var NAME_WORD_MIN = 5;
function buildNameGmailQuery(surname, inv) {
  var w = oneLine(str(surname).replace(/[^A-Za-z'\- ]/g, ' '));
  if (w.length < NAME_WORD_MIN || w.indexOf(' ') !== -1) return '';
  var d = isoDate(inv && inv.invoice_date);
  var t = d ? Date.parse(d + 'T00:00:00Z') : NaN;
  var range = Number.isFinite(t)
    ? 'after:' + gmailDay(t - NAME_DAYS_BEFORE * DAY_MS) + ' before:' + gmailDay(t + NAME_DAYS_AFTER * DAY_MS)
    : 'newer_than:' + (NAME_DAYS_BEFORE + NAME_DAYS_AFTER) + 'd';
  return range + ' "' + w + '" -category:promotions -category:social -from:(' + lr.NOISE_SENDERS.join(' OR ') + ')';
}

// ── what is already on file about this payer (pure) ─────────────
// Words a stored message must carry to be about this invoice: the payer's
// distinctive words (longest first, three at most) and the invoice number.
function evidenceWords(inv) {
  var words = distinctWords(inv && inv.contact_name).filter(function (w) { return w.length >= 5; });
  if (!words.length) words = distinctWords(inv && inv.contact_name);
  words = words.sort(function (a, b) { return b.length - a.length; }).slice(0, 3);
  var no = lower(inv && inv.invoice_number);
  if (/^[a-z]{2,8}-?\d{2,}$/.test(no)) words.push(no);
  return words;
}
function boardCandidates(people, inv) {
  return (Array.isArray(people) ? people : []).filter(function (p) {
    return p && p.name && oneLine(p.practice) && sharesWord(p.practice, inv.contact_name);
  }).slice(0, BOARD_LIST_CAP);
}
function findCandidates(finds, inv) {
  return (Array.isArray(finds) ? finds : []).filter(function (f) {
    return f && oneLine(f.doctor_name) && ['proposed', 'confirmed'].indexOf(str(f.status || 'proposed')) !== -1 && sharesWord(f.practice_name, inv.contact_name);
  }).slice(0, FINDS_CAP);
}
// Stored chats and summaries. shared: { allRows, dtInbound, calls } (what the
// live refresh already loaded). Khaleed's chat WITH the payer is read whole;
// any other chat only from where it mentions the payer or the invoice number.
function sideEvidence(inv, shared, nowMs) {
  var s = shared || {};
  var words = evidenceWords(inv);
  var d = isoDate(inv.invoice_date);
  var sinceMs = d ? Date.parse(d + 'T00:00:00Z') - EMAIL_DAYS_BEFORE * DAY_MS : nowMs - NO_DATE_LOOKBACK_DAYS * DAY_MS;
  var allRows = Array.isArray(s.allRows) ? s.allRows : [];
  var payerRows = allRows.filter(function (r) { return r && !r.archived_at && lower(r.source) === 'whatsapp_personal' && pipeline.namesMatch(r.name, inv.contact_name); });
  var own = [];
  payerRows.forEach(function (r) {
    lr.whatsappItems([r], sinceMs).forEach(function (it) {
      own.push(Object.assign({}, it, { who: it.from === 'me' ? 'Khaleed, in his chat with ' + oneLine(r.name) : oneLine(r.name) + ' (the payer)', from: it.from === 'me' ? 'me' : 'other' }));
    });
  });
  own = own.sort(function (a, b) { return a.at - b.at; }).slice(-OWN_CHAT_CAP);
  var tidy = function (it) { return Object.assign({}, it, { who: oneLine(str(it.who).replace(/\s*\((not the doctor|a call without the doctor that mentions them)\)/g, '')) }); };
  var other = lr.sideWhatsappItems(allRows, payerRows, words, sinceMs).map(function (it) { return Object.assign(tidy(it), { ch: 'whatsapp' }); });
  var dt = lr.sideDoubleTickItems(s.dtInbound, {}, words, sinceMs).map(function (it) { return Object.assign(tidy(it), { ch: 'business_whatsapp' }); });
  var zoom = lr.sideZoomItems(s.calls, {}, words, sinceMs).map(tidy);
  return own.concat(other, dt, zoom);
}

// ── the model ───────────────────────────────────────────────────
var SYSTEM_PROMPT = [
  'You help GP Link, a small Australian recruitment agency that places overseas GPs (doctors) with Australian medical practices. The owner, Khaleed, runs it alone and is not technical.',
  'GP Link charges the practice a placement fee for each doctor it places, usually in two halves: the first 50% when the doctor accepts the practice\'s contract, the second 50% when the doctor starts work. Some invoices in the accounts do not say which doctor they are for.',
  'You are given ONE such invoice, then what GP Link has on file that might say who it is for: doctors on its board whose practice looks like the payer, signed contracts found in email, and emails, WhatsApp messages and Zoom meeting summaries that mention the invoice number or the payer.',
  'Question: which doctor is this invoice for?',
  'The name the invoice is billed to is the PAYER: the practice, or the person who owns or manages it. The payer is NOT the doctor. Never answer with the payer\'s own name just because it is on the invoice.',
  'Name a doctor ONLY when the evidence ties THIS invoice to that person: the invoice number, the amount or the date is mentioned together with the doctor, or the payer has exactly one doctor placed or signed through GP Link around the invoice date.',
  'Dates do not have to line up exactly: the invoice is often raised some weeks before or after the contract is emailed. A signed contract, a visa or a registration email for the ONLY doctor this payer has with GP Link, within a few months either side of the invoice date, counts as that single doctor.',
  'If the payer has two or more doctors with GP Link and nothing in the evidence separates them for this invoice, the answer is null.',
  'An email that only lists several doctors, a doctor who merely talked to this practice, or a similar looking name is not enough.',
  'Use ONLY what is in the evidence. Never guess, never invent a name. When unsure, give doctor_name null, or your best guess with a low confidence.',
  'Write for a busy owner: plain everyday words, no jargon, no em dashes.',
  'Reply with ONLY a JSON object, no prose, with exactly these keys:',
  '{"doctor_name": string|null, "confidence": number 0-1, "quote": string|null, "source": "email"|"whatsapp"|"zoom"|"board"|"invoice", "practice": string|null, "started": true|false, "why": string}',
  'doctor_name: the doctor\'s full name as written in the evidence (first name and surname; when the evidence only ever writes "Dr Surname", give "Dr Surname"), or null. Never add a first name the evidence does not show next to that surname.',
  'confidence: how sure you are that this invoice is for that doctor. 0.9 or more only when the invoice number, or this exact fee, is tied to the doctor in words. A single doctor placed with this payer and nothing else: about 0.8. A guess: under 0.6.',
  'quote: the exact words, copied from the evidence, that tie this invoice or this practice\'s fee to that doctor, at most 30 words. For a doctor taken from the board list, copy that doctor\'s line. null when doctor_name is null.',
  'source: where the quote came from.',
  'practice: the name of the practice the doctor is placed with, if the evidence gives it, otherwise null.',
  'started: true only when the evidence says this doctor has already started work at the practice.',
  'why: at most 160 characters, plain words, what the answer rests on, naming where it was found and the date.'
].join('\n');

var CH_LABEL = { email: 'Email', zoom: 'Zoom', whatsapp: 'Personal WhatsApp', business_whatsapp: 'Business WhatsApp' };

// ev: { people (boardCandidates), finds (findCandidates), items (emails + side evidence) }
function buildPrompt(inv, ev, opts) {
  var o = opts || {};
  var e = ev || {};
  var tz = o.tz || 'Australia/Sydney';
  var i = inv || {};
  var advance = incomeForecast.isAdvanceInvoice(i);
  var head = [
    'Today: ' + lr.fmtDay(o.nowMs, tz) + ' (' + tz + ')',
    '',
    'THE INVOICE',
    'Number: ' + (oneLine(i.invoice_number) || '(none)'),
    'Billed to (the payer, NOT the doctor): ' + (oneLine(i.contact_name) || '(unknown)'),
    'Reference: ' + (oneLine(i.reference) || '(none)'),
    'What it says: ' + (lr.clip(i.line_text, 600) || '(nothing)'),
    'Invoice date: ' + (isoDate(i.invoice_date) || 'unknown') + (isoDate(i.due_date) ? ', due ' + isoDate(i.due_date) : ''),
    'Total inc GST: ' + money(i.total) + ', still owing ' + money(i.amount_due) + ', status ' + (str(i.status).toUpperCase() || 'unknown'),
    advance ? 'Kind: looks like the first 50% of a placement fee (the second 50% follows when the doctor starts).' : ''
  ].filter(function (l, k) { return l !== '' || k === 1; });
  var people = (e.people || []).map(function (p) {
    return '- ' + oneLine(p.name) + ' | ' + (str(p.stage) || 'unknown stage') + ' | practice: ' + oneLine(p.practice) + (oneLine(p.money) ? ' | money: ' + oneLine(p.money) : '');
  });
  var finds = (e.finds || []).map(function (f) {
    return '- ' + oneLine(f.doctor_name) + ' with ' + (oneLine(f.practice_name) || 'unknown practice') + (isoDate(f.signed_date) ? ', signed ' + isoDate(f.signed_date) : '') +
      (str(f.status) === 'confirmed' ? ' (confirmed by Khaleed)' : ' (not confirmed yet)') + (oneLine(f.ai_summary) ? ': ' + lr.clip(f.ai_summary, 240) : '');
  });
  var lines = (e.items || []).slice().sort(function (a, b) { return a.at - b.at; }).map(function (it) {
    return '[' + lr.fmtDay(it.at, tz) + '] ' + (CH_LABEL[it.ch] || it.ch) + ' | ' + oneLine(it.who) + (it.subject ? ' | Subject: ' + it.subject : '') + '\n' + it.text;
  });
  return textSafety.stripLoneSurrogates(head.join('\n') +
    '\n\nDOCTORS ON THE BOARD WHOSE PRACTICE LOOKS LIKE THIS PAYER\n' + (people.length ? people.join('\n') : '(none)') +
    '\n\nSIGNED CONTRACTS FOUND IN EMAIL FOR A PRACTICE LIKE THIS PAYER\n' + (finds.length ? finds.join('\n') : '(none)') +
    '\n\nEMAILS, MESSAGES AND MEETING SUMMARIES THAT MENTION THIS INVOICE OR THIS PAYER (oldest first)\n\n' + (lines.length ? lines.join('\n\n') : '(none)') +
    (o.followUp ? '\n\nNOTE: a first reading of the above found only the surname "' + oneLine(o.followUp) + '" for the doctor. The list above now also includes emails that mention that surname. If they show that doctor\'s first name, answer with the full name (first name and surname); the quote must still tie this invoice or this payer to that doctor.' : ''));
}

// The model's reply, checked strictly. Returns null when it is not usable JSON
// with a doctor_name key and a numeric confidence. A name without its quote or
// with an unknown source is kept only as a guess (confidence 0).
function parseResolution(text) {
  var raw = str(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  var start = raw.indexOf('{'), end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  var o;
  try { o = JSON.parse(raw.slice(start, end + 1)); } catch (e) { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o) || !Object.prototype.hasOwnProperty.call(o, 'doctor_name')) return null;
  if (o.doctor_name !== null && typeof o.doctor_name !== 'string') return null;
  var conf = Number(o.confidence);
  if (o.confidence === null || o.confidence === '' || typeof o.confidence === 'boolean' || !Number.isFinite(conf) || conf < 0 || conf > 1) return null;
  var name = cleanText(o.doctor_name, NAME_MAX);
  name = name && pipeline.normName(name) ? displayName(name) : null;
  if (name && name.length > NAME_MAX) name = null;
  var quote = typeof o.quote === 'string' ? cleanText(o.quote, 300) : null;
  var source = SOURCES.indexOf(lower(o.source)) !== -1 ? lower(o.source) : null;
  if (!name) conf = 0;
  else if (!quote || !source) conf = 0;
  return {
    doctor_name: name, confidence: conf, quote: name ? quote : null, source: source,
    practice: typeof o.practice === 'string' ? cleanText(o.practice, PRACTICE_MAX) : null,
    started: o.started === true,
    why: cleanText(o.why, 160) || ''
  };
}

function squash(v) { return str(v).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
// "Never invent": the doctor's surname and the quoted words must really be in
// what the model was shown, and the answer must not simply be the payer read
// off the invoice. Anything that fails is kept as a guess, never applied.
function checkAgainstEvidence(res, ctx) {
  if (!res || !res.doctor_name) return res;
  var c = ctx || {};
  var out = Object.assign({}, res);
  var fail = function (why) { out.confidence = 0; out.unchecked = why; return out; };
  // Both spellings of the evidence: "O'Brien" is "o brien" one way, "obrien" the other.
  var hay = ' ' + squash(c.evidence) + ' ' + pipeline.normName(str(c.evidence).replace(/[()]/g, ' ')) + ' ';
  var words = pipeline.normName(res.doctor_name).split(' ').filter(Boolean);
  // A surname alone is accepted only as the evidence itself writes it, "Dr Surname"
  // (the emails often never give a first name), and only a distinctive one.
  if (words.length < 2 && !(words.length === 1 && words[0].length >= NAME_WORD_MIN && hay.indexOf(' dr ' + words[0] + ' ') !== -1)) return fail('only one name given');
  // Every word of the name, not just the surname: a first name the evidence
  // never shows is an invention.
  if (words.some(function (w) { return hay.indexOf(' ' + w + ' ') === -1; })) return fail('the name is not in the evidence');
  var piece = str(res.quote).split(/…|\.\.\./).map(squash).sort(function (a, b) { return b.length - a.length; })[0] || '';
  if (piece.length < 6 || hay.indexOf(piece) === -1) return fail('the quoted words are not in the evidence');
  if (res.source === 'invoice' && pipeline.namesMatch(res.doctor_name, c.contact)) return fail('that is the payer on the invoice');
  return out;
}

// ── what to do with an answer (pure) ────────────────────────────
// ctx: { invoice, people (board people), rows (pipeline_people rows, not
//        archived), rec (this invoice's record so far), nowMs }
// Returns { result, name, person?, row? }:
//   linked     exactly one doctor on the board has that name
//   created    nobody has: `row` is the pipeline_people row to add
//   ambiguous  two or more doctors on the board have that name
//   dismissed  the owner took that doctor off this invoice before
//   off_board  the name is someone closed or parked: left for the owner
//   unsure     not sure enough (name = best guess, may be null)
//   unreadable no usable reply
// "Dr Surname" (one word) matches a board name by its surname, or a one-word
// board name; a full name is compared the board's own way.
function sameDoctorName(boardName, name) {
  var w = pipeline.normName(name).split(' ').filter(Boolean);
  if (w.length !== 1) return pipeline.namesMatch(boardName, name);
  var b = pipeline.normName(boardName).split(' ').filter(Boolean);
  return b.length > 0 && b[b.length - 1] === w[0];
}
function planAction(res, ctx) {
  var c = ctx || {};
  if (!res) return { result: 'unreadable', name: null };
  var name = res.doctor_name || null;
  if (!name || res.confidence < APPLY_CONFIDENCE) return { result: 'unsure', name: name };
  var gone = c.rec && c.rec.dismissed && typeof c.rec.dismissed === 'object' ? c.rec.dismissed : null;
  if (gone && sameDoctorName(gone.name, name)) return { result: 'dismissed', name: name };
  var live = (Array.isArray(c.people) ? c.people : []).filter(function (p) { return p && p.name && sameDoctorName(p.name, name); });
  if (live.length >= 2) return { result: 'ambiguous', name: name };
  if (live.length === 1) {
    var p = live[0];
    // An email find with no row yet, or a card with neither a row nor an
    // account: nothing to link to until the owner has dealt with it.
    if (/^find-/.test(str(p.id)) || (!p.row_id && !p.user_id)) return { result: 'unsure', name: name };
    return { result: 'linked', name: name, person: p };
  }
  var off = (Array.isArray(c.rows) ? c.rows : []).filter(function (r) { return r && !r.archived_at && sameDoctorName(r.name, name); });
  if (off.length) return { result: 'off_board', name: name };
  return { result: 'created', name: name, row: buildPersonRow(c.invoice, res, c.nowMs) };
}

// The board row for a doctor nobody had added. Same shape the email scan uses
// (lib/contract-email-scan.js buildPipelinePersonRow). pipeline_people.source
// is constrained, so this is 'manual' and the origin lives in the metadata.
// A first 50% invoice means the contract was accepted: 'signed', unless the
// evidence says they have started. Amber on the board until the owner confirms
// (metadata.invoice_doctor.created with no confirmed_at; lib/ceo-pipeline.js).
function buildPersonRow(inv, res, nowMs) {
  var i = inv || {};
  var at = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
  return {
    name: res.doctor_name,
    practice_name: res.practice || oneLine(i.contact_name) || null,
    stage: res.started ? 'started' : 'signed',
    source: 'manual',
    status_note: lr.clip('Named on invoice ' + invLabel(i) + ' from ' + (SOURCE_WORDS[res.source] || 'messages') + ', not on the board before', 200),
    next_step: 'Confirm this is the right doctor',
    metadata: {
      invoice_doctor: {
        invoice_id: str(i.invoice_id), invoice_number: oneLine(i.invoice_number) || null,
        quote: res.quote || null, source: res.source || null, confidence: res.confidence, why: res.why || null,
        set_at: at, set_by: ACTOR, created: true, confirmed_at: null
      }
    }
  };
}

function eventText(inv, res, by) {
  var said = res && res.quote ? ', read from ' + (SOURCE_WORDS[res.source] || 'messages') + ': "' + res.quote + '"' : '';
  return lr.clip('Linked ' + invLabel(inv) + ' (' + money(inv.total) + ') to this doctor' + (by === 'owner' ? ', set by you' : said), 480);
}

// ── sync state ──────────────────────────────────────────────────
async function readState(sb) {
  var row = rowsOf(await sb('pipeline_sync_state', 'select=*&source=eq.' + SYNC_SOURCE + '&limit=1'))[0] || null;
  return { row: row, detail: Object.assign({}, obj(row && row.detail)) };
}
function stateBody(detail, nowIso) {
  return [{ source: SYNC_SOURCE, detail: detail, last_run_at: nowIso, last_ok_at: nowIso, last_error: null, updated_at: nowIso }];
}

// ── one invoice ─────────────────────────────────────────────────
async function resolveOne(d, cand, ctx) {
  var inv = cand.invoice;
  var id = str(inv.invoice_id);
  var nowMs = ctx.nowMs;
  var nowIso = new Date(nowMs).toISOString();
  var rec = cand.rec || null;
  var was = str(inv.pipeline_person_id);   // the link as read at the start (normally none)
  var notes = [];
  var people = boardCandidates(ctx.board.people, inv);
  var finds = findCandidates(ctx.finds, inv);
  var side = sideEvidence(inv, ctx.shared, nowMs);
  var q = d.gmail ? buildInvoiceGmailQuery(inv) : '';
  var gmailIds = [];
  if (q) {
    try { gmailIds = await lr.listGmailIds(d.gmail, q, lr.EMAIL_CAP); }
    catch (e) { notes.push('Gmail ' + str(e && e.message)); }
  }
  var ids = gmailIds.map(function (g) { return 'gm:' + g; })
    .concat(side.map(function (s) { return s.id; }), people.map(function (p) { return 'p:' + str(p.id) + ':' + str(p.stage); }), finds.map(function (f) { return 'f:' + str(f.gmail_message_id) + ':' + str(f.status); }));
  var base = { invoice_id: id, invoice_number: oneLine(inv.invoice_number) || null, gmail_query: q, evidence: { emails: gmailIds.length, messages: side.length, board: people.length, contracts: finds.length }, notes: notes };
  var keep = rec && rec.dismissed ? { dismissed: rec.dismissed } : {};
  if (!ids.length) {
    return Object.assign(base, { result: 'no_evidence', name: null, rec: Object.assign({ hash: null, n: 0, at: nowIso, checked_at: nowIso, result: 'no_evidence', name: null, by: ACTOR }, keep) });
  }
  var hash = lr.hashEvidence(ids);
  var tries = rec && rec.hash === hash ? Number(rec.n) || 0 : 0;
  if (tries >= MAX_RETRIES && !d.rethink) {
    // Asked three times about exactly this: let it rest until something new arrives.
    return Object.assign(base, { result: 'rested', name: (rec && rec.name) || null, rec: Object.assign({}, rec, { checked_at: nowIso }) });
  }
  var emails = [];
  if (gmailIds.length) {
    try { emails = await lr.readGmailItems(d.gmail, gmailIds, { email: '' }, d.extractEmailMeta); }
    catch (e) { notes.push('Gmail read ' + str(e && e.message)); }
  }
  var items = emails.concat(side);
  base.evidence.emails = emails.length;
  var prompt = buildPrompt(inv, { people: people, finds: finds, items: items }, { nowMs: nowMs, tz: ctx.tz });
  if (d.includePrompts) base.prompt = prompt;
  var reply = await d.read(prompt);
  // Only a surname came back: look that surname up once and ask again.
  var first = parseResolution(reply);
  var firstWords = first && first.doctor_name ? pipeline.normName(first.doctor_name).split(' ').filter(Boolean) : [];
  if (firstWords.length === 1 && d.gmail) {
    var q2 = buildNameGmailQuery(firstWords[0], inv);
    if (q2) {
      try {
        var ids2 = (await lr.listGmailIds(d.gmail, q2, lr.EMAIL_CAP)).filter(function (g) { return gmailIds.indexOf(g) === -1; });
        var emails2 = ids2.length ? await lr.readGmailItems(d.gmail, ids2, { email: '' }, d.extractEmailMeta) : [];
        if (emails2.length) {
          items = items.concat(emails2);
          base.evidence.emails = emails.length + emails2.length;
          base.gmail_query_name = q2;
          notes.push('looked up the surname in email (' + emails2.length + ' more)');
          prompt = buildPrompt(inv, { people: people, finds: finds, items: items }, { nowMs: nowMs, tz: ctx.tz, followUp: firstWords[0] });
          if (d.includePrompts) base.prompt = prompt;
          reply = await d.read(prompt);
        }
      } catch (e2) { notes.push('Gmail name lookup ' + str(e2 && e2.message)); }
    }
  }
  var res = checkAgainstEvidence(parseResolution(reply), { evidence: prompt, contact: inv.contact_name });
  if (!res) notes.push('model reply unreadable');
  if (res && res.unchecked) notes.push('not applied: ' + res.unchecked);
  var plan = planAction(res, { invoice: inv, people: ctx.board.people, rows: ctx.rows, rec: rec, nowMs: nowMs });
  var out = Object.assign(base, {
    asked: true, result: plan.result, name: plan.name, confidence: res ? res.confidence : null, quote: res ? res.quote : null, source: res ? res.source : null, why: res ? res.why : null,
    would: plan.result === 'linked' ? 'link to ' + plan.person.name + ' (already on the board)' : plan.result === 'created' ? 'add ' + plan.name + ' to the board at "' + plan.row.stage + '" and link' : 'nothing'
  });
  var newRec = Object.assign({
    hash: hash, n: tries + 1, at: nowIso, checked_at: nowIso, result: plan.result === 'unreadable' ? 'unsure' : plan.result,
    name: plan.name, confidence: res ? res.confidence : null, quote: res ? res.quote : null, source: res ? res.source : null, why: res ? (res.why || null) : 'The reply could not be read.', by: ACTOR
  }, keep);
  out.rec = newRec;
  if (d.dryRun || (plan.result !== 'linked' && plan.result !== 'created')) return out;

  // Apply. The owner may have named or cleared this invoice while the model
  // was thinking: their choice wins.
  var fresh = (await readState(d.sb)).detail[id];
  if (fresh && fresh.by === 'owner') { out.result = 'kept'; out.rec = null; return out; }
  var gw = lr._guardedWrite;
  var rowId = '';
  var madeRow = false;
  if (plan.result === 'linked') {
    rowId = str(plan.person.row_id);
    if (!rowId) {
      // A doctor the app knows about with no board row yet: make the row the
      // link points at. 'warm' is the lowest stage, so it never moves them.
      var ins0 = await gw(d.sb, 'pipeline_people', '', { method: 'POST', headers: { Prefer: 'return=representation' },
        body: [{ name: plan.person.name, email: plan.person.email || null, phone: plan.person.phone || null, user_id: plan.person.user_id, source: 'app', stage: 'warm' }] });
      rowId = str((rowsOf(ins0)[0] || {}).id);
      if (!rowId) throw new Error('could not create the board row');
    }
  } else {
    var ins = await gw(d.sb, 'pipeline_people', '', { method: 'POST', headers: { Prefer: 'return=representation' }, body: [plan.row] });
    rowId = str((rowsOf(ins)[0] || {}).id);
    if (!rowId) throw new Error('could not add the doctor to the board');
    madeRow = true;
  }
  // Only where there is no link (or the dead one read at the start): a link
  // somebody else made in the meantime is never overwritten.
  var up = await gw(d.sb, 'xero_invoices', 'invoice_id=eq.' + encodeURIComponent(id) + '&pipeline_person_id=' + (was ? 'eq.' + encodeURIComponent(was) : 'is.null'), {
    method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { pipeline_person_id: rowId }
  });
  if (!up || !up.ok) {
    if (madeRow) await gw(d.sb, 'pipeline_people', 'id=eq.' + encodeURIComponent(rowId), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { archived_at: nowIso } });
    throw new Error('could not link the invoice');
  }
  if (!rowsOf(up).length) {
    if (madeRow) await gw(d.sb, 'pipeline_people', 'id=eq.' + encodeURIComponent(rowId), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { archived_at: nowIso } });
    out.result = 'kept'; out.rec = Object.assign({}, newRec, { result: 'kept' });
    return out;
  }
  await gw(d.sb, 'pipeline_events', '', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: [{ person_id: rowId, kind: 'note', text: eventText(inv, res, ACTOR), created_by: ACTOR }] });
  out.person_id = rowId;
  out.rec = Object.assign({}, newRec, { person_id: rowId });
  return out;
}

// ── the run ─────────────────────────────────────────────────────
// deps: { sb, loaded | loadBoard() → { board, rows, invoices (raw xero_invoices
//           rows) }, shared? ({ allRows, dtInbound, calls } from the live
//           refresh; read here when absent), gmail, extractEmailMeta,
//         read(userText) — a reader made with createAnthropicReader({ …, system: SYSTEM_PROMPT }),
//         nowMs, tz, timeBudgetMs, max, onlyIds (invoice ids or numbers), log,
//         force   — look again even at invoices looked at in the last 6 hours;
//         rethink — ask again even after three tries on the same evidence;
//         dryRun  — gather, ask, and return the planned actions WITHOUT writing
//                   anything (no link, no new doctor, no note, no sync state);
//         includePrompts — put the text shown to the model on each action }
// Returns { ok, candidates, asked, linked, created, unsure, ambiguous,
//           no_evidence, errors, skipped, names[], actions[] }.
async function runInvoiceDoctorResolver(deps) {
  var d = deps || {};
  var sb = d.sb;
  var nowMs = Number.isFinite(d.nowMs) ? d.nowMs : Date.now();
  var nowIso = new Date(nowMs).toISOString();
  var startMs = Date.now();
  var budget = Number.isFinite(d.timeBudgetMs) ? d.timeBudgetMs : 120000;
  var log = d.log || function () {};
  var out = { ok: true, dry_run: d.dryRun === true, candidates: 0, asked: 0, linked: 0, created: 0, unsure: 0, ambiguous: 0, no_evidence: 0, errors: 0, skipped: null, names: [], actions: [] };
  if (typeof d.read !== 'function') { out.skipped = 'no reader'; return out; }
  var loaded = d.loaded || (typeof d.loadBoard === 'function' ? await d.loadBoard() : null);
  var board = loaded && loaded.board;
  if (!board || !Array.isArray(board.people)) throw new Error('Could not read the board.');
  var invoices = Array.isArray(loaded.invoices) ? loaded.invoices : [];
  if (!invoices.length) { out.skipped = 'no invoices loaded'; return out; }

  var state = await readState(sb);
  var cands = selectCandidates({ board: board, invoices: invoices, state: state.detail, nowMs: nowMs, force: d.force === true, max: d.max, onlyIds: d.onlyIds });
  out.candidates = cands.length;
  if (!cands.length) return out;
  if (budget < 8000) { out.skipped = 'out of time'; return out; }

  var shared = d.shared;
  if (!shared) { var side = await lr.loadSideData(sb, nowMs); shared = { allRows: loaded.rows || [], dtInbound: side.dtInbound, calls: side.calls }; }
  // One small read: contracts the email scan found (confirmed ones too; the
  // board only loads those still waiting).
  var finds = rowsOf(await sb('email_contract_finds', 'select=gmail_message_id,doctor_name,practice_name,signed_date,ai_summary,status&status=in.(proposed,confirmed)&order=created_at.desc&limit=300'));
  var ctx = { nowMs: nowMs, tz: d.tz || board.tz || 'Australia/Sydney', board: board, rows: loaded.rows || [], shared: shared, finds: finds };

  var touched = {};
  var startRec = {};
  for (var k = 0; k < cands.length; k++) {
    if (Date.now() - startMs > budget - 5000) { out.skipped = 'out of time'; break; }
    var c = cands[k];
    startRec[str(c.invoice.invoice_id)] = c.rec;
    try {
      var one = await resolveOne(d, c, ctx);
      if (one.asked) out.asked++;
      if (one.result === 'linked') out.linked++;
      else if (one.result === 'created') out.created++;
      else if (one.result === 'ambiguous') out.ambiguous++;
      else if (one.result === 'no_evidence') out.no_evidence++;
      else if (one.asked) out.unsure++;
      if ((one.result === 'linked' || one.result === 'created') && out.names.length < 20) out.names.push(invLabel(c.invoice) + ': ' + one.name);
      if (one.rec) touched[str(c.invoice.invoice_id)] = one.rec;
      // A doctor just added is on the board for the invoices after this one.
      if (one.result === 'created' && !d.dryRun && one.person_id) {
        ctx.board = Object.assign({}, ctx.board, { people: ctx.board.people.concat([{ id: one.person_id, row_id: one.person_id, user_id: null, name: one.name, stage: 'signed', practice: oneLine(c.invoice.contact_name) }]) });
        ctx.rows = ctx.rows.concat([{ id: one.person_id, name: one.name }]);
      }
      (one.notes || []).forEach(function (n) { log('[invoice-doctors] ' + invLabel(c.invoice) + ': ' + n); });
      delete one.rec;
      out.actions.push(one);
    } catch (e) {
      out.errors++;
      log('[invoice-doctors] ' + invLabel(c.invoice) + ' failed: ' + str(e && e.message));
      out.actions.push({ invoice_id: str(c.invoice.invoice_id), invoice_number: oneLine(c.invoice.invoice_number) || null, result: 'error', error: str(e && e.message).slice(0, 200) });
    }
  }

  if (!d.dryRun && Object.keys(touched).length) {
    // Merge into what is there NOW (the owner may have clicked meanwhile), and
    // forget invoices that are no longer in the accounts.
    var freshDetail = (await readState(sb)).detail;
    var known = {};
    invoices.forEach(function (i) { known[str(i.invoice_id)] = true; });
    Object.keys(freshDetail).forEach(function (id) { if (!known[id]) delete freshDetail[id]; });
    Object.keys(touched).forEach(function (id) {
      var f = freshDetail[id];
      if (f && f.by === 'owner') {
        // The owner named it: theirs. The owner cleared it: only the clear this
        // run started from may be followed by a new attempt record.
        var began = startRec[id];
        if (f.result !== 'cleared' || !began || began.by !== 'owner' || began.at !== f.at) return;
      }
      freshDetail[id] = touched[id];
    });
    await lr._guardedWrite(sb, 'pipeline_sync_state', 'on_conflict=source', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: stateBody(freshDetail, nowIso) });
  }
  return out;
}

// ── the owner's own choice ──────────────────────────────────────
// POST /api/ceo/xero/invoice/:id/doctor. body is one of:
//   { person_id }          a doctor already on the board (a row id, or 'app-<user id>')
//   { name, practice? }    someone not on the board: added (stage 'signed'), then linked
//   { clear: true }        take the doctor off the invoice
// Returns { ok: true, value: { mode: 'link'|'create'|'clear', … } } or { ok: false, message }.
function validateOwnerInput(body) {
  var b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (b.clear === true || b.clear === 'true') return { ok: true, value: { mode: 'clear' } };
  var pid = str(b.person_id).trim();
  var name = oneLine(b.name);
  if (pid && name) return { ok: false, message: 'Pick a doctor from the list or type a name, not both.' };
  if (pid) {
    if (/^find-/.test(pid)) return { ok: false, message: 'Confirm or dismiss that email find first.' };
    if (!UUID_RE.test(pid) && !(/^app-/.test(pid) && UUID_RE.test(pid.slice(4)))) return { ok: false, message: 'That is not a doctor on the board.' };
    return { ok: true, value: { mode: 'link', person_id: pid } };
  }
  if (!name) return { ok: false, message: 'Pick the doctor, or type their name.' };
  if (name.length > NAME_MAX) return { ok: false, message: 'Keep the name to ' + NAME_MAX + ' characters or fewer.' };
  if (pipeline.normName(name).replace(/\s/g, '').length < 2) return { ok: false, message: 'Type the doctor\'s name.' };
  var practice = oneLine(b.practice);
  if (practice.length > PRACTICE_MAX) return { ok: false, message: 'Keep the practice name to ' + PRACTICE_MAX + ' characters or fewer.' };
  return { ok: true, value: { mode: 'create', name: displayName(name), practice: practice || null } };
}

// The whole route, with the database injected.
// deps: { sb, by (who is signed in), nowMs,
//         rowForKey(key, fields) → { row } | { status, message }  (server.js: finds
//           the pipeline_people row for a board id, making one for an app doctor) }
// Returns { status, json }.
async function handleOwnerInvoiceDoctor(deps, invoiceId, body) {
  var d = deps || {};
  var sb = d.sb;
  var id = str(invoiceId);
  var fail = function (status, message) { return { status: status, json: { ok: false, message: message } }; };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return fail(400, 'Bad invoice id.');
  var checked = validateOwnerInput(body);
  if (!checked.ok) return fail(400, checked.message);
  var v = checked.value;
  var nowMs = Number.isFinite(d.nowMs) ? d.nowMs : Date.now();
  var nowIso = new Date(nowMs).toISOString();
  var by = str(d.by) || 'ceo';
  var inv = rowsOf(await sb('xero_invoices', 'select=invoice_id,invoice_number,contact_name,total,pipeline_person_id&invoice_id=eq.' + encodeURIComponent(id) + '&limit=1'))[0] || null;
  if (!inv) return fail(404, 'Invoice not found.');
  var no = invLabel(inv);
  var state = await readState(sb);
  var prev = state.detail[id] && typeof state.detail[id] === 'object' ? state.detail[id] : null;
  var patchPerson = function (rowId, patch) { return sb('pipeline_people', 'id=eq.' + encodeURIComponent(rowId), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: Object.assign({ updated_at: nowIso }, patch) }); };
  var addEvent = function (rowId, kind, text) { return sb('pipeline_events', '', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: [{ person_id: rowId, kind: kind, text: str(text).slice(0, 500), created_by: by }] }); };
  var saveState = async function (rec) {
    var detail = (await readState(sb)).detail;
    detail[id] = rec;
    return sb('pipeline_sync_state', 'on_conflict=source', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: [{ source: SYNC_SOURCE, detail: detail, updated_at: nowIso }] });
  };
  var setLink = function (rowId) {
    return sb('xero_invoices', 'invoice_id=eq.' + encodeURIComponent(id), { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: { pipeline_person_id: rowId } });
  };
  var was = str(inv.pipeline_person_id);
  var oldRow = was ? rowsOf(await sb('pipeline_people', 'select=id,name,metadata,archived_at&id=eq.' + encodeURIComponent(was) + '&limit=1'))[0] || null : null;
  // The doctor the invoice pointed at until now is told so. One the reader
  // added for this invoice alone and nobody confirmed comes off the board
  // again; anyone else just loses the link.
  var release = async function () {
    if (!oldRow) return;
    var made = obj(obj(oldRow.metadata).invoice_doctor);
    if (made.created === true && !made.confirmed_at && made.set_by === ACTOR && str(made.invoice_id) === id && !oldRow.archived_at) await patchPerson(oldRow.id, { archived_at: nowIso });
    await addEvent(oldRow.id, 'dismiss', no + ' is not for this doctor (removed by you)');
  };

  if (v.mode === 'clear') {
    var cl = await setLink(null);
    if (!cl || !cl.ok) return fail(500, 'Could not save.');
    var gone = { name: (oldRow && oldRow.name) || (prev && prev.name) || null, hash: (prev && prev.hash) || null, at: nowIso };
    await saveState({ by: 'owner', result: 'cleared', at: nowIso, checked_at: (prev && prev.checked_at) || null, hash: (prev && prev.hash) || null, n: (prev && prev.n) || 0, name: null, dismissed: gone });
    await release();
    return { status: 200, json: { ok: true, invoice_id: id, person_id: null, message: no + ': doctor removed.' + (gone.name ? ' The message check will not name ' + gone.name + ' on it again.' : '') } };
  }

  var row = null;
  var created = false;
  if (v.mode === 'link') {
    if (typeof d.rowForKey !== 'function') return fail(500, 'Could not save.');
    var found = await d.rowForKey(v.person_id, 'id,name,metadata,archived_at');
    if (!found || !found.row) return fail((found && found.status) || 404, (found && found.message) || 'Doctor not found.');
    row = found.row;
    if (row.archived_at) return fail(400, 'That doctor is no longer on the board.');
  } else {
    // Typed by hand: use the doctor already on the board with that name when
    // there is exactly one, else add them.
    var same = rowsOf(await sb('pipeline_people', 'select=id,name,metadata,stage,archived_at&archived_at=is.null&limit=3000')).filter(function (r) { return pipeline.namesMatch(r.name, v.name) && ['closed', 'later'].indexOf(str(r.stage)) === -1; });
    if (same.length === 1) row = same[0];
    else {
      var ins = await sb('pipeline_people', '', { method: 'POST', headers: { Prefer: 'return=representation' }, body: [{
        name: v.name, practice_name: v.practice || oneLine(inv.contact_name) || null, stage: 'signed', source: 'manual',
        status_note: 'Named on invoice ' + no + ' by you',
        metadata: { invoice_doctor: { invoice_id: id, invoice_number: oneLine(inv.invoice_number) || null, set_at: nowIso, set_by: 'owner', created: true, confirmed_at: nowIso } }
      }] });
      row = rowsOf(ins)[0] || null;
      if (!row) return fail(500, 'Could not add the doctor (is the pipeline migration applied?).');
      created = true;
    }
  }
  var up = await setLink(row.id);
  if (!up || !up.ok) return fail(500, 'Could not save.');
  if (oldRow && str(oldRow.id) !== str(row.id)) await release();   // changed to a different doctor
  // A doctor the reader added and was waiting on: this is the owner's yes.
  var rm = obj(row.metadata);
  var idoc = obj(rm.invoice_doctor);
  if (!created && idoc.created === true && !idoc.confirmed_at) {
    await patchPerson(row.id, { metadata: Object.assign({}, rm, { invoice_doctor: Object.assign({}, idoc, { confirmed_at: nowIso, confirmed_by: by }) }) });
  }
  await addEvent(row.id, 'note', created ? 'Added by hand from invoice ' + no : eventText(inv, null, 'owner'));
  var sameDoctor = prev && prev.by !== 'owner' && str(prev.person_id) === str(row.id);
  await saveState({
    by: 'owner', result: 'linked', at: nowIso, checked_at: (prev && prev.checked_at) || null, hash: (prev && prev.hash) || null, n: (prev && prev.n) || 0,
    name: row.name, person_id: row.id, quote: sameDoctor ? (prev.quote || null) : null, source: sameDoctor ? (prev.source || null) : null
  });
  return { status: 200, json: { ok: true, invoice_id: id, person_id: row.id, created: created, message: no + ' is now for ' + (row.name || 'this doctor') + '.' + (created ? ' Added to the board as signed.' : '') } };
}

module.exports = {
  SYNC_SOURCE: SYNC_SOURCE,
  ACTOR: ACTOR,
  APPLY_CONFIDENCE: APPLY_CONFIDENCE,
  MAX_PER_RUN: MAX_PER_RUN,
  MAX_RETRIES: MAX_RETRIES,
  SYSTEM_PROMPT: SYSTEM_PROMPT,
  selectCandidates: selectCandidates,
  buildInvoiceGmailQuery: buildInvoiceGmailQuery,
  buildNameGmailQuery: buildNameGmailQuery,
  evidenceWords: evidenceWords,
  boardCandidates: boardCandidates,
  findCandidates: findCandidates,
  sideEvidence: sideEvidence,
  buildPrompt: buildPrompt,
  parseResolution: parseResolution,
  checkAgainstEvidence: checkAgainstEvidence,
  planAction: planAction,
  buildPersonRow: buildPersonRow,
  eventText: eventText,
  displayName: displayName,
  validateOwnerInput: validateOwnerInput,
  handleOwnerInvoiceDoctor: handleOwnerInvoiceDoctor,
  runInvoiceDoctorResolver: runInvoiceDoctorResolver
};
