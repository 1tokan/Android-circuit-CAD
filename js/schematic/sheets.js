// 複数のシート（ページ）の扱い（純粋関数）
// ネットリスト・ERC・KiCad 書き出しなどは「全部のシートを縦に並べた 1 枚」（flatSheet）を見る。
// 同じ名前のネットラベル・電源記号は、シートをまたいでつながる（1 枚の中と同じ決まり）。

import { newId } from '../core/project.js';
import { compRect, labelRect, refPrefix, nextRef } from './model.js';

const GAP = 20; // シートの間（格子）。配線どうしが触れない間隔

export const newSheet = (name) => ({ id: newId('sheet'), name, components: [], wires: [], junctions: [], labels: [] });
export const allComps = (project) => project.schematic.sheets.flatMap((s) => s.components);

/** シートにあるものの範囲（空なら null） */
export function sheetBounds(sheet) {
  const r = [...sheet.components.map(compRect), ...(sheet.labels || []).map(labelRect),
    ...sheet.wires.map((w) => ({ x0: Math.min(w.a.x, w.b.x), x1: Math.max(w.a.x, w.b.x), y0: Math.min(w.a.y, w.b.y), y1: Math.max(w.a.y, w.b.y) }))];
  if (!r.length) return null;
  return r.reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) }));
}

/** シートごとの、1 枚に並べたときの縦のずれと、始まりの y */
function layout(sheets) {
  let end = null;
  return sheets.map((s) => {
    const b = sheetBounds(s);
    if (!b) return { dy: 0, top: Infinity };
    const dy = end === null ? 0 : Math.ceil(end + GAP - b.y0);
    end = b.y1 + dy;
    return { dy, top: b.y0 + dy };
  });
}

/** 全部のシートを 1 枚にする（1 枚だけならそのもの）。部品の ID は変わらない */
export function flatSheet(project) {
  const sheets = project.schematic.sheets;
  if (sheets.length === 1) return sheets[0];
  const at = layout(sheets), pick = (k, fn) => sheets.flatMap((s, i) => (s[k] || []).map((o) => fn(o, at[i].dy)));
  const down = (o, dy) => ({ ...o, y: o.y + dy });
  return { id: 'flat', name: '', components: pick('components', down), labels: pick('labels', down), junctions: [],
    wires: pick('wires', (w, dy) => ({ ...w, a: down(w.a, dy), b: down(w.b, dy) })) };
}

/** 1 枚に並べたときの位置 → { index: シートの番号, x, y: そのシートの中の位置 } */
export function locate(project, p) {
  const at = layout(project.schematic.sheets);
  let index = 0;
  at.forEach((a, i) => { if (a.top !== Infinity && p.y >= a.top - GAP / 2) index = i; });
  return { index, x: p.x, y: p.y - at[index].dy };
}

/** 選んだものを別のシートへ移す（部品の ID と番号はそのまま。移す先では、今あるものの下に置く） */
export function moveToSheet(from, to, sel) {
  const part = { components: [], wires: [], labels: [] };
  for (const [k, t] of [['components', 'c'], ['wires', 'w'], ['labels', 'l']]) {
    part[k] = from[k].filter((o) => sel.has(`${t}:${o.id}`));
    from[k] = from[k].filter((o) => !sel.has(`${t}:${o.id}`));
  }
  const b = sheetBounds(part), t = sheetBounds(to);
  if (!b) return false;
  const dy = t ? Math.ceil(t.y1 + 6 - b.y0) : 0, down = (o) => { o.y += dy; };
  part.components.forEach(down); part.labels.forEach(down); part.wires.forEach((w) => { down(w.a); down(w.b); });
  for (const k of ['components', 'wires', 'labels']) to[k].push(...part[k]);
  return true;
}

/** ほかのシートとも重ならない部品番号。prefer が空いていればそれ */
export function freeRef(project, prefer, exceptId = null) {
  const others = allComps(project).filter((c) => c.id !== exceptId);
  return !/\?/.test(prefer) && !others.some((c) => c.ref === prefer) ? prefer : nextRef({ components: others }, refPrefix(prefer.replace('?', '')));
}
