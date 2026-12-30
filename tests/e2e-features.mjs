// 0.33.0 の機能の実ブラウザE2E（スマホ）: コピーと貼り付け・シート・強調・層の表示・測る・探す・整列・全体の保存・図面
import { openApp, OUT } from './e2e-lib.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const { page, step, ws, finish } = await openApp({ timeout: 15000 });
const ctx = (a) => page.locator(`#ctxbar [data-ctx="${a}"]`).click(), pctx = (a) => page.locator(`#ctxbar [data-pctx="${a}"]`).click();
// ダイアログの後の処理は、閉じた後に非同期で走る
const settle = () => page.waitForTimeout(150);
const key = (k) => page.locator(`#dialog-body [data-key="${k}"]`).click().then(settle);
const btn = (v) => page.locator(`#dialog-actions button[value="${v}"]`).click().then(settle);
const S = (f, a) => page.evaluate(f, a);
const count = () => S(() => window.pocketEDA.state.project.schematic.sheets.map((s) => [s.components.length, s.wires.length]));

// R1 — R2（配線 1 本）
await S(async () => {
  const m = await import('./js/schematic/model.js'), c = await import('./js/schematic/connectivity.js'), app = window.pocketEDA;
  app.editSchematic(() => {
    const s = app.state.project.schematic.sheets[0];
    m.addComponent(s, 'resistor', 0, 0); m.addComponent(s, 'resistor', 12, 3);
    const p = c.pinPositions(s); m.addWirePath(s, m.routeL(p[1], p[2]));
  }, '準備');
  app.state.editor.state.sel = new Set(app.state.project.schematic.sheets[0].components.map((x) => `c:${x.id}`)); app.state.editor.render();
});

await step('回路図: そろえると配線が付いてくる。コピー → 貼り付けで番号が続き、置いたものが選ばれる', async () => {
  await ctx('align'); await key('vcenter');
  assert.equal(await S(() => new Set(window.pocketEDA.state.project.schematic.sheets[0].components.map((c) => c.y)).size), 1);
  assert.equal(await S(async () => window.pocketEDA.state.editor.connectivity().nets.filter((n) => n.pins.length === 2).length), 1, '配線は切れない');
  await S(() => { const e = window.pocketEDA.state.editor, s = window.pocketEDA.state.project.schematic.sheets[0]; e.state.sel = new Set([...s.components.map((c) => `c:${c.id}`), ...s.wires.map((w) => `w:${w.id}`)]); e.render(); });
  await page.screenshot({ path: `${OUT}/feat-sel.png` });
  await ctx('copy'); await ctx('paste');
  const r = await S(() => { const a = window.pocketEDA.state, s = a.project.schematic.sheets[0]; return { refs: s.components.map((c) => c.ref), sel: a.editor.state.sel.size, nets: a.editor.connectivity().nets.filter((n) => n.pins.length === 2).length }; });
  assert.deepEqual(r.refs, ['R1', 'R2', 'R3', 'R4']); assert.ok(r.sel >= 3); assert.equal(r.nets, 2);
});

await step('シート: 追加・貼り付け・移す・元に戻す・削除', async () => {
  await ctx('clear'); await ctx('sheets'); await key('add');
  await page.fill('#dlg-input', '電源'); await btn('ok');
  await page.waitForFunction(() => window.pocketEDA.state.sheet === 1);
  assert.match(await page.locator('[data-ctx="sheets"]').textContent(), /2\/2 電源/);
  await ctx('paste');
  assert.equal((await count())[1][0], 2);
  assert.deepEqual(await S(() => window.pocketEDA.state.project.schematic.sheets[1].components.map((c) => c.ref)), ['R5', 'R6'], '番号はシートをまたいで続く');
  await ctx('toSheet'); await key('0');
  assert.deepEqual((await count()).map((c) => c[0]), [6, 0]); assert.equal(await S(() => window.pocketEDA.state.sheet), 0);
  await page.click('#btn-undo');
  assert.deepEqual((await count()).map((c) => c[0]), [4, 2]);
  await S(() => window.pocketEDA.state.editor.reannotate());
  await ctx('sheets'); await key('go1'); await page.screenshot({ path: `${OUT}/feat-sheet.png` });
});

await step('検査: 2 枚目のエラーの「表示」で 2 枚目が開く', async () => {
  await S(() => { const a = window.pocketEDA; a.editSchematic(() => { a.state.project.schematic.sheets[1].components[0].ref = 'R1'; }, 'x'); a.state.sheet = 0; });
  await ws('check'); await page.click('[data-run="erc"]'); await page.waitForSelector('[data-run-all]:not([disabled])');
  const row = page.locator('#check-view li', { hasText: '重複' }).locator('[data-jump]').first(); await row.click();
  const r = await S(() => { const s = window.pocketEDA.state; return { sheet: s.sheet, m: s.marker, c: s.project.schematic.sheets[1].components[0] }; });
  assert.equal(r.sheet, 1); assert.deepEqual([r.m.x, r.m.y], [r.c.x, r.c.y]);
  await page.click('#btn-undo'); await ctx('sheets'); await key('del'); await btn('ok');
  assert.equal((await count()).length, 1);
});

await step('探す・強調: 部品を選んで中央へ、ネットは回路図と PCB の両方で強調', async () => {
  await S(() => window.pocketEDA.openSample('mini-usb-dac'));
  await ctx('find'); await page.fill('#find-q', 'pcm51'); await page.keyboard.press('Enter'); await settle();
  const sel = await S(() => { const s = window.pocketEDA.state; return s.project.schematic.sheets[0].components.find((c) => s.editor.state.sel.has(`c:${c.id}`))?.props.value; });
  assert.match(sel, /PCM51/);
  await ctx('clear'); await ctx('find'); await page.fill('#find-q', 'gnd'); await page.locator('#find-list button:not([hidden])', { hasText: 'ネット' }).first().click(); await settle();
  assert.ok(await page.locator('#content .hl-marks circle').count() > 5); await page.screenshot({ path: `${OUT}/feat-hl-sch.png` });
  await ws('pcb'); await page.waitForSelector('#pcb-content .hl-on .pad.hl'); await page.screenshot({ path: `${OUT}/feat-hl-pcb.png` });
  await pctx('hlOff'); assert.equal(await page.locator('#pcb-content .hl-on').count(), 0);
});

await step('PCB: 層を隠すと描かれず選べない。作業層だけ・全部出す', async () => {
  await pctx('view'); await page.screenshot({ path: `${OUT}/feat-view.png` });
  await page.uncheck('#dialog-body [name="B.Cu"]'); await btn('ok');
  assert.equal(await page.locator('#pcb-content .track.bcu').count(), 0); assert.ok(await page.locator('#pcb-content .track.fcu').count() > 10);
  await pctx('view'); await btn('solo');
  assert.equal(await page.locator('#pcb-content .cu-layer').count(), 1);
  await pctx('layer'); assert.equal(await page.locator('#pcb-content .cu-layer').count(), 2, '切り替えた先の層は出る');
  await pctx('view'); await btn('all'); assert.equal(await page.locator('#pcb-content .cu-layer').count(), 4);
});

await step('PCB: 基板の角から角を測ると基板の大きさになる', async () => {
  await pctx('measure');
  const pt = await S(() => { const s = window.pocketEDA.state, o = s.project.pcb.outline, r = document.querySelector('#canvas').getBoundingClientRect(), v = s.pcbVp; return [[o.x, o.y], [o.x + o.w, o.y + o.h]].map(([x, y]) => [r.left + (x / 1e6 - v.x) * v.scale, r.top + (y / 1e6 - v.y) * v.scale, o.w / 1e6, o.h / 1e6]); });
  for (const [x, y] of pt) { await page.mouse.click(x + 2, y + 2); await page.waitForTimeout(350); }
  const t = await page.locator('#ctxbar .chip-info').first().textContent();
  assert.ok(t.includes(Math.hypot(pt[0][2], pt[0][3]).toFixed(3)), t); await page.screenshot({ path: `${OUT}/feat-measure.png` });
  assert.ok(await S(() => window.pocketEDA.back())); assert.equal(await page.locator('.measure').count(), 0);
});

await step('PCB: 配線のコピー・貼り付けと、部品の整列', async () => {
  const n = await S(() => { const s = window.pocketEDA.state; s.pcbEditor.state.sel = new Set(s.project.pcb.tracks.slice(0, 3).map((t) => `t:${t.id}`)); s.pcbEditor.render(); return s.project.pcb.tracks.length; });
  await pctx('copy'); await pctx('paste');
  assert.equal(await S(() => window.pocketEDA.state.project.pcb.tracks.length), n + 3); await page.click('#btn-undo');
  await S(() => { const s = window.pocketEDA.state; s.project.pcb.footprints.forEach((f) => { f.locked = false; }); s.pcbEditor.state.sel = new Set(s.project.pcb.footprints.slice(0, 3).map((t) => `f:${t.id}`)); s.pcbEditor.render(); });
  await pctx('align'); await key('left');
  const x = await S(async () => { const m = await import('./js/pcb/model.js'); return window.pocketEDA.state.project.pcb.footprints.slice(0, 3).map((f) => m.fpBox(f).x0); });
  assert.ok(Math.max(...x) - Math.min(...x) < 1e-5, String(x)); await page.click('#btn-undo');
});

const grab = async (go) => { const [d] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), go()]); const f = `${OUT}/${d.suggestedFilename()}`; await d.saveAs(f); return f; };
await step('図面: PDF（回路図・組立図・4 層）と PNG', async () => {
  const open = async () => { await page.click('#btn-menu'); await page.click('#menu [data-act="print"]'); };
  await open();
  const f = await grab(() => btn('pdf')); fs.copyFileSync(f, `${OUT}/feat.pdf`);
  const s = fs.readFileSync(f).toString('latin1'); assert.match(s, /\/Count [67]\b/); assert.ok(s.startsWith('%PDF-1.4'));
  await open(); await page.uncheck('#dialog-body [name="pcb"]');
  const g = await grab(() => btn('png')); assert.equal(fs.readFileSync(g).readUInt32BE(0), 0x89504e47); fs.copyFileSync(g, `${OUT}/feat.png`);
});

await step('全体の保存 → 消して、戻す。変えたものはコピーで追加できる', async () => {
  await page.click('#btn-projects');
  const zip = await grab(() => page.click('#btn-backup-all'));
  const before = await S(async () => (await window.pocketEDA.store.listProjects()).map((p) => p.name).sort());
  await S(async () => { const a = window.pocketEDA; const l = await a.store.listProjects(); await a.store.deleteProject(l.find((p) => p.id !== a.state.project.id).id); a.mutateProject((p) => { p.note = 1; }); await a.state.saver.flush(); });
  await page.setInputFiles('#file-import', zip);
  await page.waitForFunction(() => document.querySelector('#dialog').open && /バックアップから戻す/.test(document.querySelector('#dialog-title').textContent));
  assert.match(await page.locator('#dialog-body').textContent(), /無いもの: 1 件.*違うもの: 1 件/s); await page.screenshot({ path: `${OUT}/feat-restore.png` });
  await btn('copy'); await page.waitForFunction(() => /戻しました/.test(document.querySelector('#toast').textContent));
  const after = await S(async () => (await window.pocketEDA.store.listProjects()).map((p) => p.name).sort());
  assert.equal(after.length, before.length + 1); for (const n of before) assert.ok(after.includes(n));
});

await finish();
