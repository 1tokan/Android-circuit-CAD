import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseProject, serializeProject } from '../js/core/project.js';
import { harmonicV, harmonicsIn, mutualC, parseStations, radioStatus, runRadio } from '../js/check/radio.js';

const mini = () => parseProject(fs.readFileSync(new URL('../samples/mini-usb-dac.json', import.meta.url), 'utf8'));

test('倍音: 周波数の重なりと強さが手計算と合う', () => {
  const s = { f: 3.072e6, tol: 0, A: 3.3, tr: 3e-9 };
  assert.deepEqual(harmonicsIn(s, 76e6, 95e6).map((h) => h.n), [25, 26, 27, 28, 29, 30]);
  assert.equal(harmonicsIn({ f: 1.5e6, tol: 0.2 }, 531e3, 1602e3).length, 1); assert.equal(harmonicsIn({ f: 1.5e6, tol: 0 }, 531e3, 1.4e6).length, 0);
  assert.ok(Math.abs(harmonicV(s, 3.072e6) - (2 * 3.3) / Math.PI / Math.SQRT2) < 1e-9); // 方形波の基本波
  assert.ok(Math.abs(harmonicV({ ...s, tr: 1e-12 }, 3 * 3.072e6) * 3 - harmonicV(s, 3.072e6)) < 1e-9);
});

test('配線の結合: 平行な長い線は Lm ∝ ln(1+4h²/D²) の式と合い、GND の面をはさむと 0', () => {
  const mm = (v) => Math.round(v * 1e6), T = (net, layer, y) => ({ net, layer, width: mm(0.2), a: { x: 0, y: mm(y) }, b: { x: mm(100), y: mm(y) } });
  const Z = (layer) => ({ id: layer, layer, net: 'GND', polygon: [[0, -20], [100, -20], [100, 20], [0, 20]].map(([x, y]) => ({ x: mm(x), y: mm(y) })) });
  const pcb = (l2, D) => ({ settings: { layers: 4 }, tracks: [T('A', 'F.Cu', 0), T('B', l2, D)], footprints: [], zones: [Z('In1.Cu')], outline: { type: 'rect', x: 0, y: mm(-20), w: mm(100), h: mm(40) }, vias: [], holes: [], keepouts: [] }), p = { board: { fab: { thicknessMm: 1.6 } } };
  for (const D of [0.5, 1, 2]) {
    const h = 0.2, eps = 2.7, c1 = (2 * Math.PI * 8.854e-15 * eps) / Math.log((5.98 * h) / (0.8 * 0.2 + 0.035)), want = ((c1 * c1) / (4 * Math.PI * 8.854e-15 * eps)) * Math.log(1 + (4 * h * h) / (D * D)) * 100;
    const got = mutualC(p, pcb('F.Cu', D), ['A'], ['B']).C; assert.ok(Math.abs(got / want - 1) < 0.08, `D=${D} ${got} ${want}`);
  }
  assert.equal(mutualC(p, pcb('B.Cu', 0.5), ['A'], ['B']).C, 0);
  // 内層 2 どうし: 裏面を GND で埋めると、別の信号の線が裏面にあっても（全面の層でなくても）結合が減る。入れ替えても同じ値
  const In2 = (more) => { const q = pcb('In2.Cu', 3); q.vias.push({ id: 'v', net: 'GND', x: mm(50), y: mm(-15), diameter: mm(0.6), drill: mm(0.3) }); // つながらないベタは塗られない
    q.tracks[0].layer = 'In2.Cu'; q.tracks.push(T('S', 'B.Cu', 15)); q.zones.push(...more); return q; };
  const open = mutualC(p, In2([]), ['A'], ['B']).C, filled = mutualC(p, In2([Z('B.Cu')]), ['A'], ['B']).C, back = mutualC(p, In2([Z('B.Cu')]), ['B'], ['A']).C;
  assert.ok(filled > 0 && filled < open / 3, `${open} → ${filled}`); assert.ok(Math.abs(back / filled - 1) < 0.05);
});

test('聞く局の読み取り', () => {
  const { list, bad } = parseStations('FM 80.0, AM 954、7.1M\n79.9 x 3');
  assert.deepEqual(list.map((q) => [q.band, q.f]), [['FM', 80e6], ['MW', 954e3], ['SW', 7.1e6]]); assert.equal(bad.length, 1);
});

test('mini USB DAC: 音楽へは小さく、AM・FM に重なる所を挙げ、AN383 の抵抗の不足を知らせる。設定は保存され、変えると古い結果になる', () => {
  const p = mini(); p.board.radio = { fs: 48000, slot: 32, stations: 'FM 79.9, FM 82.5' }; const r = runRadio(p, p.pcb);
  assert.equal(r.verdict.toAudio, 'ok'); assert.ok(r.verdict.toRadio.includes('FM')); assert.ok(!r.issues.some((i) => i.rule === 'rf_rule'), 'R17 100Ω があるので決まりを守っている');
  { const z = mini(); z.netlist.components.find((k) => k.ref === 'R17').value = '0'; z.board.radio = p.board.radio; assert.ok(runRadio(z, z.pcb).issues.some((i) => i.rule === 'rf_rule'), '抵抗が 0Ω なら知らせる'); }
  assert.ok(r.issues.some((i) => /U3（PAM8908）の負電圧/.test(i.message) || i.rule === 'rf_band')); assert.deepEqual(r.stations.map((s) => s.status), ['warning', 'ok']);
  assert.ok(r.issues.some((i) => /80MHz にちょうど重なります/.test(i.message)));
  p.checks = { ...p.checks, rf: r }; const q = parseProject(serializeProject(p)); assert.equal(radioStatus(q, q.pcb), 'current'); q.board.radio.stations = ''; assert.equal(radioStatus(q, q.pcb), 'stale');
});

test('ラジオの無い基板では、そう書いて終わる', () => {
  const p = parseProject(fs.readFileSync(new URL('../samples/usb-dac-amp.json', import.meta.url), 'utf8')), r = runRadio(p, p.pcb);
  assert.equal(r.issues.length, 1); assert.match(r.issues[0].message, /見つからない/);
});
