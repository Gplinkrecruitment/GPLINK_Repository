'use strict';

// Contact lookup for the CEO "Pipeline & money" board (owner 9 Dec 2026: "the
// app is connected to all our systems e.g. WhatsApp, email, Zoom, so it should
// automatically be able to get details of GPs").
//
// For ONE doctor on the board it finds a phone number and an email address from
// what is already connected, most trusted first:
//   1. the board row's own fields;
//   2. the linked app profile (user_profiles, by user_id);
//   3. the personal-WhatsApp chat id, when it is a phone id ("447700900123@c.us";
//      an "…@lid" id hides the number and gives nothing);
//   4. website enquiries / leads, by the phone or email already known, else by
//      the full name;
//   5. the booking email of a consultation call whose Zoom topic carries the
//      full name;
//   6. inbound business WhatsApp whose contact name is the full name;
//   7. last, ONE narrow read-only Gmail search for the exact quoted name, to
//      read the sender address of emails FROM that person (the display name
//      must be theirs; never a practice's or a third party's address).
//
// A name search can attach somebody else's details, so it only runs when the
// name has two words or more AND nobody else on the board shares it, and it only
// counts when every hit agrees on ONE number / ONE address. A one-word name
// ("Dr Carlos") is never searched by name.
//
// What it finds is saved onto the doctor's primary pipeline_people row ONLY into
// an empty phone / email (never over a value), with
// metadata.contact_found = { phone_from, email_from, at, by }, and a
// pipeline_events note written by 'contact-lookup' (not an owner action: the
// board and the 12-hourly reader ignore it when they judge movement).
//
// Pure core (findContact) + injected readers. Gmail is read-only here:
// users.messages.list / messages.get, nothing else.

var pipeline = require('./ceo-pipeline.js');

var ACTOR = 'contact-lookup';
var OUR_DOMAIN = 'mygplink.com.au';
var GMAIL_CAP = 8;                    // newest emails read for the sender address
var GMAIL_LOOKBACK_DAYS = 365;
var BACKFILL_CAP = 8;                 // doctors looked up per 12-hourly run
var RECHECK_MS = 7 * 86400000;        // a doctor nothing was found for is tried again after this
var NAME_MIN = 6;                     // "Li Wu" is too short to search an inbox for
// Senders that are never the doctor.
var NOISE_DOMAINS = ['xero.com', 'post.xero.com', 'gocardless.com', 'stripe.com', 'paypal.com', 'google.com', 'calendly.com', 'zoom.us', 'linkedin.com', 'facebookmail.com', 'docusign.net', 'mailchimp.com'];

var PLACES = {
  board: 'the board',
  profile: 'their app profile',
  whatsapp: 'your personal WhatsApp chat',
  enquiries: 'website enquiries',
  calls: 'call bookings',
  business_whatsapp: 'business WhatsApp messages',
  email: 'emails from them in the hello@ inbox'
};

function str(v) { return v == null ? '' : String(v); }
function lower(v) { return str(v).trim().toLowerCase(); }
function oneLine(v) { return str(v).replace(/\s+/g, ' ').trim(); }
function digits(v) { return str(v).replace(/\D/g, ''); }
function rowsOf(r) { return (r && r.ok && Array.isArray(r.data)) ? r.data : []; }
function meta(row) { return (row && row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) ? row.metadata : {}; }
function toMs(v) {
  if (v == null || v === '') return NaN;
  if (typeof v === 'number') return v;
  var t = Date.parse(String(v));
  return Number.isFinite(t) ? t : NaN;
}

function validEmail(v) {
  var e = lower(v);
  return /^[^\s@"<>(),;:]+@[^\s@"<>(),;:]+\.[a-z]{2,}$/.test(e) && e.length <= 200 ? e : '';
}
// A number somebody could be reached on: 8 to 15 digits. Returned as typed.
function validPhone(v) {
  var d = digits(v);
  return d.length >= 8 && d.length <= 15 ? oneLine(v) : '';
}
// '+447700900123' from whatever was typed, when it carries a country code.
function tidyPhone(v) {
  var raw = oneLine(v);
  if (!validPhone(raw)) return '';
  return /^\+/.test(raw) ? '+' + digits(raw) : raw;
}

// The phone behind a personal-WhatsApp chat id. Only a phone id counts:
// "<digits>@c.us". A linked id ("…@lid"), a group ("…@g.us") or anything else
// gives nothing.
function phoneFromChatId(ref) {
  var m = /^(\d{8,15})@c\.us$/i.exec(str(ref).trim());
  return m ? '+' + m[1] : '';
}

// May this name be searched for in other people's records?
// people: every person on the board ({ id, name }); selfId: this person's id.
function nameSearch(name, people, selfId) {
  var norm = pipeline.normName(name);
  var words = norm.split(' ').filter(Boolean);
  if (words.length < 2) return { ok: false, why: 'the name on the board is one word, so nothing was searched by name' };
  if (norm.replace(/\s/g, '').length < NAME_MIN - 1) return { ok: false, why: 'the name on the board is too short to search by name' };
  var twin = (Array.isArray(people) ? people : []).some(function (p) {
    return p && str(p.id) !== str(selfId) && pipeline.namesMatch(p.name, name);
  });
  if (twin) return { ok: false, why: 'someone else on the board has the same name, so nothing was searched by name' };
  return { ok: true, why: '' };
}

// 'Mira Solway <mira@example.com>' / '"Solway, Mira" <…>' -> { name, email }
function parseFrom(header) {
  var h = oneLine(header);
  var m = /^(.*?)<([^<>]+)>\s*$/.exec(h);
  var name = m ? m[1] : '';
  var email = validEmail(m ? m[2] : h);
  name = oneLine(oneLine(name).replace(/^["']+|["']+$/g, '').replace(/\\"/g, ''));
  // "Solway, Mira" -> "Mira Solway"
  var c = /^([^,]+),\s*(.+)$/.exec(name);
  if (c) name = oneLine(c[2] + ' ' + c[1]);
  return { name: name, email: email };
}
function domainOf(email) { return lower(email).split('@')[1] || ''; }
function isNoise(email) {
  var d = domainOf(email);
  if (!d) return true;
  if (d === OUR_DOMAIN || /(^|\.)mygplink\.com\.au$/.test(d)) return true;
  if (/^(no-?reply|noreply|do-?not-?reply|notifications?|mailer-daemon|postmaster)@/.test(lower(email))) return true;
  return NOISE_DOMAINS.some(function (n) { return d === n || d.slice(-(n.length + 1)) === '.' + n; });
}
function dayWords(ms, tz) {
  if (!Number.isFinite(ms)) return '';
  try { return new Intl.DateTimeFormat('en-AU', { timeZone: tz || 'Australia/Sydney', day: 'numeric', month: 'short' }).format(new Date(ms)); } catch (e) { return ''; }
}
// The one value every hit agrees on, or '' when there is none or more than one.
function only(values, keyOf) {
  var seen = {};
  (values || []).forEach(function (v) { var k = keyOf(v); if (k && !seen[k]) seen[k] = v; });
  var keys = Object.keys(seen);
  return keys.length === 1 ? seen[keys[0]] : '';
}

// ── the pure core ───────────────────────────────────────────────
// input: {
//   person:    { id, name, phone, email, user_id },
//   rows:      the person's pipeline_people rows (primary first),
//   people:    every board person ({ id, name }) — for "is the name unique?",
//   profile:   the linked user_profiles row | null,
//   enquiries: [{ name, email, phone }]            (website enquiries / leads),
//   calls:     [{ meeting_kind, invitee_email, user_id, meeting_summary_raw }],
//   dtInbound: [{ from_phone, contact_name, user_id }],
//   senders:   [{ name, email, at }] | null        (From headers of the Gmail search; null = not searched),
//   tz }
// Returns { phone, email, sources: { phone, email }, looked_in: [...], name_search: bool, name_search_why }.
function findContact(input) {
  var inp = input || {};
  var person = inp.person || {};
  var rows = Array.isArray(inp.rows) ? inp.rows.filter(Boolean) : [];
  var out = { phone: '', email: '', sources: { phone: null, email: null }, looked_in: [], name_search: false, name_search_why: '' };
  var looked = function (k) { if (out.looked_in.indexOf(PLACES[k]) === -1) out.looked_in.push(PLACES[k]); };
  var setPhone = function (v, from) { var p = tidyPhone(v); if (p && !out.phone) { out.phone = p; out.sources.phone = from; } };
  var setEmail = function (v, from) { var e = validEmail(v); if (e && !out.email) { out.email = e; out.sources.email = from; } };
  var done = function () { return !!out.phone && !!out.email; };

  // 1. The board's own fields.
  looked('board');
  setPhone(person.phone, PLACES.board);
  setEmail(person.email, PLACES.board);
  rows.forEach(function (r) { setPhone(r.phone, PLACES.board); setEmail(r.email, PLACES.board); });

  // 2. The linked app profile.
  var prof = inp.profile || null;
  if (person.user_id || prof) looked('profile');
  if (prof && (!person.user_id || str(prof.user_id) === str(person.user_id))) {
    setPhone(prof.phone || prof.phone_number, 'their app profile');
    setEmail(prof.email, 'their app profile');
  }

  // 3. The personal-WhatsApp chat id.
  var waRows = rows.filter(function (r) { return lower(r.source) === 'whatsapp_personal'; });
  if (waRows.length) {
    looked('whatsapp');
    waRows.forEach(function (r) { setPhone(phoneFromChatId(r.source_ref), 'personal WhatsApp chat'); });
  }
  if (done()) return out;

  var ns = nameSearch(person.name, inp.people, person.id);
  out.name_search = ns.ok;
  out.name_search_why = ns.why;
  var named = function (n) { return ns.ok && pipeline.namesMatch(n, person.name); };

  // 4. Website enquiries / leads: by what is already known, else by full name.
  var enquiries = Array.isArray(inp.enquiries) ? inp.enquiries : null;
  if (enquiries) {
    looked('enquiries');
    var pk = pipeline.phoneKey(out.phone);
    var em = out.email;
    var hits = enquiries.filter(function (e) {
      if (!e) return false;
      if (pk && pipeline.phoneKey(e.phone) === pk) return true;
      if (em && validEmail(e.email) === em) return true;
      return named(e.name);
    });
    if (!out.email) setEmail(only(hits.map(function (e) { return validEmail(e.email); }), function (v) { return v; }), 'their website enquiry');
    if (!out.phone) setPhone(only(hits.map(function (e) { return validPhone(e.phone); }), function (v) { return pipeline.phoneKey(v) || digits(v); }), 'their website enquiry');
  }
  if (done()) return out;

  // 5. The booking email of a consultation with this doctor. Only a call that
  //    is theirs: the linked app user, or a consultation whose Zoom topic
  //    carries their full name (an interview's invitee can be the practice).
  var calls = Array.isArray(inp.calls) ? inp.calls : null;
  if (calls && !out.email) {
    looked('calls');
    var words = pipeline.normName(person.name).split(' ').filter(Boolean);
    var mine = calls.filter(function (c) {
      if (!c || !validEmail(c.invitee_email) || isNoise(c.invitee_email)) return false;
      if (person.user_id && str(c.user_id) === str(person.user_id)) return true;
      if (!ns.ok || lower(c.meeting_kind) !== 'consultation') return false;
      var raw = (c.meeting_summary_raw && typeof c.meeting_summary_raw === 'object') ? c.meeting_summary_raw : {};
      var hay = ' ' + pipeline.normName(str(raw.meeting_topic) + ' ' + str(raw.summary_title)) + ' ';
      return hay.indexOf(' ' + words[0] + ' ') !== -1 && hay.indexOf(' ' + words[words.length - 1] + ' ') !== -1;
    });
    setEmail(only(mine.map(function (c) { return validEmail(c.invitee_email); }), function (v) { return v; }), 'their call booking');
  }

  // 6. Inbound business WhatsApp whose contact name is theirs.
  var dt = Array.isArray(inp.dtInbound) ? inp.dtInbound : null;
  if (dt && !out.phone) {
    looked('business_whatsapp');
    var dts = dt.filter(function (m) {
      if (!m || !validPhone(m.from_phone)) return false;
      if (person.user_id && str(m.user_id) === str(person.user_id)) return true;
      return named(m.contact_name);
    });
    setPhone(only(dts.map(function (m) { var d = digits(m.from_phone); return d ? '+' + d : ''; }), function (v) { return pipeline.phoneKey(v) || digits(v); }), 'business WhatsApp');
  }

  // 7. Emails FROM them (the Gmail search's From headers).
  var senders = Array.isArray(inp.senders) ? inp.senders : null;
  if (senders && !out.email) {
    looked('email');
    if (ns.ok) {
      var theirs = senders.filter(function (s) { return s && validEmail(s.email) && !isNoise(s.email) && pipeline.namesMatch(s.name, person.name); });
      var addr = only(theirs.map(function (s) { return validEmail(s.email); }), function (v) { return v; });
      if (addr) {
        var newest = theirs.reduce(function (mx, s) { var t = toMs(s.at); return Number.isFinite(t) && t > mx ? t : mx; }, 0);
        setEmail(addr, 'their email' + (newest ? ' of ' + dayWords(newest, inp.tz) : ''));
      }
    }
  }
  return out;
}

// ── the Gmail search (read-only) ────────────────────────────────
// '"Mira Solway" newer_than:365d -from:mygplink.com.au …' or '' when the name
// must not be searched.
function buildSenderQuery(name) {
  var bare = oneLine(str(name).replace(/\([^)]*\)/g, ' ').replace(/^(dr\.?|doctor|prof\.?)\s+/i, '')).replace(/["{}()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (bare.split(' ').length < 2 || bare.length < NAME_MIN) return '';
  return 'from:"' + bare + '" newer_than:' + GMAIL_LOOKBACK_DAYS + 'd -from:' + OUR_DOMAIN + ' -category:promotions -category:social';
}
function headerOf(msg, name) {
  var hs = (msg && msg.payload && Array.isArray(msg.payload.headers)) ? msg.payload.headers : [];
  for (var i = 0; i < hs.length; i++) if (lower(hs[i] && hs[i].name) === lower(name)) return str(hs[i].value);
  return '';
}
// Returns [{ name, email, at }] — one per email found. Reads headers only.
async function readSenders(gmail, name) {
  var q = buildSenderQuery(name);
  if (!gmail || !q) return null;
  var res = await gmail.users.messages.list({ userId: 'me', q: q, maxResults: GMAIL_CAP });
  var ids = (((res && res.data) || {}).messages || []).filter(function (m) { return m && m.id; }).map(function (m) { return str(m.id); });
  var out = [];
  for (var i = 0; i < ids.length; i++) {
    var got = await gmail.users.messages.get({ userId: 'me', id: ids[i], format: 'metadata', metadataHeaders: ['From', 'Date'] });
    var msg = (got && got.data) || {};
    var from = parseFrom(headerOf(msg, 'From'));
    var at = Number(msg.internalDate);
    if (!Number.isFinite(at)) at = toMs(headerOf(msg, 'Date'));
    if (from.email) out.push({ name: from.name, email: from.email, at: at });
  }
  return out;
}

// ── saving what was found ───────────────────────────────────────
// Only into an EMPTY phone / email of the row. Returns the PATCH body (or null
// when there is nothing to save) and the words for the event note.
function planSave(row, found, opts) {
  var o = opts || {};
  var r = row || {};
  var f = found || {};
  var patch = {};
  var bits = [];
  var cf = {};
  if (!oneLine(r.phone) && tidyPhone(f.phone) && f.sources && f.sources.phone && f.sources.phone !== PLACES.board) {
    patch.phone = tidyPhone(f.phone); cf.phone_from = f.sources.phone; bits.push('phone from ' + f.sources.phone);
  }
  if (!oneLine(r.email) && validEmail(f.email) && f.sources && f.sources.email && f.sources.email !== PLACES.board) {
    patch.email = validEmail(f.email); cf.email_from = f.sources.email; bits.push('email from ' + f.sources.email);
  }
  if (!bits.length) return null;
  var nowIso = new Date(Number.isFinite(o.nowMs) ? o.nowMs : Date.now()).toISOString();
  var m = Object.assign({}, meta(r));
  var prev = (m.contact_found && typeof m.contact_found === 'object' && !Array.isArray(m.contact_found)) ? m.contact_found : {};
  m.contact_found = Object.assign({}, prev, cf, { at: nowIso, by: str(o.by) || ACTOR });
  patch.metadata = m;
  patch.updated_at = nowIso;
  return { patch: patch, text: 'Contact details found: ' + bits.join('; ') };
}

// deps: { sb (reads), write(table, query, opts) (writes; defaults to sb), nowMs, by }
async function saveContact(deps, row, found) {
  var d = deps || {};
  if (!row || !row.id) return { saved: null };
  var plan = planSave(row, found, { nowMs: d.nowMs, by: d.by });
  if (!plan) return { saved: null };
  var write = d.write || d.sb;
  var up = await write('pipeline_people', 'id=eq.' + encodeURIComponent(str(row.id)), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: plan.patch });
  if (!up || !up.ok) throw new Error('could not save the contact details');
  // Whoever holds this row in memory (the 12-hourly refresh writes the row's
  // metadata back later in the same run) must see what was just saved.
  Object.assign(row, plan.patch);
  await write('pipeline_events', '', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: [{ person_id: str(row.id), kind: 'note', text: plan.text.slice(0, 480), created_by: ACTOR }] });
  return { saved: { phone: plan.patch.phone || null, email: plan.patch.email || null }, text: plan.text };
}

// ── one doctor, end to end ──────────────────────────────────────
// deps: { sb, write, gmail (optional; without it step 7 is skipped), nowMs, tz, by, save (default true) }
// ctx:  { rows (the person's rows, primary first), people (board people),
//         enquiries, calls, dtInbound, profile } — anything missing is read here.
// Returns findContact's result + { saved: { phone, email } | null, notes: [...] }.
async function lookupContact(deps, person, ctx) {
  var d = deps || {};
  var c = ctx || {};
  var sb = d.sb;
  var notes = [];
  var p = person || {};
  var rows = Array.isArray(c.rows) ? c.rows : [];
  var base = { person: p, rows: rows, people: c.people || [], tz: d.tz, profile: c.profile || null, enquiries: null, calls: null, dtInbound: null, senders: null };
  var have = findContact(base);
  var read = async function (label, fn) { try { return await fn(); } catch (e) { notes.push(label + ' ' + str(e && e.message)); return null; } };
  if (!(have.phone && have.email)) {
    if (!base.profile && p.user_id && sb) {
      base.profile = await read('profile', async function () { return rowsOf(await sb('user_profiles', 'select=user_id,email,phone,phone_number&user_id=eq.' + encodeURIComponent(str(p.user_id)) + '&limit=1'))[0] || null; });
    }
    base.enquiries = Array.isArray(c.enquiries) ? c.enquiries : (sb ? await read('enquiries', async function () { return rowsOf(await sb('site_enquiries', 'select=name,email,phone&order=created_at.desc&limit=5000')); }) : null);
    base.calls = Array.isArray(c.calls) ? c.calls : null;
    base.dtInbound = Array.isArray(c.dtInbound) ? c.dtInbound : null;
    have = findContact(base);
  }
  // Gmail last, and only for the email, and only when the name may be searched.
  if (!have.email && have.name_search && d.gmail) {
    var senders = await read('Gmail', function () { return readSenders(d.gmail, p.name); });
    if (senders) { base.senders = senders; have = findContact(base); }
  }
  var saved = null;
  if (d.save !== false && rows[0] && rows[0].id) {
    var s = await read('save', function () { return saveContact(d, rows[0], have); });
    saved = s && s.saved ? s.saved : null;
  }
  have.saved = saved;
  have.notes = notes;
  return have;
}

// ── inside the 12-hourly refresh ────────────────────────────────
// Board people with no phone and no email get looked up, a few per run. A
// doctor nothing was found for is remembered (checkedMap: row id -> ISO, which
// the refresh keeps in its own pipeline_sync_state detail, so no extra write)
// and left alone for a week. A failure here never fails the refresh.
// deps: { sb, write, gmail, nowMs, tz, timeBudgetMs, cap, log, checked: { rowId: ISO } }
// loaded: { board }; shared: { rowsByPerson, enquiries, calls, dtInbound }
// Returns { candidates, checked, found, names, checked_map }.
async function runContactBackfill(deps, loaded, shared) {
  var d = deps || {};
  var sh = shared || {};
  var nowMs = Number.isFinite(d.nowMs) ? d.nowMs : Date.now();
  var started = Date.now();
  var budget = Number.isFinite(d.timeBudgetMs) ? d.timeBudgetMs : 20000;
  var cap = Number.isFinite(d.cap) ? d.cap : BACKFILL_CAP;
  var log = d.log || function () {};
  var before = (d.checked && typeof d.checked === 'object' && !Array.isArray(d.checked)) ? d.checked : {};
  var out = { candidates: 0, checked: 0, found: 0, names: [], checked_map: {} };
  var people = (loaded && loaded.board && Array.isArray(loaded.board.people)) ? loaded.board.people : [];
  var write = d.write || d.sb;
  var todo = people.filter(function (p) {
    if (!p || !p.name || /^find-/.test(str(p.id))) return false;
    if (validPhone(p.phone) || validEmail(p.email)) return false;
    var row = ((sh.rowsByPerson || {})[p.id] || [])[0];
    if (!row || !row.id) return false;
    var last = toMs(before[str(row.id)]);
    // Still without details and tried within the week: keep the stamp, skip.
    if (Number.isFinite(last) && (nowMs - last) < RECHECK_MS) { out.checked_map[str(row.id)] = before[str(row.id)]; return false; }
    return true;
  });
  out.candidates = todo.length;
  for (var i = 0; i < todo.length && out.checked < cap; i++) {
    if (Date.now() - started > budget) break;
    var p = todo[i];
    var rows = (sh.rowsByPerson || {})[p.id] || [];
    try {
      var got = await lookupContact({ sb: d.sb, write: write, gmail: d.gmail, nowMs: nowMs, tz: d.tz, by: ACTOR }, p, { rows: rows, people: people, enquiries: sh.enquiries, calls: sh.calls, dtInbound: sh.dtInbound });
      out.checked++;
      if (got.saved) { out.found++; if (out.names.length < 20) out.names.push(str(p.name).slice(0, 80)); }
      else out.checked_map[str(rows[0].id)] = new Date(nowMs).toISOString();
      (got.notes || []).forEach(function (n) { log('[contact-lookup] ' + str(p.name) + ': ' + n); });
    } catch (e) {
      out.checked++;
      log('[contact-lookup] ' + str(p.name) + ' failed: ' + str(e && e.message));
    }
  }
  return out;
}

// ── the owner types it in ───────────────────────────────────────
// { phone, email } from the inline form. Returns { ok, value } or { ok: false, message }.
function validateOwnerContact(body) {
  var b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  var phoneRaw = oneLine(b.phone), emailRaw = oneLine(b.email);
  if (!phoneRaw && !emailRaw) return { ok: false, message: 'Type a phone number or an email address.' };
  var value = {};
  if (phoneRaw) {
    if (!validPhone(phoneRaw) || /[a-z]/i.test(phoneRaw)) return { ok: false, message: 'That phone number does not look right. Include the country code, e.g. +44 7700 900123.' };
    value.phone = tidyPhone(phoneRaw);
  }
  if (emailRaw) {
    if (!validEmail(emailRaw)) return { ok: false, message: 'That email address does not look right.' };
    value.email = validEmail(emailRaw);
  }
  return { ok: true, value: value };
}

// "I looked in the board, your personal WhatsApp chat, …"
function lookedWords(found) {
  var f = found || {};
  var places = Array.isArray(f.looked_in) ? f.looked_in : [];
  var s = places.length ? 'Looked in ' + places.join(', ') + '.' : '';
  if (f.name_search === false && f.name_search_why) s += (s ? ' ' : '') + f.name_search_why.charAt(0).toUpperCase() + f.name_search_why.slice(1) + '.';
  return s;
}

module.exports = {
  ACTOR: ACTOR,
  PLACES: PLACES,
  BACKFILL_CAP: BACKFILL_CAP,
  RECHECK_MS: RECHECK_MS,
  GMAIL_CAP: GMAIL_CAP,
  validEmail: validEmail,
  validPhone: validPhone,
  tidyPhone: tidyPhone,
  phoneFromChatId: phoneFromChatId,
  nameSearch: nameSearch,
  parseFrom: parseFrom,
  isNoise: isNoise,
  findContact: findContact,
  buildSenderQuery: buildSenderQuery,
  readSenders: readSenders,
  planSave: planSave,
  saveContact: saveContact,
  lookupContact: lookupContact,
  runContactBackfill: runContactBackfill,
  validateOwnerContact: validateOwnerContact,
  lookedWords: lookedWords
};
