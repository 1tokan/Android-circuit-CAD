// 選んだものをそろえる・等間隔に並べる（回路図・PCB 共通の計算）

export const ALIGN_MODES = [
  ['left', '左にそろえる'], ['hcenter', '左右の中心をそろえる（縦 1 列）'], ['right', '右にそろえる'],
  ['top', '上にそろえる'], ['vcenter', '上下の中心をそろえる（横 1 列）'], ['bottom', '下にそろえる'],
  ['hdist', '横に等間隔（3 個以上）'], ['vdist', '縦に等間隔（3 個以上）'],
];

/**
 * @param boxes [{ id, x0, y0, x1, y1 }]
 * @returns Map(id → { dx, dy })
 */
export function alignMoves(boxes, mode) {
  const out = new Map(boxes.map((b) => [b.id, { dx: 0, dy: 0 }]));
  if (boxes.length < 2) return out;
  const h = ['left', 'hcenter', 'right', 'hdist'].includes(mode), [a, b, d] = h ? ['x0', 'x1', 'dx'] : ['y0', 'y1', 'dy'];
  const lo = Math.min(...boxes.map((q) => q[a])), hi = Math.max(...boxes.map((q) => q[b]));
  if (mode === 'hdist' || mode === 'vdist') {
    // 両端は動かさず、すき間を同じにする
    const s = [...boxes].sort((p, q) => (p[a] + p[b]) - (q[a] + q[b]));
    const first = s[0], last = s[s.length - 1];
    const gap = (last[a] - first[b] - s.slice(1, -1).reduce((t, q) => t + q[b] - q[a], 0)) / (s.length - 1);
    let at = first[b] + gap;
    for (const q of s.slice(1, -1)) { out.get(q.id)[d] = at - q[a]; at += q[b] - q[a] + gap; }
    return out;
  }
  for (const q of boxes) out.get(q.id)[d] = mode === 'left' || mode === 'top' ? lo - q[a] : mode === 'right' || mode === 'bottom' ? hi - q[b] : (lo + hi) / 2 - (q[a] + q[b]) / 2;
  return out;
}
