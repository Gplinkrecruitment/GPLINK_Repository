// The dashboard form editor draws each fillable box as an HTML input over the rendered page.
// Those inputs were solid white, so anything on the page under an EMPTY box was hidden: on
// Dr Hatice Akkas's SPPA-00 the practice had typed the Q16 table and the Q19 list as notes lying
// over empty boxes, and the editor showed both as blank (owner, 2026-12-16: "how come these fields
// are empty"). The form itself was complete. An empty box must be see-through.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { fileURLToPath } from 'url';

const html = fs.readFileSync(fileURLToPath(new URL('../pages/pdf-editor.html', import.meta.url)), 'utf8');

describe('form editor: empty boxes show the page underneath', () => {
  it('an empty text box and an empty date cell have no background', () => {
    expect(html).toMatch(/\.pdf-text-field\.pdf-empty,\s*\.pdf-comb-char\.pdf-empty\s*\{\s*background:transparent;/);
    // Hover and focus stay translucent too, or pointing at a box would hide what is under it.
    expect(html).toMatch(/\.pdf-text-field\.pdf-empty:focus[^{]*\{\s*background:rgba\(/);
  });

  it('every text box is marked empty or not when it is built and whenever it is typed in', () => {
    const fn = /function syncEmptyBox\(el\) \{[\s\S]*?\n  \}/.exec(html);
    expect(fn).toBeTruthy();
    // Whitespace counts as empty: the SPPA's covered boxes hold only line breaks.
    expect(fn[0]).toContain(".trim()");
    expect(html).toMatch(/el\.value = FORM_MODE \? formFieldValue\([^\n]+\n\s*syncEmptyBox\(el\);/);
    expect(html).toMatch(/ce\.classList\.toggle\('pdf-empty', !String\(val\)\.trim\(\)\);/);
    expect(html).toMatch(/document\.addEventListener\('input', function \(e\) \{[\s\S]*?syncEmptyBox\(t\)/);
  });

  it('the helper behaves: blank and whitespace are empty, a typed value is not', () => {
    const src = /function syncEmptyBox\(el\) \{[\s\S]*?\n  \}/.exec(html)[0];
    const syncEmptyBox = new Function(src + '; return syncEmptyBox;')();
    const box = (value) => { const set = new Set(); return { value, has: () => set.has('pdf-empty'), classList: { toggle: (c, on) => { if (on) set.add(c); else set.delete(c); } } }; };
    const a = box(''); syncEmptyBox(a); expect(a.has()).toBe(true);
    const b = box('\n\n'); syncEmptyBox(b); expect(b.has()).toBe(true);
    const c = box('Akkas'); syncEmptyBox(c); expect(c.has()).toBe(false);
    c.value = ''; syncEmptyBox(c); expect(c.has()).toBe(true);
  });
});
