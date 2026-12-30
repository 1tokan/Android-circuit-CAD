import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSpice, flatten, toCircuit } from '../js/sim/spice.js';
import { Simulator } from '../js/sim/engine.js';
import { Live, nextCorner, autoTime, periodOf } from '../js/sim/live.js';

const circ = (t) => toCircuit(flatten(parseSpice(`* t\n${t}\n.end\n`)));
const run = (l, t) => { while (l.t < t * (1 - 1e-9)) l.step(t); };

const CASES = {
  RC: ['V1 a 0 PULSE(0 5 0 1u 1u 1m 2m)\nR1 a b 1k\nC1 b 0 470n', 'b', 5e-3, 20e-6],
  半波整流: ['V1 a 0 SIN(0 10 50)\nD1 a b DX\nC1 b 0 100u\nR1 b 0 1k\n.model DX D(IS=1e-9 N=1.8 RS=0.1 CJO=10p)', 'b', 0.05, 2e-4],
  RLC: ['V1 a 0 PULSE(0 5 0 1u 1u 1 2)\nR1 a b 10\nL1 b c 10m\nC1 c 0 1u', 'c', 3e-3, 10e-6],
  トランジスタ: ['V1 vcc 0 9\nV2 in 0 SIN(0 0.01 1k)\nC1 in b 10u IC=0\nR1 vcc b 100k\nR2 b 0 22k\nRC vcc c 2.2k\nRE e 0 1k\nQ1 c b e QX\n.model QX NPN(IS=1e-14 BF=200 CJE=10p CJC=5p)', 'c', 3e-3, 10e-6],
};
for (const [name, [net, node, T, tmax]] of Object.entries(CASES)) {
  test(`動かしながらの計算は、時間を決めた過渡解析と同じ: ${name}`, async () => {
    const s = new Simulator(circ(net)), r = await s.tran(tmax, T, { uic: true }), k = r.names.indexOf(`V(${node})`);
    const l = new Live(circ(net), { tmax });
    let worst = 0;
    const amp = Math.max(...r.y[k].map(Math.abs));
    for (let j = 1; j <= 20; j++) {
      const t = (T * j) / 20; run(l, t);
      let i = r.t.findIndex((x) => x >= t * (1 - 1e-9)); if (i < 1) i = r.t.length - 1;
      const f = (t - r.t[i - 1]) / (r.t[i] - r.t[i - 1]), want = r.y[k][i - 1] + f * (r.y[k][i] - r.y[k][i - 1]);
      worst = Math.max(worst, Math.abs(l.v(node) - want));
    }
    assert.ok(worst < amp * 0.01, `${worst} / ${amp}`);
  });
}

test('値を変えても、コンデンサの電圧とコイルの電流は続きから', () => {
  const net = (r, sw) => circ(`V1 a 0 5\nR1 a b ${r}\nC1 b 0 10u\nR2 b c ${sw}\nL1 c 0 10m`);
  const l = new Live(net('1k', '1G'), { tmax: 1e-4 });
  run(l, 0.01);
  const v = l.v('b'); assert.ok(Math.abs(v - 5 * (1 - Math.exp(-1))) < 0.02, `${v}`);
  l.load(net('2k', '1G')); assert.ok(Math.abs(l.v('b') - v) < 1e-6); assert.equal(l.t > 0.0099, true);
  run(l, 0.03); assert.ok(Math.abs(l.v('b') - (5 - (5 - v) * Math.exp(-1))) < 0.02);
  // スイッチを閉じると放電する（電圧はすぐには変わらない）
  const v2 = l.v('b'); l.load(net('2k', '10')); assert.ok(Math.abs(l.v('b') - v2) < 1e-6);
  run(l, 0.0305); const il = l.st.inds.get('L1').i; assert.ok(il > 0.005);
  l.load(net('2k', '20')); assert.ok(Math.abs(l.x[l.sim.elements.find((e) => e.name === 'L1').br] - il) < 1e-6);
});

test('端子に流れ込む電流の合計は、素子ごとに 0、節点ごとにも 0', () => {
  const l = new Live(circ(`${CASES.トランジスタ[0]}\nM1 vcc g o o MX\nR9 c g 1k\nR8 o 0 100\n.model MX NMOS(VTO=1 KP=0.1 CGSO=100p)\nQ2 e c 0 PX\n.model PX PNP(IS=1e-14 BF=100)`), { tmax: 1e-5 });
  run(l, 1.3e-3);
  const at = new Map();
  for (const e of l.sim.elements) {
    const i = l.into(e);
    assert.ok(Math.abs(i.reduce((a, b) => a + b, 0)) < 1e-9, e.name);
    e.ni.forEach((n, k) => at.set(n, (at.get(n) || 0) + i[k]));
  }
  for (const [n, i] of at) if (n) assert.ok(Math.abs(i) < 2e-6, `${l.sim.nodeNames[n]}: ${i}`);
});

test('パルスの次の角・周期・見やすい時間', () => {
  const e = circ('V1 a 0 PULSE(0 5 1m 1u 1u 0.5m 1m)').elements[0];
  assert.ok(Math.abs(nextCorner(e, 0) - 1e-3) < 1e-12);
  assert.ok(Math.abs(nextCorner(e, 1234.5672) - (1234.567 + 1e-6 + 0.5e-3)) < 1e-9);
  assert.equal(periodOf(e), 1e-3);
  assert.equal(autoTime(circ('V1 a 0 SIN(0 1 50)\nR1 a 0 1k').elements).T, 0.02);
  const a = autoTime(circ('V1 a 0 5\nR1 a b 1k\nC1 b 0 100u').elements); assert.ok(Math.abs(a.T - 0.1) < 1e-9 && a.fast === 0);
});

test('時間が長く経っても進み続ける（パルスの角を見失わない）', () => {
  const l = new Live(circ('V1 a 0 PULSE(0 5 0 10n 10n 5u 10u)\nR1 a b 100\nC1 b 0 10n'), { tmax: 2e-7 });
  l.t = 100; l.corner = null; l.tPrev = 100;
  let hi = 0, lo = 9; const end = 100 + 50e-6;
  while (l.t < end - 1e-9) { l.step(end); hi = Math.max(hi, l.v('b')); lo = l.t > 100 + 20e-6 ? Math.min(lo, l.v('b')) : lo; }
  assert.ok(hi > 4.8 && lo < 0.2, `${hi} ${lo}`);
});

test('途中で信号を止めても、抵抗の無いコンデンサの輪に電流の振動が残らない', () => {
  const net = (v) => circ(`V1 a 0 ${v}\nC1 a b 1u\nC2 b 0 1u\nR1 b 0 1Meg`);
  const l = new Live(net('SIN(0 1 1k)'), { tmax: 1e-5 });
  run(l, 3.3e-4); l.load(net('0'));
  l.step(1); l.step(1);
  for (let i = 0; i < 6; i++) { l.step(1); const c = l.sim.elements.find((e) => e.name === 'C1' || e.name === 'c1'); assert.ok(Math.abs(l.into(c)[0]) < 1e-6, `${l.into(c)[0]}`); }
});
