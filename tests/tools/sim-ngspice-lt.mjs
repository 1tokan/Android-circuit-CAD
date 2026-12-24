// LTspice から取り入れた素子・解析を ngspice と比べる（ngspice が要る。CI では動かさない）
// 使い方: node tests/tools/sim-ngspice-lt.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runSimulation } from '../../js/sim/run.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peda-lt-'));
let bad = 0;
const interp = (xs, ys, x) => { let lo = 0, hi = xs.length - 1; if (x <= xs[0]) return ys[0]; if (x >= xs[hi]) return ys[hi]; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xs[m] <= x) lo = m; else hi = m; } return ys[lo] + ((ys[hi] - ys[lo]) * (x - xs[lo])) / (xs[hi] - xs[lo] || 1); };
/** net: 1 行目から .end の前まで（解析の文なし）、an: 解析の文、sigs、limit: 差の最大 / 最大値。ng: ngspice だけ書き方が違うときの本文 */
async function cmp(title, net, an, sigs, limit, { ng = net, ngSig = (s) => s } = {}) {
  const out = path.join(dir, 'o.txt'), noise = an.startsWith('.noise');
  fs.writeFileSync(path.join(dir, 'c.cir'), `${ng}\n.options rshunt=1e12\n.control\nset wr_singlescale\noption numdgt=9\n${an.slice(1)}\n${noise ? 'setplot noise1\n' : ''}wrdata ${out} ${noise ? 'onoise_spectrum' : sigs.map(ngSig).join(' ')}\n.endc\n.end\n`);
  try { execFileSync('ngspice', ['-b', path.join(dir, 'c.cir')], { stdio: 'pipe' }); } catch { /* 戻り値は当てにしない */ }
  const rows = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  fs.unlinkSync(out);
  const r = await runSimulation({ name: 'x', sim: { deck: `${net}\n${an}\n.end`, useDeck: true } });
  sigs.forEach((s, j) => {
    const i = r.names.findIndex((n) => n.toLowerCase() === s.toLowerCase()), cx = !!r.ac;
    const xs = r.tran?.t || r.dc?.x || r.ac?.f || r.noise?.f || [0], ys = r.noise ? r.noise.onoise : cx ? r.ac.re[i].map((x, k) => Math.hypot(x, r.ac.im[i][k])) : (r.tran || r.dc)?.y[i] || [r.op.values[i]];
    let e = 0, m = 0;
    for (const w of rows) { const ref = cx ? Math.hypot(w[1 + 2 * j], w[2 + 2 * j]) : w[1 + j]; e = Math.max(e, Math.abs(interp(xs, ys, w[0]) - ref)); m = Math.max(m, Math.abs(ref)); }
    if (!(e / m <= limit)) bad++;
    console.log(`${e / m <= limit ? 'ok' : 'NG'} ${title} ${an.split(' ')[0]} ${s}: 差の最大は最大値の ${((e / m) * 100).toFixed(4)}%`);
  });
}

const J = 't\nVD d 0 10\nVG g 0 DC -1 AC 1 SIN(-1 0.5 100k)\nRD d x 1k\nRG g gg 10k\nJ1 x gg 0 JN\n.model JN NJF(VTO=-3 BETA=1.3m LAMBDA=2.25m IS=33.57f RD=1 RS=1 CGS=2.4p CGD=1.6p PB=1 KF=9.9e-18 AF=1)';
await cmp('JFET', J, '.dc VG -4 0 0.1', ['V(x)'], 5e-4);
await cmp('JFET', J, '.ac dec 10 1k 1g', ['V(x)'], 2e-3);
await cmp('JFET', J, '.tran 50n 20u 0 50n', ['V(x)'], 5e-3);
await cmp('JFET（1/f 雑音）', J, '.noise V(x) VG dec 5 1 100k', ['V(onoise)'], 1e-2);
await cmp('P チャネル JFET', 't\nVD d 0 -10\nVG g 0 0\nRD d x 1k\nJ1 x g 0 JP\n.model JP PJF(VTO=-2 BETA=1m LAMBDA=1m)', '.dc VG 0 3 0.1', ['V(x)'], 1e-4);

const T = 't\nV1 in 0 AC 1 PULSE(0 1 1n 0.1n 0.1n 20n 60n)\nR1 in a 25\nT1 a 0 b 0 Z0=50 TD=5n\nRL b 0 200';
await cmp('伝送線路（不整合）', T, '.tran 0.05n 100n 0 0.05n', ['V(a)', 'V(b)'], 1e-2);
await cmp('伝送線路（不整合）', T, '.ac lin 200 1meg 500meg', ['V(b)'], 1e-6);

const Q = '.model QX NPN(IS=14.34f XTI=3 EG=1.11 VAF=74.03 BF=255.9 NE=1.307 ISE=14.34f IKF=0.2847 XTB=1.5 BR=6.092 NC=2 ISC=1p IKR=0.1 RC=1 RB=10 RE=0.1 CJC=7.306p MJC=0.3416 VJC=0.75 CJE=22.01p MJE=0.377 VJE=0.75 TF=411.1p)';
const QC = `t\nVB b 0 DC 0.7 AC 1\nVC c 0 5\nRC c x 10\nQ1 x b 0 QX\n${Q}`;
await cmp('Gummel-Poon（高注入・漏れ・RB RC RE）', QC, '.dc VB 0.3 1.1 0.01', ['V(x)'], 1e-3);
await cmp('Gummel-Poon 飽和', QC, '.dc VC 0 2 0.02', ['V(x)'], 1e-3);
await cmp('Gummel-Poon', QC, '.ac dec 5 1k 1g', ['V(x)'], 1e-2);
for (const tc of [-40, 100]) {
  await cmp(`温度 ${tc}℃ バイポーラ`, `${QC}\n.temp ${tc}`, '.dc VB 0.3 0.9 0.01', ['V(x)'], 3e-3);
  await cmp(`温度 ${tc}℃ ダイオード`, `t\nV1 a 0 5\nR1 a d 1k\nD1 d 0 DX\n.model DX D(IS=2.52n N=1.752 RS=0.568)\n.temp ${tc}`, '.dc V1 0.5 10 0.5', ['V(d)'], 1e-3);
  await cmp(`温度 ${tc}℃ MOSFET`, `t\nV1 g 0 3\nVD v 0 5\nR1 v d 100\nM1 d g 0 0 MX W=10u L=1u\n.model MX NMOS(LEVEL=1 VTO=1 KP=200u LAMBDA=0.01)\n.temp ${tc}`, '.dc V1 0 5 0.1', ['V(d)'], 1e-3);
  await cmp(`温度 ${tc}℃ 抵抗 TC`, `t\nV1 a 0 1\nR1 a b 1k TC=3.9m,1u\nR2 b 0 1k\n.temp ${tc}`, '.dc V1 0 1 0.5', ['V(b)'], 1e-6, { ng: `t\nV1 a 0 1\nR1 a b 1k TC1=3.9m TC2=1u\nR2 b 0 1k\n.temp ${tc}` });
}
const VD = 't\nVDD v 0 24\nVG g 0 PULSE(0 10 1u 20n 20n 3u 8u)\nRG g gg 10\nRL v d 10\nM1 d gg 0 VX\n.model VX VDMOS(VTO=2.5 KP=20 LAMBDA=1m RD=20m RS=5m RG=2 MTRIODE=1.2 CGS=1n CGDMAX=0.8n CGDMIN=50p A=0.4 CJO=300p VJ=0.8 M=0.5 IS=1p RB=5m)';
// 切り替わりの時刻の差は 1ns 未満。24V が 5ns ほどで動くので、差は電圧で約 5% に見える
await cmp('VDMOS（Cgd が Vgd で変わる）', VD, '.tran 1n 8u 0 1n', ['V(d)', 'V(gg)'], 7e-2);
await cmp('VDMOS', VD, '.dc VG 0 10 0.1', ['V(d)'], 2e-3);
const PO = 't\nV1 a 0 1\nV2 b 0 2\nR1 a 0 1k\nE1 o1 0 POLY(2) a 0 b 0 0.5 1 2 0.1 0.2 0.3\nR3 o1 0 1k\nG1 0 o2 POLY(1) a 0 1m 2m 3m\nR4 o2 0 1k\nF1 0 o3 POLY(1) V2 0 2\nR5 b 0 1k\nR6 o3 0 1k';
await cmp('POLY', PO, '.dc V1 -2 2 0.5', ['V(o1)', 'V(o2)', 'V(o3)'], 5e-4);
await cmp('信号源 SFFM・SIN（TD・THETA）', 't\nV1 a 0 SFFM(0 1 20k 5 1k)\nR1 a 0 1k\nV2 b 0 SIN(0 1 10k 50u 5k 0)\nR2 b 0 1k', '.tran 1u 1m 0 0.5u', ['V(a)', 'V(b)'], 1e-2);
const LP = '\nR9 o 0 1k', L0 = 't\nV1 a 0 AC 1 PULSE(0 1 10u 0.1u 0.1u 1 2)\nR1 a 0 1k\n';
const RLC = `${L0}R2 a m 10\nL1 m p 1m\nC1 p 0 1u\nE1 o 0 p 0 1${LP}`;
await cmp('Laplace（2 次の LC と同じ）', `${L0}E1 o 0 a 0 Laplace=1/(1+10*1u*s+1m*1u*s^2)${LP}`, '.tran 1u 1m 0 0.5u', ['V(o)'], 3e-3, { ng: RLC });
await cmp('Laplace（2 次の LC と同じ）', `${L0}E1 o 0 a 0 Laplace=1/(1+10*1u*s+1m*1u*s^2)${LP}`, '.ac dec 20 10 100k', ['V(o)'], 1e-6, { ng: RLC });
await cmp('.ic・.nodeset（双安定）', `t\nVCC v 0 5\nR1 v a 1k\nR2 v b 1k\nR3 a x 10k\nR4 b y 10k\nQ1 a y 0 QZ\nQ2 b x 0 QZ\n.model QZ NPN(IS=1e-15 BF=100)\n.nodeset V(a)=0.1 V(b)=5`, '.tran 1u 10u', ['V(a)', 'V(b)'], 2e-3);
await cmp('.ic', 't\nR1 a 0 1k\nC1 a 0 1u\nR2 a b 1k\nC2 b 0 1u\n.ic V(a)=5 V(b)=1', '.tran 10u 5m 0 10u', ['V(a)', 'V(b)'], 2e-3);
console.log(bad ? `NG ${bad} 件` : 'すべて ngspice と一致（許容範囲内）');
process.exit(bad ? 1 : 0);
