// 「波形で設計」の実ブラウザ E2E（スマホ・タブレット）: 目的を選ぶ → つまみ → 波形と判定 → おまかせ → 回路図
// 使い方: SERVE=route node tests/e2e-lab.mjs
import { openApp, OUT } from './e2e-lib.mjs';
import assert from 'node:assert/strict';

const { page, errors, step, ws, finish } = await openApp({ timeout: 10000 });
const verdict = () => page.locator('.lab-verdict').getAttribute('class');
const ready = () => page.waitForSelector('.lab-verdict.ok,.lab-verdict.warn,.lab-verdict.bad');
const openRc = async (id) => { await page.click(`.lab-item[data-open="${id}"]`); await ready(); };

await step('シミュの画面から開け、目的が 9 つ並ぶ', async () => {
  await ws('sim');
  await page.click('#sim-view [data-act="lab"]');
  assert.equal(await page.locator('.lab-item').count(), 9);
});

await step('どの目的も開いて波形と判定が出る。横にはみ出さない', async () => {
  for (const id of await page.locator('.lab-item').evaluateAll((l) => l.map((x) => x.dataset.open))) {
    await openRc(id);
    assert.ok(await page.locator('.lab-plots path.main, .lab-plots path[stroke]').count() > 0, id);
    assert.ok(await page.evaluate(() => document.querySelector('#lab-view').scrollWidth <= innerWidth), `${id} がはみ出す`);
    await page.click('[data-act="list"]');
  }
});

await step('つまみでコンデンサを大きくすると波形が変わり、変える前の線が残り、「良い状態」になる', async () => {
  await openRc('rect');
  assert.match(await verdict(), /bad/);
  await page.locator('[data-range="c"]').evaluate((e) => { e.value = Number(e.value) + 5; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForSelector('.lab-verdict.ok');
  assert.equal(await page.locator('.lab-before').count(), 2);
  assert.match(await page.locator('[data-out="c"]').textContent(), /3\.3mF/);
});

await step('波形に触れると時刻が動き、値の表示も変わる。再生で絵の点が動く', async () => {
  const box = await page.locator('.lab-plots .lab-scope').first().boundingBox();
  await page.touchscreen.tap(box.x + box.width * 0.3, box.y + 50);
  const a = await page.locator('[data-v="0.0"]').textContent(), x = await page.locator('.lab-scrub').inputValue();
  await page.touchscreen.tap(box.x + box.width * 0.45, box.y + 50);
  assert.notEqual(await page.locator('[data-v="0.0"]').textContent(), a);
  assert.notEqual(await page.locator('.lab-scrub').inputValue(), x);
  const off = () => page.locator('.lab-artbox .lab-flow').first().evaluate((e) => e.style.strokeDashoffset);
  const o1 = await off(); await page.click('[data-act="play"]'); await page.waitForTimeout(1500); assert.notEqual(await off(), o1);
});

await step('部品に触れるとつまみへ動く。試す例とおまかせで直す', async () => {
  await page.locator('.lab-artbox [data-part="i"] .hit').click();
  await page.waitForSelector('[data-param="i"].flash');
  await page.locator('[data-try="0"]').click();
  await page.waitForSelector('.lab-verdict.bad');
  await page.locator('[data-act="auto"]').click();
  await page.waitForSelector('.lab-verdict.ok');
  assert.match(await page.locator('.lab-checks').textContent(), /おまかせで直しました: コンデンサを大きくする/);
  await page.locator('.lab-checks').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/lab-checks.png` });
});

await step('値は残り、戻るボタンで 目的の一覧 → 閉じる', async () => {
  const c = await page.locator('[data-out="c"]').textContent();
  await page.waitForTimeout(500);
  await page.evaluate(() => window.pocketEDA.back());
  await openRc('rect');
  assert.equal(await page.locator('[data-out="c"]').textContent(), c);
  await page.evaluate(() => window.pocketEDA.back()); await page.evaluate(() => window.pocketEDA.back());
  assert.ok(await page.locator('#lab-view').isHidden());
});

await step('回路図にする: 新しいプロジェクトに部品が並び、シミュでそのまま計算できる', async () => {
  await page.click('#sim-view [data-act="lab"]');
  await openRc('filter');
  await page.click('[data-act="schematic"]');
  await page.waitForFunction(() => window.pocketEDA.state.project.name === 'ノイズを取るフィルタ');
  assert.ok(await page.locator('#lab-view').isHidden());
  await ws('sim');
  await page.click('#sim-view [data-act="run"]');
  await page.waitForSelector('#sim-view .sim-plot', { timeout: 15000 });
  assert.match(await page.locator('#sim-view').textContent(), /V\(OUT\)/);
});

await step('タブレットの横長でも、波形とつまみが横に並ぶ', async () => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.evaluate(() => window.pocketEDA.openLab());
  await openRc('buck');
  const a = await page.locator('.lab-stage').boundingBox(), b = await page.locator('.lab-params').boundingBox();
  assert.ok(b.x >= a.x + a.width - 1);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/lab-tablet.png` });
});

const own = async () => { await page.evaluate(() => window.pocketEDA.openLab('own')); await ready(); };
await step('開いている回路図を評価: 絵に電圧の色が付き、直し方を探して、値を回路図に書き込める', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#lab-view [data-act="close"]');
  await page.evaluate(async () => {
    const { recipe, labParams } = await import('./js/sim/lab.js'), rc = recipe('rect');
    await window.pocketEDA.applyAiSpec(rc.spec(labParams(rc)).circuit, 'new');
  });
  await ws('sim');
  await page.click('#sim-view [data-act="lab"]'); await page.click('#lab-view [data-own="open"]');
  await ready();
  await page.waitForSelector('.lab-verdict.bad');
  assert.equal(await page.locator('[data-cfg="out"]').inputValue(), 'VDC');
  assert.ok(await page.evaluate(() => new Set([...document.querySelectorAll('.lab-pin circle:first-child')].map((e) => e.style.fill)).size > 2));
  await page.screenshot({ path: `${OUT}/lab-own.png` });
  await page.click('[data-act="auto"]');
  await page.waitForSelector('.lab-verdict.ok', { timeout: 30000 });
  assert.match(await page.locator('.lab-checks').textContent(), /C1 を 470µF から/);
  await page.locator('.lab-write').scrollIntoViewIfNeeded(); await page.screenshot({ path: `${OUT}/lab-own2.png` });
  await page.click('[data-own="write"]');
  const v = await page.evaluate(() => window.pocketEDA.state.project.schematic.sheets[0].components.find((c) => c.ref === 'C1').props.value);
  assert.match(v, /m$/); await page.waitForSelector('.lab-write', { state: 'detached' }); await page.waitForSelector('.lab-verdict.ok');
});

await step('絵のピンに触れると見る所が変わり、部品に触れると電流が出る', async () => {
  await page.evaluate(() => document.querySelector('.lab-pin[data-net="AC2"] .hit').dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.waitForFunction(() => document.querySelector('[data-cfg="out"]').value === 'AC2'); await page.waitForFunction(() => /出口 AC2/.test(document.querySelector('.lab-plots').textContent));
  await page.evaluate(() => [...document.querySelectorAll('.lab-sheet .comp')].find((e) => /C1/.test(e.textContent)).dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await page.waitForFunction(() => /C1 の電流/.test(document.querySelector('.lab-plots').textContent));
});

await step('読み込んだ .asc を評価: 電気が無ければ入れる所を聞き、ノイズや波打ちを判定する', async () => {
  const asc = 'Version 4\nSHEET 1 880 680\nWIRE 160 96 80 96\nWIRE 304 96 240 96\nWIRE 80 144 80 96\nWIRE 304 144 304 96\nWIRE 304 256 304 208\nFLAG 304 256 0\nFLAG 80 96 in\nFLAG 304 96 out\nSYMBOL res 144 112 R270\nSYMATTR InstName R1\nSYMATTR Value 1k\nSYMBOL cap 288 144 R0\nSYMATTR InstName C1\nSYMATTR Value 1u';
  await page.evaluate(() => window.pocketEDA.openLab());
  const fc = page.waitForEvent('filechooser');
  await page.click('[data-own="load"]');
  await (await fc).setFiles({ name: 'rc.asc', mimeType: 'application/octet-stream', buffer: Buffer.from(asc) });
  await page.waitForSelector('[data-own="addsrc"]');
  assert.equal(await page.locator('[name="net"]').inputValue(), 'in');
  await page.screenshot({ path: `${OUT}/lab-src.png` });
  await page.selectOption('[name="kind"]', 'sin'); await page.fill('[name="f"]', '10000');
  await page.click('[data-own="addsrc"]');
  await ready();
  assert.match(await page.locator('.lab-checks').textContent(), /ほとんど届いていません/);
  assert.equal(await page.locator('[data-cfg="out"]').inputValue(), 'out');
  await page.click('[data-act="auto"]'); await page.waitForSelector('.lab-verdict.ok', { timeout: 30000 });
  await page.click('[data-own="write"]');
  await page.waitForFunction(() => !/ 1u$/m.test(window.pocketEDA.state.project.sim.deck) || !/ 1k$/m.test(window.pocketEDA.state.project.sim.deck));
  assert.ok(await page.evaluate(() => document.querySelector('#lab-view').scrollWidth <= innerWidth));
});

await step('同梱サンプル（部品 210 個）も評価できる', async () => {
  await page.evaluate(() => window.pocketEDA.openSample('usb-dac-amp'));
  await own();
  assert.match(await page.locator('.lab-checks').textContent(), /計算に入っていない部品/);
  await page.waitForTimeout(300); await page.screenshot({ path: `${OUT}/lab-own3.png` });
});

await step('コンソールエラーなし', async () => { assert.deepEqual(errors, []); });
await finish();
