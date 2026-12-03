// 回路シミュレータ（js/sim）の試験
// 基準値は式で求まるもの（RC・利得）と、ngspice 42 で同じネットリストを計算した値（注記した所）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseValue, formatValue, spiceNum } from '../js/sim/units.js';
import { Simulator, freqList, sweepList, waveValue } from '../js/sim/engine.js';
import { parseSpice, flatten, toCircuit, writeSpice } from '../js/sim/spice.js';
import { buildCircuit, exportSpice } from '../js/sim/circuit.js';
import { runSimulation } from '../js/sim/run.js';
import { builtinFor } from '../js/sim/models.js';
import { measure, fft, valueAt } from '../js/sim/plot.js';

const deck = (text) => new Simulator(toCircuit(flatten(parseSpice(text))));
const near = (a, b, rel, msg) => assert.ok(Math.abs(a - b) <= rel * Math.max(Math.abs(b), 1e-12), `${msg}: ${a} と ${b}（許容 ${rel * 100}%）`);
const sig = (r, n) => r.names.indexOf(n);

test('値の読み書き（SI の M はメガ、SPICE の M はミリ）', () => {
  assert.equal(parseValue('4k7'), 4700);
  near(parseValue('2u2'), 2.2e-6, 1e-12, '2u2');
  near(parseValue('100nF'), 1e-7, 1e-12, '100nF');
  assert.equal(parseValue('1M'), 1e6);
  assert.equal(parseValue('1M', { spice: true }), 1e-3);
  assert.equal(parseValue('1Meg', { spice: true }), 1e6);
  assert.equal(parseValue('3V3'), 3.3);
  assert.ok(Number.isNaN(parseValue('abc')));
  assert.equal(formatValue(4700, 'Ω'), '4.7kΩ');
  assert.equal(spiceNum(2.2e-6), '2.2u');
  assert.equal(spiceNum(1e6), '1Meg');
});

test('RC 回路: 過渡（時定数）と AC（遮断周波数・位相）が式どおり', async () => {
  const s = deck('rc\nV1 in 0 PULSE(0 1 0 1n 1n 1 2) AC 1\nR1 in out 1k\nC1 out 0 1u\n.end');
  const r = await s.tran(10e-6, 5e-3);
  const i = sig(r, 'V(out)');
  for (const t of [1e-3, 2e-3, 3e-3]) near(valueAt(r.t, r.y[i], t), 1 - Math.exp(-t / 1e-3), 2e-3, `v(out) @${t}`);
  const fc = 1 / (2 * Math.PI * 1e-3);
  const a = s.ac([fc]);
  const k = sig(a, 'V(out)');
  near(Math.hypot(a.re[k][0], a.im[k][0]), Math.SQRT1_2, 1e-6, '|H(fc)|');
  near((Math.atan2(a.im[k][0], a.re[k][0]) * 180) / Math.PI, -45, 1e-6, '位相');
});

test('バイポーラの動作点が ngspice と一致（2N3904 の CE 回路。ngspice 42: v(b)=2.078686 v(c)=5.408267 v(e)=1.405720）', () => {
  const s = deck('ce\nVCC vcc 0 12\nR1 vcc b 47k\nR2 b 0 10k\nRC vcc c 4.7k\nRE e 0 1k\nQ1 c b e Q2N3904\n.model Q2N3904 NPN(IS=6.734f BF=416.4 BR=0.7371 NF=1 NR=1 VAF=74.03)\n.end');
  const r = s.op();
  near(r.values[sig(r, 'V(b)')], 2.078686, 2e-5, 'v(b)');
  near(r.values[sig(r, 'V(c)')], 5.408267, 2e-5, 'v(c)');
  near(r.values[sig(r, 'V(e)')], 1.405720, 2e-5, 'v(e)');
});

test('ダイオード: 順方向の電流がショックレーの式どおり、逆向きの降伏（ツェナー）', () => {
  const s = deck('d\nV1 a 0 0.6\nD1 a 0 DX\n.model DX D(IS=1e-14 N=1)\n.end');
  const r = s.op();
  const vt = 8.617333262e-5 * 300.15;
  near(-r.values[sig(r, 'I(V1)')], 1e-14 * (Math.exp(0.6 / vt) - 1), 1e-4, 'Id');
  const z = deck('z\nV1 in 0 12\nR1 in k 1k\nD1 0 k DZ\n.model DZ D(IS=1e-14 BV=5.1 IBV=5m NBV=1.5)\n.end').op();
  const vk = z.values[sig(z, 'V(k)')];
  assert.ok(vk > 5.0 && vk < 5.4, `ツェナー電圧 ${vk}`);
});

test('MOSFET レベル 1: オン抵抗と、P チャネルのゆっくり立ち上げ（ngspice 42 と比べた回路）', async () => {
  const s = deck('n\nVG g 0 4.5\nVD d 0 0.1\nM1 d g 0 0 NX W=1 L=1\n.model NX NMOS(LEVEL=1 VTO=1.05 KP=10.3)\n.end');
  const r = s.op();
  const id = -r.values[sig(r, 'I(VD)')];
  near(0.1 / id, 1 / (10.3 * (4.5 - 1.05 - 0.05)), 1e-3, 'Rds（線形領域）');
  // サンプルと同じ形の突入電流の制限（ngspice 42 で t(4.5V) = 9.91ms・電流の最大 約 60mA）
  const p = deck(`ss\nVBUS vbus 0 PULSE(0 5 0 100u 1m 1 2)\nM1 out g vbus vbus PX W=1 L=1\nC40 vbus g 4.7u\nR15 g 0 100k\nC39 g out 100n\nCL out 0 47u\nRL out 0 100\n.model PX PMOS(LEVEL=1 VTO=-0.9 KP=6.3 LAMBDA=0.01 CGSO=600p CGDO=60p)\n.end`);
  const t = await p.tran(100e-6, 200e-3);
  const v = t.y[sig(t, 'V(out)')];
  assert.ok(v[v.length - 1] > 4.9, `最後の電圧 ${v[v.length - 1]}`);
  const i45 = t.t[v.findIndex((x) => x >= 4.5)];
  assert.ok(i45 > 5e-3 && i45 < 200e-3, `4.5V までの時間 ${i45}`);
});

test('オペアンプ: 非反転増幅の利得・GBW・電源での飽和', async () => {
  const OA = { A: 1e5, GBW: 1e6, ROUT: 10, VOH: 1.5, VOL: 0.05 };
  const circ = (vin) => ({ nodes: ['0'], elements: [
    { type: 'V', name: 'VCC', n: ['vcc', '0'], dc: 5 },
    { type: 'V', name: 'VIN', n: ['in', '0'], dc: vin, ac: { mag: 1, ph: 0 } },
    { type: 'R', name: 'R1', n: ['out', 'fb'], value: 9e3 }, { type: 'R', name: 'R2', n: ['fb', '0'], value: 1e3 },
    { type: 'OA', name: 'U1', n: ['in', 'fb', 'out', 'vcc', '0'], model: OA }] });
  const fix = (c) => { const nodes = ['0']; for (const e of c.elements) for (const n of e.n) if (!nodes.includes(n)) nodes.push(n); return { ...c, nodes }; };
  const s = new Simulator(fix(circ(0.2)));
  const op = s.op();
  near(op.values[sig(op, 'V(out)')], 2.0, 1e-3, '利得 10');
  const ac = s.ac([10, 100e3]);
  const k = sig(ac, 'V(out)');
  near(Math.hypot(ac.re[k][0], ac.im[k][0]), 10, 1e-3, '低い周波数の利得');
  near(Math.hypot(ac.re[k][1], ac.im[k][1]), 10 / Math.SQRT2, 0.02, 'GBW/利得 = 100kHz で −3dB');
  const sat = new Simulator(fix(circ(0.6))).op();
  near(sat.values[sig(sat, 'V(out)')], 3.5, 0.01, '電源 5V − 1.5V で飽和');
});

test('直流スイープ・周波数の並び・波形', () => {
  const s = deck('dc\nV1 a 0 0\nR1 a b 1k\nR2 b 0 1k\n.end');
  const r = s.dc('V1', sweepList(0, 2, 0.5));
  assert.deepEqual(r.x, [0, 0.5, 1, 1.5, 2]);
  r.y[sig(r, 'V(b)')].forEach((v, i) => near(v, r.x[i] / 2, 1e-9, '分圧'));
  const f = freqList('dec', 10, 10, 1e3);
  assert.equal(f.length, 21);
  near(f[10], 100, 1e-9, '10 倍ごと');
  assert.equal(waveValue({ wave: { type: 'pulse', p: [0, 5, 1, 1, 1, 2, 10] } }, 2.5), 5);
  near(waveValue({ wave: { type: 'sin', p: [1, 2, 1] } }, 0.25), 3, 1e-9, 'SIN');
  near(waveValue({ wave: { type: 'pwl', p: [0, 0, 1, 10] } }, 0.3), 3, 1e-9, 'PWL');
});

test('SPICE の読み書き: 書いたネットリストを読み直すと同じ結果。サブ回路を展開できる', () => {
  const src = 'x\nV1 in 0 DC 1\nX1 in out DIV\n.subckt DIV a b\nR1 a b 1k\nR2 b 0 3k\n.ends\n.end';
  const els = flatten(parseSpice(src));
  assert.deepEqual(els.map((e) => e.name), ['V1', 'X1.R1', 'X1.R2']);
  const r1 = new Simulator(toCircuit(els)).op();
  near(r1.values[sig(r1, 'V(out)')], 0.75, 1e-9, '分圧');
  const text = writeSpice(toCircuit(els));
  const r2 = new Simulator(toCircuit(flatten(parseSpice(text)))).op();
  near(r2.values[sig(r2, 'V(out)')], 0.75, 1e-9, '読み直し');
  assert.throws(() => parseSpice('t\nJ1 a b 0 JMOD\n.end'), /扱えません/);
});

test('測定と FFT: 正弦波の振幅・実効値・周波数', () => {
  const t = [], y = [];
  for (let i = 0; i <= 4000; i++) { t.push(i * 1e-5); y.push(2 * Math.sin(2 * Math.PI * 1000 * i * 1e-5)); }
  const m = measure(t, y);
  near(m.pp, 4, 1e-3, 'P-P'); near(m.rms, 2 / Math.SQRT2, 2e-3, '実効値'); near(m.freq, 1000, 2e-3, '周波数');
  const f = fft(t, y, { n: 4096 });
  let k = 1; f.mag.forEach((v, i) => { if (i && v > f.mag[k]) k = i; });
  near(f.f[k], 1000, 0.03, 'FFT のピークの周波数');
  near(f.mag[k], 2, 0.1, 'FFT の振幅');
});

test('内蔵モデル: 型番から選び、種類の違うものは使わない', () => {
  assert.equal(builtinFor('pmos', 'AO3401A').key, 'AO3401A');
  assert.equal(builtinFor('npn', 'MMBT3906').key, 'GENERIC_NPN'); // PNP の型番を NPN には使わない
  assert.equal(builtinFor('led', 'Red').key, 'RED');
  assert.equal(builtinFor('opamp', 'LM358').key, 'LM358');
});

test('サンプル: 突入電流の制限（Q1 AO3401A）を回路図から計算できる（ngspice 42 で t(4.5V)=99.10ms・最大 104.7mA）', async () => {
  const prj = JSON.parse(fs.readFileSync(new URL('../samples/usb-dac-amp.json', import.meta.url), 'utf8'));
  prj.sim = {
    analysis: { type: 'tran', tran: { tstep: '100u', tstop: '300m' } },
    sources: [{ name: 'VBUS_IN', type: 'V', pos: 'VBUS', neg: 'GND', dc: '0', wave: { type: 'pulse', p: ['0', '5', '1m', '100u', '1m', '1', '2'] } }],
  };
  const b = buildCircuit(prj);
  assert.ok(b.rows.find((r) => r.ref === 'Q1').model.includes('AO3401A'));
  assert.equal(b.rows.find((r) => r.ref === 'U4').status, 'off');
  const r = await runSimulation(prj);
  const v = r.tran.y[sig(r, 'V(+5V_SYS)')], i = r.tran.y[sig(r, 'I(VBUS_IN)')];
  near(r.tran.t[v.findIndex((x) => x >= 4.5)], 0.09910, 0.01, '4.5V になる時刻');
  near(Math.max(...i.map((x) => -x)), 0.10472, 0.02, '突入電流の最大');
  const cir = exportSpice(prj);
  assert.match(cir, /^\.tran 100u 300m/m);
  assert.match(cir, /^\.options rshunt=1e12$/m);
  assert.match(cir, /^\.model MMOD\d+ PMOS\(LEVEL=1 VTO=-900m/m);
});

test('単位: SI の大文字 F はファラド、SPICE の f はフェムト。1MEG は書き出しで壊れない', () => {
  assert.equal(parseValue('1F'), 1);
  assert.equal(parseValue('0.1F'), 0.1);
  assert.ok(Math.abs(parseValue('10fF') - 1e-14) < 1e-20);
  assert.equal(parseValue('1f', { spice: true }), 1e-15);
  assert.equal(parseValue('1MEG'), 1e6);
});

test('電圧源の並列・ループは計算の前に名前を挙げて止める（インダクタは直流で短絡として数える）', async () => {
  const p = JSON.parse(fs.readFileSync(new URL('../samples/usb-dac-amp.json', import.meta.url), 'utf8'));
  const S = (o) => ({ type: 'V', neg: 'GND', dc: '0', acMag: '', acPh: '', wave: { type: 'none', p: [] }, ...o });
  p.sim.sources.push(S({ id: 'd', name: 'V2', pos: 'VBUS', dc: '5' }));
  p.sim.analysis.type = 'op';
  await assert.rejects(runSimulation(p), /電圧源がループ（または並列）になっています: VBUS_IN ・ V2/);
  const sp = parseSpice('t\nV1 a 0 1\nL1 a b 1u\nV2 b 0 2\n.end');
  assert.throws(() => new Simulator(toCircuit(flatten(sp))), /V1 ・ L1（インダクタ） ・ V2|L1（インダクタ）/);
  // サンプルはそのままで 4 つの解析が動く
  for (const t of ['op', 'tran', 'ac', 'dc']) {
    const q = JSON.parse(fs.readFileSync(new URL('../samples/usb-dac-amp.json', import.meta.url), 'utf8'));
    q.sim.analysis.type = t;
    if (t === 'tran') q.sim.analysis.tran.tstop = '20m';
    if (t === 'dc') q.sim.analysis.dc.step = '0.5';
    await runSimulation(q);
  }
});

test('グラフ: データの x と画面の x は行き来でき（対数軸も）、カーソルはいつも要素を置く', async () => {
  const { plotSvg, plotPxAt, plotXAt } = await import('../js/sim/plot.js');
  for (const xLog of [false, true]) {
    const r = plotSvg({ traces: [{ name: 'V(a)', x: [10, 100, 1000, 1e4], y: [1, 2, 3, 4] }], xLog, cursor: 100, id: `t${xLog}` });
    for (const x of [10, 55, 100, 3000, 1e4]) assert.ok(Math.abs(plotXAt(r.map, plotPxAt(r.map, x)) / x - 1) < 1e-9);
    assert.match(r.svg, /data-cur="a" transform="translate\(/);
    assert.match(r.svg, /data-cur="b"[^>]*style="display:none"/);
    assert.match(r.svg, new RegExp(`clipPath id="pc-t${xLog}"`));
  }
});

// ---------------- LTspice 互換（0.16.0）。基準値は ngspice 42 で同じネットリストを計算した値 ----------------
import { compileExpr, paramTable, printExpr } from '../js/sim/expr.js';
import { parseMeas, fourier, parseStep } from '../js/sim/measure.js';
import { runSimulation as runSim2, exportNetlist, analysisFromLine } from '../js/sim/run.js';
import { writeRaw } from '../js/sim/raw.js';

test('式: .param・.func・V()・I()・LTspice の関数', () => {
  const t = paramTable(['.param r=10k c={1/(2*pi*r*1u)}', '.param x=2**3 y={max(1,r)/1k}']);
  assert.equal(t.get('x'), 8); assert.equal(t.get('y'), 10);
  const c = compileExpr('V(+5V_SYS,n1)*2+I(V1)');
  assert.deepEqual(c.deps, [{ k: 'v', a: '+5V_SYS', b: 'n1' }, { k: 'i', name: 'V1' }]);
  assert.equal(c.eval({ v: () => 3, i: () => 1 }), 7);
  assert.equal(compileExpr('if(1>2, 5, limit(7, 0, 6))').eval({}), 6);
  // LTspice の ^ は XOR なので pow で書く
  assert.match(printExpr('2**x', { params: new Map([['x', 3]]), dialect: 'ltspice' }), /pow\(2,3\)/);
});

test('B・E value=・F・H と .param（ngspice と同じ動作点）', () => {
  const s = deck(`t
.param rv=2k g={2*1.5}
V1 in 0 2
R1 in a {rv}
R2 a 0 2k
B1 b 0 V=V(a)*V(a)+1
Rb b 0 1k
F1 0 c V1 2
Rc c 0 100
H1 d 0 V1 1k
Rd d 0 1k
E1 e 0 value={g*V(a)}
Re e 0 1k
.end`);
  const r = s.op();
  // ngspice: v(a)=1 v(b)=2 v(c)=-0.1 v(d)=-0.5 v(e)=3 i(v1)=-5e-4
  near(r.values[sig(r, 'V(b)')], 2, 1e-6, 'B'); near(r.values[sig(r, 'V(c)')], -0.1, 1e-6, 'F');
  near(r.values[sig(r, 'V(d)')], -0.5, 1e-6, 'H'); near(r.values[sig(r, 'V(e)')], 3, 1e-6, 'E value=');
});

test('サブ回路の params:・LTspice の Rser・VDMOS・スイッチのヒステリシス', async () => {
  const s = deck('t\nV1 in 0 10\nX1 in out DIV r2=3k\n.subckt DIV a b params: r1=1k r2=1k\nR1 a b {r1}\nR2 b 0 {r2}\n.ends\nC1 out 0 1u Rser=1 Rpar=1Meg\n.end');
  const r = s.op();
  near(r.values[sig(r, 'V(out)')], 10 * (3e3 * 1e6 / (3e3 + 1e6)) / (1e3 + 3e3 * 1e6 / (3e3 + 1e6)), 1e-6, 'params: と Rpar');
  const m = deck('t\nV1 d 0 5\nV2 g 0 4\nM1 d g 0 MN\n.model MN VDMOS(Vto=2 Kp=1 Rd=0.1)\n.end').op();
  assert.ok(m.values[sig(m, 'I(V1)')] < -1, 'VDMOS が導通');
  const sw = deck('t\nV1 c 0 PULSE(0 2 1m 1u 1u 1m 2m)\nV2 in 0 5\nR1 in o 1k\nS1 o 0 c 0 SW1\n.model SW1 SW(Ron=1 Roff=1Meg Vt=1 Vh=0.2)\n.end');
  const tr = await sw.tran(10e-6, 4e-3);
  const io = sig(tr, 'V(o)'), at = (t) => tr.y[io][tr.t.findIndex((x) => x >= t)];
  near(at(0.5e-3), 5 * 1e6 / (1e6 + 1e3), 1e-6, '開'); near(at(1.5e-3), 5 / 1001, 1e-6, '閉');
});

test('雑音・伝達関数（ngspice と同じ）', () => {
  const s = deck('t\nV1 in 0 DC 0 AC 1\nR1 in a 10k\nR2 a 0 10k\nC1 a 0 1n\n.end');
  const n = s.noise({ a: 'a', b: '0' }, 'V1', freqList('dec', 10, 10, 1e6));
  near(n.totalOut, 2.012489e-6, 1e-5, 'onoise_total（ngspice 2.012489e-06）');
  near(n.onoise[0], Math.sqrt(4 * 1.380649e-23 * 300.15 * 5e3), 1e-5, '10Hz の密度 = √(4kT·R1∥R2)');
  const tf = s.tf({ a: 'a', b: '0' }, 'V1');
  near(tf.gain, 0.5, 1e-6, 'transfer_function'); near(tf.rin, 2e4, 1e-6, 'input_impedance'); near(tf.rout, 5e3, 1e-6, 'output_impedance');
});

test('LTspice のネットリストを読み込んで .step・.meas・.four（ngspice の .meas・.four と同じ値）', async () => {
  const net = `* LTspice
V1 in 0 SIN(0 1 1k) AC 1
R1 in out {R}
C1 out 0 1u
.param R=1k
.step param R list 1k 2k
.tran 0 5m 0 1u
.meas TRAN vmax MAX V(out)
.meas TRAN vrms RMS V(out) FROM=1m TO=5m
.meas TRAN tc WHEN V(out)=0.1 RISE=2
.meas TRAN vf FIND V(out) AT=2.5m
.meas TRAN half PARAM vmax/2
.four 1k V(out)
.backanno
.end`;
  const r = await runSim2({ name: 't', sim: { deck: net, useDeck: true } });
  assert.equal(r.stepRuns.length, 2);
  const m = Object.fromEntries(r.meas.filter((x) => x.step === 'R=1k').map((x) => [x.name, x.value]));
  near(m.vmax, 2.544820e-1, 1e-3, 'vmax'); near(m.vrms, 1.12959e-1, 1e-3, 'vrms'); near(m.tc, 1.28396e-3, 1e-3, 'WHEN'); near(m.vf, 1.679637e-1, 1e-3, 'FIND AT');
  near(m.half, m.vmax / 2, 1e-12, 'PARAM');
  const f = r.four.find((x) => x.step === 'R=1k');
  near(f.harm[0].mag, 0.157168, 1e-3, '基本波'); near(f.harm[0].phase, -80.751, 1e-3, '位相'); near(f.thd, 0.267723, 0.02, 'THD');
  assert.notEqual(r.stepRuns[1].meas[0].value, r.stepRuns[0].meas[0].value, '.step で値が変わる');
  // 解析の文・.meas の書き方
  assert.equal(analysisFromLine('.tran 10m', { tran: {} }).tran.tstop, '0.01');
  assert.equal(parseMeas('.meas AC bw TRIG mag(V(o))=0.7 RISE=1 TARG mag(V(o))=0.7 FALL=1').kind, 'trigtarg');
  assert.deepEqual(parseStep('.step dec param f 1 100 2').values.map((v) => +v.toPrecision(6)), [1, 3.16228, 10, 31.6228, 100]);
  near(fourier(Array.from({ length: 1001 }, (_, i) => i / 1000), Array.from({ length: 1001 }, (_, i) => Math.sin(2 * Math.PI * i / 1000)), 1).harm[0].mag, 1, 1e-4, 'fourier');
});

test('回路図の {式}・.step（部品名）・雑音の画面と同じ実行、LTspice の書き出し、raw', async () => {
  const p = JSON.parse(fs.readFileSync(new URL('../samples/usb-dac-amp.json', import.meta.url), 'utf8'));
  p.sim.analysis = { ...p.sim.analysis, type: 'noise', noise: { out: 'HP_INL', ref: '', src: 'VDAC', scale: 'dec', points: '5', fstart: '20', fstop: '20k' } };
  const r = await runSim2(p);
  assert.ok(r.noise.totalOut > 0 && r.noise.contrib[0].rms > 0, '雑音がある');
  p.sim.analysis.type = 'ac';
  p.sim.directives = '.step VBUS_IN list 4.5 5.5\n.meas AC g1k FIND db(V(HP_INL)) AT=1k';
  const r2 = await runSim2(p);
  near(r2.meas[0].value, -9.028038e-3, 1e-3, '1kHz の利得 dB（ngspice -9.028038e-03）');
  const lt = exportNetlist(p, { dialect: 'ltspice' });
  assert.match(lt, /^\.step VBUS_IN list 4\.5 5\.5$/m); assert.match(lt, /^\.backanno$/m); assert.doesNotMatch(lt, /rshunt/);
  assert.match(exportNetlist(p, { dialect: 'ngspice' }), /FIND vdb\(HP_INL\)/, 'ngspice の .meas は vdb()');
  // 書いた LTspice のネットリストを読み直して同じ結果
  const r3 = await runSim2({ name: 'x', sim: { deck: lt, useDeck: true } });
  near(r3.meas[0].value, r2.meas[0].value, 1e-6, '読み直し');
  const raw = writeRaw(r2);
  assert.match(raw, /^Plotname: AC Analysis$/m); assert.match(raw, /^Flags: complex$/m);
});

test('見直しの指摘: ネット名・{} の式・指令の .param とネットリスト・TRIG/TARG の範囲・DERIV の範囲外・temp', async () => {
  assert.deepEqual(compileExpr('V(5VSYS)+V(3.3VA,/~{RESET})').deps.map((d) => d.a), ['5VSYS', '3.3VA']);
  assert.equal(compileExpr('{g}*2', { params: new Map([['g', 3]]) }).eval({}), 6);
  const s = deck('t\nV1 in 0 1\nX1 in out AMP\n.subckt AMP a b params: g=2\nB1 b 0 V=limit(V(a)*{g},-5,5)\n.ends\nR1 out 0 1k\n.end').op();
  near(s.values[sig(s, 'V(out)')], 2, 1e-6, '{g} の B 素子');
  const r = await runSim2({ name: 't', sim: { deck: 't\nV1 in 0 1\nR1 in out {R}\nR2 out 0 1k\n.op\n.end', useDeck: true, directives: '.param R=3k' } });
  near(r.op.values[r.names.indexOf('V(out)')], 0.25, 1e-9, '指令の .param をネットリストで使う');
  const ramp = await runSim2({ name: 't', sim: { deck: 't\nV1 a 0 PWL(0 0 1 1)\nR1 a 0 1k\n.tran 1m 1\n.meas tran av AVG V(a) TRIG V(a) VAL=0.2 TARG V(a) VAL=0.4\n.meas tran dv DERIV V(a) WHEN V(a)=5\n.end', useDeck: true } });
  const m = Object.fromEntries(ramp.meas.map((x) => [x.name, x.value]));
  near(m.av, 0.3, 1e-3, 'TRIG/TARG の範囲の平均'); assert.ok(Number.isNaN(m.dv), '横切らなければ NaN');
  const t = await runSim2({ name: 't', sim: { deck: 't\nB1 o 0 V=temp\nR1 o 0 1k\n.temp 85\n.op\n.end', useDeck: true } });
  near(t.op.values[t.names.indexOf('V(o)')], 85, 1e-9, 'temp');
  assert.throws(() => deck('t\nB1 o 0 V=gainx*2\nR1 o 0 1k\n.end'), /gainx/);
});
