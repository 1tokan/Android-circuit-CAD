// 電波の干渉の検査（ラジオ付きの基板）
//   ① 音楽再生などのクロック → ラジオ: クロックの倍音が、聞く周波数に重なるか。重なるとき、配線の結合でアンテナの線にどれだけ乗るか
//   ② ラジオ → 音: ラジオの線が音声の線にどれだけ乗るか。クロックどうしの差の周波数が、耳に聞こえる範囲に入るか
// 結合は、配線を電荷の並び（基準面の鏡像つき）とみなした 1 次の近似。平行な長い線では、よく使われる Lm ∝ ln(1+4h²/D²) の式と同じになる。
// 電波として回り込む分・ケーブル・IC の中・電源を通る分は計算しない（unchecked に書く）。
import { padPoint } from '../core/geom2d.js';
import { toMm } from '../pcb/model.js';
import { fpToBoard, padLayers } from '../pcb/model.js';
import { cachedFills, pointInPolyWithHoles } from '../pcb/zonefill.js';
import { PROFILES, WORST, kindOf } from '../sim/noise.js';
import { drcHash, drcRules } from './drc.js';
import { parseValue, railVoltage } from './signal.js';

const E0 = 8.854e-15; // F/mm
export const DEFAULT_RADIO = { fs: 48000, slot: 32, stations: '' };
export const radioSettings = (p) => ({ ...DEFAULT_RADIO, ...(p.board?.radio || {}) });

/** 受信する帯域。z: アンテナの線のインピーダンス（仮定）、sens: S/N 26dB になる入力（V）、bw: 受信の幅 */
export const BANDS = {
  LW: { name: '長波 LW', lo: 153e3, hi: 279e3, bw: 4e3, sens: 38e-6, z: (f) => 50 * 2 * Math.PI * f * 3e-4 },
  MW: { name: 'AM（中波）', lo: 531e3, hi: 1602e3, bw: 4e3, sens: 38e-6, z: (f) => 50 * 2 * Math.PI * f * 3e-4 },
  SW: { name: '短波 SW', lo: 2.3e6, hi: 26.1e6, bw: 4e3, sens: 38e-6, z: () => 1000 },
  FM: { name: 'FM', lo: 76e6, hi: 95e6, bw: 2e5, sens: 2.2e-6, z: () => 75 },
};

const fF = (f) => (f >= 1e6 ? `${+(f / 1e6).toFixed(3)}MHz` : `${+(f / 1e3).toFixed(1)}kHz`);
const fV = (v) => (v >= 1e-3 ? `${+(v * 1e3).toPrecision(2)}mV` : v >= 1e-6 ? `${+(v * 1e6).toPrecision(2)}µV` : v >= 1e-9 ? `${+(v * 1e9).toPrecision(2)}nV` : '1nV 未満');
export const dBuV = (v) => 20 * Math.log10(Math.max(v, 1e-12) / 1e-6);

/** 「FM 80.0, AM 954」→ [{ band, f, text }]。単位が無ければ FM は MHz、LW・AM は kHz、SW は 100 未満なら MHz */
export function parseStations(text) {
  const out = [], bad = [];
  for (const w of String(text || '').split(/[,、\n]+/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^(FM|AM|MW|SW|LW)?\s*([\d.]+)\s*(k|M)?(?:Hz)?$/i.exec(w), n = m ? Number(m[2]) : NaN;
    if (!m || !(n > 0)) { bad.push(w); continue; }
    let b = (m[1] || '').toUpperCase().replace('AM', 'MW'); const u = m[3] && (/M/.test(m[3]) ? 1e6 : 1e3);
    if (!b) b = Object.keys(BANDS).find((k) => (u ? [u] : [1e3, 1e6]).some((q) => n * q >= BANDS[k].lo && n * q <= BANDS[k].hi)) || '';
    const f = n * (u || (b === 'FM' || (b === 'SW' && n < 100) ? 1e6 : 1e3));
    if (!b || !(f >= BANDS[b].lo && f <= BANDS[b].hi)) bad.push(w); else out.push({ band: b, f, text: `${b === 'MW' ? 'AM' : b} ${fF(f)}` });
  }
  return { list: out, bad };
}

// ---------------- 部品 ----------------
const text = (c) => `${c.value || ''} ${c.mpn || ''}`;
const RADIO_IC = /SI47\d\d/i;
/** 名前から音声・クロックの線を見分ける */
const CLOCK = [
  [/BCL?K|DCLK|BITCLK/i, 'bck'], [/LRC(L?K)?|DFS|(^|_)WS($|_)|WCLK/i, 'lrck'], [/RCLK/i, 'rclk'], [/MCLK/i, 'mclk'], [/I2S.*(DATA|DIN|DOUT|SD)|DOUT|SDATA/i, 'data'],
];
const AUDIO = /DAC_?OUT|LINE_?[LR]|(^|_)(HP|AMP|SPK)_?(IN|OUT)?_?[LR]($|[+-])|AOUT/i;

/** 音の出どころになる周波数の一覧 [{ name, f, tol（±割合）, nets, A（振れ幅 V）, tr（立ち上がり s）, data, why, unknown }] */
export function clockSources(p, set = radioSettings(p)) {
  const nl = p.netlist, out = [], bck = set.fs * set.slot * 2, F = { bck, lrck: set.fs, rclk: 32000, mclk: set.fs * 256, data: bck };
  const LABEL = { bck: 'I2S のビットクロック', lrck: 'I2S の左右の切り替え', rclk: 'ラジオの基準クロック', mclk: 'I2S のマスタークロック', data: 'I2S のデータ' };
  const radioRefs = new Set(nl.components.filter((c) => RADIO_IC.test(text(c))).map((c) => c.ref));
  for (const n of nl.nets) {
    const hit = CLOCK.find(([re]) => re.test(n.name)); if (!hit || n.nodes.length < 2) continue;
    const k = hit[1]; if (k === 'rclk' && !n.nodes.some((x) => radioRefs.has(x.ref))) continue;
    const radio = n.nodes.some((x) => radioRefs.has(x.ref));
    out.push({ name: `${radio && k !== 'rclk' ? 'ラジオ側の ' : k === 'rclk' ? '' : '音楽側の '}${LABEL[k]} ${n.name}`, f: F[k], tol: 0, nets: [n.name], A: 3.3, tr: 3e-9, data: k === 'data', radio });
  }
  const pins = (c, re) => [...new Set(c.pins.filter((q) => q.net && re.test(q.name)).map((q) => q.net))];
  for (const c of nl.components) {
    if (/PAM890[18]/i.test(text(c))) {
      const vdd = railVoltage(c.pins.find((q) => /PVDD/i.test(q.name))?.net) || 5;
      out.push({ name: `${c.ref}（${c.value}）の負電圧を作る回路`, f: 1.5e6, tol: 0.2, nets: pins(c, /^CAP[+-]$/i), A: vdd / 2, tr: 1e-8, why: 'データシートで 1.2〜1.8MHz。水晶に合っていないので、どこに出るかは 1 台ごと・温度で変わる' });
    }
    if (/ESP32/i.test(text(c))) for (const [f, t] of [[40e6, '水晶'], [80e6, '周辺回路のクロック']]) out.push({ name: `${c.ref}（${c.value}）の${t}`, f, tol: 0, nets: [], A: 3.3, tr: 1e-9, unknown: true });
  }
  for (const [name, s] of Object.entries(p.sim?.review?.supply || {})) {
    if (!(s.noise > 0) || kindOf(s) === WORST) continue;
    const src = [...(p.sim.sources || [])].find((x) => x.name === name), net = nl.nets.find((n) => /^VBUS$/i.test(n.name))?.name || src?.pos;
    out.push({ name: `USB の電源（${PROFILES[kindOf(s)].name}）の切り替え`, f: PROFILES[kindOf(s)].fsw, tol: 0.12, nets: net ? [net] : [], A: s.noise, tr: 1e-8, why: '周波数は電源しだい。実物で変わる' });
  }
  return out;
}

/** 方形波の n 番目の成分（実効値）。デューティのずれを見込み、偶数番目も同じ包絡線で見る */
export function harmonicV(s, f, bw = 4e3) {
  const edge = Math.min(1, 1 / (Math.PI * f * s.tr)), x = Math.PI * f / s.f;
  if (s.data) return (s.A / 2) * Math.sqrt((2 * Math.min(bw, s.f)) / s.f) * Math.min(1, 1 / x) * edge; // でたらめな並び: 広がった成分のうち受信の幅に入る分
  return ((2 * s.A) / Math.PI / Math.max(1, f / s.f)) * edge / Math.SQRT2;
}
/** 範囲 [lo, hi] に入る倍音 [{ n, f, w }]。w は周波数のあいまいさ（±Hz） */
export function harmonicsIn(s, lo, hi, limit = 2000) {
  const out = [];
  for (let n = Math.max(1, Math.ceil(lo / (s.f * (1 + s.tol)))); n * s.f * (1 - s.tol) <= hi && out.length < limit; n++) out.push({ n, f: Math.min(hi, Math.max(lo, n * s.f)), w: n * s.f * s.tol });
  return out;
}

// ---------------- 配線の結合 ----------------
/** 層の、基準面（信号の線が無い GND の層）からの高さ mm。無ければ planes = false */
export function layerHeights(p, pcb) {
  const N = pcb.settings?.layers || 2, T = p.board?.fab?.thicknessMm || 1.6, names = N >= 4 ? ['F.Cu', ...Array.from({ length: N - 2 }, (_, i) => `In${i + 1}.Cu`), 'B.Cu'] : ['F.Cu', 'B.Cu'];
  const pp = 0.2, z = new Map(names.map((l, i) => [l, N < 4 ? (i ? T : 0) : i === 0 ? 0 : i === N - 1 ? T : pp + ((T - 2 * pp) * (i - 1)) / (N - 3)]));
  const used = new Set(pcb.tracks.filter((t) => names.includes(t.layer)).map((t) => t.layer));
  const planes = names.filter((l) => !used.has(l) && pcb.zones.some((q) => q.layer === l && /GND/i.test(q.net || '')));
  return { names, z, planes };
}

/** ネットの導体を、細かい点（中心・長さ・幅・層）に分ける */
function bitsOf(pcb, nets, H, step) {
  const out = [], S = new Set(nets);
  const put = (a, b, w, layer) => { const L = Math.hypot(a.x - b.x, a.y - b.y), n = Math.max(1, Math.ceil(L / step)); if (!(L > 0)) return; for (let i = 0; i < n; i++) { const t = (i + 0.5) / n; out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, len: L / n, w, layer }); } };
  for (const t of pcb.tracks) if (S.has(t.net) && H.z.has(t.layer)) put({ x: toMm(t.a.x), y: toMm(t.a.y) }, { x: toMm(t.b.x), y: toMm(t.b.y) }, toMm(t.width), t.layer);
  for (const f of pcb.footprints) for (const q of f.fpDef?.pads || []) {
    if (!S.has(f.padNets?.[q.num])) continue;
    const long = q.w >= q.h, h = Math.max(q.w, q.h) / 2, l0 = padPoint(q, long ? -h : 0, long ? 0 : -h), l1 = padPoint(q, long ? h : 0, long ? 0 : h), a = fpToBoard(f, l0.x, l0.y), b = fpToBoard(f, l1.x, l1.y);
    for (const l of q.type === 'smd' ? padLayers(f, q) : H.names.filter((x) => !H.planes.includes(x))) put(a, b, Math.min(q.w, q.h), l);
  }
  return out;
}

const CELL = 0.25; // GND があるかを覚えておくマス（mm）
const covers = new WeakMap(); // ベタの塗り → 覚えたもの
/** 点の真上・真下の層に GND のベタが塗られているか: (層, x, y) → true/false */
function gndCover(p, pcb) {
  const { fills } = cachedFills(pcb, drcRules(p));
  let c = covers.get(fills);
  if (!c) { c = { memo: new Map(), polys: new Map() }; for (const z of pcb.zones) if (/GND/i.test(z.net || '')) c.polys.set(z.layer, [...(c.polys.get(z.layer) || []), ...(fills.get(z.id)?.polygons || [])]); covers.set(fills, c); }
  return (layer, x, y) => {
    const list = c.polys.get(layer); if (!list) return false;
    const i = Math.floor(x / CELL), j = Math.floor(y / CELL), k = `${layer}:${i}:${j}`;
    if (!c.memo.has(k)) c.memo.set(k, list.some((q) => pointInPolyWithHoles({ x: (i + 0.5) * CELL, y: (j + 0.5) * CELL }, q)));
    return c.memo.get(k);
  };
}

/**
 * 2 組のネットの間の容量（F）と、いちばん効いている所（mm）。
 * 基準面は、信号の線が無い GND の層（全面にあるとみなす）と、線の各点の真上・真下に実際に塗られている GND
 * （裏面や内層の、配線の間を埋めた GND）のうち近い方。2 つの線の基準面が違うときは、よく効く方で見る。
 * 同じ層の GND は数えない（大きめの見積もり）。全面の層にあるアンテナのまわりなどの抜けは、小さいとみて数えない
 */
export function mutualC(p, pcb, netsA, netsB, step = 0.25) {
  const H = layerHeights(p, pcb), A = bitsOf(pcb, netsA, H, step), B = bitsOf(pcb, netsB, H, step), er = 4.4;
  const gnd = gndCover(p, pcb);
  for (const b of [...A, ...B]) { b.gnd = H.names.filter((l) => l !== b.layer && (H.planes.includes(l) || gnd(l, b.x, b.y))); b.ref = b.gnd.reduce((a, q) => (a === null || Math.abs(H.z.get(q) - H.z.get(b.layer)) < Math.abs(H.z.get(a) - H.z.get(b.layer)) ? q : a), null); }
  const outer = (l) => l === 'F.Cu' || l === 'B.Cu', eps = (l) => (outer(l) ? (er + 1) / 2 : er);
  const c1 = (b) => { const r = b.ref, h = r ? Math.abs(H.z.get(b.layer) - H.z.get(r)) : 10; return (2 * Math.PI * E0 * eps(b.layer)) / Math.log(Math.max(1.5, (5.98 * h) / (0.8 * b.w + 0.035))); };
  let C = 0, top = 0, at = null;
  for (const b of B) {
    let s = 0; const cb = c1(b) * b.len, zb = H.z.get(b.layer), pz = b.ref ? H.z.get(b.ref) : zb + 10;
    for (const a of A) {
      const za = H.z.get(a.layer); if (b.gnd.some((q) => (H.z.get(q) - za) * (H.z.get(q) - zb) < 0 && a.gnd.includes(q))) continue; // 両方の間に GND がある
      const d2 = (a.x - b.x) ** 2 + (a.y - b.y) ** 2, near = Math.hypot((a.w + b.w) / 4, 0.05), r = Math.sqrt(d2 + (za - zb) ** 2 + near * near * 0.25), pa = a.ref ? H.z.get(a.ref) : pz, im = Math.sqrt(d2 + Math.min(Math.abs(za + zb - 2 * pz), Math.abs(za + zb - 2 * pa)) ** 2);
      if (im > r) s += (c1(a) * a.len * (1 / r - 1 / im)) / (4 * Math.PI * E0 * Math.sqrt(eps(a.layer) * eps(b.layer)));
    }
    s *= cb; C += s; if (s > top) { top = s; at = { x: b.x, y: b.y }; }
  }
  return { C, at, planes: H.planes, found: A.length > 0 && B.length > 0 };
}

// ---------------- 検査 ----------------
export const radioHash = (p, pcb) => `${drcHash(p, pcb)}|${p.netlist?.sourceHash || ''}|${JSON.stringify(radioSettings(p))}|${JSON.stringify(p.sim?.review?.supply || {})}`;
export function radioStatus(p, pcb) { const r = p.checks?.rf; return !r ? 'none' : r.hash === radioHash(p, pcb) ? 'current' : 'stale'; }

export function runRadio(p, pcb) {
  const issues = [], checked = [], add = (level, rule, message, refs = [], at = null) => issues.push({ level, rule, message, refs, at });
  const done = (o = {}) => ({ issues, checked, bands: [], stations: [], toAudio: [], unchecked: UNCHECKED, ...o, hash: radioHash(p, pcb), ranAt: Date.now(),
    summary: { errors: issues.filter((i) => i.level === 'error').length, warnings: issues.filter((i) => i.level === 'warning').length, infos: issues.filter((i) => i.level === 'info').length } });
  const nl = p.netlist; if (!nl?.components?.length) { add('warning', 'rf', 'ネットリストがありません（回路図から作ってください）'); return done(); }
  const ic = nl.components.find((c) => RADIO_IC.test(text(c)));
  if (!ic) { add('info', 'rf', 'ラジオの受信 IC（Si47xx）が見つからないので、検査していません'); return done(); }
  const set = radioSettings(p), src = clockSources(p, set), pinNet = (re) => ic.pins.find((q) => q.net && re.test(q.name))?.net;
  // アンテナの線: FMI・AMI と、そこからコンデンサ・コイル・抵抗・コネクタでつながる先
  const ant = new Set([pinNet(/FMI/i), pinNet(/AMI/i)].filter(Boolean));
  for (let k = 0; k < 2; k++) for (const c of nl.components) if (/^[CLR]\d|^FB\d/.test(c.ref) && !c.dnp && c.pins.some((q) => ant.has(q.net))) for (const q of c.pins) if (q.net && !/GND/i.test(q.net) && !/^\+|VBUS|VDD/i.test(q.net)) ant.add(q.net);
  const laid = !!pcb?.tracks?.length;
  for (const s of src) { const m = laid && s.nets.length ? mutualC(p, pcb, s.nets, [...ant]) : null; s.C = m?.found ? m.C : null; s.at = m?.at || null; }
  const level = (s, b, f) => (s.C == null ? null : 2 * Math.PI * f * s.C * b.z(f) * harmonicV(s, f, b.bw));
  const want = (v) => Math.ceil(dBuV(v) + 26); // S/N 26dB に要る局の強さ

  // ① 帯域ごと
  const bands = Object.entries(BANDS).map(([id, b]) => {
    const rows = src.map((s) => {
      const hs = s.data ? [{ n: 0, f: b.lo, w: b.hi - b.lo }] : harmonicsIn(s, b.lo, b.hi); if (!hs.length) return null;
      if (s.data) hs.push({ n: 0, f: b.hi, w: 0 });
      const v = hs.map((h) => level(s, b, h.f)), i = v[0] == null ? 0 : v.reduce((k, x, j) => (x > v[k] ? j : k), 0);
      return { name: s.name, count: s.data ? null : hs.length, f: hs[i].f, w: hs[i].w, v: v[i], unknown: s.C == null, at: s.at, freqs: hs.map((h, j) => [h.f, v[j]]).filter((_, j) => j % Math.ceil(hs.length / 60) === 0), data: !!s.data, tol: s.tol, why: s.why };
    }).filter(Boolean).sort((x, y) => (y.v ?? -1) - (x.v ?? -1));
    return { id, name: b.name, lo: b.lo, hi: b.hi, sens: b.sens, rows };
  });
  for (const b of bands) {
    const l = b.rows.filter((r) => r.v != null && r.v >= b.sens / 3), r = l[0], un = b.rows.filter((x) => x.unknown);
    if (r) {
      const where = r.data ? '帯域の全体に薄く広がる' : r.tol ? `${fF(Math.max(b.lo, r.f - r.w))}〜${fF(Math.min(b.hi, r.f + r.w))} のどこか` : `${r.freqs.slice(0, 5).map(([q]) => fF(q)).join('・')}${r.count > 5 ? ` など ${r.count} か所` : ''}`;
      add(r.v >= b.sens ? 'warning' : 'info', 'rf_band', `${b.name}: いちばん強いのは ${r.name}（${where}）で、アンテナの線に ${fV(r.v)}（${dBuV(r.v).toFixed(0)}dBµV）ほど。重なった局は、受信の強さがおよそ ${want(r.v)}dBµV 以上でないと雑音が目立ちます${l.length > 1 ? `。ほかに ${l.slice(1).map((x) => `${x.name} ${fV(x.v)}`).join('、')}` : ''}`, [ic.ref], r.at);
    }
    if (un.length) add('info', 'rf_band', `${b.name}: ${un.map((x) => x.name).join('・')} の倍音が ${[...new Set(un.flatMap((x) => x.freqs.map(([q]) => fF(q))))].join('・')} にちょうど重なります。強さは計算できないので、実機で確かめてください`, un.length ? [ic.ref] : []);
  }
  // 聞く局
  const st = parseStations(set.stations); for (const w of st.bad) add('info', 'rf_station', `聞く局「${w}」を読めません（例: FM 80.0, AM 954）`);
  const stations = st.list.map((q) => {
    const b = BANDS[q.band], hit = [];
    for (const s of src) {
      if (s.data) { hit.push({ name: s.name, v: level(s, b, q.f), off: null }); continue; }
      const n = Math.max(1, Math.round(q.f / s.f)), off = n * s.f - q.f;
      if (Math.abs(off) <= b.bw / 2 + n * s.f * s.tol) hit.push({ name: s.name, v: level(s, b, q.f), off, maybe: s.tol > 0, unknown: s.C == null });
    }
    const sum = Math.sqrt(hit.reduce((a, h) => a + (h.v || 0) ** 2, 0)), near = hit.filter((h) => h.unknown || h.v == null || h.v >= b.sens / 3).sort((x, y) => (y.v ?? -1) - (x.v ?? -1));
    const lv = sum >= b.sens ? 'warning' : near.length ? 'info' : 'ok';
    if (near.length) add(lv === 'ok' ? 'info' : lv, 'rf_station', `${q.text}: ${near.map((h) => `${h.name} ${h.off == null ? 'の広がった成分' : h.maybe ? 'の倍音（重なるかは実物しだい）' : Math.abs(h.off) < 1 ? 'の倍音（ちょうど重なる）' : `の倍音（${fF(Math.abs(h.off))} 離れて入る）`}${h.unknown ? '強さ不明' : ` ${fV(h.v)}`}`).join('、')}。計算できた分は合わせて ${fV(sum)}で、受信の強さがおよそ ${want(sum)}dBµV 以上あれば目立ちません${near.some((h) => h.unknown) ? '（強さ不明の分は別。実機で確かめてください）' : ''}`, [ic.ref]);
    return { ...q, v: sum, need: want(sum), near: near.length, unknown: near.some((h) => h.unknown), status: lv };
  });
  checked.push({ id: 'rf_band', label: `クロックの倍音がラジオの帯域に入るか、配線の結合でどれだけ乗るか（出どころ ${src.length}・アンテナの線 ${[...ant].join('・')}）` });
  checked.push({ id: 'rf_station', label: stations.length ? `聞く局 ${stations.length} 局との重なり` : '聞く局との重なり（局が未登録。つまみのボタンで登録できます）' });

  // ② ラジオ → 音
  const gndC = (n) => nl.components.filter((c) => /^C\d/.test(c.ref) && !c.dnp && c.pins.some((q) => q.net === n) && c.pins.some((q) => /GND/i.test(q.net || ''))).reduce((a, c) => a + (parseValue(c.value) || 0), 0); // GND へのコンデンサ
  const audio = nl.nets.map((n) => n.name).filter((n) => AUDIO.test(n)), toAudio = [];
  for (const s of src.filter((x) => x.radio && x.nets.length)) {
    if (!laid || !audio.length) break;
    const hp = audio.map((n) => { const m = mutualC(p, pcb, s.nets, [n]), f = s.data ? s.f / 2 : s.f, z0 = /^(HP|AMP|SPK)_?(OUT)?_?[LR]$/i.test(n) ? 1 : /DAC|AOUT/i.test(n) ? 100 : 1e4, z = 1 / Math.hypot(1 / z0, 2 * Math.PI * f * (gndC(n) + 5e-12)); return { net: n, v: m.found ? 2 * Math.PI * f * m.C * z * harmonicV(s, f, 2e4) : 0, at: m.at }; }).sort((a, b) => b.v - a.v)[0];
    toAudio.push({ name: s.name, f: s.f, ...hp });
    if (hp.v > 1e-3) add('warning', 'rf_audio', `${s.name} が音声の線 ${hp.net} に ${fV(hp.v)} ほど乗ります（${fF(s.f)}。耳には聞こえない高さですが、アンプの中で音に化けることがあります）`, [ic.ref], hp.at);
  }
  const fixed = [...new Set(src.filter((s) => !s.tol && !s.unknown && !s.data).map((s) => s.f))], beats = new Set();
  for (const a of fixed) for (const b of fixed) if (a < b) for (let m = 1; m <= 3; m++) for (let n = 1; n <= 3; n++) { const d = Math.abs(m * a - n * b); if (d >= 20 && d <= 2e4) beats.add(d); }
  if (beats.size) add('info', 'rf_beat', `クロックどうしの差が ${[...beats].sort((x, y) => x - y).map(fF).join('・')} になります。アンプや DAC の中で混ざると、細い高い音になり得ます（混ざる量は計算していません）`, [ic.ref]);
  checked.push({ id: 'rf_audio', label: `ラジオの線から音声の線への結合（${audio.length} 本）` }, { id: 'rf_beat', label: 'クロックどうしの差が聞こえる範囲に入るか' });

  // ③ 受信 IC の設計資料（AN383）の決まり
  const dclk = pinNet(/DCLK/i);
  if (dclk) {
    const ohm = (c) => { const m = /^([\d.]+)\s*([kKmM]?)/.exec(c.value || ''); return m ? Number(m[1]) * (/k/i.test(m[2]) ? 1e3 : 1) : NaN; };
    const ok = nl.components.some((c) => /^R\d/.test(c.ref) && !c.dnp && c.pins.some((q) => q.net === dclk) && !c.pins.some((q) => /GND|^\+/.test(q.net || '')) && ohm(c) >= 25 && ohm(c) <= 2000);
    if (!ok) add('warning', 'rf_rule', `${ic.ref} のデジタル音声のクロック（${dclk}）に直列の抵抗がありません。同じ系列（Si47xx）の設計資料 AN383 は、デジタル音声を使うとき、クロックの雑音を減らすため 25Ω〜2kΩ を直列に入れることを必須としています`, [ic.ref]);
    checked.push({ id: 'rf_rule', label: '受信 IC の設計資料（AN383）: デジタル音声のクロックの直列抵抗' });
  }
  const worst = (k) => Math.max(0, ...k), bad = issues.some((i) => i.rule === 'rf_audio');
  const verdict = { toAudio: bad ? 'warning' : 'ok', toAudioV: worst(toAudio.map((a) => a.v)), toRadio: bands.filter((b) => b.rows.some((r) => r.v >= b.sens)).map((b) => b.name) };
  if (!laid) add('info', 'rf', 'PCB の配線が無いので、乗る量は計算していません（周波数の重なりだけ）');
  else if (!pcb.zones.some((z) => /GND/i.test(z.net || ''))) add('info', 'rf', 'GND のベタが無いので、結合は大きめに見積もっています');
  for (const c of checked) c.count = issues.filter((i) => i.level !== 'info' && i.rule === c.id).length;
  return done({ bands, stations, toAudio, verdict, laid, ic: ic.ref });
}

export const UNCHECKED = [
  '電波として空中を回り込む分（基板・USB やイヤホンのケーブル・スマホ本体からの放射）。実物ではこちらが大きいことが多い',
  'ESP32 などの IC・モジュールの中のクロックの強さ、電源を通って伝わる分',
  '放送局・スマホの Wi-Fi などの強い電波が、イヤホンの線から音の回路に入る分',
  '基準の GND の面の抜け（アンテナの端子のまわりなど。面が続いているとみなす）、同じ層の GND が間に入る効果',
  'アンテナの線のインピーダンス（FM 75Ω・短波 1kΩ・AM は同調した 300µH・Q50 と仮定）、長波・短波の感度（AM と同じと仮定）、クロックの立ち上がり 3ns、DAC の出口 100Ω の仮定（乗る量は桁の見当）',
];
