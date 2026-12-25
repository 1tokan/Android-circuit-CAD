// 入力の場所を決めて審査する（画面なし）。
// ① 電源入力だけを入れて動かす → 電源がどこまで届くか・流れる電流・部品の熱
// ② 信号入力を 1 つずつ足す → 出力までの倍率・歪み・通る周波数・途切れる所
// 計算に入らない部品（モデルの無い IC・コネクタ）の先は審査できないので、そう書く。
import { Simulator } from './engine.js';
import { Live, autoTime, hush, periodOf } from './live.js';
import { danger } from './bench.js';
import { supplySections, withSupply } from './supply.js';
import { waveStats } from './benchlog.js';
import { fourier } from './measure.js';
import { digitalShape, nominalOf, WATT } from './own.js';
import { formatValue } from './units.js';

const f = (x, u) => formatValue(Math.abs(x) < 1e-9 ? 0 : x, u, 3), pct = (x) => (x > 0 && x < 1e-4 ? '0.01% 未満' : `${Number((x * 100).toPrecision(2))}%`);
// 電源ピンらしい名前
const POWER_PIN = /^[A-Z]{0,3}V(DD|CC|IN|BAT|BUS|SYS)\d*(_[A-Z0-9]+)?$|^\+?3V3$|^\+?5V$/i;
const isSource = (e) => (e.type === 'V' || e.type === 'I') && !/[.#:]/.test(e.name);

/** 役の初期値: 直流は電源、動く波は信号。ほかに直流の電源が無い 50/60Hz は電源（AC アダプタ・コンセント） */
export function guessRole(e, all) {
  if (!e.wave) return 'power';
  return e.wave.type === 'sin' && [50, 60].includes(e.wave.p[2]) && !all.some((x) => x !== e && !x.wave && x.dc) ? 'power' : 'signal';
}
/** 回路にある電源・信号 → [{ name, role, e, node（GND でない側） }] */
export function inputsOf(bench, roles = {}) {
  const l = (bench.elements || []).filter((e) => isSource(e) && (!bench.netlist || bench.project.sim.sources.some((s) => s.name === e.name) || bench.netlist.simSources.some((s) => s.ref === e.name) || bench.netlist.components.some((c) => c.ref === e.name && c.kind === 'battery')));
  return l.filter((e) => e.wave || e.dc || roles[e.name]).map((e) => ({ name: e.name, role: roles[e.name] || guessRole(e, l), e, node: e.n.find((n) => n !== '0') }));
}
/** 場所の候補: GND 以外のネット [{ node, pin: { compId, pin } }] */
export function placesOf(bench) {
  const m = new Map();
  if (bench.netlist) { for (const c of bench.netlist.components) for (const p of c.pins) if (p.net && p.net !== 'GND' && !m.has(p.net)) m.set(p.net, { node: p.net, pin: { compId: c.compId, pin: p.num } }); } else for (const e of bench.elements || []) for (const n of e.n) if (n !== '0' && !/[.#]/.test(n) && !m.has(n)) m.set(n, { node: n, pin: null });
  // 名前を付けたネットを先に
  const auto = (n) => /^(Net-|N\d+$)/i.test(n);
  return [...m.values()].sort((a, b) => auto(a.node) - auto(b.node) || a.node.localeCompare(b.node, 'en', { numeric: true }));
}
const show = (n) => (n === '0' ? 'GND' : /^Net-\(/.test(n || '') ? n.slice(5, -1) : n);

/**
 * @param bench Bench（build 済み）
 * @param cfg { roles: { 名前: 'power'|'signal' }, limit: { 名前: A }, outs: [ネット名], pairs: { 信号の名前: [その信号で見る出力のネット名] }（無い信号は全部の出力を見る）, supply: 電源の抵抗・ノイズなど（supply.js） }
 * @param opt { shouldStop(), onProgress(文), limitMs: 1 段の計算時間の上限 }
 * @returns { sections: [{ title, checks: [{ s: 'ok'|'warn'|'bad'|'info', text, part?, node?, want? }] }], count: { bad, warn } }
 */
export async function runReview(bench, cfg, { shouldStop = () => false, onProgress = () => {}, limitMs = 8000 } = {}) {
  const inputs = inputsOf(bench, cfg.roles), power = inputs.filter((x) => x.role === 'power'), signal = inputs.filter((x) => x.role === 'signal');
  if (!inputs.length) throw new Error('電源入力か信号入力の場所を指定してください');
  const nodes = [...new Set(bench.drawing.parts.flatMap((p) => p.pins.map((q) => q.node)).concat(inputs.map((x) => x.node)))].filter((n) => n !== '0');
  const refs = new Map(bench.drawing.parts.filter((p) => p.ref && !p.power).map((p) => [p.ref.toLowerCase(), p]));

  // 使う信号だけを動かし、ほかの信号は中心の電圧で止めた回路
  const circuit = (on, ac) => withSupply(bare(on, ac), cfg.supply), bare = (on, ac) => {
    const quiet = new Set(signal.filter((x) => x !== on).map((x) => x.name));
    return { ...bench.circuit, elements: bench.elements.map((e) => {
      const c = quiet.has(e.name) && e.wave ? hush(e) : { ...e };
      if (ac && (e.type === 'V' || e.type === 'I')) c.ac = e.name === on.name ? { mag: 1, ph: 0 } : undefined;
      return c;
    }) };
  };
  const rest = () => new Promise((r) => { setTimeout(r); });
  /** T 秒動かして記録する。parts: 部品の電流・電力も */
  function record(L, T, step, parts) {
    L.tmax = step; const t = [], V = new Map(nodes.map((n) => [n, []])), idx = nodes.map((n) => [V.get(n), L.sim.findNode(n) ?? -1]), I = new Map(), own = [];
    for (const e of L.sim.elements) { if (e.internal) continue; const p = Live.ownerOf(e.name, refs); if (p || inputs.some((x) => x.name === e.name)) { const k = p?.ref || e.name; if (!I.has(k)) I.set(k, { P: [], i: [], v: [] }); own.push([I.get(k), e]); } }
    const put = () => {
      t.push(L.t); for (const [a, i] of idx) a.push(i > 0 ? L.v(i) : i === 0 ? 0 : NaN);
      if (!parts) return;
      for (const x of I.values()) x.sum = 0;
      for (const [x, e] of own) { const c = L.into(e); e.ni.forEach((n, k) => { x.sum += (n ? L.v(n) : 0) * c[k]; }); x.last = c[0]; x.dv = L.v(e.ni[0]) - L.v(e.ni[1] ?? 0); }
      for (const x of I.values()) { x.P.push(x.sum); x.i.push(x.last); x.v.push(x.dv); }
    };
    put(); const end = L.t + T; while (L.t < end * (1 - 1e-12) && end - L.t > T * 1e-9) { L.step(end); put(); }
    return { t, V, I };
  }
  /** 落ち着くまで動かす。@returns 落ち着いたか */
  async function settle(L, chunk, step, label) {
    const until = Date.now() + limitMs; let was = null, calm = 0;
    for (let k = 0; k < 400; k++) {
      if (shouldStop()) throw new Error('止めました');
      const r = record(L, chunk, step, false), m = nodes.map((n) => { const v = r.V.get(n); let s = 0; for (let j = 1; j < v.length; j++) s += ((v[j] + v[j - 1]) / 2) * (r.t[j] - r.t[j - 1]); return s / chunk; });
      const big = Math.max(0.1, ...m.filter(Number.isFinite).map(Math.abs));
      if (was && m.every((x, j) => !Number.isFinite(x) || Math.abs(x - was[j]) < big * 0.002)) { if (++calm >= 3) return true; } else calm = 0;
      was = m; onProgress(`${label}（${f(L.t, 's')} まで計算）`); await rest();
      if (Date.now() > until) return false;
    }
    return false;
  }
  const sections = [], add = (title) => { const s = { title, checks: [] }; sections.push(s); return s.checks; };

  // ---------------- ① 電源 ----------------
  onProgress('電源だけで動かしています');
  const calmC = circuit(null), tau = autoTime(calmC.elements.map((e) => ({ ...e, wave: undefined }))).T, per = calmC.elements.map(periodOf).filter((x) => x > 0), Tp = per.length ? Math.max(...per) : 0, fast = per.length ? Math.min(...per) : 0;
  const L = new Live(calmC, { sim: bench.opt, tmax: tau / 50 }), chunk = Tp ? 5 * Tp : tau, stepA = fast ? fast / 50 : tau / 50;
  const calm = await settle(L, chunk, stepA, '電源を入れて落ち着くまで');
  const A = record(L, chunk, fast ? fast / 100 : tau / 50, true), stA = new Map(nodes.map((n) => [n, waveStats(A.t, A.V.get(n))]));
  const vA = (n) => (n === '0' ? 0 : stA.get(n)?.avg ?? NaN);
  const P1 = add('電源入力');
  if (!power.length) P1.push({ s: 'warn', text: '電源入力の場所が指定されていません。信号だけで動く回路ならこのままで構いません' });
  if (!calm) P1.push({ s: 'warn', text: `${f(L.t, 's')} まで計算しても電圧が落ち着きませんでした。変化がとても遅いか、発振しています。下の数値は途中のものです` });
  // 計算に入らない部品
  const rows = bench.rows || new Map(), out = bench.netlist ? bench.netlist.components.filter((c) => !c.dnp && rows.get(c.ref)?.status !== 'on' && !['testpoint', 'mounting', 'hole', 'power', 'gnd'].includes(c.kind)) : [];
  const opamp = new Set(bench.drawing.parts.filter((p) => p.kind === 'opamp').flatMap((p) => p.pins.filter((q) => /^V|^[+-]$|8|4/.test(q.name || q.num)).map((q) => q.node)));
  for (const x of power) {
    const r = A.I.get(x.name), i = r && waveStats(A.t, r.i.map((k) => -k)), v = r && waveStats(A.t, r.v), lim = cfg.limit?.[x.name]; if (!i || !v) continue;
    const top = Math.max(Math.abs(i.hi), Math.abs(i.lo)), use = x.e.wave ? i.rms : Math.abs(i.avg), where = { node: x.node }, say = `${show(x.node)}（${x.name} ${x.e.wave ? `実効値 ${f(v.rms, 'V')}` : f(v.avg, 'V')}）`;
    if (top > 20) P1.push({ s: 'bad', ...where, text: `${say} から ${f(top, 'A')} も流れます。ショートしているか、電圧の違う電源どうしがつながっています` });
    else if (lim && use > lim) P1.push({ s: 'bad', ...where, text: `${say} から ${f(use, 'A')} 流れ、出せる上限の ${f(lim, 'A')} を超えます` });
    else if (lim && use > lim * 0.8) P1.push({ s: 'warn', ...where, text: `${say} から ${f(use, 'A')} 流れます。上限の ${f(lim, 'A')} まで余裕が 2 割もありません` });
    else if (!x.e.wave && i.avg * Math.sign(v.avg || 1) < -1e-4) P1.push({ s: 'warn', ...where, text: `${say} へ ${f(-i.avg, 'A')} 逆に流れ込みます。ほかの電源の方が電圧が高くなっています` });
    else if (use < 1e-7 && opamp.has(x.node)) P1.push({ s: 'info', ...where, text: `${say} はオペアンプの電源です（オペアンプが使う電流は計算に入りません）` });
    else if (use < 1e-7 && out.some((c) => c.pins.some((p) => p.net === x.node))) P1.push({ s: 'info', ...where, text: `${say} の先は、計算に入らない部品（${out.filter((c) => c.pins.some((p) => p.net === x.node)).map((c) => c.ref).slice(0, 5).join('・')}）です。流れる電流は分かりません` });
    else P1.push({ s: use < 1e-7 ? 'warn' : lim ? 'ok' : 'info', ...where, text: use < 1e-7 ? `${say} から電流が流れません。つながる先が計算に入らない部品だけか、途中で切れています` : `${say} から ${f(use, 'A')} 流れます${lim ? `（上限 ${f(lim, 'A')} 以内）` : ''}` });
  }
  // 電源の線ごとに、電圧と、つながる IC の電源ピン
  const rails = new Map(), rail = (n) => { if (!rails.has(n)) rails.set(n, []); return rails.get(n); };
  for (const n of nodes) if (nominalOf(n)) rail(n);
  for (const c of bench.netlist?.components || []) for (const p of c.pins) if (p.net && p.net !== 'GND' && (nominalOf(p.net) || (!/^(resistor|capacitor|electrolytic|inductor|connector)$/.test(c.kind) && POWER_PIN.test(p.name || '')))) { const l = rail(p.net); if (out.includes(c) && POWER_PIN.test(p.name || '') && !l.includes(c.ref)) l.push(c.ref); }
  if (rails.size) {
    const R = add('電源が届いている所');
    for (const [n, ics] of rails) {
      const v = vA(n), want = nominalOf(n), who = ics.length ? `。${ics.slice(0, 6).join('・')}${ics.length > 6 ? ' など' : ''} の電源ピン` : '', fed = power.some((x) => x.node === n);
      if (!(Math.abs(v) > 0.05)) R.push({ s: 'warn', node: n, want: 'power', v: want || 3.3, text: `${show(n)} に電圧がありません${who}。手前が計算に入らない部品（電源 IC など）か、つながっていません` });
      else if (want && Math.abs(v - want) > Math.abs(want) * 0.05) R.push({ s: Math.abs(v - want) > Math.abs(want) * 0.1 ? 'bad' : 'warn', node: n, text: `${show(n)} は ${f(v, 'V')} で、名前の ${f(want, 'V')} から ${pct(Math.abs(v / want - 1))} ずれています${who}` });
      else R.push({ s: want ? 'ok' : 'info', node: n, text: `${show(n)} は ${f(v, 'V')}${fed ? '（電源入力）' : ''}${who}` });
      const s = stA.get(n), pp = s ? s.hi - s.lo : 0; if (!fed && Math.abs(v) > 0.05 && pp > Math.abs(v) * 0.05) R.push({ s: 'warn', node: n, text: `${show(n)} が ${f(pp, 'V')}（${pct(pp / Math.abs(v))}）波打っています` });
    }
  }

  const heat = [A], seen = [], outs = cfg.outs.filter((n) => nodes.includes(n)), outsOf = (x) => { const l = cfg.pairs?.[x.name]; return l ? outs.filter((n) => l.includes(n)) : outs; };
  // 出力に出ている直流（信号が無いとき）。信号の審査をするときは、そちらで見る
  if (outs.length && !signal.length) {
    const O = add('出力');
    for (const n of outs) {
      const s = stA.get(n), pp = s ? s.hi - s.lo : 0, r = pp / Math.max(1e-9, Math.abs(s?.avg)); if (!s) continue;
      O.push(pp < 1e-3 && Math.abs(s.avg) < 0.05 ? { s: 'warn', node: n, text: `${show(n)} に電圧が出ていません（${f(s.avg, 'V')}）` } : { s: r > 0.1 ? 'warn' : 'ok', node: n, text: `${show(n)} は ${f(s.avg, 'V')}、波打ち ${f(pp, 'V')}（${pct(r)}）` });
    }
  }
  for (const n of cfg.outs) if (!nodes.includes(n)) add(`出力 ${show(n)}`).push({ s: 'warn', node: n, text: 'つながる部品がどれも計算に入らないので、審査できません' });

  // ---------------- ② 信号 ----------------
  // 部品（計算に入る物）を 1 個ずつたどる。GND・電源入力・+3V3 のような電源の線は通らない（IC の電源ピン伝いに、信号の通らない道をたどってしまうため）
  const stopAt = new Set(['0', ...power.map((x) => x.node), ...nodes.filter((n) => nominalOf(n) && !outs.includes(n) && !signal.some((x) => x.node === n))]), next = (n) => bench.drawing.parts.filter((p) => !p.power && p.els?.length && !inputs.some((x) => x.name === p.ref) && p.pins.some((q) => q.node === n)).sort((a, b) => a.pins.length - b.pins.length).flatMap((p) => p.pins.filter((q) => q.node !== n && !stopAt.has(q.node)).map((q) => [p.ref, q.node]));
  if (!signal.length) add('信号入力').push({ s: 'info', text: '信号入力の場所が指定されていないので、電源だけを審査しました' });
  // どの信号の相手にもなっていない出力は、黙って飛ばさない
  if (signal.length) for (const n of outs) if (!signal.some((x) => outsOf(x).includes(n))) add(`出力 ${show(n)}`).push({ s: 'warn', node: n, text: 'どの信号でも見る出力に選ばれていないので、審査していません' });
  for (const x of signal) {
    const outs = outsOf(x);
    const S = add(`信号入力 ${show(x.node)}（${x.name}）`), T = periodOf(x.e); onProgress(`${show(x.node)} に信号を入れています`); await rest();
    if (!T) { S.push({ s: 'info', text: 'くり返す波ではないので審査できません。サイン波か方形波にしてください' }); continue; }
    const z = new Live(calmC, { sim: bench.opt, tmax: stepA }); // ① の続きから
    Object.assign(z, { x: L.x, st: L.st, sim: L.sim, t: L.t }); z.load(circuit(x));
    // 信号より速い動き（スイッチング電源など）があれば、刻みはそちらに合わせる
    const h = Math.min(T / 50, fast ? fast / 20 : Infinity), ok = await settle(z, 5 * T, h, `${show(x.node)} の信号が落ち着くまで`), B = record(z, 5.02 * T, Math.min(T / 200, h), true); heat.push(B);
    const digital = x.e.wave.type === 'pulse', F = 1 / T, y = (n) => (n === '0' ? B.t.map(() => 0) : B.V.get(n)), amp = new Map(nodes.filter((n) => Number.isFinite(B.V.get(n)[0])).map((n) => [n, digital ? (() => { const s = waveStats(B.t, y(n)); return s ? s.hi - s.lo : 0; })() : fourier(B.t, y(n), F, 1, 5).harm[0].mag]));
    const inA = amp.get(x.node) || 0, word = digital ? '振れ幅' : '山の高さ';
    if (!(inA > 1e-9)) { S.push({ s: 'bad', node: x.node, text: `入口で波が出ていません。電源とぶつかっているか、GND につながっています` }); continue; }
    S.push({ s: 'info', node: x.node, text: `入口は ${word} ${f(inA, 'V')}・${f(F, 'Hz')}` });
    if (!ok) S.push({ s: 'warn', text: '信号を入れても平均の電圧がまだ動いています。下の数値は途中のものです' });
    // 波が届く範囲と、そこから先が計算に入らない部品
    // 信号の乗っている線から先にたどる（IC の制御線などを通り道と取り違えない）
    const from = new Map([[x.node, null]]), q = [x.node], dead = [], carries = (n) => (amp.get(n) || 0) > inA * 0.01;
    while (q.length || dead.length) { const a = q.length ? q.shift() : dead.shift(); for (const [ref, b] of next(a)) if (!from.has(b)) { from.set(b, [a, ref]); (carries(b) ? q : dead).push(b); } }
    const live = new Set([...from.keys()].filter(carries)), stops = out.map((c) => [c, [...new Set(c.pins.filter((p) => live.has(p.net)).map((p) => p.net))]]).filter(([, l]) => l.length);
    for (const [c, l] of stops.slice(0, 6)) S.push({ s: 'info', node: l[0], text: `${l.map(show).join('・')} で ${c.ref}${c.value ? `（${c.value}）` : ''} につながります（${f(amp.get(l[0]), 'V')}）。${c.ref} は計算に入らないので、その中と先は審査していません` });
    if (!outs.length) S.push({ s: 'info', text: '出力の場所を指定すると、倍率・歪み・通る周波数も審査します' });
    for (const n of outs) {
      const a = amp.get(n) ?? 0, g = a / inA, name = show(n), at = { node: n }, st = waveStats(B.t, y(n));
      const path = []; for (let k = n; from.get(k); k = from.get(k)[0]) path.unshift([from.get(k)[1], k]);
      if (g < 0.01) {
        const at0 = path.find(([, k]) => !carries(k)), lost = at0 && refs.get(at0[0].toLowerCase())?.pins.length <= 3 ? at0 : null; // 足の多い IC は、どの足の先か当てにならない
        S.push({ s: 'bad', ...at, text: `出力 ${name} に信号が届いていません（${f(a, 'V')}）。${lost ? `${lost[0]} の先 ${show(lost[1])} で消えています` : from.has(n) ? '' : stops.length ? `間に計算に入らない部品（${stops.map(([c]) => c.ref).slice(0, 4).join('・')}）があります。その出力側も信号入力に指定すると、先を審査できます` : '入口から出力まで部品がつながっていません'}` });
        continue;
      }
      seen.push({ node: n, sig: a, F, digital });
      S.push({ s: 'ok', ...at, text: `出力 ${name} に届きます。${word} ${f(a, 'V')}（入口の ${Number(g.toPrecision(3))} 倍${digital ? '' : `、${(20 * Math.log10(g)).toFixed(1)}dB`}）` });
      if (path.length) S.push({ s: 'info', ...at, text: `通り道: ${show(x.node)} ${f(inA, 'V')}${path.map(([ref, k]) => ` → ${ref} → ${show(k)} ${f(amp.get(k) || 0, 'V')}`).join('')}` });
      const hum = stA.get(n) ? stA.get(n).hi - stA.get(n).lo : 0;
      if (hum > a * 0.01) S.push({ s: hum > a * 0.1 ? 'bad' : 'warn', ...at, text: `信号が無いときも ${f(hum, 'V')} 揺れています（信号の ${pct(hum / a)}）。電源の波打ちが混ざっているか、発振しています` });
      if (digital) {
        const M = 4000, u = new Float64Array(M), w = y(n); for (let i = 0, k = 0; i < M; i++) { const t = B.t[0] + ((B.t[B.t.length - 1] - B.t[0]) * i) / (M - 1); while (k < B.t.length - 2 && B.t[k + 1] < t) k++; u[i] = w[k] + ((w[k + 1] - w[k]) * (t - B.t[k])) / (B.t[k + 1] - B.t[k] || 1); }
        const d = digitalShape(Array.from(u), (B.t[B.t.length - 1] - B.t[0]) / M);
        if (d?.edges) {
          const r = d.rise / d.width; S.push({ s: d.over > 0.25 ? 'bad' : d.over > 0.1 ? 'warn' : 'ok', ...at, text: `1 は ${f(d.hi, 'V')}、0 は ${f(d.lo, 'V')}。切り替わりの行き過ぎは ${pct(d.over)}` });
          if (Number.isFinite(r)) S.push({ s: r > 0.6 ? 'bad' : r > 0.25 ? 'warn' : 'ok', ...at, text: `切り替わりに ${f(d.rise, 's')}（1 つの幅 ${f(d.width, 's')} の ${pct(r)}）${r > 0.25 ? '。角が丸くなっています' : ''}` });
        }
      } else {
        // 電源の波打ちがあると歪みに混ざるので、そのときは歪みを出さない
        if (hum < a * 0.01) { const thd = fourier(B.t, y(n), F, 9, 5).thd / 100, src = fourier(B.t, y(x.node), F, 9, 5).thd / 100; S.push({ s: thd > 0.1 ? 'bad' : thd > 0.03 ? 'warn' : 'ok', ...at, text: `歪みは ${pct(Math.max(0, thd))}${thd > 0.03 && src < thd / 2 ? '。波の頭が潰れているか、曲がっています。入れる信号を小さくするか、電源の電圧を見直してください' : ''}` }); }
        if (Math.abs(st.avg) > 0.05) S.push({ s: 'info', ...at, text: `出力に直流 ${f(st.avg, 'V')} が乗っています。スピーカー・ヘッドホンにつなぐなら、コンデンサで取り除く必要があります` });
      }
    }
    // 通る周波数（小さな信号で）
    if (!digital && outs.length) try {
      const sim = new Simulator(circuit(x, true), bench.opt || {}), fr = Array.from({ length: 141 }, (_, k) => 10 ** (k / 20)), r = sim.ac(fr); // 1Hz〜10MHz
      for (const n of outs) {
        const k = r.names.findIndex((s) => s.toLowerCase() === `v(${n})`.toLowerCase()); if (k < 0) continue;
        const m = fr.map((_, i) => Math.hypot(r.re[k][i], r.im[k][i])), at = Math.round(20 * Math.log10(F)), i0 = Math.min(140, Math.max(0, at)), top = m[i0]; if (!(top > 1e-6)) continue;
        let a = i0, b = i0; while (a > 0 && m[a - 1] > top * Math.SQRT1_2) a--; while (b < 140 && m[b + 1] > top * Math.SQRT1_2) b++;
        S.push({ s: 'info', node: n, text: `出力 ${show(n)} まで通る周波数は ${a ? f(fr[a], 'Hz') : '1Hz 以下'} 〜 ${b < 140 ? f(fr[b], 'Hz') : '10MHz 以上'}（${f(F, 'Hz')} の 0.7 倍に下がる所まで）` });
      }
    } catch { S.push({ s: 'info', text: '通る周波数は計算できませんでした' }); }
  }

  // ---------------- 電圧ロス・電源ノイズ ----------------
  if (cfg.supply) {
    onProgress('電圧ロスと電源ノイズを調べています'); await rest();
    const pass = new Set([...rails.keys(), ...power.map((x) => x.node)]), series = bench.drawing.parts.filter((p) => !p.power && p.pins.length === 2 && ['ferrite', 'fuse', 'resistor', 'inductor', 'diode', 'schottky'].includes(p.kind) && p.pins.every((q) => pass.has(q.node)) && p.pins[0].node !== p.pins[1].node).map((p) => ({ id: p.id, ref: p.ref, a: p.pins[0].node, b: p.pins[1].node }));
    sections.push(...supplySections({ circuit: bare(null), supply: cfg.supply, power, rails: [...rails.keys()], outs: seen, parts: series, opt: bench.opt, show }));
  }

  // ---------------- 部品の負担 ----------------
  onProgress('部品の負担を調べています'); await rest();
  const D = add('部品の負担'), comps = new Map((bench.netlist?.components || []).map((c) => [c.ref, c]));
  for (const p of refs.values()) {
    let w = null; for (const r of heat) { const q = r.I.get(p.ref); if (!q || inputs.some((x) => x.name === p.ref)) continue; const a = waveStats(r.t, q.P), i = waveStats(r.t, q.i), v = waveStats(r.t, q.v); if (a && (!w || a.avg > w.P)) w = { P: a.avg, i: Math.abs(i.avg), v: v.avg, top: Math.max(Math.abs(v.hi), Math.abs(v.lo), w?.top || 0) }; }
    if (!w) continue;
    const c = comps.get(p.ref), part = c && (bench.project.library?.parts || []).find((x) => x.id === c.partId), pack = `${c?.package || ''} ${c?.footprint || ''} ${part?.package || ''}`, lim = WATT.find(([re]) => re.test(pack))?.[1], at = { part: p.id };
    const volt = p.kind === 'capacitor' || p.kind === 'electrolytic' ? parseFloat(String(part?.specs?.['耐圧'] || part?.name?.match(/(\d+(\.\d+)?)V\b/)?.[1] || '')) : NaN;
    if (volt > 0 && w.top > volt * 0.8) D.push({ s: w.top > volt ? 'bad' : 'warn', ...at, text: `${p.ref} に ${f(w.top, 'V')} かかります（耐圧 ${f(volt, 'V')}）` });
    if (lim && ['resistor', 'npn', 'pnp', 'nmos', 'pmos'].includes(p.kind)) { if (w.P > lim * 0.6) D.push({ s: w.P > lim ? 'bad' : 'warn', ...at, text: `${p.ref} が ${f(w.P, 'W')} の熱を出します（この大きさの目安 ${f(lim, 'W')}）` }); } else { const t = danger(p, w); if (t) D.push({ s: 'bad', ...at, text: `${p.ref}: ${t}${p.kind === 'resistor' ? '（1/4W の抵抗では焼けます）' : ''}` }); }
  }
  if (!D.length) D.push({ s: 'ok', text: '計算に入った部品に、熱すぎる・逆向き・耐圧超えはありません' });
  if (out.length) D.push({ s: 'info', text: `計算に入らない部品 ${out.length} 個: ${out.map((c) => c.ref).slice(0, 12).join('・')}${out.length > 12 ? ' など' : ''}。その消費電流と動きは、上の結果に入っていません` });
  const n = (s) => sections.reduce((a, x) => a + x.checks.filter((c) => c.s === s).length, 0);
  return { sections, count: { bad: n('bad'), warn: n('warn') } };
}

/** 審査の結果 → 文章の行 */
export const reviewLines = (r) => r.sections.flatMap((s) => [`〔${s.title}〕`, ...s.checks.map((c) => `${{ ok: '○', warn: '△', bad: '×', info: '・' }[c.s]} ${c.text}`)]);
