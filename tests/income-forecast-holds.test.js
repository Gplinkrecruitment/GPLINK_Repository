// Payment holds in the income forecast (lib/income-forecast.js +
// lib/payment-hold.js). Owner, 9 Dec 2026: a practice agreed to delay the next
// instalment until the doctor submits an assessment, so that money must stop
// showing as owed now. Every name here is invented.
import { describe, it, expect } from 'vitest';
import fc from '../lib/income-forecast.js';
import holds from '../lib/payment-hold.js';

const TZ = 'Australia/Sydney';
const NOW_MS = Date.parse('2026-11-26T03:00:00.000Z'); // 26 Nov 2026 in Sydney
const UNTIL = 'she submits the comparability assessment';

const plan = (over) => Object.assign({ id: 'INV-500', doctor: 'Dr Vale', person_id: 'p1', contact: 'Harbour Clinic', total_inc: 27500, months: 6, invoiced_n: 4, remaining_inc: 9166.72, next_due: '2026-11-08', failed: false }, over || {});
const person = (hold, over) => Object.assign({ id: 'p1', name: 'Dr Nora Vale', practice: 'Harbour Clinic', stage: 'signed', has_invoice: true, has_xero_invoice: true, payment_hold: hold }, over || {});
const hold = (over) => Object.assign({ until: UNTIL, date: null, agreed_with: 'the practice', note: null, set_by: 'owner', set_at: '2026-11-25T00:00:00.000Z', met_at: null, met_note: null }, over || {});
const run = (o) => fc.buildIncomeForecast(Object.assign({ nowMs: NOW_MS, tz: TZ, connected: true }, o));
const bucket = (out, key) => out.buckets.find((b) => b.key === key);
const overdueInstalment = { invoice_id: 'i5', invoice_number: 'INV-0505', status: 'AUTHORISED', contact_name: 'Harbour Clinic', total: 4583.32, amount_due: 4583.32, due_date: '2026-11-08', person_id: 'p1', plan_id: 'INV-500', doctor: 'Dr Vale' };

describe('lib/income-forecast: payment holds', () => {
  it('with no hold the plan runs monthly from the next due date (the control)', () => {
    const out = run({ plans: [plan()], people: [person(null)] });
    const items = bucket(out, '2026-11').items.concat(bucket(out, '2026-12').items);
    expect(items.map((i) => [i.date, i.confidence, i.hold])).toEqual([['2026-11-08', 'agreed', undefined], ['2026-12-08', 'agreed', undefined]]);
    expect(out.doctors[0].payment_hold).toBeNull();
  });

  it('a hold with no date: the instalments not yet invoiced go under "Date unknown" and say why', () => {
    const out = run({ plans: [plan()], people: [person(hold())] });
    const items = bucket(out, 'unknown').items;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: 'plan', confidence: 'unknown', hold: true, date: null, plan: 'INV-500', person_id: 'p1' });
    expect(items[0].basis).toBe('Payment plan INV-500, instalment 5 of 6: on hold until ' + UNTIL + ', no date yet (agreed with the practice)');
    expect(items[1].basis).toContain('instalment 6 of 6: on hold until ' + UNTIL);
    expect(out.totals.unknown).toBe(9166.72);
    expect(out.totals.owed_now).toBe(0);
    expect(bucket(out, '2026-11').items).toHaveLength(0);
    expect(bucket(out, '2026-12').items).toHaveLength(0);
  });

  it('a hold with a date: the first lands on that date, the next a month later, both estimates', () => {
    const out = run({ plans: [plan()], people: [person(hold({ date: '2027-02-12', agreed_with: null, set_by: 'live-refresh' }))] });
    const feb = bucket(out, '2027-02').items, mar = bucket(out, '2027-03').items;
    expect(feb).toHaveLength(1);
    expect(feb[0]).toMatchObject({ date: '2027-02-12', confidence: 'estimated', hold: true });
    expect(feb[0].basis).toBe('Payment plan INV-500, instalment 5 of 6: on hold until ' + UNTIL + ', about 12 Feb 2027 (read from messages, check it)');
    expect(mar[0]).toMatchObject({ date: '2027-03-12', confidence: 'estimated', hold: true });
    expect(bucket(out, 'unknown').items).toHaveLength(0);
  });

  it('an overdue invoice of a held doctor is not "owed now": it waits with the hold, and later instalments follow it', () => {
    const control = run({ invoices: [overdueInstalment], plans: [plan({ next_due: '2026-12-08' })], people: [person(null)] });
    expect(bucket(control, 'owed').items.map((i) => i.kind)).toEqual(['overdue']);
    expect(control.totals.owed_now).toBe(4583.32);

    const noDate = run({ invoices: [overdueInstalment], plans: [plan({ next_due: '2026-12-08' })], people: [person(hold())] });
    expect(bucket(noDate, 'owed').items).toHaveLength(0);
    expect(noDate.totals.owed_now).toBe(0);
    const held = bucket(noDate, 'unknown').items.find((i) => i.invoice_number === 'INV-0505');
    expect(held).toMatchObject({ kind: 'plan', hold: true, confidence: 'unknown', amount_inc_gst: 4583.32 });
    expect(held.basis).toBe('Invoiced, was due 8 Nov 2026: on hold until ' + UNTIL + ', no date yet (agreed with the practice)');

    const dated = run({ invoices: [overdueInstalment], plans: [plan({ next_due: '2026-12-08' })], people: [person(hold({ date: '2027-02-12' }))] });
    expect(bucket(dated, '2027-02').items.map((i) => i.invoice_number)).toEqual(['INV-0505']);
    // The two not yet invoiced come after the one already raised.
    expect(bucket(dated, '2027-03').items.map((i) => i.date)).toEqual(['2027-03-12']);
    expect(bucket(dated, '2027-04').items.map((i) => i.date)).toEqual(['2027-04-12']);
    // A non-plan invoice keeps its kind.
    const plain = run({ invoices: [Object.assign({}, overdueInstalment, { plan_id: null })], people: [person(hold())] });
    expect(bucket(plain, 'unknown').items[0]).toMatchObject({ kind: 'invoiced', hold: true });
    // The total still to come is the same with or without the hold.
    const sum = (o) => o.buckets.reduce((s, b) => s + b.total, 0);
    expect(sum(noDate)).toBeCloseTo(sum(control), 2);
  });

  it('a hold whose date has passed stays deferred, sits on today and asks to be checked', () => {
    const out = run({ plans: [plan()], people: [person(hold({ date: '2026-10-01' }))] });
    const first = bucket(out, '2026-11').items[0];
    expect(first).toMatchObject({ date: '2026-11-26', hold: true, confidence: 'estimated' });
    expect(first.basis).toContain('on hold until ' + UNTIL + ', expected by 1 Oct 2026, check whether it has happened');
    expect(out.totals.owed_now).toBe(0);
  });

  it('a hold that has ended: the next instalment is due now and says to restart; invoices are owed again', () => {
    const ended = hold({ date: '2027-02-12', met_at: '2026-11-25T10:00:00.000Z', met_note: 'They said: "assessment went in today"' });
    const out = run({ invoices: [overdueInstalment], plans: [plan()], people: [person(ended)] });
    expect(bucket(out, 'owed').items.map((i) => i.kind)).toEqual(['overdue']);
    const now = bucket(out, '2026-11').items[0];
    expect(now).toMatchObject({ date: '2026-11-26', kind: 'plan', hold_ended: true });
    expect(now.hold).toBeUndefined();
    expect(now.basis).toBe('Payment plan INV-500, instalment 5 of 6: the hold has ended (They said: "assessment went in today"): restart the instalments');
    expect(bucket(out, '2026-12').items[0]).toMatchObject({ date: '2026-12-26' });
    expect(out.doctors[0].payment_hold.met_at).toBe('2026-11-25T10:00:00.000Z');
    // Instalments already invoiced again after the hold: the plan is simply back on its dates.
    const back = run({ plans: [plan({ next_due: '2026-12-08' })], people: [person(ended)] });
    expect(bucket(back, '2026-12').items[0]).toMatchObject({ date: '2026-12-08', confidence: 'agreed' });
    expect(bucket(back, '2026-12').items[0].basis).not.toContain('hold');
  });

  it('a first 50% not yet invoiced is deferred too, but the second 50% still follows the start date', () => {
    const p = { id: 'p2', name: 'Dr Imre Solt', practice: 'Kettle Bay Medical', stage: 'signed', has_invoice: false, has_xero_invoice: false, expected_start: '2027-03-01', payment_hold: hold({ date: '2027-01-15' }) };
    const out = run({ people: [p] });
    const first = bucket(out, '2027-01').items[0];
    expect(first).toMatchObject({ kind: 'to_invoice', hold: true, date: '2027-01-15', amount_inc_gst: 13750 });
    expect(first.basis).toContain('first 50% on hold until ' + UNTIL + ', about 15 Jan 2027');
    const second = bucket(out, '2027-03').items[0];
    expect(second).toMatchObject({ kind: 'second_half', date: '2027-03-08', amount_inc_gst: 13750 });
    expect(second.hold).toBeUndefined();
    expect(second.basis).not.toContain('hold');
    expect(bucket(out, '2026-11').items).toHaveLength(0);
  });

  it('doctors[] carries the hold so the page can show and edit it', () => {
    const out = run({ plans: [plan()], people: [person(hold({ date: '2027-02-12', note: 'They said: "ok, we wait"', set_by: 'live-refresh' }))] });
    expect(out.doctors[0].payment_hold).toEqual({ until: UNTIL, date: '2027-02-12', set_by: 'live-refresh', agreed_with: 'the practice', note: 'They said: "ok, we wait"', met_at: null, met_note: null });
    expect(out.doctors[0].amount_inc_gst).toBe(9166.72);
    // Junk in the column is not a hold.
    expect(run({ plans: [plan()], people: [person({ until: 'x' })] }).doctors[0].payment_hold).toBeNull();
    expect(run({ plans: [plan()], people: [person('on hold')] }).doctors[0].payment_hold).toBeNull();
  });
});

describe('lib/payment-hold: the patch the route and scripts use', () => {
  it('builds a hold, keeps every other metadata key, and tidies the words', () => {
    const out = holds.buildPaymentHoldPatch({ expected_start: '2027-03-01', live: { hash: 'h' } }, { until: 'Until  she submits the comparability assessment. ', date: '2027-02-12', agreed_with: 'the practice' }, { by: 'owner', nowMs: NOW_MS });
    expect(out.ok).toBe(true);
    expect(out.metadata).toEqual({ expected_start: '2027-03-01', live: { hash: 'h' }, payment_hold: { until: UNTIL, date: '2027-02-12', agreed_with: 'the practice', note: null, set_by: 'owner', set_at: '2026-11-26T03:00:00.000Z', met_at: null, met_note: null } });
    expect(out.event).toBe('Payment put on hold until ' + UNTIL + ' (about 12 Feb 2027)');
    expect(holds.holdText(out.hold)).toBe('on hold until ' + UNTIL + ', about 12 Feb 2027');
  });
  it('rejects a missing or over-long event and a bad date', () => {
    expect(holds.buildPaymentHoldPatch({}, { until: 'ab' }).ok).toBe(false);
    expect(holds.buildPaymentHoldPatch({}, {}).ok).toBe(false);
    expect(holds.buildPaymentHoldPatch({}, { until: 'x'.repeat(121) }).ok).toBe(false);
    expect(holds.buildPaymentHoldPatch({}, { until: 'x'.repeat(120) }).ok).toBe(true);
    expect(holds.buildPaymentHoldPatch({}, { until: UNTIL, date: '2027-02-30' }).ok).toBe(false);
    expect(holds.buildPaymentHoldPatch({}, { until: UNTIL, date: 'soon' }).ok).toBe(false);
    expect(holds.buildPaymentHoldPatch({}, { until: UNTIL, date: '' }).hold.date).toBeNull();
  });
  it('clearing removes only the hold and remembers what was removed', () => {
    const set = holds.buildPaymentHoldPatch({ keep: 1 }, { until: UNTIL }, { nowMs: NOW_MS });
    const out = holds.buildPaymentHoldPatch(set.metadata, { clear: true }, { nowMs: NOW_MS + 1000 });
    expect(out).toMatchObject({ ok: true, hold: null, cleared: true, event: 'Payment hold removed' });
    expect(out.metadata.payment_hold).toBeUndefined();
    expect(out.metadata.keep).toBe(1);
    expect(out.metadata.payment_hold_dismissed).toMatchObject({ until: UNTIL });
    // Setting one again drops the marker.
    expect(holds.buildPaymentHoldPatch(out.metadata, { until: UNTIL }).metadata.payment_hold_dismissed).toBeUndefined();
  });
});
