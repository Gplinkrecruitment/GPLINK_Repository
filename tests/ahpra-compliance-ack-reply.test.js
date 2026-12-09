// Why this file exists (2026-12-09): Dr Obanimoh replied that she had already acknowledged her
// AHPRA conditions on the portal, with no Compliance Team email to forward. The card stayed open
// and overdue, still saying "waiting on the doctor to reply". Owner: accept the doctor's
// confirmation and close the card, and do the same for any future doctor who says something
// similar. These tests pin when a reply may close the card, and when it must not.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ack from '../lib/ahpra-compliance-ack-reply.js';

const src = fs.readFileSync(path.join(process.cwd(), 'server.js'), 'utf8');
const admin = fs.readFileSync(path.join(process.cwd(), 'pages/admin.html'), 'utf8');

const GP = 'doctor@example.com';
// The real reply, as Gmail's plain-text copy stores it: our own question quoted on the same line.
const PORTAL_REPLY = 'Hello Hazel, The conditions were uploaded on my AHPRA portal for me to acknowledge before my registration was approved. I did it all on the portal and not through email so I unfortunately do not have any email to forward. Kind regards Mercy On Mon, 7 Dec 2026, 08:35 Hazel, GP Link, wrote: > Hi Dr Obanimoh, > > When AHPRA approved your registration it attached a schedule of conditions. Have you sent them your acknowledgement?';
const YES = { acknowledged: 'yes', how: 'portal', quote: 'I did it all on the portal and not through email', summary: 'She acknowledged on the portal.' };

describe('stripQuotedReply — our own question never answers itself', () => {
  it('cuts the quoted history that Gmail puts on the same line as the sign-off', () => {
    const own = ack.stripQuotedReply(PORTAL_REPLY);
    expect(own).toContain('I did it all on the portal');
    expect(own).not.toContain('Have you sent them your acknowledgement');
  });

  it('cuts ">" quoted lines and "On ... wrote:" blocks', () => {
    expect(ack.stripQuotedReply('Not yet, sorry.\n\nOn Mon, 7 Dec 2026 Hazel wrote:\n> Have you acknowledged?')).toBe('Not yet, sorry.');
    expect(ack.stripQuotedReply('Done.\n> Have you acknowledged your conditions?')).toBe('Done.');
  });
});

describe('shouldAutoClose — the doctor\'s own clear word closes the card', () => {
  it('closes on Dr Obanimoh\'s reply: from the doctor, a clear yes, quoted from her words', () => {
    expect(ack.shouldAutoClose(YES, { sender: 'Mercy <Doctor@Example.com>', gpEmail: GP, replyText: PORTAL_REPLY })).toEqual({ close: true, reason: 'doctor_confirmed' });
  });

  it('closes whatever the route (email, form), not only the portal', () => {
    const v = { acknowledged: 'yes', how: 'email', quote: 'I replied to the Compliance Team last week confirming it', summary: '' };
    expect(ack.shouldAutoClose(v, { sender: GP, gpEmail: GP, replyText: 'Hi Hazel, I replied to the Compliance Team last week confirming it. Thanks' }).close).toBe(true);
  });

  it('stays open when the doctor says it is not done, or the reader is unsure', () => {
    expect(ack.shouldAutoClose({ acknowledged: 'no', quote: 'I have not done this yet' }, { sender: GP, gpEmail: GP, replyText: 'I have not done this yet' })).toEqual({ close: false, reason: 'not_confirmed' });
    expect(ack.shouldAutoClose({ acknowledged: 'unclear', quote: '' }, { sender: GP, gpEmail: GP, replyText: 'What is this about?' }).close).toBe(false);
    expect(ack.shouldAutoClose(null, { sender: GP, gpEmail: GP, replyText: 'x' })).toEqual({ close: false, reason: 'no_verdict' });
  });

  it('stays open when the reply is not from the doctor', () => {
    expect(ack.shouldAutoClose(YES, { sender: 'practice.manager@clinic.example', gpEmail: GP, replyText: PORTAL_REPLY })).toEqual({ close: false, reason: 'not_from_doctor' });
    expect(ack.shouldAutoClose(YES, { sender: GP, gpEmail: '', replyText: PORTAL_REPLY }).close).toBe(false);
  });

  it('stays open when the quoted evidence is not in what the doctor wrote', () => {
    const invented = Object.assign({}, YES, { quote: 'I have acknowledged all my conditions with the Compliance Team' });
    expect(ack.shouldAutoClose(invented, { sender: GP, gpEmail: GP, replyText: PORTAL_REPLY })).toEqual({ close: false, reason: 'quote_not_in_reply' });
    expect(ack.shouldAutoClose(Object.assign({}, YES, { quote: '' }), { sender: GP, gpEmail: GP, replyText: PORTAL_REPLY }).close).toBe(false);
  });

  it('stays open when the only "evidence" is our own quoted question', () => {
    const fromQuote = { acknowledged: 'yes', how: '', quote: 'Have you sent them your acknowledgement', summary: '' };
    expect(ack.shouldAutoClose(fromQuote, { sender: GP, gpEmail: GP, replyText: PORTAL_REPLY }).reason).toBe('quote_not_in_reply');
  });
});

describe('parseAckReplyResult / buildAckReplyMessages', () => {
  it('reads strict JSON and treats anything unexpected as unclear', () => {
    expect(ack.parseAckReplyResult('{"acknowledged":"YES","how":"Portal","quote":" I did it ","summary":"Done."}')).toEqual({ acknowledged: 'yes', how: 'portal', quote: 'I did it', summary: 'Done.' });
    expect(ack.parseAckReplyResult('{"acknowledged":"probably","how":"telepathy"}')).toEqual({ acknowledged: 'unclear', how: '', quote: '', summary: '' });
    expect(ack.parseAckReplyResult('not json')).toBe(null);
  });

  it('sends the model only the doctor\'s own words as the reply', () => {
    const m = ack.buildAckReplyMessages({ replyText: PORTAL_REPLY, requestText: 'Have you acknowledged?' });
    expect(m.replyText).not.toContain('wrote:');
    expect(m.system).toMatch(/When in doubt answer "unclear"/);
  });

  it('closeNote names the route', () => {
    expect(ack.closeNote(YES)).toBe('The doctor confirmed the conditions were acknowledged on the AHPRA portal.');
    expect(ack.closeNote({ how: '' })).toBe('The doctor confirmed the conditions were acknowledged.');
  });
});

describe('server.js + admin.html wiring', () => {
  it('a reply on a followup card is routed to the compliance reader, which only acts on that card', () => {
    expect(src).toMatch(/if \(task && task\.task_type === 'followup'\) return _recordComplianceAckReply\(caseId, task, reply\);/);
    expect(src).toMatch(/if \(!meta\.conditions_tracker \|\| meta\.tracker_key !== ahpraRegGranted\.COMPLIANCE_ACK_KEY\) return null;/);
  });

  it('the card closes only when shouldAutoClose agrees, checked against the account email', () => {
    expect(src).toMatch(/complianceAckReply\.shouldAutoClose\(verdict, \{ sender: reply\.sender, gpEmail: gpEmail, replyText: reply\.text \}\)/);
    expect(src).toMatch(/var closing = decision\.close && status2 !== 'completed' && status2 !== 'cancelled';/);
    expect(src).toMatch(/patch\.completed_by = 'system:doctor_confirmed';/);
  });

  it('the card no longer insists on a forwarded Compliance Team email', () => {
    expect(src).not.toMatch(/file the Compliance Team email they forward and mark this complete/);
    expect(admin).not.toMatch(/file the Compliance Team email they forward and mark this complete/);
    expect(admin).toMatch(/The doctor replied /);
    expect(admin).toMatch(/Closed automatically\. The doctor confirmed the conditions were acknowledged/);
  });
});
