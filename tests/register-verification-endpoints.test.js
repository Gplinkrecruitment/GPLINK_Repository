// Register-verification onboarding (owner decision 2026-08-31) — server side:
// /api/onboarding/complete persists the register number pending verification,
// /api/registration/qual-docs-status drives the MyIntealth certificate
// gateway, and /api/ats/candidate/register-verification records the staff
// check against the live public register. Boots the real server against the
// in-memory PostgREST emulator (career-profile-gate.test.js pattern).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'module';

const requireCjs = createRequire(import.meta.url);
const RUN_ID = crypto.randomBytes(4).toString('hex');
let server, port, sbServer;

const db = {
  user_profiles: [
    { user_id: 'u-reg-1', email: 'reg-gp@example.com', first_name: 'Reggie', last_name: 'Sterton', registration_country: 'uk' },
    { user_id: 'u-noreg-2', email: 'noreg-gp@example.com', first_name: 'Nora', last_name: 'Number', registration_country: 'uk' },
    { user_id: 'u-held-3', email: 'held-gp@example.com', first_name: 'Hela', last_name: 'Held', registration_country: 'uk', account_status: 'active' },
    { user_id: 'u-held-4', email: 'held2-gp@example.com', first_name: 'Hana', last_name: 'Holden', registration_country: 'uk', account_status: 'active' }
  ],
  user_state: [
    { user_id: 'u-reg-1', state: {} },
    { user_id: 'u-noreg-2', state: {} },
    { user_id: 'u-held-3', state: { account_status: 'under_review', gp_onboarding: JSON.stringify({ country: 'GB', accountReviewFlag: true, idVerification: { status: 'support_requested', issues: ['This document expired on 2026-09-15.'] } }) } },
    { user_id: 'u-held-4', state: { account_status: 'under_review', gp_onboarding: { country: 'GB', accountReviewFlag: true, idVerification: { status: 'failed', issues: ['The name on the document is not readable.'] } } } }
  ],
  user_documents: [],
  registration_cases: [],
  registration_events: [],
  registration_tasks: [],
  runtime_kv: [],
  gp_applications: []
};
function tableOf(name) { if (!db[name]) db[name] = []; return db[name]; }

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
    // PostgREST JSON text path: metadata->>kind
    const jp = col.split('->>');
    const cell = !row ? undefined
      : jp.length === 2 ? (row[jp[0]] && typeof row[jp[0]] === 'object' ? row[jp[0]][jp[1]] : undefined)
      : row[col];
    if (op === 'eq') return String(cell) === val;
    if (op === 'neq') return String(cell) !== val;
    if (op === 'is') return val === 'null' ? (cell === null || cell === undefined) : String(cell) === val;
    if (op === 'in') {
      return val.replace(/^\(/, '').replace(/\)$/, '').split(',')
        .map((s) => s.trim().replace(/^"/, '').replace(/"$/, ''))
        .includes(String(cell));
    }
    return true;
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')); }
      catch { resolve(null); }
    });
  });
}

function startSupabaseEmulator() {
  return new Promise((resolve) => {
    sbServer = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://sb.local');
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (u.pathname.startsWith('/storage/v1/')) { send(200, {}); return; }
      const m = u.pathname.match(/^\/rest\/v1\/([^/]+)$/);
      if (!m) { send(404, { message: 'not found' }); return; }
      const rows = tableOf(decodeURIComponent(m[1]));
      const matches = buildMatcher(u.searchParams);
      if (req.method === 'GET') {
        let out = rows.filter(matches);
        const limit = parseInt(u.searchParams.get('limit') || '', 10);
        if (Number.isFinite(limit)) out = out.slice(0, limit);
        send(200, out);
        return;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const incoming = Array.isArray(body) ? body : (body ? [body] : []);
        const conflictCols = (u.searchParams.get('on_conflict') || '')
          .split(',').map((s) => s.trim()).filter(Boolean);
        const saved = incoming.map((r) => {
          if (conflictCols.length) {
            const existing = rows.find((row) => row && conflictCols.every((c) => String(row[c]) === String(r[c])));
            if (existing) { Object.assign(existing, r); return existing; }
          }
          const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...r };
          rows.push(row);
          return row;
        });
        send(201, saved);
        return;
      }
      if (req.method === 'PATCH') {
        const patch = await readBody(req);
        const matched = rows.filter(matches);
        matched.forEach((row) => Object.assign(row, patch || {}));
        send(200, matched);
        return;
      }
      send(200, []);
    });
    sbServer.listen(0, '127.0.0.1', () => resolve());
  });
}

function b64url(s) { return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
function userCookie(email, userId) {
  const payload = b64url(JSON.stringify({ userProfile: { email, supabaseUserId: userId }, expiresAt: Date.now() + 3600000 }));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return 'gp_session=' + encodeURIComponent(payload + '.' + sig);
}
function adminCookie(email) {
  const payload = b64url(JSON.stringify({ userProfile: { email, adminRole: 'super_admin' }, expiresAt: Date.now() + 3600000 }));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return 'gp_admin_session=' + encodeURIComponent(payload + '.' + sig);
}
function httpReq(method, p, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const c = []; res.on('data', (x) => c.push(x));
      res.on('end', () => {
        let parsed = null; try { parsed = JSON.parse(Buffer.concat(c).toString('utf8')); } catch {}
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    r.on('error', reject); r.end(data);
  });
}

beforeAll(async () => {
  process.env.AGENT_SKIP_DOTENV = 'true';
  process.env.NODE_ENV = 'test';
  process.env.AUTH_SECRET = 'test-register-' + RUN_ID;
  process.env.ENFORCE_SAME_ORIGIN = 'false';
  process.env.ADMIN_EMAILS = '';
  await startSupabaseEmulator();
  process.env.SUPABASE_URL = `http://127.0.0.1:${sbServer.address().port}`;
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  // The completion endpoint now runs an inline register lookup — point BOTH
  // official sources at a dead local port so tests never touch the network
  // (the attempt fails fast and the outcome is simply 'error'/pending).
  process.env.REGISTER_UK_PERFORMERS_URL = 'http://127.0.0.1:9/performers.csv';
  process.env.REGISTER_MCNZ_BASE_URL = 'http://127.0.0.1:9';
  const mod = await import('../server.js');
  server = mod.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', () => { port = server.address().port; r(); }));
});
afterAll(async () => { server?.close(); sbServer?.close(); });

describe('POST /api/onboarding/complete persists the register number', () => {
  it('stamps register_body/number pending verification alongside completion', async () => {
    const res = await httpReq('POST', '/api/onboarding/complete', {
      cookie: userCookie('reg-gp@example.com', 'u-reg-1'),
      // ID already verified: completion without one opens an "upload your ID"
      // to-do (covered in its own describe below), which is not this test.
      body: { country: 'GB', registerNumber: 'GMC 765-4321', targetDate: '2027-03', preferredCity: 'Sydney', whoMoving: 'just_me', idVerification: { status: 'verified' } }
    });
    expect(res.status).toBe(200);
    const prof = db.user_profiles.find((p) => p.user_id === 'u-reg-1');
    expect(prof.register_body).toBe('gmc');
    expect(prof.register_number).toBe('7654321');
    expect(prof.register_status).toBe('pending_verification');
    expect(prof.onboarding_completed_at).toBeTruthy();
  });

  it('never blocks completion on a malformed number — it is simply not stamped', async () => {
    const res = await httpReq('POST', '/api/onboarding/complete', {
      cookie: userCookie('noreg-gp@example.com', 'u-noreg-2'),
      body: { country: 'GB', registerNumber: '12', targetDate: '2027-03', idVerification: { status: 'verified' } }
    });
    expect(res.status).toBe(200);
    const prof = db.user_profiles.find((p) => p.user_id === 'u-noreg-2');
    expect(prof.register_status).toBeUndefined();
    expect(prof.onboarding_completed_at).toBeTruthy();
  });
});

describe('GET /api/registration/qual-docs-status (the MyIntealth gateway)', () => {
  it('gates a register-path doctor until every deferred certificate is on file', async () => {
    const gated = await httpReq('GET', '/api/registration/qual-docs-status', { cookie: userCookie('reg-gp@example.com', 'u-reg-1') });
    expect(gated.status).toBe(200);
    expect(gated.body.gated).toBe(true);
    expect(gated.body.missing.map((d) => d.key).sort()).toEqual([
      'onboarding_cct_certificate', 'onboarding_primary_med_degree', 'onboarding_specialist_qualification'
    ]);

    // The canonical storage keys the wizard's uploads write, with a stored
    // file — toStatusLabel maps them to 'under_review', which counts as
    // provided (a human is already looking at them).
    for (const key of ['onboarding_specialist_qualification', 'onboarding_cct_certificate', 'onboarding_primary_med_degree']) {
      db.user_documents.push({ id: 'doc-' + key, user_id: 'u-reg-1', document_key: key, country_code: 'uk', status: 'pending', storage_path: 'onboarding/uk/u-reg-1/' + key + '.pdf', file_name: key + '.pdf', updated_at: new Date().toISOString() });
    }
    const lifted = await httpReq('GET', '/api/registration/qual-docs-status', { cookie: userCookie('reg-gp@example.com', 'u-reg-1') });
    expect(lifted.body.gated).toBe(false);
    expect(lifted.body.missing).toEqual([]);
  });

  it('never gates a doctor who onboarded the old way (no register_status)', async () => {
    const res = await httpReq('GET', '/api/registration/qual-docs-status', { cookie: userCookie('noreg-gp@example.com', 'u-noreg-2') });
    expect(res.status).toBe(200);
    expect(res.body.gated).toBe(false);
  });
});

describe('POST /api/ats/candidate/register-verification (staff check)', () => {
  it('records verified with who and when, and mismatch for follow-up', async () => {
    const ok = await httpReq('POST', '/api/ats/candidate/register-verification', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-reg-1', action: 'verified' }
    });
    expect(ok.status).toBe(200);
    const prof = db.user_profiles.find((p) => p.user_id === 'u-reg-1');
    expect(prof.register_status).toBe('verified');
    expect(prof.register_verified_by).toBe('ceo@gplink-test.local');
    expect(prof.register_verified_at).toBeTruthy();
  });

  it('refuses a bad action, a doctor with no number, and an unauthenticated call', async () => {
    const bad = await httpReq('POST', '/api/ats/candidate/register-verification', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-reg-1', action: 'looks_fine' }
    });
    expect(bad.status).toBe(400);
    const none = await httpReq('POST', '/api/ats/candidate/register-verification', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-noreg-2', action: 'verified' }
    });
    expect(none.status).toBe(409);
    const anon = await httpReq('POST', '/api/ats/candidate/register-verification', {
      body: { userId: 'u-reg-1', action: 'verified' }
    });
    expect(anon.status).toBe(401);
  });

  // Owner 2026-10-12: staff can re-enter the number from the drawer.
  it('update_number replaces the number, drops the old verdict and logs who changed it', async () => {
    const before = db.user_profiles.find((p) => p.user_id === 'u-reg-1');
    expect(before.register_status).toBe('verified');
    const res = await httpReq('POST', '/api/ats/candidate/register-verification', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-reg-1', action: 'update_number', registerNumber: '7 111-222' }
    });
    expect(res.status).toBe(200);
    expect(res.body.register_number).toBe('7111222');
    expect(res.body.register_status).toBe('pending_verification');
    expect(res.body.register_label).toBe('GMC');
    const prof = db.user_profiles.find((p) => p.user_id === 'u-reg-1');
    expect(prof.register_number).toBe('7111222');
    expect(prof.register_body).toBe('gmc');
    expect(prof.register_status).toBe('pending_verification');
    expect(prof.register_verified_by).toBeNull();
    expect(prof.register_verified_at).toBeNull();
    const evt = (db.task_timeline || []).find((e) => e.title === 'Medical register number changed');
    expect(evt).toBeTruthy();
    expect(JSON.stringify(evt)).toContain('7654321');
    expect(JSON.stringify(evt)).toContain('7111222');
  });

  it('update_number refuses a malformed number and leaves the old one in place', async () => {
    const res = await httpReq('POST', '/api/ats/candidate/register-verification', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-reg-1', action: 'update_number', registerNumber: '12345' }
    });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/GMC/);
    expect(db.user_profiles.find((p) => p.user_id === 'u-reg-1').register_number).toBe('7111222');
  });

  it('update_number can add a first number, taking the register from the doctor\'s country', async () => {
    const res = await httpReq('POST', '/api/ats/candidate/register-verification', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-noreg-2', action: 'update_number', registerNumber: '7222333' }
    });
    expect(res.status).toBe(200);
    const prof = db.user_profiles.find((p) => p.user_id === 'u-noreg-2');
    expect(prof.register_body).toBe('gmc');
    expect(prof.register_number).toBe('7222333');
    expect(prof.register_status).toBe('pending_verification');
  });

  it('update_number needs a staff session', async () => {
    const anon = await httpReq('POST', '/api/ats/candidate/register-verification', {
      body: { userId: 'u-reg-1', action: 'update_number', registerNumber: '7000001' }
    });
    expect(anon.status).toBe(401);
    expect(db.user_profiles.find((p) => p.user_id === 'u-reg-1').register_number).toBe('7111222');
  });

  it('the drawer row offers Edit number wired to update_number', () => {
    const fs = requireCjs('node:fs');
    const src = fs.readFileSync(new URL('../js/ceo-ats-candidates.js', import.meta.url), 'utf8');
    expect(src).toContain('ats-register-edit');
    expect(src).toContain("action: 'update_number'");
    expect(src).toMatch(/closest\('\.ats-register-edit'\)/);
    expect(src).toMatch(/closest\('\.ats-register-edit-save'\)/);
  });
});

describe('the verified chip in the candidate intro', () => {
  it('appears only with an explicit registerVerifiedLabel', () => {
    const intro = requireCjs('../lib/career-intro.js');
    const withChip = intro.buildCandidateIntro({ gpName: 'Reggie Sterton', countryCode: 'uk', registerVerifiedLabel: 'GMC registration verified' });
    expect(withChip.facts.some((f) => f.label === 'GMC registration verified')).toBe(true);
    const withoutChip = intro.buildCandidateIntro({ gpName: 'Reggie Sterton', countryCode: 'uk' });
    expect(withoutChip.facts.some((f) => /registration verified/.test(f.label))).toBe(false);
  });
});

// Owner 2026-10-12: an account held under review must be releasable from the
// candidate profile, and an expired ID is acceptable.
describe('POST /api/ats/candidate/account-review (release an account held under review)', () => {
  it('approves: account active, ID accepted, review flag cleared, audit row logged', async () => {
    const res = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-held-3', action: 'approve' }
    });
    expect(res.status).toBe(200);
    expect(res.body.account_status).toBe('active');
    const st = db.user_state.find((r) => r.user_id === 'u-held-3').state;
    expect(st.account_status).toBe('active');
    const ob = typeof st.gp_onboarding === 'string' ? JSON.parse(st.gp_onboarding) : st.gp_onboarding;
    expect(typeof st.gp_onboarding).toBe('string'); // kept in the shape it arrived in
    expect(ob.accountReviewFlag).toBe(false);
    expect(ob.idVerification.status).toBe('approved');
    expect(ob.idVerification.approvedBy).toBe('ceo@gplink-test.local');
    expect((db.task_timeline || []).some((e) => e.title === 'Account review approved')).toBe(true);
  });

  it('refuses an account that is not under review, a bad action and an anonymous call', async () => {
    const again = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'), body: { userId: 'u-held-3', action: 'approve' }
    });
    expect(again.status).toBe(409);
    const bad = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'), body: { userId: 'u-held-3', action: 'reject' }
    });
    expect(bad.status).toBe(400);
    const anon = await httpReq('POST', '/api/ats/candidate/account-review', { body: { userId: 'u-held-3', action: 'approve' } });
    expect(anon.status).toBe(401);
  });
});

describe('ID verification accepts an expired ID', () => {
  it('the prompt and the server check no longer fail a document for being expired', () => {
    const fs = requireCjs('node:fs');
    const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    expect(src).not.toContain('Please upload a valid, non-expired ID.');
    expect(src).not.toContain('or if the document has expired.');
    expect(src).toContain('Never mark verified as false because the document has expired');
  });
});

// Owner 2026-10-13: "ensure anything that could and may be reviews has a way
// for admin to review, accept or decline" — the decline half.
describe('POST /api/ats/candidate/account-review action=decline (ask the doctor for a new ID)', () => {
  it('keeps the hold, marks the ID rejected with the reason, logs it, and the account can still be approved later', async () => {
    const res = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-held-4', action: 'decline', reason: 'The photo is too blurry to read your name.' }
    });
    expect(res.status).toBe(200);
    expect(res.body.account_status).toBe('under_review');
    expect(res.body.id_status).toBe('rejected');
    const st = db.user_state.find((r) => r.user_id === 'u-held-4').state;
    expect(st.account_status).toBe('under_review');
    expect(typeof st.gp_onboarding).toBe('object'); // kept in the shape it arrived in
    expect(st.gp_onboarding.accountReviewFlag).toBe(true);
    expect(st.gp_onboarding.idVerification.status).toBe('rejected');
    expect(st.gp_onboarding.idVerification.rejectReason).toBe('The photo is too blurry to read your name.');
    expect(st.gp_onboarding.idVerification.rejectedBy).toBe('ceo@gplink-test.local');
    expect((db.task_timeline || []).some((e) => e.title === 'Account review — new ID requested')).toBe(true);

    // Declined is waiting on the DOCTOR — it leaves the CEO queue.
    const rq = requireCjs('../lib/ceo-review-queue.js');
    expect(rq.accountReviewWaitingOnDoctor(st.gp_onboarding)).toBe(true);
    expect(rq.accountReviewReason(st.gp_onboarding)).toContain('New ID requested from the doctor');

    // The CEO can still accept what is on file afterwards.
    const ok = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'), body: { userId: 'u-held-4', action: 'approve' }
    });
    expect(ok.status).toBe(200);
    expect(db.user_state.find((r) => r.user_id === 'u-held-4').state.account_status).toBe('active');
  });

  it('cannot decline an account that is not under review', async () => {
    const res = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'), body: { userId: 'u-held-4', action: 'decline', reason: 'x' }
    });
    expect(res.status).toBe(409);
  });

  it('a replacement ID filed by staff on a held account puts the check back in front of the CEO', () => {
    const fs = requireCjs('node:fs');
    const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    const idx = src.indexOf("ccvSlot === 'idDoc'");
    expect(idx).toBeGreaterThan(0);
    const branch = src.slice(idx, idx + 2500);
    expect(branch).toContain("idSt.account_status === 'under_review'");
    expect(branch).toContain("idOb.idVerification.status = 'manual_review'");
    expect(branch).toContain('staffUploadedAt');
  });
});

// Owner 2026-10-13: "will she be notified via email and whatsapp template
// with cta that takes her straight to the job board?"
describe('releasing an account notifies by email AND WhatsApp, both pointing at the job board', () => {
  it('every release path sends both legs, and the CTAs go to the careers page', () => {
    const fs = requireCjs('node:fs');
    const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    // Three places lift the hold: the account-review Approve, the admin
    // set-status tool, and approving the last flagged qualification.
    expect(src.split('sendAccountReleasedNotifications(').length - 1).toBeGreaterThanOrEqual(4); // 3 callers + the definition
    expect(src).not.toMatch(/sendAccountActivatedEmail\((activatedUserId|rfUserId|arUserId)\)/);
    expect(src).toContain("var ACCOUNT_RELEASED_WA_TEMPLATE = 'gp_link_account_released'");
    expect(src).toContain("sendDoubleTickTemplateTo(wa.phone, ACCOUNT_RELEASED_WA_TEMPLATE, [wa.firstName || 'Doctor'])");
    expect(src).toContain("'/pages/signin?next=' + encodeURIComponent('/pages/career')");
    expect(src).toContain("'Browse the job board'");
  });

  it('the Approve response reports which channels went out', async () => {
    db.user_profiles.push({ user_id: 'u-held-5', email: 'held3-gp@example.com', first_name: 'Hope', last_name: 'Held', registration_country: 'uk', phone: '+44 7000 000000' });
    db.user_state.push({ user_id: 'u-held-5', state: { account_status: 'under_review', gp_onboarding: { accountReviewFlag: true, idVerification: { status: 'failed', issues: ['x'] } } } });
    const res = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'), body: { userId: 'u-held-5', action: 'approve' }
    });
    expect(res.status).toBe(200);
    expect(res.body.account_status).toBe('active');
    // No email / DoubleTick keys in the test boot: both legs report, neither throws.
    expect(res.body.notified).toBeTruthy();
    expect(typeof res.body.notified.email.ok).toBe('boolean');
    expect(typeof res.body.notified.whatsapp.ok).toBe('boolean');
  });
});

// Owner 2026-11-27 (Dr Martins uploaded a selfie for his ID check): release the
// account now, but keep the ID as a to-do for the doctor and email them for a
// passport or driver's licence.
describe('POST /api/ats/candidate/account-review action=release_id_later', () => {
  // Seeded here, not in the shared fixture: earlier tests release every
  // held account they find.
  beforeAll(() => {
    db.user_profiles.push({ user_id: 'u-selfie-6', email: 'selfie-gp@example.com', first_name: 'Selma', last_name: 'Selfie', registration_country: 'uk', account_status: 'under_review' });
    db.user_state.push({ user_id: 'u-selfie-6', state: { account_status: 'under_review', gp_onboarding: JSON.stringify({ country: 'GB', accountReviewFlag: true, idVerification: { status: 'support_requested', issues: ['Please upload an image or use the camera.'] } }) } });
  });

  it('releases the account, keeps the ID owed, and opens ONE to-do waiting on the doctor', async () => {
    const res = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { userId: 'u-selfie-6', action: 'release_id_later', reason: 'the photo was a selfie, not an ID document' }
    });
    expect(res.status).toBe(200);
    expect(res.body.account_status).toBe('active');
    expect(res.body.id_status).toBe('requested');
    expect(res.body.task_id).toBeTruthy();
    expect(typeof res.body.notified.email.ok).toBe('boolean');

    const st = db.user_state.find((r) => r.user_id === 'u-selfie-6').state;
    expect(st.account_status).toBe('active');
    expect(typeof st.gp_onboarding).toBe('string'); // kept in the shape it arrived in
    const ob = JSON.parse(st.gp_onboarding);
    expect(ob.accountReviewFlag).toBe(false);
    expect(ob.idVerification.status).toBe('requested'); // NOT approved
    expect(ob.idVerification.previousStatus).toBe('support_requested');
    expect(ob.idVerification.requestedBy).toBe('ceo@gplink-test.local');
    expect(db.user_profiles.find((p) => p.user_id === 'u-selfie-6').account_status).toBe('active');

    const tasks = db.registration_tasks.filter((t) => t.metadata && t.metadata.kind === 'id_request');
    expect(tasks).toHaveLength(1);
    expect(tasks[0].status).toBe('waiting_on_gp');
    expect(tasks[0].related_document_key).toBe('identity');
    expect((db.task_timeline || []).some((e) => e.title === 'Account released, ID to follow')).toBe(true);

    // No longer under review, so the other actions refuse it.
    const again = await httpReq('POST', '/api/ats/candidate/account-review', {
      cookie: adminCookie('ceo@gplink-test.local'), body: { userId: 'u-selfie-6', action: 'release_id_later' }
    });
    expect(again.status).toBe(409);
  });

  it('the doctor sees it as a high-priority to-do that opens the ID-only upload screen', async () => {
    const res = await httpReq('GET', '/api/gp/outstanding', { cookie: userCookie('selfie-gp@example.com', 'u-selfie-6') });
    expect(res.status).toBe(200);
    const item = (res.body.items || []).find((i) => i.kind === 'id_request');
    expect(item).toBeTruthy();
    expect(item.deepLink).toBe('/pages/onboarding.html?id=1');
    expect(item.priority).toBe('high');
    expect(item.title).toMatch(/passport or driver's licence/);
  });

  it('staff filing an ID with Replace closes the to-do and records the approval', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
    const res = await httpReq('POST', '/api/ats/candidate/document', {
      cookie: adminCookie('ceo@gplink-test.local'),
      body: { user_id: 'u-selfie-6', slot: 'idDoc', fileName: 'passport.png', mimeType: 'image/png', fileBase64: png.toString('base64') }
    });
    expect(res.status).toBe(200);
    const task = db.registration_tasks.find((t) => t.metadata && t.metadata.kind === 'id_request');
    expect(task.status).toBe('completed');
    const ob = JSON.parse(db.user_state.find((r) => r.user_id === 'u-selfie-6').state.gp_onboarding);
    expect(ob.idVerification.status).toBe('approved');
    expect(ob.idVerification.approvedBy).toBe('ceo@gplink-test.local');
    const after = await httpReq('GET', '/api/gp/outstanding', { cookie: userCookie('selfie-gp@example.com', 'u-selfie-6') });
    expect((after.body.items || []).some((i) => i.kind === 'id_request')).toBe(false);
  });

  it('a passing doctor ID scan closes the to-do; the CEO button and the ID-only wizard mode are wired', () => {
    const fs = requireCjs('node:fs');
    const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    expect(src).toContain("if (verification.verified) await closeIdRequestTasks(idUserId, 'doctor_verified'");
    const cands = fs.readFileSync(new URL('../js/ceo-ats-candidates.js', import.meta.url), 'utf8');
    expect(cands).toContain('ats-account-release-id-later');
    expect(cands).toContain("action: 'release_id_later'");
    const onb = fs.readFileSync(new URL('../js/onboarding.js', import.meta.url), 'utf8');
    expect(onb).toContain('get("id") === "1"');
    expect(onb).toContain('if (ID_ONLY_MODE) {\n      var idOnlyStatus');
  });
});

// "I'll add my ID later" (Dec 2026): four doctors with a verified GMC number
// stopped at the ID step without ever trying an upload. A doctor may now finish
// onboarding with the ID still owed; completion opens the SAME dashboard to-do
// staff use for "Release · ID to follow". Kept last in this file on purpose:
// the describes above look id_request tasks up without a user filter.
describe('POST /api/onboarding/complete with the ID still owed ("I\'ll add my ID later")', () => {
  const caseIdOf = (userId) => (db.registration_cases.find((c) => c.user_id === userId) || {}).id;
  const idTasksOf = (userId) => db.registration_tasks.filter((t) => t.metadata && t.metadata.kind === 'id_request' && t.case_id === caseIdOf(userId));

  it('finishes onboarding, keeps the account active, and opens ONE to-do waiting on the doctor', async () => {
    db.user_profiles.push({ user_id: 'u-later-7', email: 'later-gp@example.com', first_name: 'Lena', last_name: 'Later', registration_country: 'uk', account_status: 'active' });
    const body = {
      country: 'GB', registerNumber: '7654399', targetDate: '', targetDateUnsure: true, preferredCity: 'Open to anywhere', whoMoving: 'just_me',
      idVerification: { status: 'requested', deferred: true, requestedBy: 'doctor', requestedAt: '2026-12-09T10:00:00.000Z' }
    };
    const res = await httpReq('POST', '/api/onboarding/complete', { cookie: userCookie('later-gp@example.com', 'u-later-7'), body });
    expect(res.status).toBe(200);
    expect(res.body.ok).not.toBe(false);

    const prof = db.user_profiles.find((p) => p.user_id === 'u-later-7');
    expect(prof.onboarding_completed_at).toBeTruthy();
    expect(prof.account_status).toBe('active'); // never held for a deferred ID
    const st = db.user_state.find((r) => r.user_id === 'u-later-7').state;
    expect(st.gp_onboarding_complete).toBe(true);
    expect(st.account_status).not.toBe('under_review');

    const tasks = idTasksOf('u-later-7');
    expect(tasks).toHaveLength(1);
    expect(tasks[0].status).toBe('waiting_on_gp');
    expect(tasks[0].related_document_key).toBe('identity');
    expect(tasks[0].description).toMatch(/chose to add their ID later/);

    // Completing again (the wizard allows re-entry) must not stack a second to-do.
    const again = await httpReq('POST', '/api/onboarding/complete', { cookie: userCookie('later-gp@example.com', 'u-later-7'), body });
    expect(again.status).toBe(200);
    expect(idTasksOf('u-later-7')).toHaveLength(1);
  });

  it('the doctor sees it on the dashboard, linking to the ID-only upload screen', async () => {
    const res = await httpReq('GET', '/api/gp/outstanding', { cookie: userCookie('later-gp@example.com', 'u-later-7') });
    expect(res.status).toBe(200);
    const item = (res.body.items || []).find((i) => i.kind === 'id_request');
    expect(item).toBeTruthy();
    expect(item.deepLink).toBe('/pages/onboarding.html?id=1');
  });

  it('"I\'m not sure yet" stores no arrival date, and clears one left from an earlier pass', async () => {
    db.user_profiles.push({ user_id: 'u-unsure-8', email: 'unsure-gp@example.com', first_name: 'Una', last_name: 'Unsure', registration_country: 'uk', account_status: 'active', target_arrival_date: '2027-01-15' });
    const res = await httpReq('POST', '/api/onboarding/complete', {
      cookie: userCookie('unsure-gp@example.com', 'u-unsure-8'),
      body: { country: 'GB', registerNumber: '7654388', targetDate: '', targetDateUnsure: true, preferredCity: 'Perth', whoMoving: 'just_me', idVerification: { status: 'verified' } }
    });
    expect(res.status).toBe(200);
    const prof = db.user_profiles.find((p) => p.user_id === 'u-unsure-8');
    expect(prof.target_arrival_date).toBe(''); // never null: the column is NOT NULL in prod
    expect(prof.preferred_city).toBe('Perth');
    // A verified ID opens no to-do.
    expect(idTasksOf('u-unsure-8')).toHaveLength(0);
  });

  it('the wizard offers it, skips the Review slide, and accepts a PDF passport', () => {
    const fs = requireCjs('node:fs');
    const onb = fs.readFileSync(new URL('../js/onboarding.js', import.meta.url), 'utf8');
    expect(onb).toContain('deferred: true, requestedBy: "doctor"');
    expect(onb).toContain('state.idVerification.deferred === true');
    expect(onb).toContain('if (step === REVIEW_STEP) step = (currentStep > REVIEW_STEP) ? REVIEW_STEP - 1 : REVIEW_STEP + 1;');
    expect(onb).toContain('state.targetDateUnsure ? "" : targetDateProblem(state.targetDate)');
    const html = fs.readFileSync(new URL('../pages/onboarding.html', import.meta.url), 'utf8');
    expect(html).toContain('id="idLaterBtn"');
    expect(html).toContain('id="targetDateUnsure"');
    expect(html).toContain('id="wizardProgress"');
    expect(html).toContain('accept="image/*,application/pdf,.pdf"');
    const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    // A PDF is recognised from its bytes and sent to the model as a document.
    expect(src).toContain("const idIsPdf = String(idRawBase64 || '').slice(0, 7) === 'JVBERi0';");
    expect(src).toContain("applyPhotoFramingPolicy(verification, { isImage: !idIsPdf, passKey: 'verified' });");
  });

  it('"not sure yet" answers survive the database and read properly to staff and on the account page', () => {
    const fs = requireCjs('node:fs');
    const src = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    // user_profiles.target_arrival_date is NOT NULL. Writing null made Postgres
    // reject the WHOLE completion update (the in-memory test db does not
    // enforce NOT NULL), so the doctor never reached the Candidates board.
    expect(src).not.toContain('profileUpdate.target_arrival_date = null');
    expect(src).toContain("(ob.targetDateUnsure === true ? 'Not sure yet' : 'Not set')");
    // An ID the doctor still owes is "Pending" for staff, not "Needs review".
    expect(src).toContain("idSt !== 'scanning' && idSt !== 'requested';");
    const html = fs.readFileSync(new URL('../pages/onboarding.html', import.meta.url), 'utf8');
    const account = fs.readFileSync(new URL('../pages/account.html', import.meta.url), 'utf8');
    // The account page blanks (and then wipes) any city it does not list.
    expect(html).toContain('<option value="Open to anywhere">');
    expect(account).toContain('<option value="Open to anywhere">');
    expect(account).toContain('"Sydney", "Open to anywhere"]');
  });
});
