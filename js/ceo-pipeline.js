/* ============================================================================
 * ceo-pipeline.js — "Pipeline & money" on the CEO dashboard Overview tab
 * (owner picked mockup A "Board", 26 Nov 2026). Loaded by
 * pages/ceo-dashboard.html AFTER /js/ceo-overview.js.
 *
 * Draws into #pipelineRoot as three folds (2026-12-09): "All doctors" (a list
 * by stage, or the original board), "Money coming in" (tiles + forecast) and
 * "Invoices". Publishes window.CeoPipeline and a 'gp-ceo-pipeline-data' event
 * for the home section above it (js/ceo-home.js), whose buttons run this
 * module's click handler. It wraps window.loadOverviewTab: every time
 * the Overview tab loads, the board loads too (quiet re-entry keeps the paint).
 * Polls every 60 s only while the Overview tab is on screen and the page is
 * visible, like the Overview.
 *
 * Data: GET /api/ceo/pipeline (lib/ceo-pipeline.js builds it).
 * Writes: POST /api/ceo/pipeline/person, /person/:id/done, /whatsapp-import,
 *         /email-find/:id/dismiss, /email-find/:id/confirm (email-scan route),
 *         /api/ceo/xero/invoice/:id/owner-status ("Paid outside Xero" / Undo),
 *         /person/:id/expected-start and /api/ceo/income-expectation (forecast),
 *         /person/:id/payment-hold ("Payments on hold" under the forecast:
 *         put on hold until something happens, change, remove, confirm one the
 *         12-hourly reader found; lib/payment-hold.js),
 *         /person/:id/process-step ("Change step" under a doctor's start date:
 *         where they are between signing and the first day, which the start
 *         estimate is worked out from; lib/start-estimator.js),
 *         /api/ceo/xero/invoice/:id/doctor ("Name the doctor" on an invoice
 *         Xero names nobody on; Confirm or Change one the 12-hourly reader
 *         named; lib/invoice-doctor-resolver.js).
 * The income forecast (payload.forecast, lib/income-forecast.js) is drawn as an
 * inline SVG stacked bar chart under the money tiles.
 * No alert/confirm/prompt: every input is an inline form.
 * Every class is pl-* — never ad-/ads- (the owner's ad blocker hides those).
 * ========================================================================== */
(function () {
  'use strict';

  var ATS = window.ATS;
  if (!ATS) return;

  var ROOT_ID = 'pipelineRoot';
  var ENDPOINT = '/api/ceo/pipeline';
  var POLL_MS = 60 * 1000;
  var FRESH_MS = 2 * 60 * 1000;
  var XERO_CONNECT = '/api/ceo/xero/connect';
  var XERO_HOME = 'https://go.xero.com/';
  var OWNER_STATUS = '/api/ceo/xero/invoice/';
  var EXPECTED_START = '/expected-start';
  var PAYMENT_HOLD = '/payment-hold';
  var PROCESS_STEP = '/process-step';
  var INVOICE_DOCTOR = '/doctor';
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var INCOME_EXPECTATION = '/api/ceo/income-expectation';
  var FC_KIND_ORDER = ['overdue', 'invoiced', 'plan', 'second_half', 'to_invoice', 'manual'];
  var FC_STAGE = { warm: 'Warm', consult: 'Consult', matched: 'Matched', signed: 'Signed', visa: 'Visa', started: 'Started' };
  var STAGE_CHOICES = [['warm', 'Warm, not in app'], ['consult', 'Consult / signing up'], ['matched', 'Matched / interview'], ['signed', 'Signed'], ['visa', 'Visa'], ['started', 'Started work'], ['later', 'Come back to later'], ['closed', 'Closed (take off the board)']];

  // 2026-12-09: the board is three folds (All doctors, Money coming in,
  // Invoices). What the owner opened or closed, and List or Board, is kept here
  // and in localStorage so the 60 s redraw never moves anything.
  var HOME_ID = 'homeRoot';
  var DATA_EVENT = 'gp-ceo-pipeline-data';
  var UI_KEY = 'gp_pl_ui';
  var FOLD_DEFAULT = { doctors: true, money: false, invoices: false };
  var STAGE_WEIGHT = { started: 6, visa: 5, signed: 4, matched: 3, consult: 2, warm: 1 };
  function readUi() {
    var u = null;
    try { u = JSON.parse(localStorage.getItem(UI_KEY) || 'null'); } catch (e) { u = null; }
    u = u && typeof u === 'object' ? u : {};
    return {
      folds: u.folds && typeof u.folds === 'object' ? u.folds : {},
      stages: u.stages && typeof u.stages === 'object' ? u.stages : {},
      view: u.view === 'board' ? 'board' : 'list'
    };
  }
  function saveUi() { try { localStorage.setItem(UI_KEY, JSON.stringify(state.ui)); } catch (e) { /* private mode: keep it for this visit only */ } }
  function foldOpen(k) { return state.ui.folds[k] == null ? !!FOLD_DEFAULT[k] : !!state.ui.folds[k]; }
  function stageOpen(k) { return state.ui.stages[k] == null ? (STAGE_WEIGHT[k] || 0) >= 3 : !!state.ui.stages[k]; }

  var state = { data: null, loadedAt: 0, inflight: null, timer: null, error: '', form: null, importMsg: '', pendingRender: false, xeroBanner: readXeroReturn(), syncing: false, refreshing: false, fcSel: null, ui: readUi() };

  // The Xero OAuth callback lands on ?xero=connected or ?xero=error&reason=…
  // Read it once, then strip it so a reload does not show it again.
  function readXeroReturn() {
    try {
      var q = new URLSearchParams(location.search);
      var x = q.get('xero');
      if (!x) return null;
      var reason = q.get('reason') || '';
      q.delete('xero'); q.delete('reason');
      var qs = q.toString();
      history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
      if (x === 'connected') return { ok: true, text: 'Xero is connected. Invoices appear here after the first sync (press Sync now if they have not).' };
      return { ok: false, text: 'Xero did not connect' + (reason ? ': ' + reason.replace(/[_-]+/g, ' ').slice(0, 160) : '') + '. Try Connect Xero again.' };
    } catch (e) { return null; }
  }

  function root() { return document.getElementById(ROOT_ID); }
  function esc(s) { return ATS.esc(s); }
  function escAttr(s) { return ATS.escAttr(s); }
  function isActive() { return !!window.ATS && window.ATS.activeTab === 'registration'; }
  function browserTz() { try { return String(Intl.DateTimeFormat().resolvedOptions().timeZone || ''); } catch (e) { return ''; } }
  function money(n) {
    if (n == null || n === '' || isNaN(n)) return '—';
    return '$' + Math.round(Number(n)).toLocaleString('en-AU');
  }
  function plural(n, one, many) { n = Number(n) || 0; return n + ' ' + (n === 1 ? one : (many || one + 's')); }
  function clock(ms) { try { return new Date(ms).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); } catch (e) { return ''; } }

  function btn(label, act, cls, attrs) {
    return '<button type="button" class="pl-btn ' + (cls || '') + '" data-pl-act="' + escAttr(act) + '"' + (attrs ? ' ' + attrs : '') + '>' + label + '</button>';
  }
  function link(label, href, cls, sameTab) {
    return '<a class="pl-btn ' + (cls || '') + '" href="' + escAttr(href) + '"' + (sameTab ? '' : ' target="_blank" rel="noopener"') + '>' + label + (sameTab ? '' : ' <span class="pl-ext">↗</span>') + '</a>';
  }
  function pill(text, tone) { return '<span class="pl-pill pl-' + tone + '">' + esc(text) + '</span>'; }
  function heatPill(h) {
    if (h == null || h === 0) return '';
    return h >= 3 ? pill('hot', 'red') : h === 2 ? pill('warm', 'amber') : pill('cooling', 'grey');
  }
  function fresh(f) {
    if (!f) return '';
    var tone = f.state === 'ok' ? 'pl-fresh-ok' : f.state === 'stale' || f.state === 'error' ? 'pl-fresh-warn' : 'pl-fresh-never';
    return '<span class="pl-fresh ' + tone + '">' + esc(f.label || '') + '</span>';
  }

  /* =====================================================================
   *  ENTRY POINT — piggy-backs on the Overview's loader
   * ===================================================================== */
  window.loadPipelineBoard = function (opts) {
    opts = opts || {};
    var el = root();
    if (!el) return;
    try {
      ensureWired(el);
      startTimer();
      if (state.data) {
        render();
        if (!opts.quiet || (Date.now() - state.loadedAt) > FRESH_MS) load(true);
        return;
      }
      el.innerHTML = '<div class="pl-wrap"><div class="pl-loading">Loading doctors, money and invoices…</div></div>';
      load(false);
    } catch (e) {
      console.error('[pipeline] render failed', e);
      el.innerHTML = '<div class="pl-wrap"><div class="pl-error"><b>The pipeline board hit an error while drawing.</b> ' + esc((e && e.message) || e) + ' ' + btn('Retry', 'retry', 'pl-sm') + '</div></div>';
    }
  };
  var origLoadOverview = window.loadOverviewTab;
  if (typeof origLoadOverview === 'function') {
    window.loadOverviewTab = function (opts) {
      var r = origLoadOverview.apply(this, arguments);
      try { window.loadPipelineBoard(opts); } catch (e) { console.error('[pipeline] load failed', e); }
      return r;
    };
  }
  // Safety net (found in a real browser 26 Nov 2026): on a first visit the
  // Overview can be drawn through a path that never calls the wrapped loader,
  // leaving this board blank. For the first 30 s, if the Overview tab is on
  // screen and the board has neither data nor a request in flight, start it.
  (function bootWatch(tries) {
    if (tries > 30) return;
    try {
      if (isActive() && root() && !state.data && !state.inflight && !root().innerHTML) window.loadPipelineBoard({});
    } catch (e) { /* the next tick tries again */ }
    if (!state.data) setTimeout(function () { bootWatch(tries + 1); }, 1000);
  })(0);

  /* =====================================================================
   *  DATA
   * ===================================================================== */
  function load(background) {
    if (state.inflight) return state.inflight;
    setRefreshing(true);
    if (!state.data) setTimeout(function () { publish('loading'); }, 0);
    state.inflight = ATS.api(ENDPOINT + '?tz=' + encodeURIComponent(browserTz())).then(function (d) {
      state.inflight = null;
      setRefreshing(false);
      if (!d || !d.ok) {
        state.error = (d && (d.message || d.error)) || (d && d.status ? 'HTTP ' + d.status : 'Network error');
        if (state.data && background) { render(); return d; }
        renderError(state.error);
        return d;
      }
      state.data = d;
      state.loadedAt = Date.now();
      state.error = '';
      render();
      return d;
    });
    return state.inflight;
  }
  function startTimer() {
    if (state.timer) return;
    state.timer = setInterval(function () {
      if (document.visibilityState !== 'visible' || !isActive() || !root()) return;
      load(true);
    }, POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible' || !isActive() || !root()) return;
      if ((Date.now() - state.loadedAt) > POLL_MS) load(true);
    });
  }
  function setRefreshing(on) {
    var el = document.getElementById('pl-refreshing');
    if (el) el.textContent = on ? 'refreshing…' : '';
  }

  /* =====================================================================
   *  RENDER
   * ===================================================================== */
  function renderError(msg) {
    var el = root();
    if (!el) return;
    el.innerHTML = '<div class="pl-wrap"><div class="pl-error"><b>Doctors, money and invoices could not load.</b> ' + esc(msg || 'Unknown error') + ' ' + btn('Retry', 'retry', 'pl-sm pl-primary') + '</div>' +
      '<div id="pl-form-slot"></div><div class="pl-tools">' + toolButtons() + '</div></div>';
    publish('error');
  }
  // Add a candidate and the WhatsApp upload work even when the board itself
  // could not load, so they are drawn in both states.
  function toolButtons() {
    return btn('Add a candidate', 'add-open', 'pl-sm') +
      btn('Upload a WhatsApp export', 'import-pick', 'pl-sm pl-ghost') + ownWaBtn() +
      '<input type="file" accept=".json,application/json" class="pl-file" id="pl-file" hidden>';
  }
  // "My WhatsApp": connect his own WhatsApp to Meta's Cloud API so the
  // assistant can send from his number (js/ceo-owner-whatsapp.js opens on any
  // [data-ow-open]). Nothing when that file is not loaded.
  function ownWaBtn() {
    return window.CeoOwnerWhatsapp ? '<button type="button" class="pl-btn pl-sm pl-ghost" data-ow-open title="Connect your own WhatsApp so the assistant can send from your number">My WhatsApp</button>' : '';
  }
  function foldHtml(key, title, count, hint, body) {
    return '<details class="pl-fold" id="pl-fold-' + key + '" data-pl-fold="' + key + '"' + (foldOpen(key) ? ' open' : '') + '>' +
      '<summary class="pl-fold-s"><h2>' + title + (count == null ? '' : '<span class="pl-fold-n">' + count + '</span>') + '</h2><span class="pl-fold-hint">' + hint + '</span></summary>' +
      '<div class="pl-fold-b">' + body + '</div></details>';
  }
  /* ---------- published for the home section (js/ceo-home.js) ----------
   * The home draws from this module's payload and its buttons run this
   * module's click handler, so it makes no requests of its own. An event goes
   * out after every real redraw; while a form is open the redraw is held, and
   * so is the event, which holds the home's redraw too. */
  function publish(reason) {
    try { document.dispatchEvent(new CustomEvent(DATA_EVENT, { detail: { reason: reason || 'data' } })); } catch (e) { /* the home is optional */ }
  }
  function reducedMotion() { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } }
  function scrollTo(node, block) {
    if (!node || !node.scrollIntoView) return;
    try { node.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: block || 'start' }); } catch (e) { node.scrollIntoView(); }
  }
  // Open a fold (and, in the list, one stage inside "All doctors") and bring it into view.
  function showFold(key, stage) {
    var el = root();
    if (!el) return;
    state.ui.folds[key] = true;
    if (stage && state.ui.view !== 'board') state.ui.stages[stage] = true;
    saveUi();
    var fold = document.getElementById('pl-fold-' + key);
    if (!fold) return;
    fold.open = true;
    var target = fold;
    if (stage) {
      var st = null;
      Array.prototype.forEach.call(fold.querySelectorAll('[data-pl-stage]'), function (n) { if (n.getAttribute('data-pl-stage') === String(stage)) st = n; });
      if (st) { st.open = true; target = st; }
    }
    scrollTo(target, 'start');
  }
  window.CeoPipeline = {
    data: function () { return state.data; },
    error: function () { return state.error; },
    loading: function () { return !!state.inflight; },
    reload: function () { state.error = ''; load(!!state.data); },
    holding: function () { return formOpen(); },
    show: showFold,
    openLabel: function (p) { return openLabel(p); },
    assistOn: function () { return assistOn(); },
    assistFor: function (p) { return assistFor(p); },
    xeroUnpaid: function (i) { return isXeroUnpaid(i); },
    xeroConnect: XERO_CONNECT,
    xeroHome: XERO_HOME
  };
  // A form the owner is typing into must survive the 60 s poll.
  // So must a date the owner is picking in the forecast's doctor table.
  function formOpen() {
    var el = root();
    if (!el) return false;
    if (el.querySelector('.pl-form')) return true;
    var a = document.activeElement;
    return !!(a && el.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName));
  }
  function render() {
    var el = root();
    if (!el || !state.data) return;
    if (formOpen()) { state.pendingRender = true; return; }
    state.pendingRender = false;
    var d = state.data;
    var c = d.counts || {};
    var people = Array.isArray(d.people) ? d.people : [];
    var invoices = Array.isArray(d.invoices) ? d.invoices : [];
    var xeroLabel = (d.freshness && d.freshness.xero && d.freshness.xero.label) || '';
    var docHint = 'every live candidate, grouped by step' +
      ((c.red || c.amber) ? ' · <span class="pl-redtxt">' + (c.red || 0) + ' waiting on you</span> · <span class="pl-ambertxt">' + (c.amber || 0) + ' stuck</span>' : '');
    el.innerHTML = '<div class="pl-wrap">' +
      (state.error ? '<div class="pl-error-bar">Could not refresh: ' + esc(state.error) + '. Showing the board from ' + esc(clock(state.loadedAt)) + '. ' + btn('Retry', 'retry', 'pl-sm') + '</div>' : '') +
      (state.xeroBanner ? '<div class="pl-banner ' + (state.xeroBanner.ok ? 'pl-banner-ok' : 'pl-banner-bad') + '">' + esc(state.xeroBanner.text) + ' ' + btn('Close', 'banner-close', 'pl-sm pl-ghost') + '</div>' : '') +
      '<div id="pl-form-slot">' + (state.form === 'add' ? addFormHtml() : '') + '</div>' +
      (state.importMsg ? '<div class="pl-note pl-import-msg">' + esc(state.importMsg) + '</div>' : '') +
      foldHtml('doctors', 'All doctors', c.people != null ? c.people : people.length, docHint, doctorsHtml(d)) +
      foldHtml('money', 'Money coming in', null, 'what is owed, when each doctor starts and what that brings in', tilesHtml(d) + forecastHtml(d)) +
      foldHtml('invoices', 'Invoices', invoices.length, esc(xeroLabel), invoicesHtml(d)) + '</div>';
    publish('data');
  }

  /* ---------- "All doctors": tools, freshness, then the list or the board ---------- */
  function doctorsHtml(d) {
    var F = d.freshness || {};
    var view = state.ui.view === 'board' ? 'board' : 'list';
    var seg = function (v, label) {
      return '<button type="button" class="pl-seg-b' + (view === v ? ' pl-on' : '') + '" data-pl-act="view" data-view="' + v + '" aria-pressed="' + (view === v ? 'true' : 'false') + '">' + label + '</button>';
    };
    return '<div class="pl-tools">' +
      btn('Add a candidate', 'add-open', 'pl-sm') +
      btn(state.refreshing ? 'Checking…' : 'Check messages now', 'live-refresh', 'pl-sm', state.refreshing ? 'disabled' : 'title="Reads email, WhatsApp and Zoom again and updates every doctor. It also runs by itself every 12 hours."') +
      btn('Upload a WhatsApp export', 'import-pick', 'pl-sm pl-ghost') + ownWaBtn() +
      '<input type="file" accept=".json,application/json" class="pl-file" id="pl-file" hidden>' +
      '<span class="pl-refreshing" id="pl-refreshing"></span>' +
      '<div class="pl-seg" role="group" aria-label="Show doctors as a list or a board">' + seg('list', 'List') + seg('board', 'Board') + '</div></div>' +
      '<div class="pl-freshrow">' + fresh(F.live_refresh) + fresh(F.whatsapp_export) + fresh(F.doubletick) + fresh(F.email_scan) + '</div>' +
      (view === 'board' ? boardHtml(d) : listHtml(d));
  }
  function byNeed(a, b) {
    var w = function (p) { return p.flag === 'red' ? 2 : p.flag === 'amber' ? 1 : 0; };
    return (w(b) - w(a)) || ((Number(b.heat) || 0) - (Number(a.heat) || 0));
  }
  function laterChips(d) {
    return (d.later || []).map(function (l) {
      return '<span class="pl-chip"><b>' + esc(l.name) + '</b> <span>' + (l.when ? '· ' + esc(l.when) + ' ' : '') + (l.later_reason ? '· ' + esc(l.later_reason) : '') + '</span></span>';
    }).join('');
  }
  // One row per doctor, furthest-along stage first. Each row is a [data-card],
  // like a board card, so Done and Confirm open their form inside it.
  function listHtml(d) {
    var people = Array.isArray(d.people) ? d.people : [];
    var stages = (d.stages || []).slice().reverse();
    var out = stages.map(function (s) {
      var ps = people.filter(function (p) { return p.stage === s.k; }).sort(byNeed);
      var r = ps.filter(function (p) { return p.flag === 'red'; }).length;
      return '<details class="pl-stage" data-pl-stage="' + escAttr(s.k) + '"' + (stageOpen(s.k) ? ' open' : '') + '>' +
        '<summary class="pl-stage-s"><span class="pl-stage-t">' + esc(s.l) + '</span><b>' + ps.length + '</b>' +
        (r ? '<em>' + r + (r === 1 ? ' needs you' : ' need you') + '</em>' : '') + (s.hint ? '<small>' + esc(s.hint) + '</small>' : '') + '</summary>' +
        (ps.length
          ? '<div class="pl-dl"><div class="pl-dh"><span>Doctor</span><span>Where things stand</span><span>Last contact</span><span>Next step</span></div>' + ps.map(rowHtml).join('') + '</div>'
          : '<p class="pl-stage-empty">Nobody here yet.</p>') + '</details>';
    }).join('');
    var later = laterChips(d);
    return '<div class="pl-stages">' + out +
      '<details class="pl-stage" data-pl-stage="later"' + (stageOpen('later') ? ' open' : '') + '><summary class="pl-stage-s"><span class="pl-stage-t">Come back to later</span><b>' + (d.later || []).length + '</b></summary>' +
      '<div class="pl-later">' + (later || '<span class="pl-small pl-dim">Nobody parked.</span>') + '</div></details></div>';
  }
  function rowHtml(p) {
    var heat = (p.stage === 'warm' || p.stage === 'consult') ? ' ' + heatPill(p.heat) : '';
    return '<div class="pl-dr' + (p.flag ? ' pl-' + p.flag : '') + '" data-card="' + escAttr(p.id) + '">' +
      '<div class="pl-dc pl-dc-n"><i class="pl-dot"></i><div><div class="pl-dn">' + esc(p.name) + heat + '</div>' + (p.practice ? '<div class="pl-dsub">' + esc(p.practice) + '</div>' : '') + '</div></div>' +
      '<div class="pl-dc pl-dc-s">' + esc(p.status || '') + (p.wait && p.flag ? '<div class="pl-dw">' + esc(p.wait) + '</div>' : '') + '</div>' +
      '<div class="pl-dc pl-dc-l">' + esc(p.last || 'Unknown') +
        (p.money ? '<div class="pl-dsub">' + esc(p.money) + '</div>' : '') +
        (p.start ? '<div class="pl-dsub">' + esc(p.start) + '</div>' : '') +
        (p.live && p.live.label ? '<div class="pl-lv"' + (p.live.why ? ' title="' + escAttr(p.live.why) + '"' : '') + '>' + esc(p.live.label) + '</div>' : '') + '</div>' +
      '<div class="pl-acts">' + personActs(p) + '</div></div>';
  }

  /* ---------- money tiles ---------- */
  function tile(label, value, accent, delta, foot) {
    return '<div class="pl-tile" style="--pl-accent:' + accent + '"><div class="pl-label">' + esc(label) + '</div><div class="pl-value">' + value + '</div>' +
      (delta ? '<div class="pl-delta">' + delta + '</div>' : '') + (foot ? '<div class="pl-foot">' + foot + '</div>' : '') + '</div>';
  }
  function tilesHtml(d) {
    var m = d.money || {};
    if (!m.connected) {
      var c = link('Connect Xero', XERO_CONNECT, 'pl-sm pl-primary', true);
      var why = esc((d.freshness && d.freshness.xero && d.freshness.xero.label) || 'Xero not connected');
      return '<div class="pl-tiles4">' +
        tile('Owed to you, overdue', '<span class="pl-value-off">Connect Xero</span>', 'var(--red)', why, c) +
        tile('Not sure if paid', '<span class="pl-value-off">Connect Xero</span>', 'var(--amber)', '', '') +
        tile('Coming on a plan', '<span class="pl-value-off">Connect Xero</span>', 'var(--green)', '', '') +
        tile('Signed, no invoice yet', '<span class="pl-value-off">Connect Xero</span>', 'var(--blue)', '', '') + '</div>';
    }
    var names = (m.notInvoicedNames || []).map(function (n) { return String(n).replace(/^Dr\s+/, ''); });
    var aw = m.awaiting || null;
    var awHtml = aw ? '<div class="pl-awaiting"><div class="pl-aw-l">Total awaiting payment</div><div class="pl-aw-v">' + esc(money(aw.total)) + '</div>' +
      '<div class="pl-aw-s">' + esc(money(aw.invoiced)) + ' invoiced and unpaid · ' + esc(money(aw.on_start)) + ' due as doctors start <span class="pl-dim">(inc GST)</span></div></div>' : '';
    return awHtml + '<div class="pl-tiles4">' +
      tile('Owed to you, overdue', esc(money(m.overdue)), 'var(--red)', plural(m.overdueN, 'invoice') + (m.oldestDays ? ' · oldest ' + m.oldestDays + ' days' : '')) +
      tile('Not sure if paid', esc(money(m.check)), 'var(--amber)', plural(m.checkN, 'invoice') + ' to check in Xero') +
      tile('Coming on a plan', esc(money(m.coming)), 'var(--green)', plural(m.comingN, 'invoice') + ' not due yet') +
      tile('Signed, no invoice yet', esc(String(m.notInvoiced || 0)), 'var(--blue)', esc(names.slice(0, 3).join(' · ') + (names.length > 3 ? ' +' + (names.length - 3) : ''))) +
      '</div>' + xeroFixHtml(m.xeroFix);
  }
  // Invoices Xero still shows unpaid that the owner marked paid: kept out of the tiles.
  function xeroFixHtml(x) {
    if (!x || !x.n) return '';
    return '<div class="pl-xerofix">' + esc(plural(x.n, 'invoice') + ' (total ' + money(x.total) + ') ' + (x.n === 1 ? 'shows' : 'show') + ' unpaid in Xero but ' + (x.n === 1 ? 'was' : 'were') + ' paid — fix in Xero') + '</div>';
  }

  /* ---------- income forecast (lib/income-forecast.js) ---------- */
  function fcKind(k) { return String(k || '').replace(/_/g, '-'); }
  function moneyShort(n) {
    n = Number(n) || 0;
    if (Math.abs(n) >= 1000) return '$' + (Math.round(n / 100) / 10).toString().replace(/\.0$/, '') + 'k';
    return '$' + Math.round(n);
  }
  function fcBuckets(f) {
    return (f.buckets || []).filter(function (b) { return b.key !== 'later' || b.total > 0; });
  }
  function fcBucketTitle(b) {
    if (b.key === 'owed' || b.key === 'unknown' || b.key === 'later') return b.label;
    return b.label + ' ' + b.year;
  }
  function niceStep(max) {
    var raw = max / 4;
    var p = Math.pow(10, Math.floor(Math.log10(raw || 1)));
    var m = [1, 2, 2.5, 5, 10].filter(function (x) { return x * p >= raw; })[0] || 10;
    return m * p;
  }
  function fcChart(f) {
    var bs = fcBuckets(f);
    var max = Math.max.apply(null, bs.map(function (b) { return b.total || 0; }).concat([1]));
    var step = niceStep(max);
    var top = Math.ceil(max / step) * step;
    var slot = 56, bw = 34, padL = 50, padT = 22, plotH = 170, padB = 34;
    var W = padL + bs.length * slot + 6, H = padT + plotH + padB;
    var y = function (v) { return padT + plotH - (v / top) * plotH; };
    var out = '<svg class="pl-fc-svg" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H + '" role="img" aria-label="Income forecast by month">';
    for (var t = 0; t <= top + 0.5; t += step) {
      out += '<line class="pl-fc-grid" x1="' + padL + '" x2="' + (W - 4) + '" y1="' + y(t).toFixed(1) + '" y2="' + y(t).toFixed(1) + '"></line>' +
        '<text class="pl-fc-tick" x="' + (padL - 6) + '" y="' + (y(t) + 4).toFixed(1) + '" text-anchor="end">' + esc(moneyShort(t)) + '</text>';
    }
    bs.forEach(function (b, i) {
      var x0 = padL + i * slot;
      var bx = x0 + (slot - bw) / 2;
      var sel = state.fcSel === b.key;
      // Dashed separators: "Owed now" | 12 months | "Date unknown"
      if (i > 0 && (bs[i - 1].key === 'owed' || b.key === 'unknown' || b.key === 'later')) out += '<line class="pl-fc-sep" x1="' + x0 + '" x2="' + x0 + '" y1="' + padT + '" y2="' + (padT + plotH + 26) + '"></line>';
      out += '<g class="pl-fc-bar' + (sel ? ' pl-fc-sel' : '') + '" data-pl-act="fc-bar" data-key="' + escAttr(b.key) + '" tabindex="0" role="button" aria-label="' + escAttr(fcBucketTitle(b) + ': ' + money(b.total)) + '">' +
        '<rect class="pl-fc-hit" x="' + x0 + '" y="' + padT + '" width="' + slot + '" height="' + (plotH + padB - 4) + '" rx="6"></rect>';
      var acc = 0;
      FC_KIND_ORDER.forEach(function (k) {
        var v = (b.by_kind && b.by_kind[k]) || 0;
        if (!v) return;
        var y1 = y(acc + v), y2 = y(acc);
        out += '<rect class="pl-fc-k-' + fcKind(k) + '" x="' + bx + '" y="' + y1.toFixed(1) + '" width="' + bw + '" height="' + Math.max(1, y2 - y1).toFixed(1) + '"><title>' + esc(fcBucketTitle(b) + ' · ' + kindLabel(f, k) + ': ' + money(v)) + '</title></rect>';
        acc += v;
      });
      if (b.total > 0) out += '<text class="pl-fc-total" x="' + (bx + bw / 2) + '" y="' + (y(b.total) - 5).toFixed(1) + '" text-anchor="middle">' + esc(moneyShort(b.total)) + '</text>';
      var lab = b.key === 'owed' ? 'Owed' : b.key === 'unknown' ? 'Unknown' : b.key === 'later' ? 'Later' : b.label;
      out += '<text class="pl-fc-month' + (b.key === 'owed' ? ' pl-fc-owed' : '') + '" x="' + (x0 + slot / 2) + '" y="' + (padT + plotH + 15) + '" text-anchor="middle">' + esc(lab) + '</text>';
      var showYear = b.year && (i === 0 || !bs[i - 1].year || b.label === 'Jan');
      var sub = b.key === 'owed' ? 'now' : b.key === 'unknown' ? 'date' : showYear ? String(b.year) : '';
      if (sub) out += '<text class="pl-fc-year" x="' + (x0 + slot / 2) + '" y="' + (padT + plotH + 28) + '" text-anchor="middle">' + esc(sub) + '</text>';
      out += '</g>';
    });
    return out + '</svg>';
  }
  function kindLabel(f, k) {
    var ks = f.kinds || [];
    for (var i = 0; i < ks.length; i++) if (ks[i].k === k) return ks[i].l;
    return k;
  }
  function fcLegend(f) {
    var used = {};
    (f.buckets || []).forEach(function (b) { Object.keys(b.by_kind || {}).forEach(function (k) { used[k] = true; }); });
    var ks = FC_KIND_ORDER.filter(function (k) { return used[k]; });
    if (!ks.length) return '';
    return '<div class="pl-fc-legend">' + ks.map(function (k) { return '<span><i class="pl-fc-sw pl-fc-sw-' + fcKind(k) + '"></i>' + esc(kindLabel(f, k)) + '</span>'; }).join('') + '</div>';
  }
  var CONF_TONE = { agreed: 'green', estimated: 'amber', unknown: 'grey' };
  function fcDetail(f) {
    var bs = fcBuckets(f);
    var b = null;
    for (var i = 0; i < bs.length; i++) if (bs[i].key === state.fcSel) b = bs[i];
    if (!b) return '<div class="pl-small pl-dim">Point at or tap a bar to see what is in it.</div>';
    var items = b.items || [];
    var head = '<div class="pl-fc-dh"><b>' + esc(fcBucketTitle(b)) + '</b> <span class="pl-mono">' + esc(money(b.total)) + '</span> <span class="pl-muted">· ' + esc(plural(items.length, 'payment')) + '</span></div>';
    if (!items.length) return head + '<div class="pl-small pl-dim">Nothing expected here.</div>';
    return head + '<div class="pl-rows">' + items.map(function (it) {
      var doc = docBits(it, it.invoice_id);
      return '<div class="pl-row pl-fc-item"><i class="pl-fc-sw pl-fc-sw-' + fcKind(it.kind) + '"></i><div class="pl-main">' +
        '<div class="pl-t"><span class="pl-mono">' + esc(money(it.amount_inc_gst)) + '</span> &nbsp;' + esc(it.doctor || 'No doctor named') +
        (it.from ? ' <span class="pl-muted">· ' + esc(it.from) + '</span>' : '') + ' ' + pill(it.confidence || 'unknown', CONF_TONE[it.confidence] || 'grey') + '</div>' +
        '<div class="pl-s">' + (it.invoice_number ? '<span class="pl-mono pl-dim">' + esc(it.invoice_number) + '</span> · ' : '') + esc(kindLabel(f, it.kind)) + ' · ' + esc(it.basis || '') +
        (doc.note && it.doctor ? ' · ' + doc.note : '') + '</div></div>' +
        (doc.acts ? '<div class="pl-row-acts pl-doc-acts">' + doc.acts + '</div>' : '') + '</div>';
    }).join('') + '</div>';
  }
  /* ---------- which doctor an invoice is for (lib/invoice-doctor-resolver.js) ----------
   * An invoice Xero names nobody on gets a "Name the doctor" button. One the
   * 12-hourly reader named says where it read that, with Confirm and Change.
   * x is an invoice row or a forecast line; inv is the Xero invoice id. */
  var NAMED_FROM = { email: 'email', whatsapp: 'WhatsApp', zoom: 'a Zoom summary', board: 'the board', invoice: 'the invoice text' };
  function docBits(x, inv) {
    var out = { note: '', acts: '' };
    if (!x || !inv || /^plan-/.test(String(inv))) return out;
    var n = x.named || null;
    var id = 'data-inv="' + escAttr(inv) + '"';
    if (!x.doctor && !x.person_id) {
      if (n && n.guess) out.note = '<span class="pl-ambertxt">might be ' + esc(n.guess) + ', check</span>';
      out.acts = btn('Name the doctor', 'doc-open', 'pl-sm', id);
    } else if (n && x.person_id && n.by === 'live-refresh') {
      var who = id + ' data-person="' + escAttr(x.person_id) + '"';
      out.note = '<span class="pl-ambertxt"' + (n.quote ? ' title="' + escAttr(n.quote) + '"' : '') + '>named from ' + esc(NAMED_FROM[n.source] || 'messages') + ', check it</span>';
      out.acts = btn('Confirm', 'doc-confirm', 'pl-sm pl-good', who + ' title="Yes, this is the right doctor."') + btn('Change', 'doc-open', 'pl-sm pl-ghost', who);
    } else if (n && x.person_id) {
      out.acts = btn('Change doctor', 'doc-open', 'pl-sm pl-ghost', id + ' data-person="' + escAttr(x.person_id) + '"');
    }
    return out;
  }
  function docFormHtml(inv, current) {
    var id = escAttr(inv);
    var people = ((state.data && state.data.people) || []).filter(function (p) { return p && p.id && p.name && !/^find-/.test(String(p.id)); })
      .slice().sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
    return '<form class="pl-form pl-doc-form" data-pl-form="doc" data-inv="' + id + '">' +
      '<label class="pl-doc-pick">Which doctor is this invoice for?<select class="pl-input" name="person_id"><option value="">Pick a doctor on the board</option>' +
      people.map(function (p) { return '<option value="' + escAttr(p.id) + '"' + (current && String(current) === String(p.id) ? ' selected' : '') + '>' + esc(p.name + (p.practice ? ' · ' + p.practice : '')) + '</option>'; }).join('') + '</select></label>' +
      '<label>Or someone not on the board<input class="pl-input" name="name" maxlength="120" placeholder="Dr …"></label>' +
      '<label>Their practice (optional)<input class="pl-input" name="practice" maxlength="200"></label>' +
      '<div class="pl-btn-row">' + btn('Save', 'doc-save', 'pl-sm pl-primary', 'data-inv="' + id + '"') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') +
      (current ? btn('Remove the doctor', 'doc-clear', 'pl-sm pl-ghost', 'data-inv="' + id + '"') : '') + '<span class="pl-form-err"></span></div></form>';
  }
  function fcDoctors(f) {
    var ds = f.doctors || [];
    if (!ds.length) return '<div class="pl-small pl-dim">No signed doctors yet.</div>';
    return '<div class="pl-fc-tablewrap"><table class="pl-fc-table"><thead><tr><th>Doctor</th><th>Practice</th><th>Stage</th><th>Expected start</th><th class="pl-fc-num">Expected</th></tr></thead><tbody>' +
      ds.map(function (d) {
        var id = escAttr(d.id);
        var basis = d.owner_basis || 'estimated';
        return '<tr data-fc-doc="' + id + '"><td><b>' + esc(d.name) + '</b></td><td class="pl-muted">' + esc(d.practice || '—') + '</td><td>' + esc(FC_STAGE[d.stage] || d.stage || '') + '</td>' +
          '<td><div class="pl-fc-start"><input type="date" class="pl-input pl-fc-date" name="fc_date" value="' + escAttr(d.expected_start || '') + '" aria-label="Expected start for ' + escAttr(d.name) + '">' +
          '<select class="pl-input pl-fc-basis" name="fc_basis" aria-label="How sure"><option value="agreed"' + (basis === 'agreed' ? ' selected' : '') + '>agreed</option><option value="estimated"' + (basis === 'estimated' ? ' selected' : '') + '>estimated</option></select>' +
          btn('Save', 'fc-start-save', 'pl-sm', 'data-id="' + id + '"') + (d.owner_basis ? btn('Clear', 'fc-start-clear', 'pl-sm pl-ghost', 'data-id="' + id + '"') : '') + '</div>' +
          '<div class="pl-fc-from">' + pill(d.confidence || 'unknown', CONF_TONE[d.confidence] || 'grey') + ' ' + esc(d.start_label || '') + '</div>' +
          stepLine(d) + '</td>' +
          '<td class="pl-fc-num pl-mono">' + esc(money(d.amount_inc_gst)) + '</td></tr>';
      }).join('') + '</tbody></table></div>' + stepNote(f);
  }
  /* ---------- where each doctor is in the process (lib/start-estimator.js) ----------
   * Under the start date: the step the doctor is at ("At: AHPRA application,
   * since 3 Nov"), the estimate that step gives with its range, and a Change
   * step control (a select of the steps and an optional date) that opens
   * inline. A step the 12-hourly reader found says so, with Confirm. */
  function dayMonth(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? Number(m[3]) + ' ' + MONTHS[Number(m[2]) - 1] : '';
  }
  function stepLine(d) {
    if (d.stage !== 'signed' && d.stage !== 'visa') return '';
    var s = d.start_step || null;
    var id = escAttr(d.id);
    var out = '<div class="pl-fc-step" data-step-row="' + id + '">';
    if (s) {
      out += 'At: <b>' + esc(s.label) + '</b>' + (s.since ? ', since ' + esc(dayMonth(s.since)) : (s.seen ? ' (noted ' + esc(dayMonth(s.seen)) + ')' : '')) +
        (s.set_by === 'live-refresh' ? ' · <span class="pl-ambertxt"' + (s.quote ? ' title="' + escAttr(s.quote) + '"' : '') + '>read from messages, check it</span>'
          : s.set_by === 'app' ? ' · <span class="pl-dim">from the app</span>' : s.set_by === 'board' ? ' · <span class="pl-dim">from the board column</span>' : ' · <span class="pl-dim">set by you</span>');
      if (d.start_estimate) {
        out += '<br>Estimate from the steps: about ' + esc(dateWords(d.start_estimate.date)) + (d.start_range && d.start_range.words ? ', ' + esc(d.start_range.words) : '') +
          (d.start_estimate.overrun ? ' · <span class="pl-ambertxt">this step is taking longer than usual</span>' : '');
      }
    } else {
      out += '<span class="pl-dim">' + (d.start_basis === 'stage' ? 'Step not known yet, so this date is a rough guess.' : 'Step not known yet.') + '</span>';
    }
    out += ' <span class="pl-step-acts">' +
      (s && s.set_by === 'live-refresh' ? btn('Confirm', 'step-confirm', 'pl-sm pl-good', 'data-id="' + id + '" title="Yes, this is the right step. Keeps it as set by you."') : '') +
      btn(s ? 'Change step' : 'Set step', 'step-open', 'pl-sm pl-ghost', 'data-id="' + id + '"') +
      (s && s.set_by !== 'app' && s.set_by !== 'board' ? btn('Remove', 'step-clear', 'pl-sm pl-ghost', 'data-id="' + id + '"') : '') + '</span></div>';
    return out;
  }
  function stepFormHtml(d, steps) {
    var s = d.start_step || null;
    var id = escAttr(d.id);
    return '<form class="pl-form pl-step-form" data-pl-form="step" data-id="' + id + '">' +
      '<label>Where are they now?<select class="pl-input" name="step">' +
      steps.map(function (x) { return '<option value="' + escAttr(x.key) + '"' + (s && s.key === x.key ? ' selected' : '') + '>' + esc(x.label) + '</option>'; }).join('') + '</select></label>' +
      '<label>Since when? (optional)<input class="pl-input" type="date" name="since" value="' + escAttr(s && s.since ? s.since : '') + '"></label>' +
      '<div class="pl-btn-row">' + btn('Save', 'step-save', 'pl-sm pl-primary', 'data-id="' + id + '"') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') + '<span class="pl-form-err"></span></div></form>';
  }
  function weeksWords(days) {
    var n = Number(days) || 0;
    if (n <= 0) return 'no wait';
    if (n < 14) return plural(n, 'day');
    return 'about ' + plural(Math.round(n / 7), 'week');
  }
  function stepNote(f) {
    var steps = (f.process_steps || []).filter(function (x) { return x && Number(x.typical_days) > 0; });
    if (!steps.length) return '';
    var name = {};
    steps.forEach(function (x) { name[x.key] = x.label; });
    return '<div class="pl-small pl-muted pl-step-note">Estimates use typical times for each step: ' +
      steps.map(function (x) {
        var notes = [];
        if (x.optional) notes.push('only for a doctor who is at this step');
        if (x.alongside && name[x.alongside]) notes.push('runs alongside ' + String(name[x.alongside]).toLowerCase());
        if (x.source === 'owner') notes.push('changed by you');
        return esc(x.label) + ' ' + esc(weeksWords(x.typical_days)) + (notes.length ? ' (' + esc(notes.join(', ')) + ')' : '');
      }).join(', ') +
      '. The other steps run one after another. If a time looks wrong, ask for it to be changed.</div>';
  }
  /* ---------- payments on hold (lib/payment-hold.js) ----------
   * One line per doctor with money expected: the hold, if any, in plain
   * words, with Change / Remove (and Confirm when the 12-hourly reader found
   * it in the messages), or a button to put the payment on hold. */
  function dateWords(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    return m ? Number(m[3]) + ' ' + MONTHS[Number(m[2]) - 1] + ' ' + m[1] : '';
  }
  function fcDoctor(id) {
    var ds = (state.data && state.data.forecast && state.data.forecast.doctors) || [];
    for (var i = 0; i < ds.length; i++) if (String(ds[i].id) === String(id)) return ds[i];
    return null;
  }
  function holdLine(h, today) {
    if (!h) return '<span class="pl-dim">Not on hold</span>';
    if (h.met_at) return '<b class="pl-ambertxt">Hold ended</b> · it was on hold until ' + esc(h.until) + (h.met_note ? ' · ' + esc(h.met_note) : '') + ' · restart the payments, then press Remove';
    var late = h.date && today && h.date < today;
    return '<b>On hold until ' + esc(h.until) + '</b> · ' + (h.date ? (late ? 'expected by ' : 'about ') + esc(dateWords(h.date)) : 'no date yet') +
      (late ? ' <span class="pl-ambertxt">(that date has passed, check whether it has happened)</span>' : '') +
      (h.set_by === 'live-refresh' ? ' · <span class="pl-ambertxt">read from messages, check it</span>' : (h.agreed_with ? ' · agreed with ' + esc(h.agreed_with) : ''));
  }
  function fcHolds(f) {
    var ds = (f.doctors || []).filter(function (d) { return d.payment_hold || d.amount_inc_gst > 0; });
    if (!ds.length) return '';
    ds = ds.slice().sort(function (a, b) { return (b.payment_hold ? 1 : 0) - (a.payment_hold ? 1 : 0); });
    return '<div class="pl-sec">Payments on hold</div>' +
      '<div class="pl-small pl-muted pl-hold-hint">Agreed with a practice to delay a payment until something happens? Put it on hold here and it stops showing as overdue. The 12-hourly message check adds these too, marked to check.</div>' +
      '<div class="pl-rows pl-holds">' + ds.map(function (d) {
        var h = d.payment_hold || null;
        var id = escAttr(d.id);
        var on = h && !h.met_at;
        var acts = on
          ? (h.set_by === 'live-refresh' ? btn('Confirm', 'hold-confirm', 'pl-sm pl-good', 'data-id="' + id + '" title="Yes, this is right. Keeps it as set by you."') : '') +
            btn('Change', 'hold-open', 'pl-sm', 'data-id="' + id + '"') + btn('Remove', 'hold-remove', 'pl-sm pl-ghost', 'data-id="' + id + '"')
          : (h ? btn('Remove', 'hold-remove', 'pl-sm', 'data-id="' + id + '"') : '') + btn(h ? 'Put on hold again' : 'Put payment on hold', 'hold-open', 'pl-sm pl-ghost', 'data-id="' + id + '"');
        return '<div class="pl-row pl-hold-row' + (on ? ' pl-hold-on' : '') + '" data-hold-row="' + id + '"><div class="pl-main">' +
          '<div class="pl-t">' + esc(d.name) + (d.practice ? ' <span class="pl-muted">· ' + esc(d.practice) + '</span>' : '') + ' <span class="pl-mono pl-dim">' + esc(money(d.amount_inc_gst)) + ' expected</span></div>' +
          '<div class="pl-s"' + (h && h.note ? ' title="' + escAttr(h.note) + '"' : '') + '>' + holdLine(h, f.today) + '</div></div>' +
          '<div class="pl-row-acts">' + acts + '</div></div>';
      }).join('') + '</div>';
  }
  function holdFormHtml(d) {
    var h = d && d.payment_hold && !d.payment_hold.met_at ? d.payment_hold : null;
    var id = escAttr(d.id);
    return '<form class="pl-form pl-hold-form" data-pl-form="hold" data-id="' + id + '">' +
      '<label class="pl-hold-until">Until what happens?<input class="pl-input" name="until" required maxlength="120" value="' + escAttr(h ? h.until : '') + '" placeholder="e.g. she submits the comparability assessment"></label>' +
      '<label>About when? (optional)<input class="pl-input" type="date" name="date" value="' + escAttr(h && h.date ? h.date : '') + '"></label>' +
      '<label>Agreed with (optional)<input class="pl-input" name="agreed_with" maxlength="80" value="' + escAttr(h ? (h.agreed_with || '') : 'the practice') + '"></label>' +
      '<div class="pl-btn-row">' + btn('Save', 'hold-save', 'pl-sm pl-primary', 'data-id="' + id + '"') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') + '<span class="pl-form-err"></span></div></form>';
  }
  function fcIncomeForm() {
    return '<form class="pl-form pl-fc-form" data-pl-form="income"><div class="pl-form-h">Add expected income</div><div class="pl-form-grid">' +
      '<label>What is it<input class="pl-input" name="label" required maxlength="200" placeholder="e.g. Zoho-era balance"></label>' +
      '<label>From (practice)<input class="pl-input" name="from_name" maxlength="200"></label>' +
      '<label>Doctor<input class="pl-input" name="doctor_name" maxlength="200" placeholder="Dr …"></label>' +
      '<label>Amount inc GST<input class="pl-input" name="amount_inc_gst" inputmode="decimal" placeholder="13750"></label>' +
      '<label>Expected date<input class="pl-input" type="date" name="expected_date"></label>' +
      '<label>How sure<select class="pl-input" name="confidence"><option value="estimated">estimated</option><option value="agreed">agreed</option><option value="unknown">unknown</option></select></label>' +
      '<label>Note<input class="pl-input" name="note" maxlength="500"></label>' +
      '</div><div class="pl-btn-row">' + btn('Save', 'fc-income-save', 'pl-sm pl-primary') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') + '<span class="pl-form-err"></span></div></form>';
  }
  function fcExpectations(f) {
    var es = f.expectations || [];
    if (!es.length) return '';
    return '<div class="pl-sec">Added by you</div><div class="pl-rows">' + es.map(function (e) {
      return '<div class="pl-row"><i class="pl-fc-sw pl-fc-sw-manual"></i><div class="pl-main"><div class="pl-t"><span class="pl-mono">' + esc(money(e.amount_inc_gst)) + '</span> &nbsp;' + esc(e.label) +
        (e.from_name ? ' <span class="pl-muted">· ' + esc(e.from_name) + '</span>' : '') + '</div><div class="pl-s">' + esc([e.doctor_name, e.expected_date ? 'expected ' + e.expected_date : 'date unknown', e.confidence, e.note].filter(Boolean).join(' · ')) + '</div></div>' +
        '<div class="pl-row-acts">' + btn('Remove', 'fc-exp-remove', 'pl-sm pl-ghost', 'data-id="' + escAttr(e.id) + '"') + '</div></div>';
    }).join('') + '</div>';
  }
  function forecastHtml(d) {
    var f = d.forecast;
    if (!f) return '';
    if (state.fcSel === null) {
      var first = fcBuckets(f).filter(function (b) { return b.total > 0; })[0];
      state.fcSel = first ? first.key : 'owed';
    }
    var T = f.totals || {};
    var head = 'Next 3 months <b>' + esc(money(T.next_3_months)) + '</b> · next 12 months <b>' + esc(money(T.next_12_months)) + '</b> · owed now <b class="pl-redtxt">' + esc(money(T.owed_now)) + '</b> · date unknown <b>' + esc(money(T.unknown)) + '</b>' +
      (T.after_12_months ? ' · later <b>' + esc(money(T.after_12_months)) + '</b>' : '');
    return '<div class="pl-card pl-fc"><div class="pl-card-h"><h3>Income forecast</h3><div class="pl-right"><span class="pl-small pl-muted">inc GST · second 50% is invoiced when the doctor starts, paid within 7 days</span>' +
      btn('+ Add expected income', 'fc-add-open', 'pl-sm') + '</div></div><div class="pl-card-b">' +
      (f.connected ? '' : '<div class="pl-note">Xero is not connected, so only money you added by hand is shown. ' + link('Connect Xero', XERO_CONNECT, 'pl-sm pl-primary', true) + '</div>') +
      '<div class="pl-fc-head">' + head + '</div>' + fcLegend(f) +
      '<div class="pl-fc-scroll">' + fcChart(f) + '</div>' +
      '<div class="pl-fc-detail" id="pl-fc-detail">' + fcDetail(f) + '</div>' +
      '<div id="pl-fc-form-slot">' + (state.form === 'income' ? fcIncomeForm() : '') + '</div>' + fcExpectations(f) +
      '<div class="pl-sec">When each doctor starts</div>' + fcDoctors(f) + fcHolds(f) + '</div></div>';
  }
  function fcSelect(key) {
    if (!state.data || !state.data.forecast || state.fcSel === key) return;
    // A "Name the doctor" form open on a line in the list stays put.
    var det0 = document.getElementById('pl-fc-detail');
    if (det0 && det0.querySelector('.pl-form')) return;
    state.fcSel = key;
    var el = root();
    if (!el) return;
    Array.prototype.forEach.call(el.querySelectorAll('.pl-fc-bar'), function (g) {
      var on = g.getAttribute('data-key') === key;
      g.setAttribute('class', 'pl-fc-bar' + (on ? ' pl-fc-sel' : ''));
    });
    var det = document.getElementById('pl-fc-detail');
    if (det) det.innerHTML = fcDetail(state.data.forecast);
  }

  /* ---------- the board ---------- */
  function boardHtml(d) {
    var c = d.counts || {};
    var people = Array.isArray(d.people) ? d.people : [];
    var cols = (d.stages || []).map(function (s) {
      var ps = people.filter(function (p) { return p.stage === s.k; });
      return '<div class="pl-col"><div class="pl-col-h"><b>' + esc(s.l) + '</b><span class="pl-n">' + ps.length + '</span></div>' +
        (s.hint ? '<div class="pl-hint">' + esc(s.hint) + '</div>' : '') +
        ps.map(cardHtml).join('') + '</div>';
    }).join('');
    var later = laterChips(d);
    // The freshness labels and "Check messages now" sit above, in the fold's
    // tools row, so the list and the board share them.
    return '<div class="pl-card pl-board-card"><div class="pl-card-h"><h3>Every live candidate and deal</h3><div class="pl-right"><span class="pl-small pl-muted">' +
      plural(c.people || 0, 'person', 'people') + ' · <span class="pl-redtxt">' + (c.red || 0) + ' waiting on you</span> · <span class="pl-ambertxt">' + (c.amber || 0) + ' stuck</span></span></div></div>' +
      '<div class="pl-card-b"><div class="pl-board">' + cols + '</div>' +
      '<div class="pl-sec">Come back to later</div><div class="pl-later">' + (later || '<span class="pl-small pl-dim">Nobody parked.</span>') + '</div></div></div>';
  }
  function openLabel(p) {
    if (p.open && p.open.kind === 'app') return 'Open candidate';
    if (p.open && p.open.kind === 'gmail') return 'Open Gmail thread';
    if (p.open && p.open.kind === 'whatsapp') return 'Open WhatsApp chat';
    return 'No link on file';
  }
  // The buttons for one doctor: the next step, then Done, or Confirm and
  // Dismiss when an email find is waiting. Board cards and list rows share them.
  // Is the "do it for me" assistant on? (js/ceo-assist.js loaded and the server
  // has not switched it off with TASK_ASSISTANT_DISABLED.)
  function assistOn() {
    return !!(state.data && state.data.assist && state.data.assist.enabled && window.CeoAssist && typeof window.CeoAssist.open === 'function');
  }
  // May the assistant take this doctor's next step? Not an email find that
  // still needs Confirm or Dismiss.
  function assistFor(p) { return !!p && assistOn() && !/^find-/.test(String(p.id)); }
  function personActs(p) {
    var id = escAttr(p.id);
    var helped = assistFor(p);
    var acts = btn(esc(p.next || 'Open'), 'open', 'pl-sm' + (p.flag === 'red' ? ' pl-primary' : ''), 'data-id="' + id + '" title="' + escAttr(helped ? 'The assistant drafts this for you to approve' : openLabel(p)) + '"');
    // With the assistant on, the next step opens the assistant; the chat,
    // thread or candidate page stays one press away.
    if (helped && p.open && p.open.kind && p.open.kind !== 'none') acts += btn(p.open.kind === 'app' ? 'Open candidate' : p.open.kind === 'gmail' ? 'Open email' : 'Open chat', 'open-chat', 'pl-sm pl-ghost', 'data-id="' + id + '" title="' + escAttr(openLabel(p)) + '"');
    if (p.find && p.find.gmail_message_id) {
      var g = escAttr(p.find.gmail_message_id);
      acts += btn('Confirm', 'find-confirm', 'pl-sm pl-good', 'data-id="' + id + '" data-gm="' + g + '"') + btn('Dismiss', 'find-dismiss', 'pl-sm pl-ghost', 'data-gm="' + g + '"');
    } else if (p.named_from && p.named_from.invoice_id) {
      // A doctor the 12-hourly reader added because an invoice turned out to be theirs.
      var nf = 'data-inv="' + escAttr(p.named_from.invoice_id) + '"' + (p.named_from.quote ? ' title="' + escAttr(p.named_from.quote) + '"' : '');
      acts += btn('Confirm', 'doc-confirm', 'pl-sm pl-good', nf + ' data-person="' + id + '"') + btn('Not this doctor', 'doc-clear', 'pl-sm pl-ghost', nf);
    } else {
      acts += btn('Done', 'done-open', 'pl-sm pl-ghost', 'data-id="' + id + '"');
    }
    return acts;
  }
  function cardHtml(p) {
    var id = escAttr(p.id);
    var heat = (p.stage === 'warm' || p.stage === 'consult') ? ' ' + heatPill(p.heat) : '';
    var acts = personActs(p);
    return '<div class="pl-pc' + (p.flag ? ' pl-' + p.flag : '') + '" data-card="' + id + '">' +
      '<div class="pl-nm">' + esc(p.name) + heat + '</div>' +
      (p.practice ? '<div class="pl-pr">' + esc(p.practice) + '</div>' : '') +
      (p.status ? '<div class="pl-st">' + esc(p.status) + '</div>' : '') +
      (p.wait ? '<div class="pl-wt">' + esc(p.wait) + '</div>' : '<div class="pl-st pl-dim">Last: ' + esc(p.last || 'Unknown') + '</div>') +
      (p.money ? '<div class="pl-mn">' + esc(p.money) + '</div>' : '') +
      (p.start ? '<div class="pl-mn">' + esc(p.start) + '</div>' : '') +
      (p.live && p.live.label ? '<div class="pl-lv"' + (p.live.why ? ' title="' + escAttr(p.live.why) + '"' : '') + '>' + esc(p.live.label) + '</div>' : '') +
      '<div class="pl-acts">' + acts + '</div></div>';
  }

  /* ---------- invoices ---------- */
  var STATE_LBL = { overdue: ['overdue', 'red'], check: ['check', 'amber'], decide: ['decide', 'purple'], coming: ['on track', 'green'], not_invoiced: ['not invoiced', 'blue'], xero_fix: ['paid — fix in Xero', 'grey'] };
  // A real Xero invoice still unpaid there (not a plan's future instalments, not "not raised").
  function isXeroUnpaid(i) { return !!i.id && i.state !== 'not_invoiced' && i.state !== 'xero_fix' && !/^plan-/.test(String(i.id)); }
  function invoiceRow(i) {
    var st = STATE_LBL[i.state] || [i.state, 'grey'];
    if (i.state === 'xero_fix' && i.owner_status === 'not_owed') st = ['not owed — fix in Xero', 'grey'];
    // A payment on hold (agreed with whoever pays): owed, not overdue.
    if (i.hold) st = ['on hold', 'amber'];
    var sub = [];
    if (i.doctor) sub.push(esc(i.doctor));
    if (i.days != null) sub.push('<b class="' + (i.days > 60 ? 'pl-badtxt' : '') + '">' + i.days + ' days overdue</b>');
    else if (i.hold) sub.push(esc(i.due || 'on hold') + (i.hold.set_by === 'live-refresh' ? ' <span class="pl-ambertxt">(read from messages, check it)</span>' : ''));
    else if (i.due) sub.push('due ' + esc(i.due));
    if (i.last) sub.push('<span class="pl-dim">' + esc(i.last) + '</span>');
    // Which doctor it is for: name them, or check the one the reader named.
    var doc = i.state === 'not_invoiced' ? { note: '', acts: '' } : docBits(i, i.id);
    if (doc.note) sub.push(doc.note);
    var url = i.url || XERO_HOME;
    // Overdue, really owed and not on hold: the assistant drafts the chase.
    var chase = i.state === 'overdue' && assistOn() && isXeroUnpaid(i) && !i.hold;
    var act = chase ? btn('Chase payment', 'assist-invoice', 'pl-sm pl-primary', 'data-inv="' + escAttr(i.id) + '" title="The assistant drafts the email for you to approve"') + link('Xero', url, 'pl-sm pl-ghost')
      : i.state === 'overdue' ? link('Chase', url, 'pl-sm pl-primary')
      : i.state === 'check' ? link('Check Xero', url, 'pl-sm')
      : i.state === 'decide' ? link('Decide', url, 'pl-sm')
      : i.state === 'not_invoiced' ? link('Raise invoice', XERO_HOME, 'pl-sm')
      : i.state === 'xero_fix' ? link('Fix in Xero', url, 'pl-sm')
      : link('Open', url, 'pl-sm pl-ghost');
    if (isXeroUnpaid(i)) act += btn('Paid outside Xero', 'owner-open', 'pl-sm pl-ghost', 'data-inv="' + escAttr(i.id) + '"');
    if (i.state === 'xero_fix') act += btn('Undo', 'owner-undo', 'pl-sm pl-ghost', 'data-inv="' + escAttr(i.id) + '"');
    act += doc.acts;
    return '<div class="pl-row' + (i.state === 'xero_fix' ? ' pl-row-fix' : '') + '" data-inv-row="' + escAttr(i.id || '') + '"><div class="pl-avatar pl-av-' + st[1] + '">$</div><div class="pl-main">' +
      '<div class="pl-t"><span class="pl-mono">' + (i.amount == null ? '<span class="pl-muted">amount ?</span>' : esc(money(i.amount))) + '</span> &nbsp;' + esc(i.practice || 'Unknown practice') +
      (i.who ? ' <span class="pl-muted">(' + esc(i.who) + ')</span>' : '') + ' ' + pill(st[0], st[1]) + '</div>' +
      '<div class="pl-s"><span class="pl-mono pl-dim">' + esc(i.number || '') + '</span>' + (sub.length ? ' · ' + sub.join(' · ') : '') +
      (i.note ? '<br><span class="pl-why">' + esc(i.note) + '</span>' : '') + '</div></div><div class="pl-row-acts">' + act + '</div></div>';
  }
  function invoicesHtml(d) {
    var m = d.money || {};
    var F = d.freshness || {};
    var list = Array.isArray(d.invoices) ? d.invoices : [];
    var body;
    if (!m.connected) body = '<div class="pl-empty">Invoices show here once Xero is connected. ' + link('Connect Xero', XERO_CONNECT, 'pl-sm pl-primary', true) + '</div>';
    else if (!list.length) body = '<div class="pl-empty">No unpaid invoices and nobody signed without one.</div>';
    else body = '<div class="pl-rows">' + list.map(invoiceRow).join('') + '</div>';
    return '<div class="pl-card"><div class="pl-card-h"><h3>Invoices</h3><div class="pl-right">' + fresh(F.xero) + (m.connected || (F.xero && F.xero.state === 'error') ? btn(state.syncing ? 'Syncing…' : 'Sync now', 'xero-sync', 'pl-sm', state.syncing ? 'disabled' : '') : '') + link('Xero', XERO_HOME, 'pl-sm pl-ghost') + '</div></div>' +
      '<div class="pl-card-b">' + body + '</div></div>';
  }

  /* ---------- inline forms ---------- */
  function stageSelect(name, withKeep) {
    return '<select name="' + name + '" class="pl-input">' + (withKeep ? '<option value="">Keep the stage</option>' : '') +
      STAGE_CHOICES.map(function (s) { return '<option value="' + s[0] + '">' + esc(s[1]) + '</option>'; }).join('') + '</select>';
  }
  function addFormHtml() {
    return '<form class="pl-form pl-card pl-add-form" data-pl-form="add"><div class="pl-form-h">Add a candidate</div><div class="pl-form-grid">' +
      '<label>Name<input class="pl-input" name="name" required maxlength="200" placeholder="Dr …"></label>' +
      '<label>Phone<input class="pl-input" name="phone" maxlength="40" placeholder="+44 …"></label>' +
      '<label>Email<input class="pl-input" name="email" type="email" maxlength="200"></label>' +
      '<label>Stage' + stageSelect('stage', false) + '</label>' +
      '<label>Practice<input class="pl-input" name="practice_name" maxlength="200"></label>' +
      '<label>Where they are<input class="pl-input" name="status_note" maxlength="500" placeholder="e.g. CV in, eligible"></label>' +
      '<label>Next step<input class="pl-input" name="next_step" maxlength="300" placeholder="e.g. Phone her"></label>' +
      '<label class="pl-check"><input type="checkbox" name="waiting_on_owner"> They are waiting on me</label>' +
      '</div><div class="pl-btn-row">' + btn('Save', 'add-save', 'pl-sm pl-primary') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') + '<span class="pl-form-err"></span></div></form>';
  }
  function doneFormHtml(p) {
    return '<form class="pl-form pl-done-form" data-pl-form="done" data-id="' + escAttr(p.id) + '">' +
      '<label>What is the next step?<input class="pl-input" name="next_step" maxlength="300" placeholder="Leave blank if nothing yet"></label>' +
      '<label>Move to' + stageSelect('stage', true) + '</label>' +
      '<div class="pl-btn-row">' + btn('Save', 'done-save', 'pl-sm pl-primary', 'data-id="' + escAttr(p.id) + '"') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') + '<span class="pl-form-err"></span></div></form>';
  }

  function ownerFormHtml(id) {
    return '<form class="pl-form pl-owner-form" data-pl-form="owner" data-inv="' + escAttr(id) + '">' +
      '<label>What happened?<select class="pl-input" name="status"><option value="paid_outside_xero">Paid outside Xero (money is in the bank)</option><option value="not_owed">Not owed (should be voided)</option></select></label>' +
      '<label>Note<input class="pl-input" name="note" maxlength="500" placeholder="e.g. Bank: $11,000 received 6 May 2026"></label>' +
      '<div class="pl-btn-row">' + btn('Save', 'owner-save', 'pl-sm pl-primary', 'data-inv="' + escAttr(id) + '"') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') + '<span class="pl-form-err"></span></div></form>';
  }

  /* =====================================================================
   *  ACTIONS
   * ===================================================================== */
  function person(id) {
    var list = (state.data && state.data.people) || [];
    for (var i = 0; i < list.length; i++) if (String(list[i].id) === String(id)) return list[i];
    return null;
  }
  function formErr(form, msg) { var e = form && form.querySelector('.pl-form-err'); if (e) e.textContent = msg || ''; }
  function closeForms() {
    state.form = null;
    var el = root();
    if (el) Array.prototype.forEach.call(el.querySelectorAll('.pl-form'), function (f) { f.parentNode.removeChild(f); });
    if (el) Array.prototype.forEach.call(el.querySelectorAll('.pl-acts[hidden],.pl-row-acts[hidden],.pl-step-acts[hidden]'), function (a) { a.hidden = false; });
    if (state.pendingRender) render();
    else publish('release'); // lets the home section catch up on anything it held back
  }
  function inScope(node) {
    var el = root();
    if (el && el.contains(node)) return true;
    var home = document.getElementById(HOME_ID);
    return !!(home && home.contains(node));
  }
  function findIn(attr, value) {
    var el = root();
    var hit = null;
    if (el) Array.prototype.forEach.call(el.querySelectorAll('[' + attr + ']'), function (n) { if (!hit && n.getAttribute(attr) === String(value)) hit = n; });
    return hit;
  }
  // A Done or Confirm pressed in the home section: open "All doctors" (and the
  // doctor's stage in the list), then hand back their row so the form opens there.
  function revealCard(id) {
    var p = person(id);
    if (!p) return null;
    state.ui.folds.doctors = true;
    if (state.ui.view !== 'board') state.ui.stages[p.stage] = true;
    saveUi();
    render();
    var card = findIn('data-card', id);
    if (card) scrollTo(card, 'center');
    return card;
  }
  function revealInvoice(id) {
    state.ui.folds.invoices = true;
    saveUi();
    render();
    var r = findIn('data-inv-row', id);
    if (r) scrollTo(r, 'center');
    return r;
  }
  function ownCard(b) {
    var card = b.closest('[data-card]');
    return card && root() && root().contains(card) ? card : null;
  }
  function post(b, path, body) {
    if (b) { b.disabled = true; }
    return ATS.api(path, { method: 'POST', body: body || {} }).then(function (d) {
      if (b) b.disabled = false;
      return d || { ok: false, message: 'Network error' };
    });
  }
  function openPerson(p) {
    if (!p || !p.open) return;
    var o = p.open;
    if (o.kind === 'app') {
      var target = o.case_id || o.user_id;
      if (target) location.hash = '#candidate=' + encodeURIComponent(target);
      return;
    }
    if ((o.kind === 'whatsapp' || o.kind === 'gmail') && /^https:\/\//.test(o.url || '')) { window.open(o.url, '_blank', 'noopener'); return; }
    lookUpContact(p);
  }
  // Nothing to open for this doctor: look for their phone and email in what is
  // already held (their WhatsApp chat, the app, enquiries, booked calls, their
  // own emails). Found: saved, and the board is read again. Not found: say
  // where it looked and offer a form to type them in.
  function contactFormHtml(p, looked) {
    return '<form class="pl-form pl-contact-form" data-pl-form="contact" data-id="' + escAttr(p.id) + '">' +
      '<div class="pl-form-h">No phone or email on file for ' + esc(p.name || 'this person') + '</div>' +
      (looked ? '<div class="pl-note">' + esc(looked) + '</div>' : '') +
      '<label>Phone, with country code<input class="pl-input" name="phone" maxlength="40" placeholder="+44 …"></label>' +
      '<label>Email<input class="pl-input" name="email" type="email" maxlength="200"></label>' +
      '<div class="pl-btn-row">' + btn('Save', 'contact-save', 'pl-sm pl-primary', 'data-id="' + escAttr(p.id) + '"') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') + '<span class="pl-form-err"></span></div></form>';
  }
  function lookUpContact(p) {
    if (state.lookingUp) return;
    state.lookingUp = true;
    ATS.toast('Looking for ' + (p.name || 'their') + ' contact details…');
    post(null, '/api/ceo/pipeline/person/' + encodeURIComponent(p.id) + '/contact', { find: true }).then(function (d) {
      state.lookingUp = false;
      if (d && d.ok && d.found) { ATS.toast(d.message || 'Found their details.'); load(true); return; }
      closeForms();
      var card = revealCard(p.id);
      if (!card) { ATS.toast((d && d.message) || 'No phone or email on file for ' + (p.name || 'this person') + '.', 'error'); return; }
      var acts = card.querySelector('.pl-acts');
      if (acts) acts.hidden = true;
      card.insertAdjacentHTML('beforeend', contactFormHtml(p, (d && d.ok && d.looked) || ''));
      var first = card.querySelector('.pl-contact-form input');
      if (first) first.focus();
    });
  }
  function onClick(e) {
    var b = e.target.closest('[data-pl-act]');
    if (!b || !root() || !inScope(b)) return;
    var act = b.getAttribute('data-pl-act');
    if (b.tagName === 'BUTTON') e.preventDefault();
    if (act === 'retry') { state.error = ''; load(!!state.data); return; }
    if (act === 'view') {
      var view = b.getAttribute('data-view') === 'board' ? 'board' : 'list';
      if (view === state.ui.view) return;
      closeForms();
      state.ui.view = view;
      saveUi();
      render();
      return;
    }
    if (act === 'open') {
      var op = person(b.getAttribute('data-id'));
      // The next step goes to the assistant, which drafts it and waits for
      // Approve. Switched off (or not loaded): what the button always did.
      if (assistFor(op)) { window.CeoAssist.open({ kind: 'person', id: op.id, name: op.name, task: op.next || 'Follow up' }); return; }
      openPerson(op);
      return;
    }
    if (act === 'open-chat') { openPerson(person(b.getAttribute('data-id'))); return; }
    if (act === 'assist-invoice') {
      var ai = b.getAttribute('data-inv');
      var aiRow = ((state.data && state.data.invoices) || []).filter(function (x) { return String(x.id) === String(ai); })[0] || {};
      if (assistOn()) window.CeoAssist.open({ kind: 'invoice', id: ai, name: (aiRow.number || 'Invoice') + (aiRow.practice ? ' · ' + aiRow.practice : ''), task: 'Chase payment' });
      else if (/^https:\/\//.test(aiRow.url || '')) window.open(aiRow.url, '_blank', 'noopener');
      return;
    }
    if (act === 'contact-save') {
      var cf = b.closest('form');
      var cid = b.getAttribute('data-id');
      var cphone = cf.elements.phone ? String(cf.elements.phone.value || '').trim() : '';
      var cemail = cf.elements.email ? String(cf.elements.email.value || '').trim() : '';
      if (!cphone && !cemail) { formErr(cf, 'Type a phone number or an email address.'); return; }
      post(b, '/api/ceo/pipeline/person/' + encodeURIComponent(cid) + '/contact', { phone: cphone || null, email: cemail || null }).then(function (d) {
        if (!d.ok) { formErr(cf, d.message || 'Could not save.'); return; }
        ATS.toast(d.message || 'Saved.');
        closeForms();
        load(true);
      });
      return;
    }
    if (act === 'form-cancel') { closeForms(); return; }
    if (act === 'add-open') {
      closeForms();
      state.form = 'add';
      var slot = document.getElementById('pl-form-slot');
      if (slot) { slot.innerHTML = addFormHtml(); var n = slot.querySelector('input[name="name"]'); if (n) n.focus(); }
      // The new candidate lands in "All doctors": make sure it is open to see them arrive.
      if (!foldOpen('doctors')) { state.ui.folds.doctors = true; saveUi(); var df0 = document.getElementById('pl-fold-doctors'); if (df0) df0.open = true; }
      return;
    }
    if (act === 'add-save') {
      var f = b.closest('form');
      var v = function (k) { var x = f.elements[k]; return x ? String(x.value || '').trim() : ''; };
      if (!v('name')) { formErr(f, 'A name is needed.'); return; }
      var body = { name: v('name'), phone: v('phone') || null, email: v('email') || null, stage: v('stage') || 'warm', practice_name: v('practice_name') || null, status_note: v('status_note') || null, next_step: v('next_step') || null, waiting_on_owner: !!(f.elements.waiting_on_owner && f.elements.waiting_on_owner.checked) };
      post(b, '/api/ceo/pipeline/person', body).then(function (d) {
        if (!d.ok) { formErr(f, d.message || 'Could not save.'); return; }
        ATS.toast(d.message || 'Added.');
        closeForms();
        load(true);
      });
      return;
    }
    if (act === 'done-open') {
      closeForms();
      var p = person(b.getAttribute('data-id'));
      var card = ownCard(b) || (p ? revealCard(p.id) : null);
      if (!p || !card) return;
      var acts = card.querySelector('.pl-acts');
      if (acts) acts.hidden = true;
      card.insertAdjacentHTML('beforeend', doneFormHtml(p));
      var first = card.querySelector('.pl-done-form input');
      if (first) first.focus();
      return;
    }
    if (act === 'done-save') {
      var df = b.closest('form');
      var did = b.getAttribute('data-id');
      var next = df.elements.next_step ? String(df.elements.next_step.value || '').trim() : '';
      var stage = df.elements.stage ? String(df.elements.stage.value || '') : '';
      var dbody = { next_step: next || null };
      if (stage) dbody.stage = stage;
      post(b, '/api/ceo/pipeline/person/' + encodeURIComponent(did) + '/done', dbody).then(function (d) {
        if (!d.ok) { formErr(df, d.message || 'Could not save.'); return; }
        ATS.toast(d.message || 'Done.');
        closeForms();
        load(true);
      });
      return;
    }
    if (act === 'owner-open') {
      closeForms();
      var orow = b.closest('.pl-row');
      if (!orow || !root().contains(orow)) orow = revealInvoice(b.getAttribute('data-inv'));
      if (!orow) return;
      var oacts = orow.querySelector('.pl-row-acts');
      if (oacts) oacts.hidden = true;
      orow.insertAdjacentHTML('afterend', ownerFormHtml(b.getAttribute('data-inv')));
      var onote = orow.nextElementSibling && orow.nextElementSibling.querySelector('input[name="note"]');
      if (onote) onote.focus();
      return;
    }
    if (act === 'owner-save' || act === 'owner-undo') {
      var inv = b.getAttribute('data-inv');
      var of = act === 'owner-save' ? b.closest('form') : null;
      var obody = of
        ? { status: String((of.elements.status && of.elements.status.value) || 'paid_outside_xero'), note: String((of.elements.note && of.elements.note.value) || '').trim() || null }
        : { status: null, note: null };
      post(b, OWNER_STATUS + encodeURIComponent(inv) + '/owner-status', obody).then(function (d) {
        if (!d.ok) { if (of) formErr(of, d.message || 'Could not save.'); else ATS.toast('Failed: ' + (d.message || 'could not save'), 'error'); return; }
        ATS.toast(d.message || 'Saved.');
        closeForms();
        load(true);
      });
      return;
    }
    if (act === 'fc-bar') { fcSelect(b.getAttribute('data-key')); return; }
    if (act === 'fc-add-open') {
      closeForms();
      state.form = 'income';
      var fslot = document.getElementById('pl-fc-form-slot');
      if (fslot) { fslot.innerHTML = fcIncomeForm(); var fl = fslot.querySelector('input[name="label"]'); if (fl) fl.focus(); }
      return;
    }
    if (act === 'fc-income-save') {
      var inf = b.closest('form');
      var iv = function (k) { var x = inf.elements[k]; return x ? String(x.value || '').trim() : ''; };
      var amt = Number(iv('amount_inc_gst').replace(/[$,\s]/g, ''));
      if (!iv('label')) { formErr(inf, 'Say what the money is for.'); return; }
      if (!(amt > 0)) { formErr(inf, 'Enter the amount (inc GST).'); return; }
      post(b, INCOME_EXPECTATION, { label: iv('label'), from_name: iv('from_name') || null, doctor_name: iv('doctor_name') || null, amount_inc_gst: amt, expected_date: iv('expected_date') || null, confidence: iv('confidence') || 'estimated', note: iv('note') || null }).then(function (d) {
        if (!d.ok) { formErr(inf, d.message || 'Could not save.'); return; }
        ATS.toast(d.message || 'Added.');
        closeForms();
        load(true);
      });
      return;
    }
    if (act === 'fc-exp-remove') {
      post(b, INCOME_EXPECTATION, { id: b.getAttribute('data-id'), archived: true }).then(function (d) {
        if (!d.ok) { ATS.toast('Failed: ' + (d.message || 'could not save'), 'error'); return; }
        ATS.toast(d.message || 'Removed.');
        load(true);
      });
      return;
    }
    if (act === 'fc-start-save' || act === 'fc-start-clear') {
      var tr = b.closest('tr');
      var sid = b.getAttribute('data-id');
      var dateEl = tr && tr.querySelector('.pl-fc-date');
      var basisEl = tr && tr.querySelector('.pl-fc-basis');
      var sdate = act === 'fc-start-clear' ? null : (dateEl && dateEl.value) || null;
      if (act === 'fc-start-save' && !sdate) { ATS.toast('Pick a start date first (or press Clear).', 'error'); return; }
      post(b, '/api/ceo/pipeline/person/' + encodeURIComponent(sid) + EXPECTED_START, { date: sdate, basis: (basisEl && basisEl.value) || 'estimated' }).then(function (d) {
        if (!d.ok) { ATS.toast('Failed: ' + (d.message || 'could not save'), 'error'); return; }
        ATS.toast(d.message || 'Saved.');
        if (document.activeElement && root() && root().contains(document.activeElement)) document.activeElement.blur();
        load(true);
      });
      return;
    }
    // Where the doctor is in the process: the form opens under their step line.
    if (act === 'step-open') {
      closeForms();
      var stid = b.getAttribute('data-id');
      var stdoc = fcDoctor(stid);
      var strow = findIn('data-step-row', stid);
      var ststeps = (state.data && state.data.forecast && state.data.forecast.process_steps) || [];
      if (!stdoc || !strow || !ststeps.length) return;
      var stacts = strow.querySelector('.pl-step-acts');
      if (stacts) stacts.hidden = true;
      strow.insertAdjacentHTML('afterend', stepFormHtml(stdoc, ststeps));
      var stfirst = strow.nextElementSibling && strow.nextElementSibling.querySelector('select[name="step"]');
      if (stfirst) stfirst.focus();
      return;
    }
    if (act === 'step-save' || act === 'step-clear' || act === 'step-confirm') {
      var spid = b.getAttribute('data-id');
      var spf = act === 'step-save' ? b.closest('form') : null;
      var spdoc = fcDoctor(spid);
      var spcur = spdoc && spdoc.start_step;
      var spbody;
      if (act === 'step-clear') spbody = { clear: true };
      // Confirm = save the step the message check found again, as your own.
      else if (act === 'step-confirm') { if (!spcur) return; spbody = { step: spcur.key, since: spcur.since || null }; }
      else spbody = { step: String((spf.elements.step && spf.elements.step.value) || ''), since: String((spf.elements.since && spf.elements.since.value) || '').trim() || null };
      post(b, '/api/ceo/pipeline/person/' + encodeURIComponent(spid) + PROCESS_STEP, spbody).then(function (d) {
        if (!d.ok) { if (spf) formErr(spf, d.message || 'Could not save.'); else ATS.toast('Failed: ' + (d.message || 'could not save'), 'error'); return; }
        ATS.toast(act === 'step-confirm' ? 'Confirmed. ' + (d.message || '') : (d.message || 'Saved.'));
        if (spf) closeForms();
        load(true);
      });
      return;
    }
    // Payments on hold: the inline form opens under the doctor's line.
    if (act === 'hold-open') {
      closeForms();
      var hid = b.getAttribute('data-id');
      var hdoc = fcDoctor(hid);
      var hrow = findIn('data-hold-row', hid);
      if (!hdoc || !hrow) return;
      var hacts = hrow.querySelector('.pl-row-acts');
      if (hacts) hacts.hidden = true;
      hrow.insertAdjacentHTML('afterend', holdFormHtml(hdoc));
      var hfirst = hrow.nextElementSibling && hrow.nextElementSibling.querySelector('input[name="until"]');
      if (hfirst) hfirst.focus();
      return;
    }
    if (act === 'hold-save') {
      var hf = b.closest('form');
      var hv = function (k) { var x = hf.elements[k]; return x ? String(x.value || '').trim() : ''; };
      if (hv('until').length < 3) { formErr(hf, 'Say what has to happen before the payment restarts.'); return; }
      post(b, '/api/ceo/pipeline/person/' + encodeURIComponent(b.getAttribute('data-id')) + PAYMENT_HOLD, { until: hv('until'), date: hv('date') || null, agreed_with: hv('agreed_with') || null }).then(function (d) {
        if (!d.ok) { formErr(hf, d.message || 'Could not save.'); return; }
        ATS.toast(d.message || 'Saved.');
        closeForms();
        load(true);
      });
      return;
    }
    if (act === 'hold-remove' || act === 'hold-confirm') {
      var rid = b.getAttribute('data-id');
      var rdoc = fcDoctor(rid);
      var rh = rdoc && rdoc.payment_hold;
      // Confirm = save the hold the message check found again, as your own.
      if (act === 'hold-confirm' && !rh) return;
      var rbody = act === 'hold-remove' ? { clear: true } : { until: rh.until, date: rh.date || null, agreed_with: rh.agreed_with || null, note: rh.note || null };
      post(b, '/api/ceo/pipeline/person/' + encodeURIComponent(rid) + PAYMENT_HOLD, rbody).then(function (d) {
        if (!d.ok) { ATS.toast('Failed: ' + (d.message || 'could not save'), 'error'); return; }
        ATS.toast(act === 'hold-confirm' ? 'Confirmed. ' + (d.message || '') : (d.message || 'Removed.'));
        load(true);
      });
      return;
    }
    // Which doctor an invoice is for: the inline form opens under the line.
    if (act === 'doc-open') {
      closeForms();
      var drow = b.closest('.pl-row');
      if (!drow || !root().contains(drow)) return;
      var dacts = drow.querySelector('.pl-row-acts');
      if (dacts) dacts.hidden = true;
      drow.insertAdjacentHTML('afterend', docFormHtml(b.getAttribute('data-inv'), b.getAttribute('data-person') || ''));
      var dfirst = drow.nextElementSibling && drow.nextElementSibling.querySelector('select[name="person_id"]');
      if (dfirst) dfirst.focus();
      return;
    }
    if (act === 'doc-save' || act === 'doc-confirm' || act === 'doc-clear') {
      var dinv = b.getAttribute('data-inv');
      var dform = b.closest('form');
      var dbody2;
      if (act === 'doc-clear') dbody2 = { clear: true };
      else if (act === 'doc-confirm') dbody2 = { person_id: b.getAttribute('data-person') };
      else {
        var dname = String((dform.elements.name && dform.elements.name.value) || '').trim();
        var dpick = String((dform.elements.person_id && dform.elements.person_id.value) || '');
        if (!dname && !dpick) { formErr(dform, 'Pick the doctor, or type their name.'); return; }
        dbody2 = dname ? { name: dname, practice: String((dform.elements.practice && dform.elements.practice.value) || '').trim() || null } : { person_id: dpick };
      }
      if (!dinv) return;
      post(b, OWNER_STATUS + encodeURIComponent(dinv) + INVOICE_DOCTOR, dbody2).then(function (d) {
        if (!d.ok) { if (dform) formErr(dform, d.message || 'Could not save.'); else ATS.toast('Failed: ' + (d.message || 'could not save'), 'error'); return; }
        ATS.toast(act === 'doc-confirm' ? 'Confirmed. ' + (d.message || '') : (d.message || 'Saved.'));
        if (dform) closeForms();
        load(true);
      });
      return;
    }
    if (act === 'banner-close') { state.xeroBanner = null; render(); return; }
    if (act === 'xero-sync') {
      if (state.syncing) return;
      state.syncing = true;
      render();
      ATS.api('/api/ceo/xero/sync', { method: 'POST', body: {} }).then(function (d) {
        state.syncing = false;
        if (!d || !d.ok) ATS.toast('Xero sync failed: ' + ((d && (d.message || d.error)) || 'network error'), 'error');
        else ATS.toast(d.message || 'Xero synced.');
        load(true);
      });
      return;
    }
    // Read email, WhatsApp and Zoom again now (the same job the 12-hourly cron
    // runs). One press checks as many doctors as fit in a minute.
    if (act === 'live-refresh') {
      if (state.refreshing) return;
      state.refreshing = true;
      render();
      ATS.api('/api/ceo/pipeline/refresh-now', { method: 'POST', body: {} }).then(function (d) {
        state.refreshing = false;
        if (!d || !d.ok) ATS.toast('Could not check messages: ' + ((d && (d.message || d.error)) || 'network error'), 'error');
        else ATS.toast(d.message || 'Checked.');
        load(true);
      });
      return;
    }
    if (act === 'find-confirm') {
      // Confirming is not just a flag: it creates the placement and sends the
      // real "placement secured" emails, so the owner says yes twice.
      closeForms();
      var fc = ownCard(b) || revealCard(b.getAttribute('data-id'));
      if (!fc) return;
      var fa = fc.querySelector('.pl-acts');
      if (fa) fa.hidden = true;
      fc.insertAdjacentHTML('beforeend', '<form class="pl-form pl-confirm-form" data-pl-form="confirm"><div class="pl-why">This creates the placement in the app and emails the doctor and practice.</div>' +
        '<div class="pl-btn-row">' + btn('Yes, confirm', 'find-confirm-yes', 'pl-sm pl-good', 'data-gm="' + escAttr(b.getAttribute('data-gm')) + '"') + btn('Cancel', 'form-cancel', 'pl-sm pl-ghost') + '<span class="pl-form-err"></span></div></form>');
      return;
    }
    if (act === 'find-confirm-yes' || act === 'find-dismiss') {
      var gm = b.getAttribute('data-gm');
      var kind = act === 'find-confirm-yes' ? 'confirm' : 'dismiss';
      var cf = b.closest('form');
      post(b, '/api/ceo/pipeline/email-find/' + encodeURIComponent(gm) + '/' + kind, {}).then(function (d) {
        var msg = d.message || (d.ok ? (kind === 'confirm' ? 'Confirmed.' : 'Dismissed.') : (d.status ? 'HTTP ' + d.status : 'network error'));
        if (!d.ok) { if (cf) formErr(cf, msg); else ATS.toast('Failed: ' + msg, 'error'); return; }
        if (cf) cf.innerHTML = '<div class="pl-note">' + esc(msg) + '</div>';
        ATS.toast(msg);
        setTimeout(function () { closeForms(); load(true); }, cf ? 2500 : 0);
      });
      return;
    }
    if (act === 'import-pick') {
      var input = document.getElementById('pl-file');
      if (input) { input.value = ''; input.click(); }
      return;
    }
  }
  function onSubmit(e) {
    var f = e.target.closest && e.target.closest('.pl-form');
    if (!f || !root() || !root().contains(f)) return;
    e.preventDefault();
    var save = f.querySelector('[data-pl-act="add-save"],[data-pl-act="done-save"],[data-pl-act="find-confirm-yes"],[data-pl-act="owner-save"],[data-pl-act="fc-income-save"],[data-pl-act="hold-save"],[data-pl-act="doc-save"],[data-pl-act="contact-save"],[data-pl-act="step-save"]');
    if (save) save.click();
  }
  function onKey(e) {
    var bar = e.target.closest && e.target.closest('[data-pl-act="fc-bar"]');
    if (bar && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); fcSelect(bar.getAttribute('data-key')); return; }
    if (e.key !== 'Escape') return;
    var f = e.target.closest && e.target.closest('.pl-form');
    if (f && root() && root().contains(f)) closeForms();
  }
  function onChange(e) {
    var input = e.target;
    if (!input || input.id !== 'pl-file' || !input.files || !input.files[0]) return;
    var file = input.files[0];
    state.importMsg = 'Reading ' + file.name + '…';
    render();
    var reader = new FileReader();
    reader.onerror = function () { state.importMsg = 'Could not read that file.'; render(); };
    reader.onload = function () {
      var json;
      try { json = JSON.parse(String(reader.result || '')); } catch (err) { state.importMsg = 'That file is not JSON. Pick the WhatsApp export (.json).'; render(); return; }
      if (!json || !Array.isArray(json.chats)) { state.importMsg = 'That file is not a WhatsApp export (no chats in it).'; render(); return; }
      state.importMsg = 'Uploading ' + json.chats.length + ' chats…';
      render();
      ATS.api('/api/ceo/pipeline/whatsapp-import', { method: 'POST', body: json }).then(function (d) {
        if (!d || !d.ok) { state.importMsg = 'Upload failed: ' + ((d && (d.message || d.error)) || 'network error'); render(); return; }
        state.importMsg = 'WhatsApp export uploaded: ' + (d.created || 0) + ' new, ' + (d.updated || 0) + ' updated, ' + (d.skipped || 0) + ' skipped' + (d.unchanged ? ', ' + d.unchanged + ' unchanged' : '') + '.';
        load(true);
      });
    };
    reader.readAsText(file);
  }
  // Remember every fold and stage the owner opens or closes.
  function onToggle(e) {
    var t = e.target;
    var el = root();
    if (!t || t.tagName !== 'DETAILS' || !el || !el.contains(t)) return;
    var fold = t.getAttribute('data-pl-fold');
    var stage = t.getAttribute('data-pl-stage');
    if (fold) {
      if (foldOpen(fold) !== t.open) { state.ui.folds[fold] = t.open; saveUi(); }
    } else if (stage) {
      if (stageOpen(stage) !== t.open) { state.ui.stages[stage] = t.open; saveUi(); }
    } else return;
    // A form folded out of sight would hold every later redraw: close it.
    if (!t.open && t.querySelector('.pl-form')) closeForms();
  }
  var wired = false;
  function ensureWired(el) {
    if (wired) return;
    wired = true;
    el.addEventListener('click', onClick);
    // The home section's buttons carry the same data-pl-act attributes, so a
    // click there runs this same handler.
    var home = document.getElementById(HOME_ID);
    if (home) home.addEventListener('click', onClick);
    // <details> toggle does not bubble, so it is caught on the way down.
    el.addEventListener('toggle', onToggle, true);
    el.addEventListener('submit', onSubmit);
    el.addEventListener('keydown', onKey);
    el.addEventListener('change', onChange);
    // Hover or keyboard focus on a forecast bar lists what is in it (tap = click).
    el.addEventListener('mouseover', function (e) { var g = e.target.closest && e.target.closest('[data-pl-act="fc-bar"]'); if (g) fcSelect(g.getAttribute('data-key')); });
    el.addEventListener('focusin', function (e) { var g = e.target.closest && e.target.closest('[data-pl-act="fc-bar"]'); if (g) fcSelect(g.getAttribute('data-key')); });
    // A poll that arrived while a date was being picked draws once focus leaves.
    el.addEventListener('focusout', function () {
      setTimeout(function () {
        if (formOpen()) return;
        if (state.pendingRender) render(); else publish('release');
      }, 0);
    });
  }
})();
