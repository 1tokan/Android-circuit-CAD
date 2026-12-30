// 画面と同じ SVG を、図形の並び（mm）にして取り出す。PDF と PNG の両方がこれを使う（見た目が食い違わない）

/** SVG の path の d → [['M'|'L'|'C'|'Z', …]]（絶対座標。円弧・2 次曲線は 3 次ベジェに） */
export function parsePath(d) {
  const tok = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [];
  const out = [];
  let i = 0, cmd = '', x = 0, y = 0, sx = 0, sy = 0;
  // 円弧の旗は「01」のように続けて書かれることがある
  const num = () => Number(tok[i++]);
  const flag = () => { const t = tok[i]; if (t.length > 1 && /^[01]/.test(t)) { tok[i] = t.slice(1); return Number(t[0]); } i++; return Number(t); };
  while (i < tok.length) {
    if (/[a-zA-Z]/.test(tok[i])) cmd = tok[i++];
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), ox = rel ? x : 0, oy = rel ? y : 0;
    if (C === 'Z') { out.push(['Z']); x = sx; y = sy; continue; }
    if (C === 'M') { x = ox + num(); y = oy + num(); sx = x; sy = y; out.push(['M', x, y]); cmd = rel ? 'l' : 'L'; }
    else if (C === 'L') { x = ox + num(); y = oy + num(); out.push(['L', x, y]); }
    else if (C === 'H') { x = ox + num(); out.push(['L', x, y]); }
    else if (C === 'V') { y = oy + num(); out.push(['L', x, y]); }
    else if (C === 'C') { const p = [0, 0, 0, 0, 0, 0].map((_, k) => num() + (k % 2 ? oy : ox)); out.push(['C', ...p]); [x, y] = p.slice(4); }
    else if (C === 'Q') { const p = [0, 0, 0, 0].map((_, k) => num() + (k % 2 ? oy : ox)); out.push(['C', x + (p[0] - x) * 2 / 3, y + (p[1] - y) * 2 / 3, p[2] + (p[0] - p[2]) * 2 / 3, p[3] + (p[1] - p[3]) * 2 / 3, p[2], p[3]]); [x, y] = p.slice(2); }
    else if (C === 'A') { const r = [num(), num(), num(), flag(), flag(), ox + num(), oy + num()]; out.push(...arc(x, y, ...r)); x = r[5]; y = r[6]; }
    else throw new Error(`path の ${cmd} には対応していません`);
  }
  return out;
}
// SVG 仕様 付録 B.2.4: 端点の書き方 → 中心の書き方
function arc(x1, y1, rx, ry, rot, large, sweep, x2, y2) {
  if (!rx || !ry || (x1 === x2 && y1 === y2)) return [['L', x2, y2]];
  rx = Math.abs(rx); ry = Math.abs(ry);
  const f = rot * Math.PI / 180, c = Math.cos(f), s = Math.sin(f), dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const px = c * dx + s * dy, py = -s * dx + c * dy, L = (px / rx) ** 2 + (py / ry) ** 2;
  if (L > 1) { rx *= Math.sqrt(L); ry *= Math.sqrt(L); }
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px) / (rx * rx * py * py + ry * ry * px * px)));
  const qx = k * rx * py / ry, qy = -k * ry * px / rx, cx = c * qx - s * qy + (x1 + x2) / 2, cy = s * qx + c * qy + (y1 + y2) / 2;
  const a0 = Math.atan2((py - qy) / ry, (px - qx) / rx);
  let da = Math.atan2((-py - qy) / ry, (-px - qx) / rx) - a0;
  if (sweep && da < 0) da += 2 * Math.PI; if (!sweep && da > 0) da -= 2 * Math.PI;
  const m = Math.ceil(Math.abs(da) / (Math.PI / 2) - 1e-9), st = da / m, t = 4 / 3 * Math.tan(st / 4), out = [];
  const pt = (u, v) => [cx + rx * u * c - ry * v * s, cy + rx * u * s + ry * v * c];
  for (let i = 0; i < m; i++) {
    const a = a0 + i * st, b = a + st;
    out.push(['C', ...pt(Math.cos(a) - t * Math.sin(a), Math.sin(a) + t * Math.cos(a)), ...pt(Math.cos(b) + t * Math.sin(b), Math.sin(b) - t * Math.cos(b)), ...(i === m - 1 ? [x2, y2] : pt(Math.cos(b), Math.sin(b)))]);
  }
  return out;
}

const color = (s) => { const m = /^rgba?\(([^)]+)\)/.exec(s); if (!m) return null; const v = m[1].split(/[\s,/]+/).map(Number); return v[3] === 0 ? null : { c: v.slice(0, 3).map(Math.round), a: v[3] ?? 1 }; };

/**
 * 画面に置いた <svg>（width・height は px、viewBox つき）の図形を集める
 * @param k 1px あたりの mm
 */
export function collect(svg, k) {
  const out = [], opa = new Map([[svg, 1]]);
  const opacity = (el) => { if (!opa.has(el)) opa.set(el, opacity(el.parentElement) * Number(getComputedStyle(el).opacity)); return opa.get(el); };
  const A = (el, n) => Number(el.getAttribute(n) || 0);
  for (const el of svg.querySelectorAll('line,rect,circle,path,polyline,polygon,text')) {
    const cs = getComputedStyle(el), m = el.getCTM(), alpha = opacity(el);
    if (!m || cs.display === 'none' || alpha === 0) continue;
    const P = (x, y) => [(m.a * x + m.c * y + m.e) * k, (m.b * x + m.d * y + m.f) * k], sc = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)) * k;
    const fill = el.tagName === 'line' ? null : color(cs.fill);
    if (el.tagName === 'text') {
      const [x, y] = P(A(el, 'x'), A(el, 'y'));
      if (fill && el.textContent) out.push({ text: el.textContent, x, y, size: parseFloat(cs.fontSize) * sc, angle: Math.atan2(m.b, m.a) * 180 / Math.PI, anchor: cs.textAnchor, fill: fill.c, alpha: alpha * fill.a });
      continue;
    }
    const width = parseFloat(cs.strokeWidth) * sc, stroke = width > 0 ? color(cs.stroke) : null;
    if (!fill && !stroke) continue;
    let d;
    if (el.tagName === 'line') d = `M${A(el, 'x1')} ${A(el, 'y1')}L${A(el, 'x2')} ${A(el, 'y2')}`;
    else if (el.tagName === 'circle') { const x = A(el, 'cx'), y = A(el, 'cy'), r = A(el, 'r'); if (!r) continue; d = `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`; }
    else if (el.tagName === 'rect') {
      const x = A(el, 'x'), y = A(el, 'y'), w = A(el, 'width'), h = A(el, 'height'), r = Math.min(A(el, 'rx'), w / 2, h / 2);
      if (!w || !h) continue;
      d = r ? `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z` : `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
    } else if (el.tagName === 'path') d = el.getAttribute('d') || '';
    else d = `M${el.getAttribute('points').trim()}${el.tagName === 'polygon' ? 'Z' : ''}`;
    const cmds = parsePath(d).map(([c, ...v]) => { const r = [c]; for (let i = 0; i < v.length; i += 2) r.push(...P(v[i], v[i + 1])); return r; });
    if (!cmds.length) continue;
    const base = { cmds, evenodd: cs.fillRule === 'evenodd' };
    // 塗りと線で濃さが違うもの（禁止領域など）は分ける
    if (fill) out.push({ ...base, fill: fill.c, stroke: null, alpha: alpha * fill.a * Number(cs.fillOpacity) });
    if (stroke) out.push({ ...base, fill: null, stroke: stroke.c, alpha: alpha * stroke.a, width, dash: cs.strokeDasharray === 'none' ? [] : cs.strokeDasharray.split(/[\s,]+/).map((v) => parseFloat(v) * sc) });
  }
  return out;
}

/** 図形の並びを canvas に描く（s = 1mm あたりの px） */
export function paint(g, items, s) {
  g.lineCap = 'round'; g.lineJoin = 'round';
  const css = (c) => `rgb(${c.join()})`;
  for (const it of items) {
    g.globalAlpha = it.alpha;
    if (it.text !== undefined) {
      g.save(); g.translate(it.x * s, it.y * s); g.rotate((it.angle || 0) * Math.PI / 180);
      g.font = `${it.size * s}px Helvetica, Arial, "Noto Sans JP", sans-serif`; g.textAlign = { middle: 'center', end: 'right' }[it.anchor] || 'left'; g.fillStyle = css(it.fill);
      g.fillText(it.text, 0, 0); g.restore();
      continue;
    }
    g.beginPath();
    for (const [c, ...v] of it.cmds) { const p = v.map((x) => x * s); if (c === 'M') g.moveTo(...p); else if (c === 'L') g.lineTo(...p); else if (c === 'C') g.bezierCurveTo(...p); else g.closePath(); }
    if (it.fill) { g.fillStyle = css(it.fill); g.fill(it.evenodd ? 'evenodd' : 'nonzero'); }
    if (it.stroke) { g.strokeStyle = css(it.stroke); g.lineWidth = it.width * s; g.setLineDash((it.dash || []).map((x) => x * s)); g.stroke(); }
  }
  g.globalAlpha = 1;
}

/** 標準フォントに無い文字の絵（PDF 用）: 濃さだけの画像 */
export function rasterText(text) {
  const em = 96, c = document.createElement('canvas'), g = c.getContext('2d'), font = `${em}px "Noto Sans JP", "Noto Sans CJK JP", sans-serif`;
  g.font = font;
  const adv = g.measureText(text).width, base = Math.ceil(em * 1.05);
  c.width = Math.max(1, Math.ceil(adv) + 4); c.height = Math.ceil(em * 1.4);
  g.font = font; g.fillText(text, 0, base);
  const px = g.getImageData(0, 0, c.width, c.height).data, gray = new Uint8Array(c.width * c.height);
  for (let i = 0; i < gray.length; i++) gray[i] = px[i * 4 + 3];
  return { w: c.width, h: c.height, gray, em, base, adv };
}
