import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// The top of the CEO Overview tab (2026-12-09): one sentence, "Do today",
// Money, Doctors, "Is everything running?". js/ceo-home.js is a VIEW over
// js/ceo-overview.js and js/ceo-pipeline.js: it must add no requests (see the
// DB-load handover), and its buttons must run the two modules' own handlers.
// Static wiring checks, in the style of tests/ceo-pipeline-wiring.test.js.
const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'pages/ceo-dashboard.html'), 'utf8');
const mod = fs.readFileSync(path.join(ROOT, 'js/ceo-home.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'css/ceo-home.css'), 'utf8');
const overview = fs.readFileSync(path.join(ROOT, 'js/ceo-overview.js'), 'utf8');
const pipeline = fs.readFileSync(path.join(ROOT, 'js/ceo-pipeline.js'), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const code = stripComments(mod);

describe('CEO Overview home section wiring', () => {
  it('loads the module and stylesheet with a cache buster, after both modules it reads from', () => {
    expect(html).toContain('<script src="/js/ceo-home.js?v=20261210a"></script>');
    expect(html).toContain('<link rel="stylesheet" href="/css/ceo-home.css?v=20261209c" />');
    const i = (s) => html.indexOf(s);
    expect(i('/js/ceo-overview.js?v=')).toBeGreaterThan(-1);
    expect(i('/js/ceo-overview.js?v=')).toBeLessThan(i('/js/ceo-pipeline.js?v='));
    expect(i('/js/ceo-pipeline.js?v=')).toBeLessThan(i('/js/ceo-home.js?v='));
    // The modules it depends on were re-served under a new version with it.
    expect(html).toContain('/js/ceo-overview.js?v=20261210a');
    expect(html).toContain('/js/ceo-pipeline.js?v=20261212b');
  });

  it('mounts first in the Overview panel, above the pipeline folds and the folded Overview', () => {
    const i = (s) => html.indexOf(s);
    expect(i('id="homeRoot"')).toBeGreaterThan(i('id="panel-registration"'));
    expect(i('id="homeRoot"')).toBeLessThan(i('id="pipelineRoot"'));
    expect(i('id="pipelineRoot"')).toBeLessThan(i('id="hmOpsFold"'));
    expect(i('id="hmOpsFold"')).toBeLessThan(i('id="overviewRoot"'));
    expect(html).toContain('<span class="hm-fold-hint">ad spend, lead funnel, Hayley, consults, registration, sign-ups</span>');
    expect(mod).toContain("var ROOT_ID = 'homeRoot';");
    expect(mod).toContain("var OPS_ID = 'hmOpsFold';");
  });

  it('makes no requests and runs no timers of its own', () => {
    expect(code).not.toMatch(/\bfetch\s*\(/);
    expect(code).not.toMatch(/XMLHttpRequest|sendBeacon|EventSource|WebSocket/);
    expect(code).not.toMatch(/ATS\.api|\.swr\s*\(/);
    expect(code).not.toMatch(/setInterval\s*\(/);
    expect(code).not.toMatch(/['"`]\/api\//);
  });

  it('redraws from the two modules, on the events they publish', () => {
    expect(mod).toContain("var OVERVIEW_EVENT = 'gp-ceo-overview-data';");
    expect(mod).toContain("var PIPELINE_EVENT = 'gp-ceo-pipeline-data';");
    expect(mod).toContain('document.addEventListener(OVERVIEW_EVENT, draw);');
    expect(mod).toContain('document.addEventListener(PIPELINE_EVENT, draw);');
    expect(overview).toContain("'gp-ceo-overview-data'");
    expect(pipeline).toContain("'gp-ceo-pipeline-data'");
    expect(mod).toContain('window.CeoOverview');
    expect(mod).toContain('window.CeoPipeline');
    // An open form further down holds the board's redraw; the home holds too.
    expect(mod).toContain('pl.holding()');
  });

  it('gives its buttons the attributes the owning modules already handle, and both modules listen on #homeRoot', () => {
    expect(mod).toContain('data-ov-act="');
    expect(mod).toContain('data-pl-act="');
    ['open', 'done-open', 'find-confirm', 'find-dismiss', 'owner-open'].forEach((a) => {
      expect(mod, 'home uses pipeline action ' + a).toContain("'" + a + "'");
      expect(pipeline, 'pipeline handles ' + a).toContain("act === '" + a + "'");
    });
    expect(mod).toContain('data-pl-act="retry"');
    expect(mod).toContain('data-ov-act="retry"');
    expect(overview).toContain("document.getElementById('homeRoot')");
    expect(overview).toContain("home.addEventListener('click', onAction);");
    expect(pipeline).toContain("if (home) home.addEventListener('click', onClick);");
    // The Overview hands over its rows and status boxes as data, buttons included.
    expect(overview).toContain('needs: function ()');
    expect(overview).toContain('status: function ()');
    expect(mod).toContain('ov.needs()');
    expect(mod).toContain('OV().status()');
  });

  it('never lists Halekulani (the family practice) as something to chase, but still labels it in the money', () => {
    expect(mod).toContain('var FAMILY_RE = /halekulani/i;');
    expect(mod).toContain("return INVOICE_STATES.indexOf(i.state) !== -1 && !isFamily(d, i);");
    expect(mod).toContain("var INVOICE_STATES = ['overdue', 'decide', 'check', 'not_invoiced'];");
    expect(mod).toContain('(all Halekulani)');
  });

  it('shows the four headings and the plain-words states', () => {
    ['Do today', 'Money', 'Doctors', 'Is everything running?', 'Stuck, nudge when you can', 'Nothing is waiting on you right now.',
      'Green means leave it alone.', 'owed to you or on its way', 'Could not load this part', 'See the detail', 'Connect Xero'].forEach((t) => {
      expect(mod, 'missing "' + t + '"').toContain(t);
    });
    // Owner-facing copy: no em dashes, and the caller is never "Hazel".
    expect(code).not.toContain('—');
    expect(code).not.toMatch(/hazel/i);
  });

  it('never uses browser dialogs', () => {
    expect(code).not.toMatch(/\b(alert|confirm|prompt)\s*\(/);
  });

  it('uses only hm-* classes and ids, none a blocker hides', () => {
    const literalAttrs = [...mod.matchAll(/class="([a-z0-9 -]+)["']/g)].flatMap((m) => m[1].trim().split(/\s+/));
    const stringLits = [...mod.matchAll(/'( ?hm-[a-z0-9-]+(?: hm-[a-z0-9-]+)*)'/g)].flatMap((m) => m[1].trim().split(' '));
    const cssClasses = [...stripComments(css).matchAll(/\.([a-z][a-z0-9-]*)/g)].map((m) => m[1]);
    const pageClasses = [...html.matchAll(/class="(hm-[a-z0-9 -]+)"/g)].flatMap((m) => m[1].split(/\s+/));
    const classes = new Set(literalAttrs.concat(stringLits, cssClasses, pageClasses).filter(Boolean));
    expect(classes.size).toBeGreaterThan(40);
    classes.forEach((c) => {
      expect(/^hm-/.test(c), 'unexpected class "' + c + '"').toBe(true);
      expect(/(^|-)ads?(-|$)/.test(c), 'class "' + c + '" would be hidden by a blocker').toBe(false);
      expect(/ad-|ads-/.test(c), 'class "' + c + '" contains ad-').toBe(false);
    });
    expect(mod).not.toMatch(/class="[^"]*(^|\s|')(ad|ads)-/);
    const ids = [...css.matchAll(/#([A-Za-z][\w-]*)/g)].map((m) => m[1]).filter((x) => !/^[0-9a-f]{3,8}$/i.test(x));
    ids.forEach((id) => expect(/ad-|ads-/i.test(id), 'id "' + id + '"').toBe(false));
  });

  it('the stylesheet styles what the module draws and reuses the page tokens', () => {
    ['hm-top', 'hm-brief', 'hm-grid', 'hm-rail', 'hm-card', 'hm-row', 'hm-dot', 'hm-btn', 'hm-big', 'hm-stack', 'hm-legend', 'hm-months',
      'hm-stage', 'hm-sys', 'hm-part', 'hm-skel', 'hm-fold', 'hm-fold-s', 'hm-fold-b'].forEach((c) => {
      expect(css, 'missing .' + c).toMatch(new RegExp('\\.' + c + '[ :.,>\\[{]'));
    });
    expect(css).not.toMatch(/:root\s*\{/);
    expect(css).toContain('var(--panel)');
    expect(css).toContain(':focus-visible');
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toMatch(/@media \(max-width: 640px\)/);
  });
});
