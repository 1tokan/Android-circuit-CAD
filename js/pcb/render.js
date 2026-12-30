// PCB の SVG 描画（単位 mm）
import { toMm, boardShape, copperLayers, padHoleLocal, holeSvg, boardHoles, boardKeepouts, padLayers } from './model.js';
import { cornerRadius, silkSegments, pin1Mark, silkTexts } from './shapes.js';

const mm = (q) => ({ x: toMm(q.x), y: toMm(q.y) });

/** 層の CSS クラス（F.Cu→fcu, B.Cu→bcu, In1.Cu→in1） */
export const layerClass = (layer) => (layer === 'F.Cu' ? 'fcu' : layer === 'B.Cu' ? 'bcu' : `in${String(layer).slice(2, 3)}`);

export function padSvg(p, cls) {
  const t = p.rot ? ` transform="rotate(${p.rot} ${p.x} ${p.y})"` : '';
  if (p.ring) return `<path class="${cls}" fill-rule="evenodd"${t} d="M${p.ring.map((q) => `${p.x + q.x} ${p.y + q.y}`).join('L')}Z"/>`;
  const rx = p.shape === 'circle' || p.shape === 'oval' ? Math.min(p.w, p.h) / 2 : p.shape === 'roundrect' ? cornerRadius(p) : 0;
  return `<rect class="${cls}" x="${p.x - p.w / 2}" y="${p.y - p.h / 2}" width="${p.w}" height="${p.h}" rx="${rx}"${t}/>`;
}

function fpTransform(f) {
  return `translate(${toMm(f.x)} ${toMm(f.y)}) rotate(${f.rot || 0})${f.side === 'bottom' ? ' scale(-1 1)' : ''}`;
}

/** フットプリント1個（指定した面の要素だけ） */
function footprintLayer(f, layer, selected, { hidden = new Set(), hl = null } = {}) {
  const side = f.side === 'bottom' ? 'B' : 'F';
  const out = [];
  if (layer === 'Cu') {
    for (const p of [...f.fpDef.pads].sort((a, b) => (b.opp ? 1 : 0) - (a.opp ? 1 : 0))) { // 反対の面のパッドは下に描く
      if (p.type !== 'tht' && padLayers(f, p).every((l) => hidden.has(l))) continue; // 隠した層だけにあるパッド
      const on = hl && f.padNets?.[p.num] === hl ? ' hl' : '';
      const cls = p.type === 'tht' ? 'pad tht' : `pad ${padLayers(f, p)[0] === 'F.Cu' ? 'fcu' : 'bcu'}`;
      out.push(padSvg(p, cls + on));
      if (p.type === 'tht') out.push(holeSvg(padHoleLocal(p), 'drill'));
    }
  } else if (layer === 'Silk') {
    // 本体の外形線はパッドの周囲で切ってある（パッドにシルクを載せない）
    const segs = silkSegments(f.fpDef);
    if (segs.length) out.push(`<path class="silk" d="${segs.map((q) => `M${q.a.x} ${q.a.y}L${q.b.x} ${q.b.y}`).join('')}"/>`);
    const m = pin1Mark(f.fpDef);
    if (m) out.push(`<circle class="silk-dot" cx="${m.x}" cy="${m.y}" r="0.2"/>`);
  }
  return `<g class="fp ${side === 'B' ? 'bottom' : 'top'}${selected ? ' sel' : ''}" transform="${fpTransform(f)}">${out.join('')}</g>`;
}

/**
 * @param opt { selection:Set, conn, activeLayer, show:{ratsnest, silk（'F'・'B' ならその面だけ）, hiddenLayers:Set}, hl: 強調するネット名, preview:{route:[pts], layer, width, rect:{a,b}, cursor} }
 */
export function renderPcb(pcb, { selection = new Set(), conn = null, activeLayer = 'F.Cu', show = {}, hl = null, preview = {} } = {}) {
  const S = { ratsnest: true, silk: true, hiddenLayers: new Set(), ...show };
  const out = [];
  const on = (net) => (hl && net === hl ? ' hl' : '');
  if (hl) out.push('<g class="hl-on">');
  const r = boardShape(pcb);
  // 基板（背景と外形）
  const boardSvg = (cls) => (r.poly ? `<path class="${cls}" fill-rule="evenodd" d="${r.rings.map((ring) => 'M' + ring.map((p) => `${p.x} ${p.y}`).join('L') + 'Z').join('')}"/>`
    : `<rect class="${cls}" x="${r.x0}" y="${r.y0}" width="${r.x1 - r.x0}" height="${r.y1 - r.y0}"/>`);
  out.push(boardSvg('board'));
  const layerGroup = (cu, isActive) => {
    const g = [];
    for (const z of pcb.zones.filter((z) => z.layer === cu)) {
      const cls = `${layerClass(cu)}${selection.has(`z:${z.id}`) ? ' sel' : ''}${on(z.net)}`;
      const f = conn?.fills?.get(z.id);
      if (f) g.push(`<path class="zone-fill ${cls}${conn.fillStale ? ' stale' : ''}" fill-rule="evenodd" d="${f.polygons.map((poly) => poly.map((ring) => 'M' + ring.map(([x, y]) => `${x} ${y}`).join('L') + 'Z').join('')).join('')}"/>`);
      g.push(`<polygon class="zone ${cls}${f ? ' outline-only' : ''}" points="${z.polygon.map((q) => `${toMm(q.x)},${toMm(q.y)}`).join(' ')}"/>`);
    }
    for (const t of pcb.tracks.filter((t) => t.layer === cu)) {
      const a = mm(t.a), b = mm(t.b);
      g.push(`<line class="track ${layerClass(cu)}${selection.has(`t:${t.id}`) ? ' sel' : ''}${on(t.net)}" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke-width="${toMm(t.width)}"/>`);
    }
    return `<g class="cu-layer${isActive ? ' active' : ''}">${g.join('')}</g>`;
  };
  // 作業層を上に描く
  // 作業層以外を裏側から描き、作業層を最後（一番上）に
  const order = [...copperLayers(pcb)].reverse().filter((l) => l !== activeLayer).concat(activeLayer);
  for (const cu of order) if (!S.hiddenLayers.has(cu)) out.push(layerGroup(cu, cu === activeLayer));
  // パッド（面の違うものを先に）
  const fps = [...pcb.footprints].sort((a, b) => ((a.side === 'bottom') === (activeLayer === 'B.Cu') ? 1 : 0) - ((b.side === 'bottom') === (activeLayer === 'B.Cu') ? 1 : 0));
  out.push('<g class="pads">' + fps.map((f) => footprintLayer(f, 'Cu', selection.has(`f:${f.id}`), { hidden: S.hiddenLayers, hl })).join('') + '</g>');
  // 禁止領域（どれかの表示中の層にかかるもの）
  const keep = boardKeepouts(pcb).filter((k) => k.layers.some((l) => !S.hiddenLayers.has(l)));
  if (keep.length) out.push('<g class="keepouts">' + keep.map((k) => `<polygon class="keepout${selection.has(`k:${k.id}`) ? ' sel' : ''}" points="${k.ring.map((q) => `${q.x},${q.y}`).join(' ')}"/>`).join('') + '</g>');
  // ビア・穴
  out.push('<g class="vias">' + pcb.vias.map((v) => `<circle class="via${selection.has(`v:${v.id}`) ? ' sel' : ''}${on(v.net)}" cx="${toMm(v.x)}" cy="${toMm(v.y)}" r="${toMm(v.diameter) / 2}"/><circle class="drill" cx="${toMm(v.x)}" cy="${toMm(v.y)}" r="${toMm(v.drill) / 2}"/>`).join('') + '</g>');
  // 取付穴のネジの頭の範囲（keepout）は破線の円
  out.push('<g class="holes">' + boardHoles(pcb).map((h) => `${h.keepout ? `<circle class="hole-keepout" cx="${toMm(h.x)}" cy="${toMm(h.y)}" r="${toMm(h.keepout) / 2}" fill="none" stroke="#c8c8c8" stroke-width="0.08" stroke-dasharray="0.4 0.3"/>` : ''}<circle class="hole${selection.has(`h:${h.id}`) ? ' sel' : ''}" cx="${toMm(h.x)}" cy="${toMm(h.y)}" r="${toMm(h.drill) / 2}"/>`).join('') + '</g>');
  // シルク
  if (S.silk) {
    const sideOk = (bottom) => S.silk === true || (S.silk === 'B') === bottom;
    out.push('<g class="silk-layer">' + fps.filter((f) => sideOk(f.side === 'bottom')).map((f) => footprintLayer(f, 'Silk', selection.has(`f:${f.id}`))).join(''));
    // 文字は Gerber と同じストロークフォントで描く（見たとおりに製造される）
    for (const t of silkTexts(pcb)) {
      if (!sideOk(t.layer === 'B.SilkS')) continue;
      const sel = selection.has(t.kind === 'refdes' ? `f:${t.id}` : `x:${t.id}`);
      const d = t.strokes.map((st) => 'M' + st.map((p) => `${+p.x.toFixed(4)} ${+p.y.toFixed(4)}`).join('L')).join('');
      out.push(`<path class="silk-stroke ${t.layer === 'B.SilkS' ? 'bottom' : ''}${sel ? ' sel' : ''}" stroke-width="${t.width}" d="${d}"/>`);
    }
    out.push('</g>');
  }
  out.push(boardSvg('edge'));
  // ラッツネスト
  if (S.ratsnest && conn) {
    out.push('<g class="ratsnest">' + conn.ratsnest.map((l) => `<line class="rn${on(l.net)}" x1="${l.a.x}" y1="${l.a.y}" x2="${l.b.x}" y2="${l.b.y}"/>`).join('') + '</g>');
  }
  if (hl) out.push('</g>');
  // プレビュー
  if (preview.route && preview.route.length > 1) {
    out.push(`<polyline class="route-preview ${layerClass(preview.layer)}" points="${preview.route.map((p) => `${p.x},${p.y}`).join(' ')}" stroke-width="${preview.width}"/>`);
  }
  if (preview.routeStart) out.push(`<circle class="route-start" cx="${preview.routeStart.x}" cy="${preview.routeStart.y}" r="0.25"/>`);
  if (preview.rect) {
    const { a, b } = preview.rect;
    out.push(`<rect class="box-select" x="${Math.min(a.x, b.x)}" y="${Math.min(a.y, b.y)}" width="${Math.abs(b.x - a.x)}" height="${Math.abs(b.y - a.y)}"/>`);
  }
  if (preview.measure?.length) {
    const [a, b] = preview.measure, dot = (p) => `<path class="measure" d="M${p.x - 0.5} ${p.y}h1M${p.x} ${p.y - 0.5}v1"/>`;
    out.push(dot(a) + (b ? `${dot(b)}<line class="measure" x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}"/>` : ''));
  }
  if (preview.cursor) out.push(`<path class="cursor" d="M${preview.cursor.x - 0.6} ${preview.cursor.y}h1.2M${preview.cursor.x} ${preview.cursor.y - 0.6}v1.2"/>`);
  return out.join('');
}
