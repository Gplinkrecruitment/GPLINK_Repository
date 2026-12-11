// AHPRA s80 follow-through: what happens to the items of a "provide further information" notice
// once AHPRA writes back.
//
// Why this exists (Dr Hatice Akkas, 2026-12-08): the doctor emailed her employer letters straight
// to the AHPRA officer, and the officer replied "I acknowledge the receipt of the employment letters
// from your employers and can confirm that you meet the ELS via PLAB." Nothing read that sentence,
// so the employment-letters card stayed open asking the team to "Accept & email AHPRA" a letter AHPRA
// already had. The same reply was re-read as a NEW notice (its quoted history still listed the
// Certificate of Good Standing and the SPPA-00), so a second "needs review" tray repeated two items
// that were already open. And the team's "Reply to AHPRA to confirm receipt" card appeared the
// moment the doctor tapped "Mark as requested" on her one institution item, while the SPPA-00 and
// the conflict-of-interest statement were still outstanding.
//
// Pure (no I/O): server.js does the model call, the reads and the writes.

var STOP_WORDS = { a: 1, an: 1, and: 1, the: 1, of: 1, for: 1, from: 1, to: 1, with: 1, your: 1, in: 1, on: 1, by: 1, or: 1 };

function str(v) { return v == null ? '' : String(v); }

// Lowercase, straight quotes, single spaces: the form both sides of a quote check are compared in.
function normalizeForMatch(text) {
  return str(text)
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/ /g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function titleTokens(text) {
  return normalizeForMatch(text).replace(/[^a-z0-9 ]+/g, ' ').split(' ')
    .filter(function (w) { return w && !STOP_WORDS[w]; });
}

function jaccard(a, b) {
  var sa = {}; var sb = {}; var inter = 0; var union = 0;
  a.forEach(function (w) { sa[w] = 1; });
  b.forEach(function (w) { sb[w] = 1; });
  Object.keys(sa).forEach(function (w) { union++; if (sb[w]) inter++; });
  Object.keys(sb).forEach(function (w) { if (!sa[w]) union++; });
  return union ? inter / union : 0;
}

// ── 1. Did AHPRA confirm any item we are tracking? ─────────────────────────────────────────────

var CONFIRMATION_SYSTEM = [
  'You read one email from an officer of AHPRA (the Australian Health Practitioner Regulation Agency) about a doctor\'s registration application.',
  'You are given the list of items we are tracking for that application, each with an id.',
  'Decide which of THOSE items the officer, in this email, says AHPRA has received, accepted, or no longer needs.',
  'Rules:',
  '- Only count what the officer writes in this email. The email has been cut at the quoted history, but if older messages still appear, ignore them.',
  '- An item counts only when the officer clearly says it was received, sighted, accepted, met, satisfied, or is no longer required. "Thank you for your email" alone does not count.',
  '- A request such as "please submit the remaining documents" or "we are still waiting for X" resolves nothing.',
  '- Confirming a standard (for example "you meet the English language skills standard") resolves the item that asked for evidence of that standard.',
  '- For every item you include, copy the officer\'s exact words that say so (one sentence, copied character for character).',
  'Reply with JSON only: {"resolved":[{"id":"<item id>","evidence":"<exact words>"}]}. Use {"resolved":[]} when nothing is confirmed.'
].join('\n');

// items: [{ id, title, what }] — `what` is the officer's original wording (or our summary).
function buildConfirmationPrompt(opts) {
  opts = opts || {};
  var items = Array.isArray(opts.items) ? opts.items : [];
  var lines = [];
  lines.push('Items we are tracking:');
  items.forEach(function (it) {
    lines.push('- id: ' + str(it.id));
    lines.push('  title: ' + str(it.title).slice(0, 200));
    var what = str(it.what).replace(/\s+/g, ' ').trim();
    if (what) lines.push('  what was asked: ' + what.slice(0, 600));
  });
  lines.push('');
  lines.push('Email subject: ' + str(opts.subject).slice(0, 300));
  lines.push('Email (new text only):');
  lines.push('"""');
  lines.push(str(opts.bodyText).slice(0, 8000));
  lines.push('"""');
  return lines.join('\n');
}

function extractJsonObject(rawText) {
  var t = str(rawText).trim();
  var fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  var start = t.indexOf('{');
  var end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { return null; }
}

// Keeps only items we asked about, each backed by words that really are in the email. A model
// that invents an id or paraphrases a confirmation closes nothing.
function parseConfirmation(rawText, opts) {
  opts = opts || {};
  var known = {};
  (Array.isArray(opts.items) ? opts.items : []).forEach(function (it) { if (it && it.id) known[String(it.id)] = true; });
  var body = normalizeForMatch(opts.bodyText);
  var parsed = extractJsonObject(rawText);
  var list = parsed && Array.isArray(parsed.resolved) ? parsed.resolved : [];
  var out = [];
  var seen = {};
  list.forEach(function (r) {
    if (!r || typeof r !== 'object') return;
    var id = str(r.id).trim();
    var evidence = str(r.evidence).replace(/\s+/g, ' ').trim();
    if (!id || !known[id] || seen[id]) return;
    var ev = normalizeForMatch(evidence).replace(/^["']|["']$/g, '');
    if (ev.length < 12 || body.indexOf(ev) < 0) return;
    seen[id] = true;
    out.push({ id: id, evidence: evidence.slice(0, 500) });
  });
  return out;
}

// ── 2. Is a newly read item one we are already tracking? ───────────────────────────────────────

var GENERIC_KINDS = { '': 1, other: 1, needs_split: 1, reply: 1 };

// a / b: { title, kind, deliverable, institution }. Conservative on purpose: a false "same" would
// silently drop something AHPRA asked for, a false "different" only shows the team a duplicate.
function isSameRequestedItem(a, b) {
  a = a || {}; b = b || {};
  var instA = titleTokens(a.institution); var instB = titleTokens(b.institution);
  // Two documents from two different bodies (a COGS from Turkey and one from the UK) never match.
  if (instA.length && instB.length && jaccard(instA, instB) < 0.5) return false;
  var delivA = normalizeForMatch(a.deliverable).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  var delivB = normalizeForMatch(b.deliverable).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (delivA && delivB && delivA === delivB) return true;
  var kindA = str(a.kind).trim(); var kindB = str(b.kind).trim();
  if (kindA && kindB && kindA !== kindB) return false;
  var titleScore = jaccard(titleTokens(a.title), titleTokens(b.title));
  if (!GENERIC_KINDS[kindA] && kindA === kindB) return titleScore >= 0.75;
  return titleScore >= 0.9;
}

// Does the officer's NEW text (quoted history already cut off) name this item? Half or more of
// the item title's words must appear. "COGS" counts as "certificate of good standing".
function mentionsItem(newText, title) {
  var text = ' ' + normalizeForMatch(newText).replace(/\bcogs\b/g, 'certificate good standing').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ') + ' ';
  var words = titleTokens(title).filter(function (w) { return w.length >= 2; });
  if (!words.length) return false;
  var seen = {}; var hits = 0; var total = 0;
  words.forEach(function (w) {
    if (seen[w]) return; seen[w] = 1; total++;
    if (text.indexOf(' ' + w + ' ') >= 0) hits++;
  });
  return total > 0 && hits / total >= 0.5;
}

// existing: registration_tasks rows (ahpra_action_item).
// An item still being worked on always counts as "already tracked".
// A finished item (done by the team, marked as requested by the doctor, or confirmed by AHPRA)
// counts too, because an officer's reply quotes the whole notice underneath and would otherwise
// re-list everything on every reply. The exception is AHPRA naming it again in its OWN words
// (opts.newText): that is a chase or a new problem, so it goes back to the tray for the team.
// A cancelled item never counts: the team removed it, and a fresh ask deserves a fresh look.
function findTrackedDuplicate(item, existing, opts) {
  opts = opts || {};
  var ref = str(opts.reference).trim();
  var list = Array.isArray(existing) ? existing : [];
  for (var i = 0; i < list.length; i++) {
    var t = list[i];
    var m = (t && t.metadata && typeof t.metadata === 'object') ? t.metadata : {};
    if (!m.s80 || m.mode === 'reply' || t.status === 'cancelled') continue;
    if (ref && m.reference && str(m.reference).trim() !== ref) continue;
    if (!isSameRequestedItem(item, { title: t.title, kind: m.kind, deliverable: m.deliverable, institution: m.institution })) continue;
    if (t.status !== 'completed') return t;
    // Confirmed by this very email: AHPRA naming it is the confirmation, not a new ask.
    if (m.ahpra_confirmed && opts.messageId && m.ahpra_confirmed.gmail_message_id === opts.messageId) return t;
    if (opts.newText != null && mentionsItem(opts.newText, t.title)) continue;
    return t;
  }
  return null;
}

// ── 3. Is it time for the single "Reply to AHPRA to confirm receipt"? ──────────────────────────

function isItemResolved(t) {
  var m = (t && t.metadata && typeof t.metadata === 'object') ? t.metadata : {};
  if (m.ahpra_confirmed) return true;
  if (m.mode === 'request_institution') return !!m.gp_marked_complete_at || t.status === 'completed';
  return t.status === 'completed';
}

// bundleItems: every ahpra_action_item row of ONE notice (same metadata.bundle_id).
// conflictLetterOpen: the case still has an unfinished ahpra_conflict_letter task.
// The reply goes once, when every item on the notice has been dealt with, and only if something is
// left for AHPRA to confirm (a document the doctor asked an institution to send directly).
function combinedReplyDecision(opts) {
  opts = opts || {};
  var all = Array.isArray(opts.bundleItems) ? opts.bundleItems : [];
  var hasReply = all.some(function (t) {
    var m = (t && t.metadata) || {};
    return m.mode === 'reply' && (t.status !== 'cancelled' || !m.withdrawn_premature);
  });
  if (hasReply) return { create: false, reason: 'reply_exists' };
  var items = all.filter(function (t) {
    var m = (t && t.metadata) || {};
    return m.s80 && m.review_status === 'active' && t.status !== 'cancelled' && m.mode !== 'reply';
  });
  if (!items.length) return { create: false, reason: 'no_items' };
  var pending = items.filter(function (t) { return !isItemResolved(t); });
  if (pending.length) return { create: false, reason: 'items_outstanding', pending: pending.map(function (t) { return t.title || ''; }) };
  if (opts.conflictLetterOpen) return { create: false, reason: 'conflict_letter_open' };
  var requested = items.filter(function (t) {
    var m = t.metadata || {};
    return m.owner === 'gp' && m.mode === 'request_institution' && !m.ahpra_confirmed;
  });
  if (!requested.length) return { create: false, reason: 'nothing_to_confirm' };
  var uploads = items.filter(function (t) {
    var m = t.metadata || {};
    return m.owner === 'gp' && m.mode === 'upload' && m.upload && m.upload.status === 'approved' && !m.ahpra_confirmed;
  });
  return { create: true, reason: 'ready', requestedItems: requested, uploadItems: uploads };
}

module.exports = {
  CONFIRMATION_SYSTEM: CONFIRMATION_SYSTEM,
  normalizeForMatch: normalizeForMatch,
  buildConfirmationPrompt: buildConfirmationPrompt,
  parseConfirmation: parseConfirmation,
  isSameRequestedItem: isSameRequestedItem,
  mentionsItem: mentionsItem,
  findTrackedDuplicate: findTrackedDuplicate,
  isItemResolved: isItemResolved,
  combinedReplyDecision: combinedReplyDecision
};
