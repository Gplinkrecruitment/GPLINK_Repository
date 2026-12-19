// Off-app practice matches (2026-12-14): staff match a doctor who has NO app
// account to a job opening and send a private, NAME-HIDDEN practice link. The
// doctor taps Accept or "Not for me"; Accept creates their account and files a
// normal accepted-match application.
//
// Boots the real server on an in-memory PostgREST emulator (same harness shape
// as tests/practice-decision.test.js) so every path under test is the
// isSupabaseDbConfigured()===true branch production runs, with capture servers
// for Resend and DoubleTick and a stub for the Supabase auth admin API.
//
// The owner rule these tests exist to hold: the doctor NEVER sees the real
// practice name (not in the page JSON, not in either email, not in the share
// text), and the application is never inserted in a way that reveals it.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';

const RUN_ID = crypto.randomBytes(4).toString('hex');
const DB_FILE = path.join('/tmp', `gplink-offapp-${RUN_ID}.json`);
const SUPER_HOST = 'ceo-offapp.local';
const SUPER_EMAIL = 'super-offapp@gplink-test.local';
const NOW = new Date().toISOString();
const DAY = 24 * 60 * 60 * 1000;

const REAL_PRACTICE = 'Kookaburra Family Medical Centre';
const REAL_PRACTICE_2 = 'Wattle Grove Surgery';
const LEAD_ID = crypto.randomUUID();
const LEAD_EMAIL = 'priya.sharma@example.com';
const LEAD_PHONE = '+447700900111';

let server, port, sbServer, sbPort, resendServer, resendPort, dtServer, dtPort, aiServer, aiPort, realFetch;

function role(id, extra) {
  return Object.assign({
    id, provider: 'internal_ats', provider_role_id: 'r' + id,
    title: 'General Practitioner (VR)', masked_title: 'DPA GP role, mixed billing',
    practice_name: REAL_PRACTICE, practice_id: 'prac-1',
    suburb: 'Terrigal', location_city: 'Terrigal', location_state: 'NSW',
    address: '12 Ocean Street, Terrigal NSW',
    summary: 'Join ' + REAL_PRACTICE + ', a busy six-doctor clinic by the beach.',
    billing_model: 'Mixed', earnings_text: '70% of billings',
    is_active: true, job_status: 'open', approval_status: 'approved', updated_at: NOW
  }, extra || {});
}

const db = {
  user_profiles: [
    { user_id: 'u-existing-1', email: 'has.account@example.com', first_name: 'Hasan', last_name: 'Account', onboarding_completed_at: '2026-10-01T00:00:00.000Z' },
    { user_id: 'u-capped-2', email: 'capped@example.com', first_name: 'Cap', last_name: 'Ped' },
    { user_id: 'u-closed-3', email: 'closed@example.com', first_name: 'Clo', last_name: 'Sed' }
  ],
  user_state: [],
  career_roles: [
    role(101),
    role(102, { practice_name: REAL_PRACTICE_2, practice_id: 'prac-2', suburb: 'Mudgee', location_city: 'Mudgee', summary: 'A friendly rural practice.' }),
    role(103, { job_status: 'filled' }),
    role(104, { practice_name: REAL_PRACTICE_2, practice_id: 'prac-2' }),
    role(105),
    role(106), role(107), role(108), role(109), role(110), role(111)
  ],
  practices: [
    { id: 'prac-1', name: REAL_PRACTICE, website: 'https://kookaburra.example.au/', phone: '0243 000 111', contact_email: 'reception@kookaburra.example.au', contact_name: 'Pat Manager' },
    { id: 'prac-2', name: REAL_PRACTICE_2 }
  ],
  site_enquiries: [
    { id: LEAD_ID, kind: 'gp', name: 'Dr Priya Sharma', email: 'Priya.Sharma@Example.com', phone: LEAD_PHONE, status: 'new', created_at: NOW, metadata: { consult: { step: 2 } } }
  ],
  gp_applications: [
    // u-capped-2 already holds the two live applications the owner cap allows.
    { id: 'app-cap-a', user_id: 'u-capped-2', career_role_id: 901, status: 'applied', ats_stage: 'applied', applied_at: NOW },
    { id: 'app-cap-b', user_id: 'u-capped-2', career_role_id: 902, status: 'applied', ats_stage: 'submitted', applied_at: NOW },
    // u-closed-3 was closed out of role 105 earlier.
    { id: 'app-closed', user_id: 'u-closed-3', career_role_id: 105, status: 'applied', ats_stage: 'not_proceeding', applied_at: NOW }
  ],
  offapp_matches: [],
  registration_cases: [], registration_tasks: [], task_timeline: [], ats_stage_events: [],
  password_setup_tokens: [], scheduled_calls: [], user_documents: [], admin_audit_log: [], runtime_kv: []
};
function tableOf(name) { if (!db[name]) db[name] = []; return db[name]; }

// A seeded match row, as if staff had sent it earlier.
function seedMatch(extra) {
  const row = Object.assign({
    id: crypto.randomUUID(), token: crypto.randomBytes(24).toString('base64url'), batch_id: crypto.randomUUID(),
    enquiry_id: null, doctor_name: 'Seed Doctor', doctor_email: 'seed-' + crypto.randomBytes(3).toString('hex') + '@example.com',
    doctor_phone: null, career_role_id: 105, note: null, status: 'sent', created_by: SUPER_EMAIL,
    created_at: NOW, updated_at: NOW, expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
    view_count: 0, metadata: {}
  }, extra || {});
  db.offapp_matches.push(row);
  return row;
}

const FILTER_OPS = ['eq', 'neq', 'in', 'is', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike'];
function buildMatcher(searchParams) {
  const reserved = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'or']);
  const filters = [];
  for (const [key, raw] of searchParams.entries()) {
    if (reserved.has(key)) continue;
    const dot = raw.indexOf('.');
    const op = dot > 0 ? raw.slice(0, dot) : '';
    if (!FILTER_OPS.includes(op)) continue;
    filters.push({ col: key, op, val: raw.slice(dot + 1) });
  }
  return (row) => filters.every(({ col, op, val }) => {
    const cell = row ? row[col] : undefined;
    const isNull = cell === null || cell === undefined;
    if (op === 'eq') return !isNull && String(cell) === val;
    if (op === 'neq') return String(cell) !== val;
    if (op === 'is') return val === 'null' ? isNull : String(cell) === val;
    // Like Postgres: a comparison with NULL is never true.
    if (op === 'lt') return !isNull && String(cell) < val;
    if (op === 'lte') return !isNull && String(cell) <= val;
    if (op === 'gt') return !isNull && String(cell) > val;
    if (op === 'gte') return !isNull && String(cell) >= val;
    if (op === 'ilike') return !isNull && String(cell).toLowerCase() === val.replace(/\\([\\%_])/g, '$1').toLowerCase();
    if (op === 'in') {
      return val.replace(/^\(/, '').replace(/\)$/, '').split(',')
        .map((s) => s.trim().replace(/^"/, '').replace(/"$/, '')).includes(String(cell));
    }
    return true;
  });
}
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); } catch { resolve(null); } });
  });
}

// Supabase auth admin stub: POST /auth/v1/admin/users.
const authUsers = [];
let authMode = 'ok'; // 'ok' | 'fail'
let authDelayMs = 0;

function startSupabaseEmulator() {
  return new Promise((resolve) => {
    sbServer = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://sb.local');
      const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
      if (u.pathname === '/auth/v1/admin/users' && req.method === 'POST') {
        const body = await readBody(req);
        if (authDelayMs) await new Promise((r) => setTimeout(r, authDelayMs));
        if (authMode === 'fail') { send(500, { message: 'simulated auth outage' }); return; }
        const email = String((body && body.email) || '').toLowerCase();
        if (authUsers.some((x) => x.email === email)) { send(422, { msg: 'A user with this email address has already been registered' }); return; }
        const user = { id: crypto.randomUUID(), email, user_metadata: (body && body.user_metadata) || {}, has_password: !!(body && body.password), email_confirm: !!(body && body.email_confirm) };
        authUsers.push(user);
        send(200, user);
        return;
      }
      // GET one auth user / list by email (used for "have they ever signed in?"
      // and for the concurrent-create fallback).
      const oneUser = u.pathname.match(/^\/auth\/v1\/admin\/users\/([^/]+)$/);
      if (oneUser && req.method === 'GET') {
        const found = authUsers.find((x) => x.id === decodeURIComponent(oneUser[1]));
        if (!found) { send(404, { message: 'User not found' }); return; }
        send(200, found); return;
      }
      if (u.pathname === '/auth/v1/admin/users' && req.method === 'GET') {
        const want = String(u.searchParams.get('email') || '').toLowerCase();
        send(200, { users: authUsers.filter((x) => !want || x.email === want) }); return;
      }
      // Storage stub: remembers what was uploaded (path + size), can be made to fail.
      if (u.pathname.startsWith('/storage/v1/')) {
        const chunks = []; for await (const c of req) chunks.push(c);
        if (storageMode === 'fail') { send(500, { message: 'simulated storage outage' }); return; }
        storageObjects.push({ path: decodeURIComponent(u.pathname), bytes: Buffer.concat(chunks).length, type: req.headers['content-type'] });
        send(200, {}); return;
      }
      const m = u.pathname.match(/^\/rest\/v1\/([^/]+)$/);
      if (!m) { send(404, { message: 'not found' }); return; }
      const rows = tableOf(decodeURIComponent(m[1]));
      const matches = buildMatcher(u.searchParams);
      if (req.method === 'GET') {
        let out = rows.filter(matches);
        if (/created_at\.desc/.test(u.searchParams.get('order') || '')) {
          out = out.slice().sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        }
        const limit = parseInt(u.searchParams.get('limit') || '', 10);
        if (Number.isFinite(limit)) out = out.slice(0, limit);
        send(200, out); return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const incoming = Array.isArray(body) ? body : (body ? [body] : []);
        const conflictCols = (u.searchParams.get('on_conflict') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const saved = incoming.map((r) => {
          if (conflictCols.length) {
            const existing = rows.find((row) => row && conflictCols.every((c) => String(row[c]) === String(r[c])));
            if (existing) { Object.assign(existing, r); return existing; }
          }
          const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...r };
          rows.push(row);
          return row;
        });
        send(201, saved); return;
      }
      if (req.method === 'PATCH') {
        const patch = await readBody(req);
        const matched = rows.filter(matches);
        matched.forEach((row) => Object.assign(row, patch || {}));
        send(200, matched); return;
      }
      if (req.method === 'DELETE') { send(200, []); return; }
      send(405, { message: 'method not allowed' });
    });
    sbServer.listen(0, '127.0.0.1', () => { sbPort = sbServer.address().port; resolve(); });
  });
}

const storageObjects = [];
let storageMode = 'ok'; // 'ok' | 'fail'

// The CV check (Anthropic) stub. 'down' is the default so every other test in
// this file runs exactly as it did with no AI: the call fails, and the CV
// route's "never block on our own outage" rule applies.
let aiMode = 'down'; // 'down' | 'cv' | 'wrong_name' | 'not_cv' | 'no_name'
let aiCalls = 0;
let lastAiBody = '';
function startAiServer() {
  return new Promise((resolve) => {
    aiServer = http.createServer(async (req, res) => {
      const aiRaw = await readBody(req);
      lastAiBody = typeof aiRaw === 'string' ? aiRaw : JSON.stringify(aiRaw || '');
      aiCalls += 1;
      if (aiMode === 'down') { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('simulated AI outage'); return; }
      const out = aiMode === 'not_cv'
        ? { isCv: false, nameFound: null, reason: 'This appears to be an employment contract — not a CV' }
        : { isCv: true, nameFound: aiMode === 'wrong_name' ? 'Sana Ahsan' : (aiMode === 'no_name' ? null : 'Priya Sharma'), reason: 'Curriculum vitae' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(out) }], usage: { input_tokens: 10, output_tokens: 10 } }));
    });
    aiServer.listen(0, '127.0.0.1', () => { aiPort = aiServer.address().port; resolve(); });
  });
}

const emails = [];
function startResendCaptureServer() {
  return new Promise((resolve) => {
    resendServer = http.createServer(async (req, res) => {
      emails.push(await readBody(req));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'email-' + emails.length }));
    });
    resendServer.listen(0, '127.0.0.1', () => { resendPort = resendServer.address().port; resolve(); });
  });
}
const whatsapps = [];
let dtMode = 'ok'; // 'ok' | 'template_missing' (DoubleTick answers 200 with a failed status)
function startDoubletickCaptureServer() {
  return new Promise((resolve) => {
    dtServer = http.createServer(async (req, res) => {
      whatsapps.push({ path: req.url, body: await readBody(req) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(dtMode === 'ok'
        ? { messages: [{ id: 'wa-' + whatsapps.length, status: 'SENT' }] }
        : { messages: [{ status: 'FAILED', errorMessage: 'Template with given name and language not found' }] }));
    });
    dtServer.listen(0, '127.0.0.1', () => { dtPort = dtServer.address().port; resolve(); });
  });
}

function b64url(s) { return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
function adminCookie() {
  const payload = b64url(JSON.stringify({ userProfile: { email: SUPER_EMAIL, adminRole: 'super_admin' }, expiresAt: Date.now() + 3600000 }));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return 'gp_admin_session=' + encodeURIComponent(payload + '.' + sig);
}
function httpReq(method, p, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined && body !== null ? JSON.stringify(body) : null;
    const headers = Object.assign({}, extraHeaders || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const c = []; res.on('data', (x) => c.push(x));
      res.on('end', () => {
        const raw = Buffer.concat(c).toString('utf8');
        let parsed = null; try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, body: parsed, raw, headers: res.headers });
      });
    });
    r.on('error', reject); r.end(data);
  });
}
const staff = (method, p, body) => httpReq(method, p, body, { Host: SUPER_HOST, Cookie: adminCookie() });
// Each test group answers from its own "IP" so the per-IP rate limits (which
// are real here) never make one test depend on how many another one sent.
const doctor = (ip) => ({
  get: (token) => httpReq('GET', '/api/public/practice-match?t=' + encodeURIComponent(token), null, { 'X-Forwarded-For': ip }),
  respond: (body) => httpReq('POST', '/api/public/practice-match/respond', body, { 'X-Forwarded-For': ip }),
  cv: (body) => httpReq('POST', '/api/public/practice-match/cv', body, { 'X-Forwarded-For': ip })
});
const matchRow = (id) => db.offapp_matches.find((r) => r.id === id);
const emailsTo = (addr) => emails.filter((e) => e && [].concat(e.to || []).some((t) => String(t).toLowerCase().includes(addr.toLowerCase())));
const emailText = (e) => [e.subject, e.html, e.text].map((x) => String(x || '')).join('\n');

// The privacy assertions, in one place. `text` is anything a doctor receives.
// Owner 2026-12-18: a doctor is told the practice(s) they were MATCHED to, so
// `matched` lists the practice names this text is allowed to carry. Any other
// practice must still never appear, and with no `matched` nothing may.
function expectDoctorSafe(text, matched) {
  const ok = matched || [];
  if (ok.indexOf(REAL_PRACTICE) === -1) {
    expect(text).not.toContain(REAL_PRACTICE);
    expect(text.toLowerCase()).not.toContain('kookaburra');
  }
  if (ok.indexOf(REAL_PRACTICE_2) === -1) {
    expect(text).not.toContain(REAL_PRACTICE_2);
    expect(text.toLowerCase()).not.toContain('wattle grove');
  }
  // Never, matched or not: the street address and the practice's own contacts.
  expect(text).not.toContain('Ocean Street');
  expect(text).not.toContain('reception@kookaburra');
  expect(text).not.toContain('0243 000 111');
  expect(text).not.toContain('—'); // em dash (owner rule)
  expect(text).not.toMatch(/accepts first|other doctors|first to accept/i);
}

beforeAll(async () => {
  await startSupabaseEmulator();
  await startResendCaptureServer();
  await startDoubletickCaptureServer();
  await startAiServer();
  process.env.AGENT_SKIP_DOTENV = 'true';
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DISABLED = 'false';
  process.env.AUTH_SECRET = 'offapp-secret-' + RUN_ID;
  process.env.REQUIRE_SUPABASE_DB = 'false';
  process.env.ENFORCE_SAME_ORIGIN = 'false';
  process.env.DB_FILE_PATH = DB_FILE;
  process.env.SUPABASE_URL = `http://127.0.0.1:${sbPort}`;
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.ANTHROPIC_MESSAGES_URL = `http://127.0.0.1:${aiPort}/v1/messages`;
  process.env.OPENAI_API_KEY = '';
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = '';
  process.env.ZOHO_RECRUIT_CLIENT_ID = '';
  process.env.ZOHO_RECRUIT_CLIENT_SECRET = '';
  process.env.RESEND_API_URL = `http://127.0.0.1:${resendPort}/emails`;
  process.env.RESEND_API_KEY = 'test-resend';
  process.env.DOUBLETICK_API_KEY = 'test-doubletick-key';
  process.env.DOUBLETICK_BASE_URL = `http://127.0.0.1:${dtPort}`;
  process.env.HAZEL_WHATSAPP_NUMBER = '+61494391968';
  process.env.SUPER_ADMIN_ALLOWED_HOSTS = SUPER_HOST;
  process.env.SUPER_ADMIN_EMAILS = SUPER_EMAIL;
  process.env.ADMIN_EMAILS = '';
  process.env.APP_BASE_URL = 'https://app.mygplink.com.au';
  delete process.env.OFFAPP_MATCH_WINDOW_DAYS;

  realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => {
    const u = String(url && url.url ? url.url : url);
    if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
    return Promise.resolve(new Response('{}', { status: 200 }));
  };
  vi.resetModules();
  const mod = await import('../server.js');
  server = mod.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', () => { port = server.address().port; r(); }));
});

afterAll(async () => {
  if (realFetch) globalThis.fetch = realFetch;
  if (server) await new Promise((r) => server.close(r));
  if (sbServer) await new Promise((r) => sbServer.close(r));
  if (resendServer) await new Promise((r) => resendServer.close(r));
  if (dtServer) await new Promise((r) => dtServer.close(r));
  if (aiServer) await new Promise((r) => aiServer.close(r));
  try { fs.unlinkSync(DB_FILE); } catch {}
});

// Shared across the ordered tests below (create -> view -> decline/accept).
let m101, m102;

describe('staff: POST /api/ats/offapp-matches', () => {
  it('needs a staff session', async () => {
    const res = await httpReq('POST', '/api/ats/offapp-matches', { doctor: { name: 'X', email: 'x@example.com' }, career_role_ids: [101] }, { Host: SUPER_HOST });
    expect(res.status).toBe(401);
    const list = await httpReq('GET', '/api/ats/offapp-matches', null, { Host: SUPER_HOST });
    expect(list.status).toBe(401);
    const act = await httpReq('POST', '/api/ats/offapp-matches/action', { id: 'x', action: 'cancel' }, { Host: SUPER_HOST });
    expect(act.status).toBe(401);
    expect(db.offapp_matches.length).toBe(0);
  });

  it('refuses a doctor who already has an account (409 has_account) and writes nothing', async () => {
    db.user_documents.push({ id: 'doc-has-acct', user_id: 'u-existing-1', document_key: 'career_cv', country_code: 'GB', status: 'uploaded', file_url: 'x', storage_path: 'x' });
    try {
    const res = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'Hasan Account', email: 'Has.Account@example.com' }, career_role_ids: [101], send_email: true });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('has_account');
    expect(db.offapp_matches.length).toBe(0);
    expect(emails.length).toBe(0);
    } finally { db.user_documents = db.user_documents.filter((r) => r.id !== 'doc-has-acct'); }
  });

  it('an onboarded account with NO CV on file gets a private link (the Matching board refuses a doctor with no CV)', async () => {
    const before = db.offapp_matches.length;
    const res = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'Hasan Account', email: 'has.account@example.com' }, career_role_ids: [101], send_email: true });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(db.offapp_matches.length).toBe(before + 1);
    db.offapp_matches.length = before; emails.length = 0;
  });

  it('an account that never finished onboarding (one we made on an earlier yes) does NOT block another link', async () => {
    db.user_profiles.push({ user_id: 'u-made-for-them', email: 'made.forthem@example.com', first_name: 'Made', last_name: 'Forthem', onboarding_completed_at: null });
    try {
      const res = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'Made Forthem', email: 'made.forthem@example.com' }, career_role_ids: [101], send_email: false });
      expect(res.status).toBe(200);
      expect(res.body.matches.length).toBe(1);
    } finally {
      db.offapp_matches = db.offapp_matches.filter((m) => m.doctor_email !== 'made.forthem@example.com');
      db.user_profiles = db.user_profiles.filter((p) => p.user_id !== 'u-made-for-them');
    }
  });

  it('refuses a role that is not open (422 role_not_open) and writes nothing', async () => {
    const res = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'New Doc', email: 'new.doc@example.com' }, career_role_ids: [101, 103], send_email: true });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('role_not_open');
    expect(String(res.body.career_role_id)).toBe('103');
    const missing = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'New Doc', email: 'new.doc@example.com' }, career_role_ids: [99999] });
    expect(missing.status).toBe(422);
    expect(db.offapp_matches.length).toBe(0);
    expect(emails.length).toBe(0);
  });

  it('validates the body', async () => {
    const noRoles = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'A', email: 'a@example.com' }, career_role_ids: [] });
    expect(noRoles.status).toBe(400);
    const tooMany = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'A', email: 'a@example.com' }, career_role_ids: [101, 102, 104, 105, 106, 107] });
    expect(tooMany.status).toBe(400);
    const badEmail = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'A', email: 'not-an-email' }, career_role_ids: [101] });
    expect(badEmail.status).toBe(400);
    const noName = await staff('POST', '/api/ats/offapp-matches', { doctor: { email: 'a@example.com' }, career_role_ids: [101] });
    expect(noName.status).toBe(400);
    expect(db.offapp_matches.length).toBe(0);
  });

  it('creates one match per role from a lead and sends ONE email that names each practice and links its website', async () => {
    const res = await staff('POST', '/api/ats/offapp-matches', {
      // name / email / phone left blank on purpose: filled from the lead row.
      doctor: {}, enquiry_id: LEAD_ID, career_role_ids: [101, 102],
      note: 'Lovely team at ' + REAL_PRACTICE + ' — I think you would enjoy it.',
      send_email: true, send_whatsapp: false
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.doctor).toEqual({ name: 'Dr Priya Sharma', email: LEAD_EMAIL, phone: LEAD_PHONE });
    expect(res.body.matches.length).toBe(2);
    [m101, m102] = res.body.matches;

    // Staff see the REAL practice.
    expect(m101.practice).toBe(REAL_PRACTICE);
    expect(m102.practice).toBe(REAL_PRACTICE_2);
    expect(m101.role).toBe('General Practitioner (VR)');
    expect(m101.status).toBe('sent');
    expect(m101.reused).toBe(false);
    expect(m101.link).toBe('https://app.mygplink.com.au/pages/practice-match?t=' + m101.token);
    expect(m101.token).not.toBe(m102.token);
    expect(m101.token.length).toBeGreaterThanOrEqual(32);
    expect(m101.masked_title).toBeTruthy();
    expectDoctorSafe(m101.masked_title);

    // Stored rows.
    expect(db.offapp_matches.length).toBe(2);
    const r1 = matchRow(m101.id), r2 = matchRow(m102.id);
    expect(r1.batch_id).toBe(r2.batch_id);
    expect(r1.doctor_email).toBe(LEAD_EMAIL);
    expect(r1.enquiry_id).toBe(LEAD_ID);
    expect(r1.created_by).toBe(SUPER_EMAIL);
    expect(r1.email_sent_at).toBeTruthy();
    expect(r2.email_sent_at).toBeTruthy();
    const days = (Date.parse(r1.expires_at) - Date.now()) / DAY;
    // Open to the END of the 7th day (UTC): between 7 and 8 days from now.
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(8);
    expect(r1.expires_at.slice(11)).toBe('23:59:59.000Z');
    // Staff may name a practice they TICKED in the note (the doctor is told it).
    expect(r1.note).toContain(REAL_PRACTICE);
    expect(r1.note).not.toContain('—');
    expect(res.body.note_scrubbed).toBe(false);

    // ONE email, to the doctor: both links, both practice names, the website, no em dash.
    expect(res.body.email).toEqual({ sent: true });
    expect(res.body.whatsapp.sent).toBe(false);
    const sent = emailsTo(LEAD_EMAIL);
    expect(sent.length).toBe(1);
    const text = emailText(sent[0]);
    expect(text).toContain(m101.link);
    expect(text).toContain(m102.link);
    expect(text).toContain('Priya');
    expect(text).toContain('View this practice');
    expect(text).toContain(REAL_PRACTICE);
    expect(text).toContain(REAL_PRACTICE_2);
    expect(text).toContain('https://kookaburra.example.au');
    expect(text).not.toMatch(/name private/i);
    expectDoctorSafe(text, [REAL_PRACTICE, REAL_PRACTICE_2]);

    // Share text for WhatsApp copy-paste.
    expect(res.body.share_text).toContain(m101.link);
    expect(res.body.share_text).toContain(m102.link);
    expect(res.body.share_text).toContain('Hi Priya');
    expect(res.body.share_text).toContain(REAL_PRACTICE);
    expect(res.body.share_text).toContain(REAL_PRACTICE_2);
    expectDoctorSafe(res.body.share_text, [REAL_PRACTICE, REAL_PRACTICE_2]);
    expect(whatsapps.length).toBe(0);
  });

  it('reuses a live match for the same doctor + role instead of creating a duplicate', async () => {
    const before = matchRow(m101.id).expires_at;
    await new Promise((r) => setTimeout(r, 15));
    const res = await staff('POST', '/api/ats/offapp-matches', {
      doctor: { name: 'Dr Priya Sharma', email: 'PRIYA.SHARMA@example.com' }, career_role_ids: [101, 104], send_email: false
    });
    expect(res.status).toBe(200);
    const again = res.body.matches.find((x) => String(x.career_role_id) === '101');
    const fresh = res.body.matches.find((x) => String(x.career_role_id) === '104');
    expect(again.reused).toBe(true);
    expect(again.id).toBe(m101.id);
    expect(again.token).toBe(m101.token);
    expect(fresh.reused).toBe(false);
    expect(db.offapp_matches.filter((r) => String(r.career_role_id) === '101').length).toBe(1);
    expect(db.offapp_matches.length).toBe(3);
    // Fresh window: the end of the 7th day from now (the same instant when the
    // reuse happens on the day the link was made).
    expect(Date.parse(matchRow(m101.id).expires_at)).toBeGreaterThanOrEqual(Date.parse(before));
    expect(matchRow(m101.id).expires_at.slice(11)).toBe('23:59:59.000Z');
    expect(res.body.email).toEqual({ sent: false, reason: 'not_requested' });
    expect(emailsTo(LEAD_EMAIL).length).toBe(1);
  });

  it('lists matches for a lead, newest first, with the real practice for staff', async () => {
    const res = await staff('GET', '/api/ats/offapp-matches?enquiry_id=' + LEAD_ID);
    expect(res.status).toBe(200);
    expect(res.body.matches.length).toBe(2);
    const row = res.body.matches.find((x) => x.id === m101.id);
    expect(row.practice).toBe(REAL_PRACTICE);
    expect(row.status).toBe('sent');
    expect(row.doctor_email).toBe(LEAD_EMAIL);
    expect(row.link).toBe(m101.link);
    const byEmail = await staff('GET', '/api/ats/offapp-matches?email=' + encodeURIComponent(LEAD_EMAIL) + '&status=sent');
    expect(byEmail.body.matches.length).toBe(3);
    const none = await staff('GET', '/api/ats/offapp-matches?email=' + encodeURIComponent(LEAD_EMAIL) + '&status=accepted');
    expect(none.body.matches.length).toBe(0);
  });

  it('WhatsApp leg is fail-soft: a missing template reports sent:false, an approved one sends the token button', async () => {
    dtMode = 'template_missing';
    const bad = await staff('POST', '/api/ats/offapp-matches', {
      doctor: { name: 'Wanda App', email: 'wanda.app@example.com', phone: '+447700900222' }, career_role_ids: [106], send_email: false, send_whatsapp: true
    });
    expect(bad.status).toBe(200);
    expect(bad.body.whatsapp.sent).toBe(false);
    expect(bad.body.whatsapp.reason).toMatch(/not found/i);
    expect(matchRow(bad.body.matches[0].id).whatsapp_sent_at).toBeFalsy();

    dtMode = 'ok';
    const good = await staff('POST', '/api/ats/offapp-matches', {
      doctor: { name: 'Wanda App', email: 'wanda.app@example.com', phone: '+447700900222' }, career_role_ids: [106], send_email: false, send_whatsapp: true
    });
    expect(good.body.whatsapp).toMatchObject({ sent: true, sent_count: 1, total: 1 });
    expect(good.body.matches[0].reused).toBe(true);
    expect(matchRow(good.body.matches[0].id).whatsapp_sent_at).toBeTruthy();
    const last = whatsapps[whatsapps.length - 1].body.messages[0];
    expect(last.to).toBe('+447700900222');
    expect(last.content.templateName).toBe('gp_link_practice_match_link');
    expect(last.content.templateData.buttons).toEqual([{ type: 'URL', parameter: good.body.matches[0].token }]);
    expect(last.content.templateData.body.placeholders[0]).toBe('Wanda');
    // {{2}} names the practice and where it is.
    expect(last.content.templateData.body.placeholders[1]).toBe(REAL_PRACTICE + ', Terrigal NSW');
    expectDoctorSafe(JSON.stringify(last), [REAL_PRACTICE]);

    const noPhone = await staff('POST', '/api/ats/offapp-matches', {
      doctor: { name: 'No Phone', email: 'no.phone@example.com' }, career_role_ids: [106], send_email: false, send_whatsapp: true
    });
    expect(noPhone.body.whatsapp).toMatchObject({ sent: false, reason: 'no_phone', sent_count: 0 });
  });
});

describe('doctor: GET /api/public/practice-match', () => {
  const d = doctor('203.0.113.10');

  it('answers the same 404 for a missing, malformed or unknown token', async () => {
    for (const t of ['', 'short', '../../etc/passwd', crypto.randomBytes(24).toString('base64url')]) {
      const res = await d.get(t);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ ok: false, code: 'not_found' });
    }
  });

  it('shows the matched practice by name with its website, and never the doctor\'s email, phone or surname', async () => {
    const res = await d.get(m101.token);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.match.status).toBe('sent');
    expect(res.body.match.firstName).toBe('Priya');
    expect(res.body.match.expiresAt).toBe(matchRow(m101.id).expires_at);
    expect(Object.keys(res.body.match).sort()).toEqual(['cvOnFile', 'expiresAt', 'firstName', 'note', 'status']);
    expect(res.body.match.cvOnFile).toBe(false);
    // Name + website of the practice they were matched to. Nothing else of it.
    expect(res.body.practice).toEqual({ name: REAL_PRACTICE, website: 'https://kookaburra.example.au' });
    expect(res.raw).not.toContain('Pat Manager');
    expectDoctorSafe(res.raw, [REAL_PRACTICE]);
    expect(res.raw).not.toContain('Ocean Street');
    expect(res.raw.toLowerCase()).not.toContain(LEAD_EMAIL);
    expect(res.raw).not.toContain('7700900111');
    expect(res.raw).not.toContain('Sharma');
    expect(res.raw).not.toContain(SUPER_EMAIL);
    expect(res.raw).not.toContain(m101.id);

    // Identical in shape (and here in content) to one entry of the public board.
    const board = await httpReq('GET', '/api/public/jobs?id=' + encodeURIComponent(res.body.job.id));
    expect(board.status).toBe(200);
    expect(board.body.jobs.length).toBe(1);
    expect(Object.keys(res.body.job).sort()).toEqual(Object.keys(board.body.jobs[0]).sort());
    expect(res.body.job).toEqual(board.body.jobs[0]);
    expect(res.body.job.title).toBe('DPA GP role, mixed billing');
    expect(res.body.job.practice_name).toBeUndefined();
  });

  it('stamps the first view once and counts every view', async () => {
    const row = matchRow(m101.id);
    expect(row.view_count).toBe(1);
    const first = row.first_viewed_at;
    expect(first).toBeTruthy();
    await new Promise((r) => setTimeout(r, 15));
    await d.get(m101.token);
    expect(row.view_count).toBe(2);
    expect(row.first_viewed_at).toBe(first);
    expect(Date.parse(row.last_viewed_at)).toBeGreaterThan(Date.parse(first));
    const list = await staff('GET', '/api/ats/offapp-matches?enquiry_id=' + LEAD_ID);
    expect(list.body.matches.find((x) => x.id === m101.id).view_count).toBe(2);
  });

  it('serves the page itself without a session, marked noindex', async () => {
    const res = await httpReq('GET', '/pages/practice-match?t=' + m101.token);
    expect(res.status).toBe(200);
    expect(String(res.headers['x-robots-tag'] || '')).toContain('noindex');
    expect(String(res.headers['content-type'] || '')).toContain('text/html');
  });
});

describe('doctor: POST /api/public/practice-match/respond', () => {
  it('uniform 404 for an unknown token, 400 for a bad action', async () => {
    const d = doctor('203.0.113.20');
    const miss = await d.respond({ t: crypto.randomBytes(24).toString('base64url'), action: 'accept' });
    expect(miss.status).toBe(404);
    expect(miss.body).toEqual({ ok: false, code: 'not_found' });
    const bad = await d.respond({ t: m102.token, action: 'maybe' });
    expect(bad.status).toBe(400);
    expect(matchRow(m102.id).status).toBe('sent');
  });

  it('"Not for me" records the decline and tells staff, with the reason', async () => {
    const d = doctor('203.0.113.21');
    const before = emails.length;
    const res = await d.respond({ t: m102.token, action: 'decline', reason: '  Too far from the coast for us.  ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'declined' });
    const row = matchRow(m102.id);
    expect(row.status).toBe('declined');
    expect(row.decline_reason).toBe('Too far from the coast for us.');
    expect(row.responded_at).toBeTruthy();
    const ops = emails.slice(before);
    expect(ops.length).toBe(1);
    expect([].concat(ops[0].to).join(',')).toContain('hello@mygplink.com.au');
    expect(ops[0].subject).toContain('declined');
    expect(emailText(ops[0])).toContain(REAL_PRACTICE_2);
    expect(emailText(ops[0])).toContain('Too far from the coast');

    // The opposite answer afterwards is refused; the same one is idempotent.
    const flip = await d.respond({ t: m102.token, action: 'accept' });
    expect(flip.status).toBe(409);
    expect(flip.body.code).toBe('already_responded');
    expect(flip.body.status).toBe('declined');
    const same = await d.respond({ t: m102.token, action: 'decline' });
    expect(same.status).toBe(200);
    expect(authUsers.length).toBe(0);
    expect(db.gp_applications.length).toBe(3);
    const view = await d.get(m102.token);
    expect(view.body.match.status).toBe('declined');
  });

  it('Accept creates the account and a MASKED accepted-match application, plus the staff task', async () => {
    const d = doctor('203.0.113.22');
    const emailsBefore = emails.length;
    const waBefore = whatsapps.length;
    const res = await d.respond({ t: m101.token, action: 'accept' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'accepted', accountCreated: true, cvOnFile: false });

    // The account: created with no password, name split, phone carried.
    expect(authUsers.length).toBe(1);
    const user = authUsers[0];
    expect(user.email).toBe(LEAD_EMAIL);
    expect(user.has_password).toBe(false);
    expect(user.user_metadata.firstName).toBe('Priya');
    expect(user.user_metadata.lastName).toBe('Sharma');
    expect(user.user_metadata.phoneNumber).toBe(LEAD_PHONE);
    const profile = db.user_profiles.find((p) => p.user_id === user.id);
    expect(profile.email).toBe(LEAD_EMAIL);
    expect(profile.first_name).toBe('Priya');
    expect(db.registration_cases.filter((c) => c.user_id === user.id).length).toBe(1);

    // The application: an accepted match that does NOT reveal the practice.
    const apps = db.gp_applications.filter((a) => a.user_id === user.id);
    expect(apps.length).toBe(1);
    const app = apps[0];
    expect(String(app.career_role_id)).toBe('101');
    expect(app.origin).toBe('ai_matched');
    expect(app.revealed).toBe(true); // same as a Matching-board match: the doctor is told the practice
    expect(app.match_outcome).toBe('accepted');
    expect(app.ats_stage).toBe('applied');
    expect(app.status).toBe('applied');
    expect(app.matched_by).toBe(SUPER_EMAIL);
    expect(app.match_expires_at).toBe(matchRow(m101.id).expires_at);
    expect(app.ats_notes).toMatch(/off-app/i);
    expect(app.provider_role_id).toBe('r101');
    // Columns prod does not have must not be sent.
    expect(app.job_title).toBeUndefined();
    expect(app.practice_name).toBeUndefined();
    const stages = db.ats_stage_events.filter((e) => e.application_id === app.id).map((e) => e.from_stage + '>' + e.to_stage);
    expect(stages).toEqual(['>shortlisted', 'shortlisted>applied']);

    // The existing staff flow picks it up: "Submit <GP> to practice".
    const tasks = db.registration_tasks.filter((t) => /Submit Priya Sharma to practice/.test(t.title || ''));
    expect(tasks.length).toBe(1);
    expect(tasks[0].description).toContain(app.id);
    expect(app.submission_task_id).toBe(tasks[0].id);
    expect(app.practice_submission_status).toBe('pending_va_submission');

    // The match row.
    const row = matchRow(m101.id);
    expect(row.status).toBe('accepted');
    expect(row.user_id).toBe(user.id);
    expect(row.application_id).toBe(app.id);
    expect(row.responded_at).toBeTruthy();

    // The lead is quietly converted; no "welcome" WhatsApp goes out.
    const lead = db.site_enquiries.find((l) => l.id === LEAD_ID);
    expect(lead.status).toBe('converted');
    expect(lead.metadata.consult.stopped).toBe('signed_up');
    expect(lead.metadata.consult.step).toBe(2);
    expect(whatsapps.length).toBe(waBefore);

    // Two emails: staff (real practice, task, CV chase) and the doctor (masked).
    const sent = emails.slice(emailsBefore);
    const ops = sent.filter((e) => [].concat(e.to).join(',').includes('hello@mygplink.com.au'));
    const toDoctor = sent.filter((e) => [].concat(e.to).join(',').toLowerCase().includes(LEAD_EMAIL));
    expect(ops.length).toBe(1);
    expect(toDoctor.length).toBe(1);
    const opsText = emailText(ops[0]);
    expect(opsText).toContain(REAL_PRACTICE);
    expect(opsText).toContain('Priya Sharma');
    expect(opsText).toMatch(/Submit Priya Sharma to practice/);
    expect(opsText).toMatch(/CV on file: NO/);
    expect(opsText).toContain('Documents on file');

    const docText = emailText(toDoctor[0]);
    expect(docText).toContain(REAL_PRACTICE);
    expectDoctorSafe(docText, [REAL_PRACTICE]);
    // The CV ask: add it on their own private page (the link) or reply with it.
    expect(docText).toMatch(/reply to this email with it attached/i);
    expect(docText).toContain('https://app.mygplink.com.au/pages/practice-match?t=' + m101.token);
    expect(docText).toMatch(/introduce you to the practice/i);
    expect(docText).toMatch(/interview time/i);
    expect(docText).toContain('Set your password');
    expect(db.password_setup_tokens.length).toBe(1);
    const tok = db.password_setup_tokens[0];
    expect(tok.email).toBe(LEAD_EMAIL);
    expect(tok.user_id).toBe(user.id);
    expect(Date.parse(tok.expires_at) - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(docText).toContain('https://app.mygplink.com.au/api/auth/welcome-setup?token=' + tok.token);
  });

  it('a second Accept is "already": still one account, one application, one task', async () => {
    const d = doctor('203.0.113.22');
    const emailsBefore = emails.length;
    const res = await d.respond({ t: m101.token, action: 'accept' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, status: 'accepted', already: true, cvOnFile: false });
    expect(authUsers.length).toBe(1);
    expect(db.gp_applications.filter((a) => a.user_id === authUsers[0].id).length).toBe(1);
    expect(db.registration_tasks.filter((t) => /Submit Priya Sharma/.test(t.title || '')).length).toBe(1);
    expect(emails.length).toBe(emailsBefore);
    const flip = await d.respond({ t: m101.token, action: 'decline' });
    expect(flip.status).toBe(409);
    expect(flip.body.status).toBe('accepted');
    // The accepted page still shows the practice, by name.
    const view = await d.get(m101.token);
    expect(view.body.match.status).toBe('accepted');
    expect(view.body.job).toBeTruthy();
    expect(view.body.practice.name).toBe(REAL_PRACTICE);
    expectDoctorSafe(view.raw, [REAL_PRACTICE]);
  });

  it('a double tap (two accepts at once) creates ONE account and ONE application', async () => {
    const d = doctor('203.0.113.23');
    const seeded = seedMatch({ doctor_name: 'Dee Tap', doctor_email: 'dee.tap@example.com', career_role_id: 107 });
    authDelayMs = 150; // hold the first accept inside the account step
    const [a, b] = await Promise.all([
      d.respond({ t: seeded.token, action: 'accept' }),
      d.respond({ t: seeded.token, action: 'accept' })
    ]);
    authDelayMs = 0;
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect([a.body, b.body].filter((x) => x.already).length).toBe(1);
    expect([a.body, b.body].filter((x) => x.accountCreated === true).length).toBe(1);
    const users = authUsers.filter((u) => u.email === 'dee.tap@example.com');
    expect(users.length).toBe(1);
    expect(db.gp_applications.filter((x) => x.user_id === users[0].id).length).toBe(1);
    expect(db.registration_tasks.filter((t) => /Submit Dee Tap to practice/.test(t.title || '')).length).toBe(1);
    expect(matchRow(seeded.id).status).toBe('accepted');
  });

  it('an expired link answers 410 expired and creates nothing', async () => {
    const d = doctor('203.0.113.24');
    const seeded = seedMatch({ doctor_email: 'late@example.com', expires_at: new Date(Date.now() - 60000).toISOString() });
    const users = authUsers.length, apps = db.gp_applications.length;
    for (const action of ['accept', 'decline']) {
      const res = await d.respond({ t: seeded.token, action });
      expect(res.status).toBe(410);
      expect(res.body.code).toBe('expired');
      expect(res.body.message).toBeTruthy();
    }
    const lateView = await d.get(seeded.token);
    expect(lateView.body.match.status).toBe('expired');
    // A link that has timed out names nothing.
    expect(lateView.body.practice).toBeNull();
    expectDoctorSafe(lateView.raw);
    expect(matchRow(seeded.id).status).toBe('sent'); // expired is never stored
    expect(authUsers.length).toBe(users);
    expect(db.gp_applications.length).toBe(apps);
    const list = await staff('GET', '/api/ats/offapp-matches?email=late@example.com');
    expect(list.body.matches[0].status).toBe('expired');
  });

  it('a cancelled link answers 410 cancelled and shows no practice', async () => {
    const d = doctor('203.0.113.25');
    const seeded = seedMatch({ doctor_email: 'gone@example.com', note: 'A private note' });
    const cancel = await staff('POST', '/api/ats/offapp-matches/action', { id: seeded.id, action: 'cancel' });
    expect(cancel.status).toBe(200);
    expect(cancel.body.match.status).toBe('cancelled');
    const res = await d.respond({ t: seeded.token, action: 'accept' });
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('cancelled');
    const view = await d.get(seeded.token);
    expect(view.body.match.status).toBe('cancelled');
    expect(view.body.job).toBeNull();
    expect(view.body.practice).toBeNull();
    expectDoctorSafe(view.raw);
    expect(view.body.match.note).toBe('');
    // Cancelled is final for staff too.
    const again = await staff('POST', '/api/ats/offapp-matches/action', { id: seeded.id, action: 'extend' });
    expect(again.status).toBe(409);
  });

  it('a role that closed after the link went out answers 409 filled', async () => {
    const d = doctor('203.0.113.26');
    const seeded = seedMatch({ doctor_email: 'toolate@example.com', career_role_id: 108 });
    db.career_roles.find((r) => r.id === 108).job_status = 'filled';
    const users = authUsers.length;
    const res = await d.respond({ t: seeded.token, action: 'accept' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('filled');
    expectDoctorSafe(res.raw);
    const view = await d.get(seeded.token);
    expect(view.body.match.status).toBe('filled');
    expect(view.body.job).toBeNull();
    expect(authUsers.length).toBe(users);
    expect(matchRow(seeded.id).status).toBe('sent');
    const resend = await staff('POST', '/api/ats/offapp-matches/action', { id: seeded.id, action: 'resend' });
    expect(resend.status).toBe(422);
    expect(resend.body.code).toBe('role_not_open');
  });

  it('the application cap blocks an existing account and writes NOTHING', async () => {
    const d = doctor('203.0.113.27');
    const seeded = seedMatch({ doctor_name: 'Cap Ped', doctor_email: 'capped@example.com', career_role_id: 109 });
    const apps = db.gp_applications.length, tasks = db.registration_tasks.length, users = authUsers.length, mails = emails.length;
    const res = await d.respond({ t: seeded.token, action: 'accept' });
    expect(res.status).toBe(409);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('cap');
    // Our own words: an off-app doctor has no screen to "withdraw" from.
    expect(res.body.message).toMatch(/already said yes to 2 practices/);
    expect(res.body.message).toMatch(/reply to our email/i);
    expect(res.body.message).not.toMatch(/withdraw/i);
    expect(db.gp_applications.length).toBe(apps);
    expect(db.registration_tasks.length).toBe(tasks);
    expect(authUsers.length).toBe(users);
    expect(emails.length).toBe(mails);
    const row = matchRow(seeded.id);
    expect(row.status).toBe('sent');
    expect(row.accept_claimed_at).toBeNull(); // claim released: still answerable
    expect(row.user_id).toBeUndefined();
    // ...and a decline still goes through afterwards (it is never capped).
    const no = await d.respond({ t: seeded.token, action: 'decline' });
    expect(no.status).toBe(200);
  });

  it('an earlier closed application for the same role answers 409 closed', async () => {
    const d = doctor('203.0.113.28');
    const seeded = seedMatch({ doctor_email: 'closed@example.com', career_role_id: 105 });
    const apps = db.gp_applications.length;
    const res = await d.respond({ t: seeded.token, action: 'accept' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('closed');
    expect(db.gp_applications.length).toBe(apps);
    expect(matchRow(seeded.id).status).toBe('sent');
    expect(matchRow(seeded.id).accept_claimed_at).toBeNull();
  });

  it('a failed account creation answers 502 account_error, marks nothing, and the doctor can retry', async () => {
    const d = doctor('203.0.113.29');
    const seeded = seedMatch({ doctor_name: 'Dr. Retry Later', doctor_email: 'retry@example.com', career_role_id: 110 });
    authMode = 'fail';
    const res = await d.respond({ t: seeded.token, action: 'accept' });
    authMode = 'ok';
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('account_error');
    expect(matchRow(seeded.id).status).toBe('sent');
    expect(matchRow(seeded.id).accept_claimed_at).toBeNull();
    expect(db.gp_applications.some((a) => String(a.career_role_id) === '110')).toBe(false);

    const retry = await d.respond({ t: seeded.token, action: 'accept' });
    expect(retry.status).toBe(200);
    expect(retry.body.accountCreated).toBe(true);
    const user = authUsers.find((u) => u.email === 'retry@example.com');
    expect(user.user_metadata.firstName).toBe('Retry');
    expect(db.gp_applications.filter((a) => a.user_id === user.id && a.revealed === true && a.origin === 'ai_matched').length).toBe(1);
  });
});

describe('staff: POST /api/ats/offapp-matches/action', () => {
  it('extend reopens an expired link; resend emails that one match again', async () => {
    const seeded = seedMatch({ doctor_name: 'Ella Extend', doctor_email: 'ella@example.com', career_role_id: 111, expires_at: new Date(Date.now() - DAY).toISOString() });
    const ext = await staff('POST', '/api/ats/offapp-matches/action', { id: seeded.id, action: 'extend' });
    expect(ext.status).toBe(200);
    expect(ext.body.match.status).toBe('sent');
    expect(Date.parse(matchRow(seeded.id).expires_at)).toBeGreaterThan(Date.now() + 6 * DAY);

    matchRow(seeded.id).expires_at = new Date(Date.now() - DAY).toISOString();
    const before = emails.length;
    const re = await staff('POST', '/api/ats/offapp-matches/action', { id: seeded.id, action: 'resend' });
    expect(re.status).toBe(200);
    expect(re.body.email).toEqual({ sent: true });
    expect(re.body.match.status).toBe('sent'); // an expired link is extended before it is re-sent
    expect(re.body.match.practice).toBe(REAL_PRACTICE);
    expect(re.body.match.email_sent_at).toBeTruthy();
    const sent = emails.slice(before);
    expect(sent.length).toBe(1);
    expect([].concat(sent[0].to).join(',')).toContain('ella@example.com');
    expect(emailText(sent[0])).toContain(re.body.match.link);
    expect(emailText(sent[0])).toContain(REAL_PRACTICE);
    expectDoctorSafe(emailText(sent[0]), [REAL_PRACTICE]);
    // This practice never went out on WhatsApp, so Resend does not start now.
    expect(re.body.whatsapp).toEqual({ sent: false, reason: 'not_requested' });

    const unknown = await staff('POST', '/api/ats/offapp-matches/action', { id: crypto.randomUUID(), action: 'cancel' });
    expect(unknown.status).toBe(404);
    const bad = await staff('POST', '/api/ats/offapp-matches/action', { id: seeded.id, action: 'delete' });
    expect(bad.status).toBe(400);
    // An answered match cannot be cancelled.
    const answered = await staff('POST', '/api/ats/offapp-matches/action', { id: m101.id, action: 'cancel' });
    expect(answered.status).toBe(409);
    expect(matchRow(m101.id).status).toBe('accepted');
  });
});

// ── The doctor adds their CV from the "You are in." screen ───────────────────
// m101 was accepted above: Dr Priya Sharma, role 101 at REAL_PRACTICE, with a
// brand new account. Runs last, in order.
describe('doctor: POST /api/public/practice-match/cv', () => {
  const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2048, 0x20), Buffer.from('\n%%EOF')]);
  const DOCX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(1024, 0x00)]);
  const OLD_DOC = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(1024, 0x00)]);
  const PDF_MIME = 'application/pdf';
  const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const file = (buf, name, mime) => ({ fileName: name, mimeType: mime, dataBase64: buf.toString('base64') });
  const userId = () => matchRow(m101.id).user_id;
  const cvRows = () => db.user_documents.filter((r) => r.user_id === userId() && r.document_key === 'career_cv');
  const snapshot = () => ({ docs: db.user_documents.length, stored: storageObjects.length, mails: emails.length });

  it('an unknown link is a plain 404 and stores nothing', async () => {
    const d = doctor('203.0.113.70');
    const before = snapshot();
    for (const t of ['', 'nope', crypto.randomBytes(24).toString('base64url')]) {
      const res = await d.cv(Object.assign({ t }, file(PDF, 'cv.pdf', PDF_MIME)));
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ ok: false, code: 'not_found' });
      expect(res.headers['cache-control']).toMatch(/no-store/);
    }
    expect(snapshot()).toEqual(before);
  });

  it('only works once the doctor has said yes (409 not_accepted for sent, declined, expired, cancelled)', async () => {
    const d = doctor('203.0.113.71');
    const before = snapshot();
    const rows = [
      seedMatch({ career_role_id: 106 }),
      seedMatch({ career_role_id: 106, status: 'declined' }),
      seedMatch({ career_role_id: 106, expires_at: new Date(Date.now() - DAY).toISOString() }),
      seedMatch({ career_role_id: 106, status: 'cancelled' }),
      // "accepted" with no account behind it can never file a CV either.
      seedMatch({ career_role_id: 106, status: 'accepted' })
    ];
    for (const row of rows) {
      const res = await d.cv(Object.assign({ t: row.token }, file(PDF, 'cv.pdf', PDF_MIME)));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('not_accepted');
      expectDoctorSafe(res.raw);
    }
    expect(snapshot()).toEqual(before);
  });

  it('GET says cvOnFile:false before anything is uploaded', async () => {
    const view = await doctor('203.0.113.72').get(m101.token);
    expect(view.status).toBe(200);
    expect(view.body.match.status).toBe('accepted');
    expect(view.body.match.cvOnFile).toBe(false);
    // A link that is not accepted never reports a CV, whatever is on file.
    const open = seedMatch({ career_role_id: 106, user_id: 'u-existing-1' });
    db.user_documents.push({ id: 'doc-x', user_id: 'u-existing-1', document_key: 'career_cv', country_code: 'GB', status: 'uploaded', file_url: 'x', storage_path: 'x' });
    const openView = await doctor('203.0.113.72').get(open.token);
    expect(openView.body.match.status).toBe('sent');
    expect(openView.body.match.cvOnFile).toBe(false);
  });

  it('rejects the wrong file type, checked by the bytes as well as the label, and stores nothing', async () => {
    const d = doctor('203.0.113.73');
    const before = snapshot();
    const aiBefore = aiCalls;
    const cases = [
      file(Buffer.from('\x89PNG\r\n\x1a\n' + 'x'.repeat(200), 'latin1'), 'photo.png', 'image/png'),
      file(Buffer.from('MZ' + 'x'.repeat(200)), 'cv.pdf', PDF_MIME),           // says PDF, is not
      file(PDF, 'cv.docx', DOCX_MIME),                                          // says Word, is a PDF
      file(DOCX, 'cv.pdf', PDF_MIME),                                           // says PDF, is a zip
      file(PDF, 'cv.txt', ''),                                                  // no type, wrong extension
      file(PDF, 'cv.doc', 'application/msword'),                                // says old Word, is a PDF
      file(Buffer.from('Dr Priya Sharma, curriculum vitae. '.repeat(40)), 'cv.doc', ''), // .doc name, plain text inside
      file(OLD_DOC, 'cv.pdf', PDF_MIME)                                         // says PDF, is old Word
    ];
    for (const c of cases) {
      const res = await d.cv(Object.assign({ t: m101.token }, c));
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('unsupported_type');
      expect(res.body.message).toContain('hello@mygplink.com.au');
      expectDoctorSafe(res.raw);
    }
    expect(snapshot()).toEqual(before);
    expect(aiCalls).toBe(aiBefore); // never spends a CV check on a file we will not take
  });

  it('rejects a file over 3 MB (413) and unreadable data (400), and stores nothing', async () => {
    const d = doctor('203.0.113.74');
    const before = snapshot();
    const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * 1024 * 1024 + 10, 0x20)]);
    const res = await d.cv(Object.assign({ t: m101.token }, file(big, 'big.pdf', PDF_MIME)));
    expect(res.status).toBe(413);
    expect(res.body.code).toBe('too_large');
    expect(res.body.message).toContain('hello@mygplink.com.au');
    const junk = await d.cv({ t: m101.token, fileName: 'cv.pdf', mimeType: PDF_MIME, dataBase64: '<<<not base64>>>' });
    expect(junk.status).toBe(400);
    const empty = await d.cv({ t: m101.token, fileName: 'cv.pdf', mimeType: PDF_MIME });
    expect(empty.status).toBe(400);
    expect(snapshot()).toEqual(before);
  });

  it('a CV in somebody else\'s name is refused: nothing stored, staff told, the doctor is not shown any name', async () => {
    const d = doctor('203.0.113.75');
    aiMode = 'wrong_name';
    const before = snapshot();
    const res = await d.cv(Object.assign({ t: m101.token }, file(PDF, 'cv.pdf', PDF_MIME)));
    aiMode = 'down';
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('identity_mismatch');
    expect(res.body.message).toMatch(/does not look like your CV/);
    expect(res.raw).not.toContain('Sana');
    expect(res.raw).not.toContain('Sharma');
    expectDoctorSafe(res.raw);
    expect(db.user_documents.length).toBe(before.docs);
    expect(storageObjects.length).toBe(before.stored);
    expect(matchRow(m101.id).metadata.cv_uploaded_at).toBeUndefined();
    const sent = emails.slice(before.mails);
    expect(sent.length).toBe(1);
    expect([].concat(sent[0].to).join(',')).toContain('hello@mygplink.com.au');
    expect(emailText(sent[0])).toMatch(/Sana Ahsan/);
    expect(emailText(sent[0])).toMatch(/Nothing was saved/);
  });

  it('a file that is not a CV is refused and stores nothing', async () => {
    const d = doctor('203.0.113.76');
    aiMode = 'not_cv';
    const before = snapshot();
    const res = await d.cv(Object.assign({ t: m101.token }, file(PDF, 'contract.pdf', PDF_MIME)));
    aiMode = 'down';
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('not_a_cv');
    expectDoctorSafe(res.raw);
    expect(snapshot()).toEqual(before);
  });

  it('a storage failure is an honest error, with nothing recorded', async () => {
    const d = doctor('203.0.113.77');
    aiMode = 'cv'; storageMode = 'fail';
    const before = snapshot();
    const res = await d.cv(Object.assign({ t: m101.token }, file(PDF, 'cv.pdf', PDF_MIME)));
    aiMode = 'down'; storageMode = 'ok';
    expect(res.status).toBe(502);
    expect(res.body.ok).toBe(false);
    expect(db.user_documents.length).toBe(before.docs);
    expect(emails.length).toBe(before.mails);
    expect(matchRow(m101.id).metadata.cv_uploaded_at).toBeUndefined();
  });

  it('happy path: files the CV as the doctor\'s own career_cv, stamps the match, emails staff with the real practice', async () => {
    const d = doctor('203.0.113.78');
    aiMode = 'cv';
    matchRow(m101.id).metadata = Object.assign({}, matchRow(m101.id).metadata, { keep_me: 'yes' });
    const before = snapshot();
    const res = await d.cv(Object.assign({ t: m101.token }, { fileName: 'C:\\Users\\priya\\Priya Sharma CV.pdf', mimeType: PDF_MIME, dataBase64: 'data:application/pdf;base64,' + PDF.toString('base64') }));
    aiMode = 'down';
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, cvOnFile: true, fileName: 'Priya Sharma CV.pdf' });
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expectDoctorSafe(res.raw);

    // The same row an in-app upload writes: career_cv, status 'uploaded' (not staff 'approved').
    const rows = cvRows();
    expect(rows.length).toBe(1);
    expect(rows[0].status).toBe('uploaded');
    expect(rows[0].file_name).toBe('Priya Sharma CV.pdf');
    expect(rows[0].mime_type).toBe(PDF_MIME);
    expect(rows[0].file_size).toBe(PDF.length);
    expect(rows[0].storage_path).toBeTruthy();
    expect(storageObjects.length).toBe(before.stored + 1);
    expect(storageObjects[storageObjects.length - 1].bytes).toBe(PDF.length);

    // Match stamped, existing metadata kept.
    const meta = matchRow(m101.id).metadata;
    expect(meta.keep_me).toBe('yes');
    expect(Date.parse(meta.cv_uploaded_at)).toBeGreaterThan(Date.now() - 60000);
    expect(meta.cv_file_name).toBe('Priya Sharma CV.pdf');
    expect(matchRow(m101.id).status).toBe('accepted');

    // One email, to staff only, naming the real practice.
    const sent = emails.slice(before.mails);
    expect(sent.length).toBe(1);
    expect([].concat(sent[0].to).join(',')).toContain('hello@mygplink.com.au');
    expect(sent[0].subject).toContain('CV received from');
    expect(sent[0].subject).toContain(REAL_PRACTICE);
    expect(emailText(sent[0])).toMatch(/Submit to practice/);
    expect(emailsTo(LEAD_EMAIL).filter((e) => sent.includes(e)).length).toBe(0);
  });

  it('GET now says cvOnFile:true and never exposes the file, its name or its path', async () => {
    const view = await doctor('203.0.113.79').get(m101.token);
    expect(view.status).toBe(200);
    expect(view.body.match.cvOnFile).toBe(true);
    expect(Object.keys(view.body.match).sort()).toEqual(['cvOnFile', 'expiresAt', 'firstName', 'note', 'status']);
    expect(view.raw).not.toContain('Priya Sharma CV');
    expect(view.raw).not.toContain(cvRows()[0].storage_path);
    expect(view.raw).not.toContain('user_id');
    expectDoctorSafe(view.raw, [REAL_PRACTICE]);
    // Tapping Yes again on the accepted link reports it too.
    const again = await doctor('203.0.113.79').respond({ t: m101.token, action: 'accept' });
    expect(again.body).toEqual({ ok: true, status: 'accepted', already: true, cvOnFile: true });
  });

  it('a second upload replaces the first (one row): a real Word .docx, read and name-checked', async () => {
    const d = doctor('203.0.113.80');
    // A minimal but genuine .docx, so the server can read its text.
    const { default: JSZip } = await import('jszip');
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
    zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    zip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Dr Priya Sharma. Curriculum vitae. GP, London, 2015 to 2026.</w:t></w:r></w:p></w:body></w:document>');
    const REAL_DOCX = await zip.generateAsync({ type: 'nodebuffer' });
    expect(REAL_DOCX.subarray(0, 2).toString()).toBe('PK');

    // A zip that only looks like Word is turned away by the reader, nothing stored.
    aiMode = 'cv';
    const fakeBefore = snapshot();
    const fake = await d.cv(Object.assign({ t: m101.token }, file(DOCX, 'fake.docx', DOCX_MIME)));
    expect(fake.status).toBe(422);
    expect(fake.body.code).toBe('not_a_cv');
    expect(snapshot()).toEqual(fakeBefore);

    const before = snapshot();
    const res = await d.cv(Object.assign({ t: m101.token }, file(REAL_DOCX, 'Priya CV v2.docx', '')));
    aiMode = 'down';
    expect(res.status).toBe(200);
    expect(res.body.fileName).toBe('Priya CV v2.docx');
    const rows = cvRows();
    expect(rows.length).toBe(1);
    expect(rows[0].file_name).toBe('Priya CV v2.docx');
    expect(rows[0].mime_type).toBe(DOCX_MIME);
    expect(rows[0].status).toBe('uploaded');
    expect(matchRow(m101.id).metadata.cv_file_name).toBe('Priya CV v2.docx');
    expect(matchRow(m101.id).metadata.keep_me).toBe('yes');
    const sent = emails.slice(before.mails);
    expect(sent.length).toBe(1);
    expect(emailText(sent[0])).toMatch(/reads as a CV and the name matches/);
  });

  it('our own AI outage never blocks a CV: it is saved, and staff are told it was not checked', async () => {
    const d = doctor('203.0.113.82');
    expect(aiMode).toBe('down');
    const before = snapshot();
    const res = await d.cv(Object.assign({ t: m101.token }, file(PDF, 'Priya CV v3.pdf', PDF_MIME)));
    expect(res.status).toBe(200);
    expect(cvRows().length).toBe(1);
    expect(cvRows()[0].file_name).toBe('Priya CV v3.pdf');
    expect(matchRow(m101.id).metadata.cv_scanned).toBe(false);
    const sent = emails.slice(before.mails);
    expect(sent.length).toBe(1);
    expect(emailText(sent[0])).toMatch(/check was unavailable/);
  });

  // ── Old-style Word (.doc), owner request 2026-12-17 ────────────────────────
  // A second accepted doctor, so these do not eat m101's daily check budget.
  // No profile row: the name check falls back to the name staff matched them under.
  describe('old-style Word (.doc)', () => {
    const DOC_MIME = 'application/msword';
    const REAL_DOC = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-cv-legacy.doc'));
    const NO_TEXT_DOC = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-no-text-legacy.doc'));
    let legacy;
    const legacyRows = () => db.user_documents.filter((r) => r.user_id === 'u-legacy-doc' && r.document_key === 'career_cv');
    beforeAll(() => {
      legacy = seedMatch({ career_role_id: 101, status: 'accepted', user_id: 'u-legacy-doc', doctor_name: 'Dr Priya Sharma', doctor_email: 'legacy.doc@example.com' });
    });

    it('a readable .doc is read, checked like any other CV, and saved as scanned', async () => {
      expect(REAL_DOC.subarray(0, 4).toString('hex')).toBe('d0cf11e0');
      aiMode = 'cv';
      const before = snapshot();
      const aiBefore = aiCalls;
      const res = await doctor('203.0.113.90').cv(Object.assign({ t: legacy.token }, file(REAL_DOC, 'Old Word CV.doc', DOC_MIME)));
      aiMode = 'down';
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, cvOnFile: true, fileName: 'Old Word CV.doc' });
      expectDoctorSafe(res.raw);
      // The model was sent the WORDS from the file, not the binary.
      expect(aiCalls).toBe(aiBefore + 1);
      expect(lastAiBody).toContain('Amara Okafor');
      expect(lastAiBody).toContain('Curriculum Vitae');
      expect(lastAiBody).not.toContain('"type":"document"');
      const rows = legacyRows();
      expect(rows.length).toBe(1);
      expect(rows[0].mime_type).toBe(DOC_MIME);
      expect(rows[0].file_name).toBe('Old Word CV.doc');
      expect(rows[0].status).toBe('uploaded');
      expect(rows[0].file_size).toBe(REAL_DOC.length);
      const meta = matchRow(legacy.id).metadata;
      expect(meta.cv_scanned).toBe(true);
      expect(meta.cv_kind).toBe('doc');
      const sent = emails.slice(before.mails);
      expect(sent.length).toBe(1);
      expect(emailText(sent[0])).toMatch(/reads as a CV and the name matches/);
    });

    it('a .doc in somebody else\'s name is still refused, and the file on record is untouched', async () => {
      aiMode = 'wrong_name';
      const before = snapshot();
      const res = await doctor('203.0.113.91').cv(Object.assign({ t: legacy.token }, file(REAL_DOC, 'Someone else.doc', DOC_MIME)));
      aiMode = 'down';
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('identity_mismatch');
      expect(res.raw).not.toContain('Sana');
      expect(db.user_documents.length).toBe(before.docs);
      expect(storageObjects.length).toBe(before.stored);
      expect(legacyRows()[0].file_name).toBe('Old Word CV.doc');
      const sent = emails.slice(before.mails);
      expect(sent.length).toBe(1);
      expect(emailText(sent[0])).toMatch(/Nothing was saved/);
    });

    it('a .doc that is not a CV is refused', async () => {
      aiMode = 'not_cv';
      const before = snapshot();
      const res = await doctor('203.0.113.92').cv(Object.assign({ t: legacy.token }, file(REAL_DOC, 'contract.doc', DOC_MIME)));
      aiMode = 'down';
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('not_a_cv');
      expect(snapshot()).toEqual(before);
    });

    it('a .doc we cannot read is still saved, marked unchecked, and staff are told to read it and confirm the name', async () => {
      aiMode = 'wrong_name'; // would block if the check ran: it must not run on a file with no words
      const before = snapshot();
      const aiBefore = aiCalls;
      const res = await doctor('203.0.113.93').cv(Object.assign({ t: legacy.token }, file(NO_TEXT_DOC, 'Scanned CV.doc', DOC_MIME)));
      aiMode = 'down';
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true, cvOnFile: true, fileName: 'Scanned CV.doc' });
      expect(aiCalls).toBe(aiBefore);
      const rows = legacyRows();
      expect(rows.length).toBe(1);
      expect(rows[0].file_name).toBe('Scanned CV.doc');
      expect(rows[0].mime_type).toBe(DOC_MIME);
      expect(matchRow(legacy.id).metadata.cv_scanned).toBe(false);
      const sent = emails.slice(before.mails);
      expect(sent.length).toBe(1);
      const text = emailText(sent[0]);
      expect(text).toMatch(/old-style Word \(\.doc\) file that we could not check automatically/);
      expect(text).toMatch(/confirm the name on it is Dr Priya Sharma/);
      expect(text).not.toMatch(/reads as a CV and the name matches/);
    });
  });

  // ── Fixes from the 2026-12-18 end-to-end test round ────────────────────────
  describe('hardening after the end-to-end test round', () => {
    const DOC_MIME = 'application/msword';
    const REAL_DOC = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-cv-legacy.doc'));
    const NO_TEXT_DOC = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample-no-text-legacy.doc'));
    // A doctor of their own per test: each has their own daily check allowance.
    let hard;
    let hardN = 0;
    const hardRows = () => db.user_documents.filter((r) => r.user_id === hard.user_id && r.document_key === 'career_cv');
    beforeEach(() => {
      hardN += 1;
      hard = seedMatch({ career_role_id: 101, status: 'accepted', user_id: 'u-hardening-' + hardN, doctor_name: 'Dr Priya Sharma', doctor_email: 'hardening' + hardN + '@example.com' });
    });

    it('the Word signature alone is not a CV: junk behind it is refused and nothing is stored', async () => {
      aiMode = 'cv';
      const before = snapshot();
      const aiBefore = aiCalls;
      const junk = [
        Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
        OLD_DOC,
        Buffer.concat([OLD_DOC.subarray(0, 8), Buffer.alloc(60000, 0xff)]),
        REAL_DOC.subarray(0, 600)
      ];
      for (const j of junk) {
        const res = await doctor('203.0.113.110').cv(Object.assign({ t: hard.token }, file(j, 'cv.doc', DOC_MIME)));
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('unreadable_file');
        expect(res.body.message).toMatch(/could not read that Word file/);
        expect(res.body.message).toContain('hello@mygplink.com.au');
        expect(res.body.message).not.toMatch(/\u2014/);
      }
      aiMode = 'down';
      expect(snapshot()).toEqual(before);
      expect(aiCalls).toBe(aiBefore);
      expect(hardRows().length).toBe(0);
    });

    it('a hostile Word-shaped file cannot hold the server', async () => {
      const spaces = Buffer.concat([OLD_DOC.subarray(0, 8), Buffer.alloc(504), Buffer.from('abcd'), Buffer.alloc(160000, 0x20), Buffer.from('efgh')]);
      const t = Date.now();
      const res = await doctor('203.0.113.111').cv(Object.assign({ t: hard.token }, file(spaces, 'cv.doc', DOC_MIME)));
      expect(res.status).toBe(422);
      expect(Date.now() - t).toBeLessThan(2000);
    });

    it('a Word file saved under the other Word extension is taken for what it really is', async () => {
      aiMode = 'cv';
      const res = await doctor('203.0.113.112').cv(Object.assign({ t: hard.token }, file(REAL_DOC, 'My CV.docx', DOCX_MIME)));
      expect(res.status).toBe(200);
      expect(res.body.fileName).toBe('My CV.doc');
      expect(hardRows()[0].mime_type).toBe(DOC_MIME);
      expect(lastAiBody).toContain('Amara Okafor'); // read as old Word, not handed to the .docx reader
      // A minimal but genuine .docx, so the server can read its text.
      const { default: JSZip } = await import('jszip');
      const zip = new JSZip();
      zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
      zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
      zip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Dr Priya Sharma. Curriculum Vitae. General Practitioner, MRCGP. Career history and education.</w:t></w:r></w:p></w:body></w:document>');
      const REAL_DOCX = await zip.generateAsync({ type: 'nodebuffer' });
      const res2 = await doctor('203.0.113.112').cv(Object.assign({ t: hard.token }, file(REAL_DOCX, 'My CV.doc', DOC_MIME)));
      aiMode = 'down';
      expect(res2.status).toBe(200);
      expect(res2.body.fileName).toBe('My CV.docx');
      expect(hardRows().length).toBe(1);
      expect(hardRows()[0].mime_type).toBe(DOCX_MIME);
    });

    it('keeps the doctor\'s own file name in any script, and always ends it with the real type', async () => {
      const cases = [
        ['Zo\u00eb M\u00fcller \u7b80\u5386.pdf', 'Zo\u00eb M\u00fcller \u7b80\u5386.pdf'],
        ['cv.pdf.exe', 'cv.pdf.exe.pdf'],
        ['', 'cv.pdf'],
        ['C:\\Users\\me\\..\\cv final.PDF', 'cv final.pdf'],
        ['x'.repeat(400) + '.pdf', 'x'.repeat(156) + '.pdf'],
        ['a\r\nBcc: evil@example.com.pdf', 'aBcc_ evil_example.com.pdf']
      ];
      for (const [given, stored] of cases) {
        const res = await doctor('203.0.113.113').cv(Object.assign({ t: hard.token }, file(PDF, given, PDF_MIME)));
        expect(res.status).toBe(200);
        expect(res.body.fileName).toBe(stored);
        expect(hardRows()[0].file_name).toBe(stored);
      }
    });

    it('says "the name matches" only when a name was read, and tells staff to confirm when it was not', async () => {
      aiMode = 'no_name';
      const before = snapshot();
      const res = await doctor('203.0.113.114').cv(Object.assign({ t: hard.token }, file(PDF, 'cv.pdf', PDF_MIME)));
      aiMode = 'down';
      expect(res.status).toBe(200);
      const text = emailText(emails.slice(before.mails)[0]);
      expect(text).not.toMatch(/the name matches/);
      expect(text).toMatch(/could not read a name on it, so please confirm it is theirs/);
      expect(matchRow(hard.id).metadata.cv_scanned).toBe(true);
      expect(matchRow(hard.id).metadata.cv_name_checked).toBe(false);
    });

    it('staff see on the match whether the CV was checked', async () => {
      const list = async () => (await staff('GET', '/api/ats/offapp-matches?email=' + encodeURIComponent(hard.doctor_email))).body.matches.find((m) => m.id === hard.id);
      expect(await list()).toMatchObject({ cvOnFile: false, cvChecked: null });
      aiMode = 'cv';
      await doctor('203.0.113.115').cv(Object.assign({ t: hard.token }, file(PDF, 'cv.pdf', PDF_MIME)));
      aiMode = 'wrong_name'; // must not run on a file with no words
      expect(await list()).toMatchObject({ cvOnFile: true, cvChecked: true });
      const res = await doctor('203.0.113.115').cv(Object.assign({ t: hard.token }, file(NO_TEXT_DOC, 'scan.doc', DOC_MIME)));
      aiMode = 'down';
      expect(res.status).toBe(200);
      expect(await list()).toMatchObject({ cvOnFile: true, cvChecked: false });
    });

    it('a doctor retrying a wrong-name file is one email to staff, not one per try', async () => {
      aiMode = 'wrong_name';
      const before = snapshot();
      for (let i = 0; i < 3; i++) {
        const res = await doctor('203.0.113.116').cv(Object.assign({ t: hard.token }, file(PDF, 'cv.pdf', PDF_MIME)));
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('identity_mismatch');
      }
      aiMode = 'down';
      expect(emails.slice(before.mails).length).toBe(1);
      expect(db.user_documents.length).toBe(before.docs);
    });

    it('files we refuse for type or size never spend the doctor\'s daily check allowance', async () => {
      const d = doctor('203.0.113.117');
      const m = seedMatch({ career_role_id: 101, status: 'accepted', user_id: 'u-hardening-x', doctor_name: 'Dr Priya Sharma', doctor_email: 'hardeningx@example.com' });
      for (let i = 0; i < 12; i++) {
        const res = await d.cv(Object.assign({ t: m.token }, file(Buffer.from('MZ' + 'x'.repeat(200)), 'cv.pdf', PDF_MIME)));
        expect(res.status).toBe(422);
      }
      aiMode = 'cv';
      const ok = await d.cv(Object.assign({ t: m.token }, file(PDF, 'cv.pdf', PDF_MIME)));
      aiMode = 'down';
      expect(ok.status).toBe(200);
    });
  });

  it('is rate limited per connection', async () => {
    const d = doctor('203.0.113.81');
    let last;
    for (let i = 0; i < 31; i++) last = await d.cv({ t: 'nope' });
    expect(last.status).toBe(429);
    expect(last.body.code).toBe('rate_limited');
  });
});

// ── Fixes from the end-to-end test pass (2026-12-18) ────────────────────────
describe('end-to-end test pass fixes', () => {
  it('the note is scrubbed of any practice that was NOT ticked, and staff are told', async () => {
    const res = await staff('POST', '/api/ats/offapp-matches', {
      doctor: { name: 'Nina Note', email: 'nina.note@example.com' }, career_role_ids: [101], send_email: true,
      note: 'This one is a short drive from ' + REAL_PRACTICE_2 + ', which you liked.'
    });
    expect(res.status).toBe(200);
    expect(res.body.note_scrubbed).toBe(true);
    expect(res.body.warnings.length).toBe(1);
    expect(res.body.warnings[0]).toMatch(/removed another practice/i);
    const row = matchRow(res.body.matches[0].id);
    expect(row.note).not.toContain(REAL_PRACTICE_2);
    expect(row.note).toContain('the practice');
    const mail = emailsTo('nina.note@example.com')[0];
    expectDoctorSafe(emailText(mail), [REAL_PRACTICE]);
    const view = await doctor('203.0.113.61').get(row.token);
    expectDoctorSafe(JSON.stringify(view.body), [REAL_PRACTICE]);
    // A clean note carries no warning.
    const clean = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'Nina Note', email: 'nina.clean@example.com' }, career_role_ids: [101], send_email: false, note: 'Lovely beach town.' });
    expect(clean.body.note_scrubbed).toBe(false);
    expect(clean.body.warnings).toEqual([]);
  });

  it('WhatsApp: a UK local number becomes +44, and an implausible number is not sent (and says why)', async () => {
    const before = whatsapps.length;
    const uk = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'Una Kay', email: 'una.kay@example.com', phone: '07700 900123' }, career_role_ids: [101], send_email: false, send_whatsapp: true });
    expect(uk.status).toBe(200);
    expect(uk.body.doctor.phone).toBe('+447700900123');
    expect(uk.body.whatsapp.sent).toBe(true);
    expect(whatsapps.length).toBe(before + 1);
    expect(JSON.stringify(whatsapps[whatsapps.length - 1].body)).toContain('447700900123');

    const bad = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'Bad Phone', email: 'bad.phone@example.com', phone: '12' }, career_role_ids: [101], send_email: false, send_whatsapp: true });
    expect(bad.status).toBe(200);
    expect(bad.body.whatsapp).toMatchObject({ sent: false, reason: 'no_country_code', sent_count: 0 });
    expect(whatsapps.length).toBe(before + 1);
    expect(matchRow(bad.body.matches[0].id).whatsapp_sent_at || null).toBe(null);

    // A number typed with no + and no leading 0 is NEVER sent: we do not guess a country,
    // and it is stored as typed (not turned into "+7700900123" by the shared normaliser).
    const guess = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'No Code', email: 'no.code@example.com', phone: '7700 900123' }, career_role_ids: [101], send_email: false, send_whatsapp: true });
    expect(guess.status).toBe(200);
    expect(guess.body.whatsapp).toMatchObject({ sent: false, reason: 'no_country_code', sent_count: 0 });
    expect(guess.body.doctor.phone).toBe('7700 900123');
    expect(matchRow(guess.body.matches[0].id).doctor_phone).toBe('7700 900123');
    const ext = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'Has Ext', email: 'has.ext@example.com', phone: '+447700900123 ext 5' }, career_role_ids: [101], send_email: false, send_whatsapp: true });
    expect(ext.body.whatsapp).toMatchObject({ sent: false, reason: 'bad_phone', sent_count: 0 });
    expect(whatsapps.length).toBe(before + 1);
    // Resend does not send it either.
    const again = await staff('POST', '/api/ats/offapp-matches/action', { id: guess.body.matches[0].id, action: 'resend', send_email: false, send_whatsapp: true });
    expect(whatsapps.length).toBe(before + 1);
    expect(again.status).toBe(200);
  });

  it('a "Not for me" while a yes is still being saved is told to wait, never "accepted"', async () => {
    const d = doctor('203.0.113.62');
    const seeded = seedMatch({ doctor_name: 'In Flight', doctor_email: 'in.flight@example.com', career_role_id: 106, accept_claimed_at: new Date().toISOString() });
    const res = await d.respond({ t: seeded.token, action: 'decline' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('in_progress');
    expect(res.body.status).toBeUndefined();
    expect(res.body.message).toMatch(/still saving your answer/i);
    expect(matchRow(seeded.id).status).toBe('sent');
  });

  it('the staff list carries true totals per status, over every row', async () => {
    const res = await staff('GET', '/api/ats/offapp-matches?limit=1');
    expect(res.status).toBe(200);
    expect(res.body.matches.length).toBe(1);
    const c = res.body.counts;
    expect(c.total).toBe(db.offapp_matches.length);
    expect(c.total).toBeGreaterThan(1);
    expect(c.accepted).toBe(db.offapp_matches.filter((r) => r.status === 'accepted').length);
    expect(c.declined).toBe(db.offapp_matches.filter((r) => r.status === 'declined').length);
    expect(c.sent + c.expired + c.accepted + c.declined + c.cancelled).toBe(c.total);
  });

  it('a second yes from a doctor who has never signed in gets a fresh set-password button, not "sign in"', async () => {
    const d = doctor('203.0.113.63');
    const email = 'second.yes@example.com';
    const a = seedMatch({ doctor_name: 'Sec Ond', doctor_email: email, career_role_id: 110 });
    const b = seedMatch({ doctor_name: 'Sec Ond', doctor_email: email, career_role_id: 111 });
    const first = await d.respond({ t: a.token, action: 'accept' });
    expect(first.status).toBe(200);
    expect(first.body.accountCreated).toBe(true);
    const tokensAfterFirst = db.password_setup_tokens.filter((t) => t.email === email).length;
    expect(tokensAfterFirst).toBe(1);
    const second = await d.respond({ t: b.token, action: 'accept' });
    expect(second.status).toBe(200);
    expect(second.body.accountCreated).toBe(false);
    expect(db.password_setup_tokens.filter((t) => t.email === email).length).toBe(2);
    const mails = emailsTo(email);
    const last = emailText(mails[mails.length - 1]);
    expect(last).toContain('/api/auth/welcome-setup?token=');
    expect(last).toMatch(/set your password/i);
    expect(last).not.toMatch(/You can sign in to your GP Link account/);
    expectDoctorSafe(last, [REAL_PRACTICE]);

    // Once they HAVE signed in, a later yes just says "sign in".
    const user = authUsers.find((x) => x.email === email);
    user.last_sign_in_at = new Date().toISOString();
    db.gp_applications.filter((r) => r.user_id === user.id).forEach((r) => { r.ats_stage = 'not_proceeding'; }); // free the cap
    const c = seedMatch({ doctor_name: 'Sec Ond', doctor_email: email, career_role_id: 109 });
    const third = await d.respond({ t: c.token, action: 'accept' });
    expect(third.status).toBe(200);
    expect(db.password_setup_tokens.filter((t) => t.email === email).length).toBe(2);
    const mails3 = emailsTo(email);
    expect(emailText(mails3[mails3.length - 1])).toMatch(/You can sign in to your GP Link account/);
  });

  it('accepting stops the "you signed up but have not finished onboarding" WhatsApp for that lead', async () => {
    const lead = db.site_enquiries.find((l) => l.id === LEAD_ID);
    expect(lead.status).toBe('converted');
    expect(lead.metadata.consult.stopped).toBe('signed_up');
    expect(lead.metadata.consult.wa.onboarding_incomplete.resolved).toBe('offapp_match');
  });
});

// ── Owner changes 2026-12-18: one WhatsApp per practice; matched practice revealed ──
describe('one WhatsApp per practice, and the WhatsApp-only row action', () => {
  it('three practices ticked sends THREE WhatsApps, each with its own practice and its own link', async () => {
    dtMode = 'ok';
    const before = whatsapps.length;
    const res = await staff('POST', '/api/ats/offapp-matches', {
      doctor: { name: 'Dr Tri Ple', email: 'tri.ple@example.com', phone: '+447700900333' },
      career_role_ids: [101, 102, 105], send_email: false, send_whatsapp: true
    });
    expect(res.status).toBe(200);
    expect(res.body.whatsapp).toMatchObject({ sent: true, sent_count: 3, total: 3 });
    expect(res.body.whatsapp.results.map((r) => r.sent)).toEqual([true, true, true]);
    const sent = whatsapps.slice(before).map((w) => w.body.messages[0]);
    expect(sent.length).toBe(3);
    const tokens = res.body.matches.map((m) => m.token);
    expect(sent.map((m) => m.content.templateData.buttons[0].parameter)).toEqual(tokens);
    expect(new Set(tokens).size).toBe(3);
    expect(sent[0].content.templateData.body.placeholders).toEqual(['Tri', REAL_PRACTICE + ', Terrigal NSW']);
    expect(sent[1].content.templateData.body.placeholders).toEqual(['Tri', REAL_PRACTICE_2 + ', Mudgee NSW']);
    sent.forEach((m) => { expect(m.to).toBe('+447700900333'); expect(m.content.templateName).toBe('gp_link_practice_match_link'); });
    // Every row is stamped, in the response and in the store.
    res.body.matches.forEach((m) => { expect(m.whatsapp_sent_at).toBeTruthy(); expect(matchRow(m.id).whatsapp_sent_at).toBeTruthy(); });
  });

  it('when WhatsApp fails, no row is stamped and staff get the count and a reason', async () => {
    dtMode = 'template_missing';
    const res = await staff('POST', '/api/ats/offapp-matches', {
      doctor: { name: 'Fay Led', email: 'fay.led@example.com', phone: '+447700900334' },
      career_role_ids: [101, 105], send_email: false, send_whatsapp: true
    });
    dtMode = 'ok';
    expect(res.status).toBe(200);
    expect(res.body.whatsapp).toMatchObject({ sent: false, sent_count: 0, total: 2 });
    expect(res.body.whatsapp.reason).toBeTruthy();
    expect(res.body.whatsapp.results.length).toBe(2);
    res.body.matches.forEach((m) => expect(matchRow(m.id).whatsapp_sent_at || null).toBe(null));
  });

  it('action "whatsapp" sends one practice by WhatsApp only: no email, stamped, right link', async () => {
    dtMode = 'ok';
    const seeded = seedMatch({ doctor_name: 'Wes Only', doctor_email: 'wes.only@example.com', doctor_phone: '07700 900335', career_role_id: 102 });
    const mailsBefore = emails.length, waBefore = whatsapps.length;
    const res = await staff('POST', '/api/ats/offapp-matches/action', { id: seeded.id, action: 'whatsapp' });
    expect(res.status).toBe(200);
    expect(res.body.whatsapp).toEqual({ sent: true });
    expect(res.body.email).toEqual({ sent: false, reason: 'not_requested' });
    expect(res.body.match.whatsapp_sent_at).toBeTruthy();
    expect(matchRow(seeded.id).whatsapp_sent_at).toBeTruthy();
    expect(emails.length).toBe(mailsBefore);
    expect(whatsapps.length).toBe(waBefore + 1);
    const msg = whatsapps[whatsapps.length - 1].body.messages[0];
    expect(msg.to).toBe('+447700900335');
    expect(msg.content.templateData.buttons).toEqual([{ type: 'URL', parameter: seeded.token }]);
    expect(msg.content.templateData.body.placeholders).toEqual(['Wes', REAL_PRACTICE_2 + ', Mudgee NSW']);
  });

  it('action "whatsapp" is refused with no phone, a number with no country, a timed-out link, and an answered one', async () => {
    const waBefore = whatsapps.length;
    const noPhone = seedMatch({ doctor_email: 'wa.nophone@example.com' });
    const r1 = await staff('POST', '/api/ats/offapp-matches/action', { id: noPhone.id, action: 'whatsapp' });
    expect(r1.status).toBe(422); expect(r1.body.code).toBe('no_phone');
    const noCode = seedMatch({ doctor_email: 'wa.nocode@example.com', doctor_phone: '7700 900123' });
    const r2 = await staff('POST', '/api/ats/offapp-matches/action', { id: noCode.id, action: 'whatsapp' });
    expect(r2.status).toBe(422); expect(r2.body.code).toBe('no_country_code'); expect(r2.body.message).toMatch(/country code/i);
    const late = seedMatch({ doctor_email: 'wa.late@example.com', doctor_phone: '+447700900336', expires_at: new Date(Date.now() - 60000).toISOString() });
    const r3 = await staff('POST', '/api/ats/offapp-matches/action', { id: late.id, action: 'whatsapp' });
    expect(r3.status).toBe(409); expect(r3.body.message).toMatch(/more time/i);
    const done = seedMatch({ doctor_email: 'wa.done@example.com', doctor_phone: '+447700900337', status: 'declined' });
    const r4 = await staff('POST', '/api/ats/offapp-matches/action', { id: done.id, action: 'whatsapp' });
    expect(r4.status).toBe(409);
    expect(whatsapps.length).toBe(waBefore);
    const bogus = await staff('POST', '/api/ats/offapp-matches/action', { id: noPhone.id, action: 'sms' });
    expect(bogus.status).toBe(400);
  });

  it('Resend goes out on WhatsApp again only for a practice that was sent there before', async () => {
    dtMode = 'ok';
    const seeded = seedMatch({ doctor_name: 'Rea Send', doctor_email: 'rea.send@example.com', doctor_phone: '+447700900338', career_role_id: 105, whatsapp_sent_at: NOW });
    const waBefore = whatsapps.length;
    const res = await staff('POST', '/api/ats/offapp-matches/action', { id: seeded.id, action: 'resend' });
    expect(res.status).toBe(200);
    expect(res.body.email).toEqual({ sent: true });
    expect(res.body.whatsapp).toEqual({ sent: true });
    expect(whatsapps.length).toBe(waBefore + 1);
  });
});

describe('a matched doctor is told the practice (owner 2026-12-18)', () => {
  it('declined and role-filled links name nothing; a live one names only the practice it is for', async () => {
    const d = doctor('203.0.113.91');
    const live = seedMatch({ doctor_email: 'rev.live@example.com', career_role_id: 102 });
    const v = await d.get(live.token);
    expect(v.body.practice).toEqual({ name: REAL_PRACTICE_2, website: '' }); // no website on file: none invented
    expectDoctorSafe(v.raw, [REAL_PRACTICE_2]); // and never the OTHER practice
    const no = await d.respond({ t: live.token, action: 'decline' });
    expect(no.status).toBe(200);
    const after = await d.get(live.token);
    expect(after.body.match.status).toBe('declined');
    expect(after.body.practice).toBeNull();
    expectDoctorSafe(after.raw);
    const filled = seedMatch({ doctor_email: 'rev.filled@example.com', career_role_id: 103 });
    const f = await d.get(filled.token);
    expect(f.body.match.status).toBe('filled');
    expect(f.body.practice).toBeNull();
    expectDoctorSafe(f.raw);
    const bad = await d.get(crypto.randomBytes(24).toString('base64url'));
    expect(bad.status).toBe(404);
    expect(bad.body).toEqual({ ok: false, code: 'not_found' });
  });

  it('a website that is not http(s) is never passed on', async () => {
    const prac = db.practices.find((p) => p.id === 'prac-2');
    prac.website = 'javascript:alert(1)';
    const seeded = seedMatch({ doctor_email: 'rev.badsite@example.com', career_role_id: 102 });
    const v = await doctor('203.0.113.92').get(seeded.token);
    expect(v.body.practice).toEqual({ name: REAL_PRACTICE_2, website: '' });
    expect(v.raw).not.toContain('javascript:');
    delete prac.website;
  });

  it('a practice flagged hidden_from_doctors is hidden from LISTINGS only: a doctor matched to it is still told it, like an in-app match', async () => {
    const prac = db.practices.find((p) => p.id === 'prac-2');
    prac.metadata = { hidden_from_doctors: true };
    const res = await staff('POST', '/api/ats/offapp-matches', { doctor: { name: 'Hid Den', email: 'hid.den@example.com' }, career_role_ids: [102], send_email: true });
    expect(res.status).toBe(200);
    const mail = emailText(emailsTo('hid.den@example.com')[0]);
    expect(mail).toContain(REAL_PRACTICE_2);
    const v = await doctor('203.0.113.93').get(res.body.matches[0].token);
    expect(v.body.practice.name).toBe(REAL_PRACTICE_2);
    delete prac.metadata;
  });

  it('the note may name a ticked practice but not another one, in the same note', async () => {
    const res = await staff('POST', '/api/ats/offapp-matches', {
      doctor: { name: 'Mix Note', email: 'mix.note@example.com' }, career_role_ids: [101], send_email: false,
      note: REAL_PRACTICE + ' is the one I would pick. ' + REAL_PRACTICE_2 + ' is full.'
    });
    expect(res.status).toBe(200);
    const row = matchRow(res.body.matches[0].id);
    expect(row.note).toContain(REAL_PRACTICE);
    expect(row.note).not.toContain(REAL_PRACTICE_2);
    expect(res.body.note_scrubbed).toBe(true);
  });
});
