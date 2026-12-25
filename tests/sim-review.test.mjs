import test from 'node:test';
import assert from 'node:assert/strict';
import { Bench, emptyBench, exampleBench } from '../js/sim/bench.js';
import { inputsOf, placesOf, reviewLines, runReview } from '../js/sim/review.js';

const deck = (t, src = []) => { const p = emptyBench(); p.sim = { useDeck: true, deck: `* t\n${t}\n.op\n.end\n`, deckArt: null, benchSources: src }; const b = new Bench(p); assert.equal(b.error, ''); return b; };
const sin = (a, f, o = 0) => ({ dc: o, wave: { type: 'sin', p: [o, a, f] } });
const go = async (b, cfg = {}) => { const r = await runReview(b, { roles: {}, limit: {}, outs: [], ...cfg }); return { ...r, text: reviewLines(r).join('\n') }; };
const RC = 'R1 in out 1k\nC1 out 0 159.155n\nR2 vcc 0 90';

test('電源の電流と上限、信号の倍率・通る周波数が、手で計算した値と合う', async () => {
  const src = [{ name: 'VT1', node: 'vcc', el: { dc: 9 } }, { name: 'VT2', node: 'in', el: sin(1, 1000) }];
  let r = await go(deck(RC, src), { outs: ['out'], limit: { VT1: 0.5 } });
  assert.match(r.text, /○ vcc（VT1 9V） から 100mA 流れます（上限 500mA 以内）/); // 9V / 90Ω
  assert.match(r.text, /出力 out に届きます。山の高さ 70\dmV（入口の 0\.70\d 倍、-3\.0dB/); // 1kHz がちょうど折れ曲がり
  assert.match(r.text, /通り道: in 1V → R1 → out/); assert.match(r.text, /× R2.*熱/);
  r = await go(deck(RC, src), { limit: { VT1: 0.05 } }); assert.match(r.text, /× vcc.*上限の 50mA を超えます/);
});

test('途中で切れている・GND に落ちている信号を見つけ、消えた所を示す', async () => {
  const r = await go(deck('R1 in a 1k\nR2 a out 1k\nR3 a 0 1m\nR4 out 0 1k', [{ name: 'VT1', node: 'in', el: sin(1, 1000) }]), { outs: ['out'] });
  assert.match(r.text, /× 出力 out に信号が届いていません.*R1 の先 a で消えています/);
  const q = await go(deck('R1 in a 1k\nR2 a 0 1k\nR3 out 0 1k', [{ name: 'VT1', node: 'in', el: sin(1, 1000) }]), { outs: ['out'] });
  assert.match(q.text, /入口から出力まで部品がつながっていません/);
});

test('頭が潰れた波は歪みで分かる。電源の波打ちも出力で見つける', async () => {
  const amp = 'Rc vcc out 4.7k\nQ1 out b e QX\nRe e 0 1k\nR1 vcc b 47k\nR2 b 0 10k\nC1 in b 10u\n.model QX NPN(IS=1e-14 BF=200)', src = (a, v = { dc: 9 }) => [{ name: 'VT1', node: 'vcc', el: v }, { name: 'VT2', node: 'in', el: sin(a, 1000) }];
  let r = await go(deck(amp, src(0.1)), { outs: ['out'] }); assert.match(r.text, /○ 歪みは/); assert.match(r.text, /直流 5\.\d+V が乗っています|直流 [45][.\d]*V/);
  r = await go(deck(amp, src(2)), { outs: ['out'] }); assert.match(r.text, /× 歪みは/);
  r = await go(deck(amp, src(0.1, sin(1, 100, 9))), { outs: ['out'], roles: { VT1: 'power' } }); assert.match(r.text, /[×△] 信号が無いときも .* 揺れています/);
});

test('ショートと、名前と違う電圧・届いていない電源', async () => {
  let r = await go(deck('R1 vin 0 1m', [{ name: 'VT1', node: 'vin', el: { dc: 5 } }])); assert.match(r.text, /× vin.*ショート/);
  r = await go(deck('R1 vin +3V3 1k\nR2 +3V3 0 1k\nR3 +5V 0 1k', [{ name: 'VT1', node: 'vin', el: { dc: 5 } }]));
  assert.match(r.text, /× \+3V3 は 2\.5V で、名前の 3\.3V から/); assert.match(r.text, /△ \+5V に電圧がありません/);
  assert.equal(r.sections.flatMap((s) => s.checks).find((c) => c.want)?.v, 5);
});

test('方形波は、切り替わりの速さで判定する', async () => {
  const pulse = { dc: 0, wave: { type: 'pulse', p: [0, 3.3, 0, 1e-8, 1e-8, 5e-6, 1e-5] } };
  assert.match((await go(deck('R1 in out 100\nC1 out 0 100p', [{ name: 'VT1', node: 'in', el: pulse }]), { outs: ['out'] })).text, /○ 切り替わりに/);
  assert.match((await go(deck('R1 in out 1k\nC1 out 0 1.5n', [{ name: 'VT1', node: 'in', el: pulse }]), { outs: ['out'] })).text, /[×△] 切り替わりに .*角が丸く/);
});

test('役の初期値: 直流は電源、波は信号、50Hz だけの回路では電源。元の回路は変えない', async () => {
  assert.deepEqual(inputsOf(new Bench(exampleBench('npn'))).map((x) => x.role), ['power']);
  assert.deepEqual(inputsOf(new Bench(exampleBench('bridge'))).map((x) => x.role), ['power']);
  const b = new Bench(exampleBench('opamp')); assert.deepEqual(inputsOf(b).map((x) => x.role), ['signal', 'power', 'power']);
  const was = JSON.stringify(b.elements.map((e) => [e.name, e.dc, e.wave])), t = b.live.t; await go(b, { outs: [placesOf(b)[0].node] });
  assert.equal(JSON.stringify(b.elements.map((e) => [e.name, e.dc, e.wave])), was); assert.equal(b.live.t, t);
});

test('信号ごとに見る出力を決められる。相手の無い出力は黙って飛ばさない', async () => {
  const src = [{ name: 'VT1', node: 'a', el: sin(1, 1000) }, { name: 'VT2', node: 'b', el: sin(1, 100) }], t = 'R1 a x 1k\nR2 x 0 1k\nR3 b y 1k\nR4 y 0 1k';
  assert.equal((await go(deck(t, src), { outs: ['x', 'y'] })).count.bad, 2); // 組を決めなければ、無関係な組も「届いていない」
  let r = await go(deck(t, src), { outs: ['x', 'y'], pairs: { VT1: ['x'], VT2: ['y'] } });
  assert.equal(r.count.bad, 0); assert.equal(r.text.match(/○ 出力 [xy] に届きます/g).length, 2);
  r = await go(deck(t.replace('R3 b y 1k\n', ''), src), { outs: ['x', 'y'], pairs: { VT1: ['x'], VT2: ['y'] } }); assert.match(r.text, /× 出力 y に信号が届いていません/);
  r = await go(deck(t, src), { outs: ['x', 'y'], pairs: { VT1: ['x'], VT2: [] } }); assert.match(r.text, /〔出力 y〕\n△ どの信号でも見る出力に選ばれていない/);
});

test('動かす信号を 1 つに決めると、ほかの信号は止まる（審査は全部の信号を見る）', async () => {
  const b = deck('R1 a 0 1k\nR2 b 0 1k', [{ name: 'VT1', node: 'a', el: sin(1, 1000) }, { name: 'VT2', node: 'b', el: sin(1, 1e6, 2) }]);
  b.project.sim.review = { roles: {}, play: 'VT1' }; b.build({ reset: true });
  const e = b.playing().elements; assert.ok(e.find((x) => x.name === 'VT1').wave); assert.deepEqual([e.find((x) => x.name === 'VT2').wave, e.find((x) => x.name === 'VT2').dc], [undefined, 2]);
  assert.equal(inputsOf(b).filter((x) => x.role === 'signal').length, 2);
});
