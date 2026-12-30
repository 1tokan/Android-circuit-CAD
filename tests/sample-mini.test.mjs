// 同梱サンプル mini USB DAC（1tokan/mini-usb-dac の docs/pocketeda-sim/ に microSD を足したもの。作り方は samples/build/mini-usb-dac-sd.mjs）が、検査を通り、注文データの部品が合っていること
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseProject } from '../js/core/project.js';
import { runErc } from '../js/check/erc.js';
import { generateNetlist } from '../js/netlist/netlist.js';
import { importNetlist } from '../js/pcb/model.js';
import { buildAssembly } from '../js/output/assembly.js';
import { runDrc } from '../js/check/drc.js';

test('mini USB DAC: ERC・DRC のエラー 0、未配線 0、審査の設定あり、手はんだの部品は実装しない', () => {
  const p = parseProject(fs.readFileSync(new URL('../samples/mini-usb-dac.json', import.meta.url), 'utf8'));
  const e = runErc(p), d = runDrc(p, p.pcb);
  assert.deepEqual([e.summary.errors, d.summary.errors, d.summary.unrouted], [0, 0, 0]);
  assert.equal(p.pcb.settings.layers, 4);
  assert.equal(Object.values(p.sim.review.roles).filter((r) => r === 'signal').length, 5);
  for (const ref of ['U1', 'J2', 'J4']) assert.equal(p.pcb.footprints.find((f) => f.ref === ref).dnp, true, `${ref} は手はんだ`);
});

test('mini USB DAC: microSD は受信中に静かな線だけを共用し、反映しても手はんだの印が消えず、注文データに入る', () => {
  const p = parseProject(fs.readFileSync(new URL('../samples/mini-usb-dac.json', import.meta.url), 'utf8'));
  const net = (ref, pin) => p.netlist.nets.find((n) => n.nodes.some((q) => q.ref === ref && String(q.pad) === String(pin)))?.name;
  assert.deepEqual([2, 3, 4, 5, 6, 7].map((n) => net('J5', n)), ['SI_RST', 'SI_SDIO', '+3V3_SD', 'SI_SCLK', 'GND', 'JJY_TCO_MCU']);
  assert.equal(p.pcb.outline.w, 56.3e6);
  importNetlist(p.pcb, generateNetlist(p), (c) => p.pcb.footprints.find((f) => f.compId === c.compId)?.fpDef);
  for (const ref of ['U1', 'J2', 'J4']) assert.equal(p.pcb.footprints.find((f) => f.ref === ref).dnp, true, `${ref}: 反映の後も手はんだ`);
  const a = buildAssembly(p, p.pcb), j5 = JSON.stringify(a.bom).includes('C585350');
  assert.ok(j5 && JSON.stringify(a.cpl).includes('J5')); assert.ok(!JSON.stringify(a.cpl).includes('"U1"'));
});
