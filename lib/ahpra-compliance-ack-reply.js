// The doctor replied on the "have the AHPRA conditions been acknowledged?" card.
//
// Why (owner 2026-12-09): Dr Obanimoh answered that she had already acknowledged the conditions on
// her AHPRA portal, with no Compliance Team email to forward. The card only knew "file the email
// they forward and mark this complete", so it stayed open and overdue and the RSO wrote back asking
// for proof. Owner: "since she has confirmed she has done in the portal accept this, if in a future
// gp they say something similar then task gets closed".
//
// So the doctor's own word that the acknowledgement is done closes the card, however they did it
// (portal, email, form). Closing a card about an AHPRA deadline on a misread is the expensive
// mistake, so three things must all hold (shouldAutoClose):
//   1. the reply is from the doctor's own address, not a third party;
//   2. the reader says acknowledged "yes" (not "no", not "unclear");
//   3. the sentence the reader quotes as its evidence really is in the doctor's reply.
// Anything else leaves the card open with a one-line summary for the RSO. Pure, no I/O.

function clean(v, max) {
  var s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return max && s.length > max ? s.slice(0, max) : s;
}

function emailOf(v) {
  var m = String(v == null ? '' : v).match(/[^\s<>"',;]+@[^\s<>"',;]+/);
  return m ? m[0].toLowerCase() : '';
}

// Keep only what the doctor wrote this time: our own question is quoted underneath every reply and
// contains the words "acknowledged", so reading it would let our question answer itself.
function stripQuotedReply(text) {
  var lines = String(text == null ? '' : text).split(/\r?\n/);
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i];
    if (/^\s*>/.test(ln)) break;
    if (/^\s*On\s/.test(ln) && /\swrote:/.test(lines.slice(i, i + 3).join(' '))) break;
    if (/^\s*-{2,}\s*Original Message\s*-{2,}/i.test(ln) || (out.length && /^\s*From:\s.+/.test(ln))) break;
    out.push(ln);
  }
  var joined = out.join('\n');
  // Gmail's plain-text copy often puts "On <date> <name> wrote: > ..." on the same line as the sign-off.
  var inline = joined.search(/\bOn\s[^\n]{0,120}\bwrote:/);
  if (inline > 0) joined = joined.slice(0, inline);
  return joined.trim();
}

var ACK_REPLY_SYSTEM = [
  'You read one email from a doctor to their registration support team and return STRICT JSON only. No prose, no markdown fences.',
  'The team asked the doctor whether they have acknowledged their AHPRA registration conditions (confirmed to AHPRA that they have read and understood them).',
  'Decide what the doctor says about THEIR OWN acknowledgement:',
  '- "yes": the doctor clearly states they have ALREADY acknowledged or accepted the conditions, by any route (the AHPRA portal or online account, an email or reply to the Compliance Team, a form). Past tense, done.',
  '- "no": the doctor says they have not done it yet, did not know about it, will do it later, or asks how to do it.',
  '- "unclear": anything else, including a reply about something different, a question, or a statement you cannot tell is about the acknowledgement being done.',
  'When in doubt answer "unclear". Never infer "yes" from politeness, from "thanks", or from the doctor only saying an email was or was not received.',
  'Return: {"acknowledged":"yes"|"no"|"unclear","how":"portal"|"email"|"form"|"other"|"","quote":"the exact sentence from the doctor\'s email that shows it, copied word for word, or empty","summary":"one plain sentence for the team saying what the doctor said"}'
].join('\n');

function buildAckReplyMessages(opts) {
  var o = opts || {};
  var reply = stripQuotedReply(o.replyText).slice(0, 6000);
  var userText = [
    o.gpName ? 'Doctor: Dr ' + clean(o.gpName, 120) : '',
    o.requestText ? 'What the team asked:\n' + String(o.requestText).slice(0, 2500) : '',
    'The doctor\'s reply (quoted history removed):\n' + reply
  ].filter(Boolean).join('\n\n');
  return { system: ACK_REPLY_SYSTEM, userText: userText, replyText: reply };
}

function parseAckReplyResult(rawText) {
  var text = String(rawText == null ? '' : rawText);
  var start = text.indexOf('{');
  var end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  var p;
  try { p = JSON.parse(text.slice(start, end + 1)); } catch (e) { return null; }
  if (!p || typeof p !== 'object') return null;
  var ack = String(p.acknowledged == null ? '' : p.acknowledged).toLowerCase().trim();
  if (ack !== 'yes' && ack !== 'no') ack = 'unclear';
  var how = String(p.how == null ? '' : p.how).toLowerCase().trim();
  if (['portal', 'email', 'form', 'other'].indexOf(how) === -1) how = '';
  return { acknowledged: ack, how: how, quote: clean(p.quote, 400), summary: clean(p.summary, 300) };
}

function normalizeForQuote(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^a-z0-9']+/g, ' ').trim();
}

/**
 * May the card close on this reply? All three guards, see the header.
 * @param {object} verdict - parseAckReplyResult output
 * @param {object} ctx     - { sender, gpEmail, replyText }
 * @returns {{close: boolean, reason: string}}
 */
function shouldAutoClose(verdict, ctx) {
  var c = ctx || {};
  if (!verdict || verdict.acknowledged !== 'yes') return { close: false, reason: verdict ? 'not_confirmed' : 'no_verdict' };
  var from = emailOf(c.sender);
  var gp = emailOf(c.gpEmail);
  if (!from || !gp || from !== gp) return { close: false, reason: 'not_from_doctor' };
  var quote = normalizeForQuote(verdict.quote);
  var body = normalizeForQuote(stripQuotedReply(c.replyText));
  if (quote.length < 12 || body.indexOf(quote) === -1) return { close: false, reason: 'quote_not_in_reply' };
  return { close: true, reason: 'doctor_confirmed' };
}

var HOW_LABEL = { portal: 'on the AHPRA portal', email: 'by email to the Compliance Team', form: 'on a form', other: '' };

function closeNote(verdict) {
  var how = (verdict && HOW_LABEL[verdict.how]) || '';
  return 'The doctor confirmed the conditions were acknowledged' + (how ? ' ' + how : '') + '.';
}

module.exports = { ACK_REPLY_SYSTEM, buildAckReplyMessages, parseAckReplyResult, shouldAutoClose, stripQuotedReply, emailOf, closeNote };
