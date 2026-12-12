'use strict';

// Start-date estimator for the CEO "Pipeline & money" board (owner, 12 Dec 2026:
// "the AI should see where the GP is in the process and how long each part
// typically takes to estimate"). Before this, a signed doctor with no date on
// file was always "today + 150 days", whether they signed yesterday or were one
// step from their first day.
//
// Pure: no DB, no env, no clock of its own (today comes in). Used by
// lib/income-forecast.js (the estimate), lib/ceo-pipeline.js (which step a
// doctor is at), lib/pipeline-live-refresh.js (the 12-hourly reader reads the
// step out of the messages), lib/task-assistant.js (drafts can refer to it) and
// POST /api/ceo/pipeline/person/:id/process-step in server.js.
//
// ── The process map ─────────────────────────────────────────────
// The steps a placed overseas GP goes through from signing to the first day of
// work, in the order the app itself runs them (CLAUDE.md "Registration Flow":
// Secure Placement → MyIntealth → AMC → AHPRA → Visa → PBS & Medicare →
// Commencement; registration_cases.stage, lib/ceo-metrics.js DB_STAGE_ORDER).
//
// THE OWNER CAN ASK FOR ANY OF THESE NUMBERS TO BE CHANGED. They are all in the
// one table below. Each step has:
//   typical_days  the usual (median) time the step takes
//   range_days    [fast, slow]
//   source        'repo' when the figure rests on something the repo states,
//                 'default' when it is an owner-reviewable starting figure
//   basis         where the figure comes from, in a sentence
// They can also be tuned without a deploy: a pipeline_sync_state row with
// source 'start_estimator' and detail { steps: { <key>: { typical_days, range_days? } } }
// overrides the table (lib/ceo-pipeline.js reads it with the rest of the sync
// state; no migration).
//
// How the steps fit together (what the repo says, 12 Dec 2026):
//   * One after another: MyIntealth → AMC → AHPRA → visa → move. The app locks
//     AMC until MyIntealth is done (docs/sops/amc-rso-sop.md), AHPRA needs the
//     placement and AMC, and the visa starts when AHPRA registration is granted
//     (lib/ahpra-registration-granted.js, lib/registration-granted-emails.js:
//     "The next step is the visa"). The public FAQ says the visa is run
//     "alongside" AHPRA; the app does not, so the estimate leans late, not early.
//   * Medicare / PBS runs ALONGSIDE the visa (`alongside: 'visa'`): the app
//     unlocks PBS when AHPRA is complete, not when the visa is granted
//     (js/app-shell.js, lib/registration-playbook.js). It only adds time when it
//     takes longer than the visa does. A doctor can still be AT this step (visa
//     granted, provider number still to come); then it counts in full.
//   * The RACGP comparability assessment is OPTIONAL (`optional: true`). Most
//     GP Link doctors are UK GPs on the expedited specialist pathway, which goes
//     to AHPRA directly with no RACGP step (config/retell/gp-link-compact-kb.md).
//     It is only counted for a doctor who is AT that step (set by the owner or
//     read from the messages). The app itself has no such stage.
//
// Whole-journey check: the expedited path adds up to about 27 weeks from
// signing. The repo's own round figures are "about six months from first chat
// to seeing patients" (Hazel's script), a default start 5 months after the
// practice returns the SPPA form (lib/sppa-pdf-fill.js), and "6 to 9 months" of support in
// the practice agreement.
var STEPS = [
  { key: 'contract_signed', label: 'Contract signed', short: 'contract', at: 'the contract', typical_days: 0, range_days: [0, 0], source: 'default',
    basis: 'A marker, it takes no time of its own.' },
  { key: 'identity_verification', label: 'Identity check (MyIntealth / EPIC)', short: 'identity check', at: 'the identity check', typical_days: 30, range_days: [14, 60], source: 'default',
    basis: 'The repo only times the doctor\'s own form filling (10 to 20 minutes a part); how long EPIC verification takes is not written down anywhere.' },
  { key: 'amc_portfolio', label: 'AMC portfolio', short: 'AMC portfolio', at: 'the AMC portfolio', typical_days: 14, range_days: [7, 21], source: 'repo',
    basis: 'docs/figma-handoff/amc.html: verification "typically takes 1-3 weeks".' },
  { key: 'comparability_assessment', label: 'RACGP comparability assessment', short: 'RACGP assessment', at: 'the RACGP assessment', typical_days: 56, range_days: [28, 91], source: 'repo', optional: true,
    basis: 'docs/superpowers/plans/2026-06-06-specialist-recognition-pathway.md (RACGP handbook): outcome in "up to 10 weeks", then a 21 day challenge period. Only for doctors not on the expedited pathway.' },
  { key: 'ahpra_registration', label: 'AHPRA application', short: 'AHPRA', at: 'AHPRA', typical_days: 63, range_days: [42, 180], source: 'repo',
    basis: 'Same plan doc: AHPRA processing "6-8 weeks"; plus a week or two to get certified copies (js/qualification-scan.js) and about a week from the proposal letter to the final notice (lib/ahpra-registration-granted.js). Slow end: pages/site-visa.html says "around 6 months".' },
  { key: 'visa', label: 'Visa (nomination and 482)', short: 'visa', at: 'visa', typical_days: 60, range_days: [30, 120], source: 'repo',
    basis: 'config/retell/hazel-prompt.md: "usually processed in a couple of months" (docs/lead-calls/EFFICIENCY-REPORT.md lists that as a figure the owner should confirm).' },
  { key: 'medicare_pbs', label: 'Medicare provider number and PBS', short: 'Medicare', at: 'Medicare and PBS', typical_days: 28, range_days: [14, 42], source: 'repo', alongside: 'visa',
    basis: 'Same plan doc: Services Australia "can take up to 6 weeks in peak periods". Runs alongside the visa.' },
  { key: 'relocation', label: 'Move and first day', short: 'move', at: 'the move', typical_days: 21, range_days: [14, 42], source: 'default',
    basis: 'Not written down. pages/commencement.html starts its checklist 4 weeks before the first day.' }
];
var STEP_KEYS = STEPS.map(function (s) { return s.key; });
var SYNC_SOURCE = 'start_estimator';
// However long a doctor has already been in a step, it is never assumed to end
// sooner than this (a step that has run past its usual time is "about a week").
var MIN_REMAINING_DAYS = 7;
var MAX_STEP_DAYS = 730;
var ACTORS = ['owner', 'live-refresh'];
var QUOTE_MAX = 240;
var DAY_MS = 86400000;
var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// registration_cases.stage → the step a doctor with a placement is at. These
// are ALL the values the table's check constraint allows
// (supabase/migrations/20260403000000_registration_cases_tasks.sql); anything
// else is null (no estimate from the app's record).
//   myintealth   → identity check
//   amc          → AMC portfolio
//   career       → the "Secure placement" stage: MyIntealth and AMC are done and
//                  the case is waiting for a placement. A doctor only reaches
//                  the forecast once the placement is secured, so the next thing
//                  is AHPRA (which needs exactly placement + AMC).
//   ahpra        → AHPRA application
//   visa         → visa
//   pbs          → Medicare provider number and PBS (only staff move a case here)
//   commencement → move and first day (only staff move a case here)
//   complete     → null (started; nothing left to estimate)
var CASE_STAGE_STEP = {
  myintealth: 'identity_verification',
  amc: 'amc_portfolio',
  career: 'ahpra_registration',
  ahpra: 'ahpra_registration',
  visa: 'visa',
  pbs: 'medicare_pbs',
  commencement: 'relocation',
  complete: null
};

function str(v) { return v == null ? '' : String(v); }
function lower(v) { return str(v).trim().toLowerCase(); }
function obj(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
function clean(v, max) {
  var s = str(v).replace(/\s+/g, ' ').replace(/\s*[—–]\s*/g, ', ').trim();
  return s.length > max ? s.slice(0, max).trimEnd() : s;
}
function validDate(v) {
  var s = str(v).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  var t = Date.parse(s + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
}
function addDays(d, n) { return new Date(Date.parse(d + 'T00:00:00Z') + n * DAY_MS).toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY_MS); }
function fmtDate(d) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str(d)); return m ? Number(m[3]) + ' ' + MON[Number(m[2]) - 1] + ' ' + m[1] : ''; }
function dayCount(v) { var n = Number(v); return Number.isFinite(n) && n >= 0 && n <= MAX_STEP_DAYS ? Math.round(n) : null; }

// The table with any overrides applied. overrides: { steps: { key: { typical_days,
// range_days? } } } (the pipeline_sync_state 'start_estimator' detail). A bad or
// unknown entry is ignored. A new typical time without a new range stretches
// the old range by the same proportion.
function stepsWith(overrides) {
  var over = obj(obj(overrides).steps);
  return STEPS.map(function (s) {
    var out = { key: s.key, label: s.label, short: s.short, at: s.at, typical_days: s.typical_days, range_days: s.range_days.slice(), source: s.source, optional: s.optional === true, alongside: s.alongside || null, basis: s.basis };
    var o = obj(over[s.key]);
    var typical = o.typical_days === undefined || o.typical_days === null || o.typical_days === '' ? null : dayCount(o.typical_days);
    if (typical === null) return out;
    var range = Array.isArray(o.range_days) && o.range_days.length === 2 ? [dayCount(o.range_days[0]), dayCount(o.range_days[1])] : null;
    if (range && (range[0] === null || range[1] === null || range[0] > typical || range[1] < typical)) range = null;
    if (!range) {
      range = s.typical_days > 0
        ? [Math.round(s.range_days[0] * typical / s.typical_days), Math.round(s.range_days[1] * typical / s.typical_days)]
        : [typical, typical];
    }
    out.typical_days = typical; out.range_days = range; out.source = 'owner'; out.basis = 'Changed by the owner.';
    return out;
  });
}
function stepByKey(key, overrides) {
  var k = lower(key);
  return stepsWith(overrides).filter(function (s) { return s.key === k; })[0] || null;
}
function stepLabel(key) { var s = stepByKey(key); return s ? s.label : ''; }
function isStep(key) { return STEP_KEYS.indexOf(lower(key)) !== -1; }
function stepIndex(key) { return STEP_KEYS.indexOf(lower(key)); }

// The pipeline_sync_state rows → the overrides object (or null).
function overridesFromSync(rows) {
  var row = (Array.isArray(rows) ? rows : []).filter(function (r) { return r && r.source === SYNC_SOURCE; })[0] || null;
  var d = obj(row && row.detail);
  return d.steps && typeof d.steps === 'object' && !Array.isArray(d.steps) ? { steps: d.steps } : null;
}

// What the app's own record says: the registration case stage of a doctor who
// has a placement. Unknown or finished → null.
function stepForCaseStage(caseStage) {
  var k = lower(caseStage);
  return Object.prototype.hasOwnProperty.call(CASE_STAGE_STEP, k) ? CASE_STAGE_STEP[k] : null;
}

function weeksWords(days) {
  var n = Math.max(0, Math.round(Number(days) || 0));
  if (n < 11) return 'about 1 week';
  return 'about ' + Math.round(n / 7) + ' weeks';
}
function monthPart(d) {
  var day = Number(d.slice(8, 10));
  return (day <= 10 ? 'early ' : day <= 20 ? 'mid ' : 'late ') + MON[Number(d.slice(5, 7)) - 1];
}
// 'between late Feb and mid Apr' (a year is added when the two differ).
function rangeWords(earliest, latest) {
  var a = validDate(earliest), b = validDate(latest);
  if (!a || !b) return '';
  var ya = a.slice(0, 4), yb = b.slice(0, 4);
  var wa = monthPart(a) + (ya !== yb ? ' ' + ya : ''), wb = monthPart(b) + (ya !== yb ? ' ' + yb : '');
  return wa === wb ? 'around ' + wa : 'between ' + wa + ' and ' + wb;
}

// 'Estimate: at AHPRA (about 6 weeks left), then visa about 9 weeks, move about 3 weeks'
function estimateLabel(est) {
  if (!est) return '';
  var parts = est.parts || [];
  var cur = parts[0] && parts[0].key === est.step ? parts[0] : null;
  var later = parts.filter(function (p) { return p.key !== est.step; });
  var head = 'Estimate: at ' + est.at;
  if (cur) head += ' (' + (est.overrun ? 'taking longer than usual, ' : '') + weeksWords(cur.days) + ' left)';
  if (!later.length) return head;
  return head + ', then ' + later.map(function (p) { return p.short + ' ' + weeksWords(p.days); }).join(', ');
}

// How long until the first day of work.
//   step        one of STEP_KEYS (anything else → null)
//   step_since  'YYYY-MM-DD' the doctor entered that step, or null
//   step_seen   'YYYY-MM-DD' a day the doctor was known to be at that step
//               already (when the step was noted on the card, or the app's
//               case was last saved), or null. Used only when there is no
//               step_since: the doctor has been in the step AT LEAST since then.
//               With neither, the whole typical time of the step is ahead.
//   today       'YYYY-MM-DD'
//   overrides   see stepsWith
// remaining = (typical time of the current step − days already spent in it,
// never below MIN_REMAINING_DAYS) + every later step. When the time already
// spent is past the slow end of the range, the minimum is kept and
// overrun: true is set so the wording can say "taking longer than usual".
// earliest / latest do the same sum with the fast and slow end of every step.
// Without a real step_since nobody knows how far through the current step the
// doctor is, so the earliest assumes it is nearly done (the minimum).
function estimateStart(input) {
  var inp = input || {};
  var today = validDate(inp.today);
  var steps = stepsWith(inp.overrides);
  var idx = stepIndex(inp.step);
  if (!today || idx < 0) return null;
  var cur = steps[idx];
  var since = validDate(inp.step_since);
  if (since && since > today) since = null;
  var seen = since ? null : validDate(inp.step_seen);
  if (seen && seen > today) seen = null;
  var from = since || seen;
  var spent = from ? Math.max(0, daysBetween(from, today)) : 0;
  var left = function (total) { return total > 0 ? Math.max(MIN_REMAINING_DAYS, total - spent) : 0; };
  var overrun = cur.typical_days > 0 && spent > cur.range_days[1];
  var curDays = left(cur.typical_days);
  var curFast = cur.typical_days > 0 ? (since ? Math.min(curDays, left(cur.range_days[0])) : MIN_REMAINING_DAYS) : 0;
  var curSlow = Math.max(curDays, left(cur.range_days[1]));
  var parts = [];
  if (curDays > 0) parts.push({ key: cur.key, label: cur.label, short: cur.short, days: curDays });
  var remaining = curDays, fast = curFast, slow = curSlow;
  var byKey = {};
  steps.forEach(function (s) { byKey[s.key] = s; });
  steps.slice(idx + 1).forEach(function (s) {
    // An optional step (the RACGP assessment) only counts for a doctor who is at it.
    if (s.optional || !(s.typical_days > 0)) return;
    var t = s.typical_days, f = s.range_days[0], l = s.range_days[1];
    // A step that runs alongside another one still ahead (Medicare alongside
    // the visa) only adds the time by which it outlasts that step.
    var beside = s.alongside ? byKey[s.alongside] : null;
    if (beside && stepIndex(beside.key) >= idx) {
      t = Math.max(0, t - beside.typical_days); f = Math.max(0, f - beside.range_days[0]); l = Math.max(0, l - beside.range_days[1]);
    }
    if (t > 0) parts.push({ key: s.key, label: s.label, short: s.short, days: t });
    remaining += t; fast += f; slow += l;
  });
  var est = {
    date: addDays(today, remaining), earliest: addDays(today, fast), latest: addDays(today, slow),
    remaining_days: remaining, basis: 'process', step: cur.key, label: cur.label, at: cur.at,
    step_since: since, spent_days: since ? spent : null, parts: parts, confidence: 'estimated', overrun: overrun
  };
  est.text = estimateLabel(est);
  est.range_words = rangeWords(est.earliest, est.latest);
  return est;
}

// ── metadata.process_step on a pipeline_people row ──────────────
//   { step: one of STEP_KEYS, since: 'YYYY-MM-DD' | null, quote: string | null,
//     set_at: ISO, set_by: 'owner' | 'live-refresh' }
// What is stored → a tidy step, or null when there is none.
function readProcessStep(v) {
  var o = obj(v);
  if (!isStep(o.step)) return null;
  var t = Date.parse(str(o.set_at));
  return {
    step: lower(o.step), since: validDate(o.since), quote: clean(o.quote, QUOTE_MAX) || null,
    set_at: o.set_at && Number.isFinite(t) ? new Date(t).toISOString() : null,
    set_by: o.set_by === 'live-refresh' ? 'live-refresh' : 'owner'
  };
}

// Checks what the owner (or the reader) sent: { step, since|null }.
// today: 'YYYY-MM-DD'; a "since" after it is refused.
// Returns { ok: true, value: { step, since } } or { ok: false, message }.
function validateStepInput(input, today) {
  var b = obj(input);
  if (!isStep(b.step)) return { ok: false, message: 'Pick the step the doctor is at.' };
  var since = null;
  if (!(b.since === undefined || b.since === null || str(b.since).trim() === '')) {
    since = /^\d{4}-\d{2}-\d{2}$/.test(str(b.since).trim()) ? validDate(b.since) : null;
    if (!since) return { ok: false, message: 'since must be YYYY-MM-DD or left empty' };
    var t = validDate(today);
    if (t && since > t) return { ok: false, message: 'The "since" date cannot be in the future.' };
  }
  return { ok: true, value: { step: lower(b.step), since: since } };
}

// The one place a step is put on (or taken off) a row's metadata.
//   metadata: the row's current metadata (every other key is kept)
//   input:    { step, since|null, quote? }  or  { clear: true }
//   opts:     { by: 'owner' (default) | 'live-refresh', nowMs, today }
// Returns { ok: true, metadata, process_step (null when cleared), cleared, event }
//      or { ok: false, message }.
function buildProcessStepPatch(metadata, input, opts) {
  var o = opts || {};
  var meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? Object.assign({}, metadata) : {};
  var b = obj(input);
  var nowMs = Number.isFinite(Number(o.nowMs)) && o.nowMs != null ? Number(o.nowMs) : Date.now();
  var nowIso = new Date(nowMs).toISOString();
  if (b.clear === true || b.clear === 'true') {
    delete meta.process_step;
    return { ok: true, metadata: meta, process_step: null, cleared: true, event: 'Process step removed' };
  }
  var checked = validateStepInput(b, validDate(o.today) || nowIso.slice(0, 10));
  if (!checked.ok) return checked;
  var by = ACTORS.indexOf(o.by) !== -1 ? o.by : 'owner';
  var step = { step: checked.value.step, since: checked.value.since, quote: clean(b.quote, QUOTE_MAX) || null, set_at: nowIso, set_by: by };
  meta.process_step = step;
  return { ok: true, metadata: meta, process_step: step, cleared: false, event: 'Now at: ' + stepLabel(step.step) + (step.since ? ' (since ' + fmtDate(step.since) + ')' : '') };
}

// Which step a doctor is at, from everything on file, most trusted first:
//   1. a step the owner set by hand (metadata.process_step, set_by 'owner');
//   2. the app's own record (the registration case stage) for a doctor in the app;
//   3. a step the 12-hourly reader read out of the messages.
// One exception to 2 before 3: when the reader's step is FURTHER ALONG than the
// app's, the reader's is used. The app's stage only moves when its own tasks
// are ticked off, so it can lag a doctor whose registration is being handled
// by email and WhatsApp; it is never ahead of the truth. Messages that show a
// later step has started are the newer fact (and the board marks it "read from
// messages, check it").
//   stored:      metadata.process_step (raw)
//   case_stage:  registration_cases.stage, or ''
//   case_since:  when the case entered that stage (the task_timeline
//                'stage_change' row), or null when there is no such row
//   case_seen:   a time the case was known to be at that stage (its updated_at),
//                or null. Not shown as "since": it only counts time already
//                spent. (updated_at moves on every save of the case, so this is
//                usually close to today and adds little.)
// Returns null, or { step, since (stated date or null), seen (a date the doctor
// was known to be at the step, used when there is no "since"), set_by:
// 'owner' | 'app' | 'live-refresh', quote }.
function resolveStep(input) {
  var inp = input || {};
  var stored = readProcessStep(inp.stored);
  var seenOf = function (v) { return validDate(str(v).slice(0, 10)); };
  if (stored && stored.set_by === 'owner') return { step: stored.step, since: stored.since, seen: seenOf(stored.set_at), set_by: 'owner', quote: null };
  var fromApp = stepForCaseStage(inp.case_stage);
  if (fromApp && stored && stepIndex(stored.step) > stepIndex(fromApp)) fromApp = null;
  // The board column is evidence too: a card in the "Visa" column is at least
  // at the visa step, whatever the app's own stage says (it only moves when its
  // tasks are ticked, and can sit at the identity check for a doctor whose visa
  // is already lodged). 'board' shows as "from the board" and can be changed.
  var best = fromApp || (stored ? stored.step : null);
  if (str(inp.board_stage) === 'visa' && (!best || stepIndex(best) < stepIndex('visa'))) {
    return { step: 'visa', since: null, seen: null, set_by: 'board', quote: null };
  }
  if (fromApp) return { step: fromApp, since: validDate(str(inp.case_since).slice(0, 10)), seen: seenOf(inp.case_seen), set_by: 'app', quote: null };
  if (stored) return { step: stored.step, since: stored.since, seen: seenOf(stored.set_at), set_by: 'live-refresh', quote: stored.quote };
  return null;
}

module.exports = {
  STEPS: STEPS,
  STEP_KEYS: STEP_KEYS,
  CASE_STAGE_STEP: CASE_STAGE_STEP,
  SYNC_SOURCE: SYNC_SOURCE,
  MIN_REMAINING_DAYS: MIN_REMAINING_DAYS,
  stepsWith: stepsWith,
  stepByKey: stepByKey,
  stepLabel: stepLabel,
  stepIndex: stepIndex,
  isStep: isStep,
  overridesFromSync: overridesFromSync,
  stepForCaseStage: stepForCaseStage,
  estimateStart: estimateStart,
  estimateLabel: estimateLabel,
  rangeWords: rangeWords,
  weeksWords: weeksWords,
  readProcessStep: readProcessStep,
  validateStepInput: validateStepInput,
  buildProcessStepPatch: buildProcessStepPatch,
  resolveStep: resolveStep,
  validDate: validDate,
  fmtDate: fmtDate
};
