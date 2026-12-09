// Finding a doctor's phone and email in what the app already holds
// (lib/contact-lookup.js). Owner 9 Dec 2026: a next-step button answered "No
// phone, chat or email on file" for a doctor whose WhatsApp chat was on the
// board. Every name, number and address here is invented.
import { describe, it, expect } from 'vitest';
import cl from '../lib/contact-lookup.js';

const NOW = Date.parse('2026-12-09T08:05:00.000Z');
const KANA = '11111111-1111-4111-8111-111111111111';
const person = (over) => Object.assign({ id: KANA, row_id: KANA, name: 'Dr Kana Bellweather', phone: '', email: '', user_id: null }, over || {});
const row = (over) => Object.assign({ id: KANA, name: 'Dr Kana Bellweather', phone: null, email: null, source: 'manual', source_ref: null, metadata: {} }, over || {});
const find = (over) => cl.findContact(Object.assign({ person: person(), rows: [row()], people: [person()], tz: 'Australia/Sydney' }, over || {}));

// A recording database stand-in.
function fakeSb(tables) {
  const writes = [];
  const sb = async (table, query, opts) => {
    const o = opts || {};
    if (o.method && o.method !== 'GET') { writes.push({ table, query, method: o.method, body: o.body }); return { ok: true, status: 200, data: [] }; }
    return { ok: true, status: 200, data: (tables && tables[table]) || [] };
  };
  return { sb, writes };
}
const gmailWith = (messages) => {
  const calls = { list: [], get: [] };
  return {
    calls,
    users: { messages: {
      list: async (p) => { calls.list.push(p); return { data: { messages: messages.map((m, i) => ({ id: 'g' + i })) } }; },
      get: async (p) => { calls.get.push(p); const m = messages[Number(String(p.id).slice(1))]; return { data: { id: p.id, internalDate: String(m.at), payload: { headers: [{ name: 'From', value: m.from }] } } }; }
    } }
  };
};

describe('the phone behind a personal WhatsApp chat', () => {
  it('reads a phone chat id and nothing else', () => {
    expect(cl.phoneFromChatId('447700900123@c.us')).toBe('+447700900123');
    expect(cl.phoneFromChatId('183920475529174@lid')).toBe('');
    expect(cl.phoneFromChatId('120363041234567890@g.us')).toBe('');
    expect(cl.phoneFromChatId('status@broadcast')).toBe('');
    expect(cl.phoneFromChatId('')).toBe('');
  });
});

describe('findContact, in order of trust', () => {
  it('uses the row\'s own fields first', () => {
    const f = find({ rows: [row({ phone: '+44 7700 900111', email: 'Kana@Example.org' })], profile: { email: 'other@example.org', phone: '+61400000000' } });
    expect(f.phone).toBe('+447700900111');
    expect(f.email).toBe('kana@example.org');
    expect(f.sources).toEqual({ phone: 'the board', email: 'the board' });
  });

  it('then the linked app profile', () => {
    const f = find({ person: person({ user_id: 'u1' }), profile: { user_id: 'u1', email: 'kana@example.org', phone_number: '+447700900222' } });
    expect(f.phone).toBe('+447700900222');
    expect(f.sources).toEqual({ phone: 'their app profile', email: 'their app profile' });
    // A profile that belongs to somebody else is ignored.
    expect(find({ person: person({ user_id: 'u1' }), profile: { user_id: 'u2', email: 'x@example.org' } }).email).toBe('');
  });

  it('then the personal WhatsApp chat id (the case the owner hit)', () => {
    const f = find({ rows: [row({ source: 'whatsapp_personal', source_ref: '447700900123@c.us' })] });
    expect(f.phone).toBe('+447700900123');
    expect(f.sources.phone).toBe('personal WhatsApp chat');
    expect(f.looked_in).toContain('your personal WhatsApp chat');
  });

  it('gives no phone for a linked-id chat (@lid)', () => {
    const f = find({ rows: [row({ source: 'whatsapp_personal', source_ref: '183920475529174@lid' })] });
    expect(f.phone).toBe('');
    expect(f.looked_in).toContain('your personal WhatsApp chat');
  });

  it('then a website enquiry under the same full name', () => {
    const f = find({ enquiries: [{ name: 'Kana Bellweather', email: 'kana.b@example.org', phone: '07700 900333' }, { name: 'Kana Other', email: 'nope@example.org', phone: '' }] });
    expect(f.email).toBe('kana.b@example.org');
    expect(f.phone).toBe('07700 900333');
    expect(f.sources.email).toBe('their website enquiry');
  });

  it('matches an enquiry by a phone already known, even under another spelling of the name', () => {
    const f = find({ rows: [row({ source: 'whatsapp_personal', source_ref: '447700900123@c.us' })], enquiries: [{ name: 'K Bellweather', email: 'kb@example.org', phone: '+44 7700 900123' }] });
    expect(f.email).toBe('kb@example.org');
  });

  it('takes nothing from enquiries that disagree', () => {
    const f = find({ enquiries: [{ name: 'Kana Bellweather', email: 'one@example.org' }, { name: 'Kana Bellweather', email: 'two@example.org' }] });
    expect(f.email).toBe('');
  });

  it('then the booking email of their own consultation, never an interview\'s invitee', () => {
    const calls = [
      { meeting_kind: 'interview', invitee_email: 'manager@practice.example', meeting_summary_raw: { meeting_topic: 'Interview Kana Bellweather' } },
      { meeting_kind: 'consultation', invitee_email: 'kana@example.org', meeting_summary_raw: { meeting_topic: 'GP Link consult: Kana Bellweather' } }
    ];
    const f = find({ calls });
    expect(f.email).toBe('kana@example.org');
    expect(f.sources.email).toBe('their call booking');
    expect(find({ calls: [calls[0]] }).email).toBe('');
  });

  it('then an inbound business WhatsApp under their name', () => {
    const f = find({ dtInbound: [{ from_phone: '447700900444', contact_name: 'Kana Bellweather' }, { from_phone: '447700900555', contact_name: 'Somebody Else' }] });
    expect(f.phone).toBe('+447700900444');
    expect(f.sources.phone).toBe('business WhatsApp');
  });

  it('last, the address of an email FROM them, dated', () => {
    const f = find({ senders: [{ name: 'Kana Bellweather', email: 'kana@example.org', at: Date.parse('2026-12-03T02:00:00Z') }] });
    expect(f.email).toBe('kana@example.org');
    expect(f.sources.email).toBe('their email of 3 Dec');
    expect(f.looked_in).toContain('emails from them in the hello@ inbox');
  });

  it('never takes a practice, a third party or an automatic sender as the doctor', () => {
    expect(find({ senders: [{ name: 'Harbour Practice', email: 'manager@harbour.example', at: NOW }] }).email).toBe('');
    expect(find({ senders: [{ name: 'Kana Bellweather', email: 'noreply@zoom.us', at: NOW }] }).email).toBe('');
    expect(find({ senders: [{ name: 'Kana Bellweather', email: 'kana@mygplink.com.au', at: NOW }] }).email).toBe('');
    // Two different addresses under the name: not sure, so neither.
    expect(find({ senders: [{ name: 'Kana Bellweather', email: 'a@example.org', at: NOW }, { name: 'Kana Bellweather', email: 'b@example.org', at: NOW }] }).email).toBe('');
  });
});

describe('strict name matching', () => {
  it('never searches a one-word name', () => {
    const p = person({ name: 'Kana' });
    const f = cl.findContact({ person: p, rows: [row({ name: 'Kana' })], people: [p], enquiries: [{ name: 'Kana', email: 'k@example.org' }], senders: [{ name: 'Kana', email: 'k@example.org', at: NOW }] });
    expect(f.email).toBe('');
    expect(f.name_search).toBe(false);
    expect(f.name_search_why).toMatch(/one word/);
    expect(cl.buildSenderQuery('Kana')).toBe('');
  });

  it('never searches a name two people on the board share', () => {
    const twin = { id: 'other', name: 'Kana Bellweather' };
    const f = find({ people: [person(), twin], enquiries: [{ name: 'Kana Bellweather', email: 'k@example.org' }] });
    expect(f.email).toBe('');
    expect(f.name_search_why).toMatch(/same name/);
  });

  it('builds one narrow search: the exact name, from them, not from us', () => {
    const q = cl.buildSenderQuery('Dr Kana Bellweather');
    expect(q).toContain('from:"Kana Bellweather"');
    expect(q).toContain('-from:mygplink.com.au');
    expect(q).toContain('newer_than:');
  });

  it('reads sender names in both orders', () => {
    expect(cl.parseFrom('"Bellweather, Kana" <Kana@Example.org>')).toEqual({ name: 'Kana Bellweather', email: 'kana@example.org' });
    expect(cl.parseFrom('kana@example.org')).toEqual({ name: '', email: 'kana@example.org' });
  });
});

describe('saving what was found', () => {
  it('fills only empty fields and says where each came from', () => {
    const r = row({ email: 'kept@example.org', metadata: { other: 1 } });
    const plan = cl.planSave(r, { phone: '+447700900123', email: 'new@example.org', sources: { phone: 'personal WhatsApp chat', email: 'their email of 3 Dec' } }, { nowMs: NOW, by: 'owner@example.org' });
    expect(plan.patch.phone).toBe('+447700900123');
    expect(plan.patch.email).toBeUndefined();
    expect(plan.patch.metadata).toEqual({ other: 1, contact_found: { phone_from: 'personal WhatsApp chat', at: new Date(NOW).toISOString(), by: 'owner@example.org' } });
    expect(plan.text).toBe('Contact details found: phone from personal WhatsApp chat');
  });

  it('saves nothing when the row already has both, or when the value is just the board\'s own', () => {
    expect(cl.planSave(row({ phone: '+441', email: 'a@example.org' }), { phone: '+447700900123', email: 'n@example.org', sources: { phone: 'x', email: 'y' } }, {})).toBeNull();
    expect(cl.planSave(row(), { phone: '+447700900123', email: '', sources: { phone: 'the board', email: null } }, {})).toBeNull();
  });

  it('lookupContact reads, saves into the primary row and logs a note', async () => {
    const { sb, writes } = fakeSb({ site_enquiries: [] });
    const r = row({ source: 'whatsapp_personal', source_ref: '447700900123@c.us' });
    const gmail = gmailWith([{ from: 'Kana Bellweather <kana@example.org>', at: Date.parse('2026-12-03T02:00:00Z') }]);
    const found = await cl.lookupContact({ sb, gmail, nowMs: NOW, tz: 'Australia/Sydney', by: 'owner@example.org' }, person(), { rows: [r], people: [person()], calls: [], dtInbound: [] });
    expect(found.phone).toBe('+447700900123');
    expect(found.email).toBe('kana@example.org');
    expect(found.saved).toEqual({ phone: '+447700900123', email: 'kana@example.org' });
    expect(gmail.calls.list).toHaveLength(1);
    expect(gmail.calls.get[0].format).toBe('metadata');
    const patch = writes.find((w) => w.table === 'pipeline_people');
    expect(patch.method).toBe('PATCH');
    expect(patch.body.metadata.contact_found.phone_from).toBe('personal WhatsApp chat');
    const ev = writes.find((w) => w.table === 'pipeline_events');
    expect(ev.body[0]).toMatchObject({ person_id: KANA, kind: 'note', created_by: 'contact-lookup' });
    expect(ev.body[0].text).toMatch(/phone from personal WhatsApp chat; email from their email of 3 Dec/);
    // The row in memory now carries it, so a later write of the row keeps it.
    expect(r.phone).toBe('+447700900123');
  });

  it('writes nothing when told not to save, and never searches Gmail when both are known', async () => {
    const { sb, writes } = fakeSb({});
    const gmail = gmailWith([]);
    const r = row({ source: 'whatsapp_personal', source_ref: '447700900123@c.us' });
    const f = await cl.lookupContact({ sb, gmail, nowMs: NOW, save: false }, person(), { rows: [r], people: [person()] });
    expect(f.phone).toBe('+447700900123');
    expect(writes).toEqual([]);
    const full = await cl.lookupContact({ sb, gmail: gmailWith([]), nowMs: NOW }, person({ phone: '+447700900123', email: 'k@example.org' }), { rows: [row({ phone: '+447700900123', email: 'k@example.org' })], people: [person()] });
    expect(full.saved).toBeNull();
    expect(writes).toEqual([]);
  });

  it('a failing read is a note, not a crash', async () => {
    const sb = async (table) => { if (table === 'site_enquiries') throw new Error('boom'); return { ok: true, data: [] }; };
    const f = await cl.lookupContact({ sb, nowMs: NOW, save: false }, person(), { rows: [row()], people: [person()] });
    expect(f.phone).toBe('');
    expect(f.notes.join(' ')).toMatch(/enquiries boom/);
  });
});

describe('the 12-hourly backfill', () => {
  const loaded = (people) => ({ board: { people } });
  it('looks up only people with no phone and no email, up to the cap, and remembers who had nothing', async () => {
    const { sb, writes } = fakeSb({ site_enquiries: [] });
    const A = person({ id: 'a1111111-1111-4111-8111-111111111111', row_id: 'a1111111-1111-4111-8111-111111111111', name: 'Dr Ana Quill' });
    const B = person({ id: 'b1111111-1111-4111-8111-111111111111', row_id: 'b1111111-1111-4111-8111-111111111111', name: 'Dr Bo Ferrant' });
    const C = person({ id: 'c1111111-1111-4111-8111-111111111111', row_id: 'c1111111-1111-4111-8111-111111111111', name: 'Dr Cy Marlow', phone: '+447700900999' });
    const rowsByPerson = {};
    rowsByPerson[A.id] = [row({ id: A.id, name: A.name, source: 'whatsapp_personal', source_ref: '447700900123@c.us' })];
    rowsByPerson[B.id] = [row({ id: B.id, name: B.name })];
    rowsByPerson[C.id] = [row({ id: C.id, name: C.name, phone: C.phone })];
    const out = await cl.runContactBackfill({ sb, nowMs: NOW, checked: {} }, loaded([A, B, C]), { rowsByPerson, enquiries: [], calls: [], dtInbound: [] });
    expect(out.candidates).toBe(2);
    expect(out.found).toBe(1);
    expect(out.names).toEqual(['Dr Ana Quill']);
    expect(Object.keys(out.checked_map)).toEqual([B.id]);
    // One row patched, one note; nothing written for the doctor nothing was found for.
    expect(writes.filter((w) => w.table === 'pipeline_people').map((w) => w.query)).toEqual(['id=eq.' + A.id]);
    expect(rowsByPerson[A.id][0].phone).toBe('+447700900123');
  });

  it('leaves a doctor it checked this week alone, and respects the cap', async () => {
    const { sb, writes } = fakeSb({ site_enquiries: [] });
    const B = person({ id: 'b1111111-1111-4111-8111-111111111111', row_id: 'b1111111-1111-4111-8111-111111111111', name: 'Dr Bo Ferrant' });
    const rowsByPerson = {}; rowsByPerson[B.id] = [row({ id: B.id, name: B.name })];
    const checked = {}; checked[B.id] = new Date(NOW - 86400000).toISOString();
    const out = await cl.runContactBackfill({ sb, nowMs: NOW, checked }, loaded([B]), { rowsByPerson, enquiries: [], calls: [], dtInbound: [] });
    expect(out.checked).toBe(0);
    expect(writes).toEqual([]);
    const many = Array.from({ length: 12 }, (_, i) => person({ id: 'p' + i, row_id: 'p' + i, name: 'Dr Person Number' + i }));
    const manyRows = {};
    many.forEach((p) => { manyRows[p.id] = [row({ id: p.id, name: p.name })]; });
    const capped = await cl.runContactBackfill({ sb, nowMs: NOW, checked: {}, cap: 3 }, loaded(many), { rowsByPerson: manyRows, enquiries: [], calls: [], dtInbound: [] });
    expect(capped.candidates).toBe(12);
    expect(capped.checked).toBe(3);
    // A person the board shows only through the app (no row of their own) is not looked up here.
    const noRow = await cl.runContactBackfill({ sb, nowMs: NOW, checked: {} }, loaded([person({ id: 'app-x', row_id: null })]), { rowsByPerson: {}, enquiries: [], calls: [], dtInbound: [] });
    expect(noRow.candidates).toBe(0);
  });

  it('never throws', async () => {
    const sb = async () => { throw new Error('down'); };
    const B = person({ name: 'Dr Bo Ferrant' });
    const rowsByPerson = {}; rowsByPerson[B.id] = [row({ id: B.id, name: B.name })];
    const out = await cl.runContactBackfill({ sb, nowMs: NOW, checked: {} }, loaded([B]), { rowsByPerson, calls: [], dtInbound: [] });
    expect(out.checked).toBe(1);
    expect(out.found).toBe(0);
  });
});

describe('what the owner types in', () => {
  it('accepts a phone, an email or both, and tidies them', () => {
    expect(cl.validateOwnerContact({ phone: '+44 7700 900123' })).toEqual({ ok: true, value: { phone: '+447700900123' } });
    expect(cl.validateOwnerContact({ email: ' Kana@Example.org ' })).toEqual({ ok: true, value: { email: 'kana@example.org' } });
  });
  it('refuses nothing, a word, or a broken address', () => {
    expect(cl.validateOwnerContact({}).ok).toBe(false);
    expect(cl.validateOwnerContact({ phone: 'call her mobile 07700900123' }).ok).toBe(false);
    expect(cl.validateOwnerContact({ phone: '12345' }).ok).toBe(false);
    expect(cl.validateOwnerContact({ email: 'kana at example' }).ok).toBe(false);
  });
  it('says where it looked in plain words', () => {
    expect(cl.lookedWords({ looked_in: ['the board', 'website enquiries'], name_search: false, name_search_why: 'the name on the board is one word, so nothing was searched by name' }))
      .toBe('Looked in the board, website enquiries. The name on the board is one word, so nothing was searched by name.');
  });
});
