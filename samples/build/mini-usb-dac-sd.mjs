// サンプル mini USB DAC に microSD スロットを足す: 発注版（1tokan/mini-usb-dac の docs/pocketeda-sim/）→ samples/mini-usb-dac.json
//   node samples/build/mini-usb-dac-sd.mjs <元の JSON> [出力] [--fp <KiCad の microSD_HC_Molex_104031-0811.kicad_mod>]
// SuperMini の辺の端子に空きが無いので、ラジオの受信中に静かな線だけを SPI と共用する:
//   SCK = SI_SCLK・MOSI = SI_SDIO（ラジオの I2C。選局のとき以外は止まっている）、CS = SI_RST、MISO = JJY_TCO_MCU（JJY の出力。手前に R14 1k）
//   SI_RST = L → ラジオはリセットで SD が選ばれる。H → SD は外れてラジオが動く。同時には使えない。JJY を聞くときも H にしておく（L だとカードが MISO を握る）
//   SI_DCLK・SI_DOUT は受信中ずっと動き、延ばすとアンテナと音声に乗る（0.13mV → 1.6mV など）。SI_DFS は C38 の先に C39 1nF があって SPI には重い
import fs from 'node:fs';
const ROOT = new URL('../../', import.meta.url), imp = (p) => import(new URL(`js/${p}`, ROOT).href);
const { parseProject, serializeProject } = await imp('core/project.js');
const { importKicadProject } = await imp('io/kicad-import.js');
const S = await imp('schematic/model.js'), { pinPositions } = await imp('schematic/connectivity.js');
const { generateNetlist } = await imp('netlist/netlist.js');
const M = await imp('pcb/model.js'), { autoroute } = await imp('pcb/autoroute.js'), { repairUnrouted } = await imp('pcb/routefix.js');
const { addStitchVias } = await imp('pcb/stitch.js'), { fillAllZones } = await imp('pcb/zonefill.js');
const { drcRules } = await imp('check/rules.js'), { runDrc } = await imp('check/drc.js'), { runErc } = await imp('check/erc.js');

const args = process.argv.slice(2), fi = args.indexOf('--fp'), FP = fi < 0 ? '/usr/share/kicad/footprints/Connector_Card.pretty/microSD_HC_Molex_104031-0811.kicad_mod' : args.splice(fi, 2)[1];
const [SRC, OUT = new URL('samples/mini-usb-dac.json', ROOT)] = args;
const SEED = Number(process.env.SEED || 4);
const p = parseProject(fs.readFileSync(SRC, 'utf8')), sheet = p.schematic.sheets[0], pcb = p.pcb;
if (sheet.components.some((c) => c.ref === 'J5')) throw new Error('もう microSD が入っています');

// ---- 足形（KiCad 公式）
const mod = fs.readFileSync(FP, 'utf8').replace('(layer "F.Cu")', '(layer "F.Cu") (at 0 0)').replace('REF**', 'J5');
const q = importKicadProject([{ name: 'x.kicad_pcb', text: `(kicad_pcb (version 20211014) (generator pcbnew) (general (thickness 1)) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "") (gr_rect (start -20 -20) (end 20 20) (layer "Edge.Cuts") (width 0.1)) ${mod})` }]).project;
const NAME = 'microSD_HC_Molex_104031-0811';
const fpDef = { ...q.pcb.footprints[0].fpDef, id: NAME, name: NAME, kicad: NAME, source: 'KiCad 公式ライブラリ', verified: true };

// ---- 部品
const NAMES = 'DAT2,DAT3/CS,CMD/MOSI,VDD,CLK/SCK,VSS,DAT0/MISO,DAT1,DET_B,DET_A,SHIELD';
p.library.parts.push({ id: 'lcsc:C585350', name: 'microSD スロット Molex 104031-0811（押し込み・引き抜き式）', kind: 'connector', manufacturer: 'MOLEX', mpn: '1040310811', lcsc: 'C585350', description: '', package: 'SMD', value: '104031-0811', specs: {},
  symbol: { kind: 'connector', pinCount: 11, pinNames: NAMES }, footprint: fpDef, pinMap: null, datasheet: '', jlc: { type: 'extended', assembly: null }, price: [], stock: null, updatedAt: null, lcscVerified: true, source: 'user' });
const partOf = (lcsc) => p.library.parts.find((x) => x.lcsc === lcsc);
let id = 0;
const nid = (t) => `${t}_sd${String(++id).padStart(3, '0')}`; // 作り直しても同じ ID になるように
function add(kind, ref, x, y, lcsc, nets) {
  const pt = partOf(lcsc), c = S.addComponent(sheet, kind, x, y, {});
  Object.assign(c, { id: nid('c'), ref });
  c.props = { value: pt.value, footprint: typeof pt.footprint === 'string' ? pt.footprint : pt.footprint.id, ...(kind === 'connector' ? { pinCount: 11, pinNames: NAMES } : {}), lcsc, mpn: pt.mpn, manufacturer: pt.manufacturer, dnp: false, partId: pt.id };
  for (const pin of pinPositions({ components: [c] })) {
    const l = S.addLabel(sheet, pin.x, pin.y, nets[pin.pin]); l.id = nid('l');
  }
  return c;
}
const V = '+3V3_SD';
const J5 = add('connector', 'J5', 20, 332, 'C585350', { 1: 'SD_DAT2', 2: 'SI_RST', 3: 'SI_SDIO', 4: V, 5: 'SI_SCLK', 6: 'GND', 7: 'JJY_TCO_MCU', 8: 'SD_DAT1', 9: 'GND', 10: 'GND', 11: 'GND' });
const FB2 = add('ferrite', 'FB2', 50, 330, 'C14709', { 1: '+3V3', 2: V });
const C41 = add('capacitor', 'C41', 78, 330, 'C19702', { 1: V, 2: 'GND' }), C42 = add('capacitor', 'C42', 106, 330, 'C1525', { 1: V, 2: 'GND' });
add('resistor', 'R18', 50, 350, 'C25792', { 1: V, 2: 'JJY_TCO_MCU' }); add('resistor', 'R19', 78, 350, 'C25792', { 1: V, 2: 'SD_DAT1' }); add('resistor', 'R20', 106, 350, 'C25792', { 1: V, 2: 'SD_DAT2' });
// SI_RST のプルダウンを強くする: カードの DAT3/CS には中に 10k〜90k のプルアップがあり、100k だと起動前のラジオのリセットが中途半端な電圧になる
const r11 = sheet.components.find((c) => c.ref === 'R11'), k10 = partOf('C25744');
Object.assign(r11.props, { value: k10.value, lcsc: k10.lcsc, mpn: k10.mpn, partId: k10.id });

// ---- シミュレーション（カードは選ばれていない待機: 0.2mA）
p.sim.lib += `${p.sim.lib.endsWith('\n') ? '' : '\n'}* J5 microSD card, not selected (CS = H): standby 0.2mA, inputs 10pF, internal 50k pull-up on DAT3/CS (typ)\n.subckt SDCARD D2 CS CMD VDD CLK VSS D0 D1 DB DA SH\nRQ VDD VSS 16.5k\nRP VDD CS 50k\nCS1 CS VSS 10p\nCM CMD VSS 10p\nCK CLK VSS 10p\nCO D0 VSS 10p\nR2 D2 VSS 10Meg\nR1 D1 VSS 10Meg\nR3 DB VSS 1Meg\nR4 DA VSS 1Meg\nR5 SH VSS 1Meg\n.ends\n`;
const model = (c, spice, n) => { p.sim.models[c.id] = { mode: 'spice', spice, pins: Array.from({ length: n }, (_, i) => i + 1).join(' ') }; };
model(J5, 'SDCARD', 11); model(FB2, 'BEAD120', 2); model(C41, 'CAP_C5', 2); model(C42, 'CAP_C7', 2);

// ---- 基板: 右へ延ばす
const W = 56.3, oldW = M.toMm(pcb.outline.w), grow = M.toNm(W - oldW);
for (const z of pcb.zones) for (const v of z.polygon) if (M.toMm(v.x) > oldW - 1) v.x += grow;
pcb.outline.w = M.toNm(W);
p.netlist = generateNetlist(p, { now: undefined });
const defs = new Map(pcb.footprints.map((f) => [f.fpDef.id, f.fpDef]));
defs.set(NAME, fpDef);
for (const f of pcb.footprints) if (f.dnp) f.hand = true; // 手はんだの印（反映しても消えない）
const rep = M.importNetlist(pcb, p.netlist, (c) => pcb.footprints.find((f) => f.compId === c.compId)?.fpDef || defs.get(c.footprint));
const AT = { J5: [49.85, 9, 90], FB2: [41.75, 15.1, 270], C41: [53.6, 1.15, 0], C42: [51.1, 1.15, 0], R20: [49.1, 1.15, 0], R18: [50.4, 16.85, 0], R19: [52.6, 16.85, 0] };
const fps = pcb.footprints.filter((f) => rep.added.includes(f.ref));
for (const f of fps) { const [x, y, rot] = AT[f.ref]; Object.assign(f, { id: nid('f'), x: M.toNm(x), y: M.toNm(y), rot, locked: true, hideRef: true }); }
fps.find((f) => f.ref === 'J5').zoneConnect = 'thermal';

const rules = drcRules(p), opt = { layers: ['F.Cu', 'B.Cu', 'In2.Cu'], trackWidth: 0.15, powerWidth: 0.3, maxRips: 0, seed: SEED, maxNodes: Number(process.env.NODES || 4e6), grid: Number(process.env.GRID || 0.1), passes: 4,
  nets: ['SI_SCLK', 'SI_SDIO', 'JJY_TCO_MCU', 'SI_RST', '+3V3', V, 'SD_DAT1', 'SD_DAT2'] }; // GND はベタとつなぎビアで
const t0 = Date.now(), log = (...a) => console.error(((Date.now() - t0) / 1000).toFixed(1), ...a);
const nT = pcb.tracks.length, nV = pcb.vias.length;
const before = JSON.stringify([pcb.tracks, pcb.vias]);
// カードの GND（VSS）は、ベタのスポークだけに頼らず、ビアへ直接つなぐ
{ const f = pcb.footprints.find((x) => x.ref === 'J5'), pd = fpDef.pads.find((x) => x.num === '6'), a = M.fpToBoard(f, pd.x, pd.y), b = { x: 54.1, y: a.y };
  M.addTrackPath(pcb, [a, b], 'F.Cu', M.toNm(0.3), 'GND'); M.addVia(pcb, b.x, b.y, 'GND'); }
// アンプの入力（HP_INR など）の一帯は、引いている間だけ通さない（SD から再生中の SCK が音声に乗るため）
const keep0 = pcb.keepouts, [x0, y0, x1, y1] = (process.env.KO || '23,10,30,15').split(',').map(M.toNm);
pcb.keepouts = [...(keep0 || []), { id: 'tmp', layers: opt.layers, tracks: true, vias: true, polygon: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] }];
let r = await autoroute(pcb, rules, opt);
const first = r.failed; log('route', JSON.stringify(first));
if (r.failed.length && !process.env.NOREP) r = await repairUnrouted(pcb, rules, r.failed, { route: { ...opt, maxRips: 300 }, tries: 10 });
log('repair', JSON.stringify(r.failed));
if (keep0) pcb.keepouts = keep0; else delete pcb.keepouts;
if (process.env.STOP) { fs.writeFileSync(OUT, serializeProject(p)); process.exit(); }
const nS = pcb.vias.length;
addStitchVias(pcb, rules, { pitchMm: 3, fills: fillAllZones(pcb, rules) });
// 元からある所のつなぎビアは、新しい配線で切れた GND をつなぐのに要る所だけ（発注版の配線・ビアは 1 本も変えない）
const all = pcb.vias; pcb.vias = all.filter((v, i) => i < nS || M.toMm(v.x) > oldW - 0.6);
fillAllZones(pcb, rules);
for (const i of runDrc(p, pcb).issues.filter((k) => k.rule === 'unrouted' && /GND/.test(k.message))) pcb.vias.push(...all.filter((v) => !pcb.vias.includes(v) && Math.hypot(M.toMm(v.x) - i.at.x, M.toMm(v.y) - i.at.y) < 4));
if (JSON.stringify([pcb.tracks.slice(0, nT), pcb.vias.slice(0, nV)]) !== before) throw new Error('元の配線が変わりました');
const inPad = pcb.vias.slice(nV).filter((v) => M.allPads(pcb).some((q) => q.pad.type === 'smd' && M.pointInPad(q.inst, q.pad, M.toMm(v.x), M.toMm(v.y), 0.1))).map((v) => [v.net, M.toMm(v.x), M.toMm(v.y)]);
pcb.tracks.slice(nT).forEach((t) => { t.id = nid('t'); }); pcb.vias.slice(nV).forEach((v) => { v.id = nid('v'); });
fillAllZones(pcb, rules);
p.netlist = generateNetlist(p); p.netlist.generatedAt &&= 0;
p.checks = { erc: null, drc: null };
const by = (x) => x.issues.reduce((m, i) => ((m[`${i.level[0]}:${i.rule}`] = (m[`${i.level[0]}:${i.rule}`] || 0) + 1), m), {});
const d = runDrc(p, pcb), e = runErc(p);
const { runRadio } = await imp('check/radio.js'), rr = runRadio(p, pcb), rf = { ...rr.verdict, ant: rr.issues.filter((i) => i.rule === 'rf_band').map((i) => i.message.match(/^(\S+).*?アンテナの線に ([\d.]+.V)/)?.slice(1).join(' ')) };
console.log(JSON.stringify({ rf, added: rep.added, removed: rep.removed, fpChanged: rep.fpChanged, first, failed: r.failed, tracks: pcb.tracks.length - nT, vias: pcb.vias.length - nV, stitch: pcb.vias.length - nS, inPad, erc: [e.summary, by(e)], drc: [d.summary, by(d)], errors: d.issues.filter((i) => i.level === 'error').map((i) => i.message).slice(0, 12) }, null, 1));
fs.writeFileSync(OUT, serializeProject(p));
