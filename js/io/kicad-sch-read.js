// KiCad の回路図（.kicad_sch、KiCad 6 以降の形式）から部品と接続（どのピンがどのネットか）を読む
// 階層シート（シート記号・階層ラベル）、グローバルラベル、電源記号、見えない電源ピン（KiCad の暗黙のつながり）に対応
// 読まないもの: バス（D[0..7] など。warnings に出す）、図形・文字

import { parseSexpr, child, children, val, atOf, props, hasWord } from './sexpr-read.js';
import { netName } from './kicad-pcb-read.js';

const EPS = 1e-3;
const key = (x, y) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`;

/**
 * 記号の中の座標（Y 上向き）→ 回路図の座標（Y 下向き）
 * KiCad は「回転してから反転」。角度は反時計回り（kicad-sch.js の kicadOrient と同じ約束）
 */
export function symToSheet(at, mirror, px, py) {
  let x = px, y = -py; // Y を下向きに
  const a = (((Math.round(at.a || 0) % 360) + 360) % 360);
  // 画面で反時計回りに a 度（Y 下向きの座標）
  for (let k = 0; k < a / 90; k++) { const t = x; x = y; y = -t; }
  if (mirror === 'x') y = -y; // 横軸で反転（上下）
  if (mirror === 'y') x = -x; // 縦軸で反転（左右）
  return { x: at.x + x, y: at.y + y };
}

// ライブラリ記号のピン（ユニット別）。extends（別の記号を元にした記号）もたどる
function libPins(libs, name, seen = new Set()) {
  const s = libs.get(name);
  if (!s || seen.has(name)) return null;
  seen.add(name);
  const base = val(s, 'extends');
  if (base) {
    const b = libs.get(base) || libs.get(`${name.split(':')[0]}:${base}`);
    if (b) return libPins(libs, b[1], seen);
  }
  const out = []; // { unit, style, num, name, type, hidden, x, y }
  const short = String(s[1]).split(':').pop();
  for (const u of children(s, 'symbol')) {
    const m = /_(\d+)_(\d+)$/.exec(String(u[1])) || [];
    const unit = Number(m[1] || 0), style = Number(m[2] || 1);
    if (style === 2) continue; // ド・モルガン表記は読まない
    for (const p of children(u, 'pin')) {
      const at = atOf(p);
      out.push({ unit, num: String(val(p, 'number', '') ?? ''), name: String(val(p, 'name', '') ?? ''), type: String(p[1]), hidden: hasWord(p, 'hide') || !!child(p, 'hide') && val(p, 'hide') !== 'no', x: at.x, y: at.y });
    }
  }
  void short;
  return { pins: out, power: !!child(s, 'power') };
}

const SHEET_NAME = (pr) => pr.Sheetname ?? pr['Sheet name'] ?? '';
const SHEET_FILE = (pr) => pr.Sheetfile ?? pr['Sheet file'] ?? '';

/**
 * @param files Map<ファイル名, 文字列>（.kicad_sch。階層の子シートも含める）
 * @param rootName 最上位のシートのファイル名（省略時は他から参照されていないもの）
 * @returns {{ components: Map, pinNets: Map<'R1.1', 名前>, nc: Set, warnings: string[], sheets: number }}
 */
export function readKicadSchematic(files, rootName = null) {
  const parsed = new Map();
  const base = (f) => String(f).split(/[\\/]/).pop();
  const byBase = new Map([...files.keys()].map((k) => [base(k), k]));
  const getFile = (name) => {
    const k = files.has(name) ? name : byBase.get(base(name));
    if (!k) return null;
    if (!parsed.has(k)) {
      const root = parseSexpr(files.get(k));
      if (root[0] !== 'kicad_sch') throw new Error(`${k}: .kicad_sch ではありません`);
      parsed.set(k, root);
    }
    return parsed.get(k);
  };
  if (!rootName) {
    const refd = new Set();
    for (const k of files.keys()) for (const sh of children(getFile(k), 'sheet')) refd.add(base(SHEET_FILE(props(sh))));
    rootName = [...files.keys()].find((k) => !refd.has(base(k))) || [...files.keys()][0];
  }
  const root = getFile(rootName);
  if (!root) throw new Error('回路図のファイルがありません');
  const rootUuid = String(val(root, 'uuid', ''));
  // KiCad 6: 最上位にまとめて書いた部品番号
  const v6inst = new Map();
  for (const p of children(child(root, 'symbol_instances'), 'path')) v6inst.set(String(p[1]), { ref: String(val(p, 'reference', '')), unit: Number(val(p, 'unit', 1)) });

  const warnings = [];
  const warnOnce = new Set();
  const warn = (m) => { if (!warnOnce.has(m)) { warnOnce.add(m); warnings.push(m); } };

  // ---------- union-find ----------
  const parent = new Map();
  const find = (a) => { let r = a; while (parent.get(r) !== r) r = parent.get(r); let x = a; while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n; } return r; };
  const node = (a) => { if (!parent.has(a)) parent.set(a, a); return a; };
  const union = (a, b) => { const ra = find(node(a)), rb = find(node(b)); if (ra !== rb) parent.set(ra, rb); };

  const components = new Map(); // ref → { ref, libId, value, footprint, fields, dnp, onBoard, pins: Map(num → {num,name,type}), units:Set }
  const pinNodes = []; // { node, ref, num }
  const names = new Map(); // node → [{ prio, name }]
  const nameIt = (n, prio, name) => { node(n); (names.get(n) || names.set(n, []).get(n)).push({ prio, name }); };
  const ncPoints = [];
  let sheetCount = 0;
  const bParent = new Map();
  const busNode = (a) => { if (!bParent.has(a)) bParent.set(a, a); return a; };
  const bFind = (a) => { let r = busNode(a); while (bParent.get(r) !== r) r = bParent.get(r); return r; };
  const busUnion = (a, b) => { const ra = bFind(a), rb = bFind(b); if (ra !== rb) bParent.set(ra, rb); };
  const busVecs = [];

  // シート 1 つ分（instPath: '/uuid/uuid' 最上位は ''、namePath: 'Sheet/Sub/'）
  const walk = (sch, instPath, namePath, depth, fileName) => {
    if (depth > 16) { warn('階層が深すぎます（循環しているかもしれません）'); return; }
    sheetCount++;
    const libs = new Map(children(child(sch, 'lib_symbols'), 'symbol').map((s) => [String(s[1]), s]));
    const v8 = Number(val(sch, 'version', 0)) >= 20231120;
    const P = `${instPath}|`;
    const wires = children(sch, 'wire').map((w, i) => { const pts = children(child(w, 'pts'), 'xy'); return { id: `${P}w${i}`, a: { x: pts[0][1], y: pts[0][2] }, b: { x: pts[pts.length - 1][1], y: pts[pts.length - 1][2] } }; });
    // バス: 線（bus）と、ベクトル名（NAME[0..7]）のラベル・階層ラベル・シートピン。後でまとめて信号ごとにつなぐ
    const busSegs = children(sch, 'bus').map((w, i) => { const pts = children(child(w, 'pts'), 'xy'); return { id: `B:${P}b${i}`, a: { x: pts[0][1], y: pts[0][2] }, b: { x: pts[pts.length - 1][1], y: pts[pts.length - 1][2] } }; });
    const busPts = []; // { id, x, y, vec?: { prefix, lo, hi, inst } }
    if (children(sch, 'bus_alias').length) warn('バスの別名（bus_alias）は読みません。基板（.kicad_pcb）も一緒に読み込んでください');
    const points = []; // { id, x, y }
    const midOk = new Set(); // 線の途中でもつながる点（ジャンクション・ラベル）
    const addPoint = (id, x, y, onWire = false) => { node(id); points.push({ id, x, y }); if (onWire) midOk.add(id); return id; };
    children(sch, 'junction').forEach((j, i) => { const a = atOf(j); addPoint(`${P}j${i}`, a.x, a.y, true); });
    children(sch, 'no_connect').forEach((j) => { const a = atOf(j); ncPoints.push({ inst: instPath, x: a.x, y: a.y }); });
    // ラベル
    const vecOf = (name) => { const m = /^(.*)\[(\d+)\.\.(\d+)\]$/.exec(String(name)); return m ? { prefix: m[1], lo: Number(m[2]), hi: Number(m[3]), inst: instPath } : null; };
    for (const [kind, list] of [['l', children(sch, 'label')], ['g', children(sch, 'global_label')], ['h', children(sch, 'hierarchical_label')]]) {
      list.forEach((l, i) => {
        const v = vecOf(l[1]);
        if (!v) return;
        const a = atOf(l);
        const id = `B:${P}${kind}${i}`;
        busPts.push({ id, x: a.x, y: a.y, vec: v });
        if (kind === 'h') busUnion(id, `HB:${instPath}:${l[1]}`);
        if (kind === 'g') busUnion(id, `GB:${l[1]}`);
      });
    }
    children(sch, 'label').forEach((l, i) => { const a = atOf(l); const id = addPoint(`${P}l${i}`, a.x, a.y, true); union(id, `L:${instPath}:${l[1]}`); nameIt(`L:${instPath}:${l[1]}`, 2 - depth * 0.01, `${namePath}${l[1]}`); });
    children(sch, 'global_label').forEach((l, i) => { const a = atOf(l); const id = addPoint(`${P}g${i}`, a.x, a.y, true); union(id, `G:${l[1]}`); nameIt(`G:${l[1]}`, 3, String(l[1])); });
    children(sch, 'hierarchical_label').forEach((l, i) => { const a = atOf(l); const id = addPoint(`${P}h${i}`, a.x, a.y, true); union(id, `H:${instPath}:${l[1]}`); union(id, `L:${instPath}:${l[1]}`); nameIt(`H:${instPath}:${l[1]}`, 1 - depth * 0.01, `${namePath}${l[1]}`); });
    // 部品
    children(sch, 'symbol').forEach((s, i) => {
      const libId = String(val(s, 'lib_id', ''));
      const libName = String(val(s, 'lib_name', '') || libId);
      const lp = libPins(libs, libName) || libPins(libs, libId);
      if (!lp) { warn(`記号 ${libId} の定義が回路図にありません`); return; }
      const at = atOf(s);
      const mirror = val(s, 'mirror');
      const pr = props(s);
      const uuid = String(val(s, 'uuid', ''));
      // 部品番号とユニット
      let ref = pr.Reference || '', unit = Number(val(s, 'unit', 1));
      const inst7 = children(child(s, 'instances'), 'project').flatMap((p) => children(p, 'path'));
      const full = `/${rootUuid}${instPath}`;
      const hit = inst7.find((p) => String(p[1]) === full) || inst7.find((p) => String(p[1]) === instPath) || (instPath ? inst7.find((p) => String(p[1]).endsWith(instPath)) : null) || (inst7.length === 1 ? inst7[0] : null);
      const h6 = v6inst.get(`${instPath}/${uuid}`);
      if (hit) { ref = String(val(hit, 'reference', ref)); unit = Number(val(hit, 'unit', unit)); } else if (h6) { ref = h6.ref || ref; unit = h6.unit || unit; }
      if (lp.power) {
        // 電源記号: 電源入力のピン（power_in）がグローバルなネット。名前は KiCad 7 まではピン名、8 からは Value
        // PWR_FLAG（ピンが power_out）はつなぐ印だけで、ネットは作らない
        for (const p of lp.pins) {
          const q = symToSheet(at, mirror, p.x, p.y);
          const id = addPoint(`${P}s${i}p${p.num}`, q.x, q.y);
          if (p.type !== 'power_in') continue;
          const name = (v8 ? pr.Value : p.name) || pr.Value || p.name;
          if (name) { union(id, `G:${name}`); nameIt(`G:${name}`, 4, name); }
        }
        return;
      }
      if (!ref || ref.startsWith('#')) {
        // 部品ではない記号（古い形式の電源記号 #PWR、#FLG など）: 見えない電源ピンだけがネットを作る
        lp.pins.forEach((p) => {
          const q = symToSheet(at, mirror, p.x, p.y);
          const id = addPoint(`${P}s${i}p${p.num}:${p.x},${p.y}`, q.x, q.y);
          if (p.hidden && p.type === 'power_in' && p.name) { union(id, `G:${p.name}`); nameIt(`G:${p.name}`, 4, p.name); }
        });
        return;
      }
      let c = components.get(ref);
      if (!c) {
        c = { ref, libId, value: pr.Value || '', footprint: pr.Footprint || '', fields: pr, dnp: val(s, 'dnp') === 'yes', onBoard: val(s, 'on_board') !== 'no', inBom: val(s, 'in_bom') !== 'no', pins: new Map(), units: new Set() };
        // すべてのユニットのピン（置いていないユニットのピンも部品のピン）
        for (const p of lp.pins) if (!c.pins.has(p.num)) c.pins.set(p.num, { num: p.num, name: p.name, type: p.type });
        components.set(ref, c);
      }
      c.units.add(unit);
      for (const p of lp.pins) {
        if (p.unit !== 0 && p.unit !== unit) continue;
        const q = symToSheet(at, mirror, p.x, p.y);
        const id = addPoint(`${P}s${i}p${p.num}:${p.x},${p.y}`, q.x, q.y);
        pinNodes.push({ node: id, ref, num: p.num, inst: instPath, x: q.x, y: q.y });
        // 見えない電源ピン: ピン名のグローバルなネット（KiCad 6・7 の決まり）
        if (p.hidden && p.type === 'power_in' && p.name) { union(id, `G:${p.name}`); nameIt(`G:${p.name}`, 3.5, p.name); }
      }
    });
    // 子シート
    for (const sh of children(sch, 'sheet')) {
      const pr = props(sh);
      const uuid = String(val(sh, 'uuid', ''));
      const childPath = `${instPath}/${uuid}`;
      const sname = SHEET_NAME(pr) || uuid.slice(0, 8);
      children(sh, 'pin').forEach((p, i) => {
        const a = atOf(p);
        const id = addPoint(`${P}sh${uuid}p${i}`, a.x, a.y);
        union(id, `H:${childPath}:${p[1]}`);
        // バスのシートピン（NAME[0..7]）: 親と子の同じ名前のラベル（NAME0…NAME7）をつなぐ
        const m = /^(.*)\[(\d+)\.\.(\d+)\]$/.exec(String(p[1]));
        if (m) {
          const bid = `B:${P}sh${uuid}p${i}`;
          busPts.push({ id: bid, x: a.x, y: a.y });
          busUnion(bid, `HB:${childPath}:${p[1]}`);
        }
      });
      const file = SHEET_FILE(pr);
      const csch = getFile(file);
      if (!csch) { warn(`子シートのファイル ${file} がありません（一緒に選んでください）`); continue; }
      walk(csch, childPath, `${namePath}${sname}/`, depth + 1, file);
    }
    // 接続（KiCad 7 のネットリストで確かめた決まり）:
    //  - 同じ位置の点どうし（ピンの先・線の端・ジャンクション・ラベル・シートピン）
    //  - 線の途中: ジャンクションとラベルだけがつながる（線の端やピンが別の線の途中に触れていてもつながらない）
    for (const w of wires) { node(w.id); for (const e of [w.a, w.b]) points.push({ id: w.id, x: e.x, y: e.y }); }
    const at = new Map();
    for (const p of points) { const k = key(p.x, p.y); if (at.has(k)) union(p.id, at.get(k)); else at.set(k, p.id); }
    const onSeg = (p, w) => {
      const minx = Math.min(w.a.x, w.b.x) - EPS, maxx = Math.max(w.a.x, w.b.x) + EPS, miny = Math.min(w.a.y, w.b.y) - EPS, maxy = Math.max(w.a.y, w.b.y) + EPS;
      if (p.x < minx || p.x > maxx || p.y < miny || p.y > maxy) return false;
      const cr = (w.b.x - w.a.x) * (p.y - w.a.y) - (w.b.y - w.a.y) * (p.x - w.a.x);
      return Math.abs(cr) <= EPS * Math.max(1, Math.hypot(w.b.x - w.a.x, w.b.y - w.a.y));
    };
    const mid = points.filter((p) => midOk.has(p.id));
    for (const w of wires) for (const p of mid) if (onSeg(p, w)) union(p.id, w.id);
    // バスの線どうし（端が同じ位置）、バスの線とラベル・シートピン（線の途中も）
    const bat = new Map();
    for (const b of busSegs) { busNode(b.id); for (const e of [b.a, b.b]) { const k = key(e.x, e.y); if (bat.has(k)) busUnion(b.id, bat.get(k)); else bat.set(k, b.id); } }
    for (const q of busPts) { busNode(q.id); if (q.vec) busVecs.push(q); for (const b of busSegs) if (onSeg(q, b)) busUnion(q.id, b.id); const k = key(q.x, q.y); if (bat.has(k)) busUnion(q.id, bat.get(k)); }
    void fileName;
  };
  walk(root, '', '', 0, rootName);

  // バスの信号: 同じバスにつながったベクトル名どうし、k 番目の信号（ラベル NAME(lo+k)）をつなぐ
  const busGroups = new Map();
  for (const q of busVecs) { const r = bFind(q.id); (busGroups.get(r) || busGroups.set(r, []).get(r)).push(q.vec); }
  for (const vecs of busGroups.values()) {
    const n = Math.min(...vecs.map((v) => Math.abs(v.hi - v.lo) + 1), 1024);
    const memberKey = (v, k) => `L:${v.inst}:${v.prefix}${v.lo <= v.hi ? v.lo + k : v.lo - k}`;
    for (let k = 0; k < n; k++) for (let j = 1; j < vecs.length; j++) union(memberKey(vecs[0], k), memberKey(vecs[j], k));
  }

  // 未接続の印（no_connect）が付いたピン
  const nc = new Set();
  // ピンの位置から no_connect を探すため、ピンの点を引けるように
  // （no_connect はピンの先端に置く。ピンの node 名にはシートの instPath が入る）
  const ncKeys = new Set(ncPoints.map((p) => `${p.inst}|${key(p.x, p.y)}`));

  // ネットの名前: 電源・グローバル > ローカル（上の階層ほど優先）> 階層ラベル。名前が無ければ「部品-ピン」
  const groups = new Map(); // root → { pins: [], names: [] }
  for (const pn of pinNodes) { const r = find(pn.node); (groups.get(r) || groups.set(r, { pins: [], names: [] }).get(r)).pins.push(pn); }
  for (const [n, list] of names) { const r = find(n); const g = groups.get(r); if (g) g.names.push(...list); }
  const pinNets = new Map();
  const used = new Map();
  for (const g of groups.values()) {
    let name = null;
    if (g.names.length) { g.names.sort((a, b) => b.prio - a.prio || a.name.length - b.name.length || a.name.localeCompare(b.name)); name = netName(g.names[0].name); }
    const uniq = [...new Set(g.pins.map((p) => `${p.ref}.${p.num}`))];
    if (!name) {
      if (uniq.length < 2) continue; // 1 本だけのピン: つながりなし
      const first = [...g.pins].sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }) || a.num.localeCompare(b.num, 'en', { numeric: true }))[0];
      name = `Net-${first.ref}-${first.num}`;
    }
    if (used.has(name) && used.get(name) !== g) name = `${name}_${used.size}`;
    used.set(name, g);
    for (const s of uniq) pinNets.set(s, name);
  }
  // no_connect: そのピンを nc に
  for (const pn of pinNodes) if (ncKeys.has(`${pn.inst}|${key(pn.x, pn.y)}`)) nc.add(`${pn.ref}.${pn.num}`);
  return { components, pinNets, nc, warnings, sheets: sheetCount };
}
