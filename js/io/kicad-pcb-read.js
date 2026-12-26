// KiCad の .kicad_pcb（KiCad 6 以降の形式）を Pocket EDA の基板データに変える
// 単位: KiCad は mm。Pocket EDA の基板座標は nm（toNm）、フットプリント内は mm
// できないこと（report.approx に書く）: 閉じていない・2 つ以上ある基板外形（外接する長方形にする）、ブラインド・ベリードビア（貫通ビアにする）

import { parseSexpr, child, children, val, atOf, layersOf, props, isLegacyPcb } from './sexpr-read.js';
import { toNm, mirrorLayer } from '../pcb/model.js';
import { pointInRing, padBox, padExtent } from '../core/geom2d.js';
import { capsuleRing, rectRing, unionRing } from '../pcb/padring.js';

const r4 = (v) => { const r = Math.round(v * 10000) / 10000; return r === 0 ? 0 : r; }; // −0 を出さない
const norm360 = (a) => ((Math.round(a * 1000) / 1000) % 360 + 360) % 360;

/**
 * KiCad のネット名 → Pocket EDA のネット名
 * 回路図の最上位のラベルは "/名前"、下の階層は "/シート/名前"。"unconnected-(…)" はつながりの無いピン
 */
export function netName(name) {
  const s = String(name ?? '').trim();
  if (!s || /^unconnected-/i.test(s)) return null;
  return s.replace(/^\//, '').replace(/\//g, '.').replace(/\s+/g, '_');
}

// KiCad 8 以降の層名 → KiCad 7 までの層名（Pocket EDA は 7 までの名前）
const LAYER_ALIAS = { 'F.Silkscreen': 'F.SilkS', 'B.Silkscreen': 'B.SilkS', 'F.Courtyard': 'F.CrtYd', 'B.Courtyard': 'B.CrtYd' };
const layerName = (l) => LAYER_ALIAS[l] || l;

/** 円弧（始点・中点・終点）を折れ線に（弦の誤差 tol mm 以下） */
export function arcPoints(s, m, e, tol = 0.01) {
  const ax = s.x, ay = s.y, bx = m.x, by = m.y, cx = e.x, cy = e.y;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-12) return [s, e];
  const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d;
  const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const a0 = Math.atan2(ay - uy, ax - ux), am = Math.atan2(by - uy, bx - ux), a1 = Math.atan2(cy - uy, cx - ux);
  const ccw = (a, b) => ((b - a) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
  let sweep = ccw(a0, a1);
  if (ccw(a0, am) > sweep) sweep -= 2 * Math.PI; // 中点を通る向き
  const step = r > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / r)) : Math.PI / 4;
  const n = Math.max(2, Math.ceil(Math.abs(sweep) / Math.max(step, 1e-3)));
  const out = [];
  for (let i = 0; i <= n; i++) { const a = a0 + (sweep * i) / n; out.push({ x: ux + r * Math.cos(a), y: uy + r * Math.sin(a) }); }
  out[0] = s; out[n] = e;
  return out;
}

const xy = (n) => ({ x: Number(n[1]) || 0, y: Number(n[2]) || 0 });
const pt = (node, name) => { const c = child(node, name); return c ? xy(c) : null; };

/** 図形（gr_* / fp_*）の点の並び（外接矩形を求める用。円は 4 点） */
function shapePoints(g) {
  const k = String(g[0]).replace(/^(gr|fp)_/, '');
  if (k === 'line') return [pt(g, 'start'), pt(g, 'end')].filter(Boolean);
  if (k === 'rect') { const a = pt(g, 'start'), b = pt(g, 'end'); return a && b ? [a, b, { x: a.x, y: b.y }, { x: b.x, y: a.y }] : []; }
  if (k === 'circle') { const c = pt(g, 'center'), e = pt(g, 'end'); if (!c || !e) return []; const r = Math.hypot(e.x - c.x, e.y - c.y); return [{ x: c.x - r, y: c.y - r }, { x: c.x + r, y: c.y + r }]; }
  if (k === 'arc') { const s = pt(g, 'start'), m = pt(g, 'mid'), e = pt(g, 'end'); return s && m && e ? arcPoints(s, m, e, 0.05) : [s, e].filter(Boolean); }
  if (k === 'poly') return children(child(g, 'pts'), 'xy').map(xy);
  return [];
}
/**
 * 長方形・角丸・円・長円で表せないパッドの外周（パッドの向き・KiCad の座標、中心 = 穴の位置）。表せるものは null
 * @returns { ring, dropped, hull } | { lost: true }
 */
function padRing(p, shape, w, h) {
  const rr = shape === 'roundrect' ? Number(val(p, 'roundrect_rratio', 0.25)) * Math.min(w, h) : 0;
  const cr = Number(val(p, 'chamfer_ratio', 0)), cc = child(p, 'chamfer');
  const chamfer = shape === 'roundrect' && cr > 0 && cc ? { ratio: cr, corners: new Set(cc.slice(1).map(String)) } : null;
  const off = child(child(p, 'drill') || [], 'offset'), ox = Number(off?.[1]) || 0, oy = Number(off?.[2]) || 0;
  if (shape !== 'custom' && shape !== 'trapezoid' && !chamfer && !ox && !oy) return null;
  const opt = child(p, 'options') || [];
  const base = shape === 'custom' ? (val(opt, 'anchor', 'rect') === 'circle' ? 'circle' : 'rect') : shape;
  const list = [];
  if (base === 'circle') list.push(capsuleRing({ x: 0, y: 0 }, { x: 0, y: 0 }, w / 2));
  else if (base === 'oval') { const r = Math.min(w, h) / 2; list.push(capsuleRing({ x: r - w / 2, y: r - h / 2 }, { x: w / 2 - r, y: h / 2 - r }, r)); }
  else if (base === 'trapezoid') {
    const d = child(p, 'rect_delta'), dx = (Number(d?.[1]) || 0) / 2, dy = (Number(d?.[2]) || 0) / 2, hx = w / 2, hy = h / 2;
    list.push([[-hx - dy, hy + dx], [hx + dy, hy - dx], [hx - dy, -hy + dx], [-hx + dy, -hy - dx]]);
  } else list.push(rectRing(w, h, rr, chamfer));
  if (shape === 'custom') for (const g of (child(p, 'primitives') || []).filter(Array.isArray)) {
    const kind = String(g[0]).replace(/^gr_/, '');
    if (!['line', 'rect', 'circle', 'arc', 'poly', 'curve'].includes(kind)) continue;
    const lw = Number(val(g, 'width', NaN)), sw = Number.isFinite(lw) ? lw : Number(val(child(g, 'stroke') || [], 'width', 0)) || 0;
    const f = child(g, 'fill'), fill = f ? ['yes', 'solid'].includes(String(f[1])) : kind === 'poly' || !sw;
    let pts, closed = true;
    if (kind === 'circle') { const c = pt(g, 'center'), e = pt(g, 'end'); if (!c || !e) continue; pts = capsuleRing(c, c, Math.hypot(e.x - c.x, e.y - c.y)).map(([x, y]) => ({ x, y })); }
    else if (kind === 'rect') { const a = pt(g, 'start'), b = pt(g, 'end'); if (!a || !b) continue; pts = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }]; }
    else if (kind === 'poly') pts = (child(g, 'pts') || []).filter(Array.isArray).flatMap((c) => (c[0] === 'arc' ? arcPoints(pt(c, 'start'), pt(c, 'mid'), pt(c, 'end'), 0.002) : [xy(c)]));
    else {
      closed = false;
      if (kind === 'curve') { const c = children(child(g, 'pts') || [], 'xy').map(xy); if (c.length !== 4) continue; pts = Array.from({ length: 33 }, (_, i) => { const t = i / 32, u = 1 - t, k = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t]; return { x: k.reduce((s, v, j) => s + v * c[j].x, 0), y: k.reduce((s, v, j) => s + v * c[j].y, 0) }; }); }
      else { const a = pt(g, 'start'), b = pt(g, 'end'), m = pt(g, 'mid'); if (!a || !b) continue; pts = kind === 'arc' && m ? arcPoints(a, m, b, 0.002) : [a, b]; }
    }
    if (closed && fill && pts.length > 2) list.push(pts.map((v) => [v.x, v.y]));
    if (sw > 0) for (let i = 0; i < pts.length - (closed ? 0 : 1); i++) list.push(capsuleRing(pts[i], pts[(i + 1) % pts.length], sw / 2));
  }
  const u = unionRing(list.map((r) => r.map(([x, y]) => [x + ox, y + oy])));
  return u ? { ...u, hull: val(opt, 'clearance', '') === 'convexhull' } : { lost: true };
}

const EDGE_ARC_TOL = 0.005; // 外形の円弧を折れ線にするときの誤差（mm。KiCad の既定と同じ）
/** 外形線の図形（gr_* / fp_*）→ 点の並び { pts, closed } */
function edgePath(g) {
  const k = String(g[0]).replace(/^(gr|fp)_/, '');
  const s = pt(g, 'start'), e = pt(g, 'end');
  if (k === 'line') return s && e ? { pts: [s, e] } : null;
  if (k === 'rect') return s && e ? { pts: [s, { x: e.x, y: s.y }, e, { x: s.x, y: e.y }], closed: true } : null;
  if (k === 'circle') {
    const c = pt(g, 'center');
    if (!c || !e) return null;
    const r = Math.hypot(e.x - c.x, e.y - c.y);
    const n = 4 * Math.max(2, Math.ceil(Math.PI / (4 * Math.acos(Math.max(0, 1 - EDGE_ARC_TOL / Math.max(r, EDGE_ARC_TOL))))));
    return { pts: Array.from({ length: n }, (_, i) => ({ x: c.x + r * Math.cos((2 * Math.PI * i) / n), y: c.y + r * Math.sin((2 * Math.PI * i) / n) })), closed: true };
  }
  if (k === 'arc') { const m = pt(g, 'mid'); return s && e ? { pts: m ? arcPoints(s, m, e, EDGE_ARC_TOL) : [s, e] } : null; }
  const p = children(child(g, 'pts') || [], 'xy').map(xy);
  if (k === 'curve' && p.length === 4) { // 3 次ベジエ
    const B = (t, a) => (1 - t) ** 3 * p[0][a] + 3 * (1 - t) ** 2 * t * p[1][a] + 3 * (1 - t) * t * t * p[2][a] + t ** 3 * p[3][a];
    return { pts: Array.from({ length: 65 }, (_, i) => ({ x: B(i / 64, 'x'), y: B(i / 64, 'y') })) };
  }
  return k === 'poly' && p.length > 2 ? { pts: p, closed: true } : null;
}

const same = (a, b, tol) => Math.hypot(a.x - b.x, a.y - b.y) <= tol;
const areaOf = (r) => Math.abs(r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p.x * q.y - q.x * p.y; }, 0) / 2);
/** 外形線をつないで閉じた輪にする → { rings: [外周, 切り抜き…], problem: 直せないわけ | null }。端どうしは 0.01mm までずれてよい */
export function outlineRings(paths, tol = 0.01) {
  const rings = paths.filter((p) => p.closed).map((p) => p.pts.slice());
  const rest = paths.filter((p) => !p.closed && !(p.pts.length === 2 && same(p.pts[0], p.pts[1], 1e-6))).map((p) => p.pts);
  while (rest.length) {
    const r = rest.pop().slice();
    while (r.length < 3 || !same(r[0], r.at(-1), tol)) {
      const end = r.at(-1);
      let best = -1, bd = tol, rev = false;
      rest.forEach((q, i) => { for (const [p, v] of [[q[0], false], [q.at(-1), true]]) { const d = Math.hypot(p.x - end.x, p.y - end.y); if (d <= bd) { bd = d; best = i; rev = v; } } });
      if (best < 0) return { rings: [], problem: `外形線が閉じていません（(${r4(end.x)}, ${r4(end.y)}) で切れています）` };
      const [q] = rest.splice(best, 1);
      r.push(...(rev ? q.slice().reverse() : q).slice(1));
    }
    r.pop();
    rings.push(r);
  }
  const out = rings.map((r) => r.filter((p, i) => !same(p, r[(i + 1) % r.length], 1e-6))).filter((r) => r.length > 2 && areaOf(r) > 1e-4).sort((a, b) => areaOf(b) - areaOf(a));
  if (!out.length) return { rings: [], problem: '外形線が輪になっていません' };
  if (out.slice(1).some((r) => !r.every((p) => pointInRing(p, out[0])))) return { rings: [], problem: '外形が 2 つ以上あります（面付けなど）' };
  if (out.slice(1).some((r, i) => out.slice(1).some((q, j) => i !== j && pointInRing(r[0], q)))) return { rings: [], problem: '切り抜きの中に別の外形があります' };
  return { rings: out, problem: null };
}
/** 縦横の辺だけの四角形か（同じ直線上の途中の点は除いて数える） */
function isRect(ring) {
  const c = ring.filter((p, i) => { const a = ring[(i - 1 + ring.length) % ring.length], b = ring[(i + 1) % ring.length]; return Math.abs((p.x - a.x) * (b.y - p.y) - (p.y - a.y) * (b.x - p.x)) > 1e-7; });
  return c.length === 4 && c.every((p, i) => { const q = c[(i + 1) % 4]; return Math.abs(p.x - q.x) < 1e-4 || Math.abs(p.y - q.y) < 1e-4; });
}
const bboxOf = (pts) => (pts.length ? { x0: Math.min(...pts.map((p) => p.x)), y0: Math.min(...pts.map((p) => p.y)), x1: Math.max(...pts.map((p) => p.x)), y1: Math.max(...pts.map((p) => p.y)) } : null);

/** 図形の層（fp_text などは (layer "F.SilkS")） */
const layerOf = (g) => layerName(String(val(g, 'layer', '')));

/**
 * .kicad_pcb を読む
 * @returns {{ pcb, nets: string[], layers, report: { warnings: string[], approx: string[], skipped: string[] }, kicadVersion }}
 */
export function readKicadPcb(text) {
  const root = parseSexpr(text);
  if (root[0] !== 'kicad_pcb') throw new Error('.kicad_pcb ではありません');
  if (isLegacyPcb(root)) throw new Error('KiCad 5 以前の形式です。KiCad 6 以降で開いて保存し直してから読み込んでください');
  const version = Number(val(root, 'version', 0));
  const report = { warnings: [], approx: [], skipped: [] };
  const approx = new Map(); // 種類 → 件数
  const note = (k) => approx.set(k, (approx.get(k) || 0) + 1);

  // ネット番号 → 名前（KiCad 8 まで）。9 以降はネット名を直接書く
  const netById = new Map(children(root, 'net').map((n) => [Number(n[1]), String(n[2] ?? '')]));
  // KiCad の名前 → Pocket EDA の名前（1 対 1）。"/GND"（ローカル）と "GND"（電源）のように直すと同じになるものは _2 を付けて分ける
  // 電源・グローバル（先頭が / でない名前）を先に決めて、元の名前を残す
  const netMap = new Map(), netUsed = new Map();
  const uniqNet = (raw) => {
    if (netMap.has(raw)) return netMap.get(raw);
    const b = netName(raw);
    let n = b;
    for (let k = 2; n && netUsed.has(n); k++) n = `${b}_${k}`;
    if (n && n !== b) report.warnings.push(`ネット名 ${raw} は ${b} と同じ名前になるので ${n} にしました（別のネットです）`);
    netMap.set(raw, n); if (n) netUsed.set(n, raw);
    return n;
  };
  [...netById.values()].sort((a, b) => Number(a.startsWith('/')) - Number(b.startsWith('/'))).forEach(uniqNet);
  const netOf = (node) => {
    const n = child(node, 'net');
    if (!n) return null;
    const raw = typeof n[1] === 'number' && n.length >= 2 ? (n.length >= 3 ? String(n[2]) : netById.get(n[1])) : String(n[1]);
    return raw == null ? null : uniqNet(raw);
  };

  // 銅の層
  const layerDefs = (child(root, 'layers') || []).slice(1).filter(Array.isArray);
  const cuLayers = layerDefs.filter((l) => /\.Cu$/.test(String(l[1])) && (l[2] === 'signal' || l[2] === 'power' || l[2] === 'mixed' || l[2] === 'jumper')).map((l) => String(l[1]));
  const layerCount = Math.max(2, cuLayers.length || 2);
  if (![2, 4, 6].includes(layerCount)) report.warnings.push(`銅の層が ${layerCount} 層です。Pocket EDA は 2・4・6 層だけなので ${layerCount > 6 ? 6 : layerCount + 1} 層として扱います`);
  const layers = layerCount > 6 ? 6 : layerCount % 2 ? layerCount + 1 : layerCount;
  // KiCad の内層の名前（In1.Cu…）は Pocket EDA と同じ。足りない内層は捨てる
  const cuOk = new Set(['F.Cu', 'B.Cu', ...Array.from({ length: layers - 2 }, (_, i) => `In${i + 1}.Cu`)]);

  // ---------- 基板外形 ----------
  const EDGE = /^(gr|fp)_(line|rect|circle|arc|poly|curve)$/;
  const edgePaths = root.filter((c) => Array.isArray(c) && EDGE.test(c[0]) && layerOf(c) === 'Edge.Cuts').map(edgePath).filter(Boolean);

  // ---------- ベタ・禁止領域の範囲 ----------
  const zoneShape = (z) => {
    const zl = (child(z, 'layers') ? layersOf(z) : [String(val(z, 'layer', ''))]).map(layerName);
    const ls = zl.flatMap((l) => (l === 'F&B.Cu' ? ['F.Cu', 'B.Cu'] : l === '*.Cu' ? [...cuOk] : [l])).filter((l) => cuOk.has(l));
    const poly = child(z, 'polygon');
    const pts = poly ? (child(poly, 'pts') || []).filter(Array.isArray).flatMap((q) => (q[0] === 'xy' ? [xy(q)] : q[0] === 'arc' ? arcPoints(pt(q, 'start'), pt(q, 'mid'), pt(q, 'end'), 0.02) : [])) : [];
    return { zl, ls, pts };
  };
  const keepouts = [];
  const keepoutOf = (z) => {
    const k = child(z, 'keepout');
    if (!k) return null;
    const { ls, pts } = zoneShape(z);
    if (pts.length < 3 || !ls.length) return null;
    const no = (key) => val(k, key, 'allowed') === 'not_allowed';
    return { name: String(val(z, 'name', '') || ''), layers: ls, polygon: pts, tracks: no('tracks'), vias: no('vias'), pads: no('pads'), pour: no('copperpour'), parts: no('footprints') };
  };

  // ---------- 部品 ----------
  const footprints = [], holes = [];
  const fpNodes = children(root, 'footprint');
  let seq = 0;
  for (const f of fpNodes) {
    const libId = String(f[1] ?? '');
    const name = libId.includes(':') ? libId.slice(libId.indexOf(':') + 1) : libId || 'Footprint';
    const at = atOf(f);
    const bottom = layerName(String(val(f, 'layer', 'F.Cu'))) === 'B.Cu';
    const pr = props(f);
    const fpText = (kind) => { const t = children(f, 'fp_text').find((x) => x[1] === kind); return t ? String(t[2] ?? '') : undefined; };
    const ref = pr.Reference ?? fpText('reference') ?? '';
    const value = pr.Value ?? fpText('value') ?? '';
    const attr = child(f, 'attr') || [];
    // 実装しない: dnp、または BOM と部品位置（CPL）の両方から外したもの（JLCPCB の実装では同じ意味。Pocket EDA の書き出しもこの形）
    // BOM から外すだけ（テストパッド・フィデューシャルなど）は別に報告する
    const dnp = attr.includes('dnp') || val(f, 'dnp') === 'yes' || (attr.includes('exclude_from_bom') && attr.includes('exclude_from_pos_files'));
    const excludeBom = attr.includes('exclude_from_bom') && !dnp;
    // KiCad の部品内座標 → Pocket EDA の部品内座標（裏面は y を反転。kicad.js の localK の逆）
    const L = (p) => ({ x: r4(p.x), y: r4(bottom ? -p.y : p.y) });
    const side = bottom ? 'B' : 'F';
    const pads = [], npth = [], padNets = {};
    let noNum = 0;
    for (const p of children(f, 'pad')) {
      const num = p[1] == null ? '' : String(p[1]);
      const type = String(p[2]);
      let shape = String(p[3]);
      const pa = atOf(p);
      const size = child(p, 'size') || ['size', 0, 0];
      let w = Number(size[1]) || 0, h = Number(size[2] ?? size[1]) || 0;
      const lp = L(pa);
      const drill = child(p, 'drill');
      if (type === 'np_thru_hole') {
        const d = drill ? Number(drill[1] === 'oval' ? Math.min(Number(drill[2]), Number(drill[3] ?? drill[2])) : drill[1]) : Math.min(w, h);
        npth.push({ x: lp.x, y: lp.y, d: r4(d) });
        if (drill && drill[1] === 'oval') note('楕円の非メッキ穴（丸穴にした）');
        continue;
      }
      const lay = layersOf(p).map(layerName);
      const copper = lay.some((l) => /\.Cu$/.test(l) || l === '*.Cu' || l === 'F&B.Cu');
      if (!copper) continue; // メタルマスクだけの分割など
      if (!(w > 0 && h > 0)) { note('大きさ 0 のパッド（読まない）'); continue; }
      // 番号の無い銅のパッド（取付けのタブなど。ネットにつながらない）は "MP" として読む（穴・銅の形を失わない）
      const pnum = num || 'MP';
      if (!num) noNum++;
      let opp = false;
      if (type === 'smd' || type === 'connect') {
        opp = lay.includes(`${bottom ? 'F' : 'B'}.Cu`) && !lay.includes(`${side}.Cu`); // 部品と反対の面
      }
      // パッドの向き: KiCad はパッドの角度に部品の角度を含めて書く
      const rel = norm360((pa.a || 0) - (at.a || 0));
      const q = rel % 180, turned = Math.abs(q - 90) < 1e-3, slant = q > 1e-3 && !turned && 180 - q > 1e-3;
      // 長方形・角丸・円・長円で表せない形（特殊形状・台形・角落とし・穴からずれた銅）は、外周の輪にする
      let odd = padRing(p, shape, w, h);
      if (odd?.lost) note('形にできない特殊形状のパッド（基本の形にした）');
      if (odd?.dropped) note('離れた銅のある特殊形状のパッド（中心の銅だけ）');
      if (!odd?.ring) odd = null;
      if (!odd && turned) [w, h] = [h, w];
      const sh = odd ? 'poly' : shape === 'roundrect' ? 'roundrect' : shape === 'oval' ? (Math.abs(w - h) < 1e-6 ? 'circle' : 'oval') : shape === 'circle' ? 'circle' : 'rect';
      const pad = { num: pnum, x: lp.x, y: lp.y, w: r4(w), h: r4(h), shape: sh, type: type === 'thru_hole' ? 'tht' : 'smd' };
      // 向き: KiCad は反時計回り。表は逆にし、裏は部品内の y を反転しているのでそのまま
      if ((odd && rel) || (slant && sh !== 'circle')) pad.rot = r4(norm360(bottom ? rel : -rel));
      if (odd) {
        pad.ring = bottom ? odd.ring.map((v) => ({ x: v.x, y: v.y === 0 ? 0 : -v.y })) : odd.ring;
        const e = padExtent(pad);
        pad.w = r4(e.x1 - e.x0); pad.h = r4(e.y1 - e.y0);
        if (odd.hull) pad.hull = true;
      }
      if (opp) pad.opp = true;
      if (pad.type === 'tht') {
        if (drill && drill[1] === 'oval') {
          let sw = Number(drill[2]), sh2 = Number(drill[3] ?? drill[2]);
          if (!pad.rot && turned) [sw, sh2] = [sh2, sw];
          if (Math.abs(sw - sh2) > 1e-6) { pad.slot = { w: r4(sw), h: r4(sh2) }; pad.drill = r4(Math.min(sw, sh2)); } else pad.drill = r4(sw);
        } else pad.drill = r4(Number(drill?.[1]) || Math.min(w, h) / 2);
        // Pocket EDA は「穴 < パッド」が決まり。穴と同じ大きさのパッド（銅の輪が無いもの）は 0.1mm 大きくする
        const need = (pad.slot ? Math.max(pad.slot.w - pad.w, pad.slot.h - pad.h) : pad.drill - Math.min(pad.w, pad.h));
        if (need > -0.05) { if (pad.ring) { delete pad.ring; delete pad.hull; pad.shape = 'rect'; note('穴より小さい特殊形状のパッド（長方形にした）'); } pad.w = r4(pad.w + need + 0.1); pad.h = r4(pad.h + need + 0.1); note('穴と同じ大きさのパッド（銅の輪を 0.05mm 付けた）'); }
      }
      const rr = Number(val(p, 'roundrect_rratio', NaN));
      if (sh === 'roundrect' && Number.isFinite(rr) && Math.abs(rr - 0.25) > 1e-6) pad.rr = r4(rr);
      pads.push(pad);
      const nn = netOf(p);
      if (nn && num) padNets[num] = nn;
    }
    if (noNum) note('番号の無い銅のパッド（番号 MP・ネットなしにした）');
    // 部品の中の禁止領域（アンテナのまわりなど）。KiCad は基板の座標で書くので部品内の座標に直す
    const keep = children(f, 'zone').map(keepoutOf).filter(Boolean).map((k) => {
      const a = (-(at.a || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
      return { ...k, layers: bottom ? k.layers.map((l) => mirrorLayer(l, layers)) : k.layers, polygon: k.polygon.map((p) => { const dx = p.x - at.x, dy = p.y - at.y; return L({ x: dx * c + dy * s, y: -dx * s + dy * c }); }) };
    });
    // 外形線を含む部品（基板外形の一部）
    for (const g of f.filter((c) => Array.isArray(c) && EDGE.test(c[0]) && layerOf(c) === 'Edge.Cuts')) {
      const e = edgePath(g);
      if (!e) continue;
      // 部品内 → 基板（KiCad: 部品の角度は反時計回り）
      const a = (-(at.a || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
      edgePaths.push({ ...e, pts: e.pts.map((q) => ({ x: at.x + q.x * c - q.y * s, y: at.y + q.x * s + q.y * c })) });
    }
    if (!pads.length) {
      for (const z of children(f, 'zone')) { const k = keepoutOf(z); if (k) keepouts.push({ id: `k_k${++seq}`, ...k }); } // 部品として読まないので、基板の禁止領域に
      // 銅のパッドの無い部品: 取付穴（非メッキ）は基板の穴に。それ以外（ロゴなど）は読まない
      if (npth.length) {
        for (const h of npth) {
          // KiCad の部品内座標から基板へ（反転済み座標のまま回す）
          const lx = h.x, ly = bottom ? -h.y : h.y;
          const a = (-(at.a || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
          holes.push({ id: `h_k${++seq}`, x: at.x + lx * c - ly * s, y: at.y + lx * s + ly * c, drill: h.d });
        }
      } else if (ref && !/^REF\*\*$/.test(ref)) report.skipped.push(`${ref}（${name}）: 銅のパッドが無い部品`);
      continue;
    }
    // 外形枠・本体
    const gfx = f.filter((c) => Array.isArray(c) && /^fp_(line|rect|circle|arc|poly)$/.test(c[0]));
    const box = (layer) => bboxOf(gfx.filter((g) => layerOf(g) === layer).flatMap(shapePoints).map(L));
    const padsBox = bboxOf(pads.map(padBox).flatMap((b) => [{ x: b.x0, y: b.y0 }, { x: b.x1, y: b.y1 }]));
    let cy = box(`${side}.CrtYd`);
    if (!cy) { cy = { x0: padsBox.x0 - 0.25, y0: padsBox.y0 - 0.25, x1: padsBox.x1 + 0.25, y1: padsBox.y1 + 0.25 }; }
    const fab = box(`${side}.Fab`) || padsBox;
    const def = {
      id: name, name, package: '', kicad: name,
      pads,
      body: { w: r4(fab.x1 - fab.x0), h: r4(fab.y1 - fab.y0), cx: r4((fab.x0 + fab.x1) / 2), cy: r4((fab.y0 + fab.y1) / 2) },
      courtyard: { x0: r4(Math.min(cy.x0, cy.x1)), y0: r4(Math.min(cy.y0, cy.y1)), x1: r4(Math.max(cy.x0, cy.x1)), y1: r4(Math.max(cy.y0, cy.y1)) },
      ...(npth.length ? { npth } : {}), ...(keep.length ? { keepouts: keep } : {}),
      generated: false, verified: false, source: 'kicad',
    };
    // 角度: 表は rot = −A、裏は rot = 180 − A（kicad.js の書き出しの逆）
    const rot = norm360(bottom ? 180 - (at.a || 0) : -(at.a || 0));
    footprints.push({
      id: `f_k${++seq}`, compId: null, ref, value, lcsc: pr.LCSC || pr['LCSC Part'] || pr['LCSC Part #'] || pr['JLCPCB Part #'] || '', dnp, excludeBom,
      fpDef: def, x: at.x, y: at.y, rot, side: bottom ? 'bottom' : 'top', locked: !!(f.includes('locked') || child(f, 'locked')),
      padNets, libId,
    });
  }

  // ---------- 配線・ビア ----------
  const tracks = [], vias = [];
  const width = new Map();
  for (const t of root.filter((c) => Array.isArray(c) && (c[0] === 'segment' || c[0] === 'arc'))) {
    const layer = String(val(t, 'layer', ''));
    if (!cuOk.has(layer)) { if (/\.Cu$/.test(layer)) report.warnings.push(`配線: 層 ${layer} は読み込みませんでした`); continue; }
    const w = Number(val(t, 'width', 0.25));
    const net = netOf(t);
    const pts = t[0] === 'arc' ? arcPoints(pt(t, 'start'), pt(t, 'mid'), pt(t, 'end'), 0.005) : [pt(t, 'start'), pt(t, 'end')];
    if (t[0] === 'arc') note('円弧の配線（短い直線に分けた）');
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-6) continue;
      tracks.push({ id: `t_k${++seq}`, layer, width: w, a, b, net });
    }
    width.set(w, (width.get(w) || 0) + 1);
  }
  const viaSize = new Map();
  for (const v of children(root, 'via')) {
    const at = atOf(v);
    const d = Number(val(v, 'size', 0.6)), dr = Number(val(v, 'drill', 0.3));
    if (v.includes('blind') || v.includes('micro')) note('ブラインド・マイクロビア（貫通ビアにした）');
    vias.push({ id: `v_k${++seq}`, x: at.x, y: at.y, diameter: d, drill: dr, net: netOf(v) });
    const k = `${d}/${dr}`; viaSize.set(k, (viaSize.get(k) || 0) + 1);
  }

  // ---------- ベタ ----------
  const zones = [];
  for (const z of children(root, 'zone')) {
    if (child(z, 'keepout')) { const k = keepoutOf(z); if (k) keepouts.push({ id: `k_k${++seq}`, ...k }); continue; }
    const zn = val(z, 'net_name', '');
    const net = (zn ? uniqNet(String(zn)) : null) || netOf(z);
    const { zl, ls, pts } = zoneShape(z);
    if (pts.length < 3 || !ls.length) continue;
    const cp = child(z, 'connect_pads');
    const clearance = Number(val(cp || [], 'clearance', 0.3)) || 0.3;
    const minWidth = Number(val(z, 'min_thickness', 0.25)) || 0.25;
    // パッドのつなぎ方（connect_pads yes = 直結）・サーマルの隙間と幅・優先度
    const mode = cp && typeof cp[1] === 'string' ? cp[1] : '';
    const fillS = child(z, 'fill') || [];
    const thermalGap = Number(val(fillS, 'thermal_gap', 0)) || 0, spokeWidth = Number(val(fillS, 'thermal_bridge_width', 0)) || 0;
    const priority = Number(val(z, 'priority', 0)) || 0;
    // KiCad が塗った結果（filled_polygon、層ごと。KiCad は穴を切れ目でつないだ 1 本の輪で書く）
    const filled = new Map();
    for (const fp of children(z, 'filled_polygon')) {
      const fl = layerName(String(val(fp, 'layer', zl[0] || '')));
      const ring = (child(fp, 'pts') || []).filter(Array.isArray).flatMap((q) => (q[0] === 'xy' ? [xy(q)] : q[0] === 'arc' ? arcPoints(pt(q, 'start'), pt(q, 'mid'), pt(q, 'end'), 0.02) : []));
      if (ring.length >= 3) (filled.get(fl) || filled.set(fl, []).get(fl)).push(ring);
    }
    for (const layer of ls) {
      const zz = { id: `z_k${++seq}`, layer, net, polygon: pts.map((p) => ({ ...p })), clearance, minWidth, filled: false };
      if (mode === 'yes') zz.padConnection = 'solid';
      else if (mode === 'no') zz.padConnection = 'none';
      if (thermalGap) zz.thermalGap = thermalGap;
      if (spokeWidth) zz.spokeWidth = spokeWidth;
      if (priority) zz.priority = priority;
      if (filled.has(layer)) zz.kicadFill = filled.get(layer);
      zones.push(zz);
    }
  }

  // ---------- 文字（シルク） ----------
  const texts = [];
  for (const t of children(root, 'gr_text')) {
    const layer = layerOf(t);
    if (layer !== 'F.SilkS' && layer !== 'B.SilkS') continue;
    const at = atOf(t);
    const size = child(child(child(t, 'effects') || [], 'font') || [], 'size');
    texts.push({ id: `x_k${++seq}`, layer, text: String(t[1] ?? ''), x: at.x, y: at.y, size: Number(size?.[1]) || 1, rot: norm360(-(at.a || 0)) });
  }

  // ---------- 外形と原点 ----------
  const edge = edgePaths.length ? outlineRings(edgePaths) : null;
  let bb = bboxOf(edge?.rings[0] || edgePaths.flatMap((e) => e.pts));
  if (!bb) {
    const all = [...footprints.map((f) => ({ x: f.x, y: f.y })), ...tracks.flatMap((t) => [t.a, t.b]), ...vias];
    const b0 = bboxOf(all);
    bb = b0 ? { x0: b0.x0 - 5, y0: b0.y0 - 5, x1: b0.x1 + 5, y1: b0.y1 + 5 } : { x0: 0, y0: 0, x1: 50, y1: 40 };
    report.warnings.push('基板外形（Edge.Cuts）がありません。部品と配線を囲む長方形にしました');
  } else if (edge.problem) {
    report.approx.push(`基板外形: ${edge.problem}。外接する長方形にしました`);
  }
  const polyEdge = edge?.rings.length && !(edge.rings.length === 1 && isRect(edge.rings[0])) ? edge.rings : null;
  const ox = bb.x0, oy = bb.y0;
  const N = (v) => toNm(v);
  const P = (p) => ({ x: N(p.x - ox), y: N(p.y - oy) });
  const pcb = {
    version: 3,
    outline: { type: polyEdge ? 'poly' : 'rect', x: 0, y: 0, w: N(bb.x1 - bb.x0), h: N(bb.y1 - bb.y0), ...(polyEdge ? { points: polyEdge[0].map(P), cutouts: polyEdge.slice(1).map((r) => r.map(P)) } : {}) },
    footprints: footprints.map((f) => ({ ...f, x: N(f.x - ox), y: N(f.y - oy) })),
    tracks: tracks.map((t) => ({ ...t, width: N(t.width), a: P(t.a), b: P(t.b) })),
    vias: vias.map((v) => ({ ...v, x: N(v.x - ox), y: N(v.y - oy), diameter: N(v.diameter), drill: N(v.drill) })),
    zones: zones.map((z) => ({ ...z, polygon: z.polygon.map(P), clearance: N(z.clearance), minWidth: N(z.minWidth), ...(z.thermalGap ? { thermalGap: N(z.thermalGap) } : {}), ...(z.spokeWidth ? { spokeWidth: N(z.spokeWidth) } : {}), ...(z.kicadFill ? { kicadFill: z.kicadFill.map((r) => r.map(P)) } : {}) })),
    keepouts: keepouts.map((k) => ({ ...k, polygon: k.polygon.map(P) })),
    texts: texts.map((t) => ({ ...t, x: N(t.x - ox), y: N(t.y - oy), size: N(t.size) })),
    holes: holes.map((h) => ({ ...h, x: N(h.x - ox), y: N(h.y - oy), drill: N(h.drill) })),
    settings: {
      trackWidth: N(mostCommon(width) ?? 0.25),
      viaDiameter: N(Number(String(mostCommon(viaSize) ?? '0.6/0.3').split('/')[0])),
      viaDrill: N(Number(String(mostCommon(viaSize) ?? '0.6/0.3').split('/')[1])),
      grid: N(0.25), layers, angleMode: '45',
    },
    netlistHash: null,
  };
  for (const [k, n] of approx) report.approx.push(`${k}: ${n} か所`);
  const nets = [...new Set([...netMap.values()].filter(Boolean))];
  return { pcb, nets, layers, report, kicadVersion: version, origin: { x: ox, y: oy } };
}

const mostCommon = (m) => { let best = null, bn = -1; for (const [k, n] of m) if (n > bn) { best = k; bn = n; } return best; };
