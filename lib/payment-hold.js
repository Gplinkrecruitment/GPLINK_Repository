'use strict';

// Payment holds (owner 9 Dec 2026: "we talked to the practice and agreed to
// delay next instalment ... to when she submits the comparability assessment,
// financial board should update accordingly").
//
// A hold says: money for this doctor is paused until something happens. It
// lives on the doctor's pipeline_people row as metadata.payment_hold (jsonb, no
// migration), next to expected_start, and is read the same way (first row of
// the person that has one):
//
//   { until:       the event in plain words, 3..120 chars
//                  ("she submits the comparability assessment"),
//     date:        'YYYY-MM-DD' | null   best estimate of when that happens,
//     agreed_with: string | null         ("the practice"),
//     note:        string | null         (the live refresh keeps the exact words here),
//     set_by:      'owner' | 'live-refresh',
//     set_at:      ISO,
//     met_at:      ISO | null            the event has happened: the hold has ended,
//     met_note:    string | null }
//
// When the owner removes a hold, metadata.payment_hold_dismissed
// { until, note, at } is left behind so the reader does not re-create it from
// the same messages; setting a hold again clears that marker.
//
// Pure: no DB, no env. Used by lib/income-forecast.js (where the money lands),
// lib/ceo-pipeline.js (the board), lib/pipeline-live-refresh.js (the 12-hourly
// reader) and POST /api/ceo/pipeline/person/:id/payment-hold in server.js.

var UNTIL_MIN = 3;
var UNTIL_MAX = 120;
var NOTE_MAX = 240;
var WHO_MAX = 80;
var ACTORS = ['owner', 'live-refresh'];
var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function str(v) { return v == null ? '' : String(v); }
// One line, no em or en dashes (the board never shows them).
function clean(v, max) {
  var s = str(v).replace(/\s+/g, ' ').replace(/\s*[—–]\s*/g, ', ').trim();
  return s.length > max ? s.slice(0, max).trimEnd() : s;
}
function validDate(v) {
  var s = str(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  var t = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
}
function isoOrNull(v) {
  var t = Date.parse(str(v));
  return v && Number.isFinite(t) ? new Date(t).toISOString() : null;
}
// '2027-02-12' -> '12 Feb 2027' (always with the year).
function fmtDate(d) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(d));
  return m ? Number(m[3]) + ' ' + MON[Number(m[2]) - 1] + ' ' + m[1] : '';
}
// "until she submits …" / "Until she submits …." -> "she submits …"
function cleanUntil(v) {
  return clean(str(v).replace(/^\s*(?:on hold\s+)?until\s+/i, ''), UNTIL_MAX).replace(/[.;,\s]+$/, '');
}

// What is stored on a row -> a tidy hold, or null when there is none.
function readHold(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  var until = cleanUntil(v.until);
  if (until.length < UNTIL_MIN) return null;
  return {
    until: until,
    date: validDate(v.date),
    agreed_with: clean(v.agreed_with, WHO_MAX) || null,
    note: clean(v.note, NOTE_MAX) || null,
    set_by: v.set_by === 'live-refresh' ? 'live-refresh' : 'owner',
    set_at: isoOrNull(v.set_at),
    met_at: isoOrNull(v.met_at),
    met_note: clean(v.met_note, NOTE_MAX) || null
  };
}
// A hold that still pauses money (the event has not happened yet).
function isActive(h) { return !!h && !h.met_at; }

// 'on hold until she submits the comparability assessment, about 12 Feb 2027'
function holdText(h) {
  if (!h) return '';
  return 'on hold until ' + h.until + (h.date ? ', about ' + fmtDate(h.date) : '');
}

// Checks what the owner (or the reader) sent. Returns
// { ok: true, value: { until, date, agreed_with, note } } or { ok: false, message }.
function validateHoldInput(input) {
  var b = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  var raw = str(b.until).replace(/\s+/g, ' ').trim();
  var until = cleanUntil(raw);
  if (until.length < UNTIL_MIN) return { ok: false, message: 'Say what has to happen before the payment restarts (at least ' + UNTIL_MIN + ' characters).' };
  if (raw.replace(/^\s*(?:on hold\s+)?until\s+/i, '').length > UNTIL_MAX) return { ok: false, message: 'Keep "until what happens" to ' + UNTIL_MAX + ' characters or fewer.' };
  var date = null;
  if (!(b.date === undefined || b.date === null || str(b.date).trim() === '')) {
    date = validDate(b.date);
    if (!date) return { ok: false, message: 'date must be YYYY-MM-DD or left empty' };
  }
  return { ok: true, value: { until: until, date: date, agreed_with: clean(b.agreed_with, WHO_MAX) || null, note: clean(b.note, NOTE_MAX) || null } };
}

// The one place a hold is put on (or taken off) a row's metadata.
//   metadata: the row's current metadata (any other key is kept untouched)
//   input:    { until, date|null, agreed_with|null, note|null }  or  { clear: true }
//   opts:     { by: 'owner' (default) | 'live-refresh', nowMs }
// Returns { ok: true, metadata, hold (null when cleared), cleared, event }
//      or { ok: false, message }.
function buildPaymentHoldPatch(metadata, input, opts) {
  var o = opts || {};
  var meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? Object.assign({}, metadata) : {};
  var b = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  var nowMs = Number.isFinite(Number(o.nowMs)) && o.nowMs != null ? Number(o.nowMs) : Date.now();
  if (b.clear === true || b.clear === 'true') {
    // Remember what was removed, so the 12-hourly reader does not put the same
    // hold straight back from the same messages (metadata.payment_hold_dismissed).
    var was = readHold(meta.payment_hold);
    if (was) meta.payment_hold_dismissed = { until: was.until, note: was.note, at: new Date(nowMs).toISOString() };
    delete meta.payment_hold;
    return { ok: true, metadata: meta, hold: null, cleared: true, event: 'Payment hold removed' };
  }
  var checked = validateHoldInput(b);
  if (!checked.ok) return checked;
  var by = ACTORS.indexOf(o.by) !== -1 ? o.by : 'owner';
  delete meta.payment_hold_dismissed;
  var hold = {
    until: checked.value.until, date: checked.value.date, agreed_with: checked.value.agreed_with, note: checked.value.note,
    set_by: by, set_at: new Date(nowMs).toISOString(), met_at: null, met_note: null
  };
  meta.payment_hold = hold;
  return { ok: true, metadata: meta, hold: hold, cleared: false, event: 'Payment put on hold until ' + hold.until + (hold.date ? ' (about ' + fmtDate(hold.date) + ')' : '') };
}

module.exports = {
  buildPaymentHoldPatch: buildPaymentHoldPatch,
  validateHoldInput: validateHoldInput,
  readHold: readHold,
  isActive: isActive,
  holdText: holdText,
  fmtDate: fmtDate,
  validDate: validDate,
  UNTIL_MIN: UNTIL_MIN,
  UNTIL_MAX: UNTIL_MAX,
  NOTE_MAX: NOTE_MAX
};
