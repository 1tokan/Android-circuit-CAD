import test from 'node:test';
import assert from 'node:assert/strict';
import { BenchLog, waveStats, partState, logChanges } from '../js/sim/benchlog.js';
import { Bench, exampleBench } from '../js/sim/bench.js';

test('サイン波の平均・実効値・周波数は、周期の途中で切れていても合う', () => {
  const t = [], v = []; for (let k = 0; k <= 1370; k++) { t.push(k * 1e-4); v.push(2 + 3 * Math.sin(2 * Math.PI * 50 * k * 1e-4)); }
  const s = waveStats(t, v); assert.ok(Math.abs(s.avg - 2) < 0.02 && Math.abs(s.rms - Math.sqrt(4 + 4.5)) < 0.02 && Math.abs(s.f - 50) < 0.1, JSON.stringify(s));
});

test('CSV: 途中で増えた列・消えた列は空欄。名前の , と " を囲む', () => {
  const l = new BenchLog(); l.add(0, [['V(a)', 1], ['I(R1)', 0.5]]); l.add(1e-3, [['V(a)', 2], ['V(b,"c)', 3]]);
  assert.equal(l.csv(), '\uFEFFtime[s],V(a)[V],I(R1)[A],"V(b,""c)[V]"\n0,1,0.5,\n0.001,2,,3\n');
});

test('長い記録は間引いても、始まりから終わりまで等しい間隔で残り、上限を超えない', () => {
  const l = new BenchLog(3000); let n = 0;
  for (let k = 0; k < 50000; k++) { const t = k * 1e-3; if (l.wants(t)) { l.add(t, [['V(a)', t]]); n = Math.max(n, l.t.length * 2); } }
  assert.ok(n <= 3000 && l.t[0] === 0 && l.t.at(-1) > 49.5 && l.thin > 3, `${n} ${l.t.at(-1)}`);
  assert.ok(l.t.every((t, i) => l.cols.get('V(a)')[i] === t));
  const gaps = l.t.slice(1).map((t, i) => t - l.t[i]); assert.ok(Math.max(...gaps) < Math.min(...gaps) * 4.1, `${Math.min(...gaps)} ${Math.max(...gaps)}`);
});

test('操作の記録: スイッチは 1 回ずつ、つまみは始めと終わりだけの 1 行、結果は最後の操作の後だけ', () => {
  const p = exampleBench('switch'), b = new Bench(p), l = new BenchLog(), sw = b.drawing.parts.find((q) => q.ref === 'SW1'), r = p.schematic.sheets[0].components.find((c) => c.ref === 'R1');
  let was = partState(b.drawing); const go = (t) => { b.build(); const n = partState(b.drawing); logChanges(l, t, was, n); was = n; l.cut(t); };
  p.sim.models[sw.id] = { params: { state: 'closed' } }; go(1); p.sim.models[sw.id] = { params: { state: 'open' } }; go(2);
  for (const v of ['400', '700', '1k']) { r.props.value = v; go(3); }
  assert.deepEqual(l.events.map((e) => e.text), ['SW1: 切 → 入', 'SW1: 入 → 切', 'R1: 330 → 1k']);
  for (let k = 0; k < 100; k++) l.add(k / 10, [['V(a)', k / 10 <= 3 ? 9 : 1]]);
  assert.deepEqual(l.results().map((x) => [x.name, x.hi, x.lo, x.avg.toFixed(3)]), [['V(a)', 1, 1, '1.000']]);
  const t = l.text({ app: '0', name: '例', parts: ['R1  1k'], notes: [], error: '' }); assert.match(t, /3s {2}R1: 330 → 1k/); assert.match(t, /最後の操作 3s の後/);
});
