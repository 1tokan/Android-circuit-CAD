// PCB のデータと操作（純粋関数。DOM に依存しない）
// 保存座標は nm 整数（丸め誤差を製造データに持ち込まない）。計算・表示は mm の実数で行う。
// 層: 'F.Cu' 表銅 / 'In1.Cu'〜'In4.Cu' 内層（4・6層のとき）/ 'B.Cu' 裏銅 / 'F.SilkS' 'B.SilkS' シルク / 'Edge.Cuts' 外形
// 層数は pcb.settings.layers（2・4・6）。ビアとスルーホールは全層を貫通する（ブラインド・ベリードビアは扱わない）

import { newId } from '../core/project.js';
import { pointSegDist as distToSeg, segSegDist, pointInRing as pointInPolygon, padPoint, padExtent } from '../core/geom2d.js';

export const NM = 1e6;
export const toNm = (mm) => Math.round(Number(mm) * NM);
export const toMm = (nm) => nm / NM;
/** 銅箔層の一覧（表から裏の順） */
export function copperLayers(pcbOrCount) {
  const n = typeof pcbOrCount === 'number' ? pcbOrCount : pcbOrCount?.settings?.layers || 2;
  return ['F.Cu', ...Array.from({ length: Math.max(0, n - 2) }, (_, i) => `In${i + 1}.Cu`), 'B.Cu'];
}
/** 層の表示名 */
export function layerName(layer) {
  return layer === 'F.Cu' ? '表' : layer === 'B.Cu' ? '裏' : /^In(\d)\.Cu$/.test(layer) ? `内層${layer[2]}` : layer;
}
/** 表裏を入れ替えたときの層（内層も上下を反転） */
export function mirrorLayer(layer, pcb) {
  const cu = copperLayers(pcb);
  const i = cu.indexOf(layer);
  return i < 0 ? layer : cu[cu.length - 1 - i];
}

/** 既定値で補った PCB データ（旧形式・空データにも対応） */
export function ensurePcb(project) {
  const p = project.pcb || {};
  if (p.version === 3 && p.settings && p.outline && !Array.isArray(p.outline)) return p; // 既に新形式（同じオブジェクトを返す）
  const out = {
    version: 3, // 3: 部品の位置決めの穴はフットプリントが持つ（0.12.8）
    outline: p.outline && !Array.isArray(p.outline) ? p.outline : { type: 'rect', x: 0, y: 0, w: toNm(50), h: toNm(40) },
    footprints: Array.isArray(p.footprints) ? p.footprints : [],
    tracks: Array.isArray(p.tracks) ? p.tracks : [],
    vias: Array.isArray(p.vias) ? p.vias : [],
    zones: Array.isArray(p.zones) ? p.zones : [],
    texts: Array.isArray(p.texts) ? p.texts : [],
    holes: Array.isArray(p.holes) ? p.holes : [],
    ...(Array.isArray(p.keepouts) ? { keepouts: p.keepouts } : {}),
    settings: {
      trackWidth: toNm(0.25),
      viaDiameter: toNm(0.6),
      viaDrill: toNm(0.3),
      grid: toNm(0.25),
      layers: 2,
      angleMode: '45',
      ...(p.settings || {}),
    },
    netlistHash: p.netlistHash || null,
  };
  project.pcb = out;
  // 0.12.8 より前: 部品の位置決めの穴を基板の取付穴として別に置いていた → 部品の穴と重なるものは消す（部品と一緒に動く穴になる）
  dropFootprintHoleCopies(out);
  return out;
}

// ---------------- 座標変換 ----------------
/** フットプリント内の座標(mm) → 基板座標(mm)。裏面は左右反転してから回転 */
export function fpToBoard(inst, lx, ly) {
  const x = inst.side === 'bottom' ? -lx : lx;
  const a = ((inst.rot || 0) * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  return { x: toMm(inst.x) + x * c - ly * s, y: toMm(inst.y) + x * s + ly * c };
}
/** 基板座標(mm) → フットプリント内の座標(mm) */
export function boardToFp(inst, bx, by) {
  const dx = bx - toMm(inst.x), dy = by - toMm(inst.y);
  const a = (-(inst.rot || 0) * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  const x = dx * c - dy * s, y = dx * s + dy * c;
  return { x: inst.side === 'bottom' ? -x : x, y };
}

/**
 * パッドの穴（フットプリント内の座標）。丸穴は a=b、長穴は両端の中心。d は穴の幅
 * 長穴は pad.slot = { w, h }（パッドの向きでの長穴の外形）。drill は短い方
 */
export function padHoleLocal(pad) {
  if (!pad.slot) return { a: { x: pad.x, y: pad.y }, b: { x: pad.x, y: pad.y }, d: pad.drill };
  const { w, h } = pad.slot, d = Math.min(w, h), half = (Math.max(w, h) - d) / 2;
  return w >= h ? { a: padPoint(pad, -half, 0), b: padPoint(pad, half, 0), d } : { a: padPoint(pad, 0, -half), b: padPoint(pad, 0, half), d };
}
/** パッドの穴（基板座標 mm） */
export function padHole(inst, pad) {
  const l = padHoleLocal(pad);
  return { a: fpToBoard(inst, l.a.x, l.a.y), b: fpToBoard(inst, l.b.x, l.b.y), d: l.d, slot: !!pad.slot };
}
/** 穴の SVG（丸穴は円、長穴は丸端の線） */
export function holeSvg(h, cls) {
  if (h.a.x === h.b.x && h.a.y === h.b.y) return `<circle class="${cls}" cx="${h.a.x}" cy="${h.a.y}" r="${h.d / 2}"/>`;
  return `<path class="${cls} slot" d="M${h.a.x} ${h.a.y}L${h.b.x} ${h.b.y}" stroke-width="${h.d}" stroke-linecap="round"/>`;
}

export function padLayers(inst, pad, cu = ['F.Cu', 'B.Cu']) {
  if (pad.type === 'tht') return cu;
  return [(inst.side === 'bottom') !== !!pad.opp ? 'B.Cu' : 'F.Cu']; // opp: 部品と反対の面のパッド（カードエッジなど）
}

/** 点(mm, 基板座標)がパッドの銅箔内か */
export function pointInPad(inst, pad, bx, by, grow = 0) {
  const l = boardToFp(inst, bx, by);
  let rx = l.x - pad.x, ry = l.y - pad.y;
  if (pad.rot) { const a = (-pad.rot * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a); [rx, ry] = [rx * c - ry * s, rx * s + ry * c]; }
  if (pad.ring) {
    const e = padExtent(pad), p = { x: rx, y: ry }, g = Math.max(0, grow);
    if (rx < e.x0 - g || rx > e.x1 + g || ry < e.y0 - g || ry > e.y1 + g) return false;
    const near = (d) => pad.ring.some((a, i) => distToSeg(p, a, pad.ring[(i + 1) % pad.ring.length]) <= d);
    return pointInPolygon(p, pad.ring) ? !(grow < 0 && near(-grow)) : near(g + 1e-9);
  }
  const dx = Math.abs(rx), dy = Math.abs(ry);
  const hw = pad.w / 2 + grow, hh = pad.h / 2 + grow;
  if (pad.shape === 'circle') return Math.hypot(dx, dy) <= Math.max(hw, hh);
  if (pad.shape === 'oval') {
    const r = Math.min(hw, hh);
    const ex = Math.max(0, dx - (hw - r)), ey = Math.max(0, dy - (hh - r));
    return Math.hypot(ex, ey) <= r;
  }
  return dx <= hw && dy <= hh;
}

/** 全パッドの一覧（基板座標 mm・層・ネット） */
export function allPads(pcb) {
  const out = [];
  const cu = copperLayers(pcb);
  for (const inst of pcb.footprints) {
    inst.fpDef.pads.forEach((pad, k) => {
      const c = fpToBoard(inst, pad.x, pad.y);
      out.push({ key: `p:${inst.id}:${k}`, inst, pad, k, x: c.x, y: c.y, layers: padLayers(inst, pad, cu), net: inst.padNets?.[pad.num] || null, ref: inst.ref });
    });
  }
  return out;
}

// ---------------- 基板外形 ----------------
export function boardRect(pcb) {
  const o = pcb.outline;
  return { x0: toMm(o.x), y0: toMm(o.y), x1: toMm(o.x + o.w), y1: toMm(o.y + o.h) };
}
/**
 * 基板の形（mm）。外形は長方形 { type:'rect', x, y, w, h }、または多角形 { type:'poly', x, y, w, h（外接する長方形）, points, cutouts }（nm）。
 * rings = [外周, 切り抜き…]（閉じる点は付けない）。円弧は読み込み時に折れ線にしてある
 */
export function boardShape(pcb) {
  const o = pcb.outline, br = boardRect(pcb);
  const poly = o.type === 'poly' && o.points?.length >= 3;
  const rings = poly ? [o.points, ...(o.cutouts || [])].map((r) => r.map((p) => ({ x: toMm(p.x), y: toMm(p.y) })))
    : [[{ x: br.x0, y: br.y0 }, { x: br.x1, y: br.y0 }, { x: br.x1, y: br.y1 }, { x: br.x0, y: br.y1 }]];
  const edges = rings.flatMap((r) => r.map((p, i) => [p, r[(i + 1) % r.length]]));
  const inRect = (p) => p.x >= br.x0 && p.x <= br.x1 && p.y >= br.y0 && p.y <= br.y1;
  const inside = poly ? (p) => inRect(p) && pointInPolygon(p, rings[0]) && !rings.slice(1).some((r) => pointInPolygon(p, r)) : inRect;
  const edgeDist = (p) => edges.reduce((d, [a, b]) => Math.min(d, distToSeg(p, a, b)), Infinity);
  // 四角 b の全部が、縁から margin 以上内側にあるか
  const contains = (b, margin = 0, tol = 1e-9) => {
    if (b.x0 < br.x0 + margin - tol || b.y0 < br.y0 + margin - tol || b.x1 > br.x1 - margin + tol || b.y1 > br.y1 - margin + tol) return false;
    if (!poly) return true;
    if (!inside({ x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 })) return false;
    const c = [{ x: b.x0, y: b.y0 }, { x: b.x1, y: b.y0 }, { x: b.x1, y: b.y1 }, { x: b.x0, y: b.y1 }];
    const m = Math.max(margin - tol, 0);
    return edges.every(([p, q]) => {
      if (Math.max(p.x, q.x) < b.x0 - m || Math.min(p.x, q.x) > b.x1 + m || Math.max(p.y, q.y) < b.y0 - m || Math.min(p.y, q.y) > b.y1 + m) return true;
      if (p.x > b.x0 + tol && p.x < b.x1 - tol && p.y > b.y0 + tol && p.y < b.y1 - tol) return false; // 縁が四角の中にある
      const d = Math.min(...c.map((k, i) => segSegDist(p, q, k, c[(i + 1) % 4])));
      return m > 0 ? d >= m : d > 0 || !crossesBox(p, q, b, tol);
    });
  };
  return { ...br, poly, rings, edges, inside, edgeDist, contains };
}
/** 線分 p-q が四角 b の内部（縁に触れるだけは除く）を通るか */
function crossesBox(p, q, b, tol) {
  let t0 = 0, t1 = 1;
  const dx = q.x - p.x, dy = q.y - p.y;
  for (const [d, s, lo, hi] of [[dx, p.x, b.x0 + tol, b.x1 - tol], [dy, p.y, b.y0 + tol, b.y1 - tol]]) {
    if (Math.abs(d) < 1e-12) { if (s <= lo || s >= hi) return false; continue; }
    const u = (lo - s) / d, v = (hi - s) / d;
    t0 = Math.max(t0, Math.min(u, v)); t1 = Math.min(t1, Math.max(u, v));
  }
  return t1 - t0 > 1e-9;
}
export function boardSizeText(pcb) {
  const o = pcb.outline;
  return `${toMm(o.w).toFixed(1)} × ${toMm(o.h).toFixed(1)} mm`;
}

// ---------------- ネットリスト取込 ----------------
/**
 * ネットリストを PCB に反映する。
 *  - 回路図の部品ID（無ければ部品番号）で既存のフットプリントと対応づけ、位置は保つ
 *  - フットプリント定義はその時点のものを各部品に保存（後で生成ロジックが変わっても配置済みの形を変えない）
 *  - 新しい部品は基板の下側に並べる
 *  - ネットリストに無くなった部品は削除（配線は残す）
 * @param resolveFp (component) => フットプリント定義 | null
 */
export function importNetlist(pcb, nl, resolveFp) {
  const report = { added: [], updated: [], removed: [], noFootprint: [], fpChanged: [] };
  const padNetsOf = new Map();
  for (const n of nl.nets) for (const node of n.nodes) {
    if (!padNetsOf.has(node.ref)) padNetsOf.set(node.ref, {});
    padNetsOf.get(node.ref)[node.pad] = n.name;
  }
  const byComp = new Map(pcb.footprints.map((f) => [f.compId || `ref:${f.ref}`, f]));
  const byRef = new Map(pcb.footprints.map((f) => [f.ref, f]));
  const keep = new Set();
  const br = boardRect(pcb);
  let col = 0;
  for (const c of nl.components) {
    const def = resolveFp(c);
    if (!def) { report.noFootprint.push(c.ref); continue; }
    // 部品に写す形: パッド・本体・外形枠・位置決めの穴（npth）・極性（シルクの 1 番の印）
    const snap = JSON.parse(JSON.stringify({ id: def.id, name: def.name, package: def.package || '', pads: def.pads, body: def.body, courtyard: def.courtyard, ...(def.npth?.length ? { npth: def.npth } : {}), ...(def.keepouts?.length ? { keepouts: def.keepouts } : {}), ...(def.polarity ? { polarity: true } : {}), generated: !!def.generated, verified: !!def.verified }));
    let inst = (c.compId && byComp.get(c.compId)) || byRef.get(c.ref);
    if (inst) {
      const shape = (d) => JSON.stringify([d.id, d.pads, d.body, d.npth || null, ...(d.keepouts ? [d.keepouts] : [])]);
      if (shape(inst.fpDef) !== shape(snap)) { inst.fpDef = snap; report.fpChanged.push(c.ref); } else if (!!inst.fpDef.polarity !== !!snap.polarity) inst.fpDef = snap;
      inst.ref = c.ref; inst.value = c.value; inst.compId = c.compId || inst.compId;
      inst.padNets = padNetsOf.get(c.ref) || {};
      inst.lcsc = c.lcsc; inst.dnp = !!c.dnp || !!inst.hand; // hand: 手はんだ（計算には入れるが、実装は頼まない。回路図の DNP は計算からも外れる）
      report.updated.push(c.ref);
    } else {
      const w = Math.max(2, snap.courtyard.x1 - snap.courtyard.x0), h = Math.max(2, snap.courtyard.y1 - snap.courtyard.y0);
      inst = {
        id: newId('f'), compId: c.compId || null, ref: c.ref, value: c.value, lcsc: c.lcsc, dnp: !!c.dnp,
        // 新しい部品は基板の下に並べる（位置はグリッドに乗せる）
        fpDef: snap, x: toNm(snapMm(br.x0 + 2 + col + w / 2, toMm(pcb.settings.grid))), y: toNm(snapMm(br.y1 + 4 + h / 2, toMm(pcb.settings.grid))), rot: 0, side: 'top', locked: false,
        padNets: padNetsOf.get(c.ref) || {},
      };
      col += w + 2;
      pcb.footprints.push(inst);
      report.added.push(c.ref);
    }
    keep.add(inst.id);
  }
  report.removed = pcb.footprints.filter((f) => !keep.has(f.id)).map((f) => f.ref);
  pcb.footprints = pcb.footprints.filter((f) => keep.has(f.id));
  pcb.netlistHash = nl.sourceHash;
  return report;
}

// ---------------- 配線の経路（45°・90°・自由） ----------------
/**
 * a→b の経路。'45': 直線＋45°斜め（diagonalFirst で順序入替）/ '90': L字 / 'free': 直線
 */
export function routePath(a, b, mode = '45', diagonalFirst = false) {
  const dx = b.x - a.x, dy = b.y - a.y;
  if (mode === 'free' || dx === 0 || dy === 0) return [a, b];
  if (mode === '90') return diagonalFirst ? [a, { x: a.x, y: b.y }, b] : [a, { x: b.x, y: a.y }, b];
  const adx = Math.abs(dx), ady = Math.abs(dy);
  if (Math.abs(adx - ady) < 1e-9) return [a, b];
  const d = Math.min(adx, ady);
  const sx = Math.sign(dx), sy = Math.sign(dy);
  const straight = adx > ady ? { x: sx * (adx - d), y: 0 } : { x: 0, y: sy * (ady - d) };
  const mid = diagonalFirst ? { x: a.x + sx * d, y: a.y + sy * d } : { x: a.x + straight.x, y: a.y + straight.y };
  return [a, mid, b];
}

export const snapMm = (v, gridMm) => Math.round(v / gridMm) * gridMm;

// ---------------- 追加 ----------------
/** 点列（mm）を配線にする。長さ0は作らない。追加した配線を返す */
export function addTrackPath(pcb, pts, layer, widthNm, net) {
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    const a = { x: toNm(pts[i - 1].x), y: toNm(pts[i - 1].y) }, b = { x: toNm(pts[i].x), y: toNm(pts[i].y) };
    if (a.x === b.x && a.y === b.y) continue;
    const t = { id: newId('t'), layer, width: widthNm, a, b, net: net || null };
    pcb.tracks.push(t);
    out.push(t);
  }
  return out;
}

export function addVia(pcb, x, y, net) {
  const v = { id: newId('v'), x: toNm(x), y: toNm(y), diameter: pcb.settings.viaDiameter, drill: pcb.settings.viaDrill, net: net || null };
  pcb.vias.push(v);
  return v;
}

/** 基板外形から縁のクリアランス分内側の長方形ベタ */
export function addBoardZone(pcb, layer, net, edgeClearanceMm = 0.5) {
  const r = boardRect(pcb);
  const e = edgeClearanceMm;
  const poly = [[r.x0 + e, r.y0 + e], [r.x1 - e, r.y0 + e], [r.x1 - e, r.y1 - e], [r.x0 + e, r.y1 - e]].map(([x, y]) => ({ x: toNm(x), y: toNm(y) }));
  const z = { id: newId('z'), layer, net, polygon: poly, clearance: toNm(0.3), minWidth: toNm(0.25), filled: false };
  pcb.zones.push(z);
  return z;
}

export function addText(pcb, x, y, text, layer = 'F.SilkS', sizeMm = 1) {
  const t = { id: newId('x'), layer, text: String(text), x: toNm(x), y: toNm(y), size: toNm(sizeMm), rot: 0 };
  pcb.texts.push(t);
  return t;
}

/** 部品の位置決めの穴と同じ位置・同じ径の取付穴（古い形式の写し）を消す */
export function dropFootprintHoleCopies(pcb) {
  const own = boardHoles({ ...pcb, holes: [] });
  const before = pcb.holes.length;
  pcb.holes = pcb.holes.filter((h) => !own.some((o) => Math.abs(o.x - h.x) < 20000 && Math.abs(o.y - h.y) < 20000 && Math.abs(o.drill - h.drill) < 20000));
  return before - pcb.holes.length;
}

/**
 * 基板の非メッキ穴の全部（nm）: 基板に置いた取付穴 ＋ 部品の位置決めの穴（フットプリントの npth。部品と一緒に動く）
 * @returns [{ id, x, y, drill, ref? }]（部品の穴は ref を持ち、id は 'f:<部品id>:<番号>'）
 */
export function boardHoles(pcb) {
  const out = [...pcb.holes];
  for (const f of pcb.footprints) (f.fpDef.npth || []).forEach((h, i) => {
    const c = fpToBoard(f, h.x, h.y);
    out.push({ id: `f:${f.id}:${i}`, x: toNm(c.x), y: toNm(c.y), drill: toNm(h.d), ref: f.ref });
  });
  return out;
}

/**
 * 禁止領域（KiCad のルールエリア）→ [{ id, ref, layers, ring（mm）, tracks, vias, pads, pour, parts }]。true = 置いてはいけない
 * 基板のもの（pcb.keepouts、nm）と、部品のもの（fpDef.keepouts、部品内 mm・層は表に置いたとき。部品と一緒に動く）
 */
export function boardKeepouts(pcb) {
  const out = (pcb.keepouts || []).map((k) => ({ ...k, ring: k.polygon.map((p) => ({ x: toMm(p.x), y: toMm(p.y) })) }));
  for (const f of pcb.footprints) (f.fpDef?.keepouts || []).forEach((k, i) => out.push({
    ...k, id: `f:${f.id}:${i}`, ref: f.ref, ring: k.polygon.map((p) => fpToBoard(f, p.x, p.y)),
    layers: f.side === 'bottom' ? k.layers.map((l) => mirrorLayer(l, pcb)) : k.layers,
  }));
  return out;
}

/**
 * 取付穴（非メッキ）を置く
 * @param keepoutMm ネジの頭・スペーサーが当たる範囲の直径（0 = なし）。この円の中には別の銅（配線・ビア・ベタ・パッド）を置かない
 */
export function addHole(pcb, x, y, drillMm = 3.2, keepoutMm = 0) {
  const h = { id: newId('h'), x: toNm(x), y: toNm(y), drill: toNm(drillMm) };
  if (keepoutMm > drillMm) h.keepout = toNm(keepoutMm);
  pcb.holes.push(h);
  return h;
}

/** ネジの規格ごとの取付穴（穴径・ネジの頭が当たる範囲の直径）。M3 なら穴 3.2mm、なべ小ねじの頭 φ5.5 ＋ ずれの余裕で φ6.0 */
export const SCREW_HOLES = {
  M2: { drillMm: 2.2, keepoutMm: 4.2 },
  'M2.5': { drillMm: 2.7, keepoutMm: 5.0 },
  M3: { drillMm: 3.2, keepoutMm: 6.0 },
};

/** 穴のまわりで別の銅を避ける半径（mm）= max(穴の半径 ＋ 穴と銅の間隔, ネジの頭の範囲の半径) */
export function holeClearRadiusMm(h, npthToCopperMm = 0) {
  return Math.max(toMm(h.drill) / 2 + npthToCopperMm, h.keepout ? toMm(h.keepout) / 2 : 0);
}

/**
 * 長方形の基板の四隅に取付穴を置く（同じ位置の穴があれば置かない）
 * @param opt { screw: 'M3' など, insetMm: 角から穴の中心まで（既定 = ネジの頭の範囲の半径 ＋ 0.5mm） }
 * @returns 置いた穴
 */
export function addCornerHoles(pcb, opt = {}) {
  const sp = SCREW_HOLES[opt.screw || 'M3'] || SCREW_HOLES.M3;
  const inset = opt.insetMm ?? sp.keepoutMm / 2 + 0.5;
  const b = boardShape(pcb), k = sp.keepoutMm / 2;
  const out = [];
  for (const [x, y] of [[b.x0 + inset, b.y0 + inset], [b.x1 - inset, b.y0 + inset], [b.x1 - inset, b.y1 - inset], [b.x0 + inset, b.y1 - inset]]) {
    if (pcb.holes.some((h) => Math.hypot(toMm(h.x) - x, toMm(h.y) - y) < 0.01)) continue;
    if (b.poly && !b.contains({ x0: x - k, y0: y - k, x1: x + k, y1: y + k })) continue; // 長方形でない基板で、角が無い所には置かない
    out.push(addHole(pcb, x, y, sp.drillMm, sp.keepoutMm));
  }
  return out;
}

export function setOutlineRect(pcb, wMm, hMm) {
  const { points, cutouts, ...o } = pcb.outline; // 長方形にするので、多角形の点は捨てる
  pcb.outline = { ...o, type: 'rect', w: toNm(wMm), h: toNm(hMm) };
}

// ---------------- 選択・ヒットテスト ----------------
export { pointSegDist as distToSeg } from '../core/geom2d.js';
const mmPt = (q) => ({ x: toMm(q.x), y: toMm(q.y) });

/** フットプリントの外接矩形（基板座標 mm） */
export function fpBox(inst) {
  const c = inst.fpDef.courtyard;
  const pts = [[c.x0, c.y0], [c.x1, c.y0], [c.x0, c.y1], [c.x1, c.y1]].map(([x, y]) => fpToBoard(inst, x, y));
  return { x0: Math.min(...pts.map((p) => p.x)), y0: Math.min(...pts.map((p) => p.y)), x1: Math.max(...pts.map((p) => p.x)), y1: Math.max(...pts.map((p) => p.y)) };
}

/**
 * 点 p(mm) の要素キー。優先: ビア > 配線(作業層) > 文字 > 穴 > フットプリント > 配線(他層) > 禁止領域 > ベタ
 * キー: 'f:'フットプリント 't:'配線 'v:'ビア 'z:'ベタ 'x:'文字 'h:'穴 'k:'禁止領域
 */
export function hitTest(pcb, p, tol, activeLayer = 'F.Cu') {
  for (const v of pcb.vias) if (Math.hypot(p.x - toMm(v.x), p.y - toMm(v.y)) <= toMm(v.diameter) / 2 + tol) return `v:${v.id}`;
  const trackHit = (layerOk) => {
    let best = null, bd = Infinity;
    for (const t of pcb.tracks) {
      if (!layerOk(t.layer)) continue;
      const d = distToSeg(p, mmPt(t.a), mmPt(t.b));
      if (d <= toMm(t.width) / 2 + tol && d < bd) { bd = d; best = `t:${t.id}`; }
    }
    return best;
  };
  // パッドの銅箔上・部品本体の範囲内なら部品（配線が下を通っていても部品を選べるように）
  for (const f of pcb.footprints) {
    for (const pad of f.fpDef.pads) if (pointInPad(f, pad, p.x, p.y)) return `f:${f.id}`;
    const b = f.fpDef.body;
    if (b) { const l = boardToFp(f, p.x, p.y); if (Math.abs(l.x - (b.cx || 0)) <= b.w / 2 && Math.abs(l.y - (b.cy || 0)) <= b.h / 2) return `f:${f.id}`; }
  }
  const tAct = trackHit((l) => l === activeLayer);
  if (tAct) return tAct;
  for (const t of pcb.texts) {
    const s = toMm(t.size), w = s * 0.7 * t.text.length;
    if (Math.abs(p.x - toMm(t.x)) <= w / 2 + tol && Math.abs(p.y - toMm(t.y)) <= s / 2 + tol) return `x:${t.id}`;
  }
  for (const h of pcb.holes) if (Math.hypot(p.x - toMm(h.x), p.y - toMm(h.y)) <= toMm(h.drill) / 2 + tol) return `h:${h.id}`;
  let best = null, area = Infinity;
  for (const f of pcb.footprints) {
    const b = fpBox(f);
    if (p.x >= b.x0 - tol && p.x <= b.x1 + tol && p.y >= b.y0 - tol && p.y <= b.y1 + tol) {
      const a = (b.x1 - b.x0) * (b.y1 - b.y0);
      if (a < area) { area = a; best = `f:${f.id}`; }
    }
  }
  if (best) return best;
  const tOther = trackHit(() => true);
  if (tOther) return tOther;
  for (const k of pcb.keepouts || []) if (pointInPolygon(p, k.polygon.map(mmPt))) return `k:${k.id}`;
  for (const z of pcb.zones) if (pointInPolygon(p, z.polygon.map(mmPt))) return `z:${z.id}`;
  return null;
}

export { pointInRing as pointInPolygon } from '../core/geom2d.js';

export function itemsInRect(pcb, a, b) {
  const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
  const inR = (q) => q.x >= x0 && q.x <= x1 && q.y >= y0 && q.y <= y1;
  const out = new Set();
  pcb.footprints.forEach((f) => { const bx = fpBox(f); if (bx.x0 >= x0 && bx.x1 <= x1 && bx.y0 >= y0 && bx.y1 <= y1) out.add(`f:${f.id}`); });
  pcb.tracks.forEach((t) => { if (inR(mmPt(t.a)) && inR(mmPt(t.b))) out.add(`t:${t.id}`); });
  pcb.vias.forEach((v) => { if (inR(mmPt(v))) out.add(`v:${v.id}`); });
  pcb.texts.forEach((t) => { if (inR(mmPt(t))) out.add(`x:${t.id}`); });
  pcb.holes.forEach((h) => { if (inR(mmPt(h))) out.add(`h:${h.id}`); });
  return out;
}

const LIST = { f: 'footprints', t: 'tracks', v: 'vias', z: 'zones', x: 'texts', h: 'holes', k: 'keepouts' };
export function findItem(pcb, key) {
  const [k, id] = [key[0], key.slice(2)];
  return pcb[LIST[k]]?.find((o) => o.id === id) || null;
}

// ---------------- 変形 ----------------
export function moveSelection(pcb, sel, dxMm, dyMm) {
  const dx = toNm(dxMm), dy = toNm(dyMm);
  if (!dx && !dy) return false;
  let moved = false;
  for (const key of sel) {
    const o = findItem(pcb, key);
    if (!o || o.locked) continue;
    if (key[0] === 't') { o.a = { x: o.a.x + dx, y: o.a.y + dy }; o.b = { x: o.b.x + dx, y: o.b.y + dy }; }
    else if (key[0] === 'z' || key[0] === 'k') o.polygon = o.polygon.map((q) => ({ x: q.x + dx, y: q.y + dy }));
    else { o.x += dx; o.y += dy; }
    moved = true;
  }
  return moved;
}

/** フットプリント・文字は自身の原点で回転、配線は選択の中心で回転 */
export function rotateSelection(pcb, sel, deg = 90) {
  let changed = false;
  const tracks = [...sel].filter((k) => k[0] === 't').map((k) => findItem(pcb, k)).filter(Boolean);
  for (const key of sel) {
    const o = findItem(pcb, key);
    if (!o || o.locked) continue;
    if (key[0] === 'f' || key[0] === 'x') { o.rot = (((o.rot || 0) + deg) % 360 + 360) % 360; changed = true; }
  }
  if (tracks.length) {
    const xs = tracks.flatMap((t) => [t.a.x, t.b.x]), ys = tracks.flatMap((t) => [t.a.y, t.b.y]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const r = (q) => ({ x: Math.round(cx - (q.y - cy)), y: Math.round(cy + (q.x - cx)) });
    for (const t of tracks) { t.a = r(t.a); t.b = r(t.b); }
    changed = true;
  }
  return changed;
}

/** 表裏の入替（フットプリント・文字・配線の層） */
export function flipSelection(pcb, sel) {
  let changed = false;
  for (const key of sel) {
    const o = findItem(pcb, key);
    if (!o || o.locked) continue;
    if (key[0] === 'f') { o.side = o.side === 'bottom' ? 'top' : 'bottom'; changed = true; }
    if (key[0] === 'x') { o.layer = o.layer === 'B.SilkS' ? 'F.SilkS' : 'B.SilkS'; changed = true; }
    if (key[0] === 'k') { o.layers = o.layers.map((l) => mirrorLayer(l, pcb)); changed = true; }
    if (key[0] === 't' || key[0] === 'z') { o.layer = mirrorLayer(o.layer, pcb); changed = true; }
  }
  return changed;
}

export function deleteSelection(pcb, sel) {
  let changed = false;
  for (const [k, list] of Object.entries(LIST)) {
    const ids = new Set([...sel].filter((s) => s[0] === k).map((s) => s.slice(2)));
    if (!ids.size) continue;
    const before = pcb[list].length;
    pcb[list] = pcb[list].filter((o) => !ids.has(o.id) || (k === 'f' && o.locked));
    changed = changed || pcb[list].length !== before;
  }
  return changed;
}

// ---------------- コピー・貼り付け ----------------
/** 選んだ配線・ビア・ベタ・文字・穴の写し。部品は回路図と 1 対 1 なので写さない（parts = 写さなかった数） */
export function copySelection(pcb, sel) {
  const clip = { parts: [...sel].filter((k) => k[0] === 'f').length, items: [] };
  for (const key of sel) if ('tvzxh'.includes(key[0])) { const o = findItem(pcb, key); if (o) clip.items.push({ k: key[0], o: structuredClone(o) }); }
  return clip;
}
const ptsOf = ({ k, o }) => (k === 't' ? [o.a, o.b] : k === 'z' ? o.polygon : [o]);
/** 写しの中心（mm） */
export function clipCenter(clip) {
  const p = clip.items.flatMap(ptsOf), xs = p.map((q) => q.x), ys = p.map((q) => q.y);
  return { x: toMm((Math.min(...xs) + Math.max(...xs)) / 2), y: toMm((Math.min(...ys) + Math.max(...ys)) / 2) };
}
/**
 * 写しをずらして置く（mm）。この基板に無いネットは「ネットなし」に、無い層のものは置かない
 * @returns { sel, skipped }
 */
export function pasteItems(pcb, clip, dxMm, dyMm, nets) {
  const sel = new Set(), cu = copperLayers(pcb), dx = toNm(dxMm), dy = toNm(dyMm);
  let skipped = 0;
  for (const it of clip.items) {
    if ('tz'.includes(it.k) && !cu.includes(it.o.layer)) { skipped++; continue; }
    const n = structuredClone(it);
    n.o.id = newId(n.k);
    for (const q of ptsOf(n)) { q.x += dx; q.y += dy; }
    if (n.o.net && !nets.has(n.o.net)) n.o.net = null;
    pcb[LIST[n.k]].push(n.o); sel.add(`${n.k}:${n.o.id}`);
  }
  return { sel, skipped };
}

/** そろえる・等間隔の対象（部品は外形枠、ビア・文字・穴は中心）。ロック中の部品は除く */
export function alignBoxes(pcb, sel) {
  return [...sel].filter((k) => 'fvxh'.includes(k[0])).map((k) => [k, findItem(pcb, k)]).filter(([, o]) => o && !o.locked)
    .map(([id, o]) => ({ id, ...(id[0] === 'f' ? fpBox(o) : { x0: toMm(o.x), x1: toMm(o.x), y0: toMm(o.y), y1: toMm(o.y) }) }));
}

// ---------------- 基板内に並べる ----------------
/**
 * 基板の外にある部品（または指定した部品）を、基板の中の空いている場所に左上から並べる（棚詰め）。
 * すでに基板内にある部品は動かさず、その外形枠を避ける。位置はグリッドに乗せる。
 * @returns {{ moved: string[], notFit: string[] }}
 */
export function arrangeInBoard(pcb, { refs = null, gapMm = 1.0, edgeMm = 1.0 } = {}) {
  const br = boardShape(pcb);
  const grid = toMm(pcb.settings?.grid || toNm(0.25));
  const inside = (b) => br.contains(b, 0, 0);
  // 外形枠の上に部品番号のシルク（高さ1mm＋隙間）が載るので、その分も場所を取る
  const REF_H = 1.5;
  const boxOf = (f) => { const b = fpBox(f); return f.hideRef ? b : { ...b, y0: b.y0 - REF_H }; };
  const targets = pcb.footprints.filter((f) => !f.locked && (refs ? refs.includes(f.ref) : !inside(fpBox(f))));
  const fixed = pcb.footprints.filter((f) => !targets.includes(f)).map(boxOf);
  // 大きい部品から（詰めやすい）、同じ大きさなら部品番号順
  const cmp = (a, b) => String(a.ref).localeCompare(String(b.ref), 'en', { numeric: true });
  targets.sort((a, b) => (fpArea(b) - fpArea(a)) || cmp(a, b));
  const placed = [...fixed];
  const moved = [], notFit = [];
  const hits = (b) => placed.some((q) => b.x0 < q.x1 + gapMm && q.x0 < b.x1 + gapMm && b.y0 < q.y1 + gapMm && q.y0 < b.y1 + gapMm);
  for (const f of targets) {
    const b0 = boxOf(f);
    const w = b0.x1 - b0.x0, h = b0.y1 - b0.y0;
    const cx = toMm(f.x) - b0.x0, cy = toMm(f.y) - b0.y0; // 原点から外形枠左上までの距離
    let done = false;
    for (let y = br.y0 + edgeMm; y + h <= br.y1 - edgeMm + 1e-9 && !done; y += grid * 2) {
      for (let x = br.x0 + edgeMm; x + w <= br.x1 - edgeMm + 1e-9; x += grid * 2) {
        const px = snapMm(x + cx, grid), py = snapMm(y + cy, grid);
        const b = { x0: px - cx, y0: py - cy, x1: px - cx + w, y1: py - cy + h };
        if (hits(b) || !br.contains(b, edgeMm)) continue;
        f.x = toNm(px); f.y = toNm(py);
        placed.push(b); moved.push(f.ref); done = true;
        break;
      }
    }
    if (!done) notFit.push(f.ref);
  }
  return { moved, notFit };
}
function fpArea(f) { const b = fpBox(f); return (b.x1 - b.x0) * (b.y1 - b.y0); }
