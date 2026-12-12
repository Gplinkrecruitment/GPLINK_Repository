/* ============================================================================
 * ceo-assist.js — the "do it for me, with my approval" panel on the CEO
 * dashboard (owner 9 Dec 2026). A next-step button on the board, the home or
 * the Overview calls window.CeoAssist.open({ kind, id, name, task }).
 *
 *   1. The panel opens and asks the server for a plan
 *      (POST /api/ceo/assist/plan). Nothing is sent to anybody.
 *   2. The plan is shown: who it goes to, on which channel, and the exact
 *      words, which can be edited. "Try a different way" asks again with an
 *      instruction.
 *   3. "Approve and do it" runs the stored plan (POST /api/ceo/assist/execute)
 *      with only the edited fields; the server works out the recipient itself.
 *      A WhatsApp step goes from the number the conversation is on. The GP
 *      Link business number always sends automatically. The owner's own
 *      WhatsApp sends automatically once it is connected to Meta's Cloud API
 *      (the step says so); otherwise (the step says why) it opens in WhatsApp
 *      with the words typed in, and the owner presses send. While it is not
 *      connected, the step offers "Connect my WhatsApp", which opens
 *      js/ceo-owner-whatsapp.js (any [data-ow-open] does).
 *
 * The panel lives in its own root on <body>, outside the board and the
 * Overview, so their 60 second redraws never close it or lose what was typed.
 * Every class is ta-*. No browser dialogs. All planning and doing is in
 * lib/task-assistant.js; this file only shows it.
 * ========================================================================== */
(function () {
  'use strict';
  var ATS = window.ATS;
  if (!ATS) return;
  var esc = ATS.esc, escAttr = ATS.escAttr;
  var ROOT_ID = 'taRoot';
  var FIELD_LABEL = {
    text: 'Message', subject: 'Subject', body: 'Message', first: 'First paragraph', second: 'Second paragraph',
    date: 'Date', time: 'Time (24 hour)', timezone: 'Timezone', duration_min: 'Minutes', topic: 'Meeting name',
    note: 'Note for the card', next_step: 'Next step', later_until: 'Come back on',
    until: 'On hold until', agreed_with: 'Agreed with', doctor_name: 'Doctor'
  };
  var LONG = { text: 700, body: 1800 };
  var state = { open: false, target: null, phase: 'idle', plan: null, contact: null, warnings: [], error: '', result: null, seq: 0 };

  function root() {
    var el = document.getElementById(ROOT_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = ROOT_ID;
      document.body.appendChild(el);
      el.addEventListener('click', onClick);
      el.addEventListener('input', onInput);
      el.addEventListener('submit', function (e) { e.preventDefault(); });
    }
    return el;
  }
  function post(path, body) { return ATS.api(path, { method: 'POST', body: body || {} }).then(function (d) { return d || { ok: false, message: 'Network error' }; }); }
  function btn(label, act, cls, attrs) { return '<button type="button" class="ta-btn ' + (cls || '') + '" data-ta-act="' + act + '"' + (attrs ? ' ' + attrs : '') + '>' + label + '</button>'; }
  // "Connect my WhatsApp": opens the connect panel (js/ceo-owner-whatsapp.js,
  // through its [data-ow-open] listener). Nothing when that file is not loaded.
  function connectBtn() { return window.CeoOwnerWhatsapp ? ' <button type="button" class="ta-btn" data-ow-open>Connect my WhatsApp</button>' : ''; }

  /* ---------- what is shown ---------- */
  function fieldHtml(step, name) {
    var v = step.fields[name];
    var val = v == null ? '' : String(v);
    var attrs = 'class="ta-input" data-ta-field="' + escAttr(name) + '" data-ta-step="' + step.i + '" data-ta-orig="' + escAttr(val) + '"';
    var label = FIELD_LABEL[name] || name;
    if (LONG[name]) {
      return '<label class="ta-field"><span class="ta-lbl">' + esc(label) + ' <span class="ta-count" data-ta-count="' + step.i + '-' + escAttr(name) + '">' + val.length + ' / ' + LONG[name] + '</span></span>' +
        '<textarea ' + attrs + ' maxlength="' + LONG[name] + '" rows="' + (name === 'body' ? 10 : 6) + '">' + esc(val) + '</textarea></label>';
    }
    if (name === 'first' || name === 'second') return '<label class="ta-field"><span class="ta-lbl">' + esc(label) + '</span><textarea ' + attrs + ' maxlength="320" rows="3">' + esc(val) + '</textarea></label>';
    if (name === 'timezone') {
      var zones = (step.timezones || []).slice();
      if (val && zones.indexOf(val) === -1) zones.push(val);
      return '<label class="ta-field ta-short"><span class="ta-lbl">' + esc(label) + '</span><select ' + attrs + '>' + zones.map(function (z) { return '<option value="' + escAttr(z) + '"' + (z === val ? ' selected' : '') + '>' + esc(z.replace(/_/g, ' ')) + '</option>'; }).join('') + '</select></label>';
    }
    var type = (name === 'date' || name === 'later_until') ? 'date' : name === 'time' ? 'time' : name === 'duration_min' ? 'number' : 'text';
    return '<label class="ta-field' + (type !== 'text' ? ' ta-short' : '') + '"><span class="ta-lbl">' + esc(label) + '</span><input ' + attrs + ' type="' + type + '" value="' + escAttr(val) + '"' + (type === 'text' ? ' maxlength="300"' : '') + '></label>';
  }
  function fixedHtml(step) {
    var f = step.fields || {};
    if (step.kind === 'call') return '<ul class="ta-points">' + (f.points || []).map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') + '</ul>';
    if (step.kind === 'note_only') return '<div class="ta-reason">' + esc(f.reason || '') + '</div>' + (f.draft ? '<div class="ta-lbl">A draft you can copy</div><textarea class="ta-input" rows="6" readonly>' + esc(f.draft) + '</textarea>' : '');
    if (step.kind === 'zoom_meeting' && f.existing_link) return '<div class="ta-link">' + esc(f.existing_link) + '</div>';
    if (step.kind === 'board_update') return '<div class="ta-reason">' + esc(f.action === 'done' ? 'Mark the current step done' : f.action === 'next_step' ? 'Set the next step' : f.action === 'later' ? 'Park the card until a date' : 'Close the card and take it off the board') + '</div>';
    return '';
  }
  function stepHtml(step, total) {
    var to = step.to;
    var fields = (step.editable || []).filter(function (n) { return !(step.kind === 'board_update' && n === 'later_until' && step.fields.action !== 'later'); });
    return '<section class="ta-step" data-ta-stepbox="' + step.i + '">' +
      '<div class="ta-step-h">' + (total > 1 ? '<span class="ta-num">' + (step.i + 1) + '</span>' : '') + '<span class="ta-kind">' + esc(step.label) + '</span></div>' +
      (to ? '<div class="ta-to">To <b>' + esc(to.name || 'them') + '</b>' + (to.address ? ' · ' + esc(to.address) : '') + '</div>' : '') +
      (step.when ? '<div class="ta-when">' + esc(step.when) + '</div>' : '') +
      (step.time_from ? '<div class="ta-note">Time from: ' + esc(step.time_from) + '</div>' : '') +
      fixedHtml(step) +
      '<div class="ta-fields">' + fields.map(function (n) { return fieldHtml(step, n); }).join('') + '</div>' +
      (step.preview ? '<div class="ta-lbl">How it will read</div><div class="ta-preview">' + esc(step.preview) + '</div>' : '') +
      (step.note ? '<div class="ta-note">' + esc(step.note) + (step.connect ? connectBtn() : '') + '</div>' : '') +
      '</section>';
  }
  function contactHtml(c) {
    if (!c || !c.missing || !c.person_id) return '';
    return '<section class="ta-step ta-contact"><div class="ta-step-h"><span class="ta-kind">No phone or email on file</span></div>' +
      (c.looked ? '<div class="ta-note">' + esc(c.looked) + '</div>' : '') +
      '<div class="ta-fields"><label class="ta-field"><span class="ta-lbl">Phone, with country code</span><input class="ta-input" data-ta-contact="phone" maxlength="40" placeholder="+44 …"></label>' +
      '<label class="ta-field"><span class="ta-lbl">Email</span><input class="ta-input" data-ta-contact="email" type="email" maxlength="200"></label></div>' +
      '<div class="ta-row">' + btn('Save and ask again', 'contact-save', '') + '<span class="ta-err" data-ta-err="contact"></span></div></section>';
  }
  function againHtml(question) {
    return '<section class="ta-again">' +
      (question ? '<div class="ta-ask">The assistant needs to know: <b>' + esc(question) + '</b></div>' : '') +
      '<label class="ta-field"><span class="ta-lbl">' + (question ? 'Your answer' : 'Try a different way') + '</span>' +
      '<textarea class="ta-input" data-ta-instruction rows="2" maxlength="400" placeholder="' + (question ? 'e.g. 9am UK time on Saturday' : 'e.g. make it shorter, or send it by email instead') + '"></textarea></label>' +
      '<div class="ta-row">' + btn(question ? 'Answer and ask again' : 'Ask again', 'replan', '') + '</div></section>';
  }
  function bodyHtml() {
    var t = state.target || {};
    if (state.phase === 'loading') return '<div class="ta-wait"><span class="ta-spin" aria-hidden="true"></span>Working out the best way to do this…</div><div class="ta-note">Reading the recent conversation. Nothing is sent until you approve.</div>';
    if (state.phase === 'running') return '<div class="ta-wait"><span class="ta-spin" aria-hidden="true"></span>Doing it now…</div>';
    if (state.phase === 'done') {
      var r = state.result || {};
      var rows = (r.results || []).map(function (x) {
        return '<li class="ta-res ' + (x.ok ? 'ta-ok' : x.skipped ? 'ta-skip' : 'ta-bad') + '"><span class="ta-mark" aria-hidden="true">' + (x.ok ? '✓' : x.skipped ? '·' : '✕') + '</span><div>' + esc(x.message || '') +
          (x.open_url ? ' <a class="ta-a" href="' + escAttr(x.open_url) + '" target="_blank" rel="noopener">' + (x.fallback ? 'Open WhatsApp' : 'Open WhatsApp again') + '</a>' : '') +
          (x.connect ? connectBtn() : '') +
          (x.zoom_link ? '<div class="ta-link">' + esc(x.zoom_link) + '</div>' : '') + '</div></li>';
      }).join('');
      return '<div class="ta-summary ' + (r.ok ? 'ta-ok' : 'ta-bad') + '">' + esc(r.message || (r.ok ? 'Done.' : 'It did not work.')) + '</div>' +
        (rows ? '<ul class="ta-results">' + rows + '</ul>' : '') +
        (r.card && r.card.message ? '<div class="ta-note">' + esc(r.card.message) + '</div>' : '') +
        (r.repeat ? '<div class="ta-note">This plan had already been run. This is what happened the first time.</div>' : '');
    }
    if (state.phase === 'error') {
      return '<div class="ta-summary ta-bad">' + esc(state.error || 'Something went wrong.') + '</div>' + contactHtml(state.contact) + againHtml('');
    }
    var p = state.plan || { steps: [] };
    var dropped = (p.dropped || []).filter(function (d) { return d && d.why; });
    return '<div class="ta-summary">' + esc(p.summary || '') + '</div>' +
      contactHtml(state.contact) +
      p.steps.map(function (s) { return stepHtml(s, p.steps.length); }).join('') +
      (dropped.length ? '<div class="ta-note ta-dropped">Left out: ' + dropped.map(function (d) { return esc(d.why); }).filter(function (w, i, a) { return a.indexOf(w) === i; }).join(' ') + '</div>' : '') +
      // A step for his own WhatsApp was left out while it is not connected.
      (p.own_connect && !p.steps.some(function (s) { return s.connect; }) && connectBtn() ? '<div class="ta-note">Your own WhatsApp is not connected to the API yet.' + connectBtn() + '</div>' : '') +
      (t.kind === 'person' && p.steps.length && !p.needs_from_owner ? '<label class="ta-field ta-after"><span class="ta-lbl">Afterwards the card&rsquo;s next step will say</span><input class="ta-input" data-ta-after maxlength="60" data-ta-orig="' + escAttr(p.next_step_after || '') + '" value="' + escAttr(p.next_step_after || '') + '" placeholder="Leave blank for none"></label>' : '') +
      (state.warnings.length ? '<div class="ta-note">Could not read everything: ' + esc(state.warnings.join('; ')) + '</div>' : '') +
      againHtml(p.needs_from_owner || '') +
      '<div class="ta-err" data-ta-err="plan">' + esc(state.error || '') + '</div>';
  }
  function canApprove() {
    var p = state.plan;
    return state.phase === 'plan' && !!p && !p.needs_from_owner && (p.steps || []).some(function (s) { return s.kind !== 'note_only'; });
  }
  function render() {
    var el = root();
    if (!state.open) { el.innerHTML = ''; return; }
    var t = state.target || {};
    var foot = state.phase === 'plan'
      ? (canApprove() ? btn('Approve and do it', 'approve', 'ta-primary') : '') + btn(canApprove() ? 'Cancel' : 'Close', 'close', 'ta-ghost')
      : (state.phase === 'done' || state.phase === 'error') ? btn('Close', 'close', 'ta-ghost') : '';
    el.innerHTML = '<div class="ta-shade"></div><aside class="ta-panel" role="dialog" aria-modal="true" aria-label="Assistant">' +
      '<header class="ta-head"><div><div class="ta-title">' + esc(t.name || 'Assistant') + '</div><div class="ta-task">' + esc(t.task || '') + '</div></div>' +
      '<button type="button" class="ta-x" data-ta-act="close" aria-label="Close">×</button></header>' +
      '<div class="ta-body">' + bodyHtml() + '</div>' +
      '<footer class="ta-foot">' + foot + '</footer></aside>';
  }

  /* ---------- asking and doing ---------- */
  function ask(instruction) {
    var mine = ++state.seq;
    state.phase = 'loading'; state.error = ''; state.result = null;
    render();
    var t = state.target;
    post('/api/ceo/assist/plan', { kind: t.kind, id: t.id, instruction: instruction || undefined }).then(function (d) {
      if (mine !== state.seq || !state.open) return;
      state.contact = d.contact || null;
      state.warnings = Array.isArray(d.warnings) ? d.warnings : [];
      if (!d.ok || !d.plan) { state.phase = 'error'; state.plan = null; state.error = d.message || 'The assistant could not make a plan.'; render(); return; }
      state.plan = d.plan; state.phase = 'plan';
      render();
    });
  }
  // Only what the owner changed is sent back; the server keeps the rest.
  function collectEdits() {
    var el = root();
    var byStep = {};
    Array.prototype.forEach.call(el.querySelectorAll('[data-ta-field]'), function (n) {
      var v = String(n.value == null ? '' : n.value);
      if (v === n.getAttribute('data-ta-orig')) return;
      var i = Number(n.getAttribute('data-ta-step'));
      var name = n.getAttribute('data-ta-field');
      (byStep[i] = byStep[i] || { i: i })[name] = name === 'duration_min' ? Number(v) : v;
    });
    return Object.keys(byStep).map(function (k) { return byStep[k]; });
  }
  function approve() {
    if (!canApprove()) return;
    var el = root();
    var body = { plan_id: state.plan.id, steps: collectEdits() };
    var after = el.querySelector('[data-ta-after]');
    if (after && String(after.value) !== after.getAttribute('data-ta-orig')) body.next_step_after = String(after.value).trim();
    // A message from the owner's own WhatsApp that does not go automatically
    // opens in a new tab. The tab must be opened now, inside the click, or the
    // browser blocks it as a pop-up.
    var tab = null;
    if (state.plan.steps.some(function (s) { return s.kind === 'whatsapp_personal' && !s.auto; })) {
      try { tab = window.open('', '_blank'); if (tab) { tab.opener = null; tab.document.title = 'Opening WhatsApp…'; } } catch (e) { tab = null; }
    }
    var mine = ++state.seq;
    state.phase = 'running'; state.error = '';
    render();
    post('/api/ceo/assist/execute', body).then(function (d) {
      var url = '';
      (d.results || []).forEach(function (x) { if (x.ok && x.open_url && /^https:\/\/wa\.me\//.test(x.open_url)) url = x.open_url; });
      if (tab) { try { if (url) tab.location.href = url; else tab.close(); } catch (e) { /* the link is in the result too */ } }
      if (mine !== state.seq) return;
      if (!Array.isArray(d.results) || d.nothing_done) {
        // Refused before anything ran: back to the plan, which is still there to edit.
        state.phase = 'plan'; state.error = d.message || 'It could not be done.';
        render();
        return;
      }
      state.result = d; state.phase = 'done';
      render();
      if (window.CeoPipeline && window.CeoPipeline.reload) { try { window.CeoPipeline.reload(); } catch (e) { /* the board catches up on its own */ } }
    });
  }
  function saveContact(b) {
    var el = root();
    var c = state.contact || {};
    var phone = el.querySelector('[data-ta-contact="phone"]'), email = el.querySelector('[data-ta-contact="email"]');
    var err = el.querySelector('[data-ta-err="contact"]');
    var body = { phone: phone && String(phone.value).trim() || null, email: email && String(email.value).trim() || null };
    if (!body.phone && !body.email) { if (err) err.textContent = 'Type a phone number or an email address.'; return; }
    b.disabled = true;
    post('/api/ceo/pipeline/person/' + encodeURIComponent(c.person_id) + '/contact', body).then(function (d) {
      b.disabled = false;
      if (!d.ok) { if (err) err.textContent = d.message || 'Could not save.'; return; }
      ask('');
    });
  }
  function close() {
    if (state.phase === 'running') return; // let it finish, so the result is seen
    state.seq++;
    state.open = false; state.plan = null; state.result = null; state.contact = null; state.error = ''; state.phase = 'idle';
    render();
  }
  function onClick(e) {
    var b = e.target.closest ? e.target.closest('[data-ta-act]') : null;
    if (!b) return;
    var act = b.getAttribute('data-ta-act');
    if (act === 'close') return close();
    if (act === 'approve') return approve();
    if (act === 'contact-save') return saveContact(b);
    if (act === 'replan') {
      var box = root().querySelector('[data-ta-instruction]');
      var said = box ? String(box.value || '').trim() : '';
      if (!said) { if (box) box.focus(); return; }
      return ask(said);
    }
  }
  function onInput(e) {
    var n = e.target;
    if (!n || !n.getAttribute) return;
    var name = n.getAttribute('data-ta-field');
    if (!name || !LONG[name]) return;
    var c = root().querySelector('[data-ta-count="' + n.getAttribute('data-ta-step') + '-' + name + '"]');
    if (c) c.textContent = String(n.value || '').length + ' / ' + LONG[name];
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && state.open && state.phase !== 'plan') close(); });

  window.CeoAssist = {
    // target: { kind: 'person'|'invoice'|'email'|'lead', id, name, task }
    open: function (target) {
      if (!target || !target.kind || !target.id) return;
      if (state.open && state.phase === 'running') return;
      state.open = true;
      state.target = { kind: String(target.kind), id: String(target.id), name: String(target.name || ''), task: String(target.task || '') };
      state.plan = null; state.contact = null; state.warnings = [];
      ask('');
    },
    isOpen: function () { return state.open; },
    close: close
  };
})();
