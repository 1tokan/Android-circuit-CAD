// LTspice の .meas・.four・.step（結果から値を取り出す指令と、値を変えて繰り返す指令）
//
// .meas [TRAN|AC|DC|OP|NOISE] 名前 AVG|MAX|MIN|PP|RMS|INTEG 式 [FROM=a] [TO=b]
// .meas … 名前 FIND 式 AT=x | FIND 式 WHEN 式=式 [TD=] [RISE|FALL|CROSS=n|LAST]
// .meas … 名前 DERIV 式 AT=x | WHEN 式=式 …（その x を返す）| PARAM 式（ほかの .meas・.param の名前を使える）
// .meas … 名前 TRIG 式 [VAL=]値 [TD=] [RISE|FALL|CROSS=n] TARG 式 [VAL=]値 …（TARG − TRIG の x の差）
// .four 周波数 [高調波の数=9] [周期の数=1] V(…) …（最後の周期から。THD も）
// .step [lin|dec|oct] param 名前 開始 終了 刻み | param 名前 list 値… | 電源名 … | 部品名 …（Pocket EDA の追加）| temp …

import { compileComplex, compileExpr, ExprError } from './expr.js';
import { parseValue } from './units.js';

export class MeasError extends Error {}

const numv = (t, what) => {
  const v = parseValue(String(t).replace(/^\{|\}$/g, ''), { spice: true });
  if (!Number.isFinite(v)) throw new MeasError(`${what}「${t}」を数として読めません`);
  return v;
};

/** 括弧の外にあるキーワードの位置（大文字小文字は区別しない） */
function topLevel(s, re) {
  const out = [];
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '{') depth++;
    else if (c === ')' || c === '}') depth--;
    if (depth) continue;
    if (i > 0 && !/[\s,]/.test(s[i - 1])) continue;
    const m = s.slice(i).match(re);
    if (m && m.index === 0) out.push({ at: i, kw: m[1].toLowerCase(), len: m[0].length });
  }
  return out;
}

/** 「式=値」の = の位置（== <= >= != は除く、括弧の外） */
function splitEq(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '{') depth++;
    else if (c === ')' || c === '}') depth--;
    else if (!depth && c === '=' && !'<>!='.includes(s[i - 1] || '') && s[i + 1] !== '=') return [s.slice(0, i).trim(), s.slice(i + 1).trim()];
  }
  return [s.trim(), null];
}

/** 交差の指定（RISE=2・FALL=LAST・CROSS=1・TD=1m） */
function crossOpts(s) {
  const o = { dir: 'cross', n: 1, td: 0 };
  const m = s.match(/\b(rise|fall|cross)\s*=\s*(last|\d+)/i);
  if (m) { o.dir = m[1].toLowerCase(); o.n = /last/i.test(m[2]) ? 'last' : Number(m[2]); }
  const td = s.match(/\btd\s*=\s*(\S+)/i);
  if (td) o.td = numv(td[1], 'TD');
  return o;
}

/** .meas の行を読む */
export function parseMeas(line) {
  const m = line.match(/^\.meas(?:ure)?\s+(?:(tran|ac|dc|op|noise|tf)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/i);
  if (!m) throw new MeasError(`.meas の書き方が違います: ${line}`);
  const out = { line, an: (m[1] || '').toLowerCase(), name: m[2], src: m[3].trim() };
  const tail = out.src;
  const first = tail.match(/^([a-z]+)\b\s*([\s\S]*)$/i);
  const kw = first ? first[1].toLowerCase() : '';
  const rest = first ? first[2] : '';
  const cut = (s, keys) => { const k = topLevel(s, new RegExp(`^(${keys})\\b`, 'i')); return k.length ? [s.slice(0, k[0].at).trim(), s.slice(k[0].at)] : [s.trim(), '']; };
  if (['avg', 'max', 'min', 'pp', 'rms', 'integ', 'integral'].includes(kw)) {
    out.kind = kw === 'integral' ? 'integ' : kw;
    const [ex, opts] = cut(rest, 'from|to|trig|targ');
    out.expr = ex;
    const f = opts.match(/\bfrom\s*=\s*(\S+)/i), t = opts.match(/\bto\s*=\s*(\S+)/i);
    if (f) out.from = numv(f[1], 'FROM');
    if (t) out.to = numv(t[1], 'TO');
    if (/\btrig\b/i.test(opts)) Object.assign(out, parseTrigTarg(opts));
  } else if (kw === 'find' || kw === 'deriv' || kw === 'derivative') {
    out.kind = kw === 'find' ? 'find' : 'deriv';
    const [ex, opts] = cut(rest, 'when|at');
    out.expr = ex;
    const at = opts.match(/^at\s*=?\s*(\S+)/i);
    if (at) out.at = numv(at[1], 'AT');
    else if (/^when\b/i.test(opts)) out.when = parseCond(opts.replace(/^when\s*/i, ''));
    else throw new MeasError(`${out.name}: FIND・DERIV には AT=… か WHEN … が要ります`);
  } else if (kw === 'when') {
    out.kind = 'when'; out.when = parseCond(rest);
  } else if (kw === 'param') {
    out.kind = 'param'; out.expr = rest.trim();
  } else if (kw === 'trig') {
    out.kind = 'trigtarg'; Object.assign(out, parseTrigTarg(tail));
  } else {
    // .meas tran x V(out) AT=1m のように FIND を省いた書き方
    const at = tail.match(/^([\s\S]+?)\s+at\s*=\s*(\S+)\s*$/i);
    if (at) { out.kind = 'find'; out.expr = at[1]; out.at = numv(at[2], 'AT'); }
    else throw new MeasError(`${out.name}: 種類 ${kw || tail} は扱えません（AVG MAX MIN PP RMS INTEG FIND DERIV WHEN PARAM TRIG/TARG）`);
  }
  return out;
}

function parseCond(s) {
  // 式=値 [TD=] [RISE=…] … の「式=値」を、TD・RISE などの前で切る
  const k = topLevel(s, /^(td|rise|fall|cross)\s*=/i);
  const body = k.length ? s.slice(0, k[0].at) : s;
  const [lhs, rhs] = splitEq(body);
  if (rhs == null) throw new MeasError(`条件「${s}」に = がありません（例: V(out)=2.5）`);
  return { lhs, rhs, ...crossOpts(k.length ? s.slice(k[0].at) : '') };
}

function parseTrigTarg(s) {
  const k = topLevel(s, /^(trig|targ)\b/i);
  const part = (kw) => { const i = k.findIndex((x) => x.kw === kw); if (i < 0) return null; return s.slice(k[i].at + k[i].len, k[i + 1]?.at ?? s.length).trim(); };
  const one = (p, what) => {
    // LTspice: TRIG を省くと最初から、TARG を省くと最後まで
    if (!p) return { at: what === 'TRIG' ? -Infinity : Infinity };
    // V(x) VAL=1 RISE=1 / V(x)=1 / AT=1m
    const at = p.match(/^at\s*=\s*(\S+)/i);
    if (at) return { at: numv(at[1], 'AT') };
    const kk = topLevel(p, /^(val|td|rise|fall|cross)\s*=/i);
    const head = kk.length ? p.slice(0, kk[0].at) : p;
    let [lhs, rhs] = splitEq(head);
    const val = p.match(/\bval\s*=\s*(\S+)/i);
    if (val) rhs = val[1];
    if (rhs == null) throw new MeasError(`${what}: 値（VAL=…）がありません`);
    return { lhs, rhs, ...crossOpts(kk.length ? p.slice(kk[0].at) : '') };
  };
  return { trig: one(part('trig'), 'TRIG'), targ: one(part('targ'), 'TARG') };
}

// ---------------- 結果の上で計算 ----------------
/**
 * 結果を .meas の計算に使える形に
 * @param r { names, x: [], y: [[]] }（tran: t、dc: 掃引の値、ac: 周波数＋ re/im、noise: f＋ onoise・inoise）
 */
export function dataset(r) {
  if (r.tran) return { kind: 'tran', names: r.names, x: r.tran.t, y: r.tran.y };
  if (r.dc) return { kind: 'dc', names: r.names, x: r.dc.x, y: r.dc.y };
  if (r.ac) return { kind: 'ac', names: r.names, x: r.ac.f, y: r.ac.re, yi: r.ac.im };
  if (r.noise) return { kind: 'noise', names: ['V(onoise)', 'V(inoise)'], x: r.noise.f, y: [r.noise.onoise, r.noise.inoise] };
  if (r.op) return { kind: 'op', names: r.names, x: [0], y: r.op.values.map((v) => [v]) };
  return null;
}

/** 式を点ごとの値の並びにする */
export function series(ds, expr, scope) {
  let c;
  try { c = compileExpr(expr, scope); } catch (e) { throw new MeasError(`式 ${expr}: ${e.message}`); }
  const idx = new Map(ds.names.map((n, i) => [n.toLowerCase(), i]));
  const col = (key) => {
    const i = idx.get(key.toLowerCase());
    if (i == null) throw new MeasError(`信号 ${key} が結果にありません`);
    return i;
  };
  const nodeCol = (n) => (n === '0' || /^gnd$/i.test(n) ? -1 : col(`V(${n})`));
  // 先に列を引いておく（無い名前はここで知らせる）
  const vc = new Map(), ic = new Map();
  for (const d of c.deps) {
    if (d.k === 'v') vc.set(`${d.a}\u0000${d.b}`, [nodeCol(d.a), nodeCol(d.b)]);
    else ic.set(d.name, col(`I(${d.name})`));
  }
  const get = (arr, i, k) => (i < 0 ? 0 : arr[i][k]);
  const out = new Array(ds.x.length);
  for (let k = 0; k < ds.x.length; k++) {
    const env = {
      time: ds.x[k], freq: ds.x[k], param: (n) => scope.params?.get(n),
      v: (a, b) => { const [i, j] = vc.get(`${a}\u0000${b}`); if (ds.kind === 'ac') { const re = get(ds.y, i, k) - get(ds.y, j, k), im = get(ds.yi, i, k) - get(ds.yi, j, k); return Math.hypot(re, im); } return get(ds.y, i, k) - get(ds.y, j, k); },
      i: (n) => { const i = ic.get(n); return ds.kind === 'ac' ? Math.hypot(ds.y[i][k], ds.yi[i][k]) : ds.y[i][k]; },
    };
    if (ds.kind === 'ac') {
      env.cplx = {
        v: (a, b) => { const [i, j] = vc.get(`${a}\u0000${b}`); return [get(ds.y, i, k) - get(ds.y, j, k), get(ds.yi, i, k) - get(ds.yi, j, k)]; },
        i: (n) => { const i = ic.get(n); return [ds.y[i][k], ds.yi[i][k]]; },
      };
    }
    try { out[k] = c.eval(env); } catch (e) { throw new MeasError(e instanceof ExprError ? e.message : String(e.message || e)); }
  }
  return out;
}

/**
 * 式の波形（LTspice の Add Trace）: 結果の信号の並びに「=式」の列を足す。AC は複素数で計算する
 * @returns 誤りの並び [{ expr, message }]
 */
export function addTraces(r, exprs, scope = {}) {
  const errors = [];
  for (const run of r.stepRuns || [r]) {
    const ds = dataset(run);
    if (!ds || ds.kind === 'op' || ds.kind === 'noise') continue;
    for (const expr of exprs) {
      const name = `=${expr}`;
      if (run.names.includes(name)) continue;
      try {
        if (ds.kind !== 'ac') { const y = series(ds, expr, scope); run.names.push(name); (run.tran || run.dc).y.push(y); continue; }
        const c = compileComplex(expr, scope), idx = new Map(ds.names.map((n, i) => [n.toLowerCase(), i]));
        const col = (k) => { const i = idx.get(k.toLowerCase()); if (i == null) throw new MeasError(`信号 ${k} が結果にありません`); return i; };
        const node = (n, k) => { if (n === '0' || /^gnd$/i.test(n)) return [0, 0]; const i = col(`V(${n})`); return [ds.y[i][k], ds.yi[i][k]]; };
        const re = [], im = [];
        ds.x.forEach((f, k) => {
          const v = c.eval({ freq: f, v: (a, b) => { const p = node(a, k), q = node(b, k); return [p[0] - q[0], p[1] - q[1]]; }, i: (n) => { const i = col(`I(${n})`); return [ds.y[i][k], ds.yi[i][k]]; } });
          re.push(v[0]); im.push(v[1]);
        });
        run.names.push(name); run.ac.re.push(re); run.ac.im.push(im);
      } catch (e) { errors.push({ expr, message: e.message }); }
    }
  }
  return errors;
}

const lerp = (x0, x1, y0, y1, x) => (x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0));

/** x での値（直線で補間） */
function valueAtX(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  for (let k = 1; k < xs.length; k++) if (xs[k] >= x) return lerp(xs[k - 1], xs[k], ys[k - 1], ys[k], x);
  return ys[ys.length - 1];
}

/** 値 target を横切る x（RISE・FALL・CROSS の n 番目、LAST） */
function crossing(xs, ys, target, o) {
  const hits = [];
  for (let k = 1; k < xs.length; k++) {
    if (xs[k] < o.td) continue;
    const a = ys[k - 1] - target, b = ys[k] - target;
    if (a === 0 && k > 1) continue;
    const rise = a < 0 && b >= 0, fall = a > 0 && b <= 0;
    if ((o.dir === 'rise' && rise) || (o.dir === 'fall' && fall) || (o.dir === 'cross' && (rise || fall))) hits.push(lerp(ys[k - 1], ys[k], xs[k - 1], xs[k], target));
  }
  if (!hits.length) return NaN;
  return o.n === 'last' ? hits[hits.length - 1] : hits[o.n - 1] ?? NaN;
}

/** 範囲 [a, b] の点（端は補間して足す） */
function windowed(xs, ys, a = -Infinity, b = Infinity) {
  const X = [], Y = [];
  const lo = Math.max(a, xs[0]), hi = Math.min(b, xs[xs.length - 1]);
  if (!(hi >= lo)) return { X, Y };
  X.push(lo); Y.push(valueAtX(xs, ys, lo));
  for (let k = 0; k < xs.length; k++) if (xs[k] > lo && xs[k] < hi) { X.push(xs[k]); Y.push(ys[k]); }
  if (hi > lo) { X.push(hi); Y.push(valueAtX(xs, ys, hi)); }
  return { X, Y };
}
const trapz = (X, Y) => { let s = 0; for (let k = 1; k < X.length; k++) s += ((Y[k] + Y[k - 1]) / 2) * (X[k] - X[k - 1]); return s; };

/**
 * .meas を 1 つ計算する
 * @param scope { params: Map（.param とそれまでの .meas の結果）, funcs }
 * @returns { name, value, x?（その位置）}
 */
export function evalMeas(meas, ds, scope = {}) {
  if (meas.kind === 'param') {
    const c = compileExpr(meas.expr, scope);
    if (c.deps.length) throw new MeasError(`${meas.name}: PARAM の式では V()・I() を使えません`);
    return { name: meas.name, value: c.eval({ param: (n) => scope.params?.get(n) }) };
  }
  if (!ds) throw new MeasError(`${meas.name}: 計算の結果がありません`);
  const xs = ds.x;
  const S = (e) => series(ds, e, scope);
  const condX = (cd) => {
    const lhs = S(cd.lhs);
    let rv;
    try { const c = compileExpr(cd.rhs, scope); rv = c.deps.length ? null : c.eval({ param: (n) => scope.params?.get(n) }); } catch { rv = null; }
    if (rv != null) return crossing(xs, lhs, rv, cd);
    // 右辺も信号: 差が 0 を横切る所
    const rhs = S(cd.rhs);
    return crossing(xs, lhs.map((v, k) => v - rhs[k]), 0, cd);
  };
  switch (meas.kind) {
    case 'find': {
      const y = S(meas.expr);
      const x = meas.at != null ? meas.at : condX(meas.when);
      return { name: meas.name, value: Number.isFinite(x) ? valueAtX(xs, y, x) : NaN, x };
    }
    case 'deriv': {
      const y = S(meas.expr);
      const x = meas.at != null ? meas.at : condX(meas.when);
      if (!Number.isFinite(x) || x < xs[0] || x > xs[xs.length - 1]) return { name: meas.name, value: NaN, x };
      let k = xs.findIndex((t) => t >= x); if (k < 1) k = 1;
      return { name: meas.name, value: (y[k] - y[k - 1]) / (xs[k] - xs[k - 1]), x };
    }
    case 'when': { const x = condX(meas.when); return { name: meas.name, value: x, x }; }
    case 'trigtarg': {
      const one = (t) => (t.at == null ? condX(t) : t.at === -Infinity ? xs[0] : t.at === Infinity ? xs[xs.length - 1] : t.at);
      const a = one(meas.trig), b = one(meas.targ);
      if (!meas.expr) return { name: meas.name, value: b - a };
      meas = { ...meas, from: a, to: b };
    }
    // fallthrough
    default: {
      // AVG などの範囲を TRIG/TARG で決める
      if (meas.trig && meas.targ && meas.kind !== 'trigtarg') {
        const one = (t) => (t.at == null ? condX(t) : t.at === -Infinity ? xs[0] : t.at === Infinity ? xs[xs.length - 1] : t.at);
        meas = { ...meas, from: one(meas.trig), to: one(meas.targ) };
        if (!Number.isFinite(meas.from) || !Number.isFinite(meas.to)) return { name: meas.name, value: NaN };
      }
      const y = S(meas.expr);
      const { X, Y } = windowed(xs, y, meas.from, meas.to);
      if (!X.length) return { name: meas.name, value: NaN };
      const span = X[X.length - 1] - X[0];
      switch (meas.kind) {
        case 'max': { let k = 0; Y.forEach((v, i) => { if (v > Y[k]) k = i; }); return { name: meas.name, value: Y[k], x: X[k] }; }
        case 'min': { let k = 0; Y.forEach((v, i) => { if (v < Y[k]) k = i; }); return { name: meas.name, value: Y[k], x: X[k] }; }
        case 'pp': return { name: meas.name, value: Math.max(...Y) - Math.min(...Y) };
        case 'avg': return { name: meas.name, value: span > 0 ? trapz(X, Y) / span : Y[0] };
        case 'rms': return { name: meas.name, value: span > 0 ? Math.sqrt(trapz(X, Y.map((v) => v * v)) / span) : Math.abs(Y[0]) };
        case 'integ': return { name: meas.name, value: trapz(X, Y) };
        default: throw new MeasError(`${meas.name}: 種類 ${meas.kind}`);
      }
    }
  }
}

/** .meas の並びを順に計算する（後の .meas は前の名前を使える）。解析の種類が合わないものは飛ばす */
export function runMeasures(list, ds, scope = {}) {
  const params = new Map(scope.params || []);
  const out = [];
  for (const m of list) {
    if (m.an && ds && m.an !== ds.kind && m.kind !== 'param') continue;
    try {
      const r = evalMeas(m, ds, { params, funcs: scope.funcs });
      out.push(r);
      if (Number.isFinite(r.value)) params.set(m.name.toLowerCase(), r.value);
    } catch (e) { out.push({ name: m.name, value: NaN, error: e.message }); }
  }
  return out;
}

// ---------------- .four ----------------
/** .four の行 → { freq, nharm, nper, signals } */
export function parseFour(line) {
  const t = line.replace(/^\.four(?:ier)?\s+/i, '').match(/(?:[VI]\([^)]*\)|\S+)/gi) || [];
  if (!t.length) throw new MeasError('.four に周波数がありません');
  const freq = numv(t[0], '.four の周波数');
  const nums = [], signals = [];
  for (const x of t.slice(1)) { if (/^[VI]\(/i.test(x)) signals.push(x); else if (!signals.length) nums.push(x); }
  if (!signals.length) throw new MeasError('.four に信号（V(out) など）がありません');
  return { freq, nharm: nums[0] ? Math.max(1, Math.round(numv(nums[0], '高調波の数'))) : 9, nper: nums[1] ? Math.max(1, Math.round(numv(nums[1], '周期の数'))) : 1, signals };
}

/**
 * 最後の nper 周期のフーリエ係数（LTspice と同じく、等間隔に補間してから）
 * @returns { dc, harm: [{ n, f, mag, phase, norm, nphase }], thd }（thd は %）
 */
export function fourier(t, y, freq, nharm = 9, nper = 1) {
  const T = nper / freq, t1 = t[t.length - 1], t0 = t1 - T;
  if (t0 < t[0] - 1e-15) throw new MeasError(`.four: 計算の時間（${t1 - t[0]}s）が ${nper} 周期（${T}s）より短いです`);
  const M = Math.max(1024, 64 * nharm * nper);
  const ys = new Float64Array(M);
  let k = 0;
  for (let i = 0; i < M; i++) {
    const ti = t0 + (T * i) / M;
    while (k < t.length - 2 && t[k + 1] < ti) k++;
    ys[i] = lerp(t[k], t[k + 1], y[k], y[k + 1], ti);
  }
  let dc = 0;
  for (let i = 0; i < M; i++) dc += ys[i];
  dc /= M;
  const harm = [];
  for (let n = 1; n <= nharm; n++) {
    let a = 0, b = 0;
    const w = (2 * Math.PI * n * nper) / M;
    for (let i = 0; i < M; i++) { a += ys[i] * Math.cos(w * i); b += ys[i] * Math.sin(w * i); }
    a *= 2 / M; b *= 2 / M;
    // 位相は sin を基準（LTspice・ngspice と同じ: 0° = sin）
    harm.push({ n, f: n * freq, mag: Math.hypot(a, b), phase: (Math.atan2(a, b) * 180) / Math.PI });
  }
  const h1 = harm[0];
  for (const h of harm) { h.norm = h1.mag ? h.mag / h1.mag : NaN; h.nphase = h.phase - h1.phase; }
  const thd = h1.mag ? (Math.sqrt(harm.slice(1).reduce((s, h) => s + h.mag * h.mag, 0)) / h1.mag) * 100 : NaN;
  return { dc, harm, thd };
}

// ---------------- .step ----------------
/**
 * .step の行 → { target: { kind: 'param'|'src'|'elem'|'temp', name }, values }
 *   src・elem の別は回路を見て決める（ここでは 'name'）
 */
export function parseStep(line) {
  let t = line.replace(/^\.step\s+/i, '').trim().split(/\s+/);
  let scale = 'lin';
  if (/^(lin|dec|oct)$/i.test(t[0])) { scale = t[0].toLowerCase(); t = t.slice(1); }
  let target;
  if (/^param$/i.test(t[0])) { target = { kind: 'param', name: t[1] }; t = t.slice(2); }
  else if (/^temp$/i.test(t[0])) { target = { kind: 'temp', name: 'temp' }; t = t.slice(1); }
  else {
    // LTspice: .step NPN 2N2222(VAF) 50 100 25（種類 モデル(値)）
    const md = t.slice(0, 2).join(' ').match(/^([a-z]+)\s+([^\s(]+)\(([a-z0-9_]+)\)$/i);
    if (md) { target = { kind: 'model', name: `${md[2]}(${md[3].toUpperCase()})`, model: md[2].toLowerCase(), param: md[3].toUpperCase() }; t = t.slice(2); }
    else if (/\(/.test(t[0])) throw new MeasError(`.step: モデルの値は「.step NPN 2N2222(VAF) 50 100 25」のように種類から書いてください`);
    else { target = { kind: 'name', name: t[0] }; t = t.slice(1); }
  }
  if (!target.name) throw new MeasError(`.step の書き方が違います: ${line}`);
  let values;
  if (/^list$/i.test(t[0])) values = t.slice(1).map((x) => numv(x, '.step の値'));
  else {
    if (t.length < 3) throw new MeasError(`.step: 開始・終了・刻み（dec・oct は 1 区間の点の数）が要ります: ${line}`);
    const [a, b, c] = t.map((x) => numv(x, '.step の値'));
    values = [];
    if (scale === 'lin') {
      if (!(c !== 0) || Math.sign(b - a) * Math.sign(c) < 0) throw new MeasError('.step: 刻みの符号が範囲と合いません');
      for (let i = 0; ; i++) { const v = a + c * i; if ((c > 0 && v > b + Math.abs(c) * 1e-9) || (c < 0 && v < b - Math.abs(c) * 1e-9)) break; values.push(v); if (values.length > 1000) break; }
    } else {
      if (!(a > 0 && b > 0)) throw new MeasError('.step: dec・oct の範囲は 0 より大きくしてください');
      const base = scale === 'dec' ? 10 : 2, per = Math.max(1, Math.round(c));
      const n = Math.floor((Math.log(b / a) / Math.log(base)) * per + 1e-9);
      for (let i = 0; i <= n; i++) values.push(a * Math.pow(base, i / per));
    }
  }
  if (!values.length) throw new MeasError(`.step の値がありません: ${line}`);
  if (values.length > 1000) throw new MeasError('.step の値が多すぎます（1000 まで）');
  return { target, values, line };
}

/** .step の組み合わせ（最初の行が内側。LTspice と同じく 3 つまで） */
export function stepCombos(steps) {
  if (steps.length > 3) throw new MeasError('.step は 3 つまでです');
  let combos = [[]];
  for (const s of steps) combos = s.values.flatMap((v) => combos.map((c) => [...c, { target: s.target, value: v }]));
  // 内側（最初の行）が速く変わるよう、上の flatMap は外側から積んだので並べ替え不要
  if (combos.length > 1000) throw new MeasError(`.step の組み合わせが多すぎます（${combos.length}、1000 まで）`);
  return combos;
}
