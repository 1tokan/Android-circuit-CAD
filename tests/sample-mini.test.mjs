// 同梱サンプル mini USB DAC（1tokan/mini-usb-dac の docs/pocketeda-sim/ の写し）が、検査を通り、注文データの部品が合っていること
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseProject } from '../js/core/project.js';
import { runErc } from '../js/check/erc.js';
import { runDrc } from '../js/check/drc.js';

test('mini USB DAC: ERC・DRC のエラー 0、未配線 0、審査の設定あり、手はんだの部品は実装しない', () => {
  const p = parseProject(fs.readFileSync(new URL('../samples/mini-usb-dac.json', import.meta.url), 'utf8'));
  const e = runErc(p), d = runDrc(p, p.pcb);
  assert.deepEqual([e.summary.errors, d.summary.errors, d.summary.unrouted], [0, 0, 0]);
  assert.equal(p.pcb.settings.layers, 4);
  assert.equal(Object.values(p.sim.review.roles).filter((r) => r === 'signal').length, 5);
  for (const ref of ['U1', 'J2', 'J4']) assert.equal(p.pcb.footprints.find((f) => f.ref === ref).dnp, true, `${ref} は手はんだ`);
});
