/* ============================================================================
 * ceo-owner-whatsapp.js — "Connect my WhatsApp" on the CEO dashboard (owner
 * 12 Dec 2026). Connects the owner's OWN WhatsApp (the WhatsApp Business app on
 * his phone) to Meta's WhatsApp Cloud API, direct with Meta, so the task
 * assistant can send from his number. The business number stays on DoubleTick.
 *
 * Opened by any element with data-ow-open (the "My WhatsApp" button above the
 * doctors list, and the assistant panel when a step needs his WhatsApp), or by
 * window.CeoOwnerWhatsapp.open().
 *
 *   1. GET /api/ceo/owner-whatsapp: is it set up, is it connected.
 *   2. Set up and not connected: loads Facebook's JS SDK (only then) and runs
 *      Meta's Embedded Signup for WhatsApp Business app users ("coexistence"):
 *      FB.login with the Login for Business configuration, response_type
 *      'code'. The popup answers with a 5-minute code (FB.login's callback) and
 *      a WA_EMBEDDED_SIGNUP message from a facebook.com window naming the
 *      WhatsApp Business Account (data.waba_id; phone_number_id may be absent).
 *   3. POST /api/ceo/owner-whatsapp/connect { code, waba_id, phone_number_id? }:
 *      the server does the rest (lib/owner-whatsapp-cloud.js) and answers step
 *      by step, which is shown as it is.
 *
 * Its own root on <body> (#owRoot), above the assistant panel. Every class is
 * ow-*. No browser dialogs: disconnecting asks inside the panel.
 * ========================================================================== */
(function () {
  'use strict';
  var ATS = window.ATS;
  if (!ATS) return;
  var esc = ATS.esc;
  var ROOT_ID = 'owRoot';
  var SDK_URL = 'https://connect.facebook.net/en_US/sdk.js';
  var SDK_TIMEOUT_MS = 15000;
  var WABA_WAIT_MS = 8000;      // after the code, how long to wait for the popup's message
  var STEP_WORDS = {
    PHONE_NUMBER_SETUP: 'phone number', PHONE_NUMBER_VERIFICATION: 'phone number check', BUSINESS_ACCOUNT_SELECTION: 'business account',
    WABA_SELECTION: 'WhatsApp account', PERMISSIONS: 'permissions', LOGIN: 'Facebook sign-in'
  };
  var state = { open: false, phase: 'idle', status: null, error: '', result: null, sdk: 'none', confirmOff: false, seq: 0 };
  var session = null;           // one Connect attempt: { code, waba, phone, event, cancel, error, done }

  function root() {
    var el = document.getElementById(ROOT_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = ROOT_ID;
      document.body.appendChild(el);
      el.addEventListener('click', onClick);
    }
    return el;
  }
  function btn(label, act, cls, attrs) { return '<button type="button" class="ow-btn ' + (cls || '') + '" data-ow-act="' + act + '"' + (attrs ? ' ' + attrs : '') + '>' + label + '</button>'; }
  function when(iso) {
    var t = Date.parse(iso || '');
    if (!isFinite(t)) return '';
    try { return new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (e) { return new Date(t).toISOString().slice(0, 16).replace('T', ' '); }
  }
  function lastDigits(masked) { var d = String(masked || '').replace(/\D/g, ''); return d.slice(-3); }
  function templateWords(st) {
    var s = String(st || '').toUpperCase();
    if (s === 'APPROVED') return 'Call reminder message: approved by Meta, so reminders can go from your number.';
    if (s === 'PENDING' || s === 'IN_APPEAL' || s === 'EXISTS') return 'Call reminder message: waiting for Meta\'s approval. Until then a reminder from your number is refused and the assistant says so.';
    if (s === 'REJECTED') return 'Call reminder message: Meta rejected it, so reminders cannot go from your number.';
    if (s === 'PAUSED' || s === 'DISABLED') return 'Call reminder message: Meta has ' + s.toLowerCase() + ' it.';
    if (s) return 'Call reminder message: ' + s.toLowerCase().replace(/_/g, ' ') + '.';
    return 'Call reminder message: not created on your account yet. Connect again to create it.';
  }

  /* ---------- what is shown ---------- */
  function resultHtml(r) {
    if (!r) return '';
    var rows = (r.steps || []).map(function (x) {
      return '<li class="ow-res ' + (x.ok ? 'ow-ok' : 'ow-bad') + '"><span class="ow-mark" aria-hidden="true">' + (x.ok ? '✓' : '✕') + '</span><div>' + esc(x.message || '') + '</div></li>';
    }).join('');
    return '<div class="ow-summary ' + (r.ok ? 'ow-ok' : 'ow-bad') + '">' + esc(r.message || (r.ok ? 'Done.' : 'It did not work.')) + '</div>' +
      (rows ? '<ul class="ow-results">' + rows + '</ul>' : '') +
      (r.ok && r.kind === 'connect' ? '<div class="ow-note ow-warn">WhatsApp signs out WhatsApp Web and WhatsApp Desktop on your computer when you connect. Sign them back in: on your phone open WhatsApp Business, then Settings, Linked devices.</div>' : '') +
      (r.note ? '<div class="ow-note">' + esc(r.note) + '</div>' : '');
  }
  function aboutHtml() {
    return '<ul class="ow-points">' +
      '<li>Meta opens a window. Sign in with Facebook, pick GP Link\'s business, and choose to connect your existing WhatsApp Business app. Your phone shows a code or QR to confirm.</li>' +
      '<li>You keep using WhatsApp Business on your phone exactly as now.</li>' +
      '<li>If WhatsApp asks whether to share your chat history, choose not to share. GP Link does not need it and never reads your chats: it only notes when someone last wrote, so it knows when a free message is allowed.</li>' +
      '<li>WhatsApp signs out WhatsApp Web and Desktop on your computer; sign them back in afterwards.</li></ul>';
  }
  function sdkHtml() {
    if (state.sdk === 'loading') return '<div class="ow-wait"><span class="ow-spin" aria-hidden="true"></span>Loading Facebook\'s sign-in…</div>';
    if (state.sdk === 'failed') return '<div class="ow-summary ow-bad">Facebook\'s sign-in did not load. An ad blocker or privacy extension may be blocking facebook.com on this page; allow it here and try again.</div>';
    return '';
  }
  function bodyHtml() {
    var s = state.status;
    if (state.phase === 'loading') return '<div class="ow-wait"><span class="ow-spin" aria-hidden="true"></span>Checking your WhatsApp connection…</div>';
    if (state.phase === 'popup') return '<div class="ow-wait"><span class="ow-spin" aria-hidden="true"></span>Finish the steps in Meta\'s window…</div><div class="ow-note">If you closed it, press Cancel.</div>';
    if (state.phase === 'saving') return '<div class="ow-wait"><span class="ow-spin" aria-hidden="true"></span>Connecting your number…</div>';
    if (state.phase === 'error') return '<div class="ow-summary ow-bad">' + esc(state.error || 'Something went wrong.') + '</div>';
    if (!s) return '';
    var out = resultHtml(state.result);
    if (!s.enabled) {
      return out + '<div class="ow-summary">Connecting your own WhatsApp is not set up on the server yet.</div>' +
        '<div class="ow-note">It needs the Meta app settings META_WA_APP_ID, META_WA_CONFIG_ID and META_WA_APP_SECRET. Until then the assistant opens WhatsApp with the message typed in and you press send.</div>';
    }
    var c = s.connected;
    if (c && !c.needs_reconnect) {
      return out + '<div class="ow-summary ow-ok">Connected: your WhatsApp ending ' + esc(lastDigits(c.number)) + (c.verified_name ? ' (' + esc(c.verified_name) + ')' : '') + ' sends from the dashboard.</div>' +
        '<div class="ow-note">' + (c.connected_at ? 'Connected ' + esc(when(c.connected_at)) + '. ' : '') + esc(templateWords(c.template_status)) + '</div>' +
        (state.confirmOff ? '<div class="ow-ask">Disconnect? Nothing will be sent from your own WhatsApp until you connect it again. Your number stays on Meta\'s platform until you also disconnect it in the WhatsApp Business app\'s settings.<div class="ow-row">' +
          btn('Yes, disconnect', 'disconnect', 'ow-danger') + btn('Keep it', 'keep', 'ow-ghost') + '</div></div>' : '') +
        sdkHtml();
    }
    return out + (c && c.needs_reconnect ? '<div class="ow-summary ow-bad">Your WhatsApp was connected, but the saved connection can no longer be used. Connect it again.</div>' : '') +
      '<div class="ow-lead">Connect your own WhatsApp so the assistant can send from your number when you approve: free messages to people who wrote to you in the last 24 hours, and the approved call reminder otherwise.</div>' +
      aboutHtml() + sdkHtml();
  }
  function footHtml() {
    var s = state.status;
    if (state.phase === 'popup') return btn('Cancel', 'cancel', 'ow-ghost');
    if (state.phase !== 'ready' || !s) return state.phase === 'error' ? btn('Try again', 'reload', '') + btn('Close', 'close', 'ow-ghost') : '';
    var ready = state.sdk === 'ready';
    var connect = s.enabled && !(s.connected && !s.connected.needs_reconnect)
      ? btn('Connect my WhatsApp', 'connect', 'ow-primary', ready ? '' : 'disabled')
      : s.enabled && !state.confirmOff ? btn('Connect again', 'connect', '', ready ? '' : 'disabled') + btn('Disconnect', 'confirm-off', 'ow-ghost') : '';
    return connect + btn('Close', 'close', 'ow-ghost');
  }
  function render() {
    var el = root();
    if (!state.open) { el.innerHTML = ''; return; }
    el.innerHTML = '<div class="ow-shade" data-ow-act="close"></div><section class="ow-panel" role="dialog" aria-modal="true" aria-label="My WhatsApp">' +
      '<header class="ow-head"><div class="ow-title">My WhatsApp</div><button type="button" class="ow-x" data-ow-act="close" aria-label="Close">×</button></header>' +
      '<div class="ow-body">' + bodyHtml() + '</div><footer class="ow-foot">' + footHtml() + '</footer></section>';
  }

  /* ---------- the Facebook SDK, loaded only when it can be used ---------- */
  function loadSdk(appId, version) {
    if (window.FB && window.FB.login) {
      try { window.FB.init({ appId: appId, autoLogAppEvents: true, xfbml: false, version: version }); } catch (e) { /* already set up */ }
      state.sdk = 'ready'; render(); return;
    }
    if (state.sdk === 'loading') return;
    state.sdk = 'loading';
    var settled = false;
    var finish = function (ok) { if (settled) return; settled = true; state.sdk = ok ? 'ready' : 'failed'; render(); };
    window.fbAsyncInit = function () {
      try { window.FB.init({ appId: appId, autoLogAppEvents: true, xfbml: false, version: version }); finish(true); } catch (e) { finish(false); }
    };
    var s = document.createElement('script');
    s.src = SDK_URL; s.async = true; s.defer = true; s.crossOrigin = 'anonymous';
    s.onerror = function () { finish(false); };
    document.head.appendChild(s);
    setTimeout(function () { finish(!!(window.FB && window.FB.login)); }, SDK_TIMEOUT_MS);
  }

  /* ---------- asking the server ---------- */
  function loadStatus(keepResult) {
    var mine = ++state.seq;
    state.phase = 'loading'; state.error = ''; if (!keepResult) state.result = null;
    render();
    ATS.api('/api/ceo/owner-whatsapp').then(function (d) {
      if (mine !== state.seq || !state.open) return;
      if (!d || d.ok === false || typeof d.enabled !== 'boolean') { state.phase = 'error'; state.error = (d && d.message) || 'Could not check your WhatsApp connection.'; render(); return; }
      state.status = d; state.phase = 'ready';
      if (d.enabled && d.appId && d.configId) loadSdk(d.appId, d.graphVersion);
      render();
    });
  }

  /* ---------- Meta's popup ---------- */
  // Only a facebook.com window may speak for Meta.
  function fromFacebook(origin) {
    try { var h = new URL(origin).hostname; return new URL(origin).protocol === 'https:' && (h === 'facebook.com' || /\.facebook\.com$/.test(h)); } catch (e) { return false; }
  }
  window.addEventListener('message', function (event) {
    if (!session || !fromFacebook(event.origin)) return;
    var data = event.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { return; } }
    if (!data || data.type !== 'WA_EMBEDDED_SIGNUP') return;
    var info = data.data || {};
    var ev = String(data.event || '');
    if (/^FINISH/.test(ev)) {
      session.event = ev;
      if (/^\d{5,30}$/.test(String(info.waba_id || ''))) session.waba = String(info.waba_id);
      if (/^\d{5,30}$/.test(String(info.phone_number_id || ''))) session.phone = String(info.phone_number_id);
      tryConnect();
    } else if (ev === 'CANCEL') {
      session.cancel = String(info.current_step || '') || 'unknown';
    } else if (ev === 'ERROR') {
      session.error = String(info.error_message || 'unknown error').slice(0, 200);
    }
  });
  function startConnect() {
    var s = state.status;
    if (!s || !s.enabled || state.sdk !== 'ready' || !window.FB) return;
    var mine = { code: '', waba: '', phone: '', event: '', cancel: '', error: '', done: false };
    session = mine;
    state.phase = 'popup'; state.result = null; state.confirmOff = false;
    render();
    try {
      // Called inside the click, so the browser lets the popup open.
      window.FB.login(function (response) {
        if (session !== mine) return;
        var code = response && response.authResponse && response.authResponse.code;
        if (!code) {
          var why = mine.error ? 'Meta reported an error: ' + mine.error + '.'
            : mine.cancel ? 'You closed Meta\'s window' + (STEP_WORDS[mine.cancel] ? ' at the ' + STEP_WORDS[mine.cancel] + ' step' : '') + '.'
            : 'Meta\'s window closed before it finished.';
          return endAttempt({ ok: false, message: why + ' Nothing was connected.' });
        }
        mine.code = String(code);
        tryConnect();
        // The WhatsApp account id comes in the popup's message, which can
        // arrive just after the code.
        setTimeout(function () {
          if (session === mine && !mine.done) endAttempt({ ok: false, message: 'Meta did not say which WhatsApp account you connected. Nothing was connected; try again and press Finish at the end.' });
        }, WABA_WAIT_MS);
      }, {
        config_id: s.configId,
        response_type: 'code',
        override_default_response_type: true,
        extras: { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' }
      });
    } catch (e) {
      endAttempt({ ok: false, message: 'Meta\'s window could not open. Allow pop-ups for this page and try again.' });
    }
  }
  function endAttempt(result) {
    session = null;
    state.result = result ? Object.assign({ kind: 'connect' }, result) : null;
    state.phase = 'ready';
    render();
  }
  function tryConnect() {
    var mine = session;
    if (!mine || mine.done || !mine.code || !mine.waba) return;
    mine.done = true;
    state.phase = 'saving';
    render();
    var note = mine.event && mine.event !== 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' ? 'Meta did not report this as your WhatsApp Business app (it said ' + mine.event + ').' : '';
    ATS.api('/api/ceo/owner-whatsapp/connect', { method: 'POST', body: { code: mine.code, waba_id: mine.waba, phone_number_id: mine.phone || undefined } }).then(function (d) {
      if (session !== mine) return;
      session = null;
      state.result = { kind: 'connect', ok: !!(d && d.ok), message: (d && d.message) || 'The server did not answer.', steps: (d && d.steps) || [], note: note };
      if (!state.open) return;
      loadStatus(true);
    });
  }
  function disconnect(b) {
    b.disabled = true;
    ATS.api('/api/ceo/owner-whatsapp/disconnect', { method: 'POST', body: {} }).then(function (d) {
      state.confirmOff = false;
      state.result = { kind: 'disconnect', ok: !!(d && d.ok), message: (d && d.message) || 'The server did not answer.', steps: (d && d.steps) || [] };
      if (state.open) loadStatus(true);
    });
  }

  function open() {
    state.open = true; state.confirmOff = false; state.result = null;
    loadStatus(false);
  }
  function close() {
    if (state.phase === 'saving') return;   // let it finish, so the result is seen
    session = null;
    state.seq++;
    state.open = false; state.phase = 'idle'; state.error = ''; state.confirmOff = false;
    render();
  }
  function onClick(e) {
    var b = e.target.closest ? e.target.closest('[data-ow-act]') : null;
    if (!b) return;
    var act = b.getAttribute('data-ow-act');
    if (act === 'close') return close();
    if (act === 'connect') return startConnect();
    if (act === 'cancel') return endAttempt({ ok: false, message: 'Cancelled. Nothing was connected.' });
    if (act === 'reload') return loadStatus(false);
    if (act === 'confirm-off') { state.confirmOff = true; render(); return; }
    if (act === 'keep') { state.confirmOff = false; render(); return; }
    if (act === 'disconnect') return disconnect(b);
  }
  // Any [data-ow-open] on the page opens it (event delegation).
  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('[data-ow-open]') : null;
    if (!t) return;
    e.preventDefault();
    open();
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.open && state.phase !== 'popup') close(); });

  window.CeoOwnerWhatsapp = { open: open, close: close, isOpen: function () { return state.open; } };
})();
