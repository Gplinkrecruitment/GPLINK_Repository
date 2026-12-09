// Owner 2026-12-09 (Dr Deepika Ganesh): her PKG application was moved to
// "Not proceeding" (reason gp_withdrew), yet five weeks later the Contracts tab
// still listed both her contract rows, the Overview's "Do today" still asked
// the owner to review that contract, and the weekly sweep had opened twelve
// identical "Weekly check-in" tasks for her. A staff kanban move only rewrote
// ats_stage: nothing closed the work hanging off the application, and the
// doctor-side contract guards read only `status` (still 'offer'), so the
// contract was still signable.
//
// This file pins the fix end to end against the real server, booted on an
// in-memory PostgREST emulator (same harness shape as
// tests/career-contracts-flow.test.js):
//   - any move into not_proceeding voids open contracts, cancels interviews,
//     kills the practice link (unless the practice made the move), and, when
//     the doctor walked away from their last live application, closes their
//     stalled-GP check-in tasks;
//   - the doctor can no longer sign a contract on an ended application even
//     when `status` was never rewritten;
//   - the Contracts tab marks closed rows and never counts them in its "!";
//   - the stalled-GP chase skips a doctor who has stopped proceeding;
//   - the Overview's "Do today" drops void and ended-application contracts.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import ceoOverview from '../lib/ceo-overview.js';

const OLD = '2026-10-01T00:00:00.000Z';
const OLDER = '2026-09-01T00:00:00.000Z';
const NOW = new Date().toISOString();

describe('not proceeding closes the work hanging off an application (live-boot)', () => {
  const RUN_ID = crypto.randomBytes(4).toString('hex');
  const DB_FILE = path.join('/tmp', `gplink-np-${RUN_ID}.json`);
  const SUPER_HOST = 'ceo-np.local';
  const SUPER_EMAIL = 'super-np@gplink-test.local';
  const GP4 = { userId: 'u-np-4', email: 'gp4-np@gplink-test.local' };

  let server, port, sbServer, sbPort, realFetch, mod;

  const db = {
    user_profiles: [
      { user_id: 'u-np-1', email: 'gp1-np@gplink-test.local', first_name: 'Dee', last_name: 'One' },
      { user_id: 'u-np-2', email: 'gp2-np@gplink-test.local', first_name: 'Bea', last_name: 'Two' },
      { user_id: 'u-np-3', email: 'gp3-np@gplink-test.local', first_name: 'Cal', last_name: 'Three' },
      { user_id: GP4.userId, email: GP4.email, first_name: 'Dan', last_name: 'Four' },
      { user_id: 'u-np-9', email: 'gp9-np@gplink-test.local', first_name: 'Eve', last_name: 'Nine' }
    ],
    career_roles: [{ id: 'role-np-1', title: 'General Practitioner', practice_name: 'PKG Test Centre', provider: 'internal_ats', job_status: 'open', is_active: true }],
    gp_applications: [
      // GP1 (the Deepika shape): one older application she already withdrew
      // from, one at offer with a live contract pair.
      { id: 'app-a0', user_id: 'u-np-1', career_role_id: 'role-np-1', status: 'review', ats_stage: 'not_proceeding', ats_stage_updated_at: OLDER, updated_at: OLDER },
      { id: 'app-a1', user_id: 'u-np-1', career_role_id: 'role-np-1', status: 'offer', ats_stage: 'offer', practice_action_token: 'tok-a1', practice_submission_status: 'client_approved', ats_stage_updated_at: OLD, updated_at: OLD },
      // GP2: the practice passed (staff-recorded) — still looking.
      { id: 'app-b1', user_id: 'u-np-2', career_role_id: 'role-np-1', status: 'interview_completed', ats_stage: 'interview', practice_action_token: 'tok-b1', ats_stage_updated_at: OLD, updated_at: OLD },
      { id: 'app-b9', user_id: 'u-np-2', career_role_id: 'role-np-1', status: 'placement_secured', ats_stage: 'hired', updated_at: OLD },
      // GP3: the practice declines post-interview itself.
      { id: 'app-c1', user_id: 'u-np-3', career_role_id: 'role-np-1', status: 'interview_completed', ats_stage: 'interview', practice_action_token: 'tok-c1', updated_at: OLD },
      // GP4: moved to not_proceeding BEFORE this fix — status never rewritten,
      // contract still sent_to_gp (exactly Deepika's prod rows).
      { id: 'app-d1', user_id: GP4.userId, career_role_id: 'role-np-1', status: 'offer', ats_stage: 'not_proceeding', updated_at: OLD },
      { id: 'app-d2', user_id: GP4.userId, career_role_id: 'role-np-1', status: 'interview_completed', ats_stage: 'not_proceeding', updated_at: OLD },
      // GP9: a live application with a contract waiting on the CEO.
      { id: 'app-e1', user_id: 'u-np-9', career_role_id: 'role-np-1', status: 'interview_completed', ats_stage: 'interview', updated_at: OLD },
      // gpHasStoppedProceeding fixtures.
      { id: 'app-x1', user_id: 'u-np-5', status: 'withdrawn', withdrawn_at: OLDER, ats_stage: 'not_proceeding', ats_stage_updated_at: OLDER },
      { id: 'app-x2', user_id: 'u-np-5', status: 'interview_completed', ats_stage: 'not_proceeding', ats_stage_updated_at: OLD },
      { id: 'app-y1', user_id: 'u-np-6', status: 'withdrawn', withdrawn_at: OLD, ats_stage: 'not_proceeding', ats_stage_updated_at: OLD },
      { id: 'app-z1', user_id: 'u-np-8', status: 'applied', ats_stage: 'submitted', ats_stage_updated_at: OLDER },
      { id: 'app-z2', user_id: 'u-np-8', status: 'withdrawn', withdrawn_at: OLD, ats_stage: 'not_proceeding', ats_stage_updated_at: OLD }
    ],
    ats_stage_events: [
      { id: 'ev-a0', application_id: 'app-a0', from_stage: 'submitted', to_stage: 'not_proceeding', reason: 'gp_withdrew', created_at: OLDER },
      { id: 'ev-x2', application_id: 'app-x2', from_stage: 'interview', to_stage: 'not_proceeding', reason: 'practice_passed', created_at: OLD }
    ],
    career_contracts: [
      { id: 'k1', application_id: 'app-a1', user_id: 'u-np-1', career_role_id: 'role-np-1', version: 1, status: 'awaiting_upload', created_at: OLD },
      { id: 'k2', application_id: 'app-a1', user_id: 'u-np-1', career_role_id: 'role-np-1', version: 1, status: 'sent_to_gp', sent_to_gp_at: OLD, created_at: OLD },
      { id: 'k3', application_id: 'app-b9', user_id: 'u-np-2', career_role_id: 'role-np-1', version: 1, status: 'signed', created_at: OLDER },
      { id: 'k4', application_id: 'app-b1', user_id: 'u-np-2', career_role_id: 'role-np-1', version: 1, status: 'uploaded', created_at: OLD },
      { id: 'k5', application_id: 'app-c1', user_id: 'u-np-3', career_role_id: 'role-np-1', version: 1, status: 'awaiting_upload', created_at: OLD },
      { id: 'k6', application_id: 'app-d1', user_id: GP4.userId, career_role_id: 'role-np-1', version: 1, status: 'sent_to_gp', sent_to_gp_at: OLD, created_at: OLD },
      { id: 'k8', application_id: 'app-d2', user_id: GP4.userId, career_role_id: 'role-np-1', version: 1, status: 'uploaded', created_at: OLD },
      { id: 'k7', application_id: 'app-e1', user_id: 'u-np-9', career_role_id: 'role-np-1', version: 1, status: 'uploaded', created_at: OLDER }
    ],
    career_interviews: [
      { id: 'iv-a1', application_id: 'app-a1', status: 'scheduled', zoom_meeting_id: '' },
      { id: 'iv-a1-old', application_id: 'app-a1', status: 'completed', zoom_meeting_id: '' }
    ],
    scheduled_calls: [
      { id: 'sc-a1', application_id: 'app-a1', meeting_kind: 'interview', status: 'booked', zoom_meeting_id: '' },
      { id: 'sc-consult', application_id: null, meeting_kind: 'consultation', status: 'booked', zoom_meeting_id: '' }
    ],
    registration_cases: [
      { id: 'case-np-1', user_id: 'u-np-1', stage: 'myintealth', status: 'active' },
      { id: 'case-np-2', user_id: 'u-np-2', stage: 'myintealth', status: 'active' }
    ],
    registration_tasks: [
      { id: 't1', case_id: 'case-np-1', task_type: 'chase', source_trigger: 'weekly_checkin', status: 'open', title: 'Weekly check-in — GP stalled ≥14 days on myintealth' },
      { id: 't2', case_id: 'case-np-1', task_type: 'chase', source_trigger: 'weekly_checkin', status: 'open', title: 'Weekly check-in — GP stalled ≥14 days on myintealth' },
      { id: 't3', case_id: 'case-np-1', task_type: 'chase', source_trigger: 'stall_chase', status: 'in_progress', title: 'GP stalled ≥14 days on career' },
      { id: 't4', case_id: 'case-np-1', task_type: 'chase', source_trigger: 'weekly_checkin', status: 'completed', title: 'Weekly check-in — old' },
      { id: 't5', case_id: 'case-np-1', task_type: 'doc_review', source_trigger: 'upload', status: 'open', title: 'Review CV' },
      { id: 't6', case_id: 'case-np-1', task_type: 'chase', source_trigger: 'manual', status: 'open', title: 'Ring the doctor about her start date' },
      { id: 't7', case_id: 'case-np-2', task_type: 'chase', source_trigger: 'weekly_checkin', status: 'open', title: 'Weekly check-in — GP stalled ≥14 days on myintealth' }
    ],
    user_state: []
  };

  function tableOf(name) { if (!db[name]) db[name] = []; return db[name]; }
  function listOf(raw) {
    return String(raw).replace(/^\(|\)$/g, '').split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
  }
  // eq / neq / in / not.in / is.null / gte / lte — the operators the paths
  // under test use. Unknown operators (and or=) are ignored, as elsewhere.
  function buildMatcher(params) {
    const filters = [];
    for (const [k, v] of params.entries()) {
      if (['select', 'limit', 'order', 'on_conflict', 'or'].includes(k)) continue;
      let mm;
      if ((mm = /^(eq|neq|gte|lte)\.(.*)$/s.exec(v))) filters.push({ col: k, op: mm[1], val: mm[2] });
      else if ((mm = /^not\.in\.(.*)$/s.exec(v))) filters.push({ col: k, op: 'nin', val: listOf(mm[1]) });
      else if ((mm = /^in\.(.*)$/s.exec(v))) filters.push({ col: k, op: 'in', val: listOf(mm[1]) });
      else if (v === 'is.null') filters.push({ col: k, op: 'isnull' });
    }
    return (row) => filters.every((f) => {
      const cell = row ? row[f.col] : undefined;
      if (f.op === 'eq') return String(cell) === String(f.val);
      if (f.op === 'neq') return String(cell) !== String(f.val);
      if (f.op === 'gte') return String(cell || '') >= String(f.val);
      if (f.op === 'lte') return String(cell || '') <= String(f.val);
      if (f.op === 'in') return f.val.includes(String(cell));
      if (f.op === 'nin') return !f.val.includes(String(cell));
      if (f.op === 'isnull') return cell == null;
      return true;
    });
  }

  function startEmulator() {
    return new Promise((resolve) => {
      sbServer = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://sb.local');
        const send = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
        const readRaw = () => new Promise((r) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => r(Buffer.concat(c))); });
        if (u.pathname.startsWith('/storage/v1/')) {
          if (/\/object\/upload\/sign\//.test(u.pathname)) { send(200, { url: '/object/upload/sign/x?token=test-token' }); return; }
          if (/\/object\/sign\//.test(u.pathname)) { send(200, { signedURL: '/object/sign/x?token=t' }); return; }
          send(404, { message: 'storage not found' }); return;
        }
        const m = u.pathname.match(/^\/rest\/v1\/([^/]+)$/);
        if (!m) { send(404, { message: 'not found' }); return; }
        const rows = tableOf(decodeURIComponent(m[1]));
        const matches = buildMatcher(u.searchParams);
        if (req.method === 'GET') {
          let out = rows.filter(matches);
          const limit = parseInt(u.searchParams.get('limit') || '', 10);
          if (Number.isFinite(limit)) out = out.slice(0, limit);
          send(200, out); return;
        }
        if (req.method === 'POST') {
          const body = JSON.parse((await readRaw()).toString('utf8') || 'null');
          const incoming = Array.isArray(body) ? body : (body ? [body] : []);
          const saved = incoming.map((r) => { const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...r }; rows.push(row); return row; });
          send(201, saved); return;
        }
        if (req.method === 'PATCH') {
          const patch = JSON.parse((await readRaw()).toString('utf8') || 'null');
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

  function b64url(s) { return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
  function adminCookie() {
    const payload = b64url(JSON.stringify({ userProfile: { email: SUPER_EMAIL, adminRole: 'super_admin' }, expiresAt: Date.now() + 3600000 }));
    const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
    return 'gp_admin_session=' + encodeURIComponent(payload + '.' + sig);
  }
  function gpCookie(user) {
    const payload = b64url(JSON.stringify({ userProfile: { email: user.email, supabaseUserId: user.userId }, expiresAt: Date.now() + 3600000 }));
    const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
    return 'gp_session=' + encodeURIComponent(payload + '.' + sig);
  }
  function httpJson(method, p, body, extraHeaders) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const headers = Object.assign({}, extraHeaders || {});
      if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
        const c = []; res.on('data', (x) => c.push(x));
        res.on('end', () => { const raw = Buffer.concat(c).toString('utf8'); let parsed = null; try { parsed = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, body: parsed }); });
      });
      r.on('error', reject); r.end(data);
    });
  }
  const ceo = (method, p, body) => httpJson(method, p, body, { Host: SUPER_HOST, Cookie: adminCookie() });
  const gp = (method, p, body, user) => httpJson(method, p, body, { Cookie: gpCookie(user || GP4) });
  const row = (table, id) => db[table].find((r) => r.id === id);

  beforeAll(async () => {
    await startEmulator();
    process.env.AGENT_SKIP_DOTENV = 'true';
    process.env.NODE_ENV = 'test';
    process.env.AUTH_DISABLED = 'false';
    process.env.AUTH_SECRET = 'np-closeout-secret-' + RUN_ID;
    process.env.REQUIRE_SUPABASE_DB = 'false';
    process.env.SUPABASE_URL = `http://127.0.0.1:${sbPort}`;
    process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon-key';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    process.env.SUPABASE_DOCUMENT_BUCKET = 'gp-link-documents';
    process.env.ENFORCE_SAME_ORIGIN = 'false';
    process.env.DB_FILE_PATH = DB_FILE;
    process.env.OPENAI_API_KEY = '';
    process.env.ANTHROPIC_API_KEY = '';
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = '';
    process.env.RESEND_API_KEY = 'test-resend-key';
    process.env.SUPER_ADMIN_ALLOWED_HOSTS = SUPER_HOST;
    process.env.SUPER_ADMIN_EMAILS = SUPER_EMAIL;
    process.env.ADMIN_EMAILS = '';
    process.env.APP_BASE_URL = 'https://app.mygplink.com.au';

    realFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
      const u = String(url && url.url ? url.url : url);
      if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
      return Promise.resolve(new Response('{}', { status: 200 }));
    };
    vi.resetModules();
    mod = await import('../server.js');
    server = mod.createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', () => { port = server.address().port; r(); }));
  });

  afterAll(async () => {
    if (realFetch) globalThis.fetch = realFetch;
    if (server) await new Promise((r) => server.close(r));
    if (sbServer) await new Promise((r) => sbServer.close(r));
    try { fs.unlinkSync(DB_FILE); } catch {}
  });

  it('a doctor whose status was never rewritten cannot sign a contract on a not-proceeding application', async () => {
    // app-d1: ats_stage not_proceeding, status still 'offer', contract k6 still
    // sent_to_gp (the pre-fix prod shape). Before the fix this minted a sign URL.
    const up = await gp('POST', '/api/career/contract/sign-upload', { applicationId: 'app-d1' });
    expect(up.status).toBe(409);
    expect(up.body.code).toBe('application_terminal');
    const view = await gp('GET', '/api/career/contract?applicationId=app-d1');
    expect(view.status).toBe(200);
    expect(view.body.contract).toBeNull();
  });

  it('the staff "Not proceeding" move closes contracts, interviews, the practice link and the stalled-GP check-ins', async () => {
    const r = await ceo('PATCH', '/api/ats/application?id=app-a1', { stage: 'not_proceeding', reason: 'gp_withdrew' });
    expect(r.status).toBe(200);
    expect(r.body.closed_out).toEqual({ contracts_voided: 2, interviews_cancelled: 2, chases_closed: 3 });

    expect(row('career_contracts', 'k1').status).toBe('void');
    expect(row('career_contracts', 'k2').status).toBe('void');
    expect(row('career_contracts', 'k3').status).toBe('signed'); // another app's signed contract: untouched

    expect(row('career_interviews', 'iv-a1').status).toBe('cancelled');
    expect(row('career_interviews', 'iv-a1-old').status).toBe('completed');
    expect(row('scheduled_calls', 'sc-a1').status).toBe('cancelled');
    expect(row('scheduled_calls', 'sc-consult').status).toBe('booked');

    expect(row('gp_applications', 'app-a1').practice_action_token).toBeNull();

    // Every open stalled-GP chase on her case closes; nothing else does.
    expect(row('registration_tasks', 't1').status).toBe('cancelled');
    expect(row('registration_tasks', 't2').status).toBe('cancelled');
    expect(row('registration_tasks', 't3').status).toBe('cancelled');
    expect(row('registration_tasks', 't1').completed_by).toBe('system:not_proceeding');
    expect(row('registration_tasks', 't4').status).toBe('completed');
    expect(row('registration_tasks', 't5').status).toBe('open');
    expect(row('registration_tasks', 't6').status).toBe('open');
    const note = (db.task_timeline || []).find((e) => e.case_id === 'case-np-1');
    expect(note && note.title).toMatch(/Doctor not proceeding: 3 check-in tasks closed/);
  });

  it('a resave of an already-closed card does nothing more', async () => {
    const r = await ceo('PATCH', '/api/ats/application?id=app-a1', { stage: 'not_proceeding', reason: 'gp_withdrew' });
    expect(r.status).toBe(200);
    expect(r.body.closed_out).toBeUndefined();
  });

  it('when the practice passed, contracts close but the doctor keeps their check-ins', async () => {
    const r = await ceo('PATCH', '/api/ats/application?id=app-b1', { stage: 'not_proceeding', reason: 'practice_passed' });
    expect(r.status).toBe(200);
    expect(r.body.closed_out).toEqual({ contracts_voided: 1, interviews_cancelled: 0, chases_closed: 0 });
    expect(row('career_contracts', 'k4').status).toBe('void');
    expect(row('gp_applications', 'app-b1').practice_action_token).toBeNull();
    expect(row('registration_tasks', 't7').status).toBe('open');
  });

  it("the practice's own decline voids the contract but keeps the practice's link alive", async () => {
    const up = await mod.__testUtils.atsUpdateApplicationStageRow('app-c1', 'not_proceeding', undefined, 'practice_offer_decline', 'practice_declined_post_interview');
    expect(up.closedOut.contracts_voided).toBe(1);
    expect(row('career_contracts', 'k5').status).toBe('void');
    expect(row('gp_applications', 'app-c1').practice_action_token).toBe('tok-c1');
  });

  it('the Contracts tab marks closed rows, lists them last and never counts them in its "!"', async () => {
    const r = await ceo('GET', '/api/ceo/contracts');
    expect(r.status).toBe(200);
    const byId = Object.fromEntries(r.body.contracts.map((c) => [c.id, c]));
    expect(byId.k7).toMatchObject({ closed: false, closedReason: '' });
    expect(byId.k3).toMatchObject({ closed: false, closedReason: '' }); // signed stays visible
    expect(byId.k6).toMatchObject({ closed: true, closedReason: 'not_proceeding' });
    expect(byId.k8).toMatchObject({ closed: true, closedReason: 'not_proceeding' });
    // Voided by the close-out, and its application ended: the reason wins over "void".
    expect(byId.k1).toMatchObject({ closed: true, closedReason: 'not_proceeding' });
    // Only k7 (uploaded, live application) needs the CEO; k8 is uploaded too
    // but its application has ended.
    expect(r.body.needsReview).toBe(1);
    const firstClosed = r.body.contracts.findIndex((c) => c.closed);
    expect(r.body.contracts.slice(firstClosed).every((c) => c.closed)).toBe(true);
  });

  it('decides "stopped proceeding" from the most recent ended application', async () => {
    const t = mod.__testUtils;
    expect(await t.gpHasStoppedProceeding('u-np-1')).toBe(true);  // withdrew from the last live one
    expect(await t.gpHasStoppedProceeding('u-np-2')).toBe(false); // a placed application
    expect(await t.gpHasStoppedProceeding('u-np-5')).toBe(false); // latest ended by the practice
    expect(await t.gpHasStoppedProceeding('u-np-6')).toBe(true);  // self-withdrew (withdrawn_at)
    expect(await t.gpHasStoppedProceeding('u-np-7')).toBe(false); // never applied
    expect(await t.gpHasStoppedProceeding('u-np-8')).toBe(false); // still has a live application
  });

  it('the stalled-GP chase skips a doctor who has stopped proceeding: no task, no email', async () => {
    const before = db.registration_tasks.length;
    const run = await mod.__testUtils.chaseStalledCase({ id: 'case-np-1', user_id: 'u-np-1', stage: 'myintealth' }, { days: 14, sourceTrigger: 'weekly_checkin', titlePrefix: 'Weekly check-in — ', actor: 'system' });
    expect(run).toEqual({ skipped: 'not_proceeding' });
    expect(db.registration_tasks.length).toBe(before);
  });

  it('careerApplicationHasEnded reads every signal on its own', () => {
    const ended = mod.__testUtils.careerApplicationHasEnded;
    expect(ended({ status: 'offer', ats_stage: 'not_proceeding' })).toBe(true);
    expect(ended({ status: 'interview', ats_stage: 'interview', withdrawn_at: OLD })).toBe(true);
    expect(ended({ status: 'withdrawn', ats_stage: 'offer' })).toBe(true);
    expect(ended({ status: 'offer', ats_stage: 'offer' })).toBe(false);
    expect(ended({ status: 'placement_secured', ats_stage: 'hired' })).toBe(false);
    expect(ended(null)).toBe(false);
  });
});

describe('Overview "Do today" drops contracts that are closed', () => {
  const flagged = { overall: 'major_discrepancies', summary: 'Term differs from the interview.' };
  const base = {
    user_profiles: [{ user_id: 'u1', first_name: 'Dee', last_name: 'One' }, { user_id: 'u2', first_name: 'Bea', last_name: 'Two' }, { user_id: 'u3', first_name: 'Cal', last_name: 'Three' }],
    nowMs: Date.parse('2026-12-09T09:00:00.000Z'), window: '7d', tz: 'Australia/Sydney'
  };
  it('keeps a live flagged contract, drops void and ended-application ones', () => {
    const o = ceoOverview.buildOverview(Object.assign({}, base, {
      career_contracts: [
        { id: 'live', user_id: 'u1', status: 'sent_to_gp', ai_review: flagged, created_at: OLD },
        { id: 'voided', user_id: 'u2', status: 'void', ai_review: flagged, created_at: OLD },
        { id: 'ended', user_id: 'u3', status: 'sent_to_gp', ai_review: flagged, application_ended: true, created_at: OLD }
      ]
    }));
    expect(o.needs.contracts.map((k) => k.id)).toEqual(['live']);
  });
});
