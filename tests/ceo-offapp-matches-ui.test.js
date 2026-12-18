// "Doctors not on the app" — the staff side of off-app practice matches
// (js/ceo-ats-offapp.js), on the CEO dashboard's Matching tab and lead drawer.
//
// Staff match a doctor with NO app account to up to five open jobs; the server
// makes a private link per practice and the doctor taps Accept / Not for me.
//
// js/ceo-ats-offapp.js is a classic <script>. Like tests/matching-board-ui.test.js
// it is run here with node:vm against the REAL js/ceo-ats-shared.js, so
// window.ATS.esc / escAttr / emptyHtml are the real implementations. This repo
// has no jsdom: the "document" is a small stand-in that records listeners and
// serves elements by id, which is enough to drive the delegated click handler.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const sharedSrc = read('js/ceo-ats-shared.js');
const offappSrc = read('js/ceo-ats-offapp.js');
const matchingSrc = read('js/ceo-ats-matching.js');
const leadsSrc = read('js/ceo-ats-leads.js');
const ceoHtml = read('pages/ceo-dashboard.html');

function fakeEl(id) {
  return {
    id, value: '', checked: false, disabled: false, textContent: '', innerHTML: '', scrollTop: 0,
    style: {}, attrs: {},
    classList: { add() {}, remove() {} },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    focus() {}, scrollIntoView() {},
  };
}

// A sandboxed "browser" with a recording document and a stubbed fetch.
function load(opts = {}) {
  const listeners = [];
  const els = {};
  const calls = [];
  const toasts = [];
  const doc = {
    readyState: 'complete',
    getElementById: (id) => els[id] || null,
    querySelectorAll: () => [],
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    activeElement: null,
  };
  const respond = opts.respond || (() => ({ ok: true }));
  const sandbox = {
    window: { showToast: (msg, type) => toasts.push({ msg, type }), confirm: () => true },
    document: doc,
    console, setTimeout, clearTimeout,
    location: { hash: '' },
    history: { replaceState: () => {} },
    fetch: (url, init) => {
      const call = { url, method: (init && init.method) || 'GET', body: init && init.body ? JSON.parse(init.body) : undefined };
      calls.push(call);
      return Promise.resolve({ json: () => Promise.resolve(respond(call)) });
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(sharedSrc, sandbox, { filename: 'ceo-ats-shared.js' });
  vm.runInContext(offappSrc, sandbox, { filename: 'ceo-ats-offapp.js' });
  const click = (attrs) => {
    const hit = { disabled: false, getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null) };
    const target = { closest: (sel) => (sel === '[data-offapp-act]' ? hit : null) };
    listeners.filter((l) => l.type === 'click').forEach((l) => l.fn({ target }));
  };
  return { sandbox, O: sandbox.window.ATSOffapp, A: sandbox.window.ATS, listeners, els, calls, toasts, click, el: (id) => (els[id] = els[id] || fakeEl(id)) };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

const NOW = Date.parse('2026-12-14T10:00:00Z');
const FUTURE = '2026-12-21T10:00:00Z';
const PAST = '2026-12-10T10:00:00Z';
const match = (over = {}) => ({
  id: 'm1', link: 'https://www.mygplink.com.au/m/tok123', doctor_name: 'Dr Amina Khan', doctor_email: 'amina@example.com',
  doctor_phone: '+447700900123', enquiry_id: 'enq-1', career_role_id: 101, practice: 'Riverside Family Practice', role: 'VR GP',
  status: 'sent', created_by: 'owner@example.com', created_at: '2026-12-13T10:00:00Z', expires_at: FUTURE,
  email_sent_at: '2026-12-13T10:00:05Z', first_viewed_at: null, last_viewed_at: null, view_count: 0,
  responded_at: null, decline_reason: null, user_id: null, application_id: null, ...over,
});
const JOBS = [
  { id: 101, title: 'VR GP', practice_name: 'Riverside Family Practice', suburb: 'Forest Lake', city: 'Brisbane', state: 'QLD', status: 'open', approval_status: 'approved' },
  { id: 102, title: 'General Practitioner', practice_name: 'Harbour Medical', suburb: 'Manly', city: 'Sydney', state: 'NSW', status: 'open', approval_status: 'approved' },
  { id: 103, title: 'GP (mixed billing)', practice_name: 'Riverside Skin Clinic', suburb: 'Parramatta', city: 'Sydney', state: 'NSW', status: 'open', approval_status: 'approved' },
  { id: 104, title: 'VR GP', practice_name: 'Closed Clinic', suburb: 'Perth', state: 'WA', status: 'closed', approval_status: 'approved' },
  { id: 105, title: 'VR GP', practice_name: 'Pending Clinic', suburb: 'Hobart', state: 'TAS', status: 'open', approval_status: 'pending' },
  { id: 106, title: 'VR GP', practice_name: 'Filled Clinic', suburb: 'Darwin', state: 'NT', status: 'filled', approval_status: 'approved' },
];
const XSS = '<img src=x onerror=alert(1)>"\'';

let O;
beforeAll(() => { O = load().O; });

describe('module surface', () => {
  it('exposes the entry points the Matching board and the lead drawer call', () => {
    ['openMatchModal', 'renderPanel', 'statusLabel', 'leadSectionHtml', 'mountLeadSections', 'refresh']
      .forEach((k) => expect(typeof O[k], k).toBe('function'));
  });

  it('does nothing (and does not throw) when window.ATS is missing', () => {
    const sandbox = { window: {}, document: { addEventListener: () => { throw new Error('should not wire'); } }, console };
    vm.createContext(sandbox);
    vm.runInContext(offappSrc, sandbox);
    expect(sandbox.window.ATSOffapp).toBeUndefined();
  });
});

describe('status labels', () => {
  it('Sent until the doctor opens the link', () => {
    expect(O.statusLabel(match(), NOW)).toBe('Sent');
    expect(O.statusInfo(match(), NOW).detail).toBe('not opened yet');
  });

  it('Opened once first_viewed_at is set and it is still waiting, with how often and when', () => {
    const m = match({ first_viewed_at: '2026-12-13T12:00:00Z', last_viewed_at: '2026-12-14T08:00:00Z', view_count: 3 });
    const s = O.statusInfo(m, NOW);
    expect(s.label).toBe('Opened');
    expect(s.key).toBe('opened');
    expect(s.detail).toMatch(/^opened 3 times, last .+/);
    expect(O.statusInfo(match({ first_viewed_at: PAST, view_count: 1 }), NOW).detail).toMatch(/^opened once/);
  });

  it('an answered match is never "Opened", however many views it has', () => {
    const viewed = { first_viewed_at: PAST, view_count: 4 };
    expect(O.statusLabel(match({ status: 'accepted', ...viewed }), NOW)).toBe('Accepted');
    expect(O.statusLabel(match({ status: 'declined', ...viewed }), NOW)).toBe('Declined');
    expect(O.statusLabel(match({ status: 'cancelled', ...viewed }), NOW)).toBe('Cancelled');
  });

  it('Declined carries the doctor\'s reason', () => {
    expect(O.statusInfo(match({ status: 'declined', decline_reason: 'Too far from family' }), NOW).detail).toBe('Too far from family');
  });

  it('Timed out for status expired, and for a sent link whose hold date has passed', () => {
    expect(O.statusLabel(match({ status: 'expired' }), NOW)).toBe('Timed out');
    expect(O.statusLabel(match({ status: 'sent', expires_at: PAST }), NOW)).toBe('Timed out');
    expect(O.statusLabel(match({ status: 'sent', expires_at: PAST, first_viewed_at: PAST }), NOW)).toBe('Timed out');
    expect(O.statusLabel(match({ status: 'sent', expires_at: FUTURE }), NOW)).toBe('Sent');
  });

  it('never shows a technical word for "expired"', () => {
    expect(O.matchRowHtml(match({ status: 'expired' }), null, NOW)).not.toMatch(/expired/i);
  });
});

describe('row actions per status', () => {
  const ALL = ['copy', 'resend', 'extend', 'cancel'];
  it('a waiting or timed-out link can be copied, re-sent, extended and cancelled', () => {
    const sentWa = { whatsapp_sent_at: '2026-12-13T10:00:06Z' };
    expect(Array.from(O.rowActions(match(sentWa), NOW))).toEqual(ALL);
    expect(Array.from(O.rowActions(match({ first_viewed_at: PAST, ...sentWa }), NOW))).toEqual(ALL);
    expect(Array.from(O.rowActions(match({ status: 'expired' }), NOW))).toEqual(ALL);
  });

  it('"Send WhatsApp" shows only on an open link, with a phone, that has not gone out on WhatsApp', () => {
    const WITH_WA = ['copy', 'whatsapp', 'resend', 'extend', 'cancel'];
    expect(Array.from(O.rowActions(match(), NOW))).toEqual(WITH_WA);
    expect(Array.from(O.rowActions(match({ first_viewed_at: PAST }), NOW))).toEqual(WITH_WA);
    expect(O.matchRowHtml(match(), null, NOW)).toContain('data-offapp-act="whatsapp" data-id="m1"');
    expect(O.matchRowHtml(match(), null, NOW)).toContain('>Send WhatsApp<');
    // Already sent, no phone, or timed out: no button.
    expect(Array.from(O.rowActions(match({ whatsapp_sent_at: '2026-12-13T10:00:06Z' }), NOW))).toEqual(ALL);
    expect(Array.from(O.rowActions(match({ doctor_phone: '' }), NOW))).toEqual(ALL);
    expect(Array.from(O.rowActions(match({ doctor_phone: null }), NOW))).toEqual(ALL);
    expect(Array.from(O.rowActions(match({ status: 'expired' }), NOW))).toEqual(ALL);
    expect(O.matchRowHtml(match({ status: 'accepted' }), null, NOW)).not.toContain('Send WhatsApp');
    // The click is wired to the row action.
    expect(offappSrc).toContain("if (act === 'copy' || act === 'whatsapp' || act === 'resend' || act === 'extend' || act === 'cancel') { onRowAction(act, id, hit); return; }");
  });

  it('accepted, declined and cancelled rows get no buttons', () => {
    ['accepted', 'declined', 'cancelled'].forEach((status) => {
      expect(Array.from(O.rowActions(match({ status }), NOW)), status).toEqual([]);
      expect(O.matchRowHtml(match({ status }), null, NOW), status).not.toContain('data-offapp-act=');
    });
  });

  it('the row renders one button per action, each carrying the match id', () => {
    const html = O.matchRowHtml(match({ id: 'abc-9' }), null, NOW);
    ALL.forEach((a) => expect(html).toContain('data-offapp-act="' + a + '" data-id="abc-9"'));
    expect(html).toContain('Copy link');
    expect(html).toContain('Resend email');
    expect(html).toContain('Give more time');
    expect(html).toContain('>Cancel<');
  });

  it('an accepted row points staff at the candidate card instead', () => {
    expect(O.matchRowHtml(match({ status: 'accepted' }), null, NOW)).toContain('Now in Candidates. Submit to practice from their card.');
  });

  it('while one row is busy its POST buttons are disabled (Copy link stays live)', () => {
    const html = O.matchRowHtml(match({ id: 'b1' }), 'b1', NOW);
    expect(html).toMatch(/data-offapp-act="resend" data-id="b1" disabled/);
    expect(html).toMatch(/data-offapp-act="extend" data-id="b1" disabled/);
    expect(html).toMatch(/data-offapp-act="cancel" data-id="b1" disabled/);
    expect(html).not.toMatch(/data-offapp-act="copy" data-id="b1" disabled/);
    expect(O.matchRowHtml(match({ id: 'b2' }), 'b1', NOW)).not.toContain(' disabled');
  });
});

describe('panel', () => {
  const list = [
    match({ id: 'a' }),
    match({ id: 'b', first_viewed_at: PAST, view_count: 2 }),
    match({ id: 'c', status: 'accepted' }),
    match({ id: 'd', status: 'declined', decline_reason: 'Not ready to move' }),
    match({ id: 'e', status: 'expired' }),
    match({ id: 'f', status: 'cancelled' }),
  ];

  it('filters: All / Waiting (sent + opened) / Accepted / Declined', () => {
    const ids = (f) => Array.from(O.filterMatches(list, f, NOW)).map((m) => m.id);
    expect(ids('all')).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(ids('waiting')).toEqual(['a', 'b']);
    expect(ids('accepted')).toEqual(['c']);
    expect(ids('declined')).toEqual(['d']);
    expect({ ...O.countMatches(list, NOW) }).toEqual({ all: 6, waiting: 2, accepted: 1, declined: 1 });
  });

  it('expanded: header button, four filter chips with counts, and the table', () => {
    const html = O.panelHtml({ matches: list, filter: 'all', collapsed: false }, NOW);
    expect(html).toContain('Doctors not on the app');
    expect(html).toContain('＋ Match a doctor who isn’t on the app');
    expect(html).toContain('data-offapp-act="open"');
    expect(html).toMatch(/data-offapp-act="filter" data-id="all">All 6</);
    expect(html).toMatch(/data-offapp-act="filter" data-id="waiting">Waiting 2</);
    expect(html).toMatch(/data-offapp-act="filter" data-id="accepted">Accepted 1</);
    expect(html).toMatch(/data-offapp-act="filter" data-id="declined">Declined 1</);
    expect(html).toContain('<th>Held until</th>');
    expect((html.match(/<tr>/g) || []).length).toBe(1 + list.length);
    expect(html).toContain('Not ready to move');
  });

  it('collapsed: one bar with the counts and the button, no table', () => {
    const html = O.panelHtml({ matches: list, filter: 'all', collapsed: true }, NOW);
    expect(html).toContain('2 waiting · 1 accepted · 1 declined');
    expect(html).toContain('data-offapp-act="open"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('<table');
  });

  it('empty state explains the feature in one sentence', () => {
    const html = O.panelHtml({ matches: [], filter: 'all', collapsed: false }, NOW);
    expect(html).toContain('Send a doctor who has no app account a private link to a practice.');
    expect(html).not.toContain('<table');
  });

  it('loading and failed states never render a table of nothing', () => {
    expect(O.panelHtml({ matches: null, collapsed: false }, NOW)).toContain('Loading');
    expect(O.panelHtml({ matches: null, error: true, collapsed: false }, NOW)).toContain('Could not load these matches');
  });

  it('remembers the collapsed state in sessionStorage, not localStorage', () => {
    expect(offappSrc).toContain("window.sessionStorage.setItem(COLLAPSE_KEY");
    expect(offappSrc).not.toContain('localStorage');
  });
});

describe('job picker', () => {
  it('only OPEN, approved jobs can be picked', () => {
    expect(Array.from(O.openJobs(JOBS)).map((j) => j.id)).toEqual([101, 102, 103]);
  });

  it('search matches practice, role, suburb and state, case-insensitively', () => {
    const ids = (q) => Array.from(O.filterJobs(O.openJobs(JOBS), q)).map((j) => j.id);
    expect(ids('riverside')).toEqual([101, 103]);
    expect(ids('HARBOUR')).toEqual([102]);
    expect(ids('mixed billing')).toEqual([103]);
    expect(ids('manly')).toEqual([102]);
    expect(ids('nsw')).toEqual([102, 103]);
    expect(ids('')).toEqual([101, 102, 103]);
    expect(ids('nowhere')).toEqual([]);
  });

  it('every word typed must match (tokens, any order, across fields)', () => {
    const ids = (q) => Array.from(O.filterJobs(O.openJobs(JOBS), q)).map((j) => j.id);
    expect(ids('riverside nsw')).toEqual([103]);
    expect(ids('qld vr riverside')).toEqual([101]);
    expect(ids('riverside wa')).toEqual([]);
  });

  it('ticking stops at five and says so; unticking always works', () => {
    let sel = [];
    [1, 2, 3, 4, 5].forEach((id) => { sel = O.toggleJob(sel, id).selected; });
    expect(Array.from(sel)).toEqual(['1', '2', '3', '4', '5']);
    const sixth = O.toggleJob(sel, 6);
    expect(sixth.limited).toBe(true);
    expect(Array.from(sixth.selected)).toEqual(['1', '2', '3', '4', '5']);
    const off = O.toggleJob(sel, 3);
    expect(off.limited).toBe(false);
    expect(Array.from(off.selected)).toEqual(['1', '2', '4', '5']);
  });

  it('the list ticks the chosen rows, and the chips can each be removed', () => {
    const list = O.jobListHtml(O.openJobs(JOBS), ['102'], '', 'ready');
    expect(list).toMatch(/class="ats-offapp-job on" data-offapp-act="job-toggle" data-id="102" aria-pressed="true"/);
    expect(list).toMatch(/class="ats-offapp-job" data-offapp-act="job-toggle" data-id="101" aria-pressed="false"/);
    expect(list).toContain('Forest Lake, QLD');
    const chips = O.chipsHtml(O.openJobs(JOBS), ['102']);
    expect(chips).toContain('Harbour Medical');
    expect(chips).toContain('data-offapp-act="job-remove" data-id="102"');
    expect(chips).toContain('1 of 5 chosen');
  });

  it('plain-words states: loading, failed, none open, no search hits', () => {
    expect(O.jobListHtml(null, [], '', 'loading')).toContain('Loading open jobs');
    expect(O.jobListHtml(null, [], '', 'error')).toContain('Could not load the open jobs');
    expect(O.jobListHtml([], [], '', 'ready')).toContain('There are no open jobs');
    expect(O.jobListHtml(O.openJobs(JOBS), [], 'zzz', 'ready')).toContain('No open jobs match');
  });

  it('uses the Jobs tab\'s own endpoint, not a new one', () => {
    expect(offappSrc).toContain("var JOBS_PATH = '/api/ats/jobs?status=open';");
  });
});

describe('request body', () => {
  const form = (over = {}) => ({
    name: ' Dr Amina Khan ', email: ' Amina@Example.com ', phone: ' +447700900123 ', enquiry_id: 'enq-1',
    job_ids: ['101', '102'], note: ' Thought of you for this one. ', send_email: true, send_whatsapp: false, ...over,
  });

  it('builds exactly the contract body, trimmed', () => {
    const r = O.buildRequest(form());
    expect(r.ok).toBe(true);
    expect(JSON.parse(JSON.stringify(r.body))).toEqual({
      doctor: { name: 'Dr Amina Khan', email: 'amina@example.com', phone: '+447700900123' },
      career_role_ids: [101, 102],
      send_email: true,
      send_whatsapp: false,
      enquiry_id: 'enq-1',
      note: 'Thought of you for this one.',
    });
  });

  it('leaves out enquiry_id and note when there is none, and de-dupes jobs', () => {
    const r = O.buildRequest(form({ enquiry_id: '', note: '  ', job_ids: [101, '101', 102] }));
    expect(r.ok).toBe(true);
    expect('enquiry_id' in r.body).toBe(false);
    expect('note' in r.body).toBe(false);
    expect(Array.from(r.body.career_role_ids)).toEqual([101, 102]);
  });

  it('needs a name, a valid email and at least one job', () => {
    expect(O.buildRequest(form({ name: '  ' }))).toMatchObject({ ok: false, field: 'name' });
    expect(O.buildRequest(form({ email: '' }))).toMatchObject({ ok: false, field: 'email' });
    expect(O.buildRequest(form({ job_ids: [] }))).toMatchObject({ ok: false, field: 'jobs' });
  });

  it('email validation', () => {
    ['a@b.co', 'first.last+tag@nhs.net', ' padded@example.com '].forEach((e) => expect(O.isValidEmail(e), e).toBe(true));
    ['', 'plain', 'a@b', 'a b@c.com', '@example.com', 'a@.c', 'a@@b.com'].forEach((e) => {
      expect(O.isValidEmail(e), e).toBe(false);
      if (e) expect(O.buildRequest(form({ email: e })), e).toMatchObject({ ok: false, field: 'email' });
    });
  });

  it('refuses more than five jobs', () => {
    expect(O.MAX_JOBS).toBe(5);
    expect(O.buildRequest(form({ job_ids: [1, 2, 3, 4, 5] })).ok).toBe(true);
    const r = O.buildRequest(form({ job_ids: [1, 2, 3, 4, 5, 6] }));
    expect(r).toMatchObject({ ok: false, field: 'jobs' });
    expect(r.message).toContain('5 practices');
  });

  it('refuses a note over 300 characters, and WhatsApp without a phone number', () => {
    expect(O.NOTE_MAX).toBe(300);
    expect(O.buildRequest(form({ note: 'x'.repeat(300) })).ok).toBe(true);
    expect(O.buildRequest(form({ note: 'x'.repeat(301) }))).toMatchObject({ ok: false, field: 'note' });
    expect(O.buildRequest(form({ phone: '', send_whatsapp: true }))).toMatchObject({ ok: false, field: 'phone' });
    expect(O.buildRequest(form({ phone: '', send_whatsapp: false })).ok).toBe(true);
  });
});

describe('modal', () => {
  it('form: prefilled and still editable, email ticked by default, primary button "Create links"', () => {
    const html = O.modalFormHtml({ prefill: { name: 'Dr Amina Khan', email: 'amina@example.com', phone: '+447700900123', enquiry_id: 'enq-1' }, jobs: O.openJobs(JOBS), selected: [], query: '', jobsState: 'ready' });
    expect(html).toContain('Match a doctor who isn’t on the app');
    expect(html).toContain('id="atsOffappName" autocomplete="off" value="Dr Amina Khan"');
    expect(html).toContain('value="amina@example.com"');
    expect(html).toContain('value="+447700900123"');
    expect(html).not.toMatch(/id="atsOffapp(Name|Email|Phone)"[^>]*(readonly|disabled)/);
    expect(html).toContain('id="atsOffappSendEmail" checked');
    expect(html).toContain('Email the links to the doctor now');
    expect(html).toContain('maxlength="300"');
    expect(html).toMatch(/id="atsOffappSubmit" data-offapp-act="submit">Create links</);
    // The lead id travels silently: in state, never as a visible field.
    expect(html).not.toContain('enq-1');
  });

  it('result: one row per practice with the link and Copy link, the WhatsApp message, and the note that the doctor sees the name', () => {
    const html = O.modalResultHtml({
      ok: true, doctor: { name: 'Dr Amina Khan' },
      matches: [
        { id: 'm1', link: 'https://x.test/m/aaa', practice: 'Riverside Family Practice', role: 'VR GP', expires_at: FUTURE, reused: false },
        { id: 'm2', link: 'https://x.test/m/bbb', practice: 'Harbour Medical', role: 'General Practitioner', expires_at: FUTURE, reused: true },
      ],
      email: { sent: true }, whatsapp: { sent: false, reason: 'no_phone' }, share_text: 'Hi Amina,\nTwo practices for you.',
    }, { send_email: true, send_whatsapp: true });
    expect(html).toContain('Riverside Family Practice');
    expect(html).toContain('https://x.test/m/aaa');
    expect(html).toContain('https://x.test/m/bbb');
    expect(html).toContain('data-offapp-act="copy-result" data-i="0"');
    expect(html).toContain('data-offapp-act="copy-result" data-i="1"');
    expect(html).toContain('already sent before, same link');
    expect(html).toContain('Email sent ✓');
    expect(html).toContain('WhatsApp not sent: no phone number for this doctor');
    expect(html).toContain('Copy WhatsApp message');
    expect(html).toContain('Hi Amina,\nTwo practices for you.');
    expect(html).toContain('The doctor sees each practice by name, with a link to its website.');
    expect(html).not.toMatch(/name hidden/i);
  });

  it('result screen: says how many practices went out on WhatsApp, with a plain reason for any that did not', () => {
    const three = [{ id: 'a', practice: 'P1', role: 'GP', link: 'https://x/a' }, { id: 'b', practice: 'P2', role: 'GP', link: 'https://x/b' }, { id: 'c', practice: 'P3', role: 'GP', link: 'https://x/c' }];
    const sentOpts = { send_email: true, send_whatsapp: true };
    const warn = "We removed another practice's name or a phone number from your note, so the doctor will not see it.";
    const all = O.modalResultHtml({ matches: three, email: { sent: true }, whatsapp: { sent: true, sent_count: 3, total: 3, results: [] }, warnings: [warn] }, sentOpts);
    expect(all).toContain('WhatsApp sent for all 3 practices');
    expect(all).toContain('We removed another practice&#39;s name');
    expect(all).not.toContain('first practice');
    const some = O.modalResultHtml({ matches: three, email: { sent: true }, whatsapp: { sent: false, sent_count: 2, total: 3, reason: 'rate_limited', results: [] } }, sentOpts);
    expect(some).toContain('WhatsApp sent for 2 of 3 practices');
    expect(some).toContain('too many messages just now');
    expect(some).toContain('Send WhatsApp');
    const none = O.modalResultHtml({ matches: three, email: { sent: true }, whatsapp: { sent: false, sent_count: 0, total: 3, reason: 'no_country_code', results: [] } }, sentOpts);
    expect(none).toContain('WhatsApp not sent: add the country code');
    const one = O.modalResultHtml({ matches: [three[0]], email: { sent: true }, whatsapp: { sent: true, sent_count: 1, total: 1 } }, sentOpts);
    expect(one).toContain('WhatsApp sent ✓');
    expect(one).not.toContain('practices');
    expect(offappSrc).not.toContain("first practice");
  });

  it('panel: uses the server\'s true totals and says when the list is capped', () => {
    const rows = [{ id: '1', status: 'sent', doctor_name: 'A', practice: 'P', expires_at: new Date(Date.now() + 86400000).toISOString() }];
    const html = O.panelHtml({ matches: rows, counts: { total: 217, sent: 200, opened: 3, accepted: 12, declined: 5, expired: 0, cancelled: 0 }, filter: 'all' }, Date.now());
    expect(html).toContain('All 217');
    expect(html).toContain('Accepted 12');
    expect(html).toContain('Declined 5');
    expect(html).toContain('Showing the latest 1 of 217');
    expect(html).toContain('12 accepted');
    // Without server totals it counts what it holds, and shows no cap note.
    const plain = O.panelHtml({ matches: rows, filter: 'all' }, Date.now());
    expect(plain).toContain('All 1');
    expect(plain).not.toContain('Showing the latest');
  });

  it('source: the pop-up fits a phone, the footer stays visible, and the panel refetches after every action', () => {
    expect(offappSrc).toContain('max-width:calc(100vw - 40px)');
    expect(offappSrc).toContain('.ats-offapp-modal .ats-modal-body{flex:1 1 auto;min-height:0;overflow-y:auto;');
    expect(offappSrc).toContain('var PANEL_STALE_MS = 4000;');
    const action = offappSrc.slice(offappSrc.indexOf('function onRowAction'), offappSrc.indexOf('LEAD DRAWER SECTION'));
    expect(action.match(/refreshAll\(\);/g).length).toBe(2); // on failure AND on success
    // A lead-prefilled pop-up whose email was changed no longer belongs to that lead.
    expect(offappSrc).toContain("enquiry_id: sameLead ? modal.prefill.enquiry_id : ''");
    // Closing a pop-up opened from a lead puts the lead drawer back.
    expect(offappSrc).toContain('window.CeoLeads.open(backTo);');
  });

  it('channel lines: sent, not sent with the reason, and WhatsApp only when it was attempted', () => {
    expect({ ...O.channelLine('Email', { sent: true }, true) }).toEqual({ ok: true, text: 'Email sent ✓' });
    // A raw error from the mail / WhatsApp service is never shown to staff.
    const friendly = 'the send failed. Copy the link or the message and send it yourself';
    expect(O.channelLine('Email', { sent: false, reason: 'Resend API error: 500 {"message":"boom"}' }, true).text).toBe('Email not sent: ' + friendly);
    expect(O.channelLine('Email', { sent: false, reason: 'some_new_code' }, true).text).toBe('Email not sent: ' + friendly);
    expect(O.channelLine('WhatsApp', { sent: false, reason: 'bad_phone' }, true).text).toBe('WhatsApp not sent: the phone number does not look right');
    expect(O.channelLine('Email', { sent: false }, false).text).toBe('Email not sent: you chose not to send one');
    const quiet = O.modalResultHtml({ matches: [], email: { sent: true }, whatsapp: { sent: false } }, { send_email: true, send_whatsapp: false });
    expect(quiet).not.toContain('WhatsApp not sent');
  });

  it('copies with navigator.clipboard and falls back to a hidden textarea + execCommand', () => {
    expect(offappSrc).toContain('nav.clipboard.writeText(text)');
    expect(offappSrc).toContain("document.execCommand('copy')");
    expect(offappSrc).toContain("document.createElement('textarea')");
  });
});

describe('everything from the server is escaped', () => {
  const assertSafe = (html, label) => {
    expect(html, label).not.toContain('<img');
    expect(html, label).not.toMatch(/"\s*onerror=/);
    expect(html, label).toContain('&lt;img src=x onerror=alert(1)&gt;');
  };

  it('panel row', () => {
    assertSafe(O.matchRowHtml(match({ doctor_name: XSS, doctor_email: XSS, practice: XSS, role: XSS, id: XSS }), null, NOW), 'row');
    assertSafe(O.matchRowHtml(match({ status: 'declined', decline_reason: XSS }), null, NOW), 'decline reason');
    assertSafe(O.matchRowHtml(match({ status: XSS }), null, NOW), 'unknown status');
  });

  it('job list, chips and the "no match" message for what staff typed', () => {
    const jobs = [{ id: XSS, title: XSS, practice_name: XSS, suburb: XSS, state: XSS, status: 'open', approval_status: 'approved' }];
    assertSafe(O.jobListHtml(jobs, [], '', 'ready'), 'list');
    assertSafe(O.chipsHtml(jobs, [XSS]), 'chips');
    assertSafe(O.jobListHtml(O.openJobs(JOBS), [], XSS, 'ready'), 'query');
  });

  it('modal form prefill and result view', () => {
    assertSafe(O.modalFormHtml({ prefill: { name: XSS, email: XSS, phone: XSS }, jobs: [], selected: [], query: XSS, jobsState: 'ready' }), 'form');
    assertSafe(O.modalResultHtml({
      doctor: { name: XSS }, matches: [{ id: 'm', link: XSS, practice: XSS, role: XSS }],
      email: { sent: false, reason: XSS }, whatsapp: { sent: false, reason: XSS }, share_text: XSS,
    }, { send_email: true, send_whatsapp: true }), 'result');
  });

  it('lead drawer section', () => {
    assertSafe(O.leadSectionHtml({ id: XSS, name: XSS, email: XSS, phone: XSS }), 'lead section');
    assertSafe(O.leadMatchesHtml([match({ practice: XSS, role: XSS, id: XSS })], NOW), 'lead matches');
  });
});

describe('lead drawer section', () => {
  it('carries the lead\'s name, email, phone and id on the "Match to practices" button', () => {
    const html = O.leadSectionHtml({ id: 'enq-7', name: 'Dr Sam Lee', email: 'sam@example.com', phone: '+61400000000' });
    expect(html).toContain('>Match to practices</button>');
    expect(html).toContain('data-offapp-act="lead-match" data-id="enq-7" data-name="Dr Sam Lee" data-email="sam@example.com" data-phone="+61400000000"');
    expect(html).toContain('data-offapp-lead="enq-7"');
    expect(O.leadSectionHtml(null)).toBe('');
  });

  it('lists that lead\'s matches with status, and Copy link only while the link is usable', () => {
    const html = O.leadMatchesHtml([match({ id: 'w1' }), match({ id: 'x2', status: 'declined', decline_reason: 'Staying in the UK' })], NOW);
    expect(html).toContain('>Sent<');
    expect(html).toContain('>Declined<');
    expect(html).toContain('Staying in the UK');
    expect(html).toContain('data-offapp-act="copy" data-id="w1"');
    expect(html).not.toContain('data-id="x2"');
    expect(O.leadMatchesHtml([], NOW)).toContain('Not matched to a practice yet.');
    expect(O.leadMatchesHtml(null, NOW)).toContain('Loading');
  });
});

describe('listeners are wired once', () => {
  it('one click, one input and one keydown listener on document, however often things open', () => {
    const t = load({ respond: () => ({ ok: true, matches: [], jobs: [] }) });
    const count = () => t.listeners.reduce((acc, l) => { acc[l.type] = (acc[l.type] || 0) + 1; return acc; }, {});
    const atLoad = count();
    expect(atLoad).toMatchObject({ click: 1, input: 1, keydown: 1 });
    const panelHost = fakeEl('atsOffappPanel');
    t.O.wire(); t.O.wire();
    t.O.renderPanel(panelHost); t.O.renderPanel(panelHost); t.O.renderPanel(panelHost);
    t.O.openMatchModal({}); t.O.openMatchModal({ name: 'Dr A', email: 'a@b.co' });
    t.O.mountLeadSections(); t.O.mountLeadSections();
    expect(count()).toEqual(atLoad);
    expect(panelHost.innerHTML).toContain('Doctors not on the app');
    expect(panelHost.getAttribute('data-offapp-panel')).toBe('1');
  });

  it('nothing in the module wires a listener anywhere but wire()', () => {
    expect((offappSrc.match(/addEventListener\(/g) || []).length).toBe(3);
    expect(offappSrc).toMatch(/var wired = false;\s*function wire\(\) \{\s*if \(wired\) return;/);
    expect(offappSrc).not.toMatch(/\.onclick\s*=/);
  });

  it('opening the modal twice and pressing "Create links" twice sends ONE POST', async () => {
    const t = load({
      respond: (call) => (call.method === 'POST'
        ? { ok: true, doctor: { name: 'Dr A' }, matches: [{ id: 'm1', link: 'https://x.test/m/a', practice: 'P', role: 'R' }], email: { sent: true }, whatsapp: { sent: false }, share_text: 'hi' }
        : { ok: true, jobs: JOBS, matches: [] }),
    });
    t.sandbox.window.ATS.setOverlay = () => {};
    t.O.openMatchModal({});
    t.O.openMatchModal({ enquiry_id: 'enq-1', name: 'Dr A' });
    await flush();
    t.el('atsOffappName').value = 'Dr A';
    t.el('atsOffappEmail').value = 'a@example.com';
    t.el('atsOffappPhone').value = '';
    t.el('atsOffappNote').value = '';
    t.el('atsOffappSendEmail').checked = true;
    t.el('atsOffappSendWa');
    t.el('atsOffappSubmit');
    t.el('atsOffappError');
    t.click({ 'data-offapp-act': 'job-toggle', 'data-id': '101' });
    t.click({ 'data-offapp-act': 'submit' });
    t.click({ 'data-offapp-act': 'submit' });
    expect(t.els.atsOffappSubmit.disabled).toBe(true);
    await flush();
    const posts = t.calls.filter((c) => c.method === 'POST');
    expect(posts.length).toBe(1);
    expect(posts[0].url).toBe('/api/ats/offapp-matches');
    expect(posts[0].body).toEqual({
      doctor: { name: 'Dr A', email: 'a@example.com', phone: '' },
      career_role_ids: [101], send_email: true, send_whatsapp: false, enquiry_id: 'enq-1',
    });
    // The picker reads the Jobs tab's endpoint; the panel + the lead list refresh after.
    expect(t.calls.some((c) => c.url === '/api/ats/jobs?status=open')).toBe(true);
    expect(t.calls.some((c) => c.method === 'GET' && c.url === '/api/ats/offapp-matches?limit=200')).toBe(true);
    expect(t.calls.some((c) => c.method === 'GET' && c.url === '/api/ats/offapp-matches?enquiry_id=enq-1')).toBe(true);
  });

  it('an invalid form posts nothing and says why inline', async () => {
    const t = load({ respond: () => ({ ok: true, jobs: JOBS, matches: [] }) });
    t.sandbox.window.ATS.setOverlay = () => {};
    t.O.openMatchModal({});
    await flush();
    t.el('atsOffappName').value = 'Dr A';
    t.el('atsOffappEmail').value = 'not-an-email';
    t.el('atsOffappError');
    t.click({ 'data-offapp-act': 'submit' });
    await flush();
    expect(t.calls.filter((c) => c.method === 'POST').length).toBe(0);
    expect(t.els.atsOffappError.textContent).toContain('email address');
    expect(t.els.atsOffappError.style.display).toBe('');
  });

  it('has_account shows the server message inline (amber box), and the button comes back', async () => {
    const t = load({
      respond: (call) => (call.method === 'POST'
        ? { ok: false, code: 'has_account', message: 'Dr A already has an account. Use the Matching board instead.' }
        : { ok: true, jobs: JOBS, matches: [] }),
    });
    t.sandbox.window.ATS.setOverlay = () => {};
    t.O.openMatchModal({});
    await flush();
    t.el('atsOffappName').value = 'Dr A';
    t.el('atsOffappEmail').value = 'a@example.com';
    t.el('atsOffappSendEmail').checked = true;
    t.el('atsOffappSubmit');
    t.el('atsOffappError');
    t.click({ 'data-offapp-act': 'job-toggle', 'data-id': '101' });
    t.click({ 'data-offapp-act': 'submit' });
    await flush();
    expect(t.els.atsOffappError.textContent).toBe('Dr A already has an account. Use the Matching board instead.');
    expect(t.els.atsOffappSubmit.disabled).toBe(false);
    expect(offappSrc).toContain('<div class="ats-addcand-warn" id="atsOffappError" role="alert"');
  });

  it('a row action posts once to the action endpoint, and Cancel asks first', async () => {
    const t = load({
      respond: (call) => (call.method === 'POST'
        ? { ok: true, match: match({ id: 'm1', status: 'cancelled' }) }
        : { ok: true, matches: [match({ id: 'm1' })] }),
    });
    t.O.renderPanel(fakeEl('atsOffappPanel'));
    await flush();
    let asked = 0;
    t.sandbox.window.confirm = () => { asked++; return false; };
    t.click({ 'data-offapp-act': 'cancel', 'data-id': 'm1' });
    await flush();
    expect(asked).toBe(1);
    expect(t.calls.filter((c) => c.method === 'POST').length).toBe(0);
    t.sandbox.window.confirm = () => true;
    t.click({ 'data-offapp-act': 'cancel', 'data-id': 'm1' });
    t.click({ 'data-offapp-act': 'cancel', 'data-id': 'm1' });
    await flush();
    const posts = t.calls.filter((c) => c.method === 'POST');
    expect(posts.length).toBe(1);
    expect(posts[0].url).toBe('/api/ats/offapp-matches/action');
    expect(posts[0].body).toEqual({ id: 'm1', action: 'cancel' });
  });

  it('"Give more time" sends the extend action', async () => {
    const t = load({
      respond: (call) => (call.method === 'POST' ? { ok: true, match: match({ id: 'm1' }) } : { ok: true, matches: [match({ id: 'm1' })] }),
    });
    t.O.renderPanel(fakeEl('atsOffappPanel'));
    await flush();
    t.click({ 'data-offapp-act': 'extend', 'data-id': 'm1' });
    await flush();
    expect(t.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ id: 'm1', action: 'extend' }]);
  });
});

describe('dashboard wiring', () => {
  it('loads the new script with its buster, after shared and before the modules that call it', () => {
    const tag = '<script src="/js/ceo-ats-offapp.js?v=20261218b"></script>';
    expect(ceoHtml).toContain(tag);
    expect((ceoHtml.match(/\/js\/ceo-ats-offapp\.js/g) || []).length).toBe(1);
    const at = ceoHtml.indexOf(tag);
    expect(at).toBeGreaterThan(ceoHtml.indexOf('/js/ceo-ats-shared.js?v='));
    expect(at).toBeLessThan(ceoHtml.indexOf('/js/ceo-ats-matching.js?v='));
    expect(at).toBeLessThan(ceoHtml.indexOf('/js/ceo-ats-leads.js?v='));
  });

  it('the two modules that gained a hook were re-bustered (js/* is immutable-cached for a year)', () => {
    expect(ceoHtml).toContain('<script src="/js/ceo-ats-matching.js?v=20261218a"></script>');
    expect(ceoHtml).toContain('<script src="/js/ceo-ats-leads.js?v=20261214a"></script>');
  });

  it('the Matching board gives the panel a container and calls in, guarded if the script is missing', () => {
    expect(matchingSrc).toContain('\'<div id="atsOffappPanel"></div>\' +');
    expect(matchingSrc).toContain("if (window.ATSOffapp) window.ATSOffapp.renderPanel(document.getElementById('atsOffappPanel'));");
    // The board wires nothing for this panel: its own click handler is untouched.
    expect(matchingSrc).not.toContain('data-offapp-act');
  });

  it('the lead drawer shows the section and mounts it, guarded if the script is missing', () => {
    expect(leadsSrc).toContain('if (window.ATSOffapp) h += window.ATSOffapp.leadSectionHtml(l);');
    expect(leadsSrc).toContain('if (window.ATSOffapp) window.ATSOffapp.mountLeadSections();');
    expect(leadsSrc).not.toContain('data-offapp-act');
  });

  it('styles are injected once from the module; css/ceo-ats.css is left alone', () => {
    expect(offappSrc).toContain("s.id = 'atsOffappStyles';");
    expect(offappSrc).toContain("el('atsOffappStyles')) return;");
    expect(read('css/ceo-ats.css')).not.toContain('ats-offapp-');
  });

  it('dates are viewer-local, with ONE exception: the day a link closes is shown in UTC, the same date the doctor reads', () => {
    expect(offappSrc.match(/timeZone\s*:/g).length).toBe(1);
    expect(offappSrc).toContain("return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });");
    expect(offappSrc).toContain("' · held until ' + A.esc(fmtExpiryDate(m.expires_at))");
    expect(offappSrc).toContain("A.esc(fmtExpiryDate(m.expires_at) || '—')");
    expect(offappSrc).not.toContain('fmtDate(m.expires_at)');
  });
  it('accepted rows carry a CV tag in the panel and in the lead section', () => {
    expect(offappSrc).toContain("if (m.cvOnFile !== true) return '<div class=\"ats-offapp-cv ats-offapp-cv-none\">No CV yet</div>';");
    expect(offappSrc).toContain('CV not checked</div>');
    expect(offappSrc).toContain('CV on file</div>');
    expect(offappSrc.match(/cvTagHtml\(m\)/g).length).toBe(3); // definition + panel pill + lead row
  });
  it('a number with no country code says so, the empty state names the real button, and Escape waits a tick', () => {
    expect(offappSrc).toContain("no_country_code: 'add the country code to the phone number (for example +44…)'");
    expect(offappSrc).toContain('They tap "Yes, put me forward" or "Not for me"');
    expect(offappSrc).not.toContain('They tap Accept');
    expect(offappSrc).toContain('setTimeout(closeModal, 0);');
  });
});
