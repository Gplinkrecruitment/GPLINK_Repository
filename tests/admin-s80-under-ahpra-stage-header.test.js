// Why this file exists (2026-12-03): on Dr Akkas's profile the three AHPRA notice items sat in a
// block ABOVE every stage group, while the "AHPRA Registration" header underneath said "1 task"
// (only the conflict letter). The owner: "they all fall under ahpra registration header". The
// notice items now render inside that group and count in its total.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const html = fs.readFileSync(path.join(process.cwd(), 'pages/admin.html'), 'utf8');
const start = html.indexOf('function renderGpTasksPane(c){');
const pane = html.slice(start, html.indexOf('function ', start + 40000) > -1 ? start + 40000 : undefined);

describe('GP tasks pane: AHPRA notice items live under the AHPRA Registration header', () => {
  it('no longer starts the pane with the notice items floating above the stage groups', () => {
    expect(pane).not.toMatch(/let html=s80Html;/);
    expect(pane).not.toMatch(/\(\(s80Html\+parkedHtml\)\|\|/);
  });

  it('renders them inside the ahpra stage group, right under its header, and counts them', () => {
    expect(pane).toMatch(/const s80Here=\(group\.stage==="ahpra"&&s80Html\)\?s80Count:0;/);
    expect(pane).toMatch(/\(group\.tasks\.length\+s80Here\)\+' task'/);
    expect(pane).toMatch(/html\+='<\/div>';\s*\n\s*if\(s80Here\) html\+=s80Html;/);
  });

  it('gives them their own AHPRA Registration group when no other AHPRA task is open', () => {
    expect(pane).toMatch(/let s80Placed=!s80Html\|\|stageGroups\.some\(g=>g\.stage==="ahpra"\);/);
    expect(pane).toMatch(/if\(!s80Placed&&STAGE_ORDER\.indexOf\(group\.stage\)>ahpraIdx\)\{ html\+=s80StageGroupHtml\(\); s80Placed=true; \}/);
    expect(pane).toMatch(/if\(!s80Placed\) html\+=s80StageGroupHtml\(\);/);
    expect(pane).toMatch(/return \(\(s80StageGroupHtml\(\)\+parkedHtml\)\|\|/);
    expect(pane).toMatch(/<div class="sg-label active">AHPRA Registration<\/div>/);
  });

  it('every inline script in admin.html still parses', () => {
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim());
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) {
      if (/^\s*[{[]/.test(s)) continue; // JSON data blocks
      expect(() => new vm.Script(s)).not.toThrow();
    }
  });
});
