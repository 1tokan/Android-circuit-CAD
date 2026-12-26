// 2D 形状の距離計算（DRC 用、単位 mm）
// 形状: { type:'cap', a:{x,y}, b:{x,y}, r }  … 線分＋半径（配線・円形パッド・ビア・穴。円は a=b）
//       { type:'poly', pts:[{x,y}...], r? }   … 凸多角形（角形パッド）。r があれば、その半径で角を丸めた形（角丸パッド = 内側の長方形 ＋ 半径 r）。
//         concave: true なら凹んだ形・幅 0 の切れ目のある輪（特殊形状のパッド）。c は代表点（パッドの中心。銅の上）

export function pointSegDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
function segIntersect(a, b, c, d) {
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0)) && d1 !== 0 && d2 !== 0 && d3 !== 0 && d4 !== 0;
}

export function segSegDist(a, b, c, d) {
  if (segIntersect(a, b, c, d)) return 0;
  return Math.min(pointSegDist(a, c, d), pointSegDist(b, c, d), pointSegDist(c, a, b), pointSegDist(d, a, b));
}

export function pointInConvex(p, pts) {
  let sign = 0;
  for (let i = 0; i < pts.length; i++) {
    const c = cross(pts[i], pts[(i + 1) % pts.length], p);
    if (c !== 0) { if (sign === 0) sign = Math.sign(c); else if (Math.sign(c) !== sign) return false; }
  }
  return true;
}

function edges(pts) { return pts.map((p, i) => [p, pts[(i + 1) % pts.length]]); }

const inPoly = (p, s) => (s.concave ? pointInRing(p, s.pts) : pointInConvex(p, s.pts));

function polySegDist(s, a, b) {
  if (inPoly(a, s) || inPoly(b, s)) return 0;
  let m = Infinity;
  for (const [p, q] of edges(s.pts)) m = Math.min(m, segSegDist(p, q, a, b));
  return m;
}

function polyPolyDist(A, B) {
  if (A.pts.some((p) => inPoly(p, B)) || B.pts.some((p) => inPoly(p, A))) return 0;
  let m = Infinity;
  for (const [p, q] of edges(A.pts)) for (const [r, s] of edges(B.pts)) m = Math.min(m, segSegDist(p, q, r, s));
  return m;
}

/** 2形状の隙間（重なっていれば 0 以下） */
export function shapeDist(s, t) {
  const rs = s.r || 0, rt = t.r || 0;
  if (s.type === 'cap' && t.type === 'cap') return segSegDist(s.a, s.b, t.a, t.b) - rs - rt;
  if (s.type === 'poly' && t.type === 'cap') return polySegDist(s, t.a, t.b) - rs - rt;
  if (s.type === 'cap' && t.type === 'poly') return polySegDist(t, s.a, s.b) - rs - rt;
  return polyPolyDist(s, t) - rs - rt;
}

/** 形状と線分（太さ0）の距離 */
export function shapeSegDist(s, a, b) {
  if (s.type === 'cap') return segSegDist(s.a, s.b, a, b) - s.r;
  return polySegDist(s, a, b) - (s.r || 0);
}

export function shapeBox(s) {
  if (s.type === 'cap') return { x0: Math.min(s.a.x, s.b.x) - s.r, y0: Math.min(s.a.y, s.b.y) - s.r, x1: Math.max(s.a.x, s.b.x) + s.r, y1: Math.max(s.a.y, s.b.y) + s.r };
  const xs = s.pts.map((p) => p.x), ys = s.pts.map((p) => p.y), r = s.r || 0;
  return { x0: Math.min(...xs) - r, y0: Math.min(...ys) - r, x1: Math.max(...xs) + r, y1: Math.max(...ys) + r };
}
export function boxesNear(a, b, gap) {
  return a.x0 - gap <= b.x1 && b.x0 - gap <= a.x1 && a.y0 - gap <= b.y1 && b.y0 - gap <= a.y1;
}
export function shapeCenter(s) {
  if (s.c) return s.c;
  const b = shapeBox(s);
  return { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 };
}

// ---- 最も近い位置（DRC の指摘位置に使う） ----
function projOnSeg(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return { x: a.x + t * dx, y: a.y + t * dy };
}
/** 2線分の最近点対の中点（交差していれば交点） */
function segSegNear(a, b, c, d) {
  const den = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
  if (den !== 0) {
    const t = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / den;
    const u = ((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return { p: { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }, d: 0 };
  }
  let best = null;
  for (const [p, s, e] of [[a, c, d], [b, c, d], [c, a, b], [d, a, b]]) {
    const q = projOnSeg(p, s, e);
    const dd = Math.hypot(p.x - q.x, p.y - q.y);
    if (!best || dd < best.d) best = { p: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, d: dd };
  }
  return best;
}
const segsOf = (s) => (s.type === 'cap' ? [[s.a, s.b]] : s.pts.map((p, i) => [p, s.pts[(i + 1) % s.pts.length]]));
/** 2形状がいちばん近づく位置（重なっていればその付近） */
export function nearestPoint(s, t) {
  let best = null;
  for (const [a, b] of segsOf(s)) for (const [c, d] of segsOf(t)) {
    const r = segSegNear(a, b, c, d);
    if (!best || r.d < best.d) best = r;
  }
  return best.p;
}

/** 点が多角形の内側か（頂点は {x,y} でも [x,y] でもよい。偶奇規則） */
export function pointInRing(p, ring) {
  let ins = false;
  const X = (q) => (Array.isArray(q) ? q[0] : q.x), Y = (q) => (Array.isArray(q) ? q[1] : q.y);
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = X(ring[i]), yi = Y(ring[i]), xj = X(ring[j]), yj = Y(ring[j]);
    if ((yi > p.y) !== (yj > p.y) && p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}

// ---- パッドの大きさ・向き ----
// パッドは中心 (x, y)・大きさ w×h。rot（度、部品の rot と同じ向き）があれば中心のまわりに回す。
// shape 'poly' は ring（中心からの外周。回す前）が銅の形で、w×h は ring の外接（中心からずれることがある）
/** パッドの中心から (dx, dy)（回す前）の点 → 部品内の座標 */
export function padPoint(pad, dx, dy) {
  if (!pad.rot) return { x: pad.x + dx, y: pad.y + dy };
  const a = (pad.rot * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return { x: pad.x + dx * c - dy * s, y: pad.y + dx * s + dy * c };
}
/** 回す前の外接長方形（中心から） */
export function padExtent(pad) {
  if (!pad.ring) return { x0: -pad.w / 2, y0: -pad.h / 2, x1: pad.w / 2, y1: pad.h / 2 };
  const xs = pad.ring.map((p) => p.x), ys = pad.ring.map((p) => p.y);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}
/** 部品内の座標での外接長方形 */
export function padBox(pad) {
  const e = padExtent(pad);
  if (!pad.rot) return { x0: pad.x + e.x0, y0: pad.y + e.y0, x1: pad.x + e.x1, y1: pad.y + e.y1 };
  const pts = (pad.ring || [{ x: e.x0, y: e.y0 }, { x: e.x1, y: e.y0 }, { x: e.x1, y: e.y1 }, { x: e.x0, y: e.y1 }]).map((p) => padPoint(pad, p.x, p.y));
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}
/** 中心から外接する範囲までの長さ（どの向きの部品でも、パッドは中心 ± この値に入る。長方形は縦横に置いたとき） */
export function padReach(pad) {
  if (pad.ring) return Math.max(...pad.ring.map((p) => Math.hypot(p.x, p.y)));
  return pad.rot ? Math.hypot(pad.w, pad.h) / 2 : Math.max(pad.w, pad.h) / 2;
}
/** 中心から向き (dx, dy)（回す前）へ進んで、外接長方形を出るまでの長さ */
export function padExit(pad, dx, dy) {
  const e = padExtent(pad);
  return Math.min(dx ? (dx > 0 ? e.x1 : e.x0) / dx : Infinity, dy ? (dy > 0 ? e.y1 : e.y0) / dy : Infinity);
}
