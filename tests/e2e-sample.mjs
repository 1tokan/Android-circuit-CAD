// 同梱サンプルをアプリの画面から開いて、回路図・PCB・検査・出力・3D が動くかの実ブラウザE2E（スマホ）
// 使い方: python3 -m http.server 8765 を起動した状態で node tests/e2e-sample.mjs
import { openApp, OUT } from './e2e-lib.mjs';
import assert from 'node:assert/strict';

const { page, errors, step, ws, finish } = await openApp({ timeout: 20000, gpu: true });

await step('プロジェクト一覧の「サンプル」から USB DAC アンプを開ける', async () => {
  await page.click('#btn-projects');
  await page.click('#btn-sample');
  await page.click('#dialog-actions button[value="usb-dac-amp"]');
  await page.waitForFunction(() => /USB DAC アンプ/.test(window.pocketEDA.state.project?.name || ''));
  const st = await page.evaluate(() => {
    const p = window.pocketEDA.state.project;
    return { name: p.name, fps: p.pcb.footprints.length, tracks: p.pcb.tracks.length, layers: p.pcb.settings.layers };
  });
  assert.ok(st.fps >= 60 && st.tracks > 100 && st.layers === 4, JSON.stringify(st));
});

await step('2回開くと別のプロジェクトとして増える（元のサンプルは変わらない）', async () => {
  const id1 = await page.evaluate(() => window.pocketEDA.state.project.id);
  await page.evaluate(() => window.pocketEDA.openSample('usb-dac-amp'));
  const id2 = await page.evaluate(() => window.pocketEDA.state.project.id);
  assert.notEqual(id1, id2);
  assert.match(await page.evaluate(() => window.pocketEDA.state.project.name), / 2$/, '同じ名前にしない');
});

await step('同じ版を開いたことがあれば、続きを開ける', async () => {
  const n = await page.evaluate(async () => (await (await import('./js/core/storage.js')).listProjects()).length);
  await page.click('#btn-projects'); await page.click('#btn-sample');
  await page.click('#dialog-actions button[value="usb-dac-amp"]'); await page.click('#dialog-actions button[value="had"]');
  await page.waitForFunction(() => document.querySelector('#drawer').hidden);
  assert.equal(await page.evaluate(async () => (await (await import('./js/core/storage.js')).listProjects()).length), n);
});

await step('「すべて検査」で 5 つが最新になる。前の版のサンプルは書き出す前に知らせる', async () => {
  await ws('check'); await page.click('[data-run-all]');
  await page.waitForFunction(() => document.querySelectorAll('#check-view .badge.ready').length === 5 && !document.querySelector('[data-run-all]').disabled);
  await page.screenshot({ path: `${OUT}/check-all.png` });
  await page.evaluate(() => { window.pocketEDA.state.project.sample.hash = 'old'; });
  await ws('output'); await page.click('[data-jlc]');
  await page.waitForFunction(() => /前の版/.test(document.querySelector('#dialog-title').textContent));
  await page.click('#dialog-actions button[value=""]');
});

await step('mini USB DAC: 一覧から開き、スマホの USB 電源の審査が mini-usb-dac の記録（審査結果.txt）と同じになる', async () => {
  await page.click('#btn-projects'); await page.click('#btn-sample');
  await page.click('#dialog-actions button[value="mini-usb-dac"]');
  await page.waitForFunction(() => /mini USB DAC/.test(window.pocketEDA.state.project?.name || ''));
  await page.waitForTimeout(800); await page.screenshot({ path: `${OUT}/mini-sch.png` });
  await ws('pcb'); await page.waitForSelector('#pcb-content .pad'); await page.waitForTimeout(1500); await page.screenshot({ path: `${OUT}/mini-pcb.png` });
  await ws('check'); await page.click('[data-radio]'); await page.fill('[data-rf="stations"]', 'FM 79.9, AM 954'); await page.click('#dialog-actions button[value="ok"]');
  await page.waitForSelector('.rf-st'); const rf = await page.textContent('#check-view');
  assert.match(rf, /ラジオ → 音楽/); assert.match(rf, /FM 79\.9MHz/); assert.match(rf, /AN383/); assert.equal(await page.locator('.rf-band svg').count(), 4);
  assert.ok(await page.evaluate(() => document.querySelector('#check-view').scrollWidth <= innerWidth), '横にはみ出さない'); await page.screenshot({ path: `${OUT}/mini-rf.png` });
  await page.locator('.rf-band').nth(1).scrollIntoViewIfNeeded(); await page.screenshot({ path: `${OUT}/mini-rf2.png` });
  assert.deepEqual(await page.evaluate(() => window.pocketEDA.state.project.board.radio), { fs: 48000, slot: 32, stations: 'FM 79.9, AM 954' });
  await ws('sim'); await page.click('[data-act="bench"]'); await page.waitForSelector('.bench-cv');
  await page.click('[data-b="review"]'); await page.click('[data-b="doreview"]');
  await page.waitForSelector('.bench-report', { timeout: 120000 });
  const t = await page.textContent('.bench-report');
  assert.match(t, /○ 計算/, t.slice(0, 300)); // R12 を +3V3A に直した版（2026-12-26）
  assert.match(t, /ADC_LOUT に残るのは 4.31µV/);
  await page.screenshot({ path: `${OUT}/mini-review.png` });
  await page.click('[data-b="close"]');
  await page.evaluate(() => window.pocketEDA.openSample('usb-dac-amp'));
});

await step('回路図と PCB が表示される', async () => {
  await ws('schematic');
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/sample-sch.png` });
  await ws('pcb');
  await page.waitForSelector('#pcb-content .pad');
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/sample-pcb.png` });
});

await step('回路図で部品（Y1）を指で動かしても、付いているラベル・GND 記号が追従して接続が外れない', async () => {
  await ws('schematic');
  const info = await page.evaluate(() => {
    const sh = window.pocketEDA.state.project.schematic.sheets[0];
    const c = sh.components.find((x) => x.ref === 'Y1');
    window.pocketEDA.jumpTo('schematic', { x: c.x, y: c.y });
    return { id: c.id, x: c.x, y: c.y };
  });
  await page.waitForTimeout(400);
  const box = await page.locator(`[data-key="c:${info.id}"]`).boundingBox();
  const sx = box.x + box.width / 2, sy = box.y + box.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(sx + i * 12, sy - i * 15);
  await page.mouse.up();
  await page.waitForTimeout(400);
  const r = await page.evaluate(async (id) => {
    const { runErc } = await import('./js/check/erc.js');
    const p = window.pocketEDA.state.project;
    const c = p.schematic.sheets[0].components.find((x) => x.id === id);
    const e = runErc(p);
    return { x: c.x, y: c.y, errors: e.summary.errors, warnings: e.summary.warnings, msgs: e.issues.map((i) => i.message).slice(0, 5) };
  }, info.id);
  assert.ok(r.x !== info.x || r.y !== info.y, 'Y1 が動いていない');
  assert.deepEqual([r.errors, r.warnings], [0, 0], r.msgs.join('\n'));
  await page.screenshot({ path: `${OUT}/sample-move.png` });
});

await step('検査タブ: ERC・DRC のエラー 0、未配線 0', async () => {
  await ws('check');
  await page.waitForTimeout(500);
  const r = await page.evaluate(async () => {
    const { runErc } = await import('./js/check/erc.js');
    const { runDrc } = await import('./js/check/drc.js');
    const p = window.pocketEDA.state.project;
    const e = runErc(p), d = runDrc(p, p.pcb);
    return { erc: e.summary.errors, drc: d.summary.errors, unrouted: d.summary.unrouted, msgs: d.issues.filter((i) => i.level === 'error').map((i) => i.message).slice(0, 5) };
  });
  assert.deepEqual([r.erc, r.drc, r.unrouted], [0, 0, 0], r.msgs.join('\n'));
  await page.screenshot({ path: `${OUT}/sample-check.png` });
});

await step('検査タブの「信号経路」: USB・I2S・アナログの経路が出て、エラーなし', async () => {
  await ws('check');
  await page.click('[data-run="sig"]');
  await page.waitForSelector('.chains .chain');
  const r = await page.evaluate(() => ({
    chains: [...document.querySelectorAll('.chains .chain b')].map((b) => b.textContent),
    sum: window.pocketEDA.state.project.checks.sig.summary,
  }));
  assert.equal(r.sum.errors, 0);
  assert.ok(r.chains.some((t) => /^USB: J1 → U4/.test(t)), r.chains.join('\n'));
  assert.ok(r.chains.some((t) => /スピーカー（右）: U8 → J4/.test(t)));
  assert.ok(r.chains.some((t) => /アナログ（左）: U5 → J2/.test(t)));
  await page.screenshot({ path: `${OUT}/sample-signal.png`, fullPage: true });
});

await step('検査タブの「電流」: 必要な幅が表示され、電流を上げると DRC が配線幅の不足を警告する', async () => {
  await ws('check');
  await page.click('[data-current]');
  await page.waitForSelector('#dialog-body [data-net="VBUS"]');
  const w0 = await page.locator('#dialog-body [data-w="VBUS"]').textContent();
  assert.match(w0, /mm/);
  await page.fill('#dialog-body [data-net="VBUS"]', '3');
  const w1 = await page.locator('#dialog-body [data-w="VBUS"]').textContent();
  assert.notEqual(w0, w1, '入力に合わせて必要な幅が変わる');
  await page.screenshot({ path: `${OUT}/sample-current.png` });
  await page.click('#dialog-actions button[value="ok"]');
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const { runDrc } = await import('./js/check/drc.js');
    const p = window.pocketEDA.state.project;
    const d = runDrc(p, p.pcb);
    return { a: p.board.current.nets.VBUS, warn: d.issues.filter((i) => i.rule === 'track_current' && /VBUS/.test(i.message)).length, errors: d.summary.errors };
  });
  assert.equal(r.a, 3);
  assert.ok(r.warn >= 1, '3A では VBUS の配線が細すぎる警告が出る');
});

await step('出力タブ: 4層の注文一覧（.G1）が出る', async () => {
  await ws('output');
  await page.waitForSelector('.order-sheet', { state: 'attached' });
  const sheet = await page.locator('.order-sheet').textContent();
  assert.match(sheet, /G1/);
});

await step('3D 表示: 基板と部品が描かれる', async () => {
  await page.click('[data-3d]');
  await page.waitForFunction(() => document.querySelector('#viewer3d')._viewer);
  await page.waitForTimeout(500);
  const n = await page.evaluate(() => document.querySelector('#viewer3d')._viewer.stats.parts);
  assert.ok(n >= 60, `部品 ${n}`);
  await page.screenshot({ path: `${OUT}/sample-3d.png` });
  await page.evaluate(() => window.pocketEDA.back());
  await page.waitForSelector('#viewer3d', { state: 'hidden' });
});

await step('コンソールエラーなし', async () => {
  assert.deepEqual(errors.filter((e) => !/WebGL|GPU stall|GL_|swiftshader/i.test(e)), []);
});

await finish();
