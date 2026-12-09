import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// The "Pipeline & money" board (2026-11-26) sits under the Overview. js/* and
// css/* are served immutable, so the tags, the mount point, the loader hook
// and the endpoints have to agree across page, module, stylesheet and server.
const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'pages/ceo-dashboard.html'), 'utf8');
const mod = fs.readFileSync(path.join(ROOT, 'js/ceo-pipeline.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'css/ceo-pipeline.css'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('CEO pipeline board wiring', () => {
  it('loads the module and stylesheet with a cache buster, after the Overview module', () => {
    expect(html).toContain('/js/ceo-pipeline.js?v=20261209c');
    expect(html).toContain('/css/ceo-pipeline.css?v=20261209c');
    expect(html.indexOf('/js/ceo-overview.js?v=')).toBeLessThan(html.indexOf('/js/ceo-pipeline.js?v='));
  });

  // 2026-12-09: the panel opens on #homeRoot, then #pipelineRoot, then the
  // 2026-11-05 Overview inside the "Leads, ads and operations" fold.
  it('mounts in #pipelineRoot between the home section and the folded Overview', () => {
    expect(html).toContain('id="panel-registration"><div id="homeRoot"></div><div id="pipelineRoot"></div><details class="hm-fold" id="hmOpsFold">');
    expect(html).toMatch(/<details class="hm-fold" id="hmOpsFold"><summary class="hm-fold-s"><h2>Leads, ads and operations<\/h2>.*<div id="overviewRoot"><\/div><\/div><\/details><\/div>/);
    expect(mod).toContain("var ROOT_ID = 'pipelineRoot';");
  });

  it('draws three folds that remember what the owner opened, with a list and the original board', () => {
    expect(mod).toContain("foldHtml('doctors', 'All doctors'");
    expect(mod).toContain("foldHtml('money', 'Money coming in'");
    expect(mod).toContain("foldHtml('invoices', 'Invoices'");
    expect(mod).toContain("var FOLD_DEFAULT = { doctors: true, money: false, invoices: false };");
    expect(mod).toContain("localStorage.setItem(UI_KEY, JSON.stringify(state.ui))");
    expect(mod).toContain("el.addEventListener('toggle', onToggle, true);");
    expect(mod).toContain("(view === 'board' ? boardHtml(d) : listHtml(d))");
    // Board cards and list rows share one set of buttons and one form path.
    expect(mod).toContain('function personActs(p)');
    expect(mod).toContain("b.closest('[data-card]')");
  });

  it('publishes its payload and takes clicks from the home section, so the home fetches nothing', () => {
    expect(mod).toContain('window.CeoPipeline = {');
    expect(mod).toContain("var DATA_EVENT = 'gp-ceo-pipeline-data';");
    expect(mod).toContain('document.dispatchEvent(new CustomEvent(DATA_EVENT');
    expect(mod).toContain("var HOME_ID = 'homeRoot';");
    expect(mod).toContain("if (home) home.addEventListener('click', onClick);");
    expect(mod).toContain('holding: function () { return formOpen(); }');
  });

  it('hooks the Overview loader and polls only while the tab is visible', () => {
    expect(mod).toContain('window.loadOverviewTab = function');
    expect(mod).toContain('window.loadPipelineBoard = function');
    expect(mod).toContain("document.visibilityState !== 'visible' || !isActive()");
  });

  it('talks only to endpoints the server serves', () => {
    expect(mod).toContain("'/api/ceo/pipeline'");
    expect(server).toContain("pathname === '/api/ceo/pipeline'");
    expect(mod).toContain("'/api/ceo/pipeline/person'");
    expect(server).toContain("pathname === '/api/ceo/pipeline/person'");
    expect(mod).toContain("'/done'");
    expect(server).toContain('/^\\/api\\/ceo\\/pipeline\\/person\\/([^/]+)\\/done$/');
    expect(mod).toContain("'/api/ceo/pipeline/whatsapp-import'");
    expect(server).toContain("pathname === '/api/ceo/pipeline/whatsapp-import'");
    expect(mod).toContain("'/api/ceo/pipeline/email-find/'");
    expect(server).toContain('/^\\/api\\/ceo\\/pipeline\\/email-find\\/([^/]+)\\/dismiss$/');
    expect(server).toContain('/^\\/api\\/ceo\\/pipeline\\/email-find\\/([^/]+)\\/confirm$/');
    expect(mod).toContain("'/api/ceo/xero/connect'");
    expect(server).toContain("pathname === '/api/ceo/xero/connect'");
    expect(mod).toContain("'/api/ceo/xero/sync'");
    expect(server).toContain("pathname === '/api/ceo/xero/sync'");
    expect(mod).toContain("'/api/ceo/xero/invoice/'");
    expect(mod).toContain("'/owner-status'");
    expect(server).toContain('/^\\/api\\/ceo\\/xero\\/invoice\\/([^/]+)\\/owner-status$/');
    expect(mod).toContain("'/expected-start'");
    expect(server).toContain('/^\\/api\\/ceo\\/pipeline\\/person\\/([^/]+)\\/expected-start$/');
    expect(mod).toContain("'/payment-hold'");
    expect(server).toContain('/^\\/api\\/ceo\\/pipeline\\/person\\/([^/]+)\\/payment-hold$/');
    expect(server).toContain("require('./lib/payment-hold.js')");
    expect(mod).toContain("'/api/ceo/income-expectation'");
    expect(server).toContain("pathname === '/api/ceo/income-expectation'");
  });

  it('draws the income forecast under the money tiles as inline SVG (no chart library)', () => {
    expect(mod).toContain("'Money coming in', null, 'what is owed, when each doctor starts and what that brings in', tilesHtml(d) + forecastHtml(d))");
    expect(mod).toContain('<svg class="pl-fc-svg"');
    expect(css).toContain('.pl-fc-scroll { overflow-x: auto;');
    expect(html).not.toMatch(/chart\.js|chartjs|d3\.v|apexcharts/i);
  });

  it('lists payments on hold under the forecast with an inline form (2026-12-09)', () => {
    expect(mod).toContain("fcDoctors(f) + fcHolds(f)");
    expect(mod).toContain('Payments on hold');
    expect(mod).toContain('Until what happens?');
    expect(mod).toContain('About when? (optional)');
    expect(mod).toContain('Put payment on hold');
    expect(mod).toContain('read from messages, check it');
    for (const act of ['hold-open', 'hold-save', 'hold-remove', 'hold-confirm']) expect(mod).toContain("'" + act + "'");
    // Enter in the form saves it, like the other inline forms.
    expect(mod).toContain('[data-pl-act="hold-save"]');
    // A held invoice is labelled, not "due on hold …".
    expect(mod).toContain("if (i.hold) st = ['on hold', 'amber'];");
    expect(css).toContain('.pl-hold-form');
    // The new wording carries no em or en dashes.
    const holdCode = mod.slice(mod.indexOf('function holdLine'), mod.indexOf('function fcIncomeForm'));
    expect(holdCode.length).toBeGreaterThan(500);
    expect(holdCode).not.toMatch(/[—–]/);
  });

  it('lets the owner name the doctor on an invoice Xero names nobody on, inline (2026-12-09)', () => {
    // Same endpoint family as "Paid outside Xero", served by the board block.
    expect(mod).toContain("var INVOICE_DOCTOR = '/doctor';");
    expect(mod).toContain('OWNER_STATUS + encodeURIComponent(dinv) + INVOICE_DOCTOR');
    expect(server).toContain('/^\\/api\\/ceo\\/xero\\/invoice\\/([^/]+)\\/doctor$/');
    expect(server).toContain("require('./lib/invoice-doctor-resolver.js').handleOwnerInvoiceDoctor(");
    // On invoice rows and on the forecast's lines.
    expect(mod).toContain('var doc = docBits(it, it.invoice_id);');
    expect(mod).toContain("docBits(i, i.id)");
    expect(mod).toContain('Name the doctor');
    expect(mod).toContain('Which doctor is this invoice for?');
    expect(mod).toContain('Or someone not on the board');
    expect(mod).toContain(", check it</span>'");
    expect(mod).toContain("'>named from ' + esc(NAMED_FROM[n.source] || 'messages')");
    expect(mod).toContain("might be ' + esc(n.guess) + ', check");
    for (const act of ['doc-open', 'doc-save', 'doc-confirm', 'doc-clear']) expect(mod).toContain("'" + act + "'");
    // Pick from the board's doctors, or type someone else.
    expect(mod).toContain('<select class="pl-input" name="person_id">');
    expect(mod).toContain('{ person_id: dpick }');
    expect(mod).toContain('{ clear: true }');
    // Enter saves; the form survives the 60 s redraw and a hover over another bar.
    expect(mod).toContain('[data-pl-act="doc-save"]');
    expect(mod).toContain("if (det0 && det0.querySelector('.pl-form')) return;");
    expect(mod).toContain('class="pl-form pl-doc-form"');
    expect(css).toContain('.pl-doc-form');
    // A doctor the reader added gets Confirm / Not this doctor on their card.
    expect(mod).toContain("p.named_from && p.named_from.invoice_id");
    expect(mod).toContain('Not this doctor');
    const docCode = mod.slice(mod.indexOf('var NAMED_FROM'), mod.indexOf('function fcDoctors'));
    expect(docCode.length).toBeGreaterThan(800);
    expect(docCode).not.toMatch(/[—–]/);
  });

  it('never uses browser dialogs', () => {
    expect(stripComments(mod)).not.toMatch(/\b(alert|confirm|prompt)\s*\(/);
  });

  it('says what Confirm really does before it does it', () => {
    expect(mod).toContain('This creates the placement in the app and emails the doctor and practice.');
  });

  it('uses only pl-* classes and none an ad blocker hides', () => {
    const literalAttrs = [...mod.matchAll(/class="([a-z0-9 -]+)"/g)].flatMap((m) => m[1].split(/\s+/));
    const stringLits = [...mod.matchAll(/'(pl-[a-z0-9-]+(?: pl-[a-z0-9-]+)*)'/g)].flatMap((m) => m[1].split(' '));
    const cssClasses = [...stripComments(css).matchAll(/\.([a-z][a-z0-9-]*)/g)].map((m) => m[1]);
    const classes = new Set(literalAttrs.concat(stringLits, cssClasses).filter(Boolean));
    expect(classes.size).toBeGreaterThan(30);
    classes.forEach((c) => {
      expect(/^ad-|-ad$|-ads$|^ads-/.test(c), 'class "' + c + '"').toBe(false);
      expect(/^pl-/.test(c), 'unexpected class "' + c + '"').toBe(true);
    });
  });
});
