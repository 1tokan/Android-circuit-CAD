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
