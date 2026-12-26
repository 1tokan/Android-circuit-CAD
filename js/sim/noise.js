// USB の 5V に乗っているノイズ（画面なし）。「直流 ＋ 細かい波の足し合わせ」で表す。
// 大きさ（山から谷・実効）と、切り替えの周波数は、公開されている測定値から取った（PROFILES の src）。
// 成分ごとの割り振り（mix）は、測定で見えている成分（切り替えの波・ひげ・電源周波数の 2 倍・ざわつき）に分けた仮定。
// 同じ設定ならいつも同じ波になる（乱数の種を固定）。審査（周波数ごと）と、動かして見る波形で同じ成分を使う。

const LYGTE = 'lygte-info.dk';
/** pp: 山から谷 V、rms: 実効 V、fsw: 切り替えの周波数、spike: ひげに回す電力の割合（pp/rms が測定と合うように決めた値）、mix: 残りの電力の割り振り */
export const PROFILES = {
  phone: { name: 'スマホ（電池から 5V を作る）', pp: 0.044, rms: 0.0055, fsw: 5e5, spike: 0.239, mix: { sw: 0.75, hiss: 0.22, low: 0.03 },
    note: '山から谷は実機 1 台の測定（軽い負荷で 44mV。500mA では 16mV）。実効値は、モバイルバッテリーの比（約 1/8）からの推定', src: 'goughlui.com（moto g84 5G）、TI bq25895 のデータシート（500kHz）' },
  bank: { name: 'モバイルバッテリー', pp: 0.085, rms: 0.011, fsw: 3e5, spike: 0.133, mix: { sw: 0.75, hiss: 0.22, low: 0.03 }, note: '0.5A を流した 12 台の真ん中の値（38mV〜1V と幅が広い）', src: LYGTE },
  good: { name: '充電器（静かな方）', pp: 0.292, rms: 0.022, fsw: 1e5, spike: 0.207, mix: { sw: 0.6, hiss: 0.25, low: 0.03, hum: 0.12 }, note: '258 台を静かな順に並べて 1/4 の所（負荷は台ごとに違う）', src: `${LYGTE}、righto.com（切り替え 28〜90kHz、120Hz の波）` },
  usual: { name: '充電器（普通）', pp: 0.516, rms: 0.036, fsw: 1e5, spike: 0.251, mix: { sw: 0.6, hiss: 0.25, low: 0.03, hum: 0.12 }, note: '258 台の真ん中の値（負荷は台ごとに違う）', src: `${LYGTE}、righto.com` },
  bad: { name: '充電器（うるさい方）', pp: 1.491, rms: 0.153, fsw: 6e4, spike: 0.065, mix: { sw: 0.6, hiss: 0.2, low: 0.03, hum: 0.17 }, note: '258 台を静かな順に並べて 9/10 の所（負荷は台ごとに違う）', src: `${LYGTE}、righto.com` },
  pc: { name: 'パソコンの USB 端子', pp: 0.2, rms: 0.02, fsw: 4e5, spike: 0.209, mix: { sw: 0.35, hiss: 0.6, low: 0.05 }, note: 'ひげは ±100mV、ざわつきは 3k〜100kHz という測定。実効値は推定', src: 'andybrown.me.uk、quantasylum.com' },
};
/** どの周波数でも同じ大きさで入れる、厳しめの見方（0.26.0 までの審査） */
export const WORST = 'worst';
export const kindOf = (s) => (s?.kind === WORST || PROFILES[s?.kind] ? s.kind : 'phone');

const unit = (l) => { const r = Math.sqrt(l.reduce((s, x) => s + (x.a * x.a) / 2, 0)); return l.map((x) => ({ ...x, a: x.a / r })); };
const spread = (lo, hi, n, rnd, slope) => Array.from({ length: n }, (_, i) => { const f = lo * (hi / lo) ** ((i + rnd()) / n); return { f, a: f ** slope, ph: 2 * Math.PI * rnd() }; });

/** 成分の並び [{ f, a（山の高さ V）, ph }]。周波数の低い順 */
export function noiseLines(kind, pp) {
  const p = PROFILES[kind] || PROFILES.phone, k = (pp > 0 ? pp / p.pp : 1) * p.rms; let seed = 20261226;
  const rnd = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const parts = {
    sw: unit(Array.from({ length: 6 }, (_, i) => ({ f: p.fsw * (i + 1), a: Math.abs(Math.sin(Math.PI * (i + 1) * 0.3)) / (i + 1) ** 2, ph: 0 }))), // 三角の波（上り 3・下り 7）
    hiss: unit(spread(3e3, 1e5, 40, rnd, 0)), low: unit(spread(10, 3e3, 24, rnd, 0)), hum: unit([{ f: 120, a: 1, ph: 0 }, { f: 240, a: 0.4, ph: 1 }]),
  };
  const out = Object.entries(p.mix).flatMap(([m, w]) => parts[m].map((x) => ({ ...x, a: x.a * k * Math.sqrt(w * (1 - p.spike)) })));
  // 切り替えのたびに出るひげ: 8MHz あたりを中心にした短い振動
  const s = []; for (let f = p.fsw; f <= 2e7; f += p.fsw) s.push({ f, a: Math.exp(-(((f - 8e6) / 5e6) ** 2)), ph: 1 });
  if (p.spike) out.push(...unit(s).map((x) => ({ ...x, a: x.a * k * Math.sqrt(p.spike) })));
  return out.filter((x) => x.a > 0).sort((a, b) => a.f - b.f);
}
export const noiseAt = (lines, t) => { let y = 0; for (const x of lines) y += x.a * Math.sin(2 * Math.PI * x.f * t + x.ph); return y; };
export const rmsOf = (lines) => Math.sqrt(lines.reduce((s, x) => s + (x.a * x.a) / 2, 0));
