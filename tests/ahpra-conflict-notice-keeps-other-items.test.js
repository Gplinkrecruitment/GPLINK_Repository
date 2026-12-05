// Why this file exists (2026-12-03): on 30 Nov AHPRA sent Dr Akkas a full section 80(1)(b) notice
// asking for four things: employer reference letters (English language standard), a Certificate
// of Good Standing from Turkey, an amended SPPA-00, and a conflict-of-interest statement from the
// supervisor. Because the notice mentioned a conflict of interest, the AHPRA email route sent the
// whole email to the conflict-letter task and skipped the step that splits a notice into separate
// items. One task appeared; the other three requests had no task at all. These tests pin that the
// conflict letter takes ONLY the conflict ask and everything else still reaches the review tray.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import cl from '../lib/ahpra-conflict-letter.js';

const src = fs.readFileSync(path.join(process.cwd(), 'server.js'), 'utf8');

// What the notice reader returns for the 30 Nov notice. It folds "conflict-of-interest details"
// under the SPPA-00 item (lib/ahpra-s80.js ownership rule), so the conflict ask is NOT its own item.
const AKKAS_ITEMS = [
  { title: 'Employer reference letters (English language skills)', detail: 'Provide a letter from your employer(s) from the past two years confirming your employment.', gp_instructions: 'Ask each employer for a letter.', sub_items: [], owner: 'gp', mode: 'upload', kind: 'other' },
  { title: 'Certificate of Good Standing from Turkey', detail: 'Arrange for the regulator to email the COGS directly to COGS@ahpra.gov.au', gp_instructions: 'Ask the Turkish regulator to send it.', sub_items: [], owner: 'gp', mode: 'request_institution', kind: 'good_standing' },
  {
    title: 'Amended supervised practice plan (SPPA-00)',
    detail: 'The submitted SPPA-00 does not show any tick boxes crossed/checked. Kindly submit the amended SPPA-00. We need a statement directly from Dr Tarig Mahmoud detailing how the conflicts of interest will be managed.',
    gp_instructions: '', team_instructions: 'Re-issue the SPPA-00 with the boxes ticked.',
    sub_items: [{ label: 'Amended SPPA-00 with ticked check boxes', done: false }, { label: 'Statement from Dr Tarig Mahmoud on how the conflict of interest will be managed', done: false }],
    owner: 'team', mode: 'team', kind: 'supervised_practice_plan'
  }
];

describe('splitOutConflictItems — the conflict letter takes only the conflict ask', () => {
  it('keeps every other request in the Dr Akkas notice, including the SPPA-00 amendment the conflict ask sat under', () => {
    const r = cl.splitOutConflictItems(AKKAS_ITEMS);
    expect(r.items.map((i) => i.title)).toEqual([
      'Employer reference letters (English language skills)',
      'Certificate of Good Standing from Turkey',
      'Amended supervised practice plan (SPPA-00)'
    ]);
    expect(r.dropped).toBe(0);
    expect(r.trimmed).toBe(1);
  });

  it('removes the conflict sub-item from the kept SPPA-00 item and tells the team it has its own task', () => {
    const sppa = cl.splitOutConflictItems(AKKAS_ITEMS).items[2];
    expect(sppa.sub_items).toEqual([{ label: 'Amended SPPA-00 with ticked check boxes', done: false }]);
    expect(sppa.team_instructions).toContain('Re-issue the SPPA-00 with the boxes ticked.');
    expect(sppa.team_instructions).toContain(cl.CONFLICT_HANDLED_NOTE);
  });

  it('does not change the caller\'s items', () => {
    const before = JSON.stringify(AKKAS_ITEMS);
    cl.splitOutConflictItems(AKKAS_ITEMS);
    expect(JSON.stringify(AKKAS_ITEMS)).toBe(before);
  });

  it('drops an item that IS the conflict ask (named in the title)', () => {
    const r = cl.splitOutConflictItems([
      { title: 'Conflict of interest statement', detail: 'How will it be managed?', sub_items: [] },
      { title: 'Updated CV', detail: 'Explain the gaps.', sub_items: [] }
    ]);
    expect(r.items.map((i) => i.title)).toEqual(['Updated CV']);
    expect(r.dropped).toBe(1);
  });

  it('drops an item whose deliverable is the conflict statement even when the title does not say so', () => {
    const r = cl.splitOutConflictItems([{ title: 'Statement from the supervisor', deliverable: 'Conflict-of-interest management statement', detail: '', sub_items: [] }]);
    expect(r.items).toEqual([]);
    expect(r.dropped).toBe(1);
  });

  it('a notice that asked for nothing but the conflict statement leaves no items', () => {
    expect(cl.splitOutConflictItems([{ title: 'Conflict-of-interest confirmation', detail: 'Still outstanding.', sub_items: [] }]).items).toEqual([]);
  });

  it('accepts plain-string sub-items and does not repeat the note', () => {
    const once = cl.splitOutConflictItems([{ title: 'SPPA-00', detail: 'amend it', sub_items: ['Section G', 'conflict of interest details'] }]).items[0];
    expect(once.sub_items).toEqual(['Section G']);
    const twice = cl.splitOutConflictItems([{ title: 'x', detail: 'conflict of interest', team_instructions: cl.CONFLICT_HANDLED_NOTE }]).items[0];
    expect(twice.team_instructions).toBe(cl.CONFLICT_HANDLED_NOTE);
  });

  it('is safe on empty input', () => {
    expect(cl.splitOutConflictItems(null)).toEqual({ items: [], dropped: 0, trimmed: 0 });
    expect(cl.splitOutConflictItems([null, undefined])).toEqual({ items: [], dropped: 0, trimmed: 0 });
  });
});

describe('server.js wiring — a conflict ask no longer skips the notice breakdown', () => {
  it('the tray step is not gated on the conflict letter', () => {
    expect(src).not.toMatch(/if \(!suppressedByConflictLetter && \(triage\.response_type === 'request_from_gp'/);
    expect(src).toMatch(/if \(_isAhpraRequestNotice\) \{/);
  });

  it('the bundle is told to leave the conflict ask to the conflict letter', () => {
    expect(src).toMatch(/skipConflictItems: suppressedByConflictLetter \}\);/);
    expect(src).toMatch(/items = splitOutConflictItems\(items\)\.items;/);
  });

  it('only a conflict-only notice stays suppressed; a failed breakdown falls back to a visible card', () => {
    expect(src).toMatch(/_s80ConflictOnly = !!\(_s80Bundle && _s80Bundle\.reason === 'conflict_handled_by_letter'\);/);
    expect(src).toMatch(/if \(suppressedByConflictLetter && !_s80ConflictOnly\) suppressedByConflictLetter = false;/);
  });
});
