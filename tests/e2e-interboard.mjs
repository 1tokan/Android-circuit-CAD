// 基板どうしの接続の審査 E2E（スマホ）
// 主基板（MCU の TX/RX・+3V3・GND を J1）と表示基板（+5V で TX が 1 番 = 誤り）を作って保存し、
// 主基板の「検査」→「基板どうしの接続」で表示基板を取り込み、J1⇔J2 をつないで審査する
// 使い方: SERVE=route node tests/e2e-interboard.mjs
import { openApp, OUT } from './e2e-lib.mjs';
import assert from 'node:assert/strict';

const { page, errors, step, ws, finish } = await openApp({ timeout: 15000 });

await step('2 枚の基板を作って保存し、主基板を開く', async () => {
  await page.evaluate(async () => {
    const { createProject } = await import('./js/core/project.js');
    const { applySpec } = await import('./js/ai/spec.js');
    const { generateNetlist } = await import('./js/netlist/netlist.js');
    const app = window.pocketEDA;
    const mk = (name, parts, nets) => { const p = createProject(name); applySpec(p, { title: name, parts, nets }); p.netlist = generateNetlist(p); return p; };
    const conn = (ref) => ({ ref, kind: 'connector', value: 'Conn_01x04', pins: [1, 2, 3, 4].map((n) => ({ num: String(n), name: '', type: 'passive' })) });
    const sub = mk('表示基板', [
      { ref: 'U2', kind: 'ic', value: 'LCD', pins: [{ num: '1', name: 'TXD', type: 'output' }, { num: '2', name: 'GND', type: 'power_in' }, { num: '3', name: 'VDD', type: 'power_in' }, { num: '4', name: 'RXD', type: 'input' }] }, conn('J2'),
    ], [{ name: 'TXD', pins: ['U2.1', 'J2.1'] }, { name: 'GND', pins: ['U2.2', 'J2.2'] }, { name: '+5V', pins: ['U2.3', 'J2.3'] }, { name: 'RXD', pins: ['U2.4', 'J2.4'] }]);
    await app.store.saveProject(sub);
    const main = mk('主基板', [
      { ref: 'U1', kind: 'ic', value: 'MCU', pins: [{ num: '1', name: 'TX', type: 'output' }, { num: '2', name: 'RX', type: 'input' }, { num: '3', name: 'VDD', type: 'power_in' }, { num: '4', name: 'GND', type: 'power_in' }] }, conn('J1'),
    ], [{ name: 'TX', pins: ['U1.1', 'J1.1'] }, { name: 'RX', pins: ['U1.2', 'J1.2'] }, { name: '+3V3', pins: ['U1.3', 'J1.3'] }, { name: 'GND', pins: ['U1.4', 'J1.4'] }]);
    await app.store.saveProject(main);
    await app.openProject(main);
  });
  await page.waitForFunction(() => window.pocketEDA.state.project?.name === '主基板');
});

await step('「基板どうしの接続」で表示基板を取り込む', async () => {
  await ws('check');
  await page.locator('#check-view .check-card[data-tab="ib"]').click();
  await page.locator('#check-view [data-ib-add]').click();
  await page.waitForSelector('#dialog[open]');
  await page.locator('#dialog-body [data-ib-proj]').selectOption({ label: '表示基板' });
  await page.click('#dialog-actions button[value="proj"]');
  await page.waitForFunction(() => window.pocketEDA.state.project.interboard?.boards?.length === 1);
  assert.match(await page.locator('#check-view .ib-boards').textContent(), /表示基板.*コネクタ 1/);
});

await step('つなぎ方で J1⇔J2（1↔1）を追加すると審査して誤りを出す', async () => {
  await page.locator('#check-view [data-ib-links]').click();
  await page.waitForSelector('#dialog[open]');
  assert.equal(await page.locator('#dialog-body [data-a-ref]').inputValue(), 'J1');
  assert.equal(await page.locator('#dialog-body [data-b-ref]').inputValue(), 'J2');
  await page.click('#dialog-actions button[value="add"]');
  await page.waitForFunction(() => window.pocketEDA.state.project.checks?.ib);
  await page.waitForSelector('#dialog[open]'); // 続けて追加できるように開き直す
  assert.match(await page.locator('#dialog-body .ib-boards').textContent(), /主基板（この基板） J1 ⇔ 表示基板 J2/);
  await page.click('#dialog-actions button[value=""]');
  const r = await page.evaluate(() => window.pocketEDA.state.project.checks.ib);
  const msg = r.issues.map((i) => i.message).join('\n');
  assert.match(msg, /両方の基板の出力/);
  assert.match(msg, /GND と信号 RX/);
  assert.match(msg, /電圧の違う電源/);
  assert.ok(r.summary.errors >= 3);
  await page.waitForSelector('#check-view .ib-table');
  assert.equal(await page.locator('#check-view .ib-table tbody tr').count(), 4);
  await page.waitForTimeout(400); // 審査の結果が描き直されるのを待つ
  await page.locator('#check-view .ib-link').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/interboard.png` });
});

await step('反転（1↔N）につなぎ直すと、結果が古いことを示し、再実行で変わる', async () => {
  await page.evaluate(() => window.pocketEDA.mutateProject((q) => { q.interboard.links[0].map = 'reverse'; }, 't'));
  await page.evaluate(() => window.pocketEDA.state.checkView.render());
  assert.equal(await page.locator('#check-view .check-card[data-tab="ib"] .badge.partial').count(), 1, '古い結果');
  await page.locator('#check-view [data-run="ib"]').click(); await page.waitForSelector('[data-run-all]:not([disabled])');
  const r = await page.evaluate(() => window.pocketEDA.state.project.checks.ib);
  // 反転: TX↔RXD（OK）、RX↔+5V（電源と信号）、+3V3↔GND（短絡）、GND↔TXD
  assert.match(r.issues.map((i) => i.message).join('\n'), /GND と電源 \+3V3 がつながります（短絡）/);
});

await step('コンソールエラーなし', async () => {
  assert.deepEqual(errors, []);
});

await finish();
