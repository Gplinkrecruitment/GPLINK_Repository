// Dashboard form editor, part 1: read and amend ANY PDF form (or a flat scan) at the dict level.
// Trigger: Dr Hatice Akkas's SPPA-00 went to AHPRA with 83 of 90 tick boxes empty and AHPRA asked
// for it again "with ticked check boxes". Staff had no way to amend the form in the dashboard.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const { isPdfBuffer, listFormFields, applyFormEdits, MARK_KINDS } = require('../lib/pdf-form-edit.js');
const { extractSppaFormFields } = require('../lib/sppa-pdf-fill.js');
const { PDFDocument, PDFName, PDFString, PDFArray, PDFDict, PDFRawStream, decodePDFRawStream, degrees } = require('pdf-lib');

const TEMPLATE = fs.readFileSync(fileURLToPath(new URL('../documents/sppa-00-template.pdf', import.meta.url)));

async function buildForm({ checked = false, choice = null } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const form = doc.getForm();
  const tf = form.createTextField('name');
  tf.setText('Old value');
  tf.addToPage(page, { x: 50, y: 700, width: 200, height: 20 });
  const cb = form.createCheckBox('agree');
  cb.addToPage(page, { x: 50, y: 650, width: 14, height: 14 });
  if (checked) cb.check();
  const rg = form.createRadioGroup('choice');
  rg.addOptionToPage('A', page, { x: 50, y: 600, width: 14, height: 14 });
  rg.addOptionToPage('B', page, { x: 100, y: 600, width: 14, height: 14 });
  if (choice) rg.select(choice);
  const nested = form.createTextField('parent.child');
  nested.addToPage(page, { x: 50, y: 550, width: 200, height: 20 });
  const dd = form.createDropdown('pick');
  dd.setOptions(['x', 'y']);
  dd.select('x');
  dd.addToPage(page, { x: 50, y: 500, width: 120, height: 20 });
  // pdf-lib cannot create a signature field, so build one by hand.
  const sigRef = doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: PDFString.of('sig1'), Rect: [50, 400, 250, 430], F: 4, P: page.ref
  }));
  form.acroForm.addField(sigRef);
  page.node.addAnnot(sigRef);
  return Buffer.from(await doc.save());
}

function byName(list) {
  const out = {};
  list.forEach((f) => { out[f.name] = f; });
  return out;
}

// Decoded content of one page: how many content streams and their joined text.
function pageContent(doc, i) {
  const page = doc.getPages()[i];
  const c = page.node.lookup(PDFName.of('Contents'));
  const streams = c instanceof PDFArray ? Array.from({ length: c.size() }, (_, k) => c.lookup(k)) : (c ? [c] : []);
  let text = '';
  for (const s of streams) {
    const bytes = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents();
    text += Buffer.from(bytes).toString('latin1') + '\n';
  }
  return { count: streams.length, length: text.length, text };
}

// Index of the page whose /Annots hold the (first) widget of a top-level field.
function pageOfField(doc, name) {
  const fields = doc.catalog.lookup(PDFName.of('AcroForm')).lookup(PDFName.of('Fields'));
  let target = null;
  for (let i = 0; i < fields.size(); i++) {
    const f = fields.lookup(i);
    const t = f.lookup(PDFName.of('T'));
    if (t && t.decodeText() === name) { target = f; break; }
  }
  if (!target) return -1;
  const kids = target.lookup(PDFName.of('Kids'));
  const widget = kids instanceof PDFArray ? kids.lookup(0) : target;
  const pages = doc.getPages();
  for (let p = 0; p < pages.length; p++) {
    const annots = pages[p].node.Annots();
    if (!annots) continue;
    for (let a = 0; a < annots.size(); a++) if (annots.lookup(a) === widget) return p;
  }
  return -1;
}

function fieldDict(doc, name) {
  const fields = doc.catalog.lookup(PDFName.of('AcroForm')).lookup(PDFName.of('Fields'));
  for (let i = 0; i < fields.size(); i++) {
    const f = fields.lookup(i);
    const t = f.lookup(PDFName.of('T'));
    if (t && t.decodeText() === name) return f;
  }
  return null;
}

describe('isPdfBuffer', () => {
  it('finds the %PDF- header in the first 1024 bytes only', () => {
    expect(isPdfBuffer(Buffer.from('%PDF-1.7\n...'))).toBe(true);
    expect(isPdfBuffer(Buffer.concat([Buffer.alloc(200, 0x20), Buffer.from('%PDF-1.4')]))).toBe(true);
    expect(isPdfBuffer(new Uint8Array(Buffer.from('%PDF-1.4')))).toBe(true);
    expect(isPdfBuffer(Buffer.concat([Buffer.alloc(1100, 0x20), Buffer.from('%PDF-1.4')]))).toBe(false);
    expect(isPdfBuffer(Buffer.from('hello world'))).toBe(false);
    expect(isPdfBuffer(Buffer.from('%PDF'))).toBe(false);
    expect(isPdfBuffer('%PDF-1.4')).toBe(false);
    expect(isPdfBuffer(null)).toBe(false);
    expect(isPdfBuffer(undefined)).toBe(false);
  });

  it('MARK_KINDS lists the three mark kinds', () => {
    expect(MARK_KINDS).toEqual(['tick', 'cross', 'text']);
  });
});

describe('listFormFields + applyFormEdits on a form built with pdf-lib', () => {
  it('lists names, types, values and options (nested names fully qualified)', async () => {
    const list = byName(await listFormFields(await buildForm()));
    expect(list.name).toEqual({ name: 'name', type: 'text', value: 'Old value' });
    expect(list.agree).toEqual({ name: 'agree', type: 'checkbox', value: false });
    // Options are the kids' appearance-state names, as pdf.js reports buttonValue. pdf-lib names
    // them '0', '1' and keeps 'A', 'B' in /Opt.
    expect(list.choice).toEqual({ name: 'choice', type: 'radio', value: '', options: ['0', '1'] });
    expect(list['parent.child']).toEqual({ name: 'parent.child', type: 'text', value: '' });
    expect(list.parent).toBeUndefined();
    expect(list.pick).toEqual({ name: 'pick', type: 'choice', value: 'x', options: ['x', 'y'] });
    expect(list.sig1).toEqual({ name: 'sig1', type: 'signature', value: '' });
  }, 30000);

  it('amends every editable type, skips unknown names and signatures, and a re-read shows the new values', async () => {
    const src = await buildForm();
    const before = pageContent(await PDFDocument.load(src), 0);
    const newText = 'Dr Akkas (amended) \\ café';
    const res = await applyFormEdits(src, {
      fields: [
        { name: 'name', value: newText },
        { name: 'agree', value: true },
        { name: 'choice', value: 'B' },
        { name: 'parent.child', value: 'Kid value' },
        { name: 'pick', value: 'y' },
        { name: 'nope', value: 'x' },
        { name: 'sig1', value: 'forged' }
      ]
    });
    expect(Buffer.isBuffer(res.buffer)).toBe(true);
    expect(res.amended).toBe(5);
    expect(res.marked).toBe(0);
    expect(res.skipped).toEqual(['nope', 'sig1']);

    const list = byName(await listFormFields(res.buffer));
    expect(list.name.value).toBe(newText);
    expect(list.agree.value).toBe(true);
    expect(list.choice.value).toBe('1');
    expect(list['parent.child'].value).toBe('Kid value');
    expect(list.pick.value).toBe('y');

    // A second, independent reader (pdf-lib's own form API) agrees.
    const out = await PDFDocument.load(res.buffer);
    const form = out.getForm();
    expect(form.getTextField('name').getText()).toBe(newText);
    expect(form.getCheckBox('agree').isChecked()).toBe(true);
    expect(form.getRadioGroup('choice').getSelected()).toBe('B');
    expect(form.getTextField('parent.child').getText()).toBe('Kid value');

    // The signature field is untouched; NeedAppearances is the fallback for text.
    expect(fieldDict(out, 'sig1').has(PDFName.of('V'))).toBe(false);
    expect(String(out.catalog.lookup(PDFName.of('AcroForm')).get(PDFName.of('NeedAppearances')))).toBe('true');

    // Ink: the ticked box and the selected radio each got an X in the page content.
    const after = pageContent(out, 0);
    expect(after.count).toBeGreaterThan(before.count);
    expect(after.length).toBeGreaterThan(before.length);
    expect((after.text.match(/\bl\b/g) || []).length).toBeGreaterThanOrEqual(4);
  }, 30000);

  it('rebuilds the text widget appearance so the value is drawn inside the box', async () => {
    const res = await applyFormEdits(await buildForm(), { fields: [{ name: 'name', value: 'Inside' }] });
    const out = await PDFDocument.load(res.buffer);
    const field = fieldDict(out, 'name');
    const kids = field.lookup(PDFName.of('Kids'));
    const widget = kids instanceof PDFArray ? kids.lookup(0) : field;
    const n = widget.lookup(PDFName.of('AP')).lookup(PDFName.of('N'));
    const content = Buffer.from(n instanceof PDFRawStream ? decodePDFRawStream(n).decode() : n.getContents()).toString('latin1');
    expect(content).toContain(Buffer.from('Inside', 'latin1').toString('hex').toUpperCase());
    expect(content).toMatch(/Tj/);
  }, 30000);

  it('unticking a checkbox sets /V and /AS to Off and draws no ink', async () => {
    const src = await buildForm({ checked: true, choice: 'A' });
    expect(byName(await listFormFields(src)).agree.value).toBe(true);
    const before = pageContent(await PDFDocument.load(src), 0);
    const res = await applyFormEdits(src, { fields: [{ name: 'agree', value: 'Off' }, { name: 'choice', value: '' }] });
    expect(res.amended).toBe(2);
    const out = await PDFDocument.load(res.buffer);
    const cb = fieldDict(out, 'agree');
    expect(String(cb.get(PDFName.of('V')))).toBe('/Off');
    const kids = cb.lookup(PDFName.of('Kids'));
    const widget = kids instanceof PDFArray ? kids.lookup(0) : cb;
    expect(String(widget.get(PDFName.of('AS')))).toBe('/Off');
    const list = byName(await listFormFields(res.buffer));
    expect(list.agree.value).toBe(false);
    expect(list.choice.value).toBe('');
    const after = pageContent(out, 0);
    expect(after.count).toBe(before.count);
    expect(after.length).toBe(before.length);
  }, 30000);

  it('accepts the documented checkbox spellings and rejects an unknown radio option', async () => {
    const src = await buildForm();
    for (const v of ['Yes', 'On', 'true']) {
      const r = await applyFormEdits(src, { fields: [{ name: 'agree', value: v }] });
      expect(byName(await listFormFields(r.buffer)).agree.value).toBe(true);
    }
    // A radio takes its state name ('1') or the readable /Opt value ('B').
    for (const v of ['1', 'B']) {
      const r = await applyFormEdits(src, { fields: [{ name: 'choice', value: v }] });
      expect(byName(await listFormFields(r.buffer)).choice.value).toBe('1');
    }
    const bad = await applyFormEdits(src, { fields: [{ name: 'choice', value: 'Z' }, { name: 'agree', value: 'maybe' }] });
    expect(bad.amended).toBe(0);
    expect(bad.skipped).toEqual(['choice', 'agree']);
  }, 30000);
});

describe('the real AHPRA SPPA-00 template (malformed fields)', () => {
  it('lists the whole field tree, including the Attach boxes and the q7 radio', async () => {
    const list = await listFormFields(TEMPLATE);
    expect(list.length).toBeGreaterThan(150);
    const f = byName(list);
    expect(f.Attach_SectionB1).toEqual({ name: 'Attach_SectionB1', type: 'checkbox', value: false });
    expect(f.cb_Checklist1.type).toBe('checkbox');
    expect(f.q7.type).toBe('radio');
    expect(f.q7.options).toHaveLength(2);
    expect(f['Family name-q1'].type).toBe('text');
    // The typeless junk parents ("Org-15b" with a widgetless kid named "1") are not fields;
    // the real top-level fields whose /T is literally "Org-15b.0" are.
    expect(f['Org-15b']).toBeUndefined();
    expect(f['Org-15b.1']).toBeUndefined();
    expect(f['Org-15b.0'] && f['Org-15b.0'].type).toBe('text');
    const counts = {};
    list.forEach((x) => { counts[x.type] = (counts[x.type] || 0) + 1; });
    expect(counts).toEqual({ text: 95, checkbox: 90, radio: 7, signature: 4 });
  }, 30000);

  it('ticks boxes, sets text, selects q7, and bakes ink onto the affected pages', async () => {
    const list = byName(await listFormFields(TEMPLATE));
    const q7No = list.q7.options[1];
    const src = await PDFDocument.load(TEMPLATE, { ignoreEncryption: true });
    const pB1 = pageOfField(src, 'Attach_SectionB1');
    const pCk = pageOfField(src, 'cb_Checklist1');
    const pQ7 = pageOfField(src, 'q7');
    expect(pB1).toBeGreaterThanOrEqual(0);
    expect(pCk).toBeGreaterThanOrEqual(0);
    const before = {};
    [pB1, pCk, pQ7].forEach((p) => { before[p] = pageContent(src, p); });

    const res = await applyFormEdits(TEMPLATE, {
      fields: [
        { name: 'Attach_SectionB1', value: true },
        { name: 'cb_Checklist1', value: 'Yes' },
        { name: 'Family name-q1', value: 'Akkas' },
        { name: 'q7', value: q7No },
        { name: 'ProposedDateSP-start', value: '01/05/2027' }
      ]
    });
    expect(res.skipped).toEqual([]);
    expect(res.amended).toBe(5);

    const again = byName(await listFormFields(res.buffer));
    expect(again.Attach_SectionB1.value).toBe(true);
    expect(again.cb_Checklist1.value).toBe(true);
    expect(again['Family name-q1'].value).toBe('Akkas');
    expect(again.q7.value).toBe(q7No);
    expect(again['ProposedDateSP-start'].value).toBe('01/05/2027');

    // The existing SPPA reader (readSppaPracticeStatus depends on it) still reads our output.
    const legacy = byName(await extractSppaFormFields(res.buffer));
    expect(legacy['Family name-q1'].value).toBe('Akkas');
    expect(legacy.q7.value).toBe('No');

    const out = await PDFDocument.load(res.buffer, { ignoreEncryption: true });
    [pB1, pCk, pQ7].forEach((p) => {
      const after = pageContent(out, p);
      expect(after.count).toBeGreaterThan(before[p].count);
      expect(after.length).toBeGreaterThan(before[p].length);
    });
    // Output is written without object streams, and no dict key carries a literal slash
    // (pdf-lib writes those as #2F, which macOS Preview and print pipelines reject).
    expect(res.buffer.includes(Buffer.from('/ObjStm'))).toBe(false);
    expect(res.buffer.includes(Buffer.from('/#2F'))).toBe(false);
  }, 60000);

  it('an "Attach" push button (solid grey, painted over the page) shows the tick in its own appearance, and an untick restores it', async () => {
    const src = await PDFDocument.load(TEMPLATE, { ignoreEncryption: true });
    const origN = fieldDict(src, 'Attach_SectionB1').lookup(PDFName.of('AP')).get(PDFName.of('N'));
    const ticked = await applyFormEdits(TEMPLATE, { fields: [{ name: 'Attach_SectionB1', value: true }] });
    const out = await PDFDocument.load(ticked.buffer, { ignoreEncryption: true });
    const n = fieldDict(out, 'Attach_SectionB1').lookup(PDFName.of('AP')).lookup(PDFName.of('N'));
    expect(String(n.dict.get(PDFName.of('GPLinkTickOverlay')))).toBe(String(origN));
    const content = Buffer.from(decodePDFRawStream(n).decode()).toString('latin1');
    expect(content).toContain('/GPOrig Do');
    expect(content).toMatch(/ l S/);

    const unticked = await applyFormEdits(ticked.buffer, { fields: [{ name: 'Attach_SectionB1', value: false }] });
    expect(unticked.amended).toBe(1);
    const back = await PDFDocument.load(unticked.buffer, { ignoreEncryption: true });
    const field = fieldDict(back, 'Attach_SectionB1');
    expect(String(field.lookup(PDFName.of('AP')).get(PDFName.of('N')))).toBe(String(origN));
    expect(byName(await listFormFields(unticked.buffer)).Attach_SectionB1.value).toBe(false);
  }, 60000);

  it('a multiline text field round-trips', async () => {
    const list = byName(await listFormFields(TEMPLATE));
    const multi = 'Conflicts_Question7';
    expect(list[multi] && list[multi].type).toBe('text');
    const long = 'The supervisor is the practice owner. Any conflict will be managed by an alternate supervisor.\nSecond line.';
    const res = await applyFormEdits(TEMPLATE, { fields: [{ name: multi, value: long }] });
    expect(res.amended).toBe(1);
    expect(byName(await listFormFields(res.buffer))[multi].value).toBe(long);
  }, 60000);
});

describe('free marks on a flat PDF', () => {
  async function flat(pages = 2, rotation = 0) {
    const doc = await PDFDocument.create();
    for (let i = 0; i < pages; i++) {
      const p = doc.addPage([595, 842]);
      p.drawText('scanned page ' + i, { x: 50, y: 800, size: 12 });
      if (rotation) p.setRotation(degrees(rotation));
    }
    return Buffer.from(await doc.save());
  }

  it('draws ticks, crosses and text, counts them, and skips bad marks without throwing', async () => {
    const src = await flat(2);
    const srcDoc = await PDFDocument.load(src);
    const b0 = pageContent(srcDoc, 0);
    const b1 = pageContent(srcDoc, 1);
    const res = await applyFormEdits(src, {
      marks: [
        { page: 0, kind: 'tick', x: 100, y: 500 },
        { page: 1, kind: 'cross', x: 120, y: 520, size: 16 },
        { page: 0, kind: 'text', x: 60, y: 300, text: 'Amended by GP Link' },
        { page: 0, kind: 'text', x: 60, y: 280, text: 'Ticked ✓ done 😀 ok', size: 9 },
        // invalid: each is skipped
        { page: 2, kind: 'tick', x: 10, y: 10 },
        { page: -1, kind: 'tick', x: 10, y: 10 },
        { page: 0.5, kind: 'tick', x: 10, y: 10 },
        { page: 0, kind: 'tick', x: NaN, y: 10 },
        { page: 0, kind: 'tick', x: 10, y: Infinity },
        { page: 0, kind: 'tick', x: 10, y: 10, size: 'big' },
        { page: 0, kind: 'text', x: 10, y: 10, text: '' },
        { page: 0, kind: 'text', x: 10, y: 10, text: '   ' },
        { page: 0, kind: 'text', x: 10, y: 10 },
        { page: 0, kind: 'circle', x: 10, y: 10 },
        null,
        'tick'
      ]
    });
    expect(res.marked).toBe(4);
    expect(res.amended).toBe(0);
    expect(res.skipped).toEqual([]);
    const out = await PDFDocument.load(res.buffer);
    const a0 = pageContent(out, 0);
    const a1 = pageContent(out, 1);
    expect(a0.count).toBeGreaterThan(b0.count);
    expect(a0.length).toBeGreaterThan(b0.length);
    expect(a1.length).toBeGreaterThan(b1.length);
    // Characters Helvetica cannot encode become '?', the rest is kept.
    expect(a0.text).toContain(Buffer.from('Ticked ? done ? ok', 'latin1').toString('hex').toUpperCase());
    expect(await listFormFields(res.buffer)).toEqual([]);
  }, 30000);

  it('caps text marks at 300 characters', async () => {
    const res = await applyFormEdits(await flat(1), { marks: [{ page: 0, kind: 'text', x: 20, y: 20, text: 'a'.repeat(500) }] });
    expect(res.marked).toBe(1);
    const a0 = pageContent(await PDFDocument.load(res.buffer), 0);
    expect(a0.text).toContain('61'.repeat(300));
    expect(a0.text).not.toContain('61'.repeat(301));
  }, 30000);

  it('a text mark on a page rotated 90 degrees is drawn turned with the page, and counted', async () => {
    const res = await applyFormEdits(await flat(1, 90), {
      marks: [
        { page: 0, kind: 'text', x: 300, y: 400, text: 'Rotated note' },
        { page: 0, kind: 'tick', x: 300, y: 300 }
      ]
    });
    expect(res.marked).toBe(2);
    const a0 = pageContent(await PDFDocument.load(res.buffer), 0);
    // Text matrix cos sin -sin cos x y Tm with a 90 degree turn: [~0 1 -1 ~0 300 400].
    expect(a0.text).toMatch(/\s1 -1 [-\d.e]+ 300 400 Tm/);
  }, 30000);

  it('pages rotated 180 and 270 take marks without throwing', async () => {
    for (const rot of [180, 270]) {
      const res = await applyFormEdits(await flat(1, rot), {
        marks: [{ page: 0, kind: 'text', x: 200, y: 200, text: 'x' }, { page: 0, kind: 'cross', x: 100, y: 100 }]
      });
      expect(res.marked).toBe(2);
    }
  }, 30000);
});

describe('bad input', () => {
  it('applyFormEdits and listFormFields reject bytes that are not a PDF', async () => {
    await expect(applyFormEdits(Buffer.from('hello, not a pdf'), { fields: [] })).rejects.toMatchObject({ code: 'NOT_PDF' });
    await expect(listFormFields(Buffer.from('hello'))).rejects.toMatchObject({ code: 'NOT_PDF' });
    await expect(applyFormEdits(null, {})).rejects.toThrow();
  });

  it('refuses an encrypted PDF rather than writing plain text into it', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({ Filter: 'Standard', V: 2, R: 3 }));
    const enc = Buffer.from(await doc.save());
    await expect(applyFormEdits(enc, { marks: [{ page: 0, kind: 'tick', x: 10, y: 10 }] })).rejects.toMatchObject({ code: 'PDF_ENCRYPTED' });
    await expect(listFormFields(enc)).rejects.toMatchObject({ code: 'PDF_ENCRYPTED' });
  });

  it('a PDF with no form and no edits still saves', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    const res = await applyFormEdits(Buffer.from(await doc.save()), { fields: [{ name: 'x', value: 'y' }] });
    expect(res).toMatchObject({ amended: 0, marked: 0, skipped: ['x'] });
    expect(isPdfBuffer(res.buffer)).toBe(true);
  });
});

// ── Flattening ────────────────────────────────────────────────────────────────────────────────
// AHPRA wrote that Dr Akkas's SPPA-00 "does not show any tick boxes crossed/checked". Every tick
// was on the form, but only as a field state in the fillable layer, which AHPRA's system did not
// draw (and macOS Preview hid her dates the same way). A flattened copy has no such layer: what a
// viewer would have drawn is part of the page.
describe('flattenPdf', () => {
  const { flattenPdf } = require('../lib/pdf-form-edit.js');

  function annotSubtypes(doc, i) {
    const an = doc.getPages()[i].node.Annots();
    const out = [];
    for (let k = 0; an && k < an.size(); k++) out.push(an.lookup(k).lookup(PDFName.of('Subtype')).decodeText());
    return out;
  }
  function flatDrawings(doc, i) {
    const res = doc.getPages()[i].node.Resources();
    const xo = res && res.lookup(PDFName.of('XObject'));
    return xo ? xo.keys().map((k) => k.decodeText()).filter((k) => /^GPFlat/.test(k)) : [];
  }

  it('bakes every field into the page and removes the fillable layer', async () => {
    const buf = await buildForm({ checked: true, choice: 'B' });
    const r = await flattenPdf(buf);
    expect(r.changed).toBe(true);
    expect(r.flattened).toBeGreaterThanOrEqual(6); // 2 text, 1 box, 2 radios, 1 dropdown
    expect(await listFormFields(r.buffer)).toEqual([]);
    const doc = await PDFDocument.load(r.buffer);
    expect(doc.catalog.get(PDFName.of('AcroForm'))).toBeUndefined();
    expect(annotSubtypes(doc, 0)).toEqual([]);
    const names = flatDrawings(doc, 0);
    expect(names.length).toBe(r.flattened);
    // Each drawing is placed by its own "q <matrix> cm /GPFlat-n Do Q" in the page content.
    const content = pageContent(doc, 0).text;
    names.forEach((n) => { expect(content).toMatch(new RegExp('cm\\s+/' + n + ' Do')); });
  });

  it('draws the state on show: a ticked box bakes its "on" picture, an empty one its "off"', async () => {
    const tickedSrc = await PDFDocument.load(await buildForm({ checked: true }));
    const emptySrc = await PDFDocument.load(await buildForm({ checked: false }));
    const stateOf = (doc) => {
      const an = doc.getPages()[0].node.Annots();
      for (let k = 0; k < an.size(); k++) {
        const w = an.lookup(k);
        const parentT = w.lookup(PDFName.of('T')) || (w.lookup(PDFName.of('Parent')) && w.lookup(PDFName.of('Parent')).lookup(PDFName.of('T')));
        if (parentT && parentT.decodeText() === 'agree') return w.lookup(PDFName.of('AS')).decodeText();
      }
      return null;
    };
    expect(stateOf(tickedSrc)).not.toBe('Off');
    expect(stateOf(emptySrc)).toBe('Off');
    const a = await flattenPdf(Buffer.from(await tickedSrc.save()));
    const b = await flattenPdf(Buffer.from(await emptySrc.save()));
    // Same form, different answer: the flattened pages must differ, or the tick was lost.
    expect(a.buffer.equals(b.buffer)).toBe(false);
    expect(a.flattened).toBe(b.flattened);
  });

  it('is harmless to repeat, and leaves a file with nothing to flatten byte for byte the same', async () => {
    const once = await flattenPdf(await buildForm({ checked: true }));
    const twice = await flattenPdf(once.buffer);
    expect(twice).toMatchObject({ changed: false, flattened: 0 });
    expect(twice.buffer.equals(once.buffer)).toBe(true);

    const plain = await PDFDocument.create();
    plain.addPage([300, 300]).drawText('A scanned page');
    const plainBuf = Buffer.from(await plain.save());
    const r = await flattenPdf(plainBuf);
    expect(r.changed).toBe(false);
    expect(r.buffer.equals(plainBuf)).toBe(true);
  });

  it('keeps links, bakes typed notes and stamps, and leaves a note with nothing to draw', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const apRef = doc.context.register(doc.context.stream('0 0 1 rg 0 0 50 20 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 50, 20] }));
    const add = (obj) => page.node.addAnnot(doc.context.register(doc.context.obj(obj)));
    add({ Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 60, 30] });
    add({ Type: 'Annot', Subtype: 'FreeText', Rect: [100, 100, 200, 140], AP: { N: apRef }, Contents: PDFString.of('2 weeks after commencement') });
    add({ Type: 'Annot', Subtype: 'Stamp', Rect: [100, 200, 300, 280], AP: { N: apRef } });
    add({ Type: 'Annot', Subtype: 'Text', Rect: [300, 300, 320, 320], Contents: PDFString.of('sticky note, no picture') });
    add({ Type: 'Annot', Subtype: 'FreeText', Rect: [10, 300, 60, 320], AP: { N: apRef }, F: 2 }); // hidden
    const r = await flattenPdf(Buffer.from(await doc.save()));
    expect(r).toMatchObject({ changed: true, flattened: 2 });
    const out = await PDFDocument.load(r.buffer);
    expect(annotSubtypes(out, 0)).toEqual(['Link', 'Text', 'FreeText']);
    const content = pageContent(out, 0).text;
    // Stretched from its 50x20 box onto each annotation's rectangle, as a viewer would place it.
    expect(content).toMatch(/2 0 0 2 100 100 cm/);
    expect(content).toMatch(/4 0 0 4 100 200 cm/);
  });

  it('draws a typed value that has no picture of its own (the viewer was meant to draw it)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 400]);
    const ref = doc.context.register(doc.context.obj({
      Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('start_date'), V: PDFString.of('01/07/2027'),
      Rect: [50, 300, 250, 320], F: 4, P: page.ref
    }));
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [ref], NeedAppearances: true }));
    page.node.addAnnot(ref);
    const r = await flattenPdf(Buffer.from(await doc.save()));
    expect(r).toMatchObject({ changed: true, flattened: 1 });
    const out = await PDFDocument.load(r.buffer);
    const xo = out.getPages()[0].node.Resources().lookup(PDFName.of('XObject'));
    const key = xo.keys().find((k) => /^GPFlat/.test(k.decodeText()));
    const stream = xo.lookup(key);
    const drawn = Buffer.from(stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents()).toString('latin1');
    expect(drawn).toContain('Tj');
    expect(annotSubtypes(out, 0)).toEqual([]);
  });

  it('flattens the real SPPA-00 with ticks set: no field is left and each answer is drawn', async () => {
    const edited = await applyFormEdits(TEMPLATE, { fields: [{ name: 'HP_q1-5', value: true }, { name: 'Family name-q1', value: 'Akkas' }, { name: 'cb_Checklist1', value: true }] });
    expect(edited.amended).toBe(3);
    const before = await listFormFields(edited.buffer);
    const r = await flattenPdf(edited.buffer);
    expect(r.changed).toBe(true);
    expect(r.flattened).toBeGreaterThan(before.length * 0.8);
    expect(await listFormFields(r.buffer)).toEqual([]);
    const out = await PDFDocument.load(r.buffer);
    let widgets = 0, links = 0;
    out.getPages().forEach((_, i) => annotSubtypes(out, i).forEach((s) => { if (s === 'Widget') widgets++; if (s === 'Link') links++; }));
    expect(widgets).toBe(0);
    expect(links).toBeGreaterThan(0); // the form's own links still work
    expect(out.getPageCount()).toBe((await PDFDocument.load(TEMPLATE)).getPageCount());
  });

  it('refuses what it cannot read rather than passing it off as flattened', async () => {
    await expect(flattenPdf(Buffer.from('hello'))).rejects.toMatchObject({ code: 'NOT_PDF' });
    await expect(flattenPdf(Buffer.from('%PDF-1.7\nbroken'))).rejects.toMatchObject({ code: 'PDF_UNREADABLE' });
  });
});
