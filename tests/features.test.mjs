// 0.33.0 で足した機能の単体テスト（シート・コピーと貼り付け・整列・バックアップ・PDF）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createProject, parseProject } from '../js/core/project.js';
import { addComponent, addWirePath, addLabel, annotate, copySelection, pasteItems } from '../js/schematic/model.js';
import { newSheet, flatSheet, locate, moveToSheet, freeRef, sheetBounds } from '../js/schematic/sheets.js';
import { pinPositions } from '../js/schematic/connectivity.js';
import { generateNetlist } from '../js/netlist/netlist.js';
import { runErc } from '../js/check/erc.js';
import { exportSpec, applySpec } from '../js/ai/spec.js';
import { ensurePcb, addTrackPath, addVia, addBoardZone, toNm, toMm, copySelection as copyPcb, pasteItems as pastePcb, clipCenter } from '../js/pcb/model.js';
import { hitTest } from '../js/pcb/model.js';
import { renderPcb } from '../js/pcb/render.js';
import { alignMoves } from '../js/core/align.js';
import { makeBackup, readBackup } from '../js/core/backup.js';
import { unzip } from '../js/io/unzip.js';
import { makePdf, textWidth } from '../js/output/pdf.js';
import { parsePath } from '../js/output/drawing.js';

const sample = () => parseProject(fs.readFileSync(new URL('../samples/mini-usb-dac.json', import.meta.url), 'utf8'));
const nets = (p) => generateNetlist(p).nets.map((n) => `${n.name}:${n.nodes.map((x) => `${x.ref}-${x.pad}`).join()}`).sort();

/** 抵抗 1 本ずつを 2 枚のシートに置き、片側を同じ名前のラベルでつなぐ */
function twoSheets() {
  const p = createProject('2 枚'), a = p.schematic.sheets[0], b = newSheet('電源');
  p.schematic.sheets.push(b);
  for (const [s, ref] of [[a, 'R1'], [b, 'R2']]) {
    const c = addComponent(s, 'resistor', 0, 0, { value: '1k', footprint: 'R_0603' }); c.ref = ref;
    const [q1, q2] = pinPositions(s);
    addLabel(s, q1.x, q1.y, 'SIG'); addWirePath(s, [{ x: q2.x, y: q2.y }, { x: q2.x + 5, y: q2.y }]);
  }
  return p;
}

test('シート: 同じ名前のラベルはシートをまたいでつながり、同じ座標の別シートの配線はつながらない', () => {
  const nl = generateNetlist(twoSheets());
  assert.deepEqual(nl.components.map((c) => c.ref), ['R1', 'R2']);
  const sig = nl.nets.find((n) => n.name === 'SIG');
  assert.deepEqual(sig.nodes.map((n) => n.ref), ['R1', 'R2']);
  assert.equal(nl.nets.length, 1, '無名の側は別々（1 ピンだけなのでネットに出ない）');
});

test('シート: 検査の位置は、元のシートと座標に戻せる', () => {
  const p = twoSheets(), c = p.schematic.sheets[1].components[0];
  c.ref = 'R1';
  const at = runErc(p).issues.find((i) => i.rule === 'ref_duplicate').at;
  assert.deepEqual(locate(p, at), { index: 1, x: c.x, y: c.y });
  assert.equal(locate(p, { x: 0, y: 0 }).index, 0);
});

test('シート: 実物の回路を 2 枚に分けても、ネットリストは同じ', () => {
  const p = sample(), before = nets(p), s = p.schematic.sheets;
  s.push(newSheet('2 枚目'));
  // 名前だけでつながった図なので、部品と、そのピンに付いたラベル・電源記号ごと移す
  const comps = s[0].components.filter((c) => !['power', 'gnd'].includes(c.kind)).slice(0, 20), sel = new Set(comps.map((c) => `c:${c.id}`));
  const pts = new Set(pinPositions({ components: comps }).map((q) => `${q.x},${q.y}`));
  for (const l of s[0].labels) if (pts.has(`${l.x},${l.y}`)) sel.add(`l:${l.id}`);
  for (const q of pinPositions(s[0])) if (q.isPower && pts.has(`${q.x},${q.y}`)) sel.add(`c:${q.compId}`);
  assert.ok(s[0].wires.length === 0, '配線の無い図であること');
  assert.ok(moveToSheet(s[0], s[1], sel));
  assert.ok(s[1].components.length >= 20 && sheetBounds(s[1]));
  assert.deepEqual(nets(p), before);
});

test('シート: 番号はシート順に通しで振り、作図の置き換えは 1 枚に戻す', () => {
  const p = twoSheets(); p.schematic.sheets[1].components[0].ref = 'R1';
  annotate(p.schematic.sheets);
  assert.deepEqual(p.schematic.sheets.map((s) => s.components[0].ref), ['R1', 'R2']);
  assert.equal(freeRef(p, 'R1'), 'R3'); assert.equal(freeRef(p, 'C1'), 'C1');
  const spec = exportSpec(p); assert.equal(spec.parts.length, 2);
  applySpec(p, { ...spec, title: 't' }); assert.equal(p.schematic.sheets.length, 1); assert.equal(flatSheet(p), p.schematic.sheets[0]);
});

test('回路図のコピー・貼り付け: つながりを保ち、番号と ID は新しくなる', () => {
  const p = createProject('c'), s = p.schematic.sheets[0];
  const a = addComponent(s, 'resistor', 0, 0), b = addComponent(s, 'capacitor', 20, 0), q = pinPositions(s);
  addWirePath(s, [q.find((x) => x.compId === a.id && x.pin === '2'), q.find((x) => x.compId === b.id && x.pin === '1')]);
  const sel = new Set([`c:${a.id}`, `c:${b.id}`, ...s.wires.map((w) => `w:${w.id}`)]);
  const clip = copySelection(s, sel), r = pasteItems(s, clip, 0, 40, (ref) => freeRef(p, ref));
  assert.deepEqual(s.components.map((c) => c.ref), ['R1', 'C1', 'R2', 'C2']);
  assert.equal(new Set(s.components.map((c) => c.id)).size, 4);
  assert.equal(r.sel.size, 2 + clip.wires.length); assert.equal(r.ids.get(a.id), s.components[2].id);
  assert.equal(copySelection(s, new Set()), null);
});

test('PCB のコピー・貼り付け: 無いネットは外し、無い層のものは置かない', () => {
  const p = createProject('p'), pcb = ensurePcb(p);
  pcb.settings.layers = 4;
  const [t] = addTrackPath(pcb, [{ x: 1, y: 1 }, { x: 5, y: 1 }], 'In1.Cu', toNm(0.3), 'A'), v = addVia(pcb, 5, 1, 'GND'), z = addBoardZone(pcb, 'B.Cu', 'GND');
  const clip = copyPcb(pcb, new Set([`t:${t.id}`, `v:${v.id}`, `z:${z.id}`, 'f:x']));
  assert.equal(clip.parts, 1); assert.equal(clip.items.length, 3); assert.ok(Number.isFinite(clipCenter(clip).x));
  const to = ensurePcb(createProject('q')), r = pastePcb(to, clip, 10, 0, new Set(['GND']));
  assert.equal(r.skipped, 1, '2 層の基板に内層の配線は置かない'); assert.equal(to.tracks.length, 0);
  assert.equal(to.vias[0].net, 'GND'); assert.equal(toMm(to.vias[0].x), 15); assert.notEqual(to.vias[0].id, v.id);
  const r2 = pastePcb(pcb, copyPcb(pcb, new Set([`t:${t.id}`])), 0, 3, new Set(['GND']));
  assert.equal(pcb.tracks[1].net, null); assert.ok(r2.sel.has(`t:${pcb.tracks[1].id}`));
});

test('整列・等間隔', () => {
  const b = [{ id: 'a', x0: 0, x1: 2, y0: 0, y1: 1 }, { id: 'b', x0: 3, x1: 7, y0: 5, y1: 6 }, { id: 'c', x0: 18, x1: 20, y0: 9, y1: 10 }];
  assert.deepEqual([...alignMoves(b, 'left').values()].map((m) => m.dx), [0, -3, -18]);
  assert.deepEqual([...alignMoves(b, 'bottom').values()].map((m) => m.dy), [9, 4, 0]);
  assert.deepEqual([...alignMoves(b, 'hcenter').values()].map((m) => m.dx), [9, 5, -9]);
  assert.deepEqual([...alignMoves(b, 'hdist').values()].map((m) => m.dx), [0, 5, 0], 'すき間が 6 ずつ');
});

test('全体のバックアップ: ZIP にして戻すと同じ中身。ほかの ZIP は null', async () => {
  const a = sample(), b = twoSheets();
  const zip = await makeBackup([a, b], [{ id: 'my', name: '自分の部品' }]);
  assert.ok(zip.length < JSON.stringify(a).length / 2, `縮んでいる ${zip.length}`);
  const files = await unzip(zip), r = readBackup(files);
  assert.deepEqual(r.projects.map((p) => p.id), [a.id, b.id]); assert.deepEqual(r.errors, []);
  assert.deepEqual(r.projects[0].pcb, a.pcb); assert.equal(r.projects[1].schematic.sheets.length, 2); assert.equal(r.parts[0].id, 'my');
  assert.equal(readBackup([{ name: 'x.kicad_pcb', data: new Uint8Array() }]), null);
});

test('PCB の表示: 隠した層は描かず、強調したネットに印が付く', () => {
  const p = sample(), pcb = ensurePcb(p), net = pcb.tracks.find((t) => t.layer === 'F.Cu' && t.net).net;
  const s = renderPcb(pcb, { activeLayer: 'F.Cu', show: { hiddenLayers: new Set(['B.Cu']), silk: 'F' }, hl: net });
  assert.doesNotMatch(s, /class="track bcu/); assert.doesNotMatch(s, /class="pad bcu/); assert.doesNotMatch(s, /silk-stroke bottom/);
  assert.match(s, /class="hl-on"/); assert.match(s, /class="track fcu hl"/); assert.match(s, /class="pad [a-z]+ hl"/);
  assert.doesNotMatch(renderPcb(pcb, {}), /hl/);
  assert.equal(hitTest(pcb, { x: -99, y: -99 }, 0.1), null);
});

test('SVG の path: 相対・円弧・続けて書いた旗', () => {
  assert.deepEqual(parsePath('M1 1h2v3l-1-1z'), [['M', 1, 1], ['L', 3, 1], ['L', 3, 4], ['L', 2, 3], ['Z']]);
  const a = parsePath('M0 0A5 5 0 0110 0');
  assert.equal(a.length, 3); assert.deepEqual(a.at(-1).slice(5), [10, 0]);
  assert.ok(Math.abs(a[1][5] - 5) < 1e-9 && Math.abs(Math.abs(a[1][6]) - 5) < 1e-9, `半円の頂点 ${a[1]}`);
  assert.equal(parsePath('m1 1 2 0')[1][1], 3);
});

test('PDF: ページ・文字・絵の文字を含み、相互参照の位置が合う', async () => {
  const items = [{ cmds: [['M', 0, 0], ['L', 10, 0], ['L', 10, 10], ['Z']], fill: [255, 0, 0], stroke: [0, 0, 0], width: 0.2, alpha: 0.5, dash: [1, 1] },
    { text: 'R1 (10k)', x: 5, y: 5, size: 2, anchor: 'middle', fill: [0, 0, 0], alpha: 1 }, { text: '電源', x: 5, y: 9, size: 2, anchor: 'start', fill: [0, 0, 0], alpha: 1 }];
  const pdf = await makePdf([{ w: 297, h: 210, items }, { w: 210, h: 297, items: [] }], { title: '回路図', rasterText: async () => ({ w: 2, h: 2, gray: new Uint8Array(4), em: 2, base: 1, adv: 2 }) });
  const s = Buffer.from(pdf).toString('latin1');
  assert.match(s, /\/Count 2/); assert.match(s, /\/SMask/);
  const at = Number(/startxref\n(\d+)/.exec(s)[1]); assert.equal(s.slice(at, at + 4), 'xref');
  [...s.slice(at).matchAll(/^(\d{10}) 00000 n/gm)].forEach((m, i) => assert.ok(s.slice(Number(m[1])).startsWith(`${i + 1} 0 obj`)));
  assert.equal(Math.round(textWidth('AB', 1000)), 1334);
  if (process.env.PDF_OUT) fs.writeFileSync(process.env.PDF_OUT, pdf);
});
