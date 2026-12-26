import test from 'node:test';
import assert from 'node:assert/strict';
import { Bench, emptyBench } from '../js/sim/bench.js';
import { PROFILES, noiseAt, noiseLines, rmsOf } from '../js/sim/noise.js';
import { reviewLines, runReview } from '../js/sim/review.js';

const deck = (t, src) => { const p = emptyBench(); p.sim = { useDeck: true, deck: `* t\n${t}\n.op\n.end\n`, deckArt: null, benchSources: src }; const b = new Bench(p); assert.equal(b.error, ''); return b; };
const go = async (b, cfg) => { const r = await runReview(b, { roles: {}, limit: {}, outs: [], ...cfg }); return { ...r, text: reviewLines(r).join('\n') }; };
const vin = { name: 'VT1', node: 'VBUS', el: { dc: 5 } };

test('電圧ロス: 出口の抵抗と途中の部品で失われる電圧が、手計算と合う', async () => {
  // 5V・0.5Ω → VBUS → 0.5Ω → +5V → 49Ω: 100mA。どちらも 50mV
  const b = deck('R1 VBUS +5V 0.5\nR2 +5V 0 49', [vin]), r = await go(b, { supply: { VT1: { r: 0.5, min: 4.5 } } });
  assert.match(r.text, /VBUS に着くまでに 50mV 失われ、5V が 4\.95V/); assert.match(r.text, /R1 で 50mV 失われます/); assert.match(r.text, /最低の 4\.5V まで下がったとき、VBUS は 4\.46V|VBUS は 4\.45V/);
  assert.match(r.text, /VBUS（VT1 5V） から 100mA/);
  assert.match((await go(b, { supply: { VT1: { r: 10 } } })).text, /× VBUS に着くまでに/);
  assert.doesNotMatch((await go(b, {})).text, /電圧ロス/);
});

test('電源ノイズ: RC で減る量・電流の揺れ・LC の共振が、手計算と合う', async () => {
  // 1kΩ と 1.59155µF: 折れ点 100Hz。20kHz で 1/200。+3V3 は 10Hz で 0.995 倍
  let r = await go(deck('R1 VBUS +3V3 1k\nC1 +3V3 0 1.59155u', [vin]), { supply: { VT1: { kind: 'worst', noise: 0.1 } } });
  assert.match(r.text, /\+3V3: 音の範囲（20kHz まで）で 99\.5mV、それより上で 5\d\dµV（20kHz）|\+3V3: 音の範囲（20kHz まで）で 99\.5mV、それより上で 4\d\dµV/);
  // 0.5Ω に 100mA の揺れ → 50mV
  r = await go(deck('R1 VBUS 0 100', [vin]), { supply: { VT1: { r: 0.5, swing: 0.1 } } }); assert.match(r.text, /VBUS: 音の範囲（20kHz まで）で 49\.\dmV/);
  // 1µH と 1µF（159kHz）・0.1Ω: Q = 10
  r = await go(deck('R1 VBUS m 0.1\nL1 m +5V 1u\nC1 +5V 0 1u', [vin]), { supply: { VT1: { kind: 'worst', noise: 0.05 } } });
  assert.match(r.text, /× \+5V は 1[56]\dkHz 付近のノイズを (9\.\d+|10) 倍に増やします/);
});

test('出力に残るノイズを信号と比べる', async () => {
  const sig = { name: 'VT2', node: 'in', el: { dc: 0, wave: { type: 'sin', p: [0, 1, 1000] } } }, amp = (k) => `R1 in 0 1k\nB1 out 0 V=V(in)+${k}*(V(VBUS)-5)\nR2 out 0 1k\nR3 VBUS 0 100`;
  assert.match((await go(deck(amp('1u'), [vin, sig]), { outs: ['out'], supply: { VT1: { kind: 'worst', noise: 0.1 } } })).text, /○ 出力 out に残るのは 100nV.*-146dB/);
  assert.match((await go(deck(amp('0.1'), [vin, sig]), { outs: ['out'], supply: { VT1: { kind: 'worst', noise: 0.1 } } })).text, /× 出力 out に残るのは 10mV.*-46dB/);
});

test('動かして見る: 厳しめのノイズは正弦波。負荷の揺れは別に動かす', () => {
  const b = deck('R1 VBUS 0 100\nR2 in 0 1k', [vin, { name: 'VT2', node: 'in', el: { dc: 0, wave: { type: 'sin', p: [0, 1, 1000] } } }]);
  b.project.sim.review = { roles: {}, play: 'noise:VT1', supply: { VT1: { r: 0.5, kind: 'worst', noise: 0.1, f: 2000, swing: 0.1 } } }; b.band = 1e6; b.build({ reset: true });
  const e = b.playing().elements, v = e.find((x) => x.name === 'VT1'); assert.deepEqual(v.wave.p, [5, 0.05, 2000]); assert.equal(e.find((x) => x.name === 'VT2').wave, undefined); assert.ok(!e.some((x) => x.name === 'VT1#i'));
  b.project.sim.review.play = 'swing:VT1'; assert.ok(b.playing().elements.some((x) => x.name === 'VT1#i'));
});

test('測定値から作ったノイズ: 山から谷と実効値が、元の測定値と合う', () => {
  for (const [k, p] of Object.entries(PROFILES)) {
    const l = noiseLines(k); let lo = 9, hi = -9; for (let i = 0; i < 20000; i++) { const y = noiseAt(l, i * 5.08e-8); lo = Math.min(lo, y); hi = Math.max(hi, y); }
    assert.ok(Math.abs((hi - lo) / p.pp - 1) < 0.03, `${k} 山から谷 ${hi - lo}`); assert.ok(Math.abs(rmsOf(l) / p.rms - 1) < 0.01, `${k} 実効 ${rmsOf(l)}`);
    assert.ok(Math.abs(rmsOf(noiseLines(k, 2 * p.pp)) / p.rms - 2) < 0.02);
  }
});

test('USB の 5V は、信号を動かしている間もノイズ込みの直流。描ける速さの成分だけを乗せる', () => {
  const b = deck('R1 VBUS 0 100\nR2 in 0 1k', [vin, { name: 'VT2', node: 'in', el: { dc: 0, wave: { type: 'sin', p: [0, 1, 1000] } } }]);
  b.project.sim.review = { roles: {}, supply: { VT1: { r: 0.3, noise: 0.044 } } }; b.build({ reset: true });
  const src = () => b.playing().elements.find((x) => x.name === 'VT1');
  b.setStep(2e-5); assert.equal(src().wave.type, 'noise'); assert.ok(src().wave.lines.at(-1).f <= 5000); assert.ok(b.playing().elements.find((x) => x.name === 'VT2').wave);
  b.setStep(4e-9); assert.ok(src().wave.lines.at(-1).f > 1.9e7);
  let lo = 9, hi = 0, s = 0, n = 0; const i = b.live.sim.findNode('VBUS'), t1 = b.live.t + 2e-5; while (b.live.t < t1) { b.live.step(t1); const y = b.v(i); lo = Math.min(lo, y); hi = Math.max(hi, y); s += y; n++; }
  assert.ok(hi - lo > 0.025 && hi - lo < 0.046, String(hi - lo)); assert.ok(Math.abs(s / n - 4.985) < 0.01);
});

test('審査: 成分ごとに残る量を足し合わせる（何も挟まなければ入口と同じ、RC で手計算と合う）', async () => {
  const r = await go(deck('R1 VBUS +3V3 1k\nC1 +3V3 0 1.59155u', [vin]), { supply: { VT1: { noise: 0.044 } } });
  const l = noiseLines('phone', 0.044), g = (f) => 1 / Math.hypot(1, f / 100), want = rmsOf(l.filter((x) => x.f <= 2e4).map((x) => ({ a: x.a * g(x.f) }))) * 1e6;
  const got = Number(r.text.match(/\+3V3: 音の範囲（20kHz まで）に ([\d.]+)µV/)[1]); assert.ok(Math.abs(got / want - 1) < 0.03, `${got} ${want}`);
  assert.match(r.text, /スマホ（電池から 5V を作る）/); assert.match(r.text, /3MHz より速いひげは/);
});
