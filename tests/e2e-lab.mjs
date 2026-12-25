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

await step('コンソールエラーなし', async () => { assert.deepEqual(errors, []); });
await finish();
