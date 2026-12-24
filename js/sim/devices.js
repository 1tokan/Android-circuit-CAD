// 計算の前の下ごしらえ: 温度でモデルの値を直し、LTspice の素子を engine の基本の素子（R C L V I E G B D M T）に展開する
//  J（JFET）→ 二乗則の MOSFET ＋ ゲートの接合 2 つ、LP（Laplace）→ 積分器の列、B の ddt()・idt()・delay() → インダクタ・容量・遅延線、
//  Q の RB・RC・RE → 直列抵抗、A（論理）→ 出力の容量だけを足す（中身は engine が時刻ごとに決める）
// 展開で足した素子は internal（結果の一覧に出さない）、ノード名は # を含む
import { printExpr } from './expr.js';

const K_Q = 8.617333262e-5, T0 = 273.15, KB_REF = 300.15;
const has = (v) => Number.isFinite(v) && v > 0;

/** モデルの値を温度 T [℃] に直す（SPICE の式。Tnom の値はそのまま） */
export function modelAt(type, m, T, tnom = 27) {
  tnom = m.TNOM ?? tnom;
  if (!m || T === tnom) return m;
  const t = T + T0, t0 = tnom + T0, ratio = t / t0, vt = K_Q * t, dT = t - t0;
  if (type === 'D') {
    if (m.RON !== undefined || m.VFWD !== undefined) return m;
    return { ...m, IS: (m.IS ?? 1e-14) * Math.exp(((ratio - 1) * (m.EG ?? 1.11)) / ((m.N || 1) * vt) + ((m.XTI ?? 3) / (m.N || 1)) * Math.log(ratio)) };
  }
  if (type === 'Q') {
    const fl = ((ratio - 1) * (m.EG ?? 1.11)) / vt + (m.XTI ?? 3) * Math.log(ratio), bf = Math.pow(ratio, m.XTB ?? 0);
    const o = { ...m, IS: (m.IS ?? 1e-16) * Math.exp(fl), BF: (m.BF ?? 100) * bf, BR: (m.BR ?? 1) * bf };
    if (m.ISE) o.ISE = (m.ISE * Math.exp(fl / (m.NE ?? 1.5))) / bf;
    if (m.ISC) o.ISC = (m.ISC * Math.exp(fl / (m.NC ?? 2))) / bf;
    return o;
  }
  if (type === 'J') return { ...m, VTO: (m.VTO ?? -2) + (m.VTOTC ?? 0) * dT, BETA: (m.BETA ?? 1e-4) * Math.pow(1.01, (m.BETATCE ?? 0) * dT), IS: (m.IS ?? 1e-14) * Math.exp(((ratio - 1) * 1.11) / vt) };
  if (type === 'M') {
    // mos1temp（ngspice）: 移動度 T^-1.5、しきい値はバンドギャップと表面電位の変化から
    const eg = (x) => 1.16 - (7.02e-4 * x * x) / (x + 1108);
    const pbf = (x) => { const v = K_Q * x; return -2 * v * (1.5 * Math.log(x / KB_REF) + (-eg(x) / (2 * v) + 1.1150877 / (2 * K_Q * KB_REF))); };
    const phi = m.PHI ?? 0.6, tphi = (t / KB_REF) * ((phi - pbf(t0)) / (t0 / KB_REF)) + pbf(t);
    const sg = m.type === 'pmos' ? -1 : 1;
    return { ...m, KP: (m.KP ?? 2e-5) / Math.pow(ratio, 1.5), VTO: (m.VTO ?? sg) + 0.5 * (eg(t0) - eg(t)) + sg * 0.5 * (tphi - phi), IS: (m.IS ?? 1e-14) * Math.exp(eg(t0) / (K_Q * t0) - eg(t) / vt) };
  }
  return m;
}

/** H(s) = num(s)/den(s)·e^{−delay·s} を状態の列に（素子の並びを返す）。係数は s の次数の低い順 */
function laplace(e, sub) {
  const den = e.den.slice(), nm = e.num.slice();
  while (den.length > 1 && !den[den.length - 1]) den.pop();
  while (nm.length > 1 && !nm[nm.length - 1]) nm.pop();
  const n = den.length - 1, dn = den[n];
  if (!dn) throw new Error(`${e.name}: Laplace の分母が 0 です`);
  if (nm.length - 1 > n) throw new Error(`${e.name}: Laplace の分子の次数が分母より大きいので計算できません（微分になる）`);
  // 時間の目盛り w0 をそろえる（s = w0·p）
  let w0 = 1;
  if (n) {
    const k = den.findIndex((x) => x !== 0);
    w0 = k < n ? Math.pow(Math.abs(den[k] / dn), 1 / (n - k)) : Math.max(1e-3, Math.pow(Math.abs((nm[0] || dn) / dn), 1 / n));
  }
  const sc = (c, i) => (c || 0) * Math.pow(w0, i - n) / dn;
  const d = den.map(sc), a = den.map((_, i) => sc(nm[i], i));
  const x = (i) => `${e.name}#x${i}`, out = [], [p, q, cp, cm] = e.n;
  for (let i = 0; i < n; i++) {
    sub(out, { type: 'C', name: `${x(i)}c`, n: [x(i), '0'], value: 1 / w0 });
    if (i < n - 1) sub(out, { type: 'G', name: `${x(i)}g`, n: ['0', x(i), x(i + 1), '0'], gm: 1 });
    else {
      sub(out, { type: 'G', name: `${x(i)}u`, n: ['0', x(i), cp, cm], gm: 1 });
      for (let k = 0; k < n; k++) if (d[k]) sub(out, { type: 'G', name: `${x(i)}d${k}`, n: [x(i), '0', x(k), '0'], gm: d[k] });
    }
  }
  const y = `${e.name}#y`;
  sub(out, { type: 'R', name: `${y}r`, n: [y, '0'], value: 1, quiet: true });
  if (a[n]) sub(out, { type: 'G', name: `${y}u`, n: ['0', y, cp, cm], gm: a[n] });
  for (let k = 0; k < n; k++) { const g = a[k] - a[n] * d[k]; if (g) sub(out, { type: 'G', name: `${y}${k}`, n: ['0', y, x(k), '0'], gm: g }); }
  let yy = y;
  if (e.delay > 0) {
    // 整合した遅延線（入力は電圧源で押す。出力側 1Ω で反射しない）
    sub(out, { type: 'E', name: `${y}e`, n: [`${y}a`, '0', y, '0'], gain: 1 });
    sub(out, { type: 'T', name: `${y}t`, n: [`${y}a`, '0', `${y}b`, '0'], z0: 1, td: e.delay });
    sub(out, { type: 'R', name: `${y}q`, n: [`${y}b`, '0'], value: 1, quiet: true });
    yy = `${y}b`;
  }
  out.push(e.mode === 'I' ? { type: 'G', name: e.name, n: [p, q, yy, '0'], gm: 1 } : { type: 'E', name: e.name, n: [p, q, yy, '0'], gain: 1 });
  return out;
}

/** B 素子の式の ddt・idt・sdt・idtmod・delay・absdelay を素子に */
function behavioral(e, sub) {
  if (!/\b(ddt|idt|sdt|idtmod|delay|absdelay)\s*\(/i.test(e.expr)) return [e];
  const out = [];
  let k = 0;
  const numOf = (s, what) => { const v = Number(String(s).replace(/[()]/g, '')); if (!Number.isFinite(v)) throw new Error(`${e.name}: ${what} は数で書いてください（${s}）`); return v; };
  const expr = printExpr(e.expr, {
    hook: (name, args) => {
      if (!/^(ddt|idt|sdt|idtmod|delay|absdelay)$/.test(name)) return null;
      if (!args.length) throw new Error(`${e.name}: ${name}() の引数がありません`);
      const a = `${e.name}#f${k++}`;
      if (name === 'ddt') {
        // 1H に f を流した電圧 = df/dt
        sub(out, { type: 'B', name: `${a}s`, n: ['0', a], mode: 'I', expr: args[0] });
        sub(out, { type: 'L', name: `${a}l`, n: [a, '0'], value: 1 });
        return `V(${a})`;
      }
      if (name === 'delay' || name === 'absdelay') {
        const td = numOf(args[1], '遅れの時間');
        if (!(td > 0)) return `(${args[0]})`;
        sub(out, { type: 'B', name: `${a}s`, n: [`${a}i`, '0'], mode: 'V', expr: args[0] });
        sub(out, { type: 'T', name: `${a}t`, n: [`${a}i`, '0', a, '0'], z0: 1, td });
        sub(out, { type: 'R', name: `${a}r`, n: [a, '0'], value: 1, quiet: true });
        return `V(${a})`;
      }
      if (name !== 'idtmod' && args.length > 2) throw new Error(`${e.name}: ${name}() のリセット（3 つ目の引数）は扱えません`);
      // 1F に f を流した電圧 = ∫f dt。動作点では初期値に固定する
      sub(out, { type: 'B', name: `${a}s`, n: ['0', a], mode: 'I', expr: args[0] });
      sub(out, { type: 'C', name: `${a}c`, n: [a, '0'], value: 1, pin: args[1] ? numOf(args[1], '積分の初期値') : 0 });
      if (name !== 'idtmod' || !args[2]) return `V(${a})`;
      const m = args[2], off = args[3] || '0';
      return `(V(${a})-(${m})*floor((V(${a})-(${off}))/(${m})))`;
    },
  });
  return [...out, { ...e, expr }];
}

/**
 * @param elements engine に渡す素子（書き換えない）
 * @param opt { temp, tnom }
 */
export function prepareElements(elements, { temp = 27, tnom = 27 } = {}) {
  const out = [];
  const sub = (list, e) => { list.push({ ...e, internal: true }); };
  const dT = temp - tnom;
  for (const e0 of elements) {
    const e = { ...e0 };
    if (e.type === 'R' && (e.tc1 || e.tc2)) e.value *= 1 + (e.tc1 || 0) * dT + (e.tc2 || 0) * dT * dT;
    if (['D', 'Q', 'M', 'J'].includes(e.type) && e.model) e.model = modelAt(e.type, e.model, e.temp ?? temp, tnom);
    if (e.type === 'A' && e.dev === 'OTA') {
      // 電流 = G·(Ref − V(1,2))·V(3,4) を Iout・Isink で頭打ち（tanh。linear ならそのまま）。3・4 が COM なら掛け算なし
      const P = e.p, [a, b, m1, m2, , , q, com] = e.n, g = P.G ?? 1, isrc = P.ISRC ?? P.ISOURCE ?? P.IOUT ?? 10e-6, isink = Math.abs(P.ISINK ?? P.IOUT ?? 10e-6);
      const raw = `(${g})*(${P.REF ?? 0}-V(${a},${b}))${m1 === m2 ? '' : `*V(${m1},${m2})`}`;
      const src = { type: 'B', name: e.name, n: [com, q], mode: 'I', expr: e.linear ? raw : isrc === isink ? `${isrc}*tanh((${raw})/${isrc})` : `if((${raw})>0,${isrc}*tanh((${raw})/${isrc}),${isink}*tanh((${raw})/${isink}))`, ota: { p: P, g, n: [a, b, com] } };
      if (q === com) { src.expr = '0'; out.push(src); continue; } // 雑音だけの使い方
      out.push(src);
      if (P.ROUT > 0) sub(out, { type: 'R', name: `${e.name}#r`, n: [q, com], value: P.ROUT, quiet: true });
      if (P.COUT > 0) sub(out, { type: 'C', name: `${e.name}#c`, n: [q, com], value: P.COUT });
      // 出力の電圧の範囲（Vhigh・Vlow。1e308 なら制限なし）
      const hi = P.VHIGH ?? 2, lo = P.VLOW ?? 0;
      if (hi < 1e6 || lo > -1e6) sub(out, { type: 'B', name: `${e.name}#v`, n: [q, com], mode: 'I', expr: `(uramp(V(${q},${com})-(${Math.min(hi, 1e9)}))-uramp((${Math.max(lo, -1e9)})-V(${q},${com})))/${P.RCLAMP ?? 1}` });
      continue;
    }
    if (e.type === 'LP') { out.push(...laplace(e, sub)); continue; }
    if (e.type === 'B') { out.push(...behavioral(e, sub)); continue; }
    if (e.type === 'Q') {
      const n = e.n.slice();
      [['RC', 0], ['RB', 1], ['RE', 2]].forEach(([k, i]) => {
        if (!has(e.model[k])) return;
        const x = `${e.name}#${'cbe'[i]}`;
        sub(out, { type: 'R', name: `${e.name}#${k.toLowerCase()}`, n: [n[i], x], value: e.model[k] }); n[i] = x;
      });
      out.push({ ...e, n, nx: e.n });
      continue;
    }
    if (e.type === 'J') {
      const m = e.model, pol = m.type === 'pjf' ? -1 : 1, area = e.area || 1;
      let [d, g, s] = e.n;
      if (has(m.RD)) { const x = `${e.name}#d`; sub(out, { type: 'R', name: `${e.name}#rd`, n: [d, x], value: m.RD / area }); d = x; }
      if (has(m.RS)) { const x = `${e.name}#s`; sub(out, { type: 'R', name: `${e.name}#rs`, n: [s, x], value: m.RS / area }); s = x; }
      out.push({ ...e, type: 'M', jfet: true, n: [d, g, s, s], nx: [...e.n, e.n[2]], W: 1, L: 1, model: { type: pol > 0 ? 'nmos' : 'pmos', VTO: pol * (m.VTO ?? -2), KP: 2 * (m.BETA ?? 1e-4) * area, LAMBDA: m.LAMBDA ?? 0, KF: m.KF, AF: m.AF } });
      for (const [x, cj, t] of [[s, 'CGS', 'gs'], [d, 'CGD', 'gd']]) sub(out, { type: 'D', name: `${e.name}#${t}`, n: pol > 0 ? [g, x] : [x, g], model: { IS: (m.IS ?? 1e-14) * area, N: m.N ?? 1, CJO: (m[cj] ?? 0) * area, VJ: m.PB ?? 1, M: m.M ?? 0.5, FC: m.FC ?? 0.5 } });
      continue;
    }
    if (e.type === 'A') {
      const P = e.p, com = e.n[7], r = P.ROUT ?? 1, c = P.TAU > 0 ? P.TAU / r : P.COUT ?? 0;
      out.push(e);
      for (const i of [5, 6]) if (e.n[i] !== com && c > 0) sub(out, { type: 'C', name: `${e.name}#c${i}`, n: [e.n[i], com], value: c });
      continue;
    }
    out.push(e);
  }
  return out;
}

// ---------------- 論理（A 素子） ----------------
export const LOGIC = ['BUF', 'INV', 'AND', 'OR', 'XOR', 'SCHMITT', 'SCHMTBUF', 'SCHMTINV', 'SRFLOP', 'DFLOP'];
/** 入力ピン（1〜5）。com とつながったピンは使わない（LTspice と同じ） */
export const logicInputs = (e) => [0, 1, 2, 3, 4].filter((i) => e.n[i] !== e.n[7]);

/**
 * 入力の電圧 → 次の出力（true/false）
 * @param st { q, in: [前の入力の論理], clk }（書き換える）
 */
export function logicNext(e, v, st) {
  const P = e.p, vh = P.VHIGH ?? 1, vl = P.VLOW ?? 0;
  if (e.dev.startsWith('SCHM')) {
    const t = P.VT ?? 0.5, h = P.VH ?? 0.1;
    st.q = v[0] > t + h ? true : v[0] < t - h ? false : st.q;
    return st.q;
  }
  const ref = P.REF ?? (vh + vl) / 2, on = (i) => e.n[i] !== e.n[7] && v[i] > ref;
  const used = logicInputs(e);
  switch (e.dev) {
    case 'BUF': case 'INV': return (st.q = on(0));
    case 'AND': return (st.q = used.length > 0 && used.every(on));
    case 'OR': return (st.q = used.some(on));
    case 'XOR': return (st.q = on(used[0]) !== on(used[1]));
    case 'SRFLOP': if (on(0) !== on(1)) st.q = on(0); return st.q;
    default: { // DFLOP: D CLK PRE CLR
      const clk = on(2);
      if (on(4)) st.q = false; else if (on(3)) st.q = true; else if (clk && st.clk === false) st.q = st.d;
      st.clk = clk; st.d = on(0);
      return st.q;
    }
  }
}
/** しきい値（切り替わりの時刻を絞り込むのに使う） */
export function logicThresholds(e) {
  const P = e.p;
  if (e.dev.startsWith('SCHM')) { const t = P.VT ?? 0.5, h = P.VH ?? 0.1; return [t + h, t - h]; }
  return [P.REF ?? ((P.VHIGH ?? 1) + (P.VLOW ?? 0)) / 2];
}
