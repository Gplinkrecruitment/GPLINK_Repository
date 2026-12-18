/* ============================================================================
 * ceo-ats-offapp.js — "Doctors not on the app" (off-app practice matches).
 * Loaded by pages/ceo-dashboard.html AFTER /js/ceo-ats-shared.js (window.ATS)
 * and BEFORE the modules that call it (ceo-ats-matching.js, ceo-ats-leads.js).
 *
 * Staff match a doctor who has NO app account (usually a lead from the ads) to
 * up to five open jobs. The server makes one private link per practice; the
 * doctor opens the practice page (name and website shown) and taps Accept or Not for me. On
 * Accept the server creates their account and they join the normal pipeline.
 *
 * Three surfaces, all drawn here:
 *   1. the match modal   — ATSOffapp.openMatchModal(prefill)
 *   2. the panel         — ATSOffapp.renderPanel(container)   (Matching tab)
 *   3. the lead section  — ATSOffapp.leadSectionHtml(lead) + mountLeadSections()
 *
 * Data: POST/GET /api/ats/offapp-matches, POST /api/ats/offapp-matches/action,
 * and the Jobs tab's own GET /api/ats/jobs?status=open for the job picker.
 *
 * LISTENERS: the Matching panel and the lead drawer are persistent / repainted
 * many times, so NOTHING here is wired per render. wire() attaches one click,
 * one input and one keydown listener to `document`, once, guarded by `wired`;
 * every control is an HTML string carrying data-offapp-act. Wiring per render
 * is the bug that made one click fire 2/4/8 POSTs elsewhere on this dashboard.
 * ========================================================================== */
(function () {
  'use strict';

  var A = window.ATS;
  if (!A) return;

  var MAX_JOBS = 5;
  var NOTE_MAX = 300;
  var LIST_PATH = '/api/ats/offapp-matches';
  var ACTION_PATH = '/api/ats/offapp-matches/action';
  var JOBS_PATH = '/api/ats/jobs?status=open';
  var COLLAPSE_KEY = 'atsOffappCollapsed';
  var PANEL_STALE_MS = 4000;

  /* =====================================================================
   *  PURE HELPERS (no DOM) — exported for tests/ceo-offapp-matches-ui.test.js
   * ===================================================================== */

  function str(v) { return String(v == null ? '' : v).trim(); }

  function isValidEmail(v) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(str(v));
  }

  // Dates are VIEWER-LOCAL on this dashboard (the owner travels): never pass a
  // timeZone option here.
  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }
  // The ONE exception: the day a link closes. The link closes at the end of a
  // UTC day and the doctor's email and page both print that UTC date, so staff
  // must read the same date the doctor does, wherever staff are.
  function fmtExpiryDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  // "CV on file" / "CV not checked" / "No CV yet" for a doctor who said yes.
  function cvTagHtml(m) {
    if (!m || str(m.status) !== 'accepted') return '';
    if (m.cvOnFile !== true) return '<div class="ats-offapp-cv ats-offapp-cv-none">No CV yet</div>';
    if (m.cvChecked === false) return '<div class="ats-offapp-cv ats-offapp-cv-warn" title="We could not check this CV automatically. Read it before you send it on.">CV not checked</div>';
    return '<div class="ats-offapp-cv ats-offapp-cv-ok">CV on file</div>';
  }
  function fmtWhen(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  }

  // One status per match, in the owner's words. `key` drives the pill colour,
  // the filter chips and which row buttons appear.
  //   sent      — link is live, the doctor has not opened it
  //   opened    — still waiting, but first_viewed_at is set
  //   expired   — "Timed out" (server status, or a 'sent' row past expires_at)
  function statusInfo(m, nowMs) {
    m = m || {};
    var now = nowMs == null ? Date.now() : nowMs;
    var s = str(m.status).toLowerCase();
    if (s === 'accepted') return { key: 'accepted', label: 'Accepted', cls: 'green', detail: m.responded_at ? 'on ' + fmtDate(m.responded_at) : '' };
    if (s === 'declined') return { key: 'declined', label: 'Declined', cls: 'red', detail: str(m.decline_reason) };
    if (s === 'cancelled') return { key: 'cancelled', label: 'Cancelled', cls: 'muted', detail: '' };
    var exp = m.expires_at ? Date.parse(m.expires_at) : NaN;
    if (s === 'expired' || (s === 'sent' && isFinite(exp) && exp < now)) {
      return { key: 'expired', label: 'Timed out', cls: 'amber', detail: 'the doctor did not answer in time' };
    }
    if (s === 'sent' && m.first_viewed_at) {
      var n = Number(m.view_count) || 1;
      var last = fmtWhen(m.last_viewed_at || m.first_viewed_at);
      return {
        key: 'opened', label: 'Opened', cls: 'blue',
        detail: 'opened ' + (n === 1 ? 'once' : n + ' times') + (last ? ', last ' + last : '')
      };
    }
    if (s === 'sent') return { key: 'sent', label: 'Sent', cls: 'purple', detail: 'not opened yet' };
    return { key: s || 'unknown', label: s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Unknown', cls: 'muted', detail: '' };
  }
  function statusLabel(m, nowMs) { return statusInfo(m, nowMs).label; }

  // Which buttons a row gets. Only a link that is still waiting (or timed out)
  // can be copied / re-sent / extended / cancelled.
  function rowActions(m, nowMs) {
    var k = statusInfo(m, nowMs).key;
    // "Send WhatsApp" only while the link is still open, the doctor has a
    // phone on the match, and this practice has not gone out on WhatsApp yet.
    if (k === 'sent' || k === 'opened') {
      return (m && !m.whatsapp_sent_at && str(m.doctor_phone))
        ? ['copy', 'whatsapp', 'resend', 'extend', 'cancel']
        : ['copy', 'resend', 'extend', 'cancel'];
    }
    if (k === 'expired') return ['copy', 'resend', 'extend', 'cancel'];
    return [];
  }

  var FILTERS = [
    { key: 'all', label: 'All' },
    { key: 'waiting', label: 'Waiting' },
    { key: 'accepted', label: 'Accepted' },
    { key: 'declined', label: 'Declined' }
  ];
  function matchesFilter(m, filter, nowMs) {
    var k = statusInfo(m, nowMs).key;
    if (filter === 'waiting') return k === 'sent' || k === 'opened';
    if (filter === 'accepted') return k === 'accepted';
    if (filter === 'declined') return k === 'declined';
    return true;
  }
  function filterMatches(list, filter, nowMs) {
    return (list || []).filter(function (m) { return matchesFilter(m, filter, nowMs); });
  }
  function countMatches(list, nowMs) {
    var c = { all: 0, waiting: 0, accepted: 0, declined: 0 };
    (list || []).forEach(function (m) {
      c.all++;
      if (matchesFilter(m, 'waiting', nowMs)) c.waiting++;
      else if (matchesFilter(m, 'accepted', nowMs)) c.accepted++;
      else if (matchesFilter(m, 'declined', nowMs)) c.declined++;
    });
    return c;
  }

  /* ---- job picker ---- */

  // A job the doctor can be sent: open AND past approval (a pending / rejected
  // job is not public yet). Same test the Jobs tab uses for "is public".
  function isOpenJob(j) {
    return !!j && j.id != null && j.status === 'open' &&
      j.approval_status !== 'pending' && j.approval_status !== 'rejected';
  }
  function openJobs(jobs) { return (jobs || []).filter(isOpenJob); }
  function jobPractice(j) { return str(j && j.practice_name) || 'Practice'; }
  function jobRole(j) { return str(j && j.title) || str(j && j.masked_title) || 'GP role'; }
  function jobPlace(j) {
    return [str(j && j.suburb) || str(j && j.city), str(j && j.state)].filter(Boolean).join(', ');
  }
  function jobHaystack(j) {
    return [j.practice_name, j.title, j.masked_title, j.suburb, j.city, j.state]
      .map(function (v) { return str(v).toLowerCase(); }).join(' ');
  }
  // Every word typed must appear somewhere in practice / role / suburb / state.
  function filterJobs(jobs, query) {
    var tokens = str(query).toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return (jobs || []).slice();
    return (jobs || []).filter(function (j) {
      var hay = jobHaystack(j);
      return tokens.every(function (t) { return hay.indexOf(t) !== -1; });
    });
  }
  // Tick / untick. Never grows past MAX_JOBS — `limited` tells the caller to
  // say so instead of silently ignoring the click.
  function toggleJob(selected, id) {
    var cur = (selected || []).map(String);
    var key = String(id);
    var at = cur.indexOf(key);
    if (at !== -1) { cur.splice(at, 1); return { selected: cur, limited: false }; }
    if (cur.length >= MAX_JOBS) return { selected: cur, limited: true };
    cur.push(key);
    return { selected: cur, limited: false };
  }

  // The POST body, or the first plain-words problem with the form.
  // form: { name, email, phone, enquiry_id, job_ids[], note, send_email, send_whatsapp }
  function buildRequest(form) {
    form = form || {};
    var name = str(form.name), email = str(form.email), phone = str(form.phone), note = str(form.note);
    var ids = [];
    (form.job_ids || []).forEach(function (id) {
      var k = str(id);
      if (k && ids.indexOf(k) === -1) ids.push(k);
    });
    if (!name) return { ok: false, field: 'name', message: 'Add the doctor’s name.' };
    if (!email) return { ok: false, field: 'email', message: 'Add the doctor’s email address. Their link and their account are tied to it.' };
    if (!isValidEmail(email)) return { ok: false, field: 'email', message: 'That email address doesn’t look right. Please check it.' };
    if (!ids.length) return { ok: false, field: 'jobs', message: 'Tick at least one practice to match this doctor to.' };
    if (ids.length > MAX_JOBS) return { ok: false, field: 'jobs', message: 'You can match a doctor to ' + MAX_JOBS + ' practices at a time. Remove ' + (ids.length - MAX_JOBS) + '.' };
    if (note.length > NOTE_MAX) return { ok: false, field: 'note', message: 'Keep the note to ' + NOTE_MAX + ' characters or fewer.' };
    if (form.send_whatsapp && !phone) return { ok: false, field: 'phone', message: 'Add a phone number to send by WhatsApp, or untick WhatsApp.' };
    var body = {
      doctor: { name: name, email: email.toLowerCase(), phone: phone },
      career_role_ids: ids.map(function (k) { return /^\d+$/.test(k) ? Number(k) : k; }),
      send_email: !!form.send_email,
      send_whatsapp: !!form.send_whatsapp
    };
    if (str(form.enquiry_id)) body.enquiry_id = str(form.enquiry_id);
    if (note) body.note = note;
    return { ok: true, body: body };
  }

  // Server "reason" strings are short codes or sentences; never show a raw code.
  var REASON_COPY = {
    not_requested: 'you chose not to send one',
    disabled: 'you chose not to send one',
    skipped: 'you chose not to send one',
    no_phone: 'no phone number for this doctor',
    missing_phone: 'no phone number for this doctor',
    invalid_phone: 'the phone number doesn’t look right',
    bad_phone: 'the phone number does not look right',
    no_country_code: 'add the country code to the phone number (for example +44…)',
    email_not_configured: 'email isn’t set up yet',
    whatsapp_not_configured: 'WhatsApp isn’t set up yet',
    nothing_to_send: 'there was nothing to send',
    no_email: 'no email address for this doctor',
    not_configured: 'this channel isn’t set up yet',
    template_missing: 'the WhatsApp message template isn’t approved yet',
    send_failed: 'the send failed. Copy the message below and send it yourself',
    failed: 'the send failed. Copy the message below and send it yourself',
    rate_limited: 'too many messages just now. Try again in a minute'
  };
  function reasonText(reason) {
    var r = str(reason);
    if (!r) return '';
    if (REASON_COPY[r]) return REASON_COPY[r];
    // Anything else is a raw error from the mail or WhatsApp service: never
    // show that to staff.
    return 'the send failed. Copy the link or the message and send it yourself';
  }
  // One clear line per channel. `attempted` = staff asked for this channel.
  function channelLine(label, res, attempted) {
    res = res || {};
    if (res.sent) return { ok: true, text: label + ' sent ✓' };
    var why = reasonText(res.reason) || (attempted ? 'something went wrong' : 'you chose not to send one');
    return { ok: false, text: label + ' not sent: ' + why };
  }

  // The server sends one WhatsApp per practice and reports each one.
  function whatsappLine(res, howMany, attempted) {
    res = res || {};
    var total = Number(res.total || howMany || 0);
    var count = Number(res.sent_count != null ? res.sent_count : (res.sent ? total : 0));
    if (total <= 1) return channelLine('WhatsApp', res, attempted);
    if (count >= total) return { ok: true, text: 'WhatsApp sent for all ' + total + ' practices ✓' };
    var why = reasonText(res.reason) || (attempted ? 'something went wrong' : 'you chose not to send one');
    if (count > 0) return { ok: false, text: 'WhatsApp sent for ' + count + ' of ' + total + ' practices. The rest were not sent: ' + why + '. Use "Send WhatsApp" on those rows.' };
    return { ok: false, text: 'WhatsApp not sent: ' + why };
  }

  /* =====================================================================
   *  HTML BUILDERS — every server / typed value goes through A.esc / A.escAttr
   * ===================================================================== */

  function btn(act, label, cls, attrs) {
    return '<button type="button" class="ats-btn ats-btn-sm' + (cls ? ' ' + cls : '') + '" data-offapp-act="' + A.escAttr(act) + '"' + (attrs || '') + '>' + label + '</button>';
  }
  function idAttr(id) { return ' data-id="' + A.escAttr(id) + '"'; }

  /* ---- modal: form ---- */

  function jobRowHtml(j, isSelected, atLimit) {
    var place = jobPlace(j);
    var dim = !isSelected && atLimit;
    return '<button type="button" class="ats-offapp-job' + (isSelected ? ' on' : '') + (dim ? ' dim' : '') + '"' +
        ' data-offapp-act="job-toggle"' + idAttr(j.id) + ' aria-pressed="' + (isSelected ? 'true' : 'false') + '">' +
      '<span class="ats-offapp-tick" aria-hidden="true">' + (isSelected ? '✓' : '') + '</span>' +
      '<span class="ats-offapp-job-txt">' +
        '<span class="ats-offapp-job-name">' + A.esc(jobPractice(j)) + '</span>' +
        '<span class="ats-offapp-job-sub">' + A.esc(jobRole(j)) + (place ? ' · ' + A.esc(place) : '') + '</span>' +
      '</span>' +
    '</button>';
  }
  function jobListHtml(jobs, selected, query, loadState) {
    if (loadState === 'loading') return A.loadingHtml('Loading open jobs…');
    if (loadState === 'error') return A.emptyHtml('Could not load the open jobs. Close this and try again.');
    var open = openJobs(jobs);
    if (!open.length) return A.emptyHtml('There are no open jobs to match a doctor to right now.');
    var sel = (selected || []).map(String);
    var list = filterJobs(open, query);
    if (!list.length) return A.emptyHtml('No open jobs match “' + str(query) + '”.');
    var atLimit = sel.length >= MAX_JOBS;
    return list.map(function (j) { return jobRowHtml(j, sel.indexOf(String(j.id)) !== -1, atLimit); }).join('');
  }
  function chipsHtml(jobs, selected) {
    var sel = (selected || []).map(String);
    var count = '<div class="ats-offapp-count">' + sel.length + ' of ' + MAX_JOBS + ' chosen</div>';
    if (!sel.length) return count;
    var byId = {};
    (jobs || []).forEach(function (j) { byId[String(j.id)] = j; });
    return '<div class="ats-offapp-chips">' + sel.map(function (id) {
      var j = byId[id];
      var label = j ? jobPractice(j) + ' · ' + jobRole(j) : 'Job ' + id;
      return '<span class="ats-offapp-chip">' + A.esc(label) +
        '<button type="button" class="ats-offapp-chip-x" data-offapp-act="job-remove"' + idAttr(id) +
        ' aria-label="Remove ' + A.escAttr(label) + '">×</button></span>';
    }).join('') + '</div>' + count;
  }

  function modalFormHtml(st) {
    st = st || {};
    var p = st.prefill || {};
    var fromLead = !!str(p.enquiry_id);
    return '<div class="ats-modal-wrap" id="atsOffappModal">' +
      '<div class="ats-modal ats-offapp-modal" role="dialog" aria-modal="true" aria-label="Match a doctor who isn’t on the app">' +
        '<div class="ats-modal-head"><h3>Match a doctor who isn’t on the app</h3>' +
          '<button type="button" class="ats-drawer-close" data-offapp-act="close" aria-label="Close">×</button></div>' +
        '<div class="ats-modal-body">' +
          '<div class="ats-addcand-note">Makes a <b>private link for each practice</b> you tick. The doctor opens it, ' +
            'reads about the practice and taps <b>Accept</b> or <b>Not for me</b>. If they accept, their account is made for them ' +
            'and they appear in Candidates.</div>' +
          '<div class="ats-addcand-warn" id="atsOffappError" role="alert" style="display:none"></div>' +
          '<label for="atsOffappName">Doctor’s name</label>' +
          '<input type="text" class="ats-modal-input" id="atsOffappName" autocomplete="off" value="' + A.escAttr(str(p.name)) + '" placeholder="Dr Jane Smith" />' +
          '<div class="ats-form-row">' +
            '<div><label for="atsOffappEmail">Email</label>' +
              '<input type="email" class="ats-modal-input" id="atsOffappEmail" autocomplete="off" value="' + A.escAttr(str(p.email)) + '" placeholder="name@example.com" /></div>' +
            '<div><label for="atsOffappPhone">Phone (with country code)</label>' +
              '<input type="tel" class="ats-modal-input" id="atsOffappPhone" autocomplete="off" value="' + A.escAttr(str(p.phone)) + '" placeholder="+44 7…" /></div>' +
          '</div>' +
          (fromLead ? '<div class="ats-offapp-hint">Filled in from the lead. Change anything that is wrong.</div>' : '') +
          '<label for="atsOffappJobSearch">Practices to match (up to ' + MAX_JOBS + ')</label>' +
          '<div id="atsOffappChips">' + chipsHtml(st.jobs, st.selected) + '</div>' +
          '<input type="text" class="ats-modal-input" id="atsOffappJobSearch" autocomplete="off" placeholder="Search by practice, role, suburb or state…" value="' + A.escAttr(str(st.query)) + '" />' +
          '<div class="ats-offapp-jobs" id="atsOffappJobs">' + jobListHtml(st.jobs, st.selected, st.query, st.jobsState) + '</div>' +
          '<label for="atsOffappNote">Personal note to the doctor (optional)</label>' +
          '<textarea class="ats-modal-input ats-offapp-note" id="atsOffappNote" maxlength="' + NOTE_MAX + '" rows="2" placeholder="A line or two from you. The doctor sees this above the practices."></textarea>' +
          '<div class="ats-offapp-hint"><span id="atsOffappNoteCount">0</span> / ' + NOTE_MAX + '</div>' +
          '<label class="ats-check-row"><input type="checkbox" id="atsOffappSendEmail" checked /> <span>Email the links to the doctor now</span></label>' +
          '<label class="ats-check-row"><input type="checkbox" id="atsOffappSendWa" /> <span>Also send them by WhatsApp now (needs their phone number)</span></label>' +
          '<div class="ats-offapp-hint">Either way you get the links and a ready WhatsApp message to copy on the next screen.</div>' +
        '</div>' +
        '<div class="ats-modal-foot">' +
          '<button type="button" class="ats-btn ats-btn-ghost" data-offapp-act="close">Cancel</button>' +
          '<button type="button" class="ats-btn ats-btn-primary" id="atsOffappSubmit" data-offapp-act="submit">Create links</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  /* ---- modal: result ---- */

  function resultRowHtml(m, i) {
    return '<div class="ats-offapp-res-row">' +
      '<div class="ats-offapp-res-txt">' +
        '<div class="ats-offapp-job-name">' + A.esc(str(m.practice) || 'Practice') + '</div>' +
        '<div class="ats-offapp-job-sub">' + A.esc(str(m.role) || 'GP role') +
          (m.expires_at ? ' · held until ' + A.esc(fmtExpiryDate(m.expires_at)) : '') +
          (m.reused ? ' · already sent before, same link' : '') + '</div>' +
        '<div class="ats-offapp-link">' + A.esc(str(m.link)) + '</div>' +
      '</div>' +
      btn('copy-result', 'Copy link', '', ' data-i="' + i + '"') +
    '</div>';
  }
  function modalResultHtml(res, sent) {
    res = res || {};
    sent = sent || {};
    var doctor = res.doctor || {};
    var matches = res.matches || [];
    var lines = [channelLine('Email', res.email, !!sent.send_email)];
    if (sent.send_whatsapp || (res.whatsapp && res.whatsapp.sent)) {
      // One WhatsApp per practice: say how many went, and why any did not.
      lines.push(whatsappLine(res.whatsapp, matches.length, !!sent.send_whatsapp));
    }
    var warns = (res.warnings && res.warnings.length) ? res.warnings : [];
    return '<div class="ats-modal-wrap" id="atsOffappModal">' +
      '<div class="ats-modal ats-offapp-modal" role="dialog" aria-modal="true" aria-label="Links created">' +
        '<div class="ats-modal-head"><h3>' + (matches.length === 1 ? 'Link' : 'Links') + ' ready for ' + A.esc(str(doctor.name) || 'the doctor') + '</h3>' +
          '<button type="button" class="ats-drawer-close" data-offapp-act="close" aria-label="Close">×</button></div>' +
        '<div class="ats-modal-body">' +
          '<div class="ats-offapp-channels">' + lines.map(function (l) {
            return '<div class="ats-offapp-channel ' + (l.ok ? 'ok' : 'no') + '">' + A.esc(l.text) + '</div>';
          }).join('') + '</div>' +
          warns.map(function (w) { return '<div class="ats-addcand-warn" role="status">' + A.esc(str(w)) + '</div>'; }).join('') +
          '<div class="ats-offapp-res">' + matches.map(resultRowHtml).join('') + '</div>' +
          (str(res.share_text)
            ? '<div class="ats-offapp-share">' +
                '<div class="ats-offapp-share-head"><span>WhatsApp message, ready to paste</span>' +
                  btn('copy-share', 'Copy WhatsApp message', 'ats-btn-primary') + '</div>' +
                '<pre class="ats-offapp-share-text">' + A.esc(res.share_text) + '</pre>' +
              '</div>'
            : '') +
          '<div class="ats-offapp-hint">The doctor sees each practice by name, with a link to its website.</div>' +
        '</div>' +
        '<div class="ats-modal-foot">' +
          '<button type="button" class="ats-btn ats-btn-primary" data-offapp-act="close">Done</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  /* ---- panel ---- */

  function statusPillHtml(m, nowMs) {
    var s = statusInfo(m, nowMs);
    return '<span class="ats-pill ' + A.escAttr(s.cls) + '">' + A.esc(s.label) + '</span>' +
      (s.detail ? '<div class="ats-offapp-sub">' + A.esc(s.detail) + '</div>' : '') + cvTagHtml(m);
  }
  var ACTION_LABELS = { copy: 'Copy link', whatsapp: 'Send WhatsApp', resend: 'Resend email', extend: 'Give more time', cancel: 'Cancel' };
  function rowActionsHtml(m, busyId, nowMs) {
    var info = statusInfo(m, nowMs);
    if (info.key === 'accepted') return '<span class="ats-offapp-sub">Now in Candidates. Submit to practice from their card.</span>';
    var acts = rowActions(m, nowMs);
    if (!acts.length) return '';
    var busy = busyId != null && String(busyId) === String(m.id);
    return '<div class="ats-offapp-acts">' + acts.map(function (a) {
      var dis = (busy && a !== 'copy') ? ' disabled' : '';
      return btn(a, ACTION_LABELS[a], a === 'cancel' ? 'ats-btn-danger' : (a === 'copy' ? '' : 'ats-btn-ghost'), idAttr(m.id) + dis);
    }).join('') + '</div>';
  }
  function matchRowHtml(m, busyId, nowMs) {
    return '<tr>' +
      '<td><div class="ats-offapp-main">' + A.esc(str(m.doctor_name) || 'Doctor') + '</div>' +
        '<div class="ats-offapp-sub">' + A.esc(str(m.doctor_email)) + '</div></td>' +
      '<td><div class="ats-offapp-main">' + A.esc(str(m.practice) || 'Practice') + '</div>' +
        '<div class="ats-offapp-sub">' + A.esc(str(m.role)) + '</div></td>' +
      '<td>' + statusPillHtml(m, nowMs) + '</td>' +
      '<td class="ats-offapp-nowrap">' + A.esc(fmtDate(m.created_at) || '—') + '</td>' +
      '<td class="ats-offapp-nowrap">' + A.esc(fmtExpiryDate(m.expires_at) || '—') + '</td>' +
      '<td>' + rowActionsHtml(m, busyId, nowMs) + '</td>' +
    '</tr>';
  }
  // The server's true totals (over every row) when it sent them; the list we
  // hold is capped, so counting it would under-report once there are many.
  function panelCounts(st, nowMs) {
    var sc = st && st.counts;
    if (sc && typeof sc.total === 'number') {
      return { all: sc.total, waiting: Number(sc.sent) || 0, accepted: Number(sc.accepted) || 0, declined: Number(sc.declined) || 0 };
    }
    return countMatches(st && st.matches, nowMs);
  }
  function filterChipsHtml(matches, filter, nowMs, st) {
    var c = st ? panelCounts(st, nowMs) : countMatches(matches, nowMs);
    return '<div class="ats-mb-chips">' + FILTERS.map(function (f) {
      return '<button type="button" class="ats-mb-chip' + (f.key === filter ? ' on' : '') + '" data-offapp-act="filter" data-id="' + f.key + '">' +
        f.label + ' ' + c[f.key] + '</button>';
    }).join('') + '</div>';
  }
  function summaryText(st, nowMs) {
    if (st.error && !st.matches) return 'Could not load';
    if (!st.matches) return 'Loading…';
    var c = panelCounts(st, nowMs);
    if (!c.all) return 'None yet';
    var bits = [];
    if (c.waiting) bits.push(c.waiting + ' waiting');
    if (c.accepted) bits.push(c.accepted + ' accepted');
    if (c.declined) bits.push(c.declined + ' declined');
    return bits.join(' · ') || (c.all + ' sent');
  }
  var EMPTY_COPY = 'Send a doctor who has no app account a private link to a practice. They tap "Yes, put me forward" or "Not for me", and anyone who says yes lands in Candidates.';
  function panelBodyHtml(st, nowMs) {
    if (st.error && !st.matches) return A.emptyHtml('Could not load these matches. Open the Matching tab again to retry.');
    if (!st.matches) return A.loadingHtml('Loading…');
    if (!st.matches.length) return A.emptyHtml(EMPTY_COPY);
    var rows = filterMatches(st.matches, st.filter, nowMs);
    var total = (st.counts && typeof st.counts.total === 'number') ? st.counts.total : st.matches.length;
    var capNote = total > st.matches.length
      ? '<div class="ats-offapp-hint">Showing the latest ' + st.matches.length + ' of ' + total + '. Open a lead to see that doctor’s older links.</div>'
      : '';
    return filterChipsHtml(st.matches, st.filter, nowMs, st) + capNote +
      (rows.length
        ? '<div class="ats-offapp-tablewrap"><table class="ats-offapp-table"><thead><tr>' +
            '<th>Doctor</th><th>Practice</th><th>Status</th><th>Sent</th><th>Held until</th><th></th>' +
          '</tr></thead><tbody>' + rows.map(function (m) { return matchRowHtml(m, st.busyId, nowMs); }).join('') + '</tbody></table></div>'
        : A.emptyHtml('Nothing under this filter.'));
  }
  function panelHtml(st, nowMs) {
    st = st || {};
    var collapsed = !!st.collapsed;
    return '<div class="ats-offapp-panel">' +
      '<div class="ats-offapp-head">' +
        '<button type="button" class="ats-offapp-toggle" data-offapp-act="toggle" aria-expanded="' + (collapsed ? 'false' : 'true') + '">' +
          '<span class="ats-offapp-caret" aria-hidden="true">' + (collapsed ? '▸' : '▾') + '</span>' +
          '<span class="ats-offapp-title">Doctors not on the app</span>' +
          '<span class="ats-offapp-summary">' + A.esc(summaryText(st, nowMs)) + '</span>' +
        '</button>' +
        btn('open', '＋ Match a doctor who isn’t on the app', 'ats-btn-primary') +
      '</div>' +
      (collapsed ? '' : '<div class="ats-offapp-body">' + panelBodyHtml(st, nowMs) + '</div>') +
    '</div>';
  }

  /* ---- lead drawer section ---- */

  function leadMatchesHtml(list, nowMs) {
    if (list === 'error') return '<div class="lead-drawer-note">Could not load this lead’s practice matches.</div>';
    if (!list) return '<div class="lead-drawer-note">Loading…</div>';
    if (!list.length) return '<div class="lead-drawer-note">Not matched to a practice yet.</div>';
    return list.map(function (m) {
      var s = statusInfo(m, nowMs);
      var canCopy = rowActions(m, nowMs).length > 0;
      return '<div class="ats-offapp-lead-row">' +
        '<div class="ats-offapp-res-txt">' +
          '<div class="ats-offapp-main">' + A.esc(str(m.practice) || 'Practice') + '</div>' +
          '<div class="ats-offapp-sub">' + A.esc(str(m.role)) + (s.detail ? ' · ' + A.esc(s.detail) : '') + '</div>' +
          cvTagHtml(m) +
        '</div>' +
        '<span class="ats-pill ' + A.escAttr(s.cls) + '">' + A.esc(s.label) + '</span>' +
        (canCopy ? btn('copy', 'Copy link', '', idAttr(m.id)) : '') +
      '</div>';
    }).join('');
  }
  // Dropped into the lead drawer by js/ceo-ats-leads.js. The button carries the
  // lead's details as data attributes so the document-level listener can open
  // the modal without the leads module wiring anything.
  function leadSectionHtml(lead) {
    if (!lead || !lead.id) return '';
    return '<div class="lead-sec"><label>Practice matches</label>' +
      '<div class="lead-actions">' +
        '<button type="button" class="ats-btn ats-btn-sm" data-offapp-act="lead-match"' + idAttr(lead.id) +
          ' data-name="' + A.escAttr(str(lead.name)) + '" data-email="' + A.escAttr(str(lead.email)) + '"' +
          ' data-phone="' + A.escAttr(str(lead.phone)) + '">Match to practices</button>' +
      '</div>' +
      '<div class="ats-offapp-lead" data-offapp-lead="' + A.escAttr(lead.id) + '">' +
        leadMatchesHtml(Object.prototype.hasOwnProperty.call(leadCache, String(lead.id)) ? leadCache[String(lead.id)] : null) +
      '</div>' +
      '<div class="lead-drawer-note">Sends this doctor a private link to a practice, showing its name and website. No app account needed.</div>' +
    '</div>';
  }

  /* =====================================================================
   *  STATE
   * ===================================================================== */

  var panel = { matches: null, error: false, loading: false, fetchedAt: 0, filter: 'all', busyId: null, collapsed: readCollapsed() };
  var modal = { open: false, view: 'form', prefill: {}, jobs: null, jobsState: 'loading', selected: [], query: '', busy: false, result: null, sent: null };
  var leadCache = {};   // enquiry_id -> matches[] | 'error'
  var leadLoading = {}; // enquiry_id -> true while a fetch is in flight
  var index = {};       // match id -> match (panel + lead lists), for row buttons

  function readCollapsed() {
    try { var v = window.sessionStorage.getItem(COLLAPSE_KEY); return v == null ? true : v === '1'; } catch (e) { return true; }
  }
  function writeCollapsed(v) {
    try { window.sessionStorage.setItem(COLLAPSE_KEY, v ? '1' : '0'); } catch (e) { /* private mode */ }
  }
  function remember(list) { (list || []).forEach(function (m) { if (m && m.id != null) index[String(m.id)] = m; }); }

  function el(id) { return document.getElementById(id); }
  function all(sel) { return document.querySelectorAll ? document.querySelectorAll(sel) : []; }

  /* =====================================================================
   *  STYLES — injected once. css/ceo-ats.css is buster-pinned across ~10 test
   *  files, so this feature's few rules live here under the ats-offapp- prefix.
   * ===================================================================== */
  var CSS = [
    '.ats-offapp-panel{border:1px solid var(--ats-border);border-radius:12px;background:var(--ats-bg-elev);margin:0 0 16px;}',
    '.ats-offapp-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;flex-wrap:wrap;}',
    '.ats-offapp-toggle{display:flex;align-items:center;gap:9px;background:none;border:none;color:var(--ats-text);font:inherit;cursor:pointer;padding:4px 2px;text-align:left;min-width:0;}',
    '.ats-offapp-caret{color:var(--ats-muted);font-size:15px;width:14px;line-height:1;}',
    '.ats-offapp-title{font-size:13.5px;font-weight:600;}',
    '.ats-offapp-summary{font-size:12px;color:var(--ats-dim);}',
    '.ats-offapp-body{padding:2px 12px 12px;border-top:1px solid var(--ats-border);}',
    '.ats-offapp-body .ats-mb-chips{margin:10px 0;}',
    '.ats-offapp-tablewrap{overflow-x:auto;}',
    '.ats-offapp-table{width:100%;border-collapse:collapse;font-size:12.5px;}',
    '.ats-offapp-table th{text-align:left;font-size:10.5px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--ats-dim);padding:6px 10px 6px 0;border-bottom:1px solid var(--ats-border);white-space:nowrap;}',
    '.ats-offapp-table td{padding:9px 10px 9px 0;border-bottom:1px solid var(--ats-border);vertical-align:top;color:var(--ats-text);}',
    '.ats-offapp-table tr:last-child td{border-bottom:none;}',
    '.ats-offapp-main{font-size:13px;font-weight:500;color:var(--ats-text);}',
    '.ats-offapp-sub{font-size:11.5px;color:var(--ats-dim);margin-top:3px;line-height:1.4;}',
    '.ats-offapp-cv{display:inline-block;margin-top:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;line-height:1.5;border:1px solid transparent;}',
    '.ats-offapp-cv-ok{background:rgba(34,197,94,.14);color:#4ade80;border-color:rgba(34,197,94,.35);}',
    '.ats-offapp-cv-warn{background:rgba(245,158,11,.14);color:#fbbf24;border-color:rgba(245,158,11,.4);}',
    '.ats-offapp-cv-none{background:rgba(148,163,184,.12);color:#cbd5e1;border-color:rgba(148,163,184,.3);}',
    '.ats-offapp-nowrap{white-space:nowrap;}',
    '.ats-offapp-acts{display:flex;gap:6px;flex-wrap:wrap;}',
    '.ats-modal.ats-offapp-modal{width:620px;max-width:calc(100vw - 40px);max-height:calc(100vh - 24px);max-height:calc(100dvh - 24px);display:flex;flex-direction:column;box-sizing:border-box;}',
    '.ats-offapp-modal .ats-modal-head,.ats-offapp-modal .ats-modal-foot{flex:0 0 auto;}',
    '.ats-offapp-modal .ats-modal-body{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;}',
    '.ats-offapp-modal .ats-modal-input{max-width:100%;box-sizing:border-box;}',
    '@media (max-width:560px){.ats-offapp-modal .ats-form-row{display:block;}.ats-offapp-modal .ats-form-row>div+div{margin-top:12px;}.ats-offapp-modal .ats-modal-foot .ats-btn{min-height:44px;}.ats-offapp-res-row{flex-wrap:wrap;}}',
    '.ats-offapp-modal .ats-form-row{margin-top:16px;}',
    '.ats-offapp-hint{font-size:11.5px;color:var(--ats-dim);margin-top:6px;line-height:1.5;}',
    '.ats-offapp-jobs{margin-top:8px;max-height:230px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;}',
    '.ats-offapp-job{display:flex;align-items:center;gap:11px;width:100%;text-align:left;padding:9px 11px;border-radius:8px;border:1px solid var(--ats-border);background:var(--ats-panel);color:var(--ats-text);font:inherit;cursor:pointer;}',
    '.ats-offapp-job:hover{border-color:var(--ats-border-hover);}',
    '.ats-offapp-job.on{border-color:var(--ats-blue);background:var(--ats-blue-dim);}',
    '.ats-offapp-job.dim{opacity:.45;}',
    '.ats-offapp-tick{flex:none;width:18px;height:18px;border-radius:5px;border:1px solid var(--ats-border-hover);display:grid;place-items:center;font-size:12px;font-weight:700;color:#fff;}',
    '.ats-offapp-job.on .ats-offapp-tick{background:var(--ats-blue);border-color:var(--ats-blue);}',
    '.ats-offapp-job-txt{display:flex;flex-direction:column;min-width:0;}',
    '.ats-offapp-job-name{font-size:13.5px;font-weight:500;color:var(--ats-text);}',
    '.ats-offapp-job-sub{font-size:11.5px;color:var(--ats-dim);margin-top:2px;}',
    '.ats-offapp-chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px;}',
    '.ats-offapp-chip{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ats-blue);background:var(--ats-blue-dim);border:1px solid var(--ats-blue);border-radius:999px;padding:4px 6px 4px 11px;}',
    '.ats-offapp-chip-x{background:none;border:none;color:inherit;font-size:15px;line-height:1;cursor:pointer;padding:0 4px;}',
    '.ats-offapp-count{font-size:11.5px;color:var(--ats-dim);margin-bottom:8px;}',
    '.ats-offapp-note{resize:vertical;min-height:54px;font-family:inherit;}',
    '.ats-offapp-channels{display:flex;flex-direction:column;gap:6px;margin-bottom:14px;}',
    '.ats-offapp-channel{font-size:13px;font-weight:500;}',
    '.ats-offapp-channel.ok{color:var(--ats-green);}',
    '.ats-offapp-channel.no{color:var(--ats-amber);}',
    '.ats-offapp-res{display:flex;flex-direction:column;gap:8px;}',
    '.ats-offapp-res-row,.ats-offapp-lead-row{display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--ats-border);border-radius:8px;background:var(--ats-panel);}',
    '.ats-offapp-lead-row{margin-top:8px;padding:8px 10px;}',
    '.ats-offapp-res-txt{flex:1;min-width:0;}',
    '.ats-offapp-link{font-size:11.5px;color:var(--ats-muted);margin-top:5px;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;}',
    '.ats-offapp-share{margin-top:16px;border:1px solid var(--ats-border);border-radius:8px;background:var(--ats-panel);padding:12px;}',
    '.ats-offapp-share-head{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:var(--ats-dim);margin-bottom:8px;flex-wrap:wrap;}',
    '.ats-offapp-share-text{margin:0;font:inherit;font-size:12.5px;line-height:1.55;color:var(--ats-muted);white-space:pre-wrap;word-break:break-word;max-height:180px;overflow-y:auto;}'
  ].join('\n');
  function ensureStyles() {
    if (!document.createElement || !document.head || el('atsOffappStyles')) return;
    var s = document.createElement('style');
    s.id = 'atsOffappStyles';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  /* =====================================================================
   *  CLIPBOARD
   * ===================================================================== */
  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (e) { return false; }
  }
  function copyText(text, okMsg) {
    text = String(text == null ? '' : text);
    if (!text) { A.toast('Nothing to copy.', 'error'); return Promise.resolve(false); }
    function done(ok) {
      if (ok) A.toast(okMsg || 'Copied');
      else A.toast('Could not copy. Select the text and copy it by hand.', 'error');
      return ok;
    }
    var nav = window.navigator || (typeof navigator !== 'undefined' ? navigator : null);
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      return nav.clipboard.writeText(text).then(function () { return done(true); }, function () { return done(fallbackCopy(text)); });
    }
    return Promise.resolve(done(fallbackCopy(text)));
  }

  /* =====================================================================
   *  PANEL (Matching tab)
   * ===================================================================== */

  function paintPanels() {
    var hosts = all('[data-offapp-panel]');
    var html = panelHtml(panel, Date.now());
    for (var i = 0; i < hosts.length; i++) hosts[i].innerHTML = html;
  }
  function fetchPanel() {
    if (panel.loading) return;
    panel.loading = true;
    A.api(LIST_PATH + '?limit=200').then(function (d) {
      panel.loading = false;
      panel.fetchedAt = Date.now();
      if (d && d.ok) { panel.matches = d.matches || []; panel.counts = d.counts || null; panel.error = false; remember(panel.matches); }
      else panel.error = true;
      paintPanels();
    });
  }
  // Called by the Matching board after EVERY repaint of its panel (which wipes
  // this container). Paints from memory at once; only refetches when stale.
  function renderPanel(container) {
    if (!container) return;
    ensureStyles();
    wire();
    container.setAttribute('data-offapp-panel', '1');
    container.innerHTML = panelHtml(panel, Date.now());
    // Paint from memory at once, then refetch. A short guard (not the old 45s)
    // only stops the Matching board's back-to-back repaints from each firing a
    // request; coming back to the tab always shows fresh answers.
    if (!panel.matches || (Date.now() - panel.fetchedAt) > PANEL_STALE_MS) fetchPanel();
  }
  function refreshAll() {
    fetchPanel();
    Object.keys(leadCache).forEach(function (id) { fetchLead(id); });
  }

  function onRowAction(act, id, btnEl) {
    var m = index[String(id)];
    if (act === 'copy') { copyText(m && m.link, 'Link copied'); return; }
    if (panel.busyId != null) return; // one action at a time, no double POST
    if (act === 'cancel') {
      var who = (m && m.doctor_name) || 'this doctor';
      var where = (m && m.practice) || 'this practice';
      if (!window.confirm('Cancel the link sent to ' + who + ' for ' + where + '? It will stop working straight away.')) return;
    }
    panel.busyId = id;
    if (btnEl) btnEl.disabled = true;
    paintPanels();
    A.api(ACTION_PATH, { method: 'POST', body: { id: id, action: act } }).then(function (d) {
      panel.busyId = null;
      if (!d || !d.ok) {
        A.toast((d && d.message) || 'That did not work. Please try again.', 'error');
        paintPanels();
        // The usual reason is that the doctor answered in the meantime: show it.
        refreshAll();
        return;
      }
      if (d.match && d.match.id != null) {
        index[String(d.match.id)] = d.match;
        if (panel.matches) panel.matches = panel.matches.map(function (x) { return String(x.id) === String(d.match.id) ? d.match : x; });
      }
      if (act === 'resend') {
        var line = channelLine('Email', d.email, true);
        var alsoWa = d.whatsapp && d.whatsapp.sent ? ' WhatsApp sent again too ✓' : '';
        A.toast(line.ok ? 'Email sent again ✓' + alsoWa : line.text, line.ok ? undefined : 'error');
      } else if (act === 'whatsapp') {
        var waOne = channelLine('WhatsApp', d.whatsapp, true);
        A.toast(waOne.ok ? 'WhatsApp sent ✓' : waOne.text, waOne.ok ? undefined : 'error');
      } else if (act === 'extend') {
        var until = d.match && d.match.expires_at ? fmtExpiryDate(d.match.expires_at) : '';
        A.toast(until ? 'More time given. Held until ' + until : 'More time given');
      } else if (act === 'cancel') {
        A.toast('Link cancelled');
      }
      paintPanels();
      refreshAll();
    });
  }

  /* =====================================================================
   *  LEAD DRAWER SECTION
   * ===================================================================== */

  function paintLead(id) {
    var hosts = all('[data-offapp-lead]');
    for (var i = 0; i < hosts.length; i++) {
      if (hosts[i].getAttribute('data-offapp-lead') === String(id)) hosts[i].innerHTML = leadMatchesHtml(leadCache[String(id)], Date.now());
    }
  }
  function fetchLead(id) {
    id = String(id);
    if (leadLoading[id]) return;
    leadLoading[id] = true;
    A.api(LIST_PATH + '?enquiry_id=' + encodeURIComponent(id)).then(function (d) {
      leadLoading[id] = false;
      if (d && d.ok) { leadCache[id] = d.matches || []; remember(leadCache[id]); }
      else if (!leadCache[id] || leadCache[id] === 'error') leadCache[id] = 'error';
      paintLead(id);
    });
  }
  // The lead drawer repaints twice per open (cached row, then full detail);
  // leadLoading keeps that to ONE request.
  function mountLeadSections() {
    ensureStyles();
    wire();
    var hosts = all('[data-offapp-lead]');
    for (var i = 0; i < hosts.length; i++) {
      var id = hosts[i].getAttribute('data-offapp-lead');
      if (id) fetchLead(id);
    }
  }

  /* =====================================================================
   *  MODAL
   * ===================================================================== */

  function openMatchModal(prefill) {
    ensureStyles();
    wire();
    prefill = prefill || {};
    modal = {
      open: true, view: 'form',
      prefill: { name: str(prefill.name), email: str(prefill.email), phone: str(prefill.phone), enquiry_id: str(prefill.enquiry_id) },
      jobs: null, jobsState: 'loading', selected: [], query: '', busy: false, result: null, sent: null,
      fromLeadId: str(prefill.enquiry_id)
    };
    A.setOverlay(modalFormHtml(modal));
    var wrap = el('atsOffappModal');
    if (wrap) wrap.classList.add('open');
    var first = el(modal.prefill.name ? 'atsOffappJobSearch' : 'atsOffappName');
    if (first && first.focus) first.focus();
    var mine = modal;
    A.api(JOBS_PATH).then(function (d) {
      if (modal !== mine || modal.view !== 'form') return; // closed or reopened mid-flight
      if (!d || !d.ok) { modal.jobsState = 'error'; }
      else { modal.jobs = openJobs(d.jobs || []); modal.jobsState = 'ready'; }
      paintJobs();
    });
  }
  function closeModal() {
    if (!modal.open) return;
    modal.open = false;
    A.setOverlay('');
    // Opened from a lead: the pop-up took the lead drawer's place, so put the
    // drawer back (it reloads, so the new links show) and return focus there.
    var backTo = modal.fromLeadId;
    modal.fromLeadId = '';
    if (backTo && window.CeoLeads && typeof window.CeoLeads.open === 'function') {
      try {
        delete leadCache[String(backTo)];
        window.CeoLeads.open(backTo);
        // The drawer paints after its own fetch: wait for the button, then focus it.
        var tries = 0;
        (function focusBack() {
          var back = document.querySelector('[data-offapp-act="lead-match"]');
          if (back && back.focus) { back.focus(); return; }
          if (++tries < 25) setTimeout(focusBack, 120);
        })();
      } catch (e) { /* the drawer is a convenience, never an error */ }
    }
  }
  function paintJobs() {
    var host = el('atsOffappJobs');
    if (host) {
      var top = host.scrollTop;
      host.innerHTML = jobListHtml(modal.jobs, modal.selected, modal.query, modal.jobsState);
      host.scrollTop = top;
    }
    var chips = el('atsOffappChips');
    if (chips) chips.innerHTML = chipsHtml(modal.jobs, modal.selected);
  }
  // Amber, inline, and it stays until the next attempt — a toast is gone
  // before the owner has read why nothing was sent.
  function showError(msg) {
    var box = el('atsOffappError');
    if (!box) { if (msg) A.toast(msg, 'error'); return; }
    box.textContent = msg || '';
    box.style.display = msg ? '' : 'none';
    if (msg && box.scrollIntoView) { try { box.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ } }
  }
  function val(id) { var n = el(id); return n ? n.value : ''; }
  function checked(id) { var n = el(id); return !!(n && n.checked); }
  // A lead-prefilled pop-up whose email was changed to someone else is no
  // longer about that lead: do not tie the new doctor to the lead (or send the
  // lead's phone number with them unless staff typed a phone themselves).
  function leadStillApplies() {
    var pre = str(modal.prefill.email).toLowerCase();
    if (!str(modal.prefill.enquiry_id)) return false;
    return !pre || pre === str(val('atsOffappEmail')).toLowerCase();
  }
  function readForm() {
    var sameLead = leadStillApplies();
    var phone = val('atsOffappPhone');
    if (!sameLead && str(modal.prefill.enquiry_id) && str(phone) === str(modal.prefill.phone)) phone = '';
    return {
      name: val('atsOffappName'), email: val('atsOffappEmail'), phone: phone,
      enquiry_id: sameLead ? modal.prefill.enquiry_id : '', job_ids: modal.selected.slice(), note: val('atsOffappNote'),
      send_email: checked('atsOffappSendEmail'), send_whatsapp: checked('atsOffappSendWa')
    };
  }
  function onToggleJob(id) {
    var r = toggleJob(modal.selected, id);
    modal.selected = r.selected;
    if (r.limited) A.toast('You can match a doctor to ' + MAX_JOBS + ' practices at a time. Remove one first.');
    paintJobs();
  }
  function setSubmitBusy(busy) {
    modal.busy = busy;
    var b = el('atsOffappSubmit');
    if (b) { b.disabled = busy; b.textContent = busy ? 'Creating links…' : 'Create links'; }
  }
  function submit() {
    if (modal.busy || modal.view !== 'form') return; // no double submit
    var req = buildRequest(readForm());
    if (!req.ok) { showError(req.message); return; }
    showError('');
    setSubmitBusy(true);
    var mine = modal;
    A.api(LIST_PATH, { method: 'POST', body: req.body }).then(function (d) {
      if (modal !== mine) return; // closed mid-flight
      if (!d || !d.ok) {
        setSubmitBusy(false);
        var code = d && d.code;
        if (code === 'has_account') {
          showError((d && d.message) || 'This doctor already has an account. Use the Matching board, or “Add candidate” on the job, instead.');
        } else if (code === 'role_not_open') {
          // That job closed while the modal was open: untick it so the next
          // press of Create links can go through.
          var gone = String(d.career_role_id == null ? '' : d.career_role_id);
          if (gone) {
            modal.selected = modal.selected.filter(function (x) { return x !== gone; });
            modal.jobs = (modal.jobs || []).filter(function (j) { return String(j.id) !== gone; });
            paintJobs();
          }
          showError((d && d.message) || 'One of those jobs is no longer open. It has been unticked. Check your choices and press Create links again.');
        } else {
          showError((d && d.message) || 'Could not create the links. Nothing was sent. Please try again.');
        }
        return;
      }
      modal.view = 'result';
      modal.busy = false;
      modal.result = d;
      modal.sent = req.body;
      remember(d.matches);
      A.setOverlay(modalResultHtml(d, req.body));
      var wrap = el('atsOffappModal');
      if (wrap) wrap.classList.add('open');
      A.toast((d.matches || []).length === 1 ? 'Link created' : 'Links created');
      if (req.body.enquiry_id && !Object.prototype.hasOwnProperty.call(leadCache, req.body.enquiry_id)) leadCache[req.body.enquiry_id] = null;
      refreshAll();
    });
  }

  /* =====================================================================
   *  ONE delegated listener per event type, on document, wired ONCE.
   * ===================================================================== */

  function onDocClick(e) {
    var t = e.target;
    var hit = (t && t.closest) ? t.closest('[data-offapp-act]') : null;
    if (!hit) return;
    var act = hit.getAttribute('data-offapp-act');
    var id = hit.getAttribute('data-id');
    if (act === 'open') { openMatchModal({}); return; }
    if (act === 'lead-match') {
      openMatchModal({
        enquiry_id: id, name: hit.getAttribute('data-name'),
        email: hit.getAttribute('data-email'), phone: hit.getAttribute('data-phone')
      });
      return;
    }
    if (act === 'close') { closeModal(); return; }
    if (act === 'submit') { submit(); return; }
    if (act === 'job-toggle' || act === 'job-remove') { onToggleJob(id); return; }
    if (act === 'copy-result') {
      var m = modal.result && (modal.result.matches || [])[Number(hit.getAttribute('data-i'))];
      copyText(m && m.link, 'Link copied');
      return;
    }
    if (act === 'copy-share') { copyText(modal.result && modal.result.share_text, 'WhatsApp message copied'); return; }
    if (act === 'toggle') { panel.collapsed = !panel.collapsed; writeCollapsed(panel.collapsed); paintPanels(); return; }
    if (act === 'filter') { panel.filter = id || 'all'; paintPanels(); return; }
    if (act === 'copy' || act === 'whatsapp' || act === 'resend' || act === 'extend' || act === 'cancel') { onRowAction(act, id, hit); return; }
  }
  function onDocInput(e) {
    var t = e.target;
    if (!t || !t.id) return;
    if (t.id === 'atsOffappJobSearch') {
      modal.query = t.value;
      var host = el('atsOffappJobs');
      if (host) host.innerHTML = jobListHtml(modal.jobs, modal.selected, modal.query, modal.jobsState);
    } else if (t.id === 'atsOffappNote') {
      var c = el('atsOffappNoteCount');
      if (c) c.textContent = String(t.value.length);
    }
  }
  function onDocKeydown(e) {
    if (e.key !== 'Escape' || !modal.open || modal.busy) return;
    // Other Escape handlers (the lead drawer's own) run in this same event and
    // would close the drawer we are about to put back, so close on the next tick.
    setTimeout(closeModal, 0);
  }

  var wired = false;
  function wire() {
    if (wired) return;
    if (!document || typeof document.addEventListener !== 'function') return;
    wired = true;
    document.addEventListener('click', onDocClick);
    document.addEventListener('input', onDocInput);
    document.addEventListener('keydown', onDocKeydown);
  }
  wire();

  window.ATSOffapp = {
    openMatchModal: openMatchModal,
    renderPanel: renderPanel,
    refresh: refreshAll,
    leadSectionHtml: leadSectionHtml,
    mountLeadSections: mountLeadSections,
    statusLabel: statusLabel,
    // Pure builders — the test seam (tests/ceo-offapp-matches-ui.test.js).
    // Nothing above reads this object back.
    MAX_JOBS: MAX_JOBS,
    NOTE_MAX: NOTE_MAX,
    statusInfo: statusInfo,
    rowActions: rowActions,
    filterMatches: filterMatches,
    countMatches: countMatches,
    isOpenJob: isOpenJob,
    openJobs: openJobs,
    filterJobs: filterJobs,
    toggleJob: toggleJob,
    isValidEmail: isValidEmail,
    buildRequest: buildRequest,
    reasonText: reasonText,
    channelLine: channelLine,
    jobListHtml: jobListHtml,
    chipsHtml: chipsHtml,
    modalFormHtml: modalFormHtml,
    modalResultHtml: modalResultHtml,
    matchRowHtml: matchRowHtml,
    panelHtml: panelHtml,
    leadMatchesHtml: leadMatchesHtml,
    wire: wire
  };
})();
