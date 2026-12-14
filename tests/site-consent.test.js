import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import vm from 'vm';
import crypto from 'crypto';

// Cookie consent on the public marketing pages.
//   server:  every marketing page response carries a readable gpl_region cookie
//            taken from Vercel's x-vercel-ip-country header (never the HTML);
//   head:    js/site-consent.js decides whether this visitor must be asked, then
//            the inline snippet sets the Meta and Google consent defaults BEFORE
//            either tag starts;
//   banner:  Accept / Decline, remembered for 180 days in the gpl_consent cookie;
//   storage: js/site-attribution.js writes nothing to the device until Accept.
// The things that must never regress: a UK / EEA / unknown-country visitor is
// "denied" until they accept, and everyone else is tracked exactly as before.

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SITE_PAGES = fs.readdirSync(path.join(ROOT, 'pages')).filter((f) => /^site-.*\.html$/.test(f));
const CONSENT_TAG = '<script src="/js/site-consent.js?v=20261214a"></script>';
const CONSENT_SRC = read('js/site-consent.js');
const ATTRIBUTION_SRC = read('js/site-attribution.js');

// The inline tracking snippet that follows the consent script in a page head.
function headSnippet(html) {
  const from = html.indexOf(CONSENT_TAG) + CONSENT_TAG.length;
  const open = html.indexOf('<script>', from);
  return html.slice(open + '<script>'.length, html.indexOf('</script>', open));
}
const HEAD_SNIPPET = headSnippet(read('pages/site-start.html'));

const GRANTED = { ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted', analytics_storage: 'granted' };
const DENIED = { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'denied' };

// No jsdom in this repo: a hand-built browser with only what the three scripts
// touch. `jar` (cookies) and `store` (localStorage) are passed back in to play
// a later page view by the same visitor.
function loadPage({ href, region, jar = {}, store = {}, session = {}, referrer = '', consentScript = true, hash = '' }) {
  const u = new URL(href);
  if (region !== undefined) jar.gpl_region = region;
  const cookieWrites = [];
  const docListeners = {};
  let banner = null;

  function makeEl(tag) {
    const attrs = {};
    const listeners = {};
    return {
      tagName: String(tag).toUpperCase(), hidden: false, innerHTML: '', textContent: '', offsetHeight: 120, focused: 0,
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      addEventListener(type, fn) { listeners[type] = fn; },
      appendChild() {}, insertBefore() {},
      focus() { this.focused += 1; },
      attrs, listeners,
    };
  }
  const nowLine = makeEl('p');
  const rootClasses = new Set();
  const rootStyle = {};

  const document = {
    referrer,
    readyState: 'loading',
    get cookie() { return Object.keys(jar).map((k) => k + '=' + jar[k]).join('; '); },
    set cookie(str) {
      cookieWrites.push(str);
      const [pair, ...rest] = String(str).split(';').map((x) => x.trim());
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq);
      if (rest.some((a) => /^max-age=0$/i.test(a))) delete jar[name];
      else jar[name] = pair.slice(eq + 1);
    },
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    createElement: makeEl,
    getElementById: (id) => (id === 'gplConsentNow' ? nowLine : null),
    getElementsByTagName: () => [{ parentNode: { insertBefore() {} } }],
    head: { appendChild() {} },
    body: { firstChild: null, insertBefore(el) { banner = el; } },
    documentElement: {
      classList: { add: (c) => rootClasses.add(c), remove: (c) => rootClasses.delete(c) },
      style: { setProperty: (k, v) => { rootStyle[k] = v; }, removeProperty: (k) => { delete rootStyle[k]; } },
    },
  };
  const storage = (bag) => ({
    getItem: (k) => (Object.prototype.hasOwnProperty.call(bag, k) ? bag[k] : null),
    setItem: (k, v) => { bag[k] = String(v); },
    removeItem: (k) => { delete bag[k]; },
  });
  const fbqCalls = [];
  const ctx = {
    document,
    location: { pathname: u.pathname, search: u.search, hostname: u.hostname, href, protocol: u.protocol, hash },
    history: { replaceState() {} },
    localStorage: storage(store),
    sessionStorage: storage(session),
    // Stands in for the real pixel loader, so the snippet's own bootstrap is skipped.
    fbq: (...args) => { fbqCalls.push(args); },
    URL, URLSearchParams, Date, JSON, Object, String, Array,
  };
  ctx.window = ctx;

  if (consentScript) vm.runInNewContext(CONSENT_SRC, ctx);
  vm.runInNewContext(HEAD_SNIPPET, ctx);
  document.readyState = 'complete';
  for (const fn of docListeners.DOMContentLoaded || []) fn();
  vm.runInNewContext(ATTRIBUTION_SRC, ctx);

  const consentCalls = () => (ctx.dataLayer || []).map((a) => Array.from(a)).filter((a) => a[0] === 'consent')
    .map((a) => [a[1], JSON.parse(JSON.stringify(a[2]))]);
  return {
    jar, store, session, cookieWrites, fbqCalls, consentCalls, rootClasses, rootStyle, nowLine,
    api: ctx.GPLinkConsent,
    attribution: ctx.GPLinkAttribution,
    dataLayer: () => ctx.dataLayer || [],
    banner: () => banner,
    bannerShown: () => !!banner && banner.hidden === false,
    click(value) { banner.listeners.click({ target: { getAttribute: (k) => (k === 'data-consent' ? value : null) } }); },
    clickSettingsLink() {
      const link = { focused: 0, focus() { this.focused += 1; } };
      const ev = { prevented: false, preventDefault() { this.prevented = true; }, target: { closest: (sel) => (sel === '[data-cookie-settings]' ? link : null) } };
      for (const fn of docListeners.click || []) fn(ev);
      return { ev, link };
    },
  };
}
const stored = (store, key) => (store[key] ? JSON.parse(store[key]) : null);
const AD_URL = 'https://www.mygplink.com.au/visa?utm_source=google&utm_medium=cpc&utm_campaign=123&gclid=CLICK_1';

describe('the marketing pages load the consent script before any tag', () => {
  it('all 11 pages: one consent script in the head, then revoke before init and default before the tag', () => {
    expect(SITE_PAGES.length).toBe(11);
    for (const page of SITE_PAGES) {
      const html = read('pages/' + page);
      const head = html.slice(0, html.indexOf('</head>'));
      expect(html.split('/js/site-consent.js').length - 1, page).toBe(1);
      const at = (needle) => { const i = head.indexOf(needle); expect(i, page + ' is missing ' + needle).toBeGreaterThan(-1); return i; };

      const consent = at(CONSENT_TAG);
      const guard = at('mygplink\\.com\\.au$/.test(location.hostname)');
      expect(consent).toBeLessThan(at("searchParams.delete('lead')"));
      expect(at("searchParams.delete('lead')")).toBeLessThan(guard);

      // Meta: revoke is queued before init.
      expect(at("if (_held) fbq('consent', 'revoke');")).toBeGreaterThan(guard);
      expect(at("if (_held) fbq('consent', 'revoke');")).toBeLessThan(at("fbq('init', '2269935553370606');"));

      // Google: the default is in the dataLayer before gtag('js') and before gtm.js is requested.
      const dflt = at("gtag('consent', 'default', _cd);");
      expect(dflt).toBeGreaterThan(at('window.gtag = function(){dataLayer.push(arguments);};'));
      expect(dflt).toBeLessThan(at("gtag('js', new Date());"));
      expect(dflt).toBeLessThan(at('https://www.googletagmanager.com/gtm.js?id=GTM-WNH5QC74'));
      expect(at('_cd.wait_for_update = 500;')).toBeLessThan(dflt);
      // A missing consent script fails closed.
      expect(head).toContain('var _gc = window.GPLinkConsent, _held = !_gc || _gc.held(), _ask = !_gc || _gc.required || _held;');
    }
  });

  it('every page head carries the identical snippet', () => {
    for (const page of SITE_PAGES) expect(headSnippet(read('pages/' + page)), page).toBe(HEAD_SNIPPET);
  });

  it('every page footer has a Cookie settings link that still works without JavaScript', () => {
    const link = '<a href="/pages/privacy#cookies" data-cookie-settings data-no-veil>Cookie settings</a>';
    for (const page of SITE_PAGES) {
      const html = read('pages/' + page);
      expect(html.split(link).length - 1, page).toBe(1);
      expect(html.indexOf(link)).toBeGreaterThan(html.indexOf('<footer class="site-footer">'));
    }
  });

  it('is not loaded on signed-in app pages', () => {
    for (const page of ['index.html', 'app-shell.html', 'career.html', 'admin.html']) {
      expect(read('pages/' + page)).not.toContain('site-consent.js');
    }
  });

  it('the privacy policy explains the choice in a section the banner links to', () => {
    const privacy = read('pages/privacy.html');
    expect(privacy).toContain('<h2 id="cookies">');
    const section = privacy.slice(privacy.indexOf('<h2 id="cookies">'), privacy.indexOf('<h2>12.'));
    for (const word of ['Google Ads', 'Meta', '6 months', 'Cookie settings', 'gpl_consent', 'gpl_region', 'href="/#cookie-settings"']) {
      expect(section).toContain(word);
    }
    expect(section).not.toContain('—');
  });
});

describe('the banner itself', () => {
  it('uses plain copy with no em dash, and links to the privacy policy', () => {
    expect(CONSENT_SRC).toContain('We use cookies to measure which adverts bring doctors to us. ');
    expect(CONSENT_SRC).toContain('You can accept or decline; the site works the same either way. ');
    expect(CONSENT_SRC).toContain('<a href="/pages/privacy#cookies" target="_blank" rel="noopener">Privacy policy</a>');
    expect(CONSENT_SRC).not.toContain('—');
    expect(CONSENT_SRC).not.toContain('–');
  });

  it('gives Accept and Decline the same class, so neither is visually favoured', () => {
    expect(CONSENT_SRC).toContain('<button type="button" class="gpl-cc-btn" data-consent="accepted">Accept</button>');
    expect(CONSENT_SRC).toContain('<button type="button" class="gpl-cc-btn" data-consent="declined">Decline</button>');
    // One shared rule only: no per-button styling anywhere in the stylesheet.
    expect(CONSENT_SRC).not.toMatch(/\[data-consent[=\]]/);
    expect(CONSENT_SRC).not.toMatch(/gpl-cc-btn[.-][a-z]/);
  });

  it('is a labelled, non-modal dialog placed first in the page, not a full-page blocker', () => {
    const p = loadPage({ href: 'https://www.mygplink.com.au/start', region: 'GB' });
    const el = p.banner();
    expect(el.attrs).toMatchObject({ role: 'dialog', 'aria-modal': 'false', 'aria-label': 'Cookie choices', 'aria-describedby': 'gplConsentText', tabindex: '-1' });
    expect(el.focused).toBe(0); // shown on arrival without stealing focus
    expect(CONSENT_SRC).toContain('pointer-events:none');
    expect(CONSENT_SRC).not.toMatch(/\.gpl-cc\{[^}]*(inset:0|top:0|height:100)/);
    // The footer grows by the banner's height so the page end is never trapped under it.
    expect(p.rootClasses.has('gpl-cc-open')).toBe(true);
    expect(p.rootStyle['--gpl-cc-h']).toBe('120px');
  });
});

describe('who is asked', () => {
  for (const [label, region] of [['United Kingdom', 'GB'], ['Ireland', 'IE'], ['Germany', 'DE'], ['Switzerland', 'CH'], ['Norway', 'NO'], ['unknown (ZZ)', 'ZZ'], ['no region cookie', undefined], ['a junk value', 'G<']]) {
    it(`${label}: denied by default, Meta revoked before init, banner shown`, () => {
      const p = loadPage({ href: AD_URL, region });
      expect(p.api.required).toBe(true);
      expect(p.consentCalls()).toEqual([['default', Object.assign({}, DENIED, { wait_for_update: 500 })]]);
      expect(p.dataLayer()[0][0]).toBe('consent'); // ahead of gtag('js')
      expect(p.fbqCalls).toEqual([['consent', 'revoke'], ['init', '2269935553370606'], ['track', 'PageView']]);
      expect(p.bannerShown()).toBe(true);
      // Nothing on the device beyond the region cookie the server set.
      expect(p.store).toEqual({});
      expect(p.session).toEqual({});
      expect(p.cookieWrites).toEqual([]);
    });
  }

  for (const [label, region] of [['New Zealand', 'NZ'], ['Australia', 'AU'], ['United States', 'US']]) {
    it(`${label}: granted, no banner, tracking and storage exactly as before`, () => {
      const p = loadPage({ href: AD_URL, region });
      expect(p.api.required).toBe(false);
      expect(p.consentCalls()).toEqual([['default', GRANTED]]);
      expect(p.fbqCalls).toEqual([['init', '2269935553370606'], ['track', 'PageView']]);
      expect(p.banner()).toBe(null);
      expect(stored(p.store, 'gpl_ad_touch')).toMatchObject({ gclid: 'CLICK_1', landing_page: '/visa' });
      expect(stored(p.store, 'gpl_first_touch')).toMatchObject({ landing_page: '/visa' });
      expect(p.cookieWrites).toEqual([]);
    });
  }

  it('fails closed when the consent script does not load: denied, revoked, nothing stored', () => {
    const p = loadPage({ href: AD_URL, region: 'NZ', consentScript: false });
    expect(p.consentCalls()).toEqual([['default', Object.assign({}, DENIED, { wait_for_update: 500 })]]);
    expect(p.fbqCalls[0]).toEqual(['consent', 'revoke']);
    expect(p.store).toEqual({});
    // /start can still send this page's own click with the form.
    expect(p.attribution.get().attribution.gclid).toBe('CLICK_1');
  });

  it('?consent_test=1 forces the ask outside the consent countries for the tab session, and 0 turns it off', () => {
    const session = {};
    const on = loadPage({ href: 'https://www.mygplink.com.au/?consent_test=1', region: 'AU', session });
    expect(on.api.required).toBe(true);
    expect(on.bannerShown()).toBe(true);
    expect(on.consentCalls()[0][1].ad_storage).toBe('denied');
    const next = loadPage({ href: 'https://www.mygplink.com.au/start', region: 'AU', session });
    expect(next.bannerShown()).toBe(true);
    const off = loadPage({ href: 'https://www.mygplink.com.au/start?consent_test=0', region: 'AU', session });
    expect(off.api.required).toBe(false);
    expect(off.banner()).toBe(null);
  });

  it('the test switch can never relax a real UK visitor', () => {
    const p = loadPage({ href: 'https://www.mygplink.com.au/?consent_test=0', region: 'GB' });
    expect(p.api.required).toBe(true);
    expect(p.bannerShown()).toBe(true);
  });
});

describe('Accept', () => {
  it('updates Google to granted, grants Meta, saves the click and remembers the choice for 180 days', () => {
    const p = loadPage({ href: AD_URL, region: 'GB', referrer: 'https://www.google.co.uk/' });
    expect(p.store).toEqual({});
    p.click('accepted');

    expect(p.consentCalls()).toEqual([['default', Object.assign({}, DENIED, { wait_for_update: 500 })], ['update', GRANTED]]);
    expect(p.fbqCalls[p.fbqCalls.length - 1]).toEqual(['consent', 'grant']);
    expect(p.bannerShown()).toBe(false);
    expect(p.rootClasses.has('gpl-cc-open')).toBe(false);

    expect(p.jar.gpl_consent).toBe('accepted');
    expect(p.cookieWrites).toEqual(['gpl_consent=accepted; Path=/; Max-Age=15552000; SameSite=Lax; Secure']);
    expect(180 * 24 * 60 * 60).toBe(15552000);

    expect(stored(p.store, 'gpl_ad_touch')).toMatchObject({ gclid: 'CLICK_1', landing_page: '/visa', referrer: 'www.google.co.uk', utm: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: '123' } });
    expect(stored(p.store, 'gpl_first_touch')).toMatchObject({ landing_page: '/visa', referrer: 'www.google.co.uk' });
  });

  it('is remembered on the next page: no banner, granted before the tag loads, click carried to /start', () => {
    const first = loadPage({ href: AD_URL, region: 'GB' });
    first.click('accepted');
    const next = loadPage({ href: 'https://www.mygplink.com.au/start', region: 'GB', jar: first.jar, store: first.store });
    expect(next.banner()).toBe(null);
    expect(next.consentCalls()).toEqual([['default', Object.assign({}, DENIED, { wait_for_update: 500 })], ['update', GRANTED]]);
    expect(next.fbqCalls).toEqual([['init', '2269935553370606'], ['track', 'PageView']]);
    const got = next.attribution.get();
    expect(got.utm).toEqual({ utm_source: 'google', utm_medium: 'cpc', utm_campaign: '123' });
    expect(got.attribution).toMatchObject({ gclid: 'CLICK_1', landing_page: '/visa', first_landing_page: '/visa' });
    expect(next.cookieWrites).toEqual([]);
  });
});

describe('Decline', () => {
  it('stores nothing but the choice, leaves Google denied and Meta revoked', () => {
    const p = loadPage({ href: AD_URL, region: 'IE' });
    p.click('declined');
    expect(p.consentCalls()).toEqual([['default', Object.assign({}, DENIED, { wait_for_update: 500 })], ['update', DENIED]]);
    expect(p.fbqCalls.filter((c) => c[0] === 'consent')).toEqual([['consent', 'revoke'], ['consent', 'revoke']]);
    expect(p.store).toEqual({});
    expect(p.jar.gpl_consent).toBe('declined');
    expect(p.cookieWrites[0]).toBe('gpl_consent=declined; Path=/; Max-Age=15552000; SameSite=Lax; Secure');
    expect(p.bannerShown()).toBe(false);
  });

  it('still lets /start send the click that is on the current address with the form', () => {
    const p = loadPage({ href: 'https://www.mygplink.com.au/start?utm_source=google&gclid=NOW_1', region: 'GB' });
    p.click('declined');
    const got = p.attribution.get();
    expect(got.utm).toEqual({ utm_source: 'google' });
    expect(got.attribution).toMatchObject({ gclid: 'NOW_1', landing_page: '/start', first_landing_page: '/start' });
    expect(p.store).toEqual({});
  });

  it('is remembered, clears touches saved earlier, and never reads them back', () => {
    const store = {
      gpl_ad_touch: JSON.stringify({ gclid: 'OLD_1', utm: { utm_source: 'google' }, landing_page: '/', click_at: '2026-12-01T00:00:00.000Z', expires_at: '2999-01-01T00:00:00.000Z' }),
      gpl_first_touch: JSON.stringify({ landing_page: '/', referrer: '', seen_at: '2026-12-01T00:00:00.000Z' }),
    };
    const p = loadPage({ href: 'https://www.mygplink.com.au/start', region: 'GB', jar: { gpl_consent: 'declined' }, store });
    expect(p.banner()).toBe(null);
    expect(p.consentCalls()).toEqual([['default', Object.assign({}, DENIED, { wait_for_update: 500 })]]);
    expect(p.fbqCalls[0]).toEqual(['consent', 'revoke']);
    expect(store).toEqual({});
    expect(p.attribution.get().attribution.gclid).toBeUndefined();
  });

  it('after an earlier Accept wipes the saved click and expires the advertising cookies', () => {
    const first = loadPage({ href: AD_URL, region: 'GB' });
    first.click('accepted');
    expect(first.store.gpl_ad_touch).toBeTruthy();
    first.jar._fbp = 'fb.1.1.1';
    first.jar._gcl_au = '1.1.1.1';

    const later = loadPage({ href: 'https://www.mygplink.com.au/faq', region: 'GB', jar: first.jar, store: first.store });
    const { ev, link } = later.clickSettingsLink();
    expect(ev.prevented).toBe(true);
    expect(later.bannerShown()).toBe(true);
    expect(later.banner().focused).toBe(1);
    expect(later.nowLine.textContent).toBe('Your current choice: accepted.');

    later.click('declined');
    expect(later.store).toEqual({});
    expect(later.jar.gpl_consent).toBe('declined');
    expect(later.jar._fbp).toBeUndefined();
    expect(later.jar._gcl_au).toBeUndefined();
    expect(later.consentCalls().pop()).toEqual(['update', DENIED]);
    expect(later.fbqCalls.pop()).toEqual(['consent', 'revoke']);
    expect(link.focused).toBe(1); // focus goes back to the footer link
  });
});

describe('a pending visitor (asked, not answered yet)', () => {
  it('does not read or change touches already on the device', () => {
    const before = {
      gpl_ad_touch: JSON.stringify({ gclid: 'OLD_1', utm: {}, landing_page: '/', click_at: '2026-12-01T00:00:00.000Z', expires_at: '2999-01-01T00:00:00.000Z' }),
    };
    const store = Object.assign({}, before);
    const p = loadPage({ href: 'https://www.mygplink.com.au/start', region: 'GB', store });
    expect(store).toEqual(before);
    expect(p.attribution.get().attribution.gclid).toBeUndefined();
  });

  it('accepting on a page with no ad click keeps an earlier first touch', () => {
    const store = { gpl_first_touch: JSON.stringify({ landing_page: '/visa', referrer: 'www.bing.com', seen_at: '2026-12-01T00:00:00.000Z' }) };
    const p = loadPage({ href: 'https://www.mygplink.com.au/start', region: 'GB', store });
    p.click('accepted');
    expect(stored(store, 'gpl_first_touch').landing_page).toBe('/visa');
    expect(store.gpl_ad_touch).toBeUndefined();
  });
});

describe('Cookie settings outside the consent countries', () => {
  it('is never shown unasked, but the footer link opens it and a Decline is honoured', () => {
    const p = loadPage({ href: AD_URL, region: 'NZ' });
    expect(p.banner()).toBe(null);
    expect(p.store.gpl_ad_touch).toBeTruthy();
    p.clickSettingsLink();
    expect(p.bannerShown()).toBe(true);
    p.click('declined');
    expect(p.store).toEqual({});
    expect(p.consentCalls().pop()).toEqual(['update', DENIED]);

    const next = loadPage({ href: 'https://www.mygplink.com.au/', region: 'NZ', jar: p.jar, store: p.store });
    expect(next.banner()).toBe(null);
    expect(next.consentCalls()).toEqual([['default', Object.assign({}, DENIED, { wait_for_update: 500 })]]);
    expect(next.fbqCalls[0]).toEqual(['consent', 'revoke']);
    expect(next.store).toEqual({});
  });

  it('opens from the privacy policy link (/#cookie-settings)', () => {
    const p = loadPage({ href: 'https://www.mygplink.com.au/', region: 'AU', hash: '#cookie-settings' });
    expect(p.bannerShown()).toBe(true);
  });
});

// ── server ────────────────────────────────────────────────────────────────
describe('the server tells the browser the visitor country by cookie, never in the page', () => {
  const RUN_ID = crypto.randomBytes(4).toString('hex');
  let server;
  let port;

  const get = (urlPath, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
  const regionCookie = (res) => [].concat(res.headers['set-cookie'] || []).filter((c) => c.startsWith('gpl_region='));

  beforeAll(async () => {
    process.env.AGENT_SKIP_DOTENV = 'true';
    process.env.NODE_ENV = 'test';
    process.env.AUTH_DISABLED = 'false';
    process.env.AUTH_SECRET = 'test-site-consent-' + RUN_ID;
    process.env.REQUIRE_SUPABASE_DB = 'false';
    process.env.SUPABASE_URL = '';
    process.env.SUPABASE_PUBLISHABLE_KEY = '';
    process.env.SUPABASE_SERVICE_ROLE_KEY = '';
    process.env.ENFORCE_SAME_ORIGIN = 'false';
    process.env.DB_FILE_PATH = `/tmp/gplink-site-consent-${RUN_ID}.json`;
    const mod = await import('../server.js');
    server = mod.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { fs.unlinkSync(`/tmp/gplink-site-consent-${RUN_ID}.json`); } catch { /* ignore */ }
  });

  it('sets gpl_region from x-vercel-ip-country on marketing pages, readable by the page script', async () => {
    for (const [route, country] of [['/start', 'GB'], ['/', 'IE'], ['/visa', 'NZ'], ['/jobs/view', 'AU']]) {
      const res = await get(route, { 'x-vercel-ip-country': country });
      expect(res.status, route).toBe(200);
      expect(regionCookie(res), route).toEqual([`gpl_region=${country}; Path=/; Max-Age=86400; SameSite=Lax`]);
      expect(regionCookie(res)[0]).not.toMatch(/HttpOnly/i);
    }
  });

  it('sends ZZ (must ask) when the country is missing or malformed', async () => {
    expect(regionCookie(await get('/start'))[0]).toContain('gpl_region=ZZ;');
    for (const bad of ['', 'GBR', 'g', '1a', 'G;B']) {
      expect(regionCookie(await get('/start', { 'x-vercel-ip-country': bad }))[0], JSON.stringify(bad)).toContain('gpl_region=ZZ;');
    }
    expect(regionCookie(await get('/start', { 'x-vercel-ip-country': 'gb' }))[0]).toContain('gpl_region=GB;');
  });

  it('serves the same bytes to every country, uncached by shared caches', async () => {
    const uk = await get('/start', { 'x-vercel-ip-country': 'GB' });
    const nz = await get('/start', { 'x-vercel-ip-country': 'NZ' });
    expect(uk.body).toBe(nz.body);
    expect(uk.body.length).toBeGreaterThan(1000);
    expect(uk.headers.etag).toBe(nz.headers.etag);
    expect(uk.headers['cache-control']).toBe('private, no-cache');
  });

  it('still sets the cookie on a 304 revalidation', async () => {
    const first = await get('/start', { 'x-vercel-ip-country': 'NZ' });
    const again = await get('/start', { 'x-vercel-ip-country': 'GB', 'if-none-match': first.headers.etag });
    expect(again.status).toBe(304);
    expect(regionCookie(again)[0]).toContain('gpl_region=GB;');
  });

  it('does not set it on API or asset responses', async () => {
    expect(regionCookie(await get('/api/health', { 'x-vercel-ip-country': 'GB' }))).toEqual([]);
    expect(regionCookie(await get('/js/site-consent.js?v=20261214a', { 'x-vercel-ip-country': 'GB' }))).toEqual([]);
  });

  it('serves the consent script as a long-cached, versioned asset', async () => {
    const res = await get('/js/site-consent.js?v=20261214a');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(res.body).toContain('window.GPLinkConsent');
  });
});
