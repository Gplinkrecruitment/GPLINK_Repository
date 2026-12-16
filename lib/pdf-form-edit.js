'use strict';

// Read and amend ANY PDF form (or a flat / scanned PDF) for the dashboard form editor.
//
// Works at the dictionary level, like lib/sppa-pdf-fill.js: the AHPRA SPPA-00 template carries
// malformed fields (parents with no type and a junk kid named "1"), and pdf-lib's high-level
// form API throws on them. So the field tree is walked by hand here.
//
// Pure: bytes in, bytes out. No I/O.

var {
  PDFDocument, PDFName, PDFString, PDFHexString, PDFDict, PDFArray, PDFNumber, PDFBool, PDFRef,
  StandardFonts, LineCapStyle, rgb, degrees,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject
} = require('pdf-lib');

var MARK_KINDS = Object.freeze(['tick', 'cross', 'text']);

// Field flag bits (PDF 32000-1, table 226/228/230). Ff is a 1-based bit list.
var FF_MULTILINE = 1 << 12;
var FF_PASSWORD = 1 << 13;
var FF_RADIO = 1 << 15;
var FF_PUSHBUTTON = 1 << 16;
var FF_COMBO = 1 << 17;
var FF_COMB = 1 << 24;
// Annotation flags: a hidden widget must not get ink, or a mark appears where nothing shows.
var F_HIDDEN = 1 << 1;
var F_NOVIEW = 1 << 5;

var INK = rgb(0.05, 0.05, 0.05);
var MAX_MARK_TEXT = 300;

function _n(name) { return PDFName.of(name); }

function isPdfBuffer(buf) {
  if (!(buf instanceof Uint8Array)) return false;
  var end = Math.min(buf.length, 1024) - 5;
  for (var i = 0; i <= end; i++) {
    if (buf[i] === 0x25 && buf[i + 1] === 0x50 && buf[i + 2] === 0x44 && buf[i + 3] === 0x46 && buf[i + 4] === 0x2d) return true;
  }
  return false;
}

function _fail(code, message) {
  var err = new Error(message);
  err.code = code;
  return err;
}

async function _load(buf) {
  if (!isPdfBuffer(buf)) throw _fail('NOT_PDF', 'The file is not a PDF');
  var doc;
  try {
    doc = await PDFDocument.load(buf, { ignoreEncryption: true });
    doc.getPages();
  } catch (e) {
    throw _fail('PDF_UNREADABLE', 'The PDF could not be read: ' + (e && e.message ? e.message : e));
  }
  // pdf-lib cannot decrypt: names and values would read as ciphertext, and anything written
  // would be stored unencrypted inside an encrypted file, which every viewer then garbles.
  if (doc.isEncrypted) throw _fail('PDF_ENCRYPTED', 'The PDF is password-protected or encrypted and cannot be edited here');
  return doc;
}

function _text(obj) {
  if (!obj) return '';
  try {
    if (obj instanceof PDFString || obj instanceof PDFHexString) return obj.decodeText();
    if (obj instanceof PDFName) return obj.decodeText();
  } catch (e) {}
  return '';
}

function _num(obj) {
  if (obj instanceof PDFNumber) return obj.asNumber();
  return NaN;
}

function _lookup(dict, key) {
  try { return dict.lookup(_n(key)); } catch (e) { return undefined; }
}

// Normalised widget rectangle in page user space, or null when unusable.
function _rect(widget) {
  var arr = _lookup(widget, 'Rect');
  if (!(arr instanceof PDFArray) || arr.size() < 4) return null;
  var v = [];
  for (var i = 0; i < 4; i++) {
    var x;
    try { x = _num(arr.lookup(i)); } catch (e) { x = NaN; }
    if (!isFinite(x)) return null;
    v.push(x);
  }
  var x1 = Math.min(v[0], v[2]), x2 = Math.max(v[0], v[2]);
  var y1 = Math.min(v[1], v[3]), y2 = Math.max(v[1], v[3]);
  return { x1: x1, y1: y1, x2: x2, y2: y2, w: x2 - x1, h: y2 - y1 };
}

function _isWidgetDict(d) {
  var st = _lookup(d, 'Subtype');
  if (st instanceof PDFName && st.decodeText() === 'Widget') return true;
  return !!d.get(_n('Rect'));
}

// Walk the AcroForm field tree. Returns terminal fields with their fully qualified name (the
// parents' /T joined with '.', the same string pdf.js reports as annotation.fieldName), their
// inherited type/flags/value, and their widget dicts.
function _walkFields(doc) {
  var out = [];
  var acro;
  try { acro = doc.catalog.lookup(_n('AcroForm')); } catch (e) { acro = undefined; }
  if (!(acro instanceof PDFDict)) return { acro: null, fields: out };
  var top = _lookup(acro, 'Fields');
  if (!(top instanceof PDFArray)) return { acro: acro, fields: out };
  var seen = new Set();

  function visit(node, parentName, inh, depth) {
    if (!(node instanceof PDFDict) || seen.has(node) || depth > 32) return;
    seen.add(node);
    var t = _text(_lookup(node, 'T'));
    var name = t ? (parentName ? parentName + '.' + t : t) : parentName;
    // Variable-text and value attributes are inheritable down the tree.
    var me = {
      FT: _lookup(node, 'FT') || inh.FT,
      Ff: _lookup(node, 'Ff') || inh.Ff,
      V: node.has(_n('V')) ? _lookup(node, 'V') : inh.V,
      DA: _lookup(node, 'DA') || inh.DA,
      Q: _lookup(node, 'Q') || inh.Q,
      MaxLen: _lookup(node, 'MaxLen') || inh.MaxLen,
      Opt: _lookup(node, 'Opt') || inh.Opt
    };
    var widgets = [];
    var childFields = [];
    if (_isWidgetDict(node)) widgets.push(node);
    var kids = _lookup(node, 'Kids');
    if (kids instanceof PDFArray) {
      for (var k = 0; k < kids.size(); k++) {
        var kid;
        try { kid = kids.lookup(k); } catch (e) { kid = undefined; }
        if (!(kid instanceof PDFDict)) continue;
        // A kid with its own /T is a child FIELD; one without is a widget of this field.
        if (kid.has(_n('T'))) childFields.push(kid);
        else if (_isWidgetDict(kid)) widgets.push(kid);
      }
    }
    var ftName = me.FT instanceof PDFName ? me.FT.decodeText() : '';
    // Terminal when it carries widgets, or when it is a typed leaf. A typeless leaf with no
    // widget (the SPPA's "Org-15b.1" junk) is not a field at all.
    if (name && ftName && (widgets.length || !childFields.length)) {
      out.push({ name: name, node: node, widgets: widgets, ft: ftName, ff: me.Ff instanceof PDFNumber ? me.Ff.asNumber() : 0, inh: me });
    }
    for (var c = 0; c < childFields.length; c++) visit(childFields[c], name, me, depth + 1);
  }

  for (var i = 0; i < top.size(); i++) {
    var f;
    try { f = top.lookup(i); } catch (e) { f = undefined; }
    visit(f, '', {}, 0);
  }
  return { acro: acro, fields: out };
}

// Non-Off appearance state names of one widget (the "export values" of a checkbox or radio kid).
function _onStates(widget) {
  var names = [];
  var ap = _lookup(widget, 'AP');
  if (!(ap instanceof PDFDict)) return names;
  ['N', 'D'].forEach(function (k) {
    var sub = _lookup(ap, k);
    if (!(sub instanceof PDFDict)) return;
    sub.keys().forEach(function (key) {
      if (key.decodeText() === 'Off') return;
      if (!names.some(function (x) { return x === key; })) names.push(key);
    });
  });
  return names;
}

function _typeOf(entry) {
  if (entry.ft === 'Tx') return 'text';
  if (entry.ft === 'Ch') return 'choice';
  if (entry.ft === 'Sig') return 'signature';
  if (entry.ft === 'Btn') {
    if (entry.ff & FF_RADIO) return 'radio';
    // Push buttons are reported as checkboxes on purpose: the SPPA-00's "Attach" boxes
    // (Attach_SectionB1 ...) are push buttons that AHPRA expects to see ticked.
    return 'checkbox';
  }
  return '';
}

function _checkboxOn(entry) {
  for (var i = 0; i < entry.widgets.length; i++) {
    var s = _onStates(entry.widgets[i]);
    if (s.length) return s[0];
  }
  return _n('Yes');
}

function _isChecked(entry) {
  var v = entry.inh.V;
  if (v instanceof PDFName) return v.decodeText() !== 'Off' && v.decodeText() !== '';
  if (v instanceof PDFString || v instanceof PDFHexString) {
    var s = _text(v);
    return !!s && s !== 'Off';
  }
  // No /V at all: fall back to what is displayed.
  for (var i = 0; i < entry.widgets.length; i++) {
    var as = _lookup(entry.widgets[i], 'AS');
    if (as instanceof PDFName && as.decodeText() !== 'Off') return true;
  }
  return false;
}

function _choiceOptions(entry) {
  var out = [];
  var opt = entry.inh.Opt;
  if (!(opt instanceof PDFArray)) return out;
  for (var i = 0; i < opt.size(); i++) {
    var o;
    try { o = opt.lookup(i); } catch (e) { o = undefined; }
    if (o instanceof PDFArray && o.size() > 0) out.push({ value: _text(o.lookup(0)), label: _text(o.size() > 1 ? o.lookup(1) : o.lookup(0)) });
    else out.push({ value: _text(o), label: _text(o) });
  }
  return out;
}

function _describe(entry) {
  var type = _typeOf(entry);
  if (!type) return null;
  var v = entry.inh.V;
  if (type === 'text') return { name: entry.name, type: type, value: _text(v) };
  if (type === 'signature') return { name: entry.name, type: type, value: '' };
  if (type === 'checkbox') return { name: entry.name, type: type, value: _isChecked(entry) };
  if (type === 'radio') {
    var opts = [];
    entry.widgets.forEach(function (w) {
      _onStates(w).forEach(function (k) {
        var s = k.decodeText();
        if (opts.indexOf(s) < 0) opts.push(s);
      });
    });
    var sel = v instanceof PDFName ? v.decodeText() : _text(v);
    if (sel === 'Off') sel = '';
    return { name: entry.name, type: type, value: sel, options: opts };
  }
  // choice
  var val = '';
  if (v instanceof PDFArray) val = v.size() ? _text(v.lookup(0)) : '';
  else val = _text(v);
  return { name: entry.name, type: type, value: val, options: _choiceOptions(entry).map(function (o) { return o.value; }) };
}

async function listFormFields(buf) {
  var doc = await _load(buf);
  var walked = _walkFields(doc);
  var out = [];
  var seen = {};
  walked.fields.forEach(function (entry) {
    if (seen[entry.name]) return;
    var d = _describe(entry);
    if (!d) return;
    seen[entry.name] = true;
    out.push(d);
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Writing

// Literal strings stay readable for other tools; anything outside printable ASCII is stored as
// UTF-16 so accents and non-Latin names survive. pdf-lib's PDFString does not escape, so do it.
function _pdfText(s) {
  if (/^[\x20-\x7e]*$/.test(s)) return PDFString.of(s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'));
  return PDFHexString.fromText(s);
}

// Replace every character Helvetica (WinAnsi) cannot encode with '?'. Keeps newlines.
function _winAnsiSafe(font, s) {
  var set = font.__gpCharset;
  if (!set) {
    set = new Set(font.getCharacterSet());
    font.__gpCharset = set;
  }
  var out = '';
  var chars = Array.from(String(s));
  for (var i = 0; i < chars.length; i++) {
    var ch = chars[i];
    if (ch === '\n') { out += ch; continue; }
    if (ch === '\t' || ch === '\r') { out += ' '; continue; }
    out += set.has(ch.codePointAt(0)) ? ch : '?';
  }
  return out;
}

function _fmt(x) { return (Math.round(x * 100) / 100).toFixed(2); }

function _daSize(entry, acro) {
  var da = _text(entry.inh.DA) || (acro ? _text(_lookup(acro, 'DA')) : '');
  var m = /([\d.]+)\s+Tf/.exec(da);
  var size = m ? Number(m[1]) : 0;
  return isFinite(size) && size > 0 ? size : 0;
}

function _quadding(widget, entry, acro) {
  var q = _lookup(widget, 'Q') || entry.inh.Q || (acro ? _lookup(acro, 'Q') : undefined);
  var n = _num(q);
  return n === 1 || n === 2 ? n : 0;
}

function _widgetRotation(widget) {
  var mk = _lookup(widget, 'MK');
  if (!(mk instanceof PDFDict)) return 0;
  var r = _num(_lookup(mk, 'R'));
  if (!isFinite(r)) return 0;
  r = ((Math.round(r / 90) * 90) % 360 + 360) % 360;
  return r;
}

function _wrap(font, text, size, width) {
  var lines = [];
  String(text).split('\n').forEach(function (para) {
    var words = para.split(' ');
    var line = '';
    words.forEach(function (word) {
      var candidate = line ? line + ' ' + word : word;
      if (font.widthOfTextAtSize(candidate, size) <= width || !line) {
        line = candidate;
      } else {
        lines.push(line);
        line = word;
      }
      // A single word wider than the box is broken by character.
      while (font.widthOfTextAtSize(line, size) > width && line.length > 1) {
        var cut = line.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > width) cut--;
        lines.push(line.slice(0, cut));
        line = line.slice(cut);
      }
    });
    lines.push(line);
  });
  return lines;
}

// Rebuild one text/combo widget's normal appearance so the value is drawn INSIDE its box,
// whatever the viewer (some ignore NeedAppearances, and print → scan keeps only appearances).
function _setTextAppearance(doc, font, widget, entry, acro, text) {
  var r = _rect(widget);
  if (!r || r.w < 1 || r.h < 1) return;
  var rot = _widgetRotation(widget);
  var w = rot % 180 ? r.h : r.w;
  var h = rot % 180 ? r.w : r.h;
  var pad = 2;
  var multiline = entry.ft === 'Tx' && !!(entry.ff & FF_MULTILINE);
  var maxLen = _num(entry.inh.MaxLen);
  var comb = entry.ft === 'Tx' && !!(entry.ff & FF_COMB) && !multiline && isFinite(maxLen) && maxLen > 0;
  var str = String(text == null ? '' : text);
  if (entry.ft === 'Tx' && (entry.ff & FF_PASSWORD)) str = str.replace(/[^\n]/g, '*');
  if (!multiline) str = str.replace(/[\r\n]+/g, ' ');
  str = _winAnsiSafe(font, str);
  var daSize = _daSize(entry, acro);
  var autoSize = Math.min(12, Math.max(4, (h - 2) * 0.75));
  var ops = ['/Tx BMC', 'q', '1 1 ' + _fmt(w - 2) + ' ' + _fmt(h - 2) + ' re W n'];

  if (str) {
    ops.push('BT', '0 g');
    var size, y;
    if (comb) {
      var chars = Array.from(str);
      var cells = Math.max(maxLen, chars.length);
      var cellW = w / cells;
      size = Math.min(daSize || autoSize, Math.max(4, h - 2), cellW / 0.6);
      y = Math.max(1, (h - size * 0.72) / 2);
      ops.push('/Helv ' + _fmt(size) + ' Tf');
      for (var i = 0; i < chars.length; i++) {
        var cw = font.widthOfTextAtSize(chars[i], size);
        ops.push('1 0 0 1 ' + _fmt(cellW * i + (cellW - cw) / 2) + ' ' + _fmt(y) + ' Tm');
        ops.push(font.encodeText(chars[i]).toString() + ' Tj');
      }
    } else if (multiline) {
      size = daSize || 10;
      var avail = w - pad * 2;
      var lines = _wrap(font, str, size, avail);
      // Auto-size shrinks until every line fits; a fixed size is honoured (the box clips).
      while (!daSize && size > 5 && lines.length * size * 1.15 > h - pad) {
        size -= 0.5;
        lines = _wrap(font, str, size, avail);
      }
      ops.push('/Helv ' + _fmt(size) + ' Tf');
      var y0 = h - pad - size * 0.78;
      var q = _quadding(widget, entry, acro);
      for (var l = 0; l < lines.length; l++) {
        var lw = font.widthOfTextAtSize(lines[l], size);
        var lx = q === 1 ? (w - lw) / 2 : q === 2 ? w - pad - lw : pad;
        ops.push('1 0 0 1 ' + _fmt(lx) + ' ' + _fmt(y0 - l * size * 1.15) + ' Tm');
        ops.push(font.encodeText(lines[l]).toString() + ' Tj');
      }
    } else {
      size = Math.min(daSize || autoSize, Math.max(4, h - 2));
      // Shrink a long value to fit the box rather than cut it off on the printed form.
      var tw = font.widthOfTextAtSize(str, size);
      if (tw > w - pad * 2 && tw > 0) {
        size = Math.max(4, size * (w - pad * 2) / tw);
        tw = font.widthOfTextAtSize(str, size);
      }
      y = Math.max(1, (h - size * 0.72) / 2);
      var qd = _quadding(widget, entry, acro);
      var x = qd === 1 ? (w - tw) / 2 : qd === 2 ? w - pad - tw : pad;
      ops.push('/Helv ' + _fmt(size) + ' Tf');
      ops.push('1 0 0 1 ' + _fmt(x) + ' ' + _fmt(y) + ' Tm');
      ops.push(font.encodeText(str).toString() + ' Tj');
    }
    ops.push('ET');
  }
  ops.push('Q', 'EMC');

  // Matrix maps the upright drawing onto a widget whose /MK /R turns it (pdf.js does the same).
  var matrix = [1, 0, 0, 1, 0, 0];
  if (rot === 90) matrix = [0, 1, -1, 0, r.w, 0];
  else if (rot === 180) matrix = [-1, 0, 0, -1, r.w, r.h];
  else if (rot === 270) matrix = [0, -1, 1, 0, 0, r.h];

  // NOTE: pdf-lib dict keys must NOT carry a leading slash (see lib/sppa-pdf-fill.js).
  var streamRef = doc.context.register(doc.context.stream(new Uint8Array(Buffer.from(ops.join('\n'), 'latin1')), {
    Type: 'XObject', Subtype: 'Form', FormType: 1,
    BBox: [0, 0, w, h],
    Matrix: matrix,
    Resources: { Font: { Helv: font.ref } }
  }));
  // Replace the whole /AP so stale down/rollover appearances cannot show the old value.
  widget.set(_n('AP'), doc.context.obj({ N: streamRef }));
}

// Map every annotation dict to the index of the page it is drawn on.
function _annotPageMap(doc) {
  var map = new Map();
  var pages = doc.getPages();
  for (var p = 0; p < pages.length; p++) {
    var annots;
    try { annots = pages[p].node.Annots(); } catch (e) { annots = null; }
    if (!annots) continue;
    for (var a = 0; a < annots.size(); a++) {
      var d;
      try { d = annots.lookup(a); } catch (e) { d = undefined; }
      if (d instanceof PDFDict && !map.has(d)) map.set(d, p);
    }
  }
  return map;
}

// The page a widget is drawn on. Page /Annots membership wins over /P: /P goes stale when
// pages are copied or reordered, but /Annots is what viewers actually render.
function _widgetPage(doc, pageMap, widget) {
  if (pageMap.has(widget)) return pageMap.get(widget);
  var p = widget.get(_n('P'));
  if (p) {
    var pages = doc.getPages();
    for (var i = 0; i < pages.length; i++) {
      if (pages[i].ref === p || String(pages[i].ref) === String(p)) return i;
    }
  }
  return -1;
}

function _visible(widget) {
  var f = _num(_lookup(widget, 'F'));
  if (!isFinite(f)) return true;
  return !(f & F_HIDDEN) && !(f & F_NOVIEW);
}

function _pageRotation(page) {
  var a = 0;
  try { a = page.getRotation().angle; } catch (e) { a = 0; }
  if (!isFinite(a)) a = 0;
  return ((Math.round(a / 90) * 90) % 360 + 360) % 360;
}

// Point at an offset (dx, dy) AS SEEN ON SCREEN from (x, y), in unrotated user space. /Rotate
// turns the page clockwise for display, so the offset is turned back anticlockwise.
function _screenOffset(x, y, rot) {
  var rad = rot * Math.PI / 180;
  var cos = Math.round(Math.cos(rad)), sin = Math.round(Math.sin(rad));
  return function (dx, dy) { return { x: x + dx * cos - dy * sin, y: y + dx * sin + dy * cos }; };
}

function _tickSegments(pt, size) {
  var a = pt(-size * 0.4, size * 0.02), b = pt(-size * 0.12, -size * 0.3), e = pt(size * 0.42, size * 0.38);
  return [[a, b], [b, e]];
}

function _crossSegments(pt, half) {
  return [[pt(-half, -half), pt(half, half)], [pt(-half, half), pt(half, -half)]];
}

// The ink for a ticked widget, in page user space. A box gets a square X centred in it. A wide
// labelled push button (the SPPA "Attach" boxes) gets a tick at its right end instead: a cross
// over a word reads as "struck out", not "done".
function _widgetInkSegments(r, isButton, rot) {
  var cy = (r.y1 + r.y2) / 2;
  if (isButton && r.w >= r.h * 1.6) {
    var s = Math.min(r.h * 0.65, r.w);
    if (!(s > 3)) return null;
    return _tickSegments(_screenOffset(r.x2 - 2 - s / 2, cy, rot), s);
  }
  var side = Math.min(r.w, r.h);
  var half = side / 2 - Math.min(2.2, side * 0.2);
  if (!(half > 0.5)) return null;
  return _crossSegments(_screenOffset((r.x1 + r.x2) / 2, cy, 0), half);
}

// A widget whose normal appearance is ONE stream (push buttons, broken checkboxes) has no on/off
// state for /AS to switch, and its appearance is painted OVER the page content, so ink drawn on
// the page underneath is hidden (the SPPA "Attach" buttons have a solid grey background). Wrap
// the original appearance in a new one that draws it and then the same ink on top. The original
// is remembered under OVERLAY_KEY so an untick can put it back.
var OVERLAY_KEY = 'GPLinkTickOverlay';

function _overlayInkOnAppearance(doc, widget, r, segs, thickness) {
  var ap = _lookup(widget, 'AP');
  var n = ap instanceof PDFDict ? _lookup(ap, 'N') : undefined;
  if (n instanceof PDFDict) return; // has states: /AS already shows the tick
  if (n && n.dict && n.dict.has(_n(OVERLAY_KEY))) return;
  var origRef = ap instanceof PDFDict ? ap.get(_n('N')) : undefined;
  if (!(origRef instanceof PDFRef) || !(n && n.dict)) origRef = undefined;
  // The viewer fits the appearance's transformed BBox onto /Rect; draw in that same space.
  var tb = { x1: 0, y1: 0, x2: r.w, y2: r.h };
  if (origRef) {
    if (!n.dict.has(_n('Subtype'))) n.dict.set(_n('Subtype'), _n('Form'));
    var bb = _numbers(_lookup(n.dict, 'BBox'), 4);
    if (!bb) {
      bb = [0, 0, r.w, r.h];
      n.dict.set(_n('BBox'), doc.context.obj(bb));
    }
    var m = _numbers(_lookup(n.dict, 'Matrix'), 6) || [1, 0, 0, 1, 0, 0];
    var xs = [], ys = [];
    [[bb[0], bb[1]], [bb[2], bb[1]], [bb[0], bb[3]], [bb[2], bb[3]]].forEach(function (c) {
      xs.push(m[0] * c[0] + m[2] * c[1] + m[4]);
      ys.push(m[1] * c[0] + m[3] * c[1] + m[5]);
    });
    tb = { x1: Math.min.apply(null, xs), y1: Math.min.apply(null, ys), x2: Math.max.apply(null, xs), y2: Math.max.apply(null, ys) };
  }
  var tw = tb.x2 - tb.x1, th = tb.y2 - tb.y1;
  if (!(tw > 0) || !(th > 0) || !(r.w > 0) || !(r.h > 0)) return;
  var sx = tw / r.w, sy = th / r.h;
  function map(p) { return _fmt(tb.x1 + (p.x - r.x1) * sx) + ' ' + _fmt(tb.y1 + (p.y - r.y1) * sy); }
  var ops = [];
  if (origRef) ops.push('q /GPOrig Do Q');
  ops.push('q 0.05 0.05 0.05 RG ' + _fmt(thickness * (sx + sy) / 2) + ' w 1 J 1 j');
  segs.forEach(function (sg) { ops.push(map(sg[0]) + ' m ' + map(sg[1]) + ' l S'); });
  ops.push('Q');
  var dict = { Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: [tb.x1, tb.y1, tb.x2, tb.y2], Matrix: [1, 0, 0, 1, 0, 0] };
  if (origRef) dict.Resources = { XObject: { GPOrig: origRef } };
  dict[OVERLAY_KEY] = origRef || true;
  var ref = doc.context.register(doc.context.stream(new Uint8Array(Buffer.from(ops.join('\n'), 'latin1')), dict));
  if (ap instanceof PDFDict) ap.set(_n('N'), ref);
  else widget.set(_n('AP'), doc.context.obj({ N: ref }));
}

function _removeInkOverlay(widget) {
  var ap = _lookup(widget, 'AP');
  if (!(ap instanceof PDFDict)) return;
  var n = _lookup(ap, 'N');
  if (!n || !n.dict || !n.dict.has(_n(OVERLAY_KEY))) return;
  var orig = n.dict.get(_n(OVERLAY_KEY));
  if (orig instanceof PDFRef) ap.set(_n('N'), orig);
  else ap.delete(_n('N'));
}

function _numbers(arr, count) {
  if (!(arr instanceof PDFArray) || arr.size() < count) return null;
  var out = [];
  for (var i = 0; i < count; i++) {
    var v;
    try { v = _num(arr.lookup(i)); } catch (e) { v = NaN; }
    if (!isFinite(v)) return null;
    out.push(v);
  }
  return out;
}

// Draw the tick ink for a ticked widget into the PAGE CONTENT. Field appearance states can drop
// out of a print → scan round-trip or be ignored by a viewer; ink on the page cannot (AHPRA
// reported a submitted SPPA-00 "showed no tick boxes").
function _inkOverWidget(doc, pageMap, widget, isButton) {
  try { return _inkOverWidgetUnsafe(doc, pageMap, widget, isButton); } catch (e) { return false; }
}

function _inkOverWidgetUnsafe(doc, pageMap, widget, isButton) {
  if (!_visible(widget)) return false;
  var r = _rect(widget);
  if (!r) return false;
  var pi = _widgetPage(doc, pageMap, widget);
  if (pi < 0) return false;
  var page = doc.getPages()[pi];
  var segs = _widgetInkSegments(r, isButton, _pageRotation(page));
  if (!segs) return false;
  var thickness = Math.min(r.w, r.h) >= 8 ? 1.5 : 1;
  segs.forEach(function (sg) {
    page.drawLine({ start: sg[0], end: sg[1], thickness: thickness, color: INK, lineCap: LineCapStyle.Round });
  });
  _overlayInkOnAppearance(doc, widget, r, segs, thickness);
  return true;
}

function _parseCheck(value, onNames) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value !== 'string') return null;
  var s = value.trim();
  var low = s.toLowerCase();
  if (['yes', 'on', 'true', '1', 'checked', 'x'].indexOf(low) >= 0) return true;
  if (['off', 'no', 'false', '0', '', 'unchecked'].indexOf(low) >= 0) return false;
  if (onNames.indexOf(s) >= 0) return true;
  return null;
}

// Mirror a new /V onto separate widget kids that (malformed) carry their own /V, because
// pdf.js and others read /V starting from the widget and would show the old value.
function _setV(entry, value) {
  entry.node.set(_n('V'), value);
  entry.widgets.forEach(function (w) {
    if (w !== entry.node && w.has(_n('V'))) w.set(_n('V'), value);
  });
}

// The value is already stored in /V by the time an appearance is drawn, and NeedAppearances
// covers a widget whose appearance could not be built, so a drawing failure never undoes the edit.
function _safeTextAppearance(doc, font, widget, entry, acro, text) {
  try { _setTextAppearance(doc, font, widget, entry, acro, text); } catch (e) { /* keep the /V edit */ }
}

function _applyText(doc, ctx, entry, value) {
  if (value != null && typeof value !== 'string' && typeof value !== 'number') return false;
  var s = value == null ? '' : String(value);
  _setV(entry, _pdfText(s));
  entry.node.delete(_n('RV'));
  var font = ctx.font();
  entry.widgets.forEach(function (w) { _safeTextAppearance(doc, font, w, entry, ctx.acro, s); });
  ctx.needAppearances = true;
  return true;
}

function _applyChoice(doc, ctx, entry, value) {
  if (value != null && typeof value !== 'string' && typeof value !== 'number') return false;
  var s = value == null ? '' : String(value);
  _setV(entry, _pdfText(s));
  // /I (selected indices) wins over /V in some viewers; drop it so the new value is the truth.
  entry.node.delete(_n('I'));
  if (entry.ff & FF_COMBO) {
    var shown = s;
    _choiceOptions(entry).forEach(function (o) { if (o.value === s && o.label) shown = o.label; });
    var font = ctx.font();
    entry.widgets.forEach(function (w) { _safeTextAppearance(doc, font, w, entry, ctx.acro, shown); });
  }
  ctx.needAppearances = true;
  return true;
}

function _applyCheckbox(doc, ctx, entry, value) {
  var onNames = [];
  entry.widgets.forEach(function (w) {
    _onStates(w).forEach(function (k) { if (onNames.indexOf(k.decodeText()) < 0) onNames.push(k.decodeText()); });
  });
  var checked = _parseCheck(value, onNames);
  if (checked === null) return false;
  var on = _checkboxOn(entry);
  _setV(entry, checked ? on : _n('Off'));
  entry.widgets.forEach(function (w) {
    var own = _onStates(w);
    w.set(_n('AS'), checked ? (own[0] || on) : _n('Off'));
  });
  var isButton = !!(entry.ff & FF_PUSHBUTTON);
  entry.widgets.forEach(function (w) {
    if (checked) _inkOverWidget(doc, ctx.pageMap, w, isButton);
    else _removeInkOverlay(w);
  });
  return true;
}

function _applyRadio(doc, ctx, entry, value) {
  if (value != null && typeof value !== 'string') return false;
  var s = value == null ? '' : value;
  if (s === '' || s === 'Off') {
    _setV(entry, _n('Off'));
    entry.widgets.forEach(function (w) { w.set(_n('AS'), _n('Off')); });
    return true;
  }
  var chosen = null;
  var hits = [];
  entry.widgets.forEach(function (w) {
    var match = _onStates(w).filter(function (k) { return k.decodeText() === s; })[0];
    if (match) { chosen = chosen || match; hits.push(w); }
  });
  // Radios with /Opt (pdf-lib and some Acrobat forms) name their states '0', '1', ... and keep
  // the readable export value in /Opt, one per kid in order. Accept that readable value too.
  if (!chosen) {
    var labels = _choiceOptions(entry);
    for (var i = 0; i < labels.length && i < entry.widgets.length; i++) {
      if (labels[i].value !== s) continue;
      var own = _onStates(entry.widgets[i])[0];
      if (own) { chosen = own; hits = [entry.widgets[i]]; }
      break;
    }
  }
  if (!chosen) return false;
  _setV(entry, chosen);
  entry.widgets.forEach(function (w) { w.set(_n('AS'), hits.indexOf(w) >= 0 ? chosen : _n('Off')); });
  hits.forEach(function (w) { _inkOverWidget(doc, ctx.pageMap, w, false); });
  return true;
}

function _finite(v) {
  if (typeof v === 'string' && v.trim() === '') return NaN;
  if (typeof v !== 'number' && typeof v !== 'string') return NaN;
  var n = Number(v);
  return isFinite(n) ? n : NaN;
}

// Draw one free mark. Returns true when drawn. (x, y) are unrotated user-space points, which is
// what pdf.js convertToPdfPoint gives, so the position needs no change on a rotated page; the
// SHAPE is turned by the page's /Rotate so a tick and text read upright as displayed.
function _drawMark(doc, ctx, mark) {
  if (!mark || typeof mark !== 'object') return false;
  if (MARK_KINDS.indexOf(mark.kind) < 0) return false;
  var pages = doc.getPages();
  var pi = _finite(mark.page);
  if (!isFinite(pi) || Math.floor(pi) !== pi || pi < 0 || pi >= pages.length) return false;
  var x = _finite(mark.x), y = _finite(mark.y);
  if (!isFinite(x) || !isFinite(y)) return false;
  var size;
  if (mark.size == null) size = mark.kind === 'text' ? 10 : 12;
  else {
    size = _finite(mark.size);
    if (!isFinite(size) || size <= 0) return false;
  }
  size = Math.min(144, Math.max(4, size));
  var page = pages[pi];
  var rot = _pageRotation(page);
  var pt = _screenOffset(x, y, rot);

  if (mark.kind === 'text') {
    if (mark.text == null || (typeof mark.text !== 'string' && typeof mark.text !== 'number')) return false;
    var raw = Array.from(String(mark.text).replace(/\r\n?/g, '\n')).slice(0, MAX_MARK_TEXT).join('');
    if (!raw.trim()) return false;
    var font = ctx.font();
    var safe = _winAnsiSafe(font, raw);
    page.drawText(safe, { x: x, y: y, size: size, font: font, color: INK, rotate: degrees(rot), lineHeight: size * 1.2 });
    return true;
  }

  var line = { thickness: Math.max(1.2, Math.min(3, size / 8)), color: INK, lineCap: LineCapStyle.Round };
  var segs = mark.kind === 'cross' ? _crossSegments(pt, size * 0.42) : _tickSegments(pt, size);
  segs.forEach(function (sg) { page.drawLine(Object.assign({ start: sg[0], end: sg[1] }, line)); });
  return true;
}

async function applyFormEdits(buf, opts) {
  var doc = await _load(buf);
  opts = opts || {};
  var edits = Array.isArray(opts.fields) ? opts.fields : [];
  var marks = Array.isArray(opts.marks) ? opts.marks : [];
  var walked = _walkFields(doc);
  var byName = {};
  walked.fields.forEach(function (e) { (byName[e.name] = byName[e.name] || []).push(e); });

  var font = null;
  var ctx = {
    acro: walked.acro,
    needAppearances: false,
    pageMap: null,
    font: function () {
      if (!font) font = doc.embedStandardFont(StandardFonts.Helvetica);
      return font;
    }
  };
  ctx.pageMap = _annotPageMap(doc);

  var amended = 0;
  var skipped = [];
  edits.forEach(function (edit) {
    if (!edit || typeof edit.name !== 'string' || !edit.name) return;
    var entries = byName[edit.name];
    var type = entries ? _typeOf(entries[0]) : '';
    if (!entries || !type || type === 'signature') { skipped.push(edit.name); return; }
    var ok = false;
    try {
      entries.forEach(function (entry) {
        var t = _typeOf(entry);
        var r = t === 'text' ? _applyText(doc, ctx, entry, edit.value)
          : t === 'checkbox' ? _applyCheckbox(doc, ctx, entry, edit.value)
          : t === 'radio' ? _applyRadio(doc, ctx, entry, edit.value)
          : t === 'choice' ? _applyChoice(doc, ctx, entry, edit.value)
          : false;
        ok = ok || r;
      });
    } catch (e) {
      ok = false;
    }
    if (ok) amended++;
    else skipped.push(edit.name);
  });

  // Fallback for viewers that regenerate appearances from /V; ours are already rebuilt.
  if (ctx.needAppearances && walked.acro) walked.acro.set(_n('NeedAppearances'), PDFBool.True);

  var marked = 0;
  marks.forEach(function (mark) {
    try { if (_drawMark(doc, ctx, mark)) marked++; } catch (e) { /* a bad mark never sinks the save */ }
  });

  var bytes = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  return { buffer: Buffer.from(bytes), amended: amended, marked: marked, skipped: skipped };
}

// ---------------------------------------------------------------------------------------------
// Flattening
//
// A filled form keeps its answers in a layer ON TOP of the page: fillable fields (ticks, typed
// text) and annotations (typed notes, stamped signatures). Some systems do not draw that layer,
// so the reader sees an empty form. AHPRA told Dr Akkas her SPPA-00 "does not show any tick boxes
// crossed/checked" when the ticks were all there as field states. Flattening draws that layer
// into the page itself and then removes it, so every viewer and every printer shows the same form.
//
// What is drawn is each annotation's own normal appearance (what a viewer shows on screen),
// placed the way a viewer places it (PDF 32000-1, 12.5.5). Links are kept: they carry no ink.

var KEEP_SUBTYPES = ['Link', 'Popup'];

function _subtype(d) {
  var st = _lookup(d, 'Subtype');
  return st instanceof PDFName ? st.decodeText() : '';
}

function _isStream(o) {
  return !!(o && o.dict instanceof PDFDict && typeof o.getContents === 'function');
}

// The reference to the appearance stream a viewer would draw for this annotation, or null.
function _normalAppearanceRef(annot, isWidget) {
  var ap = _lookup(annot, 'AP');
  if (!(ap instanceof PDFDict)) return null;
  var n = _lookup(ap, 'N');
  if (_isStream(n)) {
    var ref = ap.get(_n('N'));
    return ref instanceof PDFRef ? { ref: ref, stream: n } : null;
  }
  if (!(n instanceof PDFDict)) return null;
  // A dictionary of states (tick box, radio button): /AS names the one on show.
  var as = _lookup(annot, 'AS');
  var key = as instanceof PDFName ? as : null;
  if (!key && isWidget) key = _n('Off');
  if (!key) {
    var keys = n.keys();
    key = keys.length ? keys[0] : null;
  }
  if (!key) return null;
  var sRef = n.get(key);
  var s;
  try { s = n.lookup(key); } catch (e) { s = undefined; }
  if (!(sRef instanceof PDFRef) || !_isStream(s)) return null;
  return { ref: sRef, stream: s };
}

// Draw one appearance stream onto the page where its annotation sits. Returns true when drawn.
function _bakeAppearance(doc, page, annot, ap) {
  var r = _rect(annot);
  if (!r) return false;
  var dict = ap.stream.dict;
  if (!dict.has(_n('Subtype'))) dict.set(_n('Subtype'), _n('Form'));
  var bb = _numbers(_lookup(dict, 'BBox'), 4);
  if (!bb) {
    bb = [0, 0, r.w, r.h];
    dict.set(_n('BBox'), doc.context.obj(bb));
  }
  var m = _numbers(_lookup(dict, 'Matrix'), 6) || [1, 0, 0, 1, 0, 0];
  var xs = [], ys = [];
  [[bb[0], bb[1]], [bb[2], bb[1]], [bb[0], bb[3]], [bb[2], bb[3]]].forEach(function (c) {
    xs.push(m[0] * c[0] + m[2] * c[1] + m[4]);
    ys.push(m[1] * c[0] + m[3] * c[1] + m[5]);
  });
  var tx1 = Math.min.apply(null, xs), tx2 = Math.max.apply(null, xs);
  var ty1 = Math.min.apply(null, ys), ty2 = Math.max.apply(null, ys);
  var tw = tx2 - tx1, th = ty2 - ty1;
  // An empty box has nothing to stretch; place it unscaled.
  var sx = tw > 0 && r.w > 0 ? r.w / tw : 1;
  var sy = th > 0 && r.h > 0 ? r.h / th : 1;
  var e = r.x1 - tx1 * sx, f = r.y1 - ty1 * sy;
  if (![sx, sy, e, f].every(isFinite)) return false;
  var name = page.node.newXObject('GPFlat', ap.ref);
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(sx, 0, 0, sy, e, f), drawObject(name), popGraphicsState());
  return true;
}

// Bake every visible form field and annotation into the page content and remove the fillable
// layer. Returns { buffer, flattened, changed }. A file with nothing to flatten comes back as the
// SAME bytes (changed false), so calling this twice, or on a scan, is harmless.
async function flattenPdf(buf) {
  var doc = await _load(buf);
  var walked = _walkFields(doc);
  var widgetEntry = new Map();
  walked.fields.forEach(function (entry) {
    entry.widgets.forEach(function (w) { if (!widgetEntry.has(w)) widgetEntry.set(w, entry); });
  });
  var font = null;
  function getFont() {
    if (!font) font = doc.embedStandardFont(StandardFonts.Helvetica);
    return font;
  }

  var flattened = 0;
  var removed = 0;
  var pages = doc.getPages();
  pages.forEach(function (page) {
    var annots;
    try { annots = page.node.Annots(); } catch (e) { annots = null; }
    if (!annots || !annots.size()) return;
    var keep = [];
    var touched = false;
    for (var a = 0; a < annots.size(); a++) {
      var raw = annots.get(a);
      var d;
      try { d = annots.lookup(a); } catch (e) { d = undefined; }
      if (!(d instanceof PDFDict)) { keep.push(raw); continue; }
      var st = _subtype(d);
      if (KEEP_SUBTYPES.indexOf(st) >= 0) { keep.push(raw); continue; }
      var isWidget = st === 'Widget' || widgetEntry.has(d);
      var drawn = false;
      if (_visible(d)) {
        try {
          var entry = isWidget ? widgetEntry.get(d) : null;
          var ap = _normalAppearanceRef(d, isWidget);
          // A typed value with no appearance of its own (the viewer was meant to draw it): draw it.
          if (!ap && entry && (entry.ft === 'Tx' || (entry.ft === 'Ch' && (entry.ff & FF_COMBO)))) {
            var val = entry.inh.V instanceof PDFArray ? (entry.inh.V.size() ? _text(entry.inh.V.lookup(0)) : '') : _text(entry.inh.V);
            if (val) {
              _setTextAppearance(doc, getFont(), d, entry, walked.acro, val);
              ap = _normalAppearanceRef(d, true);
            }
          }
          if (ap) drawn = _bakeAppearance(doc, page, d, ap);
          // A ticked box whose "on" picture is missing: draw the cross ourselves.
          if (!drawn && entry && entry.ft === 'Btn' && !(entry.ff & FF_PUSHBUTTON)) {
            var as = _lookup(d, 'AS');
            if (as instanceof PDFName && as.decodeText() !== 'Off') {
              var r = _rect(d);
              var segs = r ? _widgetInkSegments(r, false, 0) : null;
              if (segs) {
                segs.forEach(function (sg) {
                  page.drawLine({ start: sg[0], end: sg[1], thickness: Math.min(r.w, r.h) >= 8 ? 1.5 : 1, color: INK, lineCap: LineCapStyle.Round });
                });
                drawn = true;
              }
            }
          }
        } catch (e) { drawn = false; }
      }
      if (drawn) flattened++;
      // A note with nothing to draw stays as it is; a form field always goes, with the form.
      else if (!isWidget) { keep.push(raw); continue; }
      removed++;
      touched = true;
    }
    if (!touched) return;
    if (keep.length) page.node.set(_n('Annots'), doc.context.obj(keep));
    else page.node.delete(_n('Annots'));
  });

  var hadForm = !!walked.acro;
  if (!removed && !hadForm) return { buffer: Buffer.isBuffer(buf) ? buf : Buffer.from(buf), flattened: 0, changed: false };
  // No fields are left, so the form dictionary goes too; a viewer must not offer an empty form.
  if (hadForm) doc.catalog.delete(_n('AcroForm'));
  var bytes = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  return { buffer: Buffer.from(bytes), flattened: flattened, changed: true };
}

module.exports = { isPdfBuffer, listFormFields, applyFormEdits, flattenPdf, MARK_KINDS };
