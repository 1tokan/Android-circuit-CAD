// 「波形で設計」（js/sim/lab.js）: 判定が式の値と合うか、おまかせの直しで良くなるか、回路図にしても同じ波形になるか
import test from 'node:test';
import assert from 'node:assert/strict';
import { RECIPES, recipe, labParams, runLab, autoFix, verdict } from '../js/sim/lab.js';
import { projectFromSpec, validateSpec } from '../js/ai/spec.js';
import { generateNetlist } from '../js/netlist/netlist.js';
import { simSettings } from '../js/sim/circuit.js';
import { runSimulation } from '../js/sim/run.js';
import { spiceNum } from '../js/sim/units.js';

const near = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= tol, `${m}: ${a} と ${b}`);

test('どの目的も: 最初の値は直す所があり、おまかせで「赤」が無くなる。試す例も計算できる', async () => {
  for (const rc of RECIPES) {
    const p = labParams(rc);
    assert.equal(verdict((await runLab(rc, p)).checks), 'bad', rc.id);
    const z = await autoFix(rc, p);
    assert.notEqual(verdict(z.res.checks), 'bad', `${rc.id}: ${z.steps}`);
    for (const x of rc.params) assert.ok(x.vals.includes(z.p[x.id]), `${rc.id}.${x.id}=${z.p[x.id]} が候補に無い`);
    for (const [name, set] of rc.tries) { for (const [k, v] of Object.entries(set)) assert.ok(rc.params.find((x) => x.id === k).vals.includes(v), `${rc.id}「${name}」の ${k}`); await runLab(rc, { ...p, ...set }); }
  }
});

test('絵: 配線のノードと電流の名前が、計算の結果にある（値の組み合わせで回路が変わっても）', async () => {
  for (const rc of RECIPES) for (const q of [null, ...rc.params.filter((x) => x.choice)]) for (const v of q ? q.vals : [0]) {
    const p = { ...labParams(rc), ...(q ? { [q.id]: v } : {}) }, { q: r } = await runLab(rc, p), fixed = rc.fixed?.(p) || {};
    for (const it of rc.art(p)) {
      if (it.k === 'w' && it.node !== '0' && !(it.node in fixed)) r.y(`V(${it.node})`);
      for (const c of [it.cur?.[0], it.k === 'p' && it.cur].filter((x) => typeof x === 'string' && x.length > 1)) { const s = rc.sum?.[c]; if (typeof s === 'function') assert.equal(s(r, p).length, r.t.length); else (s || [c]).forEach(r.y); }
      if (it.k === 'p' && it.id) assert.ok(rc.params.some((x) => x.id === it.id), `${rc.id}: ${it.id}`);
    }
  }
});

test('値の確かめ: 式で分かるもの', async () => {
  const run = (id, set) => runLab(recipe(id), { ...labParams(recipe(id)), ...set });
  // 1 次のローパス
  const f = await run('filter', { fs: 1e3, r: 1e3, c: 100e-9, ratio: 50 }); near(f.gain.at(1e3), 1 / Math.hypot(1, 2 * Math.PI * 0.1), 2e-3, 'フィルタ');
  // 平滑: リップル ≒ I/(2 f C)（充電の時間の分だけ小さい）
  const r = await run('rect', { c: 4.7e-3, i: 0.5 }), s = r.q.stat('V(dc)', ...r.span.t), ideal = 0.5 / (2 * 50 * 4.7e-3);
  assert.ok(s.pp > ideal * 0.6 && s.pp < ideal, `リップル ${s.pp} / ${ideal}`);
  // 降圧: リップル電流 = Vout(1−D)/(L f)
  const b = await run('buck', { l: 15e-6 }), i = b.q.stat('I(L1)', ...b.span.t); near(i.pp, 5 * (1 - 5 / 12) / (15e-6 * 300e3), 0.03, '降圧'); near(b.q.stat('V(out)', ...b.span.t).mean, 5, 0.05, '降圧の出口');
  // 反射: 抵抗なしの行き過ぎ = 1 + Γ −…（(Z−R)/(Z+R)）。受ける側の 3pF で少し変わる
  const t = await run('reflect', { ro: 10, rs: 0, len: 2 }); near(t.q.stat('V(out)').max / 3.3, 1 + 40 / 60, 0.05, '反射');
  // レギュレータ: 熱 = (入口の平均 − 5V)·I
  const g = await run('reg', { c: 2.2e-3, i: 0.5 }); near(g.q.stat('V(out)', ...g.span.t).mean, 5, 0.01, '出口 5V');
});

test('回路図にする: ピンの割り当てが正しく、回路図から計算しても出口が同じ', async () => {
  for (const [id, sets] of Object.entries({ rect: [{}, { type: 'half' }, { type: 'schottky' }], reg: [{ c: 2.2e-3 }, { c: 2.2e-3, ic: 'AMS1117-3.3', vac: 6, i: 0.3 }], filter: [{}, { st: 2, r: 1e3, c: 10e-9 }], couple: [{}, { wave: 'sq', c: 1e-6 }], level: [{}], amp: [{}, { rf: 10e3, op: 'TL072' }] })) for (const set of sets) {
    const rc = recipe(id), p = { ...labParams(rc), ...set }, { circuit, tran } = rc.spec(p), m = `${id} ${JSON.stringify(set)}`;
    const v = validateSpec(circuit); assert.deepEqual([v.errors, v.warnings], [[], []], m);
    const { project } = projectFromSpec(circuit);
    project.sim = simSettings(project); Object.assign(project.sim.analysis.tran, { tstep: spiceNum(tran[0]), tstop: spiceNum(tran[1]) });
    const r = await runSimulation(project, { netlist: generateNetlist(project) }), lab = await runLab(rc, p), [a, b] = lab.span.t;
    const y = r.tran.y[r.names.indexOf(`V(${rc.probe[1] || rc.probe[0]})`)]; assert.ok(y, `${m}: ${r.names}`);
    const o = lab.q.stat(id === 'rect' ? 'V(dc)' : 'V(out)', a, b);
    let min = Infinity, max = -Infinity; r.tran.t.forEach((t, k) => { if (t >= a && t <= b) { min = Math.min(min, y[k]); max = Math.max(max, y[k]); } });
    const tol = 0.05 * Math.max(Math.abs(o.max), Math.abs(o.min));
    // 結合のコンデンサは、回路図では落ち着くまで計算しない（始まりの条件が違う）ので振幅で比べる
    if (id === 'couple') near(max - min, o.pp, tol * 2, m); else { near(max, o.max, tol, `${m} 最大`); if (p.op !== 'LM358') near(min, o.min, tol, `${m} 最小`); /* LM358 の下側は note のとおり違う */ }
  }
});
