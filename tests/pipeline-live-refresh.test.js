// lib/pipeline-live-refresh.js — the 12-hourly read of email, business
// WhatsApp (DoubleTick), personal WhatsApp and Zoom that keeps the CEO
// "Pipeline & money" board current. Everything external is faked here.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import lr from '../lib/pipeline-live-refresh.js';
import pipeline from '../lib/ceo-pipeline.js';
import forecast from '../lib/income-forecast.js';

const ROOT = path.join(__dirname, '..');
const NOW = Date.parse('2026-12-03T08:05:00.000Z');
const iso = (s) => new Date(s).toISOString();
const DAY = 86400000;

describe('business WhatsApp (DoubleTick)', () => {
  const json = { messages: [
    { id: 'm3', messageOriginType: 'USER', messageTime: NOW - 1 * DAY, message: { messageType: 'text', text: 'Sent your CV to the practice today' }, senderUser: { name: 'Khaleed Mahmoud Ibanez' } },
    { id: 'm2', messageOriginType: 'SYSTEM', messageTime: NOW - 2 * DAY, message: { messageType: 'system', text: 'Chat assigned' } },
    { id: 'm1', messageOriginType: 'CUSTOMER', messageTime: NOW - 3 * DAY, message: { messageType: 'text', text: 'Any update?' } },
    { id: 'm0', messageOriginType: 'USER', messageTime: NOW - 4 * DAY, message: { messageType: 'template', templateMessage: { body: { data: [{ type: 'text', text: 'Dr Ada' }, { text: 'your consult is booked' }] } } }, senderUser: { name: 'GP Link' } },
    { id: 'old', messageOriginType: 'CUSTOMER', messageTime: NOW - 90 * DAY, message: { messageType: 'text', text: 'hello' } },
    { id: 'img', messageOriginType: 'CUSTOMER', messageTime: NOW - 5 * DAY, message: { messageType: 'image', caption: 'my passport' } }
  ] };
  const items = lr.normaliseDoubleTickMessages(json, NOW - 45 * DAY);

  it('keeps both directions, oldest first, and drops system notes and old messages', () => {
    expect(items.map((i) => i.id)).toEqual(['dt:img', 'dt:m0', 'dt:m1', 'dt:m3']);
    expect(items.map((i) => i.from)).toEqual(['them', 'me', 'them', 'me']);
    expect(items[3].who).toBe('Khaleed Mahmoud Ibanez');
  });
  it('reads template and media messages as text', () => {
    expect(items[1].text).toBe('[template message] Dr Ada your consult is booked');
    expect(items[0].text).toBe('[image] my passport');
  });
  it('treats a number DoubleTick never talked to as "no chat", and skips without a key or phone', async () => {
    const f404 = async () => ({ status: 404, ok: false, json: async () => ({}) });
    expect(await lr.fetchDoubleTickChat({ fetch: f404, apiKey: 'k', wabaNumber: '+61 494 391 968' }, '+44 7700 900123', 0)).toEqual({ items: [] });
    expect((await lr.fetchDoubleTickChat({ fetch: f404, apiKey: '', wabaNumber: '61494391968' }, '+447700900123', 0)).skipped).toBe(true);
    expect((await lr.fetchDoubleTickChat({ fetch: f404, apiKey: 'k', wabaNumber: '61494391968' }, '', 0)).skipped).toBe(true);
    let url = '', auth = '';
    const ok = async (u, o) => { url = u; auth = o.headers.Authorization; return { status: 200, ok: true, json: async () => json }; };
    const got = await lr.fetchDoubleTickChat({ fetch: ok, apiKey: 'raw-key', baseUrl: 'https://public.doubletick.io/', wabaNumber: '+61494391968' }, '+44 7700 900123', NOW - 45 * DAY);
    expect(url).toBe('https://public.doubletick.io/chat-messages?wabaNumber=61494391968&customerNumber=447700900123');
    expect(auth).toBe('raw-key');
    expect(got.items).toHaveLength(4);
    const boom = async () => { throw new Error('socket hang up'); };
    expect((await lr.fetchDoubleTickChat({ fetch: boom, apiKey: 'k', wabaNumber: '61494391968' }, '447700900123', 0)).error).toContain('socket hang up');
  });
});

describe('email search (read-only)', () => {
  it('searches by address and by the full name in quotes, never by a lone first name', () => {
    const q = lr.buildGmailQuery({ name: 'Dr Hatice Akkas (Halekulani)', email: 'Hatice@Example.com' }, 45);
    expect(q).toContain('newer_than:45d {from:hatice@example.com to:hatice@example.com cc:hatice@example.com "Hatice Akkas"}');
    expect(q).toContain('-category:promotions');
    expect(q).toContain('notifications@mygplink.com.au');
    expect(lr.buildGmailQuery({ name: 'Dr Carlos' })).toBe('');
    expect(lr.buildGmailQuery({ name: 'Dr Carlos', email: 'c@x.org' })).toContain('{from:c@x.org to:c@x.org cc:c@x.org}');
    expect(lr.buildGmailQuery({ name: 'Dr "Evil} OR in:anywhere', email: 'not an email' })).toContain('"Evil OR in:anywhere"');
  });
  it('keeps only the new part of a reply', () => {
    const body = 'Hi Khaleed,\nYes the 1st of July works for us.\nThanks\n\nOn Tue, 1 Dec 2026 at 09:00, GP Link <hello@mygplink.com.au> wrote:\n> Could she start in July?\n> Regards';
    const t = lr.stripQuotedReply(body);
    expect(t).toContain('1st of July works');
    expect(t).not.toContain('Could she start');
  });
  it('labels who an email is from', () => {
    const person = { email: 'doc@example.com' };
    const mk = (sender, to) => lr.emailItem({ messageId: 'x', sender, senderName: 'S', to, cc: '', subject: 'Re: start', bodyText: 'hello', date: 'Tue, 1 Dec 2026 09:00:00 +0000' }, String(NOW - DAY), person);
    expect(mk('doc@example.com', 'hello@mygplink.com.au').from).toBe('them');
    expect(mk('hello@mygplink.com.au', 'Doc <doc@example.com>').from).toBe('me');
    expect(mk('hello@mygplink.com.au', 'pm@practice.com.au').from).toBe('other');
    expect(mk('pm@practice.com.au', 'hello@mygplink.com.au').from).toBe('other');
    const z = mk('no-reply@zoom.us', 'hello@mygplink.com.au');
    expect(z.ch).toBe('zoom');
    expect(mk('doc@example.com', 'x').at).toBe(NOW - DAY);
  });
});

describe('Zoom summaries and personal WhatsApp', () => {
  const calls = [
    { id: 'c1', user_id: 'u1', invitee_email: 'a@x.com', meeting_kind: 'consultation', completed_at: iso(NOW - 2 * DAY), summary_saved_at: iso(NOW - 2 * DAY), meeting_summary_raw: { summary_overview: 'Discussed Newcastle roles.', next_steps: ['Send CV', 'Book second call'] } },
    { id: 'c2', user_id: null, invitee_email: 'DOC@example.com', meeting_kind: 'interview', practice_name: 'Thornton Medical', scheduled_at: iso(NOW - 5 * DAY), summary_saved_at: iso(NOW - 5 * DAY), meeting_summary: 'Plain text summary' },
    { id: 'c3', user_id: null, invitee_email: 'someone@else.com', completed_at: iso(NOW - 3 * DAY), meeting_summary_raw: { meeting_topic: 'GP Link consult: Ibrahim Fashola', summary_overview: 'Topic match.' } },
    { id: 'c4', user_id: 'u1', completed_at: iso(NOW - 200 * DAY), meeting_summary_raw: { summary_overview: 'too old' } }
  ];
  it('matches a call by account, by email, or by the name in the meeting title', () => {
    expect(lr.zoomItems(calls, { user_id: 'u1', name: 'Dr A' }, NOW - 45 * DAY).map((i) => i.text)).toEqual(['Discussed Newcastle roles. Next steps: Send CV; Book second call']);
    const byEmail = lr.zoomItems(calls, { email: 'doc@example.com', name: 'Dr B' }, NOW - 45 * DAY);
    expect(byEmail[0].who).toBe('Zoom interview summary with Thornton Medical');
    expect(lr.zoomItems(calls, { name: 'Dr Ibrahim Fashola' }, NOW - 45 * DAY)).toHaveLength(1);
    expect(lr.zoomItems(calls, { name: 'Dr Ibrahim' }, NOW - 45 * DAY)).toHaveLength(0);
  });
  it('reads the personal WhatsApp messages the export left on the row', () => {
    const rows = [
      { id: 'r1', source: 'whatsapp_personal', last_message_at: iso(NOW - DAY), last_message_from: 'them', last_message_snippet: 'see you then',
        metadata: { wa_recent: [{ t: iso(NOW - 2 * DAY), from: 'me', text: 'Call at 10?' }, { t: iso(NOW - DAY), from: 'them', text: 'see you then' }, { t: iso(NOW - 80 * DAY), from: 'them', text: 'old' }] } },
      { id: 'r2', source: 'manual', last_message_at: iso(NOW - DAY), last_message_from: 'them', last_message_snippet: 'not whatsapp' }
    ];
    const got = lr.whatsappItems(rows, NOW - 45 * DAY);
    expect(got.map((i) => i.from + ':' + i.text)).toEqual(['me:Call at 10?', 'them:see you then']);
    // No wa_recent yet (an export from before 3 Dec): the last message alone.
    const legacy = lr.whatsappItems([{ id: 'r3', source: 'whatsapp_personal', last_message_at: iso(NOW - DAY), last_message_from: 'me', last_message_snippet: 'Hi Dr' }], NOW - 45 * DAY);
    expect(legacy).toHaveLength(1);
    expect(legacy[0].from).toBe('me');
  });
});

describe('the model reply', () => {
  it('parses a clean verdict and tidies it', () => {
    const v = lr.parseVerdict('```json\n{"status_note":"Sent CV 1 Dec — practice reviewing","waiting_on_owner":true,"wait_note":"Asked 2 Dec for the contract","next_step":"Send the contract","expected_start":{"date":"2027-03-01","quote":"I can start on 1 March"},"why":"WhatsApp 2 Dec","confidence":0.9}\n```');
    expect(v.status_note).toBe('Sent CV 1 Dec, practice reviewing');
    expect(v.waiting_on_owner).toBe(true);
    expect(v.expected_start).toEqual({ date: '2027-03-01', quote: 'I can start on 1 March' });
    expect(v.confidence).toBe(0.9);
  });
  it('drops a wait note when not waiting, bad dates, and unreadable replies', () => {
    const v = lr.parseVerdict('{"status_note":null,"waiting_on_owner":false,"wait_note":"ignored","next_step":"none","expected_start":{"date":"2027-02-31","quote":"x"},"why":"","confidence":7}');
    expect(v.wait_note).toBeNull();
    expect(v.next_step).toBeNull();
    expect(v.expected_start).toBeNull();
    expect(v.confidence).toBe(1);
    expect(lr.parseVerdict('I think she is waiting')).toBeNull();
    expect(lr.parseVerdict('{"status_note":"x"}')).toBeNull();
  });
  it('only counts "waiting on you" when the model also says the move is GP Link\'s', () => {
    const reply = (ball) => JSON.stringify({ status_note: 'x', ball_with: ball, waiting_on_owner: true, wait_note: 'Passports asked 8 Nov', next_step: 'Chase her', expected_start: null, why: 'y', confidence: 0.9 });
    expect(lr.parseVerdict(reply('doctor')).waiting_on_owner).toBe(false);
    expect(lr.parseVerdict(reply('doctor')).wait_note).toBeNull();
    expect(lr.parseVerdict(reply('gp_link')).waiting_on_owner).toBe(true);
    expect(lr.parseVerdict(reply('GP_Link')).wait_note).toBe('Passports asked 8 Nov');
  });
  it('gives the model the card, the owner rule and every channel, oldest first', () => {
    const p = lr.buildPrompt({ name: 'Dr Ada Obi', stage: 'warm', status: 'Only in your WhatsApp', wait: '', next: 'Follow up' }, { metadata: { expected_start: '2027-07-01', expected_start_basis: 'agreed' } },
      [{ ch: 'email', at: NOW - DAY, from: 'them', who: 'Ada', subject: 'CV', text: 'attached' }, { ch: 'whatsapp', at: NOW - 3 * DAY, from: 'me', who: 'Khaleed', text: 'send your CV' }], { nowMs: NOW, tz: 'Australia/Sydney', ownerTouchAt: NOW - 5 * DAY });
    expect(p.indexOf('send your CV')).toBeLessThan(p.indexOf('attached'));
    expect(p).toContain('Personal WhatsApp | me');
    expect(p).toContain('Email | them');
    expect(p).toContain('Expected start on file: 2027-07-01 (agreed with the practice)');
    expect(p).toContain('Khaleed last edited this card by hand');
    expect(lr.SYSTEM_PROMPT).toContain('never suggest chasing it for money');
  });
});

describe('what a verdict may change (planPatch)', () => {
  const verdict = (o) => Object.assign({ status_note: 'CV sent 2 Dec', waiting_on_owner: true, wait_note: 'Asked 2 Dec for a call', next_step: 'Call her', expected_start: null, why: 'WhatsApp 2 Dec', confidence: 0.9 }, o || {});
  const msg = (at, from) => ({ ch: 'whatsapp', id: 'w' + at, at, from, text: from === 'them' ? 'Can we talk?' : 'Sure' });

  it('writes the card when what was said is newer than the owner\'s last edit', () => {
    const row = { id: 'r', status_note: 'Sent 4 CVs 3 Oct', next_step: 'Check eligibility', waiting_on_owner: false, wait_note: null, last_message_at: iso(NOW - 20 * DAY), metadata: { note: 'keep me' } };
    const out = lr.planPatch(row, { items: [msg(NOW - DAY, 'them')], hash: 'h1', counts: { whatsapp: 1 }, nowMs: NOW, ownerTouchAt: NOW - 7 * DAY, verdict: verdict() });
    expect(out.patch.status_note).toBe('CV sent 2 Dec');
    expect(out.patch.next_step).toBe('Call her');
    expect(out.patch.waiting_on_owner).toBe(true);
    expect(out.patch.wait_note).toBe('Asked 2 Dec for a call');
    expect(out.patch.last_message_from).toBe('them');
    expect(out.patch.metadata.note).toBe('keep me');
    expect(out.patch.metadata.live.hash).toBe('h1');
    expect(out.patch.metadata.live.at).toBe(iso(NOW));
    // What it replaced is kept.
    expect(out.patch.metadata.live.prev.status_note).toBe('Sent 4 CVs 3 Oct');
    expect(out.patch.metadata.live.prev.next_step).toBe('Check eligibility');
  });

  it('leaves the owner\'s notes alone when the owner edited after the last message', () => {
    const row = { id: 'r', status_note: 'My own note', next_step: 'My step', waiting_on_owner: false, wait_note: null, last_message_at: iso(NOW - 3 * DAY), last_message_from: 'them', metadata: {} };
    const out = lr.planPatch(row, { items: [msg(NOW - 3 * DAY, 'them')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NOW - DAY, verdict: verdict() });
    expect(out.patch.status_note).toBeUndefined();
    expect(out.patch.next_step).toBeUndefined();
    expect(out.patch.waiting_on_owner).toBeUndefined();
    expect(out.changed).toEqual([]);
    expect(out.patch.metadata.live.checked_at).toBe(iso(NOW));
    expect(out.patch.metadata.live.at).toBeUndefined();
  });

  it('may always fill an empty field and replace what it wrote itself', () => {
    const row = { id: 'r', status_note: 'AI wrote this', next_step: null, waiting_on_owner: true, wait_note: 'AI wait', metadata: { live: { wrote: { status_note: 'AI wrote this', waiting_on_owner: true, wait_note: 'AI wait' } } } };
    const out = lr.planPatch(row, { items: [msg(NOW - 9 * DAY, 'me')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NOW - DAY, verdict: verdict({ waiting_on_owner: false, wait_note: null }) });
    expect(out.patch.status_note).toBe('CV sent 2 Dec');
    expect(out.patch.next_step).toBe('Call her');
    expect(out.patch.waiting_on_owner).toBe(false);
    expect(out.patch.wait_note).toBeNull();
  });

  it('an unsure reading only records the last message', () => {
    const row = { id: 'r', status_note: null, metadata: {} };
    const out = lr.planPatch(row, { items: [msg(NOW - DAY, 'them')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict({ confidence: 0.3 }) });
    expect(out.changed).toEqual(['last_message']);
    expect(out.patch.status_note).toBeUndefined();
    expect(out.patch.metadata.live.why).toBeUndefined();
  });

  it('never moves the last message backwards, and ignores third-party email and Zoom for it', () => {
    const row = { id: 'r', last_message_at: iso(NOW - HOUR()), last_message_from: 'me', metadata: {} };
    const items = [msg(NOW - DAY, 'them'), { ch: 'email', id: 'e', at: NOW - 60000, from: 'other', text: 'practice says hi' }, { ch: 'zoom', id: 'z', at: NOW - 30000, from: 'other', text: 'summary' }];
    const out = lr.planPatch(row, { items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: null });
    expect(out.patch.last_message_at).toBeUndefined();
  });

  it('marks a thank-you as needing no reply, and clears that when they are waiting again', () => {
    const row = { id: 'r', metadata: {} };
    const a = lr.planPatch(row, { items: [msg(NOW - DAY, 'them')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict({ waiting_on_owner: false, wait_note: null }) });
    expect(a.patch.metadata.live.no_reply_needed_at).toBe(iso(NOW - DAY));
    const b = lr.planPatch({ id: 'r', metadata: a.patch.metadata }, { items: [msg(NOW - HOUR(), 'them')], hash: 'h2', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict() });
    expect(b.patch.metadata.live.no_reply_needed_at).toBeUndefined();
  });

  it('sets a stated start date as an estimate, but never over an agreed one or a newer owner date', () => {
    const v = verdict({ expected_start: { date: '2027-03-01', quote: 'I land on 1 March' } });
    const items = [msg(NOW - DAY, 'them')];
    const fresh = lr.planPatch({ id: 'r', metadata: {} }, { stage: 'signed', items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: v });
    expect(fresh.patch.metadata.expected_start).toBe('2027-03-01');
    expect(fresh.patch.metadata.expected_start_basis).toBe('estimated');
    expect(fresh.patch.metadata.expected_start_set_by).toBe('live-refresh');
    expect(fresh.patch.metadata.expected_start_note).toContain('I land on 1 March');
    expect(fresh.changed).toContain('expected_start');
    const agreed = lr.planPatch({ id: 'r', metadata: { expected_start: '2027-07-01', expected_start_basis: 'agreed', expected_start_set_at: iso(NOW - 30 * DAY), expected_start_set_by: 'hello@x' } }, { stage: 'signed', items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: v });
    expect(agreed.patch.metadata.expected_start).toBe('2027-07-01');
    const ownerNewer = lr.planPatch({ id: 'r', metadata: { expected_start: '2027-05-02', expected_start_basis: 'estimated', expected_start_set_at: iso(NOW - HOUR()), expected_start_set_by: 'hello@x' } }, { stage: 'signed', items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: v });
    expect(ownerNewer.patch.metadata.expected_start).toBe('2027-05-02');
    const ownerOlder = lr.planPatch({ id: 'r', metadata: { expected_start: '2027-05-02', expected_start_basis: 'estimated', expected_start_set_at: iso(NOW - 10 * DAY), expected_start_set_by: 'hello@x' } }, { stage: 'signed', items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: v });
    expect(ownerOlder.patch.metadata.expected_start).toBe('2027-03-01');
    expect(ownerOlder.patch.metadata.live.prev.expected_start.date).toBe('2027-05-02');
    const past = lr.planPatch({ id: 'r', metadata: {} }, { stage: 'signed', items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict({ expected_start: { date: '2026-01-01', quote: 'x' } }) });
    expect(past.patch.metadata.expected_start).toBeUndefined();
    // A doctor with no deal yet (warm / consult / matched) never gets a start date.
    const early = lr.planPatch({ id: 'r', metadata: {} }, { stage: 'consult', items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: v });
    expect(early.patch.metadata.expected_start).toBeUndefined();
  });

  it('needs a surer reading to turn a card red than to write a status line', () => {
    const items = [msg(NOW - DAY, 'them')];
    const unsure = lr.planPatch({ id: 'r', waiting_on_owner: false, metadata: {} }, { items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict({ confidence: 0.65 }) });
    expect(unsure.patch.status_note).toBe('CV sent 2 Dec');
    expect(unsure.patch.waiting_on_owner).toBeUndefined();
    expect(unsure.patch.wait_note).toBeUndefined();
    const sure = lr.planPatch({ id: 'r', waiting_on_owner: false, metadata: {} }, { items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict({ confidence: 0.8 }) });
    expect(sure.patch.waiting_on_owner).toBe(true);
    // A card that is already red may have its note refreshed at the lower bar.
    const already = lr.planPatch({ id: 'r', waiting_on_owner: true, wait_note: 'old', metadata: {} }, { items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict({ confidence: 0.65 }) });
    expect(already.patch.wait_note).toBe('Asked 2 Dec for a call');
  });

  it('never switches off "waiting on you" unless GP Link spoke last', () => {
    const row = { id: 'r', waiting_on_owner: true, wait_note: 'Asked about AHPRA', updated_at: iso(NOW - 9 * DAY), metadata: {} };
    const notWaiting = verdict({ waiting_on_owner: false, wait_note: null, confidence: 0.9 });
    const theyLast = lr.planPatch(row, { items: [msg(NOW - DAY, 'them')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NOW - 9 * DAY, verdict: notWaiting });
    expect(theyLast.patch.waiting_on_owner).toBeUndefined();
    expect(theyLast.patch.wait_note).toBeUndefined();
    const weLast = lr.planPatch(row, { items: [msg(NOW - 2 * DAY, 'them'), msg(NOW - DAY, 'me')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NOW - 9 * DAY, verdict: notWaiting });
    expect(weLast.patch.waiting_on_owner).toBe(false);
  });

  it('keeps "Confirm the placement" on a card that is waiting for the owner\'s Confirm click', () => {
    const row = { id: 'r', needs_confirm: true, confirmed_at: null, next_step: 'Confirm the placement', status_note: 'Signed contract found in email', updated_at: iso(NOW - 9 * DAY), metadata: {} };
    const out = lr.planPatch(row, { stage: 'signed', items: [msg(NOW - DAY, 'them')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NOW - 9 * DAY, verdict: verdict() });
    expect(out.patch.next_step).toBeUndefined();
    expect(out.patch.status_note).toBe('CV sent 2 Dec');
  });

  it('reads the owner\'s last touch from Done clicks and hand edits, not from its own notes', () => {
    const events = [{ kind: 'note', created_by: 'live-refresh', created_at: iso(NOW - HOUR()) }, { kind: 'done', created_by: 'hello@x', created_at: iso(NOW - 2 * DAY) }, { kind: 'import', created_by: 'hello@x', created_at: iso(NOW - 60000) }];
    expect(lr.ownerTouchAt({ metadata: { live: {} } }, events)).toBe(NOW - 2 * DAY);
    expect(lr.ownerTouchAt({ metadata: { owner_edit_at: iso(NOW - DAY), live: {} } }, events)).toBe(NOW - DAY);
  });

  it('does not mistake the WhatsApp sync or its own saves for the owner editing a card', () => {
    const CUT = Date.parse('2026-12-05T16:00:00Z');
    // An old hand-seeded row: updated_at before the cut-over is the owner's.
    expect(lr.ownerTouchAt({ created_at: '2026-11-26T00:00:00Z', updated_at: '2026-11-28T00:00:00Z', metadata: {} }, [])).toBe(Date.parse('2026-11-28T00:00:00Z'));
    // The same row after the sync and this job have saved to it: still not "edited today".
    expect(lr.ownerTouchAt({ created_at: '2026-11-26T00:00:00Z', updated_at: '2026-12-09T08:02:00Z', metadata: { live: { checked_at: 'x' } } }, [])).toBe(CUT);
    // A row made after the cut-over that nobody has edited has no owner touch at all.
    expect(Number.isNaN(lr.ownerTouchAt({ created_at: '2026-12-06T00:00:00Z', updated_at: '2026-12-09T00:00:00Z', metadata: {} }, []))).toBe(true);
    // The Carlos case: a hand-written status from November, a message on 7 Dec, synced on 8 Dec.
    const row = { id: 'r', status_note: 'Sent 4 CVs 3 Oct, no reply on record', next_step: 'Check eligibility and reply', waiting_on_owner: true, wait_note: 'His CVs have had no reply since 3 Oct',
      created_at: '2026-11-26T00:00:00Z', updated_at: '2026-12-08T05:16:00Z', metadata: {} };
    const at = Date.parse('2026-12-07T14:25:00Z');
    const out = lr.planPatch(row, { items: [{ id: 'wa:1', ch: 'whatsapp', at, from: 'them', who: 'Doctor', text: 'Anything I have to do from my end' }], hash: 'h', counts: {}, nowMs: Date.parse('2026-12-08T08:05:00Z'),
      ownerTouchAt: lr.ownerTouchAt(row, []), verdict: verdict({ confidence: 0.8 }) });
    expect(out.patch.status_note).toBe('CV sent 2 Dec');
    expect(out.patch.wait_note).toBe('Asked 2 Dec for a call');
  });

  it('reads the same evidence again (three times at most) when the reading was unsure', () => {
    const args = (row) => [row, { items: [msg(NOW - DAY, 'them')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict({ confidence: 0.5 }) }];
    let row = { id: 'r', metadata: {} };
    for (let n = 1; n <= 3; n++) {
      const out = lr.planPatch(...args(row));
      expect(out.patch.metadata.live.hash).toBeNull();
      expect(out.patch.metadata.live.unsure).toEqual({ hash: 'h', n });
      row = { id: 'r', metadata: out.patch.metadata };
    }
    expect(lr.planPatch(...args(row)).patch.metadata.live.hash).toBe('h');
    // A sure reading clears the counter.
    const sure = lr.planPatch(row, { items: [msg(NOW - DAY, 'them')], hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: verdict() });
    expect(sure.patch.metadata.live.unsure).toBeUndefined();
    expect(sure.patch.metadata.live.hash).toBe('h');
  });
});
function HOUR() { return 3600000; }

describe('contact details from an enquiry', () => {
  it('borrows an email or phone only when the name points at exactly one', () => {
    const enq = [{ name: 'Ada Obi', email: 'ada@x.com', phone: '+44 7700 900111' }, { name: 'Dr Sam Lee', email: 'sam1@x.com' }, { name: 'Sam Lee', email: 'sam2@x.com' }];
    expect(lr.enrichContact({ name: 'Dr Ada Obi', email: '', phone: '' }, enq)).toEqual({ email: 'ada@x.com', phone: '+44 7700 900111' });
    expect(lr.enrichContact({ name: 'Dr Sam Lee', email: '', phone: '' }, enq).email).toBe('');
    expect(lr.enrichContact({ name: 'Dr Ada Obi', email: 'own@x.com', phone: '+61400000000' }, enq)).toEqual({ email: 'own@x.com', phone: '+61400000000' });
  });
});

// ── the whole run, against fakes ────────────────────────────────────────────
function makeWorld(over) {
  const o = over || {};
  const rows = o.rows || [
    { id: 'row-ada', name: 'Dr Ada Obi', phone: '+447700900111', email: null, user_id: null, stage: 'warm', source: 'whatsapp_personal', status_note: 'Sent 4 CVs 3 Oct', next_step: 'Check eligibility', waiting_on_owner: false, wait_note: null,
      last_message_at: iso(NOW - 20 * DAY), last_message_from: 'me', last_message_snippet: 'old', updated_at: iso(NOW - 7 * DAY), metadata: {} }
  ];
  const board = { tz: 'Australia/Sydney', people: o.people || [
    { id: 'row-ada', row_id: 'row-ada', user_id: null, name: 'Dr Ada Obi', phone: '+447700900111', email: '', stage: 'warm', status: 'Sent 4 CVs 3 Oct', wait: '', next: 'Check eligibility' },
    { id: 'app-u9', row_id: null, user_id: 'u9', name: 'Dr Ben Okoro', phone: '', email: 'ben@example.com', stage: 'consult', status: 'Onboarded, not matched yet', wait: '', next: 'Help them match' },
    { id: 'find-abc', row_id: null, name: 'Dr From Email' }
  ] };
  const writes = [];
  const sb = async (table, query, opts) => {
    if (!opts || !opts.method) {
      if (table === 'scheduled_calls') return { ok: true, data: o.calls || [] };
      if (table === 'site_enquiries') return { ok: true, data: [] };
      if (table === 'pipeline_sync_state') return { ok: true, data: o.sync || [] };
      return { ok: true, data: [] };
    }
    writes.push({ table, query, method: opts.method, body: opts.body });
    if (table === 'pipeline_people' && opts.method === 'POST') return { ok: true, data: [Object.assign({ id: 'new-row' }, opts.body[0])] };
    return { ok: true, data: [] };
  };
  const gmailCalls = { list: [], get: [] };
  const gmail = { users: { messages: {
    list: async (p) => { gmailCalls.list.push(p.q); return { data: { messages: /ben@example\.com/.test(p.q) ? [{ id: 'g1' }] : [] } }; },
    get: async (p) => { gmailCalls.get.push(p.id); return { data: { id: p.id, internalDate: String(NOW - 2 * 3600000) } }; }
  } } };
  const extractEmailMeta = (m) => ({ messageId: m.id, sender: 'ben@example.com', senderName: 'Ben Okoro', to: 'hello@mygplink.com.au', cc: '', subject: 'My CV', bodyText: 'Hi, CV attached. When can we talk?' });
  const dtFetch = async (u) => /447700900111/.test(u)
    ? { status: 200, ok: true, json: async () => ({ messages: [{ id: 'd1', messageOriginType: 'CUSTOMER', messageTime: NOW - DAY, message: { messageType: 'text', text: 'Hi, any news on my CVs?' } }] }) }
    : { status: 404, ok: false, json: async () => ({}) };
  const prompts = [];
  const read = o.read || (async (text) => { prompts.push(text); return JSON.stringify({ status_note: 'Asked for news 2 Dec', waiting_on_owner: true, wait_note: 'Asked 2 Dec about their CVs', next_step: 'Reply to them', expected_start: null, why: 'Message 2 Dec', confidence: 0.9 }); });
  const deps = Object.assign({ sb, loadBoard: async () => ({ board, rows, events: o.events || [] }), gmail, extractEmailMeta, doubletick: { fetch: dtFetch, apiKey: 'k', wabaNumber: '61494391968' }, read, nowMs: NOW, tz: 'Australia/Sydney' }, o.deps || {});
  return { deps, writes, prompts, gmailCalls, rows };
}

describe('runPipelineLiveRefresh: contact details for people with none (lib/contact-lookup.js)', () => {
  const noContact = (over) => ({
    rows: [Object.assign({ id: 'row-kana', name: 'Dr Kana Bellweather', phone: null, email: null, user_id: null, stage: 'warm', source: 'whatsapp_personal', source_ref: '447700900555@c.us',
      status_note: 'Chatting', next_step: 'Send the link', waiting_on_owner: false, wait_note: null, last_message_at: iso(NOW - 2 * DAY), last_message_from: 'them', last_message_snippet: 'Thanks!', updated_at: iso(NOW - 2 * DAY), metadata: {} }, over || {})],
    people: [{ id: 'row-kana', row_id: 'row-kana', user_id: null, name: 'Dr Kana Bellweather', phone: '', email: '', stage: 'warm', status: 'Chatting', wait: '', next: 'Send the link' }]
  });

  it('finds the phone behind a personal WhatsApp chat, saves it and reads the business chat with it in the same run', async () => {
    const w = makeWorld(noContact());
    const dtUrls = [];
    const inner = w.deps.doubletick.fetch;
    w.deps.doubletick.fetch = async (u) => { dtUrls.push(String(u)); return inner(u); };
    const out = await lr.runPipelineLiveRefresh(w.deps);
    expect(out.ok).toBe(true);
    expect(out.detail.contacts_found).toBe(1);
    expect(out.detail.contacts).toEqual({ candidates: 1, checked: 1, found: 1, names: ['Dr Kana Bellweather'] });
    const save = w.writes.find((x) => x.table === 'pipeline_people' && x.method === 'PATCH' && x.body.phone);
    expect(save.body.phone).toBe('+447700900555');
    expect(save.body.metadata.contact_found.phone_from).toBe('personal WhatsApp chat');
    expect(w.writes.find((x) => x.table === 'pipeline_events' && x.body[0].created_by === 'contact-lookup').body[0].kind).toBe('note');
    expect(dtUrls.some((u) => /customerNumber=447700900555/.test(u))).toBe(true);
    // The card write later in the run keeps what was found.
    const later = w.writes.filter((x) => x.table === 'pipeline_people' && x.method === 'PATCH' && x.body.metadata && x.body.metadata.live).pop();
    if (later) expect(later.body.metadata.contact_found.phone_from).toBe('personal WhatsApp chat');
  });

  it('remembers a doctor it found nothing for in its own run record, writes nothing on their row, and never fails the run', async () => {
    const w = makeWorld(noContact({ source_ref: '183920475529174@lid' }));
    const out = await lr.runPipelineLiveRefresh(w.deps);
    expect(out.ok).toBe(true);
    expect(out.detail.contacts_found).toBe(0);
    expect(Object.keys(out.detail.contacts_checked)).toEqual(['row-kana']);
    expect(w.writes.some((x) => x.table === 'pipeline_people' && x.body && (x.body.phone || x.body.email))).toBe(false);
    // The lookup's own Gmail search failing is a note, not a failed refresh.
    const broken = makeWorld(noContact({ source_ref: '183920475529174@lid' }));
    const list = broken.deps.gmail.users.messages.list;
    broken.deps.gmail.users.messages.list = async (p) => { if (/^from:"/.test(p.q)) throw new Error('gmail down'); return list(p); };
    const res = await lr.runPipelineLiveRefresh(broken.deps);
    expect(res.ok).toBe(true);
    expect(res.detail.contacts.checked).toBe(1);
  });
});

describe('runPipelineLiveRefresh', () => {
  it('reads every channel, updates the cards, makes a row for an app doctor, and records the run', async () => {
    const w = makeWorld();
    const out = await lr.runPipelineLiveRefresh(w.deps);
    expect(out.ok).toBe(true);
    expect(out.detail.people).toBe(2); // the unconfirmed email find is not refreshed
    expect(out.detail.checked).toBe(2);
    expect(out.detail.updated).toBe(2);
    expect(out.detail.sources.business_whatsapp).toBe(1);
    expect(out.detail.sources.email).toBe(1);
    expect(w.prompts).toHaveLength(2);
    const adaPatch = w.writes.find((x) => x.table === 'pipeline_people' && x.method === 'PATCH' && /row-ada/.test(x.query)).body;
    expect(adaPatch.status_note).toBe('Asked for news 2 Dec');
    expect(adaPatch.waiting_on_owner).toBe(true);
    expect(adaPatch.last_message_from).toBe('them');
    expect(adaPatch.last_message_snippet).toBe('Hi, any news on my CVs?');
    expect(adaPatch.metadata.live.prev.status_note).toBe('Sent 4 CVs 3 Oct');
    const made = w.writes.find((x) => x.table === 'pipeline_people' && x.method === 'POST').body[0];
    expect(made).toMatchObject({ name: 'Dr Ben Okoro', user_id: 'u9', source: 'app', stage: 'warm', next_step: 'Reply to them' });
    const events = w.writes.filter((x) => x.table === 'pipeline_events');
    expect(events).toHaveLength(2);
    expect(events[0].body[0].created_by).toBe('live-refresh');
    expect(events[0].body[0].kind).toBe('note');
    const sync = w.writes.filter((x) => x.table === 'pipeline_sync_state').pop().body[0];
    expect(sync.source).toBe('live_refresh');
    expect(sync.last_ok_at).toBe(iso(NOW));
    expect(sync.detail.last_full.updated).toBe(2);
    // Gmail was only ever listed and read.
    expect(w.gmailCalls.get).toEqual(['g1']);
  });

  it('costs no model call and no email read when nothing new was said', async () => {
    const first = makeWorld();
    await lr.runPipelineLiveRefresh(first.deps);
    const adaPatch = first.writes.find((x) => x.table === 'pipeline_people' && x.method === 'PATCH').body;
    const rows = [Object.assign({}, first.rows[0], adaPatch)];
    const second = makeWorld({ rows, people: [{ id: 'row-ada', row_id: 'row-ada', name: 'Dr Ada Obi', phone: '+447700900111', email: '', stage: 'warm' }], deps: { force: true } });
    const out = await lr.runPipelineLiveRefresh(second.deps);
    expect(second.prompts).toHaveLength(0);
    expect(out.detail.unchanged).toBe(1);
    expect(out.detail.updated).toBe(0);
    expect(second.writes.filter((x) => x.table === 'pipeline_events')).toHaveLength(0);
  });

  it('skips doctors checked in the last 6 hours unless forced, oldest check first', async () => {
    const rows = [{ id: 'row-ada', name: 'Dr Ada Obi', phone: '+447700900111', stage: 'warm', source: 'manual', metadata: { live: { checked_at: iso(NOW - 3600000), hash: 'zzz' } } }];
    const people = [{ id: 'row-ada', row_id: 'row-ada', name: 'Dr Ada Obi', phone: '+447700900111', email: '', stage: 'warm' }];
    const w = makeWorld({ rows, people });
    const out = await lr.runPipelineLiveRefresh(w.deps);
    expect(out.detail.due).toBe(0);
    expect(w.prompts).toHaveLength(0);
    const forced = makeWorld({ rows, people, deps: { force: true } });
    expect((await lr.runPipelineLiveRefresh(forced.deps)).detail.checked).toBe(1);
  });

  it('one doctor failing does not stop the rest, and the failure is reported', async () => {
    let n = 0;
    const w = makeWorld({ read: async () => { n++; if (n === 1) throw new Error('AI service error: overloaded'); return JSON.stringify({ status_note: 'ok', waiting_on_owner: false, wait_note: null, next_step: null, expected_start: null, why: 'x', confidence: 0.9 }); } });
    const out = await lr.runPipelineLiveRefresh(w.deps);
    expect(out.ok).toBe(true);
    expect(out.detail.errors).toBe(1);
    expect(out.detail.checked).toBe(1);
    const sync = w.writes.filter((x) => x.table === 'pipeline_sync_state').pop().body[0];
    expect(sync.last_error).toContain('1 doctor(s) could not be checked');
  });

  it('an unreadable model reply changes no notes and is tried again next time', async () => {
    const w = makeWorld({ read: async () => 'sorry, no JSON', people: [{ id: 'row-ada', row_id: 'row-ada', name: 'Dr Ada Obi', phone: '+447700900111', email: '', stage: 'warm' }] });
    await lr.runPipelineLiveRefresh(w.deps);
    const patch = w.writes.find((x) => x.table === 'pipeline_people' && x.method === 'PATCH').body;
    expect(patch.status_note).toBeUndefined();
    expect(patch.metadata.live.hash).toBeNull();
    expect(patch.last_message_from).toBe('them'); // the fact is still recorded
  });

  it('still works with no Gmail and no DoubleTick (personal WhatsApp + Zoom only)', async () => {
    const rows = [{ id: 'row-ada', name: 'Dr Ada Obi', stage: 'warm', source: 'whatsapp_personal', last_message_at: iso(NOW - DAY), last_message_from: 'them', last_message_snippet: 'ok',
      metadata: { wa_recent: [{ t: iso(NOW - DAY), from: 'them', text: 'Can you call me tomorrow?' }] } }];
    const w = makeWorld({ rows, people: [{ id: 'row-ada', row_id: 'row-ada', name: 'Dr Ada Obi', phone: '', email: '', stage: 'warm' }], deps: { gmail: null, doubletick: null } });
    const out = await lr.runPipelineLiveRefresh(w.deps);
    expect(out.detail.channels).toMatchObject({ email: false, business_whatsapp: false });
    expect(w.prompts[0]).toContain('Can you call me tomorrow?');
    expect(out.detail.updated).toBe(1);
  });

  it('records a failed run without throwing', async () => {
    const w = makeWorld({ deps: { loadBoard: async () => { throw new Error('db down'); } } });
    const out = await lr.runPipelineLiveRefresh(w.deps);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('db down');
    expect(w.writes.filter((x) => x.table === 'pipeline_sync_state').pop().body[0].last_error).toBe('db down');
  });

  it('refuses to write anywhere but the board tables', () => {
    expect(() => lr._guardedWrite(async () => ({}), 'registration_tasks', '', {})).toThrow(/may not write to registration_tasks/);
    expect(() => lr._guardedWrite(async () => ({}), 'incoming_email_todos', '', {})).toThrow();
    expect(lr.WRITABLE_TABLES).toEqual(['pipeline_people', 'pipeline_events', 'pipeline_sync_state']);
  });

  it('never calls a Gmail method that changes anything, and never sends WhatsApp', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib/pipeline-live-refresh.js'), 'utf8').replace(/\/\/.*$/gm, '');
    expect(src).not.toMatch(/\.(send|modify|trash|watch|insert|batchModify|delete)\s*\(/);
    expect(src).not.toMatch(/method:\s*'POST'[^}]*doubletick/i);
    expect(src).not.toContain('/whatsapp/message');
  });
});

// ── how the board shows it ──────────────────────────────────────────────────
describe('the board reads the live refresh', () => {
  const base = (row, extra) => Object.assign({
    pipeline_people: [row], pipeline_events: [], gp_applications: [], placements: [], registration_cases: [], user_profiles: [], career_contracts: [], career_roles: [],
    scheduled_calls: [], doubletick_messages: [], xero_invoices: [], email_contract_finds: [], pipeline_sync_state: [], income_expectations: [], nowMs: NOW, tz: 'Australia/Sydney'
  }, extra || {});
  const row = (o) => Object.assign({ id: 'r1', name: 'Dr Ada Obi', stage: 'matched', source: 'manual', created_at: iso(NOW - 40 * DAY), metadata: {} }, o || {});

  it('shows when and from where a card was updated', () => {
    const out = pipeline.buildPipelineBoard(base(row({ metadata: { live: { at: iso(NOW - DAY), checked_at: iso(NOW - 3600000), sources: { whatsapp: 2, email: 1, zoom: 0 }, why: 'WhatsApp 2 Dec: asked for a call' } } })));
    expect(out.people[0].live.label).toBe('Updated 2 Dec from WhatsApp, email');
    expect(out.people[0].live.why).toBe('WhatsApp 2 Dec: asked for a call');
    expect(pipeline.buildPipelineBoard(base(row())).people[0].live).toBeNull();
  });

  it('its own notes never count as the owner moving or answering', () => {
    const liveNote = [{ id: 'e1', person_id: 'r1', kind: 'note', text: 'Live update (status)', created_by: 'live-refresh', created_at: iso(NOW - 3600000) }];
    const stuck = pipeline.buildPipelineBoard(base(row(), { pipeline_events: liveNote })).people[0];
    expect(stuck.flag).toBe('amber');
    expect(stuck.wait).toContain('Nothing has moved for 40 days');
    const waiting = pipeline.buildPipelineBoard(base(row({ stage: 'warm', last_message_at: iso(NOW - DAY), last_message_from: 'them', last_message_snippet: 'Any news?' }), { pipeline_events: liveNote })).people[0];
    expect(waiting.flag).toBe('red');
  });

  it('a message that needs no reply does not turn the card red', () => {
    const r = row({ stage: 'warm', last_message_at: iso(NOW - DAY), last_message_from: 'them', last_message_snippet: 'Thanks so much!', metadata: { live: { no_reply_needed_at: iso(NOW - DAY) } } });
    expect(pipeline.buildPipelineBoard(base(r)).people[0].flag).toBe('');
    // A newer message from them is red again.
    const r2 = row({ stage: 'warm', last_message_at: iso(NOW - 13 * 3600000), last_message_from: 'them', last_message_snippet: 'Hello?', metadata: { live: { no_reply_needed_at: iso(NOW - DAY) } } });
    expect(pipeline.buildPipelineBoard(base(r2)).people[0].flag).toBe('red');
  });

  it('the header says when email, WhatsApp and Zoom were last read', () => {
    const never = pipeline.buildPipelineBoard(base(row())).freshness.live_refresh;
    expect(never).toMatchObject({ state: 'never', label: 'Email, WhatsApp and Zoom not read yet' });
    const ok = pipeline.buildPipelineBoard(base(row(), { pipeline_sync_state: [{ source: 'live_refresh', last_ok_at: iso(NOW - 2 * 3600000), detail: { last_full: { updated: 3 } } }] })).freshness.live_refresh;
    expect(ok).toMatchObject({ state: 'ok', label: 'Email, WhatsApp and Zoom read 2 h ago · 3 cards updated' });
    const late = pipeline.buildPipelineBoard(base(row(), { pipeline_sync_state: [{ source: 'live_refresh', last_ok_at: iso(NOW - 30 * 3600000), detail: {} }] })).freshness.live_refresh;
    expect(late.state).toBe('stale');
    expect(late.label).toContain('overdue');
    const err = pipeline.buildPipelineBoard(base(row(), { pipeline_sync_state: [{ source: 'live_refresh', last_error: 'db down' }] })).freshness.live_refresh;
    expect(err).toMatchObject({ state: 'error', label: 'Live refresh failing: db down' });
  });

  it('the forecast says a start date came from their messages until the owner saves it', () => {
    const doc = { id: 'p1', name: 'Dr A', stage: 'signed', expected_start: '2027-03-01', expected_start_basis: 'estimated', expected_start_set_by: 'live-refresh' };
    const f = forecast.buildIncomeForecast({ nowMs: NOW, tz: 'Australia/Sydney', connected: true, invoices: [], plans: [], people: [doc], expectations: [] });
    expect(f.doctors[0].start_label).toBe('Read from their messages (check it)');
    const mine = forecast.buildIncomeForecast({ nowMs: NOW, tz: 'Australia/Sydney', connected: true, invoices: [], plans: [], people: [Object.assign({}, doc, { expected_start_set_by: 'hello@x' })], expectations: [] });
    expect(mine.doctors[0].start_label).toBe('You set it (your estimate)');
  });
});

// ── wiring ──────────────────────────────────────────────────────────────────
describe('wiring', () => {
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const mod = fs.readFileSync(path.join(ROOT, 'js/ceo-pipeline.js'), 'utf8');

  it('runs every 12 hours on Vercel and is tracked by cron health with the same schedule', () => {
    const cron = vercel.crons.find((c) => c.path === '/api/cron/pipeline-refresh');
    expect(cron.schedule).toBe('5,20,35 8,20 * * *');
    expect(server).toContain("'pipeline-refresh': { schedule: '5,20,35 8,20 * * *', cadenceMinutes: 720 }");
    expect(server).toContain("pathname === '/api/cron/pipeline-refresh' && req.method === 'GET'");
  });
  it('the board button calls a CEO-only route, and the page shows the freshness line', () => {
    expect(mod).toContain("'/api/ceo/pipeline/refresh-now'");
    expect(server).toContain("pathname === '/api/ceo/pipeline/refresh-now' && req.method === 'POST'");
    expect(server).toMatch(/refresh-now' && req\.method === 'POST'\) \{[\s\S]{0,200}requireCeoSession\(req, res\)/);
    expect(mod).toContain('fresh(F.live_refresh)');
    expect(mod).toContain('p.live && p.live.label');
  });
  it('a hand edit of the notes is stamped so the refresh respects it', () => {
    expect(server).toContain('owner_edit_at: new Date().toISOString()');
  });
});

// ── payment holds (owner 9 Dec 2026) ────────────────────────────────────────
// Every name below is invented.
describe('payment holds read from the messages', () => {
  const UNTIL = 'she submits the comparability assessment';
  const QUOTE = 'Happy to pause the next instalment until she submits the comparability assessment';
  const reply = (pc, conf) => JSON.stringify({ status_note: 'Practice agreed to pause the plan 8 Dec', ball_with: 'nobody', waiting_on_owner: false, wait_note: null, next_step: null, expected_start: null, payment_change: pc, why: 'WhatsApp 8 Dec with the practice', confidence: conf == null ? 0.9 : conf });
  const HOLD = { type: 'hold', until: UNTIL, date: null, agreed_with: 'the practice', quote: QUOTE };
  const verdict = (pc, conf) => lr.parseVerdict(reply(pc, conf));
  const items = [{ ch: 'whatsapp_other', id: 'wao:1', at: NOW - DAY, from: 'other', who: 'Practice manager', text: QUOTE }];
  const ctx = (v, over) => Object.assign({ stage: 'signed', practice: 'Harbour Clinic', items, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: v }, over || {});
  const ownerHold = { until: 'AHPRA grants her registration', date: '2027-03-01', agreed_with: 'the practice', note: null, set_by: 'owner', set_at: iso(NOW - 3 * DAY), met_at: null, met_note: null };

  it('parseVerdict accepts a well-formed hold or resume and drops anything else', () => {
    expect(verdict(HOLD).payment_change).toEqual({ type: 'hold', until: UNTIL, date: null, agreed_with: 'the practice', quote: QUOTE });
    expect(verdict(Object.assign({}, HOLD, { date: '2027-02-12', until: 'until ' + UNTIL + '.' })).payment_change).toMatchObject({ until: UNTIL, date: '2027-02-12' });
    expect(verdict({ type: 'resume', until: '', date: null, agreed_with: null, quote: 'She submitted it this morning' }).payment_change).toMatchObject({ type: 'resume', quote: 'She submitted it this morning' });
    expect(verdict(null).payment_change).toBeNull();
    expect(verdict('hold').payment_change).toBeNull();
    expect(verdict(Object.assign({}, HOLD, { type: 'delay' })).payment_change).toBeNull();
    expect(verdict(Object.assign({}, HOLD, { until: 'ok' })).payment_change).toBeNull();
    expect(verdict(Object.assign({}, HOLD, { until: 'x'.repeat(121) })).payment_change).toBeNull();
    expect(verdict(Object.assign({}, HOLD, { quote: '  ' })).payment_change).toBeNull();
    expect(verdict(Object.assign({}, HOLD, { date: '2027-02-30' })).payment_change).toBeNull();
    expect(verdict(Object.assign({}, HOLD, { date: 'February' })).payment_change).toBeNull();
    // A reply from before this key existed still parses.
    expect(lr.parseVerdict('{"status_note":"x","waiting_on_owner":false,"confidence":0.9}').payment_change).toBeNull();
  });

  it('writes a hold at 0.75 or surer, and not below', () => {
    const sure = lr.planPatch({ id: 'r', metadata: { keep: 1 } }, ctx(verdict(HOLD, 0.75)));
    expect(sure.changed).toContain('payment_hold');
    expect(sure.patch.metadata.keep).toBe(1);
    expect(sure.patch.metadata.payment_hold).toEqual({ until: UNTIL, date: null, agreed_with: 'the practice', note: 'They said: "' + QUOTE + '"', set_by: 'live-refresh', set_at: iso(NOW), met_at: null, met_note: null });
    const unsure = lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(HOLD, 0.7)));
    expect(unsure.changed).not.toContain('payment_hold');
    expect(unsure.patch.metadata.payment_hold).toBeUndefined();
    // Any stage: a plan can run before the doctor has a start date.
    expect(lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(HOLD), { stage: 'matched' })).changed).toContain('payment_hold');
    // Never for the owner's family practice.
    expect(lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(HOLD), { practice: 'Halekulani Medical Centre' })).patch.metadata.payment_hold).toBeUndefined();
  });

  it('never overwrites a hold the owner set, and leaves one kept on another row alone', () => {
    const out = lr.planPatch({ id: 'r', metadata: { payment_hold: ownerHold } }, ctx(verdict(Object.assign({}, HOLD, { date: '2027-06-01' }))));
    expect(out.patch.metadata.payment_hold).toEqual(ownerHold);
    expect(out.changed).not.toContain('payment_hold');
    const other = lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(HOLD), { holdElsewhere: ownerHold }));
    expect(other.patch.metadata.payment_hold).toBeUndefined();
    expect(other.changed).not.toContain('payment_hold');
  });

  it('replaces its own earlier reading only when it now says something different, keeping the old one', () => {
    const first = lr.planPatch({ id: 'r', metadata: {} }, ctx(verdict(HOLD)));
    const mine = first.patch.metadata;
    const same = lr.planPatch({ id: 'r', metadata: mine }, ctx(verdict(Object.assign({}, HOLD, { until: 'the comparability assessment is submitted' }))));
    expect(same.changed).not.toContain('payment_hold'); // same words quoted, same date
    const dated = lr.planPatch({ id: 'r', metadata: mine }, ctx(verdict(Object.assign({}, HOLD, { date: '2027-02-12' }))));
    expect(dated.changed).toContain('payment_hold');
    expect(dated.patch.metadata.payment_hold.date).toBe('2027-02-12');
    expect(dated.patch.metadata.live.prev.payment_hold).toMatchObject({ until: UNTIL, date: null, set_by: 'live-refresh' });
  });

  it('does not put back a hold the owner removed from the same words', () => {
    const gone = { payment_hold_dismissed: { until: UNTIL, note: 'They said: "' + QUOTE + '"', at: iso(NOW - HOUR()) } };
    expect(lr.planPatch({ id: 'r', metadata: gone }, ctx(verdict(HOLD))).patch.metadata.payment_hold).toBeUndefined();
    // Something new was said after the removal, in different words: allowed.
    const later = [{ ch: 'whatsapp_other', id: 'wao:2', at: NOW - 60000, from: 'other', who: 'Practice manager', text: 'Let us wait for her visa grant instead' }];
    const fresh = lr.planPatch({ id: 'r', metadata: gone }, ctx(verdict({ type: 'hold', until: 'her visa is granted', date: null, agreed_with: 'the practice', quote: 'Let us wait for her visa grant instead' }), { items: later }));
    expect(fresh.patch.metadata.payment_hold).toMatchObject({ until: 'her visa is granted', set_by: 'live-refresh' });
    expect(fresh.patch.metadata.payment_hold_dismissed).toBeUndefined();
  });

  it('resume marks a hold that is on as ended, whoever set it, and never deletes it', () => {
    const v = verdict({ type: 'resume', until: UNTIL, date: null, agreed_with: null, quote: 'She submitted the assessment this morning' });
    const out = lr.planPatch({ id: 'r', metadata: { payment_hold: ownerHold } }, ctx(v));
    expect(out.changed).toContain('payment_hold_met');
    expect(out.patch.metadata.payment_hold).toMatchObject({ until: ownerHold.until, set_by: 'owner', met_at: iso(NOW), met_note: 'They said: "She submitted the assessment this morning"' });
    expect(out.patch.metadata.live.prev.payment_hold.met_at).toBeNull();
    // Not sure enough, no hold on file, or already ended: nothing happens.
    expect(lr.planPatch({ id: 'r', metadata: { payment_hold: ownerHold } }, ctx(lr.parseVerdict(reply({ type: 'resume', until: '', date: null, agreed_with: null, quote: 'submitted' }, 0.7)))).changed).not.toContain('payment_hold_met');
    expect(lr.planPatch({ id: 'r', metadata: {} }, ctx(v)).patch.metadata.payment_hold).toBeUndefined();
    const ended = Object.assign({}, ownerHold, { met_at: iso(NOW - DAY) });
    expect(lr.planPatch({ id: 'r', metadata: { payment_hold: ended } }, ctx(v)).patch.metadata.payment_hold.met_at).toBe(iso(NOW - DAY));
  });

  it('the prompt shows the hold on file and the rules for changing it', () => {
    const card = { name: 'Dr Nora Vale', stage: 'signed', practice: 'Harbour Clinic', status: 'x', wait: '', next: '', money: 'Payment plan 4 of 6 paid, next instalment on hold until ' + UNTIL };
    const p = lr.buildPrompt(card, { metadata: { payment_hold: ownerHold } }, items, { nowMs: NOW, tz: 'Australia/Sydney' });
    expect(p).toContain('Payment hold on file: on hold until AHPRA grants her registration, about 1 Mar 2027, agreed with the practice (set by Khaleed). Still on.');
    expect(p).toContain('Personal WhatsApp, another chat (not with the doctor) | other | Practice manager');
    const read = lr.buildPrompt(card, { metadata: { payment_hold: Object.assign({}, ownerHold, { set_by: 'live-refresh', date: null }) } }, items, { nowMs: NOW, tz: 'Australia/Sydney' });
    expect(read).toContain('no date known');
    expect(read).toContain('Khaleed has not confirmed it');
    expect(lr.buildPrompt(card, { metadata: { payment_hold: Object.assign({}, ownerHold, { met_at: iso(NOW - DAY) }) } }, items, { nowMs: NOW, tz: 'Australia/Sydney' })).toContain('Payment hold on file: ENDED on');
    // One kept on another row of the same person is still shown.
    expect(lr.buildPrompt(card, { metadata: {} }, items, { nowMs: NOW, tz: 'Australia/Sydney', paymentHold: ownerHold })).toContain('Payment hold on file: on hold until AHPRA grants her registration');
    expect(lr.buildPrompt(card, { metadata: {} }, items, { nowMs: NOW, tz: 'Australia/Sydney' })).not.toContain('Payment hold on file');
    expect(lr.SYSTEM_PROMPT).toContain('"payment_change": null|{"type": "hold"|"resume"');
    expect(lr.SYSTEM_PROMPT).toContain('A request to delay that GP Link has not yet agreed to is NOT a hold');
    expect(lr.SYSTEM_PROMPT).toContain('With no hold on file, never "resume"');
    expect(lr.SYSTEM_PROMPT).toContain('Never a payment_change for Halekulani Medical Centre');
    expect(lr.SYSTEM_PROMPT).not.toMatch(/[—–]/);
  });

  it('names the change in plain words in the card history', () => {
    expect(lr.eventText(['payment_hold'], verdict(HOLD))).toBe('Live update (payment put on hold until ' + UNTIL + '): WhatsApp 8 Dec with the practice');
    expect(lr.eventText(['payment_hold_met'], verdict({ type: 'resume', until: '', date: null, agreed_with: null, quote: 'done' }))).toContain('Live update (payment hold ended)');
  });
});

describe('conversations with a practice that name the doctor', () => {
  const since = NOW - 45 * DAY;
  const people = [{ name: 'Dr Nora Valerian' }, { name: 'Dr Imre Solt' }, { name: 'Dr Petra Solt' }, { name: 'Dr Ada Obi' }];
  const counts = lr.nameCounts(people);
  const practiceRow = { id: 'row-pm', name: 'Maren (Harbour Clinic)', source: 'whatsapp_personal', metadata: { wa_recent: [
    { t: iso(NOW - 6 * DAY), from: 'them', text: 'Morning, did the invoice go to accounts?' },
    { t: iso(NOW - 2 * DAY), from: 'them', text: 'Can we delay Dr Valerian\'s next instalment until she submits the comparability assessment?' },
    { t: iso(NOW - 2 * DAY + 60000), from: 'me', text: 'Yes, that is fine. We will pause it until then.' },
    { t: iso(NOW - DAY), from: 'them', text: 'Thank you' }
  ] } };
  const ownRow = { id: 'row-nora', name: 'Dr Nora Valerian', source: 'whatsapp_personal', metadata: { wa_recent: [{ t: iso(NOW - 3 * DAY), from: 'them', text: 'Dr Valerian here, still studying' }] } };

  it('only words that point at one doctor on the board are searched for', () => {
    expect(lr.mentionWords('Dr Nora Valerian', counts)).toEqual(['valerian']); // "nora" is too short on its own
    expect(lr.mentionWords('Dr Imre Solt', counts)).toEqual([]);             // two Solts, and "imre" is short
    expect(lr.mentionWords('Dr Ada Obi', counts)).toEqual([]);
    expect(lr.mentionWords('Valerian', counts)).toEqual([]);
  });

  it('reads Khaleed\'s other personal WhatsApp chats from just before the first mention, never as the doctor', () => {
    const got = lr.sideWhatsappItems([practiceRow, ownRow, { id: 'x', name: 'Someone', source: 'whatsapp_personal', metadata: { wa_recent: [{ t: iso(NOW - DAY), from: 'them', text: 'unrelated' }] } }], [ownRow], ['valerian'], since);
    expect(got.map((i) => i.from + ':' + i.text.slice(0, 12))).toEqual(['other:Morning, did', 'other:Can we delay', 'me:Yes, that is', 'other:Thank you']);
    expect(got.every((i) => i.ch === 'whatsapp_other')).toBe(true);
    expect(got[1].who).toBe('Maren (Harbour Clinic) (not the doctor)');
    expect(got[2].who).toBe('Khaleed, in his chat with Maren (Harbour Clinic)');
    expect(lr.sideWhatsappItems([practiceRow], [], [], since)).toEqual([]);
    // It is never taken for the last message with the doctor.
    const patch = lr.planPatch({ id: 'r', metadata: {} }, { stage: 'signed', items: got, hash: 'h', counts: {}, nowMs: NOW, ownerTouchAt: NaN, verdict: null });
    expect(patch.patch.last_message_at).toBeUndefined();
  });

  it('reads a Zoom summary of a call without the doctor when it names them, and inbound business WhatsApp from another number', () => {
    const calls = [
      { id: 'z1', user_id: null, invitee_email: 'maren@harbour.example', meeting_kind: 'meeting', practice_name: 'Harbour Clinic', completed_at: iso(NOW - DAY), summary_saved_at: iso(NOW - DAY), meeting_summary_raw: { summary_overview: 'Agreed to pause Dr Valerian\'s payment plan until the assessment is in.', next_steps: ['Khaleed to update the invoice'] } },
      { id: 'z2', user_id: null, completed_at: iso(NOW - DAY), meeting_summary_raw: { summary_overview: 'A call about somebody else.' } }
    ];
    const z = lr.sideZoomItems(calls, { name: 'Dr Nora Valerian' }, ['valerian'], since);
    expect(z).toHaveLength(1);
    expect(z[0]).toMatchObject({ ch: 'zoom', from: 'other', who: 'Zoom meeting summary with Harbour Clinic (a call without the doctor that mentions them)' });
    expect(z[0].text).toContain('Agreed to pause');
    const dt = lr.sideDoubleTickItems([
      { id: 'd1', from_phone: '+61400000001', contact_name: 'Maren', message_body: 'Re Dr Valerian: pausing is fine with us', direction: 'inbound', created_at: iso(NOW - DAY) },
      { id: 'd2', from_phone: '+447700900222', message_body: 'Valerian here', direction: 'inbound', created_at: iso(NOW - DAY) }
    ], { phone: '+44 7700 900222' }, ['valerian'], since);
    expect(dt.map((i) => i.id)).toEqual(['dto:d1']);
    expect(dt[0]).toMatchObject({ ch: 'business_whatsapp_other', from: 'other', who: 'Maren (not the doctor)' });
  });

  it('the email search adds "Dr Surname" only as one more exact phrase', () => {
    const q = lr.buildGmailQuery({ name: 'Dr Nora Valerian', email: 'nora@example.com', extra_phrases: ['Dr Valerian', 'x', 'Dr "Valerian"'] }, 45);
    expect(q).toContain('"Nora Valerian" "Dr Valerian"}');
    expect(q).toContain('newer_than:45d');
    expect(q.match(/"Dr Valerian"/g)).toHaveLength(1);
  });

  it('end to end: an agreement in the practice manager\'s chat puts the doctor\'s payment on hold', async () => {
    const rows = [
      { id: 'row-nora', name: 'Dr Nora Valerian', phone: '', email: null, user_id: null, stage: 'signed', source: 'manual', practice_name: 'Harbour Clinic', status_note: 'On a payment plan', next_step: 'Keep registration moving', waiting_on_owner: false, updated_at: iso(NOW - 7 * DAY), metadata: {} },
      practiceRow
    ];
    const boardPeople = [
      { id: 'row-nora', row_id: 'row-nora', user_id: null, name: 'Dr Nora Valerian', phone: '', email: '', stage: 'signed', practice: 'Harbour Clinic', status: 'On a payment plan', wait: '', next: 'Keep registration moving', money: 'Payment plan 4 of 6 paid' },
      { id: 'row-pm', row_id: 'row-pm', user_id: null, name: 'Maren (Harbour Clinic)', phone: '', email: '', stage: 'warm', status: 'Only in your WhatsApp', wait: '', next: 'Follow up' }
    ];
    const prompts = [];
    const read = async (text) => {
      prompts.push(text);
      const about = /Doctor: Dr Nora Valerian/.test(text);
      return JSON.stringify({ status_note: about ? 'Practice agreed 1 Dec to pause the plan' : null, ball_with: 'nobody', waiting_on_owner: false, wait_note: null, next_step: null, expected_start: null,
        payment_change: about ? { type: 'hold', until: 'she submits the comparability assessment', date: null, agreed_with: 'the practice', quote: 'Yes, that is fine. We will pause it until then.' } : null, why: 'WhatsApp with the practice', confidence: 0.9 });
    };
    const w = makeWorld({ rows, people: boardPeople, read, deps: { gmail: null, doubletick: null, onlyIds: ['row-nora'] } });
    const out = await lr.runPipelineLiveRefresh(w.deps);
    expect(out.ok).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Can we delay Dr Valerian\'s next instalment');
    expect(prompts[0]).toContain('me | Khaleed, in his chat with Maren (Harbour Clinic)');
    const patch = w.writes.find((x) => x.table === 'pipeline_people' && x.method === 'PATCH' && /row-nora/.test(x.query)).body;
    expect(patch.metadata.payment_hold).toMatchObject({ until: 'she submits the comparability assessment', set_by: 'live-refresh', agreed_with: 'the practice', met_at: null });
    expect(patch.last_message_at).toBeUndefined();
    const ev = w.writes.find((x) => x.table === 'pipeline_events').body[0];
    expect(ev.text).toContain('payment put on hold until she submits the comparability assessment');
    expect(ev.created_by).toBe('live-refresh');
  });
});
