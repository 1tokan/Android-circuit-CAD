// 回路シミュレータの計算部（SPICE と同じ考え方の修正節点解析 MNA ＋ ニュートン法）
//
// 回路: { nodes: ['0', '名前', ...]（0 番が GND）, elements: [...] }（circuit.js・spice.js が作る。SPICE の素子と同じ意味）
//   R  { name, n:[a,b], value }                     抵抗
//   C  { name, n:[a,b], value, ic? }                コンデンサ
//   L  { name, n:[a,b], value, ic? }                インダクタ
//   V  { name, n:[+,-], dc, ac:{mag,ph}, wave }     電圧源（wave: sin・pulse・pwl・exp）
//   I  { name, n:[+,-], dc, ac, wave }              電流源（SPICE と同じく + から源の中を通って - へ流れる）
//   E  { name, n:[+,-,c+,c-], gain }                電圧制御電圧源
//   G  { name, n:[+,-,c+,c-], gm }                  電圧制御電流源（+ から源の中を通って - へ）
//   D  { name, n:[a,k], model }                     ダイオード（IS N RS BV IBV CJO VJ M TT）
//   Q  { name, n:[c,b,e], model }                   バイポーラ（Gummel-Poon の基本: IS BF BR NF NR VAF CJE CJC TF）
//   M  { name, n:[d,g,s,b], model, W, L }           MOSFET レベル 1（VTO KP LAMBDA CGSO CGDO IS）
//   OA { name, n:[+in,-in,out,v+,v-], model }       オペアンプ（利得 A・GBW・出力抵抗・電源までの電圧の落ち。出力は電源の間で飽和）
//   B  { name, n:[+,-], mode:'V'|'I', expr }        式の電源（LTspice の B 素子。V()・I()・time を使える）
//   F  { name, n:[+,-], ctrl, gain }                電流制御電流源（ctrl の電圧源の電流 × gain）
//   H  { name, n:[+,-], ctrl, gain }                電流制御電圧源（ctrl の電圧源の電流 × gain [Ω]）
//   S  { name, n:[+,-,c+,c-], model, init }         電圧制御スイッチ（SW: RON ROFF VT VH。VH<0 は LTspice と同じくなめらかに切り替わる）
//   W  { name, n:[+,-], ctrl, model, init }         電流制御スイッチ（CSW: RON ROFF IT IH）
//   J・LP・A・B の ddt/idt/delay は devices.js が下の素子に展開する。論理 A { name, n:[8 本], dev, p } は出力の電圧を時刻ごとに決める
//   T  { name, n:[1+,1-,2+,2-], z0, td }            無損失の伝送線路
//
// 解析: op()・dc(源, 値の並び)・ac(周波数の並び)・tran(tstep, tstop, opt)・noise(出力, 入力の源, 周波数)・tf(出力, 入力の源)
// 結果の信号名: V(ノード名)、I(素子名)（V・L・E・OA は枝電流、R・C・D・Q・M は素子の電流）

import { noiseAt } from './noise.js';
import { compileExpr } from './expr.js';
import { prepareElements, logicNext, logicThresholds, logicInputs } from './devices.js';

const VT0 = 8.617333262e-5 * 300.15; // 27℃ の熱電圧 kT/q（ngspice と同じ定数）
const GMIN = 1e-12;
const ABSTOL = 1e-12, VNTOL = 1e-6, RELTOL = 1e-3;
const QE = 1.602176634e-19; // 電荷素量（熱雑音の kT = vt·q）

export class SimError extends Error {}

// ---------------- 行列 ----------------
/** 実数の連立方程式 A x = b（部分ピボットのガウス消去）。A は n×n の Float64Array（行優先）。A・b は壊す */
function solveReal(A, b, n) {
  for (let k = 0; k < n; k++) {
    let p = k, mx = Math.abs(A[k * n + k]);
    for (let i = k + 1; i < n; i++) { const v = Math.abs(A[i * n + k]); if (v > mx) { mx = v; p = i; } }
    if (mx < 1e-300) throw new SimError('行列が特異です（浮いたノード・電圧源のループ・電流源の直列などを確認）');
    if (p !== k) {
      for (let j = k; j < n; j++) { const t = A[k * n + j]; A[k * n + j] = A[p * n + j]; A[p * n + j] = t; }
      const t = b[k]; b[k] = b[p]; b[p] = t;
    }
    const piv = A[k * n + k];
    for (let i = k + 1; i < n; i++) {
      const f = A[i * n + k] / piv;
      if (f === 0) continue;
      for (let j = k + 1; j < n; j++) A[i * n + j] -= f * A[k * n + j];
      b[i] -= f * b[k];
    }
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i];
    for (let j = i + 1; j < n; j++) s -= A[i * n + j] * x[j];
    x[i] = s / A[i * n + i];
  }
  return x;
}

/** 複素数の連立方程式（実部・虚部を別の配列で）。壊す */
function solveComplex(Ar, Ai, br, bi, n) {
  for (let k = 0; k < n; k++) {
    let p = k, mx = Math.hypot(Ar[k * n + k], Ai[k * n + k]);
    for (let i = k + 1; i < n; i++) { const v = Math.hypot(Ar[i * n + k], Ai[i * n + k]); if (v > mx) { mx = v; p = i; } }
    if (mx < 1e-300) throw new SimError('AC 解析の行列が特異です');
    if (p !== k) {
      for (let j = k; j < n; j++) {
        let t = Ar[k * n + j]; Ar[k * n + j] = Ar[p * n + j]; Ar[p * n + j] = t;
        t = Ai[k * n + j]; Ai[k * n + j] = Ai[p * n + j]; Ai[p * n + j] = t;
      }
      let t = br[k]; br[k] = br[p]; br[p] = t; t = bi[k]; bi[k] = bi[p]; bi[p] = t;
    }
    const pr = Ar[k * n + k], pi = Ai[k * n + k], d = pr * pr + pi * pi;
    for (let i = k + 1; i < n; i++) {
      const ar = Ar[i * n + k], ai = Ai[i * n + k];
      if (ar === 0 && ai === 0) continue;
      const fr = (ar * pr + ai * pi) / d, fi = (ai * pr - ar * pi) / d;
      for (let j = k + 1; j < n; j++) {
        const cr = Ar[k * n + j], ci = Ai[k * n + j];
        Ar[i * n + j] -= fr * cr - fi * ci; Ai[i * n + j] -= fr * ci + fi * cr;
      }
      const cr = br[k], ci = bi[k];
      br[i] -= fr * cr - fi * ci; bi[i] -= fr * ci + fi * cr;
    }
  }
  const xr = new Float64Array(n), xi = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let sr = br[i], si = bi[i];
    for (let j = i + 1; j < n; j++) { const ar = Ar[i * n + j], ai = Ai[i * n + j]; sr -= ar * xr[j] - ai * xi[j]; si -= ar * xi[j] + ai * xr[j]; }
    const pr = Ar[i * n + i], pi = Ai[i * n + i], d = pr * pr + pi * pi;
    xr[i] = (sr * pr + si * pi) / d; xi[i] = (si * pr - sr * pi) / d;
  }
  return [xr, xi];
}

// ---------------- 信号源の波形 ----------------
/** 時刻 t の値。wave が無ければ dc */
export function waveValue(src, t) {
  const w = src.wave;
  if (!w) return src.dc || 0;
  const p = w.p || [];
  if (w.type === 'sin') {
    const [vo = 0, va = 0, f = 0, td = 0, th = 0, ph = 0, nc = 0] = p;
    if (nc > 0 && f > 0) t = Math.min(t, td + nc / f);
    if (t < td) return vo + va * Math.sin((Math.PI * ph) / 180);
    return vo + va * Math.exp(-(t - td) * th) * Math.sin(2 * Math.PI * f * (t - td) + (Math.PI * ph) / 180);
  }
  if (w.type === 'noise') return p[0] + noiseAt(w.lines, t); // 直流 ＋ 細かい波（js/sim/noise.js）
  if (w.type === 'pulse') {
    const [v1 = 0, v2 = 0, td = 0, tr0 = 0, tf0 = 0, pw = Infinity, per = Infinity, nc = 0] = p;
    const tr = tr0 || 1e-12, tf = tf0 || 1e-12;
    if (t < td || (nc > 0 && per > 0 && t >= td + nc * per)) return v1;
    let u = t - td;
    if (Number.isFinite(per) && per > 0) u %= per;
    if (u < tr) return v1 + ((v2 - v1) * u) / tr;
    if (u < tr + pw) return v2;
    if (u < tr + pw + tf) return v2 + ((v1 - v2) * (u - tr - pw)) / tf;
    return v1;
  }
  if (w.type === 'sffm') {
    const [vo = 0, va = 0, fc = 0, mdi = 0, fs = 0] = p;
    return vo + va * Math.sin(2 * Math.PI * fc * t + mdi * Math.sin(2 * Math.PI * fs * t));
  }
  if (w.type === 'pwl') {
    if (!p.length) return 0;
    // REPEAT FOR n (…) / FOREVER: 最後の時刻を周期にして繰り返す
    if (w.repeat) { const T = p[p.length - 2]; if (T > 0 && t < w.repeat * T) t %= T; else if (T > 0) t = T; }
    if (t <= p[0]) return p[1];
    for (let i = 2; i < p.length; i += 2) {
      if (t <= p[i]) { const t0 = p[i - 2], v0 = p[i - 1], t1 = p[i], v1 = p[i + 1]; return t1 === t0 ? v1 : v0 + ((v1 - v0) * (t - t0)) / (t1 - t0); }
    }
    return p[p.length - 1];
  }
  if (w.type === 'exp') {
    const [v1 = 0, v2 = 0, td1 = 0, tau1 = 1e-9, td2 = Infinity, tau2 = 1e-9] = p;
    if (t < td1) return v1;
    let v = v1 + (v2 - v1) * (1 - Math.exp(-(t - td1) / tau1));
    if (t >= td2) v += (v1 - v2) * (1 - Math.exp(-(t - td2) / tau2));
    return v;
  }
  return src.dc || 0;
}

/** 波形の角（この時刻ちょうどに刻みを合わせる）。t0〜t1 の間 */
export function breakpoints(src, t1) {
  const w = src.wave;
  if (!w) return [];
  const p = w.p || [];
  const out = [];
  if (w.type === 'pulse') {
    const [, , td = 0, tr0 = 0, tf0 = 0, pw = Infinity, per = Infinity, nc = 0] = p;
    const tr = tr0 || 1e-12, tf = tf0 || 1e-12;
    const n = Number.isFinite(per) && per > 0 ? Math.min(nc > 0 ? nc : 100000, Math.ceil((t1 - td) / per) + 1) : 1;
    for (let k = 0; k < n; k++) {
      const b = td + k * (Number.isFinite(per) ? per : 0);
      for (const x of [b, b + tr, b + tr + pw, b + tr + pw + tf]) if (x >= 0 && x <= t1 && Number.isFinite(x)) out.push(x);
      if (out.length > 400000) break;
    }
  } else if (w.type === 'pwl') {
    const T = p[p.length - 2] || 0, n = w.repeat && T > 0 ? Math.min(w.repeat, 100000, Math.ceil(t1 / T) + 1) : 1;
    for (let k = 0; k < n && out.length < 400000; k++) for (let i = 0; i < p.length; i += 2) if (k * T + p[i] <= t1) out.push(k * T + p[i]);
  }
  else if (w.type === 'sin' || w.type === 'exp') { if (w.type === 'sin') { if (p[3]) out.push(p[3]); if (p[6] > 0 && p[2] > 0) out.push((p[3] || 0) + p[6] / p[2]); } if (w.type === 'exp') out.push(p[2] || 0, p[4]); }
  return out.filter((x) => Number.isFinite(x));
}

// ---------------- 素子の式 ----------------
/** 伝送線路の過去の波 [v1 + Z0·i1, v2 + Z0·i2] を時刻 t で（直線で補間） */
function lineAt(h, t) {
  if (t <= h.t[0]) return [h.a[0], h.b[0]];
  let lo = 0, hi = h.t.length - 1;
  if (t >= h.t[hi]) return [h.a[hi], h.b[hi]];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (h.t[m] <= t) lo = m; else hi = m; }
  const u = (t - h.t[lo]) / (h.t[hi] - h.t[lo]);
  return [h.a[lo] + u * (h.a[hi] - h.a[lo]), h.b[lo] + u * (h.b[hi] - h.b[lo])];
}
function pnjlim(vnew, vold, vt, vcrit) {
  if (vnew > vcrit && Math.abs(vnew - vold) > 2 * vt) {
    if (vold > 0) { const arg = 1 + (vnew - vold) / vt; vnew = arg > 0 ? vold + vt * Math.log(arg) : vcrit; }
    else vnew = vt * Math.log(vnew / vt);
  }
  return vnew;
}
function fetlim(vnew, vold, vto) {
  const vtsthi = Math.abs(2 * (vold - vto)) + 2, vtstlo = vtsthi / 2 + 2, vtox = vto + 3.5, delv = vnew - vold;
  if (vold >= vto) {
    if (vold >= vtox) {
      if (delv <= 0) { if (vnew >= vtox) { if (-delv > vtstlo) vnew = vold - vtstlo; } else vnew = Math.max(vnew, vto + 2); }
      else if (delv >= vtsthi) vnew = vold + vtsthi;
    } else if (delv <= 0) vnew = Math.max(vnew, vto - 0.5);
    else vnew = Math.min(vnew, vto + 4);
  } else if (delv <= 0) { if (-delv > vtsthi) vnew = vold - vtsthi; }
  else { const vtemp = vto + 0.5; if (vnew <= vtemp) { if (delv > vtstlo) vnew = vold + vtstlo; } else vnew = vtemp; }
  return vnew;
}
function limvds(vnew, vold) {
  if (vold >= 3.5) { if (vnew > vold) vnew = Math.min(vnew, 3 * vold + 2); else if (vnew < 3.5) vnew = Math.max(vnew, 2); }
  else if (vnew > vold) vnew = Math.min(vnew, 4);
  else vnew = Math.max(vnew, -0.5);
  return vnew;
}

const idealDiode = (m) => m.RON !== undefined || m.ROFF !== undefined || m.VFWD !== undefined || m.VREV !== undefined || m.RREV !== undefined;
/** ダイオードの電流と微分（GMIN 込み） */
export function diodeIV(vd, m, vt = VT0) {
  if (idealDiode(m)) {
    // LTspice の理想ダイオード: 折れ線（Epsilon の幅を 2 次でつなぐ）。Ilimit は tanh で頭打ち
    const goff = 1 / (m.ROFF ?? 1 / GMIN), gon = 1 / (m.RON ?? 1);
    const knee = (x, eps) => { const w = Math.max(eps || 0, 1e-6); return x <= 0 ? [0, 0] : x < w ? [(x * x) / (2 * w), x / w] : [x - w / 2, 1]; };
    const lim = (i, g, il) => { if (!(il > 0)) return [i, g]; const t = Math.tanh(i / il); return [il * t, g * (1 - t * t)]; };
    const [a, da] = knee(vd - (m.VFWD ?? 0), m.EPSILON);
    const [fi, fg] = lim(a * (gon - goff), da * (gon - goff), m.ILIMIT);
    let id = goff * vd + fi, gd = goff + fg;
    if (m.VREV !== undefined) {
      const gr = 1 / (m.RREV ?? m.RON ?? 1), [c, dc] = knee(-vd - m.VREV, m.REVEPSILON);
      const [ri, rg] = lim(c * (gr - goff), dc * (gr - goff), m.REVILIMIT);
      id -= ri; gd += rg;
    }
    return { id: id + GMIN * vd, gd: gd + GMIN };
  }
  const nvt = (m.N || 1) * vt, is = m.IS ?? 1e-14;
  const e = Math.exp(Math.min(vd / nvt, 200));
  let id = is * (e - 1), gd = (is * e) / nvt;
  if (m.BV && vd < -m.BV + 50 * nvt) {
    const ibv = m.IBV ?? 1e-3, nbv = (m.NBV || m.N || 1) * vt;
    const eb = Math.exp(Math.min(-(vd + m.BV) / nbv, 200));
    id -= ibv * eb; gd += (ibv * eb) / nbv;
  }
  return { id: id + GMIN * vd, gd: gd + GMIN };
}
/** 接合の容量（空乏層 ＋ 拡散） */
function junctionCap(v, cj0, vj = 1, mj = 0.5, fc = 0.5) {
  if (!cj0) return 0;
  if (v < fc * vj) return cj0 * Math.pow(1 - v / vj, -mj);
  return (cj0 / Math.pow(1 - fc, 1 + mj)) * (1 - fc * (1 + mj) + (mj * v) / vj);
}

/** スイッチのコンダクタンスと、その制御量での微分（対数でなめらかに。中心 c、片側の幅 w） */
function switchG(x, c, w, gon, goff) {
  const lo = Math.log(goff), hi = Math.log(gon);
  if (x <= c - w) return { g: goff, dg: 0 };
  if (x >= c + w) return { g: gon, dg: 0 };
  const u = (x - c + w) / (2 * w), sm = u * u * (3 - 2 * u), dsm = (6 * u * (1 - u)) / (2 * w);
  const g = Math.exp(lo + (hi - lo) * sm);
  return { g, dg: g * (hi - lo) * dsm };
}

// ---------------- シミュレータ ----------------
export class Simulator {
  /**
   * @param circuit { nodes, elements }
   * @param opt { temp: ℃（既定 27）, gmin }
   */
  constructor(circuit, opt = {}) {
    this.temp = opt.temp ?? 27;
    this.reltol = opt.reltol || RELTOL; this.abstol = opt.abstol || ABSTOL; this.vntol = opt.vntol || VNTOL;
    this.vt = VT0 * (this.temp + 273.15) / 300.15;
    this.nodeNames = circuit.nodes.slice();
    this.nodeIndex = new Map(this.nodeNames.map((n, i) => [n, i]));
    try { this.elements = prepareElements(circuit.elements, { temp: this.temp, tnom: opt.tnom ?? 27 }); } catch (e) { throw new SimError(e.message); }
    this.setup();
  }

  /** ノードの番号（同じ綴りが無ければ、大文字・小文字の違いを無視して探す） */
  findNode(name) {
    const s = String(name);
    if (s === '0' || /^gnd$/i.test(s)) return 0;
    return this.nodeIndex.get(s) ?? this.nodeIndex.get(this.nodeNames.find((n) => n.toLowerCase() === s.toLowerCase()));
  }

  node(name) {
    if (!this.nodeIndex.has(name)) { this.nodeIndex.set(name, this.nodeNames.length); this.nodeNames.push(name); }
    return this.nodeIndex.get(name);
  }

  /**
   * 電圧源（V・電池）とインダクタ（直流では短絡）だけでできたループを探す。
   * ループがあると行列が解けない（ngspice も singular matrix で止まる）。ループの部品の名前を返す
   */
  voltageLoop() {
    const adj = new Map();
    const link = (a, b, name) => { for (const [x, y] of [[a, b], [b, a]]) { if (!adj.has(x)) adj.set(x, []); adj.get(x).push([y, name]); } };
    const path = (from, to) => {
      const prev = new Map([[from, null]]);
      const q = [from];
      while (q.length) {
        const x = q.shift();
        if (x === to) break;
        for (const [y, name] of adj.get(x) || []) if (!prev.has(y)) { prev.set(y, [x, name]); q.push(y); }
      }
      if (!prev.has(to)) return null;
      const names = [];
      for (let x = to; prev.get(x); x = prev.get(x)[0]) names.push(prev.get(x)[1]);
      return names.reverse();
    };
    for (const e of this.elements) {
      if (e.internal || !['V', 'L'].includes(e.type)) continue;
      const [a, b] = e.n.map(String);
      const p = path(a, b);
      if (p) return [...p, e.name];
      link(a, b, e.name);
    }
    return null;
  }

  setup() {
    const loop = this.voltageLoop();
    if (loop) {
      const kinds = loop.map((n) => (this.elements.find((e) => e.name === n)?.type === 'L' ? `${n}（インダクタ）` : n));
      throw new SimError(`電圧源がループ（または並列）になっています: ${kinds.join(' ・ ')}。同じネットに電圧源を 2 つつながないでください（信号源を消すか、ネットを変えてください）`);
    }
    // 内部ノード（ダイオードの直列抵抗・オペアンプの内部）と、MOSFET のボディダイオード
    const extra = [];
    for (const e of this.elements) {
      e.ni = e.n.map((x) => this.node(String(x)));
      if (e.type === 'D' && e.model.RS > 0) { e.inner = this.node(`${e.name}#a`); }
      if (e.type === 'M' && !e.jfet && !e.model.vdmos) {
        const m = e.model, pol = m.type === 'pmos' ? -1 : 1;
        const isj = m.IS ?? 1e-14;
        // ボディ（バルク）とドレイン・ソースの接合（N チャネル: バルク → ドレイン/ソース が順方向）
        const [d, , s, b] = e.n;
        for (const [x, tag] of [[d, 'bd'], [s, 'bs']]) {
          if (String(x) === String(b)) continue;
          extra.push({ type: 'D', name: `${e.name}#${tag}`, n: pol > 0 ? [b, x] : [x, b], model: { IS: isj, N: 1 }, internal: true, ni: pol > 0 ? [this.node(String(b)), this.node(String(x))] : [this.node(String(x)), this.node(String(b))] });
        }
      }
      if (e.type === 'OA') e.inner = this.node(`${e.name}#int`);
    }
    this.elements.push(...extra);
    this.nn = this.nodeNames.length - 1; // GND を除くノードの数
    let k = this.nn;
    for (const e of this.elements) if (['V', 'L', 'E', 'OA', 'H', 'T'].includes(e.type) || (e.type === 'B' && e.mode === 'V')) { e.br = k++; if (e.type === 'T') e.br2 = k++; }
    this.gates = this.elements.filter((e) => e.type === 'A');
    this.lines = this.elements.filter((e) => e.type === 'T');
    this.size = k;
    // 素子名 → 素子
    this.byName = new Map(this.elements.map((e) => [e.name, e]));
    const byLow = new Map(this.elements.map((e) => [e.name.toLowerCase(), e]));
    // 電流で制御する素子（F・H・W）: 電流を測る電圧源（枝のある素子）
    for (const e of this.elements) {
      if (!['F', 'H', 'W'].includes(e.type)) continue;
      const c = byLow.get(String(e.ctrl).toLowerCase());
      if (!c || c.br == null) throw new SimError(`${e.name}: 電流を測る電圧源 ${e.ctrl} がありません（V・L・E・H・B の名前）`);
      e.cbr = c.br;
    }
    // B 素子: 式を関数にし、使う量（ノードの電圧・枝の電流）を x の位置で持つ
    for (const e of this.elements) {
      if (e.type !== 'B') continue;
      let c;
      try { c = compileExpr(e.expr); } catch (err) { throw new SimError(`${e.name}: 式 ${e.expr}: ${err.message}`); }
      const vars = new Set();
      const nodeAt = (nm) => {
        const s = String(nm);
        const key = s === '0' || /^gnd$/i.test(s) ? '0' : s;
        if (!this.nodeIndex.has(key)) throw new SimError(`${e.name}: 式のノード ${nm} が回路にありません`);
        const i = this.nodeIndex.get(key);
        if (i) vars.add(i - 1);
        return i;
      };
      const getters = new Map();
      for (const d of c.deps) {
        if (d.k === 'v') { const a = nodeAt(d.a), b = nodeAt(d.b); getters.set(`v:${d.a}:${d.b}`, (x) => (a ? x[a - 1] : 0) - (b ? x[b - 1] : 0)); }
        else {
          const t = byLow.get(d.name.toLowerCase());
          if (!t) throw new SimError(`${e.name}: 式の I(${d.name}) の素子がありません`);
          if (t.br != null) { vars.add(t.br); getters.set(`i:${d.name}`, (x) => x[t.br]); }
          else if (t.type === 'R') { const [a, b] = t.ni; if (a) vars.add(a - 1); if (b) vars.add(b - 1); getters.set(`i:${d.name}`, (x) => ((a ? x[a - 1] : 0) - (b ? x[b - 1] : 0)) / t.value); }
          else throw new SimError(`${e.name}: 式の I(${d.name}) は電圧源・インダクタ・抵抗などの電流だけ使えます`);
        }
      }
      e.fn = (x, t) => c.eval({ v: (a, b) => getters.get(`v:${a}:${b}`)(x), i: (n) => getters.get(`i:${n}`)(x), time: t, temp: this.temp });
      e.vars = [...vars];
      // 定義されていない名前などは、計算を始める前に知らせる
      try { e.fn(new Float64Array(this.size), 0); } catch (err) { throw new SimError(`${e.name}: 式 ${e.expr}: ${err.message}`); }
    }
    // 結合（K）: 名前でインダクタを探し、相互インダクタンス M = k√(L1 L2)
    this.couplings = [];
    for (const e of this.elements) {
      if (e.type !== 'K') continue;
      const find = (nm) => this.elements.find((x) => x.type === 'L' && x.name.toLowerCase() === String(nm).toLowerCase());
      const la = find(e.l?.[0]), lb = find(e.l?.[1]);
      if (!la || !lb) throw new SimError(`${e.name}: 結合するインダクタ ${!la ? e.l?.[0] : e.l?.[1]} がありません`);
      if (la === lb) throw new SimError(`${e.name}: 同じインダクタどうしは結合できません`);
      if (!(e.k > 0 && e.k <= 1)) throw new SimError(`${e.name}: 結合係数は 0 より大きく 1 以下にしてください（${e.k}）`);
      this.couplings.push({ name: e.name, a: la, b: lb, M: e.k * Math.sqrt(la.value * lb.value) });
    }
    if (!this.nn) throw new SimError('ノードがありません（GND のほかにノードが要ります）');
  }

  // 行列の位置（GND は 0 → 行列に入れない）
  idx(n) { return n - 1; }

  /**
   * 行列を組み立てる
   * @param x 今の解
   * @param ctx { mode: 'dc'|'tran', t, h, method: 'be'|'trap', srcScale, gmin, state }
   */
  assemble(x, ctx) {
    const N = this.size, A = new Float64Array(N * N), b = new Float64Array(N);
    const v = (n) => (n ? x[n - 1] : 0);
    const add = (i, j, g) => { if (i && j) A[(i - 1) * N + (j - 1)] += g; };
    const addB = (i, val) => { if (i) b[i - 1] += val; };
    const addR = (r, j, g) => { if (j) A[r * N + (j - 1)] += g; }; // 枝の行
    const addC = (i, c, g) => { if (i) A[(i - 1) * N + c] += g; }; // 枝の列
    const cond = (a, c, g) => { add(a, a, g); add(c, c, g); add(a, c, -g); add(c, a, -g); };
    const st = ctx.state;
    const gminX = ctx.gmin || 0;
    const scale = ctx.srcScale ?? 1;
    const tran = ctx.mode === 'tran';
    const h = ctx.h;
    const trap = ctx.method === 'trap';

    // すべてのノードから GND へごく小さいコンダクタンス（浮いたノードで解けなくならないように）
    // （gmin ステップの間は大きくする。利得の大きいマクロモデルの帰還も、低い利得から順に解ける）
    for (let i = 1; i <= this.nn; i++) add(i, i, GMIN + gminX);

    // 容量の等価回路（台形則 / 後退オイラー）: i = geq v - ieq
    const capStamp = (key, a, c, C) => {
      if (!tran || !C) return;
      const s = st.caps.get(key) || { v: 0, i: 0 };
      const geq = trap ? (2 * C) / h : C / h;
      const ieq = trap ? geq * s.v + s.i : geq * s.v;
      cond(a, c, geq);
      addB(a, ieq); addB(c, -ieq);
    };

    for (const e of this.elements) {
      const n = e.ni;
      switch (e.type) {
        case 'R': cond(n[0], n[1], 1 / e.value); break;
        case 'C':
            // idt() の積分器: 動作点では初期値に固定（交流の線形化では開放）
            if (e.pin != null && !tran && !ctx.ac) { cond(n[0], n[1], 1e9); addB(n[0], e.pin * 1e9); addB(n[1], -e.pin * 1e9); }
            capStamp(e.name, n[0], n[1], e.value); break;
        case 'L': {
          const r = e.br;
          addC(n[0], r, 1); addC(n[1], r, -1);
          addR(r, n[0], 1); addR(r, n[1], -1);
          if (tran) {
            const s = st.inds.get(e.name) || { v: 0, i: 0 };
            const req = trap ? (2 * e.value) / h : e.value / h;
            A[r * N + r] -= req;
            b[r] = trap ? -req * s.i - s.v : -req * s.i;
          }
          // 直流では短絡（v = 0）。.ic I(L)= があれば電流を決める
          if (!tran && ctx.forceI?.has(e)) { for (let j = 0; j < N; j++) A[r * N + j] = 0; A[r * N + r] = 1; b[r] = ctx.forceI.get(e); }
          break;
        }
        case 'V': {
          const r = e.br;
          addC(n[0], r, 1); addC(n[1], r, -1);
          addR(r, n[0], 1); addR(r, n[1], -1);
          b[r] = (tran ? waveValue(e, ctx.t) : (ctx.dcOverride?.has(e.name) ? ctx.dcOverride.get(e.name) : e.wave ? waveValue(e, 0) : e.dc || 0)) * scale;
          break;
        }
        case 'I': {
          const val = (tran ? waveValue(e, ctx.t) : (ctx.dcOverride?.has(e.name) ? ctx.dcOverride.get(e.name) : e.wave ? waveValue(e, 0) : e.dc || 0)) * scale;
          addB(n[0], -val); addB(n[1], val);
          break;
        }
        case 'E': {
          const r = e.br;
          addC(n[0], r, 1); addC(n[1], r, -1);
          addR(r, n[0], 1); addR(r, n[1], -1); addR(r, n[2], -e.gain); addR(r, n[3], e.gain);
          break;
        }
        case 'G': add(n[0], n[2], e.gm); add(n[0], n[3], -e.gm); add(n[1], n[2], -e.gm); add(n[1], n[3], e.gm); break;
        case 'D': {
          const m = e.model;
          const a = e.inner || n[0], k = n[1];
          if (e.inner) cond(n[0], e.inner, 1 / m.RS);
          const nvt = (m.N || 1) * this.vt, is = m.IS ?? 1e-14;
          const vcrit = nvt * Math.log(nvt / (Math.SQRT2 * is));
          const vd0 = v(a) - v(k);
          let vd = vd0;
          const ds = st.dev.get(e.name);
          if (ds && ctx.limit && !idealDiode(m)) vd = pnjlim(vd, ds.vd, nvt, vcrit);
          if (Math.abs(vd - vd0) > this.vntol + this.reltol * Math.abs(vd0)) st.noncon = true; // 制限したら、まだ収束していない
          const { id, gd } = diodeIV(vd, m, this.vt);
          st.devNew.set(e.name, { vd, id, gd });
          // 電流 id(vd) を a → k に。v(a)-v(k) = vd として線形化
          const g = gd + gminX;
          cond(a, k, g);
          const ieq = id - gd * vd;
          addB(a, -ieq); addB(k, ieq);
          if (tran) capStamp(`${e.name}#cj`, a, k, (st.capVal.get(`${e.name}#cj`) ?? this.diodeCap(vd, gd, m)));
          break;
        }
        case 'Q': {
          const m = e.model, pol = m.type === 'pnp' ? -1 : 1;
          const [c, bb, em] = n;
          const vt = this.vt, is = m.IS ?? 1e-16, nf = (m.NF || 1) * vt, nr = (m.NR || 1) * vt;
          const vcrit = nf * Math.log(nf / (Math.SQRT2 * is)), vcritr = nr * Math.log(nr / (Math.SQRT2 * is));
          const vbe0 = pol * (v(bb) - v(em)), vbc0 = pol * (v(bb) - v(c));
          let vbe = vbe0, vbc = vbc0;
          const ds = st.dev.get(e.name);
          if (ds && ctx.limit) { vbe = pnjlim(vbe, ds.vbe, nf, vcrit); vbc = pnjlim(vbc, ds.vbc, nr, vcritr); }
          if (Math.abs(vbe - vbe0) > this.vntol + this.reltol * Math.abs(vbe0) || Math.abs(vbc - vbc0) > this.vntol + this.reltol * Math.abs(vbc0)) st.noncon = true;
          const ef = Math.exp(Math.min(vbe / nf, 200)), er = Math.exp(Math.min(vbc / nr, 200));
          const If = is * (ef - 1) + GMIN * vbe, gif = (is * ef) / nf + GMIN;
          const Ir = is * (er - 1) + GMIN * vbc, gir = (is * er) / nr + GMIN;
          const bf = m.BF ?? 100, br = m.BR ?? 1;
          const vaf = m.VAF && Number.isFinite(m.VAF) ? m.VAF : 0;
          // Gummel-Poon: ベースの電荷 qb（アーリー VAF・VAR、高注入 IKF・IKR）と、漏れ ISE・ISC
          const q1 = 1 / (1 - (vaf ? vbc / vaf : 0) - (m.VAR ? vbe / m.VAR : 0));
          const ikf = m.IKF > 0 ? 1 / m.IKF : 0, ikr = m.IKR > 0 ? 1 / m.IKR : 0;
          const sq = Math.sqrt(Math.max(1e-12, 1 + 4 * (If * ikf + Ir * ikr))), qb = (q1 * (1 + sq)) / 2;
          const dqe = q1 * ((m.VAR ? qb / m.VAR : 0) + (gif * ikf) / sq), dqc = q1 * ((vaf ? qb / vaf : 0) + (gir * ikr) / sq);
          const Ict = (If - Ir) / qb;
          const dIct_dvbe = (gif - Ict * dqe) / qb, dIct_dvbc = -(gir + Ict * dqc) / qb;
          const leak = (vv, is2, nn) => { if (!is2) return [0, 0]; const e2 = Math.exp(Math.min(vv / (nn * vt), 200)); return [is2 * (e2 - 1), (is2 * e2) / (nn * vt)]; };
          const [Ile, gle] = leak(vbe, m.ISE, m.NE ?? 1.5), [Ilc, glc] = leak(vbc, m.ISC, m.NC ?? 2);
          const Ic = Ict - Ir / br - Ilc, Ib = If / bf + Ile + Ir / br + Ilc;
          const dIc_dvbe = dIct_dvbe, dIc_dvbc = dIct_dvbc - gir / br - glc;
          const dIb_dvbe = gif / bf + gle, dIb_dvbc = gir / br + glc;
          st.devNew.set(e.name, { vbe, vbc, ic: pol * Ic, ib: pol * Ib, gm: dIc_dvbe, gmc: dIc_dvbc, gpi: dIb_dvbe, gmu: dIb_dvbc });
          // 端子に入る電流（実際の向き）= pol × I(vbe, vbc)。制限後の (vbe, vbc) のまわりで線形化:
          //   pol·I ≈ pol·(I0 − gbe·vbe − gbc·vbc) + gbe·(vb − ve) + gbc·(vb − vc)   （vbe = pol(vb−ve)、vbc = pol(vb−vc)）
          const stampTerm = (node, I0, gbe, gbc) => {
            add(node, bb, gbe + gbc); add(node, em, -gbe); add(node, c, -gbc);
            addB(node, -pol * (I0 - gbe * vbe - gbc * vbc));
          };
          stampTerm(c, Ic, dIc_dvbe, dIc_dvbc);
          stampTerm(bb, Ib, dIb_dvbe, dIb_dvbc);
          stampTerm(em, -(Ic + Ib), -(dIc_dvbe + dIb_dvbe), -(dIc_dvbc + dIb_dvbc));
          if (gminX) { cond(bb, em, gminX); cond(bb, c, gminX); }
          if (tran) {
            const sCap = this.bjtCaps(vbe, vbc, dIc_dvbe, m);
            capStamp(`${e.name}#cbe`, bb, em, st.capVal.get(`${e.name}#cbe`) ?? sCap.cbe);
            capStamp(`${e.name}#cbc`, bb, c, st.capVal.get(`${e.name}#cbc`) ?? sCap.cbc);
          }
          break;
        }
        case 'M': {
          const m = e.model, pol = m.type === 'pmos' ? -1 : 1;
          const [d, g, s] = n;
          const vto = pol * (m.VTO ?? (pol > 0 ? 1 : -1));
          const vgs0 = pol * (v(g) - v(s)), vds0 = pol * (v(d) - v(s));
          let vgs = vgs0, vds = vds0;
          const ds = st.dev.get(e.name);
          if (ds && ctx.limit) {
            if (ds.vds >= 0) { vgs = fetlim(vgs, ds.vgs, vto); vds = limvds(vds, ds.vds); }
            else { const vgd = fetlim(vgs - vds, ds.vgs - ds.vds, vto); vds = -limvds(-vds, -ds.vds); vgs = vgd + vds; }
          }
          if (Math.abs(vgs - vgs0) > this.vntol + this.reltol * Math.abs(vgs0) || Math.abs(vds - vds0) > this.vntol + this.reltol * Math.abs(vds0)) st.noncon = true;
          const beta = (m.KP ?? 2e-5) * (e.W ?? 1) / (e.L ?? 1), lam = m.LAMBDA ?? 0;
          const rev = vds < 0;
          const vgsE = rev ? vgs - vds : vgs, vdsE = rev ? -vds : vds;
          let vov = vgsE - vto, dov = 1;
          // VDMOS の弱反転（ngspice の VDMOS と同じ式）: しきい値の近くをなめらかに
          if (m.KSUBTHRES > 0) { const k = m.KSUBTHRES, e1 = Math.exp(Math.min(vov / k, 200)); dov = e1 / (1 + e1); vov = vov / k > 200 ? vov : k * Math.log1p(e1); }
          let id = 0, gm = 0, gds = 0;
          if (vov > 0) {
            const mt = m.MTRIODE ?? 1, vx = vdsE * mt; // VDMOS の Mtriode: 線形領域の傾き
            if (vx < vov) { id = beta * (vov - vx / 2) * vx * (1 + lam * vdsE); gm = beta * vx * (1 + lam * vdsE); gds = beta * mt * (vov - vx) * (1 + lam * vdsE) + beta * (vov - vx / 2) * vx * lam; }
            else { id = (beta / 2) * vov * vov * (1 + lam * vdsE); gm = beta * vov * (1 + lam * vdsE); gds = (beta / 2) * vov * vov * lam; }
          }
          gm *= dov;
          st.devNew.set(e.name, { vgs, vds, id: pol * (rev ? -id : id), gm, gds });
          // ドレイン → ソースの電流（実際の向き）を、制限後の電圧のまわりで線形化して I = K + Σ c·v
          //   通常:  I = pol·(id − gm·vgs − gds·vds) + gm·(vg − vs) + gds·(vd − vs)
          //   逆:    I = −pol·(id − gm·vgd − gds·vsd) − gm·(vg − vd) − gds·(vs − vd)   （vgd = vgs − vds、vsd = −vds）
          let K, cs;
          if (!rev) { K = pol * (id - gm * vgs - gds * vds); cs = [[g, gm], [s, -gm - gds], [d, gds]]; }
          else { K = -pol * (id - gm * (vgs - vds) - gds * -vds); cs = [[g, -gm], [d, gm + gds], [s, -gds]]; }
          for (const [kk, cc] of cs) { add(d, kk, cc); add(s, kk, -cc); }
          addB(d, -K); addB(s, K);
          if (tran) {
            capStamp(`${e.name}#cgs`, g, s, m.CGSO ? m.CGSO * (e.W ?? 1) : 0);
            capStamp(`${e.name}#cgd`, g, d, st.capVal.get(`${e.name}#cgd`) ?? this.mosCgd(e, v(g) - v(d)));
          }
          break;
        }
        case 'OA': {
          // 入力 → 内部ノード: 電流 gm (v+ − v−) を 1Ω と容量へ（開ループ利得 A、極 GBW/A）。出力 = 電源の間で飽和する電圧源 ＋ 出力抵抗
          const m = e.model;
          const [ip, im, out, vp, vn] = n;
          const A0 = m.A ?? 1e5, gbw = m.GBW ?? 1e6, rout = m.ROUT ?? 10;
          const it = e.inner;
          // 内部ノード: (A0)(v+ − v−) を 1Ω に → 電圧 = A0 (v+ − v−)。容量で極を作る
          add(it, ip, -A0); add(it, im, A0); add(it, it, 1);
          capStamp(`${e.name}#c`, it, 0, 1 / (2 * Math.PI * (gbw / A0)));
          // 出力: 枝 r の電圧源 vx = f(v(it), v(vp), v(vn))、vx と out の間に rout
          const r = e.br;
          const vhiOff = m.VOH ?? 1.5, vloOff = m.VOL ?? 0.05;
          const hasRails = n.length >= 5; // 電源ピンがつながっていなければ ±15V で飽和
          const vh = hasRails ? v(vp) - vhiOff : 15, vl = hasRails ? v(vn) + vloOff : -15;
          const mid = (vh + vl) / 2, half = Math.max(0.05, (vh - vl) / 2);
          // 飽和の奥へ一度に飛ばないよう、内部ノードの電圧を飽和の少し外までに制限して線形化する（ダイオードの電圧の制限と同じ考え方）
          let vit = v(it);
          {
            // 飽和の深さ u = (v_int − mid)/half。線形の所（|u| ≤ 3）から飽和の奥へ一度に飛ぶときは、飽和の入口（|u| = 3）で止める。
            // 同じ側の飽和の奥どうしは止めない（出力は平らで往復しない。積分器が深く振り切れた解に一度で届く）
            const ds = st.dev.get(e.name), uu = (vit - mid) / half;
            if (ds && ctx.limit && !ctx.oaLinear && Math.abs(uu) > 3 && !(Math.abs(ds.u) >= 3 - 1e-9 && Math.sign(uu) === Math.sign(ds.u))) {
              vit = mid + Math.sign(uu) * 3 * half; st.noncon = true;
            }
          }
          // 動作点を求める最初の段階は飽和させない（線形の解を出発点にする）
          const u = ctx.oaLinear ? 0 : (vit - mid) / half, th = ctx.oaLinear ? 0 : Math.tanh(Math.max(-30, Math.min(30, u)));
          const f = ctx.oaLinear ? vit : mid + half * th;
          const sech2 = 1 - th * th;
          // f = mid + half·tanh(u)、u = (v_int − mid)/half、mid = (vh+vl)/2、half = (vh−vl)/2
          const dfdvit = ctx.oaLinear ? 1 : sech2;
          const dfdvh = ctx.oaLinear ? 0 : 0.5 + th / 2 - (sech2 * (1 + u)) / 2;
          const dfdvl = ctx.oaLinear ? 0 : 0.5 - th / 2 - (sech2 * (1 - u)) / 2;
          // 枝の行: v(out) + rout·i − f = 0（i は内部の電圧源から out へ流れ出る電流）
          A[r * N + r] += rout;
          addR(r, out, 1);
          addR(r, it, -dfdvit);
          if (hasRails) { addR(r, vp, -dfdvh); addR(r, vn, -dfdvl); }
          b[r] = f - dfdvit * vit - (hasRails ? dfdvh * v(vp) + dfdvl * v(vn) : 0);
          addC(out, r, -1); // 枝電流 i は out へ流れ込む
          st.devNew.set(e.name, { f, u });
          break;
        }
        case 'B': {
          // 式 f(x) を今の解のまわりで線形化（微分は数値で）
          const t = tran ? ctx.t : 0;
          const f0 = e.fn(x, t);
          if (!Number.isFinite(f0)) throw new SimError(`${e.name}: 式の値が数になりません（${e.expr}）`);
          const grads = [];
          let c0 = f0;
          for (const j of e.vars) {
            const xj = x[j], dx = 1e-6 * Math.max(1, Math.abs(xj));
            x[j] = xj + dx; const f1 = e.fn(x, t); x[j] = xj;
            const g = (f1 - f0) / dx;
            if (Number.isFinite(g) && g !== 0) { grads.push([j, g]); c0 -= g * xj; }
          }
          st.devNew.set(e.name, { f: f0, grads });
          if (e.mode === 'V') {
            const r = e.br;
            addC(n[0], r, 1); addC(n[1], r, -1);
            addR(r, n[0], 1); addR(r, n[1], -1);
            for (const [j, g] of grads) A[r * N + j] -= g;
            b[r] = c0;
          } else {
            // 電流は + から素子の中を通って − へ（I 源と同じ向き）
            for (const [j, g] of grads) { if (n[0]) A[(n[0] - 1) * N + j] += g; if (n[1]) A[(n[1] - 1) * N + j] -= g; }
            addB(n[0], -c0); addB(n[1], c0);
          }
          break;
        }
        case 'F': addC(n[0], e.cbr, e.gain); addC(n[1], e.cbr, -e.gain); break;
        case 'H': {
          const r = e.br;
          addC(n[0], r, 1); addC(n[1], r, -1);
          addR(r, n[0], 1); addR(r, n[1], -1);
          A[r * N + e.cbr] -= e.gain;
          break;
        }
        case 'S': case 'W': {
          const m = e.model, cur = e.type === 'W';
          const gon = 1 / (m.RON ?? 1), goff = 1 / (m.ROFF ?? 1e12);
          const vt = cur ? (m.IT ?? 0) : (m.VT ?? 0), vh = cur ? (m.IH ?? 0) : (m.VH ?? 0);
          const vc = cur ? x[e.cbr] : v(n[2]) - v(n[3]);
          // ヒステリシス（VH>0）: 前の刻みの状態で閾値が変わる。VH<0 は vt±|vh| でなめらか（LTspice と同じ）。VH=0 は ±1mV（1µA）でなめらかに
          let c = vt, w = cur ? 1e-6 : 1e-3;
          if (vh < 0) w = -vh;
          else if (vh > 0) { const on = st.sw?.get(e.name) ?? !!e.init; c = on ? vt - vh : vt + vh; }
          const { g, dg } = switchG(vc, c, w, gon, goff);
          const vab = v(n[0]) - v(n[1]);
          st.devNew.set(e.name, { g, on: vc > c, i: g * vab });
          cond(n[0], n[1], g);
          const gp = dg * vab, K = -gp * vc;
          if (gp) {
            if (cur) { addC(n[0], e.cbr, gp); addC(n[1], e.cbr, -gp); }
            else { add(n[0], n[2], gp); add(n[0], n[3], -gp); add(n[1], n[2], -gp); add(n[1], n[3], gp); }
            addB(n[0], -K); addB(n[1], K);
          }
          break;
        }
        case 'T': {
          // 端子 1・2 の枝電流 i1・i2（端子へ流れ込む）。進む波: v1 − Z0·i1 = (v2 + Z0·i2)(t − Td)
          const r1 = e.br, r2 = e.br2;
          addC(n[0], r1, 1); addC(n[1], r1, -1); addC(n[2], r2, 1); addC(n[3], r2, -1);
          if (ctx.ac) break; // 周波数で変わるので lineAC が入れる
          if (!tran) { addR(r1, n[0], 1); addR(r1, n[1], -1); addR(r1, n[2], -1); addR(r1, n[3], 1); A[r2 * N + r1] = 1; A[r2 * N + r2] = 1; break; }
          addR(r1, n[0], 1); addR(r1, n[1], -1); A[r1 * N + r1] -= e.z0;
          addR(r2, n[2], 1); addR(r2, n[3], -1); A[r2 * N + r2] -= e.z0;
          const [w1, w2] = lineAt(st.tl.get(e.name), ctx.t - e.td);
          b[r1] = w2; b[r2] = w1;
          break;
        }
        case 'A': {
          // 論理: 出力は時刻だけで決まる電圧（内部抵抗 Rout）
          const com = n[7], g = 1 / (e.p.ROUT ?? 1), vq = this.gateLevel(e, st, tran ? ctx.t : null), vh = e.p.VHIGH ?? 1, vl = e.p.VLOW ?? 0;
          for (const [i, vo] of [[6, vq], [5, vh + vl - vq]]) if (n[i] !== com) { cond(n[i], com, g); addB(n[i], g * vo); addB(com, -g * vo); }
          break;
        }
        case 'K': break; // 結合は下でまとめて（インダクタの行の b は上で = で入れるので、その後に足す）
        default: throw new SimError(`扱えない素子: ${e.type}（${e.name}）`);
      }
    }
    if (!tran && ctx.force) for (const [i, val] of ctx.force) { add(i, i, 1e6); addB(i, val * 1e6); }
    // 結合したインダクタ（トランス）: v1 = L1 di1/dt + M di2/dt。台形則なら係数 2M/h、後退オイラーなら M/h
    if (tran) {
      for (const cp of this.couplings) {
        const req = trap ? (2 * cp.M) / h : cp.M / h;
        const ra = cp.a.br, rb = cp.b.br;
        const ia = (st.inds.get(cp.a.name) || { i: 0 }).i, ib = (st.inds.get(cp.b.name) || { i: 0 }).i;
        A[ra * N + rb] -= req; b[ra] -= req * ib;
        A[rb * N + ra] -= req; b[rb] -= req * ia;
      }
    }
    return { A, b };
  }

  diodeCap(vd, gd, m) { return junctionCap(vd, m.CJO || 0, m.VJ ?? 1, m.M ?? 0.5, m.FC ?? 0.5) + (m.TT || 0) * gd; }
  /** ゲート・ドレイン間の容量。VDMOS は Vgd で Cgdmin〜Cgdmax に変わる（LTspice・ngspice の式） */
  mosCgd(e, vgd) {
    const m = e.model, W = e.W ?? 1;
    if (m.CGDMAX == null) return (m.CGDO || 0) * W;
    const x = (m.type === 'pmos' ? -vgd : vgd) * (m.A ?? 1), s = (m.CGDMAX - (m.CGDMIN ?? 0)) / (1 + Math.PI / 2);
    return (s * (x > 0 ? Math.tanh(x) : Math.atan(x)) + m.CGDMAX - s) * W;
  }
  bjtCaps(vbe, vbc, gm, m) {
    return {
      cbe: junctionCap(vbe, m.CJE || 0, m.VJE ?? 0.75, m.MJE ?? 0.33, m.FC ?? 0.5) + (m.TF || 0) * gm,
      cbc: junctionCap(vbc, m.CJC || 0, m.VJC ?? 0.75, m.MJC ?? 0.33, m.FC ?? 0.5),
    };
  }

  /** ニュートン法。収束しなければ null */
  newton(x0, ctx, maxIt = 100) {
    let x = Float64Array.from(x0);
    const st = ctx.state;
    for (let it = 0; it < maxIt; it++) {
      st.devNew = new Map();
      st.noncon = false;
      const { A, b } = this.assemble(x, { ...ctx, limit: it > 0 || !!ctx.limitFirst });
      const noncon = st.noncon;
      let xn;
      try { xn = solveReal(A, b, this.size); } catch (e) { if (e instanceof SimError) return null; throw e; }
      if (!xn.every(Number.isFinite)) return null;
      let ok = it > 0 && !noncon;
      for (let i = 0; i < this.size; i++) {
        const tol = this.reltol * Math.max(Math.abs(xn[i]), Math.abs(x[i])) + (i < this.nn ? this.vntol : this.abstol * 1e3);
        if (Math.abs(xn[i] - x[i]) > tol) { ok = false; break; }
      }
      st.dev = st.devNew;
      x = xn;
      if (ok) return { x, iters: it + 1 };
    }
    return null;
  }

  newState() { return { dev: new Map(), devNew: new Map(), caps: new Map(), inds: new Map(), capVal: new Map(), sw: new Map(), tl: new Map(), gate: new Map() }; }

  /** 論理の出力の電圧（t = null なら落ち着いた値）。遷移は [t0, t1, 前, 後] の並び */
  gateLevel(e, st, t) {
    const vh = e.p.VHIGH ?? 1, vl = e.p.VLOW ?? 0, g = st.gate.get(e.name);
    const lv = (q) => (q ? vh : vl);
    if (!g) return lv(e.p.IC > (vh + vl) / 2);
    if (t == null) return lv(g.out);
    let y = g.base;
    for (const [t0, t1, to] of g.ev) { if (t <= t0) break; y = t >= t1 ? lv(to) : y + ((lv(to) - y) * (t - t0)) / (t1 - t0); }
    return y;
  }
  gateInputs(e, x) { const c = e.ni[7] ? x[e.ni[7] - 1] : 0; return [0, 1, 2, 3, 4].map((i) => (e.ni[i] ? x[e.ni[i] - 1] : 0) - c); }

  /** 動作点。論理があれば、入力と出力が合うまで繰り返す */
  solveOp(ctx = {}, x0 = null) {
    const st = ctx.state || this.newState();
    for (const e of this.gates) if (!st.gate.has(e.name)) { const q = e.p.IC > ((e.p.VHIGH ?? 1) + (e.p.VLOW ?? 0)) / 2; st.gate.set(e.name, { q, out: q, ev: [], base: 0 }); }
    let r = this.solveOp1({ ...ctx, state: st }, x0);
    for (let k = 0; k < 60 && this.gates.length; k++) {
      let ch = false;
      for (const e of this.gates) { const g = st.gate.get(e.name), q = logicNext(e, this.gateInputs(e, r.x), g); if (q !== g.out) { g.out = q; ch = true; } }
      if (!ch) break;
      r = this.solveOp1({ ...ctx, state: st }, r.x);
    }
    for (const e of this.gates) { const g = st.gate.get(e.name); g.base = this.gateLevel(e, st, null); }
    return r;
  }

  /** 動作点（直流）。うまく収束しないときは GMIN を段階的に下げ、それでもだめなら電源を 0 から上げる */
  solveOp1(ctx = {}, x0 = null) {
    const st = ctx.state || this.newState();
    const base = { mode: 'dc', state: st, dcOverride: ctx.dcOverride, srcScale: ctx.srcScale, force: ctx.force, forceI: ctx.forceI };
    // .nodeset: 指定した電圧に寄せて解いた結果を出発点にする
    if (this.nodeset?.length && !x0) { const g = this.newton(new Float64Array(this.size), { ...base, force: [...this.nodeset, ...(ctx.force || [])] }, 150); st.dev = new Map(); if (g) x0 = g.x; }
    let x = x0 || new Float64Array(this.size);
    // オペアンプがあれば、まず飽和させずに解き、それを出発点にする
    if (!x0 && this.elements.some((e) => e.type === 'OA')) {
      const lin = this.newton(x, { ...base, oaLinear: true }, 150);
      if (lin) x = lin.x;
      st.dev = new Map(); // 飽和の深さ（u）は線形の解から測り直す
    }
    let r = this.newton(x, base, 150);
    if (r) return { x: r.x, state: st, method: 'newton' };
    // GMIN ステップ
    st.dev = new Map();
    // 解けなければ下げ幅を細かくしてやり直す（ngspice の dynamic gmin stepping と同じ考え）
    const saved = () => [Float64Array.from(x), new Map(st.dev)];
    let ok = true, good = null, gm = 1e-2, fac = 10;
    x = new Float64Array(this.size);
    for (let k = 0; ; k++) {
      r = this.newton(x, { ...base, gmin: gm > 1e-12 ? gm : 0 }, 150);
      if (r) { x = r.x; if (gm <= 1e-12) break; good = { gm, s: saved() }; if (r.iters < 40) fac = Math.min(10, fac * fac); gm = gm / fac; } else {
        fac = Math.sqrt(fac);
        if (!good || fac < 1.0005 || k > 400) { ok = false; break; }
        x = good.s[0]; st.dev = new Map(good.s[1]); gm = good.gm / fac;
      }
    }
    if (ok) return { x, state: st, method: 'gmin' };
    // 電源ステップ
    st.dev = new Map();
    x = new Float64Array(this.size);
    for (let s = 0, ds = 0.05, last = saved(); s < 1;) {
      const to = Math.min(1, s + ds);
      r = this.newton(x, { ...base, srcScale: to * (ctx.srcScale ?? 1) }, 200);
      if (r) { x = r.x; s = to; last = saved(); ds = Math.min(0.1, ds * 1.5); continue; }
      ds /= 4; x = last[0]; st.dev = new Map(last[1]);
      if (ds < 1e-5) throw new SimError(`動作点が求まりません（電源を ${Math.round(to * 100)}% まで上げたところで収束しません）`);
    }
    return { x, state: st, method: 'source' };
  }

  /** 論理の Q（無ければ /Q）から流れ出る電流 */
  gateI(e, st, x, ctx) {
    const k = e.ni[6] !== e.ni[7] ? 6 : 5, v = (n) => (n ? x[n - 1] : 0), q = this.gateLevel(e, st, ctx.mode === 'tran' ? ctx.t : null);
    return ((k === 6 ? q : (e.p.VHIGH ?? 1) + (e.p.VLOW ?? 0) - q) - (v(e.ni[k]) - v(e.ni[7]))) / (e.p.ROUT ?? 1);
  }

  // ---------------- 結果の取り出し ----------------
  signalNames() {
    const out = [];
    for (let i = 1; i <= this.nn; i++) if (!this.nodeNames[i].includes('#')) out.push(`V(${this.nodeNames[i]})`);
    for (const e of this.elements) if (!e.internal && e.type !== 'G') out.push(`I(${e.name})`);
    return out;
  }

  /** 解 x と素子の状態から、全信号の値（同じ順） */
  signals(x, st, ctx = {}) {
    const v = (n) => (n ? x[n - 1] : 0);
    const out = [];
    for (let i = 1; i <= this.nn; i++) if (!this.nodeNames[i].includes('#')) out.push(x[i - 1]);
    for (const e of this.elements) {
      if (e.internal || e.type === 'G') continue;
      const n = e.ni;
      let i = 0;
      switch (e.type) {
        case 'R': i = (v(n[0]) - v(n[1])) / e.value; break;
        case 'C': i = ctx.mode === 'tran' ? (st.caps.get(e.name)?.i ?? 0) : 0; break;
        case 'V': case 'L': case 'E': i = x[e.br]; break;
        case 'OA': i = x[e.br]; break; // 出力ピンから流れ出る電流を正
        case 'I': i = (ctx.mode === 'tran' ? waveValue(e, ctx.t) : e.dc || 0) * (ctx.srcScale ?? 1); break;
        case 'D': i = st.dev.get(e.name)?.id ?? 0; break;
        case 'Q': i = st.dev.get(e.name)?.ic ?? 0; break;
        case 'M': i = st.dev.get(e.name)?.id ?? 0; break;
        case 'H': i = x[e.br]; break;
        case 'B': i = e.mode === 'V' ? x[e.br] : (st.dev.get(e.name)?.f ?? e.fn(x, ctx.t ?? 0)); break;
        case 'F': i = e.gain * x[e.cbr]; break;
        case 'S': case 'W': i = st.dev.get(e.name)?.i ?? 0; break;
        default: break;
      }
      out.push(i);
    }
    return out;
  }

  // ---------------- 解析 ----------------
  /** 動作点: { names, values, devices: [{ name, type, ... }] } */
  op() {
    const r = this.solveOp();
    const names = this.signalNames(), values = this.signals(r.x, r.state);
    const devices = [];
    const v = (n) => (n ? r.x[n - 1] : 0);
    for (const e of this.elements) {
      if (e.internal) continue;
      const d = r.state.dev.get(e.name);
      const n = e.ni;
      if (e.type === 'R') { const i = (v(n[0]) - v(n[1])) / e.value; devices.push({ name: e.name, type: 'R', i, p: i * (v(n[0]) - v(n[1])) }); }
      if (e.type === 'D') devices.push({ name: e.name, type: 'D', vd: d.vd, i: d.id, p: d.vd * d.id });
      if (e.type === 'Q') devices.push({ name: e.name, type: 'Q', vbe: (e.model.type === 'pnp' ? -1 : 1) * d.vbe, vce: v(n[0]) - v(n[2]), ic: d.ic, ib: d.ib, p: d.ic * (v(n[0]) - v(n[2])) + d.ib * (v(n[1]) - v(n[2])) });
      if (e.type === 'M') devices.push({ name: e.name, type: 'M', vgs: v(n[1]) - v(n[2]), vds: v(n[0]) - v(n[2]), id: d.id, p: d.id * (v(n[0]) - v(n[2])) });
      if (e.type === 'V') devices.push({ name: e.name, type: 'V', i: r.x[e.br], p: -r.x[e.br] * (v(n[0]) - v(n[1])) });
    }
    return { names, values, devices, method: r.method };
  }

  /**
   * 直流スイープ: 源 src の値を values の順に変える（2 つ目の源 src2 は外側のループ）
   * @returns { names, x: 値, y: [信号ごとの配列], groups: 2 つ目の値ごとの区切り }
   */
  dc(src, values, src2 = null, values2 = [null]) {
    const same = (s) => s && (this.byName.has(s) ? s : this.elements.find((e) => e.name.toLowerCase() === s.toLowerCase())?.name ?? s);
    src = same(src); src2 = same(src2);
    for (const s of [src, src2].filter(Boolean)) { const e = this.byName.get(s); if (!e || !['V', 'I'].includes(e.type)) throw new SimError(`スイープする電源 ${s} がありません（電圧源・電流源の名前）`); }
    const names = this.signalNames();
    const y = names.map(() => []);
    const xs = [], groups = [];
    for (const v2 of values2) {
      const st = this.newState();
      let x = null;
      groups.push({ value: v2, start: xs.length });
      for (const val of values) {
        const ov = new Map([[src, val]]);
        if (src2) ov.set(src2, v2);
        let r;
        try { r = x && !this.gates.length ? this.newton(x, { mode: 'dc', state: st, dcOverride: ov }, 100) : null; } catch { r = null; }
        if (!r) r = this.solveOp({ state: this.newState(), dcOverride: ov });
        x = r.x;
        const s = this.signals(x, r.state || st);
        xs.push(val);
        s.forEach((q, i) => y[i].push(q));
      }
    }
    return { names, x: xs, y, groups };
  }

  /**
   * 小信号の交流解析（動作点で線形化）
   * @param freqs 周波数（Hz）の並び
   * @returns { names, f, re: [[]], im: [[]] }
   */
  ac(freqs) {
    const { G, Cm, bsrc, bsrcI, st } = this.acMatrices();
    const N = this.size;
    // 電圧源の直流分は AC では 0（b を AC の値だけにする）。G の b は使わない
    const names = this.signalNames();
    const re = names.map(() => []), im = names.map(() => []);
    for (const f of freqs) {
      const w = 2 * Math.PI * f;
      const Ar = Float64Array.from(G), Ai = new Float64Array(N * N);
      for (let i = 0; i < N * N; i++) Ai[i] = w * Cm[i];
      this.lineAC(Ar, Ai, w);
      const [xr, xi] = solveComplex(Ar, Ai, Float64Array.from(bsrc), Float64Array.from(bsrcI), N);
      const sr = this.acSignals(xr, xi, st, w, true), si = this.acSignals(xr, xi, st, w, false);
      sr.forEach((q, i) => re[i].push(q));
      si.forEach((q, i) => im[i].push(q));
    }
    return { names, f: freqs.slice(), re, im };
  }

  /** 伝送線路の交流の式 v1 − Z0·i1 = e^{−jωTd}(v2 + Z0·i2) を行列に（T = 転置した行列） */
  lineAC(Ar, Ai, w, T = false) {
    const N = this.size;
    for (const e of this.lines) {
      const c = Math.cos(w * e.td), s = -Math.sin(w * e.td), n = e.ni;
      const put = (r, col, re, im) => { const k = T ? col * N + r : r * N + col; Ar[k] += re; Ai[k] += im; };
      const nv = (r, i, re, im) => { if (n[i]) put(r, n[i] - 1, re, im); };
      for (const [r, r2, a, b] of [[e.br, e.br2, 0, 2], [e.br2, e.br, 2, 0]]) {
        nv(r, a, 1, 0); nv(r, a + 1, -1, 0); put(r, r, -e.z0, 0);
        nv(r, b, -c, -s); nv(r, b + 1, c, s); put(r, r2, -c * e.z0, -s * e.z0);
      }
    }
  }

  /**
   * 2 端子対の特性（.net）: 入力の源（と Rser）・出力の終端を外し、Rin・Rout で終端して S を求め、Z・Y に直す
   * @param port { src, rin, out: { a, b } | null, rout, rElem: 出力の抵抗の名前 }
   */
  net(port, freqs) {
    const { G, Cm } = this.acMatrices(), N = this.size;
    const { el } = this.srcVector(port.src);
    const g = Float64Array.from(G);
    let p1 = el.ni.slice(0, 2);
    if (el.type === 'V') { for (let j = 0; j < N; j++) g[el.br * N + j] = 0; g[el.br * N + el.br] = 1; }
    const addG = ([a, b], y) => { if (a) g[(a - 1) * N + a - 1] += y; if (b) g[(b - 1) * N + b - 1] += y; if (a && b) { g[(a - 1) * N + b - 1] -= y; g[(b - 1) * N + a - 1] -= y; } };
    const rser = this.byName.get(`${el.name}#rser`);
    if (rser) p1 = [rser.ni[0], el.ni[1]];
    const R1 = port.rin || rser?.value || 1;
    let p2 = null, R2 = port.rout || 1;
    if (port.rElem) { const r = this.byName.get(port.rElem); p2 = r.ni; addG(p2, -1 / r.value); R2 = port.rout || r.value; } else if (port.out) p2 = [port.out.a, port.out.b ?? '0'].map((x) => { const i = this.findNode(x); if (i == null) throw new SimError(`.net: ノード ${x} が回路にありません`); return i; });
    addG(p1, 1 / R1); if (p2) addG(p2, 1 / R2);
    const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]], sub2 = (a, b) => [a[0] - b[0], a[1] - b[1]], add2 = (a, b) => [a[0] + b[0], a[1] + b[1]];
    const div = (a, b) => { const m = b[0] * b[0] + b[1] * b[1]; return m ? [(a[0] * b[0] + a[1] * b[1]) / m, (a[1] * b[0] - a[0] * b[1]) / m] : [Infinity, 0]; }, k = (a, s) => [a[0] * s, a[1] * s];
    const cols = p2 ? ['S11', 'S21', 'S12', 'S22', 'Zin', 'Zout', 'Z11', 'Z12', 'Z21', 'Z22', 'Y11', 'Y12', 'Y21', 'Y22'] : ['S11', 'Zin'];
    const re = cols.map(() => []), im = cols.map(() => []), I = [1, 0];
    for (const f of freqs) {
      const w = 2 * Math.PI * f;
      // 電流源 √(4/R) を終端に並列に入れると、反射・透過が S の定義どおりになる
      const s = (p, R) => {
        const Ar = Float64Array.from(g), Ai = Cm.map((c) => c * w), b = new Float64Array(N);
        this.lineAC(Ar, Ai, w);
        if (p[0]) b[p[0] - 1] += 2 / Math.sqrt(R); if (p[1]) b[p[1] - 1] -= 2 / Math.sqrt(R);
        const [xr, xi] = solveComplex(Ar, Ai, b, new Float64Array(N), N);
        return ([a, c], Rq) => [((a ? xr[a - 1] : 0) - (c ? xr[c - 1] : 0)) / Math.sqrt(Rq), ((a ? xi[a - 1] : 0) - (c ? xi[c - 1] : 0)) / Math.sqrt(Rq)];
      };
      const a1 = s(p1, R1), s11 = sub2(a1(p1, R1), I), zin = k(div(add2(I, s11), sub2(I, s11)), R1);
      let row = [s11, zin];
      if (p2) {
        const s21 = a1(p2, R2), a2 = s(p2, R2), s22 = sub2(a2(p2, R2), I), s12 = a2(p1, R1), x = mul(s12, s21), rr = Math.sqrt(R1 * R2);
        const dz = sub2(mul(sub2(I, s11), sub2(I, s22)), x), dy = sub2(mul(add2(I, s11), add2(I, s22)), x);
        row = [s11, s21, s12, s22, zin, k(div(add2(I, s22), sub2(I, s22)), R2),
          k(div(add2(mul(add2(I, s11), sub2(I, s22)), x), dz), R1), k(div(k(s12, 2), dz), rr), k(div(k(s21, 2), dz), rr), k(div(add2(mul(sub2(I, s11), add2(I, s22)), x), dz), R2),
          k(div(add2(mul(sub2(I, s11), add2(I, s22)), x), dy), 1 / R1), k(div(k(s12, -2), dy), 1 / rr), k(div(k(s21, -2), dy), 1 / rr), k(div(add2(mul(add2(I, s11), sub2(I, s22)), x), dy), 1 / R2)];
      }
      row.forEach(([a, b], i) => { re[i].push(a); im[i].push(b); });
    }
    return { names: cols, re, im };
  }

  /** 動作点で線形化した行列: 導通 G・容量 Cm（jω を掛ける）・AC の源 */
  acMatrices() {
    const op = this.solveOp();
    const st = op.state;
    // 動作点での導通の行列 G（tran モードの h→∞ 相当）と、容量の行列 C
    st.devNew = new Map();
    const { A: G } = this.assemble(op.x, { mode: 'dc', state: st, ac: true });
    st.dev = st.devNew;
    const N = this.size;
    const Cm = new Float64Array(N * N);
    const addC = (i, j, c) => { if (i && j) Cm[(i - 1) * N + (j - 1)] += c; };
    const capC = (a, b, c) => { if (!c) return; addC(a, a, c); addC(b, b, c); addC(a, b, -c); addC(b, a, -c); };
    const bsrc = new Float64Array(N), bsrcI = new Float64Array(N);
    for (const e of this.elements) {
      const n = e.ni;
      const d = st.dev.get(e.name);
      if (e.type === 'C') capC(n[0], n[1], e.value);
      if (e.type === 'L') Cm[e.br * N + e.br] -= e.value;
      if (e.type === 'K') { const cp = this.couplings.find((x) => x.name === e.name); Cm[cp.a.br * N + cp.b.br] -= cp.M; Cm[cp.b.br * N + cp.a.br] -= cp.M; }
      if (e.type === 'D') capC(e.inner || n[0], n[1], this.diodeCap(d.vd, d.gd, e.model));
      if (e.type === 'Q') { const c = this.bjtCaps(d.vbe, d.vbc, d.gm, e.model); capC(n[1], n[2], c.cbe); capC(n[1], n[0], c.cbc); }
      if (e.type === 'M') { capC(n[1], n[2], e.model.CGSO ? e.model.CGSO * (e.W ?? 1) : 0); capC(n[1], n[0], this.mosCgd(e, (n[1] ? op.x[n[1] - 1] : 0) - (n[0] ? op.x[n[0] - 1] : 0))); }
      if (e.type === 'OA') capC(e.inner, 0, 1 / (2 * Math.PI * ((e.model.GBW ?? 1e6) / (e.model.A ?? 1e5))));
      if (e.type === 'V' && e.ac) { const ph = ((e.ac.ph || 0) * Math.PI) / 180; bsrc[e.br] = (e.ac.mag || 0) * Math.cos(ph); bsrcI[e.br] = (e.ac.mag || 0) * Math.sin(ph); }
      if (e.type === 'I' && e.ac) {
        const ph = ((e.ac.ph || 0) * Math.PI) / 180, re = (e.ac.mag || 0) * Math.cos(ph), im = (e.ac.mag || 0) * Math.sin(ph);
        if (n[0]) { bsrc[n[0] - 1] -= re; bsrcI[n[0] - 1] -= im; }
        if (n[1]) { bsrc[n[1] - 1] += re; bsrcI[n[1] - 1] += im; }
      }
    }
    return { G, Cm, bsrc, bsrcI, st, x: op.x };
  }

  /** 出力 V(a, b) の行列の行（ノード名 → 位置）。I(電圧源) なら枝の行 */
  outVector(out) {
    const N = this.size, e = new Float64Array(N);
    if (out.i) {
      const el = this.elements.find((x) => x.name.toLowerCase() === String(out.i).toLowerCase());
      if (!el || el.br == null) throw new SimError(`出力の電流 I(${out.i}) は電圧源・インダクタなどの名前にしてください`);
      e[el.br] = 1;
      return e;
    }
    for (const [nm, sgn] of [[out.a, 1], [out.b, -1]]) {
      if (nm == null || nm === '0' || /^gnd$/i.test(nm)) continue;
      const i = this.findNode(nm);
      if (!i) throw new SimError(`出力のノード ${nm} が回路にありません`);
      e[i - 1] += sgn;
    }
    return e;
  }

  /** 入力の源（V・I）の右辺（大きさ 1）。V: 枝の行、I: + から − へ流す */
  srcVector(name) {
    const N = this.size, b = new Float64Array(N);
    const el = this.elements.find((x) => x.name.toLowerCase() === String(name).toLowerCase() && (x.type === 'V' || x.type === 'I'));
    if (!el) throw new SimError(`入力の源 ${name} がありません（電圧源・電流源の名前）`);
    if (el.type === 'V') b[el.br] = 1;
    else { const [p, q] = el.ni; if (p) b[p - 1] -= 1; if (q) b[q - 1] += 1; }
    return { b, el };
  }

  /**
   * 雑音解析（.noise）: 抵抗の熱雑音 4kT/R、ダイオード・バイポーラのショット雑音 2qI、MOSFET のチャネルの熱雑音 8kT·gm/3。
   * 1/f 雑音（KF）は含めない。出力の雑音は随伴（転置）行列を 1 回解いて全部の源の伝達をまとめて求める
   * @param out { a, b }（V(a,b)）または { i: 電圧源 }、src 入力の源（入力換算に使う）
   * @returns { f, onoise, inoise（V/√Hz または A/√Hz）, gain, contrib: [{ name, kind, rms }], totalOut, totalIn }
   */
  noise(out, src, freqs) {
    const { G, Cm, st } = this.acMatrices();
    const N = this.size, eo = this.outVector(out), { b: bs } = this.srcVector(src);
    const kT = this.vt * QE;
    const v = (i) => i;
    // 雑音の源: 電流の電力密度 S [A²/Hz] を p → q の間に
    const srcs = [];
    const push = (name, kind, p, q, S, F = 0) => { if ((S > 0 || F > 0) && Number.isFinite(S + F)) srcs.push({ name, kind, p: v(p), q: v(q), S, F }); };
    // 1/f 雑音 KF·I^AF/f
    const flick = (m, i) => (m.KF > 0 && i ? m.KF * Math.pow(Math.abs(i), m.AF ?? 1) : 0);
    for (const e of this.elements) {
      const n = e.ni, d = st.dev.get(e.name);
      if (e.type === 'R' && !e.quiet) push(e.name.replace(/#[a-z]+$/, ''), '熱雑音', n[0], n[1], (4 * kT) / e.value);
      if (e.type === 'D' && !e.model.NOISELESS) {
        if (e.inner) push(`${e.name}`, 'RS の熱雑音', n[0], e.inner, (4 * kT) / e.model.RS);
        push(e.name.replace(/#.*$/, ''), 'ショット雑音', e.inner || n[0], n[1], 2 * QE * Math.abs(d?.id ?? 0));
        push(e.name, '1/f 雑音', e.inner || n[0], n[1], 0, flick(e.model, d?.id));
      }
      if (e.type === 'Q') { push(e.name, 'ショット雑音（Ic）', n[0], n[2], 2 * QE * Math.abs(d?.ic ?? 0)); push(e.name, 'ショット雑音（Ib）', n[1], n[2], 2 * QE * Math.abs(d?.ib ?? 0)); push(e.name, '1/f 雑音', n[1], n[2], 0, flick(e.model, d?.ib)); }
      if (e.type === 'M') push(e.name, 'チャネルの熱雑音', n[0], n[2], (8 * kT * Math.abs(d?.gm ?? 0)) / 3);
      if (e.type === 'M' && e.jfet) push(e.name, '1/f 雑音', n[0], n[2], 0, flick(e.model, d?.id));
      if (e.type === 'A') for (const i of [5, 6]) if (n[i] !== n[7]) push(e.name, '熱雑音', n[i], n[7], (4 * kT) / (e.p.ROUT ?? 1));
      // OTA の入力換算の雑音 en・in（1/f の角 enk・ink、同相 incm・incmk）
      if (e.ota) {
        const { p, g } = e.ota, x = e.ota.n.map((y) => this.nodeIndex.get(y)), gm = Math.max(0, ...(d?.grads || []).filter(([j]) => j === x[0] - 1 || j === x[1] - 1).map(([, q]) => Math.abs(q)));
        const s = (k) => (p[k] ?? 0) ** 2, c = (k) => s(k) * (p[`${k}K`] ?? 0);
        if (g) push(e.name, '入力の電圧雑音', n[0], n[1], s('EN') * gm * gm, c('EN') * gm * gm);
        push(e.name, '入力の電流雑音', x[0], x[1], s('IN'), c('IN'));
        for (const k of [0, 1]) push(e.name, '入力の電流雑音（同相）', x[k], x[2], s('INCM'), c('INCM'));
      }
      if (e.type === 'S' || e.type === 'W') if (!e.model.NOISELESS) push(e.name, '熱雑音', n[0], n[1], 4 * kT * (d?.g ?? 0));
    }
    const on = [], inn = [], gain = [];
    const per = srcs.map(() => []);
    for (const f of freqs) {
      const w = 2 * Math.PI * f;
      // 転置: Aᵀ y = e_out → 出力 = yᵀ b（どの源の右辺 b にも使える）
      const Ar = new Float64Array(N * N), Ai = new Float64Array(N * N);
      for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) { Ar[j * N + i] = G[i * N + j]; Ai[j * N + i] = w * Cm[i * N + j]; }
      this.lineAC(Ar, Ai, w, true);
      const [yr, yi] = solveComplex(Ar, Ai, Float64Array.from(eo), new Float64Array(N), N);
      let tot = 0;
      srcs.forEach((s, k) => {
        // 電流 1A を p から素子の中を通って q へ（I 源と同じ）→ 右辺 b[p] = −1、b[q] = +1
        const hr = (s.q ? yr[s.q - 1] : 0) - (s.p ? yr[s.p - 1] : 0), hi = (s.q ? yi[s.q - 1] : 0) - (s.p ? yi[s.p - 1] : 0);
        const pw = (hr * hr + hi * hi) * (s.S + s.F / f);
        per[k].push(pw); tot += pw;
      });
      let gr = 0, gi = 0;
      for (let i = 0; i < N; i++) if (bs[i]) { gr += yr[i] * bs[i]; gi += yi[i] * bs[i]; }
      const g = Math.hypot(gr, gi);
      on.push(Math.sqrt(tot)); gain.push(g); inn.push(g > 0 ? Math.sqrt(tot) / g : NaN);
    }
    // 帯域で積分（点の間はべき乗で結ぶ。ngspice と同じ考え方で、対数の刻みでも誤差が小さい）
    const integ = (ys) => {
      let a = 0;
      for (let k = 1; k < freqs.length; k++) {
        const f1 = freqs[k - 1], f2 = freqs[k], y1 = ys[k - 1], y2 = ys[k];
        if (!(y1 > 0) || !(y2 > 0) || !(f1 > 0)) { a += ((y1 + y2) / 2) * (f2 - f1); continue; }
        const ex = Math.log(y2 / y1) / Math.log(f2 / f1);
        a += Math.abs(ex + 1) < 1e-10 ? y1 * f1 * Math.log(f2 / f1) : ((y1 * f1) / (ex + 1)) * (Math.pow(f2 / f1, ex + 1) - 1);
      }
      return a;
    };
    const byName = new Map();
    srcs.forEach((s, k) => { const key = `${s.name}\u0000${s.kind}`; byName.set(key, (byName.get(key) || 0) + integ(per[k])); });
    const contrib = [...byName].map(([k, p]) => { const [name, kind] = k.split('\u0000'); return { name, kind, rms: Math.sqrt(p) }; }).sort((a, b) => b.rms - a.rms);
    const totalOut = Math.sqrt(integ(on.map((x) => x * x)));
    const totalIn = Math.sqrt(integ(inn.map((x) => (Number.isFinite(x) ? x * x : 0))));
    return { f: freqs.slice(), onoise: on, inoise: inn, gain, contrib, totalOut, totalIn };
  }

  /**
   * 伝達関数（.tf）: 動作点での直流の小信号利得・入力抵抗・出力抵抗
   * @returns { gain, rin, rout }
   */
  tf(out, src) {
    const op = this.solveOp();
    const st = op.state;
    st.devNew = new Map();
    const { A: G } = this.assemble(op.x, { mode: 'dc', state: st });
    st.dev = st.devNew;
    const N = this.size;
    const eo = this.outVector(out);
    const { b, el } = this.srcVector(src);
    const x = solveReal(Float64Array.from(G), Float64Array.from(b), N);
    const dot = (a, c) => a.reduce((s, q, i) => s + q * c[i], 0);
    const gain = dot(eo, x);
    let rin;
    if (el.type === 'V') rin = -1 / x[el.br];
    else { const [p, q] = el.ni; rin = (q ? x[q - 1] : 0) - (p ? x[p - 1] : 0); }
    // 出力抵抗: 出力の端子に 1A を入れたときの電圧（電流の出力は電圧源の枝なので求めない）
    let rout = NaN;
    if (!out.i) { const x2 = solveReal(Float64Array.from(G), Float64Array.from(eo), N); rout = dot(eo, x2); }
    return { gain, rin, rout };
  }

  /** AC の信号（実部 or 虚部） */
  acSignals(xr, xi, st, w, real) {
    const x = real ? xr : xi, xo = real ? xi : xr;
    const v = (n) => (n ? x[n - 1] : 0), vo = (n) => (n ? xo[n - 1] : 0);
    const out = [];
    for (let i = 1; i <= this.nn; i++) if (!this.nodeNames[i].includes('#')) out.push(x[i - 1]);
    for (const e of this.elements) {
      if (e.internal || e.type === 'G') continue;
      const n = e.ni, d = st.dev.get(e.name);
      let i = 0;
      switch (e.type) {
        case 'R': i = (v(n[0]) - v(n[1])) / e.value; break;
        // i = jωC v → 実部 = −ωC Im(v)、虚部 = ωC Re(v)
        case 'C': i = (real ? -1 : 1) * w * e.value * (vo(n[0]) - vo(n[1])); break;
        case 'V': case 'L': case 'E': i = x[e.br]; break;
        case 'OA': i = x[e.br]; break;
        case 'D': i = (d?.gd ?? 0) * (v(e.inner || n[0]) - v(n[1])); break;
        // 小信号のコレクタ電流 = ∂Ic/∂vbe·vbe + ∂Ic/∂vbc·vbc（極性は両方に掛かるので消える。容量の電流は含めない）
        case 'Q': i = (d?.gm ?? 0) * (v(n[1]) - v(n[2])) + (d?.gmc ?? 0) * (v(n[1]) - v(n[0])); break;
        case 'M': i = (d?.gm ?? 0) * (v(n[1]) - v(n[2])) + (d?.gds ?? 0) * (v(n[0]) - v(n[2])); break;
        case 'H': i = x[e.br]; break;
        case 'B': i = e.mode === 'V' ? x[e.br] : (d?.grads || []).reduce((acc, [j, g]) => acc + g * x[j], 0); break;
        case 'F': i = e.gain * x[e.cbr]; break;
        case 'S': case 'W': i = (d?.g ?? 0) * (v(n[0]) - v(n[1])); break;
        default: break;
      }
      out.push(i);
    }
    return out;
  }

  /** 伝送線路: 時刻 t の波を覚える */
  pushLines(st, t, xx) {
    for (const e of this.lines) {
      const h = st.tl.get(e.name) || { t: [], a: [], b: [] }, n = e.ni, vv = (k) => (k ? xx[k - 1] : 0);
      h.t.push(t); h.a.push(vv(n[0]) - vv(n[1]) + e.z0 * xx[e.br]); h.b.push(vv(n[2]) - vv(n[3]) + e.z0 * xx[e.br2]);
      // 古い波は捨てる
      if (h.t.length > 4096 && h.t[2048] < t - e.td) { h.t.splice(0, 2048); h.a.splice(0, 2048); h.b.splice(0, 2048); }
      st.tl.set(e.name, h);
    }
  }

  /** 容量・インダクタの初期状態 */
  initHistory(st, xx, uic) {
    const v = (xx, n) => (n ? xx[n - 1] : 0);
    for (const e of this.elements) {
      const n = e.ni;
      if (e.type === 'C') st.caps.set(e.name, { v: e.ic != null && uic ? e.ic : v(xx, n[0]) - v(xx, n[1]), i: 0 });
      if (e.type === 'L') st.inds.set(e.name, { v: 0, i: e.ic != null && uic ? e.ic : xx[e.br] });
      if (e.type === 'D') { const vd = v(xx, e.inner || n[0]) - v(xx, n[1]); st.caps.set(`${e.name}#cj`, { v: vd, i: 0 }); const d = st.dev.get(e.name); st.capVal.set(`${e.name}#cj`, this.diodeCap(vd, d?.gd ?? 0, e.model)); }
      if (e.type === 'Q') {
        st.caps.set(`${e.name}#cbe`, { v: v(xx, n[1]) - v(xx, n[2]), i: 0 }); st.caps.set(`${e.name}#cbc`, { v: v(xx, n[1]) - v(xx, n[0]), i: 0 });
        const d = st.dev.get(e.name); if (d) { const c = this.bjtCaps(d.vbe, d.vbc, d.gm, e.model); st.capVal.set(`${e.name}#cbe`, c.cbe); st.capVal.set(`${e.name}#cbc`, c.cbc); }
      }
      if (e.type === 'M') { st.caps.set(`${e.name}#cgs`, { v: v(xx, n[1]) - v(xx, n[2]), i: 0 }); const vgd = v(xx, n[1]) - v(xx, n[0]); st.caps.set(`${e.name}#cgd`, { v: vgd, i: 0 }); st.capVal.set(`${e.name}#cgd`, this.mosCgd(e, vgd)); }
      if (e.type === 'OA') st.caps.set(`${e.name}#c`, { v: v(xx, e.inner), i: 0 });
    }
  }

  /** 刻みの誤差を見る状態: 容量（C 素子・オペアンプの中の容量）の両端と、インダクタの電流 */
  lteStates() {
    const lteCaps = [], lteInds = [];
    for (const e of this.elements) {
      if (e.type === 'C') lteCaps.push([e.ni[0], e.ni[1]]);
      if (e.type === 'OA') lteCaps.push([e.inner, 0]);
      // 素子の容量（接合・ゲート）も状態（時定数がそれだけで決まる回路がある）
      if (e.type === 'D' && !e.internal && (e.model.CJO || e.model.TT)) lteCaps.push([e.inner || e.ni[0], e.ni[1]]);
      if (e.type === 'Q' && (e.model.CJE || e.model.CJC || e.model.TF)) lteCaps.push([e.ni[1], e.ni[2]], [e.ni[1], e.ni[0]]);
      if (e.type === 'M' && (e.model.CGSO || e.model.CGDO || e.model.CGDMAX)) lteCaps.push([e.ni[1], e.ni[2]], [e.ni[1], e.ni[0]]);
      if (e.type === 'L') lteInds.push(e.br);
    }
    return { lteCaps, lteInds };
  }

  /** 予測（直前の 2 点から直線で）からのずれ。4 を超えたら刻みを詰める */
  lteError({ lteCaps, lteInds }, xn, x, xPrev, k) {
    let err = 0;
    // 刻みの誤差は「状態」（容量の電圧・インダクタの電流）の予測からのずれで見る（ngspice が電荷で見るのと同じ考え）。
    // 節点の電圧で見ると、接合容量だけでつながった浮いた節点（トランスの 2 次側・ブリッジの出力など）が
    // 台形則で 1 刻みごとに振れ、刻みが育たなくなる。状態が 1 つも無い回路だけ、節点の電圧で見る
    const vv = (xx, n) => (n ? xx[n - 1] : 0);
    const judge = (now, cur, prev, abs) => {
      const pred = cur + (cur - prev) * k;
      const e = Math.abs(now - pred) / (this.reltol * 10 * Math.max(Math.abs(now), Math.abs(cur)) + abs);
      if (e > err) err = e;
    };
    if (lteCaps.length || lteInds.length) {
      for (const [a, c] of lteCaps) judge(vv(xn, a) - vv(xn, c), vv(x, a) - vv(x, c), vv(xPrev, a) - vv(xPrev, c), 1e-3);
      for (const br of lteInds) judge(xn[br], x[br], xPrev[br], 1e-6);
    } else {
      for (let i = 0; i < this.nn; i++) judge(xn[i], x[i], xPrev[i], 1e-3);
    }
    return err;
  }

  /** 論理の入力がしきい値を横切るまでの割合（横切らなければ 1） */
  gateCross(x, xn) {
    let f = 1;
    for (const e of this.gates) {
      const a = this.gateInputs(e, x), b = this.gateInputs(e, xn);
      for (const i of logicInputs(e)) for (const th of logicThresholds(e)) if ((a[i] - th) * (b[i] - th) < 0) f = Math.min(f, (th - a[i]) / (b[i] - a[i]));
    }
    return f;
  }

  /** 受け入れた刻みで、容量・インダクタ・スイッチの履歴を更新 */
  commit(st, xn, hh, method) {
    const v = (xx, n) => (n ? xx[n - 1] : 0);
    for (const e of this.elements) {
      const n = e.ni;
      const upd = (key, a, c, C) => {
        if (!C) return;
        const s = st.caps.get(key) || { v: 0, i: 0 };
        const vn = v(xn, a) - v(xn, c);
        const geq = method === 'trap' ? (2 * C) / hh : C / hh;
        const i = method === 'trap' ? geq * (vn - s.v) - s.i : geq * (vn - s.v);
        st.caps.set(key, { v: vn, i });
      };
      if (e.type === 'C') upd(e.name, n[0], n[1], e.value);
      if (e.type === 'L') st.inds.set(e.name, { v: v(xn, n[0]) - v(xn, n[1]), i: xn[e.br] });
      if (e.type === 'D') { const key = `${e.name}#cj`; upd(key, e.inner || n[0], n[1], st.capVal.get(key)); const d = st.dev.get(e.name); st.capVal.set(key, this.diodeCap(d.vd, d.gd, e.model)); }
      if (e.type === 'Q') {
        upd(`${e.name}#cbe`, n[1], n[2], st.capVal.get(`${e.name}#cbe`)); upd(`${e.name}#cbc`, n[1], n[0], st.capVal.get(`${e.name}#cbc`));
        const d = st.dev.get(e.name); const c = this.bjtCaps(d.vbe, d.vbc, d.gm, e.model); st.capVal.set(`${e.name}#cbe`, c.cbe); st.capVal.set(`${e.name}#cbc`, c.cbc);
      }
      if (e.type === 'M') { upd(`${e.name}#cgs`, n[1], n[2], e.model.CGSO ? e.model.CGSO * (e.W ?? 1) : 0); upd(`${e.name}#cgd`, n[1], n[0], st.capVal.get(`${e.name}#cgd`)); st.capVal.set(`${e.name}#cgd`, this.mosCgd(e, v(xn, n[1]) - v(xn, n[0]))); }
      if (e.type === 'OA') upd(`${e.name}#c`, e.inner, 0, 1 / (2 * Math.PI * ((e.model.GBW ?? 1e6) / (e.model.A ?? 1e5))));
      if (e.type === 'S' || e.type === 'W') st.sw.set(e.name, !!st.dev.get(e.name)?.on);
    }
  }

  /** 論理の出力の変化を予約し、その時刻を返す */
  stepGates(st, t, x, trMin) {
    const bps = [];
    for (const e of this.gates) {
      const g = st.gate.get(e.name), q = logicNext(e, this.gateInputs(e, x), g);
      if (q === g.out) continue;
      g.out = q;
      const t0 = t + (e.p.TD ?? 0), tr = q ? e.p.TRISE ?? 0 : e.p.TFALL ?? e.p.TRISE ?? 0, t1 = t0 + Math.max(tr, trMin);
      if (g.ev.length > 64) { const old = g.ev.filter((v) => v[1] <= t); if (old.length) { g.base = old[old.length - 1][2] ? e.p.VHIGH ?? 1 : e.p.VLOW ?? 0; g.ev = g.ev.filter((v) => v[1] > t); } }
      g.ev.push([t0, t1, q]);
      bps.push(t0, t1);
    }
    return bps;
  }

  /**
   * 過渡解析（台形則・刻みは自動）
   * @param tstep 出力の刻みの目安、tstop 終了時刻
   * @param opt { tstart: 記録を始める時刻, tmax: 刻みの上限, uic: 初期値 0 から（動作点を求めない）, maxPoints, onProgress, shouldStop }
   * @returns { names, t, y }
   */
  async tran(tstep, tstop, opt = {}) {
    if (!(tstop > 0)) throw new SimError('終了時刻は 0 より大きくしてください');
    const tdMin = Math.min(...this.lines.map((e) => e.td), Infinity);
    if (tstop / tdMin > 1e6) throw new SimError('伝送線路・delay() の遅れが、終了時刻に比べて短すぎます（100 万分の 1 まで）');
    const tmax = Math.min(opt.tmax || Infinity, tstep > 0 ? tstep : tstop / 50, tstop / 50, tdMin);
    const names = this.signalNames();
    const T = [], Y = names.map(() => []);
    let st = this.newState(), x;
    if (opt.uic) x = new Float64Array(this.size);
    else { const r = this.solveOp({ force: opt.ic?.v, forceI: opt.ic?.i, srcScale: opt.startup ? 0 : 1 }); x = r.x; st = r.state; }
    if (opt.uic) for (const [i, val] of opt.ic?.v || []) x[i - 1] = val;
    if (opt.uic) for (const [e, val] of opt.ic?.i || []) x[e.br] = val;
    // startup: 電源を 0 から 20µs で立ち上げる（LTspice と同じ）
    const scaleAt = (t) => (opt.startup ? Math.min(1, t / 20e-6) : 1);
    if (opt.uic) for (const e of this.gates) { const q = e.p.IC > ((e.p.VHIGH ?? 1) + (e.p.VLOW ?? 0)) / 2; st.gate.set(e.name, { q, out: q, ev: [], base: 0 }); st.gate.get(e.name).base = this.gateLevel(e, st, null); }
    this.initHistory(st, x, opt.uic);
    this.pushLines(st, 0, x);
    for (const e of this.elements) if (e.type === 'S' || e.type === 'W') st.sw.set(e.name, opt.uic ? !!e.init : !!st.dev.get(e.name)?.on);
    if (opt.uic) {
      // 初期値 0（容量の初期電圧 IC= があればそれ）から、t=0 で一度解く
      const r = this.newton(x, { mode: 'tran', t: 0, h: 1e-15, method: 'be', state: st, srcScale: scaleAt(0) }, 200);
      if (r) x = r.x;
    }
    const record = (t, xx, ctxR) => { if (t >= (opt.tstart || 0) - 1e-18) { T.push(t); this.signals(xx, st, ctxR).forEach((q, i) => Y[i].push(q)); } };
    record(0, x, { mode: 'tran', t: 0, srcScale: scaleAt(0) });
    // 波形の角
    const bps = [...new Set(this.elements.filter((e) => e.type === 'V' || e.type === 'I').flatMap((e) => breakpoints(e, tstop)).filter((b) => b > 0 && b < tstop))].sort((a, b) => a - b);
    if (opt.startup && tstop > 20e-6) bps.push(20e-6);
    // 伝送線路: 角は Td ずつ遅れて何度も届く（反射）。論理の遷移も途中で足す
    for (const e of this.lines) { const base = bps.length ? bps.slice(0, 2000) : []; for (const b of base) for (let k = 1; k <= 20 && b + k * e.td < tstop; k++) bps.push(b + k * e.td); }
    if (this.lines.length || opt.startup) { const u = [...new Set(bps)].sort((a, b) => a - b).filter((b, i, l) => !i || b - l[i - 1] > tstop * 1e-12); bps.length = 0; for (const b of u) bps.push(b); }
    const addBp = (b) => { if (!(b > t && b < tstop)) return; let i = bi; while (i < bps.length && bps[i] < b) i++; if (bps[i] !== b) bps.splice(i, 0, b); };
    let bi = 0;
    let t = 0;
    let h = Math.min(tmax, tstop / 1000, ...(bps.length ? [bps[0] / 2] : []), tstep > 0 ? tstep / 4 : Infinity);
    const hmin = Math.max(tstop * 1e-12, 1e-18);
    const lte = this.lteStates();
    let first = true; // 角の直後は後退オイラー（台形則の振動を抑える）
    let xPrev = Float64Array.from(x), tPrev = 0;
    const maxPts = opt.maxPoints || 200000;
    let steps = 0, rejects = 0, lastYield = Date.now();
    while (t < tstop * (1 - 1e-12)) {
      while (bi < bps.length && bps[bi] <= t * (1 + 1e-12) + 1e-21) bi++;
      let hh = Math.min(h, tmax, tstop - t);
      let hitBp = false;
      if (bi < bps.length && t + hh >= bps[bi] - hmin) { hh = bps[bi] - t; hitBp = true; }
      const method = first ? 'be' : 'trap';
      const ctxT = { mode: 'tran', t: t + hh, h: hh, method, state: st, srcScale: scaleAt(t + hh) };
      // 予測（直前の 2 点から直線で）
      const r = this.newton(x, ctxT, 50);
      let accept = !!r, err = 0;
      if (r && !first && t > tPrev) {
        const k = hh / (t - tPrev);
        err = this.lteError(lte, r.x, x, xPrev, k);
        if (err > 4 && hh > hmin * 10) accept = false;
      }
      // 論理: しきい値を横切る時刻まで刻みを詰める
      if (accept && this.gates.length) {
        const trip = Math.max(tmax * 1e-3, hmin * 10);
        if (hh > trip) {
          const f = this.gateCross(x, r.x);
          const hn = f * hh + trip * 0.5;
          if (f < 1 && hn < hh * 0.9) { h = hn; rejects++; continue; }
        }
      }
      if (!accept) {
        h = hh / (r ? Math.min(4, Math.max(2, Math.sqrt(err / 4) * 1.5)) : 8);
        rejects++;
        if (h < hmin) throw new SimError(`時刻 ${t.toExponential(3)}s で刻みが小さくなりすぎました（収束しません）`);
        continue;
      }
      // 受け入れ: 容量・インダクタの履歴を更新
      const xn = r.x;
      this.commit(st, xn, hh, method);
      xPrev = x; tPrev = t;
      x = xn; t += hh;
      this.pushLines(st, t, x);
      for (const b of this.stepGates(st, t, x, tstop * 1e-9)) addBp(b);
      record(t, x, { mode: 'tran', t, srcScale: scaleAt(t) });
      steps++;
      if (T.length > maxPts) throw new SimError(`点の数が ${maxPts} を超えました（終了時刻を短くするか、刻みを大きくしてください）`);
      first = hitBp;
      // 次の刻み
      const grow = r.iters <= 4 ? 2 : r.iters <= 10 ? 1.2 : 0.7;
      const errFac = err > 0 ? Math.min(2, Math.max(0.5, Math.sqrt(4 / err))) : 2;
      h = Math.min(tmax, hh * Math.min(grow, errFac));
      if (hitBp) h = Math.min(h, (bps[bi + 1] ? (bps[bi + 1] - t) : tmax) / 4, tmax / 4);
      if (opt.onProgress && Date.now() - lastYield > 150) {
        lastYield = Date.now();
        opt.onProgress(t / tstop);
        await new Promise((res) => setTimeout(res, 0));
        if (opt.shouldStop?.()) throw new SimError('中止しました');
      }
    }
    return { names, t: T, y: Y, steps, rejects };
  }
}

/** 周波数の並び（SPICE の dec・oct・lin と同じ） */
export function freqList(type, points, fstart, fstop) {
  const out = [];
  if (!(fstart > 0) || !(fstop >= fstart)) throw new SimError('周波数の範囲が正しくありません');
  if (type === 'lin') { const n = Math.max(1, Math.round(points)); for (let i = 0; i < n; i++) out.push(n === 1 ? fstart : fstart + ((fstop - fstart) * i) / (n - 1)); return out; }
  const per = Math.max(1, Math.round(points)), base = type === 'oct' ? 2 : 10;
  const k = Math.log(fstop / fstart) / Math.log(base);
  const n = Math.floor(k * per + 1e-9);
  for (let i = 0; i <= n; i++) out.push(fstart * Math.pow(base, i / per));
  if (out[out.length - 1] < fstop * (1 - 1e-9)) out.push(fstop);
  return out;
}

/** 値の並び（直流スイープ） */
export function sweepList(start, stop, step) {
  if (!(step !== 0) || !Number.isFinite(step)) throw new SimError('刻みを 0 以外にしてください');
  const n = Math.floor((stop - start) / step + 1e-9);
  if (n < 0) throw new SimError('刻みの符号が範囲と合っていません');
  if (n > 100000) throw new SimError('点の数が多すぎます（10 万点まで）');
  const out = [];
  for (let i = 0; i <= n; i++) out.push(start + step * i);
  return out;
}
