// Dashboard form editor, server part: open any stored PDF, amend it, save it, and always keep the
// original. Trigger: Dr Hatice Akkas's AHPRA card "Amended SPPA-00 with checkboxes ticked" had only
// "Mark done"; AHPRA had returned her SPPA-00 because none of its tick boxes were ticked.
//
// Boots the real server against an in-memory PostgREST + Storage emulator and drives:
//   GET  /api/admin/form-editor/pdf     (task_document, gp_document, s80_item)
//   GET  /api/admin/form-editor/fields
//   POST /api/admin/form-editor/save
// plus the AHPRA item endpoints a team-amended copy goes through, and the legacy SPPA endpoints
// whose case lookup used to pick the conflict-letter task (it also carries 'sppa_00').
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const { PDFDocument, PDFName, StandardFonts } = require('pdf-lib');
const { listFormFields } = require('../lib/pdf-form-edit.js');

const RUN_ID = crypto.randomBytes(4).toString('hex');
const DB_FILE = path.join('/tmp', `gplink-form-editor-${RUN_ID}.json`);
let server, port, sbServer, sbPort, utils;

const SUPER_HOST = 'ceo-fe.local';
const SUPER_EMAIL = 'super@gplink-test.local';
const RSO_A = { userId: 'rso-a', email: 'rso-a@gplink-test.local' }; // assigned to the case
const RSO_B = { userId: 'rso-b', email: 'rso-b@gplink-test.local' }; // not assigned
const GP = { userId: 'u-fe-1', email: 'gp-fe@gplink-test.local' };
const CASE_ID = 'case-fe-1';
const BUCKET = 'gp-link-documents';

const TEMPLATE = fs.readFileSync(fileURLToPath(new URL('../documents/sppa-00-template.pdf', import.meta.url)));
let FORM_PDF, FLAT_PDF, CONFLICT_PDF, OLD_DELIVERED_SPPA, PRACTICE_REUPLOAD;

async function buildForm() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const form = doc.getForm();
  const tf = form.createTextField('full_name');
  tf.setText('');
  tf.addToPage(page, { x: 50, y: 700, width: 200, height: 20 });
  const cb = form.createCheckBox('agree');
  cb.addToPage(page, { x: 50, y: 650, width: 14, height: 14 });
  return Buffer.from(await doc.save());
}
async function buildFlat(text) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 50, y: 700, size: 14, font });
  return Buffer.from(await doc.save());
}
const dataUrl = (buf, mime = 'application/pdf') => 'data:' + mime + ';base64,' + buf.toString('base64');
const decodeData = (u) => Buffer.from(String(u).slice(String(u).indexOf(',') + 1), 'base64');

const PD_PATH = 'users/' + GP.userId + '/prepared-documents/uk/position_description/current';
const CV_PATH = 'users/' + GP.userId + '/prepared-documents/uk/supervisor_cv/current';
const ONB_PATH = 'users/' + GP.userId + '/onboarding-documents/uk/onboarding_primary_med_degree/current';
const DELIVERED_SPPA_PATH = 'users/' + GP.userId + '/gplink-delivered/sppa_00/current';
const S80_AMENDED_PATH = 'users/' + GP.userId + '/prepared-documents/uk/ahpra_s80_sppa-item_amended/current';

const s80Meta = (extra) => Object.assign({
  s80: true, bundle_id: 's80_fe', reference: '15256208', review_status: 'active',
  thread_subject: 'Notice to provide further information under section 80(1)(b) - 15256208',
  officer: { name: 'Meenal Kutte', email: 'meenal.kutte@ahpra.gov.au' }
}, extra);

let db;
const storage = new Map();
const storageWrites = []; // order of object writes: proves the archive lands before the overwrite
let failArchiveUploads = false;
let seq = 0;
const stamp = () => new Date(Date.UTC(2026, 11, 1) + (++seq) * 1000).toISOString();

function freshDb() {
  return {
    rso_team: [
      { user_id: RSO_A.userId, name: 'Rso A', email: RSO_A.email, active: true },
      { user_id: RSO_B.userId, name: 'Rso B', email: RSO_B.email, active: true }
    ],
    user_profiles: [{ user_id: GP.userId, email: GP.email, first_name: 'Hatice', last_name: 'Test', registration_country: 'United Kingdom' }],
    user_state: [{ user_id: GP.userId, state: { gp_onboarding_complete: true }, updated_at: stamp() }],
    registration_cases: [{ id: CASE_ID, user_id: GP.userId, status: 'active', stage: 'ahpra', assigned_rso: RSO_A.userId }],
    registration_tasks: [
      // Listed FIRST on purpose: a case lookup on related_document_key alone returns this one.
      { id: 'conflict', case_id: CASE_ID, task_type: 'ahpra_conflict_letter', related_document_key: 'sppa_00', status: 'waiting_on_practice', title: 'Conflict-of-interest letter', metadata: {}, created_at: stamp() },
      { id: 'sppa-pack', case_id: CASE_ID, task_type: 'practice_pack_child', related_document_key: 'sppa_00', status: 'completed', title: 'SPPA-00', metadata: { sppa_state: 'practice_returned' }, created_at: stamp() },
      { id: 'card', case_id: CASE_ID, task_type: 'practice_pack_child', related_document_key: 'position_description', status: 'open', title: 'Position description', metadata: {}, created_at: stamp() },
      { id: 'sppa-item', case_id: CASE_ID, task_type: 'ahpra_action_item', status: 'open', title: 'Amended SPPA-00 with checkboxes ticked',
        gmail_thread_id: 'thr-notice', created_at: stamp(),
        metadata: s80Meta({ owner: 'team', mode: 'team', kind: 'supervised_practice_plan', deliverable: 'Amended SPPA-00 form',
          detail: 'The submitted SPPA-00 does not show any tick boxes crossed/checked. Kindly submit the amended SPPA-00.' }) },
      { id: 'emp-item', case_id: CASE_ID, task_type: 'ahpra_action_item', status: 'open', title: 'Employment reference letters', created_at: stamp(),
        metadata: s80Meta({ owner: 'gp', mode: 'upload', kind: 'english', deliverable: 'Employer reference letters' }) },
      { id: 'gp-sppa-item', case_id: CASE_ID, task_type: 'ahpra_action_item', status: 'waiting', title: 'Signed SPPA-00 page', created_at: stamp(),
        metadata: s80Meta({ owner: 'gp', mode: 'upload', kind: 'supervised_practice_plan', deliverable: 'SPPA-00 signature page',
          upload: { file_name: 'signed.pdf', storage_path: 'users/' + GP.userId + '/prepared-documents/uk/ahpra_s80_gp-sppa-item/current', status: 'under_review' } }) }
    ],
    task_documents: [
      { id: 'doc-conflict', task_id: 'conflict', case_id: CASE_ID, filename: 'Conflict letter.pdf', mime_type: 'application/pdf', is_current: true, category: 'primary', uploaded_by: 'practice', attachment_url: null, created_at: stamp() },
      { id: 'doc-sppa', task_id: 'sppa-pack', case_id: CASE_ID, filename: 'SPPA-00 Completed.pdf', mime_type: 'application/pdf', is_current: true, category: 'primary', uploaded_by: 'practice', attachment_url: null, created_at: stamp() },
      // Newer, current, on the same task: an alternative supervisor's CV is never the SPPA-00.
      { id: 'doc-altcv', task_id: 'sppa-pack', case_id: CASE_ID, filename: 'Alt supervisor CV.pdf', mime_type: 'application/pdf', is_current: true, category: 'alt_supervisor_cv', uploaded_by: 'practice', attachment_url: null, created_at: stamp() },
      { id: 'doc-form', task_id: 'card', case_id: CASE_ID, filename: 'Practice form.pdf', mime_type: 'application/pdf', is_current: true, category: 'primary', uploaded_by: 'practice', attachment_url: null, created_at: stamp() },
      { id: 'doc-flat', task_id: 'card', case_id: CASE_ID, filename: 'Scan.pdf', mime_type: 'application/pdf', is_current: true, category: 'primary', uploaded_by: 'practice', attachment_url: null, created_at: stamp() },
      { id: 'doc-txt', task_id: 'card', case_id: CASE_ID, filename: 'notes.txt', mime_type: 'text/plain', is_current: true, category: 'primary', uploaded_by: 'practice', attachment_url: dataUrl(Buffer.from('just some notes'), 'text/plain'), created_at: stamp() },
      { id: 'doc-broken', task_id: 'card', case_id: CASE_ID, filename: 'Broken.pdf', mime_type: 'application/pdf', is_current: true, category: 'primary', uploaded_by: 'practice', attachment_url: dataUrl(Buffer.from('%PDF-1.4 truncated before the first object')), created_at: stamp() },
      { id: 'doc-drive', task_id: 'card', case_id: CASE_ID, filename: 'Drive only.pdf', mime_type: 'application/pdf', is_current: true, category: 'primary', uploaded_by: 'practice', attachment_url: null, google_drive_file_id: 'drive-file-1234567890', created_at: stamp() }
    ],
    user_documents: [
      { id: 'ud-pd', user_id: GP.userId, document_key: 'position_description', country_code: 'uk', file_name: 'Position description.pdf', storage_path: PD_PATH, storage_bucket: BUCKET, file_url: PD_PATH, file_size: 0, status: 'approved', updated_at: '2026-11-01T00:00:00.000Z' },
      { id: 'ud-cv', user_id: GP.userId, document_key: 'supervisor_cv', country_code: 'uk', file_name: 'cv.docx', storage_path: CV_PATH, storage_bucket: BUCKET, file_url: CV_PATH, file_size: 0, status: 'approved', updated_at: '2026-11-01T00:00:00.000Z' },
      { id: 'ud-sppa', user_id: GP.userId, document_key: 'sppa_00', country_code: 'uk', file_name: 'SPPA-00 Completed.pdf', storage_path: DELIVERED_SPPA_PATH, storage_bucket: BUCKET, file_url: DELIVERED_SPPA_PATH, file_size: 0, status: 'approved', updated_at: '2026-11-01T00:00:00.000Z' }
    ],
    task_messages: [],
    task_timeline: []
  };
}

function tableOf(name) { if (!db[name]) db[name] = []; return db[name]; }

// Enough PostgREST for these endpoints: eq / neq / in / is filters, order, limit. neq and in
// follow SQL: a NULL cell never matches, which is why a task_documents row needs its default
// category ('primary') to stay visible to "category != alt_supervisor_cv" reads.
function buildMatcher(params) {
  const filters = [];
  for (const [k, v] of params.entries()) {
    if (['select', 'limit', 'order', 'on_conflict', 'offset'].includes(k)) continue;
    let mm = /^(eq|neq)\.(.*)$/s.exec(v);
    if (mm) { filters.push({ col: k, op: mm[1], val: mm[2] }); continue; }
    mm = /^in\.\((.*)\)$/s.exec(v);
    if (mm) { filters.push({ col: k, op: 'in', vals: mm[1].split(',').map((s) => decodeURIComponent(s.replace(/^"|"$/g, ''))) }); continue; }
    mm = /^(not\.)?is\.null$/.exec(v);
    if (mm) { filters.push({ col: k, op: mm[1] ? 'notnull' : 'null' }); continue; }
  }
  return (row) => filters.every((f) => {
    const cell = row ? row[f.col] : undefined;
    if (f.op === 'null') return cell == null;
    if (f.op === 'notnull') return cell != null;
    if (cell == null) return false;
    if (f.op === 'in') return f.vals.includes(String(cell));
    const eq = String(cell) === String(f.val);
    return f.op === 'eq' ? eq : !eq;
  });
}
function applyOrder(rows, order) {
  if (!order) return rows;
  const [col, dir] = order.split(',')[0].split('.');
  return rows.slice().sort((a, b) => {
    const c = String(a[col] == null ? '' : a[col]).localeCompare(String(b[col] == null ? '' : b[col]));
    return dir === 'desc' ? -c : c;
  });
}
const clone = (x) => JSON.parse(JSON.stringify(x));

function startEmulator() {
  return new Promise((resolve) => {
    sbServer = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://sb.local');
      const sendJson = (status, payload) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(payload)); };
      const readBody = () => new Promise((r) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => r(Buffer.concat(c))); });

      if (u.pathname.startsWith('/storage/v1/')) {
        let mm = u.pathname.match(/^\/storage\/v1\/object\/sign\/(.+)$/);
        if (mm && req.method === 'POST') { await readBody(); sendJson(200, { signedURL: '/object/sign/' + mm[1] + '?token=dl' }); return; }
        if (mm && req.method === 'GET') {
          const buf = storage.get(decodeURIComponent(mm[1]));
          if (!buf) { res.writeHead(404); res.end('not found'); return; }
          res.writeHead(200, { 'Content-Type': 'application/pdf' }); res.end(buf); return;
        }
        mm = u.pathname.match(/^\/storage\/v1\/object\/(?!sign\/|upload\/|public\/|list\/)(.+)$/);
        if (mm && (req.method === 'POST' || req.method === 'PUT')) {
          const key = decodeURIComponent(mm[1]);
          const body = await readBody();
          if (failArchiveUploads && key.includes('/form-edit-history/')) { sendJson(500, { message: 'storage down' }); return; }
          storage.set(key, body);
          storageWrites.push(key);
          sendJson(200, { Key: key }); return;
        }
        if (mm && req.method === 'GET') {
          const buf = storage.get(decodeURIComponent(mm[1]));
          if (!buf) { res.writeHead(404); res.end('not found'); return; }
          res.writeHead(200, { 'Content-Type': 'application/pdf' }); res.end(buf); return;
        }
        sendJson(404, { message: 'storage not found' }); return;
      }

      const m = u.pathname.match(/^\/rest\/v1\/([^/]+)$/);
      if (!m) { sendJson(404, { message: 'not found' }); return; }
      const tableName = decodeURIComponent(m[1]);
      const rows = tableOf(tableName);
      const matches = buildMatcher(u.searchParams);
      if (req.method === 'GET') {
        let out = applyOrder(rows.filter(matches), u.searchParams.get('order'));
        const limit = parseInt(u.searchParams.get('limit') || '', 10);
        if (Number.isFinite(limit)) out = out.slice(0, limit);
        sendJson(200, clone(out)); return;
      }
      if (req.method === 'POST') {
        const body = JSON.parse((await readBody()).toString('utf8') || 'null');
        const incoming = Array.isArray(body) ? body : (body ? [body] : []);
        const saved = incoming.map((r) => {
          const row = { id: crypto.randomUUID(), created_at: stamp(), ...r };
          if (tableName === 'task_documents') { if (row.category === undefined) row.category = 'primary'; if (row.is_current === undefined) row.is_current = true; }
          rows.push(row); return row;
        });
        sendJson(201, clone(saved)); return;
      }
      if (req.method === 'PATCH') {
        const patch = JSON.parse((await readBody()).toString('utf8') || 'null');
        const matched = rows.filter(matches);
        // PostgREST replaces a jsonb column wholesale: assign, never deep-merge.
        matched.forEach((row) => Object.assign(row, clone(patch || {})));
        sendJson(200, clone(matched)); return;
      }
      if (req.method === 'DELETE') { sendJson(200, []); return; }
      sendJson(405, { message: 'method not allowed' });
    });
    sbServer.listen(0, '127.0.0.1', () => { sbPort = sbServer.address().port; resolve(); });
  });
}

function b64url(s) { return Buffer.from(String(s), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, ''); }
function signedCookie(name, profile) {
  const payload = b64url(JSON.stringify({ userProfile: profile, expiresAt: Date.now() + 3600000 }));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return name + '=' + encodeURIComponent(payload + '.' + sig);
}
const superCookie = () => signedCookie('gp_admin_session', { email: SUPER_EMAIL, adminRole: 'super_admin' });
const rsoCookie = (who) => signedCookie('gp_admin_session', { email: who.email, adminRole: 'admin' });

function httpReq(method, p, { cookie, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : null;
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (host) headers.Host = host;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const c = []; res.on('data', (x) => c.push(x));
      res.on('end', () => {
        const buf = Buffer.concat(c);
        let parsed = null; try { parsed = JSON.parse(buf.toString('utf8')); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, buf });
      });
    });
    r.on('error', reject); r.end(data);
  });
}
const superGet = (p) => httpReq('GET', p, { host: SUPER_HOST, cookie: superCookie() });
const superPost = (p, body) => httpReq('POST', p, { host: SUPER_HOST, cookie: superCookie(), body });
const qs = (o) => new URLSearchParams(o).toString();
const openPdf = (src) => superGet('/api/admin/form-editor/pdf?' + qs(src));
const openFields = (src) => superGet('/api/admin/form-editor/fields?' + qs(src));
const save = (src, fields = [], marks = []) => superPost('/api/admin/form-editor/save', Object.assign({}, src, { fields, marks }));
const docRow = (id) => db.task_documents.find((d) => d.id === id);
const taskRow = (id) => db.registration_tasks.find((t) => t.id === id);
const fieldMap = async (buf) => { const out = {}; (await listFormFields(buf)).forEach((f) => { out[f.name] = f; }); return out; };
// A flattened copy has no fillable layer left: no fields, no form dictionary, and the answers are
// drawn into the pages (each one a "GPFlat" drawing in the page's resources).
const flatInfo = async (buf) => {
  const doc = await PDFDocument.load(buf);
  let drawings = 0, widgets = 0;
  doc.getPages().forEach((pg) => {
    const res = pg.node.Resources();
    const xo = res && res.lookup(PDFName.of('XObject'));
    if (xo) xo.keys().forEach((k) => { if (/^GPFlat/.test(k.decodeText())) drawings++; });
    const an = pg.node.Annots();
    for (let i = 0; an && i < an.size(); i++) { const st = an.lookup(i).lookup(PDFName.of('Subtype')); if (st && st.decodeText() === 'Widget') widgets++; }
  });
  return { fields: (await listFormFields(buf)).length, hasForm: !!doc.catalog.get(PDFName.of('AcroForm')), drawings, widgets };
};

const TD = (id) => ({ src: 'task_document', doc_id: id });
const GD = (key) => ({ src: 'gp_document', case_id: CASE_ID, key });
const S80 = (id) => ({ src: 's80_item', task_id: id });

beforeAll(async () => {
  FORM_PDF = await buildForm();
  FLAT_PDF = await buildFlat('A scanned page');
  CONFLICT_PDF = await buildFlat('Conflict of interest letter');
  OLD_DELIVERED_SPPA = await buildFlat('SPPA-00 as delivered earlier');
  PRACTICE_REUPLOAD = await buildFlat('SPPA-00 re-uploaded by the practice');
  db = freshDb();
  docRow('doc-conflict').attachment_url = dataUrl(CONFLICT_PDF);
  docRow('doc-sppa').attachment_url = dataUrl(TEMPLATE);
  docRow('doc-altcv').attachment_url = dataUrl(FLAT_PDF);
  docRow('doc-form').attachment_url = dataUrl(FORM_PDF);
  docRow('doc-flat').attachment_url = dataUrl(FLAT_PDF);
  storage.set(BUCKET + '/' + PD_PATH, FORM_PDF);
  storage.set(BUCKET + '/' + CV_PATH, Buffer.from('PK\u0003\u0004 not a pdf at all'));
  storage.set(BUCKET + '/' + ONB_PATH, FLAT_PDF);
  storage.set(BUCKET + '/' + DELIVERED_SPPA_PATH, OLD_DELIVERED_SPPA);

  await startEmulator();
  process.env.AGENT_SKIP_DOTENV = 'true';
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DISABLED = 'false';
  process.env.AUTH_SECRET = 'form-editor-secret-' + RUN_ID;
  process.env.REQUIRE_SUPABASE_DB = 'false';
  process.env.SUPABASE_URL = `http://127.0.0.1:${sbPort}`;
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  process.env.SUPABASE_DOCUMENT_BUCKET = BUCKET;
  process.env.ENFORCE_SAME_ORIGIN = 'false';
  process.env.DB_FILE_PATH = DB_FILE;
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = '';
  process.env.SUPER_ADMIN_ALLOWED_HOSTS = SUPER_HOST;
  process.env.SUPER_ADMIN_EMAILS = SUPER_EMAIL;
  process.env.ADMIN_EMAILS = '';
  delete process.env.ANTHROPIC_API_KEY;
  const serverModule = await import('../server.js');
  utils = serverModule.__testUtils || (serverModule.default && serverModule.default.__testUtils);
  server = serverModule.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', () => { port = server.address().port; r(); }));
});

afterAll(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (sbServer) await new Promise((r) => sbServer.close(r));
});

describe('a file on a task card (task_document)', () => {
  it('opens as a PDF with its name in X-Form-Filename and is never cached', async () => {
    const r = await openPdf(TD('doc-form'));
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.headers['x-form-filename']).toBe(encodeURIComponent('Practice form.pdf'));
    expect(r.headers['cache-control']).toContain('no-store');
    expect(r.headers['cache-control']).toContain('private');
    expect(r.buf.equals(FORM_PDF)).toBe(true);
  });

  it('lists the form fields, with no saved edits for a card file', async () => {
    const r = await openFields(TD('doc-form'));
    expect(r.status).toBe(200);
    const byName = Object.fromEntries(r.body.fields.map((f) => [f.name, f]));
    expect(byName.full_name.type).toBe('text');
    expect(byName.agree).toMatchObject({ type: 'checkbox', value: false });
    expect(r.body.edits).toBe(null);
  });

  it('saves a new version beside the original and retires the original as current', async () => {
    const before = docRow('doc-form').attachment_url;
    const r = await save(TD('doc-form'), [{ name: 'full_name', value: 'Dr Hatice Test' }, { name: 'agree', value: true }]);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, amended: 2, marked: 0, skipped: [] });
    expect(r.body.saved.src).toBe('task_document');
    expect(r.body.saved.file_name).toBe('Practice form (edited).pdf');

    const fresh = docRow(r.body.saved.doc_id);
    expect(fresh).toMatchObject({ task_id: 'card', case_id: CASE_ID, filename: 'Practice form (edited).pdf', mime_type: 'application/pdf', is_current: true, uploaded_by: 'admin_form_edit', category: 'primary' });
    const bytes = decodeData(fresh.attachment_url);
    expect(fresh.size_bytes).toBe(bytes.length);
    const f = await fieldMap(bytes);
    expect(f.full_name.value).toBe('Dr Hatice Test');
    expect(f.agree.value).toBe(true);

    // The original is kept, untouched, as the previous version.
    expect(docRow('doc-form').attachment_url).toBe(before);
    expect(docRow('doc-form').is_current).toBe(false);

    const ev = db.task_timeline.filter((e) => e.title === 'Form edited in the dashboard').pop();
    expect(ev).toMatchObject({ case_id: CASE_ID, task_id: 'card', event_type: 'note', actor: SUPER_EMAIL });
    expect(ev.detail).toBe('Practice form (edited).pdf: 2 field(s) changed, 0 mark(s) added. The original is kept.');
    expect(ev.metadata).toMatchObject({ src: 'task_document', doc_id: 'doc-form', new_doc_id: r.body.saved.doc_id });
  });

  it('editing an older version does not retire the current one', async () => {
    const current = db.task_documents.find((d) => d.task_id === 'card' && d.uploaded_by === 'admin_form_edit' && d.is_current);
    const r = await save(TD('doc-form'), [{ name: 'full_name', value: 'Second try' }]);
    expect(r.status).toBe(200);
    expect(docRow(current.id).is_current).toBe(true);
    expect(docRow('doc-form').is_current).toBe(false);
    // Never "x (edited) (edited).pdf".
    expect(r.body.saved.file_name).toBe('Practice form (edited).pdf');
  });

  it('adds a tick to a flat scan (marks only)', async () => {
    const r = await save(TD('doc-flat'), [], [{ page: 0, kind: 'tick', x: 100, y: 100 }, { page: 0, kind: 'text', x: 60, y: 60, text: 'Checked by GP Link' }]);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ amended: 0, marked: 2 });
    const fresh = docRow(r.body.saved.doc_id);
    expect(decodeData(fresh.attachment_url).length).toBeGreaterThan(FLAT_PDF.length);
  });

  it('refuses a file that is not a PDF (415)', async () => {
    const g = await openPdf(TD('doc-txt'));
    expect(g.status).toBe(415);
    expect(g.body.message).toMatch(/not a PDF/);
    const s = await save(TD('doc-txt'), [{ name: 'x', value: 'y' }]);
    expect(s.status).toBe(415);
  });

  it('a damaged PDF is refused with a plain reason (422), and nothing is stored', async () => {
    const count = db.task_documents.length;
    const f = await openFields(TD('doc-broken'));
    expect(f.status).toBe(422);
    expect(f.body.message).toMatch(/damaged/);
    const s = await save(TD('doc-broken'), [{ name: 'x', value: 'y' }]);
    expect(s.status).toBe(422);
    expect(db.task_documents.length).toBe(count);
  });

  it('404s when the app holds no copy, or the file does not exist', async () => {
    const drive = await openPdf(TD('doc-drive'));
    expect(drive.status).toBe(404);
    expect(drive.body.message).toMatch(/Only a copy stored in the app can be edited/);
    const missing = await openPdf(TD('no-such-doc'));
    expect(missing.status).toBe(404);
  });

  it('400s for an empty save or an unknown source; 422 when no change fits the form', async () => {
    const empty = await save(TD('doc-form'));
    expect(empty.status).toBe(400);
    expect(empty.body.message).toMatch(/Nothing was changed/);
    const bad = await superPost('/api/admin/form-editor/save', { src: 'nope', fields: [{ name: 'a', value: 'b' }] });
    expect(bad.status).toBe(400);
    const garbage = await save(TD('doc-form'), [{ value: 'no name' }]);
    expect(garbage.status).toBe(400);
    const tooMany = await save(TD('doc-form'), Array.from({ length: 501 }, (_, i) => ({ name: 'f' + i, value: 'x' })));
    expect(tooMany.status).toBe(400);
    const none = await save(TD('doc-form'), [{ name: 'No such field', value: 'x' }]);
    expect(none.status).toBe(422);
    expect(none.body.skipped).toEqual(['No such field']);
  });
});

describe('a document in the doctor\'s documents (gp_document)', () => {
  it('opens the same file the document preview shows', async () => {
    const r = await openPdf(GD('position_description'));
    expect(r.status).toBe(200);
    expect(r.headers['x-form-filename']).toBe(encodeURIComponent('Position description.pdf'));
    expect(r.buf.equals(FORM_PDF)).toBe(true);
  });

  it('keeps the original in form-edit-history BEFORE overwriting the slot', async () => {
    const writesBefore = storageWrites.length;
    const r = await save(GD('position_description'), [{ name: 'full_name', value: 'Edited in the dashboard' }]);
    expect(r.status).toBe(200);
    expect(r.body.saved).toMatchObject({ src: 'gp_document', file_name: 'Position description.pdf', storage_path: PD_PATH });

    const writes = storageWrites.slice(writesBefore);
    const archiveKey = writes.find((k) => k.includes('/form-edit-history/'));
    expect(archiveKey).toMatch(new RegExp('^' + BUCKET + '/users/' + GP.userId + '/form-edit-history/position_description/[0-9T-]+Z-original\\.pdf$'));
    expect(writes.indexOf(archiveKey)).toBeLessThan(writes.indexOf(BUCKET + '/' + PD_PATH));
    expect(storage.get(archiveKey).equals(FORM_PDF)).toBe(true);

    // The doctor downloads this slot, so the edited copy is stored FLATTENED: the typed value is
    // drawn into the page and no fillable layer is left for a viewer to hide.
    const slot = storage.get(BUCKET + '/' + PD_PATH);
    const slotFlat = await flatInfo(slot);
    expect(slotFlat).toMatchObject({ fields: 0, hasForm: false, widgets: 0 });
    expect(slotFlat.drawings).toBeGreaterThanOrEqual(2);
    const row = db.user_documents.find((d) => d.id === 'ud-pd');
    expect(row.file_size).toBe(slot.length);
    expect(row.updated_at > '2026-11-01').toBe(true);

    const ev = db.task_timeline.filter((e) => e.title === 'Form edited in the dashboard').pop();
    expect(ev.task_id).toBe(null);
    expect(ev.metadata.archive_path).toBe(archiveKey.slice(BUCKET.length + 1));
    expect(ev.metadata.flattened).toBeGreaterThanOrEqual(2);
    expect(ev.detail).toMatch(/Saved flattened/);

    // The preview now streams the edited copy.
    const prev = await superGet('/api/admin/gp-document-preview?' + qs({ case_id: CASE_ID, key: 'position_description' }));
    expect(prev.status).toBe(200);
    expect(prev.buf.equals(slot)).toBe(true);
  });

  it('refuses to overwrite when the original cannot be kept (502)', async () => {
    const slotBefore = storage.get(BUCKET + '/' + PD_PATH);
    failArchiveUploads = true;
    try {
      const r = await save(GD('position_description'), [], [{ page: 0, kind: 'tick', x: 60, y: 60 }]);
      expect(r.status).toBe(502);
      expect(r.body.message).toMatch(/nothing was changed/i);
    } finally { failArchiveUploads = false; }
    expect(storage.get(BUCKET + '/' + PD_PATH).equals(slotBefore)).toBe(true);
  });

  it('an onboarding upload opens but cannot be overwritten (409)', async () => {
    const g = await openPdf(GD('primary_medical_degree'));
    expect(g.status).toBe(200);
    expect(g.buf.equals(FLAT_PDF)).toBe(true);
    const s = await save(GD('primary_medical_degree'), [], [{ page: 0, kind: 'tick', x: 50, y: 50 }]);
    expect(s.status).toBe(409);
    expect(s.body.message).toBe('This document can only be viewed; upload a new copy instead.');
  });

  it('415 for a stored file that is not a PDF; 404 for an empty slot', async () => {
    expect((await openPdf(GD('supervisor_cv'))).status).toBe(415);
    const none = await openPdf(GD('section_g'));
    expect(none.status).toBe(404);
    expect(none.body.message).toBe('No document is stored for this slot yet.');
  });
});

describe('access', () => {
  it('an unauthenticated request is refused', async () => {
    const g = await httpReq('GET', '/api/admin/form-editor/pdf?' + qs(TD('doc-form')), { host: SUPER_HOST });
    expect(g.status).toBe(401);
    const s = await httpReq('POST', '/api/admin/form-editor/save', { host: SUPER_HOST, body: Object.assign(TD('doc-form'), { fields: [{ name: 'full_name', value: 'x' }] }) });
    expect(s.status).toBe(401);
  });

  it('an RSO the doctor is not assigned to is refused on every source', async () => {
    const cookie = rsoCookie(RSO_B);
    for (const src of [TD('doc-form'), GD('position_description'), S80('sppa-item')]) {
      const g = await httpReq('GET', '/api/admin/form-editor/pdf?' + qs(src), { cookie });
      expect(g.status, src.src).toBe(403);
      const f = await httpReq('GET', '/api/admin/form-editor/fields?' + qs(src), { cookie });
      expect(f.status, src.src).toBe(403);
      const s = await httpReq('POST', '/api/admin/form-editor/save', { cookie, body: Object.assign({}, src, { fields: [{ name: 'full_name', value: 'x' }] }) });
      expect(s.status, src.src).toBe(403);
    }
  });

  it('the assigned RSO gets in', async () => {
    const g = await httpReq('GET', '/api/admin/form-editor/pdf?' + qs(TD('doc-form')), { cookie: rsoCookie(RSO_A) });
    expect(g.status).toBe(200);
  });
});

describe('legacy SPPA endpoints pick the practice-pack SPPA-00, not the conflict-letter task', () => {
  it('/sppa-pdf serves the SPPA-00', async () => {
    const r = await superGet('/api/admin/va/task/sppa-item/sppa-pdf');
    expect(r.status).toBe(200);
    expect(r.buf.equals(TEMPLATE)).toBe(true);
  });

  it('/sppa-form-fields reads the practice-pack task', async () => {
    const r = await superGet('/api/admin/va/task/sppa-item/sppa-form-fields');
    expect(r.status).toBe(200);
    expect(r.body.sppaTaskId).toBe('sppa-pack');
  });
});

describe('an AHPRA item about the SPPA-00 (s80_item)', () => {
  let firstAmended;

  it('opens the practice-pack SPPA-00, not the conflict letter or the alt supervisor CV', async () => {
    const r = await openPdf(S80('sppa-item'));
    expect(r.status).toBe(200);
    expect(r.buf.equals(TEMPLATE)).toBe(true);
    expect(r.headers['x-form-filename']).toBe(encodeURIComponent('SPPA-00 Completed.pdf'));
    const f = await openFields(S80('sppa-item'));
    expect(f.status).toBe(200);
    expect(f.body.edits).toBe(null);
    const attach = f.body.fields.find((x) => x.name === 'Attach_SectionB1');
    expect(attach).toMatchObject({ type: 'checkbox', value: false });
  });

  it('only SPPA-00 items are editable; a missing item 404s', async () => {
    const other = await openPdf(S80('emp-item'));
    expect(other.status).toBe(400);
    expect((await openPdf(S80('no-such-item'))).status).toBe(404);
  });

  it('saves the amended copy as the item\'s upload and keeps the edits; the SPPA-00 is untouched', async () => {
    const r = await save(S80('sppa-item'),
      [{ name: 'Attach_SectionB1', value: true }, { name: 'Family name-q1', value: 'Akkas' }, { name: 'No such field', value: 'x' }],
      [{ page: 1, kind: 'tick', x: 120, y: 300, size: 12 }]);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, amended: 2, marked: 1, skipped: ['No such field'] });
    expect(r.body.saved).toEqual({ src: 's80_item', file_name: 'SPPA-00 (amended).pdf', storage_path: S80_AMENDED_PATH });

    const t = taskRow('sppa-item');
    expect(t.status).toBe('open'); // status untouched
    expect(t.metadata.upload).toMatchObject({
      file_name: 'SPPA-00 (amended).pdf', storage_path: S80_AMENDED_PATH, storage_bucket: BUCKET, mime_type: 'application/pdf',
      status: 'under_review', reject_reason: '', kind: 'team_edit', edited_by: SUPER_EMAIL
    });
    expect(t.metadata.edited_form).toMatchObject({ doc_key: 'sppa_00', by: SUPER_EMAIL, amended: 2, marked: 1, source_doc: { src: 'task_document', doc_id: 'doc-sppa' } });
    // The field the form does not have is not stored, so it is not re-offered next time.
    expect(t.metadata.edited_form.fields).toEqual([{ name: 'Attach_SectionB1', value: true }, { name: 'Family name-q1', value: 'Akkas' }]);
    expect(t.metadata.edited_form.marks).toEqual([{ page: 1, kind: 'tick', x: 120, y: 300, size: 12 }]);
    expect(t.metadata.s80).toBe(true); // the rest of the item survives

    firstAmended = storage.get(BUCKET + '/' + S80_AMENDED_PATH);
    expect(t.metadata.upload.file_size).toBe(firstAmended.length);
    // What the officer will receive is FLATTENED: AHPRA could not see the ticks while they were
    // only field states, so the copy has no fillable layer at all.
    expect(t.metadata.upload.flattened).toBe(true);
    const flat = await flatInfo(firstAmended);
    expect(flat).toMatchObject({ fields: 0, hasForm: false, widgets: 0 });
    expect(flat.drawings).toBeGreaterThan(100);

    expect(docRow('doc-sppa').is_current).toBe(true);
    expect(decodeData(docRow('doc-sppa').attachment_url).equals(TEMPLATE)).toBe(true);
    const ev = db.task_timeline.filter((e) => e.title === 'Form edited in the dashboard').pop();
    expect(ev).toMatchObject({ task_id: 'sppa-item', case_id: CASE_ID });
    expect(ev.detail).toBe('SPPA-00 (amended).pdf: 2 field(s) changed, 1 mark(s) added. Saved flattened, so every viewer shows the ticks and answers. The original is kept.');
  });

  it('reopening loads the ORIGINAL again plus the saved edits (no ink on ink)', async () => {
    const r = await openPdf(S80('sppa-item'));
    expect(r.buf.equals(TEMPLATE)).toBe(true);
    const f = await openFields(S80('sppa-item'));
    expect(f.body.edits.fields).toHaveLength(2);
    expect(f.body.edits.marks).toHaveLength(1);
    expect(f.body.fields.find((x) => x.name === 'Attach_SectionB1').value).toBe(false);
  });

  it('a later practice upload does not change the base the edits apply to', async () => {
    const reup = { id: 'doc-reupload', task_id: 'sppa-pack', case_id: CASE_ID, filename: 'SPPA-00 v2.pdf', mime_type: 'application/pdf', is_current: true, category: 'primary', uploaded_by: 'practice', attachment_url: dataUrl(PRACTICE_REUPLOAD), created_at: stamp() };
    db.task_documents.push(reup);
    docRow('doc-sppa').is_current = false;
    try {
      const r = await openPdf(S80('sppa-item'));
      expect(r.buf.equals(TEMPLATE)).toBe(true);
    } finally {
      db.task_documents.splice(db.task_documents.indexOf(reup), 1);
      docRow('doc-sppa').is_current = true;
    }
  });

  it('each save is the full set relative to the original (replaced, not merged)', async () => {
    const r = await save(S80('sppa-item'), [{ name: 'Attach_SectionB1', value: true }]);
    expect(r.status).toBe(200);
    const t = taskRow('sppa-item');
    expect(t.metadata.edited_form.fields).toEqual([{ name: 'Attach_SectionB1', value: true }]);
    expect(t.metadata.edited_form.marks).toEqual([]);
    // Built from the original again (the dropped change is gone), and flattened again.
    const second = storage.get(BUCKET + '/' + S80_AMENDED_PATH);
    expect(second.equals(firstAmended)).toBe(false);
    expect(await flatInfo(second)).toMatchObject({ fields: 0, hasForm: false, widgets: 0 });
    // Reopening still offers every field, because the editor works on the fillable original.
    expect((await openFields(S80('sppa-item'))).body.fields.find((x) => x.name === 'Family name-q1')).toBeTruthy();
  });

  it('an empty save removes the amended copy', async () => {
    const r = await save(S80('sppa-item'));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, cleared: true });
    const t = taskRow('sppa-item');
    expect(t.metadata.upload).toBeUndefined();
    expect(t.metadata.edited_form).toBeUndefined();
    expect(t.metadata.s80).toBe(true);
    expect(t.status).toBe('open');
    expect((await openFields(S80('sppa-item'))).body.edits).toBe(null);
    // Nothing left to remove.
    expect((await save(S80('sppa-item'))).status).toBe(400);
  });

  it('the team item\'s copy goes through View, the officer draft and the send (no Gmail here: 502 at the send step)', async () => {
    const r = await save(S80('sppa-item'), [{ name: 'Attach_SectionB1', value: true }, { name: 'Attach_SectionB_Q3', value: true }]);
    expect(r.status).toBe(200);

    const view = await superGet('/api/admin/ahpra/item/file?task_id=sppa-item');
    expect(view.status).toBe(302);
    expect(view.headers.location).toContain('ahpra_s80_sppa-item_amended');

    const draft = await superGet('/api/admin/ahpra/item/officer-reply-draft?task_id=sppa-item');
    expect(draft.status).toBe(200);
    expect(draft.body.file_name).toBe('SPPA-00 (amended).pdf');
    expect(draft.body.to).toBe('meenal.kutte@ahpra.gov.au');
    // The doctor is copied in, and the dashboard says the attachment is flattened.
    expect(draft.body.cc).toBe(GP.email);
    expect(draft.body).toMatchObject({ flattened: true, cc_locked: true });

    const send = await superPost('/api/admin/ahpra/item/officer-reply', { task_id: 'sppa-item', to: draft.body.to, subject: draft.body.subject, bodyHtml: draft.body.bodyHtml });
    expect(send.status).toBe(502); // got past "No uploaded file to attach." (400)
    expect(send.body.message).toBe('Email send failed.');
    expect(taskRow('sppa-item').status).toBe('open');
    expect(taskRow('sppa-item').metadata.upload.status).toBe('under_review');
  });

  it('once sent, the amended copy is locked; a doctor\'s own upload is never replaced', async () => {
    const up = taskRow('sppa-item').metadata.upload;
    up.status = 'approved';
    try {
      const s = await save(S80('sppa-item'), [{ name: 'Attach_SectionB1', value: false }]);
      expect(s.status).toBe(409);
      expect((await save(S80('sppa-item'))).status).toBe(409);
    } finally { up.status = 'under_review'; }
    const gp = await save(S80('gp-sppa-item'), [{ name: 'Attach_SectionB1', value: true }]);
    expect(gp.status).toBe(409);
    expect(taskRow('gp-sppa-item').metadata.upload.file_name).toBe('signed.pdf');
  });

  it('after the send, the amended copy becomes the doctor\'s SPPA-00 and the old ones are kept', async () => {
    const amended = storage.get(BUCKET + '/' + S80_AMENDED_PATH);
    const out = await utils._fileSentAmendedSppa(CASE_ID, 'sppa-item', amended, SUPER_EMAIL);
    expect(out.myDocuments).toBe(true);
    expect(out.taskDocumentId).toBeTruthy();

    // Practice pack: the amended copy is current, the original is kept as the previous version,
    // and the alternative supervisor's CV is left alone.
    const filed = docRow(out.taskDocumentId);
    expect(filed).toMatchObject({ task_id: 'sppa-pack', case_id: CASE_ID, filename: 'SPPA-00 (amended).pdf', is_current: true, uploaded_by: 'admin_form_edit_sent' });
    expect(decodeData(filed.attachment_url).equals(amended)).toBe(true);
    expect(docRow('doc-sppa').is_current).toBe(false);
    expect(decodeData(docRow('doc-sppa').attachment_url).equals(TEMPLATE)).toBe(true);
    expect(docRow('doc-altcv').is_current).toBe(true);
    expect(docRow('doc-conflict').is_current).toBe(true);

    // Her documents: the slot now holds the amended copy, and what was there is archived first.
    expect(out.archived).toMatch(/^users\/u-fe-1\/form-edit-history\/sppa_00\/.+-original\.pdf$/);
    expect(storage.get(BUCKET + '/' + out.archived).equals(OLD_DELIVERED_SPPA)).toBe(true);
    const ud = db.user_documents.find((d) => d.user_id === GP.userId && d.document_key === 'sppa_00');
    expect(ud.file_name).toBe('SPPA-00 (amended).pdf');
    expect(storage.get(BUCKET + '/' + ud.storage_path).equals(amended)).toBe(true);
    const ev = db.task_timeline.filter((e) => e.title === 'Amended SPPA-00 filed').pop();
    expect(ev).toBeTruthy();
    expect(ev.metadata.archive_path).toBe(out.archived);

    // Editing again still starts from the pinned original, not the filed amended copy.
    const again = await openPdf(S80('sppa-item'));
    expect(again.buf.equals(TEMPLATE)).toBe(true);
  });

  it('an SPPA-00 filed in the doctor\'s documents is always flattened, however it got there', async () => {
    // The fillable template stands in for a form completed in a viewer: all of it is field layer.
    expect((await flatInfo(TEMPLATE)).fields).toBeGreaterThan(100);
    const delivered = await utils.deliverToMyDocuments(GP.userId, CASE_ID, 'sppa_00', 'SPPA-00 Completed.pdf', TEMPLATE, 'application/pdf', { notifyGp: false });
    expect(delivered.stored).toBe(true);
    expect(delivered.flattened).toBeGreaterThan(100);
    const ud = db.user_documents.find((d) => d.user_id === GP.userId && d.document_key === 'sppa_00');
    const stored = storage.get(BUCKET + '/' + ud.storage_path);
    expect(await flatInfo(stored)).toMatchObject({ fields: 0, hasForm: false, widgets: 0 });
    expect(ud.file_size).toBe(stored.length);
    // Any other document is filed exactly as it was given.
    const other = await utils.deliverToMyDocuments(GP.userId, CASE_ID, 'section_g', 'Section G.pdf', FORM_PDF, 'application/pdf', { notifyGp: false });
    expect(other.flattened).toBeUndefined();
    const og = db.user_documents.find((d) => d.user_id === GP.userId && d.document_key === 'section_g');
    expect(storage.get(BUCKET + '/' + og.storage_path).equals(FORM_PDF)).toBe(true);
  });

  it('sending emails the officer the FLATTENED form with the doctor copied in, even if CC was cleared', async () => {
    // A fresh item whose original is a fillable SPPA-00 (as Dr Akkas's was).
    const packDoc = { id: 'doc-sppa-fillable', task_id: 'sppa-pack', case_id: CASE_ID, filename: 'SPPA-00 signed.pdf', mime_type: 'application/pdf', is_current: true, category: 'primary', uploaded_by: 'email_response', attachment_url: dataUrl(TEMPLATE), created_at: stamp() };
    db.task_documents.filter((d) => d.task_id === 'sppa-pack' && d.is_current && d.category !== 'alt_supervisor_cv').forEach((d) => { d.is_current = false; });
    db.task_documents.push(packDoc);
    db.registration_tasks.push({ id: 'sppa-item-send', case_id: CASE_ID, task_type: 'ahpra_action_item', status: 'open', title: 'Amended SPPA-00 with checkboxes ticked', created_at: stamp(),
      metadata: { s80: true, mode: 'team', owner: 'team', kind: 'supervised_practice_plan', officer: { name: 'Meenal Kutte', email: 'meenal.kutte@ahpra.gov.au' }, thread_subject: 'Ahpra: Pending documents' } });
    const saved = await save(S80('sppa-item-send'), [{ name: 'HP_q1-5', value: true }, { name: 'cb_Checklist1', value: true }]);
    expect(saved.status).toBe(200);

    const sent = [];
    utils.setGmailClientForTests({ users: {
      messages: { send: async (req) => { sent.push(req); return { data: { id: 'gm-1', threadId: 'th-1' } }; }, modify: async () => ({ data: {} }) },
      threads: { get: async () => ({ data: {} }), modify: async () => ({ data: {} }) },
      labels: { list: async () => ({ data: { labels: [] } }), create: async () => ({ data: { id: 'L1' } }) }
    } });
    let send;
    try {
      // The RSO emptied the CC box: the doctor is copied in all the same.
      send = await superPost('/api/admin/ahpra/item/officer-reply', { task_id: 'sppa-item-send', to: 'meenal.kutte@ahpra.gov.au', cc: '', subject: 'Re: Ahpra: Pending documents', bodyHtml: 'Dear Meenal,<br>Please find the amended SPPA-00 attached.' });
    } finally { utils.setGmailClientForTests(null); }
    expect(send.status).toBe(200);
    expect(send.body).toMatchObject({ ok: true, sent: true, cc: GP.email });

    expect(sent).toHaveLength(1);
    const raw = Buffer.from(String(sent[0].requestBody.raw).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1');
    expect(raw).toMatch(/^To: meenal\.kutte@ahpra\.gov\.au\r?$/m);
    expect(raw).toMatch(new RegExp('^Cc: ' + GP.email.replace(/\./g, '\\.') + '\\r?$', 'm'));
    expect(raw).toContain('SPPA-00 (amended).pdf');
    // The attachment itself: decode it out of the email and check it has no fillable layer.
    const b64 = raw.split(/filename="?SPPA-00 \(amended\)\.pdf"?/).pop().split(/\r?\n\r?\n/)[1].split(/\r?\n--/)[0].replace(/\s+/g, '');
    const attached = Buffer.from(b64, 'base64');
    expect(attached.slice(0, 5).toString()).toBe('%PDF-');
    const info = await flatInfo(attached);
    expect(info).toMatchObject({ fields: 0, hasForm: false, widgets: 0 });
    expect(info.drawings).toBeGreaterThan(100);

    const t = taskRow('sppa-item-send');
    expect(t.status).toBe('completed');
    expect(t.metadata.upload.status).toBe('approved');
    const out = db.task_messages.filter((m) => m.task_id === 'sppa-item-send' && m.direction === 'outbound').pop();
    expect(out).toMatchObject({ recipient: 'meenal.kutte@ahpra.gov.au', cc: GP.email });
    // And the copy now in the doctor's documents is that same flattened form.
    const ud = db.user_documents.find((d) => d.user_id === GP.userId && d.document_key === 'sppa_00');
    expect(storage.get(BUCKET + '/' + ud.storage_path).equals(attached)).toBe(true);
    // A second click never emails the regulator twice.
    utils.setGmailClientForTests({ users: { messages: { send: async (req) => { sent.push(req); return { data: { id: 'gm-2', threadId: 'th-1' } }; } } } });
    try {
      const again = await superPost('/api/admin/ahpra/item/officer-reply', { task_id: 'sppa-item-send', to: 'meenal.kutte@ahpra.gov.au', bodyHtml: 'again' });
      expect(again.body).toMatchObject({ ok: true, sent: false, already: true });
    } finally { utils.setGmailClientForTests(null); }
    expect(sent).toHaveLength(1);
  });

  it('flattenPdfForSending never throws: a broken PDF comes back unchanged with the reason', async () => {
    const broken = Buffer.from('%PDF-1.7\nnot really a pdf');
    const r = await utils.flattenPdfForSending(broken, 'application/pdf', 'test');
    expect(r.buffer.equals(broken)).toBe(true);
    expect(r.error).toBeTruthy();
    const img = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    expect(await utils.flattenPdfForSending(img, 'image/jpeg', 'test')).toMatchObject({ changed: false, error: null });
  });
});
