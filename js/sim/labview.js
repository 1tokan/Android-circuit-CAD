// 「波形で設計」の画面: 目的を選ぶ → 値を指で動かす → 回路の絵（電圧の色・電流の点）と波形と判定がすぐ変わる
// 計算と判定は lab.js。ctx: { root, getSetting, setSetting, toSchematic(spec, probes), toast, log, close }
import { GROUPS, RECIPES, recipe, labParams, runLab, autoFix, verdict } from './lab.js';
import { niceTicks, logTicks, valueAt } from './plot.js';
import { formatValue } from './units.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const MARK = { ok: '✓', bad: '✕', warn: '！', info: 'i' };
const LOOP = 7; // 画面の区間を何秒かけて動かすか

// ---------------- 部品の記号（中心が 0,0、横向き。幅 40） ----------------
const SYM = {
  R: '<path d="M-20 0H-14L-11 -6L-6 6L-1 -6L4 6L9 -6L13 0H20"/>',
  C: '<path d="M-20 0H-4M4 0H20M-4 -11V11M4 -11V11"/>',
  L: '<path d="M-20 0a5 5 0 0 1 10 0a5 5 0 0 1 10 0a5 5 0 0 1 10 0a5 5 0 0 1 10 0"/>',
  D: '<path class="fill" d="M-6 -7L6 0L-6 7Z"/><path d="M-10 0H-6M6 0H10M6 -7V7"/>',
  ac: '<path d="M0 -20V-15M0 15V20"/><circle r="15"/><path d="M-8 0q4 -9 8 0t8 0"/>',
  sig: '<path d="M0 -20V-15M0 15V20"/><circle r="15"/><path d="M-9 0q3 -8 6 0t6 0t6 0"/>',
  dc: '<path d="M0 -20V-4M0 4V20M-12 -4H12M-6 4H6"/>',
  load: '<rect x="-20" y="-13" width="40" height="26" rx="5"/>',
  box: '<rect x="-20" y="-12" width="40" height="24" rx="4"/>',
  gate: '<rect x="-20" y="-18" width="40" height="36" rx="4"/>',
  cable: '<rect x="-50" y="-10" width="100" height="20" rx="10"/><path d="M-50 0H50" stroke-dasharray="6 4"/>',
  amp: '<path d="M-18 -14L20 0L-18 14Z"/>', opamp: '<path d="M-30 -24L35 0L-30 24Z"/>',
};
const LAB = { ac: [22, 4, 'start'], sig: [22, 4, 'start'], dc: [18, 4, 'start'], load: [0, 4, 'middle'], box: [0, 4, 'middle'], gate: [0, 4, 'middle'], cable: [0, 24, 'middle'], amp: [0, 26, 'middle'], opamp: [-6, 4, 'middle'] };
function symbol(it) {
  const v = Math.abs(it.v || 0) === 1 && it.type !== 'load', rot = v ? (it.v < 0 ? -90 : 90) : 0;
  const [lx, ly, an] = LAB[it.type] || (v ? (it.type === 'C' && it.x >= 210 ? [-15, 4, 'end'] : [15, 4, 'start']) : [0, 22, 'middle']);
  return `<g class="lab-part${it.id ? ' tap' : ''}" transform="translate(${it.x} ${it.y})"${it.id ? ` data-part="${it.id}"` : ''}${it.cur ? ` data-glow="${esc(it.cur)}"` : ''}><g class="sym" transform="rotate(${rot})">${SYM[it.type]}</g><text x="${lx}" y="${ly}" text-anchor="${an}">${esc(it.label)}</text><rect class="hit" x="-24" y="-22" width="48" height="44"/></g>`;
}
function diagram(items) {
  const wires = items.filter((i) => i.k === 'w');
  return `<svg class="lab-art" viewBox="0 0 335 158" preserveAspectRatio="xMidYMid meet" role="img" aria-label="回路の絵">${wires.map((x) => `<path class="lab-wire" d="${x.d}"/>`).join('')}${wires.map((x) => `<path class="lab-flow" d="${x.d}"/>`).join('')}${items.filter((i) => i.k === 'p').map(symbol).join('')}${items.filter((i) => i.k === 'n').map((x) => `<text class="lab-tag" x="${x.x}" y="${x.y}" text-anchor="${x.anchor}" fill="${x.color}">${esc(x.text)}</text>`).join('')}</svg>`;
}
/** 電圧の色: 0V は灰、プラスは橙、マイナスは青 */
const mix = (a, b, k) => `rgb(${a.map((x, i) => Math.round(x + (b[i] - x) * k)).join(' ')})`;
const voltColor = (v, vmax) => { const k = Math.min(1, Math.sqrt(Math.abs(v) / (vmax || 1))); return mix([92, 107, 127], v >= 0 ? [240, 136, 62] : [91, 156, 245], k); };

// ---------------- 波形 ----------------
const L = 44, PR = 10;
/** 1 段の波形。ghost: 値を変える前の線。x は区間 [t0, t1] */
function scope(panel, t, [t0, t1], width, height, ghost, last) {
  const T = 8, B = last ? 20 : 6, pw = width - L - PR, ph = height - T - B, clip = panel.clip || Infinity;
  const vals = [...(panel.guides || []).map((g) => g[0])];
  const inside = [];
  for (let k = 0; k < t.length; k++) if (t[k] >= t0 && t[k] <= t1) inside.push(k);
  for (const ln of panel.lines) for (const k of inside) vals.push(Math.max(-clip, Math.min(clip, ln.y[k])));
  const r = niceTicks(Math.min(...vals), Math.max(...vals), height > 110 ? 5 : 3);
  const X = (x) => L + ((x - t0) / (t1 - t0)) * pw, Y = (v) => T + ph - ((v - r.lo) / (r.hi - r.lo || 1)) * ph;
  // 1 ドットに最小・最大の 2 点まで間引く
  const path = (xs, ys) => {
    let d = '', px = null, lo, hi, first;
    const flush = () => { if (px != null) d += `${d ? 'L' : 'M'}${px} ${first.toFixed(1)}L${px} ${lo.toFixed(1)}L${px} ${hi.toFixed(1)}`; };
    for (let k = 0; k < xs.length; k++) { if (xs[k] < t0 || xs[k] > t1) continue; const x = Math.round(X(xs[k]) * 2) / 2, y = Math.max(-1e4, Math.min(1e4, Y(ys[k]))); if (x !== px) { flush(); px = x; lo = hi = first = y; } else { lo = Math.min(lo, y); hi = Math.max(hi, y); } }
    flush();
    return d;
  };
  const gl = r.ticks.map((v) => `<line class="plot-grid${v === 0 ? ' zero' : ''}" x1="${L}" x2="${L + pw}" y1="${Y(v)}" y2="${Y(v)}"/><text class="plot-tick" x="${L - 4}" y="${Y(v) + 3.5}" text-anchor="end">${formatValue(v, '', 3)}</text>`).join('');
  const xt = last ? niceTicks(0, t1 - t0, 4).ticks.filter((x) => x <= (t1 - t0) * 0.98).map((x) => `<text class="plot-tick" x="${X(t0 + x)}" y="${height - 6}" text-anchor="middle">${formatValue(x, 's', 3)}</text>`).join('') : '';
  const id = `lc${Math.random().toString(36).slice(2, 8)}`;
  return `<svg class="lab-scope" data-w="${width}" viewBox="0 0 ${width} ${height}" width="100%" height="${height}"><clipPath id="${id}"><rect x="${L}" y="${T - 2}" width="${pw}" height="${ph + 4}"/></clipPath>${gl}${xt}
    <g clip-path="url(#${id})">${(panel.guides || []).map(([v, s]) => `<line class="lab-guide" x1="${L}" x2="${L + pw}" y1="${Y(v)}" y2="${Y(v)}"/><text class="lab-guide-t" x="${L + pw - 3}" y="${Y(v) - 3}" text-anchor="end">${esc(s)}</text>`).join('')}
    ${ghost ? `<path class="lab-before" d="${path(ghost.t, ghost.y)}" stroke="${ghost.color}"/>` : ''}${panel.lines.map((ln) => `<path d="${path(t, ln.y)}" stroke="${ln.color}" class="${ln.dash ? 'dash' : ln.main ? 'main' : ''}"/>`).join('')}</g>
    <line class="lab-head" y1="${T}" y2="${T + ph}" x1="${L}" x2="${L}"/></svg>`;
}
/** 周波数ごとの通りやすさ */
function response(g, marks, width) {
  const H = 130, T = 10, B = 22, pw = width - L - PR, ph = H - T - B, x0 = Math.log10(g.f[0]), x1 = Math.log10(g.f[g.f.length - 1]), top = Math.max(...g.g);
  const X = (f) => L + ((Math.log10(f) - x0) / (x1 - x0)) * pw, Y = (v) => T + ph * (1 - v / top);
  return `<svg class="lab-scope" viewBox="0 0 ${width} ${H}" width="100%" height="${H}">${[0, 0.5, 1].map((k) => `<line class="plot-grid" x1="${L}" x2="${L + pw}" y1="${Y(k * top)}" y2="${Y(k * top)}"/><text class="plot-tick" x="${L - 4}" y="${Y(k * top) + 3.5}" text-anchor="end">${Math.round(k * 100)}%</text>`).join('')}
    ${logTicks(g.f[0], g.f[g.f.length - 1]).map((f) => `<text class="plot-tick" x="${X(f)}" y="${H - 6}" text-anchor="middle">${formatValue(f, '', 3)}</text>`).join('')}<text class="plot-tick" x="${width - 2}" y="${H - 6}" text-anchor="end">Hz</text>
    <path class="main" stroke="#3fb950" d="${g.f.map((f, i) => `${i ? 'L' : 'M'}${X(f).toFixed(1)} ${Y(g.g[i]).toFixed(1)}`).join('')}"/>
    ${marks.map(([f, s, c]) => { const x = X(f), r = x > L + pw - 60; return `<line x1="${x}" x2="${x}" y1="${T}" y2="${T + ph}" stroke="${c}" stroke-dasharray="3 3"/><circle cx="${x}" cy="${Y(g.at(f))}" r="4" fill="${c}"/><text class="lab-guide-t" fill="${c}" x="${x + (r ? -6 : 6)}" y="${T + 10}" text-anchor="${r ? 'end' : 'start'}">${esc(s)}</text>`; }).join('')}</svg>`;
}

export function createLabView(ctx) {
  const st = { id: null, p: null, res: null, saved: {}, part: 't', playing: true, pos: 0, before: null, lastEdit: 0, busy: false, dirty: false, error: '', raf: 0, fixed: null, anim: null };
  const $ = (s) => ctx.root.querySelector(s);
  const rc = () => recipe(st.id);

  async function open() { st.saved = (await ctx.getSetting('lab', {})) || {}; list(); }
  function stop() { cancelAnimationFrame(st.raf); st.raf = 0; }
  /** 戻る。目的の一覧まで戻ったら false（閉じてよい） */
  function back() { if (!st.id) { stop(); return false; } st.id = null; stop(); list(); return true; }

  function list() {
    stop(); st.id = null;
    ctx.root.innerHTML = `<div class="lab"><div class="ai-head"><b>波形で設計</b><button type="button" class="icon-btn" data-act="close" aria-label="閉じる">✕</button></div>
      <div class="lab-body"><p class="note">作りたいものを選び、部品の値を指で動かすと、波形がすぐ変わります。良し悪しと直し方も出ます。</p>
      ${GROUPS.map(([g, title]) => `<h3>${title}</h3><div class="lab-list">${RECIPES.filter((r) => r.group === g).map((r) => `<button type="button" class="lab-item" data-open="${r.id}">${diagram(r.art(labParams(r, st.saved[r.id])))}<span><b>${r.name}</b><small>${r.lead}</small></span></button>`).join('')}</div>`).join('')}</div></div>`;
    ctx.root.scrollTop = 0;
  }

  function openRecipe(id) {
    st.id = id; st.p = labParams(rc(), st.saved[id]); st.res = null; st.before = null; st.part = 't'; st.pos = 0; st.error = ''; st.fixed = null;
    st.playing = !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const r = rc();
    ctx.root.innerHTML = `<div class="lab"><div class="ai-head"><button type="button" class="icon-btn" data-act="list" aria-label="一覧へ戻る">←</button><b>${r.name}</b><button type="button" class="icon-btn" data-act="close" aria-label="閉じる">✕</button></div>
      <div class="lab-main"><div class="lab-stage"><div class="lab-artbox"></div><div class="lab-plots"></div>
        <div class="lab-play"><button type="button" class="icon-btn" data-act="play" aria-label="再生・停止"></button><input type="range" class="lab-scrub" min="0" max="1000" value="0" aria-label="時刻"><button type="button" class="lab-verdict" data-act="checks"></button></div></div>
      <div class="lab-body"><p class="note">${r.lead}</p>
        <div class="lab-params">${r.params.map(paramHtml).join('')}</div>
        <h3>試してみよう</h3><div class="chips">${r.tries.map((x, i) => `<button type="button" class="chip" data-try="${i}">${x[0]}</button>`).join('')}<button type="button" class="chip" data-act="reset">最初の値に戻す</button></div>
        <h3>良し悪しと直し方</h3><div class="lab-checks"></div><div class="lab-metrics"></div><div class="lab-resp"></div>
        ${r.start || r.note ? `<p class="note">${r.note || ''}</p>` : ''}
        ${r.spec ? '<button type="button" class="btn" data-act="schematic">この値で回路図を作る</button><p class="note">新しいプロジェクトとして作ります（今のプロジェクトは変わりません）。負荷や信号源は、試すための代わりの部品です。</p>' : ''}</div></div></div>`;
    ctx.root.scrollTop = 0;
    compute();
  }

  const show = (q) => (q.choice ? q.names[st.p[q.id]] : q.unit === 'm' ? `${st.p[q.id]}m` : formatValue(st.p[q.id], q.unit, 3));
  function paramHtml(q) {
    const head = `<div class="lab-ph"><span>${q.label}</span><output data-out="${q.id}">${esc(show(q))}</output></div>`;
    const body = q.choice ? `<div class="chips">${q.vals.map((v, i) => `<button type="button" class="chip${st.p[q.id] === v ? ' on' : ''}" data-pick="${q.id}" data-i="${i}" aria-pressed="${st.p[q.id] === v}">${esc(q.names[v])}</button>`).join('')}</div>`
      : `<div class="lab-slide"><button type="button" class="icon-btn" data-step="${q.id}" data-d="-1" aria-label="${q.label}を下げる">−</button><input type="range" min="0" max="${q.vals.length - 1}" value="${q.vals.indexOf(st.p[q.id])}" data-range="${q.id}" aria-label="${q.label}" aria-valuetext="${esc(show(q))}"><button type="button" class="icon-btn" data-step="${q.id}" data-d="1" aria-label="${q.label}を上げる">＋</button></div>`;
    return `<div class="lab-param" data-param="${q.id}">${head}${body}${q.hint ? `<small>${q.hint}</small>` : ''}</div>`;
  }
  /** 値を変える。続けて動かしている間は、動かし始めの波形を「変える前」に残す */
  function set(change) {
    if (Object.entries(change).every(([k, v]) => st.p[k] === v)) return;
    const now = Date.now();
    if (st.res && now - st.lastEdit > 1200) st.before = { t: st.res.q.t, lines: st.res.panels.map((x) => x.lines.find((l) => l.main) || x.lines[x.lines.length - 1]), span: st.res.span };
    st.lastEdit = now; st.fixed = null;
    Object.assign(st.p, change);
    syncParams();
    compute();
  }
  function syncParams() {
    for (const q of rc().params) {
      const el = $(`[data-param="${q.id}"]`);
      el.querySelector('output').textContent = show(q);
      if (q.choice) el.querySelectorAll('[data-pick]').forEach((b) => { const on = q.vals[Number(b.dataset.i)] === st.p[q.id]; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
      else { const r = el.querySelector('input'); r.value = q.vals.indexOf(st.p[q.id]); r.setAttribute('aria-valuetext', show(q)); }
    }
    st.saved = { ...st.saved, [st.id]: { ...st.p } };
    clearTimeout(st.saveT); st.saveT = setTimeout(() => ctx.setSetting('lab', st.saved), 400);
  }

  /** 計算。計算中に値が変わったら、終わってから最新の値でもう 1 回 */
  async function compute() {
    if (st.busy) { st.dirty = true; return; }
    st.busy = true;
    do {
      st.dirty = false;
      const id = st.id, p = { ...st.p };
      try { const res = await runLab(recipe(id), p); if (st.id === id) { st.res = res; st.error = ''; } } catch (e) { if (st.id === id) { st.error = e.message || String(e); ctx.log?.('sim', `波形で設計 ${id}: ${st.error} ${JSON.stringify(p)}`); } }
      if (st.id && st.id === id) paint();
      await new Promise((r) => setTimeout(r)); // 指の動きを先に受け取る
    } while (st.dirty && st.id);
    st.busy = false;
  }

  const spanNow = () => (st.part === 'start' && st.res.span.start) || st.res.span.t;
  function paint() {
    const r = rc(), res = st.res;
    $('.lab-artbox').innerHTML = `${diagram(r.art(st.p))}`;
    if (!res) { $('.lab-plots').innerHTML = `<p class="err">計算できませんでした: ${esc(st.error)}</p>`; return; }
    const sp = spanNow(), box = $('.lab-plots'), W = Math.max(280, Math.round(box.clientWidth || 340)), tall = globalThis.innerWidth >= 900 ? 230 : res.panels.length > 1 ? 128 : 158;
    const same = st.before && st.before.span.t[1] === res.span.t[1] && st.before.span.t[0] === res.span.t[0];
    box.innerHTML = `${st.error ? `<p class="err">この値では計算できませんでした（前の波形のままです）: ${esc(st.error)}</p>` : ''}${res.span.start ? `<div class="chips lab-when"><button type="button" class="chip${st.part === 't' ? ' on' : ''}" data-when="t">落ち着いた後</button><button type="button" class="chip${st.part === 'start' ? ' on' : ''}" data-when="start">${r.group === 'power' ? '電源を入れた瞬間' : 'つないだ瞬間'}</button></div>` : ''}${res.panels.map((x, i) => {
      const g = same && st.before.lines[i] ? { t: st.before.t, y: st.before.lines[i].y, color: st.before.lines[i].color } : null;
      return `<div class="lab-legend">${x.lines.map((l, k) => `<span><i style="background:${l.color}"${l.dash ? ' class="dash"' : ''}></i>${esc(l.name)} <b data-v="${i}.${k}"></b></span>`).join('')}${g ? '<span class="muted"><i class="before"></i>変える前</span>' : ''}</div>${scope(x, res.q.t, sp, W, x.small ? 74 : tall, g, i === res.panels.length - 1)}`;
    }).join('')}`;
    // 判定
    const v = verdict(res.checks), nb = res.checks.filter((c) => c.s === 'bad' || c.s === 'warn').length;
    const vb = $('.lab-verdict'); vb.className = `lab-verdict ${v}`; vb.textContent = v === 'ok' ? '✓ 良い状態' : `${MARK[v]} 気になる所 ${nb}`;
    const canFix = res.checks.some((c) => c.fix && c.s !== 'info');
    $('.lab-checks').innerHTML = `${st.fixed ? `<p class="lab-check ok"><b>✓</b><span>おまかせで直しました: ${st.fixed.map(esc).join(' → ')}</span></p>` : ''}${res.checks.map((c, i) => `<div class="lab-check ${c.s}"><b aria-hidden="true">${MARK[c.s]}</b><span>${esc(c.text)}${c.fix ? `<button type="button" class="btn small" data-fix="${i}">${esc(c.label)}</button>` : ''}${c.go ? `<button type="button" class="btn small" data-open="${c.go}">「${recipe(c.go).name}」を開く</button>` : ''}</span></div>`).join('')}${canFix ? '<button type="button" class="btn primary" data-act="auto">おまかせで直す</button>' : ''}`;
    $('.lab-metrics').innerHTML = res.metrics.map(([k, val, c]) => `<div><small>${esc(k)}</small><b${c ? ` style="color:${c}"` : ''}>${esc(val)}</b></div>`).join('');
    $('.lab-resp').innerHTML = res.gain ? `<h3>速さ（周波数）ごとの通りやすさ</h3><p class="note">右ほど速い信号です。線が高い所の信号は通り、低い所の信号は小さくなります。</p>${response(res.gain, r.ac.marks(st.p), W)}` : '';
    prepareAnim();
    drawHead();
    if (!st.raf) st.raf = requestAnimationFrame(tick);
  }

  // ---------------- 動く絵 ----------------
  function prepareAnim() {
    const r = rc(), { q } = st.res, [a, b] = spanNow(), items = r.art(st.p), wires = items.filter((i) => i.k === 'w'), has = new Set();
    const sig = (name) => { const s = r.sum?.[name]; return !s ? [q.y(name)] : typeof s === 'function' ? [s(q, st.p)] : s.map(q.y); };
    const fixed = r.fixed?.(st.p) || {};
    const flows = [...ctx.root.querySelectorAll('.lab-artbox .lab-flow')], lines = [...ctx.root.querySelectorAll('.lab-artbox .lab-wire')];
    let vmax = 0, imax = 0;
    const list2 = wires.map((x, i) => {
      const ys = x.node === '0' || x.node in fixed ? null : q.y(`V(${x.node})`), cs = x.cur ? sig(x.cur[0]) : null;
      vmax = Math.max(vmax, ys ? Math.max(...minmax(q.t, ys, a, b).map(Math.abs)) : Math.abs(fixed[x.node] || 0));
      if (cs && !has.has(x.cur[0])) { has.add(x.cur[0]); imax = Math.max(imax, ...cs.flatMap((c) => minmax(q.t, c, a, b).map(Math.abs))); }
      return { line: lines[i], flow: flows[i], ys, v0: fixed[x.node] || 0, cs, dir: x.cur?.[1] || 1, off: 0 };
    });
    const glow = [...ctx.root.querySelectorAll('.lab-artbox [data-glow]')].map((el) => ({ el, y: q.y(el.dataset.glow) }));
    st.anim = { t: q.t, wires: list2, vmax, imax: imax || 1, glow, a, b, vals: [...ctx.root.querySelectorAll('[data-v]')].map((el) => { const [i, k] = el.dataset.v.split('.').map(Number), pn = st.res.panels[i]; return { el, y: pn.lines[k].y, unit: pn.unit }; }), heads: [...ctx.root.querySelectorAll('.lab-plots .lab-scope')] };
  }
  function minmax(t, y, a, b) { let lo = Infinity, hi = -Infinity; for (let k = 0; k < t.length; k++) if (t[k] >= a && t[k] <= b) { lo = Math.min(lo, y[k]); hi = Math.max(hi, y[k]); } return [lo, hi]; }
  function drawHead(dt = 0) {
    const A = st.anim, x = A.a + (A.b - A.a) * st.pos;
    for (const g of A.wires) {
      g.line.style.stroke = voltColor(g.ys ? valueAt(A.t, g.ys, x) : g.v0, A.vmax);
      if (!g.cs) { g.flow.style.opacity = 0; continue; }
      // 速さは電流の平方根（小さい電流も見えるように）。向きは電流の符号
      const i = (g.cs.reduce((s, c) => s + valueAt(A.t, c, x), 0) * g.dir) / A.imax, k = Math.sign(i) * Math.sqrt(Math.min(1, Math.abs(i)));
      g.off = (g.off - k * dt * 70) % 12;
      g.flow.style.strokeDashoffset = g.off; g.flow.style.opacity = Math.abs(i) < 2e-3 ? 0 : 0.35 + 0.65 * Math.abs(k);
    }
    for (const g of A.glow) g.el.classList.toggle('on', Math.abs(valueAt(A.t, g.y, x)) > A.imax * 0.02);
    for (const v of A.vals) v.el.textContent = formatValue(valueAt(A.t, v.y, x), v.unit, 3);
    for (const s of A.heads) { const h = s.querySelector('.lab-head'), X = L + (Number(s.dataset.w) - L - PR) * st.pos; h.setAttribute('x1', X); h.setAttribute('x2', X); }
    $('.lab-scrub').value = Math.round(st.pos * 1000);
    const pb = $('[data-act="play"]'); if (pb.textContent !== (st.playing ? '⏸' : '▶')) pb.textContent = st.playing ? '⏸' : '▶';
  }
  let prev = 0;
  function tick(now) {
    if (!st.id || ctx.root.hidden || !$('.lab-scrub')) { st.raf = 0; return; }
    const dt = Math.min(0.1, (now - prev) / 1000); prev = now;
    if (st.anim && st.playing) { st.pos = (st.pos + dt / LOOP) % 1; drawHead(dt); }
    st.raf = requestAnimationFrame(tick);
  }

  // ---------------- 操作 ----------------
  ctx.root.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset.range) set({ [t.dataset.range]: rc().params.find((q) => q.id === t.dataset.range).vals[Number(t.value)] });
    else if (t.classList.contains('lab-scrub') && st.anim) { st.playing = false; st.pos = Number(t.value) / 1000; drawHead(); }
  });
  // 波形に触れて時刻を動かす（縦に動かしたときは画面のスクロール）
  const scrub = (e) => { const s = e.target.closest?.('.lab-plots .lab-scope'); if (!s || !st.anim) return; const b = s.getBoundingClientRect(), w = Number(s.dataset.w); st.playing = false; st.pos = Math.max(0, Math.min(1, (((e.clientX - b.left) / b.width) * w - L) / (w - L - PR))); drawHead(); };
  ctx.root.addEventListener('pointerdown', scrub);
  ctx.root.addEventListener('pointermove', (e) => { if (e.buttons) scrub(e); });
  ctx.root.addEventListener('click', async (e) => {
    const b = e.target.closest('button,[data-part]');
    if (!b) return;
    const d = b.dataset, r = st.id && rc();
    if (d.open) return openRecipe(d.open);
    if (d.act === 'close') { stop(); st.id = null; return ctx.close(); }
    if (d.act === 'list') return list();
    if (d.part) { const el = $(`[data-param="${d.part}"]`); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); return; }
    if (d.pick) return set({ [d.pick]: r.params.find((q) => q.id === d.pick).vals[Number(d.i)] });
    if (d.step) { const q = r.params.find((x) => x.id === d.step), i = q.vals.indexOf(st.p[q.id]) + Number(d.d); if (q.vals[i] != null) set({ [q.id]: q.vals[i] }); return; }
    if (d.try) { set({ ...labParams(r), ...r.tries[Number(d.try)][1] }); return; }
    if (d.fix) return set(st.res.checks[Number(d.fix)].fix);
    if (d.when) { st.part = d.when; st.pos = 0; return paint(); }
    if (d.act === 'reset') return set(labParams(r));
    if (d.act === 'play') { st.playing = !st.playing; return st.anim && drawHead(); }
    if (d.act === 'checks') return $('.lab-checks').scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (d.act === 'auto') {
      b.disabled = true;
      const id = st.id;
      try { const z = await autoFix(r, st.p); if (st.id !== id) return; st.lastEdit = 0; set(z.p); st.fixed = z.steps; } catch (err) { b.disabled = false; ctx.toast(`直せませんでした: ${err.message}`, true); }
      return;
    }
    if (d.act === 'schematic') { const s = r.spec(st.p); if (await ctx.toSchematic(s, r.probe)) { stop(); st.id = null; ctx.close(); } }
  });
  return { open, back };
}
