// 図面（回路図・基板）を PDF・PNG にする。画面と同じ描画（renderSheet・renderPcb）を白い紙の色で描き、図形として取り出す
import { renderSheet } from '../schematic/render.js';
import { computeConnectivity } from '../schematic/connectivity.js';
import { sheetBounds } from '../schematic/sheets.js';
import { renderPcb } from '../pcb/render.js';
import { fpBox, boardRect, boardSizeText, copperLayers, layerName, ensurePcb } from '../pcb/model.js';
import { collect, paint, rasterText } from './drawing.js';
import { makePdf } from './pdf.js';
import { esc } from '../core/util.js';

const PAPERS = [[297, 210], [420, 297], [594, 420], [841, 594]]; // A4〜A1（横）
const M = 10, FOOT = 8; // 余白・下の表題の高さ（mm）
const PX = 4; // 図形を取り出すときの 1mm あたりの px（座標は小数なので、細かさには関係しない）
const PNG_PX = 12, PNG_MAX = 8000; // 約 300dpi、長い辺の上限

/** 中身の縦横比に合う用紙。scale が min 以上になる一番小さいもの（どれでも足りなければ一番大きいもの） */
function paperFor(w, h, min) {
  for (const [a, b] of PAPERS) {
    const [pw, ph] = w >= h ? [a, b] : [b, a], s = Math.min((pw - 2 * M) / w, (ph - 2 * M - FOOT) / h);
    if (s >= min || a === PAPERS.at(-1)[0]) return { w: pw, h: ph, s };
  }
  return null;
}

/** markup を用紙の中央に描いて、図形（mm）にする */
function draw(markup, cls, view, page, scale) {
  const w = view.w * scale, h = view.h * scale, x = (page.w - w) / 2, y = M + (page.h - 2 * M - FOOT - h) / 2;
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:-99999px;top:0;';
  box.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${w * PX}" height="${h * PX}" viewBox="${view.x} ${view.y} ${view.w} ${view.h}"><g class="${cls}">${markup}</g></svg>`;
  document.body.append(box);
  try {
    return collect(box.firstElementChild, 1 / PX).map((it) => (it.cmds
      ? { ...it, cmds: it.cmds.map(([c, ...v]) => [c, ...v.map((q, i) => q + (i % 2 ? y : x))]) } : { ...it, x: it.x + x, y: it.y + y }));
  } finally { box.remove(); }
}

function frame(page, left, right) {
  const y = page.h - M, t = (text, x, anchor) => ({ text, x, y: y - 2, size: 3.2, anchor, fill: [40, 40, 40], alpha: 1 });
  return [{ cmds: [['M', M, y - FOOT + 1], ['L', page.w - M, y - FOOT + 1]], fill: null, stroke: [120, 120, 120], width: 0.2, alpha: 1 }, t(left, M, 'start'), t(right, page.w - M, 'end')];
}

/** 回路図: シート 1 枚が 1 ページ（空のシートは除く） */
function schematicPages(project) {
  const sheets = project.schematic.sheets.filter(sheetBounds);
  return sheets.map((s) => {
    const b = sheetBounds(s), pad = 4, view = { x: b.x0 - pad, y: b.y0 - pad, w: b.x1 - b.x0 + 2 * pad, h: b.y1 - b.y0 + 2 * pad };
    const page = paperFor(view.w, view.h, 1), scale = Math.min(page.s, 2.54); // 文字が 1.2mm を下回らない用紙に。小さな図は大きくしすぎない
    const conn = { ...computeConnectivity(s), unconnectedPins: [] };
    return { ...page, name: s.name, items: draw(renderSheet(s, { conn }), 'print-sch', view, page, scale), left: `回路図: ${s.name}` };
  });
}

/** 基板: 組立図（表・裏）と、銅の層ごと。裏の図は裏から見た向き */
function pcbPages(project, conn, actual) {
  const pcb = ensurePcb(project), r = boardRect(pcb), pad = 2;
  if (!pcb.footprints.length && !pcb.tracks.length) return [];
  const view = { x: r.x0 - pad, y: r.y0 - pad, w: r.x1 - r.x0 + 2 * pad, h: r.y1 - r.y0 + 2 * pad };
  const bare = { ...pcb, footprints: pcb.footprints.map((f) => ({ ...f, hideRef: true })), tracks: [], vias: [], zones: [], keepouts: [] }, cu = copperLayers(pcb), hide = (l) => new Set(cu.filter((x) => x !== l));
  const list = [];
  for (const [side, l, label] of [['F', 'F.Cu', '組立図 表'], ['B', 'B.Cu', '組立図 裏（裏から見た図）']]) {
    if (side === 'B' && !pcb.footprints.some((f) => f.side === 'bottom')) continue;
    // 組立図の部品番号は、基板のシルクで隠していても部品の中央に出す（縦長の部品は縦書き、裏は鏡像を打ち消す）
    const refs = pcb.footprints.filter((f) => (f.side === 'bottom') === (side === 'B')).map((f) => {
      const b = fpBox(f), w = b.x1 - b.x0, h = b.y1 - b.y0, tall = h > w * 1.2, size = Math.min(1.2, (tall ? h : w) / (f.ref.length * 0.6), (tall ? w : h) * 0.8);
      return `<g transform="translate(${(b.x0 + b.x1) / 2} ${(b.y0 + b.y1) / 2})${side === 'B' ? ' scale(-1 1)' : ''}${tall ? ' rotate(-90)' : ''}"><text class="aref" x="0" y="${size * 0.35}" font-size="${size}">${esc(f.ref)}</text></g>`;
    }).join('');
    list.push({ name: side === 'F' ? 'assembly-top' : 'assembly-bottom', label, back: side === 'B', cls: 'print-pcb assembly', svg: renderPcb(bare, { activeLayer: l, show: { hiddenLayers: hide(l), silk: side } }) + refs });
  }
  for (const l of cu) {
    const silk = l === 'F.Cu' ? 'F' : l === 'B.Cu' ? 'B' : false;
    list.push({ name: l.replace('.', '_'), label: `${layerName(l)}（${l}）${l === 'B.Cu' ? '裏から見た図' : ''}`, back: l === 'B.Cu', cls: 'print-pcb', svg: renderPcb({ ...pcb, keepouts: [] }, { conn, activeLayer: l, show: { hiddenLayers: hide(l), silk, ratsnest: false } }) });
  }
  const page = paperFor(view.w, view.h, actual ? 1 : 0), scale = actual && page.s >= 1 ? 1 : page.s;
  const note = scale === 1 ? '原寸（印刷は「実際のサイズ」100% で）' : `${scale.toFixed(2)} 倍`;
  return list.map((q) => ({ ...page, name: q.name, left: `${q.label}　${boardSizeText(pcb)}　${note}`,
    items: draw(q.back ? `<g transform="translate(${r.x0 + r.x1} 0) scale(-1 1)">${q.svg}</g>` : q.svg, q.cls, view, page, scale) }));
}

/**
 * @param opt { sch, pcb（bool: 入れるもの）, actual（基板を原寸に）, conn（ベタの塗りを含む接続）, base（ファイル名の頭）, format: 'pdf' | 'png', date }
 * @returns Promise<[{ name, data: Uint8Array, type }]>（描くものが無ければ空）
 */
export async function printFiles(project, { sch = true, pcb = true, actual = false, conn = null, base = 'drawing', format = 'pdf', date = '' } = {}) {
  const pages = [...(sch ? schematicPages(project) : []), ...(pcb ? pcbPages(project, conn, actual) : [])];
  pages.forEach((p, i) => p.items.push(...frame(p, `${project.name}　${p.left}`, `${date}　${i + 1} / ${pages.length}`)));
  if (!pages.length) return [];
  if (format === 'pdf') return [{ name: `${base}.pdf`, data: await makePdf(pages, { title: project.name, rasterText }), type: 'application/pdf' }];
  const out = [];
  for (const [i, p] of pages.entries()) {
    const s = Math.min(PNG_PX, PNG_MAX / Math.max(p.w, p.h)), c = document.createElement('canvas');
    c.width = Math.round(p.w * s); c.height = Math.round(p.h * s);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    paint(g, p.items, s);
    const blob = await new Promise((r) => { c.toBlob(r, 'image/png'); });
    if (!blob) throw new Error('画像が大きすぎて作れませんでした。PDF をお使いください');
    out.push({ name: `${base}-${i + 1}-${/^[\w-]+$/.test(p.name) ? p.name : 'sheet'}.png`, data: new Uint8Array(await blob.arrayBuffer()), type: 'image/png' });
    c.width = 0; // メモリを早く返す
  }
  return out;
}
