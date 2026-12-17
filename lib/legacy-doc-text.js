'use strict';

// Text out of an old-style Word file (.doc, Word 97-2003), with no dependency.
//
// Why this exists: a doctor can add their CV from their private practice-match
// page, and plenty of CVs are still .doc. Our CV check ("is this a CV?" and
// "is the name on it this doctor's?") reads text, and mammoth only reads
// .docx. Without the words we would have to either refuse the file or file it
// with the name check skipped, and the name check is what stops a CV being
// filed under the wrong doctor and emailed to a practice.
//
// It only has to be good enough for a model to recognise a CV and read the
// name at the top. It is NOT a faithful converter (no tables, no styles).
//
// Two layers:
//   1. Proper read: the file is an OLE compound file. Find the WordDocument
//      stream, follow its piece table (in the 0Table/1Table stream) and decode
//      each piece as either Windows-1252 or UTF-16LE.
//   2. Fallback when (1) cannot be followed: pull runs of readable characters
//      straight out of the bytes, in both encodings.
//
// Every read is bounds-checked and every chain walk is capped: this parses a
// file a stranger uploaded.

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const END_OF_CHAIN = 0xfffffffe;
const MAX_CHAIN = 200000;
const MAX_TEXT_CHARS = 400000;
// Below this many letters there is nothing for a check to read (an image-only
// or empty document). Anything above it is sent to the CV check, however
// short: a three-line file still has a name on it, and a wrong name must block.
const MIN_USEFUL_LETTERS = 20;

function isOle(buf) {
  if (!buf || buf.length < 512) return false;
  for (let i = 0; i < OLE_MAGIC.length; i += 1) if (buf[i] !== OLE_MAGIC[i]) return false;
  return true;
}

function decode1252(bytes) {
  try { return new TextDecoder('windows-1252').decode(bytes); } catch (e) { return Buffer.from(bytes).toString('latin1'); }
}

// ── OLE compound file ────────────────────────────────────────────────────────
function openCompoundFile(buf) {
  if (!isOle(buf)) return null;
  const sectorShift = buf.readUInt16LE(0x1e);
  const miniShift = buf.readUInt16LE(0x20);
  if (sectorShift < 7 || sectorShift > 16 || miniShift < 2 || miniShift > sectorShift) return null;
  const sectorSize = 1 << sectorShift;
  const miniSize = 1 << miniShift;
  const firstDir = buf.readUInt32LE(0x30);
  const miniCutoff = buf.readUInt32LE(0x38);
  const firstMiniFat = buf.readUInt32LE(0x3c);
  const firstDifat = buf.readUInt32LE(0x44);
  const numDifat = buf.readUInt32LE(0x48);

  const sectorOffset = (n) => (n + 1) * sectorSize;
  const sector = (n) => {
    const off = sectorOffset(n);
    if (n >= 0xfffffffa || off < 0 || off >= buf.length) return null;
    return buf.subarray(off, Math.min(buf.length, off + sectorSize));
  };

  // Where the FAT lives: 109 slots in the header, then DIFAT sectors.
  const fatSectors = [];
  for (let i = 0; i < 109; i += 1) {
    const s = buf.readUInt32LE(0x4c + i * 4);
    if (s < 0xfffffffa) fatSectors.push(s);
  }
  let dif = firstDifat;
  for (let guard = 0; dif < 0xfffffffa && guard < Math.min(numDifat + 1, 4096); guard += 1) {
    const sec = sector(dif);
    if (!sec || sec.length < sectorSize) break;
    const per = sectorSize / 4 - 1;
    for (let i = 0; i < per; i += 1) {
      const s = sec.readUInt32LE(i * 4);
      if (s < 0xfffffffa) fatSectors.push(s);
    }
    dif = sec.readUInt32LE(per * 4);
  }
  const perFat = sectorSize / 4;
  const fatEntry = (n) => {
    const fs = fatSectors[Math.floor(n / perFat)];
    if (fs === undefined) return END_OF_CHAIN;
    const off = sectorOffset(fs) + (n % perFat) * 4;
    if (off + 4 > buf.length) return END_OF_CHAIN;
    return buf.readUInt32LE(off);
  };

  const readChain = (start, size) => {
    const parts = [];
    let total = 0;
    let n = start;
    const seen = new Set();
    for (let guard = 0; n < 0xfffffffa && guard < MAX_CHAIN; guard += 1) {
      if (seen.has(n)) break;
      seen.add(n);
      const sec = sector(n);
      if (!sec) break;
      parts.push(sec);
      total += sec.length;
      if (size != null && total >= size) break;
      n = fatEntry(n);
    }
    const out = Buffer.concat(parts);
    return size != null ? out.subarray(0, Math.min(size, out.length)) : out;
  };

  // Directory.
  const dirBytes = readChain(firstDir, null);
  const entries = [];
  for (let off = 0; off + 128 <= dirBytes.length && entries.length < 4096; off += 128) {
    const nameLen = dirBytes.readUInt16LE(off + 64);
    const type = dirBytes[off + 66];
    if (!type || nameLen < 2 || nameLen > 64) continue;
    entries.push({
      name: dirBytes.subarray(off, off + nameLen - 2).toString('utf16le'),
      type: type,
      start: dirBytes.readUInt32LE(off + 116),
      size: dirBytes.readUInt32LE(off + 120)
    });
  }
  const root = entries.find((e) => e.type === 5);
  let miniStream = null;
  let miniFat = null;
  const loadMini = () => {
    if (miniStream) return;
    miniStream = root ? readChain(root.start, root.size) : Buffer.alloc(0);
    miniFat = readChain(firstMiniFat, null);
  };
  const readMiniChain = (start, size) => {
    loadMini();
    const parts = [];
    let n = start;
    let total = 0;
    const seen = new Set();
    for (let guard = 0; n < 0xfffffffa && guard < MAX_CHAIN && total < size; guard += 1) {
      if (seen.has(n)) break;
      seen.add(n);
      const off = n * miniSize;
      if (off >= miniStream.length) break;
      parts.push(miniStream.subarray(off, Math.min(miniStream.length, off + miniSize)));
      total += miniSize;
      if (n * 4 + 4 > miniFat.length) break;
      n = miniFat.readUInt32LE(n * 4);
    }
    const out = Buffer.concat(parts);
    return out.subarray(0, Math.min(size, out.length));
  };

  return {
    stream(name) {
      const e = entries.find((x) => x.type === 2 && x.name === name);
      if (!e) return null;
      if (e.size > buf.length) return null; // a stream cannot be bigger than its file
      return e.size < miniCutoff ? readMiniChain(e.start, e.size) : readChain(e.start, e.size);
    }
  };
}

// ── Word binary: follow the piece table ──────────────────────────────────────
// Returns { isWord, encrypted, parsed, text, wd }:
//   isWord    the compound file really holds a Word document stream
//   encrypted password-protected: nothing readable
//   parsed    the piece table was followed (text may still be short)
//   wd        the WordDocument stream, for the scrape fallback
function readPieces(buf, deadline) {
  const res = { isWord: false, encrypted: false, parsed: false, text: '', wd: null };
  const cfb = openCompoundFile(buf);
  if (!cfb) return res;
  const wd = cfb.stream('WordDocument');
  if (!wd || wd.length < 0x1aa) return res;
  if (wd.readUInt16LE(0) !== 0xa5ec) return res;
  res.isWord = true;
  res.wd = wd;
  const flags = wd.readUInt16LE(0x0a);
  if (flags & 0x0100) { res.encrypted = true; return res; }
  const table = cfb.stream((flags & 0x0200) ? '1Table' : '0Table');
  if (!table) return res;
  const fcClx = wd.readUInt32LE(0x1a2);
  const lcbClx = wd.readUInt32LE(0x1a6);
  if (!lcbClx || fcClx + lcbClx > table.length) return res;

  let p = fcClx;
  const end = fcClx + lcbClx;
  // Skip property blocks (0x01) until the piece table (0x02).
  for (let guard = 0; p < end && table[p] === 0x01 && guard < 10000; guard += 1) {
    if (p + 3 > end) return res;
    p += 3 + table.readUInt16LE(p + 1);
  }
  if (p + 5 > end || table[p] !== 0x02) return res;
  const lcb = table.readUInt32LE(p + 1);
  p += 5;
  if (lcb < 16 || p + lcb > table.length) return res;
  const n = Math.floor((lcb - 4) / 12);
  if (n < 1 || n > 100000) return res;
  const cpAt = (i) => table.readUInt32LE(p + i * 4);
  const pcdBase = p + (n + 1) * 4;

  const out = [];
  let chars = 0;
  for (let i = 0; i < n && chars < MAX_TEXT_CHARS; i += 1) {
    if ((i & 1023) === 1023 && Date.now() > deadline) break;
    let count = cpAt(i + 1) - cpAt(i);
    if (count <= 0) continue;
    // Never decode more than we will keep, however big the piece claims to be.
    count = Math.min(count, MAX_TEXT_CHARS - chars);
    const fcRaw = table.readUInt32LE(pcdBase + i * 8 + 2);
    const compressed = (fcRaw & 0x40000000) !== 0;
    const fc = fcRaw & 0x3fffffff;
    let piece = '';
    if (compressed) {
      const start = fc >>> 1;
      if (start >= wd.length) continue;
      piece = decode1252(wd.subarray(start, Math.min(wd.length, start + count)));
    } else {
      if (fc >= wd.length) continue;
      const stop = Math.min(wd.length, fc + count * 2);
      piece = wd.subarray(fc, stop - ((stop - fc) % 2)).toString('utf16le');
    }
    out.push(piece);
    chars += piece.length;
  }
  res.parsed = true;
  res.text = out.join('');
  return res;
}

// Word's control characters → plain text. Every step here is a single pass
// over the text (no pattern that can backtrack): a stranger's file with a
// quarter of a million spaces in it once held the whole server for a minute.
function tidy(raw) {
  let s = String(raw || '');
  if (s.length > MAX_TEXT_CHARS) s = s.slice(0, MAX_TEXT_CHARS);
  // Field codes: 0x13 instruction 0x14 result 0x15. Keep the result only.
  if (s.indexOf('\u0013') !== -1) {
    const keep = [];
    const stack = []; // true = inside the instruction part (dropped)
    let from = 0;
    let dropping = false;
    for (let i = 0; i < s.length; i += 1) {
      const c = s.charCodeAt(i);
      if (c !== 0x13 && c !== 0x14 && c !== 0x15) continue;
      if (!dropping && i > from) keep.push(s.slice(from, i));
      if (c === 0x13) stack.push(true);
      else if (c === 0x14) { if (stack.length) stack[stack.length - 1] = false; }
      else if (stack.length) stack.pop();
      dropping = stack.indexOf(true) !== -1;
      from = i + 1;
    }
    // A field that never closes: do not let it swallow the rest of the CV.
    if (stack.length) s = s.replace(/[\u0013\u0014\u0015]/g, '');
    else { if (from < s.length) keep.push(s.slice(from)); s = keep.join(''); }
  }
  s = s.replace(/\u0007/g, '\t').replace(/[\r\u000b\u000c]/g, '\n');
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000e-\u001f\u007f\ufffd\ufeff]/g, '');
  // Trailing blanks, blank-line runs and long gaps, line by line.
  const lines = s.split('\n');
  const outLines = [];
  let blanks = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trimEnd().replace(/[ \t]{3,}/g, '  ');
    if (!line) { blanks += 1; if (blanks > 1) continue; } else blanks = 0;
    outLines.push(line);
  }
  return outLines.join('\n').trim();
}

// ── Fallback: readable runs straight from the Word stream ────────────────────
// Only ever run over the WordDocument stream (never the whole file), so the
// container's own labels ("Root Entry", "SummaryInformation", style names in
// the table stream) cannot pad the result and pass for the doctor's words.
const MAX_RUN_CHARS = 20000;
const NOT_CONTENT = /^(root entry|worddocument|[01]table|data|objectpool|compobj|summaryinformation|documentsummaryinformation|normal|default paragraph font|table normal|no list|heading \d|microsoft (office )?word.*|msworddoc|word\.document\.\d+)$/i;
function scrapeRuns(buf, deadline) {
  const runs = [];
  let total = 0;
  const push = (t0) => {
    const t = t0.trim();
    if (t.length < 4 || !/[A-Za-z]{2}/.test(t) || NOT_CONTENT.test(t)) return;
    runs.push(t);
    total += t.length;
  };
  const printable = (b) => b === 0x0d || b === 0x09 || (b >= 0x20 && b < 0x7f);
  // UTF-16LE: printable byte followed by 0x00. Runs are sliced, not built a
  // character at a time.
  let start = -1;
  for (let i = 0; i + 1 < buf.length && total < MAX_TEXT_CHARS; i += 2) {
    if ((i & 0xffff) === 0 && Date.now() > deadline) return runs.join('\n');
    const ok = buf[i + 1] === 0 && printable(buf[i]);
    if (ok && start < 0) start = i;
    if (start >= 0 && (!ok || (i - start) / 2 >= MAX_RUN_CHARS)) {
      if (i - start >= 8) push(buf.subarray(start, i).toString('utf16le').replace(/\r/g, '\n'));
      start = ok ? i : -1;
    }
  }
  if (start >= 0 && total < MAX_TEXT_CHARS) {
    const stop = buf.length - ((buf.length - start) % 2);
    if (stop - start >= 8) push(buf.subarray(start, Math.min(stop, start + MAX_RUN_CHARS * 2)).toString('utf16le').replace(/\r/g, '\n'));
  }
  // Single byte.
  start = -1;
  for (let i = 0; i < buf.length && total < MAX_TEXT_CHARS; i += 1) {
    if ((i & 0xffff) === 0 && Date.now() > deadline) return runs.join('\n');
    const ok = printable(buf[i]);
    if (ok && start < 0) start = i;
    if (start >= 0 && (!ok || i - start >= MAX_RUN_CHARS)) {
      if (i - start >= 8) push(buf.subarray(start, i).toString('latin1').replace(/\r/g, '\n'));
      start = ok ? i : -1;
    }
  }
  if (start >= 0 && total < MAX_TEXT_CHARS && buf.length - start >= 8) {
    push(buf.subarray(start, Math.min(buf.length, start + MAX_RUN_CHARS)).toString('latin1').replace(/\r/g, '\n'));
  }
  return runs.join('\n');
}

// Letters in any script: a CV written in Chinese or Arabic is still a CV.
function countLetters(s) {
  const str = String(s || '');
  let n = 0;
  const re = /\p{L}/gu;
  while (re.exec(str)) n += 1;
  return n;
}

// Hard ceiling on the whole read. Real CVs take a few milliseconds.
const TIME_BUDGET_MS = 1500;

/**
 * @param {Buffer} buffer the .doc file
 * @returns {{ text: string, method: 'pieces'|'scrape'|'none', usable: boolean, isWord: boolean, encrypted: boolean }}
 *   `isWord` is false when the file is not a readable Word document at all
 *   (the eight signature bytes alone prove nothing): callers must REFUSE it.
 *   `usable` is false when it is a Word document but we could not read
 *   enough words to trust a check built on them (image-only, encrypted):
 *   callers must then treat the file as UNCHECKED.
 */
function extractLegacyDocText(buffer) {
  const none = { text: '', method: 'none', usable: false, isWord: false, encrypted: false };
  if (!Buffer.isBuffer(buffer) || !isOle(buffer)) return none;
  const deadline = Date.now() + TIME_BUDGET_MS;
  let read;
  try { read = readPieces(buffer, deadline); } catch (e) { read = null; }
  if (!read || !read.isWord) return none;
  if (read.encrypted) return { text: '', method: 'none', usable: false, isWord: true, encrypted: true };
  let text = '';
  let method = 'none';
  if (read.parsed) {
    // The document's own map was followed: this IS its text, short or not.
    try { text = tidy(read.text); } catch (e) { text = ''; }
    if (text) method = 'pieces';
  } else {
    try { text = tidy(scrapeRuns(read.wd, deadline)); } catch (e) { text = ''; }
    if (text) method = 'scrape';
  }
  text = text.slice(0, MAX_TEXT_CHARS);
  return { text: text, method: method, usable: countLetters(text) >= MIN_USEFUL_LETTERS, isWord: true, encrypted: false };
}

module.exports = { extractLegacyDocText, isOle, MIN_USEFUL_LETTERS, _tidy: tidy };
