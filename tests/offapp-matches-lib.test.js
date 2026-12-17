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
    expect(lib.expiryIso(NOW, 7)).toBe(new Date(NOW + 7 * DAY).toISOString());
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
    // Legacy Word is recognised (so the message can say so) but is not pdf/docx.
    expect(lib.resolveCvType(ole, 'application/msword', 'cv.doc')).toMatchObject({ kind: 'doc', sniffed: 'doc' });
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
