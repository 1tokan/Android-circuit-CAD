// 「動かして試す」の実ブラウザ E2E: 例・描く・触る・値・波形・開いている回路・.asc/.net の読み込み・書き込み
// 使い方: SERVE=route node tests/e2e-bench.mjs
import { openApp, OUT } from './e2e-lib.mjs';
import assert from 'node:assert/strict';

const { page, errors, step, ws, finish } = await openApp({ timeout: 8000 });
const ev = (f, a) => page.evaluate(f, a);
const at = (x, y) => ev(([x, y]) => { const c = window.pocketEDA.state.benchView.state.cam, r = document.querySelector('.bench-cv').getBoundingClientRect(); return { x: r.left + c.x + x * c.s, y: r.top + c.y + y * c.s }; }, [x, y]);
const tap = async (x, y) => { const p = await at(x, y); await page.mouse.click(p.x, p.y); };
const drag = async (a, b) => { const p = await at(...a), q = await at(...b); await page.mouse.move(p.x, p.y); await page.mouse.down(); await page.mouse.move((p.x + q.x) / 2, (p.y + q.y) / 2); await page.mouse.move(q.x, q.y); await page.mouse.up(); };
const centre = (ref) => ev((ref) => { const p = window.pocketEDA.state.benchView.state.bench.drawing.parts.find((q) => q.ref === ref); return [(p.bbox.x0 + p.bbox.x1) / 2, (p.bbox.y0 + p.bbox.y1) / 2]; }, ref);
const read = (ref) => ev((ref) => { const b = window.pocketEDA.state.benchView.state.bench, r = b.read(b.drawing.parts.find((q) => q.ref === ref)); return { v: r.v, i: r.i, V: r.V }; }, ref);
const info = () => ev(() => { const s = window.pocketEDA.state.benchView.state; return { t: s.bench.live?.t, err: s.bench.error || s.bench.live?.error || '', n: s.scopes.length, pts: s.scopes.map((x) => x.t.length), parts: s.bench.drawing.parts.length, type: s.bench.drawing.type }; });
const example = async (id) => { await page.click('[data-b="menu"]'); await page.click(`[data-ex="${id}"]`); };
const tool = (name) => page.locator('.bench-tools .tool', { hasText: new RegExp(`^${name}$`) }).click();
const shot = (n) => page.screenshot({ path: `${OUT}/bench-${n}.png` });

await step('開くとすぐに回路が動いている。回路図が空なら例から始まる', async () => {
  await ws('sim'); await page.click('[data-act="bench"]'); await page.waitForSelector('.bench-cv');
  const a = await info(); await page.waitForTimeout(500); const b = await info();
  assert.ok(b.t > a.t && !b.err && b.n === 2 && b.pts[0] > 10, JSON.stringify(b));
  assert.ok(await ev(() => document.querySelector('.bench').scrollWidth <= innerWidth));
});

await step('スイッチに触れると電流が流れ、LED が点く。もう一度で消える', async () => {
  await example('switch'); await page.waitForTimeout(300);
  assert.ok(Math.abs((await read('D1')).i) < 1e-6);
  await tap(...await centre('SW1')); await page.waitForTimeout(300);
  assert.ok((await read('D1')).i > 0.008); await shot('switch');
  await tap(...await centre('SW1')); await page.waitForTimeout(300);
  assert.ok(Math.abs((await read('D1')).i) < 1e-6);
  await tap(...await centre('SW1'));
});

await step('抵抗のつまみで、その場で電流が変わる。元に戻せる', async () => {
  await tap(...await centre('R1')); await page.waitForSelector('[data-k="val"]');
  const a = (await read('D1')).i;
  await page.locator('[data-k="val"]').evaluate((e) => { e.value = 1.5; e.dispatchEvent(new Event('input', { bubbles: true })); });
  await page.waitForTimeout(1500);
  const b = (await read('D1')).i; assert.ok(b > a * 4, `${a} ${b}`);
  await tap(...await centre('D1')); await page.waitForTimeout(300); assert.match(await page.textContent('[data-live]'), /LED が焼けます/); await shot('hot');
  await tap(...await centre('R1'));
  await page.fill('[data-t="val"]', '1k'); await page.press('[data-t="val"]', 'Enter'); await page.waitForTimeout(200);
  assert.ok((await read('D1')).i < 0.004);
  await page.click('[data-b="undo"]'); await page.click('[data-b="undo"]'); await page.waitForTimeout(200);
  assert.ok(Math.abs((await read('D1')).i - a) < 1e-4);
});

await step('ログ: 操作・警告・結果が残り、文章と CSV で保存できる。CSV の電流は画面と同じ', async () => {
  await example('switch'); await page.waitForTimeout(400); await tap(...await centre('SW1')); await tap(...await centre('R1'));
  await page.fill('[data-t="val"]', '33'); await page.press('[data-t="val"]', 'Enter'); await page.waitForTimeout(2500);
  await page.click('[data-b="log"]'); await page.waitForTimeout(300); const x = await page.textContent('[data-logtext]');
  assert.match(x, /SW1: 切 → 入/); assert.match(x, /R1: 330 → 33/); assert.match(x, /警告 D1: LED が焼けます/); assert.match(x, /I\(D1\) {2}最大/); await shot('log');
  await page.click('[data-b="run"]'); await page.waitForTimeout(100);
  const save = async (k) => { const [d] = await Promise.all([page.waitForEvent('download'), page.click(`[data-log="${k}"]`)]); const { readFileSync } = await import('node:fs'); return [d.suggestedFilename(), readFileSync(await d.path(), 'utf8')]; };
  const [n1, txt] = await save('txt'), [n2, csv] = await save('csv'); assert.match(n1, /^pocketeda-run-\d{8}-\d{6}\.txt$/); assert.match(n2, /\.csv$/); assert.match(txt, /■ 部品/);
  const rows = csv.trim().split('\n').map((r) => r.split(',')), k = rows[0].indexOf('I(D1)[A]'); assert.ok(k > 0 && rows.length > 50, rows[0].join());
  assert.ok(rows.every((r) => r.length === rows[0].length)); assert.ok(Math.abs(Number(rows.at(-1)[k]) - (await read('D1')).i) < 1e-6);
  await page.click('[data-b="reset"]'); await page.waitForTimeout(150); assert.doesNotMatch(await page.textContent('[data-logtext]'), /330 → 33/);
  await page.click('[data-b="run"]');
});

await step('すべての例が、エラーなく動いて波形が出る', async () => {
  for (const id of await page.locator('[data-ex]').evaluateAll((l) => l.map((x) => x.dataset.ex).filter((x) => x !== 'empty'))) {
    await example(id); await page.waitForTimeout(700); const i = await info();
    assert.ok(!i.err && i.t > 0 && i.n === 2 && i.pts.every((p) => p > 5), `${id} ${JSON.stringify(i)}`); await shot(id);
  }
});

await step('まっさらな所に、なぞって部品を描くと、つながって動く', async () => {
  await example('empty'); await page.waitForTimeout(100);
  await ev(() => { const s = window.pocketEDA.state.benchView.state; s.cam = { s: 11, x: 60, y: 110 }; });
  await tool('直流'); await drag([0, 12], [0, 0]);
  await tool('抵抗'); await drag([0, 0], [14, 0]);
  await tool('コンデンサ'); await drag([14, 0], [14, 12]);
  await tool('線'); await drag([14, 12], [0, 12]);
  await tool('GND'); await drag([0, 12], [0, 14]);
  await tool('触る'); await page.waitForTimeout(600);
  const r = await read('V1'), c = await read('C1'); assert.ok(Math.abs(r.v - 5) < 1e-6 && c.v > 0.1, JSON.stringify([r, c, await info()])); await shot('drawn');
  await page.click('[data-b="unsel"]').catch(() => {});
  // 選んだ部品はなぞると動き、線も付いてくる
  await tap(7, 0); await drag([7, 0], [7, -3]); await page.waitForTimeout(300); assert.ok((await read('C1')).v > c.v);
  // 電源をサイン波に
  await tap(0, 6); await page.click('[data-src="sin"]'); await page.waitForTimeout(500);
  assert.ok(await page.locator('[data-k="f"]').count()); assert.ok(!(await info()).err);
});

await step('描いた物は次に開いたときも残っている。戻る操作はカード→画面の順に閉じる', async () => {
  await page.waitForTimeout(600); const n = (await info()).parts;
  assert.equal(await ev(() => window.pocketEDA.back()), true); assert.equal(await page.locator('.bench-card').isVisible(), false);
  await ev(() => window.pocketEDA.back()); assert.equal(await page.locator('#bench-view').isVisible(), false);
  await page.click('[data-act="bench"]'); await page.waitForTimeout(300); assert.equal((await info()).parts, n);
});

const ASC = ['Version 4', 'SHEET 1 880 680', 'WIRE 192 96 96 96', 'WIRE 352 96 272 96', 'WIRE 96 128 96 96', 'WIRE 352 128 352 96', 'WIRE 96 240 96 208', 'WIRE 352 240 352 192', 'WIRE 352 240 96 240', 'FLAG 96 240 0', 'FLAG 352 96 out', 'SYMBOL voltage 96 112 R0', 'SYMATTR InstName V1', 'SYMATTR Value SINE(0 5 1k)', 'SYMBOL res 288 80 R90', 'SYMATTR InstName R1', 'SYMATTR Value 1k', 'SYMBOL cap 336 128 R0', 'SYMATTR InstName C1', 'SYMATTR Value 100n', 'TEXT 96 280 Left 2 !.tran 5m', ''].join('\n');
const loadFile = async (name, text) => {
  if (await page.locator('[data-b="load"]').count() === 0) await page.click('[data-b="current"]');
  await page.click('[data-b="menu"]');
  const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-b="load"]')]);
  await ch.setFiles([{ name, mimeType: 'text/plain', buffer: Buffer.from(text) }]); await page.waitForTimeout(700);
};
await step('LTspice の .asc は、その配置のまま動く。値を変えてファイルの内容へ書き込める', async () => {
  await loadFile('rc.asc', ASC); const i = await info(); assert.deepEqual([i.type, i.err, i.parts, i.n], ['art', '', 4, 2]); await shot('asc');
  await tap(...await centre('R1')); await page.fill('[data-t="val"]', '4.7k'); await page.press('[data-t="val"]', 'Enter'); await page.waitForTimeout(300);
  await page.click('[data-b="menu"]'); await page.click('[data-b="write"]');
  assert.match(await ev(() => window.pocketEDA.state.project.sim.deck), /R1 \S+ \S+ 4\.7k/i);
});

await step('配置の無いネットリストは、はしご形に描いて動く。周波数特性用の電源は 1 回押すと動く', async () => {
  await loadFile('ac.net', '* ac\nV1 in 0 AC 1\nR1 in b 1k\nL1 b out 1m\nC1 out 0 100n\nQ1 out b 0 QX\n.model QX NPN\n.ac dec 10 1 1Meg\n.end\n');
  assert.equal((await info()).type, 'ladder'); await page.click('[data-b="acsin"]'); await page.waitForTimeout(500);
  assert.ok(Math.abs((await read('V1')).i) > 0 && !(await info()).err); await shot('ladder');
});

await step('開いている回路図（電源なし）: 線に触れて電源をつなぐと動く。書き込むと回路図が変わる', async () => {
  await page.click('[data-b="close"]');
  await ev(async () => {
    const m = await import('./js/schematic/model.js'), P = window.pocketEDA;
    P.mutateProject((p) => { p.sim.useDeck = false; const s = p.schematic.sheets[0]; s.components = []; s.wires = []; s.labels = []; const r = m.addComponent(s, 'resistor', 10, 10, { value: '1k' }), l = m.addComponent(s, 'led', 24, 10, { value: 'Green' }); m.addWirePath(s, [{ x: 14, y: 10 }, { x: 21, y: 10 }]); m.addWirePath(s, [{ x: 27, y: 10 }, { x: 30, y: 10 }, { x: 30, y: 14 }]); m.addComponent(s, 'gnd', 30, 14); m.addWirePath(s, [{ x: 0, y: 10 }, { x: 6, y: 10 }]); });
  });
  await ws('schematic'); await ws('sim'); await page.click('[data-act="bench"]'); await page.waitForTimeout(200);
  assert.match(await page.textContent('.bench-banner'), /電源がつながっていません/);
  await tap(2, 10); await page.click('[data-b="attach"]'); await page.waitForTimeout(300);
  assert.ok(await ev(() => window.pocketEDA.state.benchView.state.log.events.some((e) => /VT1 5V を足した/.test(e.text))));
  assert.ok((await read('D1')).i > 0.001); await shot('attach');
  await page.click('[data-b="unsel"]'); await tap(...await centre('R1')); await page.fill('[data-t="val"]', '470'); await page.press('[data-t="val"]', 'Enter');
  assert.equal(await ev(() => window.pocketEDA.state.project.schematic.sheets[0].components[0].props.value), '1k');
  await page.click('[data-b="menu"]'); await page.click('[data-b="write"]');
  assert.deepEqual(await ev(() => { const p = window.pocketEDA.state.project; return [p.schematic.sheets[0].components[0].props.value, p.sim.sources.length]; }), ['470', 1]);
});

await step('審査: 電源入力・信号入力・出力を図と名前で指定して、結果が出る。押すとその場所へ。次に開いても残る', async () => {
  await loadFile('amp.net', '* amp\nRc vcc out 4.7k\nQ1 out b e QX\nRe e 0 1k\nR1 vcc b 47k\nR2 b 0 10k\nC1 in b 10u\n.model QX NPN(IS=1e-14 BF=200)\n.op\n.end\n');
  await page.click('[data-b="review"]'); await page.click('[data-pick="power"]'); assert.match(await page.textContent('.bench-banner'), /電源入力/);
  const at = await ev(() => { const w = window.pocketEDA.state.benchView.state.bench.drawing.wires.filter((q) => q.node.toLowerCase() === 'vcc'); return [(w[0].a.x + w[0].b.x) / 2, (w[0].a.y + w[0].b.y) / 2]; });
  await ev(() => document.querySelector('[data-b="fit"]').click()); await tap(...at);
  assert.equal(await page.locator('.bench-role.power [data-input]').count(), 1);
  await page.click('.bench-role.power [data-input]'); await page.fill('[data-t="v"]', '9'); await page.press('[data-t="v"]', 'Enter'); await page.fill('[data-limit]', '500m'); await page.press('[data-limit]', 'Enter');
  await page.click('[data-b="review"]'); await page.selectOption('[data-place="signal"]', { label: 'in' }); await page.selectOption('[data-place="out"]', { label: 'out' });
  await page.click('.bench-role.signal [data-input]'); await page.fill('[data-t="v"]', '100m'); await page.press('[data-t="v"]', 'Enter'); await page.click('[data-b="review"]'); await shot('review-set');
  await page.click('[data-b="doreview"]'); await page.waitForSelector('.bench-report', { timeout: 30000 }); const x = await page.textContent('.bench-report');
  assert.match(x, /9V.*上限 500mA 以内/); assert.match(x, /出力 out に届きます。山の高さ 4\d\dmV（入口の 4\.\d+ 倍/); assert.match(x, /通る周波数/); await shot('review');
  await page.click('.rv.ok > button:not([disabled])'); assert.ok(await page.locator('.bench-card').isVisible());
  await page.click('[data-b="log"]'); await page.waitForTimeout(200); assert.match(await page.textContent('[data-logtext]'), /■ 審査/);
  await page.click('[data-b="close"]'); await page.click('[data-act="bench"]'); await page.waitForTimeout(300); await page.click('[data-b="review"]');
  assert.deepEqual([await page.locator('.bench-role.power [data-input]').count(), await page.locator('.bench-role.signal [data-input]').count(), await page.locator('[data-unout]').count()], [1, 1, 1]);
});

await step('信号が 2 つあるとき: 動かす信号を選ぶと波形がその入口と出力になり、信号ごとに見る出力を決められる', async () => {
  await loadFile('two.net', '* two\nR1 a x 1k\nR2 x 0 1k\nR3 b y 1k\nR4 y 0 1k\n.op\n.end\n');
  await page.click('[data-b="review"]'); for (const n of ['a', 'b']) await page.selectOption('[data-place="signal"]', { label: n }); for (const n of ['x', 'y']) await page.selectOption('[data-place="out"]', { label: n });
  const names = await ev(() => window.pocketEDA.state.benchView.state.project?.sim?.benchSources?.map((s) => s.name) || [...document.querySelectorAll('[data-play] option')].map((o) => o.value).filter(Boolean)); assert.equal(names.length, 2);
  for (const [i, off] of [[0, 'y'], [1, 'x']]) { await page.click(`.bench-role.signal [data-input="${names[i]}"]`); await page.click(`[data-pair="${off}"]`); assert.equal(await page.locator('[data-pair].on').count(), 1); await page.click('[data-b="review"]'); }
  await page.click('[data-b="doreview"]'); await page.waitForSelector('.bench-report', { timeout: 30000 }); const x = await page.textContent('.bench-report');
  assert.match(x, /出力 x に届きます/); assert.match(x, /出力 y に届きます/); assert.doesNotMatch(x, /届いていません/);
  await page.selectOption('[data-play]', names[1]); assert.equal((await info()).n, 2);
  assert.ok(await ev(() => document.querySelector('.bench').scrollWidth <= innerWidth)); await shot('pairs');
});

await step('電圧ロスと電源ノイズ: スマホの USB を想定した値を入れて審査し、ノイズを動かして見る', async () => {
  await loadFile('sup.net', '* sup\nR1 VBUS +3V3 5\nC1 +3V3 0 10u\nR2 +3V3 0 9.7\nR3 in 0 1k\n.op\n.end\n');
  await page.click('[data-b="review"]'); await page.selectOption('[data-place="power"]', { label: 'VBUS' }); await page.click('.bench-role.power [data-input]'); await page.fill('[data-t="v"]', '5'); await page.press('[data-t="v"]', 'Enter');
  await page.click('[data-phone]'); assert.equal(await page.inputValue('[data-sup="r"]'), '300mΩ'); await page.fill('[data-sup="r"]', '0.5'); await page.press('[data-sup="r"]', 'Enter');
  assert.equal(await page.inputValue('[data-sup="kind"]'), 'phone'); assert.equal(await page.locator('.noise-pic svg path').count(), 2); assert.match(await page.textContent('.noise-pic details'), /出典: goughlui\.com/);
  await page.selectOption('[data-sup="kind"]', 'usual'); assert.equal(await page.inputValue('[data-sup="noise"]'), '516mV'); await page.selectOption('[data-sup="kind"]', 'phone');
  await page.locator('.noise-pic').scrollIntoViewIfNeeded(); await shot('supply-set');
  await page.click('[data-b="review"]'); await page.click('[data-b="doreview"]'); await page.waitForSelector('.bench-report', { timeout: 30000 }); const x = await page.textContent('.bench-report');
  assert.match(x, /着くまでに .* 失われ/); assert.match(x, /電源のノイズ 44mV/); assert.match(x, /負荷の電流の揺れ 50mA/);
  assert.match(await page.textContent('[data-out="play"]'), /電源ノイズだけ.*負荷の電流の揺れ/); await page.selectOption('[data-play]', { index: 1 }); await page.waitForTimeout(1500);
  const v = await ev(() => window.pocketEDA.state.benchView.state.scopes.map((s) => Math.max(...s.v.slice(-300)) - Math.min(...s.v.slice(-300)))); assert.ok(v.length >= 2 && v[0] > 0.02, JSON.stringify(v));
  assert.ok(await ev(() => document.querySelector('.bench').scrollWidth <= innerWidth)); await shot('supply-live');
});

await step('同梱の見本（USB DAC アンプ）を開いても止まらない', async () => {
  await page.click('[data-b="close"]'); await ev(() => window.pocketEDA.openSample('usb-dac-amp')); await page.waitForTimeout(1500);
  await ev(() => window.pocketEDA.openBench()); await page.waitForTimeout(3000); const i = await info(); console.log('   ', JSON.stringify(i)); await shot('sample');
  assert.ok(i.parts > 20 && i.type === 'flat' && !i.err);
  await page.click('[data-b="menu"]'); await page.click('[data-b="flat"]'); await page.waitForTimeout(300); assert.equal((await info()).type, 'sheet');
});
await step('ブラウザのエラーなし', async () => assert.deepEqual(errors, []));
await finish();
