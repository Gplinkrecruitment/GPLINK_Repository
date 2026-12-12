// Process-based start estimate (lib/start-estimator.js). Owner, 12 Dec 2026:
// "the AI should see where the GP is in the process and how long each part
// typically takes to estimate". Every name below is invented.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import est from '../lib/start-estimator.js';
import fc from '../lib/income-forecast.js';
import pipeline from '../lib/ceo-pipeline.js';
import lr from '../lib/pipeline-live-refresh.js';
import ta from '../lib/task-assistant.js';
import ceoMetrics from '../lib/ceo-metrics.js';

const ROOT = path.join(__dirname, '..');
const TODAY = '2026-12-12';
const NOW = Date.parse('2026-12-12T02:00:00.000Z'); // 1 pm in Sydney
const TZ = 'Australia/Sydney';
const DAY = 86400000;
const plus = (n) => new Date(Date.parse(TODAY + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const iso = (ms) => new Date(ms).toISOString();

// The step times the maths below is written against, passed as an override so
// these tests do not move when the owner asks for a number to be changed.
const T = { steps: {
  identity_verification: { typical_days: 30, range_days: [14, 60] },
  amc_portfolio: { typical_days: 21, range_days: [10, 42] },
  comparability_assessment: { typical_days: 60, range_days: [30, 90] },
  ahpra_registration: { typical_days: 75, range_days: [45, 120] },
  visa: { typical_days: 60, range_days: [30, 120] },
  medicare_pbs: { typical_days: 28, range_days: [14, 42] },
  relocation: { typical_days: 21, range_days: [14, 42] }
} };
const run = (o) => est.estimateStart(Object.assign({ today: TODAY, overrides: T }, o));

describe('the process map', () => {
  it('lists the steps in the order the app runs them, each with a typical time and a range around it', () => {
    expect(est.STEP_KEYS).toEqual(['contract_signed', 'identity_verification', 'amc_portfolio', 'comparability_assessment', 'ahpra_registration', 'visa', 'medicare_pbs', 'relocation']);
    est.STEPS.forEach((s) => {
      expect(s.label.length).toBeGreaterThan(3);
      expect(s.range_days[0]).toBeLessThanOrEqual(s.typical_days);
      expect(s.range_days[1]).toBeGreaterThanOrEqual(s.typical_days);
      expect(['repo', 'default']).toContain(s.source);
      expect(s.label + s.short + s.at).not.toMatch(/[—–]/);
    });
    expect(est.STEPS[0]).toMatchObject({ key: 'contract_signed', typical_days: 0 });
    est.STEPS.forEach((s) => expect(s.basis.length, s.key).toBeGreaterThan(20));
    // The final table (12 Dec 2026). Change a number here when the owner asks for it.
    expect(est.STEPS.map((s) => [s.key, s.typical_days, s.range_days, s.source])).toEqual([
      ['contract_signed', 0, [0, 0], 'default'],
      ['identity_verification', 30, [14, 60], 'default'],
      ['amc_portfolio', 14, [7, 21], 'repo'],
      ['comparability_assessment', 56, [28, 91], 'repo'],
      ['ahpra_registration', 63, [42, 180], 'repo'],
      ['visa', 60, [30, 120], 'repo'],
      ['medicare_pbs', 28, [14, 42], 'repo'],
      ['relocation', 21, [14, 42], 'default']
    ]);
    // The RACGP assessment is only for a doctor who is at it; Medicare runs alongside the visa.
    expect(est.STEPS.filter((s) => s.optional).map((s) => s.key)).toEqual(['comparability_assessment']);
    expect(est.STEPS.filter((s) => s.alongside).map((s) => [s.key, s.alongside])).toEqual([['medicare_pbs', 'visa']]);
    // Signing to the first day on the usual (expedited) path: about 27 weeks.
    expect(est.estimateStart({ step: 'contract_signed', today: TODAY }).remaining_days).toBe(30 + 14 + 63 + 60 + 21);
  });

  it('maps every registration case stage the app has, and nothing else', () => {
    // lib/ceo-metrics.js DB_STAGE_ORDER is the app's own list of case stages.
    expect(Object.keys(est.CASE_STAGE_STEP).sort()).toEqual(Object.keys(ceoMetrics.DB_STAGE_ORDER).sort());
    expect(est.stepForCaseStage('myintealth')).toBe('identity_verification');
    expect(est.stepForCaseStage('amc')).toBe('amc_portfolio');
    // "Secure placement": MyIntealth and AMC are behind a doctor who has a placement, AHPRA is next.
    expect(est.stepForCaseStage('career')).toBe('ahpra_registration');
    expect(est.stepForCaseStage('ahpra')).toBe('ahpra_registration');
    expect(est.stepForCaseStage('VISA ')).toBe('visa');
    expect(est.stepForCaseStage('pbs')).toBe('medicare_pbs');
    expect(est.stepForCaseStage('commencement')).toBe('relocation');
    expect(est.stepForCaseStage('complete')).toBeNull();
    expect(est.stepForCaseStage('placement')).toBeNull();
    expect(est.stepForCaseStage('')).toBeNull();
    expect(est.stepForCaseStage(null)).toBeNull();
    Object.keys(est.CASE_STAGE_STEP).forEach((k) => { const v = est.CASE_STAGE_STEP[k]; expect(v === null || est.isStep(v)).toBe(true); });
  });
});

describe('estimateStart', () => {
  it('takes the time already spent off the current step and adds every later step', () => {
    const e = run({ step: 'ahpra_registration', step_since: '2026-11-03' }); // 39 days in
    expect(e).toMatchObject({ basis: 'process', confidence: 'estimated', step: 'ahpra_registration', label: 'AHPRA application', step_since: '2026-11-03', spent_days: 39, overrun: false });
    // Medicare (28) runs alongside the visa (60), so it adds nothing of its own.
    expect(e.parts.map((p) => [p.key, p.days])).toEqual([['ahpra_registration', 36], ['visa', 60], ['relocation', 21]]);
    expect(e.remaining_days).toBe(117);
    expect(e.date).toBe(plus(117));
    expect(e.date).toBe('2027-04-08');
    // Fast: 7 (45 - 39 is under the minimum) + 30 + 14. Slow: 81 + 120 + 42.
    expect(e.earliest).toBe(plus(51));
    expect(e.latest).toBe(plus(243));
    expect(e.text).toBe('Estimate: at AHPRA (about 5 weeks left), then visa about 9 weeks, move about 3 weeks');
    expect(e.range_words).toBe('between early Feb and mid Aug');
  });

  it('the RACGP assessment only counts for a doctor who is at it, and Medicare only adds the time it outlasts the visa', () => {
    // At AMC: straight on to AHPRA (the expedited path).
    expect(run({ step: 'amc_portfolio' }).parts.map((p) => p.key)).toEqual(['amc_portfolio', 'ahpra_registration', 'visa', 'relocation']);
    // At the RACGP assessment: it counts, then AHPRA and the rest.
    const racgp = run({ step: 'comparability_assessment', step_since: plus(-20) });
    expect(racgp.parts.map((p) => [p.key, p.days])).toEqual([['comparability_assessment', 40], ['ahpra_registration', 75], ['visa', 60], ['relocation', 21]]);
    expect(racgp.text).toBe('Estimate: at the RACGP assessment (about 6 weeks left), then AHPRA about 11 weeks, visa about 9 weeks, move about 3 weeks');
    // Medicare slower than the visa: only the extra is added (80 - 60), at every end of the range.
    const slowMedicare = { steps: Object.assign({}, T.steps, { medicare_pbs: { typical_days: 80, range_days: [70, 100] } }) };
    const m = est.estimateStart({ step: 'ahpra_registration', today: TODAY, overrides: slowMedicare });
    expect(m.parts.map((p) => [p.key, p.days])).toEqual([['ahpra_registration', 75], ['visa', 60], ['medicare_pbs', 20], ['relocation', 21]]);
    expect(m.earliest).toBe(plus(7 + 30 + 40 + 14));
    expect(m.latest).toBe(plus(120 + 120 + 0 + 42));
    // A doctor who is AT Medicare (visa granted): it counts in full.
    expect(run({ step: 'medicare_pbs', step_since: plus(-8) }).parts.map((p) => [p.key, p.days])).toEqual([['medicare_pbs', 20], ['relocation', 21]]);
  });

  it('every step: the whole of it when nobody knows when it began, and the earliest assumes it is nearly done', () => {
    const later = { contract_signed: 207, identity_verification: 207, amc_portfolio: 177, comparability_assessment: 216, ahpra_registration: 156, visa: 81, medicare_pbs: 49, relocation: 21 };
    est.STEP_KEYS.forEach((k) => {
      const e = run({ step: k });
      expect(e.remaining_days, k).toBe(later[k]);
      expect(e.date, k).toBe(plus(later[k]));
      expect(e.step_since).toBeNull();
      expect(e.earliest <= e.date && e.date <= e.latest, k).toBe(true);
    });
    // contract_signed takes no time of its own: it is not a part.
    expect(run({ step: 'contract_signed' }).parts[0].key).toBe('identity_verification');
    // Visa, start not known: earliest = 7 + 14.
    expect(run({ step: 'visa' }).earliest).toBe(plus(21));
    // A day the doctor was already seen at the step counts as time spent, but
    // the earliest still assumes the step is nearly done.
    const seen = run({ step: 'visa', step_seen: plus(-20) });
    expect(seen).toMatchObject({ remaining_days: 40 + 21, step_since: null, spent_days: null });
    expect(seen.earliest).toBe(plus(21));
    // A real "since" wins over "seen".
    expect(run({ step: 'visa', step_since: plus(-10), step_seen: plus(-50) }).remaining_days).toBe(50 + 21);
  });

  it('never goes under a week for the current step, and says when it is taking longer than usual', () => {
    const late = run({ step: 'ahpra_registration', step_since: plus(-70) }); // 5 days of the typical 75 left
    expect(late.parts[0].days).toBe(7);
    expect(late.overrun).toBe(false);
    const over = run({ step: 'ahpra_registration', step_since: plus(-200) }); // past the slow end (120)
    expect(over.overrun).toBe(true);
    expect(over.parts[0].days).toBe(7);
    expect(over.remaining_days).toBe(7 + 60 + 21);
    expect(over.earliest).toBe(plus(7 + 30 + 14));
    expect(over.latest).toBe(plus(7 + 120 + 42));
    expect(over.text).toBe('Estimate: at AHPRA (taking longer than usual, about 1 week left), then visa about 9 weeks, move about 3 weeks');
    // The last step.
    const last = run({ step: 'relocation', step_since: plus(-10) });
    expect(last).toMatchObject({ remaining_days: 11, date: plus(11) });
    expect(last.text).toBe('Estimate: at the move (about 2 weeks left)');
  });

  it('an unknown step, a bad day or a "since" in the future', () => {
    expect(run({ step: 'somewhere' })).toBeNull();
    expect(run({ step: null })).toBeNull();
    expect(est.estimateStart({ step: 'visa', today: 'today' })).toBeNull();
    expect(run({ step: 'visa', step_since: plus(5) })).toMatchObject({ step_since: null, remaining_days: 81 });
    expect(run({ step: 'visa', step_since: '2026-02-30' })).toMatchObject({ step_since: null, remaining_days: 81 });
  });

  it('uses the owner\'s own step times when there are any, and ignores a bad entry', () => {
    const o = { steps: { visa: { typical_days: 90 }, medicare_pbs: { typical_days: 14, range_days: [7, 28] }, relocation: { typical_days: -5 }, amc_portfolio: { typical_days: 'soon' }, ahpra_registration: { typical_days: 9999 }, nonsense: { typical_days: 3 } } };
    const steps = est.stepsWith(o);
    const by = (k) => steps.find((s) => s.key === k);
    expect(by('visa')).toMatchObject({ typical_days: 90, source: 'owner' });
    // A new typical time with no range stretches the old range by the same proportion.
    const base = est.stepByKey('visa');
    expect(by('visa').range_days).toEqual([Math.round(base.range_days[0] * 90 / base.typical_days), Math.round(base.range_days[1] * 90 / base.typical_days)]);
    expect(by('medicare_pbs')).toMatchObject({ typical_days: 14, range_days: [7, 28], source: 'owner' });
    expect(by('medicare_pbs').alongside).toBe('visa');
    expect(by('relocation')).toEqual(est.stepByKey('relocation'));
    expect(by('amc_portfolio')).toEqual(est.stepByKey('amc_portfolio'));
    expect(by('ahpra_registration')).toEqual(est.stepByKey('ahpra_registration'));
    expect(steps.length).toBe(est.STEPS.length);
    const e = est.estimateStart({ step: 'visa', today: TODAY, overrides: o });
    expect(e.remaining_days).toBe(90 + est.stepByKey('relocation').typical_days);
    // The table itself is never changed by an override.
    expect(est.stepByKey('visa').source).not.toBe('owner');
    // Read from the board's sync state.
    expect(est.overridesFromSync([{ source: 'xero', detail: {} }, { source: 'start_estimator', detail: o }])).toEqual({ steps: o.steps });
    expect(est.overridesFromSync([{ source: 'start_estimator', detail: { steps: 'x' } }])).toBeNull();
    expect(est.overridesFromSync(null)).toBeNull();
  });

  it('says a range in plain words', () => {
    expect(est.rangeWords('2027-02-21', '2027-04-15')).toBe('between late Feb and mid Apr');
    expect(est.rangeWords('2026-12-28', '2027-01-05')).toBe('between late Dec 2026 and early Jan 2027');
    expect(est.rangeWords('2027-03-02', '2027-03-09')).toBe('around early Mar');
    expect(est.rangeWords('', '2027-03-09')).toBe('');
    expect(est.weeksWords(3)).toBe('about 1 week');
    expect(est.weeksWords(60)).toBe('about 9 weeks');
  });
});

describe('the step on a doctor\'s row (metadata.process_step)', () => {
  it('validates what the owner sends', () => {
    expect(est.validateStepInput({ step: 'visa' }, TODAY)).toEqual({ ok: true, value: { step: 'visa', since: null } });
    expect(est.validateStepInput({ step: ' AHPRA_registration ', since: '2026-11-03' }, TODAY)).toEqual({ ok: true, value: { step: 'ahpra_registration', since: '2026-11-03' } });
    expect(est.validateStepInput({ step: 'visa', since: '' }, TODAY).ok).toBe(true);
    expect(est.validateStepInput({}, TODAY)).toMatchObject({ ok: false });
    expect(est.validateStepInput({ step: 'nearly there' }, TODAY)).toMatchObject({ ok: false });
    expect(est.validateStepInput({ step: 'visa', since: '2026-02-30' }, TODAY)).toMatchObject({ ok: false });
    expect(est.validateStepInput({ step: 'visa', since: 'last month' }, TODAY)).toMatchObject({ ok: false });
    expect(est.validateStepInput({ step: 'visa', since: plus(1) }, TODAY)).toMatchObject({ ok: false, message: 'The "since" date cannot be in the future.' });
    expect(est.validateStepInput({ step: 'visa', since: TODAY }, TODAY).ok).toBe(true);
  });

  it('builds the patch: keeps every other key, stamps who and when, and clear removes only the step', () => {
    const out = est.buildProcessStepPatch({ expected_start: '2027-05-01', payment_hold: { until: 'x y z' } }, { step: 'visa', since: '2026-11-20' }, { nowMs: NOW, today: TODAY });
    expect(out).toMatchObject({ ok: true, cleared: false, event: 'Now at: Visa (nomination and 482) (since 20 Nov 2026)' });
    expect(out.metadata).toEqual({ expected_start: '2027-05-01', payment_hold: { until: 'x y z' }, process_step: { step: 'visa', since: '2026-11-20', quote: null, set_at: iso(NOW), set_by: 'owner' } });
    expect(est.buildProcessStepPatch({}, { step: 'visa' }, { nowMs: NOW }).event).toBe('Now at: Visa (nomination and 482)');
    expect(est.buildProcessStepPatch({}, { step: 'nope' }, { nowMs: NOW })).toMatchObject({ ok: false });
    const cleared = est.buildProcessStepPatch(out.metadata, { clear: true }, { nowMs: NOW });
    expect(cleared).toMatchObject({ ok: true, cleared: true, process_step: null, event: 'Process step removed' });
    expect(cleared.metadata).toEqual({ expected_start: '2027-05-01', payment_hold: { until: 'x y z' } });
    expect(est.readProcessStep({ step: 'visa', since: 'x', set_by: 'someone' })).toEqual({ step: 'visa', since: null, quote: null, set_at: null, set_by: 'owner' });
    expect(est.readProcessStep({ step: 'gone' })).toBeNull();
    expect(est.readProcessStep(null)).toBeNull();
  });

  it('picks the step to believe: the owner, then the app, then the reader, unless the reader is further along than the app', () => {
    const owner = { step: 'visa', since: '2026-11-20', set_at: iso(NOW - 3 * DAY), set_by: 'owner' };
    const read = (step) => ({ step, since: null, quote: 'She lodged it last week', set_at: iso(NOW - 2 * DAY), set_by: 'live-refresh' });
    expect(est.resolveStep({ stored: owner, case_stage: 'amc' })).toEqual({ step: 'visa', since: '2026-11-20', seen: '2026-12-09', set_by: 'owner', quote: null });
    expect(est.resolveStep({ stored: null, case_stage: 'ahpra', case_seen: iso(NOW - 9 * DAY) })).toEqual({ step: 'ahpra_registration', since: null, seen: '2026-12-03', set_by: 'app', quote: null });
    // The day the case entered the stage, when the app's timeline has it.
    expect(est.resolveStep({ stored: null, case_stage: 'visa', case_since: '2026-11-02', case_seen: iso(NOW) })).toMatchObject({ step: 'visa', since: '2026-11-02', set_by: 'app' });
    // The reader is behind (or level with) the app: the app's record stands.
    expect(est.resolveStep({ stored: read('amc_portfolio'), case_stage: 'ahpra' })).toMatchObject({ step: 'ahpra_registration', set_by: 'app' });
    expect(est.resolveStep({ stored: read('ahpra_registration'), case_stage: 'ahpra' })).toMatchObject({ set_by: 'app' });
    // The reader is further along: the app's record is lagging.
    expect(est.resolveStep({ stored: read('visa'), case_stage: 'career' })).toEqual({ step: 'visa', since: null, seen: '2026-12-10', set_by: 'live-refresh', quote: 'She lodged it last week' });
    // No app record: the reader's step.
    expect(est.resolveStep({ stored: read('ahpra_registration'), case_stage: '' })).toMatchObject({ step: 'ahpra_registration', set_by: 'live-refresh' });
    expect(est.resolveStep({ stored: null, case_stage: 'complete' })).toBeNull();
    expect(est.resolveStep({})).toBeNull();
  });
});

describe('the forecast uses the process estimate', () => {
  // At visa since 12 Nov (30 days in): 30 + 21 = 51 days → 1 Feb 2027.
  // Earliest 7 + 14 = 21 days → 2 Jan 2027.
  const STEP = { step: 'visa', since: '2026-11-12', seen: '2026-12-01', set_by: 'owner', quote: null };
  const start = (p) => fc.expectedStart(Object.assign({ stage: 'signed' }, p), TODAY, T);

  it('order: owner date, date read from messages, placement, profile, process, then the old guess', () => {
    expect(start({ process_step: STEP, expected_start: '2027-06-01', expected_start_basis: 'agreed', placement_start: '2027-02-01' })).toMatchObject({ date: '2027-06-01', basis: 'owner', confidence: 'agreed' });
    expect(start({ process_step: STEP, expected_start: '2027-01-02' })).toMatchObject({ date: '2027-01-02', basis: 'owner', confidence: 'estimated', label: 'You set it (your estimate)' });
    expect(start({ process_step: STEP, expected_start: '2027-01-02', expected_start_set_by: 'live-refresh', placement_start: '2027-02-01' })).toMatchObject({ date: '2027-01-02', basis: 'owner', label: 'Read from their messages (check it)' });
    expect(start({ process_step: STEP, placement_start: '2027-02-01', target_arrival: '2027-04-01' })).toMatchObject({ date: '2027-02-01', basis: 'placement' });
    expect(start({ process_step: STEP, target_arrival: '2027-04-01' })).toMatchObject({ date: '2027-04-01', basis: 'profile' });
    const p = start({ process_step: STEP });
    expect(p).toMatchObject({ date: '2027-02-01', basis: 'process', confidence: 'estimated', label: 'Estimate: at visa (about 4 weeks left), then move about 3 weeks', short: 'estimate: at visa, about 7 weeks left' });
    // No step known: the old guess, worded as before.
    expect(start({})).toEqual({ date: plus(150), basis: 'stage', confidence: 'estimated', label: 'Guess: signed, about 150 days to start' });
    expect(start({ stage: 'visa' })).toEqual({ date: plus(60), basis: 'stage', confidence: 'estimated', label: 'Guess: at visa, about 60 days to start' });
    // The process estimate rides along with a date on file, for the board to show.
    expect(start({ process_step: STEP, expected_start: '2027-06-01' }).process).toMatchObject({ date: '2027-02-01', earliest: '2027-01-02', step: 'visa' });
    expect(start({}).process).toBeUndefined();
  });

  it('a recorded date before the earliest the steps could finish loses to the process estimate, and the label says so', () => {
    const early = start({ process_step: STEP, placement_start: '2026-12-20', target_arrival: '2026-12-28' });
    expect(early).toMatchObject({ date: '2027-02-01', basis: 'process' });
    expect(early.label).toBe('Estimate: at visa (about 4 weeks left), then move about 3 weeks. This is used because the placement start date in the app (20 Dec 2026) looks too early for the steps still to do');
    // The placement date is too early but the profile date is not: the profile date is used.
    expect(start({ process_step: STEP, placement_start: '2026-12-20', target_arrival: '2027-01-10' })).toMatchObject({ date: '2027-01-10', basis: 'profile' });
    expect(start({ process_step: STEP, target_arrival: '2026-12-28' }).label).toContain('the target arrival date on their profile (28 Dec 2026) looks too early');
    // On the earliest day exactly: believed.
    expect(start({ process_step: STEP, placement_start: '2027-01-02' })).toMatchObject({ basis: 'placement' });
    expect(start({ process_step: STEP, placement_start: '2027-01-01' })).toMatchObject({ basis: 'process' });
    // An owner date is never second-guessed.
    expect(start({ process_step: STEP, expected_start: '2026-12-20' })).toMatchObject({ date: '2026-12-20', basis: 'owner' });
    // A stale recorded date is still skipped, as before.
    expect(start({ process_step: STEP, placement_start: '2026-06-01' })).toMatchObject({ basis: 'process' });
  });

  it('a doctor who has started, or is not signed yet, gets no process estimate', () => {
    expect(fc.expectedStart({ stage: 'started', process_step: STEP, placement_start: '2026-10-01' }, TODAY, T)).toEqual({ date: '2026-10-01', basis: 'placement', confidence: 'estimated', label: 'Placement start date in the app' });
    expect(fc.expectedStart({ stage: 'matched', process_step: STEP }, TODAY, T)).toMatchObject({ date: null, basis: 'none' });
  });

  it('the second 50% lands a week after the estimated start and says what it rests on', () => {
    const out = fc.buildIncomeForecast({
      nowMs: NOW, tz: TZ, connected: true, start_overrides: T,
      invoices: [{ invoice_id: 'i1', invoice_number: 'INV-4401', status: 'PAID', contact_name: 'Quay Street Clinic', line_text: 'GP successfully sourced (50% Advance)', total: 13750, amount_due: 0, person_id: 'p-adv' }],
      people: [
        { id: 'p-new', name: 'Dr Odalys Verhoeven', practice: 'Riverbend Family Practice', stage: 'signed', process_step: STEP },
        { id: 'p-adv', name: 'Dr Callum Ferreira', practice: 'Quay Street Clinic', stage: 'visa', has_invoice: true, has_xero_invoice: true, process_step: { step: 'medicare_pbs', since: null, seen: null, set_by: 'live-refresh', quote: 'Provider number form went in' } },
        { id: 'p-zoho', name: 'Dr Imre Castellanos', practice: 'Harbour Clinic', stage: 'signed', has_invoice: true, first_half_paid: { invoice: 'INV-770', amount_inc_gst: 11000, paid_on: '2026-08-01' }, process_step: { step: 'ahpra_registration', since: '2026-11-03', seen: null, set_by: 'app', quote: null } },
        { id: 'p-guess', name: 'Dr Petra Lindqvist', practice: 'Northgate Doctors', stage: 'signed' }
      ]
    });
    const items = out.buckets.flatMap((b) => b.items);
    const second = (pid) => items.find((i) => i.person_id === pid && i.kind === 'second_half');
    expect(out.today).toBe(TODAY);
    expect(second('p-new')).toMatchObject({ date: '2027-02-08', bucket: '2027-02', confidence: 'estimated', basis: 'Second 50% when they start: about 1 Feb 2027 + 7 days (estimate: at visa, about 7 weeks left)' });
    // Medicare 28 + move 21 = 49 days → 30 Jan 2027, + 7.
    expect(second('p-adv')).toMatchObject({ date: '2027-02-06', basis: 'Second 50% after INV-4401: about 30 Jan 2027 + 7 days to pay (estimate: at Medicare and PBS, about 7 weeks left)' });
    // AHPRA since 3 Nov: 36 + 60 + 21 = 117 days → 8 Apr 2027, + 7.
    expect(second('p-zoho')).toMatchObject({ date: '2027-04-15', basis: 'Second 50% after INV-770 (paid 1 Aug 2026, outside Xero): about 8 Apr 2027 + 7 days (estimate: at AHPRA, about 17 weeks left)' });
    // No step: the old guess, worded as before.
    expect(second('p-guess')).toMatchObject({ date: plus(157), basis: 'Second 50% when they start: start ' + est.fmtDate(plus(150)) + ' + 7 days (guess: signed, about 150 days to start)' });
    items.forEach((i) => expect(i.basis).not.toMatch(/[—–]/));

    const doc = (n) => out.doctors.find((d) => d.name === n);
    expect(doc('Dr Odalys Verhoeven')).toMatchObject({
      expected_start: '2027-02-01', start_basis: 'process', confidence: 'estimated',
      start_step: { key: 'visa', label: 'Visa (nomination and 482)', since: '2026-11-12', set_by: 'owner' },
      start_range: { earliest: '2027-01-02', latest: plus(90 + 42), words: 'between early Jan and late Apr' },
      start_estimate: { date: '2027-02-01', remaining_days: 51, overrun: false }
    });
    expect(doc('Dr Odalys Verhoeven').start_parts).toEqual([{ key: 'visa', label: 'Visa (nomination and 482)', days: 30 }, { key: 'relocation', label: 'Move and first day', days: 21 }]);
    expect(doc('Dr Callum Ferreira').start_step).toMatchObject({ key: 'medicare_pbs', set_by: 'live-refresh', quote: 'Provider number form went in', since: null });
    expect(doc('Dr Petra Lindqvist')).toMatchObject({ start_basis: 'stage', start_step: null, start_parts: null, start_range: null, start_estimate: null });
    // The step times, for the note under the table.
    expect(out.process_steps.map((s) => s.key)).toEqual(est.STEP_KEYS);
    expect(out.process_steps.find((s) => s.key === 'visa')).toMatchObject({ label: 'Visa (nomination and 482)', typical_days: 60, range_days: [30, 120], source: 'owner' });
    expect(out.process_steps.find((s) => s.key === 'medicare_pbs')).toMatchObject({ alongside: 'visa', optional: false });
    expect(out.process_steps.find((s) => s.key === 'comparability_assessment')).toMatchObject({ optional: true, alongside: null });
  });
});

describe('the board works out each doctor\'s step', () => {
  const U1 = '66666666-6666-4666-8666-000000000001', U2 = '66666666-6666-4666-8666-000000000002';
  const R1 = '77777777-7777-4777-8777-000000000001', R2 = '77777777-7777-4777-8777-000000000002', R3 = '77777777-7777-4777-8777-000000000003', R4 = '77777777-7777-4777-8777-000000000004';
  const ago = (d) => iso(NOW - d * DAY);
  const base = (over) => Object.assign({
    user_profiles: [
      { user_id: U1, first_name: 'Odalys', last_name: 'Verhoeven', email: 'odalys@example.com', created_at: ago(200), account_status: 'active' },
      { user_id: U2, first_name: 'Callum', last_name: 'Ferreira', email: 'callum@example.com', created_at: ago(200), account_status: 'active' }
    ],
    placements: [
      { id: 'pl1', user_id: U1, practice_name: 'Riverbend Family Practice', start_date: null, status: 'active', placed_at: ago(90), created_at: ago(90) },
      { id: 'pl2', user_id: U2, practice_name: 'Quay Street Clinic', start_date: null, status: 'active', placed_at: ago(90), created_at: ago(90) }
    ],
    registration_cases: [
      { id: 'c1', user_id: U1, stage: 'ahpra', status: 'active', updated_at: ago(9) },
      { id: 'c2', user_id: U2, stage: 'career', status: 'active', updated_at: ago(40) }
    ],
    pipeline_people: [
      { id: R2, name: 'Dr Callum Ferreira', user_id: U2, source: 'app', stage: 'warm', created_at: ago(30), updated_at: ago(2), metadata: { process_step: { step: 'visa', since: '2026-12-01', quote: 'The nomination was lodged on 1 Dec', set_at: ago(1), set_by: 'live-refresh' } } },
      { id: R3, name: 'Dr Imre Castellanos', source: 'manual', stage: 'signed', practice_name: 'Harbour Clinic', created_at: ago(300), updated_at: ago(3), metadata: { process_step: { step: 'ahpra_registration', since: null, quote: 'AHPRA have my application', set_at: ago(20), set_by: 'live-refresh' } } },
      { id: R4, name: 'Dr Petra Lindqvist', source: 'manual', stage: 'signed', practice_name: 'Northgate Doctors', created_at: ago(300), updated_at: ago(3), metadata: {} }
    ],
    pipeline_sync_state: [{ source: 'xero', last_ok_at: ago(0.01), detail: {} }, { source: 'start_estimator', detail: T }],
    nowMs: NOW, tz: TZ
  }, over || {});
  const board = pipeline.buildPipelineBoard(base());
  const person = (b, n) => b.people.find((p) => p.name === n);
  const doc = (b, n) => b.forecast.doctors.find((d) => d.name === n);

  it('an app doctor: the registration case stage, counted from when the case was last saved', () => {
    expect(person(board, 'Dr Odalys Verhoeven').process_step).toEqual({ step: 'ahpra_registration', label: 'AHPRA application', since: null, seen: '2026-12-03', set_by: 'app', quote: null });
    // 75 - 9 days already + 60 + 21.
    expect(doc(board, 'Dr Odalys Verhoeven')).toMatchObject({ start_basis: 'process', expected_start: plus(66 + 60 + 21), start_step: { key: 'ahpra_registration', set_by: 'app', since: null, seen: '2026-12-03' } });
    // The app's timeline says when the case entered the stage: that is the "since".
    const timed = pipeline.buildPipelineBoard(base({ registration_stage_changes: [
      { case_id: 'c1', metadata: { from_stage: 'amc', to_stage: 'ahpra' }, created_at: ago(60) },
      { case_id: 'c1', metadata: { from_stage: 'career', to_stage: 'ahpra' }, created_at: ago(40) },
      { case_id: 'c1', metadata: { from_stage: 'myintealth', to_stage: 'amc' }, created_at: ago(5) },
      { case_id: 'c2', metadata: { from_stage: 'amc', to_stage: 'career' }, created_at: ago(35) }
    ] }));
    expect(person(timed, 'Dr Odalys Verhoeven').process_step).toMatchObject({ step: 'ahpra_registration', since: '2026-11-02', set_by: 'app' });
    expect(doc(timed, 'Dr Odalys Verhoeven').expected_start).toBe(plus(35 + 60 + 21));
  });

  it('the reader\'s step is used when it is further along than the app\'s record, and for a doctor the app does not know', () => {
    expect(person(board, 'Dr Callum Ferreira').process_step).toMatchObject({ step: 'visa', since: '2026-12-01', set_by: 'live-refresh', quote: 'The nomination was lodged on 1 Dec' });
    expect(doc(board, 'Dr Callum Ferreira')).toMatchObject({ start_basis: 'process', expected_start: plus(49 + 21) });
    // Without the reader he is at "secure placement" in the app, so AHPRA is next (no "since": that stage is not the start of a step).
    const noRead = pipeline.buildPipelineBoard(base({ pipeline_people: base().pipeline_people.filter((r) => r.id !== R2), registration_stage_changes: [{ case_id: 'c2', metadata: { to_stage: 'career' }, created_at: ago(35) }] }));
    expect(person(noRead, 'Dr Callum Ferreira').process_step).toMatchObject({ step: 'ahpra_registration', since: null, set_by: 'app' });
    // Seen at AHPRA 20 days ago with no date: 55 + 60 + 21.
    expect(doc(board, 'Dr Imre Castellanos')).toMatchObject({ start_basis: 'process', expected_start: plus(55 + 60 + 21), start_step: { key: 'ahpra_registration', set_by: 'live-refresh', since: null, seen: '2026-11-22' } });
  });

  it('a step the owner set wins over both, and a doctor with no step keeps the old guess', () => {
    const b = pipeline.buildPipelineBoard(base({ pipeline_people: base().pipeline_people.concat([{ id: R1, name: 'Dr Odalys Verhoeven', user_id: U1, source: 'app', stage: 'warm', created_at: ago(30), updated_at: ago(1), metadata: { process_step: { step: 'medicare_pbs', since: '2026-12-05', set_at: ago(1), set_by: 'owner' } } }]) }));
    expect(person(b, 'Dr Odalys Verhoeven').process_step).toMatchObject({ step: 'medicare_pbs', since: '2026-12-05', set_by: 'owner' });
    expect(doc(b, 'Dr Odalys Verhoeven')).toMatchObject({ start_basis: 'process', expected_start: plus(21 + 21) });
    expect(person(board, 'Dr Petra Lindqvist').process_step).toBeNull();
    expect(doc(board, 'Dr Petra Lindqvist')).toMatchObject({ start_basis: 'stage', expected_start: plus(150), start_step: null, start_label: 'Guess: signed, about 150 days to start' });
  });

  it('the owner\'s own step times come from the sync state without a deploy', () => {
    expect(board.forecast.process_steps.find((s) => s.key === 'visa')).toMatchObject({ typical_days: 60, source: 'owner' });
    const slow = pipeline.buildPipelineBoard(base({ pipeline_sync_state: [{ source: 'start_estimator', detail: { steps: Object.assign({}, T.steps, { visa: { typical_days: 120, range_days: [60, 200] } }) } }] }));
    expect(doc(slow, 'Dr Odalys Verhoeven').expected_start).toBe(plus(66 + 120 + 21));
    const none = pipeline.buildPipelineBoard(base({ pipeline_sync_state: [] }));
    expect(none.forecast.process_steps.every((s) => s.source !== 'owner')).toBe(true);
    expect(none.forecast.process_steps.map((s) => [s.key, s.typical_days])).toEqual(est.STEPS.map((s) => [s.key, s.typical_days]));
  });

  it('a doctor who is not signed, or has started, has no step', () => {
    const b = pipeline.buildPipelineBoard(base({ pipeline_people: [{ id: R4, name: 'Dr Petra Lindqvist', source: 'manual', stage: 'matched', created_at: ago(30), updated_at: ago(3), metadata: { process_step: { step: 'visa', set_at: ago(1), set_by: 'owner' } } }] }));
    expect(person(b, 'Dr Petra Lindqvist').process_step).toBeNull();
  });
});

describe('the 12-hourly reader reads the step from the messages', () => {
  const QUOTE = 'AHPRA confirmed they received my application on 3 November';
  const reply = (ps, conf) => JSON.stringify({ status_note: 'AHPRA application in since 3 Nov', ball_with: 'third_party', waiting_on_owner: false, wait_note: null, next_step: null, expected_start: null, payment_change: null, process_step: ps, why: 'Email 3 Nov from the doctor', confidence: conf == null ? 0.9 : conf });
  const STEP = { step: 'ahpra_registration', since: '2026-11-03', quote: QUOTE };
  const verdict = (ps, conf) => lr.parseVerdict(reply(ps, conf), NOW);
  const items = [{ ch: 'email', id: 'e1', at: NOW - 5 * DAY, from: 'them', who: 'Odalys', subject: 'AHPRA', text: QUOTE }];
  const ctx = (v, over) => Object.assign({ stage: 'signed', practice: 'Riverbend Family Practice', items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: v }, over || {});

  it('parseVerdict accepts a well-formed step and drops anything else', () => {
    expect(verdict(STEP).process_step).toEqual({ step: 'ahpra_registration', since: '2026-11-03', quote: QUOTE });
    expect(verdict(Object.assign({}, STEP, { since: null })).process_step).toEqual({ step: 'ahpra_registration', since: null, quote: QUOTE });
    expect(verdict(Object.assign({}, STEP, { since: 'null' })).process_step).toMatchObject({ since: null });
    expect(verdict(Object.assign({}, STEP, { step: 'VISA' })).process_step).toMatchObject({ step: 'visa' });
    expect(verdict(null).process_step).toBeNull();
    expect(verdict('visa').process_step).toBeNull();
    expect(verdict(Object.assign({}, STEP, { step: 'ahpra' })).process_step).toBeNull();
    expect(verdict(Object.assign({}, STEP, { step: '' })).process_step).toBeNull();
    expect(verdict(Object.assign({}, STEP, { quote: '   ' })).process_step).toBeNull();
    expect(verdict({ step: 'visa', since: null }).process_step).toBeNull();
    expect(verdict(Object.assign({}, STEP, { since: '2026-11-31' })).process_step).toBeNull();
    expect(verdict(Object.assign({}, STEP, { since: 'November' })).process_step).toBeNull();
    // Not in the future (a day of slack for time zones).
    expect(verdict(Object.assign({}, STEP, { since: '2026-12-13' })).process_step).toMatchObject({ since: '2026-12-13' });
    expect(verdict(Object.assign({}, STEP, { since: '2026-12-20' })).process_step).toBeNull();
    // A reply from before this key existed still parses.
    expect(lr.parseVerdict('{"status_note":"x","waiting_on_owner":false,"confidence":0.9}').process_step).toBeNull();
  });

  it('stores it at 0.6 or surer, and not below; only for a doctor with a deal who has not started', () => {
    const sure = lr.planPatch({ id: 'r', metadata: { keep: 1 } }, ctx(verdict(STEP, lr.CONFIDENCE_THRESHOLD)));
    expect(sure.changed).toContain('process_step');
    expect(sure.patch.metadata.keep).toBe(1);
    expect(sure.patch.metadata.process_step).toEqual({ step: 'ahpra_registration', since: '2026-11-03', quote: QUOTE, set_at: iso(NOW), set_by: 'live-refresh' });
    expect(sure.patch.metadata.live.at).toBe(iso(NOW));
    const unsure = lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(STEP, 0.59)));
    expect(unsure.changed).not.toContain('process_step');
    expect(unsure.patch.metadata.process_step).toBeUndefined();
    expect(lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(STEP), { stage: 'visa' })).changed).toContain('process_step');
    ['warm', 'consult', 'matched', 'started'].forEach((stage) => {
      expect(lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(STEP), { stage })).patch.metadata.process_step, stage).toBeUndefined();
    });
    expect(lr.PROCESS_STEP_STAGES.every((s) => ['signed', 'visa', 'started'].indexOf(s) !== -1)).toBe(true);
  });

  it('never overwrites a step the owner set, on this row or another row of the same doctor', () => {
    const mine = { step: 'identity_verification', since: null, quote: null, set_at: iso(NOW - 30 * DAY), set_by: 'owner' };
    const out = lr.planPatch({ id: 'r', metadata: { process_step: mine } }, ctx(verdict(STEP)));
    expect(out.patch.metadata.process_step).toEqual(mine);
    expect(out.changed).not.toContain('process_step');
    const other = lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(STEP), { ownerStep: true }));
    expect(other.patch.metadata.process_step).toBeUndefined();
    expect(other.changed).not.toContain('process_step');
  });

  it('moves its own earlier reading forward only, keeps the old one, and may add a date it did not have', () => {
    const first = lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict({ step: 'comparability_assessment', since: null, quote: 'Sent the RACGP forms' })));
    const mine = first.patch.metadata;
    expect(mine.process_step).toMatchObject({ step: 'comparability_assessment', since: null, set_by: 'live-refresh' });
    const forward = lr.planPatch({ id: 'r', metadata: mine }, ctx(verdict(STEP), { nowMs: NOW + DAY }));
    expect(forward.changed).toContain('process_step');
    expect(forward.patch.metadata.process_step).toMatchObject({ step: 'ahpra_registration', since: '2026-11-03', set_at: iso(NOW + DAY) });
    expect(forward.patch.metadata.live.prev.process_step).toMatchObject({ step: 'comparability_assessment', set_by: 'live-refresh' });
    // Backwards: ignored.
    const back = lr.planPatch({ id: 'r', metadata: forward.patch.metadata }, ctx(verdict({ step: 'amc_portfolio', since: null, quote: 'AMC portfolio is open' })));
    expect(back.changed).not.toContain('process_step');
    expect(back.patch.metadata.process_step.step).toBe('ahpra_registration');
    // The same step again: nothing to write.
    expect(lr.planPatch({ id: 'r', metadata: forward.patch.metadata }, ctx(verdict(STEP))).changed).not.toContain('process_step');
    // The same step, now with a date.
    const dated = lr.planPatch({ id: 'r', metadata: mine }, ctx(verdict({ step: 'comparability_assessment', since: '2026-10-20', quote: 'Sent the RACGP forms on 20 October' })));
    expect(dated.changed).toContain('process_step');
    expect(dated.patch.metadata.process_step).toMatchObject({ step: 'comparability_assessment', since: '2026-10-20' });
  });

  it('the prompt shows the step on file, where it came from, and the rules for moving it', () => {
    const card = { name: 'Dr Odalys Verhoeven', stage: 'signed', practice: 'Riverbend Family Practice', status: 'x', wait: '', next: '' };
    const opts = { nowMs: NOW, tz: TZ };
    expect(lr.buildPrompt(card, { metadata: {} }, items, opts)).toContain('Step on file: (not known)');
    expect(lr.buildPrompt(card, { metadata: { process_step: { step: 'ahpra_registration', since: '2026-11-03', set_at: iso(NOW), set_by: 'owner' } } }, items, opts)).toContain('Step on file: "ahpra_registration" (AHPRA application), since 2026-11-03 (set by Khaleed)');
    expect(lr.buildPrompt(card, { metadata: { process_step: { step: 'visa', since: null, quote: 'q', set_at: iso(NOW), set_by: 'live-refresh' } } }, items, opts)).toContain('Step on file: "visa" (Visa (nomination and 482)), start date not known (read from messages by you earlier, Khaleed has not confirmed it)');
    // The board's own answer (here the app's record) is what is shown.
    const fromApp = Object.assign({}, card, { process_step: { step: 'amc_portfolio', label: 'AMC portfolio', since: null, seen: '2026-12-01', set_by: 'app', quote: null } });
    expect(lr.buildPrompt(fromApp, { metadata: {} }, items, opts)).toContain('Step on file: "amc_portfolio" (AMC portfolio), start date not known (from the app\'s registration record)');
    // Not for a doctor without a deal.
    expect(lr.buildPrompt(Object.assign({}, card, { stage: 'matched' }), { metadata: {} }, items, opts)).not.toContain('Step on file');
    expect(lr.SYSTEM_PROMPT).toContain('"process_step": null|{"step": string, "since": "YYYY-MM-DD"|null, "quote": string}');
    expect(lr.SYSTEM_PROMPT).toContain('Choose the LATEST step that the evidence shows has started');
    expect(lr.SYSTEM_PROMPT).toContain('Never guess the step from the column alone');
    expect(lr.SYSTEM_PROMPT).toContain('Never a date in the future');
    // Every key the estimator knows is offered to the model, and no other.
    expect(lr.PROCESS_STEP_HINTS.map((h) => h[0])).toEqual(est.STEP_KEYS);
    est.STEP_KEYS.forEach((k) => expect(lr.SYSTEM_PROMPT).toContain('"' + k + '" ('));
    expect(lr.SYSTEM_PROMPT).not.toMatch(/[—–]/);
  });

  it('the run checks the date against its own clock and tells planPatch when the owner set the step', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib/pipeline-live-refresh.js'), 'utf8');
    expect(src).toContain('verdict = parseVerdict(reply, nowMs);');
    expect(src).toContain("var ownerStep = !!(person.process_step && person.process_step.set_by === 'owner');");
    expect(src).toContain('holdElsewhere: holdElsewhere, ownerStep: ownerStep });');
  });

  it('names the change in plain words in the card history', () => {
    expect(lr.eventText(['process_step'], verdict(STEP))).toBe('Live update (now at: AHPRA application): Email 3 Nov from the doctor');
    expect(lr.eventText(['status_note', 'process_step'], verdict(Object.assign({}, STEP, { step: 'visa' })))).toBe('Live update (status, now at: Visa (nomination and 482)): Email 3 Nov from the doctor');
  });
});

describe('the assistant knows the step and the estimate', () => {
  const board = { forecast: { doctors: [
    { id: 'p1', stage: 'signed', expected_start: '2027-03-01', confidence: 'estimated', start_basis: 'process', start_label: 'Estimate: at AHPRA application (about 5 weeks left), then visa about 9 weeks', start_step: { key: 'ahpra_registration', label: 'AHPRA application', since: '2026-11-03', set_by: 'live-refresh' }, start_range: { words: 'between mid Feb and late Sep' } },
    { id: 'p2', stage: 'visa', expected_start: '2027-02-01', confidence: 'agreed', start_basis: 'owner', start_label: 'You set it (agreed with the practice)', start_step: null, start_range: null },
    { id: 'p3', stage: 'started', expected_start: '2026-06-01', confidence: 'estimated', start_basis: 'placement', start_label: 'Placement start date in the app' }
  ] } };

  it('adds the step and the expected start to the context lines', () => {
    expect(ta.processLines(board, { id: 'p1' })).toEqual([
      'Where this doctor is in the process (signing to first day): AHPRA application, since 2026-11-03 (read from messages, not confirmed by Khaleed).',
      'Expected start on the board: 2027-03-01 (an estimate, never state it to anyone as a promise; Estimate: at AHPRA application (about 5 weeks left), then visa about 9 weeks), likely between mid Feb and late Sep.'
    ]);
    expect(ta.processLines(board, { id: 'p2' })).toEqual(['Expected start on the board: 2027-02-01 (agreed with the practice; You set it (agreed with the practice)).']);
    expect(ta.processLines(board, { id: 'p3' })).toEqual([]);
    expect(ta.processLines(board, { id: 'nobody' })).toEqual([]);
    expect(ta.processLines(null, { id: 'p1' })).toEqual([]);
  });

  it('personContext puts them in front of the model', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib/task-assistant.js'), 'utf8');
    expect(src).toContain('processLines(board, person).forEach(function (l) { c.extra_lines.push(l); });');
    expect(src).toContain("(c.extra_lines || []).forEach(function (l) { head.push(l); });");
  });
});

describe('wiring: page, module, stylesheet and server', () => {
  const html = fs.readFileSync(path.join(ROOT, 'pages/ceo-dashboard.html'), 'utf8');
  const mod = fs.readFileSync(path.join(ROOT, 'js/ceo-pipeline.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'css/ceo-pipeline.css'), 'utf8');
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

  it('the changed files carry the new cache buster', () => {
    expect(html).toContain('/js/ceo-pipeline.js?v=20261212b');
    expect(html).toContain('/css/ceo-pipeline.css?v=20261212a');
  });

  it('shows the step, the estimate with its range and a Change step form under each start date', () => {
    expect(mod).toContain("stepLine(d) + '</td>'");
    expect(mod).toContain("'At: <b>' + esc(s.label) + '</b>'");
    expect(mod).toContain("', since ' + esc(dayMonth(s.since))");
    expect(mod).toContain('Estimate from the steps: about ');
    expect(mod).toContain('d.start_range.words');
    expect(mod).toContain('this step is taking longer than usual');
    expect(mod).toContain('read from messages, check it');
    expect(mod).toContain("btn(s ? 'Change step' : 'Set step', 'step-open'");
    expect(mod).toContain('Where are they now?<select class="pl-input" name="step">');
    expect(mod).toContain('Since when? (optional)<input class="pl-input" type="date" name="since"');
    for (const act of ['step-open', 'step-save', 'step-clear', 'step-confirm']) expect(mod).toContain("'" + act + "'");
    // Save / Cancel in an inline form: Enter saves, and an open form holds the 60 s redraw.
    expect(mod).toContain('class="pl-form pl-step-form"');
    expect(mod).toContain('[data-pl-act="step-save"]');
    expect(mod).toContain(".pl-step-acts[hidden]");
    expect(mod).toContain("if (el.querySelector('.pl-form')) return true;");
    // The choices come from the payload, so the owner's own step times show.
    expect(mod).toContain('state.data.forecast.process_steps');
    expect(mod).toContain('Estimates use typical times for each step: ');
    expect(mod).toContain("fcDoctors(f) + fcHolds(f)");
    expect(css).toContain('.pl-step-form');
    expect(css).toContain('.pl-fc-step');
    const stepCode = mod.slice(mod.indexOf('function dayMonth'), mod.indexOf('/* ---------- payments on hold'));
    expect(stepCode.length).toBeGreaterThan(1500);
    expect(stepCode).not.toMatch(/[—–]/);
    expect(stepCode).not.toMatch(/\b(alert|confirm|prompt)\s*\(/);
  });

  it('saves through a route the server serves, inside the CEO-only board block', () => {
    expect(mod).toContain("var PROCESS_STEP = '/process-step';");
    expect(mod).toContain("'/api/ceo/pipeline/person/' + encodeURIComponent(spid) + PROCESS_STEP");
    expect(server).toContain('/^\\/api\\/ceo\\/pipeline\\/person\\/[^/]+\\/process-step$/.test(pathname) ||');
    expect(server).toContain('/^\\/api\\/ceo\\/pipeline\\/person\\/([^/]+)\\/process-step$/');
    expect(server).toContain("require('./lib/start-estimator.js')");
    const block = server.slice(server.indexOf("var plStepM = pathname.match("), server.indexOf('// POST /api/ceo/income-expectation'));
    expect(block).toContain("psLib.buildProcessStepPatch(psRow.metadata");
    expect(block).toContain('psOut.metadata.owner_edit_at = new Date().toISOString();');
    expect(block).toContain("await plEvent(psRow.id, 'note', psOut.event);");
    // The allow-list entry sits before the session check that guards the whole block.
    expect(server.indexOf('\\/process-step$/.test(pathname) ||')).toBeLessThan(server.indexOf('var plCtx = requireCeoSession(req, res);'));
  });
});

describe('the board column is evidence of the step', () => {
  it('a card in the Visa column is at least at the visa step, even when the app lags', () => {
    expect(est.resolveStep({ stored: null, case_stage: 'myintealth', board_stage: 'visa' })).toMatchObject({ step: 'visa', set_by: 'board' });
    expect(est.resolveStep({ stored: null, case_stage: '', board_stage: 'visa' })).toMatchObject({ step: 'visa', set_by: 'board' });
    expect(est.resolveStep({ stored: null, case_stage: 'pbs', board_stage: 'visa' })).toMatchObject({ step: 'medicare_pbs', set_by: 'app' });
    expect(est.resolveStep({ stored: null, case_stage: 'myintealth', board_stage: 'signed' })).toMatchObject({ step: 'identity_verification', set_by: 'app' });
  });
  it('never overrides a step the owner set', () => {
    const stored = { step: 'ahpra_registration', since: null, set_by: 'owner', set_at: '2026-12-01T00:00:00Z' };
    expect(est.resolveStep({ stored, case_stage: '', board_stage: 'visa' })).toMatchObject({ step: 'ahpra_registration', set_by: 'owner' });
  });
});
