// LTspice から取り入れた機能の試験（ngspice との照合は tests/tools/sim-ngspice-lt.mjs、.asc の照合は tests/tools/asc-verify.mjs）
import test from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation, exportNetlist } from '../js/sim/run.js';
import { addTraces } from '../js/sim/measure.js';
import { writeWav } from '../js/sim/raw.js';
import { ascToNetlist, decodeLtspice } from '../js/sim/asc.js';
import { rationalOf } from '../js/sim/expr.js';
import { parseSpice } from '../js/sim/spice.js';

const run = (body, opt = {}) => runSimulation({ name: 'x', sim: { deck: `t\n${body}\n.end`, useDeck: true, ...opt } });
const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= tol, `${m}: ${a} と ${b}`);
const col = (r, n) => { const i = r.names.indexOf(n); assert.ok(i >= 0, `${n} が無い: ${r.names}`); return (r.tran || r.dc)?.y[i] ?? r.op.values[i]; };
const at = (r, n, t) => { const x = r.tran.t, y = col(r, n), k = x.findIndex((v) => v >= t); return k < 1 ? y[0] : y[k - 1] + ((y[k] - y[k - 1]) * (t - x[k - 1])) / (x[k] - x[k - 1]); };
const mag = (r, n, k) => { const i = r.names.indexOf(n); return Math.hypot(r.ac.re[i][k], r.ac.im[i][k]); };

test('B 素子の ddt()・idt()・delay()・idtmod()', async () => {
  const r = await run('V1 a 0 SIN(0 1 1k)\nR1 a 0 1k\nB1 d 0 V=ddt(V(a))/6283.185307\nB2 i 0 V=2+idt(V(a),0.5)*6283.185307\nB3 l 0 V=delay(V(a),0.1m)\nB4 m 0 V=idtmod(1000,0,1)\nR2 d 0 1k\nR3 i 0 1k\nR4 l 0 1k\nR5 m 0 1k\n.tran 2u 3m 0 2u');
  for (const t of [0.13e-3, 1.27e-3, 2.61e-3]) {
    const w = 2 * Math.PI * 1e3;
    near(at(r, 'V(d)', t), Math.cos(w * t), 1e-3, 'ddt');
    near(at(r, 'V(i)', t), 2 + 0.5 * w + 1 - Math.cos(w * t), 1e-2, 'idt');
    near(at(r, 'V(l)', t), Math.sin(w * Math.max(0, t - 0.1e-3)), 1e-3, 'delay');
    near(at(r, 'V(m)', t), (t * 1000) % 1, 1e-2, 'idtmod');
  }
  await assert.rejects(run('B1 a 0 V=idt(1,0,V(a))\nR1 a 0 1\n.tran 1m'), /リセット/);
});

test('Laplace: 式を比にする・遅れ・解けない式は断る', async () => {
  const q = rationalOf('exp(-s*1u)*{k}/(1+s/1000)^2', { params: new Map([['k', 3]]) });
  assert.deepEqual([q.num.map((x) => +x.toPrecision(6)), q.den.map((x) => +x.toPrecision(6)), q.delay], [[3], [1, 0.002, 1e-6], 1e-6]);
  assert.throws(() => rationalOf('sqrt(s)'), /Laplace/);
  const r = await run('V1 a 0 AC 1 PULSE(0 1 0 1n 1n 1 2)\nR1 a 0 1k\nE1 o 0 a 0 Laplace=exp(-s*0.5m)/(1+1m*s)\nR2 o 0 1k\n.tran 5u 4m 0 5u');
  near(at(r, 'V(o)', 0.4e-3), 0, 1e-3, '遅れの前'); near(at(r, 'V(o)', 2.5e-3), 1 - Math.exp(-2), 2e-3, '1 次遅れ');
  await assert.rejects(run('V1 a 0 1\nE1 o 0 a 0 Laplace=s\nR2 o 0 1k\n.op'), /次数/);
});

test('論理（A 素子）: 動作点・遅れ・D フリップフロップの分周・シュミット・XOR', async () => {
  const op = await run('V1 a 0 1\nV2 b 0 0\nA1 a b 0 0 0 n1 y1 0 AND\nA2 a b 0 0 0 n2 y2 0 OR Vhigh=5 Ref=0.5\nA3 a b 0 0 0 0 y3 0 XOR\nR1 y1 0 1k\nR2 y2 0 1k\nR3 n1 0 1k\nR4 n2 0 1k\nR5 y3 0 1k\n.op');
  near(col(op, 'V(y1)'), 0, 1e-6, 'AND'); near(col(op, 'V(n1)'), 1000 / 1001, 1e-6, '/AND'); near(col(op, 'V(y2)'), 5000 / 1001, 1e-6, 'OR'); near(col(op, 'V(y3)'), 1000 / 1001, 1e-6, 'XOR');
  const d = await run('V1 c 0 PULSE(0 1 1u 1n 1n 1u 2u)\nA1 qn 0 c 0 0 qn q 0 DFLOP Td=10n Trise=5n\nR1 q 0 1k\nR2 qn 0 1k\n.tran 10n 20u');
  const q = col(d, 'V(q)'); let ups = [];
  q.forEach((y, k) => { if (k && q[k - 1] < 0.5 && y >= 0.5) ups.push(d.tran.t[k]); });
  assert.equal(ups.length, 5, `分周: ${ups}`); near(ups[0], 1e-6 + 0.5e-9 + 12.5e-9, 6e-9, '最初の立ち上がり'); near(ups[1] - ups[0], 4e-6, 1e-8, '周期が 2 倍');
  // シュミットの弛張発振: f = 1/(2RC·ln((Vh−Vl')/(Vh−Vh'))) = しきい値 0.4・0.6
  const s = await run('A1 x 0 0 0 0 y 0 0 SCHMITT Vt=0.5 Vh=0.1\nR1 y x 10k\nC1 x 0 1n IC=0\n.tran 0.1u 100u uic\n.meas T TRIG V(x)=0.5 RISE=3 TARG V(x)=0.5 RISE=4');
  near(s.meas[0].value, 2e-5 * Math.log(0.6 / 0.4), 2e-7, '発振の周期');
  await assert.rejects(run('A1 a b c 0 0 0 y 0 XOR\nR1 y 0 1\n.op'), /2 入力/);
});

test('理想ダイオード（Ron・Roff・Vfwd・Vrev・Ilimit）', async () => {
  const r = await run('I1 0 a 1\nD1 a 0 DI\nV2 b 0 -10\nR2 b c 1\nD2 c 0 DI\n.model DI D(Ron=0.1 Roff=1Meg Vfwd=0.4 Vrev=5 Rrev=0.2)\n.op');
  near(col(r, 'V(a)'), 0.5, 1e-4, '順方向'); near(col(r, 'V(c)'), -5 - 0.2 * (5 / 1.2), 1e-4, '逆方向');
  const l = await run('V1 a 0 100\nR1 a b 1m\nD1 b 0 DL\n.model DL D(Ron=0.1 Vfwd=0 Ilimit=2)\n.op');
  near(-col(l, 'I(V1)'), 2, 1e-3, 'Ilimit');
});

test('.net: 50Ω の減衰器と LC の S・Z', async () => {
  // Π 形 6dB: 150.5Ω・37.35Ω・150.5Ω
  const r = await run('V1 in 0 AC 1 Rser=50\nR1 in 0 150.48\nR2 in out 37.352\nR3 out 0 150.48\nR4 out 0 50\n.ac list 1k 1Meg\n.net I(R4) V1');
  near(mag(r, 'S11', 0), 0, 1e-4, 'S11'); near(mag(r, 'S21', 0), 10 ** (-6 / 20), 1e-4, 'S21'); near(mag(r, 'S12', 1), 10 ** (-6 / 20), 1e-4, 'S12'); near(mag(r, 'Zin', 0), 50, 1e-2, 'Zin');
  assert.deepEqual(r.ac.f, [1e3, 1e6]);
  const z11 = 1 / (1 / 150.48 + 1 / (37.352 + 150.48)), z21 = z11 * 150.48 / (37.352 + 150.48);
  near(mag(r, 'Z11', 0), z11, 1e-3, 'Z11'); near(mag(r, 'Z21', 0), z21, 1e-3, 'Z21'); near(mag(r, 'Y11', 0), 1 / 150.48 + 1 / 37.352, 1e-6, 'Y11'); near(mag(r, 'Y21', 0), 1 / 37.352, 1e-6, 'Y21');
  const one = await run('I1 0 in AC 1\nR1 in 0 100\n.ac list 1k\n.net I1 Rin=50');
  near(mag(one, 'S11', 0), 1 / 3, 1e-9, '1 端子対の S11');
});

test('指令: .dc list・dec、.step のモデルの値、.ic・startup、.param の順番・.options、.step だけの名前', async () => {
  const dc = await run('V1 a 0 0\nR1 a 0 1k\n.dc V1 list 1 3 7'); assert.deepEqual(dc.dc.x, [1, 3, 7]);
  const de = await run('I1 0 a 0\nR1 a 0 1k\n.dc dec I1 1u 1m 1'); assert.equal(de.dc.x.length, 4); near(de.dc.x[1], 1e-5, 1e-12, 'dec');
  const st = await run('V1 a 0 5\nI1 0 b 10u\nR1 a c 1k\nQ1 c b 0 QN\n.model QN NPN(BF=100)\n.step NPN QN(BF) list 50 100\n.op');
  near((5 - st.stepRuns[0].op.values[st.names.indexOf('V(c)')]), 0.5, 1e-3, 'BF=50'); near((5 - st.stepRuns[1].op.values[st.names.indexOf('V(c)')]), 1, 1e-3, 'BF=100');
  const ic = await run('L1 a 0 1m\nR1 a 0 1\n.ic I(L1)=2\n.tran 1u 1m'); near(at(ic, 'V(a)', 1e-3), -2 * Math.exp(-1), 1e-3, '.ic I(L)');
  const su = await run('V1 a 0 5\nR1 a b 1\nC1 b 0 1n\n.tran 1u 40u startup'); near(at(su, 'V(b)', 0), 0, 1e-6, 'startup の最初'); near(at(su, 'V(a)', 10e-6), 2.5, 1e-3, 'startup の途中'); near(at(su, 'V(b)', 39e-6), 5, 1e-4, 'startup の後');
  const pr = await run('.param b={a+1}\n.param a=2\nV1 x 0 {b}\nR1 x 0 {rr}\n.step param rr 1 2 1\n.options reltol=1e-6 foo=1\n.op');
  near(col(pr, 'V(x)'), 3, 1e-9, '後ろの .param'); assert.equal(pr.stepRuns.length, 2); assert.ok(pr.warnings.some((w) => /foo/.test(w)));
  const fr = await run('.param freq=10k\nV1 x 0 {freq}\nR1 x 0 1\n.op'); near(col(fr, 'V(x)'), 1e4, 1e-6, 'freq という名前の .param');
});

test('モンテカルロ: mc()・gauss()・flat() は組ごとに変わり、やり直すと同じ', async () => {
  const net = 'V1 a 0 1\nR1 a b {mc(1k,0.05)}\nR2 b 0 {mc(1k,0.05)}\n.step param run 1 200 1\n.op';
  const r = await run(net), r2 = await run(net), i = r.names.indexOf('V(b)');
  const v = r.stepRuns.map((x) => x.op.values[i]);
  assert.deepEqual(v, r2.stepRuns.map((x) => x.op.values[i]));
  assert.ok(Math.min(...v) > 0.474 && Math.max(...v) < 0.526 && Math.max(...v) - Math.min(...v) > 0.03, `${Math.min(...v)}〜${Math.max(...v)}`);
  near(v.reduce((a, b) => a + b) / v.length, 0.5, 0.003, '平均');
});

test('式の波形（Add Trace）: 過渡の電力・AC の複素数の比・誤りの知らせ', async () => {
  const r = await run('V1 a 0 SIN(0 2 1k) AC 1\nR1 a b 1k\nC1 b 0 1u\n.tran 5u 2m 0 5u');
  assert.deepEqual(addTraces(r, ['V(a,b)*I(R1)', 'V(nai)'], r.scope).map((e) => e.expr), ['V(nai)']);
  const k = 200; near(col(r, '=V(a,b)*I(R1)')[k], (col(r, 'V(a)')[k] - col(r, 'V(b)')[k]) ** 2 / 1000, 1e-12, '電力');
  const a = await run('V1 a 0 AC 1\nR1 a b 1k\nC1 b 0 1u\n.ac list 159.15494');
  assert.deepEqual(addTraces(a, ['V(a)/I(R1)', 'V(b)-V(a)'], a.scope), []);
  const i = a.names.indexOf('=V(a)/I(R1)'); near(a.ac.re[i][0], 1000, 1e-3, '抵抗分'); near(a.ac.im[i][0], -1000, 1e-2, 'リアクタンス');
  near(mag(a, '=V(b)-V(a)', 0), Math.SQRT1_2, 1e-6, '複素数の差');
});

test('.wave: WAV の頭と標本', async () => {
  const r = await run('V1 a 0 SIN(0 0.5 1k)\nR1 a 0 1k\n.tran 2u 2m 0 2u\n.wave "C:\\out\\x.wav" 16 48k V(a) I(R1)');
  assert.equal(r.waves[0].file, 'x.wav');
  const b = writeWav(r, r.waves[0]), d = new DataView(b.buffer);
  assert.equal(String.fromCharCode(...b.subarray(0, 4), ...b.subarray(8, 12)), 'RIFFWAVE');
  assert.deepEqual([d.getUint16(22, true), d.getUint32(24, true), d.getUint16(34, true), d.getUint32(40, true), b.length], [2, 48000, 16, 97 * 4, 44 + 97 * 4]);
  near(d.getInt16(44 + 12 * 4, true), 16384, 3, '1/4 周期の山');
});

test('オペアンプのマクロモデル（OTA）と LTspice の UniversalOpamp の代わり', async () => {
  const b = 'VP p 0 15\nVN n 0 -15\nXU1 in fb p n out level.2 Avol=1Meg GBW=10Meg Slew=1Meg Rail=1\nR1 out fb 9k\nR2 fb 0 1k\n';
  const o = await run(`${b}V1 in 0 1\n.op`); near(col(o, 'V(out)'), 10, 1e-3, '利得'); assert.ok(o.warnings.some((w) => /level\.2/.test(w)));
  near(col(await run(`${b}V1 in 0 3\n.op`), 'V(out)'), 14, 0.02, '飽和');
  const a = await run(`${b}V1 in 0 AC 1\n.ac list 1Meg`); near(mag(a, 'V(out)', 0), 10 / Math.SQRT2, 0.02, 'GBW');
  const s = await run(`${b}V1 in 0 PULSE(-0.5 0.5 1u 1n 1n 50u 100u)\n.tran 20u`); near((at(s, 'V(out)', 8e-6) - at(s, 'V(out)', 4e-6)) / 4e-6, 1e6, 1e4, 'スルーレート');
});

test('LTspice の .asc: 向き・ラベル・階層・足りない記号の知らせ', async () => {
  const asc = 'Version 4\nSHEET 1 880 680\nWIRE 96 96 16 96\nWIRE 272 96 176 96\nWIRE 512 96 400 96\nWIRE 16 112 16 96\nFLAG 16 192 0\nFLAG 512 176 0\nFLAG 512 96 out\nSYMBOL voltage 16 96 R0\nSYMATTR InstName V1\nSYMATTR Value 1\nSYMBOL res 192 80 R90\nSYMATTR InstName R1\nSYMATTR Value 1k\nSYMBOL sub 272 96 R0\nSYMATTR InstName X1\nSYMBOL res 496 80 R0\nSYMATTR InstName R2\nSYMATTR Value 2k\nTEXT 80 248 Left 2 !.op\\n.param q=1\nTEXT 80 300 Left 2 ;注釈';
  const asy = 'Version 4\nSymbolType BLOCK\nPIN 0 0 LEFT 8\nPINATTR PinName IN\nPINATTR SpiceOrder 1\nPIN 128 0 RIGHT 8\nPINATTR PinName OUT\nPINATTR SpiceOrder 2';
  const sub = 'Version 4\nSHEET 1 880 680\nFLAG 0 16 IN\nFLAG 0 96 OUT\nSYMBOL res -16 0 R0\nSYMATTR InstName R1\nSYMATTR Value 1k';
  assert.throws(() => ascToNetlist(asc, 'x'), /sub\.asy/);
  const net = ascToNetlist(asc, 'x', new Map([['sub.asy', asy], ['sub.asc', sub]]));
  assert.match(net, /^XX1 N\d+ out sub$/m); assert.match(net, /^\.subckt sub IN OUT$/m);
  const r = await runSimulation({ name: 'x', sim: { deck: net, useDeck: true } });
  near(col(r, 'V(out)'), 0.5, 1e-9, '分圧');
  // 古い LTspice は µ を 1 バイト（Windows-1252）、新しいものは UTF-8、UTF-16 もある
  assert.equal(decodeLtspice(Uint8Array.from([0x31, 0xb5])), '1µ'); assert.equal(decodeLtspice(new TextEncoder().encode('1µ')), '1µ'); assert.equal(decodeLtspice(Uint8Array.from([0xff, 0xfe, 0x31, 0, 0xb5, 0])), '1µ');
});

test('書き出し: 新しい素子と指令を LTspice の形で書いて読み直せる', async () => {
  const lib = '.model JN NJF(VTO=-2 BETA=1m)';
  const p = parseSpice(`t\nJ1 a b 0 JN\nT1 a 0 c 0 Z0=50 Td=1n\nA1 a 0 0 0 0 0 y 0 BUF Td=1n\nE1 o 0 a 0 Laplace=1/(1+s)\n${lib}\n.end`);
  assert.deepEqual(p.elements.map((e) => e.type), ['J', 'T', 'A', 'LP']);
  const { flatten, toCircuit, writeSpice } = await import('../js/sim/spice.js');
  const text = writeSpice(toCircuit(flatten(p)), { dialect: 'ltspice' });
  assert.deepEqual(parseSpice(text).elements.map((e) => e.type), ['J', 'T', 'A', 'LP'], text);
  assert.ok(exportNetlist);
});
