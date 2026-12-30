// 基板どうしの接続の審査: 2 枚の基板をコネクタでつなぎ、電源・GND・信号の組み合わせを調べる
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProject } from '../js/core/project.js';
import { applySpec } from '../js/ai/spec.js';
import { generateNetlist } from '../js/netlist/netlist.js';
import { boardSnapshot, runInterboard, pinPairs, netVolts, isGround, interboardStatus } from '../js/check/interboard.js';

// 主基板: マイコン（U1）の TX 出力・RX 入力、+3V3、GND を 4 ピンのコネクタ J1 へ
function mainBoard() {
  const p = createProject('主基板', 0);
  applySpec(p, {
    title: '主基板', parts: [
      { ref: 'U1', kind: 'ic', value: 'MCU', pins: [{ num: 1, name: 'TX', type: 'output' }, { num: 2, name: 'RX', type: 'input' }, { num: 3, name: 'VDD', type: 'power_in' }, { num: 4, name: 'GND', type: 'power_in' }] },
      { ref: 'J1', kind: 'connector', value: 'Conn_01x04', pins: [{ num: 1 }, { num: 2 }, { num: 3 }, { num: 4 }] },
    ],
    nets: [{ name: 'TX', pins: ['U1.1', 'J1.1'] }, { name: 'RX', pins: ['U1.2', 'J1.2'] }, { name: '+3V3', pins: ['U1.3', 'J1.3'] }, { name: 'GND', pins: ['U1.4', 'J1.4'] }],
  }, { now: 0 });
  p.netlist = generateNetlist(p, { now: '0' });
  return p;
}
// 子基板: センサ（U2）の出力・入力、電源 VIN（名前で電圧を指定）、GND を J2 へ
function subBoard({ vin = '+3V3', order = ['RXD', 'TXD', 'VIN', 'GND'] } = {}) {
  const p = createProject('表示基板', 0);
  const names = { RXD: { name: 'RXD', type: 'input' }, TXD: { name: 'TXD', type: 'output' }, VIN: { name: 'VDD', type: 'power_in' }, GND: { name: 'GND', type: 'power_in' } };
  applySpec(p, {
    title: '表示基板', parts: [
      { ref: 'U2', kind: 'ic', value: 'SENSOR', pins: order.map((k, i) => ({ num: i + 1, ...names[k] })) },
      { ref: 'J2', kind: 'connector', value: 'Conn_01x04', pins: [{ num: 1 }, { num: 2 }, { num: 3 }, { num: 4 }] },
    ],
    nets: order.map((k, i) => ({ name: k === 'VIN' ? vin : k, pins: [`U2.${i + 1}`, `J2.${i + 1}`] })),
  }, { now: 0 });
  p.netlist = generateNetlist(p, { now: '0' });
  return p;
}

test('部品: 電圧の読み取り・GND・ピンの対応', () => {
  assert.equal(netVolts('+3V3'), 3.3); assert.equal(netVolts('+5V'), 5); assert.equal(netVolts('12V'), 12); assert.equal(netVolts('VBUS'), 5); assert.equal(netVolts('SDA'), null);
  assert.ok(isGround('GND') && isGround('AGND') && isGround('sub.GND') && !isGround('GNDX1'));
  const A = { pins: [1, 2, 3].map((n) => ({ num: String(n) })) }, B = { pins: [1, 2, 3].map((n) => ({ num: String(n) })) };
  assert.deepEqual(pinPairs(A, B, 'reverse').map(([a, b]) => `${a.num}${b.num}`), ['13', '22', '31']);
  assert.deepEqual(pinPairs(A, B, 'custom', '1:2, 2:1').map(([a, b]) => `${a.num}${b.num}`), ['12', '21']);
});

test('正しい接続（TX↔RXD・RX↔TXD・+3V3・GND）はエラーも警告も無い', () => {
  const m = mainBoard(), s = subBoard();
  const snap = boardSnapshot(s, { now: '0' });
  m.interboard = { boards: [snap], links: [{ id: 'l1', a: { board: 'self', ref: 'J1' }, b: { board: snap.id, ref: 'J2' }, map: 'straight' }] };
  const r = runInterboard(m, { now: '0' });
  assert.equal(r.summary.errors, 0, JSON.stringify(r.issues));
  assert.equal(r.summary.warnings, 0, JSON.stringify(r.issues));
  assert.equal(r.links[0].rows.length, 4);
});

test('誤り: 電圧の違う電源・出力どうし・GND と信号・GND を共有しない', () => {
  const m = mainBoard();
  // 5V の基板、ピンの並びが違う（TXD が 1 番）
  const s = subBoard({ vin: '+5V', order: ['TXD', 'GND', 'VIN', 'RXD'] });
  const snap = boardSnapshot(s, { now: '0' });
  m.interboard = { boards: [snap], links: [{ id: 'l1', a: { board: 'self', ref: 'J1' }, b: { board: snap.id, ref: 'J2' }, map: 'straight' }] };
  const r = runInterboard(m, { now: '0' });
  const msg = r.issues.map((i) => `${i.rule}:${i.message}`).join('\n');
  assert.match(msg, /ib_drive:.*1↔1: 両方の基板の出力/);
  assert.match(msg, /ib_power:.*2↔2: GND と信号 RX/);
  assert.match(msg, /ib_power:.*3↔3: 電圧の違う電源.*3\.3V と \+5V 5V/);
  assert.match(msg, /ib_ground:/);
  assert.ok(r.summary.errors >= 3);
  // 状態: 実行した結果は新しい。つなぎ方を変えると古い
  m.checks = { ib: r };
  m.netlist = m.netlist; // そのまま
  assert.equal(interboardStatus(m), 'current');
  m.interboard.links[0].map = 'reverse';
  assert.equal(interboardStatus(m), 'stale');
});

test('TX どうし・未接続・コネクタが無い', () => {
  const m = mainBoard();
  const s = subBoard({ order: ['TXD', 'RXD', 'VIN', 'GND'] });
  const snap = boardSnapshot(s, { now: '0' });
  m.interboard = { boards: [snap], links: [{ id: 'l1', a: { board: 'self', ref: 'J1' }, b: { board: snap.id, ref: 'J2' }, map: 'custom', custom: '1:1, 2:2, 4:4, 3:9' }, { id: 'l2', a: { board: 'self', ref: 'J9' }, b: { board: snap.id, ref: 'J2' }, map: 'straight' }] };
  const r = runInterboard(m, { now: '0' });
  const msg = r.issues.map((i) => `${i.rule}:${i.message}`).join('\n');
  assert.match(msg, /ib_name:.*1↔1: TX どうし/);
  assert.match(msg, /ib_pins:.*ピン J2-9 がありません/);
  assert.match(msg, /ib_setup:.*J9.*コネクタが見つかりません/);
});
