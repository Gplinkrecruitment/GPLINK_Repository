// pages/practice-match.html is the private link a doctor WITHOUT an app account
// gets from staff: /pages/practice-match?t=<token>. It shows the matched
// practice with the practice name hidden and lets the doctor accept or pass.
//
// These are static-source checks. They pin the things that must never regress:
//   - the token is a bearer credential: no tracking on this page, token removed
//     from the address bar, no cookies sent;
//   - no sign-in wall and no marketing CTAs copied over from site-job.html;
//   - the owner's copy rules (no em dashes, no pressure or guarantee claims);
//   - the inline scripts compile.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const html = fs.readFileSync(path.join(process.cwd(), 'pages', 'practice-match.html'), 'utf8');

function inlineScripts(source) {
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(source))) {
    if (/\bsrc\s*=/.test(m[1])) continue;
    out.push(m[2]);
  }
  return out;
}

// What a reader can actually see: markup text plus the string literals the
// script writes into the page. Comments, <style> and tags are removed.
function visibleCopy(source) {
  const scripts = inlineScripts(source)
    .map((js) => js.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))
    .join('\n');
  const markup = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ');
  return markup + '\n' + scripts;
}

describe('practice-match page: private token link', () => {
  it('is not indexed and sends no referrer', () => {
    expect(html).toMatch(/<meta\s+name="robots"\s+content="noindex/i);
    expect(html).toMatch(/<meta\s+name="referrer"\s+content="no-referrer"/i);
  });

  it('does not load the auth guard (the doctor has no account yet)', () => {
    expect(html).not.toMatch(/auth-guard/);
  });

  it('carries no tracking, analytics or cookie banner', () => {
    expect(html).not.toMatch(/fbq\s*\(/);
    expect(html).not.toMatch(/googletagmanager/i);
    expect(html).not.toMatch(/gtag\s*\(/);
    expect(html).not.toMatch(/connect\.facebook\.net/i);
    expect(html).not.toMatch(/2269935553370606/); // Meta pixel id
    expect(html).not.toMatch(/GTM-/);
    expect(html).not.toMatch(/(src|href)="[^"]*(site-consent|site-attribution|site\.js|site\.css)/);
  });

  it('only loads the two local assets the other token pages load', () => {
    const localScripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
    expect(localScripts).toHaveLength(1);
    expect(localScripts[0]).toMatch(/^\/js\/error-reporter\.js/);
    expect(html).toMatch(/href="\/css\/gp-tokens\.css/);
  });

  it('removes the token from the address bar before any other script or stylesheet', () => {
    const strip = html.indexOf('replaceState');
    expect(strip).toBeGreaterThan(-1);
    expect(html).toMatch(/searchParams\.delete\('t'\)/);
    expect(strip).toBeLessThan(html.indexOf('error-reporter.js'));
    expect(strip).toBeLessThan(html.indexOf('rel="stylesheet"'));
  });

  it('keeps the token in sessionStorage so a refresh still works', () => {
    expect(html).toMatch(/sessionStorage\.setItem\(KEY, token\)/);
    expect(html).toMatch(/sessionStorage\.getItem\(KEY\)/);
  });
});

describe('practice-match page: API contract', () => {
  it('calls both public endpoints', () => {
    expect(html).toContain('/api/public/practice-match?t=');
    expect(html).toContain('/api/public/practice-match/respond');
  });

  it('never sends cookies on any fetch', () => {
    const fetches = html.match(/\bfetch\(/g) || [];
    const omits = html.match(/credentials:\s*["']omit["']/g) || [];
    expect(fetches.length).toBeGreaterThanOrEqual(2);
    expect(omits.length).toBe(fetches.length);
  });

  it('posts {t, action} and handles every documented error code', () => {
    expect(html).toMatch(/\{\s*t:\s*token,\s*action:\s*action\s*\}/);
    for (const code of ['expired', 'cancelled', 'filled', 'closed', 'cap', 'already_responded', 'account_error', 'not_found']) {
      expect(html, 'missing handling for ' + code).toMatch(new RegExp('["\']?' + code + '["\']?'));
    }
  });

  it('guards against a double submit and re-enables the buttons afterwards', () => {
    expect(html).toMatch(/if \(posting\) return;/);
    expect(html).toMatch(/setPosting\(true, btn\)/);
    const releases = html.match(/setPosting\(false, btn\)/g) || [];
    expect(releases.length).toBe(2); // success/error branch and network failure
  });

  it('caps the decline reason at 500 characters', () => {
    expect(html).toMatch(/maxlength="500"/);
    expect(html).toMatch(/reason\.slice\(0, 500\)/);
  });
});

describe('practice-match page: content and copy rules', () => {
  const copy = visibleCopy(html);

  it('has no em dash or en dash anywhere in the file', () => {
    expect(html).not.toMatch(/[\u2014\u2013]/);
    expect(html).not.toMatch(/&mdash;|&ndash;|&#8212;|&#8211;/i);
  });

  it('has no sign-up wall or marketing CTA from the public job page', () => {
    expect(html).not.toMatch(/Create (a )?free account/i);
    expect(html).not.toMatch(/Apply now/i);
    expect(html).not.toMatch(/job-locked|job-apply-card|signup=1|\/pages\/signin/);
    expect(html).not.toMatch(/Only GP Link members/i);
  });

  it('never pressures the doctor or promises an interview', () => {
    expect(copy).not.toMatch(/other (doctors|gps|candidates)/i);
    expect(copy).not.toMatch(/accepts? first|first come|first to accept/i);
    expect(copy).not.toMatch(/guarantee(d|s)? (an |you an )?interview|interview is guaranteed/i);
    expect(copy).not.toMatch(/\b\d+\s+days?\b/i);
    expect(copy).not.toMatch(/hurry|act fast|spots? left/i);
  });

  it('has the required wording', () => {
    expect(html).toContain('we think this practice is a great fit for you');
    expect(html).toContain('Held for you until ');
    expect(html).toContain('The practice name is shared once you are introduced');
    expect(html).toContain('Yes, put me forward');
    expect(html).toContain('Not for me');
    expect(html).toContain('We introduce you to the practice.');
    expect(html).toContain('The practice reviews your profile.');
    expect(html).toContain('We arrange an interview time with you.');
    expect(html).toContain('You are in.');
    expect(html).toContain('We have emailed you the next steps.');
    expect(html).toContain('This match has timed out. Reply to our message and we will reopen it.');
    expect(html).toContain('This position has just been filled. We will be in touch with other practices.');
  });

  it('escapes untrusted job data and writes the name and note as text', () => {
    expect(html).toMatch(/function escapeHtml\(/);
    expect(html).toMatch(/el\.noteText\.textContent = note/);
    expect(html).toMatch(/el\.hello\.textContent = /);
    // every innerHTML assignment is built from escaped values or fixed icons
    const assigns = html.match(/\.innerHTML\s*=\s*[^;]+;/g) || [];
    expect(assigns.length).toBeGreaterThan(0);
    for (const a of assigns) {
      expect(a, a).toMatch(/metaParts|buildChips|renderSummaryHtml|rows\.map|ICONS/);
    }
  });

  it('opens external links in a new tab without an opener', () => {
    const anchors = html.match(/<a\b[^>]*href="https?:[^>]*>/g) || [];
    for (const a of anchors) {
      expect(a).toMatch(/target="_blank"/);
      expect(a).toMatch(/rel="noopener"/);
    }
  });

  it('is usable: real buttons, live regions, hidden wins, reduced motion', () => {
    expect(html).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important/i);
    expect(html).toMatch(/<button type="button" class="pm-btn primary" id="pmYesBtn">/);
    expect(html).toMatch(/<button type="button" class="pm-btn secondary" id="pmNoBtn">/);
    expect(html).toMatch(/aria-live=/);
    expect(html).toMatch(/prefers-reduced-motion:\s*reduce/);
    expect(html).toMatch(/:focus-visible/);
  });
});

describe('practice-match page: inline JS compiles', () => {
  const scripts = inlineScripts(html);

  it('has the token script and the page script', () => {
    expect(scripts.length).toBe(2);
  });

  it.each(scripts.map((js, i) => [i, js]))('inline script %i parses', (_i, js) => {
    expect(() => new vm.Script(js)).not.toThrow();
  });
});
