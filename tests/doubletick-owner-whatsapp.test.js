// The owner's own WhatsApp on DoubleTick (owner 12 Dec 2026: "if main form of
// communication is on personal whatsapp then it should send from there").
//
// Once he connects his own number to DoubleTick (Meta "coexistence"), it is a
// second channel on the same account:
//   1. POST /api/webhooks/doubletick may then receive messages from ALL his
//      personal chats (friends, family). Everything in that handler treats a
//      message as written to the business number (consult paging, the stranger
//      classifier, RSO tasks, and the doubletick_messages copy the CEO task
//      assistant reads as "wrote to the business number in the last 24 hours").
//      DoubleTick's MESSAGE_RECEIVED payload names the receiving number in `to`
//      (https://docs.doubletick.io/reference/messaging-webhooks-1): a message to
//      any other number only stops an automated consult chase and is left alone.
//   2. The CEO task assistant sends FROM his number when OWNER_WHATSAPP_NUMBER is
//      set (same API, same key, `from` = his number), and reads his chat with the
//      doctor on HIS number for the 24-hour window.
// Boots the real server against a PostgREST stand-in and a DoubleTick stand-in;
// the model is a stand-in too. Every name and number is invented.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import crypto from 'crypto';
import ta from '../lib/task-assistant.js';

const RUN_ID = crypto.randomBytes(4).toString('hex');
const DB_FILE = `/tmp/gplink-dt-owner-${RUN_ID}.json`;
const SUPER_HOST = 'ats-test.local';
const WEBHOOK = '/api/webhooks/doubletick?secret=test-dt-webhook';
const OWN = '61400111222';          // the owner's own WhatsApp (invented)
const BUSINESS = '61494391968';     // the GP Link business number (HAZEL_WHATSAPP_NUMBER default)
const HOUR = 3600000;
const DAY = 24 * HOUR;
const ZOOM = 'https://us02web.zoom.us/j/81234567890?pwd=abc';
const KANA = '11111111-1111-4111-8111-111111111111';
const LENA = '66666666-6666-4666-8666-666666666666';
const iso = (ms) => new Date(ms).toISOString();

// A small PostgREST stand-in (same shape as tests/task-assistant.test.js).
function makeStore() {
  const db = {};
  const writes = [];
  const table = (n) => { if (!db[n]) db[n] = []; return db[n]; };
  const matcher = (search) => {
    const sp = new URLSearchParams(search || '');
    const conds = [];
    sp.forEach((v, k) => { if (['select', 'order', 'limit', 'on_conflict', 'or'].indexOf(k) === -1 && k.indexOf('->') === -1) conds.push([k, v]); });
    return (r) => conds.every(([k, v]) => {
      if (v === 'is.null') return r[k] == null;
      if (v === 'not.is.null') return r[k] != null;
      if (v.startsWith('eq.')) return String(r[k]) === v.slice(3);
      if (v.startsWith('in.(')) return v.slice(4, -1).split(',').indexOf(String(r[k])) !== -1;
      return true;
    });
  };
  function handle(method, name, search, body, prefer) {
    const sp = new URLSearchParams(search || '');
    const rows = table(name);
    const matches = matcher(search);
    if (method === 'GET') return { status: 200, data: JSON.parse(JSON.stringify(rows.filter(matches))) };
    writes.push({ method, table: name, query: search, body: JSON.parse(JSON.stringify(body == null ? null : body)) });
    if (method === 'POST') {
      const pk = sp.get('on_conflict');
      const saved = [];
      (Array.isArray(body) ? body : [body]).forEach((r) => {
        const have = pk ? rows.find((x) => String(x[pk]) === String(r[pk])) : null;
        if (have) { if (/merge-duplicates/.test(prefer || '')) Object.assign(have, r); saved.push(have); return; }
        const made = Object.assign({ id: crypto.randomUUID(), created_at: iso(Date.now()) }, r);
        rows.push(made); saved.push(made);
      });
      return { status: 201, data: JSON.parse(JSON.stringify(saved)) };
    }
    if (method === 'PATCH') {
      const hit = rows.filter(matches);
      hit.forEach((r) => Object.assign(r, body || {}));
      return { status: 200, data: JSON.parse(JSON.stringify(hit)) };
    }
    return { status: 200, data: [] };
  }
  return { db, writes, handle };
}

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { body = null; }
        const out = handler(req, body);
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out.body));
      });
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
}

let server, port, sbServer, dtServer, realFetch;
const store = makeStore();
const dt = { sent: [], reads: [], chats: {} };   // chats[wabaNumber][customerNumber] = messages
const modelCalls = [];
let modelReply = null;

function b64url(s) { return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
function superCookie() {
  const payload = b64url(JSON.stringify({ userProfile: { email: 'super@gplink-test.local', adminRole: 'super_admin' }, expiresAt: Date.now() + 3600000 }));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return 'gp_admin_session=' + encodeURIComponent(payload + '.' + sig);
}
function httpReq(method, p, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { Host: SUPER_HOST };
    if (cookie) headers.Cookie = cookie;
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const c = []; res.on('data', (x) => c.push(x));
      res.on('end', () => { const raw = Buffer.concat(c).toString('utf8'); let json = null; try { json = JSON.parse(raw); } catch { /* raw */ } resolve({ status: res.statusCode, json, raw }); });
    });
    r.on('error', reject); r.end(payload);
  });
}
const hook = (body) => httpReq('POST', WEBHOOK, { body });
const writesTo = (t) => store.writes.filter((w) => w.table === t);

beforeAll(async () => {
  sbServer = await listen((req, body) => {
    const u = new URL(req.url, 'http://sb.local');
    const m = u.pathname.match(/^\/rest\/v1\/([^/]+)$/);
    if (!m) return { status: 200, body: {} };   // rpc/* (the rate limiter): allowed
    const out = store.handle(req.method, decodeURIComponent(m[1]), u.search, body, req.headers.prefer);
    return { status: out.status, body: out.data };
  });
  dtServer = await listen((req, body) => {
    const u = new URL(req.url, 'http://dt.local');
    if (req.method === 'GET' && u.pathname === '/chat-messages') {
      const waba = u.searchParams.get('wabaNumber'), cust = u.searchParams.get('customerNumber');
      dt.reads.push({ waba, cust });
      const msgs = (dt.chats[waba] || {})[cust];
      return msgs ? { status: 200, body: { messages: msgs } } : { status: 404, body: { message: 'no chat' } };
    }
    if (req.method === 'POST') { dt.sent.push({ path: u.pathname, body }); return { status: 200, body: u.pathname.endsWith('/template') ? { messages: [{ status: 'ENQUEUED', messageId: 'dt-t' }] } : { messageId: 'dt-x' } }; }
    return { status: 404, body: {} };
  });
  process.env.AGENT_SKIP_DOTENV = 'true';
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DISABLED = 'false';
  process.env.AUTH_SECRET = 'dt-owner-test-' + RUN_ID;
  process.env.REQUIRE_SUPABASE_DB = 'false';
  process.env.SUPABASE_URL = 'http://127.0.0.1:' + sbServer.address().port;
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  process.env.ENFORCE_SAME_ORIGIN = 'false';
  process.env.DB_FILE_PATH = DB_FILE;
  process.env.SUPER_ADMIN_ALLOWED_HOSTS = SUPER_HOST;
  process.env.SUPER_ADMIN_EMAILS = 'super@gplink-test.local';
  process.env.ADMIN_EMAILS = '';
  process.env.ANTHROPIC_API_KEY = 'test-not-a-real-key';   // the model is the stand-in below
  process.env.DOUBLETICK_API_KEY = 'test-dt-key';
  process.env.DOUBLETICK_BASE_URL = 'http://127.0.0.1:' + dtServer.address().port;
  process.env.DOUBLETICK_WEBHOOK_SECRET = 'test-dt-webhook';
  process.env.OWNER_WHATSAPP_NUMBER = '+61 400 111 222';   // read once, digits only
  ['HAZEL_WHATSAPP_NUMBER', 'NOTIFY_TEST_RECIPIENTS', 'CONSULT_OWNER_ALERT_PHONE', 'TASK_ASSISTANT_DISABLED', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET', 'ZOOM_ACCOUNT_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'GOOGLE_SERVICE_ACCOUNT_KEY'].forEach((k) => { delete process.env[k]; });
  realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    const u = String(url && url.url ? url.url : url);
    if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
    if (u.includes('anthropic.com')) {
      modelCalls.push(JSON.parse(opts.body));
      return Promise.resolve(new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(modelReply) }], usage: { input_tokens: 10, output_tokens: 10 }, stop_reason: 'end_turn' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.reject(new Error('unexpected outside call: ' + u));
  };
  const mod = await import('../server.js');
  server = mod.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', () => { port = server.address().port; r(); }));
});
afterAll(async () => {
  if (realFetch) globalThis.fetch = realFetch;
  if (server) await new Promise((r) => server.close(r));
  if (sbServer) await new Promise((r) => sbServer.close(r));
  if (dtServer) await new Promise((r) => dtServer.close(r));
  try { fs.unlinkSync(DB_FILE); } catch { /* ignore */ }
});
beforeEach(() => {
  for (const k of Object.keys(store.db)) delete store.db[k];
  store.writes.length = 0;
  dt.sent.length = 0; dt.reads.length = 0; dt.chats = {};
  modelCalls.length = 0; modelReply = null;
});

describe('POST /api/webhooks/doubletick: a message received by the owner\'s own number', () => {
  const lead = () => ({ id: 'lead-own-1', kind: 'gp', name: 'Aisha Khan', email: 'aisha@example.co.uk', phone: '+44 7700 900777', status: 'new', created_at: iso(Date.now() - 2 * DAY),
    metadata: { source: 'meta_lead_ad', consult: { token: 'tok-' + crypto.randomBytes(12).toString('hex'), qualified: true, is_gp: true, call_booked: false, nudges: [] } } });

  it('is left alone: no doubletick_messages row, no task, no page, no classifier', async () => {
    const res = await hook({ to: OWN, from: '447700900999', contact: { name: 'A friend' }, message: { type: 'TEXT', text: 'Can you help me move house on Saturday?' }, messageId: 'wamid.own-1' });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, action: 'other_number' });
    expect(writesTo('doubletick_messages')).toEqual([]);
    expect(writesTo('registration_tasks')).toEqual([]);
    expect(writesTo('task_messages')).toEqual([]);
    expect(store.writes.filter((w) => w.table !== 'site_enquiries')).toEqual([]);
    expect(dt.sent).toEqual([]);       // nobody paged, nothing sent
    expect(modelCalls).toEqual([]);    // the classifier never ran
  });

  it('a photo from a friend (no text) is answered 200, not refused and retried', async () => {
    const res = await hook({ to: OWN, from: '447700900999', message: { type: 'IMAGE', image: { url: 'https://example.org/x.jpg' } }, messageId: 'wamid.own-2' });
    expect(res.status).toBe(200);
    expect(res.json.action).toBe('other_number');
    expect(store.writes).toEqual([]);
  });

  it('a consult lead replying to his number stops the automated chase, and nothing else happens', async () => {
    store.db.site_enquiries = [lead()];
    const res = await hook({ to: OWN, from: '447700900777', message: { type: 'TEXT', text: 'Thanks, see you then' }, messageId: 'wamid.own-3' });
    expect(res.json.action).toBe('other_number');
    expect(store.db.site_enquiries[0].metadata.consult).toMatchObject({ stopped: 'replied', replied_via: 'whatsapp' });
    expect(writesTo('doubletick_messages')).toEqual([]);
    expect(writesTo('registration_tasks')).toEqual([]);
    expect(store.writes.map((w) => w.table)).toEqual(['site_enquiries']);
    expect(dt.sent).toEqual([]);
  });
});

describe('POST /api/webhooks/doubletick: a message received by the business number behaves as before', () => {
  // The last one is the safety case: a `to` that is neither number (misread, or a
  // field DoubleTick fills differently) must never make a doctor's message vanish.
  for (const [label, to] of [['named in `to`', BUSINESS], ['written with + and spaces', '+61 494 391 968'], ['written with a trunk 0', '0494391968'], ['not named at all (older payloads)', undefined], ['an unexpected number that is not his', '447911123456']]) {
    it('stored in doubletick_messages and made into a task: ' + label, async () => {
      const body = { from: '447700900999', contact: { name: 'Dr Stranger' }, message: { type: 'TEXT', text: 'Can you help me with my AHPRA form?' }, messageId: 'wamid.biz-' + crypto.randomBytes(3).toString('hex') };
      if (to !== undefined) body.to = to;
      const res = await hook(body);
      expect(res.status).toBe(200);
      expect(res.json.action).not.toBe('other_number');
      const stored = writesTo('doubletick_messages');
      expect(stored).toHaveLength(1);
      expect(stored[0].body[0]).toMatchObject({ from_phone: '447700900999', direction: 'inbound', message_body: 'Can you help me with my AHPRA form?' });
      expect(writesTo('registration_tasks').some((w) => w.method === 'POST')).toBe(true);
    });
  }

  it('a photo with no caption to the business number is still refused as before', async () => {
    const res = await hook({ to: BUSINESS, from: '447700900999', message: { type: 'IMAGE', image: {} }, messageId: 'wamid.biz-img' });
    expect(res.status).toBe(400);
  });
});

describe('the CEO task assistant sends FROM his own number once OWNER_WHATSAPP_NUMBER is set', () => {
  const personRow = (id, name, chatId, wa) => ({
    id, name, phone: null, email: null, user_id: null, stage: 'warm', source: 'whatsapp_personal', source_ref: chatId, practice_name: null, status_note: 'Chatting',
    next_step: 'Reply to her', waiting_on_owner: true, wait_note: 'She wrote', last_message_at: iso(Date.now() - 2 * HOUR), last_message_from: 'them', last_message_snippet: 'Hi',
    metadata: { wa_recent: wa }, created_at: iso(Date.now() - 20 * DAY), updated_at: iso(Date.now() - 2 * HOUR)
  });
  const seed = (rows) => Object.assign(store.db, { pipeline_people: rows, pipeline_events: [], pipeline_sync_state: [], site_enquiries: [], xero_invoices: [], doubletick_messages: [] });

  it('she wrote to his number in the last 24 hours: free text goes from his number, read and sent on HIS number', async () => {
    seed([personRow(KANA, 'Dr Kana Bellweather', '447700900123@c.us', [{ t: iso(Date.now() - 2 * HOUR), from: 'them', text: 'See you Saturday!' }])]);
    dt.chats[OWN] = { '447700900123': [{ id: 'o1', messageOriginType: 'CUSTOMER', messageTime: Date.now() - 2 * HOUR, message: { text: 'See you Saturday!' } }] };
    modelReply = { summary: 'Reply to Kana on your WhatsApp.', steps: [{ kind: 'whatsapp_personal', text: 'Hi Kana, see you Saturday!' }], needs_from_owner: null, next_step_after: 'Wait for her reply', confidence: 0.8 };
    const c = superCookie();
    const planned = await httpReq('POST', '/api/ceo/assist/plan', { cookie: c, body: { kind: 'person', id: KANA } });
    expect(planned.status).toBe(200);
    expect(planned.json.plan.steps[0]).toMatchObject({ kind: 'whatsapp_personal', auto: true, note: ta.OWN_AUTO_NOTE });
    expect(dt.reads).toContainEqual({ waba: OWN, cust: '447700900123' });     // his window, on his number
    expect(dt.reads).toContainEqual({ waba: BUSINESS, cust: '447700900123' }); // the business chat, as before
    expect(dt.sent).toEqual([]);
    const done = await httpReq('POST', '/api/ceo/assist/execute', { cookie: c, body: { plan_id: planned.json.plan.id } });
    expect(done.status).toBe(200);
    expect(done.json.results[0]).toMatchObject({ ok: true, message: 'Sent from your own WhatsApp to Dr Kana Bellweather.' });
    expect(dt.sent).toEqual([{ path: '/whatsapp/message/text', body: { to: '+447700900123', from: '+' + OWN, content: { text: 'Hi Kana, see you Saturday!' } } }]);
  });

  it('more than 24 hours since she wrote to his number: the call reminder template goes from his number', async () => {
    const callDay = new Date(Date.now() + 3 * DAY);
    const date = callDay.toISOString().slice(0, 10);
    const dayWords = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(callDay);   // e.g. "15 Dec"
    seed([personRow(LENA, 'Dr Lena Marsh', '447700900555@c.us', [
      { t: iso(Date.now() - 2 * DAY), from: 'me', text: 'Lovely, ' + dayWords + ' at 9am your time works. Link: ' + ZOOM },
      { t: iso(Date.now() - 30 * HOUR), from: 'them', text: 'Great, thanks' }
    ])]);
    modelReply = { summary: 'Remind Lena about the call on your WhatsApp.', steps: [{ kind: 'zoom_meeting', existing_link: ZOOM, topic: 'GP Link chat' }, { kind: 'whatsapp_personal', mode: 'reminder', date, time: '09:00', timezone: 'Europe/London' }], needs_from_owner: null, next_step_after: 'Have the call', confidence: 0.9 };
    const c = superCookie();
    const planned = await httpReq('POST', '/api/ceo/assist/plan', { cookie: c, body: { kind: 'person', id: LENA } });
    expect(planned.status).toBe(200);
    expect(planned.json.plan.steps.map((s) => s.kind)).toEqual(['zoom_meeting', 'whatsapp_personal']);
    expect(planned.json.plan.steps[1].label).toBe('Call reminder from your own WhatsApp');
    const done = await httpReq('POST', '/api/ceo/assist/execute', { cookie: c, body: { plan_id: planned.json.plan.id } });
    expect(done.status).toBe(200);
    const when = 'on ' + ta.callWords(ta.zonedToMs(date, '09:00', 'Europe/London'), 'Europe/London');
    expect(dt.sent).toHaveLength(1);
    expect(dt.sent[0].path).toBe('/whatsapp/message/template');
    expect(dt.sent[0].body.messages[0]).toMatchObject({
      to: '+447700900555', from: OWN,
      content: { templateName: 'gp_link_khaleed_call_reminder', language: 'en', templateData: { body: { placeholders: ['Lena', when, ZOOM] } } }
    });
    expect(done.json.results[1]).toMatchObject({ ok: true, message: 'Call reminder sent from your own WhatsApp to Dr Lena Marsh.' });
  });
});
