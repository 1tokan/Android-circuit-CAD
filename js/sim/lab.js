// 「波形で設計」の中身: 目的ごとの回路（値の候補・計算するネットリスト・見る波形・良し悪しの判定・直し方・絵・回路図への変換）
// 画面は labview.js。計算は runSimulation（回路図のシミュレーションと同じエンジン）
import { runSimulation } from './run.js';
import { valueAt } from './plot.js';
import { formatValue, spiceNum } from './units.js';

export const E12 = [1, 1.2, 1.5, 1.8, 2.2, 2.7, 3.3, 3.9, 4.7, 5.6, 6.8, 8.2];
const E6 = [1, 1.5, 2.2, 3.3, 4.7, 6.8], E125 = [1, 2, 5];
export const range = (e, lo, hi) => { const o = []; for (let d = Math.floor(Math.log10(lo)); d <= Math.log10(hi) + 1; d++) for (const m of e) { const v = Number(`${m}e${d}`); if (v >= lo * 0.999 && v <= hi * 1.001) o.push(v); } return o; };
export const f = (v, u = '') => formatValue(v, u, 3);
export const pct = (x) => `${x >= 0.0995 ? Math.round(x * 100) : (x * 100).toFixed(1)}%`;
const n = spiceNum, W = (x) => 2 * Math.PI * x;
export const COLOR = { in: '#5b9cf5', out: '#f0883e', cur: '#3fb950', aux: '#c084fc' };

const param = (id, label, unit, vals, def, hint) => ({ id, label, unit, vals, def, hint });
const choice = (id, label, opts, def, hint) => ({ id, label, vals: opts.map((o) => o[0]), names: Object.fromEntries(opts), def, hint, choice: true });
/** 候補の中で x 以上の最小（無ければ最大）／ x 以下の最大（無ければ最小） */
const up = (vals, x) => vals.find((v) => v >= x * 0.999) ?? vals[vals.length - 1];
const down = (vals, x) => [...vals].reverse().find((v) => v <= x * 1.001) ?? vals[0];
const near = (vals, x) => vals.reduce((a, b) => (Math.abs(Math.log(b / x)) < Math.abs(Math.log(a / x)) ? b : a));

/** 結果を見る道具 */
export function reader(r) {
  const t = r.tran.t, idx = new Map(r.names.map((x, i) => [x.toLowerCase(), i]));
  const y = (s) => { const i = idx.get(s.toLowerCase()); if (i == null) throw new Error(`信号 ${s} がありません`); return r.tran.y[i]; };
  /** 区間の平均（時間で重みづけ）・最小・最大 */
  const stat = (sig, a = 0, b = Infinity) => {
    const v = typeof sig === 'string' ? y(sig) : sig;
    let s = 0, T = 0, min = Infinity, max = -Infinity;
    for (let k = 0; k < t.length; k++) if (t[k] >= a && t[k] <= b) { min = Math.min(min, v[k]); max = Math.max(max, v[k]); if (k && t[k - 1] >= a) { const h = t[k] - t[k - 1]; s += ((v[k] + v[k - 1]) / 2) * h; T += h; } }
    return { min, max, mean: T ? s / T : v[v.length - 1], pp: max - min };
  };
  return { t, y, stat, has: (s) => idx.has(s.toLowerCase()), at: (s, x) => valueAt(t, y(s), x) };
}
/** AC の結果 → 周波数 f での大きさ（対数の目盛りで補間） */
const gainOf = (r, sig) => { const i = r.names.findIndex((x) => x.toLowerCase() === sig.toLowerCase()), g = r.ac.re[i].map((a, k) => Math.hypot(a, r.ac.im[i][k])); return { f: r.ac.f, g, at: (x) => valueAt(r.ac.f.map(Math.log10), g, Math.log10(x)) }; };

export const ok = (text) => ({ s: 'ok', text }), info = (text) => ({ s: 'info', text });
const bad = (text, fix, label) => ({ s: 'bad', text, fix, label }), warn = (text, fix, label) => ({ s: 'warn', text, fix, label });

// ---------------- 絵 ----------------
// w: 配線（ノード, パス, 電流 [信号, 向き]）、p: 部品（記号, x, y, 縦なら 1, 名札, 触れたときに動かす値, 光らせる電流）、n: 測る点の名札
const w = (node, d, cur = null) => ({ k: 'w', node, d, cur });
const pt = (type, x, y, v, label, id = '', cur = '') => ({ k: 'p', type, x, y, v, label, id, cur });
const lab = (x, y, text, color, anchor = 'middle') => ({ k: 'n', x, y, text, color, anchor });

// ---------------- 回路図にするとき ----------------
const R = (ref, v, note = '') => ({ ref, kind: 'resistor', value: n(Number(v.toPrecision(3))), package: '0805', lcsc: '', mpn: '', description: note, pins: [] });
const C = (ref, v, note = '') => (v >= 22e-6
  ? { ref, kind: 'electrolytic', value: n(v), package: v > 1e-3 ? 'Plugin,D18xL35.5mm' : 'SMD,D10xL10.2mm', lcsc: '', mpn: '', description: note, pins: [] }
  : { ref, kind: 'capacitor', value: n(v), package: '0805', lcsc: '', mpn: '', description: note, pins: [] });
const S = (ref, value) => ({ ref, kind: 'vac', value, package: '', lcsc: '', mpn: '', description: 'シミュレーション用の信号源', pins: [] });
const spec = (title, parts, nets, tran, notes = []) => ({ circuit: { title, summary: '「波形で設計」で決めた値', requirements: [], parts, nets: Object.entries(nets).map(([name, pins]) => ({ name, pins })), nc: [], notes }, tran });
const bridge = (value) => ({ ref: 'D1', kind: 'bridge', value, package: 'MBS', lcsc: '', mpn: '', description: '', pins: [] });
const diode = (ref, value, kind = 'diode') => ({ ref, kind, value, package: 'SMA', lcsc: '', mpn: '', description: '', pins: [] });

export const RATINGS = [6.3, 10, 16, 25, 35, 50, 63, 100];
const VAC = [3, 5, 6, 7.5, 9, 10, 12, 15, 18, 24, 30];
const HZ = choice('hz', '電気の周波数', [[50, '50Hz（東日本）'], [60, '60Hz（西日本）']], 50, '');
const AC_NOTE = '交流はトランスで下げた後の電圧です。コンセントの 100V を直接つなぐ回路ではありません。';
const cycles = (p, rs) => Math.min(25, Math.max(9, Math.ceil(5 * rs * p.c * p.hz) + 6));
const RS = 0.5; // トランスの巻線の抵抗（代表値）

/** ブリッジ＋コンデンサの絵（入口の側）。x0 は + の線の続き */
const bridgeArt = (p, id = '') => [
  w('a', 'M35 65 V58 H110', ['I(V1)', -1]), w('b', 'M35 95 V102 H104 a6 6 0 0 1 12 0 H160', ['I(V1)', 1]),
  w('a', 'M110 58 V48', ['I(D1)', 1]), w('dc', 'M110 28 V20', ['I(D1)', 1]), w('b', 'M160 102 V48', ['I(D2)', 1]), w('dc', 'M160 28 V20 H110', ['I(D2)', -1]),
  w('0', 'M110 145 V132', ['I(D3)', 1]), w('a', 'M110 112 V58', ['I(D3)', 1]), w('0', 'M160 145 V132', ['I(D4)', 1]), w('b', 'M160 112 V102', ['I(D4)', 1]),
  pt('ac', 35, 80, 0, `${p.vac}V`, 'vac'), pt('D', 110, 38, -1, '', id, 'I(D1)'), pt('D', 160, 38, -1, '', id, 'I(D2)'), pt('D', 110, 122, -1, '', id, 'I(D3)'), pt('D', 160, 122, -1, '', id, 'I(D4)'),
];

export const GROUPS = [['power', '交流を直流にする'], ['signal', '信号をきれいに伝える']];

export const RECIPES = [
  {
    id: 'rect', group: 'power', name: '整流と平滑', lead: '行ったり来たりする交流を、ダイオードで一方向にそろえ、コンデンサでならして直流にします。', note: AC_NOTE,
    params: [
      param('vac', '交流の電圧', 'V', VAC, 9, '高くすると、出てくる直流も高くなる'),
      choice('type', '整流のしかた', [['half', 'ダイオード 1 本'], ['bridge', 'ブリッジ（4 本）'], ['schottky', 'ショットキーのブリッジ']], 'bridge', '4 本なら山を 2 倍使える。ショットキーは電圧の損が小さい'),
      param('c', 'コンデンサ', 'F', range(E6, 10e-6, 22e-3), 470e-6, '電気をためるバケツ。大きいほど谷が浅くなる'),
      param('i', '使う電流', 'A', [0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 1, 1.5, 2, 3], 0.3, '多く使うほど、谷が深くなる'),
      choice('goal', '許せる波打ち', [[0.05, '5%'], [0.1, '10%'], [0.2, '20%'], [0.3, '30%']], 0.1, 'この後にレギュレータを付けるなら 20% くらいでもよい'), HZ,
    ],
    tries: [['コンデンサがほとんど無いと？', { c: 10e-6 }], ['たくさん電流を使うと？', { i: 2 }], ['ダイオード 1 本だと？', { type: 'half' }]],
    out(p) { return Math.SQRT2 * p.vac - { half: 0.9, bridge: 1.8, schottky: 0.7 }[p.type]; },
    deck(p) {
      const d = p.type === 'schottky' ? 'SS34' : '1N4007', T = cycles(p, RS) / p.hz, src = `V1 v b SIN(0 ${n(Math.SQRT2 * p.vac)} ${p.hz})\nRW v a ${RS}`;
      const ds = p.type === 'half' ? `D1 a dc ${d}\nRB b 0 1m` : `D1 a dc ${d}\nD2 b dc ${d}\nD3 0 a ${d}\nD4 0 b ${d}`;
      return `${src}\n${ds}\nC1 dc 0 ${n(p.c)}\nR1 dc 0 ${n(this.out(p) / p.i)}\n.tran ${n(1 / p.hz / 100)} ${n(T)}`;
    },
    span(p) { const T = cycles(p, RS) / p.hz; return { t: [T - 3 / p.hz, T], start: [0, 4 / p.hz] }; },
    panels(p, q) {
      const v = q.y('V(v)').map((x, k) => x - q.y('V(b)')[k]), drop = Math.SQRT2 * p.vac - this.out(p);
      return [
        { title: '電圧', unit: 'V', lines: [{ name: '交流', color: COLOR.in, y: v }, { name: 'コンデンサが無いとき', color: '#8b98a9', dash: true, y: v.map((x) => Math.max(0, (p.type === 'half' ? x : Math.abs(x)) - drop)) }, { name: '出てくる直流', color: COLOR.out, y: q.y('V(dc)'), main: true }] },
        { title: '電流', unit: 'A', small: true, lines: [{ name: 'コンデンサに出入りする電流', color: COLOR.cur, y: q.y('I(C1)') }] },
      ];
    },
    judge(p, q) {
      const [a, b] = this.span(p).t, o = q.stat('V(dc)', a, b), rip = o.pp / o.mean, id = q.stat('I(D1)', a, b).max, pk = Math.SQRT2 * p.vac, half = p.type === 'half';
      const P = Object.fromEntries(this.params.map((x) => [x.id, x])), ck = [];
      const cNeed = p.c * (rip / p.goal) * 1.15;
      if (rip <= p.goal) ck.push(ok(`波打ちは ${pct(rip)}。目標の ${pct(p.goal)} 以内です`));
      else if (half) ck.push(bad(`波打ちが ${pct(rip)} あります。ダイオード 1 本では、交流の山を 1 つおきにしか使えません`, { type: 'bridge' }, 'ブリッジにする'));
      else if (p.c < P.c.vals[P.c.vals.length - 1]) ck.push(bad(`波打ちが ${pct(rip)} あります。次の山が来るまでに電気を使い切りかけています`, { c: up(P.c.vals, cNeed) }, 'コンデンサを大きくする'));
      else ck.push(bad(`波打ちが ${pct(rip)} あります。コンデンサではもう足りないので、電流を減らすか、許せる波打ちを広げてください`));
      const rev = half ? 2 * pk : pk;
      if (p.type === 'schottky' && rev > 40 * 0.85) ck.push(bad(`ショットキー SS34 に逆向きに ${f(rev, 'V')} かかります（上限 40V）`, { type: 'bridge' }, '普通のブリッジにする'));
      if (p.type !== 'schottky' && p.i / (half ? 1 : 2) > 1) ck.push(bad('1N4007 の上限（平均 1A）を超えます', { type: rev > 34 ? p.type : 'schottky' }, 'ショットキー（3A）にする'));
      if (id > p.i * 12) ck.push(info(`ダイオードには ${f(id, 'A')} の電流が短い間だけ流れます（使う電流の ${Math.round(id / p.i)} 倍）。コンデンサを大きくするほど鋭くなり、トランスが熱くなります`));
      return { checks: ck, metrics: [['直流の平均', f(o.mean, 'V'), COLOR.out], ['波打ち（山と谷の差）', f(o.pp, 'V'), COLOR.out], ['ダイオードの最大電流', f(id, 'A'), COLOR.cur], ['電源を入れた瞬間の電流', f(q.stat('I(D1)').max, 'A'), COLOR.cur], ['コンデンサの耐圧', `${RATINGS.find((x) => x >= pk * 1.2)}V 以上`]] };
    },
    art(p) {
      const tail = [w('dc', 'M225 20 V60', ['I(C1)', 1]), w('0', 'M225 100 V145', ['I(C1)', 1]), w('dc', 'M225 20 H295 V60', ['I(R1)', 1]), w('0', 'M295 100 V145 H225', ['I(R1)', 1]), pt('C', 225, 80, 1, f(p.c, 'F'), 'c'), pt('load', 295, 80, 1, f(p.i, 'A'), 'i'), lab(295, 13, '直流', COLOR.out)];
      if (p.type === 'half') return [w('a', 'M35 65 V20 H110', ['I(D1)', 1]), w('dc', 'M130 20 H225', ['I(D1)', 1]), w('0', 'M225 145 H35 V95', ['I(D1)', 1]), pt('ac', 35, 80, 0, `${p.vac}V`, 'vac'), pt('D', 120, 20, 0, '', 'type', 'I(D1)'), ...tail];
      return [...bridgeArt(p, 'type'), w('dc', 'M160 20 H225', ['dcsum', 1]), w('0', 'M225 145 H160', ['dcsum', 1]), w('0', 'M160 145 H110', ['I(D3)', 1]), ...tail];
    },
    sum: { dcsum: ['I(D1)', 'I(D2)'] },
    spec(p) {
      const half = p.type === 'half', T = this.span(p).t[1], load = R('R1', this.out(p) / p.i, `負荷の代わり（${f(p.i, 'A')}）`);
      const src = S('V1', `SIN(0 ${n(Math.SQRT2 * p.vac)} ${p.hz})`), c = C('C1', p.c, `耐圧 ${RATINGS.find((x) => x >= Math.SQRT2 * p.vac * 1.2)}V 以上`), rw = R('R9', RS, 'トランスの巻線の抵抗（シミュレーション用）');
      const tran = [1 / p.hz / 100, T];
      if (half) return spec('整流と平滑', [src, rw, diode('D1', '1N4007'), c, load], { AC1: ['V1.1', 'R9.1'], AC2: ['R9.2', 'D1.2'], VDC: ['D1.1', 'C1.1', 'R1.1'], GND: ['V1.2', 'C1.2', 'R1.2'] }, tran);
      if (p.type === 'bridge') return spec('整流と平滑', [src, rw, bridge('1N4007'), c, load], { AC1: ['V1.1', 'R9.1'], AC2: ['R9.2', 'D1.1'], AC3: ['V1.2', 'D1.2'], VDC: ['D1.3', 'C1.1', 'R1.1'], GND: ['D1.4', 'C1.2', 'R1.2'] }, tran);
      return spec('整流と平滑', [src, rw, ...[1, 2, 3, 4].map((k) => diode(`D${k}`, 'SS34', 'schottky')), c, load], { AC1: ['V1.1', 'R9.1'], AC2: ['R9.2', 'D1.2', 'D3.1'], AC3: ['V1.2', 'D2.2', 'D4.1'], VDC: ['D1.1', 'D2.1', 'C1.1', 'R1.1'], GND: ['D3.2', 'D4.2', 'C1.2', 'R1.2'] }, tran);
    },
    probe: ['VDC'],
  },
  {
    id: 'reg', group: 'power', name: '決まった電圧にする', lead: '波打つ直流から、レギュレータという部品で 5V などのまっすぐな電圧を作ります。余った電圧は熱になります。', note: AC_NOTE,
    REG: { 'AMS1117-3.3': [3.3, 1.1, 15], 'AMS1117-5.0': [5, 1.1, 15], L7805: [5, 2, 35], L7809: [9, 2, 35], L7812: [12, 2, 35] },
    params: [
      param('vac', '交流の電圧', 'V', VAC, 9, '低すぎると足りず、高すぎると熱くなる'),
      choice('ic', 'レギュレータ', [['AMS1117-3.3', '3.3V（AMS1117）'], ['AMS1117-5.0', '5V（AMS1117）'], ['L7805', '5V（7805）'], ['L7809', '9V（7809）'], ['L7812', '12V（7812）']], 'L7805', '出したい電圧で選ぶ'),
      param('c', '入口のコンデンサ', 'F', range(E6, 10e-6, 10e-3), 220e-6, '谷が「必要な電圧」を下回らない大きさに'),
      param('i', '使う電流', 'A', [0.01, 0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 1], 0.5, '多いほど谷が深く、熱も増える'), HZ,
    ],
    tries: [['コンデンサが小さいと？', { c: 47e-6 }], ['交流の電圧が高すぎると？', { vac: 18 }], ['使う電流が少ないと？', { i: 0.05 }]],
    deck(p) {
      const [vo, dr] = this.REG[p.ic], T = cycles(p, RS) / p.hz;
      return `V1 v b SIN(0 ${n(Math.SQRT2 * p.vac)} ${p.hz})\nRW v a ${RS}\nD1 a dc 1N4007\nD2 b dc 1N4007\nD3 0 a 1N4007\nD4 0 b 1N4007\nC1 dc 0 ${n(p.c)}\nB1 x 0 V=uplim(dnlim(V(dc)-${dr},0,0.05),${vo},0.05)\nVS x out 0\nB2 dc 0 I=I(VS)\nC2 out k 10u\nRK k 0 0.1\nR1 out 0 ${n(vo / p.i)}\n.tran ${n(1 / p.hz / 100)} ${n(T)}`;
    },
    span(p) { const T = cycles(p, RS) / p.hz; return { t: [T - 3 / p.hz, T], start: [0, 4 / p.hz] }; },
    panels(p, q) { const [vo, dr] = this.REG[p.ic]; return [
      { title: '電圧', unit: 'V', guides: [[vo + dr, 'これより下がると足りない']], lines: [{ name: '入口', color: COLOR.in, y: q.y('V(dc)') }, { name: '出口', color: COLOR.out, y: q.y('V(out)'), main: true }] },
      { title: '熱になる電力', unit: 'W', small: true, lines: [{ name: 'レギュレータの熱', color: '#f0716b', y: q.y('V(dc)').map((v, k) => Math.max(0, v - q.y('V(out)')[k]) * q.y('I(VS)')[k]) }] },
    ]; },
    judge(p, q) {
      const [vo, dr, vmax] = this.REG[p.ic], [a, b] = this.span(p).t, i = q.stat('V(dc)', a, b), o = q.stat('V(out)', a, b), heat = (i.mean - o.mean) * p.i, top = Math.SQRT2 * p.vac, need = vo + dr + 0.2, ck = [];
      const cs = this.params[2].vals, vs = this.params[0].vals, more = up(vs, p.vac * 1.05), less = down(vs, p.vac * 0.95);
      if (i.min >= need) ck.push(ok(`出口は ${f(o.mean, 'V')} でまっすぐです。入口の谷も ${f(i.min, 'V')} あり、余裕があります`));
      else if (i.max > need + 1.2 && p.c < cs[cs.length - 1]) ck.push(bad(`入口の谷が ${f(i.min, 'V')} まで下がり、出口が乱れます（必要なのは ${f(vo + dr, 'V')} 以上）`, { c: up(cs, Math.max(p.c * 1.2, p.c * 1.15 * i.pp / (i.max - need))) }, 'コンデンサを大きくする'));
      else ck.push(bad(`入口の電圧が足りません（必要なのは ${f(vo + dr, 'V')} 以上）`, { vac: more }, '交流の電圧を上げる'));
      if (top > vmax) ck.push(bad(`入口は使う電流が少ないとき ${f(top, 'V')} まで上がり、${p.ic} の上限 ${vmax}V を超えて壊れます`, { vac: down(vs, vmax / Math.SQRT2) }, '交流の電圧を下げる'));
      if (heat <= 1) ck.push(ok(`熱は ${f(heat, 'W')}。放熱板が無くても使えるくらいです`));
      else { const lo = Math.SQRT2 * (p.vac - less) * 1.05, plain = i.min - lo >= need, can = less < p.vac && (plain || (i.max - lo >= need + 1.5 && p.c < cs[cs.length - 1])); ck.push((heat > 3 ? bad : warn)(`${f(heat, 'W')} の熱が出ます。${heat > 3 ? 'かなり熱くなり、大きな放熱板が要ります' : '放熱板か、広い銅の面が要ります'}${can ? '' : '。電圧の差が避けられないので、電流が多いなら降圧スイッチングが向きます'}`, can ? { vac: less, ...(plain ? {} : { c: up(cs, p.c * 2) }) } : undefined, plain ? '交流の電圧を下げる' : '交流を下げ、コンデンサを大きくする')); if (!can) ck[ck.length - 1].go = 'buck'; }
      return { checks: ck, metrics: [['出口の電圧', f(o.mean, 'V'), COLOR.out], ['出口の波打ち', f(o.pp, 'V'), COLOR.out], ['入口の谷', f(i.min, 'V'), COLOR.in], ['熱になる電力', f(heat, 'W')], ['電気を生かせた割合', pct(o.mean / i.mean)]] };
    },
    sum: { dcsum: ['I(D1)', 'I(D2)'] },
    art(p) { return [...bridgeArt(p), w('dc', 'M160 20 H200', ['dcsum', 1]), w('0', 'M160 145 H110', ['I(D3)', 1]), w('0', 'M200 145 H160', ['dcsum', 1]), w('dc', 'M200 20 V60', ['I(C1)', 1]), w('0', 'M200 100 V145', ['I(C1)', 1]), w('dc', 'M200 20 H232', ['I(VS)', 1]), w('out', 'M272 20 H310 V60', ['I(R1)', 1]), w('0', 'M310 100 V145 H200', ['I(R1)', 1]), w('0', 'M252 32 V145'), pt('C', 200, 80, 1, f(p.c, 'F'), 'c'), pt('box', 252, 20, 0, 'REG', 'ic'), pt('load', 310, 80, 1, f(p.i, 'A'), 'i'), lab(205, 13, '入口', COLOR.in), lab(310, 13, '出口', COLOR.out)]; },
    spec(p) {
      const [vo] = this.REG[p.ic], T = this.span(p).t[1];
      return spec('整流と定電圧', [S('V1', `SIN(0 ${n(Math.SQRT2 * p.vac)} ${p.hz})`), R('R9', RS, 'トランスの巻線の抵抗（シミュレーション用）'), bridge('1N4007'), C('C1', p.c, `耐圧 ${RATINGS.find((x) => x >= Math.SQRT2 * p.vac * 1.2)}V 以上`), { ref: 'U1', kind: 'regulator', value: p.ic, package: 'SOT-223', lcsc: '', mpn: p.ic, description: '', pins: [] }, C('C2', 10e-6), R('R1', vo / p.i, `負荷の代わり（${f(p.i, 'A')}）`)],
        { AC1: ['V1.1', 'R9.1'], AC2: ['R9.2', 'D1.1'], AC3: ['V1.2', 'D1.2'], VDC: ['D1.3', 'C1.1', 'U1.3'], VOUT: ['U1.2', 'C2.1', 'R1.1'], GND: ['D1.4', 'C1.2', 'U1.1', 'C2.2', 'R1.2'] }, [1 / p.hz / 100, T]);
    },
    probe: ['VDC', 'VOUT'],
  },
  {
    id: 'buck', group: 'power', name: '降圧スイッチング', lead: '高速でオン・オフした電圧を、コイルとコンデンサでならして低い直流にします。熱が少ないのが長所です。', note: 'スイッチを 2 個使う方式の、落ち着いた後の動きです。電圧を一定に保つ制御と、スイッチが切り替わるときの損は入っていません。実際は IC のデータシートの推奨値も確かめてください。',
    params: [
      param('vin', '入口の直流', 'V', [5, 6, 9, 12, 15, 19, 24], 12, ''), param('vout', '出したい電圧', 'V', [1.2, 1.8, 3.3, 5, 9, 12, 15], 5, 'オンの時間の割合で決まる'),
      param('i', '使う電流', 'A', [0.1, 0.2, 0.5, 1, 2, 3], 1, ''), param('fs', 'スイッチの速さ', 'Hz', [100e3, 200e3, 300e3, 500e3, 1e6], 300e3, '速いほど、コイルとコンデンサを小さくできる'),
      param('l', 'コイル', 'H', range(E6, 1e-6, 470e-6), 4.7e-6, '電流の急な変化をおさえる'), param('c', '出口のコンデンサ', 'F', range(E6, 1e-6, 1e-3), 4.7e-6, '残った波打ちをならす'),
    ],
    tries: [['コイルが小さすぎると？', { l: 1e-6 }], ['スイッチを速くすると？', { fs: 1e6 }], ['コンデンサを大きくすると？', { c: 100e-6 }]],
    duty: (p) => Math.min(0.98, (p.vout + p.i * 0.08) / p.vin),
    deck(p) { const T = 1 / p.fs, D = this.duty(p), di = Math.max(0, (p.vout * (1 - D)) / (p.l * p.fs)), e = T / 200; return `V1 s 0 PULSE(0 ${n(p.vin)} 0 ${n(e)} ${n(e)} ${n(D * T - e)} ${n(T)})\nRS s lx 0.05\nL1 lx m ${n(p.l)} IC=${n(p.i - di / 2)}\nRL m out 0.03\nC1 out k ${n(p.c)} IC=${n(p.vout)}\nRC k 0 5m\nR1 out 0 ${n(p.vout / p.i)}\n.tran ${n(T / 60)} ${n(40 * T)} uic`; },
    span(p) { return { t: [36 / p.fs, 40 / p.fs] }; },
    panels(p, q) { return [{ title: '電圧', unit: 'V', lines: [{ name: 'スイッチの後', color: COLOR.in, y: q.y('V(lx)') }, { name: '出口', color: COLOR.out, y: q.y('V(out)'), main: true }] }, { title: 'コイルの電流', unit: 'A', small: true, lines: [{ name: 'コイルの電流', color: COLOR.cur, y: q.y('I(L1)') }] }]; },
    judge(p, q) {
      const [a, b] = this.span(p).t, o = q.stat('V(out)', b - 2 / p.fs, b), l = q.stat('I(L1)', b - 2 / p.fs, b), ri = l.pp / p.i, rv = o.pp / p.vout, ck = [], P = Object.fromEntries(this.params.map((x) => [x.id, x.vals])), D = this.duty(p);
      if (p.vout > p.vin * 0.85) return { checks: [bad(`降圧なので、入口は出口の ${f(p.vout, 'V')} より十分に高くしてください`, up(P.vin, p.vout / 0.85) >= p.vout / 0.86 ? { vin: up(P.vin, p.vout / 0.85) } : { vout: down(P.vout, p.vin * 0.85) }, '電圧を直す')], metrics: [] };
      const lNeed = up(P.l, (p.vout * (1 - D)) / (0.35 * p.i * p.fs)), cNeed = up(P.c, Math.max(p.c * 1.2, l.pp / (8 * p.fs * Math.max(1e-4, 0.008 * p.vout - l.pp * 0.005))));
      if (ri > 0.45) ck.push((ri > 0.8 ? bad : warn)(`コイルの電流が ${pct(ri)} も揺れています（目安は 20〜40%）`, lNeed > p.l ? { l: lNeed } : p.fs < 1e6 ? { fs: up(P.fs, p.fs * 1.1) } : undefined, lNeed > p.l ? 'コイルを大きくする' : 'スイッチを速くする'));
      else ck.push(ok(`コイルの電流の揺れは ${pct(ri)} です（目安は 20〜40%）${ri < 0.1 ? '。もっと小さなコイルでも足ります' : ''}`));
      if (rv <= 0.01) ck.push(ok(`出口の波打ちは ${pct(rv)}（${f(o.pp, 'V')}）です`)); else ck.push((rv > 0.03 ? bad : warn)(`出口の波打ちが ${pct(rv)}（${f(o.pp, 'V')}）あります。1% 以内が目安です`, ri <= 0.45 && cNeed > p.c ? { c: cNeed } : undefined, 'コンデンサを大きくする'));
      return { checks: ck, metrics: [['出口の電圧', f(o.mean, 'V'), COLOR.out], ['オンの時間の割合', pct(D), COLOR.in], ['コイルの最大電流', f(l.max, 'A'), COLOR.cur], ['選ぶコイルの定格電流', `${f(l.max * 1.3, 'A')} 以上`]] };
    },
    art(p) { return [w('vin', 'M35 60 V20 H65', ['hi', 1]), w('lx', 'M105 20 H125', ['hi', 1]), w('lx', 'M125 20 H150', ['I(L1)', 1]), w('lx', 'M125 60 V20', ['lo', 1]), w('0', 'M125 145 V100', ['lo', 1]), w('out', 'M190 20 H235', ['I(L1)', 1]), w('out', 'M235 20 V60', ['I(C1)', 1]), w('0', 'M235 100 V145', ['I(C1)', 1]), w('out', 'M235 20 H300 V60', ['I(R1)', 1]), w('0', 'M300 100 V145 H235', ['I(R1)', 1]), w('0', 'M235 145 H125', ['I(L1)', 1]), w('0', 'M125 145 H35 V100', ['hi', 1]), pt('dc', 35, 80, 0, `${p.vin}V`, 'vin'), pt('box', 85, 20, 0, '上SW', 'fs'), pt('box', 125, 80, 0, '下SW', 'fs'), pt('L', 170, 20, 0, f(p.l, 'H'), 'l'), pt('C', 235, 80, 1, f(p.c, 'F'), 'c'), pt('load', 300, 80, 1, f(p.i, 'A'), 'i'), lab(150, 9, 'スイッチの後', COLOR.in), lab(300, 13, '出口', COLOR.out)]; },
    fixed: (p) => ({ vin: p.vin }),
    // 上がオンの間は入口から、下がオンの間は GND から、コイルへ電流が流れる
    sum: { hi: (q, p) => q.y('I(L1)').map((i, k) => (q.y('V(lx)')[k] > p.vin / 2 ? i : 0)), lo: (q, p) => q.y('I(L1)').map((i, k) => (q.y('V(lx)')[k] > p.vin / 2 ? 0 : i)) },
  },
  {
    id: 'filter', group: 'signal', name: 'ノイズを取る', lead: '細かく速いノイズだけをコンデンサに逃がし、ゆっくりした信号を残します（ローパスフィルタ）。',
    params: [
      param('fs', '信号の速さ', 'Hz', range(E125, 10, 20e3), 1e3, ''), choice('ratio', 'ノイズの速さ', [[5, '信号の 5 倍'], [10, '10 倍'], [20, '20 倍'], [50, '50 倍'], [100, '100 倍'], [200, '200 倍']], 50, '信号に近い速さのノイズほど取りにくい'),
      choice('na', 'ノイズの大きさ', [[0.1, '10%'], [0.3, '30%'], [0.5, '50%'], [1, '100%']], 0.3, ''),
      param('r', '抵抗', 'Ω', range(E12, 100, 100e3), 1e3, '大きいほど強く効くが、つなぐ相手に弱くなる'), param('c', 'コンデンサ', 'F', range(E12, 100e-12, 10e-6), 4.7e-9, '大きいほど強く効く。強すぎると信号も削る'),
      choice('st', '段数', [[1, '1 段'], [2, '2 段']], 1, '2 段にすると切れが良くなる'), param('rl', 'つなぐ相手の入力抵抗', 'Ω', [10e3, 100e3, 1e6], 1e6, ''),
    ],
    tries: [['コンデンサを大きくしすぎると？', { c: 1e-6 }], ['2 段にすると？', { st: 2 }], ['相手の入力抵抗が小さいと？', { rl: 10e3, r: 10e3, c: 1e-9 }]],
    deck(p, an) { const s2 = p.st === 2; return `V1 s 0 SIN(0 1 ${n(p.fs)}) AC 1\nV2 in s SIN(0 ${n(p.na)} ${n(p.fs * p.ratio)})\nR1 in ${s2 ? 'm' : 'out'} ${n(p.r)}\nC1 ${s2 ? 'm' : 'out'} 0 ${n(p.c)}\n${s2 ? `R2 m out ${n(p.r * 10)}\nC2 out 0 ${n(p.c / 10)}\n` : ''}RL out 0 ${n(p.rl)}\n${an || `.tran ${n(1 / (p.fs * p.ratio * 16))} ${n(4 / p.fs)}`}`; },
    ac: { sig: 'V(out)', range: (p) => [p.fs / 20, p.fs * p.ratio * 5], marks: (p) => [[p.fs, '信号', COLOR.out], [p.fs * p.ratio, 'ノイズ', COLOR.in]] },
    span(p) { return { t: [2 / p.fs, 4 / p.fs] }; },
    panels(p, q) { return [{ title: '電圧', unit: 'V', lines: [{ name: 'ノイズ入りの信号', color: COLOR.in, y: q.y('V(in)') }, { name: '元のきれいな信号', color: '#8b98a9', dash: true, y: q.y('V(s)') }, { name: 'フィルタの後', color: COLOR.out, y: q.y('V(out)'), main: true }] }]; },
    judge(p, q, g) {
      const gs = g.at(p.fs), gn = g.at(p.fs * p.ratio), ck = [], P = Object.fromEntries(this.params.map((x) => [x.id, x.vals]));
      const st = p.ratio < 50 ? 2 : 1, r = Math.min(p.r, down(P.r, p.rl / (st === 2 ? 220 : 20))), k = st === 2 ? Math.min(10, Math.max(3.6, p.ratio * 0.2)) : Math.min(8, p.ratio * 0.085), fix = { st, r, c: near(P.c, 1 / (W(p.fs * k) * r)) };
      const same = Object.entries(fix).every(([x, v]) => p[x] === v);
      if (gs >= 0.9) ck.push(ok(`信号は ${pct(gs)} 残っています`)); else ck.push((gs < 0.7 ? bad : warn)(`信号まで ${pct(1 - gs)} 削れています。${p.r * (p.st === 2 ? 11 : 1) > p.rl / 10 ? '相手の入力抵抗に比べて、抵抗が大きすぎます' : 'フィルタが効きすぎです'}`, same ? undefined : fix, '値を選び直す'));
      if (gn <= 0.1) ck.push(ok(`ノイズは ${pct(gn)} まで小さくなりました`)); else ck.push((gn > 0.3 ? bad : warn)(`ノイズが ${pct(gn)} 残っています${same ? '。信号とノイズの速さが近く、この回路ではここまでです' : ''}`, same ? undefined : fix, '値を選び直す'));
      const fc = 1 / (W(p.r) * p.c);
      return { checks: ck, metrics: [['効き始める周波数', f(fc, 'Hz'), COLOR.out], ['残った信号', pct(gs), COLOR.out], ['残ったノイズ', pct(gn), COLOR.in]] };
    },
    art(p) { const s2 = p.st === 2, x = s2 ? 135 : 190, o = [w('in', 'M35 60 V20 H70', ['I(R1)', 1]), w(s2 ? 'm' : 'out', `M110 20 H${x}`, ['I(R1)', 1]), w(s2 ? 'm' : 'out', `M${x} 20 V60`, ['I(C1)', 1]), w('0', `M${x} 100 V145 H35 V100`, ['I(R1)', 1]), pt('sig', 35, 80, 0, '信号', 'fs'), pt('R', 90, 20, 0, f(p.r, 'Ω'), 'r'), pt('C', x, 80, 1, f(p.c, 'F'), 'c')];
      if (s2) o.push(w('m', 'M135 20 H160', ['I(R2)', 1]), w('out', 'M200 20 H230', ['I(R2)', 1]), w('out', 'M230 20 V60', ['I(C2)', 1]), w('0', 'M230 100 V145 H135', ['I(C2)', 1]), pt('R', 180, 20, 0, f(p.r * 10, 'Ω'), 'r'), pt('C', 230, 80, 1, f(p.c / 10, 'F'), 'c'));
      const y = s2 ? 230 : 190; o.push(w('out', `M${y} 20 H305 V60`, ['I(RL)', 1]), w('0', `M305 100 V145 H${y}`, ['I(RL)', 1]), pt('load', 305, 80, 1, '相手', 'rl'), lab(50, 13, 'ノイズ入り', COLOR.in), lab(300, 13, 'きれいに', COLOR.out)); return o; },
    spec(p) { const s2 = p.st === 2; return spec('ノイズを取るフィルタ', [S('V1', `SIN(0 1 ${n(p.fs)}) AC 1`), S('V2', `SIN(0 ${n(p.na)} ${n(p.fs * p.ratio)})`), R('R1', p.r), C('C1', p.c), ...(s2 ? [R('R2', p.r * 10), C('C2', p.c / 10)] : []), R('R3', p.rl, 'つなぐ相手の入力抵抗')], { SIG: ['V1.1', 'V2.2'], IN: ['V2.1', 'R1.1'], ...(s2 ? { MID: ['R1.2', 'C1.1', 'R2.1'], OUT: ['R2.2', 'C2.1', 'R3.1'] } : { OUT: ['R1.2', 'C1.1', 'R3.1'] }), GND: ['V1.2', 'C1.2', ...(s2 ? ['C2.2'] : []), 'R3.2'] }, [1 / (p.fs * p.ratio * 16), 4 / p.fs]); },
    probe: ['IN', 'OUT'],
  },
  {
    id: 'couple', group: 'signal', name: '直流を切って信号だけ通す', lead: '回路ごとに違う直流の土台を、コンデンサで切り離して、揺れ（信号）だけを次へ渡します。',
    params: [
      param('fs', '信号の速さ', 'Hz', range(E125, 10, 100e3), 100, '遅い信号ほど、大きなコンデンサが要る'), choice('wave', '信号の形', [['sin', 'なめらかな波'], ['sq', '四角い波']], 'sin', '四角い波は、平らな所が傾きやすい'),
      param('dc', '直流の土台', 'V', [0.5, 1, 1.65, 2.5, 5, 6, 12], 2.5, ''), param('c', 'コンデンサ', 'F', range(E6, 1e-9, 1e-3), 22e-9, '大きいほど遅い信号まで通る'), param('rl', '次の回路の入力抵抗', 'Ω', [32, 600, 1e3, 10e3, 47e3, 100e3, 1e6], 10e3, '小さいほど、大きなコンデンサが要る'),
    ],
    tries: [['もっと遅い信号だと？', { fs: 10 }], ['四角い波だと？', { wave: 'sq' }], ['ヘッドホン（32Ω）につなぐと？', { rl: 32 }]],
    deck(p, an) { const T = 1 / p.fs; return `V1 in 0 ${p.wave === 'sin' ? `SIN(${p.dc} 1 ${n(p.fs)})` : `PULSE(${p.dc - 1} ${p.dc + 1} 0 ${n(T / 200)} ${n(T / 200)} ${n(T / 2 - T / 200)} ${n(T)})`} AC 1\nC1 in out ${n(p.c)} IC=${p.dc}\nRL out 0 ${n(p.rl)}\n${an || `.tran ${n(T / 100)} ${n(6 * T)} uic`}`; },
    ac: { sig: 'V(out)', range: (p) => [p.fs / 100, p.fs * 100], marks: (p) => [[p.fs, '信号', COLOR.out]] },
    span(p) { return { t: [3 / p.fs, 6 / p.fs], start: [0, 3 / p.fs] }; },
    panels(p, q) { return [{ title: '電圧', unit: 'V', lines: [{ name: '入口（土台つき）', color: COLOR.in, y: q.y('V(in)') }, { name: '出口（0V が中心）', color: COLOR.out, y: q.y('V(out)'), main: true }] }]; },
    judge(p, q, g) {
      const gs = g.at(p.fs), sq = p.wave === 'sq', cs = this.params[3].vals, fc = 1 / (W(p.rl) * p.c), sag = 1 - Math.exp(-1 / (2 * p.fs * p.rl * p.c)), need = up(cs, (sq ? 32 : 3.6) / (W(p.rl) * p.fs)), fix = need > p.c ? { c: need } : undefined, ck = [];
      if (gs >= 0.95) ck.push(ok(`信号は ${pct(gs)} 通っています`)); else ck.push((gs < 0.8 ? bad : warn)(`信号が ${pct(gs)} に減っています。コンデンサが小さく、この速さを通しきれません`, fix, 'コンデンサを大きくする'));
      if (sq) ck.push(sag <= 0.1 ? ok(`平らな所の傾きは ${pct(sag)} です`) : (sag > 0.3 ? bad : warn)(`四角い波の平らな所が ${pct(sag)} 傾いています${fix ? '' : '。いちばん大きなコンデンサでも足りないので、次の回路の入力抵抗を大きくしてください'}`, fix, 'コンデンサを大きくする'));
      if (p.c >= 1e-6) ck.push(info(`電解コンデンサなら、土台の高い側（入口）を + にします。耐圧は ${RATINGS.find((x) => x >= (p.dc + 1) * 1.5)}V 以上`));
      return { checks: ck, metrics: [['通り始める周波数', f(fc, 'Hz'), COLOR.out], ['通った信号', pct(gs), COLOR.out], ['出口の土台', f(Math.abs(q.stat('V(out)', ...this.span(p).t).mean) < 0.02 ? 0 : q.stat('V(out)', ...this.span(p).t).mean, 'V')]] };
    },
    art(p) { return [w('in', 'M45 60 V20 H140', ['I(C1)', 1]), w('out', 'M180 20 H290 V60', ['I(C1)', 1]), w('0', 'M290 100 V145 H45 V100', ['I(C1)', 1]), pt('sig', 45, 80, 0, '信号', 'fs'), pt('C', 160, 20, 0, f(p.c, 'F'), 'c'), pt('load', 290, 80, 1, f(p.rl, 'Ω'), 'rl'), lab(85, 13, `${p.dc}V の土台つき`, COLOR.in), lab(250, 13, '揺れだけ', COLOR.out)]; },
    spec(p) { const T = 1 / p.fs; return spec('直流を切る結合', [S('V1', `${p.wave === 'sin' ? `SIN(${p.dc} 1 ${n(p.fs)})` : `PULSE(${p.dc - 1} ${p.dc + 1} 0 ${n(T / 200)} ${n(T / 200)} ${n(T / 2 - T / 200)} ${n(T)})`} AC 1`), C('C1', p.c), R('R1', p.rl, '次の回路の入力抵抗')], { IN: ['V1.1', 'C1.1'], OUT: ['C1.2', 'R1.1'], GND: ['V1.2', 'R1.2'] }, [T / 100, 6 * T]); },
    probe: ['IN', 'OUT'],
  },
  {
    id: 'match', group: 'signal', name: 'つないでも弱くならない', lead: '信号を出す側の「出しにくさ」と、受ける側・ケーブルの「重さ」のつり合いで、信号の大きさが決まります。',
    params: [
      param('ro', '出す側の出力抵抗', 'Ω', [10, 47, 100, 470, 1e3, 4.7e3, 10e3, 47e3, 100e3], 10e3, '小さいほど力強い。ギターやセンサーは大きい'), param('ri', '受ける側の入力抵抗', 'Ω', [600, 1e3, 10e3, 47e3, 100e3, 1e6], 10e3, '大きいほど軽い'),
      param('len', 'ケーブルの長さ', 'm', [0.1, 0.5, 1, 3, 5, 10, 30], 3, '1m あたり約 100pF のコンデンサが付くのと同じ'), param('fs', '信号の速さ', 'Hz', range(E125, 20, 100e3), 1e3, ''),
      choice('buf', '間の手助け', [[0, 'なし'], [1, 'バッファを入れる']], 0, '信号の大きさはそのままで、力強くする部品（オペアンプ）'),
    ],
    tries: [['バッファを入れると？', { buf: 1 }], ['長いケーブルで速い信号だと？', { len: 30, fs: 20e3, ri: 1e6 }], ['受ける側の抵抗が大きいと？', { ri: 1e6 }]],
    deck(p, an) { return `V1 s 0 SIN(0 1 ${n(p.fs)}) AC 1\nRO s a ${n(p.ro)}\n${p.buf ? 'RB a 0 1Meg\nE1 e 0 a 0 1\nR2 e out 50' : 'R2 a out 1m'}\nC1 out 0 ${n(p.len * 100e-12)}\nRI out 0 ${n(p.ri)}\n${an || `.tran ${n(0.01 / p.fs)} ${n(4 / p.fs)}`}`; },
    ac: { sig: 'V(out)', range: (p) => [Math.min(20, p.fs / 5), Math.max(100e3, p.fs * 5)], marks: (p) => [[p.fs, '信号', COLOR.out]] },
    span(p) { return { t: [2 / p.fs, 4 / p.fs] }; },
    panels(p, q) { return [{ title: '電圧', unit: 'V', lines: [{ name: '元の信号', color: COLOR.in, y: q.y('V(s)') }, { name: '届いた信号', color: COLOR.out, y: q.y('V(out)'), main: true }] }]; },
    judge(p, q, g) {
      const gs = g.at(p.fs), dc = p.buf ? 1e6 / (1e6 + p.ro) * p.ri / (p.ri + 50) : p.ri / (p.ri + p.ro), ck = [], ris = this.params[1].vals, byR = dc < 0.9;
      if (gs >= 0.9) ck.push(ok(`${pct(gs)} の大きさで届いています`));
      else { const ri = up(ris, p.ro * 10); ck.push((gs < 0.7 ? bad : warn)(byR ? `${pct(gs)} に弱くなっています。出す側に比べて、受ける側が重すぎます（10 倍以上の抵抗が目安）` : `${pct(gs)} に弱くなっています。長いケーブルが速い信号を吸い取っています`, p.buf ? (p.ri < 1e3 ? { ri: up(ris, 1e3) } : undefined) : byR && ri >= p.ro * 9 ? { ri } : { buf: 1 }, !p.buf && !(byR && ri >= p.ro * 9) ? 'バッファを入れる' : '受ける側の抵抗を大きくする')); }
      const hf = g.at(Math.min(20e3, g.f[g.f.length - 1])) / g.at(g.f[0]);
      ck.push(hf >= 0.89 ? ok('音の高い所（20kHz）まで、同じ大きさで届きます') : info(`20kHz では低い音の ${pct(hf)} になります。音なら、こもって聞こえます`));
      return { checks: ck, metrics: [['届いた大きさ', pct(gs), COLOR.out], ['ケーブルの容量', f(p.len * 100e-12, 'F')], ['受ける側 ÷ 出す側', `${f(p.ri / (p.buf ? 50 : p.ro))} 倍`]] };
    },
    art(p) { return [w('s', 'M35 60 V20 H60', ['I(RO)', 1]), ...(p.buf ? [w('a', 'M100 20 H120', ['I(RO)', 1]), pt('amp', 138, 20, 0, 'バッファ', 'buf'), w('out', 'M158 20 H215', ['I(R2)', 1])] : [w('a', 'M100 20 H215', ['I(RO)', 1])]), w('out', 'M215 20 V60', ['I(C1)', 1]), w('0', 'M215 100 V145', ['I(C1)', 1]), w('out', 'M215 20 H295 V60', ['I(RI)', 1]), w('0', 'M295 100 V145 H215', ['I(RI)', 1]), w('0', 'M215 145 H35 V100', ['I(R2)', 1]), pt('sig', 35, 80, 0, '信号', 'fs'), pt('R', 80, 20, 0, f(p.ro, 'Ω'), 'ro'), pt('C', 215, 80, 1, `${p.len}m`, 'len'), pt('load', 295, 80, 1, f(p.ri, 'Ω'), 'ri'), lab(38, 13, '元', COLOR.in), lab(290, 13, '届いた信号', COLOR.out)]; },
  },
  {
    id: 'reflect', group: 'signal', name: '速い信号の反射を止める', lead: '速いデジタル信号は、線の端ではね返って暴れます。出口の近くに抵抗を 1 本入れると静まります。', note: '線を伝わる時間は 1m あたり約 5ns として計算しています（基板の配線では 6〜7ns）。',
    params: [
      param('v', '信号の電圧', 'V', [1.8, 3.3, 5], 3.3, ''), param('len', '線の長さ', 'm', [0.01, 0.03, 0.05, 0.1, 0.2, 0.5, 1, 2, 5], 0.5, '短ければ反射は目立たない'), param('tr', '立ち上がりの時間', 's', [0.5e-9, 1e-9, 2e-9, 5e-9, 10e-9, 20e-9], 1e-9, '急なほど反射が目立つ'),
      choice('z', '線の種類', [[50, '同軸・基板 50Ω'], [75, '同軸 75Ω'], [100, 'ツイスト 100Ω'], [120, 'ばらの線 120Ω']], 50, '線が持つ特性インピーダンス'), param('ro', '出す IC の出力抵抗', 'Ω', [10, 15, 20, 25, 33, 40], 20, ''), param('rs', '直列の抵抗', 'Ω', [0, 10, 15, 22, 27, 33, 39, 47, 56, 68, 82, 100, 120, 150, 220], 0, 'IC の出力抵抗と足して、線の種類と同じ値にする'),
    ],
    tries: [['線がとても短いと？', { len: 0.03 }], ['立ち上がりをゆっくりにすると？', { tr: 20e-9 }], ['抵抗を入れすぎると？', { rs: 220 }]],
    td: (p) => p.len * 5e-9,
    half(p) { return Math.max(14 * this.td(p), 6 * p.tr); },
    deck(p) { const h = this.half(p), T = 2 * h; return `V1 s 0 PULSE(0 ${p.v} ${n(h * 0.05)} ${n(p.tr)} ${n(p.tr)} ${n(h - p.tr)} ${n(2 * T)})\nR1 s a ${n(p.ro)}\nR2 a b ${n(Math.max(p.rs, 1e-3))}\nT1 b 0 out 0 Z0=${p.z} Td=${n(this.td(p))}\nC1 out 0 3p\nR3 out 0 1Meg\n.tran ${n(Math.max(Math.min(this.td(p) / 4, p.tr / 10), T / 2500))} ${n(T)}`; },
    span(p) { return { t: [0, 2 * this.half(p)] }; },
    panels(p, q) { return [{ title: '電圧', unit: 'V', guides: [[p.v * 0.7, '1 と読む線'], [p.v * 0.3, '0 と読む線']], lines: [{ name: 'IC が出した信号', color: COLOR.in, y: q.y('V(s)') }, { name: '線の先に届いた信号', color: COLOR.out, y: q.y('V(out)'), main: true }] }]; },
    judge(p, q) {
      const h = this.half(p), t0 = h * 0.05, td = this.td(p), a = q.stat('V(out)', 0, h), over = Math.max(0, a.max / p.v - 1), first = q.at('V(out)', Math.min(h, t0 + td * 1.9 + p.tr * 1.2)) / p.v, ck = [], fix0 = near(this.params[5].vals.slice(1), Math.max(10, p.z - p.ro)), fix = fix0 !== p.rs ? { rs: fix0 } : undefined;
      if (over <= 0.1) ck.push(ok(td < p.tr / 6 && !p.rs ? '線が短いので、反射は問題になりません' : `行き過ぎは ${pct(over)} で、暴れていません`)); else ck.push((over > 0.25 ? bad : warn)(`電圧が ${f(a.max, 'V')} まで行き過ぎ（${pct(over)}）、その後も揺れます。誤動作や IC の故障の原因になります`, fix, `直列の抵抗を ${fix0}Ω にする`));
      if (first < 0.7 && td > p.tr / 6) ck.push(warn('最初の一歩では「1 と読む線」に届かず、階段のようになっています。抵抗が大きすぎます', fix, `直列の抵抗を ${fix0}Ω にする`));
      return { checks: ck, metrics: [['行き過ぎ', pct(over), COLOR.out], ['いちばん低い電圧', f(q.stat('V(out)').min, 'V'), COLOR.out], ['届くまでの時間', f(td, 's')], ['ちょうどよい抵抗', `約 ${Math.max(0, p.z - p.ro)}Ω`]] };
    },
    art(p) { return [w('a', 'M60 45 H85', ['I(R1)', 1]), w('b', 'M125 45 H150', ['I(R1)', 1]), w('out', 'M250 45 H285', ['I(C1)', 1]), w('0', 'M35 63 V120 H160 V55', ['I(R1)', -1]), w('0', 'M240 55 V120 H303 V63'), w('0', 'M160 120 H240'), pt('gate', 40, 45, 0, 'IC', 'ro'), lab(40, 20, '出す側', COLOR.in), lab(303, 20, '受ける側', COLOR.out), pt('R', 105, 45, 0, p.rs ? f(p.rs, 'Ω') : 'なし', 'rs'), pt('cable', 200, 45, 0, `${p.len}m・${p.z}Ω`, 'len'), pt('gate', 303, 45, 0, 'IC', 'v')]; },
  },
  {
    id: 'level', group: 'signal', name: '電圧を下げて渡す', lead: '5V の信号を 3.3V のマイコンに直接入れると壊れることがあります。抵抗 2 本で分けて下げます。', note: '高い側から低い側への一方通行です。両方向や速い信号には、レベル変換の IC を使います。',
    params: [
      param('v', '元の信号の電圧', 'V', [5, 9, 12, 24], 5, ''), param('r1', '上の抵抗 R1', 'Ω', range(E12, 100, 1e6), 100e3, '小さいほど速いが、電流が増える'), param('r2', '下の抵抗 R2', 'Ω', range(E12, 100, 1e6), 100e3, 'R1 との割合で電圧が決まる'),
      param('fs', '信号の速さ', 'Hz', range(E125, 1e3, 10e6), 100e3, '速いほど、小さな抵抗が要る'),
    ],
    tries: [['もっと速い信号だと？', { fs: 1e6 }], ['抵抗を小さくすると？', { r1: 1e3, r2: 1.8e3 }], ['12V の信号だと？', { v: 12 }]],
    deck(p) { const T = 1 / p.fs; return `V1 in 0 PULSE(0 ${p.v} ${n(T * 0.1)} ${n(T / 100)} ${n(T / 100)} ${n(T * 0.49)} ${n(T)})\nR1 in out ${n(p.r1)}\nR2 out 0 ${n(p.r2)}\nC1 out 0 20p\n.tran ${n(T / 200)} ${n(3.1 * T)}`; },
    span(p) { return { t: [1 / p.fs, 3.1 / p.fs] }; },
    panels(p, q) { return [{ title: '電圧', unit: 'V', guides: [[3.6, '3.3V の IC の上限'], [2.31, '1 と読む線'], [0.99, '0 と読む線']], lines: [{ name: '元の信号', color: COLOR.in, y: q.y('V(in)') }, { name: 'マイコンに届く信号', color: COLOR.out, y: q.y('V(out)'), main: true }] }]; },
    judge(p, q) {
      const hi = p.v * p.r2 / (p.r1 + p.r2), rp = p.r1 * p.r2 / (p.r1 + p.r2), rise = 2.2 * rp * 20e-12, frac = rise * 2 * p.fs, rs = this.params[1].vals, r2 = (r1) => near(rs, r1 * 3.3 / (p.v - 3.3)), r1ok = Math.max(p.r1, up(rs, rs[0] * (p.v - 3.3) / 3.3)), both = { r1: r1ok, r2: r2(r1ok) }, ck = [], i = p.v / (p.r1 + p.r2);
      if (hi > 3.6) ck.push(bad(`${f(hi, 'V')} が入り、3.3V のマイコンの上限（3.6V）を超えます`, both, '抵抗の割合を直す')); else if (hi < 2.6) ck.push(bad(`${f(hi, 'V')} しか無く、「1」と読めないことがあります`, both, '抵抗の割合を直す')); else ck.push(ok(`${f(hi, 'V')} で届き、壊さず「1」と読めます`));
      if (frac > 0.25) { const r1 = down(rs, p.r1 * 0.2 / frac); ck.push((frac > 0.8 ? bad : warn)(`角が丸くなっています。立ち上がりに ${f(rise, 's')} かかり、この速さに追いつきません`, r1 < p.r1 ? { r1, r2: r2(r1) } : undefined, '抵抗を小さくする')); } else ck.push(ok(`立ち上がりは ${f(rise, 's')} で、十分に速いです`));
      if (i > 0.01) ck.push(info(`いつも ${f(i, 'A')} 流れます。IC の出力の限界（10〜20mA）に近いので、もう少し大きな抵抗にできないか確かめてください`));
      return { checks: ck, metrics: [['届く電圧', f(hi, 'V'), COLOR.out], ['立ち上がりの時間', f(rise, 's'), COLOR.out], ['流れる電流', f(i, 'A'), COLOR.cur]] };
    },
    art(p) { return [w('in', 'M45 60 V20 H100', ['I(R1)', 1]), w('out', 'M140 20 H190', ['I(R1)', 1]), w('out', 'M190 20 V60', ['I(R2)', 1]), w('0', 'M190 100 V145 H45 V100', ['I(R1)', 1]), w('out', 'M190 20 H275', ['I(C1)', 1]), pt('sig', 45, 80, 0, `${p.v}V`, 'v'), pt('R', 120, 20, 0, `R1 ${f(p.r1, 'Ω')}`, 'r1'), pt('R', 190, 80, 1, `R2 ${f(p.r2, 'Ω')}`, 'r2'), pt('box', 295, 20, 0, 'CPU', ''), lab(60, 13, '元', COLOR.in), lab(230, 13, '届く信号', COLOR.out)]; },
    spec(p) { const T = 1 / p.fs; return spec('電圧を下げる分圧', [S('V1', `PULSE(0 ${p.v} ${n(T * 0.1)} ${n(T / 100)} ${n(T / 100)} ${n(T * 0.49)} ${n(T)})`), R('R1', p.r1), R('R2', p.r2), C('C1', 20e-12, '入力と配線の容量（シミュレーション用。基板には載せない）')], { IN: ['V1.1', 'R1.1'], OUT: ['R1.2', 'R2.1', 'C1.1'], GND: ['V1.2', 'R2.2', 'C1.2'] }, [T / 200, 3.1 * T]); },
    probe: ['IN', 'OUT'],
  },
  {
    id: 'amp', group: 'signal', name: '信号を大きくする', lead: 'オペアンプという部品で小さな信号を大きくします。電源の電圧より大きくはできず、速さにも限りがあります。', note: '出せる範囲は、上も下も「電源より 1.5V 内側まで」として計算しています（LM358 は、実際には下側だけ電源の近くまで出せます）。',
    OP: { LM358: [1e5, 1e6, 0.3e6], TL072: [2e5, 3e6, 13e6], NE5532: [1e5, 10e6, 9e6] },
    params: [
      param('a', '入ってくる信号', 'V', [1e-3, 2e-3, 5e-3, 10e-3, 20e-3, 50e-3, 0.1, 0.2, 0.5, 1], 0.1, '山の高さ'), param('rf', '帰還の抵抗 Rf', 'Ω', range(E12, 1e3, 1e6), 100e3, '倍率は 1 + Rf ÷ 1kΩ'), choice('op', 'オペアンプ', [['LM358', 'LM358（遅い・安い）'], ['TL072', 'TL072（速い）'], ['NE5532', 'NE5532（音声向き）']], 'LM358', ''),
      param('vs', '電源（±）', 'V', [5, 9, 12, 15], 5, '高いほど、大きな波を出せる'), param('fs', '信号の速さ', 'Hz', range(E125, 20, 200e3), 1e3, ''),
    ],
    tries: [['倍率を控えめにすると？', { rf: 10e3 }], ['電源を高くすると？', { vs: 15 }], ['速い信号だと？', { rf: 10e3, fs: 100e3 }]],
    deck(p, an) { const [A, g, sr] = this.OP[p.op]; return `VP p 0 ${p.vs}\nVN n 0 -${p.vs}\nV1 in 0 SIN(0 ${n(p.a)} ${n(p.fs)}) AC 1\nXU1 in fb p n out level2 Avol=${n(A)} GBW=${n(g)} Slew=${n(sr)} Rail=1.5\nRF out fb ${n(p.rf)}\nRG fb 0 1k\nRL out 0 10k\n${an || `.tran ${n(0.01 / p.fs)} ${n(4 / p.fs)}`}`; },
    ac: { sig: 'V(out)', range: (p) => [Math.min(20, p.fs / 5), 2e6], marks: (p) => [[p.fs, '信号', COLOR.out]] },
    span(p) { return { t: [2 / p.fs, 4 / p.fs] }; },
    panels(p, q) { const g = 1 + p.rf / 1e3, lim = p.vs - 1.5, over = p.a * g > lim; return [{ title: '電圧', unit: 'V', guides: over ? [[lim, '出せる上限'], [-lim, '出せる下限']] : [], clip: 1.6 * p.vs, lines: [{ name: '理想の波', color: '#8b98a9', dash: true, y: q.y('V(in)').map((v) => v * g) }, { name: '入口', color: COLOR.in, y: q.y('V(in)') }, { name: '出口', color: COLOR.out, y: q.y('V(out)'), main: true }] }]; },
    judge(p, q, g) {
      const G = 1 + p.rf / 1e3, lim = p.vs - 1.5, pk = p.a * G, gs = g.at(p.fs) / G, [, gbw, sr] = this.OP[p.op], slew = W(p.fs) * Math.min(pk, lim), rfs = this.params[1].vals, ck = [], P = this.params;
      if (pk > lim) { const rf = down(rfs, (lim * 0.95 / p.a - 1) * 1e3); ck.push(bad(`波の頭がつぶれています。${f(pk, 'V')} にしたくても、電源 ±${p.vs}V では ±${f(lim, 'V')} までしか出せません`, rf < p.rf ? { rf } : undefined, '倍率を下げる')); } else ck.push(ok(`電源の範囲におさまっています（出口 ±${f(pk, 'V')}、上限 ±${f(lim, 'V')}）`));
      const slow = gs < 0.9 || slew > sr * 0.8, better = ['LM358', 'TL072', 'NE5532'].find((x) => G * p.fs < this.OP[x][1] * 0.45 && slew < this.OP[x][2] * 0.75);
      if (slow) ck.push((gs < 0.7 || slew > sr ? bad : warn)(slew > sr * 0.8 && gs >= 0.9 ? `${p.op} の動く速さ（1µs に ${f(sr / 1e6)}V）が足りず、波が三角に近づきます` : `${p.op} では、この速さで ${f(G)} 倍は出せません（目標の ${pct(gs)}）`, better && better !== p.op ? { op: better } : down(rfs, p.rf * 0.5) < p.rf ? { rf: down(rfs, p.rf * 0.5) } : undefined, better && better !== p.op ? `${better} にする` : '倍率を下げる')); else ck.push(ok(`${p.op} の速さは足りています`));
      return { checks: ck, metrics: [['倍率', `${f(G)} 倍`], ['出口の山', f(q.stat('V(out)', ...this.span(p).t).max, 'V'), COLOR.out], ['この倍率で使える速さ', `${f(gbw / G, 'Hz')} まで`]] };
    },
    art(p) { return [w('in', 'M35 60 V34 H125'), w('out', 'M190 45 H215', ['I(RF)', 1]), w('out', 'M215 45 V100 H175', ['I(RF)', 1]), w('fb', 'M135 100 H105', ['I(RF)', 1]), w('fb', 'M105 100 V56 H125'), w('0', 'M65 100 H50 V145', ['I(RG)', 1]), w('out', 'M215 45 H295 V60', ['I(RL)', 1]), w('0', 'M295 100 V145 H50', ['I(RL)', 1]), w('0', 'M35 100 V145 H50'), pt('sig', 35, 80, 0, '信号', 'a'), pt('opamp', 155, 45, 0, p.op, 'op'), pt('R', 155, 100, 0, `Rf ${f(p.rf, 'Ω')}`, 'rf'), pt('R', 85, 100, 0, '1kΩ', 'rf'), pt('load', 295, 80, 1, '次へ', ''), lab(70, 27, '小さい信号', COLOR.in), lab(280, 38, '大きい信号', COLOR.out)]; },
    spec(p) { const T = 1 / p.fs; return spec('信号を大きくする回路', [S('V1', `SIN(0 ${n(p.a)} ${n(p.fs)}) AC 1`), { ref: 'V2', kind: 'vdc', value: `DC ${p.vs}`, package: '', lcsc: '', mpn: '', description: '電源の代わり', pins: [] }, { ref: 'V3', kind: 'vdc', value: `DC ${p.vs}`, package: '', lcsc: '', mpn: '', description: '電源の代わり', pins: [] }, { ref: 'U1', kind: 'opamp', value: p.op, package: 'SOIC-8', lcsc: '', mpn: p.op, description: '', pins: [] }, R('R1', p.rf), R('R2', 1e3), R('R3', 10e3, 'つなぐ相手の代わり'), C('C1', 100e-9, '電源の安定用。IC の近くに'), C('C2', 100e-9, '電源の安定用。IC の近くに')],
      { IN: ['V1.1', 'U1.3'], FB: ['U1.2', 'R1.2', 'R2.1'], OUT: ['U1.1', 'R1.1', 'R3.1'], VPOS: ['V2.1', 'U1.8', 'C1.1'], VNEG: ['V3.2', 'U1.4', 'C2.2'], GND: ['V1.2', 'R2.2', 'R3.2', 'V2.2', 'V3.1', 'C1.2', 'C2.1'] }, [0.01 * T, 4 * T]); },
    probe: ['IN', 'OUT'],
  },
];

export const recipe = (id) => RECIPES.find((r) => r.id === id);
/** 既定の値に、保存した値（候補にあるものだけ）を重ねる */
export const labParams = (rc, saved = {}) => Object.fromEntries(rc.params.map((q) => [q.id, q.vals.includes(saved[q.id]) ? saved[q.id] : q.def]));

/** 計算して、波形・判定・絵の値をまとめる */
export async function runLab(rc, p, opt = {}) {
  if (rc.run) return rc.run(p, opt); // 開いている回路（own.js）
  const sim = (deck) => runSimulation({ name: 'lab', sim: { deck: `t\n${deck}\n.end`, useDeck: true } }, opt);
  const r = await sim(rc.deck(p)), q = reader(r);
  let g = null;
  if (rc.ac) { const [a, b] = rc.ac.range(p); g = gainOf(await sim(rc.deck(p, `.ac dec 20 ${n(a)} ${n(b)}`)), rc.ac.sig); }
  const { checks, metrics } = rc.judge(p, q, g);
  return { q, gain: g, checks, metrics, panels: rc.panels(p, q), span: rc.span(p), ms: r.ms };
}
/** いちばん重い指摘 */
export const verdict = (checks) => (checks.some((c) => c.s === 'bad') ? 'bad' : checks.some((c) => c.s === 'warn') ? 'warn' : 'ok');
/** 指摘が無くなるまで、直し方を順に当てる。戻り値 { p, steps: [直した内容], res } */
export async function autoFix(rc, p0, opt = {}) {
  let p = { ...p0 };
  const steps = [];
  for (let k = 0; ; k++) {
    const res = await runLab(rc, p, opt), c = k < 10 && (res.checks.find((x) => x.s === 'bad' && x.fix) || res.checks.find((x) => x.s === 'warn' && x.fix));
    if (!c || Object.entries(c.fix).every(([x, v]) => p[x] === v)) return { p, steps, res };
    p = { ...p, ...c.fix }; steps.push(c.label);
  }
}
