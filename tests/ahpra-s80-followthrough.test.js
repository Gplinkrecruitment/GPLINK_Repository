// Dr Hatice Akkas, 30 Nov – 8 Dec 2026, replayed end to end against the real server and an
// in-memory database. AHPRA's notice asked for employer letters, a Certificate of Good Standing
// from Turkey, an amended SPPA-00 and the supervisor's conflict-of-interest statement.
//   - She tapped "Mark as requested" on the Turkey certificate, and the team immediately got a
//     "Reply to AHPRA to confirm receipt" card although three things were still outstanding.
//   - She emailed her employer letters straight to the officer, who wrote back "I acknowledge the
//     receipt of the employment letters…". The employment-letters item stayed open.
//   - That reply quoted the original notice, so reading it again made a second tray repeating
//     the certificate and the SPPA-00.
// These tests drive the endpoints and pipeline functions that now handle each of those.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import path from 'path';

const RUN_ID = crypto.randomBytes(4).toString('hex');
const DB_FILE = path.join('/tmp', `gplink-s80-follow-${RUN_ID}.json`);
let server, port, sbServer, sbPort, utils;

const SUPER_HOST = 'ceo-s80.local';
const SUPER_EMAIL = 'super@gplink-test.local';
const GP = { userId: 'u-gp-s80-1', email: 'gp-s80@gplink-test.local' };
const CASE_ID = 'case-s80-1';
const BUNDLE = 's80_notice1';
const REF = '15256208';
const NOTICE_SUBJECT = 'Notice to provide further information under section 80(1)(b) - ' + REF;
const OFFICER = { name: 'Meenal Kutte', email: 'meenal.kutte@ahpra.gov.au' };

const baseMeta = (extra) => Object.assign({
  s80: true, bundle_id: BUNDLE, reference: REF, review_status: 'active', thread_subject: NOTICE_SUBJECT,
  officer: OFFICER, original_email: { subject: NOTICE_SUBJECT, sender: OFFICER.email, body: 'notice' }
}, extra);

const db = {
  user_profiles: [{ user_id: GP.userId, email: GP.email, first_name: 'Hatice', last_name: 'Test' }],
  user_state: [{ user_id: GP.userId, state: { gp_onboarding_complete: true }, updated_at: new Date().toISOString() }],
  registration_cases: [{ id: CASE_ID, user_id: GP.userId, status: 'active', stage: 'ahpra' }],
  registration_tasks: [
    { id: 'emp', case_id: CASE_ID, task_type: 'ahpra_action_item', status: 'waiting', title: 'Employment reference letters covering last two years (English language standard)',
      ahpra_deadline: '2027-01-08', gmail_thread_id: 'thr-notice',
      metadata: baseMeta({ owner: 'gp', mode: 'upload', kind: 'english', deliverable: 'Employer reference letters (last 2 years)',
        detail: 'Provide a reference letter from your employer(s) confirming your employment for the last two years.',
        upload: { status: 'under_review', file_name: 'Employment Letter - Certified.jpg' } }) },
    { id: 'cogs', case_id: CASE_ID, task_type: 'ahpra_action_item', status: 'waiting_on_gp', title: 'Certificate of Good Standing from Turkey',
      ahpra_deadline: '2027-01-08', gmail_thread_id: 'thr-notice',
      metadata: baseMeta({ owner: 'gp', mode: 'request_institution', kind: 'good_standing', institution: 'Regulatory authority in Turkey',
        deliverable: 'Certificate of Good Standing from Turkey', detail: 'Arrange for the regulator in Turkey to email the COGS directly to COGS@ahpra.gov.au', gp_marked_complete_at: null }) },
    { id: 'sppa', case_id: CASE_ID, task_type: 'ahpra_action_item', status: 'open', title: 'Amended SPPA-00 with checkboxes ticked',
      ahpra_deadline: '2027-01-08', gmail_thread_id: 'thr-notice',
      metadata: baseMeta({ owner: 'team', mode: 'team', kind: 'supervised_practice_plan', deliverable: 'Amended SPPA-00 form',
        detail: 'The submitted SPPA-00 does not show any tick boxes crossed/checked. Kindly submit the amended SPPA-00.' }) },
    { id: 'conflict', case_id: CASE_ID, task_type: 'ahpra_conflict_letter', status: 'waiting_on_practice', title: 'Conflict-of-interest letter from Dr Supervisor',
      description: 'Ask the supervisor to email the officer how the conflict of interest will be managed.',
      metadata: { practice_email: 'supervisor@practice.test', ahpra_officer_email: OFFICER.email } }
  ],
  task_messages: [],
  task_timeline: []
};

function tableOf(name) { if (!db[name]) db[name] = []; return db[name]; }
function buildMatcher(params) {
  const filters = [];
  for (const [k, v] of params.entries()) {
    if (['select', 'limit', 'order', 'on_conflict'].includes(k)) continue;
    const mm = /^(eq|neq)\.(.*)$/s.exec(v);
    if (mm) filters.push({ col: k, op: mm[1], val: mm[2] });
  }
  return (row) => filters.every((f) => {
    const eq = String(row ? row[f.col] : undefined) === String(f.val);
    return f.op === 'eq' ? eq : !eq;
  });
}
function startEmulator() {
  return new Promise((resolve) => {
    sbServer = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://sb.local');
      const sendJson = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
      const readBody = () => new Promise((r) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => r(Buffer.concat(c))); });
      const m = u.pathname.match(/^\/rest\/v1\/([^/]+)$/);
      if (!m) { sendJson(404, { message: 'not found' }); return; }
      const rows = tableOf(decodeURIComponent(m[1]));
      const matches = buildMatcher(u.searchParams);
      if (req.method === 'GET') {
        let out = rows.filter(matches);
        const limit = parseInt(u.searchParams.get('limit') || '', 10);
        if (Number.isFinite(limit)) out = out.slice(0, limit);
        sendJson(200, JSON.parse(JSON.stringify(out))); return;
      }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody()).toString('utf8') || 'null');
        const incoming = Array.isArray(body) ? body : (body ? [body] : []);
        const saved = incoming.map((r) => { const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...r }; rows.push(row); return row; });
        sendJson(201, saved); return;
      }
      if (req.method === 'PATCH') {
        const patch = JSON.parse((await readBody()).toString('utf8') || 'null');
        const matched = rows.filter(matches);
        matched.forEach((row) => Object.assign(row, JSON.parse(JSON.stringify(patch || {}))));
        sendJson(200, matched); return;
      }
      if (req.method === 'DELETE') { sendJson(200, []); return; }
      sendJson(405, { message: 'method not allowed' });
    });
    sbServer.listen(0, '127.0.0.1', () => { sbPort = sbServer.address().port; resolve(); });
  });
}

// The model is stubbed: each test says what it "answers", and the prompt it was sent is kept.
let modelAnswer = '{"resolved":[]}';
const modelPrompts = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async function (url, init) {
  if (String(url).indexOf('api.anthropic.com') >= 0) {
    const body = JSON.parse(init.body);
    modelPrompts.push({ system: body.system, prompt: body.messages[0].content });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: modelAnswer }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(url, init);
};

function b64url(s) { return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
function signed(name, payloadObj) {
  const payload = b64url(JSON.stringify(payloadObj));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return name + '=' + encodeURIComponent(payload + '.' + sig);
}
const adminCookie = () => signed('gp_admin_session', { userProfile: { email: SUPER_EMAIL, adminRole: 'super_admin' }, expiresAt: Date.now() + 3600000 });
const gpCookie = () => signed('gp_session', { userProfile: { email: GP.email, supabaseUserId: GP.userId }, expiresAt: Date.now() + 3600000 });
function httpReq(method, p, { cookie, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (host) headers.Host = host;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const c = []; res.on('data', (x) => c.push(x));
      res.on('end', () => { const raw = Buffer.concat(c).toString('utf8'); let parsed = null; try { parsed = JSON.parse(raw); } catch {} resolve({ status: res.statusCode, body: parsed, raw }); });
    });
    r.on('error', reject); r.end(data);
  });
}
const task = (id) => db.registration_tasks.find((t) => t.id === id);
const replies = () => db.registration_tasks.filter((t) => t.metadata && t.metadata.mode === 'reply');

// AHPRA's 8 Dec reply, with the original notice quoted underneath (as Outlook sends it).
const ACK_NEW = 'Dear Dr Akkas,\n\nThank you for your email.\n\nI acknowledge the receipt of the employment letters from your employers and can confirm that you meet the ELS via PLAB.\n\nPlease submit the remaining documents by 8 January 2027.\n\nKind regards,\n\nMeenal Kutte';
const ACK_QUOTED = '\n\nFrom: Meenal Kutte <meenal.kutte@ahpra.gov.au>\nSent: Sunday, 30 November 2026 3:15 PM\nSubject: ' + NOTICE_SUBJECT +
  '\n\nPlease provide: a Certificate of Good Standing from Turkey sent directly to COGS@ahpra.gov.au; the amended SPPA-00 with ticked check boxes; a statement from the supervisor on how the conflict of interest will be managed. We have received the certificate of good standing from the UK.';
const ackEmail = (msgId) => ({
  subject: 'RE: Employment Letter- ' + REF, sender: 'Meenal Kutte <' + OFFICER.email + '>', to: 'dr.akkas@example.test', cc: 'hazel@mygplink.com.au',
  bodyText: ACK_NEW + ACK_QUOTED, threadId: 'thr-ack', rfc822MessageId: '<' + msgId + '@ahpra>'
});

beforeAll(async () => {
  await startEmulator();
  process.env.AGENT_SKIP_DOTENV = 'true';
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DISABLED = 'false';
  process.env.AUTH_SECRET = 's80-follow-secret-' + RUN_ID;
  process.env.REQUIRE_SUPABASE_DB = 'false';
  process.env.SUPABASE_URL = `http://127.0.0.1:${sbPort}`;
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  process.env.ENFORCE_SAME_ORIGIN = 'false';
  process.env.DB_FILE_PATH = DB_FILE;
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = '';
  process.env.SUPER_ADMIN_ALLOWED_HOSTS = SUPER_HOST;
  process.env.SUPER_ADMIN_EMAILS = SUPER_EMAIL;
  process.env.ADMIN_EMAILS = '';
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const serverModule = await import('../server.js');
  utils = serverModule.__testUtils;
  server = serverModule.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', () => { port = server.address().port; r(); }));
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (server) await new Promise((r) => server.close(r));
  if (sbServer) await new Promise((r) => sbServer.close(r));
});

describe('Dr Akkas, replayed: the AHPRA notice follows through', () => {
  it('her "Mark as requested" on the Turkey certificate no longer makes the reply while the rest is open', async () => {
    const r = await httpReq('POST', '/api/ahpra/more-info/mark-complete', { cookie: gpCookie(), body: { task_id: 'cogs' } });
    expect(r.status).toBe(200);
    expect(r.body.reply_created).toBe(false);
    expect(task('cogs').status).toBe('completed');
    expect(task('cogs').metadata.gp_marked_complete_at).toBeTruthy();
    expect(replies()).toEqual([]);
  });

  it('AHPRA saying it received the employment letters closes that item, with the officer\'s words kept', async () => {
    modelAnswer = JSON.stringify({ resolved: [{ id: 'emp', evidence: 'I acknowledge the receipt of the employment letters from your employers and can confirm that you meet the ELS via PLAB.' }] });
    const before = modelPrompts.length;
    const out = await utils._resolveS80ItemsFromOfficerEmail({ id: CASE_ID, user_id: GP.userId }, ackEmail('ack1'), 'gm-ack1');
    expect(out.resolved.map((x) => x.id)).toEqual(['emp']);
    const emp = task('emp');
    expect(emp.status).toBe('completed');
    expect(emp.completed_by).toBe('system:ahpra_confirmation');
    expect(emp.metadata.ahpra_confirmed.evidence).toContain('acknowledge the receipt of the employment letters');
    expect(emp.metadata.ahpra_confirmed.gmail_message_id).toBe('gm-ack1');
    // The email is filed on the item it closed and the case timeline says why.
    expect(db.task_messages.some((m) => m.task_id === 'emp' && m.gmail_message_id === 'gm-ack1')).toBe(true);
    expect(db.task_timeline.some((e) => e.task_id === 'emp' && /AHPRA confirmed it has this/.test(e.title))).toBe(true);
    // The model read only AHPRA's new words, never the quoted notice underneath.
    const sent = modelPrompts.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0].prompt).toContain('meet the ELS via PLAB');
    expect(sent[0].prompt).not.toContain('certificate of good standing from the UK');
    // It was asked about everything still in play: the open items, the certificate she only marked
    // as requested, and the conflict letter.
    ['id: emp', 'id: cogs', 'id: sppa', 'id: conflict'].forEach((s) => expect(sent[0].prompt).toContain(s));
    // Three things are still outstanding, so still no reply to AHPRA.
    expect(replies()).toEqual([]);
  });

  it('a confirmation the model invents (words not in the email) closes nothing', async () => {
    modelAnswer = JSON.stringify({ resolved: [{ id: 'cogs', evidence: 'We have received the certificate of good standing from the UK.' }] });
    const out = await utils._resolveS80ItemsFromOfficerEmail({ id: CASE_ID, user_id: GP.userId }, ackEmail('ack2'), 'gm-ack2');
    expect(out.resolved).toEqual([]);
    expect(task('cogs').metadata.ahpra_confirmed).toBeUndefined();
  });

  it('the same reply, read as a notice, makes no second tray for items already open', async () => {
    const before = db.registration_tasks.length;
    const extraction = { deadline: '2027-01-08', reference: REF, failed: false, items: [
      { title: 'Certificate of Good Standing from Turkey', owner: 'gp', mode: 'request_institution', kind: 'good_standing', institution: 'Regulatory authority in Turkey', deliverable: 'Certificate of Good Standing from Turkey' },
      { title: 'Amended SPPA-00 with ticked checkboxes', owner: 'team', mode: 'team', kind: 'supervised_practice_plan', deliverable: 'Amended SPPA-00 form' }
    ] };
    const out = await utils._createAhpraS80Bundle({ id: CASE_ID, user_id: GP.userId }, ackEmail('ack1'), 'gm-ack1', extraction, { sourceTrigger: 'ahpra_officer_email' });
    expect(out).toMatchObject({ created: 0, skipped: true, reason: 'already_tracked' });
    expect(out.tracked.map((t) => t.task_id)).toEqual(['cogs', 'sppa']);
    expect(db.registration_tasks.length).toBe(before);
    expect(db.task_timeline.some((e) => e.title === 'AHPRA email repeats items already being handled')).toBe(true);
  });

  it('the doctor sees the letters as confirmed by AHPRA and the certificate as requested', async () => {
    const r = await httpReq('GET', '/api/ahpra/more-info', { cookie: gpCookie() });
    expect(r.status).toBe(200);
    const byId = Object.fromEntries(r.body.items.map((i) => [i.id, i.status]));
    expect(byId).toEqual({ emp: 'ahpra_confirmed', cogs: 'requested' });
  });

  it('the team finishing the SPPA-00 still makes no reply while the conflict statement is outstanding', async () => {
    const r = await httpReq('PUT', '/api/admin/task?id=sppa', { host: SUPER_HOST, cookie: adminCookie(), body: { status: 'completed' } });
    expect(r.status).toBe(200);
    expect(task('sppa').status).toBe('completed');
    expect(replies()).toEqual([]);
  });

  it('once the conflict letter closes, ONE reply appears, asking AHPRA to confirm only the certificate', async () => {
    const r = await httpReq('PUT', '/api/admin/task?id=conflict', { host: SUPER_HOST, cookie: adminCookie(), body: { status: 'completed' } });
    expect(r.status).toBe(200);
    const rs = replies();
    expect(rs).toHaveLength(1);
    const rp = rs[0];
    expect(rp.title).toBe('Reply to AHPRA to confirm receipt');
    expect(rp.status).toBe('open');
    expect(rp.description).toMatch(/Every item on this AHPRA notice is done/);
    expect(rp.metadata).toMatchObject({ s80: true, bundle_id: BUNDLE, mode: 'reply', owner: 'team', review_status: 'active', reference: REF });
    expect(rp.metadata.draft.body).toContain('Certificate of Good Standing from Turkey (direct from Regulatory authority in Turkey)');
    // AHPRA already confirmed the letters, so the reply does not ask about them again.
    expect(rp.metadata.draft.body).not.toMatch(/Employment/i);
    expect(rp.metadata.draft.body).toContain('Dear Meenal Kutte');
    expect(rp.metadata.draft.subject).toBe('Re: ' + NOTICE_SUBJECT);
  });

  it('never a second reply for the same notice', async () => {
    const out = await utils._maybeCreateS80CombinedReplies(CASE_ID);
    expect(out.created).toEqual([]);
    expect(replies()).toHaveLength(1);
  });

  it('a genuinely new request alongside a quoted, already-handled one: only the new one reaches the tray', async () => {
    const extraction = { deadline: '2027-01-08', reference: REF, failed: false, items: [
      { title: 'Certificate of Good Standing from Turkey', owner: 'gp', mode: 'request_institution', kind: 'good_standing', institution: 'Regulatory authority in Turkey' },
      { title: 'Updated CV explaining the gap in 2024', owner: 'gp', mode: 'upload', kind: 'cv' }
    ] };
    const out = await utils._createAhpraS80Bundle({ id: CASE_ID, user_id: GP.userId }, ackEmail('n2'), 'gm-n2', extraction, { sourceTrigger: 'ahpra_officer_email' });
    expect(out.created).toBe(1);
    const made = db.registration_tasks.filter((t) => t.source_gmail_message_id === 'gm-n2');
    expect(made.map((t) => [t.title, t.metadata.review_status])).toEqual([['Updated CV explaining the gap in 2024', 'pending_review']]);
  });

  it('AHPRA chasing the certificate in its own words puts it back in front of the team', async () => {
    const chase = Object.assign(ackEmail('n3'), { bodyText: 'Dear Dr Akkas,\n\nWe have not yet received the Certificate of Good Standing from Turkey. Please arrange for it to be sent directly to COGS@ahpra.gov.au.\n\nKind regards,\nMeenal Kutte' + ACK_QUOTED });
    const extraction = { deadline: '2027-01-08', reference: REF, failed: false, items: [
      { title: 'Certificate of Good Standing from Turkey', owner: 'gp', mode: 'request_institution', kind: 'good_standing', institution: 'Regulatory authority in Turkey' },
      { title: 'Amended SPPA-00 with ticked checkboxes', owner: 'team', mode: 'team', kind: 'supervised_practice_plan' }
    ] };
    const out = await utils._createAhpraS80Bundle({ id: CASE_ID, user_id: GP.userId }, chase, 'gm-n3', extraction, { sourceTrigger: 'ahpra_officer_email' });
    expect(out.created).toBe(1);
    const made = db.registration_tasks.filter((t) => t.source_gmail_message_id === 'gm-n3');
    expect(made.map((t) => t.title)).toEqual(['Certificate of Good Standing from Turkey']);
  });
});
