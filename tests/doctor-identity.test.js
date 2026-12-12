// A doctor the board knows only as "Dr Surname" must still be read (owner,
// 12 Dec 2026: "why aren't you utilising all available context"). Every name
// and address here is made up.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import identity from '../lib/doctor-identity.js';
import lr from '../lib/pipeline-live-refresh.js';

const US = 'office@agency.example';
const OURS = 'team@' + 'mygplink.com.au';
const ITEMS = [
  { at: Date.parse('2026-11-19T00:00:00Z'), from: 'Mina Accountant <mina@advisors.example>', to: US + ', tolu@doctors.example', cc: '', subject: 'Re: Setting up company + ABN', snippet: "It's nice to e-meet you, Dr Tolu Adeyinka." },
  { at: Date.parse('2026-11-16T00:00:00Z'), from: 'tolu@doctors.example', to: US, cc: '', subject: 'Re: Provider & Prescriber Number (HW019 Form)', snippet: 'do have a look at the form. tolu adeyinka' },
  { at: Date.parse('2026-11-09T00:00:00Z'), from: 'Agent <admin@migration.example>', to: US + ', pm@practice.example', cc: '', subject: 'FW: Visa Decision - Dr Adeyinka', snippet: 'Please see the email below.' }
];

describe('loneSurname', () => {
  it('only a single long word nobody else carries', () => {
    expect(identity.loneSurname('Dr Adeyinka', {})).toBe('adeyinka');
    expect(identity.loneSurname('Dr Tolu Adeyinka', {})).toBe('');
    expect(identity.loneSurname('Dr Shah', {})).toBe('');
    expect(identity.loneSurname('Dr Adeyinka', { adeyinka: 2 })).toBe('');
  });
});

describe('buildIdentityQuery', () => {
  it('searches the exact phrase and the subject, never the whole inbox', () => {
    const q = identity.buildIdentityQuery('Adeyinka');
    expect(q).toContain('"dr adeyinka"');
    expect(q).toContain('subject:adeyinka');
    expect(q).toContain('newer_than:365d');
    expect(identity.buildIdentityQuery('Shah')).toBe('');
  });
});

describe('checkAnswer', () => {
  const ctx = { surname: 'adeyinka', items: ITEMS, takenEmails: {} };
  it('accepts a name and an address the emails carry', () => {
    const out = identity.checkAnswer({ full_name: 'Tolu Adeyinka', email: 'tolu@doctors.example', confidence: 0.9 }, ctx);
    expect(out).toEqual({ name: 'Dr Tolu Adeyinka', email: 'tolu@doctors.example' });
  });
  it('refuses a given name that is not in the emails', () => {
    expect(identity.checkAnswer({ full_name: 'Samuel Adeyinka', email: null, confidence: 0.9 }, ctx).name).toBe('');
  });
  it('refuses a name without the surname, and a low confidence', () => {
    expect(identity.checkAnswer({ full_name: 'Tolu Mina', email: null, confidence: 0.9 }, ctx).name).toBe('');
    expect(identity.checkAnswer({ full_name: 'Tolu Adeyinka', email: 'tolu@doctors.example', confidence: 0.6 }, ctx)).toEqual({ name: '', email: '' });
  });
  it('refuses our own domain, an address not in the emails, and one another doctor has', () => {
    const withOurs = Object.assign({}, ctx, { items: ITEMS.concat([{ at: 1, from: OURS, to: '', cc: '', subject: 'Dr Adeyinka', snippet: '' }]) });
    expect(identity.checkAnswer({ full_name: 'Tolu Adeyinka', email: OURS, confidence: 0.9 }, withOurs).email).toBe('');
    expect(identity.checkAnswer({ full_name: 'Tolu Adeyinka', email: 'someone@else.example', confidence: 0.9 }, ctx).email).toBe('');
    expect(identity.checkAnswer({ full_name: 'Tolu Adeyinka', email: 'tolu@doctors.example', confidence: 0.9 }, Object.assign({}, ctx, { takenEmails: { 'tolu@doctors.example': true } })).email).toBe('');
  });
});

describe('planSave', () => {
  it('replaces the lone surname and fills an empty email, keeping the old name', () => {
    const plan = identity.planSave({ id: 'r1', name: 'Dr Adeyinka', email: null, metadata: { a: 1 } }, { name: 'Dr Tolu Adeyinka', email: 'tolu@doctors.example' }, { nowMs: Date.parse('2026-12-12T00:00:00Z'), why: 'x', confidence: 0.9 });
    expect(plan.patch.name).toBe('Dr Tolu Adeyinka');
    expect(plan.patch.email).toBe('tolu@doctors.example');
    expect(plan.patch.metadata.identity).toMatchObject({ prev_name: 'Dr Adeyinka', from: 'email', by: 'live-refresh' });
    expect(plan.patch.metadata.a).toBe(1);
  });
  it('never renames a doctor who already has a full name, and never overwrites an email', () => {
    expect(identity.planSave({ id: 'r1', name: 'Dr Tolu Adeyinka', email: 'old@x.example' }, { name: 'Dr Tolu B Adeyinka', email: 'tolu@doctors.example' }, {})).toBe(null);
  });
});

describe('runIdentityBackfill', () => {
  const gmail = {
    users: { messages: {
      list: async () => ({ data: { messages: ITEMS.map((_, i) => ({ id: 'm' + i })) } }),
      get: async ({ id }) => {
        const m = ITEMS[Number(id.slice(1))];
        return { data: { internalDate: String(m.at), snippet: m.snippet, payload: { headers: [{ name: 'From', value: m.from }, { name: 'To', value: m.to }, { name: 'Subject', value: m.subject }] } } };
      }
    } }
  };
  it('identifies the doctor, saves it, and updates the card in place for the rest of the run', async () => {
    const writes = [];
    const person = { id: 'p1', name: 'Dr Adeyinka', stage: 'signed', practice: 'Example Medical' };
    const row = { id: 'r1', name: 'Dr Adeyinka', email: null, metadata: {} };
    const out = await identity.runIdentityBackfill({
      gmail, nowMs: Date.parse('2026-12-12T00:00:00Z'), checked: {},
      read: async () => '{"full_name":"Tolu Adeyinka","email":"tolu@doctors.example","confidence":0.9,"why":"He writes from it"}',
      write: async (t, q, o) => { writes.push([t, o.method]); return { ok: true }; }
    }, [person], { rowsByPerson: { p1: [row] }, nameCounts: { adeyinka: 1 } });
    expect(out).toMatchObject({ candidates: 1, checked: 1, found: 1, names: ['Dr Tolu Adeyinka'] });
    expect(person).toMatchObject({ name: 'Dr Tolu Adeyinka', email: 'tolu@doctors.example' });
    expect(row.name).toBe('Dr Tolu Adeyinka');
    expect(writes).toEqual([['pipeline_people', 'PATCH'], ['pipeline_events', 'POST']]);
  });
  it('leaves a doctor it cannot identify alone for a week', async () => {
    const row = { id: 'r1', name: 'Dr Adeyinka', metadata: {} };
    const deps = { gmail, nowMs: Date.parse('2026-12-12T00:00:00Z'), checked: {}, read: async () => '{"full_name":null,"email":null,"confidence":0.2,"why":""}', write: async () => ({ ok: true }) };
    const shared = { rowsByPerson: { p1: [row] }, nameCounts: {} };
    const first = await identity.runIdentityBackfill(deps, [{ id: 'p1', name: 'Dr Adeyinka' }], shared);
    expect(first.found).toBe(0);
    expect(first.checked_map.r1).toBeTruthy();
    const again = await identity.runIdentityBackfill(Object.assign({}, deps, { checked: first.checked_map, nowMs: Date.parse('2026-12-14T00:00:00Z') }), [{ id: 'p1', name: 'Dr Adeyinka' }], shared);
    expect(again.candidates).toBe(0);
  });
});

describe('the reader no longer skips these doctors or the forwarded news', () => {
  it('a forwarded email keeps the forwarded message', () => {
    const body = 'Hi,\n\nPlease see the email below sent on 22 October.\n\nBen\n\nFrom: Agent\nSent: Thursday, 22 October 2026 9:26 AM\nTo: someone\nSubject: Visa Decision\n\nGreat news, your visa was just granted.\n';
    const item = lr.emailItem({ messageId: 'x', sender: 'agent@migration.example', to: US, subject: 'FW: Visa Decision - Dr Adeyinka', bodyText: body }, Date.parse('2026-11-09T00:00:00Z'), { email: '' });
    expect(item.text).toContain('[Forwarded email:]');
    expect(item.text).toContain('your visa was just granted');
  });
  it('an ordinary reply still drops the quoted chain', () => {
    const body = 'Thanks, all good.\n\nOn Mon, 2 Nov 2026 at 09:17, Agency <' + US + '> wrote:\n> Please complete the attached form.\n';
    expect(lr.forwardedPart(body, 'Re: Form')).toBe('');
    expect(lr.emailItem({ messageId: 'x', sender: 'a@b.example', to: US, subject: 'Re: Form', bodyText: body }, 1, { email: '' }).text).not.toContain('complete the attached');
  });
  it('attachment names are read, pictures are not', () => {
    expect(lr.attachmentNames({ payload: { parts: [{ filename: 'IMMI Grant Notification.pdf' }, { filename: 'image001.png' }, { parts: [{ filename: 'HW019.pdf' }] }] } })).toEqual(['IMMI Grant Notification.pdf', 'HW019.pdf']);
  });
  it('the refresh, the server and the surname fallback are wired', () => {
    const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'pipeline-live-refresh.js'), 'utf8');
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    expect(lib).toContain("require('./doctor-identity.js')");
    expect(lib.indexOf('identity.runIdentityBackfill(')).toBeLessThan(lib.indexOf('contactLookup.runContactBackfill('));
    expect(lib).toContain('if (lone.length === 1 && lone[0].length >= FIRST_NAME_MIN');
    expect(server).toContain("system: require('./lib/doctor-identity.js').SYSTEM_PROMPT");
    expect(server).toContain('DOCTOR_IDENTITY_DISABLED');
  });
});
