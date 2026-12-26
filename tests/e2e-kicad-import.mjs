// KiCad のプロジェクトを画面から読み込む E2E（スマホ）
// サンプルを KiCad 一式に書き出して zip にし、プロジェクト一覧の「読込」から選ぶ。中身の確認 → 追加 → 回路図・基板・検査
// 使い方: SERVE=route node tests/e2e-kicad-import.mjs
import { openApp, OUT } from './e2e-lib.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseProject } from '../js/core/project.js';
import { kicadFiles } from '../js/output/kicad.js';
import { makeZip } from '../js/output/zip.js';

const sample = parseProject(fs.readFileSync(new URL('../samples/usb-dac-amp.json', import.meta.url), 'utf8'));
sample.name = 'kicad_demo';
const files = kicadFiles(sample).filter((f) => /\.kicad_(pro|sch|pcb)$/.test(f.name));
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(`${OUT}/kicad_demo.zip`, makeZip(files));
const pcbOnly = files.find((f) => f.name.endsWith('.kicad_pcb'));
fs.writeFileSync(`${OUT}/kicad_demo.kicad_pcb`, pcbOnly.content);

const { page, errors, step, finish } = await openApp({ timeout: 20000 });

await step('zip を選ぶと中身（部品・基板・確かめること）を見せてから追加する', async () => {
  await page.click('#btn-projects');
  await page.locator('#file-import').setInputFiles(`${OUT}/kicad_demo.zip`);
  await page.waitForSelector('#dialog[open]');
  const t = await page.locator('#dialog-body').textContent();
  assert.match(t, /部品 \d+・ネット \d+・回路図 1 枚/);
  assert.match(t, /基板: 60\.0 × 34\.0 mm・4 層/);
  await page.screenshot({ path: `${OUT}/kicad-import-dialog.png` });
  await page.click('#dialog-actions button[value="ok"]');
  await page.waitForFunction(() => window.pocketEDA.state.project?.name === 'kicad_demo');
  const s = await page.evaluate(() => { const p = window.pocketEDA.state.project; return { fps: p.pcb.footprints.length, trk: p.pcb.tracks.length, comps: p.schematic.sheets[0].components.length, nl: !!p.netlist }; });
  assert.equal(s.fps, sample.pcb.footprints.length);
  assert.equal(s.trk, sample.pcb.tracks.length);
  assert.ok(s.comps > s.fps && s.nl);
});

await step('読み込んだ基板を開ける（DRC で未配線なし）', async () => {
  const r = await page.evaluate(async () => {
    const { runDrc } = await import('./js/check/drc.js');
    const p = window.pocketEDA.state.project;
    return runDrc(p, p.pcb).summary;
  });
  assert.equal(r.unrouted, 0);
  await page.locator('#ws-nav button[data-ws="pcb"]').click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/kicad-import-pcb.png` });
});

await step('.kicad_pcb だけでも読める（回路図は基板の接続から作る）', async () => {
  await page.click('#btn-projects');
  await page.locator('#file-import').setInputFiles(`${OUT}/kicad_demo.kicad_pcb`);
  await page.waitForSelector('#dialog[open]');
  const t = await page.locator('#dialog-body').textContent();
  assert.match(t, /基板: 60\.0 × 34\.0 mm/);
  assert.doesNotMatch(t, /回路図 \d+ 枚/);
  await page.click('#dialog-actions button[value=""]');
});

for (const [name, sel] of [['outline-cutout', 'path.edge'], ['keepout', '.keepout'], ['pad-shapes', 'path.pad']]) await step(`長方形でない外形・禁止領域・特殊形状のパッドを描く（${name}）`, async () => {
  if (!(await page.locator('#file-import').count())) await page.click('#btn-projects');
  await page.locator('#file-import').setInputFiles(new URL(`./fixtures/${name}.kicad_pcb`, import.meta.url).pathname);
  await page.waitForSelector('#dialog[open]');
  await page.click('#dialog-actions button[value="ok"]');
  await page.waitForFunction((n) => window.pocketEDA.state.project?.name === n, name);
  await page.locator('#ws-nav button[data-ws="pcb"]').click();
  await page.waitForSelector(`#pcb-content ${sel}`, { state: 'attached' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/kicad-import-${name}.png` });
  await page.evaluate(async () => {
    const { openViewer3d } = await import('./js/view3d/viewer.js');
    const root = document.createElement('div'); root.id = 'v3d-test'; root.style.cssText = 'position:fixed;inset:0;z-index:99;background:#222';
    document.body.append(root);
    const p = window.pocketEDA.state.project;
    await openViewer3d({ root, project: p, pcb: p.pcb, onClose: () => {} });
  });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/kicad-import-${name}-3d.png` });
  await page.evaluate(() => { const r = document.querySelector('#v3d-test'); r._viewer?.close(true); r.remove(); });
});

await step('KiCad でないファイルはわけを出して読まない', async () => {
  fs.writeFileSync(`${OUT}/broken.kicad_pcb`, '(kicad_pcb (version 20221018)');
  // 一覧は開いたまま（前の手順でキャンセルした）
  await page.locator('#file-import').setInputFiles(`${OUT}/broken.kicad_pcb`);
  await page.waitForFunction(() => /読み込めませんでした/.test(document.body.textContent));
});

await step('コンソールエラーなし', async () => {
  assert.deepEqual(errors, []);
});

await finish();
