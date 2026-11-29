import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/*
 * "let me delete gp accounts from the app directly from their profile on the
 * dashboard" — owner, 2026-11-29.
 *
 * The CEO's GP file gets a "Delete account" button. It runs the SAME soft
 * delete as the GP's own Account-page button (archiveUserAccount: hidden,
 * signed out everywhere, erased by /api/cron/purge-accounts after 90 days),
 * with two differences pinned here:
 *   1. archived_reason = 'admin_deleted', and sign-in then answers "closed"
 *      instead of offering the GP a self-reinstate prompt;
 *   2. the deleted GP leaves the staff lists that used to keep showing archived
 *      accounts (RSO roster + drilldown, KPI drilldowns, admin case list,
 *      matching pool) — and RSOs → Deleted accounts is where they can still be
 *      opened and reinstated.
 *
 * The archive itself needs Supabase, so the HTTP part of this file proves the
 * route exists and its guards hold (local JSON mode answers 503 at the end of
 * the guard chain); the database-backed paths are pinned in the source.
 */

const ROOT = path.resolve(__dirname, '..');
const serverJs = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const ceoHtml = fs.readFileSync(path.join(ROOT, 'pages/ceo-dashboard.html'), 'utf8');
const accountDeletion = require(path.join(ROOT, 'lib/account-deletion.js'));
const ceoMetrics = require(path.join(ROOT, 'lib/ceo-metrics.js'));

// Slice of server.js from a marker to the next top-level route marker, so a
// pin can't be satisfied by text that lives in some other handler.
function routeBlock(marker) {
  const start = serverJs.indexOf(marker);
  expect(start, 'missing: ' + marker).toBeGreaterThan(-1);
  const next = serverJs.indexOf('\n  if (pathname === ', start + marker.length);
  return serverJs.slice(start, next === -1 ? start + 6000 : next);
}

describe('closed-by-GP-Link rule (lib/account-deletion.js)', () => {
  it('only an archived account with the admin reason is "closed"', () => {
    const { isAdminClosedAccount, ADMIN_DELETED_REASON } = accountDeletion;
    expect(ADMIN_DELETED_REASON).toBe('admin_deleted');
    expect(isAdminClosedAccount({ account_status: 'archived', archived_reason: 'admin_deleted' })).toBe(true);
    // A GP's own delete keeps its self-reinstate prompt.
    expect(isAdminClosedAccount({ account_status: 'archived', archived_reason: 'user_requested' })).toBe(false);
    expect(isAdminClosedAccount({ account_status: 'archived', archived_reason: 'duplicate_account' })).toBe(false);
    expect(isAdminClosedAccount({ account_status: 'archived', archived_reason: null })).toBe(false);
    // Reinstated (active) accounts are never closed, whatever reason lingers.
    expect(isAdminClosedAccount({ account_status: 'active', archived_reason: 'admin_deleted' })).toBe(false);
    expect(isAdminClosedAccount(null)).toBe(false);
    expect(isAdminClosedAccount(undefined)).toBe(false);
  });

  it('tells the GP where to go, in plain words', () => {
    expect(accountDeletion.ADMIN_CLOSED_SIGNIN_MESSAGE).toMatch(/closed/i);
    expect(accountDeletion.ADMIN_CLOSED_SIGNIN_MESSAGE).toContain('hello@mygplink.com.au');
  });
});

describe('filterActiveCases excludeUserIds (lib/ceo-metrics.js)', () => {
  const NOW = Date.parse('2026-11-29T00:00:00Z');
  const fresh = '2026-11-20T00:00:00Z';
  const cases = [
    { id: 'c1', user_id: 'u-live', status: 'active', updated_at: fresh },
    { id: 'c2', user_id: 'u-deleted', status: 'active', updated_at: fresh },
    { id: 'c3', user_id: 'u-withdrawn', status: 'withdrawn', updated_at: fresh },
    { id: 'c4', user_id: null, status: 'active', updated_at: fresh }
  ];

  it('drops the excluded (deleted) accounts — Set or array', () => {
    const viaSet = ceoMetrics.filterActiveCases(cases, { nowMs: NOW, excludeUserIds: new Set(['u-deleted']) });
    expect(viaSet.map((c) => c.id)).toEqual(['c1', 'c4']);
    const viaArray = ceoMetrics.filterActiveCases(cases, { nowMs: NOW, excludeUserIds: ['u-deleted'] });
    expect(viaArray.map((c) => c.id)).toEqual(['c1', 'c4']);
  });

  it('behaves exactly as before when nothing is excluded', () => {
    const before = ceoMetrics.filterActiveCases(cases, { nowMs: NOW });
    expect(before.map((c) => c.id)).toEqual(['c1', 'c2', 'c4']);
    expect(ceoMetrics.filterActiveCases(cases, { nowMs: NOW, excludeUserIds: new Set() }).map((c) => c.id))
      .toEqual(['c1', 'c2', 'c4']);
  });
});

describe('server: delete endpoint and the closed-account sign-in rule (source)', () => {
  it('the delete route is CEO-only, typed-DELETE, refuses staff, and signs the GP out everywhere', () => {
    const block = routeBlock("if (pathname === '/api/admin/accounts/delete' && req.method === 'POST')");
    expect(block).toContain('requireSuperAdminSession(req, res)');
    expect(block).toMatch(/confirm[^\n]*toUpperCase\(\) !== 'DELETE'/);
    expect(block).toContain('getAdminUserIdSet()');
    expect(block).toContain('staff account');
    expect(block).toContain('archiveUserAccount(delUserId, ADMIN_DELETED_REASON)');
    // The write is read back: a failed PATCH must answer 502, not "deleted",
    // and only a confirmed delete signs the GP out.
    const verify = block.indexOf('if (!isAdminClosedAccount(delAfter))');
    expect(verify).toBeGreaterThan(block.indexOf('archiveUserAccount(delUserId'));
    expect(verify).toBeLessThan(block.indexOf('revokeAllRefreshTokensForEmail(delEmail)'));
    expect(block).toContain('revokeAllRefreshTokensForEmail(delEmail)');
    expect(block).toContain('bumpSessionEpoch(delEmail)');
    expect(block).toContain("_logCaseEvent(");
    // No CEO task paging the CEO about their own action.
    expect(block).not.toContain('createAccountDeletionCeoTask');
  });

  it('both sign-in paths refuse a closed account BEFORE offering the reinstate prompt', () => {
    const marker = 'const archStatus = await getAccountArchiveStatus(';
    let from = 0; let seen = 0;
    for (;;) {
      const i = serverJs.indexOf(marker, from);
      if (i === -1) break;
      const window = serverJs.slice(i, i + 900);
      const closed = window.indexOf('isAdminClosedAccount(archStatus)');
      const prompt = window.indexOf('createReinstateToken(');
      expect(closed, 'sign-in path without the closed check').toBeGreaterThan(-1);
      expect(closed).toBeLessThan(prompt);
      seen++;
      from = i + marker.length;
    }
    expect(seen).toBe(2); // password + OAuth/session login
  });

  it('a reinstate token cannot reopen an account the CEO closed', () => {
    const block = routeBlock("if (pathname === '/api/account/reinstate' && req.method === 'POST')");
    const closed = block.indexOf('isAdminClosedAccount(st)');
    expect(closed).toBeGreaterThan(-1);
    expect(closed).toBeLessThan(block.indexOf('reinstateUserAccount(st.user_id)'));
  });

  it('the archive lookup reads archived_reason (the closed check depends on it)', () => {
    expect(serverJs).toMatch(/const sel = 'select=user_id,email,first_name,last_name,account_status,archived_at,purge_after,archived_reason'/);
  });

  it('the GP file feed tells the dashboard whether the account is deleted', () => {
    const block = routeBlock("if (pathname === '/api/admin/case' && req.method === 'GET')");
    expect(block).toContain('account_status,archived_at,purge_after,archived_reason');
    expect(block).toContain('regCase.gp_account_status');
    expect(block).toContain('regCase.gp_deleted_by_admin');
  });

  it('the archived list carries who deleted it and the case to open', () => {
    const block = routeBlock("if (pathname === '/api/admin/accounts/archived' && req.method === 'GET')");
    expect(block).toContain('deletedByAdmin');
    expect(block).toContain('caseId: caseByUser[row.user_id]');
  });
});

describe('server: deleted GPs leave the staff lists (source)', () => {
  it('RSO roster, RSO drilldown and KPI drilldowns exclude archived accounts', () => {
    const rsos = routeBlock("if (pathname === '/api/ceo/rsos'");
    expect(rsos).toContain("select=id,user_id,assigned_rso,status");
    expect(rsos).toContain('excludeUserIds: await loadArchivedUserIdSet()');
    expect(serverJs).toMatch(/var sumActive = ceoMetrics\.filterActiveCases\(sumAllCases, \{[^}]*excludeUserIds: await loadArchivedUserIdSet\(\)/);
    expect(serverJs).toContain('var dArchivedIds = await loadArchivedUserIdSet();');
    expect((serverJs.match(/excludeUserIds: dArchivedIds/g) || []).length).toBe(3);
  });

  it('the admin case list skips archived accounts', () => {
    const block = routeBlock("if (pathname === '/api/admin/cases' && req.method === 'GET')");
    expect(block).toContain('phone_number,account_status&user_id=in.');
    expect(block).toContain("if (p.account_status === 'archived') continue;");
  });

  it('the matching pool drops archived accounts', () => {
    const start = serverJs.indexOf('async function atsListCandidateUserIds()');
    const fn = serverJs.slice(start, start + 900);
    expect(fn).toContain('loadArchivedUserIdSet()');
    expect(fn).toContain('!archivedIds.has(String(uid))');
  });
});

describe('CEO dashboard: Delete account on the GP file (source)', () => {
  it('the GP file has a Delete account button, only on a live account', () => {
    expect(ceoHtml).toContain("if (gpUserId && !gpAccountDeleted) html += '<button class=\"btn btn-red\" id=\"gpDeleteAccountBtn\" onclick=\"openDeleteAccountModal(");
    expect(ceoHtml).toContain("var gpAccountDeleted = cs.gp_account_status === 'archived';");
  });

  it('the modal posts a typed DELETE and only ids travel through onclick', () => {
    expect(ceoHtml).toContain("apiFetch('/api/admin/accounts/delete', { method: 'POST', body: { userId: userId, confirm: 'DELETE' } })");
    expect(ceoHtml).toContain("btn.disabled = String(inp.value || '').trim().toUpperCase() !== 'DELETE';");
    // openDeleteAccountModal(caseId, userId) — no name argument (esc() does not escape quotes).
    expect(ceoHtml).toMatch(/function openDeleteAccountModal\(caseId, userId\)/);
    expect(ceoHtml).toMatch(/function openReinstateAccountModal\(userId\)/);
  });

  it('a deleted file shows the banner with Reinstate, and the RSO tab lists deleted accounts', () => {
    expect(ceoHtml).toContain('<span class="cgd-label">Account deleted</span>');
    expect(ceoHtml).toContain("apiFetch('/api/admin/accounts/reinstate', { method: 'POST', body: { userId: userId } })");
    expect(ceoHtml).toContain('onclick="openDeletedAccounts()">Deleted accounts</button>');
    expect(ceoHtml).toContain("apiFetch('/api/admin/accounts/archived')");
    // A file opened from that list goes back to it, not to an RSO.
    expect(ceoHtml).toContain("if (rsoId === GP_FILE_FROM_DELETED) {");
  });

  it('after a change the open file is repainted from the network, not the cache', () => {
    expect(ceoHtml).toContain("gpSwrDrop('/api/admin/case?id=' + encodeURIComponent(caseId));");
  });
});

describe('Candidate profile (Candidates tab): Delete account (source)', () => {
  // Owner screenshot 2026-11-29 ("where is the button"): the profile the owner
  // opens is the ATS candidate profile, not the RSO GP file — it needs the
  // button too, next to "Open RSO file".
  const candJs = fs.readFileSync(path.join(ROOT, 'js/ceo-ats-candidates.js'), 'utf8');

  it('the profile header has Delete account (CEO only), or Reinstate once deleted', () => {
    const head = candJs.slice(candJs.indexOf('id="ats-cand-rsofile"'), candJs.indexOf('id="ats-cand-rsofile"') + 900);
    expect(head).toContain('id="ats-cand-delete">Delete account</button>');
    expect(head).toContain('id="ats-cand-reinstate">Reinstate account</button>');
    // Inside the consultant guard: consultants (ATS-only) never see it.
    const guard = candJs.lastIndexOf('(ATS.isConsultant && ATS.isConsultant() ? \'\' :', candJs.indexOf('id="ats-cand-delete"'));
    expect(guard).toBeGreaterThan(-1);
    expect(candJs.indexOf('id="ats-cand-delete"') - guard).toBeLessThan(1200);
  });

  it('typed DELETE posts to the delete route, then returns to the list', () => {
    expect(candJs).toContain("ATS.api('/api/admin/accounts/delete', { method: 'POST', body: { userId: c.user_id, confirm: 'DELETE' } })");
    expect(candJs).toContain("return String((input && input.value) || '').trim().toUpperCase() === 'DELETE';");
    expect(candJs).toContain("window.__gpSwr.invalidate('/api/ceo/candidates')");
    expect(candJs).toContain("ATS.api('/api/admin/accounts/reinstate', { method: 'POST', body: { userId: c.user_id } })");
  });

  it('a deleted account reads "Deleted", not "Active"', () => {
    expect(candJs).toContain("if (s === 'archived') return '<span class=\"ats-pill red\">Deleted</span>';");
    // …which needs the server to report it from user_profiles (archiving
    // never touches user_state, which this field used to read alone).
    expect(serverJs).toContain("account_status: prof.account_status === 'archived' ? 'archived' : (state.account_status || 'active'),");
    expect(serverJs).toContain('archived_at: facts.archived_at || null, purge_after: facts.purge_after || null, deleted_by_admin: !!facts.deleted_by_admin,');
  });

  it('the dashboard loads the new candidates script (cache-buster bumped)', () => {
    expect(ceoHtml).toContain('<script src="/js/ceo-ats-candidates.js?v=20261129a"></script>');
    expect(ceoHtml).not.toContain('ceo-ats-candidates.js?v=20261127a');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// RUNTIME: boot the server against a local JSON db and drive the new route.
// ─────────────────────────────────────────────────────────────────────────────
const RUN_ID = crypto.randomBytes(4).toString('hex');
const SUPER_HOST = 'ceo-delete-test.local';
const DB_PATH = `/tmp/gplink-admin-delete-${RUN_ID}.json`;
let server;
let addrPort;

function base64UrlEncode(input) {
  return Buffer.from(String(input), 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function adminCookie(email, adminRole) {
  const payload = base64UrlEncode(JSON.stringify({
    userProfile: { email, adminRole },
    expiresAt: Date.now() + 60 * 60 * 1000
  }));
  const sig = crypto.createHmac('sha512', process.env.AUTH_SECRET).update(payload).digest('hex');
  return `gp_admin_session=${encodeURIComponent(`${payload}.${sig}`)}`;
}
function request(method, urlPath, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Host: SUPER_HOST };
    if (cookie) headers.Cookie = cookie;
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    const req = http.request({ host: '127.0.0.1', port: addrPort, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* keep raw */ }
        resolve({ status: res.statusCode, raw, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

beforeAll(async () => {
  process.env.AGENT_SKIP_DOTENV = 'true';
  process.env.NODE_ENV = 'test';
  process.env.AUTH_DISABLED = 'false';
  process.env.AUTH_SECRET = 'test-secret-admin-delete-' + RUN_ID;
  process.env.REQUIRE_SUPABASE_DB = 'false';
  process.env.SUPABASE_URL = '';
  process.env.SUPABASE_SERVICE_ROLE_KEY = '';
  process.env.SUPABASE_PUBLISHABLE_KEY = '';
  process.env.ENFORCE_SAME_ORIGIN = 'false';
  process.env.DB_FILE_PATH = DB_PATH;
  process.env.SUPER_ADMIN_ALLOWED_HOSTS = SUPER_HOST;
  process.env.SUPER_ADMIN_EMAILS = 'super@gplink-test.local';
  process.env.ADMIN_EMAILS = 'rso@gplink-test.local';
  delete process.env.RESEND_API_KEY;
  fs.writeFileSync(DB_PATH, JSON.stringify({}));
  const { createServer } = await import('../server.js');
  server = createServer();
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => { addrPort = server.address().port; resolve(); });
  });
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { fs.unlinkSync(DB_PATH); } catch { /* already gone */ }
});

describe('POST /api/admin/accounts/delete (runtime guards)', () => {
  const BODY = { userId: '00000000-0000-4000-8000-000000000001', confirm: 'DELETE' };

  it('refuses anyone not signed in', async () => {
    const r = await request('POST', '/api/admin/accounts/delete', { body: BODY });
    expect([401, 403]).toContain(r.status);
    expect(r.body && r.body.ok).toBe(false);
  });

  it('refuses an RSO (admin) — deleting accounts is CEO-only', async () => {
    const r = await request('POST', '/api/admin/accounts/delete', {
      cookie: adminCookie('rso@gplink-test.local', 'admin'), body: BODY
    });
    expect(r.status).toBe(403);
  });

  it('requires DELETE to be typed', async () => {
    const r = await request('POST', '/api/admin/accounts/delete', {
      cookie: adminCookie('super@gplink-test.local', 'super_admin'),
      body: { userId: BODY.userId, confirm: 'delete it' }
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/DELETE/);
  });

  it('requires a userId', async () => {
    const r = await request('POST', '/api/admin/accounts/delete', {
      cookie: adminCookie('super@gplink-test.local', 'super_admin'), body: { confirm: 'delete' }
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/userId/);
  });

  it('passes every guard and stops only at "no database" in local mode', async () => {
    const r = await request('POST', '/api/admin/accounts/delete', {
      cookie: adminCookie('super@gplink-test.local', 'super_admin'), body: BODY
    });
    expect(r.status).toBe(503);
    expect(r.body.ok).toBe(false);
  });
});
