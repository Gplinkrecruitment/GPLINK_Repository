/* ============================================================================
 * ceo-home.js — the top of the CEO dashboard Overview tab (2026-12-09).
 * Loaded by pages/ceo-dashboard.html AFTER /js/ceo-overview.js and
 * /js/ceo-pipeline.js.
 *
 * One sentence, then "Do today" (everything waiting on the owner, merged into
 * one list) beside three small cards: Money, Doctors, "Is everything running?".
 *
 * This file is a VIEW. It makes no requests and runs no timers of its own:
 *   - the numbers come from window.CeoOverview and window.CeoPipeline, which
 *     announce every load with 'gp-ceo-overview-data' / 'gp-ceo-pipeline-data';
 *   - every action button carries the data-ov-act / data-pl-act attribute the
 *     owning module already understands, and both modules listen on #homeRoot,
 *     so a click here runs exactly the code a click further down the page runs.
 * The only clicks handled here are the "take me there" ones (data-hm-act),
 * which open a fold below and scroll to it.
 *
 * Halekulani is the owner's family practice: its invoices count in the money
 * totals but are never listed as something to chase.
 * Every class is hm-* (the owner's blocker hides some other prefixes).
 * ========================================================================== */
(function () {
  'use strict';

  var ATS = window.ATS;
  if (!ATS) return;

  var ROOT_ID = 'homeRoot';
  var OPS_ID = 'hmOpsFold';
  var OPS_KEY = 'gp_hm_ops';
  var OVERVIEW_EVENT = 'gp-ceo-overview-data';
  var PIPELINE_EVENT = 'gp-ceo-pipeline-data';
  var STAGE_WEIGHT = { started: 6, visa: 5, signed: 4, matched: 3, consult: 2, warm: 1 };
  var FAMILY_RE = /halekulani/i;
  var INVOICE_STATES = ['overdue', 'decide', 'check', 'not_invoiced'];
  var INVOICE_VERB = { overdue: 'Chase payment', decide: 'Decide', check: 'Check in Xero', not_invoiced: 'Raise invoice' };
  var FEEDS = ['live_refresh', 'whatsapp_export', 'email_scan', 'xero', 'doubletick'];

  var state = { last: '', pending: false };

  function root() { return document.getElementById(ROOT_ID); }
  function esc(s) { return ATS.esc(s); }
  function escAttr(s) { return ATS.escAttr(s); }
  function OV() { return window.CeoOverview || null; }
  function PL() { return window.CeoPipeline || null; }
  function money(n) { return '$' + Math.round(Number(n) || 0).toLocaleString('en-AU'); }
  function moneyShort(n) {
    n = Number(n) || 0;
    if (n >= 1000) return '$' + (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, '') + 'k';
    return '$' + Math.round(n);
  }
  function reducedMotion() { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } }

  /* ---------- buttons: same attributes as the owning module, home styling ---------- */
  function toneCls(tone) { return tone === 'primary' ? ' hm-primary' : tone === 'ghost' ? ' hm-ghost' : ''; }
  function linkBtn(label, href, tone, sameTab) {
    return '<a class="hm-btn' + toneCls(tone) + '" href="' + escAttr(href) + '"' + (sameTab ? '' : ' target="_blank" rel="noopener"') + '>' + label + (sameTab ? '' : ' <span class="hm-ext" aria-hidden="true">↗</span>') + '</a>';
  }
  function ovBtn(a, tone) {
    if (a.href) return linkBtn(a.label, a.href, tone);
    return '<button type="button" class="hm-btn' + toneCls(tone) + '" data-ov-act="' + escAttr(a.act) + '"' + (a.attrs ? ' ' + a.attrs : '') + '>' + a.label + '</button>';
  }
  function plBtn(label, act, tone, attrs) {
    return '<button type="button" class="hm-btn' + toneCls(tone) + '" data-pl-act="' + escAttr(act) + '"' + (attrs ? ' ' + attrs : '') + '>' + label + '</button>';
  }
  function goBtn(label, where, cls, attrs) {
    return '<button type="button" class="' + cls + '" data-hm-act="' + where + '"' + (attrs ? ' ' + attrs : '') + '>' + label + '</button>';
  }

  /* ---------- which parts are known ---------- */
  function partState(api) {
    if (!api) return 'missing';
    if (api.data()) return 'ok';
    if (api.loading()) return 'loading';
    if (api.error()) return 'error';
    return 'loading';
  }
  // A part that has not arrived (or failed) says so in place; Retry is the owning module's own retry.
  function partHtml(which, st, label) {
    if (st === 'ok') return '';
    if (st === 'loading') return '<div class="hm-part"><span class="hm-skel-line" aria-hidden="true"></span>Loading ' + esc(label) + '…</div>';
    var retry = st === 'missing' ? ''
      : which === 'ov' ? '<button type="button" class="hm-btn" data-ov-act="retry">Retry</button>'
        : '<button type="button" class="hm-btn" data-pl-act="retry">Retry</button>';
    return '<div class="hm-part hm-part-bad">Could not load this part (' + esc(label) + '). ' + retry + '</div>';
  }

  /* ---------- Do today ---------- */
  function rowHtml(o) {
    var op = o.open || null;
    var openAttrs = op ? ' data-ov-open="' + escAttr(op.kind) + '"' + (op.attrs ? ' ' + op.attrs : '') + ' title="' + escAttr(op.hint || 'Open') + '"' : '';
    return '<li class="hm-row ' + (o.tone === 'amber' ? 'hm-amber' : 'hm-red') + '"><span class="hm-dot" aria-hidden="true"></span>' +
      '<div class="hm-row-main' + (op ? ' hm-clickable' : '') + '"' + openAttrs + '><div class="hm-who">' + esc(o.who) + (o.tag ? ' <span class="hm-tag">' + esc(o.tag) + '</span>' : '') + '</div>' +
      (o.what ? '<div class="hm-what">' + esc(o.what) + '</div>' : '') + '</div>' +
      '<div class="hm-btns">' + o.btns + '</div></li>';
  }
  // Today's "Needs you" rows, with the buttons they have on the Overview.
  function needRows(items) {
    return items.map(function (it) {
      var mainGiven = false;
      var btns = (it.acts || []).map(function (a) {
        var tone = a.tone || '';
        if (!mainGiven && tone !== 'ghost') { tone = 'primary'; mainGiven = true; }
        return ovBtn(a, tone);
      }).join('');
      return rowHtml({ tone: 'red', who: it.who, tag: it.tag, what: it.what, open: it.open, btns: btns });
    });
  }
  function stageNames(d) {
    var out = {};
    (d.stages || []).forEach(function (s) { out[s.k] = s.l; });
    return out;
  }
  function byStage(a, b) {
    return ((STAGE_WEIGHT[b.stage] || 0) - (STAGE_WEIGHT[a.stage] || 0)) || ((Number(b.heat) || 0) - (Number(a.heat) || 0));
  }
  // A doctor row: the next-step button, then Done (or Confirm and Dismiss when
  // an email find is waiting), exactly as on their row in "All doctors".
  function personRow(p, tone, names) {
    var pl = PL();
    var id = escAttr(p.id);
    // With the assistant on, the next step is drafted for approval and the
    // chat, thread or candidate page keeps its own small button (as on the board).
    var helped = !!(pl.assistFor && pl.assistFor(p));
    var btns = plBtn(esc(p.next || 'Open'), 'open', tone === 'red' ? 'primary' : '', 'data-id="' + id + '" title="' + escAttr(helped ? 'The assistant drafts this for you to approve' : pl.openLabel(p)) + '"');
    if (helped && p.open && p.open.kind && p.open.kind !== 'none') btns += plBtn(p.open.kind === 'app' ? 'Open candidate' : p.open.kind === 'gmail' ? 'Open email' : 'Open chat', 'open-chat', 'ghost', 'data-id="' + id + '" title="' + escAttr(pl.openLabel(p)) + '"');
    if (p.find && p.find.gmail_message_id) {
      var g = escAttr(p.find.gmail_message_id);
      btns += plBtn('Confirm', 'find-confirm', '', 'data-id="' + id + '" data-gm="' + g + '"') + plBtn('Dismiss', 'find-dismiss', 'ghost', 'data-gm="' + g + '"');
    } else {
      btns += plBtn('Done', 'done-open', 'ghost', 'data-id="' + id + '"');
    }
    return rowHtml({ tone: tone, who: p.name, tag: (names[p.stage] || '') + (p.practice ? ', ' + p.practice : ''), what: p.wait || p.status || (tone === 'red' ? 'Waiting on you' : 'Stuck'), btns: btns });
  }
  function practiceOf(d, i) {
    var people = Array.isArray(d.people) ? d.people : [];
    for (var n = 0; n < people.length; n++) {
      if (i.person_id && (people[n].id === i.person_id || people[n].row_id === i.person_id)) return people[n].practice || '';
    }
    return '';
  }
  // Halekulani (the owner's family practice) is never something to chase.
  function isFamily(d, i) { return FAMILY_RE.test(practiceOf(d, i) + ' ' + (i.practice || '')); }
  function invoicesToChase(d) {
    return (Array.isArray(d.invoices) ? d.invoices : []).filter(function (i) { return INVOICE_STATES.indexOf(i.state) !== -1 && !isFamily(d, i); });
  }
  function familyOverdue(d) {
    return (Array.isArray(d.invoices) ? d.invoices : []).reduce(function (t, i) { return t + (i.state === 'overdue' && isFamily(d, i) ? (Number(i.amount) || 0) : 0); }, 0);
  }
  function invoiceRow(i) {
    var pl = PL();
    var url = i.state === 'not_invoiced' ? pl.xeroHome : (i.url || pl.xeroHome);
    // An overdue invoice that is really owed and not on hold: the assistant drafts the chase.
    var chase = i.state === 'overdue' && !!(pl.assistOn && pl.assistOn()) && pl.xeroUnpaid(i) && !i.hold;
    var btns = chase ? plBtn('Chase payment', 'assist-invoice', 'primary', 'data-inv="' + escAttr(i.id) + '" title="The assistant drafts the email for you to approve"') + linkBtn('Xero', url, 'ghost')
      : linkBtn(INVOICE_VERB[i.state] || 'Open', url, 'primary');
    if (pl.xeroUnpaid(i)) btns += plBtn('Paid outside Xero', 'owner-open', 'ghost', 'data-inv="' + escAttr(i.id) + '"');
    var what = i.state === 'overdue' ? (i.days != null ? 'Overdue by ' + i.days + ' days' : 'Overdue') + (i.note ? '. ' + i.note : '')
      : i.state === 'check' ? 'Not sure if this was paid' + (i.last ? '. ' + i.last : '')
        : i.state === 'not_invoiced' ? 'Signed, no invoice raised yet'
          : (i.note || i.last || 'Needs a decision');
    return rowHtml({ tone: 'red', who: (i.number || 'No invoice yet') + (i.amount != null ? ' ' + money(i.amount) : ''), tag: [i.practice || i.who, i.doctor].filter(Boolean).join(', '), what: what, btns: btns });
  }
  function collect() {
    var ov = OV(), pl = PL();
    var od = ov && ov.data(), pd = pl && pl.data();
    var out = { ovState: partState(ov), plState: partState(pl), od: od, pd: pd, needs: [], red: [], amber: [], invoices: [] };
    if (od) out.needs = ov.needs();
    if (pd) {
      var people = Array.isArray(pd.people) ? pd.people : [];
      out.red = people.filter(function (p) { return p.flag === 'red'; }).sort(byStage);
      out.amber = people.filter(function (p) { return p.flag === 'amber'; }).sort(byStage);
      out.invoices = invoicesToChase(pd);
    }
    out.count = out.needs.length + out.red.length + out.invoices.length;
    return out;
  }
  function todayHtml(c) {
    var names = c.pd ? stageNames(c.pd) : {};
    var rows = needRows(c.needs)
      .concat(c.red.map(function (p) { return personRow(p, 'red', names); }))
      .concat(c.invoices.map(invoiceRow));
    var stuck = c.amber.map(function (p) { return personRow(p, 'amber', names); });
    var allKnown = c.ovState === 'ok' && c.plState === 'ok';
    var body = rows.length ? '<ul class="hm-list">' + rows.join('') + '</ul>'
      : allKnown ? '<p class="hm-empty">Nothing is waiting on you right now.</p>' : '';
    return '<section class="hm-card hm-today"><h3>Do today<span class="hm-n">' + (allKnown || rows.length ? c.count : '') + '</span></h3>' +
      '<p class="hm-sub">Someone is waiting on you. Furthest-along doctors first.</p>' + body +
      partHtml('ov', c.ovState, 'lead replies, contracts and escalations') +
      partHtml('pl', c.plState, 'doctors and invoices') +
      (stuck.length ? '<div class="hm-more"><h4>Stuck, nudge when you can</h4><ul class="hm-list">' + stuck.join('') + '</ul></div>' : '') +
      '</section>';
  }

  /* ---------- the one sentence ---------- */
  function briefHtml(c) {
    var parts = [];
    var allKnown = c.ovState === 'ok' && c.plState === 'ok';
    if (c.count) parts.push('<span class="hm-r">' + c.count + (c.count === 1 ? ' thing is' : ' things are') + ' waiting on you.</span>');
    else if (allKnown) parts.push('<span class="hm-g">Nothing is waiting on you.</span>');
    if (c.pd) {
      var m = c.pd.money || {};
      var aw = m.awaiting || {};
      if (m.connected) {
        var s = '<b>' + esc(money(aw.total)) + '</b> is owed or on its way';
        if (m.overdue > 0) {
          var fam = familyOverdue(c.pd);
          s += ', of which <b>' + esc(money(m.overdue)) + '</b> is overdue' + (fam > 0 ? (fam >= m.overdue ? ' (all Halekulani)' : ' (' + esc(money(fam)) + ' of it Halekulani)') : '');
        } else s += ', none of it overdue';
        parts.push(s + '.');
      } else parts.push('Xero is not connected, so money is not shown.');
      var people = Array.isArray(c.pd.people) ? c.pd.people : [];
      var far = people.filter(function (p) { return p.stage === 'signed' || p.stage === 'visa'; }).length;
      parts.push('<b>' + people.length + '</b> ' + (people.length === 1 ? 'doctor is' : 'doctors are') + ' live, <b>' + far + '</b> of them signed or at visa.');
    }
    if (!parts.length) return '';
    return '<p class="hm-brief">' + parts.join(' ') + '</p>';
  }
  function dateLabel(c) {
    var src = c.pd || c.od || {};
    var when = new Date(src.now || Date.now());
    if (isNaN(when.getTime())) when = new Date();
    try { return when.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: src.tz || undefined }); } catch (e) { return when.toDateString(); }
  }

  /* ---------- Money ---------- */
  function moneyHtml(c) {
    var open = '<section class="hm-card hm-money"><h3>Money</h3>';
    if (!c.pd) return open + partHtml('pl', c.plState, 'money') + '</section>';
    var pl = PL();
    var m = c.pd.money || {};
    var f = c.pd.forecast || {};
    if (!m.connected) {
      return open + '<p class="hm-sub">Xero is not connected, so what you are owed cannot be shown yet.</p>' +
        '<div class="hm-btns">' + linkBtn('Connect Xero', pl.xeroConnect, 'primary', true) + '</div></section>';
    }
    var aw = m.awaiting || {};
    var overdue = Number(m.overdue) || 0;
    var fam = familyOverdue(c.pd);
    var segs = [
      { l: 'Overdue' + (fam > 0 ? ', ' + (fam >= overdue ? 'all' : money(fam)) + ' Halekulani' : ''), v: overdue, k: 'hm-seg-red' },
      { l: 'Invoiced, not due yet', v: Math.max(0, (Number(aw.invoiced) || 0) - overdue), k: 'hm-seg-amber' },
      { l: 'Due when doctors start', v: Number(aw.on_start) || 0, k: 'hm-seg-blue' }
    ].filter(function (s) { return s.v > 0; });
    var stack = segs.length ? '<div class="hm-stack" role="img" aria-label="' + escAttr(segs.map(function (s) { return s.l + ' ' + money(s.v); }).join(', ')) + '">' +
      segs.map(function (s) { return '<i class="' + s.k + '" style="flex:' + Math.round(s.v) + '"></i>'; }).join('') + '</div>' +
      '<ul class="hm-legend">' + segs.map(function (s) { return '<li><i class="' + s.k + '"></i><span>' + esc(s.l) + '</span><b>' + esc(money(s.v)) + '</b></li>'; }).join('') + '</ul>' : '';
    var months = (f.buckets || []).filter(function (b) { return /^\d{4}-\d{2}$/.test(String(b.key)); });
    var max = Math.max.apply(null, months.map(function (b) { return Number(b.total) || 0; }).concat([1]));
    var bars = months.length ? '<div class="hm-months" role="img" aria-label="Expected income by month">' + months.map(function (b) {
      var v = Number(b.total) || 0;
      return '<div class="hm-mb" title="' + escAttr(b.label + ' ' + b.year + ': ' + money(v)) + '"><span class="hm-mv">' + (v ? esc(moneyShort(v)) : '') + '</span><i style="height:' + Math.round(v / max * 100) + '%"></i><span class="hm-ml">' + esc(b.label) + '</span></div>';
    }).join('') + '</div>' : '';
    var T = f.totals || {};
    return open + '<div class="hm-big">' + esc(money(aw.total)) + '</div><p class="hm-sub">owed to you or on its way</p>' + stack + bars +
      '<p class="hm-note">Expected in the next 3 months: <b>' + esc(money(T.next_3_months)) + '</b>. Next 12 months: <b>' + esc(money(T.next_12_months)) + '</b>.</p>' +
      goBtn('See the detail', 'money', 'hm-link') + '</section>';
  }

  /* ---------- Doctors ---------- */
  function doctorsHtml(c) {
    if (!c.pd) return '<section class="hm-card"><h3>Doctors</h3>' + partHtml('pl', c.plState, 'doctors') + '</section>';
    var people = Array.isArray(c.pd.people) ? c.pd.people : [];
    var stages = c.pd.stages || [];
    var counts = stages.map(function (s) { return people.filter(function (p) { return p.stage === s.k; }); });
    var max = Math.max.apply(null, counts.map(function (ps) { return ps.length; }).concat([1]));
    var rows = stages.map(function (s, i) {
      var n = counts[i].length;
      var r = counts[i].filter(function (p) { return p.flag === 'red'; }).length;
      return '<li>' + goBtn('<span class="hm-fl">' + esc(s.l) + '</span><span class="hm-fb"><i style="width:' + Math.max(n ? 6 : 0, Math.round(n / max * 100)) + '%"></i></span><b>' + n + '</b><em>' + (r ? r + (r === 1 ? ' needs you' : ' need you') : '') + '</em>',
        'stage', 'hm-stage', 'data-stage="' + escAttr(s.k) + '" title="' + escAttr('Show ' + s.l + ' in All doctors') + '"') + '</li>';
    }).join('');
    return '<section class="hm-card"><h3>Doctors<span class="hm-n">' + people.length + '</span></h3><p class="hm-sub">How many are at each step.</p><ul class="hm-fun">' + rows + '</ul></section>';
  }

  /* ---------- Is everything running? ---------- */
  function dotCls(st) { return st === 'red' ? 'hm-red' : st === 'amber' ? 'hm-amber' : st === 'green' ? 'hm-ok' : 'hm-off'; }
  function systemsHtml(c) {
    var lines = '';
    if (c.od) {
      lines += OV().status().map(function (s) {
        var loud = s.st === 'red' || s.st === 'amber';
        // headline and detail arrive HTML-escaped from the Overview module.
        return '<li class="hm-sys ' + dotCls(s.st) + '"><span class="hm-dot" aria-hidden="true"></span><div class="hm-sys-main">' +
          '<div class="hm-sys-top">' + goBtn(esc(s.title), 'ops', 'hm-sys-name', 'title="Show this under Leads, ads and operations"') + '<span class="hm-sys-v">' + (s.headline || '') + '</span></div>' +
          (loud && s.detail ? '<div class="hm-sys-d">' + s.detail + '</div>' : '') +
          (loud && s.acts && s.acts.length ? '<div class="hm-btns">' + s.acts.map(function (a) { return ovBtn(a, a.tone || ''); }).join('') + '</div>' : '') +
          '</div></li>';
      }).join('');
    }
    if (c.pd) {
      var fr = c.pd.freshness || {};
      lines += FEEDS.map(function (k) { return fr[k]; }).filter(Boolean).map(function (x) {
        var cls = x.state === 'ok' ? 'hm-ok' : x.state === 'stale' || x.state === 'error' ? 'hm-amber' : 'hm-off';
        return '<li class="hm-sys ' + cls + '"><span class="hm-dot" aria-hidden="true"></span><div class="hm-sys-main"><span class="hm-sys-feed">' + esc(String(x.label || '').split(' · ')[0]) + '</span></div></li>';
      }).join('');
    }
    return '<section class="hm-card"><h3>Is everything running?</h3><p class="hm-sub">Green means leave it alone.</p>' +
      (lines ? '<ul class="hm-lights">' + lines + '</ul>' : '') +
      partHtml('ov', c.ovState, 'ads, Hayley, consults and registration') +
      partHtml('pl', c.plState, 'message and Xero checks') + '</section>';
  }

  /* ---------- the page ---------- */
  function skeletonHtml() {
    return '<div class="hm-wrap" aria-busy="true"><div class="hm-top"><h2>Overview</h2></div>' +
      '<div class="hm-skel hm-skel-brief"></div><div class="hm-grid"><div class="hm-skel hm-skel-tall"></div><div class="hm-rail"><div class="hm-skel"></div><div class="hm-skel"></div></div></div></div>';
  }
  function build() {
    var c = collect();
    var nothingYet = !c.od && !c.pd && c.ovState !== 'error' && c.plState !== 'error' && c.ovState !== 'missing' && c.plState !== 'missing';
    if (nothingYet) return skeletonHtml();
    return '<div class="hm-wrap"><div class="hm-top"><h2>Overview</h2><span class="hm-date">' + esc(dateLabel(c)) + '</span></div>' +
      briefHtml(c) +
      '<div class="hm-grid">' + todayHtml(c) + '<div class="hm-rail">' + moneyHtml(c) + doctorsHtml(c) + systemsHtml(c) + '</div></div></div>';
  }
  // While the owner has a form open further down (or is typing in it), the
  // board holds its redraw; the home holds too, and catches up on the next event.
  function draw() {
    var el = root();
    if (!el) return;
    var pl = PL();
    var held = false;
    try { held = !!(pl && pl.holding && pl.holding()); } catch (e) { held = false; }
    if (held && el.firstChild) { state.pending = true; return; }
    state.pending = false;
    var html;
    try { html = build(); } catch (e) {
      console.error('[home] draw failed', e);
      html = '<div class="hm-wrap"><div class="hm-top"><h2>Overview</h2></div><div class="hm-part hm-part-bad">Could not draw this part. Everything below still works.</div></div>';
    }
    if (html === state.last && el.firstChild) return; // nothing changed: keep focus and hover where they are
    // Keep the keyboard where it was when the list redraws under it.
    var focusAt = -1;
    var sel = 'button, a[href]';
    if (document.activeElement && el.contains(document.activeElement)) focusAt = Array.prototype.indexOf.call(el.querySelectorAll(sel), document.activeElement);
    el.innerHTML = html;
    state.last = html;
    if (focusAt >= 0) {
      var again = el.querySelectorAll(sel)[focusAt];
      if (again) { try { again.focus({ preventScroll: true }); } catch (e) { /* older browsers */ } }
    }
  }

  /* ---------- "take me there" clicks ---------- */
  function opsFold() { return document.getElementById(OPS_ID); }
  function showOps() {
    var f = opsFold();
    if (!f) return;
    f.open = true;
    try { f.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' }); } catch (e) { f.scrollIntoView(); }
  }
  function onClick(e) {
    var b = e.target.closest ? e.target.closest('[data-hm-act]') : null;
    if (!b) return;
    var where = b.getAttribute('data-hm-act');
    var pl = PL();
    if (where === 'ops') return showOps();
    if (!pl || !pl.show) return;
    if (where === 'money') return pl.show('money');
    if (where === 'stage') return pl.show('doctors', b.getAttribute('data-stage'));
    if (where === 'doctors') return pl.show('doctors');
  }

  function init() {
    var el = root();
    if (!el) return;
    el.addEventListener('click', onClick);
    document.addEventListener(OVERVIEW_EVENT, draw);
    document.addEventListener(PIPELINE_EVENT, draw);
    // "Leads, ads and operations" (the fold around #overviewRoot) remembers whether it was left open.
    var f = opsFold();
    if (f) {
      try { if (localStorage.getItem(OPS_KEY) === '1') f.open = true; } catch (e) { /* ignore */ }
      f.addEventListener('toggle', function () { try { localStorage.setItem(OPS_KEY, f.open ? '1' : '0'); } catch (e) { /* ignore */ } });
    }
    draw();
  }
  init();
})();
