// Which doctor is an invoice for, when Xero names nobody on it?
// lib/invoice-doctor-resolver.js (owner 9 Dec 2026: "the AI agent has all the
// connections it needs to establish the name of the doctor ... e.g. email
// conversations"). Every name here is invented.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import resolver from '../lib/invoice-doctor-resolver.js';
import lr from '../lib/pipeline-live-refresh.js';
import pipeline from '../lib/ceo-pipeline.js';
import forecast from '../lib/income-forecast.js';

const ROOT = path.join(__dirname, '..');
const NOW = Date.parse('2026-12-09T08:05:00.000Z');
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();

const MIRA = '11111111-1111-4111-8111-111111111111';
const TOMAS = '22222222-2222-4222-8222-222222222222';

// ── fixtures ────────────────────────────────────────────────────────────────
const inv = (over) => Object.assign({
  invoice_id: 'inv-852', invoice_number: 'INV-852', type: 'ACCREC', status: 'PAID', contact_name: 'Orrin Vasko', reference: '',
  line_text: 'Recruitment fee, 50% advance', invoice_date: '2026-06-10', due_date: '2026-06-17', total: 12375, amount_due: 0, amount_paid: 12375,
  doctor_name: null, pipeline_person_id: null, user_id: null, owner_status: null
}, over || {});
const row = (over) => Object.assign({
  id: MIRA, name: 'Dr Mira Solway', phone: null, email: null, user_id: null, stage: 'signed', source: 'manual', practice_name: 'Vasko Family Practice',
  status_note: 'Contract signed', metadata: {}, created_at: iso(NOW - 30 * DAY), updated_at: iso(NOW - 30 * DAY)
}, over || {});
const xeroOk = { source: 'xero', last_ok_at: iso(NOW - 3600000) };
const buildBoard = (rows, invoices, state) => pipeline.buildPipelineBoard({
  pipeline_people: rows, xero_invoices: invoices, nowMs: NOW, tz: 'Australia/Sydney',
  pipeline_sync_state: [xeroOk].concat(state ? [{ source: 'invoice_doctors', detail: state }] : [])
});
const fcItems = (board) => board.forecast.buckets.reduce((all, b) => all.concat(b.items), []);
// The forecast's "second 50%" line that follows INV-852.
const secondOf = (board) => fcItems(board).find((it) => it.kind === 'second_half' && it.invoice_id === 'inv-852');

// A small PostgREST stand-in: eq / is.null / in filters, upsert on_conflict.
function makeStore(seed) {
  const db = JSON.parse(JSON.stringify(seed || {}));
  const writes = [];
  const table = (n) => { if (!db[n]) db[n] = []; return db[n]; };
  const matcher = (search) => {
    const sp = new URLSearchParams(search || '');
    const conds = [];
    sp.forEach((v, k) => { if (['select', 'order', 'limit', 'on_conflict'].indexOf(k) === -1) conds.push([k, v]); });
    return (r) => conds.every(([k, v]) => {
      if (v === 'is.null') return r[k] == null;
      if (v === 'not.is.null') return r[k] != null;
      if (v.startsWith('eq.')) return String(r[k]) === v.slice(3);
      if (v.startsWith('in.(')) return v.slice(4, -1).split(',').indexOf(String(r[k])) !== -1;
      return true;
    });
  };
  function handle(method, name, search, body, prefer) {
    const sp = new URLSearchParams(search || '');
    const rows = table(name);
    const matches = matcher(search);
    if (method === 'GET') return { ok: true, status: 200, data: JSON.parse(JSON.stringify(rows.filter(matches))) };
    writes.push({ method, table: name, query: search, body: JSON.parse(JSON.stringify(body == null ? null : body)) });
    if (method === 'POST') {
      const pk = sp.get('on_conflict');
      const saved = [];
      (Array.isArray(body) ? body : [body]).forEach((r) => {
        const have = pk ? rows.find((x) => String(x[pk]) === String(r[pk])) : null;
        if (have) { if (/merge-duplicates/.test(prefer || '')) Object.assign(have, r); saved.push(have); return; }
        const made = Object.assign({ id: crypto.randomUUID(), created_at: iso(NOW) }, r);
        rows.push(made); saved.push(made);
      });
      return { ok: true, status: 201, data: JSON.parse(JSON.stringify(saved)) };
    }
    if (method === 'PATCH') {
      const hit = rows.filter(matches);
      hit.forEach((r) => Object.assign(r, body || {}));
      return { ok: true, status: 200, data: JSON.parse(JSON.stringify(hit)) };
    }
    return { ok: true, status: 200, data: [] };
  }
  const sb = async (name, query, opts) => { const o = opts || {}; return handle(o.method || 'GET', name, String(query || '').replace(/^\??/, '?'), o.body, o.headers && o.headers.Prefer); };
  return { db, sb, writes, handle };
}

const EMAIL_BODY = 'Hi Orrin, great news. Dr Mira Solway has accepted your contract. Invoice INV-852 for the first 50% is attached. Thanks, Khaleed';
const SURE = { doctor_name: 'Dr. Mira Solway', confidence: 0.9, quote: 'Dr Mira Solway has accepted your contract. Invoice INV-852 for the first 50% is attached', source: 'email', practice: 'Vasko Family Practice', started: false, why: 'Email 10 Jun ties INV-852 to her' };

// One run against fakes. o: { rows, invoices, state, reply, deps, emails }
function world(o) {
  const opt = o || {};
  const rows = opt.rows || [row()];
  const invoices = opt.invoices || [inv()];
  const store = makeStore({ pipeline_people: rows, xero_invoices: invoices, pipeline_events: [], pipeline_sync_state: opt.state ? [{ source: 'invoice_doctors', detail: opt.state }] : [], email_contract_finds: opt.finds || [] });
  const gmailCalls = { list: [], get: [] };
  const gmail = { users: { messages: {
    list: async (p) => { gmailCalls.list.push(p); return { data: { messages: opt.emails === false ? [] : [{ id: 'g1' }] } }; },
    get: async (p) => { gmailCalls.get.push(p.id); return { data: { id: p.id, internalDate: String(Date.parse('2026-06-10T03:00:00Z')) } }; }
  } } };
  const extractEmailMeta = (m) => ({ messageId: m.id, sender: 'khaleed@mygplink.com.au', senderName: 'Khaleed', to: 'orrin@vasko.example', cc: '', subject: 'Invoice INV-852', bodyText: EMAIL_BODY });
  const prompts = [];
  const read = async (text) => { prompts.push(text); const r = typeof opt.reply === 'function' ? opt.reply(text) : (opt.reply === undefined ? SURE : opt.reply); return typeof r === 'string' ? r : JSON.stringify(r); };
  const load = () => ({ board: buildBoard(store.db.pipeline_people.filter((r) => !r.archived_at), store.db.xero_invoices, (store.db.pipeline_sync_state.find((s) => s.source === 'invoice_doctors') || {}).detail), rows: store.db.pipeline_people.filter((r) => !r.archived_at), events: [], invoices: JSON.parse(JSON.stringify(store.db.xero_invoices)) });
  const run = (extra) => { const l = load(); return resolver.runInvoiceDoctorResolver(Object.assign({ sb: store.sb, loaded: l, shared: { allRows: l.rows, dtInbound: opt.dtInbound || [], calls: opt.calls || [] }, gmail, extractEmailMeta, read, nowMs: NOW, tz: 'Australia/Sydney', force: true }, opt.deps || {}, extra || {})); };
  const state = () => (store.db.pipeline_sync_state.find((s) => s.source === 'invoice_doctors') || { detail: {} }).detail;
  return { store, gmailCalls, prompts, run, load, state };
}

// ── which invoices ──────────────────────────────────────────────────────────
describe('which invoices are looked at', () => {
  const pick = (invoices, rows, state, extra) => resolver.selectCandidates(Object.assign({ board: buildBoard(rows || [row()], invoices, state), invoices, state: state || {}, nowMs: NOW }, extra || {}));

  it('takes an unpaid invoice with no doctor, and a first 50% whose second 50% is still to come', () => {
    const list = [
      inv(),
      inv({ invoice_id: 'inv-910', invoice_number: 'INV-910', status: 'AUTHORISED', line_text: 'Recruitment fee', amount_due: 5500, amount_paid: 0, total: 5500, invoice_date: '2026-11-20', due_date: '2026-11-27' })
    ];
    const out = pick(list);
    expect(out.map((c) => [c.invoice.invoice_number, c.why])).toEqual([['INV-852', 'second_half'], ['INV-910', 'unpaid']]);
  });

  it('skips an invoice that already has a doctor: named in Xero, linked, on a payment plan, or tied to an account', () => {
    expect(pick([inv({ doctor_name: 'Dr Mira Solway' })])).toEqual([]);
    expect(pick([inv({ pipeline_person_id: MIRA })])).toEqual([]);
    expect(pick([inv({ user_id: '33333333-3333-4333-8333-333333333333' })])).toEqual([]);
    const plan = inv({ invoice_id: 'inv-900', invoice_number: 'INV-900', status: 'AUTHORISED', amount_due: 4583, amount_paid: 0, total: 4583,
      line_text: 'PAYMENT PLAN: Candidate: Dr Tomas Venn. Total fee: $25,000 excl GST. Duration: 6 months' });
    expect(pick([plan])).toEqual([]);
  });

  it('skips what does not matter: not owed, draft, voided, fully paid and not a first 50%, or a first 50% already followed by its balance', () => {
    expect(pick([inv({ owner_status: 'not_owed' })])).toEqual([]);
    expect(pick([inv({ status: 'DRAFT' })])).toEqual([]);
    expect(pick([inv({ status: 'VOIDED' })])).toEqual([]);
    expect(pick([inv({ line_text: 'Recruitment fee' })])).toEqual([]);
    expect(pick([inv(), inv({ invoice_id: 'inv-880', invoice_number: 'INV-880', line_text: 'Recruitment fee, balance on commencement', invoice_date: '2026-09-01' })])).toEqual([]);
  });

  it('never looks again at one the owner named, or one it linked whose doctor has since left the board', () => {
    expect(pick([inv()], [row()], { 'inv-852': { by: 'owner', result: 'linked', name: 'Dr Mira Solway', at: iso(NOW - DAY) } })).toEqual([]);
    expect(pick([inv({ pipeline_person_id: 'gone-row' })], [row()], { 'inv-852': { by: 'live-refresh', result: 'created', name: 'Dr Pavel Nori', at: iso(NOW - DAY) } })).toEqual([]);
    // The owner took the doctor off: it may be looked at again (the name is refused later).
    expect(pick([inv()], [row()], { 'inv-852': { by: 'owner', result: 'cleared', at: iso(NOW - DAY), dismissed: { name: 'Dr Mira Solway' } } })).toHaveLength(1);
  });

  it('rests for 6 hours after a look unless forced, takes the least recently looked at first, and caps the run', () => {
    const recent = { 'inv-852': { by: 'live-refresh', result: 'unsure', checked_at: iso(NOW - 3600000) } };
    expect(pick([inv()], [row()], recent)).toEqual([]);
    expect(pick([inv()], [row()], recent, { force: true })).toHaveLength(1);
    const many = [];
    for (let k = 0; k < 9; k++) many.push(inv({ invoice_id: 'i' + k, invoice_number: 'INV-70' + k, contact_name: 'Payer ' + k, invoice_date: '2026-0' + (k + 1) + '-05' }));
    const st = { i0: { result: 'unsure', checked_at: iso(NOW - 2 * DAY) }, i1: { result: 'unsure', checked_at: iso(NOW - 3 * DAY) } };
    const out = pick(many, [row()], st);
    expect(out).toHaveLength(resolver.MAX_PER_RUN);
    expect(out.map((c) => c.invoice.invoice_id)).toEqual(['i2', 'i3', 'i4', 'i5', 'i6', 'i7']); // never looked at, oldest first
    expect(pick(many, [row()], st, { max: 9 }).slice(-2).map((c) => c.invoice.invoice_id)).toEqual(['i1', 'i0']);
  });

  it('shares the forecast\'s own rule for what a first 50% invoice is', () => {
    expect(forecast.isAdvanceInvoice({ line_text: 'Recruitment fee, 50% advance' })).toBe(true);
    expect(forecast.isAdvanceInvoice({ reference: 'First instalment' })).toBe(true);
    expect(forecast.isAdvanceInvoice({ line_text: '50% balance on commencement' })).toBe(false);
    expect(forecast.isAdvanceInvoice({ line_text: 'Recruitment fee' })).toBe(false);
  });
});

// ── the email search ────────────────────────────────────────────────────────
describe('the email search is narrow and read-only', () => {
  it('asks for the exact invoice number or the exact payer name, in a window around the invoice date', () => {
    const q = resolver.buildInvoiceGmailQuery(inv());
    expect(q).toBe('after:2026/04/11 before:2026/08/09 {"INV-852" "Orrin Vasko"} -category:promotions -category:social -from:(' + lr.NOISE_SENDERS.join(' OR ') + ')');
  });
  it('drops a payer name too short to be exact, falls back to a recent window with no date, and gives nothing with nothing to search', () => {
    expect(resolver.buildInvoiceGmailQuery(inv({ contact_name: 'Vasko' }))).toContain('{"INV-852"}');
    expect(resolver.buildInvoiceGmailQuery(inv({ invoice_date: null }))).toMatch(/^newer_than:120d \{/);
    expect(resolver.buildInvoiceGmailQuery(inv({ invoice_number: '', contact_name: 'Bo' }))).toBe('');
    expect(resolver.buildInvoiceGmailQuery(inv({ contact_name: 'Orrin "Vasko" {x}' }))).not.toMatch(/\{[^}]*[{]/);
  });
  it('makes one list call per invoice with a cap, and only ever lists and reads', async () => {
    const w = world();
    await w.run();
    expect(w.gmailCalls.list).toHaveLength(1);
    expect(w.gmailCalls.list[0]).toEqual({ userId: 'me', q: resolver.buildInvoiceGmailQuery(inv()), maxResults: lr.EMAIL_CAP });
    expect(w.gmailCalls.get).toEqual(['g1']);
    const src = fs.readFileSync(path.join(ROOT, 'lib/invoice-doctor-resolver.js'), 'utf8').replace(/\/\/.*$/gm, '');
    expect(src).not.toMatch(/\.(send|modify|trash|watch|insert|batchModify|delete)\s*\(/);
    // The one thing it writes on an invoice is the link, never the name Xero owns.
    expect(w.store.writes.filter((x) => x.table === 'xero_invoices').map((x) => Object.keys(x.body))).toEqual([['pipeline_person_id']]);
  });
});

// ── the reply ───────────────────────────────────────────────────────────────
describe('parseResolution', () => {
  it('reads a clean answer and writes the name the way the board compares names', () => {
    const r = resolver.parseResolution('```json\n' + JSON.stringify(SURE) + '\n```');
    expect(r).toEqual({ doctor_name: 'Dr Mira Solway', confidence: 0.9, quote: SURE.quote, source: 'email', practice: 'Vasko Family Practice', started: false, why: SURE.why });
    expect(resolver.parseResolution(JSON.stringify(Object.assign({}, SURE, { doctor_name: 'mira solway' }))).doctor_name).toBe('Dr mira solway');
    expect(pipeline.namesMatch(r.doctor_name, 'Mira Solway')).toBe(true);
  });
  it('refuses anything that is not the JSON asked for', () => {
    expect(resolver.parseResolution('I think it is Dr Mira Solway')).toBeNull();
    expect(resolver.parseResolution('{"confidence": 0.9}')).toBeNull();
    expect(resolver.parseResolution(JSON.stringify(Object.assign({}, SURE, { confidence: 'high' })))).toBeNull();
    expect(resolver.parseResolution(JSON.stringify(Object.assign({}, SURE, { confidence: 1.4 })))).toBeNull();
    expect(resolver.parseResolution(JSON.stringify(Object.assign({}, SURE, { doctor_name: ['Dr Mira Solway'] })))).toBeNull();
    expect(resolver.parseResolution('[]')).toBeNull();
  });
  it('keeps a name with no quote or an unknown source only as a guess', () => {
    expect(resolver.parseResolution(JSON.stringify(Object.assign({}, SURE, { quote: null })))).toMatchObject({ doctor_name: 'Dr Mira Solway', confidence: 0 });
    expect(resolver.parseResolution(JSON.stringify(Object.assign({}, SURE, { source: 'a hunch' })))).toMatchObject({ confidence: 0, source: null });
    expect(resolver.parseResolution(JSON.stringify({ doctor_name: null, confidence: 0.9, quote: 'x', source: 'email', why: 'two doctors, nothing separates them' }))).toMatchObject({ doctor_name: null, confidence: 0, quote: null });
    expect(resolver.parseResolution(JSON.stringify(Object.assign({}, SURE, { why: 'Email 10 Jun — ties it' }))).why).not.toMatch(/[—–]/);
  });
  it('never applies a name or a quote that is not in what the model was shown, nor the payer read off the invoice', () => {
    const base = resolver.parseResolution(JSON.stringify(SURE));
    const evidence = 'Email\n' + EMAIL_BODY;
    expect(resolver.checkAgainstEvidence(base, { evidence, contact: 'Orrin Vasko' }).confidence).toBe(0.9);
    expect(resolver.checkAgainstEvidence(Object.assign({}, base, { doctor_name: 'Dr Pavel Nori' }), { evidence, contact: 'Orrin Vasko' })).toMatchObject({ confidence: 0, unchecked: 'the name is not in the evidence' });
    expect(resolver.checkAgainstEvidence(Object.assign({}, base, { quote: 'Dr Mira Solway starts at Vasko in March' }), { evidence, contact: 'Orrin Vasko' })).toMatchObject({ confidence: 0, unchecked: 'the quoted words are not in the evidence' });
    expect(resolver.checkAgainstEvidence(Object.assign({}, base, { doctor_name: 'Dr Orrin Vasko', quote: 'Hi Orrin, great news', source: 'invoice' }), { evidence: evidence + ' Orrin Vasko', contact: 'Orrin Vasko' })).toMatchObject({ confidence: 0, unchecked: 'that is the payer on the invoice' });
    expect(resolver.checkAgainstEvidence(Object.assign({}, base, { doctor_name: 'Dr Solway' }), { evidence, contact: 'Orrin Vasko' }).confidence).toBe(0);
  });
  it('the instructions say the payer is not the doctor, and when the answer must be null', () => {
    expect(resolver.SYSTEM_PROMPT).toContain('The payer is NOT the doctor');
    expect(resolver.SYSTEM_PROMPT).toContain('two or more doctors with GP Link and nothing in the evidence separates them');
    expect(resolver.SYSTEM_PROMPT).toContain('Never guess, never invent a name');
    expect(resolver.SYSTEM_PROMPT).not.toMatch(/[—–]/);
  });
});

// ── what it does with an answer ─────────────────────────────────────────────
describe('linking the invoice', () => {
  it('at 0.75 or surer, links to the one doctor on the board with that name and notes it on their card', async () => {
    const w = world();
    const out = await w.run();
    expect(out).toMatchObject({ ok: true, candidates: 1, asked: 1, linked: 1, created: 0, names: ['INV-852: Dr Mira Solway'] });
    const link = w.store.writes.filter((x) => x.table === 'xero_invoices');
    expect(link).toHaveLength(1);
    expect(link[0].method).toBe('PATCH');
    expect(link[0].query).toBe('?invoice_id=eq.inv-852&pipeline_person_id=is.null');
    expect(link[0].body).toEqual({ pipeline_person_id: MIRA });
    expect(w.store.db.xero_invoices[0].doctor_name).toBeNull();
    const ev = w.store.db.pipeline_events[0];
    expect(ev).toMatchObject({ person_id: MIRA, kind: 'note', created_by: 'live-refresh' });
    expect(ev.text).toBe('Linked INV-852 ($12,375) to this doctor, read from email: "' + SURE.quote + '"');
    expect(w.store.writes.some((x) => x.table === 'pipeline_people')).toBe(false);
    expect(w.state()['inv-852']).toMatchObject({ result: 'linked', name: 'Dr Mira Solway', confidence: 0.9, source: 'email', by: 'live-refresh', person_id: MIRA, n: 1, at: iso(NOW) });
    // The model saw the invoice, the board doctor at that practice, and the email.
    expect(w.prompts[0]).toContain('Billed to (the payer, NOT the doctor): Orrin Vasko');
    expect(w.prompts[0]).toContain('- Dr Mira Solway | signed | practice: Vasko Family Practice');
    expect(w.prompts[0]).toContain('Dr Mira Solway has accepted your contract');
    expect(w.prompts[0]).toContain('first 50% of a placement fee');
    // Nothing more to do next time.
    expect((await w.run()).candidates).toBe(0);
  });

  it('adds the doctor to the board when nobody there has that name, then links the invoice to them', async () => {
    const w = world({ rows: [] });
    const out = await w.run();
    expect(out).toMatchObject({ linked: 0, created: 1 });
    const made = w.store.db.pipeline_people[0];
    expect(made).toMatchObject({ name: 'Dr Mira Solway', practice_name: 'Vasko Family Practice', stage: 'signed', source: 'manual', next_step: 'Confirm this is the right doctor' });
    expect(made.source_ref).toBeUndefined();
    expect(made.metadata.invoice_doctor).toMatchObject({ invoice_id: 'inv-852', invoice_number: 'INV-852', quote: SURE.quote, source: 'email', confidence: 0.9, set_by: 'live-refresh', set_at: iso(NOW), created: true, confirmed_at: null });
    expect(w.store.db.xero_invoices[0].pipeline_person_id).toBe(made.id);
    expect(w.store.db.pipeline_events[0]).toMatchObject({ person_id: made.id, created_by: 'live-refresh' });
    expect(w.state()['inv-852']).toMatchObject({ result: 'created', person_id: made.id });

    // On the board: a signed card, amber until the owner confirms, and the money has a doctor and a date.
    const board = w.load().board;
    const card = board.people.find((p) => p.name === 'Dr Mira Solway');
    expect(card).toMatchObject({ stage: 'signed', flag: 'amber', wait: 'Named from INV-852 emails, confirm it is right', next: 'Confirm this is the right doctor', practice: 'Vasko Family Practice' });
    expect(card.reasons).toContain('invoice_named');
    expect(card.named_from).toMatchObject({ invoice_id: 'inv-852', invoice_number: 'INV-852', source: 'email' });
    const second = secondOf(board);
    expect(second).toMatchObject({ doctor: 'Dr Mira Solway', person_id: made.id, invoice_id: 'inv-852', named: { by: 'live-refresh', source: 'email' } });
    expect(second.date).toMatch(/^2027-/);
    expect(second.basis).not.toContain('no doctor named');
  });

  it('a doctor who has started goes on as started, and one with no practice in the evidence takes the payer', async () => {
    const w = world({ rows: [], reply: Object.assign({}, SURE, { started: true, practice: null }) });
    await w.run();
    expect(w.store.db.pipeline_people[0]).toMatchObject({ stage: 'started', practice_name: 'Orrin Vasko' });
  });

  it('does nothing when two doctors on the board share the name', async () => {
    const w = world({ rows: [row(), row({ id: TOMAS, name: 'Dr Mira Jane Solway', practice_name: 'Other Bay Clinic' })] });
    const out = await w.run();
    expect(out).toMatchObject({ linked: 0, created: 0, ambiguous: 1 });
    expect(w.store.writes.filter((x) => x.table !== 'pipeline_sync_state')).toEqual([]);
    expect(w.state()['inv-852']).toMatchObject({ result: 'ambiguous', name: 'Dr Mira Solway' });
  });

  it('below 0.75 it only records its best guess, and the board says "might be"', async () => {
    const w = world({ reply: Object.assign({}, SURE, { confidence: 0.6 }) });
    const out = await w.run();
    expect(out).toMatchObject({ linked: 0, created: 0, unsure: 1 });
    expect(w.store.writes.filter((x) => x.table !== 'pipeline_sync_state')).toEqual([]);
    expect(w.state()['inv-852']).toMatchObject({ result: 'unsure', name: 'Dr Mira Solway', confidence: 0.6, why: SURE.why });
    const second = secondOf(w.load().board);
    expect(second.doctor).toBe('');
    expect(second.basis).toBe('Second 50% after INV-852: no doctor named on the invoice (might be Dr Mira Solway, check)');
    expect(second.named).toEqual({ by: 'live-refresh', quote: null, source: 'email', guess: 'Dr Mira Solway' });
  });

  it('asks about the same evidence three times at most, then waits for something new', async () => {
    const w = world({ reply: Object.assign({}, SURE, { confidence: 0.5 }) });
    await w.run(); await w.run(); await w.run();
    expect(w.prompts).toHaveLength(3);
    expect(w.state()['inv-852'].n).toBe(3);
    const fourth = await w.run();
    expect(w.prompts).toHaveLength(3);
    expect(fourth).toMatchObject({ asked: 0, candidates: 1 });
    expect(w.gmailCalls.get).toHaveLength(3); // no email body read either
    expect(w.state()['inv-852']).toMatchObject({ result: 'unsure', n: 3, checked_at: iso(NOW) });
    // A new doctor at that practice on the board is new evidence.
    w.store.db.pipeline_people.push(row({ id: TOMAS, name: 'Dr Tomas Venn' }));
    await w.run();
    expect(w.prompts).toHaveLength(4);
    expect(w.state()['inv-852'].n).toBe(1);
  });

  it('records "no evidence" without a model call when there is nothing to read', async () => {
    const w = world({ rows: [], emails: false });
    const out = await w.run();
    expect(out).toMatchObject({ asked: 0, no_evidence: 1 });
    expect(w.prompts).toHaveLength(0);
    expect(w.state()['inv-852']).toMatchObject({ result: 'no_evidence', name: null });
  });

  it('an unreadable reply changes nothing and counts as a try', async () => {
    const w = world({ reply: 'Sorry, I cannot tell.' });
    const out = await w.run();
    expect(out).toMatchObject({ linked: 0, created: 0, unsure: 1 });
    expect(w.store.writes.filter((x) => x.table !== 'pipeline_sync_state')).toEqual([]);
    expect(w.state()['inv-852']).toMatchObject({ result: 'unsure', name: null, n: 1 });
  });

  it('never names again a doctor the owner took off the invoice', async () => {
    const w = world({ state: { 'inv-852': { by: 'owner', result: 'cleared', at: iso(NOW - DAY), dismissed: { name: 'Dr Mira Solway', hash: null, at: iso(NOW - DAY) } } } });
    const out = await w.run();
    expect(out).toMatchObject({ asked: 1, linked: 0, created: 0 });
    expect(w.store.writes.filter((x) => x.table === 'xero_invoices' || x.table === 'pipeline_people')).toEqual([]);
    expect(w.state()['inv-852']).toMatchObject({ result: 'dismissed', dismissed: { name: 'Dr Mira Solway' } });
  });

  it('the owner naming the invoice while the model is thinking wins', async () => {
    let w;
    w = world({ reply: () => { w.store.db.pipeline_sync_state.push({ source: 'invoice_doctors', detail: { 'inv-852': { by: 'owner', result: 'linked', name: 'Dr Tomas Venn', person_id: TOMAS, at: iso(NOW) } } }); return SURE; } });
    const out = await w.run();
    expect(out.linked).toBe(0);
    expect(w.store.writes.filter((x) => x.table === 'xero_invoices')).toEqual([]);
    expect(w.state()['inv-852']).toMatchObject({ by: 'owner', name: 'Dr Tomas Venn' });
  });

  it('never overwrites a link that appeared in the meantime, and takes back the doctor it had just added', async () => {
    let w;
    w = world({ rows: [], reply: () => { w.store.db.xero_invoices[0].pipeline_person_id = TOMAS; return SURE; } });
    const out = await w.run();
    expect(out).toMatchObject({ linked: 0, created: 0 });
    expect(w.store.db.xero_invoices[0].pipeline_person_id).toBe(TOMAS);
    expect(w.store.db.pipeline_people[0].archived_at).toBe(iso(NOW));
    expect(w.store.db.pipeline_events).toEqual([]);
  });

  it('leaves a doctor who was closed or parked for the owner', async () => {
    const w = world({ rows: [row({ stage: 'closed' })] });
    const out = await w.run();
    expect(out).toMatchObject({ linked: 0, created: 0 });
    expect(w.store.writes.filter((x) => x.table === 'xero_invoices' || x.table === 'pipeline_people')).toEqual([]);
    expect(w.state()['inv-852'].result).toBe('off_board');
  });

  it('dry run gathers, asks and says what it would do, and writes nothing at all', async () => {
    const w = world({ rows: [] });
    const out = await w.run({ dryRun: true, includePrompts: true });
    expect(out).toMatchObject({ dry_run: true, candidates: 1, asked: 1, created: 1 });
    expect(out.actions[0]).toMatchObject({ invoice_number: 'INV-852', result: 'created', name: 'Dr Mira Solway', confidence: 0.9, would: 'add Dr Mira Solway to the board at "signed" and link', evidence: { emails: 1, board: 0 } });
    expect(out.actions[0].gmail_query).toBe(resolver.buildInvoiceGmailQuery(inv()));
    expect(out.actions[0].prompt).toContain('THE INVOICE');
    expect(w.store.writes).toEqual([]);
    const linked = await world().run({ dryRun: true });
    expect(linked.actions[0].would).toBe('link to Dr Mira Solway (already on the board)');
    expect(linked.actions[0].prompt).toBeUndefined();
  });

  it('reads stored chats and summaries that mention the payer or the invoice number', async () => {
    const chat = row({ id: TOMAS, name: 'Orrin Vasko', source: 'whatsapp_personal', stage: 'warm', practice_name: null,
      metadata: { wa_recent: [{ t: '2026-06-09T02:00:00Z', from: 'them', text: 'Mira has signed, send me the invoice' }, { t: '2026-06-09T02:05:00Z', from: 'me', text: 'Will do today' }] } });
    const w = world({ rows: [row(), chat], emails: false,
      dtInbound: [{ id: 'd9', from_phone: '+61400000001', contact_name: 'Front desk', message_body: 'Paid inv-852 this morning for Dr Solway', direction: 'inbound', created_at: '2026-06-18T01:00:00Z' }],
      calls: [{ id: 'c7', meeting_kind: 'practice', practice_name: 'Vasko Family Practice', completed_at: '2026-06-01T01:00:00Z', summary_saved_at: '2026-06-01T02:00:00Z', meeting_summary: 'x', meeting_summary_raw: { summary_overview: 'Orrin Vasko agreed to offer Dr Mira Solway the role.' } }],
      reply: Object.assign({}, SURE, { quote: 'Mira has signed, send me the invoice', source: 'whatsapp' }) });
    const out = await w.run();
    expect(w.prompts[0]).toContain('Personal WhatsApp | Orrin Vasko (the payer)\nMira has signed, send me the invoice');
    expect(w.prompts[0]).toContain('Business WhatsApp | Front desk\nPaid inv-852 this morning for Dr Solway');
    expect(w.prompts[0]).toContain('Orrin Vasko agreed to offer Dr Mira Solway the role.');
    expect(out.linked).toBe(1);
    expect(w.store.db.pipeline_events[0].text).toContain('read from WhatsApp: "Mira has signed, send me the invoice"');
  });

  it('shows the model signed contracts the email scan found for a practice like the payer', () => {
    const finds = resolver.findCandidates([
      { gmail_message_id: 'm1', doctor_name: 'Dr Mira Solway', practice_name: 'Vasko Family Practice', signed_date: '2026-06-08', status: 'confirmed', ai_summary: 'Signed contract attached' },
      { gmail_message_id: 'm2', doctor_name: 'Dr Tomas Venn', practice_name: 'Other Bay Clinic', status: 'proposed' },
      { gmail_message_id: 'm3', doctor_name: 'Dr Pavel Nori', practice_name: 'Vasko Family Practice', status: 'dismissed' }
    ], inv());
    expect(finds.map((f) => f.gmail_message_id)).toEqual(['m1']);
    const text = resolver.buildPrompt(inv(), { people: [], finds, items: [] }, { nowMs: NOW, tz: 'Australia/Sydney' });
    expect(text).toContain('- Dr Mira Solway with Vasko Family Practice, signed 2026-06-08 (confirmed by Khaleed): Signed contract attached');
  });
});

// ── the guard ───────────────────────────────────────────────────────────────
describe('what the 12-hourly reader may write on xero_invoices', () => {
  const ok = async () => ({ ok: true, data: [] });
  it('only pipeline_person_id, by PATCH, on one invoice', () => {
    expect(() => lr._guardedWrite(ok, 'xero_invoices', 'invoice_id=eq.inv-852&pipeline_person_id=is.null', { method: 'PATCH', body: { pipeline_person_id: MIRA } })).not.toThrow();
    for (const body of [{ doctor_name: 'Dr Mira Solway' }, { pipeline_person_id: MIRA, doctor_name: 'Dr Mira Solway' }, { user_id: 'u1' }, { owner_status: 'not_owed' }, { amount_due: 0 }, { status: 'PAID' }, {}, [{ pipeline_person_id: MIRA }]]) {
      expect(() => lr._guardedWrite(ok, 'xero_invoices', 'invoice_id=eq.inv-852', { method: 'PATCH', body }), JSON.stringify(body)).toThrow(/may only set pipeline_person_id/);
    }
    expect(() => lr._guardedWrite(ok, 'xero_invoices', '', { method: 'POST', body: [{ pipeline_person_id: MIRA }] })).toThrow();
    expect(() => lr._guardedWrite(ok, 'xero_invoices', 'invoice_id=eq.inv-852', { method: 'DELETE' })).toThrow();
    expect(() => lr._guardedWrite(ok, 'xero_invoices', 'status=eq.PAID', { method: 'PATCH', body: { pipeline_person_id: MIRA } })).toThrow();
    expect(lr.WRITABLE_COLUMNS).toEqual({ xero_invoices: ['pipeline_person_id'] });
    expect(lr.WRITABLE_TABLES).toEqual(['pipeline_people', 'pipeline_events', 'pipeline_sync_state']);
    expect(() => lr._guardedWrite(ok, 'xero_connection', '', { method: 'PATCH', body: {} })).toThrow(/may not write to xero_connection/);
  });
});

// ── inside the 12-hourly refresh ────────────────────────────────────────────
describe('as a step of the live refresh', () => {
  function refreshDeps(w, extra) {
    return Object.assign({
      sb: w.store.sb, loadBoard: async () => w.load(), gmail: null, extractEmailMeta: () => ({}), doubletick: null,
      read: async () => JSON.stringify({ status_note: null, waiting_on_owner: false, wait_note: null, next_step: null, expected_start: null, why: 'x', confidence: 0.9 }),
      readInvoiceDoctor: async () => JSON.stringify(Object.assign({}, SURE, { quote: 'Dr Mira Solway | signed | practice: Vasko Family Practice', source: 'board' })),
      nowMs: NOW, tz: 'Australia/Sydney', force: true
    }, extra || {});
  }
  it('names the invoice after the doctors are checked and counts it in the run', async () => {
    const w = world();
    const out = await lr.runPipelineLiveRefresh(refreshDeps(w));
    expect(out.ok).toBe(true);
    expect(out.detail.invoices_named).toBe(1);
    expect(out.detail.invoices).toMatchObject({ candidates: 1, asked: 1, linked: 1, created: 0, names: ['INV-852: Dr Mira Solway'] });
    expect(w.store.db.xero_invoices[0].pipeline_person_id).toBe(MIRA);
    const sync = w.store.db.pipeline_sync_state.find((s) => s.source === 'live_refresh');
    expect(sync.detail.invoices_named).toBe(1);
    expect(sync.last_error).toBeNull();
  });
  it('its failure never fails the refresh', async () => {
    const w = world();
    const sb = async (table, query, opts) => { if (table === 'pipeline_sync_state' && /invoice_doctors/.test(String(query)) && !(opts && opts.method)) throw new Error('state table down'); return w.store.sb(table, query, opts); };
    const out = await lr.runPipelineLiveRefresh(refreshDeps(w, { sb }));
    expect(out.ok).toBe(true);
    expect(out.detail.invoices_named).toBe(0);
    expect(out.detail.invoices).toEqual({ error: 'state table down' });
    expect(w.store.db.pipeline_sync_state.find((s) => s.source === 'live_refresh').last_ok_at).toBe(iso(NOW));
    // One invoice failing does not stop the others either.
    const w2 = world({ invoices: [inv(), inv({ invoice_id: 'inv-853', invoice_number: 'INV-853', invoice_date: '2026-07-01' })] });
    let n = 0;
    const out2 = await lr.runPipelineLiveRefresh(refreshDeps(w2, { readInvoiceDoctor: async () => { n++; if (n === 1) throw new Error('AI service error: overloaded'); return JSON.stringify(Object.assign({}, SURE, { quote: 'Dr Mira Solway | signed | practice: Vasko Family Practice', source: 'board' })); } }));
    expect(out2.ok).toBe(true);
    expect(out2.detail.invoices).toMatchObject({ candidates: 2, linked: 1 });
  });
  it('is skipped without its reader, and the server wires one in with its own instructions', async () => {
    const w = world();
    const out = await lr.runPipelineLiveRefresh(refreshDeps(w, { readInvoiceDoctor: null }));
    expect(out.detail.invoices_named).toBe(0);
    expect(out.detail.invoices).toBeUndefined();
    expect(w.store.db.xero_invoices[0].pipeline_person_id).toBeNull();
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    expect(server).toContain("system: require('./lib/invoice-doctor-resolver.js').SYSTEM_PROMPT");
    expect(server).toContain('return { board: plBoard, rows: plPeople, events: plEvents, invoices: plInvoices };');
    let sent = null;
    const reader = lr.createAnthropicReader({ apiKey: 'k', model: 'm', system: resolver.SYSTEM_PROMPT, fetch: async (u, o) => { sent = JSON.parse(o.body); return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: '{}' }] }) }; } });
    await reader('hello');
    expect(sent.system).toBe(resolver.SYSTEM_PROMPT);
  });
});

// ── the board and the forecast ──────────────────────────────────────────────
describe('the board and the forecast read the link', () => {
  it('a linked invoice shows the doctor, and their start date drives the second 50%', () => {
    const rows = [row({ metadata: { expected_start: '2027-03-01', expected_start_basis: 'agreed' } })];
    const unpaid = inv({ invoice_id: 'inv-910', invoice_number: 'INV-910', status: 'AUTHORISED', line_text: 'Recruitment fee', total: 5500, amount_due: 5500, amount_paid: 0, due_date: '2027-01-15', pipeline_person_id: MIRA });
    const state = {
      'inv-852': { by: 'live-refresh', result: 'linked', name: 'Dr Mira Solway', quote: 'Dr Mira Solway has accepted your contract', source: 'email', person_id: MIRA },
      'inv-910': { by: 'owner', result: 'linked', name: 'Dr Mira Solway', person_id: MIRA }
    };
    const board = buildBoard(rows, [inv({ pipeline_person_id: MIRA }), unpaid], state);
    const second = secondOf(board);
    expect(second).toMatchObject({ doctor: 'Dr Mira Solway', person_id: MIRA, date: '2027-03-08', confidence: 'agreed', invoice_id: 'inv-852', bucket: '2027-03' });
    expect(second.basis).toBe('Second 50% after INV-852: start 1 Mar 2027 + 7 days to pay (you set it (agreed with the practice))');
    expect(second.named).toEqual({ by: 'live-refresh', quote: 'Dr Mira Solway has accepted your contract', source: 'email', guess: null });
    const r = board.invoices.find((i) => i.id === 'inv-910');
    expect(r).toMatchObject({ doctor: 'Dr Mira Solway', person_id: MIRA, state: 'coming', named: { by: 'owner', guess: null } });
    expect(board.people[0].money).toContain('INV-910');
  });
  it('an invoice nobody is named on says so, with the reader\'s guess when it has one', () => {
    const unpaid = inv({ invoice_id: 'inv-910', invoice_number: 'INV-910', status: 'AUTHORISED', line_text: 'Recruitment fee', total: 5500, amount_due: 5500, amount_paid: 0, due_date: '2027-01-15' });
    const plain = buildBoard([row()], [unpaid]);
    expect(plain.invoices[0]).toMatchObject({ state: 'check', note: 'Xero shows it owing; no doctor named on the invoice.' });
    expect(plain.invoices[0].named).toBeUndefined();
    const guessed = buildBoard([row()], [unpaid, inv()], { 'inv-910': { by: 'live-refresh', result: 'unsure', name: 'Dr Mira Solway', source: 'board' }, 'inv-852': { by: 'live-refresh', result: 'ambiguous', name: 'Dr Mira Solway' } });
    expect(guessed.invoices[0].note).toBe('Xero shows it owing; no doctor named on the invoice (might be Dr Mira Solway, check).');
    expect(guessed.invoices[0].named).toEqual({ by: 'live-refresh', quote: null, source: 'board', guess: 'Dr Mira Solway' });
    const second = secondOf(guessed);
    expect(second.basis).toBe('Second 50% after INV-852: no doctor named on the invoice');
    expect(second.named).toBeUndefined();
  });
  it('naming a payment plan once, on its first invoice, covers every instalment', () => {
    const root = inv({ invoice_id: 'inv-900', invoice_number: 'INV-900', status: 'PAID', line_text: 'PAYMENT PLAN. Total fee: $25,000 excl GST. Duration: 6 months', total: 4583.33, amount_paid: 4583.33, invoice_date: '2026-10-01', due_date: '2026-10-08' });
    const next = inv({ invoice_id: 'inv-901', invoice_number: 'INV-901', status: 'AUTHORISED', reference: 'INV-900', line_text: 'PAYMENT PLAN instalment 2', total: 4583.33, amount_due: 4583.33, amount_paid: 0, invoice_date: '2026-11-01', due_date: '2026-12-20' });
    const before = buildBoard([row()], [root, next]);
    expect(resolver.selectCandidates({ board: before, invoices: [root, next], state: {}, nowMs: NOW }).map((c) => c.invoice.invoice_id)).toEqual(['inv-900']);
    const after = buildBoard([row()], [Object.assign({}, root, { pipeline_person_id: MIRA }), next]);
    expect(after.invoices.filter((i) => i.plan === 'INV-900').every((i) => i.person_id === MIRA)).toBe(true);
    expect(resolver.selectCandidates({ board: after, invoices: [root, next], state: {}, nowMs: NOW })).toEqual([]);
  });
  it('a doctor the owner has confirmed is no longer amber', () => {
    const made = row({ metadata: { invoice_doctor: { invoice_id: 'inv-852', invoice_number: 'INV-852', source: 'whatsapp', set_by: 'live-refresh', created: true, confirmed_at: null } } });
    const waiting = buildBoard([made], [inv({ pipeline_person_id: MIRA })]).people[0];
    expect(waiting).toMatchObject({ flag: 'amber', wait: 'Named from INV-852 WhatsApp messages, confirm it is right' });
    const done = row({ metadata: { invoice_doctor: Object.assign({}, made.metadata.invoice_doctor, { confirmed_at: iso(NOW) }) } });
    const card = buildBoard([done], [inv({ pipeline_person_id: MIRA })]).people[0];
    expect(card.reasons).not.toContain('invoice_named');
    expect(card.named_from).toBeNull();
  });
});

// ── the owner's own choice: validation ──────────────────────────────────────
describe('validateOwnerInput', () => {
  it('accepts a board doctor, a typed name, or clear', () => {
    expect(resolver.validateOwnerInput({ person_id: MIRA })).toEqual({ ok: true, value: { mode: 'link', person_id: MIRA } });
    expect(resolver.validateOwnerInput({ person_id: 'app-' + MIRA }).value.mode).toBe('link');
    expect(resolver.validateOwnerInput({ name: '  dr.  Mira   Solway ', practice: ' Vasko Family Practice ' })).toEqual({ ok: true, value: { mode: 'create', name: 'Dr Mira Solway', practice: 'Vasko Family Practice' } });
    expect(resolver.validateOwnerInput({ name: 'Mira Solway' }).value).toEqual({ mode: 'create', name: 'Dr Mira Solway', practice: null });
    expect(resolver.validateOwnerInput({ clear: true })).toEqual({ ok: true, value: { mode: 'clear' } });
  });
  it('refuses anything else with a plain message', () => {
    expect(resolver.validateOwnerInput({})).toEqual({ ok: false, message: 'Pick the doctor, or type their name.' });
    expect(resolver.validateOwnerInput(null).ok).toBe(false);
    expect(resolver.validateOwnerInput({ person_id: MIRA, name: 'Mira Solway' }).message).toBe('Pick a doctor from the list or type a name, not both.');
    expect(resolver.validateOwnerInput({ person_id: 'row-1' }).message).toBe('That is not a doctor on the board.');
    expect(resolver.validateOwnerInput({ person_id: 'find-abc' }).message).toBe('Confirm or dismiss that email find first.');
    expect(resolver.validateOwnerInput({ name: '12345' }).ok).toBe(false);
    expect(resolver.validateOwnerInput({ name: 'x'.repeat(121) }).ok).toBe(false);
    expect(resolver.validateOwnerInput({ name: 'Mira Solway', practice: 'p'.repeat(201) }).ok).toBe(false);
  });
});

// ── the route: real server + PostgREST stand-in ─────────────────────────────
const RUN_ID = crypto.randomBytes(4).toString('hex');
const DB_FILE = `/tmp/gplink-invoice-doctor-${RUN_ID}.json`;
const SUPER_HOST = 'ats-test.local';
let server, port, sbServer, sbPort, realFetch, routeStore;
function b64url(s) { return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
function superCookie() {
  const payload = b64url(JSON.stringify({ userProfile: { email: 'super@gplink-test.local', adminRole: 'super_admin' }, expiresAt: Date.now() + 3600000 }));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return 'gp_admin_session=' + encodeURIComponent(payload + '.' + sig);
}
function httpReq(method, p, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: SUPER_HOST };
    if (cookie) headers.Cookie = cookie;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const c = []; res.on('data', (x) => c.push(x));
      res.on('end', () => { const raw = Buffer.concat(c).toString('utf8'); let parsed = null; try { parsed = JSON.parse(raw); } catch { /* raw */ } resolve({ status: res.statusCode, body: parsed, raw }); });
    });
    r.on('error', reject); r.end(payload);
  });
}
const URL_852 = '/api/ceo/xero/invoice/inv-852/doctor';

describe('POST /api/ceo/xero/invoice/:id/doctor (real server)', () => {
  beforeAll(async () => {
    routeStore = makeStore({});
    await new Promise((resolve) => {
      sbServer = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://sb.local');
        const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const m = u.pathname.match(/^\/rest\/v1\/([^/]+)$/);
          if (!m) { send(200, {}); return; }
          let body = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { body = null; }
          const out = routeStore.handle(req.method, decodeURIComponent(m[1]), u.search, body, req.headers.prefer);
          send(out.status, out.data);
        });
      });
      sbServer.listen(0, '127.0.0.1', () => { sbPort = sbServer.address().port; resolve(); });
    });
    process.env.AGENT_SKIP_DOTENV = 'true';
    process.env.NODE_ENV = 'test';
    process.env.AUTH_DISABLED = 'false';
    process.env.AUTH_SECRET = 'invoice-doctor-test-' + RUN_ID;
    process.env.REQUIRE_SUPABASE_DB = 'false';
    process.env.SUPABASE_URL = `http://127.0.0.1:${sbPort}`;
    process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon-key';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    process.env.ENFORCE_SAME_ORIGIN = 'false';
    process.env.DB_FILE_PATH = DB_FILE;
    process.env.SUPER_ADMIN_ALLOWED_HOSTS = SUPER_HOST;
    process.env.SUPER_ADMIN_EMAILS = 'super@gplink-test.local';
    process.env.ADMIN_EMAILS = '';
    realFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      const u = String(url && url.url ? url.url : url);
      if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
      if (u.includes('anthropic.com')) throw new Error('test must not call Anthropic');
      return Promise.resolve(new Response('{}', { status: 200 }));
    };
    const mod = await import('../server.js');
    server = mod.createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', () => { port = server.address().port; r(); }));
  });
  afterAll(async () => {
    if (realFetch) globalThis.fetch = realFetch;
    if (server) await new Promise((r) => server.close(r));
    if (sbServer) await new Promise((r) => sbServer.close(r));
    try { fs.unlinkSync(DB_FILE); } catch { /* ignore */ }
  });
  beforeEach(() => {
    for (const k of Object.keys(routeStore.db)) delete routeStore.db[k];
    Object.assign(routeStore.db, JSON.parse(JSON.stringify({
      xero_invoices: [inv()], pipeline_people: [row(), row({ id: TOMAS, name: 'Dr Tomas Venn', practice_name: 'Other Bay Clinic' })], pipeline_events: [], pipeline_sync_state: []
    })));
    routeStore.writes.length = 0;
  });
  const stateOf = () => (routeStore.db.pipeline_sync_state.find((s) => s.source === 'invoice_doctors') || { detail: {} }).detail;

  it('is CEO-only', async () => {
    const res = await httpReq('POST', URL_852, { body: { person_id: MIRA } });
    expect([401, 403]).toContain(res.status);
    expect(routeStore.writes).toEqual([]);
    expect((await httpReq('GET', URL_852, { cookie: superCookie() })).status).not.toBe(200);
  });

  it('checks what was sent before touching anything', async () => {
    const c = superCookie();
    expect((await httpReq('POST', URL_852, { cookie: c, body: {} })).status).toBe(400);
    expect((await httpReq('POST', URL_852, { cookie: c, body: { person_id: 'nope' } })).body.message).toBe('That is not a doctor on the board.');
    expect((await httpReq('POST', URL_852, { cookie: c, body: { person_id: MIRA, name: 'Mira Solway' } })).status).toBe(400);
    expect((await httpReq('POST', '/api/ceo/xero/invoice/' + encodeURIComponent('bad id!') + '/doctor', { cookie: c, body: { person_id: MIRA } })).status).toBe(400);
    expect((await httpReq('POST', '/api/ceo/xero/invoice/inv-000/doctor', { cookie: c, body: { person_id: MIRA } })).status).toBe(404);
    expect((await httpReq('POST', URL_852, { cookie: c, body: { person_id: '99999999-9999-4999-8999-999999999999' } })).status).toBe(404);
    expect(routeStore.writes).toEqual([]);
  });

  it('links the invoice to a doctor on the board and records it as the owner\'s choice', async () => {
    const res = await httpReq('POST', URL_852, { cookie: superCookie(), body: { person_id: MIRA } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, invoice_id: 'inv-852', person_id: MIRA, created: false, message: 'INV-852 is now for Dr Mira Solway.' });
    expect(routeStore.db.xero_invoices[0].pipeline_person_id).toBe(MIRA);
    expect(routeStore.db.xero_invoices[0].doctor_name).toBeNull();
    expect(routeStore.writes.filter((w) => w.table === 'xero_invoices').map((w) => w.body)).toEqual([{ pipeline_person_id: MIRA }]);
    expect(stateOf()['inv-852']).toMatchObject({ by: 'owner', result: 'linked', name: 'Dr Mira Solway', person_id: MIRA });
    expect(routeStore.db.pipeline_events[0]).toMatchObject({ person_id: MIRA, kind: 'note', text: 'Linked INV-852 ($12,375) to this doctor, set by you', created_by: 'super@gplink-test.local' });
    // The 12-hourly reader leaves it alone from now on.
    const board = buildBoard(routeStore.db.pipeline_people, routeStore.db.xero_invoices, stateOf());
    expect(resolver.selectCandidates({ board, invoices: routeStore.db.xero_invoices, state: stateOf(), nowMs: NOW })).toEqual([]);
    expect(secondOf(board).named).toMatchObject({ by: 'owner' });
  });

  it('Confirm on a doctor the reader added keeps the words it found and clears the amber flag', async () => {
    routeStore.db.pipeline_people[0].metadata = { invoice_doctor: { invoice_id: 'inv-852', invoice_number: 'INV-852', source: 'email', set_by: 'live-refresh', created: true, confirmed_at: null }, live: { hash: 'h' } };
    routeStore.db.xero_invoices[0].pipeline_person_id = MIRA;
    routeStore.db.pipeline_sync_state.push({ source: 'invoice_doctors', detail: { 'inv-852': { by: 'live-refresh', result: 'created', name: 'Dr Mira Solway', person_id: MIRA, quote: 'Dr Mira Solway has accepted', source: 'email', hash: 'abc', n: 1 } } });
    const res = await httpReq('POST', URL_852, { cookie: superCookie(), body: { person_id: MIRA } });
    expect(res.status).toBe(200);
    const meta = routeStore.db.pipeline_people[0].metadata;
    expect(meta.invoice_doctor.confirmed_at).toBeTruthy();
    expect(meta.invoice_doctor.confirmed_by).toBe('super@gplink-test.local');
    expect(meta.live).toEqual({ hash: 'h' });
    expect(stateOf()['inv-852']).toMatchObject({ by: 'owner', result: 'linked', quote: 'Dr Mira Solway has accepted', source: 'email', hash: 'abc' });
    expect(buildBoard(routeStore.db.pipeline_people, routeStore.db.xero_invoices, stateOf()).people.find((p) => p.id === MIRA).named_from).toBeNull();
  });

  it('adds a doctor who is not on the board, as signed, and links the invoice', async () => {
    const res = await httpReq('POST', URL_852, { cookie: superCookie(), body: { name: 'Pavel Nori', practice: 'Vasko Family Practice' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, created: true, message: 'INV-852 is now for Dr Pavel Nori. Added to the board as signed.' });
    const made = routeStore.db.pipeline_people.find((r) => r.name === 'Dr Pavel Nori');
    expect(made).toMatchObject({ stage: 'signed', source: 'manual', practice_name: 'Vasko Family Practice' });
    expect(made.metadata.invoice_doctor).toMatchObject({ invoice_id: 'inv-852', set_by: 'owner', created: true });
    expect(made.metadata.invoice_doctor.confirmed_at).toBeTruthy();
    expect(routeStore.db.xero_invoices[0].pipeline_person_id).toBe(made.id);
    expect(stateOf()['inv-852']).toMatchObject({ by: 'owner', result: 'linked', name: 'Dr Pavel Nori', person_id: made.id });
    // Owner-added: no amber "confirm" flag.
    expect(buildBoard(routeStore.db.pipeline_people, routeStore.db.xero_invoices, stateOf()).people.find((p) => p.id === made.id).named_from).toBeNull();
  });

  it('a typed name that is already on the board links to that doctor instead of adding a second one', async () => {
    const res = await httpReq('POST', URL_852, { cookie: superCookie(), body: { name: 'dr tomas venn' } });
    expect(res.body).toMatchObject({ ok: true, created: false, person_id: TOMAS });
    expect(routeStore.db.pipeline_people).toHaveLength(2);
  });

  it('clear takes the doctor off, remembers who, and removes a doctor the reader added for this invoice alone', async () => {
    routeStore.db.pipeline_people[0].metadata = { invoice_doctor: { invoice_id: 'inv-852', invoice_number: 'INV-852', source: 'email', set_by: 'live-refresh', created: true, confirmed_at: null } };
    routeStore.db.xero_invoices[0].pipeline_person_id = MIRA;
    routeStore.db.pipeline_sync_state.push({ source: 'invoice_doctors', detail: { 'inv-852': { by: 'live-refresh', result: 'created', name: 'Dr Mira Solway', person_id: MIRA, hash: 'abc', n: 1 } } });
    const res = await httpReq('POST', URL_852, { cookie: superCookie(), body: { clear: true } });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('INV-852: doctor removed. The message check will not name Dr Mira Solway on it again.');
    expect(routeStore.db.xero_invoices[0].pipeline_person_id).toBeNull();
    expect(routeStore.db.pipeline_people[0].archived_at).toBeTruthy();
    expect(stateOf()['inv-852']).toMatchObject({ by: 'owner', result: 'cleared', hash: 'abc', dismissed: { name: 'Dr Mira Solway', hash: 'abc' } });
    expect(routeStore.db.pipeline_events[0]).toMatchObject({ person_id: MIRA, kind: 'dismiss' });
    // A doctor who was on the board anyway only loses the link.
    routeStore.db.xero_invoices[0].pipeline_person_id = TOMAS;
    await httpReq('POST', URL_852, { cookie: superCookie(), body: { clear: true } });
    expect(routeStore.db.pipeline_people[1].archived_at).toBeUndefined();
    expect(stateOf()['inv-852'].dismissed.name).toBe('Dr Tomas Venn');
  });

  it('Change to a different doctor moves the link and takes the reader\'s unconfirmed doctor off the board', async () => {
    routeStore.db.pipeline_people[0].metadata = { invoice_doctor: { invoice_id: 'inv-852', invoice_number: 'INV-852', source: 'email', set_by: 'live-refresh', created: true, confirmed_at: null } };
    routeStore.db.xero_invoices[0].pipeline_person_id = MIRA;
    const res = await httpReq('POST', URL_852, { cookie: superCookie(), body: { person_id: TOMAS } });
    expect(res.body).toMatchObject({ ok: true, person_id: TOMAS, message: 'INV-852 is now for Dr Tomas Venn.' });
    expect(routeStore.db.xero_invoices[0].pipeline_person_id).toBe(TOMAS);
    expect(routeStore.db.pipeline_people[0].archived_at).toBeTruthy();
    expect(routeStore.db.pipeline_people[1].archived_at).toBeUndefined();
    expect(stateOf()['inv-852']).toMatchObject({ by: 'owner', result: 'linked', name: 'Dr Tomas Venn', quote: null });
  });

  it('sits with the other board routes behind the same guard', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const start = src.indexOf("if ((pathname === '/api/ceo/pipeline' && req.method === 'GET') ||");
    const guard = src.slice(start, src.indexOf('var plCtx = requireCeoSession(req, res);', start));
    expect(start).toBeGreaterThan(0);
    expect(guard).toContain('/^\\/api\\/ceo\\/xero\\/invoice\\/[^/]+\\/doctor$/.test(pathname)');
    expect(guard.length).toBeLessThan(1500);
    expect(src).toContain("require('./lib/invoice-doctor-resolver.js').handleOwnerInvoiceDoctor(");
  });
});

// Owner, 9 Dec 2026: the emails about a payer often only ever write "Dr Surname".
describe('a doctor the emails only call "Dr Surname"', () => {
  const ev = 'Email | Orrin Vasko | Subject: Contract\nPlease see the attached Signed Contract for Dr Halvorsen. Regards, Orrin';
  const res = { doctor_name: 'Dr Halvorsen', confidence: 0.8, quote: 'Please see the attached Signed Contract for Dr Halvorsen.', source: 'email', practice: null, started: false, why: 'x' };
  it('is accepted as written, when distinctive and written with Dr', () => {
    expect(resolver.checkAgainstEvidence(res, { evidence: ev, contact: 'Orrin Vasko' }).confidence).toBe(0.8);
    expect(resolver.checkAgainstEvidence(Object.assign({}, res, { doctor_name: 'Halvorsen' }), { evidence: ev.replace(/Dr Halvorsen/g, 'Halvorsen'), contact: 'Orrin Vasko' })).toMatchObject({ confidence: 0, unchecked: 'only one name given' });
    expect(resolver.checkAgainstEvidence(Object.assign({}, res, { doctor_name: 'Dr Lund', quote: 'Signed Contract for Dr Lund attached today' }), { evidence: 'Signed Contract for Dr Lund attached today', contact: 'Orrin Vasko' })).toMatchObject({ confidence: 0 });
  });
  it('a first name the evidence never shows is refused', () => {
    expect(resolver.checkAgainstEvidence(Object.assign({}, res, { doctor_name: 'Dr Joey Halvorsen' }), { evidence: ev, contact: 'Orrin Vasko' })).toMatchObject({ confidence: 0, unchecked: 'the name is not in the evidence' });
  });
  it('adds them to the board, or links to the one board doctor with that surname', () => {
    const made = resolver.planAction(res, { invoice: inv(), people: [], rows: [], rec: null, nowMs: NOW });
    expect(made.result).toBe('created');
    expect(made.row.name).toBe('Dr Halvorsen');
    const linked = resolver.planAction(res, { invoice: inv(), people: [{ id: MIRA, row_id: MIRA, name: 'Dr Astrid Halvorsen' }], rows: [], rec: null, nowMs: NOW });
    expect(linked).toMatchObject({ result: 'linked' });
    const two = resolver.planAction(res, { invoice: inv(), people: [{ id: MIRA, row_id: MIRA, name: 'Dr Astrid Halvorsen' }, { id: TOMAS, row_id: TOMAS, name: 'Dr Nils Halvorsen' }], rows: [], rec: null, nowMs: NOW });
    expect(two.result).toBe('ambiguous');
  });
  it('the surname lookup is one narrow, dated, quoted search', () => {
    const q = resolver.buildNameGmailQuery('halvorsen', inv());
    expect(q).toContain('"halvorsen"');
    expect(q).toMatch(/^after:2025\/06\/10 before:2026\/12\/07 /);
    expect(resolver.buildNameGmailQuery('lund', inv())).toBe('');
    expect(resolver.buildNameGmailQuery('van halvorsen', inv())).toBe('');
  });
});
