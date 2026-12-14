/* ==========================================================================
   GP Link marketing site - cookie consent
   Loaded in the <head> of every marketing page, BEFORE the Meta pixel and the
   Google tag, so their consent state is known before either one starts.

   Who is asked: visitors in the UK, the EEA and Switzerland (and anyone whose
   country is unknown). Everyone else sees no banner and tracking runs as before.

   Two first-party cookies, both strictly necessary for this to work:
     gpl_region  - set by the server on every marketing page from Vercel's
                   x-vercel-ip-country header ("GB", "NZ", "ZZ" = unknown).
                   The pages themselves are identical for everyone.
     gpl_consent - "accepted" or "declined", written here when the visitor
                   chooses. Remembered for 180 days (about 6 months).

   What this file does with the choice:
     - tells Google (Consent Mode v2 "update") and Meta (consent grant/revoke);
       the "default" is set by the inline snippet in each page head, which reads
       window.GPLinkConsent.
     - tells js/site-attribution.js through onChange(), so the ad click is only
       saved on the device after Accept and is wiped on Decline.
     - shows the banner, and reopens it from any [data-cookie-settings] link.

   Testing from outside the UK: add ?consent_test=1 to any marketing page. That
   forces the "must ask" path for the rest of the browser tab's session
   (?consent_test=0 turns it off). It can only make the site stricter.
   ========================================================================== */
(function () {
  "use strict";

  var CHOICE_COOKIE = "gpl_consent";
  var REGION_COOKIE = "gpl_region";
  var CHOICE_MAX_AGE_S = 180 * 24 * 60 * 60;
  var TEST_KEY = "gpl_consent_test";
  var BANNER_ID = "gplConsent";

  // EU 27 + Iceland, Liechtenstein, Norway (EEA) + United Kingdom + Switzerland,
  // plus the territories that report their own country code but sit under the
  // same or matching rules (Gibraltar, Channel Islands, Isle of Man, Aland and
  // the French overseas departments).
  var CONSENT_COUNTRIES = (
    "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE " +
    "IS LI NO GB CH " +
    "GI JE GG IM AX GF GP MQ RE YT MF"
  ).split(" ");

  // Advertising cookies the two tags may already have set before a Decline.
  var AD_COOKIES = ["_fbp", "_fbc", "_gcl_au", "_gcl_aw", "_gcl_gb", "_gcl_gs", "_gcl_ag", "_gcl_dc"];

  function readCookie(name) {
    try {
      var parts = String(document.cookie || "").split(";");
      for (var i = 0; i < parts.length; i++) {
        var pair = parts[i].replace(/^\s+/, "");
        if (pair.indexOf(name + "=") === 0) return decodeURIComponent(pair.slice(name.length + 1));
      }
    } catch (err) { /* cookies blocked */ }
    return "";
  }

  function writeCookie(name, value, maxAgeS) {
    try {
      var secure = window.location && window.location.protocol === "https:" ? "; Secure" : "";
      document.cookie = name + "=" + encodeURIComponent(value) + "; Path=/; Max-Age=" + maxAgeS + "; SameSite=Lax" + secure;
    } catch (err) { /* cookies blocked: the choice lasts for this page only */ }
  }

  function expireAdCookies() {
    try {
      var host = String(window.location.hostname || "");
      var apex = host.split(".").slice(-3).join(".");
      for (var i = 0; i < AD_COOKIES.length; i++) {
        var base = AD_COOKIES[i] + "=; Path=/; Max-Age=0";
        document.cookie = base;
        if (host) document.cookie = base + "; Domain=" + host;
        if (apex && apex !== host) document.cookie = base + "; Domain=." + apex;
      }
    } catch (err) { /* ignore */ }
  }

  // ?consent_test=1 forces the must-ask path for this tab; it can never relax it.
  function testForced() {
    try {
      var m = /[?&]consent_test=([01])(?:&|$)/.exec(String(window.location.search || ""));
      if (m && m[1] === "1") window.sessionStorage.setItem(TEST_KEY, "1");
      if (m && m[1] === "0") window.sessionStorage.removeItem(TEST_KEY);
      return window.sessionStorage.getItem(TEST_KEY) === "1";
    } catch (err) {
      return false;
    }
  }

  var rawRegion = readCookie(REGION_COOKIE).toUpperCase();
  var region = /^[A-Z]{2}$/.test(rawRegion) && rawRegion !== "ZZ" && rawRegion !== "XX" ? rawRegion : "";
  // Unknown country = ask. Only a known country outside the list skips the banner.
  var required = !region || CONSENT_COUNTRIES.indexOf(region) !== -1 || testForced();

  var storedChoice = readCookie(CHOICE_COOKIE);
  var choice = storedChoice === "accepted" || storedChoice === "declined" ? storedChoice : "";
  var listeners = [];

  // True while ad tracking and device storage must stay off for this visitor.
  function held() {
    return choice === "declined" || (required && choice !== "accepted");
  }

  function googleState(value) {
    return { ad_storage: value, ad_user_data: value, ad_personalization: value, analytics_storage: value };
  }

  function tellTags() {
    var granted = !held();
    try {
      if (typeof window.gtag === "function") window.gtag("consent", "update", googleState(granted ? "granted" : "denied"));
    } catch (err) { /* never break the page */ }
    try {
      if (typeof window.fbq === "function") window.fbq("consent", granted ? "grant" : "revoke");
    } catch (err) { /* never break the page */ }
  }

  function setChoice(next) {
    if (next !== "accepted" && next !== "declined") return;
    choice = next;
    writeCookie(CHOICE_COOKIE, next, CHOICE_MAX_AGE_S);
    tellTags();
    if (next === "declined") expireAdCookies();
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](next); } catch (err) { /* one bad listener must not stop the rest */ }
    }
    close();
  }

  // ---------- banner ----------
  var banner = null;
  var returnFocusTo = null;

  var CSS =
    ".gpl-cc{position:fixed;z-index:150;left:0;right:0;bottom:0;display:flex;justify-content:center;" +
      "padding:0 14px calc(14px + env(safe-area-inset-bottom,0px));pointer-events:none;" +
      "font-family:var(--sys,'Figtree',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif);}" +
    ".gpl-cc[hidden]{display:none !important;}" +
    ".gpl-cc-in{pointer-events:auto;width:100%;max-width:760px;display:flex;align-items:center;gap:18px;" +
      "background:var(--card,#fff);color:var(--ink-2,#14324c);border:1px solid var(--line,#dce6ee);" +
      "border-radius:var(--r,18px);padding:16px 18px;box-shadow:0 24px 60px -24px rgba(13,58,79,.55);" +
      "animation:gplCcIn .35s cubic-bezier(.2,.7,.2,1) both;}" +
    ".gpl-cc-txt{flex:1;min-width:0;font-size:14px;line-height:1.5;}" +
    ".gpl-cc-txt p{margin:0;}" +
    ".gpl-cc-txt a{color:var(--teal,#116dff);font-weight:600;text-decoration:underline;}" +
    ".gpl-cc-now{margin-top:4px !important;font-size:12.5px;color:var(--mut,#456a85);}" +
    ".gpl-cc-btns{display:flex;gap:10px;flex:none;}" +
    /* Accept and Decline share ONE rule on purpose: equal size, colour and weight. */
    ".gpl-cc-btn{min-width:108px;min-height:44px;padding:11px 20px;border-radius:12px;border:0;cursor:pointer;" +
      "font-family:inherit;font-size:15px;font-weight:660;text-align:center;" +
      "background:var(--teal,#116dff);color:#fff;transition:background .2s;}" +
    ".gpl-cc-btn:hover{background:#0d5ee0;}" +
    ".gpl-cc-btn:focus-visible,.gpl-cc-txt a:focus-visible{outline:3px solid var(--sky,#4eb7f5);outline-offset:2px;}" +
    ".gpl-cc:focus{outline:none;}" +
    "html.gpl-cc-open .site-footer{padding-bottom:var(--gpl-cc-h,0px);}" +
    "@keyframes gplCcIn{from{opacity:0;transform:translateY(14px);}to{opacity:1;transform:none;}}" +
    "@media(max-width:640px){.gpl-cc{padding:0 10px calc(10px + env(safe-area-inset-bottom,0px));}" +
      ".gpl-cc-in{flex-direction:column;align-items:stretch;gap:12px;padding:14px;}" +
      ".gpl-cc-txt{font-size:13.5px;}.gpl-cc-btns{gap:8px;}.gpl-cc-btn{flex:1 1 0;min-width:0;}}" +
    "@media(prefers-reduced-motion:reduce){.gpl-cc-in{animation:none;}.gpl-cc-btn{transition:none;}}";

  function currentChoiceLine() {
    if (choice === "accepted") return "Your current choice: accepted.";
    if (choice === "declined") return "Your current choice: declined.";
    return "";
  }

  function build() {
    var style = document.createElement("style");
    style.setAttribute("data-gpl-consent", "");
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);

    var el = document.createElement("div");
    el.id = BANNER_ID;
    el.className = "gpl-cc";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "false");
    el.setAttribute("aria-label", "Cookie choices");
    el.setAttribute("aria-describedby", "gplConsentText");
    el.setAttribute("tabindex", "-1");
    el.hidden = true;
    el.innerHTML =
      '<div class="gpl-cc-in">' +
        '<div class="gpl-cc-txt">' +
          '<p id="gplConsentText">We use cookies to measure which adverts bring doctors to us. ' +
          'You can accept or decline; the site works the same either way. ' +
          '<a href="/pages/privacy#cookies" target="_blank" rel="noopener">Privacy policy</a></p>' +
          '<p class="gpl-cc-now" id="gplConsentNow" aria-live="polite"></p>' +
        '</div>' +
        '<div class="gpl-cc-btns">' +
          '<button type="button" class="gpl-cc-btn" data-consent="accepted">Accept</button>' +
          '<button type="button" class="gpl-cc-btn" data-consent="declined">Decline</button>' +
        '</div>' +
      '</div>';
    el.addEventListener("click", function (e) {
      var t = e && e.target;
      var value = t && t.getAttribute ? t.getAttribute("data-consent") : null;
      if (value) setChoice(value);
    });
    el.addEventListener("keydown", function (e) {
      // Escape only closes it once a choice exists; the first ask needs an answer.
      if (e && e.key === "Escape" && choice) close();
    });
    // First in the body, so a keyboard user reaches it before the rest of the page.
    document.body.insertBefore(el, document.body.firstChild);
    return el;
  }

  function open(fromLink) {
    if (!document.body) return;
    if (!banner) banner = build();
    try {
      var now = document.getElementById("gplConsentNow");
      if (now) { now.textContent = currentChoiceLine(); now.hidden = !choice; }
    } catch (err) { /* cosmetic only */ }
    banner.hidden = false;
    try {
      var root = document.documentElement;
      root.classList.add("gpl-cc-open");
      // Lets the footer grow by the banner's height, so nothing at the very
      // bottom of the page is stuck underneath it.
      root.style.setProperty("--gpl-cc-h", (banner.offsetHeight || 0) + "px");
    } catch (err) { /* cosmetic only */ }
    if (fromLink) {
      try { banner.focus(); } catch (err) { /* ignore */ }
    }
  }

  function close() {
    if (!banner) return;
    banner.hidden = true;
    try {
      document.documentElement.classList.remove("gpl-cc-open");
      document.documentElement.style.removeProperty("--gpl-cc-h");
    } catch (err) { /* cosmetic only */ }
    if (returnFocusTo && returnFocusTo.focus) {
      try { returnFocusTo.focus(); } catch (err) { /* ignore */ }
    }
    returnFocusTo = null;
  }

  function ready() {
    var wantsSettings = false;
    try { wantsSettings = window.location.hash === "#cookie-settings"; } catch (err) { /* ignore */ }
    // Asked automatically only where the law needs it and no answer is on file.
    if (wantsSettings || (required && !choice)) open(wantsSettings);
  }

  try {
    // "Cookie settings" links (site footer) reopen the banner anywhere.
    document.addEventListener("click", function (e) {
      var t = e && e.target;
      var link = t && t.closest ? t.closest("[data-cookie-settings]") : null;
      if (!link) return;
      e.preventDefault();
      returnFocusTo = link;
      open(true);
    });
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready);
    else ready();
  } catch (err) { /* never break the page */ }

  window.GPLinkConsent = {
    region: region,
    required: required,
    choice: function () { return choice; },
    held: held,
    googleState: googleState,
    onChange: function (fn) { if (typeof fn === "function") listeners.push(fn); },
    accept: function () { setChoice("accepted"); },
    decline: function () { setChoice("declined"); },
    open: function () { open(true); }
  };
})();
