/* ==========================================================================
   GP Link marketing site - first-party ad-click capture
   Remembers which ad click brought a visitor here, so the enquiry they send
   later from /start can be tied back to the campaign and keyword, even when
   they landed on another page first.

   Stores two small records in localStorage and nothing else:
     gpl_ad_touch    - the LAST visit that arrived with ad parameters
                       (gclid / gbraid / wbraid / utm_*). Expires after 90 days.
     gpl_first_touch - the first page this browser ever landed on.

   Privacy rules (pinned by tests/site-attribution.test.js):
     - only the page PATH is kept, never the query string. /start?lead=<token>
       is a live magic-link credential and `fbl` is Meta's lead id; neither is
       ever read or stored here.
     - only the referrer HOST is kept, and only when it is another site.
     - nothing is sent anywhere. /start reads the record back through
       window.GPLinkAttribution.get() and posts it with the enquiry form.
     - consent (js/site-consent.js, loaded in the page head): a visitor who must
       be asked and has not accepted gets NOTHING read from or written to the
       device. This page's ad click is held in memory only, so /start can still
       send it with a form the visitor submits, and it is saved the moment they
       accept. A decline also wipes anything saved earlier. Visitors outside
       the consent countries, and visitors who accepted, behave as before.
   Every storage call is wrapped: private mode or blocked storage must never
   break the page.
   ========================================================================== */
(function () {
  "use strict";

  var AD_KEY = "gpl_ad_touch";
  var FIRST_KEY = "gpl_first_touch";
  var MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
  var CLICK_IDS = ["gclid", "gbraid", "wbraid"];
  var CLICK_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
  var UTM_KEY_RE = /^utm_[a-z_]{1,30}$/;

  function readJson(key) {
    try {
      var raw = window.localStorage.getItem(key);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (err) {
      return null;
    }
  }

  function writeJson(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (err) { /* storage blocked or full: carry on without it */ }
  }

  function removeKey(key) {
    try { window.localStorage.removeItem(key); } catch (err) { /* ignore */ }
  }

  // Path only. location.pathname never contains the query string or the hash.
  function landingPath() {
    var path = "/";
    try { path = String(window.location.pathname || "/"); } catch (err) { path = "/"; }
    if (path.charAt(0) !== "/") path = "/" + path;
    return path.slice(0, 200);
  }

  // Host of the site that sent the visitor, or "" when it is one of our own.
  function referrerHost() {
    try {
      if (!document.referrer) return "";
      var host = String(new URL(document.referrer).hostname || "").toLowerCase();
      if (!host || host === String(window.location.hostname).toLowerCase()) return "";
      if (/(^|\.)mygplink\.com\.au$/.test(host)) return "";
      return host.slice(0, 120);
    } catch (err) {
      return "";
    }
  }

  // Reads ONLY the click ids and utm_* keys out of the address. Every other
  // parameter (lead, fbl, anything else) is ignored and never stored.
  function readAdParams() {
    var found = { ids: {}, utm: {}, any: false };
    var params;
    try { params = new URLSearchParams(window.location.search); } catch (err) { return found; }
    for (var i = 0; i < CLICK_IDS.length; i++) {
      var value = params.get(CLICK_IDS[i]);
      if (value && CLICK_ID_RE.test(value)) { found.ids[CLICK_IDS[i]] = value; found.any = true; }
    }
    var count = 0;
    params.forEach(function (v, k) {
      if (count >= 8 || !UTM_KEY_RE.test(k) || v === "") return;
      found.utm[k] = String(v).slice(0, 200);
      found.any = true;
      count++;
    });
    return found;
  }

  // This page view, held in memory. Written to the device only when allowed.
  var memFirst = null;
  var memAd = null;

  // May this visitor's device be read from and written to? No consent script
  // (it failed to load) counts as "not yet", the same as an unanswered banner.
  function consent() {
    try { return window.GPLinkConsent || null; } catch (err) { return null; }
  }
  function mayStore() {
    var c = consent();
    try { return !!c && !c.held(); } catch (err) { return false; }
  }
  function declined() {
    var c = consent();
    try { return !!c && c.choice() === "declined"; } catch (err) { return false; }
  }

  function persist() {
    if (memFirst && !readJson(FIRST_KEY)) writeJson(FIRST_KEY, memFirst);
    if (memAd) writeJson(AD_KEY, memAd);
  }

  function forget() {
    removeKey(AD_KEY);
    removeKey(FIRST_KEY);
  }

  function capture() {
    var now = new Date();
    var path = landingPath();
    var ref = referrerHost();

    memFirst = { landing_page: path, referrer: ref, seen_at: now.toISOString() };

    var ad = readAdParams();
    if (ad.any) {
      memAd = {
        gclid: ad.ids.gclid || "",
        gbraid: ad.ids.gbraid || "",
        wbraid: ad.ids.wbraid || "",
        utm: ad.utm,
        landing_page: path,
        referrer: ref,
        click_at: now.toISOString(),
        expires_at: new Date(now.getTime() + MAX_AGE_MS).toISOString()
      };
    }

    if (mayStore()) persist();
    else if (declined()) forget();
  }

  // The stored ad touch, or null when there is none or it has expired.
  function liveAdTouch() {
    var touch = readJson(AD_KEY);
    if (!touch) return null;
    var expires = Date.parse(touch.expires_at);
    if (!expires || expires < Date.now()) { removeKey(AD_KEY); return null; }
    return touch;
  }

  // What /start posts with the enquiry: { utm: {...}, attribution: {...} }.
  // Empty values are left out, so a visitor with no ad click sends only the
  // first-touch fields (or nothing at all when storage is blocked).
  function get() {
    var out = { utm: {}, attribution: {} };
    try {
      // Without consent nothing is read back from the device: only what this
      // page's own address carried is sent.
      var store = mayStore();
      var touch = store ? liveAdTouch() : memAd;
      var first = store ? readJson(FIRST_KEY) : memFirst;
      var a = out.attribution;
      if (touch) {
        if (touch.utm && typeof touch.utm === "object") {
          Object.keys(touch.utm).forEach(function (k) {
            if (UTM_KEY_RE.test(k)) out.utm[k] = String(touch.utm[k]).slice(0, 200);
          });
        }
        for (var i = 0; i < CLICK_IDS.length; i++) {
          if (touch[CLICK_IDS[i]]) a[CLICK_IDS[i]] = String(touch[CLICK_IDS[i]]);
        }
        if (touch.landing_page) a.landing_page = String(touch.landing_page);
        if (touch.referrer) a.referrer = String(touch.referrer);
        if (touch.click_at) a.click_at = String(touch.click_at);
      }
      if (first) {
        if (first.landing_page) a.first_landing_page = String(first.landing_page);
        if (first.referrer) a.first_referrer = String(first.referrer);
        if (first.seen_at) a.first_seen_at = String(first.seen_at);
      }
    } catch (err) { /* fall through with whatever was collected */ }
    return out;
  }

  try { capture(); } catch (err) { /* never break the page */ }

  // The visitor answers the banner on this page: save on Accept, wipe on Decline.
  try {
    var c = consent();
    if (c && typeof c.onChange === "function") {
      c.onChange(function (choice) {
        if (choice === "accepted") persist();
        else if (choice === "declined") forget();
      });
    }
  } catch (err) { /* never break the page */ }

  window.GPLinkAttribution = { get: get };
})();
