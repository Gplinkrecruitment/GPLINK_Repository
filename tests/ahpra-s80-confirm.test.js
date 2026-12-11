// Dr Hatice Akkas, 2026-12-08: AHPRA wrote "I acknowledge the receipt of the employment letters
// from your employers and can confirm that you meet the ELS via PLAB." The employment-letters card
// stayed open, the same reply spawned a second tray repeating two open items, and the "Reply to
// AHPRA to confirm receipt" card appeared while the SPPA-00 and conflict statement were still
// outstanding. These pin the pure decisions behind each fix.
import { describe, it, expect } from 'vitest';
import c from '../lib/ahpra-s80-confirm.js';

const ACK_BODY = 'Dear Dr Akkas,\n\nThank you for your email.\n\nI acknowledge the receipt of the employment letters from your employers and can confirm that you meet the ELS via PLAB.\n\nPlease submit the remaining documents by 8 January 2027.\n\nIf you have any questions, please feel free to contact me.\n\nKind regards,\n\nMeenal Kutte (She/her)';
const ITEMS = [
  { id: 'emp', title: 'Employment reference letters covering last two years (English language standard)', what: 'Provide a reference letter from employer(s) confirming continuous employment and hours per week for the last two years.' },
  { id: 'cogs', title: 'Certificate of Good Standing from Turkey', what: 'Arrange for the regulator in Turkey to email the COGS directly to COGS@ahpra.gov.au' },
  { id: 'sppa', title: 'Amended SPPA-00 with checkboxes ticked', what: 'Kindly submit the amended SPPA-00 with ticked check boxes where relevant.' }
];

describe('parseConfirmation — only real, quoted confirmations close an item', () => {
  it('accepts the employment-letters confirmation from the 8 Dec email', () => {
    const raw = JSON.stringify({ resolved: [{ id: 'emp', evidence: 'I acknowledge the receipt of the employment letters from your employers and can confirm that you meet the ELS via PLAB.' }] });
    expect(c.parseConfirmation(raw, { items: ITEMS, bodyText: ACK_BODY })).toEqual([
      { id: 'emp', evidence: 'I acknowledge the receipt of the employment letters from your employers and can confirm that you meet the ELS via PLAB.' }
    ]);
  });

  it('ignores evidence that is not in the email (a paraphrase or an invention)', () => {
    const raw = JSON.stringify({ resolved: [{ id: 'cogs', evidence: 'We have received the certificate of good standing from Turkey.' }] });
    expect(c.parseConfirmation(raw, { items: ITEMS, bodyText: ACK_BODY })).toEqual([]);
  });

  it('ignores ids we never asked about, duplicates, and too-short evidence', () => {
    const raw = JSON.stringify({ resolved: [
      { id: 'made-up', evidence: 'I acknowledge the receipt of the employment letters' },
      { id: 'emp', evidence: 'Thank you' },
      { id: 'emp', evidence: 'I acknowledge the receipt of the employment letters from your employers' },
      { id: 'emp', evidence: 'can confirm that you meet the ELS via PLAB' }
    ] });
    expect(c.parseConfirmation(raw, { items: ITEMS, bodyText: ACK_BODY }).map((r) => r.id)).toEqual(['emp']);
  });

  it('copes with curly quotes, extra spaces and a fenced reply', () => {
    const body = 'I acknowledge  the receipt of the employer’s letter and confirm the ELS is met.';
    const raw = '```json\n{"resolved":[{"id":"emp","evidence":"I acknowledge the receipt of the employer\'s letter and confirm the ELS is met."}]}\n```';
    expect(c.parseConfirmation(raw, { items: ITEMS, bodyText: body }).map((r) => r.id)).toEqual(['emp']);
  });

  it('returns nothing on junk', () => {
    expect(c.parseConfirmation('not json', { items: ITEMS, bodyText: ACK_BODY })).toEqual([]);
    expect(c.parseConfirmation('{"resolved":"x"}', { items: ITEMS, bodyText: ACK_BODY })).toEqual([]);
    expect(c.parseConfirmation(null, {})).toEqual([]);
  });

  it('the prompt lists every item id and the email text', () => {
    const p = c.buildConfirmationPrompt({ items: ITEMS, subject: 'RE: Employment Letter- 15256208', bodyText: ACK_BODY });
    ['emp', 'cogs', 'sppa', 'RE: Employment Letter- 15256208', 'meet the ELS via PLAB'].forEach((s) => expect(p).toContain(s));
    expect(c.CONFIRMATION_SYSTEM).toMatch(/remaining documents/);
  });
});

const row = (id, title, meta, status = 'waiting') => ({ id, title, status, metadata: Object.assign({ s80: true, review_status: 'active', reference: '15256208' }, meta) });
const OPEN = [
  row('emp', 'Employment reference letters covering last two years (English language standard)', { kind: 'english', mode: 'upload', owner: 'gp', deliverable: 'Employer/referee reference letters (last 2 years)' }),
  row('cogs', 'Certificate of Good Standing from Turkey', { kind: 'good_standing', mode: 'request_institution', owner: 'gp', deliverable: 'Certificate of Good Standing from Turkey', institution: 'Regulatory authority in Turkey' }),
  row('sppa', 'Amended SPPA-00 with checkboxes ticked', { kind: 'supervised_practice_plan', mode: 'team', owner: 'team', deliverable: 'Amended SPPA-00 form' }, 'open')
];

describe('findTrackedDuplicate — a re-read of the quoted notice does not make a second tray', () => {
  it('matches the two items the 8 Dec reply re-listed', () => {
    const cogs = { title: 'Certificate of Good Standing from Turkey', kind: 'good_standing', deliverable: 'Certificate of Good Standing from Turkey', institution: 'Regulatory authority in Turkey' };
    const sppa = { title: 'Amended SPPA-00 with ticked checkboxes', kind: 'supervised_practice_plan', deliverable: 'Amended SPPA-00 form' };
    expect(c.findTrackedDuplicate(cogs, OPEN, { reference: '15256208' }).id).toBe('cogs');
    expect(c.findTrackedDuplicate(sppa, OPEN, { reference: '15256208' }).id).toBe('sppa');
  });

  it('matches on wording even when the model names the deliverable differently', () => {
    const sppa = { title: 'Amended SPPA-00 with ticked checkboxes', kind: 'supervised_practice_plan', deliverable: 'Corrected supervised practice plan' };
    expect(c.findTrackedDuplicate(sppa, OPEN).id).toBe('sppa');
  });

  it('never matches a document from a different body', () => {
    const uk = { title: 'Certificate of Good Standing from the UK', kind: 'good_standing', institution: 'General Medical Council' };
    expect(c.findTrackedDuplicate(uk, OPEN)).toBeNull();
    expect(c.findTrackedDuplicate({ title: 'Certificate of Good Standing from the UK', kind: 'good_standing' }, OPEN)).toBeNull();
  });

  it('does not match a genuinely different request of the same kind', () => {
    expect(c.findTrackedDuplicate({ title: 'Supervisor availability statement for the SPPA-00', kind: 'supervised_practice_plan' }, OPEN)).toBeNull();
  });

  it('a cancelled item, a reply card, or another application never counts as tracked', () => {
    const cogs = { title: 'Certificate of Good Standing from Turkey', kind: 'good_standing', institution: 'Regulatory authority in Turkey' };
    expect(c.findTrackedDuplicate(cogs, [Object.assign({}, OPEN[1], { status: 'cancelled' })])).toBeNull();
    expect(c.findTrackedDuplicate(cogs, [row('r', 'Certificate of Good Standing from Turkey', { mode: 'reply' }, 'open')])).toBeNull();
    expect(c.findTrackedDuplicate(cogs, OPEN, { reference: '99999999' })).toBeNull();
  });

  const cogsAsk = { title: 'Certificate of Good Standing from Turkey', kind: 'good_standing', institution: 'Regulatory authority in Turkey' };
  const requested = Object.assign({}, OPEN[1], { status: 'completed', metadata: Object.assign({}, OPEN[1].metadata, { gp_marked_complete_at: '2026-12-08T11:06:37Z' }) });
  const confirmedBy = (msg) => Object.assign({}, requested, { metadata: Object.assign({}, requested.metadata, { ahpra_confirmed: { at: 'x', gmail_message_id: msg } }) });

  it('a finished item that only appears in the quoted notice is tracked (no echo on every officer reply)', () => {
    const newText = 'Thank you for your email. Please submit the remaining documents by 8 January 2027.';
    expect(c.findTrackedDuplicate(cogsAsk, [requested], { newText }).id).toBe('cogs');
    expect(c.findTrackedDuplicate(cogsAsk, [confirmedBy('m0')], { newText, messageId: 'm9' }).id).toBe('cogs');
    expect(c.findTrackedDuplicate(cogsAsk, [Object.assign({}, OPEN[1], { status: 'completed' })], { newText }).id).toBe('cogs');
  });

  it('AHPRA naming a finished item again in its own words is a chase, so it goes back to the tray', () => {
    expect(c.findTrackedDuplicate(cogsAsk, [requested], { newText: 'We have not yet received the COGS from Turkey.' })).toBeNull();
    expect(c.findTrackedDuplicate(cogsAsk, [confirmedBy('m0')], { newText: 'The Certificate of Good Standing from Turkey has expired, please provide a new one.', messageId: 'm9' })).toBeNull();
  });

  it('…unless this very email is the one confirming it', () => {
    expect(c.findTrackedDuplicate(cogsAsk, [confirmedBy('m9')], { newText: 'I confirm receipt of the Certificate of Good Standing from Turkey.', messageId: 'm9' }).id).toBe('cogs');
  });

  it('an OPEN item is tracked even when AHPRA asks for it again', () => {
    expect(c.findTrackedDuplicate(cogsAsk, OPEN, { newText: 'We are still waiting for the Certificate of Good Standing from Turkey.' }).id).toBe('cogs');
  });
});

describe('mentionsItem — does the officer\'s new text name the item?', () => {
  it('needs half or more of the title words', () => {
    expect(c.mentionsItem('Thank you for the amended SPPA-00.', 'Amended SPPA-00 with checkboxes ticked')).toBe(true);
    expect(c.mentionsItem('Please submit the remaining documents.', 'Amended SPPA-00 with checkboxes ticked')).toBe(false);
    expect(c.mentionsItem('Still waiting on the COGS from Turkey', 'Certificate of Good Standing from Turkey')).toBe(true);
    expect(c.mentionsItem('Your certificate arrived.', 'Certificate of Good Standing from Turkey')).toBe(false);
    expect(c.mentionsItem('anything', '')).toBe(false);
  });
});

describe('combinedReplyDecision — one reply, once the whole notice is dealt with', () => {
  const marked = (t) => Object.assign({}, t, { status: 'completed', metadata: Object.assign({}, t.metadata, { gp_marked_complete_at: '2026-12-08T11:06:37Z' }) });
  const done = (t) => Object.assign({}, t, { status: 'completed' });
  const confirmed = (t) => Object.assign({}, t, { status: 'completed', metadata: Object.assign({}, t.metadata, { ahpra_confirmed: { at: 'x' } }) });

  it('Dr Akkas on 8 Dec: COGS marked requested but the SPPA-00 and the letters are open, so no reply yet', () => {
    const d = c.combinedReplyDecision({ bundleItems: [OPEN[0], marked(OPEN[1]), OPEN[2]], conflictLetterOpen: true });
    expect(d.create).toBe(false);
    expect(d.reason).toBe('items_outstanding');
    expect(d.pending).toEqual([OPEN[0].title, OPEN[2].title]);
  });

  it('waits for the conflict-of-interest statement even when every item is done', () => {
    const d = c.combinedReplyDecision({ bundleItems: [confirmed(OPEN[0]), marked(OPEN[1]), done(OPEN[2])], conflictLetterOpen: true });
    expect(d).toMatchObject({ create: false, reason: 'conflict_letter_open' });
  });

  it('creates the reply once everything is done, listing only what AHPRA still has to confirm', () => {
    const d = c.combinedReplyDecision({ bundleItems: [confirmed(OPEN[0]), marked(OPEN[1]), done(OPEN[2])], conflictLetterOpen: false });
    expect(d.create).toBe(true);
    expect(d.requestedItems.map((t) => t.id)).toEqual(['cogs']);
    expect(d.uploadItems).toEqual([]);
  });

  it('no reply when AHPRA already confirmed everything the doctor requested', () => {
    const d = c.combinedReplyDecision({ bundleItems: [confirmed(OPEN[0]), confirmed(OPEN[1]), done(OPEN[2])] });
    expect(d).toMatchObject({ create: false, reason: 'nothing_to_confirm' });
  });

  it('never a second reply; a reply withdrawn as premature can be made again', () => {
    const items = [confirmed(OPEN[0]), marked(OPEN[1]), done(OPEN[2])];
    expect(c.combinedReplyDecision({ bundleItems: items.concat([row('rp', 'Reply', { mode: 'reply' }, 'open')]) }).reason).toBe('reply_exists');
    expect(c.combinedReplyDecision({ bundleItems: items.concat([row('rp', 'Reply', { mode: 'reply' }, 'cancelled')]) }).reason).toBe('reply_exists');
    expect(c.combinedReplyDecision({ bundleItems: items.concat([row('rp', 'Reply', { mode: 'reply', withdrawn_premature: true }, 'cancelled')]) }).create).toBe(true);
  });

  it('ignores removed items and items still in the review tray', () => {
    const removed = Object.assign({}, OPEN[2], { status: 'cancelled' });
    const inTray = Object.assign({}, OPEN[0], { metadata: Object.assign({}, OPEN[0].metadata, { review_status: 'pending_review' }) });
    const d = c.combinedReplyDecision({ bundleItems: [inTray, marked(OPEN[1]), removed] });
    expect(d.create).toBe(true);
  });

  it('nothing to decide for an empty notice', () => {
    expect(c.combinedReplyDecision({}).reason).toBe('no_items');
  });
});
