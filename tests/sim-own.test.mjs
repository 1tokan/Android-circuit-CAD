// 開いている回路の波形の評価（js/sim/own.js）: 出口と種類の当て方・判定・直し方の探し方・値の書き込み
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ownRecipe, nominalOf, writeDeckValues } from '../js/sim/own.js';
import { RECIPES, recipe, labParams, verdict } from '../js/sim/lab.js';
import { projectFromSpec } from '../js/ai/spec.js';
import { generateNetlist } from '../js/netlist/netlist.js';
import { runSimulation } from '../js/sim/run.js';

const deck = (t, sim = {}) => ({ name: 'x', library: { parts: [] }, sim: { deck: `t\n${t}\n.end`, useDeck: true, ...sim } });
const go = async (prj, cfg = {}, nl = null, set = {}) => { const rc = ownRecipe(prj, nl, cfg), p = { ...labParams(rc), ...set }; return { rc, p, res: await rc.run(p) }; };
const has = (res, s, re) => assert.ok(res.checks.some((c) => c.s === s && re.test(c.text)), `${s} ${re}: ${JSON.stringify(res.checks.map((c) => [c.s, c.text]))}`);
const RECT = 'V1 a b SIN(0 12.7 50)\nD1 a dc 1N4007\nD2 b dc 1N4007\nD3 0 a 1N4007\nD4 0 b 1N4007\nC1 dc 0 470u\nRL dc 0 33\n.tran 100m';

test('ネット名から電圧を読む', () => {
  for (const [n, v] of [['+5V', 5], ['3V3', 3.3], ['+3V3A', 3.3], ['+5V_SYS', 5], ['-12V', -12], ['VBUS', 5], ['VOUT', null], ['N001', null], ['+1V8', 1.8], ['R5V6X', null]]) assert.equal(nominalOf(n), v, n);
});

test('整流: 直流の電源とみなし、波打ちを指摘し、コンデンサを大きくして直す（負荷は変えない）', async () => {
  const { rc, p, res } = await go(deck(RECT));
  assert.deepEqual([rc.cfg.src, rc.cfg.out, res.kind], ['V1', 'dc', 'dc']);
  has(res, 'bad', /波打ちが/);
  const z = await rc.auto(p);
  assert.match(z.steps[0], /^C1 を 470µF から/); assert.equal(z.p['v.RL'], 33);
  assert.ok(rc.score(z.res) < 0.05, JSON.stringify(z.res.checks));
});

test('信号: 倍率・ひずみ・ノイズ・届かない', async () => {
  const amp = 'VP p 0 9\nVN n 0 -9\nV1 in 0 SIN(0 0.1 1k)\nXU1 in fb p n out level2\nR1 out fb 9k\nR2 fb 0 1k\n.tran 5m';
  const a = await go(deck(amp)); assert.equal(a.res.kind, 'signal'); has(a.res, 'ok', /入口の 10 倍/); assert.equal(verdict(a.res.checks), 'ok');
  const c = await go(deck(amp), {}, null, { 's.amp': 1.2 }); has(c.res, 'bad', /頭がつぶれて/);
  has((await go(deck('V1 s 0 SIN(0 1 1k)\nV2 in s SIN(0 .3 50k)\nR1 in out 1k\nC1 out 0 1n\n.tran 4m'))).res, 'bad', /ノイズ/);
  has((await go(deck('V1 in 0 SIN(0 1 100k)\nR1 in out 10k\nC1 out 0 100n\n.tran 100u'))).res, 'bad', /ほとんど届いていません/);
  // AC だけの回路にも信号を入れて波形を見る
  const ac = await go(deck('V1 in 0 AC 1\nR1 in out 1k\nC1 out 0 1n\n.ac dec 10 1 1meg')); assert.equal(ac.res.kind, 'signal'); assert.ok(ac.rc.params.some((x) => x.id === 's.f'));
});

test('デジタル: 行き過ぎ・角の丸まり・1 回だけのパルス。直流の目標電圧', async () => {
  const L = await go(deck('V1 in 0 PULSE(0 3.3 0 1n 1n 500n 1u)\nR1 in a 10\nL1 a out 200n\nC1 out 0 100p\n.tran 5u')); assert.equal(L.res.kind, 'digital'); has(L.res, 'bad', /行き過ぎ/);
  has((await go(deck('V1 in 0 PULSE(0 5 0 1n 1n 5u 10u)\nR1 in out 10k\nC1 out 0 150p\n.tran 50u'))).res, 'warn', /角が丸く/);
  assert.equal((await go(deck('V1 in 0 PULSE(0 1 1u 1n 1n 2u 9u 1)\nR1 in out 1k\nC1 out 0 1p\n.tran 6u'))).res.kind, 'digital');
  const t = await go(deck('V1 in 0 12\nR1 in +5V 100\nC1 +5V 0 1u\nR2 +5V 0 100\n.op')); assert.equal(t.rc.cfg.out, '+5V'); has(t.res, 'bad', /目標の 5V から 20%/);
  const z = await t.rc.auto(t.p); assert.match(z.steps[0], /^R1 を 100Ω から 1[25]0Ω/);
  has((await go(deck('V1 in 0 12\nR1 in out 1k\nR2 out 0 1k\n.op'), { target: 6 })).res, 'ok', /目標の 6V に合って/);
});

test('回路図（「波形で設計」で作ったもの・同梱サンプル）: 入口・出口を当て、計算に入らない部品を知らせる', async () => {
  for (const r of RECIPES.filter((x) => x.spec)) {
    const { project } = projectFromSpec(r.spec(labParams(r)).circuit), nl = generateNetlist(project), { rc, res } = await go(project, {}, nl);
    assert.equal(rc.cfg.out, r.probe[1] || r.probe[0], r.id); assert.equal(res.kind, r.group === 'power' ? 'dc' : r.id === 'level' ? 'digital' : 'signal', r.id);
  }
  const s = JSON.parse(fs.readFileSync(new URL('../samples/usb-dac-amp.json', import.meta.url))), { rc, res } = await go(s, {}, generateNetlist(s));
  assert.deepEqual([rc.cfg.src, rc.cfg.out], ['VBUS_IN', '+5V_SYS']); has(res, 'ok', /目標の 5V/); has(res, 'info', /計算に入っていない部品: .*U1/);
});

test('部品の負担: 小さな抵抗の熱・電解コンデンサの逆向き', async () => {
  const P = (ref, kind, value, pk = '0805') => ({ ref, kind, value, package: pk, lcsc: '', mpn: '', description: '', pins: [] });
  const { project } = projectFromSpec({ title: 't', parts: [P('V1', 'vdc', 'DC 12', ''), P('R1', 'resistor', '100'), P('R2', 'resistor', '100'), P('C1', 'electrolytic', '100u', 'SMD,D6.3xL5.4mm')], nets: [{ name: 'VIN', pins: ['V1.1', 'R1.1'] }, { name: 'OUT', pins: ['R1.2', 'R2.1', 'C1.2'] }, { name: 'GND', pins: ['V1.2', 'R2.2', 'C1.1'] }], nc: [] });
  const { res } = await go(project, {}, generateNetlist(project));
  has(res, 'bad', /R1 が 360mW.*125mW/); has(res, 'bad', /C1（電解コンデンサ）に逆向き/);
});

test('電気が入っていない回路・.step・値の書き込み', async () => {
  const rc = ownRecipe(deck('R1 a b 1k\nC1 b 0 1u\n.tran 1m')); assert.equal(rc.src, null); await assert.rejects(rc.run({}), /電気/);
  const st = await go(deck('V1 in 0 SIN(0 1 1k)\nR1 in out {r}\nC1 out 0 1n\n.step param r 1k 5k 1k\n.tran 5m')); assert.ok(st.res.warnings.some((w) => /最初の値だけ/.test(w)));
  const w = writeDeckValues('t\nR1 a b 1k\nC1 b 0 1uF Rser=2\nR10 a b {r}\n.end', [['R1', 2200], ['C1', 4.7e-6], ['R10', 5]]);
  assert.equal(w.text, 't\nR1 a b 2.2k\nC1 b 0 4.7u Rser=2\nR10 a b {r}\n.end'); assert.deepEqual(w.missed, ['R10']);
  // patch を使わない普通の計算には影響しない
  assert.equal((await runSimulation(deck(RECT))).stepRuns, undefined); assert.ok(recipe('rect'));
});
