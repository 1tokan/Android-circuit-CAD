// 「動かして試す」の中身（画面なし）: 図面 → 計算する回路 → 絵の上の電圧・電流。
// 図面は 3 とおり: ① 回路図の形式（自分で描く・開いている回路図の写し）② LTspice の .asc の配置 ③ 配置の無いネットリスト（はしご形に並べる）
import { getSymbol, kindInfo } from '../schematic/symbols.js';
import { xform, onSegmentInterior, onSegment } from '../schematic/geom.js';
import { addComponent, addWirePath, cleanupWires, routeL } from '../schematic/model.js';
import { computeConnectivity } from '../schematic/connectivity.js';
import { generateNetlist } from '../netlist/netlist.js';
import { createProject } from '../core/project.js';
import { circuitOf } from './run.js';
import { sourceShort } from './waveform.js';
import { formatValue } from './units.js';
import { withSupply } from './supply.js';
import { Live, hush, periodOf } from './live.js';

// ---------------- 描く ----------------
// 2 端子の部品: 引き始めの側になるピン（ダイオードはアノード、電源は −）
const START = { diode: '2', led: '2', zener: '2', schottky: '2', vdc: '2', vac: '2', battery: '2' };

/** 2 端子の部品を a から b へ引いて置く。間が広ければ線を足す。@returns { c, end: 終わりの点 } */
export function drawTwo(sheet, kind, a, b, props = {}) {
  const sym = getSymbol({ kind, props: { ...kindInfo(kind).props, ...props } });
  const p0 = sym.pins.find((p) => p.num === (START[kind] || '1')), p1 = sym.pins.find((p) => p !== p0);
  const dx = b.x - a.x, dy = b.y - a.y, h = Math.abs(dx) >= Math.abs(dy), dir = h ? { x: Math.sign(dx) || 1, y: 0 } : { x: 0, y: Math.sign(dy) };
  const len0 = Math.hypot(p1.x - p0.x, p1.y - p0.y), len = Math.max(len0, Math.round(h ? Math.abs(dx) : Math.abs(dy)));
  const rot = [0, 90, 180, 270].find((r) => { const q0 = xform(p0, { x: 0, y: 0, rot: r }), q1 = xform(p1, { x: 0, y: 0, rot: r }); return Math.sign(q1.x - q0.x) === dir.x && Math.sign(q1.y - q0.y) === dir.y; });
  const gap = Math.floor((len - len0) / 2), s = { x: a.x + dir.x * gap, y: a.y + dir.y * gap }, q = xform(p0, { x: 0, y: 0, rot });
  const c = addComponent(sheet, kind, s.x - q.x, s.y - q.y, props);
  c.rot = rot;
  const e = { x: s.x + dir.x * len0, y: s.y + dir.y * len0 }, end = { x: a.x + dir.x * len, y: a.y + dir.y * len };
  addWirePath(sheet, [a, s]);
  // 斜めに引いたときは、終わりから指を離した所まで線でつなぐ
  if (len > len0 || (h ? dy : dx)) addWirePath(sheet, h ? [e, end, { x: end.x, y: b.y }] : [e, end, { x: b.x, y: end.y }]);
  cleanupWires(sheet);
  return { c, end };
}
export const isTwo = (kind) => { const s = getSymbol({ kind, props: { ...kindInfo(kind).props } }); return s.pins.length === 2 && !s.isPower && (s.pins[0].x === s.pins[1].x || s.pins[0].y === s.pins[1].y); };
export { routeL };

/** 空の試し台（回路図の形式のプロジェクト） */
export function emptyBench(name = '試し台') { const p = createProject(name); p.sim = { models: {}, sources: [] }; return p; }

// ---------------- はじめの例 ----------------
// [種類, 始まり x, y, 終わり x, y, 値, 設定] ／ ['w', x, y, x, y …] ／ [種類, '@', x, y, 値, 向き, 設定]
const AC100 = 'SIN(0 17 50)';
export const EXAMPLES = [
  { id: 'switch', name: 'スイッチと LED', note: 'スイッチに触れると入切。抵抗を小さくすると LED が焼ける警告が出ます', scope: ['D1', 'R1'],
    d: [['vdc', 0, 12, 0, 0, 'DC 5'], ['switch', 0, 0, 10, 0], ['resistor', 10, 0, 20, 0, '330'], ['led', 20, 0, 20, 12, 'Red'], ['w', 20, 12, 0, 12], ['gnd', '@', 0, 12]] },
  { id: 'divider', name: '分圧（可変抵抗）', note: '可変抵抗のつまみで真ん中の電圧が変わります', scope: ['R1', 'RV1'],
    d: [['vdc', 0, 18, 0, 0, 'DC 9'], ['w', 0, 0, 12, 0, 12, 3], ['pot', '@', 12, 7, '10k', 90], ['w', 12, 11, 12, 18], ['w', 16, 7, 24, 7], ['resistor', 24, 7, 24, 18, '100k'], ['w', 24, 18, 0, 18], ['gnd', '@', 0, 18]] },
  { id: 'rlc', name: 'コイルとコンデンサの揺れ', note: 'スイッチを入れると電流が行き来して、だんだん収まります', scope: ['C1', 'L1'],
    d: [['vdc', 0, 12, 0, 0, 'DC 5'], ['switch', 0, 0, 10, 0], ['resistor', 10, 0, 20, 0, '10'], ['inductor', 20, 0, 30, 0, '10m'], ['capacitor', 30, 0, 30, 12, '10u'], ['resistor', 36, 0, 36, 12, '1k'], ['w', 30, 0, 36, 0], ['w', 36, 12, 0, 12], ['gnd', '@', 0, 12]] },
  { id: 'half', name: '交流 → 直流（ダイオード 1 本）', note: 'コンデンサを大きくすると波（リップル）が小さくなります', scope: ['V1', 'R1'],
    d: [['vac', 0, 12, 0, 0, AC100], ['diode', 0, 0, 14, 0, '1N4007'], ['electrolytic', 14, 0, 14, 12, '470u'], ['w', 14, 0, 24, 0], ['resistor', 24, 0, 24, 12, '220'], ['w', 24, 12, 0, 12], ['gnd', '@', 0, 12]] },
  { id: 'bridge', name: '交流 → 直流（ブリッジ）', note: 'プラスの山もマイナスの山も使うので、波が半分になります', scope: ['V1', 'R1'],
    d: [['vac', 0, 14, 0, 0, AC100], ['w', 0, 0, 14, 0, 14, 3], ['bridge', '@', 14, 7, 'MB10S'], ['w', 14, 11, 14, 14, 0, 14], ['w', 18, 7, 28, 7], ['electrolytic', 28, 7, 28, 19, '1m'], ['resistor', 36, 7, 36, 19, '100'], ['w', 28, 7, 36, 7], ['w', 36, 19, 8, 19, 8, 7, 10, 7], ['gnd', '@', 28, 19]] },
  { id: 'psu', name: '交流 → 5V の電源', note: 'トランス → ブリッジ → コンデンサ → レギュレータ。負荷の抵抗を小さくして、入力が足りなくなる様子を見られます', scope: ['C1', 'R1'],
    d: [['vac', 0, 14, 0, 0, 'SIN(0 141 50)'], ['w', 0, 0, 8, 0, 8, 5, 10, 5], ['transformer', '@', 14, 7, '100V:9V'], ['w', 10, 9, 8, 9, 8, 14, 0, 14], ['w', 18, 5, 20, 5, 20, 0, 28, 0, 28, 3], ['bridge', '@', 28, 7, 'MB10S'], ['w', 18, 9, 20, 9, 20, 14, 28, 14, 28, 11],
      ['w', 32, 7, 45, 7], ['electrolytic', 38, 7, 38, 19, '1m'], ['regulator', '@', 50, 7, 'L7805'], ['w', 50, 10, 50, 19], ['w', 55, 7, 70, 7], ['electrolytic', 60, 7, 60, 19, '10u'], ['resistor', 70, 7, 70, 19, '50'], ['w', 70, 19, 22, 19, 22, 7, 24, 7], ['gnd', '@', 38, 19]] },
  { id: 'filter', name: 'ノイズ取り（RC フィルター）', note: '遅い信号に速いノイズが乗っています。C を変えて、ノイズだけ消してみてください', scope: ['V1', 'C1'],
    d: [['vac', 0, 16, 0, 8, 'SIN(0 2 100)'], ['vac', 0, 8, 0, 0, 'SIN(0 0.5 3k)'], ['resistor', 0, 0, 14, 0, '1k'], ['capacitor', 14, 0, 14, 16, '220n'], ['w', 14, 0, 22, 0], ['resistor', 22, 0, 22, 16, '100k'], ['w', 22, 16, 0, 16], ['gnd', '@', 0, 16]] },
  { id: 'coupling', name: '信号だけ通す（コンデンサ結合）', note: '2.5V の上に乗った信号から、直流を取り除きます', scope: ['V1', 'R1'],
    d: [['vac', 0, 12, 0, 0, 'SIN(2.5 1 100)'], ['capacitor', 0, 0, 14, 0, '4.7u'], ['resistor', 14, 0, 14, 12, '10k'], ['w', 14, 12, 0, 12], ['gnd', '@', 0, 12]] },
  { id: 'npn', name: 'トランジスタのスイッチ', note: '小さな電流（ベース）で大きな電流（LED）を入切します', scope: ['D1', 'R2'],
    d: [['vdc', 0, 24, 0, 0, 'DC 9'], ['w', 0, 0, 24, 0], ['resistor', 24, 0, 24, 8, '470'], ['led', 24, 8, 24, 14, 'Green'], ['npn', '@', 22, 18, 'MMBT3904'], ['resistor', 8, 18, 18, 18, '10k'], ['switch', 8, 0, 8, 18, 'SW_Push', { state: 'closed' }], ['w', 24, 22, 24, 24, 0, 24], ['gnd', '@', 0, 24]] },
  { id: 'astable', name: 'トランジスタの点滅', note: '2 つのトランジスタが交互に入って、LED が点滅します', scope: ['D1', 'D2'],
    d: [['vdc', 0, 30, 0, 0, 'DC 5'], ['w', 0, 0, 44, 0], ['resistor', 10, 0, 10, 8, '330'], ['resistor', 20, 0, 20, 12, '10k'], ['resistor', 34, 0, 34, 12, '10.5k'], ['resistor', 44, 0, 44, 8, '330'], ['led', 10, 8, 10, 14, 'Red'], ['led', 44, 8, 44, 14, 'Green'],
      ['w', 10, 14, 10, 18], ['w', 44, 14, 44, 18], ['npn', '@', 12, 22, 'MMBT3904', 0, null, true], ['npn', '@', 42, 22, 'MMBT3904'], ['w', 10, 26, 10, 30], ['w', 44, 26, 44, 30], ['w', 0, 30, 44, 30],
      ['electrolytic', 10, 16, 16, 16, '47u'], ['w', 16, 16, 34, 16], ['w', 34, 12, 34, 22, 38, 22], ['electrolytic', 44, 18, 38, 18, '47u'], ['w', 38, 18, 20, 18], ['w', 20, 12, 20, 22, 16, 22], ['gnd', '@', 0, 30]] },
  { id: 'opamp', name: 'オペアンプの増幅', note: '小さな信号を大きくします。倍率は 1 + R2/R1。電源を超えると頭が潰れます', scope: ['V1', 'R3'],
    d: [['vac', 0, 14, 0, 4, 'SIN(0 0.5 1k)'], ['w', 0, 4, 12, 4], ['opamp', '@', 18, 6, 'NE5532'], ['w', 12, 8, 10, 8, 10, 18], ['resistor', 10, 18, 10, 28, '1k'], ['resistor', 10, 18, 28, 18, '9k'], ['w', 28, 18, 28, 6, 24, 6], ['w', 28, 6, 36, 6], ['resistor', 36, 6, 36, 28, '10k'], ['w', 36, 28, 0, 28, 0, 14],
      ['vdc', 46, 6, 46, -4, 'DC 9'], ['w', 46, -4, 18, -4, 18, 2], ['vdc', 46, 24, 46, 14, 'DC 9'], ['w', 46, 6, 46, 14], ['gnd', '@', 50, 12], ['w', 46, 10, 50, 10, 50, 12], ['w', 46, 24, 18, 24, 18, 10], ['gnd', '@', 0, 28]] },
  { id: 'buck', name: '電圧を下げる（スイッチング）', note: 'MOSFET を速く入切し、コイルとコンデンサでならします。「時間の速さ」を上げて出力が落ち着くまで見てください', scope: ['L1', 'R1'], speed: 20,
    d: [['vdc', 0, 28, 0, 0, 'DC 12'], ['w', 0, 0, 20, 0, 20, 4], ['pmos', '@', 18, 8, 'AO3401A', 0, null, false, true], ['vac', 8, 28, 8, 8, 'PULSE(0 12 0 50n 50n 5u 10u)'], ['w', 8, 8, 14, 8], ['w', 20, 12, 20, 15], ['schottky', 20, 28, 20, 15, 'SS34'], ['inductor', 20, 15, 34, 15, '47u'], ['electrolytic', 34, 15, 34, 28, '47u'], ['w', 34, 15, 42, 15], ['resistor', 42, 15, 42, 28, '10'], ['w', 42, 28, 0, 28], ['gnd', '@', 0, 28]] },
];

/** 例 → 試し台 */
export function exampleBench(id) {
  const ex = EXAMPLES.find((e) => e.id === id), p = emptyBench(ex.name), sh = p.schematic.sheets[0];
  for (const [k, ...a] of ex.d) {
    if (k === 'w') { const pts = []; for (let i = 0; i < a.length; i += 2) pts.push({ x: a[i], y: a[i + 1] }); addWirePath(sh, pts); continue; }
    if (a[0] === '@') {
      const [, x, y, value, rot = 0, params = null, mirror = false, flip = false] = a;
      const c = addComponent(sh, k, x, y, value ? { value } : {}); c.rot = flip ? 180 : rot; c.mirror = mirror || flip;
      if (params) p.sim.models[c.id] = { params };
      continue;
    }
    const [x0, y0, x1, y1, value, params] = a, { c } = drawTwo(sh, k, { x: x0, y: y0 }, { x: x1, y: y1 }, value ? { value } : {});
    if (params) p.sim.models[c.id] = { params };
  }
  cleanupWires(sh);
  p.sim.scopes = ex.scope.map((ref) => ({ ref }));
  if (ex.speed) p.sim.speed = ex.speed;
  return p;
}

// ---------------- 図面 ----------------
// { parts: [{ id, ref, kind, value, prims, m: [a,b,c,d,e,f], pins: [{ num, x, y, node }], bbox, sw, hidden }], wires: [{ a, b, node }], labels: [{ x, y, text }] }
const matOf = (c) => { const o = xform({ x: 0, y: 0 }, c), i = xform({ x: 1, y: 0 }, c), j = xform({ x: 0, y: 1 }, c); return [i.x - o.x, i.y - o.y, j.x - o.x, j.y - o.y, o.x, o.y]; };
export const apply = (m, x, y) => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] });
const boxOf = (m, r) => { const l = [[r.x0, r.y0], [r.x1, r.y0], [r.x0, r.y1], [r.x1, r.y1]].map(([x, y]) => apply(m, x, y)); return { x0: Math.min(...l.map((p) => p.x)), y0: Math.min(...l.map((p) => p.y)), x1: Math.max(...l.map((p) => p.x)), y1: Math.max(...l.map((p) => p.y)) }; };

/** ① 回路図の 1 枚 → 図面 */
export function sheetDrawing(project, netlist, index = 0) {
  const sh = project.schematic.sheets[index], conn = computeConnectivity(sh), models = project.sim?.models || {};
  const netOf = new Map([...netlist.components, ...netlist.simSources].flatMap((c) => c.pins.filter((p) => p.net).map((p) => [`${c.compId}:${p.num}`, p.net])));
  const nodeOf = (n) => (n === 'GND' ? '0' : n), wn = new Map();
  for (const n of conn.nets) { const q = n.pins.find((p) => netOf.has(`${p.compId}:${p.pin}`)), name = q ? netOf.get(`${q.compId}:${q.pin}`) : n.name; for (const id of n.wires) wn.set(id, nodeOf(name)); }
  const parts = sh.components.map((c) => {
    const sym = getSymbol(c), m = matOf(c), set = models[c.id] || {};
    const pins = sym.pins.map((p) => { const q = xform(p, c); return { num: p.num, name: p.name, x: q.x, y: q.y, node: sym.isPower ? nodeOf(c.props?.net || p.name) : netOf.has(`${c.id}:${p.num}`) ? nodeOf(netOf.get(`${c.id}:${p.num}`)) : `${c.ref}#${p.num}` }; });
    return { id: c.id, comp: c, ref: c.ref, kind: c.kind, power: !!sym.isPower, value: kindInfo(c.kind)?.virtual ? sourceShort(c.props?.value, c.kind) : c.props?.value ?? '', raw: c.props?.value ?? '', params: set.params || {}, prims: sym.graphics, m, pins, bbox: boxOf(m, sym.bbox) };
  });
  return { type: 'sheet', parts, wires: sh.wires.map((w) => ({ id: w.id, a: w.a, b: w.b, node: wn.get(w.id) ?? null })), labels: sh.labels.map((l) => ({ x: l.x, y: l.y, text: l.name })) };
}

// SPICE の素子 → 記号と、端子の順
const PINS = { resistor: ['1', '2'], capacitor: ['1', '2'], inductor: ['1', '2'], vdc: ['1', '2'], vac: ['1', '2'], isrc: ['1', '2'], diode: ['2', '1'], npn: ['3', '1', '2'], pnp: ['3', '1', '2'], nmos: ['3', '1', '2'], pmos: ['3', '1', '2'], opamp: ['3', '2', '8', '4', '1'] };
function kindOfDeck(ref, els, hint = '') {
  const e = els[0], c = ref[0].toUpperCase();
  if (/opamp/i.test(hint)) return 'opamp';
  if (c === 'V') return e?.wave ? 'vac' : 'vdc';
  if (c === 'Q') return (e?.model?.type || hint).toLowerCase().includes('pnp') ? 'pnp' : 'npn';
  if (c === 'M') return /pmos/i.test(e?.model?.type || hint) ? 'pmos' : 'nmos';
  return { R: 'resistor', C: 'capacitor', L: 'inductor', D: 'diode', I: 'isrc' }[c] || 'box';
}
/** 記号の端子を pts に合わせる変換（2 端子は回転と拡大、3 端子以上は 3 点を合わせる） */
function fit(kind, pts) {
  const sym = getSymbol({ kind, props: { ...kindInfo(kind).props } }), order = PINS[kind], q = order.map((n) => sym.pins.find((p) => p.num === n));
  if (order.length === 2) {
    const [a, b] = q, [A, B] = pts, dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy, DX = B.x - A.x, DY = B.y - A.y;
    const c = (dx * DX + dy * DY) / d2, s = (dx * DY - dy * DX) / d2;
    return { sym, m: [c, s, -s, c, A.x - c * a.x + s * a.y, A.y - s * a.x - c * a.y] };
  }
  const i3 = kind === 'opamp' ? [0, 1, 4] : [0, 1, 2], [a, b, c] = i3.map((i) => q[i]), [A, B, C] = i3.map((i) => pts[i]);
  const det = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y), sol = (k) => { const u = B[k] - A[k], v = C[k] - A[k]; const p = (u * (c.y - a.y) - v * (b.y - a.y)) / det, r = (v * (b.x - a.x) - u * (c.x - a.x)) / det; return [p, r, A[k] - p * a.x - r * a.y]; };
  const X = sol('x'), Y = sol('y');
  return { sym, m: [X[0], Y[0], X[1], Y[1], X[2], Y[2]] };
}
const elementText = (e) => (!e ? '' : e.type === 'V' || e.type === 'I' ? sourceText(e) : ['R', 'C', 'L'].includes(e.type) ? formatValue(e.value, { R: 'Ω', C: 'F', L: 'H' }[e.type]) : e.modelName || '');
export function sourceText(e) {
  const u = e.type === 'I' ? 'A' : 'V', p = e.wave?.p || [];
  if (e.wave?.type === 'sin') return `${formatValue(p[1] || 0, u)} ${formatValue(p[2] || 0, 'Hz')}`;
  if (e.wave?.type === 'pulse') return `${formatValue(p[0] || 0, u)}↔${formatValue(p[1] || 0, u)}${periodOf(e) ? ` ${formatValue(1 / periodOf(e), 'Hz')}` : ''}`;
  return e.wave ? e.wave.type.toUpperCase() : formatValue(e.dc || 0, u);
}
function deckPart(ref, els, pts, nodes, hint) {
  let kind = kindOfDeck(ref, els, hint);
  if (kind !== 'box' && !(PINS[kind] && pts.length >= PINS[kind].length)) kind = 'box';
  const base = { id: ref, ref, kind, value: elementText(els[0]) || hint || '', deck: true, params: {}, pins: pts.map((p, i) => ({ num: PINS[kind]?.[i] ?? String(i + 1), name: '', x: p.x, y: p.y, node: nodes[i] })) };
  if (kind === 'box') {
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y), r = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    const px = r.x1 - r.x0 > 3 ? 1 : -1.6, py = r.y1 - r.y0 > 3 ? 1 : -1.6, b = { x0: r.x0 + px, y0: r.y0 + py, x1: r.x1 - px, y1: r.y1 - py };
    const lead = pts.map((p) => ({ t: 'line', x1: p.x, y1: p.y, x2: Math.min(b.x1, Math.max(b.x0, p.x)), y2: Math.min(b.y1, Math.max(b.y0, p.y)) }));
    return { ...base, prims: [{ t: 'rect', ...b }, ...lead], m: [1, 0, 0, 1, 0, 0], bbox: r };
  }
  const { sym, m } = fit(kind, pts);
  return { ...base, prims: sym.graphics, m, bbox: boxOf(m, sym.bbox) };
}
const elsOf = (elements, ref) => elements.filter((e) => String(e.name).split(/[.#]/)[0].toLowerCase() === ref.toLowerCase());

/** ② .asc の配置（asc.js の ascDrawing）→ 図面 */
export function artDrawing(art, elements) {
  const parts = art.parts.map((p) => { const els = elsOf(elements, p.ref); return deckPart(p.ref, els, p.pts.map(([x, y]) => ({ x, y })), p.nodes, p.hint); });
  for (const f of art.flags) if (f.name === '0') { const s = getSymbol({ kind: 'gnd', props: { net: 'GND' } }), m = [1, 0, 0, 1, f.x, f.y]; parts.push({ id: `gnd${f.x},${f.y}`, ref: '', kind: 'gnd', power: true, value: '', prims: s.graphics, m, bbox: boxOf(m, s.bbox), params: {}, deck: true, pins: [{ num: '1', x: f.x, y: f.y, node: '0' }] }); }
  return { type: 'art', parts, wires: splitWires(art.wires.map(([x1, y1, x2, y2, node]) => ({ a: { x: x1, y: y1 }, b: { x: x2, y: y2 }, node })), parts), labels: art.flags.filter((f) => f.name !== '0').map((f) => ({ x: f.x, y: f.y, text: f.name })) };
}
/** 端子や分かれ道が線の途中にあれば、そこで切る（電流を区間ごとに出すため） */
function splitWires(wires, parts) {
  const pts = [...wires.flatMap((w) => [w.a, w.b]), ...parts.flatMap((p) => p.pins)];
  const out = [];
  for (const w of wires) {
    const on = pts.filter((p) => onSegmentInterior(p, w.a, w.b)).sort((p, q) => Math.hypot(p.x - w.a.x, p.y - w.a.y) - Math.hypot(q.x - w.a.x, q.y - w.a.y));
    let a = w.a;
    for (const p of [...on, w.b]) { if (p.x !== a.x || p.y !== a.y) out.push({ a, b: { x: p.x, y: p.y }, node: w.node }); a = { x: p.x, y: p.y }; }
  }
  return out;
}

/**
 * ③ 配置の無いネットリスト → はしご形: ネット 1 本を横線 1 本、部品を縦に。0V が一番下。
 * 線の交差はつながりではない（つながっている所にだけ点が付く）
 */
export function ladderDrawing(elements) {
  const top = new Map();
  for (const e of elements) if (!e.internal && e.type !== 'K') { const r = String(e.name).split(/[.#]/)[0]; if (!top.has(r)) top.set(r, []); top.get(r).push(e); }
  const outside = new Map(); // ノード → 使う部品
  const list = [...top].map(([ref, els]) => { const nodes = [...new Set(els.flatMap((e) => (els.length === 1 && e.type === 'M' ? e.n.slice(0, 3) : e.n)))]; return { ref, els, nodes }; });
  for (const p of list) for (const n of p.nodes) { if (!outside.has(n)) outside.set(n, new Set()); outside.get(n).add(p.ref); }
  for (const p of list) p.nodes = p.nodes.filter((n) => n === '0' || p.els.length === 1 || outside.get(n).size > 1);
  const rails = [];
  for (const p of list) for (const n of p.nodes) if (n !== '0' && !rails.includes(n)) rails.push(n);
  const GAP = 12, row = new Map(rails.map((n, i) => [n, i * GAP])); row.set('0', rails.length * GAP);
  const parts = [], wires = [], use = new Map();
  let x = 6;
  const touch = (n, X) => { if (!use.has(n)) use.set(n, []); use.get(n).push(X); };
  for (const p of list) {
    const ns = p.els.length === 1 && p.els[0].type === 'M' ? p.els[0].n.slice(0, 3) : p.els.length === 1 ? p.els[0].n : p.nodes;
    if (!ns.length) continue;
    if (ns.length === 2) {
      const y0 = row.get(ns[0]), y1 = row.get(ns[1]), dir = Math.sign(y1 - y0) || 1, mid = (y0 + y1) / 2, a = { x, y: mid - dir * 4 }, b = { x, y: mid + dir * 4 };
      parts.push(deckPart(p.ref, p.els, [a, b], ns, ''));
      if (y0 !== y1) wires.push({ a: { x, y: y0 }, b: a, node: ns[0] }, { a: b, b: { x, y: y1 }, node: ns[1] });
      ns.forEach((n) => touch(n, x));
      x += 10;
    } else {
      // 3 端子以上: 上から 0V 側へ、自分の列に縦線を並べる
      const ys = ns.map((n) => row.get(n)), mid = Math.round((Math.min(...ys) + Math.max(...ys)) / 2 / 2) * 2 + 2, three = ns.length === 3 && /^[QM]/i.test(p.ref);
      const pts = three ? [{ x: x + 6, y: mid - 4 }, { x, y: mid }, { x: x + 6, y: mid + 4 }] : ns.map((_, i) => ({ x: x + i * 3, y: mid }));
      parts.push(deckPart(p.ref, p.els, pts, ns, ''));
      ns.forEach((n, i) => {
        const q = pts[i], X = three ? [x + 6, x, x + 9][i] : q.x, y = row.get(n);
        if (X !== q.x) wires.push({ a: q, b: { x: X, y: q.y }, node: n });
        if (y !== q.y) wires.push({ a: { x: X, y: q.y }, b: { x: X, y }, node: n });
        touch(n, X);
      });
      x += (three ? 9 : ns.length * 3) + 8;
    }
  }
  for (const [n, xs] of use) { const y = row.get(n), u = [...new Set(xs)].sort((a, b) => a - b); const l = [0, ...u]; for (let i = 1; i < l.length; i++) wires.push({ a: { x: l[i - 1], y }, b: { x: l[i], y }, node: n }); }
  const s = getSymbol({ kind: 'gnd', props: { net: 'GND' } }), y0 = row.get('0'), m = [1, 0, 0, 1, 0, y0];
  if (use.has('0')) parts.push({ id: 'gnd', ref: '', kind: 'gnd', power: true, value: '', prims: s.graphics, m, bbox: boxOf(m, s.bbox), params: {}, deck: true, pins: [{ num: '1', x: 0, y: y0, node: '0' }] });
  return { type: 'ladder', parts, wires, labels: rails.filter((n) => use.has(n)).map((n) => ({ x: 0, y: row.get(n), text: n })) };
}

/**
 * ラベルだけでつないだ回路図 → つながりの図: ネット 1 本を横線 1 本にして、部品をつないで見せる。
 * 計算に入る部品だけ。電源から、つながっている順に左から並べる。端子の番号・部品の id は回路図のまま
 */
export function flatDrawing(base, elements) {
  const refs = new Map(base.parts.filter((p) => p.ref).map((p) => [p.ref.toLowerCase(), p])), on = new Set(elements.map((e) => !e.internal && Live.ownerOf(e.name, refs)).filter(Boolean));
  const rest = base.parts.filter((p) => on.has(p)), order = [], nets = (p) => p.pins.map((q) => q.node).filter((n) => n !== '0' && !n.includes('#'));
  const isSrc = (p) => ['vdc', 'vac', 'battery', 'isrc'].includes(p.kind), seen = new Set();
  while (rest.length) {
    let i = rest.findIndex((p) => nets(p).some((n) => seen.has(n))); if (i < 0) i = Math.max(0, rest.findIndex(isSrc));
    const [p] = rest.splice(i, 1); order.push(p); nets(p).forEach((n) => seen.add(n));
  }
  const rails = [...seen].filter((n) => order.reduce((a, p) => a + nets(p).filter((k) => k === n).length, 0) > 0), row = new Map(rails.map((n, i) => [n, i * 12]));
  const parts = [], wires = [], use = new Map(), touch = (n, x) => { if (!use.has(n)) use.set(n, []); use.get(n).push(x); };
  const g = getSymbol({ kind: 'gnd', props: { net: 'GND' } });
  // GND は、その場に記号を付ける（長い線を下まで引かない）
  const ground = (X, y) => { const m = [1, 0, 0, 1, X, y]; parts.push({ id: `gnd${parts.length}`, ref: '', kind: 'gnd', power: true, value: '', prims: g.graphics, m, bbox: boxOf(m, g.bbox), params: {}, pins: [{ num: '1', x: X, y, node: '0' }] }); };
  let x = 6;
  for (const p of order) {
    const sym = getSymbol(p.comp), two = p.pins.length === 2 && isTwo(p.kind), ys = p.pins.map((q) => row.get(q.node)).filter((y) => y != null);
    const lo = ys.length ? Math.min(...ys) : 0, hi = Math.max(lo, ...ys);
    let m;
    if (two) {
      const [a, b] = p.pins.map((q) => sym.pins.find((s) => s.num === q.num)), len = Math.hypot(a.x - b.x, a.y - b.y) / 2, y0 = row.get(p.pins[0].node) ?? Infinity, y1 = row.get(p.pins[1].node) ?? Infinity, up = y0 <= y1 ? 1 : -1, mid = lo === hi ? lo + 5 : (lo + hi) / 2;
      const rot = [0, 90, 180, 270].find((r) => { const A = xform(a, { x: 0, y: 0, rot: r }), B = xform(b, { x: 0, y: 0, rot: r }); return Math.abs(A.x - B.x) < 0.01 && Math.sign(B.y - A.y) === up; }), A = xform(a, { x: 0, y: 0, rot });
      m = matOf({ x: x - A.x, y: mid - up * len - A.y, rot });
    } else m = matOf({ x: x - sym.bbox.x0 + p.pins.length + 1, y: Math.round((lo + hi) / 24) * 12 + 6, rot: 0 });
    const bbox = boxOf(m, sym.bbox), pins = p.pins.map((q) => { const s = sym.pins.find((k) => k.num === q.num); return { ...q, ...apply(m, s.x, s.y) }; });
    parts.push({ ...p, shape: null, prims: sym.graphics, m, bbox, pins });
    let nl = 0, nr = 0;
    for (const q of pins) {
      const y = row.get(q.node); if (y == null && q.node !== '0') continue; // どこにもつながっていない端子
      if (two && q.node === '0') { ground(q.x, q.y); continue; }
      const X = two ? q.x : q.x < (bbox.x0 + bbox.x1) / 2 ? bbox.x0 - 1 - nl++ : bbox.x1 + 1 + nr++;
      if (X !== q.x) wires.push({ a: { x: q.x, y: q.y }, b: { x: X, y: q.y }, node: q.node });
      if (q.node === '0') { ground(X, q.y); continue; }
      if (y !== q.y) wires.push({ a: { x: X, y: q.y }, b: { x: X, y }, node: q.node });
      touch(q.node, X);
    }
    x = bbox.x1 + nr + 7;
  }
  const labels = [];
  for (const [n, xs] of use) {
    const y = row.get(n), u = [...new Set(xs)].sort((a, b) => a - b); u.unshift(u[0] - 3);
    for (let i = 1; i < u.length; i++) wires.push({ a: { x: u[i - 1], y }, b: { x: u[i], y }, node: n });
    labels.push({ x: u[0], y, text: /^Net-\(/.test(n) ? n.slice(5, -1) : n });
  }
  return { type: 'flat', parts, wires: splitWires(wires, []), labels, hidden: base.parts.filter((p) => !p.power && !on.has(p)).length };
}

// ---------------- 線の電流 ----------------
/**
 * 端子から出入りする電流だけでは、分かれ道のある線の電流は決まらない。
 * どの線も長さに比例した同じ細い抵抗とみなして分ける（分かれ道が 1 とおりなら、答えはそれだけ）。
 * 同じ名前の GND・ラベルどうしは、見えない線でつながっているとみなす。
 * @returns 関数 (pinCurrent(部品, ピン) → 端子に流れ込む A) → 線ごとの電流（a → b が正）
 */
export function wireFlow(drawing) {
  const nets = new Map(), get = (n) => { if (!nets.has(n)) nets.set(n, { pts: [], idx: new Map(), wires: [], pins: [], hub: [] }); return nets.get(n); };
  const at = (net, p) => { const k = `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`; if (!net.idx.has(k)) { net.idx.set(k, net.pts.length); net.pts.push(p); } return net.idx.get(k); };
  drawing.wires.forEach((w, i) => { if (w.node == null) return; const n = get(w.node); n.wires.push([i, at(n, w.a), at(n, w.b), 1 / Math.max(0.5, Math.hypot(w.a.x - w.b.x, w.a.y - w.b.y))]); });
  for (const p of drawing.parts) p.pins.forEach((q, k) => { const n = get(q.node); if (p.power) n.hub.push(at(n, q)); else n.pins.push([p, k, at(n, q)]); });
  for (const l of drawing.labels) for (const n of nets.values()) { const k = `${Math.round(l.x * 100)},${Math.round(l.y * 100)}`; if (n.idx.has(k)) n.hub.push(n.idx.get(k)); else { const w = n.wires.find(([i]) => onSegment(l, drawing.wires[i].a, drawing.wires[i].b)); if (w) n.hub.push(w[1]); } }
  const plans = [];
  for (const n of nets.values()) {
    if (!n.wires.length) continue;
    const N = n.pts.length + (n.hub.length ? 1 : 0), A = Array.from({ length: N }, () => new Float64Array(N));
    const link = (a, b, g) => { A[a][a] += g; A[b][b] += g; A[a][b] -= g; A[b][a] -= g; };
    for (const [, a, b, g] of n.wires) link(a, b, g);
    for (const h of new Set(n.hub)) link(h, N - 1, 1);
    for (let i = 0; i < N; i++) A[i][i] += 1e-7; // どこにも基準が無いので、ごく小さく大地へ
    const rhs = Array.from({ length: N }, () => new Float64Array(n.pins.length));
    n.pins.forEach(([, , i], k) => { rhs[i][k] = -1; }); // 部品へ流れ込む分だけ、その点から出ていく
    for (let i = 0; i < N; i++) for (let r = i + 1; r < N; r++) { const f = A[r][i] / A[i][i]; if (!f) continue; for (let c = i; c < N; c++) A[r][c] -= f * A[i][c]; for (let c = 0; c < n.pins.length; c++) rhs[r][c] -= f * rhs[i][c]; }
    for (let i = N - 1; i >= 0; i--) for (let c = 0; c < n.pins.length; c++) { let s = rhs[i][c]; for (let k = i + 1; k < N; k++) s -= A[i][k] * rhs[k][c]; rhs[i][c] = s / A[i][i]; }
    plans.push({ pins: n.pins, wires: n.wires.map(([i, a, b, g]) => [i, n.pins.map((_, k) => (rhs[a][k] - rhs[b][k]) * g)]) });
  }
  return (cur) => {
    const out = new Float64Array(drawing.wires.length);
    for (const pl of plans) { const I = pl.pins.map(([p, k]) => cur(p, k)); for (const [i, row] of pl.wires) { let s = 0; for (let k = 0; k < I.length; k++) s += row[k] * I[k]; out[i] = s; } }
    return out;
  };
}

// ---------------- 動いている回路 ----------------
/**
 * 図面と計算をつなぐ。project は回路図の形式（読み込んだネットリストなら project.sim.useDeck）。
 * extra: ネットに足した電源 [{ name, node または at: { compId, pin }, spec: 'DC 5' }]
 */
export class Bench {
  constructor(project, opt = {}) { this.project = project; this.sheet = opt.sheet || 0; this.values = opt.values || new Map(); this.flat = !!opt.flat; this.live = null; this.error = ''; this.warnings = []; this.build(); }

  get deck() { return !!this.project.sim?.useDeck; }

  /** 図面か値が変わったら呼ぶ。動いている状態（コンデンサの電圧など）は続ける */
  build({ reset = false } = {}) {
    this.error = ''; this.warnings = [];
    let b = null, nl = null;
    if (!this.deck) {
      nl = generateNetlist(this.project);
      this.netlist = nl;
      this.drawing = sheetDrawing(this.project, nl, this.sheet);
      // 部品に付けた電源: いまのネットの名前に直す
      const net = new Map(nl.components.concat(nl.simSources).flatMap((c) => c.pins.map((p) => [`${c.compId}:${p.num}`, p.net])));
      this.project.sim.sources = (this.project.sim.sources || []).filter((s) => { if (s.at) s.pos = net.get(`${s.at.compId}:${s.at.pin}`) || ''; if (s.at && s.pos && !nl.nets.some((n) => n.name === s.pos)) nl.nets.push({ name: s.pos, nodes: [] }); /* 端子 1 つだけのネットは一覧に無い */ return s.pos && nl.nets.some((n) => n.name === s.pos); });
    }
    try { b = circuitOf(this.project, { netlist: nl || undefined }); } catch (e) { this.error = e.message; }
    if (!b) {
      if (!this.drawing) this.drawing = { type: 'art', parts: [], wires: [], labels: [] };
    } else {
      this.warnings = b.warnings; this.rows = new Map((b.rows || []).map((r) => [r.ref, r]));
      const els = b.circuit.elements;
      if (this.deck) {
        for (const s of this.project.sim.benchSources || []) if (!els.some((e) => e.name === s.name)) els.push({ type: 'V', name: s.name, n: [s.node, '0'], dc: 0, ...s.el });
        for (const e of els) if (this.values.has(e.name)) Object.assign(e, structuredClone(this.values.get(e.name)));
        for (const e of els) for (const n of e.n) if (!b.circuit.nodes.includes(n)) b.circuit.nodes.push(n);
        const art = this.project.sim.deckArt;
        this.drawing = art ? artDrawing(art, els) : ladderDrawing(els);
      } else if (this.flat) this.drawing = flatDrawing(this.drawing, els);
      this.circuit = b.circuit; this.elements = els; this.opt = { temp: b.d.temp, ...Object.fromEntries(['reltol', 'abstol', 'vntol', 'tnom'].filter((k) => b.d.options[k] != null).map((k) => [k, b.d.options[k]])) };
    }
    this.flow = wireFlow(this.drawing);
    if (this.error) { this.live = null; return; }
    try {
      if (this.live && !reset) { this.live.opt.sim = this.opt; this.live.load(this.playing()); } else this.live = new Live(this.playing(), { sim: this.opt, tmax: this.live?.tmax || 1e-4 });
    } catch (e) { this.error = e.message; this.live = null; return; }
    this.bind();
  }

  /**
   * 動かす回路。電源のノイズは、いつも直流に乗せる（this.band の周波数まで）。
   * 動かす信号を 1 つに決めてあれば（sim.review.play）、ほかの信号は止める。'noise:電源' なら信号を全部止めてノイズだけ、'swing:電源' なら負荷の電流の揺れも動かす
   */
  playing() {
    const rv = this.project.sim?.review, on = rv?.play, sig = (e) => (e.type === 'V' || e.type === 'I') && e.wave && !/[.#:]/.test(e.name) && rv.roles?.[e.name] !== 'power';
    const [, what, name] = on?.match(/^(noise|swing):(.*)$/) || [], only = name && rv.supply?.[name], all = !only && (!on || !this.elements.some((e) => e.name === on && sig(e)));
    return withSupply(all ? this.circuit : { ...this.circuit, elements: this.elements.map((e) => (sig(e) && e.name !== on ? hush(e) : e)) }, rv?.supply, { band: this.band, swing: what === 'swing' ? name : '' });
  }
  /** 1 刻みの上限（秒）。1 周期を 10 点で描ける速さまでのノイズを乗せる（それより速い成分は、粗く拾って別の波に化けるので省く） */
  setStep(tmax) {
    if (!this.live) return;
    this.live.tmax = tmax; const band = 0.1 / tmax; if (band === this.band) return;
    this.band = band;
    if (Object.values(this.project.sim?.review?.supply || {}).some((x) => x.noise > 0)) { try { this.live.load(this.playing()); this.bind(); } catch (e) { this.error = e.message; this.live = null; } }
  }

  /** 部品の端子 → 素子の端子 */
  bind() {
    const sim = this.live.sim, refs = new Map(this.drawing.parts.filter((p) => p.ref).map((p) => [p.ref.toLowerCase(), p])), own = new Map();
    for (const e of sim.elements) { if (e.internal) continue; const p = Live.ownerOf(e.name, refs); if (p) { if (!own.has(p)) own.set(p, []); own.get(p).push(e); } }
    this.taps = new Map();
    for (const p of this.drawing.parts) {
      const els = own.get(p) || [], idx = p.pins.map((q) => sim.findNode(q.node) ?? -1);
      p.els = els; p.idx = idx;
      // 同じネットの端子が n 本あると、決まるのは合計だけ → 等分する（合計と電力は合う。p.same = その本数）
      p.same = idx.map((n) => (n < 0 ? 1 : idx.filter((m) => m === n).length));
      this.taps.set(p, idx.map((n) => (n < 0 ? [] : els.flatMap((e) => e.ni.map((m, j) => (m === n ? [e, j] : null)).filter(Boolean)))));
    }
    for (const w of this.drawing.wires) w.idx = w.node == null ? -1 : sim.findNode(w.node) ?? -1;
  }

  v(i) { return i > 0 ? this.live.x[i - 1] ?? 0 : 0; }
  /** 部品のピン k に流れ込む電流 */
  pinI(p, k) { let s = 0; for (const [e, j] of this.taps.get(p)?.[k] || []) s += this.cur(e)[j]; return s / (p.same?.[k] || 1); }
  cur(e) { if (this.curAt !== this.live.steps || !this.curMap) { this.curAt = this.live.steps; this.curMap = new Map(); } let c = this.curMap.get(e); if (!c) { c = this.live.into(e); this.curMap.set(e, c); } return c; }
  /** 部品の両端の電圧・電流・消費電力（端子ごとの V×I の合計） */
  read(p) {
    const V = p.idx.map((i) => (i < 0 ? 0 : this.v(i))), I = p.pins.map((_, k) => this.pinI(p, k));
    let P = 0; for (let k = 0; k < V.length; k++) P += V[k] * I[k];
    const s = START[p.kind] === '2' && ['diode', 'led', 'zener', 'schottky'].includes(p.kind) ? 1 : 0, a = p.pins.findIndex((q) => q.num === (s ? '2' : '1')), b = p.pins.findIndex((q, k) => k !== a);
    return { V, I, P, v: p.pins.length === 2 ? V[a] - V[b] : null, i: p.pins.length === 2 ? I[a] : null };
  }
}

/** 焼ける・壊れるの目安（1/4W の抵抗、LED 30mA、小信号の素子 0.35W）。p: 部品, avg: ならした { P, i } */
export function danger(p, avg) {
  const P = Math.abs(avg.P), W = formatValue(P, 'W');
  if (p.kind === 'resistor' && P > 0.25) return `熱い ${W}`;
  if (p.kind === 'led' && avg.i > 0.03) return `LED が焼けます ${formatValue(avg.i, 'A')}`;
  if (['npn', 'pnp', 'nmos', 'pmos'].includes(p.kind) && P > 0.35) return `熱い ${W}`;
  if (p.kind === 'regulator' && P > 1.5) return `放熱が要る ${W}`;
  if (['diode', 'zener', 'schottky'].includes(p.kind) && P > 1) return `熱い ${W}`;
  if (['vdc', 'vac', 'battery'].includes(p.kind) && avg.i != null && Math.abs(avg.i) > 100) return 'ショートしています';
  if (p.kind === 'electrolytic' && avg.v < -1) return '電解の向きが逆';
  return '';
}
