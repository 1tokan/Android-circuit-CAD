// 長方形・円・長円で表せないパッド（特殊形状・台形・角落とし・穴からずれた銅）の外周。
// 外周は 1 つの輪 [{x,y}…]（閉じる点は付けない）。中に穴のある形は、幅 0 の切れ目で外周とつなぐ（KiCad・Gerber と同じ表し方）
import pc from '../vendor/polygon-clipping.js';

const r4 = (v) => { const r = Math.round(v * 1e4) / 1e4; return r === 0 ? 0 : r; };
const TOL = 0.002; // 円弧を折れ線にするときの誤差（mm）
const close = (r) => [...r, r[0]];

/** 線分 a-b を半径 r で太らせた形（a=b なら円）。out: true なら外接（間隔を減らさない） */
export function capsuleRing(a, b, r, out = false) {
  const half = Math.max(8, Math.ceil(Math.PI / (2 * Math.acos(Math.max(0, 1 - TOL / Math.max(r, TOL))))));
  const R = out ? r / Math.cos(Math.PI / half / 2) : r, t0 = Math.atan2(b.y - a.y, b.x - a.x) + Math.PI / 2;
  const pts = [];
  for (const [c, s] of [[a, 0], [b, Math.PI]]) for (let i = 0; i <= half; i++) { const t = t0 + s + (Math.PI * i) / half; pts.push([c.x + R * Math.cos(t), c.y + R * Math.sin(t)]); }
  return pts;
}

/** 角ごとに丸め・面取りした長方形。chamfer: { ratio, corners:Set('top_left'…) }（y 下向き） */
export function rectRing(w, h, r = 0, chamfer = null) {
  const m = Math.min(w, h), c = chamfer ? chamfer.ratio * m : 0, out = [];
  // 左上から画面で時計回り。[角の向き, 入ってくる辺の向き, 出ていく辺の向き]
  for (const [name, sx, sy, a0] of [['top_left', -1, -1, Math.PI], ['top_right', 1, -1, -Math.PI / 2], ['bottom_right', 1, 1, 0], ['bottom_left', -1, 1, Math.PI / 2]]) {
    const x = (sx * w) / 2, y = (sy * h) / 2;
    if (c > 0 && chamfer.corners.has(name)) {
      const p = [x, y - sy * c], q = [x - sx * c, y];
      out.push(...(sx * sy > 0 ? [p, q] : [q, p]));
    } else if (r > 0) {
      const n = Math.max(2, Math.ceil(Math.PI / (4 * Math.acos(Math.max(0, 1 - TOL / Math.max(r, TOL))))));
      for (let i = 0; i <= n; i++) { const t = a0 + (Math.PI / 2) * (i / n); out.push([x - sx * r + r * Math.cos(t), y - sy * r + r * Math.sin(t)]); }
    } else out.push([x, y]);
  }
  return out;
}

const area = (r) => { let a = 0; for (let i = 0; i < r.length; i++) { const p = r[i], q = r[(i + 1) % r.length]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };

/** 穴あき多角形 [外周, 穴…]（閉じる点なし）→ 1 つの輪。穴の左端から左へ伸ばして、最初に当たる辺につなぐ */
function fracture(rings) {
  let out = area(rings[0]) < 0 ? rings[0].slice().reverse() : rings[0].slice();
  const holes = rings.slice(1).map((h) => { const r = area(h) > 0 ? h.slice().reverse() : h.slice(); let k = 0; r.forEach((p, i) => { if (p[0] < r[k][0]) k = i; }); return [...r.slice(k), ...r.slice(0, k)]; }).sort((a, b) => a[0][0] - b[0][0]);
  for (const h of holes) {
    const [hx, hy] = h[0];
    let best = null;
    out.forEach((p, i) => {
      const q = out[(i + 1) % out.length];
      if ((p[1] > hy) === (q[1] > hy)) return;
      const x = p[0] + ((q[0] - p[0]) * (hy - p[1])) / (q[1] - p[1]);
      if (x <= hx && (!best || x > best.x)) best = { x, i };
    });
    if (!best) continue;
    const b = [best.x, hy];
    out = [...out.slice(0, best.i + 1), b, ...h, h[0], b, ...out.slice(best.i + 1)];
  }
  return out;
}

/**
 * 図形（[[x,y]…] の輪）の和 → 1 つの輪。離れた形になったときは、中心（0,0）を含む形だけを残す
 * @returns { ring, dropped }（dropped = 捨てた形の数）。形にならなければ null
 */
export function unionRing(rings) {
  // polygon-clipping は、ほとんど重なる辺で失敗することがある。座標を丸めて（10nm → 0.1µm → 1µm）やり直す
  let mp = null;
  for (const k of [1e5, 1e4, 1e3]) try { mp = pc.union(...rings.map((r) => [close(r.map(([x, y]) => [Math.round(x * k) / k, Math.round(y * k) / k]))])); break; } catch { /* 次の丸め */ }
  if (!mp) return null;
  const polys = mp.map((poly) => poly.map((r) => r.slice(0, -1)));
  if (!polys.length) return null;
  const has = (poly) => pc.intersection([poly.map(close)], [[[-1e-3, -1e-3], [1e-3, -1e-3], [1e-3, 1e-3], [-1e-3, 1e-3], [-1e-3, -1e-3]]]).length > 0;
  const main = polys.length === 1 ? polys[0] : polys.find(has) || polys.sort((a, b) => Math.abs(area(b[0])) - Math.abs(area(a[0])))[0];
  const ring = [];
  for (const [x, y] of fracture(main)) { const p = { x: r4(x), y: r4(y) }, l = ring.at(-1); if (!l || l.x !== p.x || l.y !== p.y) ring.push(p); }
  if (ring.length > 1 && ring[0].x === ring.at(-1).x && ring[0].y === ring.at(-1).y) ring.pop();
  return ring.length > 2 ? { ring, dropped: polys.length - 1 } : null;
}

/** 輪を d だけ太らせた形を表す図形の一覧（和をとる前。各要素は閉じた輪）。円弧は外接 */
export function grownRings(pts, d) {
  const out = [close(pts.map((p) => [p.x, p.y]))];
  if (d > 0) pts.forEach((a, i) => { out.push(close(capsuleRing(a, pts[(i + 1) % pts.length], d, true))); });
  return out.map((r) => r.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5])); // 丸めは、和や差の計算の失敗を減らすため
}
/** 輪を d だけ太らせた 1 つの輪（レジストの開口用） */
export const growRing = (pts, d) => (d > 0 ? unionRing(grownRings(pts, d).map((r) => r.slice(0, -1)))?.ring : null) || pts;

/** 凸包 */
export function hullRing(pts) {
  const s = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const cr = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const half = (list) => { const h = []; for (const p of list) { while (h.length > 1 && cr(h.at(-2), h.at(-1), p) <= 0) h.pop(); h.push(p); } h.pop(); return h; };
  return [...half(s), ...half(s.reverse())];
}
