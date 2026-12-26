// 電源の質（画面なし）: 電源の出口の抵抗・最低の電圧・ノイズ・負荷の電流の揺れを考えて、
// 途中で失われる電圧と、ノイズが電源の線・信号の出口にどれだけ残るかを調べる。
// 設定は sim.review.supply = { 電源の名前: { r: Ω, min: V, kind: ノイズの種類（noise.js の PROFILES か 'worst'。無ければ phone）, noise: V（山から谷）, f: 波にするときの Hz（worst のノイズと電流の揺れ）, swing: A（山から谷）, at: 揺れる負荷のネット } }
import { Simulator } from './engine.js';
import { nominalOf } from './own.js';
import { formatValue } from './units.js';
import { PROFILES, WORST, kindOf, noiseLines, rmsOf } from './noise.js';

const f = (x, u) => formatValue(Math.abs(x) < 1e-12 ? 0 : x, u, 3), dB = (x) => (20 * Math.log10(x)).toFixed(0);
/** スマホの USB（ケーブル込み）を想定した目安。実物で大きく違うので、測った値があれば置き換える */
export const PHONE_USB = { r: 0.3, min: 4.75, kind: 'phone', noise: PROFILES.phone.pp, f: 1000, swing: 0.05 };

const hotEnd = (e) => (e.n[0] === '0' ? 1 : 0);
/**
 * 電源の出口に抵抗を入れた回路
 * @param opt { low: 最低の電圧にする, band: この Hz までのノイズを直流に乗せる（動かして見る用。0 なら乗せない）, swing: この名前の電源の、負荷の電流の揺れを波にする }
 */
export function withSupply(circuit, supply, { low = false, band = 0, swing = '' } = {}) {
  if (!supply) return circuit;
  const nodes = [...circuit.nodes], add = [], elements = circuit.elements.map((e) => {
    const s = e.type === 'V' && supply[e.name]; if (!s) return e;
    const c = { ...e, n: [...e.n] }, k = hotEnd(e), sgn = k ? -1 : 1, node = e.n[k];
    if (low && s.min > 0 && !e.wave) c.dc = sgn * s.min;
    if (band > 0 && s.noise > 0 && !e.wave) {
      if (kindOf(s) === WORST) c.wave = { type: 'sin', p: [c.dc || 0, s.noise / 2, s.f || 1000] };
      else { const lines = noiseLines(kindOf(s), s.noise).filter((x) => x.f <= band); if (lines.length) c.wave = { type: 'noise', p: [c.dc || 0], lines }; }
    }
    if (swing === e.name && s.swing > 0) add.push({ type: 'I', name: `${e.name}#i`, n: [s.at || node, '0'], dc: 0, wave: { type: 'sin', p: [0, s.swing / 2, s.f || 1000] }, internal: true });
    if (s.r > 0) { c.n[k] = `${e.name}#s`; nodes.push(c.n[k]); add.push({ type: 'R', name: `${e.name}#r`, n: [c.n[k], node], value: s.r, internal: true }); }
    return c;
  });
  return { ...circuit, nodes, elements: [...elements, ...add] };
}

const usable = (s) => s && (s.r > 0 || s.min > 0 || s.noise > 0 || s.swing > 0);

/**
 * @param c { circuit: 信号を止めた回路（抵抗を入れる前）, supply, power: 電源入力, rails: 電源の線, outs: [{ node, sig: 信号の大きさ V（山）, F: 信号の Hz, digital }], parts: 2 端子の部品 [{ id, ref, a, b }], opt, show }
 * @returns [{ title, checks }]
 */
export function supplySections({ circuit, supply, power, rails, outs, parts, opt = {}, show = (n) => n }) {
  const out = [];
  for (const x of power) {
    const s = supply?.[x.name]; if (!usable(s) || x.e.wave) continue;
    const k = hotEnd(x.e), loss = [], noise = [], src = Math.abs(x.e.dc || 0);
    const volts = (low) => { const r = new Simulator(withSupply(circuit, supply, { low }), opt).op(), m = new Map(r.names.map((n, i) => [n.toLowerCase(), r.values[i]])); return (n) => (n === '0' ? 0 : m.get(`v(${n})`.toLowerCase()) ?? NaN); };
    // ---- 電圧ロス ----
    try {
      const v = volts(false), at = Math.abs(v(x.node)), d = src - at;
      if (s.r > 0) loss.push({ s: d > src * 0.05 ? 'bad' : d > src * 0.025 ? 'warn' : 'ok', node: x.node, text: `${show(x.node)} に着くまでに ${f(d, 'V')} 失われ、${f(src, 'V')} が ${f(at, 'V')} になります（出口の抵抗 ${f(s.r, 'Ω')}）` });
      for (const p of parts) {
        const a = v(p.a), b = v(p.b), q = Math.abs(a - b); if (!(Math.abs(a) > 0.5 && Math.abs(b) > 0.5) || !Number.isFinite(q)) continue;
        loss.push({ s: q > Math.abs(a) * 0.05 ? 'bad' : q > Math.abs(a) * 0.02 ? 'warn' : 'ok', part: p.id, text: `${p.ref} で ${f(q, 'V')} 失われます（${show(p.a)} ${f(a, 'V')} → ${show(p.b)} ${f(b, 'V')}）` });
      }
      if (s.min > 0) {
        const w = volts(true); loss.push({ s: 'info', node: x.node, text: `電源が最低の ${f(s.min, 'V')} まで下がったとき、${show(x.node)} は ${f(w(x.node), 'V')} です` });
        for (const n of rails) {
          const want = nominalOf(n), y = w(n); if (!want || n === x.node || !Number.isFinite(y) || Math.abs(v(n)) < 0.05) continue;
          // 入力と同じ電圧の線は一緒に下がるのが普通。作り出した電圧（3.3V など）が保たれるかを見る
          if (Math.abs(want) > s.min) loss.push({ s: 'info', node: n, text: `そのとき ${show(n)} は ${f(y, 'V')} です（入力と一緒に下がる線）` });
          else { const e = Math.abs(y - want) / Math.abs(want); loss.push({ s: e > 0.1 ? 'bad' : e > 0.05 ? 'warn' : 'ok', node: n, text: `そのとき ${show(n)} は ${f(y, 'V')} で、${e > 0.05 ? '保てていません。電源 IC の落差が足りません' : '保たれています'}` }); }
        }
      }
    } catch (e) { loss.push({ s: 'warn', text: `電圧ロスを計算できませんでした（${e.message}）` }); }
    if (loss.length) out.push({ title: `電圧ロス ${show(x.node)}（${x.name}）`, checks: loss });
    // ---- ノイズ ----
    const Fmax = Math.max(3e6, ...outs.map((o) => (o.F > 2e4 && !o.digital ? 3 * o.F : 0))), fr = []; for (let i = 0; ; i++) { const q = 10 ** (1 + i / 20); if (q > Fmax * 1.0001) break; fr.push(q); }
    const fed = withSupply(circuit, supply), quiet = fed.elements.map((e) => ({ ...e, ac: undefined }));
    const sweep = (els) => { const r = new Simulator({ ...fed, elements: els }, opt).ac(fr), ix = new Map(r.names.map((n, i) => [n.toLowerCase(), i])); return (n) => { const i = ix.get(`v(${n})`.toLowerCase()); return i == null ? null : fr.map((_, j) => Math.hypot(r.re[i][j], r.im[i][j])); }; };
    const kinds = [];
    const kind = kindOf(s), lines = kind === WORST || !(s.noise > 0) ? null : noiseLines(kind, s.noise).filter((x) => x.f <= 3e6);
    if (s.noise > 0) kinds.push({ lines, name: `電源のノイズ ${f(s.noise, 'V')}（山から谷）`, amp: s.noise, top: 3e6, els: () => quiet.map((e) => (e.name === x.name ? { ...e, ac: { mag: 1, ph: 0 } } : e)) });
    if (s.swing > 0) { const at = s.at || x.node; kinds.push({ name: `${show(at)} の負荷の電流の揺れ ${f(s.swing, 'A')}（山から谷）`, amp: s.swing, top: 1e5, amps: true, els: () => [...quiet, { type: 'I', name: `${x.name}#i`, n: [at, '0'], dc: 0, ac: { mag: 1, ph: 0 }, internal: true }] }); }
    for (const q of kinds) {
      try {
        const H = sweep(q.els()), worst = (h, lo, hi) => fr.reduce((a, F, i) => (F >= lo * 0.999 && F <= hi * 1.001 && h[i] > a.h ? { h: h[i], F } : a), { h: 0, F: lo });
        // 測定値から作った成分ごとに、残る量を足し合わせる（実効値）。ひげは鋭いので、山から谷は入口と同じ比で見積もる
        const at = (h, F) => { const z = Math.min(fr.length - 1.001, Math.max(0, 20 * (Math.log10(F) - 1))), i = Math.floor(z); return h[i] + (h[i + 1] - h[i]) * (z - i); };
        const left = (h, lo, hi) => rmsOf(q.lines.filter((x) => x.f >= lo && x.f <= hi).map((x) => ({ a: x.a * at(h, x.f) })));
        const crest = q.lines ? PROFILES[kind].pp / PROFILES[kind].rms : 0;
        noise.push(q.lines ? { s: 'info', text: `${q.name}・実効 ${f(s.noise / crest, 'V')}。「${PROFILES[kind].name}」の測定値から作ったノイズを直流に乗せ、残る量を実効値で出します（3MHz より速いひげは、部品や配線の細かい性質で決まるので見ていません）` } : { s: 'info', text: `${q.name}を、どの周波数でもこの大きさとして入れた、いちばん悪い値です` });
        for (const n of rails) {
          const h = H(n), v = Math.abs(nominalOf(n) || 0); if (!h || !v) continue;
          const b = worst(h, 2e4, q.top);
          if (q.lines) { const lo = left(h, 0, 2e4), hi = left(h, 2e4, 3e6), r = Math.hypot(lo, hi) * crest; noise.push({ s: r > v * 0.05 ? 'bad' : r > v * 0.02 ? 'warn' : 'ok', node: n, text: `${show(n)}: 音の範囲（20kHz まで）に ${f(lo, 'V')}、それより上に ${f(hi, 'V')}。山から谷でおよそ ${f(r, 'V')}` }); }
          else {
          const a = worst(h, 10, 2e4), r = Math.max(a.h, b.h) * q.amp;
          noise.push({ s: r > v * 0.05 ? 'bad' : r > v * 0.02 ? 'warn' : 'ok', node: n, text: `${show(n)}: 音の範囲（20kHz まで）で ${f(a.h * q.amp, 'V')}、それより上で ${f(b.h * q.amp, 'V')}（${f(b.F, 'Hz')}）` });
          }
          if (!q.amps && b.h > 1.4) noise.push({ s: b.h > 3 ? 'bad' : 'warn', node: n, text: `${show(n)} は ${f(b.F, 'Hz')} 付近のノイズを ${Number(b.h.toPrecision(2))} 倍に増やします。フェライトビーズ（コイル）とコンデンサの共振です` });
        }
        for (const o of outs) {
          const h = H(o.node); if (!h || !(o.sig > 0)) continue;
          // 音は 20Hz〜20kHz、それより速い信号はその周波数の近く、デジタルは全体を見る
          const [lo, hi] = o.digital ? [10, q.top] : o.F <= 2e4 ? [20, 2e4] : [o.F / 3, o.F * 3], w = worst(h, lo, Math.min(hi, fr[fr.length - 1])); if (o.F > 2e4 && !o.digital && q.amps) continue;
          if (q.lines && o.F > 2e7) { noise.push({ s: 'info', node: o.node, text: `出力 ${show(o.node)}（${f(o.F, 'Hz')}）: この周波数のノイズは公開されている測定値が無いので、見ていません` }); continue; }
          const y = q.lines ? left(h, lo, hi) : w.h * q.amp, r = q.lines ? (o.digital ? (y * crest) / o.sig : (y * Math.SQRT2) / o.sig) : o.digital ? y / o.sig : y / (2 * o.sig), good = o.digital ? 0.05 : 1e-4, poor = o.digital ? 0.2 : 1e-3;
          noise.push({ s: r > poor ? 'bad' : r > good ? 'warn' : 'ok', node: o.node, text: r < 1e-8 ? `出力 ${show(o.node)} には、ほとんど残りません` : `出力 ${show(o.node)} に残るのは ${q.lines ? `実効 ${f(y, 'V')}` : `${f(y, 'V')}（${f(w.F, 'Hz')}）`}。信号に対して ${dB(r)}dB${r > good ? '。もっと減らす必要があります' : ''}` });
        }
      } catch (e) { noise.push({ s: 'warn', text: `${q.name}を計算できませんでした（${e.message}）` }); }
    }
    if (noise.length) out.push({ title: `電源ノイズ ${show(x.node)}（${x.name}）`, checks: noise });
  }
  return out;
}
