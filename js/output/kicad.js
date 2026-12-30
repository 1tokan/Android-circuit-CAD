// KiCad 形式の書き出し（PCB）。KiCad 7 の S式ファイル形式（version 20221018）で書く。KiCad 8・9 でもそのまま開ける。
// 出力: <名前>.kicad_pcb（基板）、<名前>.kicad_pro（設計ルール・ネットクラス）、<名前>.kicad_dru（KiCad の基本ルールで表せない分）
// 座標: Pocket EDA も KiCad も mm・Y 下向きなので、そのまま書く。
// 回転: Pocket EDA は Y 下向きで時計回りが正、KiCad は反時計回りが正 → KiCad の角度 = -rot。
// 裏面の部品: Pocket EDA は「部品内の x を左右反転してから回転」。KiCad は上下反転が裏返しの形なので、y を反転・角度に 180° を足して書く（同じ形）。
// パッドの (at x y 角度) の角度は KiCad では部品の向きを含んだ絶対角度。
// ベタはアウトラインだけを書く（塗りの形は KiCad で「すべてのゾーンを塗りつぶす（B キー）」で作り直す）。

import { flatSheet } from '../schematic/sheets.js';
import { pointSegDist } from '../core/geom2d.js';
import { numFmt, q, uuidFrom } from './sexpr.js';
import { toMm, copperLayers, boardToFp, padLayers, fpToBoard, mirrorLayer } from '../pcb/model.js';
import { silkSegments, boardSilkSegments, refdesPos, pin1Mark } from '../pcb/shapes.js';

import { strokeWidthFor, SILK_LINE_MM } from '../pcb/text.js';
import { ZONE_DEFAULTS, cachedFills } from '../pcb/zonefill.js';
import { drcRules } from '../check/rules.js';
import { getFootprint } from '../library/footprints.js';
import { buildSymbols, kicadSch, kicadSymLib, kicadNetNames, SYM_LIB } from './kicad-sch.js';
import { vrmlModel } from './vrml.js';

export const KICAD_PCB_VERSION = 20221018;
export const FP_LIB = 'PocketEDA';
/** ライブラリの名前に使える文字だけにする */
export const safeName = (s) => String(s || 'Footprint').replace(/[^A-Za-z0-9_+.,\-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'Footprint';

/** 数値（mm。小数6桁まで・末尾の0は省く） */
const n = numFmt(6);
/** 文字列（S式の引用符） */
/** 角度（0〜360 未満） */
const ang = (a) => { const r = ((Math.round(a * 1e6) / 1e6) % 360 + 360) % 360; return r === 0 ? '' : ` ${n(r)}`; };


/** KiCad の層の一覧（銅箔は 0=F.Cu、1..=内層、31=B.Cu） */
function layerTable(nCu) {
  const cu = copperLayers(nCu).map((l) => `    (${l === 'F.Cu' ? 0 : l === 'B.Cu' ? 31 : Number(l[2])} ${q(l)} signal)`);
  const tech = [
    [32, 'B.Adhes', 'user', 'B.Adhesive'], [33, 'F.Adhes', 'user', 'F.Adhesive'], [34, 'B.Paste', 'user'], [35, 'F.Paste', 'user'],
    [36, 'B.SilkS', 'user', 'B.Silkscreen'], [37, 'F.SilkS', 'user', 'F.Silkscreen'], [38, 'B.Mask', 'user'], [39, 'F.Mask', 'user'],
    [40, 'Dwgs.User', 'user', 'User.Drawings'], [41, 'Cmts.User', 'user', 'User.Comments'], [42, 'Eco1.User', 'user', 'User.Eco1'], [43, 'Eco2.User', 'user', 'User.Eco2'],
    [44, 'Edge.Cuts', 'user'], [45, 'Margin', 'user'], [46, 'B.CrtYd', 'user', 'B.Courtyard'], [47, 'F.CrtYd', 'user', 'F.Courtyard'],
    [48, 'B.Fab', 'user'], [49, 'F.Fab', 'user'],
  ].map(([i, name, type, user]) => `    (${i} ${q(name)} ${type}${user ? ` ${q(user)}` : ''})`);
  return ['  (layers', ...cu, ...tech, '  )'].join('\n');
}

/** プロジェクトのネット名 → KiCad のネット番号（0 は「ネットなし」） */
/**
 * プロジェクトのネット名 → KiCad のネット番号（0 は「ネットなし」）
 * @param names KiCad が回路図から付けるネット名（kicadNetNames）。基板のつながりは基板のまま、名前だけを KiCad に合わせる。
 *   基板でネットの無いパッドのうち、回路図でつながっていないピン（unconnected-…）には KiCad と同じ名前を付ける。
 */
function netTable(pcb, names = null) {
  const rename = (v) => (v ? names?.byNet.get(v) ?? v : v);
  const padName = (inst, num) => {
    const v = inst.padNets?.[num];
    if (v) return rename(v);
    const u = names?.byPad.get(`${inst.ref}:${num}`);
    return u && u.startsWith('unconnected-') ? u : null;
  };
  const all = new Set();
  for (const f of pcb.footprints) for (const p of f.fpDef.pads) { const v = padName(f, p.num); if (v) all.add(v); }
  for (const t of pcb.tracks) if (t.net) all.add(rename(t.net));
  for (const v of pcb.vias) if (v.net) all.add(rename(v.net));
  for (const z of pcb.zones) if (z.net) all.add(rename(z.net));
  const list = [...all].sort((a, b) => a.localeCompare(b, 'en'));
  const map = new Map(list.map((name, i) => [name, i + 1]));
  const num = (v) => map.get(rename(v)) || 0;
  return { list, map, num, rename, padName, ref: (name) => (name && map.has(name) ? `(net ${map.get(name)} ${q(name)})` : '') };
}

/** 基板座標(mm) → KiCad の部品内座標（反転済み・回転前） */
function toKicadLocal(inst, bx, by) {
  const l = boardToFp(inst, bx, by); // Pocket EDA の部品内座標（反転前）
  return localK(inst, l.x, l.y);
}
/**
 * Pocket EDA の部品内座標 → KiCad の部品内座標
 * 裏面: Pocket EDA は「x を反転して rot 回す」。KiCad の裏返しは上下（y）の反転なので、
 * 「y を反転して rot+180 回す」形で書く（同じ形。KiCad のライブラリとの照合が合う）
 */
const localK = (inst, x, y) => (inst.side === 'bottom' ? { x, y: -y } : { x, y });

const PAD_SHAPE = { rect: 'rect', roundrect: 'roundrect', oval: 'oval', circle: 'circle', poly: 'custom' };
/** 特殊形状のパッド: 中心の小さな円（アンカー。形からはみ出さない大きさ）＋ 外周の多角形 */
function customPad(pad, bottom) {
  const d = 2 * Math.min(...pad.ring.map((p, i) => pointSegDist({ x: 0, y: 0 }, p, pad.ring[(i + 1) % pad.ring.length])));
  return { anchor: Math.max(0.001, Math.floor(d * 1000) / 1000), prims: ` (options (clearance ${pad.hull ? 'convexhull' : 'outline'}) (anchor circle)) (primitives (gr_poly (pts ${pad.ring.map((p) => `(xy ${n(p.x)} ${n(bottom ? -p.y : p.y)})`).join(' ')}) (width 0) (fill yes)))` };
}

/**
 * 部品 1 つ（基板の中の部品、または libName を付けたライブラリの .kicad_mod）
 * @param ctx { libName(fpDef) → ライブラリ内の名前, model(名前) → 3D モデルのパス, symPath(部品) → '/<シンボルの uuid>', sheetfile }
 * @param libMode true: ライブラリ用（原点・表面・ネットなし・ファイルの先頭の形）
 */
function footprintSexpr(inst, nets, cu, ctx = {}, libMode = false) {
  const def = (!libMode && ctx.defFor?.(inst)) || inst.fpDef; // 基板の端で外形線を切った部品は、切った形のライブラリ（def.silk）
  const bottom = inst.side === 'bottom';
  const F = bottom ? 'B' : 'F';
  const a = -(inst.rot || 0) + (bottom ? 180 : 0);
  const id = (s) => uuidFrom(`${inst.id}:${s}`);
  const out = [];
  const name = ctx.libName ? ctx.libName(def) : safeName(def.kicad || def.name || def.id);
  // 説明（KiCad はライブラリとの照合で説明も比べるので、基板とライブラリで同じにする）
  const descr = `    (descr ${q(`Pocket EDA のフットプリント ${def.name || def.id}${def.kicad ? `（KiCad 公式 ${def.kicad} の寸法）` : def.generated ? '（パッケージ名から生成した推定）' : ''}`)})`;
  if (libMode) {
    out.push(`  (footprint ${q(name)} (version ${KICAD_PCB_VERSION}) (generator pocket_eda) (layer "F.Cu")`);
    out.push(descr);
  } else {
    out.push(`  (footprint ${q(`${FP_LIB}:${name}`)} (layer ${q(`${F}.Cu`)})`);
    out.push(`    (tstamp ${uuidFrom(inst.id)})`);
    out.push(`    (at ${n(toMm(inst.x))} ${n(toMm(inst.y))}${ang(a)})`);
    out.push(descr);
    const sp = ctx.symPath?.(inst);
    if (sp) {
      out.push(`    (property "Sheetfile" ${q(ctx.sheetfile || '')})`);
      out.push('    (property "Sheetname" "")');
    }
    if (inst.lcsc) out.push(`    (property "LCSC" ${q(inst.lcsc)})`);
    out.push(`    (property "PocketEDA_ID" ${q(inst.id)})`);
    if (sp) out.push(`    (path ${q(sp)})`);
  }
  const tht = def.pads.some((p) => p.type === 'tht');
  out.push(`    (attr ${tht ? 'through_hole' : 'smd'}${inst.dnp ? ' exclude_from_pos_files exclude_from_bom' : ''})`);
  // ベタとのつなぎ方を部品ごとに直結にしたもの（IC など。KiCad の部品の「ゾーン接続: ベタ塗り」）
  if (!libMode && inst.zoneConnect === 'solid') out.push('    (zone_connect 2)');
  // 部品番号（シルク）と値（Fab 層）。文字は基板に対して水平（角度 0）
  const rp = refdesPos(inst);
  const rl = toKicadLocal(inst, rp.x, rp.y - rp.size / 2); // refdesPos はベースライン → KiCad は文字の中心
  const sw = strokeWidthFor(rp.size);
  const eff = (size, w) => `(effects (font (size ${n(size)} ${n(size)}) (thickness ${n(w)}))${bottom ? ' (justify mirror)' : ''})`;
  out.push(`    (fp_text reference ${q(inst.ref)} (at ${n(rl.x)} ${n(rl.y)}${ang(0)}) (layer ${q(`${F}.SilkS`)})${inst.hideRef ? ' hide' : ''}`);
  out.push(`      ${eff(rp.size, sw)}`);
  out.push(`      (tstamp ${id('ref')})`);
  out.push('    )');
  out.push(`    (fp_text value ${q(inst.value || def.name || '')} (at 0 0${ang(0)}) (layer ${q(`${F}.Fab`)})`);
  out.push(`      ${eff(0.8, 0.12)}`);
  out.push(`      (tstamp ${id('val')})`);
  out.push('    )');
  // シルクの外形線（パッドにかかる部分は切り取り済み）
  (def.silk || silkSegments(def)).forEach((s, i) => {
    const p = localK(inst, s.a.x, s.a.y), r = localK(inst, s.b.x, s.b.y);
    out.push(`    (fp_line (start ${n(p.x)} ${n(p.y)}) (end ${n(r.x)} ${n(r.y)}) (stroke (width ${n(SILK_LINE_MM)}) (type solid)) (layer ${q(`${F}.SilkS`)}) (tstamp ${id(`silk${i}`)}))`);
  });
  const m = pin1Mark(def);
  if (m) { const c = localK(inst, m.x, m.y); out.push(`    (fp_circle (center ${n(c.x)} ${n(c.y)}) (end ${n(c.x + 0.1)} ${n(c.y)}) (stroke (width 0.2) (type solid)) (fill solid) (layer ${q(`${F}.SilkS`)}) (tstamp ${id('pin1')}))`); }
  // 外形枠（コートヤード）・本体（Fab）
  const rect = (x0, y0, x1, y1, layer, w, key) => {
    const p = localK(inst, x0, y0), r = localK(inst, x1, y1);
    out.push(`    (fp_rect (start ${n(p.x)} ${n(p.y)}) (end ${n(r.x)} ${n(r.y)}) (stroke (width ${n(w)}) (type solid)) (fill none) (layer ${q(layer)}) (tstamp ${id(key)}))`);
  };
  if (def.courtyard) rect(def.courtyard.x0, def.courtyard.y0, def.courtyard.x1, def.courtyard.y1, `${F}.CrtYd`, 0.05, 'crtyd');
  if (def.body) {
    const b = def.body, cx = b.cx || 0, cy = b.cy || 0;
    rect(cx - b.w / 2, cy - b.h / 2, cx + b.w / 2, cy + b.h / 2, `${F}.Fab`, 0.1, 'fab');
  }
  // パッド
  def.pads.forEach((pad, k) => {
    const p = localK(inst, pad.x, pad.y);
    const shape = PAD_SHAPE[pad.shape] || 'rect';
    const cus = pad.ring ? customPad(pad, bottom) : null;
    const pa = ang(a + (bottom ? 1 : -1) * (pad.rot || 0)), size = cus ? `(size ${n(cus.anchor)} ${n(cus.anchor)})` : `(size ${n(pad.w)} ${n(pad.h)})`;
    const net = nets.ref(nets.padName ? nets.padName(inst, pad.num) : null);
    let s;
    if (pad.type === 'tht') {
      const drill = pad.slot ? `(drill oval ${n(pad.slot.w)} ${n(pad.slot.h)})` : `(drill ${n(pad.drill)})`;
      s = `    (pad ${q(pad.num)} thru_hole ${shape} (at ${n(p.x)} ${n(p.y)}${pa}) ${size} ${drill} (layers "*.Cu" "*.Mask")`;
    } else {
      const layers = padLayers(inst, pad, cu);
      const side = layers[0] === 'B.Cu' ? 'B' : 'F';
      s = `    (pad ${q(pad.num)} smd ${shape} (at ${n(p.x)} ${n(p.y)}${pa}) ${size} (layers ${q(`${side}.Cu`)} ${q(`${side}.Paste`)} ${q(`${side}.Mask`)})`;
    }
    if (shape === 'roundrect') s += ` (roundrect_rratio ${n(pad.rr ?? 0.25)})`;
    if (cus) s += cus.prims;
    if (net) s += ` ${net}`;
    // サーマルのスポークの向き: Pocket EDA はパッドの縦横（KiCad の 90°）。縦横がふさがったパッドだけ斜め（45°）
    if (!libMode) s += ` (thermal_bridge_angle ${ctx.spokeAngle?.(inst, pad.num) === 45 ? 45 : 90})`;
    s += ` (tstamp ${id(`pad${k}`)}))`;
    out.push(s);
  });
  // 位置決めの穴（非メッキ。KiCad 公式のフットプリントと同じく部品の中の穴）
  (def.npth || []).forEach((h, k) => {
    const p = localK(inst, h.x, h.y);
    out.push(`    (pad "" np_thru_hole circle (at ${n(p.x)} ${n(p.y)}${ang(a)}) (size ${n(h.d)} ${n(h.d)}) (drill ${n(h.d)}) (layers "*.Cu" "*.Mask") (tstamp ${id(`npth${k}`)}))`);
  });
  // 部品の禁止領域。基板の中では基板の座標、ライブラリでは部品の座標で書く（KiCad の約束）
  (def.keepouts || []).forEach((k, i) => out.push(keepoutSexpr({
    ...k, layers: !libMode && bottom ? k.layers.map((l) => mirrorLayer(l, cu.length)) : k.layers,
    ring: k.polygon.map((p) => (libMode ? p : fpToBoard(inst, p.x, p.y))),
  }, id(`keepout${i}`), '    ')));
  const model = ctx.model?.(name);
  if (model) out.push(`    (model ${q(model)} (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))`);
  out.push('  )');
  return out.join('\n');
}

/** 禁止領域（ルールエリア）。ring は mm */
function keepoutSexpr(k, uuid, ind = '  ') {
  const no = (v) => (v ? 'not_allowed' : 'allowed');
  return [`${ind}(zone (net 0) (net_name "") (layers ${k.layers.map(q).join(' ')}) (tstamp ${uuid})${k.name ? ` (name ${q(k.name)})` : ''} (hatch edge 0.5)`,
    `${ind}  (connect_pads (clearance 0))`, `${ind}  (min_thickness 0.25) (filled_areas_thickness no)`,
    `${ind}  (keepout (tracks ${no(k.tracks)}) (vias ${no(k.vias)}) (pads ${no(k.pads)}) (copperpour ${no(k.pour)}) (footprints ${no(k.parts)}))`,
    `${ind}  (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))`,
    `${ind}  (polygon (pts ${k.ring.map((p) => `(xy ${n(p.x)} ${n(p.y)})`).join(' ')}))`, `${ind})`].join('\n');
}

/** 取付穴（非メッキ）は KiCad では穴だけの部品として置く。ライブラリの名前は穴径ごと */
export const holeName = (h) => `MountingHole_NPTH_${n(toMm(h.drill))}mm${h.keepout ? `_Keepout${n(toMm(h.keepout))}mm` : ''}`;
function holeSexpr(h, i, libMode = false) {
  const d = toMm(h.drill), k = h.keepout ? toMm(h.keepout) : 0;
  const name = holeName(h);
  const descr = `取付穴（非メッキ）${n(d)}mm${k ? `・ネジの頭の範囲 φ${n(k)}mm（銅を置かない）` : ''}`;
  const head = libMode
    ? [`  (footprint ${q(name)} (version ${KICAD_PCB_VERSION}) (generator pocket_eda) (layer "F.Cu")`, `    (descr ${q(descr)})`]
    : [`  (footprint ${q(`${FP_LIB}:${name}`)} (layer "F.Cu")`, `    (tstamp ${uuidFrom(h.id || `hole${i}`)})`, `    (at ${n(toMm(h.x))} ${n(toMm(h.y))})`, `    (descr ${q(descr)})`];
  // ネジの頭の範囲: 部品外形枠（F.CrtYd・B.CrtYd）の円と、全銅層の keepout（配線・ビア・ベタを置かない。KiCad の塗りもこの円を避ける）
  const ring = [];
  if (k) {
    const NSEG = 32, R = k / 2 / Math.cos(Math.PI / NSEG); // 内接させない（外接多角形）
    // 部品の中のゾーンの座標は、.kicad_pcb では基板の座標、.kicad_mod では部品の原点からの座標
    const ox = libMode ? 0 : toMm(h.x), oy = libMode ? 0 : toMm(h.y);
    const pts = Array.from({ length: NSEG }, (_, j) => `(xy ${n(ox + R * Math.cos((2 * Math.PI * j) / NSEG))} ${n(oy + R * Math.sin((2 * Math.PI * j) / NSEG))})`).join(' ');
    for (const L of ['F.CrtYd', 'B.CrtYd']) ring.push(`    (fp_circle (center 0 0) (end ${n(k / 2)} 0) (stroke (width 0.05) (type solid)) (fill none) (layer ${q(L)}) (tstamp ${uuidFrom(`${h.id}:${L}`)}))`);
    ring.push(`    (zone (net 0) (net_name "") (layers "*.Cu") (tstamp ${uuidFrom(`${h.id}:keepout`)}) (hatch edge 0.5)`,
      '      (connect_pads (clearance 0))',
      '      (min_thickness 0.25) (filled_areas_thickness no)',
      '      (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))',
      '      (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))',
      `      (polygon (pts ${pts}))`,
      '    )');
  }
  return [
    ...head,
    '    (attr exclude_from_pos_files exclude_from_bom)',
    `    (fp_text reference ${q(libMode ? 'REF**' : `H${i + 1}`)} (at 0 ${n(-Math.max(d, k) / 2 - 1)}) (layer "F.SilkS") hide (effects (font (size 1 1) (thickness 0.15))) (tstamp ${uuidFrom(`${h.id}:ref`)}))`,
    `    (fp_text value ${q(name)} (at 0 ${n(Math.max(d, k) / 2 + 1)}) (layer "F.Fab") (effects (font (size 1 1) (thickness 0.15))) (tstamp ${uuidFrom(`${h.id}:val`)}))`,
    `    (pad "" np_thru_hole circle (at 0 0) (size ${n(d)} ${n(d)}) (drill ${n(d)}) (layers "*.Cu" "*.Mask") (tstamp ${uuidFrom(`${h.id}:pad`)}))`,
    ...ring,
    '  )',
  ].join('\n');
}

/**
 * .kicad_pcb の本文
 * @param project プロジェクト（pcb と board を持つ）
 * @param opt { version: アプリの版 }
 */
export function kicadPcb(project, opt = {}) {
  const version = opt.version || '';
  const pcb = project.pcb;
  const nCu = pcb.settings?.layers || 2;
  const cu = copperLayers(nCu);
  const R = drcRules(project);
  const fab = project.board?.fab || {};
  // パッドごとのスポークの向き（Pocket EDA のベタの計算で斜めにしたパッド）
  const angles = new Map();
  for (const f of cachedFills(pcb, R).fills.values()) for (const sc of f.spokeCount || []) if (sc.angle === 45) angles.set(`${sc.ref}:${sc.pad}`, 45);
  const ctx = { ...(opt.ctx || {}), spokeAngle: (inst, num) => angles.get(`${inst.ref}:${num}`) };
  const nets = netTable(pcb, ctx.netNames || null);
  const L = [];
  L.push(`(kicad_pcb (version ${KICAD_PCB_VERSION}) (generator pocket_eda)`);
  L.push('');
  L.push(`  (general (thickness ${n(fab.thicknessMm || 1.6)}))`);
  L.push('');
  L.push('  (paper "A4")');
  L.push(`  (title_block (title ${q(project.name)}) (comment 1 ${q(`Pocket EDA ${version} から書き出し`)}))`);
  L.push('');
  L.push(layerTable(nCu));
  L.push('');
  L.push('  (setup');
  L.push(`    (pad_to_mask_clearance ${n(R.maskExpansionMm ?? 0.05)})`);
  L.push(`    (solder_mask_min_width ${n(R.minMaskBridgeMm ?? 0.1)})`);
  L.push('    (pcbplotparams (layerselection 0x00010fc_ffffffff) (plot_on_all_layers_selection 0x0000000_00000000) (outputformat 1) (outputdirectory ""))');
  L.push('  )');
  L.push('');
  L.push('  (net 0 "")');
  nets.list.forEach((name, i) => L.push(`  (net ${i + 1} ${q(name)})`));
  L.push('');
  for (const f of pcb.footprints) L.push(footprintSexpr(f, nets, cu, ctx));
  pcb.holes.forEach((h, i) => L.push(holeSexpr(h, i)));
  L.push('');
  // 基板外形
  const o = pcb.outline;
  if (o.type === 'rect' || !Array.isArray(o.points)) {
    L.push(`  (gr_rect (start ${n(toMm(o.x))} ${n(toMm(o.y))}) (end ${n(toMm(o.x + o.w))} ${n(toMm(o.y + o.h))}) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts") (tstamp ${uuidFrom('outline')}))`);
  } else {
    [o.points, ...(o.cutouts || [])].forEach((r, i) => L.push(`  (gr_poly (pts ${r.map((p) => `(xy ${n(toMm(p.x))} ${n(toMm(p.y))})`).join(' ')}) (stroke (width 0.1) (type solid)) (fill none) (layer "Edge.Cuts") (tstamp ${uuidFrom(i ? `outline-cut-${i}` : 'outline')}))`));
  }
  // 文字
  for (const t of pcb.texts) {
    const size = toMm(t.size), w = t.width ? toMm(t.width) : strokeWidthFor(size);
    const bottom = t.layer === 'B.SilkS';
    L.push(`  (gr_text ${q(t.text)} (at ${n(toMm(t.x))} ${n(toMm(t.y))}${ang(-(t.rot || 0))}) (layer ${q(t.layer || 'F.SilkS')}) (tstamp ${uuidFrom(t.id)})`);
    L.push(`    (effects (font (size ${n(size)} ${n(size)}) (thickness ${n(w)}))${bottom ? ' (justify mirror)' : ''})`);
    L.push('  )');
  }
  L.push('');
  // 配線・ビア
  for (const t of pcb.tracks) {
    if (!cu.includes(t.layer)) continue;
    L.push(`  (segment (start ${n(toMm(t.a.x))} ${n(toMm(t.a.y))}) (end ${n(toMm(t.b.x))} ${n(toMm(t.b.y))}) (width ${n(toMm(t.width))}) (layer ${q(t.layer)}) (net ${nets.num(t.net)}) (tstamp ${uuidFrom(t.id)}))`);
  }
  for (const v of pcb.vias) {
    L.push(`  (via (at ${n(toMm(v.x))} ${n(toMm(v.y))}) (size ${n(toMm(v.diameter))}) (drill ${n(toMm(v.drill))}) (layers "F.Cu" "B.Cu") (net ${nets.num(v.net)}) (tstamp ${uuidFrom(v.id)}))`);
  }
  L.push('');
  // ベタ（アウトラインのみ。塗りは KiCad で作り直す）。Pocket EDA のベタ塗りと同じ間隔・サーマル
  pcb.zones.forEach((z, i) => {
    if (!cu.includes(z.layer) || !Array.isArray(z.polygon) || z.polygon.length < 3) return;
    const clr = Math.max(z.clearance ? toMm(z.clearance) : ZONE_DEFAULTS.clearanceMm, R.minClearanceMm ?? 0, R.minPadClearanceMm ?? 0);
    const gap = z.thermalGap ? toMm(z.thermalGap) : ZONE_DEFAULTS.thermalGapMm;
    const spoke = z.spokeWidth ? toMm(z.spokeWidth) : ZONE_DEFAULTS.spokeWidthMm;
    const minW = z.minWidth ? toMm(z.minWidth) : 0.25;
    const solid = z.padConnection === 'solid';
    L.push(`  (zone (net ${nets.num(z.net)}) (net_name ${q(nets.rename(z.net) || '')}) (layer ${q(z.layer)}) (tstamp ${uuidFrom(z.id || `zone${i}`)}) (hatch edge 0.5)`);
    if (z.priority) L.push(`    (priority ${z.priority})`);
    L.push(`    (connect_pads${solid ? ' yes' : z.padConnection === 'none' ? ' no' : ''} (clearance ${n(clr)}))`);
    L.push(`    (min_thickness ${n(minW)}) (filled_areas_thickness no)`);
    L.push(`    (fill yes (thermal_gap ${n(gap)}) (thermal_bridge_width ${n(spoke)}))`);
    L.push(`    (polygon (pts ${z.polygon.map((p) => `(xy ${n(toMm(p.x))} ${n(toMm(p.y))})`).join(' ')}))`);
    L.push('  )');
  });
  for (const k of pcb.keepouts || []) {
    const layers = k.layers.filter((l) => cu.includes(l));
    if (layers.length) L.push(keepoutSexpr({ ...k, layers, ring: k.polygon.map((p) => ({ x: toMm(p.x), y: toMm(p.y) })) }, uuidFrom(k.id)));
  }
  L.push(')');
  return L.join('\n') + '\n';
}

/** .kicad_pro（設計ルールとネットクラス。KiCad は足りない項目を既定値で補う） */
export function kicadPro(project, baseName) {
  const pcb = project.pcb;
  const R = drcRules(project);
  const s = pcb.settings || {};
  const rules = {
    min_clearance: R.minClearanceMm,
    min_track_width: R.minTrackWidthMm,
    min_via_diameter: R.minViaDiameterMm,
    min_via_annular_width: R.minViaAnnularMm,
    min_through_hole_diameter: Math.min(R.minViaDrillMm, R.minPthDrillMm),
    // 穴どうし（縁から縁）: 同じネットの値。異なるネットの 0.5mm は .kicad_dru のルールで調べる
    min_hole_to_hole: R.minSameNetHoleMm, // ビアどうし。パッドの穴は .kicad_dru
    // 穴と別ネットの銅: Pocket EDA は「ビアの外径＋銅どうしの間隔」で守る（穴の縁からは 間隔＋ランド幅）
    min_hole_clearance: +(R.minClearanceMm + R.minViaAnnularMm).toFixed(3),
    min_copper_edge_clearance: R.boardEdgeClearanceMm,
    min_silk_clearance: 0,
    min_text_height: R.minSilkTextHeightMm,
    min_text_thickness: Math.min(R.minSilkWidthMm, 0.15),
    solder_mask_to_copper_clearance: 0,
    min_microvia_diameter: 0.2,
    min_microvia_drill: 0.1,
    allow_blind_buried_vias: false,
    allow_microvias: false,
    use_height_for_length_calcs: true,
  };
  const pro = {
    board: {
      design_settings: {
        defaults: { board_outline_line_width: 0.1, copper_line_width: 0.2, silk_line_width: 0.12, silk_text_size_h: 1, silk_text_size_v: 1, silk_text_thickness: 0.15, pads: { drill: 0.8, height: 1.6, width: 1.6 } },
        rules,
        track_widths: [0, toMm(s.trackWidth || 250000)],
        via_dimensions: [{ diameter: 0, drill: 0 }, { diameter: toMm(s.viaDiameter || 600000), drill: toMm(s.viaDrill || 300000) }],
        diff_pair_dimensions: [{ gap: 0, via_gap: 0, width: 0 }],
        meta: { version: 2 },
      },
      layer_presets: [],
      viewports: [],
    },
    meta: { filename: `${baseName}.kicad_pro`, version: 1 },
    net_settings: {
      classes: [{
        name: 'Default', clearance: R.minClearanceMm, track_width: toMm(s.trackWidth || 250000),
        via_diameter: toMm(s.viaDiameter || 600000), via_drill: toMm(s.viaDrill || 300000),
        diff_pair_gap: 0.25, diff_pair_via_gap: 0.25, diff_pair_width: 0.2,
        microvia_diameter: 0.3, microvia_drill: 0.1, wire_width: 6, bus_width: 12, line_style: 0,
        pcb_color: 'rgba(0, 0, 0, 0.000)', schematic_color: 'rgba(0, 0, 0, 0.000)',
      }],
      meta: { version: 3 },
      net_colors: null,
    },
    pcbnew: { last_paths: {}, page_layout_descr_file: '' },
  };
  return JSON.stringify(pro, null, 2) + '\n';
}

/** .kicad_dru（KiCad の基本ルールで表せない Pocket EDA のルール） */
export function kicadDru(project) {
  const R = drcRules(project);
  const mm = (v) => `${n(v)}mm`;
  return [
    '(version 1)',
    '',
    '# Pocket EDA の設計ルールのうち、KiCad の「制約」画面の値だけでは表せないもの',
    '',
    '# パッドと配線・ビアの間隔（配線どうしは基本の最小間隔）',
    `(rule "PocketEDA パッド-配線" (constraint clearance (min ${mm(R.minPadClearanceMm)}))`,
    `  (condition "(A.Type == 'Pad' && (B.Type == 'Track' || B.Type == 'Via')) || (B.Type == 'Pad' && (A.Type == 'Track' || A.Type == 'Via'))"))`,
    '',
    '# パッドどうしの間隔（JLCPCB: 異なるネットのパッド 0.15mm）',
    `(rule "PocketEDA パッド-パッド" (constraint clearance (min ${mm(Math.max(R.minClearanceMm, R.minPadToPadMm || 0))}))`,
    `  (condition "A.Type == 'Pad' && B.Type == 'Pad'"))`,
    '',
    '# パッドの穴が関わる穴どうし（縁から縁。JLCPCB: パッドの穴 0.45mm、ビアどうしは基本の値 0.2mm）',
    `(rule "PocketEDA 穴どうし" (constraint hole_to_hole (min ${mm(R.minHoleToHoleMm)}))`,
    `  (condition "A.Type == 'Pad' || B.Type == 'Pad'"))`,
    '',
    '# 内層の銅と基板外形',
    `(rule "PocketEDA 内層と外形" (layer inner) (constraint edge_clearance (min ${mm(Math.max(R.boardEdgeClearanceMm, R.innerEdgeClearanceMm))})))`,
    '',
    '# サーマルでベタにつなぐパッドの、つながるスポークの最小本数',
    `(rule "PocketEDA サーマルのスポーク" (constraint min_resolved_spokes ${R.minThermalSpokes}))`,
    '',
    '# 取付穴（非メッキ）と銅',
    `(rule "PocketEDA 取付穴と銅" (constraint hole_clearance (min ${mm(R.minNpthToCopperMm)}))`,
    `  (condition "A.Pad_Type == 'NPTH, mechanical' || B.Pad_Type == 'NPTH, mechanical'"))`,
    '',
  ].join('\n');
}

/** フットプリントの形の比較用（名前が同じでも形が違えば別のライブラリ部品にする） */
const fpKey = (def) => JSON.stringify([def.pads, def.npth || null, def.body || null, def.courtyard || null, def.silk || null, ...(def.keepouts ? [def.keepouts] : [])]);

/**
 * KiCad 一式（ZIP に入れるファイル）
 *  <名前>/<名前>.kicad_pro・.kicad_pcb・.kicad_sch・.kicad_dru
 *  <名前>/PocketEDA.kicad_sym（シンボル）・PocketEDA.pretty/*.kicad_mod（フットプリント）・PocketEDA.3dshapes/*.wrl（3D モデル）
 *  <名前>/sym-lib-table・fp-lib-table（プロジェクトのライブラリ表。KiCad が自動で読む）
 */
export function kicadFiles(project, { version = '' } = {}) {
  const base = String(project.name).replace(/[\\/:*?"<>|\s]+/g, '_') || 'board';
  const pcb = project.pcb;
  const fab = project.board?.fab || {};
  // フットプリントのライブラリ（基板の部品と、まだ基板に置いていない回路図の部品）
  const lib = new Map(); // 名前 → def
  const nameOf = new Map(); // 形 → 名前
  const libName = (def) => {
    const k = fpKey(def);
    if (nameOf.has(k)) return nameOf.get(k);
    const b = safeName(def.kicad || def.name || def.id) + (def.silk ? '_EdgeCut' : '');
    let nm = b;
    for (let i = 2; lib.has(nm); i++) nm = `${b}_${i}`;
    lib.set(nm, def); nameOf.set(k, nm);
    return nm;
  };
  // 基板の端からはみ出す部品の外形線は、Gerber と同じく基板の内側で切る（切った形を別のライブラリ部品にする。KiCad のライブラリ照合で差が出ない）
  const edgeDef = new Map();
  for (const f of pcb.footprints) {
    const r = boardSilkSegments(pcb, f);
    if (r.clipped) edgeDef.set(f.id, { ...f.fpDef, silk: r.segs });
  }
  const defFor = (inst) => edgeDef.get(inst.id) || inst.fpDef;
  for (const f of pcb.footprints) libName(defFor(f));
  // 回路図とシンボル
  const built = buildSymbols(project);
  const nlById = new Map(built.nl.components.map((c) => [c.compId, c]));
  const instByComp = new Map(pcb.footprints.filter((f) => f.compId).map((f) => [f.compId, f]));
  const fpLibId = (compId) => {
    const inst = instByComp.get(compId);
    const def = (inst && defFor(inst)) || (nlById.get(compId)?.footprint ? getFootprint(nlById.get(compId).footprint) : null);
    return def ? `${FP_LIB}:${libName(def)}` : '';
  };
  const sch = kicadSch(project, built, { projectName: base, fpLibId, version });
  // 3D モデル
  const models = new Map();
  for (const [nm, def] of lib) {
    const w = vrmlModel(def, '', { t: fab.thicknessMm || 1.6, title: nm });
    if (w) models.set(nm, w);
  }
  const sheetComps = new Set(flatSheet(project).components.map((c) => c.id));
  const ctx = {
    libName,
    defFor,
    model: (nm) => (models.has(nm) ? `\${KIPRJMOD}/${FP_LIB}.3dshapes/${nm}.wrl` : null),
    symPath: (inst) => (inst.compId && sheetComps.has(inst.compId) ? `/${sch.symbolUuid(inst.compId)}` : null),
    sheetfile: `${base}.kicad_sch`,
    netNames: kicadNetNames(project, built),
  };
  const pcbText = kicadPcb(project, { version, ctx });
  const files = [
    { name: `${base}/${base}.kicad_pro`, content: kicadPro(project, base) },
    { name: `${base}/${base}.kicad_pcb`, content: pcbText },
    { name: `${base}/${base}.kicad_sch`, content: sch.text },
    { name: `${base}/${base}.kicad_dru`, content: kicadDru(project) },
    { name: `${base}/${SYM_LIB}.kicad_sym`, content: kicadSymLib(built) },
    { name: `${base}/sym-lib-table`, content: `(sym_lib_table\n  (version 7)\n  (lib (name ${q(SYM_LIB)})(type "KiCad")(uri ${q(`\${KIPRJMOD}/${SYM_LIB}.kicad_sym`)})(options "")(descr "Pocket EDA から書き出したシンボル"))\n)\n` },
    { name: `${base}/fp-lib-table`, content: `(fp_lib_table\n  (version 7)\n  (lib (name ${q(FP_LIB)})(type "KiCad")(uri ${q(`\${KIPRJMOD}/${FP_LIB}.pretty`)})(options "")(descr "Pocket EDA から書き出したフットプリント"))\n)\n` },
  ];
  const cu = copperLayers(pcb.settings?.layers || 2);
  const empty = { ref: () => '' };
  for (const [nm, def] of lib) {
    const inst = { id: `lib:${nm}`, ref: 'REF**', value: nm, x: 0, y: 0, rot: 0, side: 'top', fpDef: def, padNets: {} };
    const text = footprintSexpr(inst, empty, cu, ctx, true).replace(/^ {2}/gm, '');
    files.push({ name: `${base}/${FP_LIB}.pretty/${nm}.kicad_mod`, content: text + '\n' });
  }
  for (const h of new Map(pcb.holes.map((x) => [holeName(x), x])).values()) {
    files.push({ name: `${base}/${FP_LIB}.pretty/${holeName(h)}.kicad_mod`, content: holeSexpr({ ...h, id: `lib:${holeName(h)}` }, 0, true).replace(/^ {2}/gm, '') + '\n' });
  }
  for (const [nm, w] of models) files.push({ name: `${base}/${FP_LIB}.3dshapes/${nm}.wrl`, content: w });
  return files;
}
