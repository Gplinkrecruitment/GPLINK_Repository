// The owner's OWN WhatsApp on Meta's WhatsApp Cloud API, direct with Meta
// (lib/owner-whatsapp-cloud.js). It replaced the DoubleTick "own WhatsApp" path
// of f80a0e9e: DoubleTick stays only for the business number.
//
//   - Connect: the Embedded Signup code is exchanged for a business token, the
//     number is looked up, the app is subscribed to the account, the connection
//     is saved (token sealed, never returned), and the call reminder template
//     is created on HIS account.
//   - Webhook /api/webhooks/whatsapp-cloud: Meta's handshake, the
//     X-Hub-Signature-256 check, and for his number only: when each sender last
//     wrote (a keyed hash, never the number, the words or the name), a consult
//     chase stopped when a lead replies, template decisions saved. His app's own
//     traffic (echoes, history, contacts) is never stored.
//   - The CEO task assistant sends from his number through the Cloud API, with
//     his 24-hour window read from what the webhook recorded.
//   - The DoubleTick webhook still treats every inbound message as business
//     traffic (with and without `to`).
// Boots the real server against a PostgREST stand-in, a Meta Graph stand-in and
// a DoubleTick stand-in; the model is a stand-in too. Every name and number is
// invented. Nothing leaves the machine.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import ta from '../lib/task-assistant.js';
import ow from '../lib/owner-whatsapp-cloud.js';

const RUN_ID = crypto.randomBytes(4).toString('hex');
const DB_FILE = `/tmp/gplink-owner-wa-${RUN_ID}.json`;
const SUPER_HOST = 'ats-test.local';
const APP_ID = '1234567890123';
const CONFIG_ID = '9876543210987';
const APP_SECRET = 'test-app-secret-' + RUN_ID;
const VERIFY = 'verify-me-' + RUN_ID;
const TOKEN = 'EAAGbusinessTOKEN' + RUN_ID + 'zz';      // the business token Meta hands back (invented)
const WABA = '555666777888';
const PNID = '111222333444';
const OWN_DISPLAY = '+61 400 111 243';                  // his own WhatsApp (invented)
const OWN = '61400111243';
const BUSINESS = '61494391968';                         // HAZEL_WHATSAPP_NUMBER default
const GV = 'v26.0';
const HOUR = 3600000;
const DAY = 24 * HOUR;
const ZOOM = 'https://us02web.zoom.us/j/81234567890?pwd=abc';
const KANA = '11111111-1111-4111-8111-111111111111';
const LENA = '66666666-6666-4666-8666-666666666666';
const MIRA = '22222222-2222-4222-8222-222222222222';
const NOOR = '33333333-3333-4333-8333-333333333333';
const iso = (ms) => new Date(ms).toISOString();

// A small PostgREST stand-in: eq / in / not.in / is.null / ilike, JSON paths
// (detail->>key), upsert, a primary-key conflict (409) and DELETE.
function makeStore() {
  const db = {};
  const writes = [];
  const table = (n) => { if (!db[n]) db[n] = []; return db[n]; };
  const PK = { pipeline_sync_state: 'source' };
  const field = (r, k) => {
    const m = k.match(/^([a-z_]+)->>([a-z_]+)$/);
    if (!m) return r[k];
    const o = r[m[1]];
    return o && typeof o === 'object' ? o[m[2]] : undefined;
  };
  const matcher = (search) => {
    const sp = new URLSearchParams(search || '');
    const conds = [];
    sp.forEach((v, k) => { if (['select', 'order', 'limit', 'on_conflict', 'or'].indexOf(k) === -1) conds.push([k, v]); });
    return (r) => conds.every(([k, v]) => {
      const x = field(r, k);
      if (v === 'is.null') return x == null;
      if (v === 'not.is.null') return x != null;
      if (v.startsWith('eq.')) return x != null && String(x) === v.slice(3);
      if (v.startsWith('in.(')) return v.slice(4, -1).split(',').indexOf(String(x)) !== -1;
      if (v.startsWith('not.in.(')) return v.slice(8, -1).split(',').indexOf(String(x)) === -1;
      if (v.startsWith('ilike.')) { const re = new RegExp('^' + v.slice(6).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i'); return re.test(String(x || '')); }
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
      const pk = sp.get('on_conflict') || PK[name] || null;
      const saved = [];
      for (const r of (Array.isArray(body) ? body : [body])) {
        const have = pk ? rows.find((x) => String(x[pk]) === String(r[pk])) : null;
        if (have) {
          if (/merge-duplicates/.test(prefer || '')) { Object.assign(have, r); saved.push(have); continue; }
          return { status: 409, data: { message: 'duplicate key value violates unique constraint' } };
        }
        const made = Object.assign({ id: crypto.randomUUID(), created_at: iso(Date.now()) }, r);
        rows.push(made); saved.push(made);
      }
      return { status: 201, data: JSON.parse(JSON.stringify(saved)) };
    }
    if (method === 'PATCH') {
      const hit = rows.filter(matches);
      hit.forEach((r) => Object.assign(r, body || {}));
      return { status: 200, data: JSON.parse(JSON.stringify(hit)) };
    }
    if (method === 'DELETE') {
      const keep = rows.filter((r) => !matches(r));
      const gone = rows.length - keep.length;
      db[name] = keep;
      return { status: 200, data: gone ? [] : [] };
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
const dt = { sent: [] };
const graph = { calls: [], override: null };
const modelCalls = [];
let modelReply = null;

// Meta's Graph API, as the stand-in answers it unless a test overrides a call.
function graphDefault(method, p) {
  if (method === 'GET' && p === 'oauth/access_token') return { status: 200, body: { access_token: TOKEN, token_type: 'bearer' } };
  if (method === 'GET' && p === WABA + '/phone_numbers') return { status: 200, body: { data: [{ id: PNID, display_phone_number: OWN_DISPLAY, verified_name: 'Khaleed Test', is_on_biz_app: true, platform_type: 'CLOUD_API' }] } };
  if (method === 'POST' && p === WABA + '/subscribed_apps') return { status: 200, body: { success: true } };
  if (method === 'DELETE' && p === WABA + '/subscribed_apps') return { status: 200, body: { success: true } };
  if (method === 'POST' && p === WABA + '/message_templates') return { status: 200, body: { id: '7001', status: 'PENDING', category: 'MARKETING' } };
  if (method === 'GET' && p === WABA + '/message_templates') return { status: 200, body: { data: [{ name: 'gp_link_khaleed_call_reminder', status: 'APPROVED', language: 'en', id: '7001' }] } };
  if (method === 'POST' && p === PNID + '/smb_app_data') return { status: 200, body: { success: true } };
  if (method === 'POST' && p === PNID + '/messages') return { status: 200, body: { messaging_product: 'whatsapp', contacts: [{ input: 'x', wa_id: 'x' }], messages: [{ id: 'wamid.SENT' + graph.calls.length }] } };
  return { status: 404, body: { error: { message: 'Unknown path ' + p, code: 803 } } };
}
const graphCalls = (method, p) => graph.calls.filter((c) => c.method === method && c.path === p);

function b64url(s) { return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
function cookieFor(role) {
  const payload = b64url(JSON.stringify({ userProfile: { email: 'super@gplink-test.local', adminRole: role }, expiresAt: Date.now() + 3600000 }));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return 'gp_admin_session=' + encodeURIComponent(payload + '.' + sig);
}
const superCookie = () => cookieFor('super_admin');
function rawReq(method, p, { raw, headers, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({ Host: SUPER_HOST }, headers || {});
    if (cookie) h.Cookie = cookie;
    if (raw) h['Content-Length'] = raw.length;
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: h }, (res) => {
      const c = []; res.on('data', (x) => c.push(x));
      res.on('end', () => { const text = Buffer.concat(c).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch { /* raw */ } resolve({ status: res.statusCode, json, raw: text, headers: res.headers }); });
    });
    r.on('error', reject); r.end(raw || null);
  });
}
const httpReq = (method, p, { body, cookie } = {}) => rawReq(method, p, { cookie, raw: body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8'), headers: body === undefined ? {} : { 'Content-Type': 'application/json' } });
const HOOK = '/api/webhooks/whatsapp-cloud';
function signedHook(payload, { secret = APP_SECRET, header } = {}) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const sig = header !== undefined ? header : 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const headers = { 'Content-Type': 'application/json' };
  if (sig !== null) headers['X-Hub-Signature-256'] = sig;
  return rawReq('POST', HOOK, { raw, headers });
}
const connectOwner = (over) => httpReq('POST', '/api/ceo/owner-whatsapp/connect', { cookie: superCookie(), body: Object.assign({ code: 'AQ-code-' + RUN_ID, waba_id: WABA }, over || {}) });
const writesTo = (t) => store.writes.filter((w) => w.table === t);
const syncRow = (source) => (store.db.pipeline_sync_state || []).find((r) => r.source === source) || null;

// A WhatsApp Cloud API "messages" delivery to a number (fields as Meta sends them).
function inbound(from, o = {}) {
  return { object: 'whatsapp_business_account', entry: [{ id: WABA, changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: OWN, phone_number_id: o.pnid || PNID },
    contacts: [{ profile: { name: o.name || 'Auntie Mo' }, wa_id: from }],
    messages: [{ from, id: 'wamid.in-' + crypto.randomBytes(4).toString('hex'), timestamp: String(Math.floor((o.at || Date.now()) / 1000)), type: o.type || 'text', text: { body: o.text || 'Secret family plans for Saturday' } }]
  } }] }] };
}
const changeOf = (field, value) => ({ object: 'whatsapp_business_account', entry: [{ id: WABA, changes: [{ field, value }] }] });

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
    if (req.method === 'GET' && u.pathname === '/chat-messages') return { status: 404, body: { message: 'no chat' } };
    if (req.method === 'POST') { dt.sent.push({ path: u.pathname, body }); return { status: 200, body: { messageId: 'dt-x' } }; }
    return { status: 404, body: {} };
  });
  process.env.AGENT_SKIP_DOTENV = 'true';
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DISABLED = 'false';
  process.env.AUTH_SECRET = 'owner-wa-test-' + RUN_ID;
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
  process.env.META_WA_APP_ID = APP_ID;
  process.env.META_WA_CONFIG_ID = CONFIG_ID;
  process.env.META_WA_APP_SECRET = APP_SECRET;
  process.env.META_WA_VERIFY_TOKEN = VERIFY;
  // The old DoubleTick variable must do nothing now; FB_LEAD_WEBHOOK_SECRET is not an app secret.
  process.env.OWNER_WHATSAPP_NUMBER = OWN;
  process.env.FB_LEAD_WEBHOOK_SECRET = 'not-the-app-secret';
  ['FB_GRAPH_VERSION', 'HAZEL_WHATSAPP_NUMBER', 'NOTIFY_TEST_RECIPIENTS', 'CONSULT_OWNER_ALERT_PHONE', 'TASK_ASSISTANT_DISABLED', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET', 'ZOOM_ACCOUNT_ID', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'GOOGLE_SERVICE_ACCOUNT_KEY'].forEach((k) => { delete process.env[k]; });
  realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    const u = String(url && url.url ? url.url : url);
    if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
    if (u.startsWith('https://graph.facebook.com/')) {
      const pu = new URL(u);
      const parts = pu.pathname.split('/').filter(Boolean);
      const version = parts.shift();
      const p = parts.join('/');
      const method = String((opts && opts.method) || 'GET').toUpperCase();
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      const call = { method, version, path: p, query: Object.fromEntries(pu.searchParams), headers: Object.assign({}, (opts && opts.headers) || {}), body };
      graph.calls.push(call);
      const out = (graph.override && graph.override(call)) || graphDefault(method, p);
      return Promise.resolve(new Response(JSON.stringify(out.body), { status: out.status, headers: { 'Content-Type': 'application/json' } }));
    }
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
beforeEach(async () => {
  for (const k of Object.keys(store.db)) delete store.db[k];
  // Through the endpoint, so the server's short connection cache is dropped too.
  await httpReq('POST', '/api/ceo/owner-whatsapp/disconnect', { cookie: superCookie() });
  store.writes.length = 0;
  graph.calls.length = 0; graph.override = null;
  dt.sent.length = 0;
  modelCalls.length = 0; modelReply = null;
});

// ── the webhook ─────────────────────────────────────────────────────────────
describe('GET /api/webhooks/whatsapp-cloud: Meta\'s handshake', () => {
  it('answers the challenge for our verify token, as plain text', async () => {
    const r = await rawReq('GET', HOOK + '?hub.mode=subscribe&hub.verify_token=' + encodeURIComponent(VERIFY) + '&hub.challenge=1158201444');
    expect(r.status).toBe(200);
    expect(r.raw).toBe('1158201444');
    expect(r.headers['content-type']).toMatch(/^text\/plain/);
  });
  it('refuses a wrong token, or a missing mode', async () => {
    expect((await rawReq('GET', HOOK + '?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1')).status).toBe(403);
    expect((await rawReq('GET', HOOK + '?hub.verify_token=' + encodeURIComponent(VERIFY) + '&hub.challenge=1')).status).toBe(403);
  });
});

describe('POST /api/webhooks/whatsapp-cloud: the signature', () => {
  it('a wrong, missing or malformed X-Hub-Signature-256 is 401 and nothing happens', async () => {
    expect((await connectOwner()).status).toBe(200);
    store.writes.length = 0; graph.calls.length = 0;
    expect((await signedHook(inbound('447700900111'), { secret: 'someone-else' })).status).toBe(401);
    expect((await signedHook(inbound('447700900111'), { header: null })).status).toBe(401);
    expect((await signedHook(inbound('447700900111'), { header: 'sha1=abc' })).status).toBe(401);
    // FB_LEAD_WEBHOOK_SECRET is not the app secret, and is never used as one.
    expect((await signedHook(inbound('447700900111'), { secret: 'not-the-app-secret' })).status).toBe(401);
    expect(store.writes).toEqual([]);
    expect(syncRow(ow.INBOUND_SOURCE)).toBeNull();
  });
  it('is 503 when the app is not set up (checked in the handler before anything is read)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const at = src.indexOf('async function handleWhatsappCloudWebhook(req, res) {');
    const fn = src.slice(at, src.indexOf('\n}\n', at));
    expect(fn).toContain("if (!OWNER_WA_ENABLED) { sendJson(res, 503, { ok: false, message: 'Webhook not configured' }); return; }");
    expect(fn.indexOf('OWNER_WA_ENABLED')).toBeLessThan(fn.indexOf('readRawBody'));
    expect(src).toContain('const OWNER_WA_ENABLED = !!(META_WA_APP_ID && META_WA_CONFIG_ID && META_WA_APP_SECRET);');
    // There is no fallback to the lead webhook's query-string secret.
    expect(src).toContain("const META_WA_APP_SECRET = String(process.env.META_WA_APP_SECRET || '').trim();");
    expect(src).not.toMatch(/META_WA_APP_SECRET[^\n]*FB_LEAD_WEBHOOK_SECRET/);
  });
});

describe('POST /api/webhooks/whatsapp-cloud: a message to his number', () => {
  const lead = (phone) => ({ id: 'lead-own-' + crypto.randomBytes(3).toString('hex'), kind: 'gp', name: 'Aisha Khan', email: 'aisha@example.co.uk', phone, status: 'new', created_at: iso(Date.now() - 2 * DAY),
    metadata: { source: 'meta_lead_ad', consult: { token: 'tok-' + crypto.randomBytes(12).toString('hex'), qualified: true, is_gp: true, call_booked: false, nudges: [] } } });

  it('records when the sender last wrote, as a keyed hash only: no number, no words, no name kept', async () => {
    expect((await connectOwner()).status).toBe(200);
    store.writes.length = 0;
    const at = Date.now() - 5 * 60000;
    const r = await signedHook(inbound('447700900111', { at, name: 'Auntie Mo', text: 'Secret family plans for Saturday' }));
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true });
    const row = syncRow(ow.INBOUND_SOURCE);
    const key = ow.senderKey('447700900111', APP_SECRET);
    expect(row.detail.senders).toEqual({ [key]: iso(Math.floor(at / 1000) * 1000) });
    const everything = JSON.stringify(store.db) + JSON.stringify(store.writes);
    ['447700900111', '7700900111', '700900111', 'Secret family plans', 'Auntie Mo'].forEach((s) => expect(everything).not.toContain(s));
    // Only that row was written (and the consult lookup only read).
    expect(store.writes.map((w) => w.table + ':' + w.method)).toEqual(['pipeline_sync_state:POST']);
  });

  it('a consult lead replying to his number stops the automated chase', async () => {
    expect((await connectOwner()).status).toBe(200);
    store.db.site_enquiries = [lead('+44 7700 900222')];
    const r = await signedHook(inbound('447700900222', { text: 'Thanks, see you then' }));
    expect(r.status).toBe(200);
    expect(store.db.site_enquiries[0].metadata.consult).toMatchObject({ stopped: 'replied', replied_via: 'whatsapp' });
    expect(writesTo('doubletick_messages')).toEqual([]);
    expect(writesTo('registration_tasks')).toEqual([]);
    expect(dt.sent).toEqual([]);
    expect(modelCalls).toEqual([]);
  });

  it('a later message keeps the latest time; reactions and system notices do not count', async () => {
    expect((await connectOwner()).status).toBe(200);
    const key = ow.senderKey('447700900333', APP_SECRET);
    const t1 = Math.floor((Date.now() - 3 * HOUR) / 1000) * 1000;
    const t2 = Math.floor((Date.now() - HOUR) / 1000) * 1000;
    await signedHook(inbound('447700900333', { at: t2 }));
    await signedHook(inbound('447700900333', { at: t1 }));   // an older one arriving late never moves it back... or forward
    expect(syncRow(ow.INBOUND_SOURCE).detail.senders[key]).toBe(iso(t2));
    await signedHook(inbound('447700900444', { type: 'reaction' }));
    expect(syncRow(ow.INBOUND_SOURCE).detail.senders[ow.senderKey('447700900444', APP_SECRET)]).toBeUndefined();
  });

  it('a message for another phone_number_id (e.g. the business number on a shared account) is ignored', async () => {
    expect((await connectOwner()).status).toBe(200);
    store.db.site_enquiries = [lead('+44 7700 900555')];
    store.writes.length = 0;
    const r = await signedHook(inbound('447700900555', { pnid: '999888777666' }));
    expect(r.status).toBe(200);
    expect(store.writes).toEqual([]);
    expect(store.db.site_enquiries[0].metadata.consult.stopped).toBeUndefined();
  });

  it('nothing is recorded while his WhatsApp is not connected', async () => {
    const r = await signedHook(inbound('447700900666'));
    expect(r.status).toBe(200);
    expect(store.writes).toEqual([]);
  });

  it('his own replies (echoes), history, contacts and account events: answered 200, nothing stored', async () => {
    expect((await connectOwner()).status).toBe(200);
    store.writes.length = 0;
    const meta = { display_phone_number: OWN, phone_number_id: PNID };
    for (const [field, value] of [
      ['smb_message_echoes', { messaging_product: 'whatsapp', metadata: meta, message_echoes: [{ from: OWN, to: '447700900777', id: 'wamid.e1', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Love you mum' } }] }],
      ['history', { messaging_product: 'whatsapp', metadata: meta, history: [{ metadata: { phase: 0, chunk_order: 1, progress: 10 }, threads: [{ id: '447700900777', messages: [{ from: '447700900777', type: 'text', text: { body: 'old chat' } }] }] }] }],
      ['smb_app_state_sync', { messaging_product: 'whatsapp', metadata: meta, state_sync: [{ type: 'contact', contact: { full_name: 'Cousin Bea', phone_number: '447700900888' }, action: 'add' }] }],
      ['account_update', { event: 'PARTNER_ADDED', waba_info: { waba_id: WABA } }]
    ]) {
      const r = await signedHook(changeOf(field, value));
      expect(r.status).toBe(200);
    }
    expect(store.writes).toEqual([]);
    const everything = JSON.stringify(store.db);
    ['Love you mum', 'old chat', 'Cousin Bea', '447700900888', '447700900777'].forEach((s) => expect(everything).not.toContain(s));
  });

  it('a template decision for our reminder is saved on the connection; other templates are not', async () => {
    expect((await connectOwner()).status).toBe(200);
    expect(syncRow(ow.CONNECTION_SOURCE).detail.templates.gp_link_khaleed_call_reminder.status).toBe('PENDING');
    store.writes.length = 0;
    await signedHook(changeOf('message_template_status_update', { event: 'APPROVED', message_template_id: 7001, message_template_name: 'gp_link_khaleed_call_reminder', message_template_language: 'en', reason: 'NONE' }));
    expect(syncRow(ow.CONNECTION_SOURCE).detail.templates.gp_link_khaleed_call_reminder).toMatchObject({ status: 'APPROVED', reason: null });
    // Written only if the connection is still the one that was read.
    const patch = writesTo('pipeline_sync_state').filter((w) => w.method === 'PATCH');
    expect(patch).toHaveLength(1);
    expect(decodeURIComponent(patch[0].query)).toContain('detail->>connected_at=eq.' + syncRow(ow.CONNECTION_SOURCE).detail.connected_at);
    await signedHook(changeOf('message_template_status_update', { event: 'REJECTED', message_template_name: 'someone_elses_template', reason: 'INCORRECT_CATEGORY' }));
    expect(syncRow(ow.CONNECTION_SOURCE).detail.templates.gp_link_khaleed_call_reminder.status).toBe('APPROVED');
    const st = await httpReq('GET', '/api/ceo/owner-whatsapp', { cookie: superCookie() });
    expect(st.json.connected.template_status).toBe('APPROVED');
  });
});

// ── connecting ──────────────────────────────────────────────────────────────
describe('/api/ceo/owner-whatsapp: status, connect and disconnect', () => {
  it('needs a super-admin session: no session and a consultant are refused, and Meta is never called', async () => {
    for (const [m, p] of [['GET', '/api/ceo/owner-whatsapp'], ['POST', '/api/ceo/owner-whatsapp/connect'], ['POST', '/api/ceo/owner-whatsapp/disconnect']]) {
      const none = await httpReq(m, p, { body: m === 'POST' ? { code: 'x', waba_id: WABA } : undefined });
      expect(none.status).toBe(401);
      const consultant = await httpReq(m, p, { cookie: cookieFor('consultant'), body: m === 'POST' ? { code: 'x', waba_id: WABA } : undefined });
      expect(consultant.status).toBe(403);
    }
    expect(graph.calls).toEqual([]);
    expect(store.writes).toEqual([]);
  });

  it('status before connecting: set up, not connected, and what the popup needs', async () => {
    const r = await httpReq('GET', '/api/ceo/owner-whatsapp', { cookie: superCookie() });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, enabled: true, appId: APP_ID, configId: CONFIG_ID, graphVersion: GV, connected: null });
  });

  it('Meta refusing the required chat sync does not stop the connection, and says so', async () => {
    graph.override = (c) => (c.path === PNID + '/smb_app_data') ? { status: 400, body: { error: { message: 'Sync not allowed', code: 100 } } } : null;
    const r = await connectOwner();
    graph.override = null;
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    const sync = r.json.steps.find((s) => s.step === 'sync');
    expect(sync.ok).toBe(false);
    expect(sync.message).toMatch(/Meta may disconnect your number after 24 hours/);
    expect(JSON.stringify(r.json)).not.toContain(TOKEN);
  });

  it('connects: code exchanged, number looked up, app subscribed, saved with the token sealed, template created; the token is never in a response', async () => {
    const r = await connectOwner();
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(r.json.message).toBe('Connected: your WhatsApp ending 243 now sends from the dashboard.');
    expect(r.json.steps.map((s) => [s.step, s.ok])).toEqual([['exchange', true], ['phone', true], ['subscribe', true], ['save', true], ['sync', true], ['template', true]]);
    expect(r.json.connected).toEqual({ number: '+••••••••243', verified_name: 'Khaleed Test', connected_at: expect.any(String), template_status: 'PENDING', needs_reconnect: false });
    // The calls, in order, with what Meta needs.
    expect(graph.calls.map((c) => c.method + ' ' + c.path)).toEqual(['GET oauth/access_token', 'GET ' + WABA + '/phone_numbers', 'POST ' + WABA + '/subscribed_apps', 'POST ' + PNID + '/smb_app_data', 'POST ' + PNID + '/smb_app_data', 'POST ' + WABA + '/message_templates']);
    expect(graph.calls.every((c) => c.version === GV)).toBe(true);
    expect(graph.calls[0].query).toEqual({ client_id: APP_ID, client_secret: APP_SECRET, code: 'AQ-code-' + RUN_ID });
    expect(graph.calls[0].headers.Authorization).toBeUndefined();
    expect(graph.calls[1].query).toEqual({ fields: 'id,display_phone_number,verified_name,is_on_biz_app,platform_type' });
    graph.calls.slice(1).forEach((c) => expect(c.headers.Authorization).toBe('Bearer ' + TOKEN));
    // Meta's required sync: contacts first, then history (nothing it sends is stored).
    expect(graph.calls[3].body).toEqual({ messaging_product: 'whatsapp', sync_type: 'smb_app_state_sync' });
    expect(graph.calls[4].body).toEqual({ messaging_product: 'whatsapp', sync_type: 'history' });
    expect(graph.calls[5].body).toEqual({
      name: 'gp_link_khaleed_call_reminder', language: 'en', category: 'MARKETING', parameter_format: 'positional',
      components: [{ type: 'BODY', text: 'Hi {{1}}, looking forward to our chat {{2}} 😊\n\nHere\'s the Zoom link: {{3}}\n\nSpeak soon!',
        example: { body_text: [['Kanza', 'on Saturday 12 Dec at 11pm UK time', 'https://us06web.zoom.us/j/85394853907']] } }]
    });
    // No /register for a coexistence number.
    expect(graph.calls.some((c) => /\/register$/.test(c.path))).toBe(false);
    // Saved: the token only sealed.
    const d = syncRow(ow.CONNECTION_SOURCE).detail;
    expect(d).toMatchObject({ waba_id: WABA, phone_number_id: PNID, number: OWN, verified_name: 'Khaleed Test', connected_by: 'super@gplink-test.local' });
    expect(d.token).toBeUndefined();
    expect(ow.openToken(d.token_enc, APP_SECRET)).toBe(TOKEN);
    expect(ow.openToken(d.token_enc, 'another-secret')).toBe('');
    expect(JSON.stringify(store.db)).not.toContain(TOKEN);
    expect(r.raw).not.toContain(TOKEN);
    expect(r.raw).not.toContain(APP_SECRET);
    // Status says so, without the token or the full number.
    const st = await httpReq('GET', '/api/ceo/owner-whatsapp', { cookie: superCookie() });
    expect(st.json.connected).toMatchObject({ number: '+••••••••243', verified_name: 'Khaleed Test', template_status: 'PENDING' });
    expect(st.raw).not.toContain(TOKEN);
    expect(st.raw).not.toContain(OWN);
    // The board's read of pipeline_sync_state leaves these rows out.
    expect(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8')).toContain("supabaseDbRequest('pipeline_sync_state', 'select=*&source=not.in.(owner_whatsapp_cloud,owner_whatsapp_inbound)')");
  });

  it('a template that already exists is fine: its status is looked up', async () => {
    graph.override = (c) => (c.method === 'POST' && c.path === WABA + '/message_templates')
      ? { status: 400, body: { error: { message: 'Invalid parameter', type: 'OAuthException', code: 100, error_subcode: 2388024, error_user_title: 'Content in this language already exists', error_user_msg: 'Content for English already exists.' } } }
      : null;
    const r = await connectOwner();
    expect(r.status).toBe(200);
    expect(r.json.steps.find((s) => s.step === 'template')).toEqual({ step: 'template', ok: true, message: 'The call reminder message was already on your account (approved).' });
    expect(graphCalls('GET', WABA + '/message_templates')[0].query).toEqual({ name: 'gp_link_khaleed_call_reminder', fields: 'name,status,language' });
    expect(r.json.connected.template_status).toBe('APPROVED');
  });

  it('Meta\'s own words come through when it refuses: the code, the subscription, the template', async () => {
    graph.override = (c) => (c.path === 'oauth/access_token') ? { status: 400, body: { error: { message: 'This authorization code has expired.', type: 'OAuthException', code: 100, error_subcode: 36007 } } } : null;
    const r1 = await connectOwner();
    expect(r1.status).toBe(502);
    expect(r1.json.ok).toBe(false);
    expect(r1.json.message).toBe('Not connected. Meta did not accept the sign-in code: This authorization code has expired. (code 100/36007). The code lasts 5 minutes; try Connect again.');
    expect(syncRow(ow.CONNECTION_SOURCE)).toBeNull();

    graph.calls.length = 0;
    graph.override = (c) => (c.path === WABA + '/subscribed_apps') ? { status: 403, body: { error: { message: '(#200) Permissions error', code: 200 } } } : null;
    const r2 = await connectOwner();
    expect(r2.status).toBe(502);
    expect(r2.json.message).toBe('Not connected. Meta did not let GP Link listen for messages to your number: (#200) Permissions error (code 200). Nothing was saved.');
    expect(syncRow(ow.CONNECTION_SOURCE)).toBeNull();
    expect(r2.raw).not.toContain(TOKEN);

    graph.override = (c) => (c.method === 'POST' && c.path === WABA + '/message_templates') ? { status: 400, body: { error: { message: 'Invalid parameter', code: 100, error_user_msg: 'The body has too many variables for its length. ' + TOKEN } } } : null;
    const r3 = await connectOwner();
    expect(r3.status).toBe(200);
    expect(r3.json.ok).toBe(true);
    expect(r3.json.steps.find((s) => s.step === 'template')).toEqual({ step: 'template', ok: false, message: 'Meta did not accept the call reminder message: The body has too many variables for its length. [token] (code 100)' });
    expect(r3.raw).not.toContain(TOKEN);
    expect(r3.json.connected.template_status).toBeNull();
  });

  it('several numbers on the account: the one on the WhatsApp Business app, or the one Meta named; otherwise it says so', async () => {
    const two = [{ id: '700000000001', display_phone_number: '+61 494 391 968', verified_name: 'GP Link', is_on_biz_app: false }, { id: PNID, display_phone_number: OWN_DISPLAY, verified_name: 'Khaleed Test', is_on_biz_app: true }];
    graph.override = (c) => (c.path === WABA + '/phone_numbers') ? { status: 200, body: { data: two } } : null;
    const r1 = await connectOwner();
    expect(r1.status).toBe(200);
    expect(syncRow(ow.CONNECTION_SOURCE).detail.phone_number_id).toBe(PNID);

    await httpReq('POST', '/api/ceo/owner-whatsapp/disconnect', { cookie: superCookie() });
    graph.override = (c) => (c.path === WABA + '/phone_numbers') ? { status: 200, body: { data: two.map((p) => Object.assign({}, p, { is_on_biz_app: false })) } } : null;
    const r2 = await connectOwner();
    expect(r2.status).toBe(409);
    expect(r2.json.message).toBe('Not connected. That WhatsApp account has 2 numbers and Meta did not say which one you connected. Nothing was saved.');
    expect(syncRow(ow.CONNECTION_SOURCE)).toBeNull();
    expect(graphCalls('POST', WABA + '/subscribed_apps')).toHaveLength(1);   // only the first, good, connect

    const r3 = await connectOwner({ phone_number_id: PNID });
    expect(r3.status).toBe(200);
    expect(syncRow(ow.CONNECTION_SOURCE).detail.number).toBe(OWN);

    // Never the business number.
    await httpReq('POST', '/api/ceo/owner-whatsapp/disconnect', { cookie: superCookie() });
    const r4 = await connectOwner({ phone_number_id: '700000000001' });
    expect(r4.status).toBe(409);
    expect(r4.json.message).toMatch(/^Not connected\. That is the GP Link business number, which stays on DoubleTick\./);
    expect(syncRow(ow.CONNECTION_SOURCE)).toBeNull();

    // No numbers at all.
    graph.override = (c) => (c.path === WABA + '/phone_numbers') ? { status: 200, body: { data: [] } } : null;
    const r5 = await connectOwner();
    expect(r5.status).toBe(409);
    expect(r5.json.message).toBe('Not connected. That WhatsApp account has no phone number on it. Nothing was saved.');
  });

  it('refuses a request without a code or an account id, before calling Meta', async () => {
    expect((await connectOwner({ code: '' })).status).toBe(400);
    expect((await connectOwner({ waba_id: 'abc' })).status).toBe(400);
    expect(graph.calls).toEqual([]);
  });

  it('disconnect: unsubscribes, removes the connection and the inbound times', async () => {
    expect((await connectOwner()).status).toBe(200);
    await signedHook(inbound('447700900999'));
    expect(syncRow(ow.INBOUND_SOURCE)).not.toBeNull();
    graph.calls.length = 0;
    const r = await httpReq('POST', '/api/ceo/owner-whatsapp/disconnect', { cookie: superCookie() });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    expect(graph.calls.map((c) => c.method + ' ' + c.path)).toEqual(['DELETE ' + WABA + '/subscribed_apps']);
    expect(graph.calls[0].headers.Authorization).toBe('Bearer ' + TOKEN);
    expect(syncRow(ow.CONNECTION_SOURCE)).toBeNull();
    expect(syncRow(ow.INBOUND_SOURCE)).toBeNull();
    const st = await httpReq('GET', '/api/ceo/owner-whatsapp', { cookie: superCookie() });
    expect(st.json.connected).toBeNull();
    // A late template decision cannot bring the connection back.
    await signedHook(changeOf('message_template_status_update', { event: 'APPROVED', message_template_name: 'gp_link_khaleed_call_reminder' }));
    expect(syncRow(ow.CONNECTION_SOURCE)).toBeNull();
  });
});

// ── the task assistant sends from his number through the Cloud API ─────────
describe('the CEO task assistant and his own WhatsApp on the Cloud API', () => {
  const personRow = (id, name, chatId, wa) => ({
    id, name, phone: null, email: null, user_id: null, stage: 'warm', source: 'whatsapp_personal', source_ref: chatId, practice_name: null, status_note: 'Chatting',
    next_step: 'Reply to her', waiting_on_owner: true, wait_note: 'She wrote', last_message_at: iso(Date.now() - 2 * HOUR), last_message_from: 'them', last_message_snippet: 'Hi',
    metadata: { wa_recent: wa }, created_at: iso(Date.now() - 20 * DAY), updated_at: iso(Date.now() - 2 * HOUR)
  });
  const seed = (rows) => {
    const keep = (store.db.pipeline_sync_state || []).filter((r) => r.source === ow.CONNECTION_SOURCE || r.source === ow.INBOUND_SOURCE);
    Object.assign(store.db, { pipeline_people: rows, pipeline_events: [], pipeline_sync_state: keep, site_enquiries: [], xero_invoices: [], doubletick_messages: [] });
  };
  const kana = (id = KANA, name = 'Dr Kana Bellweather') => personRow(id, name, '447700900123@c.us', [{ t: iso(Date.now() - 2 * HOUR), from: 'them', text: 'See you Saturday!' }]);
  const PLAN_TEXT = { summary: 'Reply to Kana on your WhatsApp.', steps: [{ kind: 'whatsapp_personal', text: 'Hi Kana, see you Saturday!' }], needs_from_owner: null, next_step_after: 'Wait for her reply', confidence: 0.8 };

  it('she wrote to his number in the last 24 hours (the webhook saw it): free text goes from his number with the stored token', async () => {
    expect((await connectOwner()).status).toBe(200);
    expect((await signedHook(inbound('447700900123', { at: Date.now() - 2 * HOUR, name: 'Kana' }))).status).toBe(200);
    seed([kana()]);
    graph.calls.length = 0;
    modelReply = PLAN_TEXT;
    const c = superCookie();
    const planned = await httpReq('POST', '/api/ceo/assist/plan', { cookie: c, body: { kind: 'person', id: KANA } });
    expect(planned.status).toBe(200);
    expect(planned.json.plan.steps[0]).toMatchObject({ kind: 'whatsapp_personal', auto: true, note: ta.OWN_AUTO_NOTE });
    expect(planned.json.plan.own_connect).toBe(false);
    expect(graph.calls).toEqual([]);   // nothing sent before Approve
    const done = await httpReq('POST', '/api/ceo/assist/execute', { cookie: c, body: { plan_id: planned.json.plan.id } });
    expect(done.status).toBe(200);
    expect(done.json.results[0]).toMatchObject({ ok: true, message: 'Sent from your own WhatsApp to Dr Kana Bellweather.' });
    expect(graph.calls.map((x) => x.method + ' ' + x.path)).toEqual(['POST ' + PNID + '/messages']);
    expect(graph.calls[0].headers.Authorization).toBe('Bearer ' + TOKEN);
    expect(graph.calls[0].headers['Content-Type']).toBe('application/json');
    expect(graph.calls[0].body).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '447700900123', type: 'text', text: { body: 'Hi Kana, see you Saturday!', preview_url: true } });
    expect(dt.sent).toEqual([]);   // never DoubleTick for his number
  });

  it('more than 24 hours since she wrote to his number: the call reminder template goes from his number', async () => {
    expect((await connectOwner()).status).toBe(200);
    expect((await signedHook(inbound('447700900555', { at: Date.now() - 30 * HOUR }))).status).toBe(200);
    const callDay = new Date(Date.now() + 3 * DAY);
    const date = callDay.toISOString().slice(0, 10);
    const dayWords = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(callDay);
    seed([personRow(LENA, 'Dr Lena Marsh', '447700900555@c.us', [
      { t: iso(Date.now() - 2 * DAY), from: 'me', text: 'Lovely, ' + dayWords + ' at 9am your time works. Link: ' + ZOOM },
      { t: iso(Date.now() - 30 * HOUR), from: 'them', text: 'Great, thanks' }
    ])]);
    graph.calls.length = 0;
    modelReply = { summary: 'Remind Lena about the call on your WhatsApp.', steps: [{ kind: 'zoom_meeting', existing_link: ZOOM, topic: 'GP Link chat' }, { kind: 'whatsapp_personal', mode: 'reminder', date, time: '09:00', timezone: 'Europe/London' }], needs_from_owner: null, next_step_after: 'Have the call', confidence: 0.9 };
    const c = superCookie();
    const planned = await httpReq('POST', '/api/ceo/assist/plan', { cookie: c, body: { kind: 'person', id: LENA } });
    expect(planned.status).toBe(200);
    expect(planned.json.plan.steps.map((s) => s.kind)).toEqual(['zoom_meeting', 'whatsapp_personal']);
    expect(planned.json.plan.steps[1].label).toBe('Call reminder from your own WhatsApp');
    const done = await httpReq('POST', '/api/ceo/assist/execute', { cookie: c, body: { plan_id: planned.json.plan.id } });
    expect(done.status).toBe(200);
    const when = 'on ' + ta.callWords(ta.zonedToMs(date, '09:00', 'Europe/London'), 'Europe/London');
    expect(graph.calls).toHaveLength(1);
    expect(graph.calls[0].path).toBe(PNID + '/messages');
    expect(graph.calls[0].headers.Authorization).toBe('Bearer ' + TOKEN);
    expect(graph.calls[0].body).toEqual({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: '447700900555', type: 'template',
      template: { name: 'gp_link_khaleed_call_reminder', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Lena' }, { type: 'text', text: when }, { type: 'text', text: ZOOM }] }] }
    });
    expect(done.json.results[1]).toMatchObject({ ok: true, message: 'Call reminder sent from your own WhatsApp to Dr Lena Marsh.' });
    expect(dt.sent).toEqual([]);
  });

  it('Meta refusing a message is reported in its own words, with the words ready to send by hand', async () => {
    expect((await connectOwner()).status).toBe(200);
    expect((await signedHook(inbound('447700900123', { at: Date.now() - HOUR }))).status).toBe(200);
    seed([kana(MIRA, 'Dr Mira Kana')]);
    graph.override = (c) => (c.path === PNID + '/messages') ? { status: 400, body: { error: { message: '(#131047) Re-engagement message', code: 131047, error_data: { messaging_product: 'whatsapp', details: 'Message failed to send because more than 24 hours have passed since the customer last replied to this number.' } } } } : null;
    modelReply = PLAN_TEXT;
    const c = superCookie();
    const planned = await httpReq('POST', '/api/ceo/assist/plan', { cookie: c, body: { kind: 'person', id: MIRA } });
    expect(planned.status).toBe(200);
    const done = await httpReq('POST', '/api/ceo/assist/execute', { cookie: c, body: { plan_id: planned.json.plan.id } });
    expect(done.status).toBe(502);
    expect(done.json.results[0]).toMatchObject({ ok: false, fallback: true });
    expect(done.json.results[0].message).toBe('Your own WhatsApp did not accept it: (#131047) Re-engagement message: Message failed to send because more than 24 hours have passed since the customer last replied to this number. (code 131047). Nothing was sent; it is typed in for you in WhatsApp if you want to send it yourself.');
    expect(done.json.results[0].open_url).toMatch(/^https:\/\/wa\.me\/447700900123\?text=/);
    expect(done.raw).not.toContain(TOKEN);
  });

  it('not connected: the step says so, offers "Connect my WhatsApp", and opens WhatsApp for him to send', async () => {
    seed([kana(NOOR, 'Dr Noor Kana')]);
    modelReply = PLAN_TEXT;
    const c = superCookie();
    const planned = await httpReq('POST', '/api/ceo/assist/plan', { cookie: c, body: { kind: 'person', id: NOOR } });
    expect(planned.status).toBe(200);
    const step = planned.json.plan.steps[0];
    expect(step).toMatchObject({ kind: 'whatsapp_personal', auto: false, connect: true });
    expect(step.note).toBe('Can\'t send automatically: your own WhatsApp is not connected to the API yet. Opens WhatsApp with this typed in; you press send.');
    expect(planned.json.plan.own_connect).toBe(true);
    const done = await httpReq('POST', '/api/ceo/assist/execute', { cookie: c, body: { plan_id: planned.json.plan.id } });
    expect(done.json.results[0]).toMatchObject({ ok: true, fallback: true, connect: true });
    expect(graph.calls).toEqual([]);
    expect(dt.sent).toEqual([]);   // OWNER_WHATSAPP_NUMBER is set in this test and does nothing now
  });
});

// ── DoubleTick: the business number only, as before ────────────────────────
describe('POST /api/webhooks/doubletick: every inbound message is business-number traffic', () => {
  const hook = (body) => httpReq('POST', '/api/webhooks/doubletick?secret=test-dt-webhook', { body });
  for (const [label, to] of [['named in `to`', BUSINESS], ['written with + and spaces', '+61 494 391 968'], ['not named at all', undefined]]) {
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
  it('the DoubleTick owner-number path is gone from the server', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    ['OWNER_WHATSAPP_NUMBER', 'isOwnerWhatsappNumber', "action: 'other_number'"].forEach((s) => expect(src).not.toContain(s));
  });
});

// ── the pieces on their own ─────────────────────────────────────────────────
describe('lib/owner-whatsapp-cloud.js', () => {
  it('config: enabled only with app id, config id and app secret', () => {
    expect(ow.isEnabled(ow.makeConfig({ appId: '1', configId: '2', appSecret: '3' }, 'v26.0'))).toBe(true);
    expect(ow.isEnabled(ow.makeConfig({ appId: '1', configId: '2' }, 'v26.0'))).toBe(false);
    expect(ow.isEnabled(ow.makeConfig({ appId: '1', appSecret: '3' }, 'v26.0'))).toBe(false);
    expect(ow.makeConfig({}, '').graphVersion).toBe('v26.0');
  });

  it('not set up: status says so, connect is refused without calling Meta, nothing is read', async () => {
    const calls = [];
    const lib = ow.create(ow.makeConfig({}, 'v26.0'), { sb: async () => { calls.push('sb'); return { ok: true, data: [] }; }, fetch: async () => { calls.push('fetch'); return new Response('{}'); } });
    expect(await lib.status()).toEqual({ ok: true, enabled: false, appId: null, configId: null, graphVersion: 'v26.0', connected: null });
    const c = await lib.connect({ code: 'x', waba_id: WABA });
    expect(c.status).toBe(503);
    expect(await lib.loadConnection()).toBeNull();
    expect(calls).toEqual([]);
  });

  it('signature: sha256 over the raw bytes with the app secret, compared safely', () => {
    const raw = Buffer.from('{"a":1}');
    const good = 'sha256=' + crypto.createHmac('sha256', 's3cret').update(raw).digest('hex');
    expect(ow.verifySignature(raw, good, 's3cret')).toBe(true);
    expect(ow.verifySignature(Buffer.from('{"a": 1}'), good, 's3cret')).toBe(false);   // re-serialised JSON is not the raw body
    expect(ow.verifySignature(raw, good, 'other')).toBe(false);
    expect(ow.verifySignature(raw, good.slice(0, -2), 's3cret')).toBe(false);
    expect(ow.verifySignature(raw, good, '')).toBe(false);
    expect(ow.verifySignature(raw, undefined, 's3cret')).toBe(false);
  });

  it('handshake: subscribe + the verify token, nothing else (also a token of another byte length)', () => {
    const p = (o) => new URLSearchParams(o);
    expect(ow.verifyHandshake(p({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok', 'hub.challenge': '42' }), { verifyToken: 'tok' })).toEqual({ status: 200, body: '42' });
    expect(ow.verifyHandshake(p({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tök', 'hub.challenge': '42' }), { verifyToken: 'tok' }).status).toBe(403);
    expect(ow.verifyHandshake(p({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '42' }), { verifyToken: '' }).status).toBe(403);
  });

  it('a sender key is an HMAC of the last 9 digits: the same person however the number is written, never the digits', () => {
    const a = ow.senderKey('447700900123', 'k');
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(ow.senderKey('+44 7700 900123', 'k')).toBe(a);
    expect(ow.senderKey('07700900123', 'k')).toBe(a);
    expect(ow.senderKey('447700900123', 'other')).not.toBe(a);
    expect(a).not.toContain('700900123');
    expect(ow.senderKey('123', 'k')).toBe('');
    expect(ow.maskNumber('61400111243')).toBe('+••••••••243');
  });

  // A tiny pipeline_sync_state for the window's read-modify-write.
  function syncSb(opts = {}) {
    const rows = {};
    const log = [];
    const sb = async (t, q, o = {}) => {
      const sp = new URLSearchParams(q);
      const method = o.method || 'GET';
      log.push(method);
      const src = (sp.get('source') || '').replace(/^eq\./, '');
      if (method === 'GET') return { ok: true, data: rows[src] ? [JSON.parse(JSON.stringify(rows[src]))] : [] };
      if (method === 'POST') {
        const r = o.body[0];
        if (rows[r.source]) return { ok: false, status: 409, data: {} };
        rows[r.source] = JSON.parse(JSON.stringify(r));
        return { ok: true, data: [r] };
      }
      if (method === 'PATCH') {
        if (opts.beforePatch) opts.beforePatch(rows);
        const vq = sp.get('detail->>v');
        const cur = rows[src];
        if (!cur || 'eq.' + cur.detail.v !== vq) return { ok: true, data: [] };   // someone wrote in between
        Object.assign(cur, JSON.parse(JSON.stringify(o.body)));
        return { ok: true, data: [cur] };
      }
      return { ok: true, data: [] };
    };
    return { sb, rows, log };
  }
  const T0 = Date.UTC(2026, 11, 12, 10, 0, 0);

  it('the window: a write that races another is retried, and both senders are kept', async () => {
    let raced = false;
    const s = syncSb({ beforePatch: (rows) => {
      if (raced) return; raced = true;
      // Another delivery wrote between our read and our write.
      rows[ow.INBOUND_SOURCE].detail = { v: rows[ow.INBOUND_SOURCE].detail.v + 1, senders: Object.assign({}, rows[ow.INBOUND_SOURCE].detail.senders, { other: iso(T0 - 60000) }) };
    } });
    s.rows[ow.INBOUND_SOURCE] = { source: ow.INBOUND_SOURCE, detail: { v: 3, senders: {} } };
    const lib = ow.create(ow.makeConfig({ appId: '1', configId: '2', appSecret: 'k' }, 'v26.0'), { sb: s.sb, fetch: async () => new Response('{}'), now: () => T0, log: () => {} });
    expect(await lib.recordInbound({ mine: T0 - 1000 })).toBe(true);
    expect(s.rows[ow.INBOUND_SOURCE].detail).toEqual({ v: 5, senders: { mine: iso(T0 - 1000), other: iso(T0 - 60000) } });
  });

  it('the window: entries older than 48 hours are dropped, an older time never replaces a newer one, and a lost write only closes it', async () => {
    const s = syncSb();
    s.rows[ow.INBOUND_SOURCE] = { source: ow.INBOUND_SOURCE, detail: { v: 1, senders: { old: iso(T0 - 49 * HOUR), keep: iso(T0 - 47 * HOUR), newer: iso(T0 - HOUR) } } };
    const lib = ow.create(ow.makeConfig({ appId: '1', configId: '2', appSecret: 'k' }, 'v26.0'), { sb: s.sb, fetch: async () => new Response('{}'), now: () => T0, log: () => {} });
    expect(await lib.recordInbound({ newer: T0 - 5 * HOUR, fresh: T0 - 10 })).toBe(true);
    expect(s.rows[ow.INBOUND_SOURCE].detail.senders).toEqual({ keep: iso(T0 - 47 * HOUR), newer: iso(T0 - HOUR), fresh: iso(T0 - 10) });
    // Three conflicting writers in a row: it gives up, and nothing was opened.
    const busy = syncSb({ beforePatch: (rows) => { rows[ow.INBOUND_SOURCE].detail.v += 1; } });
    busy.rows[ow.INBOUND_SOURCE] = { source: ow.INBOUND_SOURCE, detail: { v: 1, senders: {} } };
    const lib2 = ow.create(ow.makeConfig({ appId: '1', configId: '2', appSecret: 'k' }, 'v26.0'), { sb: busy.sb, fetch: async () => new Response('{}'), now: () => T0, log: () => {} });
    expect(await lib2.recordInbound({ x: T0 })).toBe(false);
    expect(busy.rows[ow.INBOUND_SOURCE].detail.senders).toEqual({});
    expect(await lib2.lastInboundAt('447700900123')).toBeNull();
  });

  it('lastInboundAt reads the hash for the doctor\'s number; an unreadable record throws (the assistant treats it as closed)', async () => {
    const s = syncSb();
    s.rows[ow.INBOUND_SOURCE] = { source: ow.INBOUND_SOURCE, detail: { v: 1, senders: { [ow.senderKey('447700900123', 'k')]: iso(T0 - HOUR) } } };
    const lib = ow.create(ow.makeConfig({ appId: '1', configId: '2', appSecret: 'k' }, 'v26.0'), { sb: s.sb, fetch: async () => new Response('{}'), now: () => T0, log: () => {} });
    expect(await lib.lastInboundAt('+44 7700 900123')).toBe(iso(T0 - HOUR));
    expect(await lib.lastInboundAt('447700900999')).toBeNull();
    const broken = ow.create(ow.makeConfig({ appId: '1', configId: '2', appSecret: 'k' }, 'v26.0'), { sb: async () => ({ ok: false, status: 500 }), fetch: async () => new Response('{}'), log: () => {} });
    await expect(broken.lastInboundAt('447700900123')).rejects.toThrow(/could not read/);
  });

  it('senders: not connected is a plain refusal, and nothing is called', async () => {
    const calls = [];
    const lib = ow.create(ow.makeConfig({ appId: '1', configId: '2', appSecret: 'k' }, 'v26.0'), { sb: async () => ({ ok: true, data: [] }), fetch: async (u) => { calls.push(u); return new Response('{}'); }, log: () => {} });
    expect(await lib.sendText({ phone: '+447700900123', text: 'hi' })).toEqual({ ok: false, error: 'your own WhatsApp is not connected' });
    expect(await lib.sendTemplate({ phone: '+447700900123', template: 'x', placeholders: ['a'] })).toEqual({ ok: false, error: 'your own WhatsApp is not connected' });
    expect(calls).toEqual([]);
  });
});

// ── the page ────────────────────────────────────────────────────────────────
describe('"My WhatsApp" on the CEO dashboard', () => {
  const ROOT = path.join(__dirname, '..');
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const html = read('pages/ceo-dashboard.html');
  const js = read('js/ceo-owner-whatsapp.js');
  const css = read('css/ceo-owner-whatsapp.css');
  const assist = read('js/ceo-assist.js');
  const board = read('js/ceo-pipeline.js');

  it('is loaded after the assistant panel, with today\'s cache busters', () => {
    expect(html).toContain('<script src="/js/ceo-owner-whatsapp.js?v=20261212a"></script>');
    expect(html).toContain('<link rel="stylesheet" href="/css/ceo-owner-whatsapp.css?v=20261212a" />');
    expect(html.indexOf('/js/ceo-assist.js?v=')).toBeLessThan(html.indexOf('/js/ceo-owner-whatsapp.js?v='));
  });

  it('talks only to its three routes, and never sends a token or a number', () => {
    const paths = [...js.matchAll(/'(\/api\/[^']+)'/g)].map((m) => m[1]);
    expect([...new Set(paths)].sort()).toEqual(['/api/ceo/owner-whatsapp', '/api/ceo/owner-whatsapp/connect', '/api/ceo/owner-whatsapp/disconnect']);
    expect(js).toContain("body: { code: mine.code, waba_id: mine.waba, phone_number_id: mine.phone || undefined }");
  });

  it('runs Embedded Signup for WhatsApp Business app users, and trusts only facebook.com windows', () => {
    expect(js).toContain("var SDK_URL = 'https://connect.facebook.net/en_US/sdk.js';");
    expect(js).toContain('config_id: s.configId,');
    expect(js).toContain("response_type: 'code',");
    expect(js).toContain('override_default_response_type: true,');
    expect(js).toContain("extras: { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' }");
    expect(js).toContain("if (!data || data.type !== 'WA_EMBEDDED_SIGNUP') return;");
    expect(js).toContain("return new URL(origin).protocol === 'https:' && (h === 'facebook.com' || /\\.facebook\\.com$/.test(h));");
    expect(js).toContain('if (!session || !fromFacebook(event.origin)) return;');
    // The SDK is loaded only once the server says connecting is set up.
    expect(js).toContain('if (d.enabled && d.appId && d.configId) loadSdk(d.appId, d.graphVersion);');
    expect(js.match(/SDK_URL/g)).toHaveLength(2);
    // Cancel and errors are shown, not swallowed.
    expect(js).toContain("'You closed Meta\\'s window'");
    expect(js).toContain("'Meta reported an error: '");
  });

  it('uses no browser dialogs, and only ow- classes (never ad-/ads-)', () => {
    expect(js).not.toMatch(/\b(alert|confirm|prompt)\s*\(/);
    const classes = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]);
    expect(classes.length).toBeGreaterThan(20);
    classes.forEach((c) => expect(c).toMatch(/^ow-/));
    const used = [...js.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)).filter((c) => /^[a-zA-Z][\w-]*$/.test(c));
    expect(used.length).toBeGreaterThan(10);
    used.forEach((c) => expect(c).toMatch(/^ow-/));
    classes.concat(used).forEach((c) => expect(c).not.toMatch(/(^|[^a-z])ads?-|-ads?([^a-z]|$)/i));
  });

  it('opens from the doctors list and from the assistant panel', () => {
    expect(board).toContain('data-ow-open title="Connect your own WhatsApp so the assistant can send from your number">My WhatsApp</button>');
    expect(assist).toContain('function connectBtn() { return window.CeoOwnerWhatsapp ? \' <button type="button" class="ta-btn" data-ow-open>Connect my WhatsApp</button>\' : \'\'; }');
    expect(assist).toContain("(step.note ? '<div class=\"ta-note\">' + esc(step.note) + (step.connect ? connectBtn() : '') + '</div>' : '')");
    expect(assist).toContain('(x.connect ? connectBtn() : \'\')');
    expect(js).toContain("var t = e.target.closest ? e.target.closest('[data-ow-open]') : null;");
  });

  it('the CEO dashboard (only) may use facebook.com frames for the sign-in', async () => {
    const page = await rawReq('GET', '/pages/ceo-dashboard', { cookie: superCookie() });
    expect(page.status).toBe(200);
    const csp = page.headers['content-security-policy'];
    expect(csp).toMatch(/frame-src [^;]*https:\/\/www\.facebook\.com/);
    expect(csp).toMatch(/script-src [^;]*https:\/\/connect\.facebook\.net/);
    expect(csp).toMatch(/connect-src [^;]*https:\/\/graph\.facebook\.com/);
    const other = await rawReq('GET', '/js/ceo-owner-whatsapp.js');
    expect(other.headers['content-security-policy']).not.toMatch(/frame-src [^;]*facebook\.com/);
  });
});
