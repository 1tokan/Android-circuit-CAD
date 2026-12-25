// 「動かして試す」の記録（画面なし）: 刻みごとの電圧・電流・電力と、した操作・出た警告。CSV と文章にする。
import { formatValue } from './units.js';

/** 波の最大・最小・平均・実効値・周波数。from から後ろだけ見る。周期が分かれば、その整数倍で平均する */
export function waveStats(t, v, from = 0) {
  const n = t.length; if (n - from < 3) return null;
  let hi = -Infinity, lo = Infinity; for (let k = from; k < n; k++) { if (v[k] > hi) hi = v[k]; if (v[k] < lo) lo = v[k]; }
  // 真ん中を上向きに横切る時刻
  const mid = (hi + lo) / 2, cr = []; if (hi - lo > 1e-6 * Math.max(1e-3, Math.abs(hi), Math.abs(lo)) + Math.abs(hi) * 1e-4) for (let k = from + 1; k < n; k++) if (v[k - 1] < mid && v[k] >= mid) cr.push(k);
  let a = from, b = n - 1, f = 0;
  if (cr.length >= 2) { a = cr[0]; b = cr[cr.length - 1]; const dt = (t[b] - t[a]) / (cr.length - 1); if (cr.every((k, i) => !i || Math.abs(t[k] - t[cr[i - 1]] - dt) < dt * 0.2)) f = 1 / dt; }
  let s1 = 0, s2 = 0; for (let k = a + 1; k <= b; k++) { const d = t[k] - t[k - 1]; s1 += (d * (v[k] + v[k - 1])) / 2; s2 += (d * (v[k] ** 2 + v[k - 1] ** 2)) / 2; }
  const D = t[b] - t[a] || 1; return { hi, lo, avg: s1 / D, rms: Math.sqrt(s2 / D), f };
}

const UNIT = { V: 'V', I: 'A', P: 'W' };
const csvCell = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export class BenchLog {
  /** cells: 覚えておく値の数の上限。超えたら 1 つおきに間引いて続ける（端末のメモリを使い切らない） */
  constructor(cells = 1e6) { this.cells = cells; this.cols = new Map(); this.t = []; this.events = []; this.dt = 0; this.thin = 0; this.mark = 0; this.start = new Date(); }

  /** 操作・警告を 1 行。同じ key が続くとき（つまみを動かしている間）は、最後の 1 行を書き換える */
  event(t, text, key = '', now = Date.now()) {
    const e = this.events[this.events.length - 1];
    if (key && e?.key === key && now - e.at < 2000) { e.t = t; e.text = typeof text === 'function' ? text(e) : text; e.at = now; return; }
    const n = { t, key, at: now }; n.text = typeof text === 'function' ? text(n) : text; this.events.push(n);
    if (this.events.length > 2000) this.events.shift();
  }

  /** 操作した。結果の表は、ここから後ろで出す */
  cut(t) { this.mark = t; }

  /** この時刻を記録するか（間引いた後は間隔を空ける） */
  wants(t) { return !this.t.length || t - this.t[this.t.length - 1] >= this.dt * (1 - 1e-9); }

  /** values: [[列の名前 'V(out)', 値], …] */
  add(t, values) {
    const k = this.t.length; this.t.push(t);
    for (const [name, v] of values) { let c = this.cols.get(name); if (!c) this.cols.set(name, (c = [])); c[k] = v; }
    if (this.t.length * (this.cols.size + 1) > this.cells && this.t.length > 200) {
      this.dt = Math.max(this.dt, (t - this.t[0]) / this.t.length) * 2; this.thin++;
      const keep = this.t.map((_, i) => i).filter((i) => i % 2 === 0);
      for (const [n, c] of this.cols) this.cols.set(n, keep.map((i) => c[i]));
      this.t = keep.map((i) => this.t[i]);
    }
  }

  /** 最後の操作より後の結果 [{ name, unit, hi, lo, avg, rms, f }]。電力は平均だけに意味がある */
  results() {
    let from = this.t.findIndex((x) => x > this.mark); if (from < 0 || this.t.length - from < 3) return [];
    return [...this.cols].flatMap(([name, c]) => { if (c.length < this.t.length || c[from] === undefined) return []; const s = waveStats(this.t, c, from); return s ? [{ name, unit: UNIT[name[0]], ...s }] : []; });
  }

  csv() {
    const cs = [...this.cols], N = (x) => (x === undefined || !Number.isFinite(x) ? '' : String(Number(x.toPrecision(7))));
    // 先頭の BOM は、Excel で文字化けさせないため
    const out = [`\uFEFF${['time[s]', ...cs.map(([n]) => `${n}[${UNIT[n[0]]}]`)].map(csvCell).join(',')}`];
    this.t.forEach((t, k) => out.push([String(Number(t.toPrecision(12))), ...cs.map(([, c]) => N(c[k]))].join(',')));
    return `${out.join('\n')}\n`;
  }

  /** info: { app, name, parts: ['R1 330', …], notes: ['…'], error } */
  text(info) {
    const T = (t) => formatValue(t, 's'), r = this.results(), end = this.t[this.t.length - 1] ?? 0, L = [];
    L.push('Pocket EDA 回路の実行ログ', `版: ${info.app}`, `回路: ${info.name}`, `記録の開始: ${this.start.toLocaleString('ja-JP')}`, `記録: ${T(this.t[0] ?? 0)} 〜 ${T(end)}（回路の中の時間）、${this.t.length} 点${this.thin ? `（長いので ${2 ** this.thin} 分の 1 ほどに間引き。一瞬の尖りは抜けることがある）` : ''}`);
    if (info.error) L.push(`エラー: ${info.error}`);
    L.push('', '■ 操作と警告（回路の中の時間）', ...(this.events.length ? this.events.map((e) => `${T(e.t)}  ${e.text}`) : ['なし']));
    L.push('', `■ 結果（${this.mark > 0 ? `最後の操作 ${T(this.mark)} の後` : '記録の全体'}。動き始めの変化も含む）`);
    if (!r.length) L.push('まだ記録がありません');
    for (const x of r) L.push(x.unit === 'W' ? `${x.name}  平均 ${formatValue(x.avg, 'W')}  最大 ${formatValue(x.hi, 'W')}` : `${x.name}  最大 ${formatValue(x.hi, x.unit)}  最小 ${formatValue(x.lo, x.unit)}  平均 ${formatValue(x.avg, x.unit)}  実効値 ${formatValue(x.rms, x.unit)}${x.f ? `  周波数 ${formatValue(x.f, 'Hz')}` : ''}`);
    if (info.review) L.push('', '■ 審査（○ 良い・△ 確かめる・× 直す・・ 参考）', ...info.review);
    L.push('', '■ 部品（いまの値）', ...info.parts);
    if (info.notes.length) L.push('', '■ 計算の注意', ...info.notes);
    return `${L.join('\n')}\n`;
  }
}

/** 部品の今の様子（操作の記録用）: Map id → { name, text } */
export function partState(drawing) {
  const m = new Map();
  for (const p of drawing.parts) if (p.ref && !p.power) m.set(p.id, { name: p.ref, text: p.kind === 'switch' ? (p.params.state === 'closed' ? '入' : '切') : `${p.value || ''}${p.kind === 'pot' ? `（つまみ ${Math.round((p.params.pos ?? 0.5) * 100)}%）` : ''}` });
  return m;
}
/** 2 つの様子の違いを記録する。@returns 違いがあったか */
export function logChanges(log, t, a, b) {
  let n = 0;
  for (const [id, y] of b) { const x = a.get(id); if (!x) { log.event(t, `${y.name} ${y.text} を足した`); n++; } else if (x.text !== y.text) { log.event(t, (e) => { e.was ??= x.text; return `${y.name}: ${e.was} → ${y.text}`; }, /^[入切]$/.test(y.text) ? '' : `v${id}`); n++; } }
  for (const [id, x] of a) if (!b.has(id)) { log.event(t, `${x.name} ${x.text} を消した`); n++; }
  return n > 0;
}
