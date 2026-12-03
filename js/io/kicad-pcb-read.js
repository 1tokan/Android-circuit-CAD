// KiCad の .kicad_pcb（KiCad 6 以降の形式）を Pocket EDA の基板データに変える
// 単位: KiCad は mm。Pocket EDA の基板座標は nm（toNm）、フットプリント内は mm
// できないこと（report.approx に書く）: 長方形でない基板外形（外接する長方形にする）、45°などの斜めのパッド、
// 特殊形状（custom）のパッド（外接する長方形）、ブラインド・ベリードビア（貫通ビアにする）、禁止領域（読まない）

import { parseSexpr, child, children, val, atOf, layersOf, props, isLegacyPcb } from './sexpr-read.js';
import { toNm } from '../pcb/model.js';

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
  const edgePts = [];
  let edgeShapes = 0, edgeRect = false;
  for (const g of root.filter((c) => Array.isArray(c) && /^gr_(line|rect|circle|arc|poly)$/.test(c[0]))) {
    if (layerOf(g) !== 'Edge.Cuts') continue;
    edgeShapes++;
    if (g[0] === 'gr_rect') edgeRect = true;
    edgePts.push(...shapePoints(g));
  }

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
    let noNum = 0, offB = 0;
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
      if (type === 'smd' || type === 'connect') {
        const onOther = lay.includes(`${bottom ? 'F' : 'B'}.Cu`) && !lay.includes(`${side}.Cu`);
        if (onOther) { offB++; continue; }
      }
      // パッドの向き: KiCad はパッドの角度に部品の角度を含めて書く
      const rel = norm360((pa.a || 0) - (at.a || 0));
      const q = rel % 180;
      if (Math.abs(q - 90) < 1e-3) [w, h] = [h, w];
      else if (q > 1e-3 && Math.abs(q - 90) >= 1e-3) { note('斜めのパッド（縦横に置き換えた）'); if (q > 45 && q < 135) [w, h] = [h, w]; }
      if (shape === 'custom' || shape === 'trapezoid') {
        if (shape === 'custom') {
          // 特殊形状: 基本形（アンカー）と図形の外接矩形
          const prims = child(p, 'primitives') || [];
          const pts = prims.filter(Array.isArray).flatMap((g) => shapePoints(g.map((x, i) => (i === 0 ? `gr_${String(x).replace(/^gr_/, '')}` : x))));
          const bb = bboxOf([...pts, { x: -w / 2, y: -h / 2 }, { x: w / 2, y: h / 2 }]);
          if (bb) {
            const ww = bb.x1 - bb.x0, hh = bb.y1 - bb.y0;
            if (Math.abs(q - 90) < 1e-3) { w = hh; h = ww; } else { w = ww; h = hh; }
            // 外接矩形の中心へパッドを動かす（図形はパッドの向きで回す。KiCad の角度は画面で反時計回り）
            const cx = (bb.x0 + bb.x1) / 2, cy = (bb.y0 + bb.y1) / 2, ar = (rel * Math.PI) / 180;
            const dx = cx * Math.cos(ar) + cy * Math.sin(ar), dy = -cx * Math.sin(ar) + cy * Math.cos(ar);
            lp.x = r4(lp.x + dx); lp.y = r4(lp.y + (bottom ? -dy : dy));
          }
        }
        note(shape === 'custom' ? '特殊形状のパッド（外接する長方形にした）' : '台形のパッド（長方形にした）');
        shape = 'rect';
      }
      const sh = shape === 'roundrect' ? 'roundrect' : shape === 'oval' ? (Math.abs(w - h) < 1e-6 ? 'circle' : 'oval') : shape === 'circle' ? 'circle' : 'rect';
      const pad = { num: pnum, x: lp.x, y: lp.y, w: r4(w), h: r4(h), shape: sh, type: type === 'thru_hole' ? 'tht' : 'smd' };
      if (pad.type === 'tht') {
        if (drill && drill[1] === 'oval') {
          let sw = Number(drill[2]), sh2 = Number(drill[3] ?? drill[2]);
          if (Math.abs(q - 90) < 1e-3 || (q > 45 && q < 135)) [sw, sh2] = [sh2, sw];
          if (Math.abs(sw - sh2) > 1e-6) { pad.slot = { w: r4(sw), h: r4(sh2) }; pad.drill = r4(Math.min(sw, sh2)); } else pad.drill = r4(sw);
        } else pad.drill = r4(Number(drill?.[1]) || Math.min(w, h) / 2);
        // Pocket EDA は「穴 < パッド」が決まり。穴と同じ大きさのパッド（銅の輪が無いもの）は 0.1mm 大きくする
        const need = (pad.slot ? Math.max(pad.slot.w - pad.w, pad.slot.h - pad.h) : pad.drill - Math.min(pad.w, pad.h));
        if (need > -0.05) { pad.w = r4(pad.w + need + 0.1); pad.h = r4(pad.h + need + 0.1); note('穴と同じ大きさのパッド（銅の輪を 0.05mm 付けた）'); }
        const off = child(drill || [], 'offset');
        if (off && (Number(off[1]) || Number(off[2]))) note('穴の位置ずれ（offset。パッドの中心に穴を置いた）');
      }
      const rr = Number(val(p, 'roundrect_rratio', NaN));
      if (sh === 'roundrect' && Number.isFinite(rr) && Math.abs(rr - 0.25) > 1e-6) pad.rr = r4(rr);
      pads.push(pad);
      const nn = netOf(p);
      if (nn && num) padNets[num] = nn;
    }
    if (noNum) note('番号の無い銅のパッド（番号 MP・ネットなしにした）');
    if (offB) report.warnings.push(`${ref || name}: 部品と反対の面にある表面実装パッド ${offB} 個を読み込みませんでした（Pocket EDA では部品と同じ面だけ）`);
    // 外形線を含む部品（基板外形の一部）
    for (const g of f.filter((c) => Array.isArray(c) && /^fp_(line|rect|circle|arc|poly)$/.test(c[0]))) {
      if (layerOf(g) !== 'Edge.Cuts') continue;
      edgeShapes++;
      for (const q of shapePoints(g)) {
        // 部品内 → 基板（KiCad: 部品の角度は反時計回り）
        const a = (-(at.a || 0) * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
        edgePts.push({ x: at.x + q.x * c - q.y * s, y: at.y + q.x * s + q.y * c });
      }
    }
    if (!pads.length) {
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
    const padBox = bboxOf(pads.flatMap((p) => [{ x: p.x - p.w / 2, y: p.y - p.h / 2 }, { x: p.x + p.w / 2, y: p.y + p.h / 2 }]));
    let cy = box(`${side}.CrtYd`);
    if (!cy) { cy = { x0: padBox.x0 - 0.25, y0: padBox.y0 - 0.25, x1: padBox.x1 + 0.25, y1: padBox.y1 + 0.25 }; }
    const fab = box(`${side}.Fab`) || padBox;
    const def = {
      id: name, name, package: '', kicad: name,
      pads,
      body: { w: r4(fab.x1 - fab.x0), h: r4(fab.y1 - fab.y0), cx: r4((fab.x0 + fab.x1) / 2), cy: r4((fab.y0 + fab.y1) / 2) },
      courtyard: { x0: r4(Math.min(cy.x0, cy.x1)), y0: r4(Math.min(cy.y0, cy.y1)), x1: r4(Math.max(cy.x0, cy.x1)), y1: r4(Math.max(cy.y0, cy.y1)) },
      ...(npth.length ? { npth } : {}),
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
    if (child(z, 'keepout')) { report.skipped.push('禁止領域（ルールエリア）'); continue; }
    const zn = val(z, 'net_name', '');
    const net = (zn ? uniqNet(String(zn)) : null) || netOf(z);
    const zl = (child(z, 'layers') ? layersOf(z) : [String(val(z, 'layer', ''))]).map(layerName);
    const ls = zl.flatMap((l) => (l === 'F&B.Cu' ? ['F.Cu', 'B.Cu'] : l === '*.Cu' ? [...cuOk] : [l])).filter((l) => cuOk.has(l));
    const poly = child(z, 'polygon');
    const pts = poly ? (child(poly, 'pts') || []).filter(Array.isArray).flatMap((q) => (q[0] === 'xy' ? [xy(q)] : q[0] === 'arc' ? arcPoints(pt(q, 'start'), pt(q, 'mid'), pt(q, 'end'), 0.02) : [])) : [];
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

  // ---------- 外形（長方形にする）と原点 ----------
  let bb = bboxOf(edgePts);
  if (!bb) {
    const all = [...footprints.map((f) => ({ x: f.x, y: f.y })), ...tracks.flatMap((t) => [t.a, t.b]), ...vias];
    const b0 = bboxOf(all);
    bb = b0 ? { x0: b0.x0 - 5, y0: b0.y0 - 5, x1: b0.x1 + 5, y1: b0.y1 + 5 } : { x0: 0, y0: 0, x1: 50, y1: 40 };
    report.warnings.push('基板外形（Edge.Cuts）がありません。部品と配線を囲む長方形にしました');
  } else if (!(edgeRect && edgeShapes === 1) && !isRectOutline(root, f => f)) {
    report.approx.push('基板外形: 長方形でない形は外接する長方形にしました（Pocket EDA の外形は長方形だけ）');
  }
  const ox = bb.x0, oy = bb.y0;
  const N = (v) => toNm(v);
  const P = (p) => ({ x: N(p.x - ox), y: N(p.y - oy) });
  const pcb = {
    version: 3,
    outline: { type: 'rect', x: 0, y: 0, w: N(bb.x1 - bb.x0), h: N(bb.y1 - bb.y0) },
    footprints: footprints.map((f) => ({ ...f, x: N(f.x - ox), y: N(f.y - oy) })),
    tracks: tracks.map((t) => ({ ...t, width: N(t.width), a: P(t.a), b: P(t.b) })),
    vias: vias.map((v) => ({ ...v, x: N(v.x - ox), y: N(v.y - oy), diameter: N(v.diameter), drill: N(v.drill) })),
    zones: zones.map((z) => ({ ...z, polygon: z.polygon.map(P), clearance: N(z.clearance), minWidth: N(z.minWidth), ...(z.thermalGap ? { thermalGap: N(z.thermalGap) } : {}), ...(z.spokeWidth ? { spokeWidth: N(z.spokeWidth) } : {}), ...(z.kicadFill ? { kicadFill: z.kicadFill.map((r) => r.map(P)) } : {}) })),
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

// 基板外形が 4 本の線で長方形を作っているか
function isRectOutline(root) {
  const lines = root.filter((c) => Array.isArray(c) && /^gr_(line|arc|circle|poly|rect)$/.test(c[0]) && layerOf(c) === 'Edge.Cuts');
  if (lines.length === 1 && lines[0][0] === 'gr_poly') {
    const p = shapePoints(lines[0]);
    return p.length === 4 && p.every((a) => p.filter((b) => Math.abs(a.x - b.x) < 1e-4 || Math.abs(a.y - b.y) < 1e-4).length >= 3);
  }
  if (lines.length !== 4 || lines.some((l) => l[0] !== 'gr_line')) return false;
  return lines.every((l) => { const a = pt(l, 'start'), b = pt(l, 'end'); return Math.abs(a.x - b.x) < 1e-4 || Math.abs(a.y - b.y) < 1e-4; });
}
