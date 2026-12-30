// 動かしながら試すための計算: 終わりを決めずに時間を進める過渡解析。
// 計算の式は engine.js の tran と同じもの（容量・インダクタの履歴、刻みの誤差、論理の遷移）を使う。
// 途中で値やスイッチを変えても、コンデンサの電圧とコイルの電流は続きから始まる。
import { Simulator, SimError, breakpoints, waveValue } from './engine.js';

/** 信号源の次の角（パルスの立ち上がりなど）。t より後で一番近いもの。無ければ Infinity */
export function nextCorner(e, t) {
  const w = e.wave, eps = Math.abs(t) * 1e-12 + 1e-18;
  if (!w) return Infinity;
  let best = Infinity;
  const see = (x) => { if (Number.isFinite(x) && x > t + eps && x < best) best = x; };
  const p = w.p || [];
  if (w.type === 'pulse' && p[6] > 0) {
    const [, , td = 0, tr0 = 0, tf0 = 0, pw = Infinity, per, nc = 0] = p, tr = tr0 || 1e-12, tf = tf0 || 1e-12;
    const k0 = Math.max(0, Math.floor((t - td) / per) - 1);
    for (let k = k0; k < k0 + 4; k++) { if (nc > 0 && k >= nc) break; const b = td + k * per; for (const x of [b, b + tr, b + tr + pw, b + tr + pw + tf]) see(x); }
    return best;
  }
  if (w.type === 'pwl' && w.repeat) {
    const T = p[p.length - 2];
    if (T > 0) { const k0 = Math.max(0, Math.floor(t / T) - 1); for (let k = k0; k < Math.min(k0 + 3, w.repeat); k++) for (let i = 0; i < p.length; i += 2) see(k * T + p[i]); return best; }
  }
  for (const x of breakpoints(e, 1e30)) see(x);
  return best;
}

/** 信号源の周期（秒）。繰り返さなければ 0 */
export function periodOf(e) {
  const w = e.wave, p = w?.p || [];
  if (!w || (e.type !== 'V' && e.type !== 'I')) return 0;
  if (w.type === 'sin') return p[1] && p[2] > 0 ? 1 / p[2] : 0;
  if (w.type === 'pulse') return p[6] > 0 && Number.isFinite(p[6]) ? p[6] : 0;
  if (w.type === 'sffm') return p[4] > 0 ? 1 / p[4] : p[2] > 0 ? 1 / p[2] : 0;
  if (w.type === 'pwl') return w.repeat && p[p.length - 2] > 0 ? p[p.length - 2] : 0;
  return 0;
}

/**
 * 見やすい時間の進み方: 信号源があれば一番遅い信号の 1 周期、無ければ R・C・L の時定数を、およそ 1 秒で見せる。
 * @returns { T: 見せる 1 くぎり（秒）, fast: 一番速い周期（秒。無ければ 0） }
 */
/** 波を止めて中心の電圧にした信号源（ほかの信号だけを見るとき） */
export const hush = (e) => ({ ...e, wave: undefined, dc: ['sin', 'pulse', 'exp', 'sffm', 'noise'].includes(e.wave?.type) ? e.wave.p[0] || 0 : e.dc || 0 });

export function autoTime(elements) {
  const per = elements.map(periodOf).filter((x) => x > 0);
  if (per.length) return { T: Math.max(...per), fast: Math.min(...per) };
  const R = elements.filter((e) => e.type === 'R' && !e.internal && e.value >= 1 && e.value < 1e8);
  const gm = (l) => (l.length ? Math.exp(l.reduce((a, e) => a + Math.log(e.value), 0) / l.length) : 1e3);
  const near = (e) => { const l = R.filter((r) => r.n.some((n) => n !== '0' && e.n.includes(n))); return gm(l.length ? l : R); };
  const tau = [];
  const Cs = elements.filter((e) => e.type === 'C' && !/_CB$/.test(e.name) && e.value > 0), Ls = elements.filter((e) => e.type === 'L' && e.value > 0);
  for (const c of Cs) tau.push(near(c) * c.value);
  for (const l of Ls) tau.push(l.value / near(l), ...(Cs.length ? [2 * Math.PI * Math.sqrt(l.value * Math.min(...Cs.map((c) => c.value)))] : []));
  return { T: tau.length ? Math.min(10, Math.max(1e-9, Math.max(...tau))) : 1, fast: 0 };
}

export class Live {
  /** opt.tmax: 1 刻みの上限（秒） */
  constructor(circuit, opt = {}) {
    this.opt = opt; this.t = 0; this.tmax = opt.tmax || 1e-3; this.steps = 0; this.error = '';
    this.load(circuit);
  }

  /** 回路を入れ替える。前の回路があれば、同じ名前の容量の電圧・コイルの電流を引き継ぐ */
  load(circuit) {
    const old = this.sim ? { sim: this.sim, st: this.st, x: this.x } : null;
    const sim = new Simulator(circuit, this.opt.sim || {}), st = sim.newState(), x = new Float64Array(sim.size);
    if (old) {
      for (let i = 1; i <= sim.nn; i++) { const j = old.sim.nodeIndex.get(sim.nodeNames[i]); if (j) x[i - 1] = old.x[j - 1]; }
      const was = new Map(old.sim.elements.map((e) => [e.name, e]));
      for (const e of sim.elements) { const o = was.get(e.name); if (e.br != null && o?.br != null && o.type === e.type) x[e.br] = old.x[o.br]; }
    }
    // 初期電圧 IC= は、はじめて動かすときだけ
    sim.initHistory(st, x, !old);
    if (old) {
      const have = new Set(sim.elements.map((e) => e.name));
      for (const k of ['caps', 'inds', 'sw', 'gate']) for (const [n, v] of old.st[k]) if (have.has(n) || have.has(n.replace(/#[^#]*$/, ''))) st[k].set(n, structuredClone(v));
    }
    for (const e of sim.elements) if ((e.type === 'S' || e.type === 'W') && !st.sw.has(e.name)) st.sw.set(e.name, !!e.init);
    for (const e of sim.gates) if (!st.gate.has(e.name)) { const q = e.p.IC > ((e.p.VHIGH ?? 1) + (e.p.VLOW ?? 0)) / 2; st.gate.set(e.name, { q, out: q, ev: [], base: 0 }); st.gate.get(e.name).base = sim.gateLevel(e, st, null); }
    sim.pushLines(st, this.t, x);
    let r = null;
    for (const h of [1e-15, 1e-12, 1e-9]) { r = sim.newton(x, { mode: 'tran', t: this.t, h, method: 'be', state: st, srcScale: 1 }, 200); if (r) break; }
    if (r) this.x = r.x;
    else if (old) { this.x = x; } else throw new SimError('最初の状態が計算できません（電源どうしを直接つないでいないか確かめてください）');
    Object.assign(this, { sim, st, xPrev: this.x, tPrev: this.t, h: Math.min(this.tmax / 100, sim.lines.length ? Math.min(...sim.lines.map((e) => e.td)) : Infinity), first: 2, extra: [], error: '' });
    this.lte = sim.lteStates();
    this.src = sim.elements.filter((e) => (e.type === 'V' || e.type === 'I') && e.wave);
    this.corner = null;
  }

  /** 1 刻み進める。until: ここを越えない */
  step(until) {
    const { sim, st } = this, tmax = Math.min(this.tmax, ...sim.lines.map((e) => e.td)), hmin = Math.max(tmax * 1e-10, Math.abs(this.t) * 1e-15, 1e-18);
    if (this.corner == null || this.corner <= this.t) this.corner = Math.min(...this.src.map((e) => nextCorner(e, this.t)), Infinity);
    while (this.extra.length && this.extra[0] <= this.t + hmin) this.extra.shift();
    const bp = Math.min(this.corner, this.extra[0] ?? Infinity);
    for (let tries = 0; tries < 200; tries++) {
      let hh = Math.min(this.h, tmax, until - this.t), hit = false;
      if (this.t + hh >= bp - hmin) { hh = Math.max(bp - this.t, hmin); hit = true; }
      const method = this.first ? 'be' : 'trap';
      const r = sim.newton(this.x, { mode: 'tran', t: this.t + hh, h: hh, method, state: st, srcScale: 1 }, 50);
      let ok = !!r, err = 0;
      if (r && !this.first && this.t > this.tPrev) {
        err = sim.lteError(this.lte, r.x, this.x, this.xPrev, hh / (this.t - this.tPrev));
        if (err > 4 && hh > hmin * 10) ok = false;
      }
      if (ok && sim.gates.length) {
        const trip = Math.max(tmax * 1e-3, hmin * 10);
        if (hh > trip) { const f = sim.gateCross(this.x, r.x), hn = f * hh + trip * 0.5; if (f < 1 && hn < hh * 0.9) { this.h = hn; continue; } }
      }
      if (!ok) {
        this.h = hh / (r ? Math.min(4, Math.max(2, Math.sqrt(err / 4) * 1.5)) : 8);
        if (this.h < hmin) break;
        continue;
      }
      sim.commit(st, r.x, hh, method);
      this.xPrev = this.x; this.tPrev = this.t; this.x = r.x; this.t += hh; this.steps++;
      sim.pushLines(st, this.t, this.x);
      const ev = sim.stepGates(st, this.t, this.x, tmax * 1e-6);
      if (ev.length) this.extra = [...this.extra, ...ev].sort((a, b) => a - b);
      // 回路を入れ替えた直後は後退オイラーを 2 回: 1 回目に出る跳びの電流が、抵抗の無いコンデンサの輪で台形則の振動として残らないように
      this.first = hit ? 1 : Math.max(0, this.first - 1);
      const grow = r.iters <= 4 ? 2 : r.iters <= 10 ? 1.2 : 0.7;
      this.h = Math.min(tmax, hh * Math.min(grow, err > 0 ? Math.min(2, Math.max(0.5, Math.sqrt(4 / err))) : 2));
      if (hit) this.h = Math.min(this.h, tmax / 4);
      return hh;
    }
    throw new SimError('計算が進まなくなりました（つなぎ方か値を見直して「最初から」を押してください）');
  }

  /**
   * 時間を dt だけ進める。budget ミリ秒を使い切ったら途中で止める（端末が追いつかないとき）。
   * @returns 進んだ時間
   */
  advance(dt, budget = 12, onStep = null) {
    const t0 = this.t, end = t0 + dt, limit = performance.now() + budget;
    while (this.t < end - Math.abs(end) * 1e-14 - dt * 1e-9) {
      this.step(end);
      onStep?.(this);
      if (performance.now() > limit) break;
    }
    return this.t - t0;
  }

  /** ノードの電圧（番号か名前） */
  v(n) { const i = typeof n === 'number' ? n : this.sim.findNode(n); return i ? this.x[i - 1] ?? 0 : 0; }

  /** 素子の各端子に流れ込む電流（A）。オペアンプの電源ピンの電流は計算に無いので 0 */
  into(e) {
    const { x, st, sim } = this, n = e.ni, v = (k) => (k ? x[k - 1] : 0), cap = (k) => st.caps.get(`${e.name}#${k}`)?.i ?? 0, d = st.dev.get(e.name);
    const two = (i) => [i, -i, ...Array(Math.max(0, n.length - 2)).fill(0)];
    switch (e.type) {
      case 'R': return two((v(n[0]) - v(n[1])) / e.value);
      case 'C': return two(st.caps.get(e.name)?.i ?? 0);
      case 'V': case 'L': case 'E': case 'H': return two(x[e.br]);
      case 'I': return two(waveValue(e, this.t));
      case 'D': return two((d?.id ?? 0) + cap('cj'));
      case 'S': case 'W': return two(d?.i ?? 0);
      case 'F': return two(e.gain * x[e.cbr]);
      case 'G': return two((e.gm ?? 0) * (v(n[2]) - v(n[3])));
      case 'B': return two(e.mode === 'V' ? x[e.br] : d?.f ?? e.fn(x, this.t));
      case 'T': return [x[e.br], -x[e.br], x[e.br2], -x[e.br2]];
      case 'OA': return [0, 0, -x[e.br], 0, 0];
      case 'Q': { const be = cap('cbe'), bc = cap('cbc'), ic = d?.ic ?? 0, ib = d?.ib ?? 0; return [ic - bc, ib + be + bc, -ic - ib - be]; }
      case 'M': { const gs = cap('cgs'), gd = cap('cgd'), id = d?.id ?? 0; return [id - gd, gs + gd, -id - gs, 0]; }
      default: return n.map(() => 0);
    }
  }

  /** 名前の頭から、部品 ref に属する素子を集める（ref・ref_XX・VXX など。サブ回路の中は ref.… ） */
  static ownerOf(name, refs) {
    const b = String(name).split(/[.#]/)[0], u = b.replace(/_[^_]*$/, '');
    for (const k of [b, u, b.slice(1), u.slice(1)]) if (refs.has(k.toLowerCase())) return refs.get(k.toLowerCase());
    return null;
  }
}
