import test from 'node:test';
import assert from 'node:assert/strict';
import { EXAMPLES, exampleBench, emptyBench, Bench, drawTwo } from '../js/sim/bench.js';
import { autoTime } from '../js/sim/live.js';
import { ascToNetlist, ascDrawing } from '../js/sim/asc.js';
import { addWirePath, addComponent } from '../js/schematic/model.js';
import { getSymbol } from '../js/schematic/symbols.js';

const part = (b, ref) => b.drawing.parts.find((p) => p.ref === ref);
const run = (b, T, n = 60, f = () => {}) => { b.live.tmax = Math.min(autoTime(b.elements).T / 50, T / n); for (let i = 0; i < n; i++) { b.live.advance(T / n, 1e9); f(); } };
/** 線の電流と端子の電流を足すと、どの点でも 0（GND 記号・ラベルのある点は除く） */
function kcl(b) {
  const I = b.flow((p, k) => b.pinI(p, k)), at = new Map(), key = (q) => `${q.x.toFixed(3)},${q.y.toFixed(3)}`, add = (q, i) => at.set(key(q), (at.get(key(q)) || 0) + i);
  b.drawing.wires.forEach((w, k) => { add(w.a, I[k]); add(w.b, -I[k]); });
  for (const p of b.drawing.parts) if (!p.power) p.pins.forEach((q, k) => add(q, b.pinI(p, k)));
  for (const p of b.drawing.parts) if (p.power) p.pins.forEach((q) => at.delete(key(q)));
  for (const l of b.drawing.labels) at.delete(key(l));
  return Math.max(...[...at.values()].map(Math.abs));
}

for (const ex of EXAMPLES) test(`例「${ex.name}」が動き、部品はすべてつながり、点ごとの電流の合計は 0`, () => {
  const b = new Bench(exampleBench(ex.id)); assert.equal(b.error, '');
  assert.equal(b.netlist.problems.filter((p) => /未接続/.test(JSON.stringify(p)) && !/U\d+\.(8|4)/.test(JSON.stringify(p))).length, 0);
  run(b, autoTime(b.elements).T * 2);
  for (const s of b.project.sim.scopes) assert.ok(part(b, s.ref)?.els.length, s.ref);
  const imax = Math.max(1e-9, ...b.drawing.parts.filter((p) => !p.power).flatMap((p) => p.pins.map((_, k) => Math.abs(b.pinI(p, k)))));
  assert.ok(kcl(b) < imax * 0.01 + 1e-6, `${kcl(b)} / ${imax}`);
});

test('例の結果が、手で計算した値と合う', () => {
  let b = new Bench(exampleBench('divider')); run(b, 0.1); assert.ok(Math.abs(b.read(part(b, 'R1')).v - 4.39) < 0.01); // 5k と 5k//100k
  b = new Bench(exampleBench('opamp')); let hi = 0; run(b, 2e-3, 400, () => { hi = Math.max(hi, b.read(part(b, 'R3')).v); }); assert.ok(Math.abs(hi - 5) < 0.05, `${hi}`); // 0.5V × 10
  b = new Bench(exampleBench('psu')); run(b, 0.2); assert.ok(Math.abs(b.read(part(b, 'R1')).v - 5) < 0.05);
  b = new Bench(exampleBench('buck')); let s = 0, n = 0; run(b, 5e-3, 5000, () => { if (b.live.t > 4e-3) { s += b.read(part(b, 'R1')).v; n++; } }); assert.ok(s / n > 5 && s / n < 7, `${s / n}`); // 12V × 約 50%
  b = new Bench(exampleBench('astable')); let c = 0, was = null; run(b, 5, 2000, () => { const on = b.read(part(b, 'D1')).i > 3e-3; if (was != null && on !== was) c++; was = on; }); assert.ok(c >= 6, `切り替わり ${c}`);
});

test('スイッチを切り替えても、コンデンサの電圧は続きから', () => {
  const p = exampleBench('rlc'), b = new Bench(p), sw = part(b, 'SW1');
  p.sim.models[sw.id] = { params: { state: 'closed' } }; b.build(); run(b, 0.05); const v = b.read(part(b, 'C1')).v; assert.ok(v > 4.5);
  p.sim.models[sw.id] = { params: { state: 'open' } }; b.build(); assert.ok(Math.abs(b.read(part(b, 'C1')).v - v) < 0.01);
  run(b, 0.05); assert.ok(b.read(part(b, 'C1')).v < 0.1);
});

test('どの向きに引いても、始まりと終わりがつながる', () => {
  for (const kind of ['resistor', 'led', 'vdc', 'electrolytic', 'inductor', 'schottky']) for (const [x, y] of [[12, 0], [-12, 0], [0, 12], [0, -12], [3, 1], [10, 6], [-5, 11]]) {
    const p = emptyBench(), sh = p.schematic.sheets[0], { end } = drawTwo(sh, kind, { x: 0, y: 0 }, { x, y });
    addComponent(sh, 'gnd', 0, 0); const far = Math.abs(x) >= 8 || Math.abs(y) >= 8 ? { x, y } : end; const r = drawTwo(sh, 'resistor', far, { x: far.x + 30, y: far.y }).c;
    const b = new Bench(p), q = b.drawing.parts.find((k) => k.kind === kind && k.id !== r.id), o = b.drawing.parts.find((k) => k.id === r.id);
    assert.ok(q.pins.some((k) => k.node === '0') && q.pins.some((k) => k.node === o.pins[0].node || k.node === o.pins[1].node), `${kind} ${x},${y}`);
  }
});

const ASC = ['Version 4', 'SHEET 1 880 680', 'WIRE 192 96 96 96', 'WIRE 352 96 272 96', 'WIRE 96 128 96 96', 'WIRE 352 128 352 96', 'WIRE 96 240 96 208', 'WIRE 352 240 352 192', 'WIRE 352 240 96 240', 'FLAG 96 240 0', 'FLAG 352 96 out', 'SYMBOL voltage 96 112 R0', 'SYMATTR InstName V1', 'SYMATTR Value SINE(0 5 1k)', 'SYMBOL res 288 80 R90', 'SYMATTR InstName R1', 'SYMATTR Value 1k', 'SYMBOL cap 336 128 R0', 'SYMATTR InstName C1', 'SYMATTR Value 100n', 'TEXT 96 280 Left 2 !.tran 5m', ''].join('\n');
test('.asc の配置・はしご形のどちらでも、同じ電圧になり、点ごとの電流の合計は 0', () => {
  const v = [];
  for (const deckArt of [ascDrawing(ASC), null]) {
    const p = emptyBench(); p.sim = { useDeck: true, deck: ascToNetlist(ASC, 'rc.asc'), deckArt };
    const b = new Bench(p); assert.equal(b.error, ''); run(b, 1.3e-3); v.push(b.read(part(b, 'C1')).v); assert.ok(kcl(b) < 1e-5, `${kcl(b)}`);
    assert.ok(b.drawing.parts.every((q) => q.idx.every((i) => i >= 0)));
  }
  assert.ok(Math.abs(v[0] - v[1]) < 1e-9 && Math.abs(v[0]) > 0.1);
});

test('ラベルだけでつないだ回路図 → つながりの図: 値は同じ、点ごとの電流の合計は 0、部品の id は回路図のまま', () => {
  const p = emptyBench(), sh = p.schematic.sheets[0], lab = (x, y, name) => sh.labels.push({ id: `l${sh.labels.length}`, x, y, name, rot: 0 });
  const put = (kind, y, a, b, value) => { const { c, end } = drawTwo(sh, kind, { x: 0, y }, { x: 8, y }, { value }); lab(0, y, a); lab(end.x, y, b); return c; };
  put('vdc', 0, 'GND', 'VIN', 'DC 9'); const r = put('resistor', 20, 'VIN', 'B', '10k'); put('resistor', 40, 'VIN', 'C', '470'); put('led', 60, 'E', 'GND', 'Red'); put('capacitor', 80, 'B', 'GND', '100n');
  const q = addComponent(sh, 'npn', 40, 10); lab(36, 10, 'B'); lab(42, 6, 'C'); lab(42, 14, 'E');
  const a = new Bench(p), b = new Bench(p, { flat: true }); assert.equal(b.error, ''); assert.equal(b.drawing.type, 'flat');
  for (const z of [a, b]) run(z, 0.02);
  assert.ok(b.read(part(b, 'D1')).i > 1e-3); for (const ref of ['R1', 'R2', 'D1']) assert.ok(Math.abs(a.read(part(a, ref)).i - b.read(part(b, ref)).i) < 1e-9, ref);
  assert.deepEqual([part(b, 'R1').id, part(b, 'Q1').id], [r.id, q.id]); assert.ok(kcl(b) < 1e-6, `${kcl(b)}`);
});

test('電源の無い回路に電源をつなぐ。つないだ端子のネットの名前が変わっても付いていく', () => {
  const p = emptyBench(), sh = p.schematic.sheets[0], { c } = drawTwo(sh, 'resistor', { x: 0, y: 0 }, { x: 0, y: 12 }, { value: '1k' }); addComponent(sh, 'gnd', 0, 12);
  let b = new Bench(p); const pin = part(b, 'R1').pins.find((q) => q.node !== '0');
  addWirePath(sh, [{ x: 0, y: 0 }, { x: 10, y: 0 }]); drawTwo(sh, 'capacitor', { x: 10, y: 0 }, { x: 10, y: 12 }); addWirePath(sh, [{ x: 10, y: 12 }, { x: 0, y: 12 }]);
  b.build(); p.sim.sources.push({ type: 'V', name: 'VT1', pos: 'x', neg: 'GND', dc: '5', wave: { type: 'none', p: [] }, at: { compId: c.id, pin: pin.num } });
  b.build(); assert.equal(b.error, ''); run(b, 0.01); assert.ok(Math.abs(b.read(part(b, 'R1')).i - 5e-3) < 1e-6);
  sh.labels.push({ id: 'l1', x: 10, y: 0, name: 'OUT', rot: 0 }); b.build(); run(b, 0.001); assert.equal(p.sim.sources[0].pos, 'OUT'); assert.ok(Math.abs(b.read(part(b, 'R1')).i - 5e-3) < 1e-6);
});

test('ラベルだけの図で足の多い IC にモデルがあっても、つながりの図にできる', () => {
  const p = emptyBench(), sh = p.schematic.sheets[0], c = addComponent(sh, 'ic', 0, 0, { value: 'X', pinCount: 12 });
  const sym = getSymbol(c); for (const [n, net] of [[1, 'A'], [12, 'GND']]) { const q = sym.pins.find((k) => k.num === String(n)); sh.labels.push({ id: `l${n}`, x: q.x + c.x, y: q.y + c.y, name: net }); }
  p.sim = { models: { [c.id]: { mode: 'spice', spice: 'Z' } }, sources: [], lib: `.subckt Z ${Array.from({ length: 12 }, (_, i) => `p${i + 1}`).join(' ')}\nR1 p1 p12 1k\n.ends` };
  const b = new Bench(p, { flat: true }); assert.equal(b.error, ''); assert.equal(b.drawing.parts.find((x) => x.ref === c.ref).pins.length, 12);
});

test('同じネットの端子が 2 本ある部品も、電流の合計と電力が合う', () => {
  // ダイオード接続の MOSFET（ゲートとドレインが同じネット）
  const p = emptyBench(), sh = p.schematic.sheets[0];
  p.sim = { useDeck: true, deck: '* t\nV1 a 0 5\nR1 a d 1k\nM1 d d 0 0 MX\n.model MX NMOS(VTO=1 KP=1m)\n.end\n' };
  const b = new Bench(p); assert.equal(b.error, ''); run(b, 1e-3);
  const m = b.read(part(b, 'M1')), r = b.read(part(b, 'R1')), v = Math.max(...m.V);
  assert.ok(sh && Math.abs(r.i) > 1e-4);
  const into = m.I.reduce((s, i, k) => s + (Math.abs(m.V[k] - v) < 1e-9 ? i : 0), 0);
  assert.ok(Math.abs(into - Math.abs(r.i)) < 1e-6, `${into} / ${r.i}`);
  assert.ok(Math.abs(m.P - v * Math.abs(r.i)) < 1e-6, `${m.P}`);
});
