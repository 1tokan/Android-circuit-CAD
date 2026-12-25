// 「波形で設計」で、開いている回路（回路図・読み込んだ .asc / .net）を評価する
// 回路の中身は決まっていないので、入れる信号・見る出口・種類（直流電源・信号・デジタル）は名前と波形から当て、利用者が直せる。
// 判定は波形と部品の負担だけから出す。直し方は、部品の値を実際に変えて計算し直して探す（どの部品が効くかを知っている必要がない）
import { circuitOf, runSimulation } from './run.js';
import { fourier } from './measure.js';
import { COLOR, reader, ok, info, f, pct, E12, range, RATINGS } from './lab.js';
import { spiceNum } from './units.js';

const PASSIVE = { resistor: 'R', capacitor: 'C', electrolytic: 'C', inductor: 'L' };
const UNIT = { R: 'Ω', C: 'F', L: 'H' }, NAME = { R: '抵抗', C: 'コンデンサ', L: 'コイル' };
export const KINDS = [['auto', '自動'], ['dc', '直流の電源'], ['signal', 'なめらかな信号'], ['digital', 'デジタル']];
const GOALS = [0.01, 0.02, 0.05, 0.1, 0.2];
// 部品の大きさごとの、熱にしてよい電力の目安 [W]
export const WATT = [[/0201/, 0.05], [/0402/, 0.063], [/0603/, 0.1], [/0805/, 0.125], [/1206/, 0.25], [/1210|2010/, 0.5], [/2512/, 1], [/SOT-?223|TO-?252|DPAK/i, 1], [/TO-?220/i, 1.5], [/SOT-?23/i, 0.35]];

/** ネット名から分かる電圧（+5V・3V3・VBUS・-12V） */
export function nominalOf(net) {
  const m = String(net).match(/(^|[^A-Z0-9])([+-]?)(\d{1,2})V(\d{0,2})(?![0-9])/i);
  if (m) { const v = Number(`${m[3]}.${m[4] || 0}`); return v ? (m[2] === '-' ? -v : v) : null; }
  return /^VBUS/i.test(net) ? 5 : null;
}
// 回数の決まったパルス（Ncycles）は、くり返しとみなさない
const periodOf = (e) => (!e?.wave || (e.wave.type === 'pulse' && e.wave.p[7] > 0) ? null : { sin: e.wave.p[2] > 0 ? 1 / e.wave.p[2] : null, pulse: Number.isFinite(e.wave.p[6]) && e.wave.p[6] > 0 ? e.wave.p[6] : null, sffm: e.wave.p[2] > 0 ? 1 / e.wave.p[2] : null, pwl: e.wave.repeat ? e.wave.p[e.wave.p.length - 2] : null }[e.wave.type] ?? null);
const plainName = (x) => !/[.#:]/.test(x);

/**
 * 今の回路を調べる（計算はまだしない）
 * @returns { sources, nets, parts: [変えられる R・C・L], analysis, deck, rows, guess: { src, out } }
 */
export function inspect(project, netlist) {
  const { circuit, d, s, analysis, rows, warnings } = circuitOf(project, { netlist });
  const els = circuit.elements, comps = new Map((netlist?.components || []).map((c) => [c.ref, c]));
  const known = d.deck ? null : new Set([...s.sources.map((x) => x.name), ...(netlist?.simSources || []).map((x) => x.ref), ...(netlist?.components || []).filter((c) => c.kind === 'battery').map((c) => c.ref)].map((x) => String(x).toLowerCase()));
  const sources = els.filter((e) => (e.type === 'V' || e.type === 'I') && plainName(e.name) && (!known || known.has(e.name.toLowerCase())) && (e.wave || e.dc || e.ac?.mag));
  const nets = [...new Set(els.flatMap((e) => (plainName(e.name) || !d.deck ? e.n : [])))].filter((x) => x !== '0' && !/#/.test(x) && !/^NC_/i.test(x)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  // 「負荷の代わり」「シミュレーション用」と説明のある部品は、実物ではないので熱を判定せず、直し方でも変えない
  const sham = (ref) => { const c = comps.get(ref), q = c && (project.library?.parts || []).find((x) => x.id === c.partId); return /代わり|シミュレーション用|入力抵抗/.test(q?.description || ''); };
  const own = analysis.type === 'tran' && !(d.deck && !d.analysis);
  const span = own ? parseFloat(analysis.tran.tstop) && num(analysis.tran.tstop) : 0;
  const cyc = (e) => { const T = periodOf(e); return T && T <= Math.max(0.2, span / 2) ? T : null; };
  const src = sources.find(cyc) || (own && sources.find((e) => e.wave)) || sources.find((e) => e.ac?.mag) || [...sources].sort((a, b) => Math.abs(b.dc || 0) - Math.abs(a.dc || 0))[0];
  const fed = new Set(sources.flatMap((e) => e.n));
  const load = new Set(els.filter((e) => e.type === 'R' && e.n.includes('0')).flatMap((e) => e.n));
  // 入れる電気の所からたどれるネットだけを候補に。直流を入れるなら +3V3 のような電源の名前を先に
  const hop = new Map((src?.n || []).filter((x) => x !== '0').map((x) => [x, 0])), qq = [...hop.keys()];
  while (qq.length) { const a = qq.shift(); for (const e of els) if (e.n.includes(a)) for (const b of e.n) if (b !== '0' && !hop.has(b)) { hop.set(b, hop.get(a) + 1); qq.push(b); } }
  const dcIn = src && !cyc(src) && !src.ac?.mag;
  const score = (n) => (hop.has(n) ? 0 : -15) + (dcIn && nominalOf(n) ? 8 : 0) + (/^v?out(put)?\d*$/i.test(n) ? 10 : /out/i.test(n) ? 7 : nominalOf(n) ? 5 : 0) + (load.has(n) ? 2 : 0) - (fed.has(n) ? 20 : 0) - (/^N\d+$/i.test(n) ? 1 : 0);
  const out = nets.reduce((a, b) => (a == null || score(b) > score(a) ? b : a), null);
  const parts = els.filter((e) => 'RCL'.includes(e.type) && !e.internal && plainName(e.name) && e.value > 0 && (d.deck || PASSIVE[comps.get(e.name)?.kind] === e.type)).map((e) => ({ name: e.name, type: e.type, value: e.value, n: e.n, comp: comps.get(e.name), sham: sham(e.name) }));
  return { sham, els, sources, nets, parts, analysis, own, span, d, s, rows, warnings, comps, cyc, guess: { src: src?.name || null, out } };
}
const num = (x) => { const m = String(x).trim().match(/^([\d.eE+-]+)\s*(meg|[tgkmunpfµ]?)/i); return m ? Number(m[1]) * ({ t: 1e12, g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, u: 1e-6, µ: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15 }[m[2].toLowerCase()] || 1) : NaN; };

/** 等間隔の標本（区間の割合を数えるため） */
function sample(t, y, a, b, n = 4000) {
  const o = new Float64Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) { const x = a + ((b - a) * i) / (n - 1); while (k < t.length - 2 && t[k + 1] < x) k++; const h = t[k + 1] - t[k]; o[i] = h > 0 ? y[k] + (y[k + 1] - y[k]) * Math.min(1, Math.max(0, (x - t[k]) / h)) : y[k]; }
  return o;
}
const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;

/** デジタルの形: 2 つの値・行き過ぎ・立ち上がり・いちばん短い幅。2 値でなければ null */
export function digitalShape(v, dt) {
  let lo = Infinity, hi = -Infinity;
  for (const x of v) { lo = Math.min(lo, x); hi = Math.max(hi, x); }
  const mid = (lo + hi) / 2, med = (a) => a.sort()[a.length >> 1];
  if (!(hi - lo > 1e-6)) return null;
  // 落ち着いた値 = 次に切り替わる直前の値（角が丸い波の途中の値と、行き過ぎを取り違えない）。両端の途切れた区間は使わない
  const cut = [], ends = { hi: [], lo: [] };
  for (let i = 1; i < v.length; i++) if ((v[i - 1] - mid) * (v[i] - mid) < 0) cut.push(i);
  for (let k = 1; k < cut.length; k++) {
    // 次の切り替わりの中ほどから、傾きがほぼ無くなる所まで戻る
    const from = Math.floor((cut[k] + cut[k - 1]) / 2);
    let j = cut[k], big = 0;
    for (let i = from + 1; i <= cut[k]; i++) big = Math.max(big, Math.abs(v[i] - v[i - 1]));
    while (j > from && Math.abs(v[j] - v[j - 1]) > big * 0.05) j--;
    (v[cut[k - 1]] > mid ? ends.hi : ends.lo).push(v[j]);
  }
  const H = med(ends.hi.length ? ends.hi : v.filter((x) => x > mid)), Lw = med(ends.lo.length ? ends.lo : v.filter((x) => x <= mid)), sw = H - Lw;
  if (!(sw > 0)) return null;
  let near = 0;
  for (const x of v) if (Math.abs(x - H) < sw * 0.1 || Math.abs(x - Lw) < sw * 0.1) near++;
  const m2 = (H + Lw) / 2, cross = [], rises = [];
  for (let i = 1; i < v.length; i++) if ((v[i - 1] - m2) * (v[i] - m2) < 0) {
    cross.push(i);
    const up = v[i] > v[i - 1], from = up ? Lw + sw * 0.1 : H - sw * 0.1, to = up ? H - sw * 0.1 : Lw + sw * 0.1;
    let a = i, b = i;
    while (a > 0 && (up ? v[a] > from : v[a] < from)) a--;
    while (b < v.length - 1 && (up ? v[b] < to : v[b] > to)) b++;
    rises.push((b - a) * dt);
  }
  const width = Math.min(...cross.slice(1).map((c, i) => (c - cross[i]) * dt), Infinity);
  return { hi: H, lo: Lw, swing: sw, flat: near / v.length, over: Math.max(0, hi - H, Lw - lo) / sw, rise: rises.length ? Math.max(...rises) : 0, width, edges: cross.length };
}

/** 判定に「気になる度」（0 = 良い）を付ける。直し方を探すとき、合計が小さくなる値を選ぶ */
const judge = (x, warnAt, badAt, good, text) => {
  if (x <= warnAt) return { ...ok(good), pen: 0 };
  return { s: x > badAt ? 'bad' : 'warn', text, pen: Math.log(x / warnAt) + (x > badAt ? 1 : 0.2) };
};

/**
 * 評価する回路を「波形で設計」の目的と同じ形（lab.js の RECIPES の要素）にする
 * @param cfg { src: 入れる信号の名前, out: 見るネット, kind, goal, target: 目標の電圧（空なら名前から）, part: 電流を見る部品, lock: [変えない部品] }
 */
export function ownRecipe(project, netlist, cfg0 = {}) {
  const m = inspect(project, netlist);
  const cfg = { kind: 'auto', goal: 0.05, target: '', part: '', lock: [], ...cfg0 };
  if (!m.sources.some((e) => e.name === cfg.src)) cfg.src = m.guess.src;
  if (!m.nets.includes(cfg.out)) cfg.out = m.guess.out;
  const src = m.sources.find((e) => e.name === cfg.src) || null, inNet = src ? src.n.find((x) => x !== '0') : null;
  // 出口に近い部品から並べる（GND を通らずに何個先か）
  const dist = new Map([[cfg.out, 0]]), q = [cfg.out];
  while (q.length) { const a = q.shift(); for (const e of m.els) if (e.n.includes(a)) for (const b of e.n) if (b !== '0' && !dist.has(b)) { dist.set(b, dist.get(a) + 1); q.push(b); } }
  const far = (p) => Math.min(...p.n.map((x) => dist.get(x) ?? 99));
  // 部品番号 → 出口までの近さ（U1_Q のように 1 つの部品が複数の素子になるものも）
  const farRef = (ref) => Math.min(99, ...m.els.filter((e) => e.name === ref || e.name.startsWith(`${ref}_`)).map(far));
  const isLoad = (p) => m.sham(p.name) || p.type === 'R' && p.n.includes(cfg.out) && p.n.includes('0');
  const parts = m.parts.map((p) => ({ ...p, far: far(p), load: isLoad(p) })).sort((a, b) => a.far - b.far || a.name.localeCompare(b.name, 'en', { numeric: true }));
  const slide = (id, label, unit, base, lo, hi, hint) => ({ id, label, unit, vals: [...new Set([...range(E12, lo, hi), base])].sort((a, b) => a - b), def: base, hint });
  const params = [], T0 = m.cyc(src);
  // 入れる信号（試す条件。回路には書き込まない）
  if (src) {
    const w = src.wave, sinF = w?.type === 'sin' && w.p[2] > 0, acOnly = !w && src.ac?.mag;
    if (sinF || acOnly) {
      const a = Math.abs(sinF ? w.p[1] : src.ac.mag) || 1;
      params.push({ ...slide('s.amp', `入れる信号 ${src.name} の大きさ`, src.type === 'I' ? 'A' : 'V', a, a / 100, a * 100, '山の高さ'), cond: true }, { ...slide('s.f', `入れる信号 ${src.name} の速さ`, 'Hz', sinF ? w.p[2] : 1e3, 1, 10e6, ''), cond: true });
    } else {
      const v = w?.type === 'pulse' ? w.p[1] : w ? null : src.dc;
      if (v > 0) params.push({ ...slide('s.v', `入れる電圧 ${src.name}`, src.type === 'I' ? 'A' : 'V', v, v / 10, v * 4, ''), cond: true });
    }
  }
  params.push({ id: 'len', label: '計算する長さ', choice: true, vals: [1, 3, 10], names: { 1: 'ふつう', 3: '3 倍', 10: '10 倍' }, def: 1, hint: '落ち着くまで時間がかかる回路では長くする', cond: true });
  for (const p of parts) params.push({ ...slide(`v.${p.name}`, `${p.name}（${NAME[p.type]}）`, UNIT[p.type], p.value, p.value / 100, p.value * 100, p.load ? `${p.sham ? '試すための代わりの部品' : '出口と GND の間にあるので、負荷とみなします'}（直し方を探すときは変えません）` : ''), part: p });

  /** 信号源と部品の値を当てる */
  const patch = (p) => (els) => {
    for (const e of els) {
      if (`v.${e.name}` in p && 'RCL'.includes(e.type)) e.value = p[`v.${e.name}`];
      if (e.name !== src?.name) continue;
      if ('s.f' in p) e.wave = { ...(e.wave || {}), type: 'sin', p: [e.wave?.p[0] ?? e.dc ?? 0, p['s.amp'], p['s.f'], ...(e.wave?.p.slice(3) || [])] };
      else if ('s.v' in p) { if (e.wave) e.wave = { ...e.wave, p: [e.wave.p[0], p['s.v'], ...e.wave.p.slice(2)] }; else e.dc = p['s.v']; }
    }
  };
  const timing = (p) => {
    const T = 's.f' in p ? 1 / p['s.f'] : T0, same = !('s.f' in p) || p['s.f'] === params.find((x) => x.id === 's.f').def;
    let stop = m.own && same && m.span > 0 && (!T || (src.wave && m.span >= 3 * T && m.span <= 200 * T)) ? m.span : T ? 10 * T : 50e-3;
    stop *= p.len || 1;
    const own = m.own && same ? num(m.analysis.tran.tstep) || Infinity : Infinity;
    return { T, stop, step: Math.max(Math.min(own, stop / 300, T ? T / 100 : Infinity), stop / 40000) };
  };

  async function run(p, opt = {}) {
    if (!src) throw new Error('回路に入れる電気（電源か信号）がありません');
    const { T, stop, step } = timing(p);
    const analysis = { ...m.analysis, type: 'tran', tran: { ...m.analysis.tran, tstart: '0', tmax: '', tstep: spiceNum(step), tstop: spiceNum(stop) } };
    const r = await runSimulation(project, { netlist, analysis, patch: patch(p), single: true, ...opt }), q2 = reader(r);
    return { ...assess(r, q2, p, T, stop), q: q2, gain: null, ms: r.ms, warnings: r.warnings };
  }

  function assess(r, Q, p, T, stop) {
    const vOut = `V(${cfg.out})`, y = Q.y(vOut), end = Q.t[Q.t.length - 1], checks = [], metrics = [];
    // 判定に使う区間: くり返す信号なら最後の数周期、そうでなければ最後の 2 割
    const nP = T ? Math.min(5, Math.max(1, Math.floor(end / T) - 1)) : 0, burst = !T && src.wave?.type === 'pulse' && cfg.kind !== 'dc' && !nominalOf(cfg.out) ? digitalShape(Array.from(sample(Q.t, y, 0, end)), end / 4000) : null;
    const once = burst && burst.edges >= 2 && burst.flat > 0.5, w0 = once ? 0 : T && nP * T < end ? end - nP * T : end * 0.8; // once: 1 回だけのパルスは全体を見る
    const v = sample(Q.t, y, w0, end), all = Q.stat(vOut), st = Q.stat(vOut, w0, end), dig = digitalShape(Array.from(v), (end - w0) / v.length);
    const target = Number(cfg.target) || nominalOf(cfg.out), pulse = src.wave?.type === 'pulse' && (T || once);
    // 交流（平均 0）を入れてダイオードを通り、平均のある電圧が出ていれば、整流した直流とみなす
    const rectified = src.wave?.type === 'sin' && Math.abs(src.wave.p[0]) < 0.01 * Math.abs(src.wave.p[1]) && r.elements.some((e) => e.type === 'D') && Math.abs(st.mean) > 0.45 * st.pp && Math.abs(st.mean) > 0.2;
    const kind = cfg.kind !== 'auto' ? cfg.kind : target || (Math.abs(st.mean) > 0.2 && st.pp < 0.3 * Math.abs(st.mean)) || rectified || (!T && !once) ? 'dc' : pulse && dig?.edges ? 'digital' : 'signal';
    const lines = [{ name: `出口 ${cfg.out}`, color: COLOR.out, y, main: true }], guides = [];
    const has = (s) => r.names.some((x) => x.toLowerCase() === s.toLowerCase());
    // 入口は信号源の両端の電圧（片方が GND でないトランスの 2 次側なども、そのままの波に見える）
    const inV = (n) => (n === '0' ? null : has(`V(${n})`) ? Q.y(`V(${n})`) : undefined), [ip, im] = src.n.map(inV);
    const inSig = src.type === 'V' && inNet !== cfg.out && ip !== undefined && im !== undefined ? { name: `入口 ${im || !ip ? src.name : inNet}`, color: COLOR.in, y: Array.from(Q.t, (_, k) => (ip ? ip[k] : 0) - (im ? im[k] : 0)) } : null;

    // 落ち着いたか（最後の区間と、その 1 つ前の区間の平均の差）
    const back = Q.stat(vOut, Math.max(0, w0 - (end - w0)), w0).mean, drift = Math.abs(st.mean - back) / Math.max(Math.abs(st.mean), all.pp * 0.2, 1e-9);
    if (!once && drift > 0.03 && all.pp > 1e-4) checks.push({ s: 'warn', text: `まだ落ち着いていません（最後の区間でも ${pct(drift)} 動いています）。長く計算すると、正しく判定できます`, pen: 0, ...(p.len < 10 ? { fix: { len: p.len === 1 ? 3 : 10 }, label: '長く計算する' } : {}) });

    if (kind === 'dc') {
      const rip = st.pp / Math.max(1e-6, Math.abs(target || st.mean));
      if (target) { guides.push([target, `目標 ${f(target, 'V')}`]); const e = Math.abs(st.mean - target) / Math.abs(target); checks.push(judge(e, 0.05, 0.1, `電圧は ${f(st.mean, 'V')}。目標の ${f(target, 'V')} に合っています`, `電圧が ${f(st.mean, 'V')} で、目標の ${f(target, 'V')} から ${pct(e)} ずれています`)); }
      if (Math.abs(st.mean) < 0.05 && !target) checks.push({ s: 'bad', text: `出口に直流の電圧が出ていません（${f(st.mean, 'V')}）。つながり方か、見る場所を確かめてください`, pen: 3 });
      else checks.push(judge(rip, cfg.goal, cfg.goal * 2, `波打ちは ${pct(rip)}（${f(st.pp, 'V')}）で、目標の ${pct(cfg.goal)} 以内です`, `波打ちが ${pct(rip)}（${f(st.pp, 'V')}）あります。目標は ${pct(cfg.goal)} 以内です`));
      const sgn = st.mean < 0 ? -1 : 1, peak = (sgn > 0 ? all.max : -all.min) - Math.abs(st.mean) - st.pp / 2, ov = peak / Math.max(1e-6, Math.abs(st.mean));
      if (ov > 0.03) checks.push(judge(ov, 0.1, 0.25, `電源を入れたときの行き過ぎは ${pct(ov)} です`, `電源を入れたとき、${f(sgn > 0 ? all.max : all.min, 'V')} まで行き過ぎます（${pct(ov)}）。つないだ IC を壊すことがあります`));
      const k = y.findIndex((x) => x * sgn >= Math.abs(st.mean) * 0.9);
      metrics.push(['直流の平均', f(st.mean, 'V'), COLOR.out], ['波打ち（山と谷の差）', f(st.pp, 'V'), COLOR.out]);
      if (k > 0 && Math.abs(y[0]) < Math.abs(st.mean) * 0.5) metrics.push(['立ち上がるまで', f(Q.t[k], 's')]);
    } else if (kind === 'digital' || !T) {
      if (!dig || !dig.edges) checks.push({ s: 'bad', text: '出口が 0 と 1 に切り替わっていません', pen: 4 });
      else {
        checks.push(judge(dig.over, 0.1, 0.25, `行き過ぎは ${pct(dig.over)} で、暴れていません`, `切り替わりで ${pct(dig.over)} 行き過ぎています。反射か、コイルとコンデンサの揺れです`));
        if (Number.isFinite(dig.width)) checks.push(judge(dig.rise / dig.width, 0.25, 0.6, `切り替わりは ${f(dig.rise, 's')} で、十分に速いです`, `切り替わりに ${f(dig.rise, 's')} かかり、角が丸くなっています（1 つの幅は ${f(dig.width, 's')}）`));
        metrics.push(['1 の電圧', f(dig.hi, 'V'), COLOR.out], ['0 の電圧', f(Math.abs(dig.lo) < 1e-3 ? 0 : dig.lo, 'V'), COLOR.out], ['切り替わりの時間', f(dig.rise, 's')]);
        if (inSig) { const di = digitalShape(Array.from(sample(Q.t, inSig.y, w0, end)), 1); if (di) metrics.push(['入口との大きさの比', pct(dig.swing / di.swing)]); }
      }
    } else {
      const F = 1 / T, h = fourier(Q.t, y, F, 9, nP), a1 = h.harm[0].mag, m0 = avg(v), rms = Math.sqrt(avg(v.map((x) => (x - m0) ** 2))), clean = a1 > 0 ? Math.sqrt(Math.max(0, rms * rms - (a1 * a1) / 2)) / (a1 / Math.SQRT2) : 1;
      let hiN = 0, loN = 0;
      for (const x of v) { if (x > st.max - st.pp * 0.01) hiN++; if (x < st.min + st.pp * 0.01) loN++; }
      const flat = Math.max(hiN, loN) / v.length > 0.15, ih = inSig ? fourier(Q.t, inSig.y, F, 1, nP).harm[0] : null, g = ih?.mag ? a1 / ih.mag : null;
      if (a1 < 1e-7 || (g != null && g < 0.05)) checks.push({ s: 'bad', text: `信号が出口にほとんど届いていません（${g != null ? `入口の ${pct(g)}` : f(a1, 'V')}）`, pen: 3 + (g ? Math.min(4, Math.log(0.05 / g)) : 4) });
      else if (g != null && g < 0.3) checks.push({ s: 'warn', text: `入口の ${pct(g)} に小さくなっています。わざと下げているのでなければ、出口までの部品を見直してください`, pen: 0.2 + Math.log(0.3 / g) });
      else if (g != null) checks.push({ ...ok(g > 1.05 ? `入口の ${f(g)} 倍に大きくなっています` : `入口の ${pct(g)} の大きさで届いています`), pen: 0 });
      if (!pulse && a1 >= 1e-7) checks.push(judge(clean, 0.05, flat ? 0.05 : 0.2, `波の形はきれいです（乱れ ${pct(clean)}）`, flat ? `波の頭がつぶれています（乱れ ${pct(clean)}）。電源の電圧より大きな波を出そうとしています` : h.thd / 100 > clean * 0.7 ? `波の形がゆがんでいます（乱れ ${pct(clean)}）` : `ほかの速さの揺れ（ノイズ）が ${pct(clean)} 混ざっています`));
      metrics.push(['出口の山', f(a1, 'V'), COLOR.out], ['出口の土台（直流）', f(Math.abs(m0) < 1e-4 * Math.max(1, st.pp) ? 0 : m0, 'V')]);
      if (g != null) { const ph = ((((h.harm[0].phase - ih.phase) % 360) + 540) % 360) - 180; metrics.push(['倍率', `${g >= 1 ? f(g) : g.toPrecision(2)} 倍`], ['入口とのずれ', Math.abs(ph) > 178 ? '上下が逆' : `${ph.toFixed(0)}°`]); }
    }
    checks.push(...stress(r, Q, w0, end, p));

    // 波形。入口と出口の大きさが大きく違えば段を分ける
    const [a, b] = T ? [Math.max(0, end - Math.min(3, nP) * T), end] : [0, end];
    const panels = [{ title: '電圧', unit: 'V', guides, lines }];
    if (inSig) { const ip = Q.stat(inSig.y, a, b), M = (s) => Math.max(Math.abs(s.max), Math.abs(s.min)), k = M(ip) / Math.max(1e-12, M(Q.stat(vOut, a, b))); if (k > 12 || k < 1 / 12) panels.unshift({ title: '入口', unit: 'V', small: true, lines: [inSig] }); else lines.unshift(inSig); }
    const cur = cfg.part && r.names.find((x) => x === `I(${cfg.part})`) || (cfg.part && r.names.find((x) => x.startsWith(`I(${cfg.part}_`))) || (has(`I(${src.name})`) && `I(${src.name})`);
    if (cur) panels.push({ title: '電流', unit: 'A', small: true, lines: [{ name: cur === `I(${src.name})` ? `入口 ${src.name} から流れ出る電流` : `${cfg.part} の電流`, color: COLOR.cur, y: cur === `I(${src.name})` && src.type === 'V' ? Q.y(cur).map((x) => -x) : Q.y(cur) }] });
    // 計算に入っていない部品は必ず知らせる
    const offs = r.rows.filter((x) => x.status !== 'on' && !['testpoint', 'power', 'gnd'].includes(x.kind)).map((x) => x.ref);
    if (offs.length) checks.push({ ...info(`計算に入っていない部品: ${offs.slice(0, 8).join('・')}${offs.length > 8 ? ` ほか ${offs.length - 8} 個` : ''}。動きのモデルが無い IC・コネクタなどです。その先の波形は当てになりません`), pen: 0 });
    return { checks, metrics, panels, span: T ? { t: [a, b], start: [0, end] } : { t: [0, end] }, kind };
  }

  /** 部品の負担: 抵抗・半導体の熱、コンデンサの耐圧と逆向き。重いものから 4 つまで */
  function stress(r, Q, w0, end, p) {
    const out = [], idx = new Set(r.names), zero = new Array(Q.t.length).fill(0), V = (n) => (n === '0' ? zero : idx.has(`V(${n})`) ? Q.y(`V(${n})`) : null);
    for (const e of r.elements) {
      const ref = e.name.replace(/_[A-Z0-9]+$/, ''), comp = m.comps.get(e.name) || m.comps.get(ref), who = comp ? comp.ref : e.name, i = idx.has(`I(${e.name})`) ? Q.y(`I(${e.name})`) : null;
      const a = V(e.nx?.[0] ?? e.n[0]), b = V(e.n[e.type === 'Q' || e.type === 'M' ? 2 : 1]);
      if (!i || !a || !b) continue;
      if (m.sham(who)) continue;
      const pack = `${comp?.package || ''} ${comp?.footprint || ''}`, w = WATT.find(([re]) => re.test(pack))?.[1];
      const power = () => Q.stat(i.map((x, k) => Math.abs(x * (a[k] - b[k]))), w0, end).mean;
      if (e.type === 'R' && (comp?.kind === 'resistor' || !comp)) {
        // 抵抗は大きさ（パッケージ）が分かるときだけ判定する。分からなければ 1/4W を目安に
        const P = power(), lim = w || 0.25;
        if (comp?.kind === 'resistor' || P > lim) if (P > lim * 0.6) out.push({ ...judge(P / lim, 0.6, 1, '', `${who} が ${f(P, 'W')} の熱を出します（${w ? 'この大きさ' : '小さな抵抗'}の上限の目安 ${f(lim, 'W')}）。${P > lim ? '焦げるおそれがあります' : '余裕が少ないです'}`), load: isLoad({ name: e.name, type: 'R', n: e.n }) });
      } else if ('DQM'.includes(e.type)) {
        const P = power(), lim = w || 0.5;
        if (P > lim * 0.7) out.push(judge(P / lim, 0.7, 1.4, '', `${who} が ${f(P, 'W')} の熱を出します（目安 ${f(lim, 'W')}）。放熱を考えるか、電圧の差か電流を減らしてください`));
      } else if (e.type === 'C' && comp) {
        const d = Q.stat(a.map((x, k) => x - b[k])), part = (project.library?.parts || []).find((x) => x.id === comp.partId), rate = parseFloat(String(part?.specs?.['耐圧'] || part?.name?.match(/(\d+(\.\d+)?)V\b/)?.[1] || '')), top = Math.max(Math.abs(d.max), Math.abs(d.min));
        if (comp.kind === 'electrolytic' && d.min < -0.7) out.push({ s: 'bad', text: `${who}（電解コンデンサ）に逆向きの電圧 ${f(-d.min, 'V')} がかかります。向きを確かめてください`, pen: 2 });
        if (rate > 0 && top > rate * 0.8) out.push(judge(top / rate, 0.8, 1, '', `${who} に ${f(top, 'V')} かかります（耐圧 ${rate}V）。${RATINGS.find((x) => x >= top * 1.25) || 100}V 以上のものにしてください`));
      }
    }
    // 負荷とみなした抵抗の熱は「代わりの部品」のことが多いので、赤にしない
    return out.sort((x, y) => y.pen - x.pen).slice(0, 4).map(({ load, ...x }) => (load ? { ...x, s: 'info', pen: 0 } : x));
  }

  const score = (res) => res.checks.reduce((s, c) => s + (c.pen || 0), 0);
  /**
   * 直し方を探す: 出口に近い部品の値を、大きく・小さくして計算し直し、いちばん良くなるものを選ぶ（2 個まで組み合わせる）
   * @param opt { onProgress(0〜1), shouldStop(), limitMs }
   * @returns { p, steps: [文], res }（良くならなければ steps は空）
   */
  async function auto(p0, { onProgress, shouldStop, limitMs = 60000 } = {}) {
    const t0 = Date.now(), cand = parts.filter((x) => !x.load && !(x.type === 'R' && x.value < 2) /* 配線・巻線・電流検出の小さな抵抗 */ && !cfg.lock.includes(x.name) && x.far < 99).slice(0, 8), idv = (x) => params.find((q3) => q3.id === `v.${x.name}`);
    let p = { ...p0 }, res = await run(p), n = 0;
    const steps = [];
    // 落ち着いていなければ、先に計算する長さを延ばす（波形の途中で判定しない）
    const settle = async () => { for (let l; (l = res.checks.find((c) => c.fix?.len)?.fix.len) && !shouldStop?.();) { p = { ...p, len: l }; res = await run(p); } };
    await settle();
    let best = score(res);
    const total = Math.max(1, cand.length * 6), over = () => shouldStop?.() || Date.now() - t0 > limitMs;
    const base = { dc: Q0(res), dead: res.checks.some((c) => c.pen >= 3) };
    // 目標の電圧が無いときは、出口の大きさが変わりすぎる直し方を選ばない（壊して静かにするのを防ぐ）
    const trial = async (x, val) => { const pp = { ...p, [`v.${x.name}`]: val }; try { const z = await run(pp), k = Math.abs(Math.log(Math.max(1e-6, Q0(z)) / Math.max(1e-6, base.dc))), dead = z.checks.some((c) => c.pen >= 3); return { pp, z, s: score(z) + (Number(cfg.target) || nominalOf(cfg.out) || dead || base.dead ? 0 : Math.max(0, k - 0.2)) }; } catch { return null; } };
    for (let round = 0; round < 2 && best > 0.05 && !over(); round++) {
      let top = null;
      // 大きく動かして良くならなければ、細かく動かす（目標の電圧に合わせるときなど）
      for (const dirs of [[3.3, 1 / 3.3], [1.5, 1 / 1.5]]) if (!top) for (const x of cand) for (const dir of dirs) {
        if (over()) break;
        const val = near(idv(x).vals, p[`v.${x.name}`] * dir), t = val !== p[`v.${x.name}`] && await trial(x, val);
        onProgress?.(Math.min(0.99, ++n / total));
        if (t && t.s < best - 0.02 && (!top || t.s < top.s)) top = { ...t, x, dir, val };
      }
      if (!top) break;
      // 同じ向きにもっと動かす → 行き過ぎなら戻して、変える量をなるべく小さく
      for (let k = 0; k < 3 && top.s > 0.05 && !over(); k++) { const val = near(idv(top.x).vals, top.val * top.dir), t = val !== top.val && await trial(top.x, val); if (!t || t.s >= top.s - 0.02) break; top = { ...top, ...t, val }; }
      for (let k = 0; k < 2 && !over(); k++) { const val = near(idv(top.x).vals, top.val / Math.sqrt(top.dir)), t = val !== top.val && await trial(top.x, val); if (!t || t.s > top.s + 0.02) break; top = { ...top, ...t, val }; }
      // 隣の値へ 1 つずつ
      for (let k = 0; k < 4 && top.s > 0.05 && !over(); k++) { const vs = idv(top.x).vals, i = vs.indexOf(top.val), cs = []; for (const j of [i - 1, i + 1]) if (vs[j] != null) { const t = await trial(top.x, vs[j]); if (t && t.s < top.s - 0.02) cs.push({ t, val: vs[j] }); } if (!cs.length) break; const b = cs.sort((x, y) => x.t.s - y.t.s)[0]; top = { ...top, ...b.t, val: b.val }; }
      steps.push(`${top.x.name} を ${f(p[`v.${top.x.name}`], UNIT[top.x.type])} から ${f(top.val, UNIT[top.x.type])} に`);
      p = top.pp; res = top.z; best = top.s;
    }
    await settle();
    onProgress?.(1);
    return { p, steps, res };
  }
  const Q0 = (z) => { const L = z.panels.flatMap((x) => x.lines).find((l) => l.main), s = z.q.stat(L.y, ...z.span.t); return z.kind === 'dc' ? Math.abs(s.mean) : s.pp; };
  const near = (vals, x) => vals.reduce((a, b) => (Math.abs(Math.log(b / x)) < Math.abs(Math.log(a / x)) ? b : a));

  return { id: 'own', own: true, name: m.d.deck ? m.s.deckName || '読み込んだ回路' : project.name, lead: '', params, tries: [], run, auto, cfg, info: m, src, inNet, score, far: (ref) => parts.find((x) => x.name === ref)?.far ?? farRef(ref) };
}

/** 値を書き込む先: 読み込んだネットリストなら、その行の値を書き換えた文字列（書き換えられない部品は missed に） */
export function writeDeckValues(deck, changes) {
  const missed = [];
  let text = deck;
  for (const [name, v] of changes) {
    const re = new RegExp(`^(${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]+\\S+[ \\t]+\\S+[ \\t]+)([\\d.][^\\s]*)`, 'im');
    if (re.test(text)) text = text.replace(re, (_, a) => a + spiceNum(v)); else missed.push(name);
  }
  return { text, missed };
}
