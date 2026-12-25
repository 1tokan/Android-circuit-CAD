// KiCad の読み込み: サンプルを KiCad 一式に書き出して読み直し、部品の位置・パッドのネット・配線が同じになるか
// （KiCad の実物の照合は tests/tools/kicad-import-verify.mjs。KiCad 7 のデモで穴の位置・回路図の接続を kicad-cli と比べた）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseProject, serializeProject } from '../js/core/project.js';
import { kicadFiles } from '../js/output/kicad.js';
import { importKicadProject } from '../js/io/kicad-import.js';
import { readKicadSchematic, symToSheet } from '../js/io/kicad-sch-read.js';
import { parseSexpr } from '../js/io/sexpr-read.js';
import { arcPoints } from '../js/io/kicad-pcb-read.js';
import { runErc } from '../js/check/erc.js';
import { runDrc } from '../js/check/drc.js';
import { unzip } from '../js/io/unzip.js';
import { makeZip } from '../js/output/zip.js';

const sample = parseProject(fs.readFileSync(new URL('../samples/usb-dac-amp.json', import.meta.url), 'utf8'));
const files = kicadFiles(sample).filter((f) => /\.kicad_(pro|sch|pcb)$/.test(f.name)).map((f) => ({ name: f.name, text: typeof f.content === 'string' ? f.content : new TextDecoder().decode(f.content) }));

test('S 式: 引用符・エスケープ・数値', () => {
  const t = parseSexpr('(a "1" 1 -2.5 (b "x\\"y") c)');
  assert.deepEqual(t, ['a', '1', 1, -2.5, ['b', 'x"y'], 'c']);
  assert.throws(() => parseSexpr('(a (b)'), /閉じていません/);
  const arc = arcPoints({ x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }, 0.01);
  assert.ok(arc.length > 3 && arc.every((q) => Math.abs(Math.hypot(q.x, q.y) - 1) < 1e-9 && q.y >= -1e-9));
});

test('記号の向き: 回転してから反転（KiCad の約束）', () => {
  const at = { x: 10, y: 20, a: 90 };
  assert.deepEqual(symToSheet({ ...at, a: 0 }, null, 1, 2), { x: 11, y: 18 }); // Y 上向き → 下向き
  assert.deepEqual(symToSheet(at, null, 1, 0), { x: 10, y: 19 }); // 反時計回り 90°: 右 → 上
  assert.deepEqual(symToSheet({ ...at, a: 0 }, 'y', 1, 0), { x: 9, y: 20 });
});

test('サンプルの KiCad 書き出しを読み直す: 部品・位置・パッドのネット・配線', () => {
  const { project, report } = importKicadProject(files, { now: 0 });
  const p = project.pcb, q = sample.pcb;
  assert.equal(p.footprints.length, q.footprints.length);
  assert.equal(p.tracks.length, q.tracks.length);
  assert.equal(p.vias.length, q.vias.length);
  assert.equal(p.zones.length, q.zones.length);
  assert.equal(p.holes.length, q.holes.length);
  assert.equal(p.settings.layers, q.settings.layers);
  assert.equal(p.outline.w, q.outline.w);
  assert.equal(p.outline.h, q.outline.h);
  // 位置・向き・面（外形の左上が原点）
  const byRef = new Map(p.footprints.map((f) => [f.ref, f]));
  for (const f of q.footprints) {
    const g = byRef.get(f.ref);
    assert.ok(g, f.ref);
    assert.ok(Math.abs(g.x - f.x) < 2 && Math.abs(g.y - f.y) < 2, `${f.ref} の位置`);
    assert.equal(((g.rot - f.rot) % 360 + 360) % 360, 0, `${f.ref} の向き`);
    assert.equal(g.side, f.side);
    assert.deepEqual(g.fpDef.pads.map((x) => [x.num, x.x, x.y, x.w, x.h, x.type]), f.fpDef.pads.map((x) => [x.num, x.x, x.y, x.w, x.h, x.type]), `${f.ref} のパッド`);
  }
  // 接続: 同じネットに入るパッドの組が同じ（名前は KiCad の書き出しで変わることがある）
  const groups = (fps) => { const m = new Map(); for (const f of fps) for (const [k, n] of Object.entries(f.padNets || {})) (m.get(n) || m.set(n, []).get(n)).push(`${f.ref}.${k}`); return new Set([...m.values()].map((a) => a.sort().join(' '))); };
  assert.deepEqual(groups(p.footprints), groups(q.footprints));
  assert.equal(report.mismatches, 0);
  assert.deepEqual(report.warnings.filter((w) => !/付け直し/.test(w)), []);
  // 保存・読み直しができ、回路図の検査（ERC）に誤りが無い
  const again = parseProject(serializeProject(project));
  const erc = runErc(again);
  assert.equal(erc.summary.errors, 0, JSON.stringify(erc.issues?.filter((i) => i.level === 'error').slice(0, 3)));
  const drc = runDrc(again, again.pcb);
  assert.equal(drc.summary.unrouted, 0);
});

test('回路図だけでも接続を読む（サンプルの回路図を書き出したもの）', () => {
  const sch = files.filter((f) => f.name.endsWith('.kicad_sch'));
  const r = readKicadSchematic(new Map(sch.map((f) => [f.name, f.text])));
  const nl = sample.netlist;
  for (const n of nl.nets) {
    const names = new Set(n.nodes.map((d) => r.pinNets.get(`${d.ref}.${d.pin}`) ?? r.pinNets.get(`${d.ref}.${d.pad}`)));
    if (n.nodes.length > 1) assert.equal(names.size, 1, `${n.name}: ${[...names].join(',')}`);
  }
});

test('zip を展開して読む', async () => {
  const zip = makeZip(files.map((f) => ({ name: f.name, content: f.text })));
  const list = await unzip(zip);
  assert.deepEqual(list.map((e) => e.name).sort(), files.map((f) => f.name).sort());
  assert.equal(new TextDecoder().decode(list.find((e) => e.name.endsWith('.kicad_pcb')).data), files.find((f) => f.name.endsWith('.kicad_pcb')).text);
});

test('deflate の zip（zip コマンドで作ったもの）も展開する', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kz-'));
  fs.writeFileSync(path.join(dir, 'a.kicad_pcb'), files.find((f) => f.name.endsWith('.kicad_pcb')).text);
  try { execFileSync('zip', ['-q', '-9', 'x.zip', 'a.kicad_pcb'], { cwd: dir }); } catch { t.skip('zip コマンドがありません'); return; }
  const list = await unzip(fs.readFileSync(path.join(dir, 'x.zip')));
  assert.equal(new TextDecoder().decode(list[0].data), files.find((f) => f.name.endsWith('.kicad_pcb')).text);
});

// 手で書いた小さな基板: 裏面・回転・番号なし（REF**）・番号の重なり（R?）・"/GND" と "GND"
const FIXTURE = `(kicad_pcb (version 20221018) (generator pcbnew)
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "GND") (net 2 "/GND") (net 3 "/SIG")
  (gr_rect (start 100 100) (end 130 120) (layer "Edge.Cuts") (stroke (width 0.1) (type solid)))
  (footprint "R:R_0805" (layer "B.Cu") (at 110 110 90)
    (fp_text reference "R1" (at 0 0) (layer "B.SilkS"))
    (pad "1" smd rect (at -1 0.5 90) (size 1.2 0.6) (layers "B.Cu" "B.Paste" "B.Mask") (net 1 "GND"))
    (pad "2" smd rect (at 1 0.5 180) (size 1.2 0.6) (layers "B.Cu" "B.Paste" "B.Mask") (net 3 "/SIG")))
  (footprint "R:R_0805" (layer "F.Cu") (at 120 110)
    (fp_text reference "R?" (at 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu") (net 2 "/GND"))
    (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu") (net 3 "/SIG")))
  (footprint "R:R_0805" (layer "F.Cu") (at 120 115)
    (fp_text reference "R?" (at 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu") (net 2 "/GND"))
    (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu") (net 1 "GND")))
  (footprint "TP:TP" (layer "F.Cu") (at 105 105)
    (fp_text reference "REF**" (at 0 0) (layer "F.SilkS"))
    (pad "1" smd circle (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "GND")))
)`;

test('小さな基板: 裏面・回転のパッドの位置、番号なし・重なり、似た名前のネット', async () => {
  const { readKicadPcb } = await import('../js/io/kicad-pcb-read.js');
  const { fpToBoard } = await import('../js/pcb/model.js');
  const r = readKicadPcb(FIXTURE);
  // "/GND" と "GND" は別のネット
  assert.deepEqual(r.nets.sort(), ['GND', 'GND_2', 'SIG']);
  const f = r.pcb.footprints[0];
  assert.equal(f.side, 'bottom');
  // KiCad の約束で求めた基板上の位置: 部品 (110,110)・角度 90°（反時計回り）、裏面の部品内座標は反転済み
  //   x' = x cos A + y sin A, y' = −x sin A + y cos A → パッド 1 (−1, 0.5) → (110.5, 111)、パッド 2 (1, 0.5) → (110.5, 109)
  for (const [num, ex, ey] of [['1', 110.5, 111], ['2', 110.5, 109]]) {
    const p = f.fpDef.pads.find((q) => q.num === num);
    const b = fpToBoard({ ...f, x: f.x, y: f.y }, p.x, p.y);
    assert.ok(Math.abs(b.x * 1 - (ex - 100) * 1) < 1e-6 && Math.abs(b.y - (ey - 100)) < 1e-6, `パッド ${num}: ${b.x},${b.y}`);
  }
  // パッドの向き: パッド 1 は部品と同じ 90° → そのまま、パッド 2 は 180° → 部品から見て 90° 回っているので縦横が入れ替わる
  assert.deepEqual([f.fpDef.pads[0].w, f.fpDef.pads[0].h], [1.2, 0.6]);
  assert.deepEqual([f.fpDef.pads[1].w, f.fpDef.pads[1].h], [0.6, 1.2]);
  const { project, report } = importKicadProject([{ name: 'fx.kicad_pcb', text: FIXTURE }], { now: 0 });
  const refs = project.pcb.footprints.map((x) => x.ref).sort();
  assert.equal(refs.length, 4, refs.join(','));
  assert.equal(new Set(refs).size, 4);
  assert.ok(report.warnings.some((w) => /GND_2/.test(w)));
  // "GND"（電源）と "/GND" はつながらない
  const nets = (ref) => project.pcb.footprints.find((x) => x.ref === ref).padNets;
  const r2 = project.pcb.footprints.filter((x) => x.ref !== 'R1' && x.ref.startsWith('R'));
  assert.ok(r2.some((x) => x.padNets['1'] === 'GND_2' && x.padNets['2'] === 'GND'));
  assert.equal(nets('R1')['1'], 'GND');
});

test('部品の種類の推定: USB の名前の IC はコネクタにしない', async () => {
  const { kindGuess } = await import('../js/io/kicad-import.js');
  assert.equal(kindGuess('Power_Protection:USBLC6-2SC6', 'U1'), 'ic');
  assert.equal(kindGuess('Interface_USB:FUSB302B', 'U2'), 'ic');
  assert.equal(kindGuess('Connector:USB_C_Receptacle_USB2.0', 'J1'), 'connector');
  assert.equal(kindGuess('Device:R', 'R1'), 'resistor');
  assert.equal(kindGuess('Device:LED', 'D1'), 'led');
});

test('壊れた zip はわけを出して止める', async () => {
  const zip = makeZip([{ name: 'a.kicad_pcb', content: 'x'.repeat(100) }]);
  await assert.rejects(() => unzip(zip.slice(0, 60)), /ZIP/);
  await assert.rejects(() => unzip(new Uint8Array(10)), /ZIP ファイルではありません/);
});

test('KiCad のベタの塗り（filled_polygon）・優先度・直結を読み、形を変えるまでその塗りを使う', async () => {
  const { readKicadPcb } = await import('../js/io/kicad-pcb-read.js');
  const { fillAllZones } = await import('../js/pcb/zonefill.js');
  const pcbText = kicadFiles(sample).find((f) => f.name.endsWith('.kicad_pcb')).content;
  const text = typeof pcbText === 'string' ? pcbText : new TextDecoder().decode(pcbText);
  // 1 つ目のベタに KiCad の塗り（三角形）と優先度・直結を足す
  const i = text.search(/\(zone \(net [1-9]/);
  assert.ok(i > 0, 'サンプルにベタがある');
  const j = text.indexOf('(polygon', i);
  const layer = text.slice(i, j).match(/\(layers? "([^"]+)"/)[1];
  const withFill = `${text.slice(0, j)}(priority 3) (filled_polygon (layer "${layer}") (pts (xy 1 1) (xy 20 1) (xy 1 20))) ${text.slice(j)}`;
  const P = readKicadPcb(withFill).pcb;
  const z = P.zones.find((x) => x.kicadFill);
  assert.ok(z, 'filled_polygon を読む');
  assert.equal(z.priority, 3);
  assert.equal(z.kicadFill[0].length, 3);
  // 読み込み全体: 鍵が付き、塗りは KiCad のもの。配線を動かすと塗り直す
  const files2 = kicadFiles(sample).filter((f) => /\.kicad_(pro|sch|pcb)$/.test(f.name)).map((f) => ({ name: f.name, text: f.name.endsWith('.kicad_pcb') ? withFill : (typeof f.content === 'string' ? f.content : new TextDecoder().decode(f.content)) }));
  const { project } = importKicadProject(files2, { now: 0 });
  const zz = project.pcb.zones.find((x) => x.kicadFill);
  assert.ok(zz?.kicadKey, '鍵');
  assert.equal(fillAllZones(project.pcb).get(zz.id).kicad, true, 'KiCad の塗りを使う');
  project.pcb.tracks[0] = { ...project.pcb.tracks[0], a: { x: project.pcb.tracks[0].a.x + 1000, y: project.pcb.tracks[0].a.y } };
  assert.notEqual(fillAllZones(project.pcb).get(zz.id).kicad, true, '形を変えたら塗り直す');
});

test('ベタの優先度: 塗り直しが KiCad の塗りと同じになり、同じネットのベタは境目でつながる', async () => {
  const { compareFills } = await import('./tools/zone-fill-verify.mjs');
  const { fillAllZones } = await import('../js/pcb/zonefill.js');
  const { computePcbConnectivity } = await import('../js/pcb/connectivity.js');
  const text = fs.readFileSync(new URL('./fixtures/zone-priority.kicad_pcb', import.meta.url), 'utf8'); // KiCad 7.0.11 で塗った 5 つの重なるベタ
  const rows = compareFills(text);
  assert.equal(rows.length, 5);
  for (const r of rows) {
    // 余分 1.12mm² は、離れ小島の GND パッドの銅の真下にできる十字（パッドと重なるので銅は増えない）
    const pad = r.net === 'GND' && !r.priority ? 1.12 : 0;
    assert.ok(r.extra - pad < 0.3 && r.missing < 0.3, `${r.net} 優先度 ${r.priority}: 余分 ${r.extra}・不足 ${r.missing}`);
  }
  const load = () => {
    const { project } = importKicadProject([{ name: 'a.kicad_pcb', text }], { now: 0 });
    for (const z of project.pcb.zones) delete z.kicadFill;
    return project;
  };
  const errs = (p) => runDrc(p, p.pcb).issues.filter((i) => i.level === 'error' && /^zone_/.test(i.rule));
  const p = load();
  const gnd = computePcbConnectivity(p.pcb).ratsnest.filter((e) => e.net === 'GND');
  assert.equal(gnd.length, 1, 'GND は VCC の中のパッドだけが離れている（優先度 3 の GND とは境目でつながる）');
  assert.deepEqual(errs(p), []);
  // 優先度をなくすと、重なりを誤りとして出す
  const q = load();
  for (const z of q.pcb.zones) delete z.priority;
  assert.ok(errs(q).some((i) => i.rule === 'zone_overlap'));
  assert.ok(errs(q).some((i) => i.rule === 'zone_fill'), '塗りどうしの間隔も調べる');
  // 書き出しで優先度を残す
  const out = kicadFiles(p).find((f) => f.name.endsWith('.kicad_pcb')).content;
  const back = priorities(typeof out === 'string' ? out : new TextDecoder().decode(out));
  assert.deepEqual(back, [1, 2, 3, 4]);
  assert.equal(fillAllZones(p.pcb).size, 5);
});
function priorities(t) { return [...t.matchAll(/\(priority (\d+)\)/g)].map((m) => +m[1]).sort(); }
