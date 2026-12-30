// 基板どうしの接続の審査（ケーブル・コネクタでつながる複数の基板）
//
// 使い方: いまのプロジェクト（「この基板」）に、ほかの基板の配線（ネットリスト）を取り込み（project.interboard.boards）、
// どのコネクタとどのコネクタをどうつなぐか（project.interboard.links）を決めて、つないだピンどうしのネットを調べる。
// 取り込んだ基板はその時点の写し（スナップショット）。元のプロジェクトを直したら取り込み直す。
//
// 調べること（ピンの組ごと）
//  - 電源どうしの電圧の違い・電源と GND（短絡）・GND と信号
//  - 電源と信号、出力どうし（ぶつかる）、入力だけで駆動する側が無い、片側が未接続（NC）
//  - 名前の付いたネットの名前の違い（入れ違いのおそれ）、UART の TX どうし・RX どうし
//  - コネクタのピン数の違い、GND を 1 本も共有しない接続
// 調べないこと: 電圧のレベル（3.3V と 5V の信号の受け渡し）、電流・ケーブルの長さと太さ、差動ペア・インピーダンス、コネクタの機械的な合い

import { generateNetlist, sourceHash } from '../netlist/netlist.js';
import { isPowerNet } from '../ai/spec.js';
import { newId } from '../core/project.js';

const GND_RE = /^(A|D|P|S|C)?GND(A|D|P)?(_\d+)?$|^VSS[A-Z]?$|^0V$|^EARTH$|^CHASSIS$/i;
export const isGround = (n) => !!n && GND_RE.test(String(n).split(/[./]/).pop());
const AUTO_RE = /^(Net-|N\$|N_)|^net\d+$/i;
const isAutoName = (n) => !n || AUTO_RE.test(String(n).split(/[./]/).pop());

/** 電源ネットの名前から電圧（分からなければ null）: +3V3 → 3.3、+5V → 5、12V0 → 12、VBUS → 5 */
export function netVolts(name) {
  const n = String(name || '').split(/[./]/).pop().toUpperCase();
  let m = /^[+]?(\d+)V(\d+)?$/.exec(n) || /^[+]?V?(\d+)V(\d+)?$/.exec(n);
  if (m) return Number(`${m[1]}.${m[2] || 0}`);
  m = /^[+]?(\d+(?:\.\d+)?)V$/.exec(n);
  if (m) return Number(m[1]);
  if (/^VBUS$/.test(n)) return 5;
  if (/^-(\d+)V(\d+)?$/.test(n)) { const k = /^-(\d+)V(\d+)?$/.exec(n); return -Number(`${k[1]}.${k[2] || 0}`); }
  return null;
}

const RANK = { ok: 0, info: 1, warning: 2, error: 3 };
const DRIVE = new Set(['output', 'power_out']);
const BIDIR = new Set(['bidirectional', 'tri_state', 'open_collector', 'open_emitter']);

/**
 * 基板の写し: コネクタ（になりうる部品）のピンとネット、ネットごとの役割（電源・GND・駆動する側の有無）
 * @param project Pocket EDA のプロジェクト
 */
export function boardSnapshot(project, { name, source = 'project', sourceId = null, now = new Date().toISOString() } = {}) {
  // いつも回路図から作り直す（保存してあるネットリストは古いことがある）
  const nl = generateNetlist(project, { now });
  const comps = new Map((nl.components || []).map((c) => [c.ref, c]));
  const isConn = (c) => c.kind === 'connector' || /^(J|P|CN|CON|X|JP|H)\d/i.test(c.ref);
  // ネットごとの役割（ネットリストの nets はパッドのあるピンだけなので、部品のピンから数える）
  const acc = new Map();
  const get = (n) => acc.get(n) || acc.set(n, { drive: 0, input: 0, bidir: 0, powerIn: 0, refs: new Set() }).get(n);
  for (const n of nl.nets || []) get(n.name);
  for (const c of nl.components || []) {
    if (isConn(c)) { for (const p of c.pins || []) if (p.net && !p.nc) get(p.net); continue; }
    for (const p of c.pins || []) {
      if (!p.net || p.nc) continue;
      const a = get(p.net), t = p.type || 'passive';
      if (DRIVE.has(t)) a.drive++; else if (t === 'input') a.input++; else if (t === 'power_in') a.powerIn++; else if (BIDIR.has(t)) a.bidir++;
      a.refs.add(c.ref);
    }
  }
  const nets = {};
  for (const [name, a] of acc) nets[name] = { power: isPowerNet(name) && !isGround(name), ground: isGround(name), volts: netVolts(name), drive: a.drive, input: a.input, bidir: a.bidir, powerIn: a.powerIn, parts: a.refs.size };
  const connectors = (nl.components || []).filter((c) => (c.pins || []).length).map((c) => ({
    ref: c.ref, value: c.value || '', kind: c.kind, connector: isConn(c),
    pins: c.pins.map((p) => ({ num: String(p.num), name: p.name || '', net: p.nc ? null : p.net || null, nc: !!p.nc })),
  }));
  return { id: newId('b'), name: name || project.name, source, sourceId, takenAt: now, sourceHash: nl.sourceHash || null, connectors, nets };
}

/** ピンの対応: straight 1↔1、reverse 1↔N、custom "1:2, 2:1" */
export function pinPairs(A, B, map = 'straight', custom = '') {
  const pa = A.pins, pb = B.pins;
  const byNum = (list, n) => list.find((p) => p.num === String(n));
  const pairs = [];
  if (map === 'custom') {
    for (const part of String(custom || '').split(/[,、\s]+/).filter(Boolean)) {
      const m = /^([^:=>-]+)\s*(?::|=|->|-)\s*(.+)$/.exec(part);
      if (!m) continue;
      pairs.push([byNum(pa, m[1].trim()) || { num: m[1].trim(), missing: true }, byNum(pb, m[2].trim()) || { num: m[2].trim(), missing: true }]);
    }
    return pairs;
  }
  const na = [...pa].sort((x, y) => x.num.localeCompare(y.num, 'en', { numeric: true }));
  const nb = [...pb].sort((x, y) => x.num.localeCompare(y.num, 'en', { numeric: true }));
  const n = Math.min(na.length, nb.length);
  for (let i = 0; i < n; i++) pairs.push([na[i], map === 'reverse' ? nb[nb.length - 1 - i] : nb[i]]);
  return pairs;
}

/** 審査の結果が古いか */
export function interboardHash(project, selfHash) {
  const ib = project.interboard || {};
  return JSON.stringify([selfHash, (ib.boards || []).map((b) => [b.id, b.takenAt]), ib.links || []]);
}
export function interboardStatus(project) {
  const r = project.checks?.ib;
  if (!r) return 'none';
  return r.inputHash === interboardHash(project, sourceHash(project)) ? 'current' : 'stale';
}

export const IB_RULES = [
  { id: 'ib_power', label: '電源どうしの電圧の違い・電源と GND の短絡・GND と信号' },
  { id: 'ib_power_signal', label: '電源と信号のピンがつながる' },
  { id: 'ib_drive', label: '出力どうしがつながる（両方の基板が同じ線を駆動）' },
  { id: 'ib_undriven', label: '入力だけで、どちらの基板にも駆動する側が無い' },
  { id: 'ib_nc', label: '片側だけ未接続（ケーブルの先で使われない・どこにもつながらない）' },
  { id: 'ib_name', label: '名前の付いたネットどうしの名前の違い（入れ違いのおそれ）・UART の TX どうし・RX どうし' },
  { id: 'ib_pins', label: 'コネクタのピン数の違い・つなぎ方の指定にあるピンが無い' },
  { id: 'ib_ground', label: 'GND を 1 本も共有しない接続（基準の電位が無い）' },
  { id: 'ib_setup', label: '取り込んだ基板・コネクタが見つからない、接続が 1 つも無い' },
];
export const IB_UNCHECKED = ['信号の電圧レベル（3.3V と 5V の受け渡し）', '流れる電流とケーブル・コネクタの定格', 'ケーブルの長さ・差動ペア・インピーダンス', 'コネクタの機械的な合い（オス・メス、向き、ピッチ）'];

/**
 * 審査を実行する
 * @returns {{ ranAt, inputHash, summary, issues, links: [{ id, label, rows }], checked, unchecked }}
 */
export function runInterboard(project, { now = new Date().toISOString() } = {}) {
  const ib = project.interboard || { boards: [], links: [] };
  const self = boardSnapshot(project, { name: `${project.name}（この基板）`, now });
  const boards = new Map([['self', self], ...(ib.boards || []).map((b) => [b.id, b])]);
  const issues = [];
  const add = (level, rule, message, link = null) => issues.push({ level, rule, message, link });
  const out = [];
  if (!(ib.boards || []).length) add('warning', 'ib_setup', 'ほかの基板を取り込んでいません。「基板を取り込む」から、つなぐ基板を選んでください');
  if (!(ib.links || []).length) add('warning', 'ib_setup', 'コネクタどうしのつなぎ方がありません。「つなぎ方」から追加してください');
  for (const L of ib.links || []) {
    const ba = boards.get(L.a.board), bb = boards.get(L.b.board);
    const A = ba?.connectors.find((c) => c.ref === L.a.ref), B = bb?.connectors.find((c) => c.ref === L.b.ref);
    const label = `${ba?.name || '（無い基板）'} ${L.a.ref} ⇔ ${bb?.name || '（無い基板）'} ${L.b.ref}`;
    if (!A || !B) { add('error', 'ib_setup', `${label}: ${!ba || !bb ? '基板' : 'コネクタ'}が見つかりません（取り込み直したときに番号が変わったかもしれません）`, L.id); continue; }
    if (L.map !== 'custom' && A.pins.length !== B.pins.length) add('warning', 'ib_pins', `${label}: ピンの数が違います（${A.pins.length} と ${B.pins.length}）。多い方の残りのピンはつながりません`, L.id);
    const netA = (n) => (n ? ba.nets[n] : null), netB = (n) => (n ? bb.nets[n] : null);
    const rows = [];
    let gndShared = false;
    for (const [pa, pb] of pinPairs(A, B, L.map, L.custom)) {
      const row = { a: pa, b: pb, level: 'ok', notes: [] };
      const note = (level, rule, msg) => { row.notes.push(msg); if (RANK[level] > RANK[row.level]) row.level = level; add(level, rule, `${label} ${pa.num}↔${pb.num}: ${msg}`, L.id); };
      if (pa.missing || pb.missing) { note('error', 'ib_pins', `ピン ${pa.missing ? `${L.a.ref}-${pa.num}` : `${L.b.ref}-${pb.num}`} がありません`); rows.push(row); continue; }
      const na = netA(pa.net), nb = netB(pb.net);
      const ia = na ? pa.net : null, jb = nb ? pb.net : null;
      if (!ia && !jb) { rows.push(row); continue; }
      if (!ia || !jb) {
        const used = ia ? na : nb;
        const what = ia ? `${ba.name} の ${pa.net}` : `${bb.name} の ${pb.net}`;
        if (used.power || used.ground) note('info', 'ib_nc', `${what} が相手の基板で未接続です`);
        else note('warning', 'ib_nc', `${what} が相手の基板で未接続です（信号が届かない・どこにもつながらない）`);
        rows.push(row); continue;
      }
      if (na.ground && nb.ground) { gndShared = true; rows.push(row); continue; }
      if (na.ground !== nb.ground) {
        const other = na.ground ? nb : na, oname = na.ground ? jb : ia;
        note('error', 'ib_power', other.power ? `GND と電源 ${oname} がつながります（短絡）` : `GND と信号 ${oname} がつながります`);
        rows.push(row); continue;
      }
      if (na.power && nb.power) {
        if (na.volts != null && nb.volts != null && Math.abs(na.volts - nb.volts) > 0.05) note('error', 'ib_power', `電圧の違う電源がつながります（${ia} ${na.volts}V と ${jb} ${nb.volts}V）`);
        else if ((na.volts == null || nb.volts == null) && ia !== jb) note('warning', 'ib_power', `名前の違う電源がつながります（${ia} と ${jb}。電圧が同じか確かめてください）`);
        if (na.drive && nb.drive) note('warning', 'ib_drive', `両方の基板が電源 ${ia}・${jb} を作っています（電源どうしがぶつかる。片方からだけ供給してください）`);
        rows.push(row); continue;
      }
      if (na.power !== nb.power) { note('warning', 'ib_power_signal', `電源 ${na.power ? ia : jb} と信号 ${na.power ? jb : ia} がつながります`); rows.push(row); continue; }
      // 信号どうし
      if (na.drive && nb.drive && !na.bidir && !nb.bidir) note('error', 'ib_drive', `両方の基板の出力がつながります（${ia}・${jb}）`);
      else if (!na.drive && !nb.drive && !na.bidir && !nb.bidir && (na.input || nb.input)) note('warning', 'ib_undriven', `どちらの基板にも駆動する出力がありません（${ia}・${jb} は入力だけ）`);
      const sa = String(ia).split(/[./]/).pop().toUpperCase(), sb = String(jb).split(/[./]/).pop().toUpperCase();
      if (/(^|_)TX[D]?($|_|\d)/.test(sa) && /(^|_)TX[D]?($|_|\d)/.test(sb)) note('warning', 'ib_name', `TX どうしがつながります（UART は TX↔RX に交差させます）`);
      else if (/(^|_)RX[D]?($|_|\d)/.test(sa) && /(^|_)RX[D]?($|_|\d)/.test(sb)) note('warning', 'ib_name', `RX どうしがつながります（UART は TX↔RX に交差させます）`);
      else if (!isAutoName(ia) && !isAutoName(jb) && sa !== sb && !(/TX/.test(sa) && /RX/.test(sb)) && !(/RX/.test(sa) && /TX/.test(sb))) note('warning', 'ib_name', `ネットの名前が違います（${ia} と ${jb}。入れ違いでないか確かめてください）`);
      rows.push(row);
    }
    if (!gndShared && rows.length) add('warning', 'ib_ground', `${label}: GND をつなぐピンがありません（別のケーブルで GND を共有していなければ、信号の基準が無くなります）`, L.id);
    out.push({ id: L.id, label, map: L.map, rows: rows.map((r) => ({ a: { num: r.a.num, name: r.a.name || '', net: r.a.net || null }, b: { num: r.b.num, name: r.b.name || '', net: r.b.net || null }, level: r.level, notes: r.notes })) });
  }
  const count = (lv) => issues.filter((i) => i.level === lv).length;
  return {
    ranAt: now, inputHash: interboardHash(project, sourceHash(project)),
    summary: { errors: count('error'), warnings: count('warning'), infos: count('info'), boards: boards.size, links: (ib.links || []).length },
    issues, links: out,
    checked: IB_RULES.map((r) => ({ ...r, count: issues.filter((i) => i.rule === r.id && i.level !== 'info').length })),
    unchecked: IB_UNCHECKED,
  };
}
