'use strict';
// Outbound AI phone calls to GP leads ("Hazel" on Retell) — the pure, testable
// half. server.js binds env, Supabase and the HTTP routes around these helpers:
//
//   /api/cron/lead-calls            every 5 min: pick leads, place calls via Retell
//   /api/webhooks/retell            call_started / call_ended / call_analyzed
//   /api/retell/tools/*             the tools Hazel calls mid-conversation
//
// Everything here is deterministic given its inputs (the clock is always an
// argument), so the decision rules can be pinned by tests without a server.
//
// Lead state lives on site_enquiries.metadata.consult:
//   consult.ai_call      — the latest call (status, outcome, attempt, timestamps, summary)
//   consult.ai_calls     — history, one entry per completed attempt
//   consult.stopped      — gains two values: 'do_not_call' and 'not_interested'
//   consult.calls_paused — owner switched Hazel off for this one lead (Leads tab)
//   consult.call_back_at — owner asked for a call at/after this time (Leads tab);
//                          cleared when the call is placed
// Full call records (transcript, recording, analysis) go to the lead_calls table.

const crypto = require('crypto');
const { gpTzForCountry } = require('./interview-meetings');
const consultNoShow = require('./consult-noshow');

const SUPPORTED_COUNTRIES = ['uk', 'ie', 'nz', 'au'];

// Dial codes we are prepared to ring. A lead whose number carries any other
// code is skipped (the funnel only serves these four markets).
const DIAL_CODE_COUNTRY = { '+44': 'uk', '+353': 'ie', '+64': 'nz', '+61': 'au' };

// Local calling hours, in the LEAD's timezone. Minutes from midnight.
// Mon–Fri 09:00–19:30, Sat 10:00–16:00, never on Sunday. Night-time leads
// book a third as often as daytime ones (meta-performance notes, Oct 2026),
// and nobody wants a recruiter at 9pm — so the cron simply waits for morning.
// Weekends 10:00-18:00 both days (owner 2026-10-31).
const CALL_WINDOWS = {
  weekday: [9 * 60, 19 * 60 + 30],
  saturday: [10 * 60, 18 * 60],
  sunday: [10 * 60, 18 * 60]
};

// Past leads ("backlog": older than cfg.backlogAfterMs with no call-back due)
// only ring when a UK GP can actually pick up: lunch and after surgery on
// weekdays, all day at the weekend (owner 2026-10-31, "backlog windows" and
// "on weekends lets do calls from 10am to 6pm"; the first live day's one booking
// came at 18:50, the morning calls all hit voicemail). Fresh leads keep the wide
// window because speed-to-lead beats timing. A day may hold several ranges.
const BACKLOG_WINDOWS = {
  weekday: [[12 * 60 + 30, 13 * 60 + 30], [17 * 60 + 30, 19 * 60 + 30]],
  saturday: [[10 * 60, 18 * 60]],
  sunday: [[10 * 60, 18 * 60]]
};

// Settings the server may learn at runtime (runtime_kv, no deploy) and push in
// here so every caller of parseLeadCallConfig sees them. Today: whether the
// owner has pressed "Start calling" on the Zoho leads tab.
let RUNTIME_OVERRIDES = {};
function setLeadCallRuntime(overrides) { RUNTIME_OVERRIDES = Object.assign({}, overrides || {}); }

// Outcomes a call can end with. `terminal` outcomes mean "never ring again".
const OUTCOMES = {
  booked:             { label: 'Booked on the call',      terminal: true },
  callback_requested: { label: 'Asked to be called back', terminal: false },
  // A trainee too far from finishing to book: rung again a month before
  // they finish (owner rule, 29 Oct), however far off that is.
  training_too_early: { label: 'Trainee — rings a month before they finish', terminal: false },
  link_sent:          { label: 'Booking link sent',       terminal: true },
  not_interested:     { label: 'Not interested',          terminal: true },
  not_a_gp:           { label: 'Not a GP',                terminal: true },
  wrong_number:       { label: 'Wrong number',            terminal: true },
  do_not_call:        { label: 'Asked not to be called',  terminal: true },
  already_booked:     { label: 'Already booked',          terminal: true },
  transferred:        { label: 'Transferred to the team', terminal: true },
  voicemail:          { label: 'Voicemail',               terminal: false },
  no_answer:          { label: 'No answer',               terminal: false },
  failed:             { label: 'Call failed',             terminal: false },
  unclear:            { label: 'Spoke, outcome unclear',  terminal: false }
};

// Outcomes that carry a callback_at the dialler must honour.
const CALLBACK_OUTCOMES = ['callback_requested', 'training_too_early'];

// When to ring a trainee back: a month before the finish date they gave.
// Accepts "2027-08", "2027-08-15", "August 2027", "Aug 2027". Returns an ISO
// instant, or '' when the date can't be read or is already within a month
// (the caller then falls back to an ordinary call-back).
const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
function trainingCallbackAt(finishes, nowMs) {
  const t = String(finishes || '').trim().toLowerCase();
  const now = Number(nowMs) || Date.now();
  let y = NaN, m = NaN, d = 1;
  let mm = t.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/);
  if (mm) { y = +mm[1]; m = +mm[2] - 1; if (mm[3]) d = +mm[3]; }
  else {
    mm = t.match(/([a-z]{3,})\.?\s+(\d{4})/);
    if (mm && MONTHS.indexOf(mm[1].slice(0, 3)) !== -1) { m = MONTHS.indexOf(mm[1].slice(0, 3)); y = +mm[2]; }
  }
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 0 || m > 11) return '';
  const finishMs = Date.UTC(y, m, Math.min(Math.max(d, 1), 28), 12);
  const ringMs = finishMs - 30 * 86400000;
  if (!(ringMs > now + 86400000)) return '';
  if (ringMs > now + 3 * 365 * 86400000) return '';
  return new Date(ringMs).toISOString();
}

// A "wrong number" the call itself argues against: a call-screening service
// or automated assistant answered (it is not the person), or whoever answered
// confirmed they were the doctor. Returns the reason, or ''. Such a call is
// recorded as "unclear" instead, so the lead keeps its normal retry rather
// than being closed for good on a misheard call (23 Nov: Dr Mo confirmed his
// name and was still marked wrong number; 4 screening calls likewise).
const SCREENING_RE = /(call screening|screening service|screen(ing)? (your|this) call|record your name|say your name|state your name|(reason|purpose) (for|of) (your|the|this) call|google (assistant|voice)|the person you('| a)re (calling|trying to reach)|please stay on the line|is using (a )?(call )?screening|press (one|two|\d))/i;
const CONFIRM_RE = /^\s*(yes|yeah|yep|yup|speaking|that'?s me|it is|this is (he|she|him|her|me|doctor|dr)|that'?s right|correct)\b/i;
function wrongNumberDoubt(call) {
  const tr = String((call && call.transcript) || '');
  if (!tr.trim()) return '';
  const lines = tr.split(/\n+/);
  const isUser = (l) => /^\s*user\s*:/i.test(l);
  const text = (l) => l.replace(/^\s*(user|agent)\s*:\s*/i, '');
  const userLines = lines.filter(isUser).map(text);
  if (userLines.some((l) => SCREENING_RE.test(l))) return 'call_screening';
  // Their answer to "is this Doctor …?" — the first reply after that line
  // (a "no" or "hello" talked over the greeting comes before it).
  const ask = lines.findIndex((l) => !isUser(l) && /is this (doctor|dr)\b/i.test(l));
  const reply = ask === -1 ? lines.find(isUser) : lines.slice(ask + 1).find(isUser);
  if (reply && CONFIRM_RE.test(text(reply))) return 'confirmed_identity';
  return '';
}

const STOPPED_LABELS = {
  do_not_call: 'stopped — asked not to be called',
  not_interested: 'stopped — not interested'
};

// consult.stopped values that also stop the PHONE. The other values the
// nudge cron writes ('exhausted' = every chase email went, 'replied' = they
// answered an email) describe the email sequence, not the person's consent —
// a lead whose emails ran out unbooked is exactly who the past-leads calling
// campaign is for, so those stay ringable.
const CALL_STOP_REASONS = ['do_not_call', 'not_interested', 'unsubscribed', 'signed_up'];

// Plain words for every consult.stopped value (the Leads tab).
const STOP_REASON_LABELS = {
  do_not_call: 'asked not to be called',
  not_interested: 'not interested',
  unsubscribed: 'unsubscribed',
  signed_up: 'signed up',
  exhausted: 'every chase email sent',
  replied: 'replied to an email'
};

// `opts.ignoreRuntime` reads the environment alone (the Ads hub shows what the
// env sets beside what the owner has changed).
function parseLeadCallConfig(env, opts) {
  const e = env || {};
  // The owner's settings from the Ads hub (lib/automation-actions
  // leadCallOverrides, pushed in by the server through setLeadCallRuntime)
  // beat the environment for the levers they name.
  const ro = opts && opts.ignoreRuntime ? {} : RUNTIME_OVERRIDES;
  const over = (k, v) => (Number.isFinite(ro[k]) ? ro[k] : v);
  const num = (k, d) => { const n = parseInt(String(e[k] || ''), 10); return Number.isFinite(n) && n >= 0 ? n : d; };
  const list = (k) => String(e[k] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    enabled: String(e.LEAD_CALLS_ENABLED || '').trim().toLowerCase() === 'true',
    apiKey: String(e.RETELL_API_KEY || '').trim(),
    agentId: String(e.RETELL_AGENT_ID || '').trim(),
    fromNumbers: {
      uk: String(e.RETELL_FROM_NUMBER_UK || '').trim(),
      au: String(e.RETELL_FROM_NUMBER_AU || '').trim()
    },
    maxAttempts: over('maxAttempts', num('LEAD_CALLS_MAX_ATTEMPTS', 2)),
    retryAfterMs: over('retryAfterMs', num('LEAD_CALLS_RETRY_AFTER_MIN', 180) * 60000),
    minLeadAgeMs: over('minLeadAgeMs', num('LEAD_CALLS_MIN_LEAD_AGE_MIN', 3) * 60000),
    // Calling hours the owner set from the Ads hub (null = CALL_WINDOWS).
    callWindows: ro.callWindows && typeof ro.callWindows === 'object' ? ro.callWindows : null,
    // A retry waits for a different part of the day from the missed call.
    varyRetryTime: ro.varyRetryTime === true,
    // After a voicemail or no answer, the booking link goes by WhatsApp at once.
    textAfterMissedCall: ro.textAfterMissedCall === true,
    // Launch guard: never ring the back-catalogue. Only leads this fresh.
    maxLeadAgeMs: num('LEAD_CALLS_MAX_LEAD_AGE_DAYS', 3) * 86400000,
    // A lead this old is "backlog" and rings only in BACKLOG_WINDOWS
    // (LEAD_CALLS_BACKLOG_WINDOWS=false keeps the wide window for everyone).
    backlogAfterMs: num('LEAD_CALLS_BACKLOG_AFTER_HOURS', 24) * 3600000,
    backlogWindows: String(e.LEAD_CALLS_BACKLOG_WINDOWS || 'true').trim().toLowerCase() !== 'false',
    // The FIRST call to a brand-new lead goes out at once, whatever the hour
    // (owner 2026-11-28: "she should call even if its outside calling hours
    // ... if no answer then she calls again within booking hours"). Only a
    // lead that has never been rung and arrived in the last
    // LEAD_CALLS_FIRST_CALL_ANYTIME_MIN minutes, so an outage never turns into
    // a 3am ring hours after the form; the retry keeps the calling hours.
    firstCallAnytime: String(e.LEAD_CALLS_FIRST_CALL_ANYTIME || 'true').trim().toLowerCase() !== 'false',
    firstCallAnytimeMs: num('LEAD_CALLS_FIRST_CALL_ANYTIME_MIN', 60) * 60000,
    // Imported Zoho leads ring only once the owner has started them (the
    // Leads tab button, stored in runtime_kv; LEAD_CALLS_ZOHO_ENABLED is the
    // env fallback).
    zohoCallsEnabled: typeof RUNTIME_OVERRIDES.zohoCallsEnabled === 'boolean'
      ? RUNTIME_OVERRIDES.zohoCallsEnabled
      : String(e.LEAD_CALLS_ZOHO_ENABLED || '').trim().toLowerCase() === 'true',
    perRun: num('LEAD_CALLS_PER_RUN', 5),
    // Hazel is not handed weekday-afternoon consultation slots unless the
    // doctor asks for one (see pickSlots: a third of those calls are attended).
    avoidWeekdayAfternoons: String(e.LEAD_CALLS_AVOID_WEEKDAY_AFTERNOONS || 'true').trim().toLowerCase() !== 'false',
    // Dry-run allow-list: when set, ONLY these numbers are ever dialled.
    testNumbers: list('LEAD_CALLS_TEST_NUMBERS').map(normalizeE164).filter(Boolean),
    directorName: String(e.LEAD_CALLS_DIRECTOR_NAME || '').trim() || 'our director',
    agentName: String(e.LEAD_CALLS_AGENT_NAME || '').trim() || 'Hayley'
  };
}

function normalizeE164(raw) {
  let s = String(raw || '').replace(/[^\d+]/g, '');
  if (!s) return '';
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (!s.startsWith('+')) return '';
  const digits = s.slice(1);
  if (!/^\d{8,15}$/.test(digits)) return '';
  return '+' + digits;
}

function countryFromDialCode(e164) {
  const p = String(e164 || '');
  if (p.startsWith('+353')) return 'ie';
  if (p.startsWith('+44')) return 'uk';
  if (p.startsWith('+64')) return 'nz';
  if (p.startsWith('+61')) return 'au';
  return '';
}

// Which of our two numbers rings this lead. IE shares the UK number (closest
// presence), NZ shares the AU number.
function fromNumberForCountry(country, fromNumbers) {
  const f = fromNumbers || {};
  switch (String(country || '').toLowerCase()) {
    case 'uk': case 'ie': return f.uk || '';
    case 'au': case 'nz': return f.au || '';
    default: return '';
  }
}

// { weekday: 'Mon', minutes: 0..1439 } for an instant in a zone.
function localClock(nowMs, tz) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const parts = {};
  fmt.formatToParts(new Date(nowMs)).forEach((p) => { parts[p.type] = p.value; });
  const hour = parseInt(parts.hour, 10) % 24;
  return { weekday: parts.weekday, minutes: hour * 60 + parseInt(parts.minute, 10) };
}

function isWithinCallWindow(nowMs, tz, windows) {
  const w = windows || CALL_WINDOWS;
  let clock;
  try { clock = localClock(nowMs, tz); } catch (e) { return false; }
  let range;
  if (clock.weekday === 'Sun') range = w.sunday;
  else if (clock.weekday === 'Sat') range = w.saturday;
  else range = w.weekday;
  if (!range) return false;
  const ranges = Array.isArray(range[0]) ? range : [range];
  return ranges.some((r) => clock.minutes >= r[0] && clock.minutes < r[1]);
}

// Imported past leads (Zoho) are a backlog by definition: the age limit that
// stops the dialler ringing the back-catalogue on its own does not apply.
function isAgeExemptSource(row) {
  return String((row && row.metadata && row.metadata.source) || '') === 'zoho_import';
}

// Which calling hours apply to this lead right now.
function leadCallWindows(input) {
  const row = (input && input.row) || {};
  const nowMs = Number(input && input.nowMs) || Date.now();
  const cfg = (input && input.cfg) || parseLeadCallConfig({});
  const fresh = cfg.callWindows || CALL_WINDOWS;
  if (input && input.due) return fresh;
  if (!cfg.backlogWindows) return fresh;
  const createdMs = Date.parse(row.created_at || '');
  return Number.isFinite(createdMs) && nowMs - createdMs > cfg.backlogAfterMs ? BACKLOG_WINDOWS : fresh;
}

// morning (before 12:00), afternoon (12:00 to 16:59) or evening, in a zone.
function dayPart(ms, tz) {
  let c;
  try { c = localClock(ms, tz); } catch (e) { return 'unknown'; }
  return c.minutes < 12 * 60 ? 'morning' : c.minutes < 17 * 60 ? 'afternoon' : 'evening';
}

// A call registered or ongoing on this lead that has not reported back, and
// is young enough to still be live. Used for "one call at a time".
function callInFlight(row, nowMs) {
  const ai = row && row.metadata && row.metadata.consult && row.metadata.consult.ai_call;
  if (!ai || ai.completed_at) return false;
  const startedMs = Date.parse(ai.started_at || '');
  return Number.isFinite(startedMs) && (Number(nowMs) || Date.now()) - startedMs < 15 * 60000;
}

function leadPhoneE164(row) {
  return normalizeE164(row && row.phone);
}

// A placement Retell refused for reasons that have nothing to do with the
// doctor: no credit, throttling, an outage, a timeout. 2026-11-03: two days of
// "402 Credit balance exhausted" were counted as attempts and burned both goes
// on 630 leads without a single ring. Such a refusal is not an attempt on the
// doctor and must not consume their call-back or their retry spacing. A bad
// number (400) IS lead-specific and still counts, so it is not retried forever.
function isAccountLevelPlacementError(err) {
  const e = String(err || '');
  return /retell (402|429|5\d\d)\b|retell timeout|retell error|fetch failed|ECONN|ETIMEDOUT/i.test(e);
}
function isRefusedPlacement(entry) {
  return !!(entry && entry.status === 'failed' && (entry.account_error === true || isAccountLevelPlacementError(entry.error)));
}

function attemptsSoFar(consult) {
  const hist = (Array.isArray(consult && consult.ai_calls) ? consult.ai_calls : []).filter((h) => h && !isRefusedPlacement(h)).length;
  const live = consult && consult.ai_call && !consult.ai_call.completed_at ? 1 : 0;
  return hist + live;
}

// The one decision the cron makes per lead. Pure. Returns
//   { action: 'call', phone, country, tz, attempt }  or
//   { action: 'skip', reason }
function leadCallDecision(input) {
  const row = (input && input.row) || {};
  const nowMs = Number(input && input.nowMs) || Date.now();
  const cfg = (input && input.cfg) || parseLeadCallConfig({});
  const consult = row.metadata && row.metadata.consult;
  if (row.kind !== 'gp' || !consult) return { action: 'skip', reason: 'not_gp_lead' };
  if (row.status === 'converted') return { action: 'skip', reason: 'converted' };
  // A doctor who booked the consultation and did not join is owed ONE call to
  // find a new time (lib/consult-noshow.js). That is the only reason a booked
  // lead is ever rung: it lapses by itself the moment they re-book or turn out
  // to have joined, and placeLeadCall consumes it, so it rings once.
  const missed = consultNoShow.missedCallRing({ consult, nowMs });
  // If, on that call, the doctor asked Hazel to ring back at a set time, that
  // call-back is honoured too (it is theirs, not ours) while the missed slot
  // is still the one on the lead.
  const missedCallback = !!(consult.ai_call && consult.ai_call.outcome === 'callback_requested' && consult.ai_call.callback_at
    && consultNoShow.noShowRescueActive(consult));
  if (consult.call_booked && missed.state === 'none' && !missedCallback) return { action: 'skip', reason: 'already_booked' };
  // Consent and outcome first: nothing below may override these.
  if (consult.stopped && CALL_STOP_REASONS.indexOf(consult.stopped) !== -1) return { action: 'skip', reason: 'stopped_' + consult.stopped };
  if (consult.calls_paused) return { action: 'skip', reason: 'paused' };
  // A call registered but never reported back: assume it's live for 15 min
  // (nothing else may ring over it), after that treat it as lost and let the
  // attempt count decide.
  // A refused placement (see isRefusedPlacement) leaves no attempt behind:
  // the lead is judged as if it never happened, so it rings as soon as the
  // account is usable again.
  const ai0 = consult.ai_call || null;
  const ai = isRefusedPlacement(ai0) ? null : ai0;
  if (ai && !ai.completed_at) {
    const startedMs = Date.parse(ai.started_at || '');
    if (Number.isFinite(startedMs) && nowMs - startedMs < 15 * 60000) return { action: 'skip', reason: 'call_in_progress' };
  }

  // A call-back that is DUE waives the filters that exist to stop the dialler
  // ringing the wrong people at the wrong time on its own initiative — the
  // screening flag, the lead-age guard, the attempt cap and the retry spacing
  // — because somebody (the doctor, via Hazel, or the owner, via the Leads
  // tab) explicitly asked for this call. Never waived: consent (above), the
  // phone/country checks, the dry-run allow-list and local calling hours.
  const ownerCbMs = Date.parse(consult.call_back_at || '');
  if (Number.isFinite(ownerCbMs) && nowMs < ownerCbMs) return { action: 'skip', reason: 'callback_later' };
  const ownerDue = Number.isFinite(ownerCbMs);
  let hazelDue = false;
  if (ai && CALLBACK_OUTCOMES.indexOf(ai.outcome) !== -1 && ai.callback_at) {
    const cbMs = Date.parse(ai.callback_at);
    if (Number.isFinite(cbMs)) {
      if (nowMs < cbMs) return { action: 'skip', reason: 'callback_later' };
      hazelDue = true;
    }
  }
  // The missed-consultation call waits two hours from the slot (the email and
  // WhatsApp go first). An owner call-back that is due still rings at once.
  if (missed.state === 'wait' && !ownerDue) return { action: 'skip', reason: 'missed_call_later', due_at: new Date(missed.dueAtMs).toISOString() };
  // Like a call-back, it waives the dialler's self-pacing (age, attempts,
  // spacing, a terminal outcome such as the 'booked' that made the booking)
  // and the screening flag for someone who booked a call without ever being
  // screened. An explicit turn-down still holds, and so does everything a
  // call-back can never waive.
  const missedDue = (missed.state !== 'none' || missedCallback) && !consult.screened_out;
  const due = ownerDue || hazelDue || missedDue;
  // The Zoho import waits for the owner's "Start calling" (an owner call-back still rings).
  if (!ownerDue && !missedDue && isAgeExemptSource(row) && !cfg.zohoCallsEnabled) return { action: 'skip', reason: 'zoho_not_started' };

  // qualified/screened_out are the screening verdict; is_gp alone is not (website
  // leads were stored with is_gp false when the question was never asked).
  if (!ownerDue && !missedDue && (consult.qualified !== true || consult.screened_out)) return { action: 'skip', reason: 'not_qualified' };

  const phone = leadPhoneE164(row);
  if (!phone) return { action: 'skip', reason: 'no_phone' };
  const country = String(consult.country || row.state || '').toLowerCase() || countryFromDialCode(phone);
  if (SUPPORTED_COUNTRIES.indexOf(country) === -1) return { action: 'skip', reason: 'country_not_served' };
  if (!countryFromDialCode(phone)) return { action: 'skip', reason: 'dial_code_not_served' };
  if (cfg.testNumbers.length && cfg.testNumbers.indexOf(phone) === -1) return { action: 'skip', reason: 'not_in_test_list' };

  const createdMs = Date.parse(row.created_at || '');
  if (!Number.isFinite(createdMs)) return { action: 'skip', reason: 'no_created_at' };
  const age = nowMs - createdMs;
  if (!due && age < cfg.minLeadAgeMs) return { action: 'skip', reason: 'too_new' };
  if (!due && !isAgeExemptSource(row) && age > cfg.maxLeadAgeMs) return { action: 'skip', reason: 'too_old' };

  if (ai) {
    const o = OUTCOMES[ai.outcome];
    // A terminal outcome ends the dialler's own attempts; only the OWNER's
    // explicit call-back re-opens it (Hazel's own callback is never terminal).
    // …and the one call owed after a missed consultation, unless what Hazel
    // heard last was a refusal (wrong number, not a GP, do not call).
    const missedOk = missedDue && ['booked', 'link_sent', 'already_booked', 'transferred'].indexOf(ai.outcome) !== -1;
    if (o && o.terminal && !ownerDue && !missedOk) return { action: 'skip', reason: 'outcome_' + ai.outcome };
    const lastMs = Date.parse(ai.completed_at || ai.started_at || '');
    if (!due && Number.isFinite(lastMs) && nowMs - lastMs < cfg.retryAfterMs) return { action: 'skip', reason: 'retry_too_soon' };
    // Owner setting (Ads hub): a call missed in the morning is tried again in
    // the afternoon or evening, not an hour later at the same desk-bound time.
    if (!due && cfg.varyRetryTime && Number.isFinite(lastMs)) {
      const tzV = gpTzForCountry(country);
      if (dayPart(lastMs, tzV) === dayPart(nowMs, tzV)) return { action: 'skip', reason: 'same_time_of_day' };
    }
  }
  const attempts = attemptsSoFar(consult);
  if (!due && attempts >= cfg.maxAttempts) return { action: 'skip', reason: 'max_attempts' };

  const tz = gpTzForCountry(country);
  // ignoreHours exists for the endpoint tests only; the cron passes it solely
  // under NODE_ENV=test so a test cannot pass or fail with the time of day.
  const windows = leadCallWindows({ row, nowMs, cfg, due });
  // First call to a just-arrived lead: rung at any hour (see firstCallAnytime).
  // Never for a call-back, a missed consultation, the Zoho import or a lead
  // past the fresh-window age — those keep the calling hours.
  const anytime = !due && !ai && attempts === 0 && cfg.firstCallAnytime !== false
    && !isAgeExemptSource(row) && windows !== BACKLOG_WINDOWS
    && age < (Number.isFinite(cfg.firstCallAnytimeMs) ? cfg.firstCallAnytimeMs : 3600000);
  const inHours = isWithinCallWindow(nowMs, tz, windows);
  const windowKind = !inHours && anytime ? 'anytime' : windows === BACKLOG_WINDOWS ? 'backlog' : 'fresh';
  if (!inHours && !anytime && !(input && input.ignoreHours)) return { action: 'skip', reason: 'outside_hours', windows: windowKind };
  const from = fromNumberForCountry(country, cfg.fromNumbers);
  if (!from) return { action: 'skip', reason: 'no_from_number' };
  const out = { action: 'call', phone, country, tz, from, attempt: attempts + 1, windows: windowKind };
  if (missedDue && missed.state !== 'none') out.missed_call_at = missed.callAtIso;
  return out;
}

const COUNTRY_SPOKEN = { uk: 'the UK', ie: 'Ireland', nz: 'New Zealand', au: 'Australia' };

function firstNameOf(name) {
  const s = String(name || '').trim().replace(/^(dr|doctor)\.?\s+/i, '');
  const first = s.split(/\s+/)[0] || '';
  if (!first) return 'there';
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

function describeAge(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return m <= 1 ? 'a minute ago' : m + ' minutes ago';
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? 'about an hour ago' : 'about ' + h + ' hours ago';
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : d + ' days ago';
}

function spokenLocalTime(nowMs, tz) {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'long', hour: 'numeric', minute: '2-digit', hour12: true });
  return fmt.format(new Date(nowMs)).replace(/\s+(am|pm)$/i, ' $1').replace(/,/g, '');
}

// Everything the prompt may reference as {{variable}}. Retell requires STRING
// values only — numbers and booleans are stringified here.
function buildLeadCallVariables(input) {
  const row = (input && input.row) || {};
  const consult = (row.metadata && row.metadata.consult) || {};
  const nowMs = Number(input && input.nowMs) || Date.now();
  const tz = (input && input.tz) || gpTzForCountry(consult.country || row.state);
  const country = String((input && input.country) || consult.country || row.state || '').toLowerCase();
  const source = String((row.metadata && row.metadata.source) || '');
  const createdMs = Date.parse(row.created_at || '');
  return {
    first_name: firstNameOf(row.name),
    full_name: String(row.name || '').trim() || 'there',
    country_spoken: COUNTRY_SPOKEN[country] || 'your country',
    country_code: country,
    lead_timezone: tz,
    local_time_now: spokenLocalTime(nowMs, tz),
    email_on_file: String(row.email || '').trim(),
    phone_on_file: leadPhoneE164(row),
    enquiry_when: source === 'zoho_import' ? 'a while back' : (Number.isFinite(createdMs) ? describeAge(nowMs - createdMs) : 'recently'),
    enquiry_source: source === 'zoho_import' ? 'your earlier registration with GP Link'
      : (/zoho_reengage/i.test(source) ? 'our WhatsApp message'
      : (/meta|facebook|instagram|fb/i.test(source) ? 'a Facebook ad' : 'our website')),
    enquiry_question: String(consult.call_question || row.message || '').trim().slice(0, 300),
    attempt: String((input && input.attempt) || 1),
    director_name: String((input && input.directorName) || '') || 'our director',
    agent_name: String((input && input.agentName) || '') || 'Hayley',
    // '' unless this doctor missed a booked consultation in the last 3 days
    // (lib/consult-noshow.js): the fact, never a line to say.
    missed_call_note: consultNoShow.missedCallNote({ consult, nowMs, tz, directorName: input && input.directorName }),
    system_timezone: tz
  };
}

// Retell signs every webhook and tool request: header X-Retell-Signature is
// "v=<unix ms>,d=<hex hmac-sha256(apiKey, rawBody + timestamp)>". Reject
// anything older than 5 minutes and compare in constant time.
function verifyRetellSignature(rawBody, signatureHeader, apiKey, nowMs) {
  if (!apiKey || !signatureHeader) return false;
  const m = /^v=(\d+),d=([0-9a-f]+)$/i.exec(String(signatureHeader).trim());
  if (!m) return false;
  const ts = parseInt(m[1], 10);
  const now = Number(nowMs) || Date.now();
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 5 * 60000) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const expected = crypto.createHmac('sha256', apiKey).update(body + String(ts)).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(m[2].toLowerCase(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function signRetellBody(rawBody, apiKey, nowMs) {
  const ts = String(Number(nowMs) || Date.now());
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  return 'v=' + ts + ',d=' + crypto.createHmac('sha256', apiKey).update(body + ts).digest('hex');
}

// Turn a finished Retell call object into our outcome vocabulary.
function outcomeFromCall(call) {
  const c = call || {};
  const reason = String(c.disconnection_reason || '');
  const analysis = c.call_analysis || {};
  const custom = analysis.custom_analysis_data || {};
  const extracted = String(custom.outcome || '').toLowerCase().trim();
  // A tool already stamped something authoritative (booked / not interested /
  // link sent) — never let the transcript model overrule it.
  if (reason === 'user_requested_dnc') return 'do_not_call';
  if (reason === 'voicemail_reached' || analysis.in_voicemail === true) return 'voicemail';
  if (reason === 'dial_no_answer' || reason === 'dial_busy' || reason === 'user_declined') return 'no_answer';
  if (reason === 'call_transfer' || reason === 'transfer_bridged') return 'transferred';
  if (/^(dial_failed|invalid_destination|telephony_provider|sip_routing|error_|registered_call_timeout|no_valid_payment|credit_exhausted|budget_reached|concurrency|no_concurrency)/.test(reason)) return 'failed';
  if (OUTCOMES[extracted]) return extracted;
  if (reason === 'ivr_reached') return 'no_answer';
  // The person spoke (we have a transcript) but the model could not classify it.
  if (String(c.transcript || '').trim()) return 'unclear';
  return 'no_answer';
}

function summarizeCallForLead(call, outcome, nowIso) {
  const c = call || {};
  const analysis = c.call_analysis || {};
  const custom = analysis.custom_analysis_data || {};
  const durationS = Number.isFinite(Number(c.duration_ms)) ? Math.round(Number(c.duration_ms) / 1000)
    : (Number.isFinite(Number(c.end_timestamp)) && Number.isFinite(Number(c.start_timestamp)) ? Math.round((Number(c.end_timestamp) - Number(c.start_timestamp)) / 1000) : 0);
  const entry = {
    call_id: String(c.call_id || ''),
    outcome,
    duration_s: durationS,
    disconnection_reason: String(c.disconnection_reason || ''),
    summary: String(analysis.call_summary || '').slice(0, 600),
    sentiment: String(analysis.user_sentiment || ''),
    completed_at: nowIso
  };
  if (custom.callback_time) entry.callback_note = String(custom.callback_time).slice(0, 120);
  if (custom.gp_status) entry.gp_status = String(custom.gp_status).slice(0, 40);
  if (custom.timeframe) entry.timeframe = String(custom.timeframe).slice(0, 120);
  if (custom.notes) entry.notes = String(custom.notes).slice(0, 400);
  if (c.recording_url) entry.recording_url = String(c.recording_url);
  return entry;
}

// Fold a Retell webhook event into the lead's consult object. Pure — returns
// a NEW consult (or null when nothing changes). Idempotent per (event, call_id).
function applyCallEventToConsult(consult, event, call, nowIso) {
  const c0 = consult || {};
  const callId = String((call && call.call_id) || '');
  if (!callId) return null;
  const ai = c0.ai_call && c0.ai_call.call_id === callId ? Object.assign({}, c0.ai_call) : null;
  const now = nowIso || new Date().toISOString();

  if (event === 'call_started') {
    if (!ai) return null;
    if (ai.status === 'ongoing' || ai.completed_at) return null;
    ai.status = 'ongoing';
    ai.answered_at = now;
    return Object.assign({}, c0, { ai_call: ai });
  }

  if (event === 'call_ended' || event === 'call_analyzed') {
    const base = ai || {
      call_id: callId,
      attempt: attemptsSoFar(c0) + 1,
      started_at: now,
      from_number: String((call && call.from_number) || '')
    };
    // call_analyzed carries the summary; call_ended arrives first without it.
    // Each may land twice (retries). Apply whichever is newer in information.
    if (event === 'call_ended' && base.analyzed_at) return null;
    if (event === 'call_analyzed' && base.analyzed_at) return null;
    const toolOutcome = base.tool_outcome || '';
    let outcome = OUTCOMES[toolOutcome] ? toolOutcome : outcomeFromCall(call);
    const doubt = outcome === 'wrong_number' ? wrongNumberDoubt(call) : '';
    if (doubt) { outcome = 'unclear'; base.wrong_number_doubted = doubt; }
    const entry = summarizeCallForLead(call, outcome, now);
    Object.assign(base, entry, { status: 'ended' });
    if (event === 'call_analyzed') base.analyzed_at = now;
    if (toolOutcome && !doubt) base.tool_outcome = toolOutcome;
    if (doubt) delete base.tool_outcome;
    const next = Object.assign({}, c0, { ai_call: base });
    // History: one entry per call id, replaced when the analysed version lands.
    const hist = (Array.isArray(c0.ai_calls) ? c0.ai_calls : []).filter((h) => h && h.call_id !== callId);
    hist.push(Object.assign({ attempt: base.attempt, started_at: base.started_at }, entry));
    next.ai_calls = hist.slice(-10);
    if (outcome === 'do_not_call' && !c0.stopped) next.stopped = 'do_not_call';
    if (outcome === 'not_interested' && !c0.stopped) next.stopped = 'not_interested';
    return next;
  }
  return null;
}

// ── Leads tab helpers (pure) ────────────────────────────────────────────────

// First instant at/after nowMs inside the lead's calling window (15-minute
// resolution, up to seven days out), or null. nowMs itself when already open.
function nextCallWindowStart(nowMs, tz, windows) {
  const step = 15 * 60000;
  const limit = nowMs + 7 * 86400000;
  let t = Number(nowMs) || Date.now();
  if (isWithinCallWindow(t, tz, windows)) return t;
  // Align to the next quarter hour so the answer reads as "9:00", not "9:07".
  t = Math.ceil(t / step) * step;
  while (t <= limit) {
    if (isWithinCallWindow(t, tz, windows)) return t;
    t += step;
  }
  return null;
}

// The lead's stage — ONE badge, most decisive fact first. Mirrors the owner's
// vocabulary: "burnt" = they told us to stop (unsubscribed, asked not to be
// called, not interested, or Hazel found they are not a GP); "not qualified"
// = they answered the screening questions and were turned down; "unscreened"
// = nobody ever asked (booked the Calendly link direct, or a plain website
// enquiry). A stranger on the calendar outranks "booked" on purpose: that is
// the thing to act on, and the booking time is still shown on the row.
function leadStage(row) {
  const r = row || {};
  const c = (r.metadata && r.metadata.consult) || {};
  const ai = c.ai_call || {};
  if (r.status === 'converted') return { key: 'signed_up', label: 'Signed up', mod: 'green', reason: '' };
  if (c.not_screened) return { key: 'unscreened', label: 'Never screened', mod: 'purple', reason: 'booked the calendar link direct' };
  if (c.call_booked) {
    if (c.call_completed_at) return { key: 'booked', label: 'Consult done', mod: 'green', reason: '' };
    return { key: 'booked', label: 'Booked', mod: 'blue', reason: '' };
  }
  let burnt = '';
  if (c.stopped === 'do_not_call' || ai.outcome === 'do_not_call') burnt = 'asked not to be called';
  else if (c.stopped === 'unsubscribed') burnt = 'unsubscribed';
  else if (ai.outcome === 'not_a_gp' || ai.tool_outcome === 'not_a_gp') burnt = 'not a GP (said on the call)';
  else if (c.stopped === 'not_interested' || ai.outcome === 'not_interested') burnt = 'not interested (said on the call)';
  if (burnt) return { key: 'burnt', label: 'Burnt', mod: 'red', reason: burnt };
  if (c.screened_out || (c.is_gp === false && c.qualified !== true)) return { key: 'not_qualified', label: 'Not qualified', mod: 'muted', reason: 'failed the screening questions' };
  if (c.qualified === true) return { key: 'open', label: 'Open', mod: 'amber', reason: '' };
  return { key: 'unscreened', label: 'Never screened', mod: 'purple', reason: 'website enquiry, no screening answers' };
}

// Hazel's plan for this lead, in words: will she ring, when, and if not, why.
// Pure — the cron's own decision function decides, this only explains it.
//   state: queued | scheduled | retry | in_progress | done | gave_up |
//          burnt | blocked | paused | none
function leadCallPlan(input) {
  const row = (input && input.row) || {};
  const nowMs = Number(input && input.nowMs) || Date.now();
  const cfg = (input && input.cfg) || parseLeadCallConfig({});
  const c = (row.metadata && row.metadata.consult) || {};
  const ai = c.ai_call || null;
  const lastLabel = ai && OUTCOMES[ai.outcome] ? OUTCOMES[ai.outcome].label : '';
  const plan = (state, label, detail, dueAt, reason) => ({
    state, label, detail: detail || '', due_at: dueAt || '', reason: reason || ''
  });
  const country = String(c.country || row.state || '').toLowerCase() || countryFromDialCode(leadPhoneE164(row));
  const tz = gpTzForCountry(country);
  const d = leadCallDecision({ row, nowMs, cfg, ignoreHours: true });
  if (d.action === 'call') {
    const openMs = d.windows === 'anytime' ? nowMs : nextCallWindowStart(nowMs, tz, d.windows === 'backlog' ? BACKLOG_WINDOWS : (cfg.callWindows || CALL_WINDOWS));
    if (d.missed_call_at) {
      const soon = openMs === nowMs;
      return plan('queued', soon ? 'Missed the consultation — rings within 5 minutes' : 'Missed the consultation — rings in the next calling window',
        'one call to find a new time', new Date(soon ? nowMs : (openMs || nowMs)).toISOString(), 'call');
    }
    if (openMs === nowMs) return plan('queued', 'Queued — rings within 5 minutes', '', new Date(nowMs).toISOString(), 'call');
    return plan('queued', 'Queued — next calling window', d.windows === 'backlog' ? 'past lead: weekday lunch or evening, or weekend daytime' : '', openMs ? new Date(openMs).toISOString() : '', 'call');
  }
  const r = d.reason;
  const retryDue = ai ? Date.parse(ai.completed_at || ai.started_at || '') + cfg.retryAfterMs : NaN;
  switch (r) {
    case 'missed_call_later':
      return plan('scheduled', 'Missed the consultation — one call to find a new time', 'the email and WhatsApp go first', d.due_at || '', r);
    case 'callback_later': {
      const ownerMs = Date.parse(c.call_back_at || '');
      if (Number.isFinite(ownerMs) && nowMs < ownerMs) return plan('scheduled', 'Call-back scheduled by you', '', new Date(ownerMs).toISOString(), r);
      if (ai && ai.outcome === 'training_too_early') return plan('scheduled', 'Trainee — rings a month before they finish', (ai.callback_note || ai.note) || '', ai.callback_at || '', r);
      return plan('scheduled', 'Call-back requested by the doctor', (ai && (ai.callback_note || ai.note)) || '', (ai && ai.callback_at) || '', r);
    }
    case 'retry_too_soon':
      return plan('retry', 'Retry scheduled', lastLabel ? 'after ' + lastLabel.toLowerCase() : '', Number.isFinite(retryDue) ? new Date(retryDue).toISOString() : '', r);
    case 'call_in_progress':
      return plan('in_progress', ai && ai.status === 'ongoing' ? 'On the phone now' : 'Ringing now', '', '', r);
    case 'too_new':
      return plan('queued', 'Queued — rings in a few minutes', 'new leads get ' + Math.round(cfg.minLeadAgeMs / 60000) + ' minutes for the confirmation email to land', '', r);
    case 'max_attempts': {
      const hist = Array.isArray(c.ai_calls) ? c.ai_calls : [];
      const seen = hist.map((h) => (OUTCOMES[h && h.outcome] || {}).label || '').filter(Boolean);
      return plan('gave_up', 'Gave up after ' + hist.length + ' attempt' + (hist.length === 1 ? '' : 's'), seen.join(', ').toLowerCase(), '', r);
    }
    case 'outcome_booked':      return plan('done', 'Booked on the call', '', '', r);
    case 'outcome_link_sent':   return plan('done', 'Booking link sent — no further calls', '', '', r);
    case 'outcome_already_booked': return plan('done', 'Already booked — no further calls', '', '', r);
    case 'outcome_transferred': return plan('done', 'Transferred to the team', '', '', r);
    case 'outcome_not_interested': return plan('burnt', 'Not interested — no more calls', '', '', r);
    case 'outcome_not_a_gp':    return plan('burnt', 'Not a GP — no more calls', '', '', r);
    case 'outcome_wrong_number': return plan('burnt', 'Wrong number — no more calls', 'emails and WhatsApp still go', '', r);
    case 'outcome_do_not_call': return plan('burnt', 'Asked not to be called', '', '', r);
    case 'paused':              return plan('paused', 'Paused by you', '', '', r);
    case 'zoho_not_started':    return plan('blocked', 'Waiting for you to start the Zoho calls', 'press "Start calling" on the Zoho leads tab', '', r);
    case 'no_phone':            return plan('blocked', 'No phone number', '', '', r);
    case 'country_not_served':
    case 'dial_code_not_served': return plan('blocked', 'Number outside the UK, Ireland, Australia or New Zealand', '', '', r);
    case 'not_in_test_list':    return plan('blocked', 'Test mode — number not on the allow-list', '', '', r);
    case 'no_from_number':      return plan('blocked', 'No outbound number set up for ' + (COUNTRY_SPOKEN[country] || 'this country'), '', '', r);
    case 'no_created_at':       return plan('blocked', 'No arrival date on the lead', '', '', r);
    case 'too_old': {
      const days = Math.round(cfg.maxLeadAgeMs / 86400000);
      return plan('blocked', 'Older than the dialler\'s ' + days + '-day limit', 'schedule a call-back to ring anyway, or raise LEAD_CALLS_MAX_LEAD_AGE_DAYS', '', r);
    }
    case 'not_qualified':
    case 'already_booked':
    case 'converted':
    case 'not_gp_lead':
      return plan('none', lastLabel, '', '', r);
    default:
      if (r && r.indexOf('stopped_') === 0) {
        // Hazel's own "not a GP" / "not interested" stamp also sets
        // consult.stopped = 'not_interested'; say what she actually heard.
        if (r === 'stopped_not_interested' && ai && (ai.outcome === 'not_a_gp' || ai.tool_outcome === 'not_a_gp')) return plan('burnt', 'Not a GP — no more calls', '', '', r);
        if (r === 'stopped_not_interested' && ai && ai.outcome === 'not_interested') return plan('burnt', 'Not interested — no more calls', '', '', r);
        const why = STOP_REASON_LABELS[r.slice(8)] || r.slice(8).replace(/_/g, ' ');
        return plan('burnt', 'No calls — ' + why, '', '', r);
      }
      return plan('blocked', 'Not ringing', r ? r.replace(/_/g, ' ') : '', '', r);
  }
}

// ── Calendly slot helpers ───────────────────────────────────────────────────

// 7-day windows (Calendly's per-request limit) starting two hours from now.
function calendlyAvailabilityWindows(nowMs, days) {
  const total = Math.max(1, Math.min(31, Number(days) || 14));
  const start = nowMs + 2 * 3600000;
  const out = [];
  let cursor = start;
  const end = start + total * 86400000;
  while (cursor < end) {
    const next = Math.min(cursor + 7 * 86400000, end);
    out.push({ start_time: new Date(cursor).toISOString(), end_time: new Date(next).toISOString() });
    cursor = next;
  }
  return out;
}

function slotLocalParts(iso, tz) {
  const d = new Date(iso);
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12: true, hourCycle: 'h12'
  });
  const parts = {};
  fmt.formatToParts(d).forEach((p) => { parts[p.type] = (parts[p.type] || '') + p.value; });
  const clock24 = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(d);
  const hour24 = parseInt(clock24, 10);
  const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return {
    weekday: parts.weekday,
    minute: parseInt(parts.minute, 10),
    day: parts.day,
    month: parts.month,
    time: (parts.hour + ':' + parts.minute + ' ' + String(parts.dayPeriod || '').toLowerCase()).replace(/\s+/g, ' ').trim(),
    hour24,
    dayKey
  };
}

function formatSlotForSpeech(iso, tz) {
  const p = slotLocalParts(iso, tz);
  return p.weekday + ' the ' + ordinal(parseInt(p.day, 10)) + ' of ' + p.month + ' at ' + p.time;
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

const TIME_OF_DAY = {
  morning: [6, 12],
  afternoon: [12, 17],
  evening: [17, 22],
  any: [7, 22]
};

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// Which slots get a doctor onto the call. Measured 10 Nov 2026 over the 59
// consultations with a known outcome (attended or no-show), by the slot's
// start in UK time:
//   weekend morning      13 of 15 turned up   87%
//   weekday morning      12 of 18             67%
//   weekend afternoon     4 of 8              50%
//   weekday from 12:00    6 of 18             33%
// A weekday afternoon is surgery time: the doctor says yes on the phone and is
// then with a patient when the call starts. So unless the doctor asked for an
// afternoon or an evening, Hazel is not handed weekday slots that start at
// 12:00 or later in the doctor's own time, and what she is handed is ordered
// best-first. If nothing else is free in what was asked for (that day, or the
// whole lookup), the weekday afternoons are offered after all: a call that may
// be missed beats no call. LEAD_CALLS_AVOID_WEEKDAY_AFTERNOONS=false restores
// the plain soonest-first list.
const SLOT_RANK = { weekend_morning: 0, weekday_morning: 1, weekend_afternoon: 2, weekday_afternoon: 3 };
function slotKind(weekdayName, hour24) {
  const wd = String(weekdayName || '').toLowerCase();
  const weekend = wd === 'saturday' || wd === 'sunday';
  return (weekend ? 'weekend' : 'weekday') + (hour24 < 12 ? '_morning' : '_afternoon');
}

// From Calendly's available times (status 'available'), choose what to read
// out: at most `limit` slots in the lead's own hours, honouring a day or
// time-of-day preference, spread across days so the two offers differ.
// opts.avoidWeekdayAfternoons applies the rule above; the returned array then
// carries `.heldBack` (how many weekday-afternoon slots were left out) so the
// tool can tell Hazel they exist.
function pickSlots(available, opts) {
  const o = opts || {};
  const tz = o.tz || 'Europe/London';
  const limit = Math.max(1, Math.min(5, Number(o.limit) || 3));
  const tod = TIME_OF_DAY[String(o.timeOfDay || 'any').toLowerCase()] || TIME_OF_DAY.any;
  const pref = String(o.preferredDay || '').toLowerCase().trim();
  const nowMs = Number(o.nowMs) || Date.now();
  const rows = (Array.isArray(available) ? available : [])
    .filter((s) => s && (s.status === 'available' || !s.status) && s.start_time)
    .map((s) => ({ start: s.start_time, ms: Date.parse(s.start_time) }))
    .filter((s) => Number.isFinite(s.ms) && s.ms > nowMs + 90 * 60000)
    .sort((a, b) => a.ms - b.ms);
  const todayKey = slotLocalParts(new Date(nowMs).toISOString(), tz).dayKey;
  const tomorrowKey = slotLocalParts(new Date(nowMs + 86400000).toISOString(), tz).dayKey;
  const scored = [];
  rows.forEach((s) => {
    const p = slotLocalParts(s.start, tz);
    if (p.hour24 < tod[0] || p.hour24 >= tod[1]) return;
    // Calendly can list 5-minute start increments (1:30, 1:35, 1:40); the
    // consultations run on the hour and half hour, and three adjacent times read
    // out on a call sound like a glitch, so only :00 and :30 are ever offered.
    if (p.minute % 30 !== 0) return;
    if (pref) {
      const wd = p.weekday.toLowerCase();
      if (pref === 'today' && p.dayKey !== todayKey) return;
      else if (pref === 'tomorrow' && p.dayKey !== tomorrowKey) return;
      else if (WEEKDAYS.indexOf(pref) !== -1 && wd !== pref) return;
      else if (/^\d{4}-\d{2}-\d{2}$/.test(pref) && p.dayKey !== pref) return;
    }
    scored.push({ start: s.start, ms: s.ms, dayKey: p.dayKey, spoken: formatSlotForSpeech(s.start, tz), rank: SLOT_RANK[slotKind(p.weekday, p.hour24)] });
  });
  // The doctor naming an afternoon or an evening is the doctor's choice, and
  // it stands. Otherwise weekday afternoons are held back while anything else
  // is free, and the rest is ordered best-first (then soonest).
  const askedForLater = ['afternoon', 'evening'].indexOf(String(o.timeOfDay || '').toLowerCase()) !== -1;
  const avoid = o.avoidWeekdayAfternoons === true && !askedForLater;
  let pool = scored;
  let heldBack = 0;
  if (avoid) {
    const better = scored.filter((s) => s.rank !== SLOT_RANK.weekday_afternoon);
    if (better.length) { heldBack = scored.length - better.length; pool = better; }
    pool = pool.slice().sort((a, b) => a.rank - b.rank || a.ms - b.ms);
  }
  // Spread across days first, then fill from the remainder.
  const picked = [];
  const seenDays = new Set();
  pool.forEach((s) => {
    if (picked.length >= limit) return;
    if (seenDays.has(s.dayKey)) return;
    seenDays.add(s.dayKey);
    picked.push(s);
  });
  pool.forEach((s) => {
    if (picked.length >= limit) return;
    if (picked.find((p) => p.start === s.start)) return;
    picked.push(s);
  });
  const ordered = avoid ? picked.sort((a, b) => a.rank - b.rank || a.ms - b.ms) : picked.sort((a, b) => a.ms - b.ms);
  const out = ordered.map((s) => ({ start_time: s.start, spoken: s.spoken }));
  Object.defineProperty(out, 'heldBack', { value: heldBack, enumerable: false });
  return out;
}

function splitName(full) {
  const s = String(full || '').trim().replace(/^(dr|doctor)\.?\s+/i, '');
  const parts = s.split(/\s+/).filter(Boolean);
  if (!parts.length) return { first_name: 'GP', last_name: 'Link lead', name: 'GP Link lead' };
  if (parts.length === 1) return { first_name: parts[0], last_name: '-', name: parts[0] };
  return { first_name: parts[0], last_name: parts.slice(1).join(' '), name: s };
}

// POST /invitees body. Required custom questions on the event type must be
// answered or Calendly rejects the booking: the phone question gets the lead's
// number, anything else required gets a short note.
function buildCalendlyInviteeBody(input) {
  const i = input || {};
  const nm = splitName(i.name);
  const qa = [];
  // A caller's own note (the /start question box) goes into the first free-text
  // question whether or not Calendly marks it required; required questions
  // without a note get the default line so the booking is never rejected.
  let noteUsed = false;
  (Array.isArray(i.customQuestions) ? i.customQuestions : []).forEach((q, idx) => {
    if (!q || q.enabled === false) return;
    const type = String(q.type || '').toLowerCase();
    const label = String(q.name || '').toLowerCase();
    const position = Number.isFinite(Number(q.position)) ? Number(q.position) : idx;
    if (type === 'phone_number' || /phone|mobile|whatsapp/.test(label)) {
      if (i.phone) qa.push({ question: String(q.name || 'Phone'), answer: String(i.phone), position });
    } else if (q.required || (i.note && !noteUsed && (!type || type === 'text' || type === 'string'))) {
      const useNote = Boolean(i.note) && !noteUsed;
      qa.push({ question: String(q.name || 'Note'), answer: useNote ? String(i.note) : 'Booked over the phone with ' + (i.agentName || 'Hayley') + ' from GP Link.', position });
      if (useNote) noteUsed = true;
    }
  });
  const body = {
    event_type: String(i.eventTypeUri || ''),
    start_time: String(i.startTime || ''),
    invitee: {
      name: nm.name,
      first_name: nm.first_name,
      last_name: nm.last_name,
      email: String(i.email || '').trim().toLowerCase(),
      timezone: String(i.tz || 'Europe/London')
    },
    // Calendly rejects a partial tracking object (400 "is missing" for the
    // absent keys), so every tracking field is sent, null where unused. The
    // default names Hazel's phone booking; the /start slot picker passes its
    // own block so the webhook can tell the two apart.
    tracking: Object.assign(
      { utm_source: null, utm_medium: null, utm_campaign: null, utm_content: null, utm_term: null, salesforce_uuid: null },
      (i.tracking && typeof i.tracking === 'object') ? i.tracking : { utm_source: 'ai_call', utm_medium: 'phone', utm_campaign: 'hazel' }
    )
  };
  if (qa.length) body.questions_and_answers = qa;
  if (i.locationKind) body.location = { kind: String(i.locationKind) };
  return body;
}

module.exports = {
  SUPPORTED_COUNTRIES,
  CALL_WINDOWS,
  BACKLOG_WINDOWS,
  setLeadCallRuntime,
  leadCallWindows,
  dayPart,
  callInFlight,
  isAgeExemptSource,
  OUTCOMES,
  CALLBACK_OUTCOMES,
  trainingCallbackAt,
  wrongNumberDoubt,
  STOPPED_LABELS,
  CALL_STOP_REASONS,
  STOP_REASON_LABELS,
  parseLeadCallConfig,
  normalizeE164,
  countryFromDialCode,
  fromNumberForCountry,
  localClock,
  isWithinCallWindow,
  leadPhoneE164,
  attemptsSoFar,
  isAccountLevelPlacementError,
  isRefusedPlacement,
  leadCallDecision,
  nextCallWindowStart,
  leadStage,
  leadCallPlan,
  firstNameOf,
  buildLeadCallVariables,
  verifyRetellSignature,
  signRetellBody,
  outcomeFromCall,
  summarizeCallForLead,
  applyCallEventToConsult,
  calendlyAvailabilityWindows,
  formatSlotForSpeech,
  pickSlots,
  slotKind,
  splitName,
  buildCalendlyInviteeBody
};
