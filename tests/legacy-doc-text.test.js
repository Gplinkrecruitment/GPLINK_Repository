// lib/legacy-doc-text.js — words out of an old-style Word (.doc) file, so the
// CV check and the wrong-owner name guard can still run on one. The fixture is
// a genuine Word 97 file made with macOS textutil; the person in it is invented.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../lib/legacy-doc-text.js');
const REAL_DOC = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-cv-legacy.doc'));
const NO_TEXT_DOC = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-no-text-legacy.doc'));
const CHINESE_DOC = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-cv-legacy-chinese.doc'));
const MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

describe('extractLegacyDocText', () => {
  it('reads a real .doc through its piece table: name first, then the body', () => {
    const out = lib.extractLegacyDocText(REAL_DOC);
    expect(out.method).toBe('pieces');
    expect(out.usable).toBe(true);
    expect(out.text.startsWith('Dr Amara Okafor')).toBe(true);
    for (const phrase of ['Curriculum Vitae', 'Career history', 'Riverside Medical Centre', 'University of Manchester', 'Joint injections', 'Dr Helen Brandt']) {
      expect(out.text).toContain(phrase);
    }
    // Plain text only: no control characters left behind.
    // eslint-disable-next-line no-control-regex
    expect(out.text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
  });

  // Where the WordDocument stream starts in the fixture (its 0xA5EC marker).
  function wordStreamOffset(buf) {
    for (let off = 512; off + 2 <= buf.length; off += 512) if (buf.readUInt16LE(off) === 0xa5ec) return off;
    throw new Error('no WordDocument stream in fixture');
  }

  it('falls back to scraping the Word stream when its text map cannot be followed', () => {
    const bent = Buffer.from(REAL_DOC);
    bent.writeUInt32LE(0x7fffffff, wordStreamOffset(bent) + 0x1a6); // piece-table length: nonsense
    const out = lib.extractLegacyDocText(bent);
    expect(out.isWord).toBe(true);
    expect(out.method).toBe('scrape');
    expect(out.usable).toBe(true);
    expect(out.text).toContain('Amara Okafor');
    // The container's own labels are never passed off as the doctor's words.
    expect(out.text).not.toMatch(/Root Entry|SummaryInformation|WordDocument|Default Paragraph Font/);
  });

  it('the signature alone is not a Word file: junk behind it is refused, not "unreadable"', () => {
    const none = { text: '', method: 'none', usable: false, isWord: false, encrypted: false };
    expect(lib.extractLegacyDocText(Buffer.concat([MAGIC, Buffer.alloc(2048)]))).toEqual(none);
    expect(lib.extractLegacyDocText(Buffer.concat([MAGIC, Buffer.alloc(504, 0xff)]))).toEqual(none);
    expect(lib.extractLegacyDocText(REAL_DOC.subarray(0, 600))).toEqual(none);
    expect(lib.extractLegacyDocText(REAL_DOC.subarray(0, 9000)).isWord).toBe(false); // directory cut off
    expect(lib.extractLegacyDocText(Buffer.concat([MAGIC, crypto.randomBytes(60000)])).isWord).toBe(false);
  });

  it('a real Word file with no words (a picture of a CV) is a Word file we cannot check', () => {
    const out = lib.extractLegacyDocText(NO_TEXT_DOC);
    expect(out.isWord).toBe(true);
    expect(out.usable).toBe(false);
    expect(out.encrypted).toBe(false);
  });

  it('a password-protected Word file is a Word file we cannot check, and is never scraped', () => {
    const locked = Buffer.from(REAL_DOC);
    const wd = wordStreamOffset(locked);
    locked.writeUInt16LE(locked.readUInt16LE(wd + 0x0a) | 0x0100, wd + 0x0a);
    expect(lib.extractLegacyDocText(locked)).toEqual({ text: '', method: 'none', usable: false, isWord: true, encrypted: true });
  });

  it('counts letters in any script: a CV with no Latin letters is read, not thrown away', () => {
    const out = lib.extractLegacyDocText(CHINESE_DOC);
    expect(out.method).toBe('pieces');
    expect(out.usable).toBe(true);
    expect(out.text).toContain('\u7b80\u5386'); // "CV" in Chinese
    expect(out.text).not.toMatch(/Root Entry|SummaryInformation|Default Paragraph Font/);
    // Short files still reach the name check: three lines carry a name.
    expect(lib.MIN_USEFUL_LETTERS).toBeLessThanOrEqual(30);
  });

  // A stranger's file must never be able to hold the server: these shapes
  // took 11 to 56 seconds before the reader was made single-pass.
  describe('stays fast on hostile shapes', () => {
    const timed = (buf) => { const t = Date.now(); const out = lib.extractLegacyDocText(buf); return { ms: Date.now() - t, out: out }; };
    // The fixture with its text swapped for one enormous run of `fill`.
    function wordFileFilledWith(fillByte) {
      const b = Buffer.from(REAL_DOC);
      const at = b.indexOf(Buffer.from('Dr Amara Okafor', 'utf16le'), wordStreamOffset(b)); // stored two bytes a character
      expect(at).toBeGreaterThan(0);
      for (let i = at + 8; i < at + 1000; i += 2) b[i] = fillByte;
      return b;
    }
    it('long runs of spaces and tabs inside a real Word file', () => {
      for (const fill of [0x20, 0x09]) {
        const r = timed(wordFileFilledWith(fill));
        expect(r.out.isWord).toBe(true);
        expect(r.ms).toBeLessThan(500);
      }
    });
    it('160k and 2.5M spaces, tabs, UTF-16 spaces and field marks behind the signature', () => {
      const shapes = [
        Buffer.concat([MAGIC, Buffer.alloc(504), Buffer.from('abcd'), Buffer.alloc(160000, 0x20), Buffer.from('efgh')]),
        Buffer.concat([MAGIC, Buffer.alloc(504), Buffer.from('abcd'), Buffer.alloc(2500000, 0x20), Buffer.from('efgh')]),
        Buffer.concat([MAGIC, Buffer.alloc(504), Buffer.from('abcd'), Buffer.alloc(2500000, 0x09), Buffer.from('efgh')]),
        Buffer.concat([MAGIC, Buffer.alloc(504), Buffer.from(' \u0000'.repeat(1250000), 'latin1')]),
        Buffer.concat([MAGIC, Buffer.alloc(504), Buffer.alloc(2500000, 0x13)]),
        Buffer.concat([MAGIC, Buffer.alloc(2900000, 0x00)]),
        Buffer.concat([MAGIC, Buffer.alloc(2900000, 0xff)]),
        Buffer.concat([MAGIC, crypto.randomBytes(2900000)])
      ];
      for (const shape of shapes) expect(timed(shape).ms).toBeLessThan(500);
    });
    it('the text clean-up itself is single-pass (the part that used to be quadratic)', () => {
      const t = Date.now();
      for (const raw of ['abcd' + ' '.repeat(400000) + 'efgh', 'abcd' + '\t'.repeat(400000) + 'efgh', '\u0013'.repeat(400000), ('a' + ' '.repeat(999) + '\r').repeat(400), '\n'.repeat(400000)]) {
        expect(typeof lib._tidy(raw)).toBe('string');
      }
      expect(Date.now() - t).toBeLessThan(500);
      expect(lib._tidy('Name\u0013 HYPERLINK "x" \u0014Dr Amara\u0015 end   \r\r\r\rnext')).toBe('NameDr Amara end\n\nnext');
      expect(lib._tidy('before \u0013 never closed and the rest of the CV')).toContain('rest of the CV');
    });
    it('a 3 MB Word stream that must be scraped stays bounded', () => {
      const r = timed(Buffer.concat([MAGIC, Buffer.alloc(504), Buffer.from('Dr Amina Khan Curriculum Vitae '.repeat(90000), 'latin1')]));
      expect(r.ms).toBeLessThan(500);
    });
  });

  it('is not a .doc: returns nothing for other files and non-buffers', () => {
    for (const bad of [null, undefined, 'text', Buffer.alloc(0), Buffer.from('%PDF-1.4 hello hello hello'), Buffer.from('PK\u0003\u0004' + 'x'.repeat(600))]) {
      expect(lib.extractLegacyDocText(bad)).toEqual({ text: '', method: 'none', usable: false, isWord: false, encrypted: false });
    }
    expect(lib.isOle(REAL_DOC)).toBe(true);
    expect(lib.isOle(Buffer.from('%PDF'))).toBe(false);
  });

  it('never throws or hangs on hostile input', () => {
    const started = Date.now();
    for (let i = 0; i < 40; i += 1) {
      const junk = Buffer.concat([MAGIC, crypto.randomBytes(20000 + i * 500)]);
      expect(() => lib.extractLegacyDocText(junk)).not.toThrow();
    }
    // A real file with its header and tables corrupted one region at a time.
    for (let off = 8; off < 1536; off += 16) {
      const bent = Buffer.from(REAL_DOC);
      bent.writeUInt32LE(0xffffffff >>> (off % 7), off);
      expect(() => lib.extractLegacyDocText(bent)).not.toThrow();
    }
    // Sector chains that loop back on themselves.
    const loop = Buffer.from(REAL_DOC);
    for (let off = 512; off + 4 <= loop.length; off += 4) if (loop.readUInt32LE(off) === 0xfffffffe) loop.writeUInt32LE(0, off);
    expect(() => lib.extractLegacyDocText(loop)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
