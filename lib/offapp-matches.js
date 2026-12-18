'use strict';
// Off-app practice matches: the pure, testable half.
//
// Staff match a doctor who has NO app account (a lead) to one or more job
// openings. Each match gets a private link to a practice page with the practice
// NAME HIDDEN. The doctor taps Accept or "Not for me"; on Accept the server
// creates their account and files a normal accepted-match application.
// server.js binds Supabase, email, WhatsApp and the HTTP routes around these
// helpers (search "offapp" there); the table is public.offapp_matches.
//
// COPY RULES for anything a doctor reads (owner rules, pinned by
// tests/offapp-matches-lib.test.js):
//   - plain friendly English, NO em dashes;
//   - never the real practice name. Every builder here only ever receives the
//     MASKED headline (built from the always-masked public job payload), and
//     the staff note is scrubbed with scrubNames() before it is stored;
//   - never say how many other doctors are being considered, and never
//     "whoever accepts first gets the interview".
//
// Everything is deterministic given its inputs (the clock is an argument).

const crypto = require('crypto');

const DAY_MS = 24 * 60 * 60 * 1000;
const STORED_STATUSES = ['sent', 'accepted', 'declined', 'cancelled'];
const MAX_ROLES_PER_SEND = 5;
const NOTE_MAX = 1000;
const DECLINE_REASON_MAX = 500;
// An accept claims the row first (accept_claimed_at) so a double tap cannot
// create two applications. A claim older than this is treated as abandoned
// (the function died mid-way) and may be taken again.
const ACCEPT_CLAIM_STALE_MS = 2 * 60 * 1000;

function windowDays(env) {
  const raw = parseInt(String((env && env.OFFAPP_MATCH_WINDOW_DAYS) || ''), 10);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 60) return raw;
  return 7;
}
const OFFAPP_MATCH_WINDOW_DAYS = windowDays(process.env);

function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

// Shape check only (never a lookup): lets the public routes refuse junk before
// it reaches a database filter.
function isValidToken(token) {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{24,64}$/.test(token);
}

// The link stays open to the END of its last day (23:59:59 UTC), so "open
// until Thursday 24 December" is true all of that day. The email and the page
// both print the UTC date, so they can never disagree.
function expiryIso(nowMs, days) {
  const d = Number.isFinite(days) && days > 0 ? days : OFFAPP_MATCH_WINDOW_DAYS;
  const end = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + d * DAY_MS);
  end.setUTCHours(23, 59, 59, 0);
  return end.toISOString();
}

// 'expired' is NOT a stored status: a 'sent' row past expires_at reads as expired.
function effectiveStatus(row, nowMs) {
  const stored = String((row && row.status) || '').trim().toLowerCase();
  if (stored !== 'sent') return STORED_STATUSES.indexOf(stored) !== -1 ? stored : 'cancelled';
  const exp = row && row.expires_at ? Date.parse(row.expires_at) : NaN;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (Number.isFinite(exp) && exp <= now) return 'expired';
  return 'sent';
}

// ── text helpers ────────────────────────────────────────────────────────────
function cleanLine(value, max) {
  let s = String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return max ? s.slice(0, max) : s;
}
function cleanBlock(value, max) {
  let s = String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  s = s.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return max ? s.slice(0, max) : s;
}
// Owner rule: no em dashes in anything a doctor reads. En dashes go too.
function noDashes(value) {
  return String(value == null ? '' : value)
    .replace(/\s*[\u2014\u2015]\s*/g, ', ')
    .replace(/\s*\u2013\s*/g, ' - ');
}
function escHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Replace every given name (a practice, its clinic, its owner group) with
// "the practice". Staff type the note freely and may name the practice in it;
// the doctor must never read that name.
//
// Rules (2026-12-18, after the end-to-end test found "Mudgee" eating
// "Mudgeeraba" and "The Doctors" eating "The doctors there are friendly"):
//  - whole words only (Unicode-aware), so a name never matches inside a
//    longer word;
//  - names under 3 characters are ignored;
//  - a GENERIC name (every word is an everyday word such as "The Doctors" or
//    "Family Practice") is only matched with its capitals exactly as the
//    practice writes them, so ordinary lower-case prose is left alone. Every
//    other name is matched whatever the case.
const GENERIC_NAME_WORDS = ('the a an and of at on in for my your our family medical medicine health healthcare care clinic clinics centre center centres ' +
  'practice practices surgery surgeries doctor doctors gp gps general group house street road avenue village town city plaza square mall central ' +
  'north south east west park bay beach river lake hill hills valley point junction station market gardens garden green coast coastal community ' +
  'wellness wellbeing super first one total complete premier quality modern new all day night after hours skin women men mens womens kids').split(/\s+/);
function isGenericName(name) {
  const words = String(name || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.length > 0 && words.every(function (w) { return GENERIC_NAME_WORDS.indexOf(w) !== -1; });
}
const WORD_BEFORE = '(?<![\\p{L}\\p{N}])';
const WORD_AFTER = '(?![\\p{L}\\p{N}])';
function scrubNames(text, names) {
  let out = String(text == null ? '' : text);
  const list = (Array.isArray(names) ? names : [])
    .map(function (n) { return String(n == null ? '' : n).trim(); })
    .filter(function (n) { return n.length >= 3; })
    .sort(function (a, b) { return b.length - a.length; });
  list.forEach(function (name) {
    const generic = isGenericName(name);
    const body = escapeRegExp(name).replace(/\s+/g, '\\s+');
    // A leading "the" goes with it, so "near the Kookaburra clinic" does not
    // become "near the the practice". (Not for generic names: their own "The"
    // is part of the exact-capitals match.)
    const lead = generic ? '' : '(?:' + WORD_BEFORE + '[Tt]he\\s+)?';
    out = out.replace(new RegExp(lead + WORD_BEFORE + body + WORD_AFTER, generic ? 'gu' : 'giu'), 'the practice');
  });
  return out;
}

// Variants the exact scrub cannot catch ("Kookaburra Medical", "the Kookaburra
// clinic"): a note that uses a practice's DISTINCTIVE word. These are never
// rewritten (too easy to mangle an honest note: a suburb, a surname); staff
// are warned to check before sending. A word counts as distinctive when it has
// 6+ letters, is not an everyday word, and is not in `ignoreWords` (the
// suburbs, cities and states of the practices being sent, which the doctor is
// allowed to read). Returns the words found, lower-cased, without duplicates.
function findPracticeWordMentions(text, names, ignoreWords) {
  const src = String(text == null ? '' : text).toLowerCase();
  if (!src) return [];
  const ignore = {};
  (Array.isArray(ignoreWords) ? ignoreWords : []).forEach(function (w) {
    String(w || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).forEach(function (p) { if (p) ignore[p] = true; });
  });
  const found = {};
  (Array.isArray(names) ? names : []).forEach(function (name) {
    String(name || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).forEach(function (w) {
      if (w.length < 6 || GENERIC_NAME_WORDS.indexOf(w) !== -1 || ignore[w] || found[w]) return;
      if (new RegExp(WORD_BEFORE + escapeRegExp(w) + WORD_AFTER, 'u').test(src)) found[w] = true;
    });
  });
  return Object.keys(found);
}

// Titles people type in front of a name. Stripped (repeatedly: "Prof Sir X")
// so nobody is greeted "Hi Dr,". The dot may be glued on: "Dr.Amina".
const NAME_TITLE_RE = /^(dr|doctor|prof|professor|sir|dame|mr|mrs|ms|miss|mx)(?:\.\s*|\s+|$)/i;
// Letters after a name that are qualifications, not a name.
const POST_NOMINALS = ('mrcgp frcgp mbbs mbchb mbbch mbbchir bmbs bmbch bm bmed md do phd dphil msc ma ba bsc mph frcp mrcp frcs mrcs fracgp racgp ' +
  'facrrm acrrm dch drcog dffp dfsrh dtmh fhea obe mbe cbe jp qc kc gp vr int cct').split(/\s+/);
function looksPostNominal(part) {
  const p = String(part || '').trim();
  if (!p) return true;
  return p.split(/[\s/]+/).every(function (w) {
    const bare = w.replace(/[().]/g, '');
    if (!bare) return true;
    return POST_NOMINALS.indexOf(bare.toLowerCase()) !== -1 || (/^[A-Z]{2,8}$/.test(bare) && bare.length <= 8 && /[^AEIOU]{2}/.test(bare));
  });
}
function titleCaseWord(w) {
  return w.split('-').map(function (p) { return p ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : p; }).join('-');
}
// The name with titles, bracketed titles and qualifications taken off, in
// "First Last" order. One cleaner for the greeting AND the account's name.
function cleanPersonName(fullName) {
  let cleaned = cleanLine(String(fullName == null ? '' : fullName).replace(/<[^>]*>?/g, ' '), 160);
  // "(Mrs)", "(Dr)" and the like.
  cleaned = cleaned.replace(/\(\s*(dr|doctor|prof|professor|sir|dame|mr|mrs|ms|miss|mx)\.?\s*\)/gi, ' ').replace(/\s+/g, ' ').trim();
  // Commas: drop trailing qualifications ("Amina Khan, MRCGP, MBBS"); what is
  // left with one comma is surname first ("Khan, Amina").
  let segs = cleaned.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  while (segs.length > 1 && looksPostNominal(segs[segs.length - 1])) segs.pop();
  if (segs.length === 2) cleaned = segs[1] + ' ' + segs[0];
  else cleaned = segs.join(' ');
  let prev;
  do { prev = cleaned; cleaned = cleaned.replace(NAME_TITLE_RE, '').trim(); } while (cleaned && cleaned !== prev);
  // Qualifications with no comma, at the end: "Amina Khan MRCGP".
  let parts = cleaned.split(' ').filter(Boolean);
  while (parts.length > 2 && POST_NOMINALS.indexOf(parts[parts.length - 1].replace(/[().]/g, '').toLowerCase()) !== -1) parts.pop();
  return parts.join(' ');
}
function splitName(fullName) {
  const cleaned = cleanPersonName(fullName);
  let parts = cleaned.split(' ').filter(Boolean);
  if (!parts.length) return { firstName: '', lastName: '' };
  // ALL CAPS or all lower case was typed in a hurry: tidy it. Mixed case
  // ("McDonald", "de Souza") is left exactly as typed.
  const letters = cleaned.replace(/[^A-Za-z\u00C0-\u024F]/g, '');
  if (letters && (letters === letters.toUpperCase() || letters === letters.toLowerCase())) parts = parts.map(titleCaseWord);
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}
// How to greet them: the first name, or "Dr Khan" when only an initial was
// given ("Dr A Khan"), or '' (callers then say "there").
function greetingNameOf(fullName) {
  const sp = splitName(fullName);
  const clean = function (v) { return String(v || '').replace(/[^\p{L}\p{M}'\u2019 -]/gu, '').replace(/^[-'\u2019 ]+|[-'\u2019 ]+$/g, ''); };
  const first = clean(sp.firstName).replace(/ /g, '');
  if (first.length >= 2) return first.slice(0, 40);
  const last = clean(sp.lastName).split(' ').filter(function (w) { return w.length >= 2; }).join(' ');
  if (last) return ('Dr ' + last).slice(0, 48);
  return '';
}
// The name we greet with: letters (any alphabet), hyphen and apostrophe only,
// so markup or stray punctuation typed into the name box can never reach a
// subject line. '' when nothing usable is left (callers then say "there").
function firstNameOf(fullName) {
  return greetingNameOf(fullName);
}

// Phone for the WhatsApp leg of an off-app match. We NEVER guess a country
// (2026-12-18 test: "7700 900123" was sent to +7700900123, a stranger).
// Accepted, and nothing else:
//   +<country><number>          as typed
//   00<country><number>         international dialling prefix
//   04XXXXXXXX                  Australian mobile, local form  -> +61
//   07XXXXXXXXX                 UK mobile, local form          -> +44
// A number with an extension ("ext 5", "x12") is refused: WhatsApp cannot
// ring an extension and the digits would run into the number.
// Returns { e164, ok, reason }: reason is 'no_country_code' when the number
// just needs its country code, else 'bad_phone'.
function normaliseDoctorPhone(raw) {
  const s0 = String(raw == null ? '' : raw).trim();
  if (!s0) return { e164: '', ok: false, reason: 'bad_phone' };
  if (/(?:ext\.?|extension|x)\s*\d/i.test(s0) || /[#;,]\s*\d/.test(s0)) return { e164: '', ok: false, reason: 'bad_phone' };
  if (/[^\d+\s().\-\u2010-\u2015]/.test(s0)) return { e164: '', ok: false, reason: 'bad_phone' };
  const plus = s0.charAt(0) === '+';
  if (s0.indexOf('+', 1) !== -1) return { e164: '', ok: false, reason: 'bad_phone' };
  let digits = s0.replace(/\D/g, '');
  if (!digits) return { e164: '', ok: false, reason: 'bad_phone' };
  if (!plus) {
    if (digits.indexOf('00') === 0) digits = digits.slice(2);            // 0044 7700... international prefix
    else if (/^07\d{9}$/.test(digits)) digits = '44' + digits.slice(1);  // UK mobile, local form
    else if (/^04\d{8}$/.test(digits)) digits = '61' + digits.slice(1);  // Australian mobile, local form
    else return { e164: '', ok: false, reason: 'no_country_code' };       // anything else: we cannot know the country
  }
  digits = digits.replace(/^(44|61)0/, '$1');                            // "+44 (0)7700..."
  const ok = /^[1-9]\d{7,14}$/.test(digits);
  return { e164: ok ? '+' + digits : '', ok: ok, reason: ok ? '' : 'bad_phone' };
}

// Also take a practice's website domain and phone number out of free text.
// domains: ['kookaburramedical.com.au']; phones: any format (matched on digits).
function scrubContacts(text, domains, phones) {
  let out = String(text == null ? '' : text);
  (Array.isArray(domains) ? domains : []).forEach(function (d) {
    const host = String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
    if (host.length < 5 || host.indexOf('.') === -1) return;
    // The path stops before closing punctuation, so "see x.com.au/about." keeps its full stop.
    out = out.replace(new RegExp('(?:https?:\\/\\/)?(?:www\\.)?(?:[A-Za-z0-9._%+-]+@)?' + escapeRegExp(host) + '(?:\\/[^\\s]*[^\\s.,;:!?)\\]\'"])?', 'gi'), 'the practice website');
  });
  (Array.isArray(phones) ? phones : []).forEach(function (p) {
    const digits = String(p || '').replace(/\D/g, '').replace(/^(61|0)/, '');
    if (digits.length < 8) return;
    // Not inside a longer run of digits, and separators are only eaten BETWEEN digits.
    const pattern = '(?<![\\d+])\\(?(?:\\+?61[\\s().-]*|0)?' + digits.split('').join('[\\s().-]*') + '(?!\\d)';
    out = out.replace(new RegExp(pattern, 'g'), 'the practice phone number');
  });
  return out;
}

function isEmailShape(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '')) && String(email).length <= 254;
}
function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
}

// Validate + normalise the POST /api/ats/offapp-matches body. The doctor's
// name/email/phone may be blank when enquiry_id is given: the server fills the
// gaps from the lead row and then calls validateDoctor() on the result.
function normaliseCreateBody(body) {
  const b = (body && typeof body === 'object') ? body : {};
  const d = (b.doctor && typeof b.doctor === 'object') ? b.doctor : {};
  const fail = function (message, extra) { return Object.assign({ ok: false, code: 'invalid', message: message }, extra || {}); };

  const enquiryRaw = cleanLine(b.enquiry_id, 64);
  if (enquiryRaw && !isUuid(enquiryRaw)) return fail('That lead id is not valid.');

  const rawIds = Array.isArray(b.career_role_ids) ? b.career_role_ids : [];
  const roleIds = [];
  for (let i = 0; i < rawIds.length; i++) {
    const id = cleanLine(rawIds[i], 64);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return fail('One of the chosen jobs is not valid.');
    if (roleIds.indexOf(id) === -1) roleIds.push(id);
  }
  if (!roleIds.length) return fail('Choose at least one job to match this doctor to.');
  if (roleIds.length > MAX_ROLES_PER_SEND) return fail('You can match a doctor to at most ' + MAX_ROLES_PER_SEND + ' jobs at a time.');

  const email = cleanLine(d.email, 254).toLowerCase();
  if (email && !isEmailShape(email)) return fail('That email address does not look right.');

  return {
    ok: true,
    value: {
      name: cleanLine(d.name, 160),
      email: email,
      phone: cleanLine(d.phone, 32),
      enquiryId: enquiryRaw ? enquiryRaw.toLowerCase() : '',
      roleIds: roleIds,
      note: cleanBlock(noDashes(typeof b.note === 'string' ? b.note : ''), NOTE_MAX),
      sendEmail: b.send_email === true,
      sendWhatsapp: b.send_whatsapp === true
    }
  };
}

function validateDoctor(doctor) {
  const d = doctor || {};
  if (!cleanLine(d.name)) return { ok: false, code: 'invalid', message: 'The doctor\'s name is needed.' };
  if (!isEmailShape(d.email)) return { ok: false, code: 'invalid', message: 'A valid email address for the doctor is needed.' };
  return { ok: true };
}

function cleanDeclineReason(reason) {
  return cleanBlock(typeof reason === 'string' ? reason : '', DECLINE_REASON_MAX);
}

// ── links + headline ────────────────────────────────────────────────────────
function buildMatchLink(baseUrl, token) {
  return String(baseUrl || '').replace(/\/+$/, '') + '/pages/practice-match?t=' + encodeURIComponent(String(token || ''));
}

// One line naming the opening WITHOUT naming the practice. `publicJob` is the
// always-masked public job payload (sanitizePublicJob output), never a raw row.
function maskedHeadline(publicJob) {
  const j = publicJob || {};
  const title = cleanLine(noDashes(j.title), 140) || 'GP position in Australia';
  const location = cleanLine(noDashes(j.location_label), 80);
  if (!location || location.toLowerCase() === 'australia') return title;
  const place = location.split(',')[0].trim().toLowerCase();
  if (place && title.toLowerCase().indexOf(place) !== -1) return title;
  return title + ', ' + location;
}

function formatExpiryDate(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  // Built by hand (UTC) so the wording is the same on every machine: the
  // built-in formatter adds or drops a comma depending on its version.
  const d = new Date(t);
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return days[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + months[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}

function noteHtml(note) {
  const n = cleanBlock(noDashes(note), NOTE_MAX);
  if (!n) return '';
  return '<div style="margin:0 0 20px;padding:14px 16px;background:#f8fafc;border-left:3px solid #2563eb;border-radius:8px">'
    + '<p style="font-size:13px;font-weight:700;color:#0f172a;margin:0 0 6px">A note from our team</p>'
    + '<p style="font-size:15px;color:#334155;line-height:1.6;margin:0">' + escHtml(n).replace(/\n/g, '<br>') + '</p></div>';
}

const P = '<p style="font-size:15px;color:#334155;line-height:1.6;margin:0 0 16px">';

// ── invitation email ────────────────────────────────────────────────────────
// items: [{ headline, link }] (headline already masked). One section per
// practice, each with its own button. Returns the parts server.js hands to
// buildCareerEmailHtml ({ title, bodyHtml }) plus a plain-text alternative.
// http(s) only, or ''. Used for the practice website shown to a matched doctor.
function safeHttpUrl(value) {
  const v = String(value == null ? '' : value).trim();
  if (!/^https?:\/\/[^\s<>"']+$/i.test(v) || v.length > 300) return '';
  return v;
}
function displayUrl(url) {
  return String(url || '').replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '');
}
// What the WhatsApp template says after "matched you with a practice we think
// suits you:". Real name + place when we may name it, else the masked headline.
function whatsappPracticeLabel(practiceName, suburb, state, fallbackHeadline) {
  const name = cleanLine(noDashes(practiceName), 120);
  if (!name) return cleanLine(noDashes(fallbackHeadline), 200) || 'GP position in Australia';
  const place = [cleanLine(suburb, 60), cleanLine(state, 20)].filter(Boolean).join(' ');
  return place ? name + ', ' + place : name;
}

function buildInviteEmail(opts) {
  const o = opts || {};
  const items = (Array.isArray(o.items) ? o.items : []).filter(function (it) { return it && it.link; });
  const first = firstNameOf(o.doctorName) || 'there';
  const many = items.length > 1;
  const expiry = formatExpiryDate(o.expiresAt);
  const note = cleanBlock(noDashes(o.note), NOTE_MAX);

  const subject = many
    ? (first !== 'there' ? first + ', we have ' : 'We have ') + items.length + ' practices in Australia for you to look at'
    : (first !== 'there' ? first + ', we have ' : 'We have ') + 'a practice in Australia for you to look at';
  const title = many ? 'Practices we think suit you' : 'A practice we think suits you';
  const intro = many
    ? 'We have been through our open positions and picked out ' + items.length + ' practices in Australia that we think are a good fit for you.'
    : 'We have been through our open positions and picked out a practice in Australia that we think is a good fit for you.';
  const howTo = many
    ? 'Open each one to see the location, the earnings and what the practice offers. If you like one, tap "Yes, put me forward" on its page and we will introduce you. We can put you forward to two practices at a time, so start with your favourites. If one is not right, tap "Not for me" and we will keep looking.'
    : 'Open it to see the location, the earnings and what the practice offers. If you like it, tap "Yes, put me forward" and we will introduce you. If it is not right, tap "Not for me" and we will keep looking.';
  const privacy = 'Saying yes does not commit you to anything, it simply lets us put you forward.';
  const expiryLine = expiry
    ? (many ? 'These links are open until ' : 'This link is open until ') + expiry + '.'
    : '';

  let html = P + 'Hi ' + escHtml(first) + ',</p>' + P + escHtml(intro) + '</p>' + noteHtml(note);
  items.forEach(function (it, i) {
    const headline = cleanLine(noDashes(it.headline), 200) || 'GP position in Australia';
    // Owner 2026-12-18: a doctor we match is told the practice name and website.
    const pName = cleanLine(noDashes(it.practiceName), 160);
    const pSite = safeHttpUrl(it.website);
    html += '<div style="margin:0 0 16px;padding:18px;border:1px solid #e2e8f0;border-radius:12px">'
      + (many ? '<p style="font-size:12px;font-weight:700;color:#64748b;letter-spacing:.04em;text-transform:uppercase;margin:0 0 6px">Practice ' + (i + 1) + '</p>' : '')
      + (pName
        ? '<p style="font-size:17px;font-weight:700;color:#0f172a;line-height:1.35;margin:0 0 4px">' + escHtml(pName) + '</p>'
          + '<p style="font-size:14px;color:#475569;line-height:1.5;margin:0 0 ' + (pSite ? '6px' : '14px') + '">' + escHtml(headline) + '</p>'
          + (pSite ? '<p style="font-size:14px;line-height:1.5;margin:0 0 14px"><a href="' + escHtml(pSite) + '" style="color:#2563eb">' + escHtml(displayUrl(pSite)) + '</a></p>' : '')
        : '<p style="font-size:16px;font-weight:700;color:#0f172a;line-height:1.4;margin:0 0 14px">' + escHtml(headline) + '</p>')
      + '<a href="' + escHtml(it.link) + '" style="display:inline-block;padding:12px 26px;background:#2563eb;color:#fff;font-weight:700;font-size:15px;text-decoration:none;border-radius:12px">View this practice</a>'
      + '</div>';
  });
  html += P + escHtml(howTo) + '</p>' + P + escHtml(privacy) + '</p>';
  if (expiryLine) html += P + escHtml(expiryLine) + '</p>';
  html += P + 'Any questions, just reply to this email.</p>';

  let text = 'Hi ' + first + ',\n\n' + intro + '\n\n';
  if (note) text += 'A note from our team:\n' + note + '\n\n';
  items.forEach(function (it, i) {
    const headline = cleanLine(noDashes(it.headline), 200) || 'GP position in Australia';
    const pName = cleanLine(noDashes(it.practiceName), 160);
    const pSite = safeHttpUrl(it.website);
    text += (many ? (i + 1) + '. ' : '') + (pName ? pName + '\n' : '') + headline + '\n'
      + (pName && pSite ? 'Practice website: ' + pSite + '\n' : '') + 'View this practice: ' + it.link + '\n\n';
  });
  text += howTo + '\n\n' + privacy + '\n\n' + (expiryLine ? expiryLine + '\n\n' : '') + 'Any questions, just reply to this email.\n\nThe GP Link team';

  return { subject: subject, title: title, bodyHtml: html, text: text };
}

// ── WhatsApp copy-paste text ────────────────────────────────────────────────
function buildShareText(opts) {
  const o = opts || {};
  const items = (Array.isArray(o.items) ? o.items : []).filter(function (it) { return it && it.link; });
  const first = firstNameOf(o.doctorName) || 'there';
  const many = items.length > 1;
  const expiry = formatExpiryDate(o.expiresAt);
  let text = 'Hi ' + first + ', '
    + (many
      ? 'we have picked out ' + items.length + ' practices in Australia that we think suit you. Have a look and tell us what you think:'
      : 'we have picked out a practice in Australia that we think suits you. Have a look and tell us what you think:')
    + '\n\n';
  items.forEach(function (it, i) {
    const headline = cleanLine(noDashes(it.headline), 200) || 'GP position in Australia';
    const pName = cleanLine(noDashes(it.practiceName), 160);
    text += (many ? (i + 1) + '. ' : '') + (pName ? pName + ' (' + headline + ')' : headline) + '\n' + it.link + '\n\n';
  });
  text += (expiry ? (many ? 'The links are open until ' : 'The link is open until ') + expiry + '. ' : '')
    + 'Any questions, just message me here.';
  return text;
}

// ── accept confirmation email (to the doctor) ───────────────────────────────
function buildAcceptEmail(opts) {
  const o = opts || {};
  const first = firstNameOf(o.doctorName) || 'there';
  const headline = cleanLine(noDashes(o.headline), 200) || 'the GP position in Australia';
  // Three account states: brand new with a working set-password link, brand
  // new but the link could not be made (point them at "Forgot password"), or
  // an account they already had.
  // (A set-password link is also sent to a doctor whose account we made on an
  // earlier yes and who has never signed in: o.needsPassword.)
  const isNew = (!!o.accountCreated || !!o.needsPassword) && !!o.setPasswordUrl;
  const newNoLink = (!!o.accountCreated || !!o.needsPassword) && !o.setPasswordUrl;
  const firstAccount = !!o.accountCreated;
  const steps = [
    'We introduce you to the practice.',
    'The practice reviews your profile.',
    'We arrange an interview time that suits you both.'
  ];
  // The CV can be added on the doctor's own private page (the same link they
  // accepted on) or sent back by reply. The link is only offered when we have it.
  const cvUrl = /^https?:\/\//i.test(String(o.cvUrl || '')) ? String(o.cvUrl) : '';
  // We already hold their CV: do not ask for it again.
  const cv = o.cvOnFile
    ? 'We already have your CV on file, so there is nothing more you need to send us for now.'
    : (cvUrl
      ? 'One thing we need from you: your CV, so we can share it with the practice. You can add it on your private page, or reply to this email with it attached.'
      : 'One thing we need from you: please reply to this email with your CV attached, so we can share it with the practice.');
  const accountLead = firstAccount
    ? 'We have also set up a GP Link account for you, so you can follow your progress in our app. '
    : 'Your GP Link account is ready whenever you want to follow your progress in our app. ';
  const account = isNew
    ? accountLead + 'Use the button below to set your password. The button works for 24 hours.'
    : (newNoLink
      ? accountLead + 'To choose your password, open the sign-in page and use "Forgot password" with this email address.'
      : 'You can sign in to your GP Link account at any time to follow your progress.');
  const opening = 'Thank you for saying yes. We have recorded your interest in this position: ' + headline + '.';

  let html = P + 'Hi ' + escHtml(first) + ',</p>' + P + escHtml(opening) + '</p>'
    + '<p style="font-size:15px;font-weight:700;color:#0f172a;margin:0 0 8px">What happens next</p>'
    + '<ol style="font-size:15px;color:#334155;line-height:1.6;margin:0 0 16px;padding-left:20px">'
    + steps.map(function (s) { return '<li>' + escHtml(s) + '</li>'; }).join('') + '</ol>'
    + P + escHtml(cv) + '</p>'
    + ((cvUrl && !o.cvOnFile) ? P + '<a href="' + escHtml(cvUrl) + '" style="color:#2563eb;font-weight:700">Add your CV</a></p>' : '')
    + P + escHtml(account) + '</p>';

  const text = 'Hi ' + first + ',\n\n' + opening + '\n\nWhat happens next\n'
    + steps.map(function (s, i) { return (i + 1) + '. ' + s; }).join('\n')
    + '\n\n' + cv + ((cvUrl && !o.cvOnFile) ? '\nAdd your CV: ' + cvUrl : '') + '\n\n' + account + '\n'
    + (isNew ? 'Set your password: ' + o.setPasswordUrl : (o.signinUrl ? 'Sign in: ' + o.signinUrl : ''))
    + '\n\nThe GP Link team';

  return {
    subject: (first !== 'there' ? 'Thanks ' + first + ', ' : 'Thank you, ') + 'here is what happens next',
    title: 'Thank you, we have your answer',
    bodyHtml: html,
    text: text,
    ctaText: isNew ? 'Set your password' : (o.signinUrl ? (newNoLink ? 'Open the sign-in page' : 'Sign in to GP Link') : ''),
    ctaUrl: isNew ? o.setPasswordUrl : (o.signinUrl || ''),
    footer: isNew
      ? 'If the button has expired, use "Forgot password" on the sign-in page and we will send you a new one.'
      : ''
  };
}

// ── CV upload from the doctor's private page ─────────────────────────────────
// What the file really is, read from its first bytes rather than from what the
// browser says. 'pdf' | 'docx' | 'doc' (legacy Word) | '' (anything else).
function sniffCvKind(buffer) {
  const b = buffer;
  if (!b || typeof b.length !== 'number' || b.length < 4) return '';
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf';
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'docx';
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return 'doc';
  return '';
}

const CV_MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword'
};

// Decide the upload's type from BOTH the declared type (mime, or the file
// extension when the browser sent none) and the bytes. They must agree, with
// one exception: the two Word formats. A .docx saved as "cv.doc" (or the other
// way round) is still that doctor's Word CV, so there the bytes decide.
// Returns { kind, mime } or { kind: '' } when the file is not one we take.
function resolveCvType(buffer, mimeType, fileName) {
  const sniffed = sniffCvKind(buffer);
  const mime = String(mimeType || '').trim().toLowerCase();
  const name = String(fileName || '').toLowerCase();
  let declared = '';
  if (mime && mime !== 'application/octet-stream') {
    if (mime === CV_MIME.pdf) declared = 'pdf';
    else if (mime === CV_MIME.docx) declared = 'docx';
    else if (mime === CV_MIME.doc) declared = 'doc';
    else declared = 'other';
  } else if (/\.pdf$/.test(name)) declared = 'pdf';
  else if (/\.docx$/.test(name)) declared = 'docx';
  else if (/\.doc$/.test(name)) declared = 'doc';
  else declared = 'other';
  const bothWord = (sniffed === 'doc' || sniffed === 'docx') && (declared === 'doc' || declared === 'docx');
  if (!sniffed || declared === 'other' || (declared !== sniffed && !bothWord)) return { kind: '', sniffed: sniffed, declared: declared };
  return { kind: sniffed, mime: CV_MIME[sniffed], sniffed: sniffed, declared: declared };
}

// The name a doctor's CV is stored, shown back and attached under. Keeps their
// own name for it in any script, drops anything that is a path, a control
// character or unsafe in a header or on disk, and always ends in the extension
// of what the file REALLY is ('cv.pdf.exe' holding a PDF becomes 'cv.pdf.pdf').
function safeCvFileName(rawName, kind) {
  const ext = kind === 'pdf' ? '.pdf' : kind === 'docx' ? '.docx' : kind === 'doc' ? '.doc' : '';
  let name = String(rawName == null ? '' : rawName).normalize('NFC').split(/[\\/]/).pop() || '';
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[<>:"|?*;,=%&#`'$!^{}\[\]~+@]/g, '_')
    .replace(/[^\p{L}\p{N}\p{M} ._()\-]/gu, '_')
    .replace(/\s+/g, ' ').replace(/_{2,}/g, '_').replace(/^[ ._]+|[ .]+$/g, '');
  let stem = name;
  if (ext) {
    // Peel off a matching extension (and a Word one when the other Word kind).
    const m = /\.(pdf|docx?|DOCX?|PDF)$/i.exec(stem);
    if (m) {
      const had = m[1].toLowerCase();
      const wordSwap = (had === 'doc' || had === 'docx') && (kind === 'doc' || kind === 'docx');
      if ('.' + had === ext || wordSwap) stem = stem.slice(0, -m[0].length);
    }
  }
  stem = stem.replace(/[ ._]+$/g, '');
  if (!/[\p{L}\p{N}]/u.test(stem)) stem = 'cv';
  const max = 160 - ext.length;
  if (stem.length > max) stem = stem.slice(0, max).replace(/[ ._]+$/g, '') || 'cv';
  return stem + ext;
}

// Strip an optional "data:<mime>;base64," prefix. Returns { base64, mime }.
function splitDataUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const m = /^data:([^;,]*)(?:;[^,]*)?,/i.exec(raw.slice(0, 200));
  if (!m) return { base64: raw, mime: '' };
  return { base64: raw.slice(m[0].length), mime: String(m[1] || '').toLowerCase() };
}

module.exports = {
  safeHttpUrl,
  displayUrl,
  whatsappPracticeLabel,
  sniffCvKind,
  resolveCvType,
  splitDataUrl,
  safeCvFileName,
  OFFAPP_MATCH_WINDOW_DAYS,
  MAX_ROLES_PER_SEND,
  ACCEPT_CLAIM_STALE_MS,
  STORED_STATUSES,
  windowDays,
  generateToken,
  isValidToken,
  expiryIso,
  effectiveStatus,
  scrubNames,
  findPracticeWordMentions,
  cleanPersonName,
  greetingNameOf,
  isGenericName,
  scrubContacts,
  normaliseDoctorPhone,
  noDashes,
  splitName,
  firstNameOf,
  isUuid,
  normaliseCreateBody,
  validateDoctor,
  cleanDeclineReason,
  buildMatchLink,
  maskedHeadline,
  formatExpiryDate,
  buildInviteEmail,
  buildShareText,
  buildAcceptEmail
};
