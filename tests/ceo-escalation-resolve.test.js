// A resolved escalation must stay resolved (owner, 9 Dec 2026: "items do not
// go away when clicked marked resolved"). The CEO route used to hand every
// task back as 'open'; an overdue one was escalated again by the weekly sweep
// (due_date more than 3 days past) the same day. Static check of the route.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const at = src.indexOf("var ceoEscMatch = pathname.match(/^\\/api\\/ceo\\/escalation\\/");
const route = src.slice(at, at + 4500);

describe('CEO resolve of an escalation', () => {
  it('finds the route', () => { expect(at).toBeGreaterThan(0); });
  it('reads what it needs to decide', () => {
    expect(route).toContain('select=id,case_id,escalated_to,status,title,task_type,due_date');
  });
  it('completes a notification-type task instead of handing it back', () => {
    expect(route).toContain("['whatsapp_help', 'model_update_available'].indexOf(String(escTask.task_type || '')) !== -1");
    expect(route).toContain("escPatch.status = 'completed'; escPatch.completed_at = escNowIso;");
  });
  it('gives any other overdue task a fresh week, so the sweep does not bounce it back', () => {
    expect(route).toContain('escPatch.due_date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);');
    // the sweep's rule this protects against
    expect(src).toContain("'&due_date=lt.' + encodeURIComponent(wsThreeDaysAgo)");
  });
  it('only on resolve: a reply still hands the task back unchanged', () => {
    expect(route).toContain("if (escAction === 'resolve') {");
  });
});
