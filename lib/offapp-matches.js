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

function expiryIso(nowMs, days) {
  const d = Number.isFinite(days) && days > 0 ? days : OFFAPP_MATCH_WINDOW_DAYS;
  return new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) + d * DAY_MS).toISOString();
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
// the doctor must never read that name. Names under 3 characters are ignored
// so a stray initial cannot mangle the whole note.
function scrubNames(text, names) {
  let out = String(text == null ? '' : text);
  const list = (Array.isArray(names) ? names : [])
    .map(function (n) { return String(n == null ? '' : n).trim(); })
    .filter(function (n) { return n.length >= 3; })
    .sort(function (a, b) { return b.length - a.length; });
  list.forEach(function (name) {
    out = out.replace(new RegExp(escapeRegExp(name).replace(/\s+/g, '\\s+'), 'gi'), 'the practice');
  });
  return out;
}

function splitName(fullName) {
  const cleaned = cleanLine(fullName, 160).replace(/^(dr|doctor)\.?\s+/i, '');
  const parts = cleaned.split(' ').filter(Boolean);
  if (!parts.length) return { firstName: '', lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}
function firstNameOf(fullName) {
  return splitName(fullName).firstName;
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
    ? 'Open each one to see the location, the earnings and what the practice offers. If you like one, tap Accept on its page and we will introduce you. If one is not right, tap "Not for me" and we will keep looking.'
    : 'Open it to see the location, the earnings and what the practice offers. If you like it, tap Accept and we will introduce you. If it is not right, tap "Not for me" and we will keep looking.';
  const privacy = 'We keep the practice name private at this stage. Saying yes does not commit you to anything, it simply lets us put you forward.';
  const expiryLine = expiry
    ? (many ? 'These links are open until ' : 'This link is open until ') + expiry + '.'
    : '';

  let html = P + 'Hi ' + escHtml(first) + ',</p>' + P + escHtml(intro) + '</p>' + noteHtml(note);
  items.forEach(function (it, i) {
    const headline = cleanLine(noDashes(it.headline), 200) || 'GP position in Australia';
    html += '<div style="margin:0 0 16px;padding:18px;border:1px solid #e2e8f0;border-radius:12px">'
      + (many ? '<p style="font-size:12px;font-weight:700;color:#64748b;letter-spacing:.04em;text-transform:uppercase;margin:0 0 6px">Practice ' + (i + 1) + '</p>' : '')
      + '<p style="font-size:16px;font-weight:700;color:#0f172a;line-height:1.4;margin:0 0 14px">' + escHtml(headline) + '</p>'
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
    text += (many ? (i + 1) + '. ' : '') + headline + '\nView this practice: ' + it.link + '\n\n';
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
    text += (many ? (i + 1) + '. ' : '') + headline + '\n' + it.link + '\n\n';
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
  const isNew = !!o.accountCreated && !!o.setPasswordUrl;
  const newNoLink = !!o.accountCreated && !o.setPasswordUrl;
  const steps = [
    'We introduce you to the practice.',
    'The practice reviews your profile.',
    'We arrange an interview time that suits you both.'
  ];
  // The CV can be added on the doctor's own private page (the same link they
  // accepted on) or sent back by reply. The link is only offered when we have it.
  const cvUrl = /^https?:\/\//i.test(String(o.cvUrl || '')) ? String(o.cvUrl) : '';
  const cv = cvUrl
    ? 'One thing we need from you: your CV, so we can share it with the practice. You can add it on your private page, or reply to this email with it attached.'
    : 'One thing we need from you: please reply to this email with your CV attached, so we can share it with the practice.';
  const account = isNew
    ? 'We have also set up a GP Link account for you, so you can follow your progress in our app. Use the button below to set your password. The button works for 24 hours.'
    : (newNoLink
      ? 'We have also set up a GP Link account for you, so you can follow your progress in our app. To choose your password, open the sign-in page and use "Forgot password" with this email address.'
      : 'You can sign in to your GP Link account at any time to follow your progress.');
  const opening = 'Thank you for saying yes. We have recorded your interest in this position: ' + headline + '.';

  let html = P + 'Hi ' + escHtml(first) + ',</p>' + P + escHtml(opening) + '</p>'
    + '<p style="font-size:15px;font-weight:700;color:#0f172a;margin:0 0 8px">What happens next</p>'
    + '<ol style="font-size:15px;color:#334155;line-height:1.6;margin:0 0 16px;padding-left:20px">'
    + steps.map(function (s) { return '<li>' + escHtml(s) + '</li>'; }).join('') + '</ol>'
    + P + escHtml(cv) + '</p>'
    + (cvUrl ? P + '<a href="' + escHtml(cvUrl) + '" style="color:#2563eb;font-weight:700">Add your CV</a></p>' : '')
    + P + escHtml(account) + '</p>';

  const text = 'Hi ' + first + ',\n\n' + opening + '\n\nWhat happens next\n'
    + steps.map(function (s, i) { return (i + 1) + '. ' + s; }).join('\n')
    + '\n\n' + cv + (cvUrl ? '\nAdd your CV: ' + cvUrl : '') + '\n\n' + account + '\n'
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
// extension when the browser sent none) and the bytes. They must agree.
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
  if (!sniffed || declared === 'other' || declared !== sniffed) return { kind: '', sniffed: sniffed, declared: declared };
  return { kind: sniffed, mime: CV_MIME[sniffed], sniffed: sniffed, declared: declared };
}

// Strip an optional "data:<mime>;base64," prefix. Returns { base64, mime }.
function splitDataUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const m = /^data:([^;,]*)(?:;[^,]*)?,/i.exec(raw.slice(0, 200));
  if (!m) return { base64: raw, mime: '' };
  return { base64: raw.slice(m[0].length), mime: String(m[1] || '').toLowerCase() };
}

module.exports = {
  sniffCvKind,
  resolveCvType,
  splitDataUrl,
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
