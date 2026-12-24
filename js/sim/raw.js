// 波形を SPICE の raw ファイル（ASCII）に書く。ngspice の load、LTspice の波形ビューアで開ける形
//
// 過渡・直流スイープ・AC（複素数）・雑音・動作点。.step の結果は 1 つ目だけ（stepIndex で選べる）

const f = (v) => (Number.isFinite(v) ? v.toExponential(15) : '0.000000000000000e+00');

/** 信号名 → raw の変数名と種類 */
function varOf(name) {
  if (/^V\(/i.test(name)) return [name.replace(/^V\(/i, 'v('), 'voltage'];
  if (/^I\(/i.test(name)) return [name.replace(/^I\(/i, 'i('), 'current'];
  return [name, 'voltage'];
}

/**
 * @param r runSimulation の結果
 * @param opt { title, date, stepIndex }
 */
export function writeRaw(r, opt = {}) {
  const run = r.stepRuns ? r.stepRuns[opt.stepIndex || 0] : r;
  let plot, scale, scaleType, X, cols, complex = false, names;
  if (run.tran) { plot = 'Transient Analysis'; scale = 'time'; scaleType = 'time'; X = run.tran.t; names = run.names; cols = run.tran.y; }
  else if (run.dc) { plot = 'DC transfer characteristic'; scale = 'v-sweep'; scaleType = 'voltage'; X = run.dc.x; names = run.names; cols = run.dc.y; }
  else if (run.ac) { plot = 'AC Analysis'; scale = 'frequency'; scaleType = 'frequency'; X = run.ac.f; names = run.names; cols = run.ac.re.map((re, i) => re.map((x, k) => [x, run.ac.im[i][k]])); complex = true; }
  else if (run.noise) { plot = 'Noise Spectral Density Curves'; scale = 'frequency'; scaleType = 'frequency'; X = run.noise.f; names = ['onoise_spectrum', 'inoise_spectrum']; cols = [run.noise.onoise, run.noise.inoise]; }
  else if (run.op) { plot = 'Operating Point'; scale = null; X = [0]; names = run.names; cols = run.op.values.map((v) => [v]); }
  else throw new Error('この結果は raw に書けません（伝達関数は表だけ）');
  const vars = [];
  if (scale) vars.push([scale, scaleType]);
  for (const n of names) vars.push(n.includes('_spectrum') ? [n, 'voltage'] : varOf(n));
  const out = [
    `Title: ${opt.title || 'Pocket EDA'}`,
    `Date: ${opt.date || new Date().toUTCString()}`,
    `Plotname: ${plot}`,
    `Flags: ${complex ? 'complex' : 'real'}`,
    `No. Variables: ${vars.length}`,
    `No. Points: ${X.length}`,
    'Variables:',
    ...vars.map(([n, t], i) => `\t${i}\t${n}\t${t}`),
    'Values:',
  ];
  for (let k = 0; k < X.length; k++) {
    const row = [];
    if (scale) row.push(complex ? `${f(X[k])},${f(0)}` : f(X[k]));
    for (const c of cols) row.push(complex ? `${f(c[k][0])},${f(c[k][1])}` : f(c[k]));
    out.push(` ${k}\t${row[0]}`);
    for (let j = 1; j < row.length; j++) out.push(`\t${row[j]}`);
  }
  return out.join('\n') + '\n';
}

/**
 * 過渡の波形を WAV に（.wave と同じ: ±1V・±1A がフルスケール、超えた所は頭打ち。Δt は等間隔に直線で補間）
 * @param w { bits: 8|16|24|32, rate, signals: ['V(L)', …] }
 * @returns Uint8Array
 */
export function writeWav(r, w, stepIndex = 0) {
  const run = r.stepRuns ? r.stepRuns[stepIndex] : r, t = run.tran.t;
  const cols = w.signals.map((s) => { const i = run.names.findIndex((n) => n.toLowerCase() === s.replace(/\s+/g, '').toLowerCase()); if (i < 0) throw new Error(`.wave: 信号 ${s} が結果にありません`); return run.tran.y[i]; });
  if (!cols.length) throw new Error('.wave の信号がありません（V(ノード) か I(部品)）');
  const by = w.bits / 8, n = Math.floor((t[t.length - 1] - t[0]) * w.rate + 1e-9) + 1, size = n * by * cols.length;
  if (size > 200e6) throw new Error('WAV が大きすぎます（200MB まで）');
  const b = new Uint8Array(44 + size), d = new DataView(b.buffer);
  const str = (at, s) => [...s].forEach((c, i) => { b[at + i] = c.charCodeAt(0); });
  str(0, 'RIFF'); d.setUint32(4, 36 + size, true); str(8, 'WAVEfmt '); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, cols.length, true);
  d.setUint32(24, w.rate, true); d.setUint32(28, w.rate * by * cols.length, true); d.setUint16(32, by * cols.length, true); d.setUint16(34, w.bits, true); str(36, 'data'); d.setUint32(40, size, true);
  const full = 2 ** (w.bits - 1);
  for (let k = 0, j = 0, at = 44; k < n; k++) {
    const x = t[0] + k / w.rate;
    while (j < t.length - 2 && t[j + 1] < x) j++;
    const u = t.length < 2 ? 0 : Math.min(1, Math.max(0, (x - t[j]) / (t[j + 1] - t[j] || 1)));
    for (const y of cols) {
      const v = Math.max(-full, Math.min(full - 1, Math.round((t.length < 2 ? y[0] : y[j] + u * (y[j + 1] - y[j])) * full)));
      if (by === 1) b[at] = v + 128; else for (let q = 0; q < by; q++) b[at + q] = (v >> (8 * q)) & 255;
      at += by;
    }
  }
  return b;
}
