// Pure rules + doctor-facing copy for off-app practice matches
// (lib/offapp-matches.js). No server, no I/O. The copy rules pinned here are
// the owner's: plain English, no em dashes, never a practice name, never how
// many other doctors are in the running.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import lib from '../lib/offapp-matches.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-14T02:00:00.000Z');

describe('tokens, links, expiry', () => {
  it('generates long unguessable URL-safe tokens', () => {
    const a = lib.generateToken(), b = lib.generateToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(lib.isValidToken(a)).toBe(true);
    for (const bad of ['', 'short', null, undefined, 42, 'a'.repeat(65), 'has space'.repeat(4), '../' + 'a'.repeat(30)]) {
      expect(lib.isValidToken(bad)).toBe(false);
    }
  });

  it('builds the practice-match link', () => {
    expect(lib.buildMatchLink('https://app.mygplink.com.au/', 'tok_-1')).toBe('https://app.mygplink.com.au/pages/practice-match?t=tok_-1');
  });

  it('window defaults to 7 days and honours a sane env override', () => {
    expect(lib.windowDays({})).toBe(7);
    expect(lib.windowDays({ OFFAPP_MATCH_WINDOW_DAYS: '10' })).toBe(10);
    expect(lib.windowDays({ OFFAPP_MATCH_WINDOW_DAYS: '0' })).toBe(7);
    expect(lib.windowDays({ OFFAPP_MATCH_WINDOW_DAYS: 'lots' })).toBe(7);
    // Open to the END of the 7th day (UTC), so "open until <that date>" is true all day.
    expect(lib.expiryIso(NOW, 7)).toBe('2026-12-21T23:59:59.000Z');
    expect(lib.expiryIso(Date.parse('2026-12-14T23:59:59.500Z'), 1)).toBe('2026-12-15T23:59:59.000Z');
    expect(lib.formatExpiryDate(lib.expiryIso(NOW, 7))).toBe('Monday 21 December 2026');
  });

  it('effectiveStatus: expired is derived from the clock, only for sent rows', () => {
    const future = new Date(NOW + DAY).toISOString(), past = new Date(NOW - 1).toISOString();
    expect(lib.effectiveStatus({ status: 'sent', expires_at: future }, NOW)).toBe('sent');
    expect(lib.effectiveStatus({ status: 'sent', expires_at: past }, NOW)).toBe('expired');
    expect(lib.effectiveStatus({ status: 'accepted', expires_at: past }, NOW)).toBe('accepted');
    expect(lib.effectiveStatus({ status: 'declined', expires_at: past }, NOW)).toBe('declined');
    expect(lib.effectiveStatus({ status: 'cancelled', expires_at: future }, NOW)).toBe('cancelled');
    // An unknown stored value must never read as an open link.
    expect(lib.effectiveStatus({ status: 'weird', expires_at: future }, NOW)).toBe('cancelled');
    expect(lib.effectiveStatus(null, NOW)).toBe('cancelled');
  });
});

describe('input', () => {
  it('normalises a create body', () => {
    const out = lib.normaliseCreateBody({
      doctor: { name: '  Dr  Priya   Sharma ', email: ' Priya@Example.COM ', phone: ' +44 7700 900111 ' },
      enquiry_id: '3F2504E0-4F89-41D3-9A0C-0305E82C3301',
      career_role_ids: [12, '12', 15], note: 'Great fit — near the beach', send_email: true, send_whatsapp: 'yes'
    });
    expect(out.ok).toBe(true);
    expect(out.value.name).toBe('Dr Priya Sharma');
    expect(out.value.email).toBe('priya@example.com');
    expect(out.value.roleIds).toEqual(['12', '15']);
    expect(out.value.enquiryId).toBe('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    expect(out.value.note).toBe('Great fit, near the beach');
    expect(out.value.sendEmail).toBe(true);
    expect(out.value.sendWhatsapp).toBe(false); // only a real boolean true sends
  });

  it('rejects bad bodies', () => {
    expect(lib.normaliseCreateBody({ doctor: {}, career_role_ids: [] }).ok).toBe(false);
    expect(lib.normaliseCreateBody({ doctor: {}, career_role_ids: [1, 2, 3, 4, 5, 6] }).ok).toBe(false);
    expect(lib.normaliseCreateBody({ doctor: {}, career_role_ids: ['1 or 1=1'] }).ok).toBe(false);
    expect(lib.normaliseCreateBody({ doctor: { email: 'nope' }, career_role_ids: [1] }).ok).toBe(false);
    expect(lib.normaliseCreateBody({ doctor: {}, career_role_ids: [1], enquiry_id: 'not-a-uuid' }).ok).toBe(false);
    expect(lib.normaliseCreateBody(null).ok).toBe(false);
    expect(lib.validateDoctor({ name: '', email: 'a@b.co' }).ok).toBe(false);
    expect(lib.validateDoctor({ name: 'A', email: '' }).ok).toBe(false);
    expect(lib.validateDoctor({ name: 'A', email: 'a@b.co' }).ok).toBe(true);
  });

  it('splits names and drops the Dr prefix', () => {
    expect(lib.splitName('Dr. Priya  Sharma')).toEqual({ firstName: 'Priya', lastName: 'Sharma' });
    expect(lib.splitName('doctor Ana Maria de Souza')).toEqual({ firstName: 'Ana', lastName: 'Maria de Souza' });
    expect(lib.splitName('Cher')).toEqual({ firstName: 'Cher', lastName: '' });
    expect(lib.firstNameOf('')).toBe('');
    expect(lib.firstNameOf('Drew Barry')).toBe('Drew'); // "Dr" only as a whole word
  });

  it('greets by a real first name: titles, "Last, First", ALL CAPS and markup are handled', () => {
    expect(lib.firstNameOf('Dr')).toBe('');
    expect(lib.firstNameOf('Prof. Li')).toBe('Li');
    expect(lib.firstNameOf('Prof Sir Amina Khan')).toBe('Amina');
    expect(lib.splitName('Khan, Amina')).toEqual({ firstName: 'Amina', lastName: 'Khan' });
    expect(lib.splitName('DR JOHN SMITH')).toEqual({ firstName: 'John', lastName: 'Smith' });
    expect(lib.splitName('amina khan')).toEqual({ firstName: 'Amina', lastName: 'Khan' });
    expect(lib.splitName('Ronald McDonald')).toEqual({ firstName: 'Ronald', lastName: 'McDonald' }); // mixed case kept
    expect(lib.firstNameOf('<img src=x> Bob')).toBe('Bob');
    expect(lib.firstNameOf('<img')).toBe('');
    expect(lib.firstNameOf('Siobh\u00e1n O\u2019Neill')).toBe('Siobh\u00e1n');
    // The subject line can never start with markup.
    const mail = lib.buildInviteEmail({ doctorName: '<img src=x onerror=alert(1)>', items: [{ headline: 'GP role', link: 'https://x/pages/practice-match?t=A' }], expiresAt: '2026-12-21T23:59:59.000Z' });
    expect(mail.subject).not.toMatch(/[<>]/);
    expect(mail.subject).toBe('We have a practice in Australia for you to look at');
    expect(mail.text).toMatch(/^Hi there,/);
  });

  it('doctor phone: UK local and 0044 forms become +44; implausible numbers are refused', () => {
    expect(lib.normaliseDoctorPhone('07700 900123')).toMatchObject({ e164: '+447700900123', ok: true });
    expect(lib.normaliseDoctorPhone('00447700900123')).toMatchObject({ e164: '+447700900123', ok: true });
    expect(lib.normaliseDoctorPhone('+44 (0)7700 900123')).toMatchObject({ e164: '+447700900123', ok: true });
    expect(lib.normaliseDoctorPhone('0412 345 678')).toMatchObject({ e164: '+61412345678', ok: true });
    expect(lib.normaliseDoctorPhone('+61412345678').ok).toBe(true);
    expect(lib.normaliseDoctorPhone('12').ok).toBe(false);
    expect(lib.normaliseDoctorPhone('1'.repeat(40)).ok).toBe(false);
    expect(lib.normaliseDoctorPhone('020 7946 0000').ok).toBe(false); // local landline: country unknown
    expect(lib.normaliseDoctorPhone('').ok).toBe(false);
  });

  it('doctor phone: a country is never guessed (2026-12-18: "7700 900123" went to a stranger)', () => {
    for (const p of ['7700 900123', '415 555 2671', '020 7946 0018', '12']) {
      expect(lib.normaliseDoctorPhone(p)).toEqual({ e164: '', ok: false, reason: 'no_country_code' });
    }
    // An extension can never be dialled on WhatsApp, and its digits must not run into the number.
    for (const p of ['+447700900123 ext 5', '+44 7700 900123 x12', '+447700900123;5', '+44 7700 900123 or +44 7700 900124', '+07700900123', 'call me']) {
      expect(lib.normaliseDoctorPhone(p)).toEqual({ e164: '', ok: false, reason: 'bad_phone' });
    }
    expect(lib.normaliseDoctorPhone('+1 415 555 2671')).toEqual({ e164: '+14155552671', ok: true, reason: '' });
    expect(lib.normaliseDoctorPhone('+61 412 345 678')).toEqual({ e164: '+61412345678', ok: true, reason: '' });
    expect(lib.normaliseDoctorPhone('0044 7700 900123')).toEqual({ e164: '+447700900123', ok: true, reason: '' });
  });

  it('scrubNames matches whole words only and leaves ordinary prose alone', () => {
    const names = ['Mudgee', 'The Doctors', 'Kookaburra Family Medical Centre'];
    expect(lib.scrubNames('I live in Mudgeeraba, near Mudgee.', names)).toBe('I live in Mudgeeraba, near the practice.');
    // A generic name is matched only with its own capitals.
    expect(lib.scrubNames('The doctors there are friendly. Ask The Doctors.', names)).toBe('The doctors there are friendly. Ask the practice.');
    // A distinctive name is matched whatever the case, with its leading "the".
    expect(lib.scrubNames('near the kookaburra family medical centre!', names)).toBe('near the practice!');
    expect(lib.isGenericName('The Doctors')).toBe(true);
    expect(lib.isGenericName('Kookaburra Family Medical Centre')).toBe(false);
  });

  it('findPracticeWordMentions flags a distinctive practice word without touching the text, and ignores the allowed suburbs', () => {
    const names = ['Kookaburra Family Medical Centre', 'Wattle Grove Surgery', 'Mudgee'];
    expect(lib.findPracticeWordMentions('The Kookaburra clinic is lovely', names, [])).toEqual(['kookaburra']);
    expect(lib.findPracticeWordMentions('Kookaburra Medical has a nurse', names, [])).toEqual(['kookaburra']);
    expect(lib.findPracticeWordMentions('A lovely family practice near the centre', names, [])).toEqual([]); // everyday words only
    expect(lib.findPracticeWordMentions('It is in Wattle Grove', names, ['Wattle Grove'])).toEqual([]);      // the suburb is fine
    expect(lib.findPracticeWordMentions('I live in Mudgeeraba', names, [])).toEqual([]);                      // whole words only
  });

  it('scrubContacts keeps the punctuation after a website or phone and never matches inside a longer number', () => {
    const out = lib.scrubContacts('See kookaburramedical.com.au/about. Call (07) 3372 0000, ref 2026 3720000 or 0733720000!', ['kookaburramedical.com.au'], ['07 3372 0000']);
    expect(out).toBe('See the practice website. Call the practice phone number, ref 2026 3720000 or the practice phone number!');
  });

  it('names: qualifications, bracketed titles, glued dots and single initials (2026-12-18)', () => {
    expect(lib.splitName('Amina Khan, MRCGP')).toEqual({ firstName: 'Amina', lastName: 'Khan' });
    expect(lib.splitName('Khan, Amina, MBBS')).toEqual({ firstName: 'Amina', lastName: 'Khan' });
    expect(lib.splitName('Amina Khan MRCGP MBBS')).toEqual({ firstName: 'Amina', lastName: 'Khan' });
    expect(lib.splitName('Dr (Mrs) Ngozi Okonkwo')).toEqual({ firstName: 'Ngozi', lastName: 'Okonkwo' });
    expect(lib.splitName('Dr.Amina Khan')).toEqual({ firstName: 'Amina', lastName: 'Khan' });
    expect(lib.firstNameOf('Dr A Khan')).toBe('Dr Khan');
    expect(lib.firstNameOf('Dr')).toBe('');
    for (const [typed, greet] of [['Siobhan McDonald', 'Siobhan'], ['Maria de Souza', 'Maria'], ['Sean O Brien', 'Sean'], ['Pieter van der Merwe', 'Pieter'], ['Cher', 'Cher'], ['Mary-Jane Watson', 'Mary-Jane'], ['PROF SIR JOHN SMITH', 'John']]) {
      expect(lib.firstNameOf(typed)).toBe(greet);
    }
    expect(lib.splitName('Pieter van der Merwe').lastName).toBe('van der Merwe');
  });

  it('scrubNames swallows a leading "the" so the note never reads "the the practice"', () => {
    expect(lib.scrubNames('Near the Banksia Bay Health Hub and Ironbark Ridge Clinic.', ['Banksia Bay Health Hub', 'Ironbark Ridge Clinic'])).toBe('Near the practice and the practice.');
  });

  it('scrubContacts removes a practice website, its email domain and its phone number', () => {
    const out = lib.scrubContacts('See www.kookaburramedical.com.au/about, mail reception@kookaburramedical.com.au or ring +61 2 9555 1234.',
      ['https://www.kookaburramedical.com.au/'], ['(02) 9555 1234']);
    expect(out.toLowerCase()).not.toContain('kookaburra');
    expect(out).not.toMatch(/9555/);
    expect(lib.scrubContacts('Nothing to hide here.', ['https://x.com.au'], ['02 9555 1234'])).toBe('Nothing to hide here.');
  });

  it('cleans a decline reason and caps it at 500', () => {
    expect(lib.cleanDeclineReason('  too far \n\n\n\n away ')).toBe('too far\n\naway');
    expect(lib.cleanDeclineReason('x'.repeat(900)).length).toBe(500);
    expect(lib.cleanDeclineReason(42)).toBe('');
  });

  it('scrubNames removes every practice name, longest first, any case', () => {
    const out = lib.scrubNames('See KOOKABURRA family  medical centre (Kookaburra Group).', ['Kookaburra', 'Kookaburra Family Medical Centre', 'ab', '']);
    expect(out.toLowerCase()).not.toContain('kookaburra');
    expect(out).toContain('the practice');
    expect(lib.scrubNames('a b c', ['a'])).toBe('a b c'); // too short to be safe to replace
  });
});

describe('doctor-facing copy', () => {
  const items = [
    { headline: 'DPA GP role, mixed billing, Terrigal', link: 'https://app.mygplink.com.au/pages/practice-match?t=AAA' },
    { headline: 'VR GP — private billing', link: 'https://app.mygplink.com.au/pages/practice-match?t=BBB' }
  ];
  const expiresAt = '2026-12-21T02:00:00.000Z';
  const banned = (text) => {
    expect(text).not.toMatch(/[—–]/);
    expect(text).not.toMatch(/accepts? first|other doctors|other candidates|first to accept|competing/i);
  };

  it('maskedHeadline uses only the masked public job fields', () => {
    expect(lib.maskedHeadline({ title: 'DPA GP role, mixed billing', location_label: 'Terrigal, NSW' })).toBe('DPA GP role, mixed billing, Terrigal, NSW');
    expect(lib.maskedHeadline({ title: 'GP role in Terrigal', location_label: 'Terrigal, NSW' })).toBe('GP role in Terrigal');
    expect(lib.maskedHeadline({ title: 'GP role', location_label: 'Australia' })).toBe('GP role');
    expect(lib.maskedHeadline({ title: 'GP — coast', practice_name: 'Secret Clinic' })).toBe('GP, coast');
    expect(lib.maskedHeadline(null)).toBe('GP position in Australia');
  });

  it('invitation email: one section and one button per practice, the note, the expiry as a date', () => {
    const e = lib.buildInviteEmail({ doctorName: 'Dr Priya Sharma', items, note: 'You would love the team — honestly.\n<b>bold</b>', expiresAt });
    expect(e.subject).toBe('Priya, we have 2 practices in Australia for you to look at');
    expect(e.bodyHtml.match(/View this practice/g).length).toBe(2);
    expect(e.bodyHtml).toContain('href="https://app.mygplink.com.au/pages/practice-match?t=AAA"');
    expect(e.bodyHtml).toContain('href="https://app.mygplink.com.au/pages/practice-match?t=BBB"');
    expect(e.bodyHtml).toContain('Practice 1');
    expect(e.bodyHtml).toContain('A note from our team');
    expect(e.bodyHtml).toContain('&lt;b&gt;bold&lt;/b&gt;'); // the note is escaped
    expect(e.bodyHtml).not.toContain('<b>bold</b>');
    expect(e.bodyHtml).toContain('Monday 21 December 2026');
    expect(e.text).toContain('https://app.mygplink.com.au/pages/practice-match?t=AAA');
    expect(e.text).toContain('Monday 21 December 2026');
    banned(e.subject + e.bodyHtml + e.text);

    const one = lib.buildInviteEmail({ doctorName: '', items: [items[0]], expiresAt });
    expect(one.subject).toBe('We have a practice in Australia for you to look at');
    expect(one.bodyHtml).toContain('Hi there,');
    expect(one.bodyHtml).not.toContain('Practice 1');
    expect(one.bodyHtml).not.toContain('A note from our team');
    banned(one.subject + one.bodyHtml + one.text);
  });

  it('share text: short, first name, one link per practice', () => {
    const t = lib.buildShareText({ doctorName: 'Priya Sharma', items, expiresAt });
    expect(t.startsWith('Hi Priya, ')).toBe(true);
    expect(t).toContain('1. DPA GP role, mixed billing, Terrigal\nhttps://app.mygplink.com.au/pages/practice-match?t=AAA');
    expect(t).toContain('2. VR GP, private billing\nhttps://app.mygplink.com.au/pages/practice-match?t=BBB');
    expect(t.length).toBeLessThan(600);
    banned(t);
    const one = lib.buildShareText({ doctorName: 'Priya', items: [items[0]] });
    expect(one).not.toContain('1. ');
    banned(one);
  });

  // Owner 2026-12-18: a doctor we match is told the practice name and website.
  it('a named practice: the email and the WhatsApp text carry its name, and the email its website', () => {
    const named = [
      { headline: items[0].headline, link: items[0].link, practiceName: 'Riverside <Family> Practice', website: 'https://riverside.example.au/about?x=1&y=2' },
      { headline: items[1].headline, link: items[1].link, practiceName: 'Harbour Medical', website: 'javascript:alert(1)' }
    ];
    const e = lib.buildInviteEmail({ doctorName: 'Dr Priya Sharma', items: named, expiresAt });
    expect(e.bodyHtml).toContain('Riverside &lt;Family&gt; Practice'); // escaped
    expect(e.bodyHtml).not.toContain('<Family>');
    expect(e.bodyHtml).toContain('Harbour Medical');
    expect(e.bodyHtml).toContain('href="https://riverside.example.au/about?x=1&amp;y=2"');
    expect(e.bodyHtml).not.toContain('javascript:');
    expect(e.text).toContain('Riverside <Family> Practice');
    expect(e.text).toContain('Practice website: https://riverside.example.au/about?x=1&y=2');
    expect(e.text).not.toContain('javascript:');
    expect(e.bodyHtml.match(/View this practice/g).length).toBe(2);
    expect(e.bodyHtml + e.text).not.toMatch(/name private/i);
    expect(e.bodyHtml).toMatch(/Saying yes does not commit you to anything/);
    banned(e.subject + e.bodyHtml + e.text);

    const t = lib.buildShareText({ doctorName: 'Priya Sharma', items: named, expiresAt });
    expect(t).toContain('1. Riverside <Family> Practice (DPA GP role, mixed billing, Terrigal)\n' + items[0].link);
    expect(t).toContain('2. Harbour Medical (VR GP, private billing)\n' + items[1].link);
    banned(t);
  });

  it('safeHttpUrl keeps only http(s) links; whatsappPracticeLabel names the practice and where it is', () => {
    expect(lib.safeHttpUrl('https://a.example.au/x')).toBe('https://a.example.au/x');
    expect(lib.safeHttpUrl('http://a.example.au')).toBe('http://a.example.au');
    ['javascript:alert(1)', 'data:text/html,x', 'ftp://a.example', '//a.example', 'a.example.au', '', null, 'https://a.example/' + 'x'.repeat(400), 'https://a.example/ <b>']
      .forEach((bad) => expect(lib.safeHttpUrl(bad), String(bad).slice(0, 30)).toBe(''));
    expect(lib.whatsappPracticeLabel('Riverside Family Practice', 'Terrigal', 'NSW', 'masked')).toBe('Riverside Family Practice, Terrigal NSW');
    expect(lib.whatsappPracticeLabel('Riverside Family Practice', '', '', 'masked')).toBe('Riverside Family Practice');
    expect(lib.whatsappPracticeLabel('', 'Terrigal', 'NSW', 'DPA GP role, Terrigal')).toBe('DPA GP role, Terrigal');
    expect(lib.whatsappPracticeLabel('A — B\nC', 'X', 'QLD', '')).not.toMatch(/[—\n]/);
  });

  it('accept email: next steps, CV request, and the right account button', () => {
    const fresh = lib.buildAcceptEmail({ doctorName: 'Priya Sharma', headline: items[1].headline, accountCreated: true, setPasswordUrl: 'https://app.mygplink.com.au/api/auth/welcome-setup?token=abc', signinUrl: 'https://app.mygplink.com.au/pages/signin' });
    expect(fresh.ctaText).toBe('Set your password');
    expect(fresh.ctaUrl).toContain('welcome-setup?token=abc');
    expect(fresh.bodyHtml).toMatch(/introduce you to the practice/);
    expect(fresh.bodyHtml).toMatch(/practice reviews your profile/);
    expect(fresh.bodyHtml).toMatch(/interview time/);
    expect(fresh.bodyHtml).toMatch(/reply to this email with your CV/);
    expect(fresh.bodyHtml).not.toContain('Add your CV');
    expect(fresh.bodyHtml).toMatch(/24 hours/);
    expect(fresh.text).toContain('welcome-setup?token=abc');
    banned(fresh.subject + fresh.title + fresh.bodyHtml + fresh.text + fresh.footer);

    const existing = lib.buildAcceptEmail({ doctorName: 'Priya', headline: 'GP role', accountCreated: false, signinUrl: 'https://app.mygplink.com.au/pages/signin' });
    expect(existing.ctaText).toBe('Sign in to GP Link');
    expect(existing.ctaUrl).toBe('https://app.mygplink.com.au/pages/signin');
    expect(existing.bodyHtml).not.toMatch(/set your password/i);
    banned(existing.subject + existing.bodyHtml + existing.text);

    // New account but the set-password link could not be made: never promise a button that is not there.
    const noLink = lib.buildAcceptEmail({ doctorName: 'Priya', headline: 'GP role', accountCreated: true, setPasswordUrl: '', signinUrl: 'https://app.mygplink.com.au/pages/signin' });
    expect(noLink.ctaText).toBe('Open the sign-in page');
    expect(noLink.bodyHtml).toMatch(/Forgot password/);
    banned(noLink.subject + noLink.bodyHtml + noLink.text);
  });

  it('invitation email names the real button and does not promise more than two at a time', () => {
    const one = lib.buildInviteEmail({ doctorName: 'Amina Khan', items: [{ headline: 'GP role', link: 'https://x/a' }], expiresAt: '2026-12-21T23:59:59.000Z' });
    expect(one.text).toContain('tap "Yes, put me forward"');
    expect(one.text).not.toMatch(/tap Accept/);
    const many = lib.buildInviteEmail({ doctorName: 'Amina Khan', items: [{ headline: 'A', link: 'https://x/a' }, { headline: 'B', link: 'https://x/b' }, { headline: 'C', link: 'https://x/c' }], expiresAt: '2026-12-21T23:59:59.000Z' });
    expect(many.text).toContain('two practices at a time');
    expect(many.text).not.toMatch(/tap Accept/);
    expect(many.text).not.toContain('\u2014');
  });

  it('accept email: no CV request when we already hold one; a never-signed-in doctor gets a set-password button', () => {
    const held = lib.buildAcceptEmail({ doctorName: 'Amina Khan', headline: 'GP role', accountCreated: false, cvOnFile: true, cvUrl: 'https://x/pages/practice-match?t=A', signinUrl: 'https://x/pages/signin' });
    expect(held.text).toContain('We already have your CV on file');
    expect(held.text).not.toMatch(/reply to this email with your CV|Add your CV/i);
    expect(held.bodyHtml).not.toContain('Add your CV');
    const again = lib.buildAcceptEmail({ doctorName: 'Amina Khan', headline: 'GP role', accountCreated: false, needsPassword: true, setPasswordUrl: 'https://x/api/auth/welcome-setup?token=T', signinUrl: 'https://x/pages/signin' });
    expect(again.ctaText).toBe('Set your password');
    expect(again.ctaUrl).toContain('welcome-setup');
    expect(again.text).toContain('Your GP Link account is ready');
    expect(again.text).not.toMatch(/You can sign in to your GP Link account/);
    expect(again.text).not.toMatch(/We have also set up/);
    const signedIn = lib.buildAcceptEmail({ doctorName: 'Amina Khan', headline: 'GP role', accountCreated: false, signinUrl: 'https://x/pages/signin' });
    expect(signedIn.text).toMatch(/You can sign in to your GP Link account/);
  });

  it('accept email with the private page link: offers upload on the page OR reply, link in html and text', () => {
    const cvUrl = 'https://app.mygplink.com.au/pages/practice-match?t=abcDEF123';
    const mail = lib.buildAcceptEmail({ doctorName: 'Priya Sharma', headline: 'GP role', accountCreated: true, setPasswordUrl: 'https://app.mygplink.com.au/api/auth/welcome-setup?token=abc', signinUrl: 'https://app.mygplink.com.au/pages/signin', cvUrl });
    expect(mail.bodyHtml).toMatch(/add it on your private page, or reply to this email with it attached/);
    expect(mail.bodyHtml).toContain('<a href="' + cvUrl + '"');
    expect(mail.bodyHtml).toContain('>Add your CV</a>');
    expect(mail.text).toContain('Add your CV: ' + cvUrl);
    // The main button is still the password one.
    expect(mail.ctaText).toBe('Set your password');
    banned(mail.subject + mail.title + mail.bodyHtml + mail.text + mail.footer);
    // Anything that is not an http(s) link is ignored, never rendered.
    const bad = lib.buildAcceptEmail({ doctorName: 'Priya', headline: 'GP role', accountCreated: false, signinUrl: 'https://app.mygplink.com.au/pages/signin', cvUrl: 'javascript:alert(1)' });
    expect(bad.bodyHtml).not.toContain('javascript:');
    expect(bad.bodyHtml).toMatch(/reply to this email with your CV attached/);
  });

  it('CV file type is decided by the bytes AND the label together', () => {
    const pdf = Buffer.from('%PDF-1.7 rest');
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]);
    const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]);
    const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    expect(lib.sniffCvKind(pdf)).toBe('pdf');
    expect(lib.sniffCvKind(zip)).toBe('docx');
    expect(lib.sniffCvKind(ole)).toBe('doc');
    expect(lib.sniffCvKind(Buffer.from('hello world'))).toBe('');
    expect(lib.sniffCvKind(Buffer.from('%P'))).toBe('');
    expect(lib.sniffCvKind(null)).toBe('');

    expect(lib.resolveCvType(pdf, 'application/pdf', 'cv.pdf')).toMatchObject({ kind: 'pdf', mime: 'application/pdf' });
    expect(lib.resolveCvType(zip, DOCX, 'cv.docx')).toMatchObject({ kind: 'docx', mime: DOCX });
    // No type from the browser: the extension stands in for it.
    expect(lib.resolveCvType(pdf, '', 'My CV.PDF').kind).toBe('pdf');
    expect(lib.resolveCvType(zip, 'application/octet-stream', 'cv.docx').kind).toBe('docx');
    // Label and bytes disagree, or it is something else entirely.
    expect(lib.resolveCvType(zip, 'application/pdf', 'cv.pdf').kind).toBe('');
    expect(lib.resolveCvType(pdf, DOCX, 'cv.docx').kind).toBe('');
    expect(lib.resolveCvType(pdf, 'image/png', 'cv.pdf').kind).toBe('');
    expect(lib.resolveCvType(pdf, '', 'cv.exe').kind).toBe('');
    expect(lib.resolveCvType(Buffer.from('MZ\u0000\u0000'), 'application/pdf', 'cv.pdf').kind).toBe('');
    // Old-style Word is an accepted kind, when the label and the bytes agree.
    expect(lib.resolveCvType(ole, 'application/msword', 'cv.doc')).toMatchObject({ kind: 'doc', mime: 'application/msword', sniffed: 'doc' });
    expect(lib.resolveCvType(ole, '', 'cv.doc').kind).toBe('doc');
    expect(lib.resolveCvType(ole, 'application/pdf', 'cv.pdf').kind).toBe('');
    expect(lib.resolveCvType(pdf, 'application/msword', 'cv.doc').kind).toBe('');
  });

  it('splitDataUrl strips a data: prefix and leaves bare base64 alone', () => {
    expect(lib.splitDataUrl('data:application/pdf;base64,AAAA')).toEqual({ base64: 'AAAA', mime: 'application/pdf' });
    expect(lib.splitDataUrl('  AAAA ')).toEqual({ base64: 'AAAA', mime: '' });
    expect(lib.splitDataUrl(undefined)).toEqual({ base64: '', mime: '' });
    expect(lib.splitDataUrl({})).toEqual({ base64: '', mime: '' });
  });

  it('the library source itself carries no em dash in any string a doctor could read', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'offapp-matches.js'), 'utf8');
    const code = src.split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
    expect(code).not.toMatch(/[—–]/);
  });
});

describe('migration', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '20261214120000_offapp_matches.sql'), 'utf8');
  it('locks the table to the service role and is safe to re-run', () => {
    expect(sql).toMatch(/create table if not exists public\.offapp_matches/);
    expect(sql).toMatch(/alter table public\.offapp_matches enable row level security/);
    expect(sql).toMatch(/revoke all on public\.offapp_matches from anon, authenticated, public/);
    expect(sql).not.toMatch(/create policy/i);
    expect(sql).toMatch(/check \(status in \('sent','accepted','declined','cancelled'\)\)/);
    expect(sql).toMatch(/token text not null unique/);
    expect(sql.match(/create index if not exists/g).length).toBe(4);
  });
});
