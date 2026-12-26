// KiCad のプロジェクト（.kicad_pro・.kicad_sch・.kicad_pcb。KiCad 6 以降）を Pocket EDA のプロジェクトにする
//
// 方針
//  - 接続（どのピンがどのネットか）: 基板があれば基板のパッドのネットを正とする（KiCad が確定させた接続）。
//    基板に無い部品・基板が無いときは回路図から求めた接続。両方あれば食い違いを報告する
//  - 回路図: 部品を並べ直し、ピンの先にネットラベル（電源は電源記号）を置いた形にする（KiCad の配置・配線の絵は持ってこない）
//  - 基板: 部品の位置・向き・面、フットプリント（パッドの形をそのまま）、配線・ビア・ベタ・シルクの文字・取付穴
//  - 部品の種類: 抵抗・コンデンサ・ダイオードなど、ピン番号と名前が Pocket EDA の記号と合うものはその種類。
//    合わないもの（IC・トランジスタの別配置など）は汎用 IC／コネクタにして、ピンとパッドの対応（pinMap）で KiCad と同じにする

import { kicadFillKey } from '../pcb/zonefill.js';
import { readKicadPcb } from './kicad-pcb-read.js';
import { readKicadSchematic } from './kicad-sch-read.js';
import { createProject, newId } from '../core/project.js';
import { applySpec } from '../ai/spec.js';
import { normalizePart, normalizeLcsc } from '../library/parts.js';
import { getFootprint, padNumbers } from '../library/footprints.js';
import { getSymbol } from '../schematic/symbols.js';
import { generateNetlist, componentFootprint } from '../netlist/netlist.js';
import { ensurePcb, importNetlist } from '../pcb/model.js';

const natural = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });
const fieldOf = (f, names) => { for (const n of names) for (const k of Object.keys(f || {})) if (k.toLowerCase() === n.toLowerCase() && String(f[k]).trim() && f[k] !== '~') return String(f[k]).trim(); return ''; };
const LCSC_FIELDS = ['LCSC', 'LCSC Part', 'LCSC Part #', 'LCSC#', 'LCSC_PART', 'LCSC Part Number', 'JLCPCB Part #', 'JLC', 'JLCPCB'];
const MPN_FIELDS = ['MPN', 'Manufacturer_Part_Number', 'MFR.Part', 'MFR Part', 'Part Number', 'PartNumber', 'Mfr. Part #'];
const MFR_FIELDS = ['Manufacturer', 'MFR', 'Manufacturer_Name'];

// KiCad の記号名・部品番号 → Pocket EDA の種類の候補
export function kindGuess(libId, ref) {
  const n = String(libId).split(':').pop().toUpperCase();
  const p = String(ref).replace(/\d.*$/, '').toUpperCase();
  if (/^R_POT|POTENTIOMETER|^TRIM/.test(n) || p === 'RV') return 'pot';
  if (/THERMISTOR|NTC/.test(n) || p === 'TH') return 'thermistor';
  if (/^R(_|$)|RESISTOR|^R_SMALL/.test(n) || (p === 'R' && !/NETWORK|PACK|ARRAY/.test(n))) return 'resistor';
  if (/^CP|POLARIZED|ELEC/.test(n)) return 'electrolytic';
  if (/^C(_|$)|CAPACITOR/.test(n) || p === 'C') return 'capacitor';
  if (/FERRITE|^FB/.test(n) || p === 'FB') return 'ferrite';
  if (/^L(_|$)|INDUCTOR/.test(n) || p === 'L') return 'inductor';
  if (/^LED/.test(n)) return 'led';
  if (/ZENER/.test(n)) return 'zener';
  if (/SCHOTTKY/.test(n)) return 'schottky';
  if (/TVS/.test(n)) return 'tvs';
  if (/BRIDGE/.test(n)) return 'bridge';
  if (/^D(_|$)|DIODE/.test(n) || p === 'D') return 'diode';
  if (/NPN/.test(n)) return 'npn';
  if (/PNP/.test(n)) return 'pnp';
  if (/NMOS|N-?CH|NFET/.test(n)) return 'nmos';
  if (/PMOS|P-?CH|PFET/.test(n)) return 'pmos';
  if (/CRYSTAL|XTAL/.test(n) || p === 'Y') return 'crystal';
  if (/FUSE|POLYFUSE/.test(n) || p === 'F') return 'fuse';
  if (/BUZZER/.test(n) || p === 'BZ') return 'buzzer';
  if (/SPEAKER/.test(n) || p === 'LS') return 'speaker';
  if (/TESTPOINT/.test(n) || p === 'TP') return 'testpoint';
  if (/BATTERY/.test(n) || p === 'BT') return 'battery';
  if (/^SW|SWITCH|BUTTON/.test(n) || p === 'SW') return 'switch';
  if (/^CONN|HEADER|^USB_[ABC]|USB.*(RECEPTACLE|CONNECTOR|PLUG)|JACK|SOCKET|TERMINAL/.test(n) || /^(J|CN|CON)$/.test(p)) return 'connector';
  return 'ic';
}

// Pocket EDA の記号のピン（番号・名前）が KiCad のピンと同じ番号・同じ名前か
function pinsMatch(kind, kpins, pads, padNetted) {
  const sym = getSymbol({ kind, props: {} });
  const ours = sym.pins.map((p) => ({ num: String(p.num), name: String(p.name || '') }));
  const have = kpins.size ? new Set(kpins.keys()) : new Set(pads);
  if (ours.length !== have.size) return false;
  for (const o of ours) {
    if (!have.has(o.num)) return false;
    const k = kpins.get(o.num);
    if (!k) continue;
    const a = o.name.toUpperCase(), b = String(k.name || '').toUpperCase();
    if (a === '~' || a === '' || /^\d+$/.test(a) || b === '~' || b === '' || /^\d+$/.test(b)) continue;
    if (a[0] !== b[0]) return false; // K と K、A と A、B・C・E、G・D・S
  }
  // ネットのあるパッドがすべてピンに当たること
  for (const n of padNetted) if (!have.has(n)) return false;
  return true;
}

/**
 * @param files [{ name, text }]（.kicad_pro・.kicad_sch・.kicad_pcb。zip は呼ぶ側で展開する）
 * @returns {{ project, report: { lines: string[], warnings: string[], approx: string[], renamed: [], mismatches: number } }}
 */
export function importKicadProject(files, { now = Date.now() } = {}) {
  const byExt = (e) => files.filter((f) => f.name.toLowerCase().endsWith(e));
  const base0 = (n) => n.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  const pro = byExt('.kicad_pro')[0];
  // 1 つのフォルダーに複数のプロジェクトがあるときは .kicad_pro と同じ名前の基板
  const pcbs = byExt('.kicad_pcb');
  const pcbFile = (pro && pcbs.find((f) => base0(f.name) === base0(pro.name))) || pcbs[0];
  const multi = byExt('.kicad_pro').length > 1 || pcbs.length > 1;
  const schFiles = byExt('.kicad_sch');
  if (byExt('.sch').length && !schFiles.length) throw new Error('KiCad 5 以前（または KiCad 以外）の回路図 .sch です。KiCad 6 以降で開いて保存し直してから読み込んでください');
  if (!pcbFile && !schFiles.length) throw new Error('.kicad_pcb か .kicad_sch がありません');
  const base = (n) => n.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
  const name = pro ? base(pro.name) : pcbFile ? base(pcbFile.name) : base(schFiles[0].name);
  const warnings = [], approx = [], lines = [];
  if (multi) warnings.push(`複数のプロジェクト（${[...new Set([...byExt('.kicad_pro'), ...pcbs].map((f) => base0(f.name)))].join('、')}）があります。「${pro ? base0(pro.name) : base0(pcbFile.name)}」を読みました。別のものは 1 つずつ選んでください`);

  const pcbR = pcbFile ? readKicadPcb(pcbFile.text) : null;
  let schR = null;
  if (schFiles.length) {
    const map = new Map(schFiles.map((f) => [f.name, f.text]));
    const rootName = schFiles.find((f) => base(f.name) === name)?.name || null;
    schR = readKicadSchematic(map, rootName);
    warnings.push(...schR.warnings);
  }
  if (pcbR) { warnings.push(...pcbR.report.warnings); approx.push(...pcbR.report.approx); for (const s of pcbR.report.skipped) warnings.push(`読み込まなかった部品: ${s}`); }

  // ---------- 部品の一覧（部品番号ごと） ----------
  // 基板の部品: 番号が無い（REF**・R?）か重なるものは、1 つずつ別の部品として番号を付け直す（key = 番号#順番）
  const fpCount = new Map();
  for (const f of pcbR?.pcb.footprints || []) fpCount.set(f.ref, (fpCount.get(f.ref) || 0) + 1);
  const fpByRef = new Map();
  (pcbR?.pcb.footprints || []).forEach((f, i) => {
    f.key = !f.ref || /[?*]/.test(f.ref) || fpCount.get(f.ref) > 1 ? `${f.ref || 'X'}#${i}` : f.ref;
    fpByRef.set(f.key, f);
  });
  const dupFp = [...fpCount].filter(([r, n]) => n > 1 && !/[?*]/.test(r)).map(([r]) => r);
  if (dupFp.length) warnings.push(`基板で同じ部品番号の部品が複数あります（別々の部品として番号を付け直しました）: ${dupFp.join(', ')}`);
  if (schR && [...schR.components.keys()].some((r) => /[?*]/.test(r))) warnings.push('回路図に番号の付いていない部品（R? など）があります。KiCad で番号を付けてから読み込むと確実です');
  const refs = new Set([...(schR ? schR.components.keys() : []), ...fpByRef.keys()]);
  const ordered = [...refs].filter((r) => r && !r.startsWith('#')).sort(natural);
  // 部品番号は Pocket EDA の形（英大文字＋数字）に。合わないものは付け直す
  const renamed = [];
  const taken = new Set();
  const newRef = new Map();
  for (const r of ordered) {
    let n = String(r).replace(/#\d+$/, '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!/^[A-Z]+\d+$/.test(n)) {
      const prefix = (n.match(/^[A-Z]+/) || ['X'])[0];
      let k = 1; while (taken.has(`${prefix}${k}`) || refs.has(`${prefix}${k}`)) k++;
      n = `${prefix}${k}`;
    }
    if (taken.has(n)) { const prefix = n.replace(/\d+$/, ''); let k = 1; while (taken.has(`${prefix}${k}`) || refs.has(`${prefix}${k}`)) k++; n = `${prefix}${k}`; }
    taken.add(n); newRef.set(r, n);
    if (n !== r) renamed.push([r.replace(/#\d+$/, ''), n]);
  }

  // ---------- 種類・ピン・部品データ ----------
  const parts = [], partCache = new Map(), noBom = [];
  const pinOf = new Map(); // 'KREF.knum' → 'REF.ourPin'
  const compInfo = new Map();
  for (const r of ordered) {
    const sc = schR?.components.get(r);
    const fp = fpByRef.get(r);
    const ref = newRef.get(r);
    const libFp = sc?.footprint ? sc.footprint.split(':').pop() : '';
    let def = fp ? fp.fpDef : (libFp ? getFootprint(libFp) : null);
    if (!fp && libFp && !def) warnings.push(`${r}: フットプリント ${sc.footprint} は Pocket EDA に無いので付けていません（基板 .kicad_pcb も一緒に読み込むと形を持ってきます）`);
    const pads = def ? padNumbers(def) : [];
    const kpins = sc ? sc.pins : new Map();
    const padNetted = fp ? Object.keys(fp.padNets) : [];
    const guess = kindGuess(sc?.libId || fp?.libId || '', r);
    let kind = guess;
    const passive2 = ['resistor', 'capacitor', 'inductor', 'ferrite'].includes(kind);
    const special = kind !== 'ic' && kind !== 'connector';
    if (special && !(sc ? pinsMatch(kind, kpins, pads, padNetted) : passive2 && pinsMatch(kind, new Map(), pads, padNetted))) kind = 'ic';
    const generic = kind === 'ic' || kind === 'connector';
    // 汎用: ピン = 回路図のピンとパッドを合わせたもの（自然順）。Pocket EDA のピン i ↔ KiCad のピン番号
    let pinList = [], pinMap = null, symbol = null;
    if (generic) {
      pinList = [...new Set([...kpins.keys(), ...pads])].sort(natural);
      if (kind === 'connector' && pinList.length > 64) kind = 'ic'; // コネクタの記号は 64 ピンまで
      if (!pinList.length) pinList = ['1'];
      pinMap = Object.fromEntries(pinList.map((k, i) => [String(i + 1), pads.includes(k) ? [k] : []]));
      const nm = (k) => String(kpins.get(k)?.name || '').replace(/[,~]/g, ' ').trim() || k;
      if (pinList.length > 2048) throw new Error(`${r}: ピンが ${pinList.length} 本あります（読めるのは 2048 本まで）`);
      // ピンの電気的な種類（KiCad → Pocket EDA）。ERC と基板どうしの審査で使う
      const KT = { input: 'input', output: 'output', bidirectional: 'bidirectional', tri_state: 'bidirectional', passive: 'passive', power_in: 'power_in', power_out: 'power_out', open_collector: 'open_collector', open_emitter: 'open_collector', no_connect: 'nc', free: 'passive', unspecified: 'passive' };
      const types = pinList.map((k) => KT[kpins.get(k)?.type] || (kpins.size ? 'passive' : 'bidirectional'));
      symbol = { kind, pinCount: pinList.length, pinNames: pinList.map(nm).join(','), ...(kpins.size ? { pinTypes: types.join(',') } : {}) };
      pinList.forEach((k, i) => pinOf.set(`${r}.${k}`, `${ref}.${i + 1}`));
    } else {
      for (const k of new Set([...kpins.keys(), ...pads])) pinOf.set(`${r}.${k}`, `${ref}.${k}`);
    }
    const f = sc?.fields || {};
    const lcscRaw = fieldOf(f, LCSC_FIELDS) || fp?.lcsc || '';
    const lcsc = /^C\d{2,9}$/.test(normalizeLcsc(lcscRaw)) ? normalizeLcsc(lcscRaw) : '';
    const value = sc?.value || fp?.value || '';
    const raw = {
      name: `${value || ref}${def ? ` ${def.name}` : ''}`.trim(), kind, value, package: def?.name || '',
      lcsc, mpn: fieldOf(f, MPN_FIELDS), manufacturer: fieldOf(f, MFR_FIELDS), datasheet: fieldOf(f, ['Datasheet']),
      footprint: def || '', pinMap, ...(symbol ? { symbol } : {}), source: 'kicad',
    };
    const keyStr = JSON.stringify([raw.kind, raw.value, raw.lcsc, raw.mpn, def ? JSON.stringify(def.pads) + def.id : '', pinMap, symbol]);
    let part = partCache.get(keyStr);
    if (!part) {
      part = normalizePart({ ...raw, id: `kicad:${ref}` });
      partCache.set(keyStr, part);
    }
    parts.push({ ref, kind, value, package: def?.name || '', lcsc, mpn: raw.mpn, description: '', pins: [], _part: part });
    compInfo.set(ref, { dnp: !!(sc?.dnp || fp?.dnp), kref: r });
    if (!(sc?.dnp || fp?.dnp) && ((sc && !sc.inBom) || fp?.excludeBom)) noBom.push(ref);
  }

  // ---------- 接続 ----------
  const pinNet = new Map(); // 'REF.ourPin' → net
  let fromSch = 0;
  for (const r of ordered) {
    const fp = fpByRef.get(r);
    if (fp) for (const [k, n] of Object.entries(fp.padNets)) { const s = pinOf.get(`${r}.${k}`); if (s) pinNet.set(s, n); }
  }
  if (schR) {
    // 基板に無い部品（または基板が無い）: 回路図の接続。名前は、同じネットに基板のピンがあれば基板の名前
    const schToPcb = new Map();
    for (const [s, n] of schR.pinNets) { const [r] = s.split('.'); if (fpByRef.has(r)) { const o = pinOf.get(s); if (o && pinNet.has(o) && !schToPcb.has(n)) schToPcb.set(n, pinNet.get(o)); } }
    for (const [s, n] of schR.pinNets) {
      const [r] = s.split('.');
      if (fpByRef.has(r)) continue;
      const o = pinOf.get(s);
      if (o) { pinNet.set(o, schToPcb.get(n) || n); fromSch++; }
    }
  }
  // 回路図と基板の接続の食い違い（同じネットか、の関係で比べる）
  let mismatches = 0;
  if (schR && pcbR) {
    const pcbPart = new Map(), schPart = new Map();
    for (const r of ordered) { const fp = fpByRef.get(r); if (fp && schR.components.has(r)) for (const k of Object.keys(fp.padNets)) pcbPart.set(`${r}.${k}`, fp.padNets[k]); }
    for (const [s, n] of schR.pinNets) if (pcbPart.has(s)) schPart.set(s, n);
    const sig = (m) => { const g = new Map(); for (const [s, n] of m) (g.get(n) || g.set(n, []).get(n)).push(s); return new Set([...g.values()].map((a) => a.sort().join(' '))); };
    const A = sig(pcbPart), B = sig(schPart);
    mismatches = [...A].filter((x) => !B.has(x)).length;
    if (mismatches) warnings.push(`回路図と基板の接続が ${mismatches} 本のネットで違います（基板の接続を使いました。KiCad で「回路図から基板を更新」してから書き出すと確実です）`);
  }
  const netPins = new Map();
  for (const [s, n] of pinNet) (netPins.get(n) || netPins.set(n, []).get(n)).push(s);
  const nets = [...netPins].map(([n, pins]) => ({ name: n, pins: pins.sort(natural) })).sort((a, b) => natural(a.name, b.name));
  const nc = schR ? [...schR.nc].map((s) => pinOf.get(s)).filter(Boolean) : [];

  // ---------- プロジェクト ----------
  const project = createProject(name, now);
  const spec = { title: name, summary: `KiCad から読み込み（${[pro && '.kicad_pro', schFiles.length && `.kicad_sch ${schFiles.length} 枚`, pcbFile && '.kicad_pcb'].filter(Boolean).join('・')}）`, requirements: [], parts, nets, nc, notes: [] };
  applySpec(project, spec, { now });
  delete project.ai; // AI の仕様としては扱わない
  for (const c of project.schematic.sheets[0].components) { const ci = compInfo.get(c.ref); if (ci?.dnp) c.props.dnp = true; }
  const nl = generateNetlist(project, { now: new Date(now).toISOString() });
  project.netlist = nl;
  const pcb = ensurePcb(project);
  if (pcbR) {
    const P = pcbR.pcb;
    Object.assign(pcb, { outline: P.outline, tracks: P.tracks, vias: P.vias, zones: P.zones, texts: P.texts, holes: P.holes, keepouts: P.keepouts });
    pcb.settings = { ...pcb.settings, ...P.settings };
    const compByRef = new Map(project.schematic.sheets[0].components.map((c) => [c.ref, c]));
    pcb.footprints = P.footprints.filter((f) => newRef.has(f.key)).map((f) => {
      const ref = newRef.get(f.key);
      const { libId, key, excludeBom, ...rest } = f;
      return { ...rest, id: newId('f'), ref, compId: compByRef.get(ref)?.id || null };
    });
    const partsById = new Map(project.library.parts.map((p) => [p.id, p]));
    const rep = importNetlist(pcb, nl, (c) => componentFootprint({ props: { footprint: c.footprint } }, partsById.get(c.partId)));
    // 取り込んだネットと KiCad のパッドのネットを比べる（パッドを読めなかった所以外は同じになるはず）
    let diff = 0;
    for (const f of pcb.footprints) {
      const k = P.footprints.find((x) => newRef.get(x.key) === f.ref);
      if (!k) continue;
      for (const [num, n] of Object.entries(k.padNets)) if ((f.padNets[num] || null) !== n) diff++;
    }
    if (diff) warnings.push(`基板のパッド ${diff} 個のネットが KiCad と違います（ピンとパッドの対応を確かめてください）`);
    if (rep.noFootprint.length) warnings.push(`フットプリントの無い部品: ${rep.noFootprint.join(', ')}`);
    // KiCad が塗ったベタ（filled_polygon）は、形を変えるまでそのまま使う（接続・DRC が KiCad と同じになる）
    const kk = kicadFillKey(pcb);
    for (const z of pcb.zones) if (z.kicadFill) z.kicadKey = kk;
    lines.push(`基板: ${(P.outline.w / 1e6).toFixed(1)} × ${(P.outline.h / 1e6).toFixed(1)} mm・${P.settings.layers} 層・部品 ${pcb.footprints.length}・配線 ${pcb.tracks.length}・ビア ${pcb.vias.length}・ベタ ${pcb.zones.length}・取付穴 ${pcb.holes.length}${pcb.keepouts.length ? `・禁止領域 ${pcb.keepouts.length}` : ''}`);
  }
  lines.unshift(`部品 ${parts.length}・ネット ${nets.length}${schR ? `・回路図 ${schR.sheets} 枚` : ''}${fromSch ? `（回路図だけの接続 ${fromSch} ピン）` : ''}`);
  if (noBom.length) warnings.push(`KiCad で「BOM から外す」にした部品（Pocket EDA では実装する部品として扱います。実装しないなら部品の「実装しない（DNP）」を付けてください）: ${noBom.join(', ')}`);
  if (renamed.length) warnings.push(`部品番号を付け直しました: ${renamed.slice(0, 12).map(([a, b]) => `${a}→${b}`).join('、')}${renamed.length > 12 ? ` ほか ${renamed.length - 12}` : ''}`);
  const generic = parts.filter((p) => (p.kind === 'ic' || p.kind === 'connector')).length;
  if (generic) lines.push(`汎用 IC・コネクタとして読んだ部品 ${generic}（ピンとパッドの対応は KiCad と同じ）`);
  project.kicadImport = { at: new Date(now).toISOString(), files: files.map((f) => f.name), origin: pcbR?.origin || null };
  return { project, report: { lines, warnings, approx, renamed, mismatches } };
}

/** 選んだファイル（File か {name, text}・zip）を {name, text} の一覧に */
export async function collectKicadFiles(list, unzip) {
  const out = [];
  for (const f of list) {
    const name = f.name || '';
    if (/\.zip$/i.test(name)) {
      const entries = await unzip(new Uint8Array(await f.arrayBuffer()));
      for (const e of entries) if (/\.(kicad_pro|kicad_sch|kicad_pcb|sch)$/i.test(e.name) && !/(^|\/)(\.|__MACOSX)/.test(e.name) && !/-backups\//.test(e.name)) out.push({ name: e.name, text: new TextDecoder().decode(e.data) });
    } else if (/\.(kicad_pro|kicad_sch|kicad_pcb|sch)$/i.test(name)) out.push({ name, text: typeof f.text === 'function' ? await f.text() : String(f.text) });
  }
  return out;
}
