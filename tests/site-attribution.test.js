import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import vm from 'vm';
import crypto from 'crypto';

// Ad-click attribution for Google Ads offline conversions.
//   browser: js/site-attribution.js remembers the last ad click (gclid / gbraid /
//            wbraid / utm_*) and the first landing, on every marketing page;
//   /start:  the enquiry form posts it as `utm` + `attribution`;
//   server:  POST /api/public/consult-lead validates it and stores
//            site_enquiries.metadata.attribution.
// The things that must never regress: the ?lead= magic-link token (a live
// credential) and `fbl` are never stored, an empty re-submission never wipes a
// stored click, and metadata.utm keeps behaving exactly as before.

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SITE_PAGES = fs.readdirSync(path.join(ROOT, 'pages')).filter((f) => /^site-.*\.html$/.test(f));
const SCRIPT_TAG = '<script src="/js/site-attribution.js?v=20261214a"></script>';
const SRC = read('js/site-attribution.js');

// There is no jsdom in this repo, so the script runs in a bare vm context with
// just the three browser objects it touches. These tests cover a visitor who
// may be tracked (outside the consent countries, or one who accepted), which is
// what the consent stand-in below says; the must-ask paths, run against the real
// js/site-consent.js, are in tests/site-consent.test.js.
const CONSENT_ALLOWED = { held: () => false, choice: () => '', onChange() {} };
function runCapture({ href, referrer = '', store = {}, blocked = false }) {
  const u = new URL(href);
  const localStorage = blocked
    ? {
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('blocked'); },
      removeItem() { throw new Error('blocked'); },
    }
    : {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    };
  const window = { location: { pathname: u.pathname, search: u.search, hostname: u.hostname, href }, localStorage, GPLinkConsent: CONSENT_ALLOWED };
  const ctx = { window, document: { referrer }, URL, URLSearchParams, Date, JSON, Object, String };
  vm.runInNewContext(SRC, ctx);
  return { store, api: window.GPLinkAttribution };
}
const stored = (store, key) => (store[key] ? JSON.parse(store[key]) : null);

describe('js/site-attribution.js on the marketing pages', () => {
  it('is loaded once on all 11 marketing pages, before site.js', () => {
    expect(SITE_PAGES.length).toBe(11);
    for (const page of SITE_PAGES) {
      const html = read('pages/' + page);
      expect(html.split('/js/site-attribution.js').length - 1).toBe(1);
      expect(html).toContain(SCRIPT_TAG);
      expect(html.indexOf(SCRIPT_TAG)).toBeLessThan(html.indexOf('<script src="/js/site.js?v='));
      // Below the head scrub, so ?lead= is already gone from the address.
      expect(html.indexOf(SCRIPT_TAG)).toBeGreaterThan(html.indexOf("searchParams.delete('lead')"));
    }
  });

  it('is not loaded on signed-in app pages', () => {
    for (const page of ['index.html', 'app-shell.html', 'career.html', 'admin.html']) {
      expect(read('pages/' + page)).not.toContain('site-attribution.js');
    }
  });

  it('saves the last ad touch with a 90-day expiry: ids, utm, path only, referrer host only', () => {
    const { store } = runCapture({
      href: 'https://www.mygplink.com.au/visa?utm_source=google&utm_medium=cpc&utm_campaign=123&utm_content=456&utm_term=gp+jobs+australia&gclid=Cj0KCQ_abc-123&gbraid=GB1&wbraid=WB1',
      referrer: 'https://www.google.com/search?q=gp+jobs+australia',
    });
    const touch = stored(store, 'gpl_ad_touch');
    expect(touch).toMatchObject({
      gclid: 'Cj0KCQ_abc-123', gbraid: 'GB1', wbraid: 'WB1',
      utm: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: '123', utm_content: '456', utm_term: 'gp jobs australia' },
      landing_page: '/visa', referrer: 'www.google.com',
    });
    const life = Date.parse(touch.expires_at) - Date.parse(touch.click_at);
    expect(life).toBe(90 * 24 * 60 * 60 * 1000);
    expect(stored(store, 'gpl_first_touch')).toMatchObject({ landing_page: '/visa', referrer: 'www.google.com' });
    expect(store.gpl_ad_touch).not.toContain('?');
    expect(store.gpl_ad_touch).not.toContain('search');
  });

  it('never stores the lead token, fbl, or any other query parameter', () => {
    const { store } = runCapture({
      href: 'https://www.mygplink.com.au/start?lead=SECRETTOKEN123&fbl=998877&utm_source=google&gclid=abc&other=zzz',
    });
    const all = JSON.stringify(store);
    expect(all).not.toContain('SECRETTOKEN123');
    expect(all).not.toContain('998877');
    expect(all).not.toContain('zzz');
    expect(stored(store, 'gpl_ad_touch').landing_page).toBe('/start');
    // And the source never reads those parameters by name.
    expect(SRC).not.toMatch(/get\(["'](lead|fbl)["']\)/);
    expect(SRC).not.toContain('location.href');
  });

  it('keeps a first touch with no ad parameters, and writes no ad touch', () => {
    const { store } = runCapture({ href: 'https://www.mygplink.com.au/about', referrer: 'https://www.bing.com/' });
    expect(store.gpl_ad_touch).toBeUndefined();
    expect(stored(store, 'gpl_first_touch')).toMatchObject({ landing_page: '/about', referrer: 'www.bing.com' });
  });

  it('carries the click from the landing page through to /start, and never overwrites the first touch', () => {
    const { store } = runCapture({ href: 'https://www.mygplink.com.au/?utm_source=google&utm_campaign=77&gclid=CLICK1', referrer: 'https://www.google.co.uk/' });
    // Same-site navigation to /start: no parameters, referrer is our own site.
    const second = runCapture({ href: 'https://www.mygplink.com.au/start', referrer: 'https://www.mygplink.com.au/', store });
    const got = second.api.get();
    expect(got.utm).toEqual({ utm_source: 'google', utm_campaign: '77' });
    expect(got.attribution).toMatchObject({
      gclid: 'CLICK1', landing_page: '/', referrer: 'www.google.co.uk',
      first_landing_page: '/', first_referrer: 'www.google.co.uk',
    });
    expect(typeof got.attribution.click_at).toBe('string');
    expect(typeof got.attribution.first_seen_at).toBe('string');
    expect(stored(store, 'gpl_first_touch').landing_page).toBe('/');
  });

  it('treats our own hosts as no referrer', () => {
    const { store } = runCapture({ href: 'https://www.mygplink.com.au/faq?utm_source=x', referrer: 'https://app.mygplink.com.au/pages/index' });
    expect(stored(store, 'gpl_ad_touch').referrer).toBe('');
  });

  it('drops a malformed click id and an expired touch', () => {
    const bad = runCapture({ href: 'https://www.mygplink.com.au/?gclid=' + encodeURIComponent('<script>') });
    expect(bad.store.gpl_ad_touch).toBeUndefined();

    const store = { gpl_ad_touch: JSON.stringify({ gclid: 'OLD', utm: { utm_source: 'google' }, landing_page: '/', click_at: '2020-01-01T00:00:00.000Z', expires_at: '2020-03-31T00:00:00.000Z' }) };
    const { api } = runCapture({ href: 'https://www.mygplink.com.au/start', store });
    const got = api.get();
    expect(got.utm).toEqual({});
    expect(got.attribution.gclid).toBeUndefined();
    expect(store.gpl_ad_touch).toBeUndefined();
  });

  it('fails silently when storage is blocked', () => {
    let out;
    expect(() => { out = runCapture({ href: 'https://www.mygplink.com.au/start?gclid=abc', blocked: true }); }).not.toThrow();
    expect(out.api.get()).toEqual({ utm: {}, attribution: {} });
  });
});

describe('/start sends the stored click with the enquiry', () => {
  const start = read('pages/site-start.html');

  it('posts utm (address first, stored second) and attribution from both form posts', () => {
    expect(start).toContain('function leadUtm() { return Object.keys(utm).length ? utm : adTouch().utm; }');
    expect(start).toContain('function leadAttribution() { return adTouch().attribution; }');
    expect(start.split('utm: leadUtm(),\n').length - 1).toBe(2);
    expect(start.split('attribution: leadAttribution()\n').length - 1).toBe(2);
    expect(start).not.toContain('utm: utm');
  });

  it('also sends it when a recognised lead books without the form', () => {
    expect(start).toContain("post('/api/public/consult-lead/book', { token: lead.token, start_time: picker.chosen, tz: picker.tz, question: question, utm: leadUtm(), attribution: leadAttribution() })");
    expect(start).toContain("post('/api/public/consult-lead/booked', { token: lead.token, question: lead.question || '', utm: leadUtm(), attribution: leadAttribution() })");
  });

  it('reads the stored click defensively', () => {
    const fn = start.slice(start.indexOf('function adTouch()'), start.indexOf('function leadUtm()'));
    expect(fn).toContain('try {');
    expect(fn).toContain('window.GPLinkAttribution && window.GPLinkAttribution.get()');
    expect(fn).toContain("return { utm: {}, attribution: {} };");
  });
});

// ── server ────────────────────────────────────────────────────────────────
const RUN_ID = crypto.randomBytes(4).toString('hex');
const DB_FILE = `/tmp/gplink-site-attribution-${RUN_ID}.json`;
let server;
let addrPort;
let testUtils;

function post(urlPath, body, cookie) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
    if (cookie) headers.Cookie = cookie;
    const req = http.request({ host: '127.0.0.1', port: addrPort, path: urlPath, method: 'POST', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* leave null */ }
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
const readDb = () => { try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return {}; } };
const consultCookie = (res) => {
  const hit = [].concat(res.headers['set-cookie'] || []).find((c) => c.startsWith('gpl_consult='));
  return hit ? hit.split(';')[0] : null;
};

const GOOGLE_UTM = { utm_source: 'google', utm_medium: 'cpc', utm_campaign: '2233', utm_content: '4455', utm_term: 'gp jobs australia' };
const GOOGLE_ATTR = {
  gclid: 'Cj0KCQ_abc-123', landing_page: '/visa', referrer: 'www.google.com', click_at: '2026-12-10T09:30:00.000Z',
  first_landing_page: '/', first_referrer: 'www.google.co.uk', first_seen_at: '2026-12-01T08:00:00.000Z',
};
const lead = (extra) => Object.assign({
  name: 'Aisha Khan', email: 'aisha@example.co.uk', phone: '+447700900123', country: 'uk', question: 'Visa timing?',
}, extra);

beforeAll(async () => {
  process.env.AGENT_SKIP_DOTENV = 'true';
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DISABLED = 'false';
  process.env.AUTH_SECRET = 'test-site-attribution-' + RUN_ID;
  process.env.REQUIRE_SUPABASE_DB = 'false';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_PUBLISHABLE_KEY = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  process.env.ENFORCE_SAME_ORIGIN = 'false';
  process.env.DB_FILE_PATH = DB_FILE;
  delete process.env.SITE_ENQUIRY_NOTIFY_EMAIL;

  const mod = await import('../server.js');
  testUtils = mod.__testUtils;
  server = mod.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => { addrPort = server.address().port; resolve(); }));
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { fs.unlinkSync(DB_FILE); } catch { /* ignore */ }
});

beforeEach(() => {
  testUtils.__resetSiteEnquiryRateLimitForTest();
  testUtils.__resetSiteEnquiriesForTest();
});

describe('_capAttribution (server-side whitelist)', () => {
  it('keeps a valid record', () => {
    expect(testUtils._capAttribution(Object.assign({ gbraid: 'GB_1', wbraid: 'WB-1' }, GOOGLE_ATTR)))
      .toEqual(Object.assign({ gbraid: 'GB_1', wbraid: 'WB-1' }, GOOGLE_ATTR));
  });

  it('returns an empty object for nothing, junk, or the wrong type', () => {
    for (const bad of [undefined, null, 'gclid=abc', 42, [], ['gclid'], {}]) {
      expect(testUtils._capAttribution(bad)).toEqual({});
    }
  });

  it('drops unknown keys and anything out of shape', () => {
    expect(testUtils._capAttribution({
      gclid: 'has space', gbraid: 'x'.repeat(201), wbraid: '<script>',
      landing_page: 'visa', first_landing_page: '/' + 'a'.repeat(200),
      referrer: 'https://evil.example/path', first_referrer: 'h'.repeat(121),
      click_at: 'yesterday', first_seen_at: '2026-13-45T99:99:99Z',
      lead: 'SECRET', token: 'SECRET', email: 'a@b.c', __proto__: { polluted: true },
    })).toEqual({});
  });

  it('refuses a landing page that carries a query string (it could hold the lead token)', () => {
    expect(testUtils._capAttribution({ landing_page: '/start?lead=SECRET', first_landing_page: '/start#book' })).toEqual({});
    expect(testUtils._capAttribution({ landing_page: '//evil.example/x' })).toEqual({});
  });

  it('normalises timestamps and hosts, accepts the length limits', () => {
    const out = testUtils._capAttribution({
      gclid: 'g'.repeat(200), landing_page: '/' + 'a'.repeat(199), referrer: 'WWW.Google.com',
      click_at: '2026-12-10T09:30:00+00:00', gbraid: 7,
    });
    expect(out).toEqual({
      gclid: 'g'.repeat(200), landing_page: '/' + 'a'.repeat(199), referrer: 'www.google.com',
      click_at: '2026-12-10T09:30:00.000Z',
    });
  });
});

describe('mergeLeadAttribution', () => {
  const merge = (a, b) => testUtils.mergeLeadAttribution(a, b);

  it('an empty submission never wipes what is stored', () => {
    expect(merge(GOOGLE_ATTR, {})).toEqual(GOOGLE_ATTR);
    expect(merge(GOOGLE_ATTR, undefined)).toEqual(GOOGLE_ATTR);
    expect(merge(undefined, undefined)).toEqual({});
  });

  it('a later ad click replaces the older click and keeps the earliest first touch', () => {
    const later = { gclid: 'NEWCLICK', landing_page: '/the-app', click_at: '2026-12-20T10:00:00.000Z', first_landing_page: '/the-app', first_seen_at: '2026-12-20T10:00:00.000Z' };
    expect(merge(GOOGLE_ATTR, later)).toEqual({
      gclid: 'NEWCLICK', landing_page: '/the-app', click_at: '2026-12-20T10:00:00.000Z',
      first_landing_page: '/', first_referrer: 'www.google.co.uk', first_seen_at: '2026-12-01T08:00:00.000Z',
    });
  });

  it('a later touch with no click id never erases a stored click id', () => {
    const later = { landing_page: '/faq', click_at: '2026-12-20T10:00:00.000Z' };
    expect(merge(GOOGLE_ATTR, later)).toEqual(GOOGLE_ATTR);
  });

  it('fills in a lead that had no attribution at all', () => {
    expect(merge(undefined, { gclid: 'X1' })).toEqual({ gclid: 'X1' });
    expect(merge({ first_landing_page: '/', first_seen_at: '2026-12-01T08:00:00.000Z' }, { gclid: 'X1', click_at: '2026-12-05T08:00:00.000Z' }))
      .toEqual({ gclid: 'X1', click_at: '2026-12-05T08:00:00.000Z', first_landing_page: '/', first_seen_at: '2026-12-01T08:00:00.000Z' });
  });
});

describe('POST /api/public/consult-lead stores metadata.attribution', () => {
  it('stores the validated click next to an unchanged metadata.utm', async () => {
    const res = await post('/api/public/consult-lead', lead({ utm: GOOGLE_UTM, attribution: Object.assign({ junk: 'x', landing_page: '/visa' }, GOOGLE_ATTR) }));
    expect(res.status).toBe(200);
    expect(res.json.qualified).toBe(true);
    const row = readDb().siteEnquiries[0];
    expect(row.metadata.source).toBe('site_start_form');
    expect(row.metadata.utm).toEqual(GOOGLE_UTM);
    expect(row.metadata.attribution).toEqual(GOOGLE_ATTR);
  });

  it('stores an empty object when nothing (or only junk) is sent, and still accepts the lead', async () => {
    const a = await post('/api/public/consult-lead', lead({ utm: { utm_source: 'facebook' } }));
    expect(a.status).toBe(200);
    const b = await post('/api/public/consult-lead', lead({ email: 'b@example.co.uk', attribution: 'gclid=abc' }));
    expect(b.status).toBe(200);
    const rows = readDb().siteEnquiries;
    expect(rows[0].metadata.utm).toEqual({ utm_source: 'facebook' });
    expect(rows[0].metadata.attribution).toEqual({});
    expect(rows[1].metadata.attribution).toEqual({});
  });

  it('the turndown "keep me posted" row carries it too', async () => {
    const res = await post('/api/public/consult-lead', {
      name: 'Future-country lead', email: 'later@example.com', isGp: false, country: 'other', waitlist: true,
      question: 'Keep me posted when GP Link supports my country.', utm: GOOGLE_UTM, attribution: { gclid: 'WAIT1' },
    });
    expect(res.status).toBe(200);
    expect(readDb().siteEnquiries[0].metadata.attribution).toEqual({ gclid: 'WAIT1' });
  });

  it('a recognised re-submission with no click keeps the stored attribution', async () => {
    const first = await post('/api/public/consult-lead', lead({ utm: GOOGLE_UTM, attribution: GOOGLE_ATTR }));
    const again = await post('/api/public/consult-lead', lead({ email: 'aisha.new@example.co.uk', utm: {}, attribution: {} }), consultCookie(first));
    expect(again.json.recognised).toBe(true);
    const rows = readDb().siteEnquiries;
    expect(rows.length).toBe(1);
    expect(rows[0].email).toBe('aisha.new@example.co.uk');
    expect(rows[0].metadata.attribution).toEqual(GOOGLE_ATTR);
    expect(rows[0].metadata.utm).toEqual(GOOGLE_UTM);
    expect(rows[0].metadata.utm_latest).toBeUndefined();
  });

  it('a recognised re-submission through a later Google click records that click', async () => {
    const first = await post('/api/public/consult-lead', lead({ utm: { utm_source: 'facebook', utm_campaign: 'cold' } }));
    const again = await post('/api/public/consult-lead', lead({ utm: GOOGLE_UTM, attribution: GOOGLE_ATTR }), consultCookie(first));
    expect(again.json.recognised).toBe(true);
    const rows = readDb().siteEnquiries;
    expect(rows.length).toBe(1);
    expect(rows[0].metadata.attribution).toEqual(GOOGLE_ATTR);
    // The tags the lead FIRST arrived with are untouched; the newer ones sit beside them.
    expect(rows[0].metadata.utm).toEqual({ utm_source: 'facebook', utm_campaign: 'cold' });
    expect(rows[0].metadata.utm_latest).toEqual(GOOGLE_UTM);
    expect(rows[0].metadata.consult.token).toBeTruthy();
  });

  it('a recognised lead who books without the form (/booked) gets the click recorded, and an empty one changes nothing', async () => {
    const first = await post('/api/public/consult-lead', lead({ utm: { utm_source: 'facebook' } }));
    const token = first.json.token;
    const booked = await post('/api/public/consult-lead/booked', { token, question: '', utm: GOOGLE_UTM, attribution: { gclid: 'BOOK1', landing_page: '/start?lead=' + token } });
    expect(booked.json.ok).toBe(true);
    let row = readDb().siteEnquiries[0];
    expect(row.metadata.consult.call_booked).toBe(true);
    expect(row.metadata.attribution).toEqual({ gclid: 'BOOK1' });
    expect(JSON.stringify(row.metadata.attribution)).not.toContain(token);
    expect(row.metadata.utm).toEqual({ utm_source: 'facebook' });
    expect(row.metadata.utm_latest).toEqual(GOOGLE_UTM);

    await post('/api/public/consult-lead/booked', { token, question: '' });
    row = readDb().siteEnquiries[0];
    expect(row.metadata.attribution).toEqual({ gclid: 'BOOK1' });
  });
});
