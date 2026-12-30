// 「動かして試す」の画面: 回路が動き続け、触れて切り替え・値の変更・描き足しができる。
// 色 = 電圧（緑 +・灰 0・赤 −）、黄の点 = 電流。計算は bench.js / live.js。
import { flatSheet } from '../schematic/sheets.js';
import { esc } from '../core/util.js';
import { face, iconBtn } from '../ui/icons.js';
import { getSymbol, kindInfo } from '../schematic/symbols.js';
import { addComponent, addWirePath, cleanupWires, moveSelection, rotateSelection, mirrorSelection, deleteSelection, snapTarget, routeL } from '../schematic/model.js';
import { distToSegment } from '../schematic/geom.js';
import { Bench, sourceText, EXAMPLES, apply, danger, drawTwo, emptyBench, exampleBench, isTwo } from './bench.js';
import { autoTime } from './live.js';
import { inputsOf, placesOf, reviewLines, runReview } from './review.js';
import { PHONE_USB } from './supply.js';
import { PROFILES, WORST, kindOf, noiseAt, noiseLines } from './noise.js';
import { BenchLog, logChanges, partState, waveStats } from './benchlog.js';
import { builtinChoices } from './models.js';
import { sourceFromSpice, sourceToSpice } from './waveform.js';
import { formatValue, parseValue, spiceNum } from './units.js';
import { nominalOf, writeDeckValues } from './own.js';
import { E12 } from './lab.js';

// 道具: [ボタンの名前, 種類, 値, 設定]
const TOOLS = [
  ['線', 'wire'], ['抵抗', 'resistor', '1k'], ['コンデンサ', 'capacitor', '10u'], ['コイル', 'inductor', '10m'], ['GND', 'gnd'],
  ['直流', 'vdc', 'DC 5'], ['交流', 'vac', 'SIN(0 5 50)'], ['方形波', 'vac', 'PULSE(0 5 0 1u 1u 0.5m 1m)'], ['スイッチ', 'switch', 'SW_Push'], ['押しボタン', 'switch', 'SW_Push', { push: true }],
  ['可変抵抗', 'pot', '10k'], ['ダイオード', 'diode', '1N4148W'], ['LED', 'led', 'Red'], ['ツェナー', 'zener', 'BZT52C5V1'], ['電解', 'electrolytic', '100u'],
  ['NPN', 'npn', 'MMBT3904'], ['PNP', 'pnp', 'MMBT3906'], ['Nch', 'nmos', 'AO3400A'], ['Pch', 'pmos', 'AO3401A'], ['オペアンプ', 'opamp', 'NE5532'],
  ['レギュレータ', 'regulator', 'L7805'], ['トランス', 'transformer', '100V:12V'], ['ブリッジ', 'bridge', 'MB10S'], ['ショットキー', 'schottky', 'SS34'], ['電流源', 'isrc', 'DC 10m'], ['フォトカプラ', 'optocoupler', 'PC817'],
];
const UNIT = { resistor: 'Ω', pot: 'Ω', capacitor: 'F', electrolytic: 'F', inductor: 'H' };
const CHOICES = { regulator: ['AMS1117-3.3', 'AMS1117-5.0', 'L7805', 'L7809', 'L7812', 'L7815'], transformer: ['100V:6V', '100V:9V', '100V:12V', '100V:18V', '100V:24V', '1:1'], led: ['Red', 'Yellow', 'Green', 'Blue', 'White'] };
const LED = { red: '255,70,60', yellow: '255,210,60', green: '80,255,120', blue: '90,150,255', white: '240,245,255' };
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const near12 = (v) => { const d = Math.floor(Math.log10(v)); let best = 1; for (const k of [-1, 0, 1]) for (const m of E12) { const x = m * 10 ** (d + k); if (Math.abs(Math.log(x / v)) < Math.abs(Math.log(best / v)) || best === 1) best = x; } return best; };

export function createBenchView(ctx) {
  const st = { mode: '', bench: null, run: true, speed: 0, flow: 1, tool: null, sel: null, cam: null, undo: [], raf: 0, last: 0, scopes: [], phase: new Map(), vmax: 1, imax: 1e-3, avg: new Map(), lag: 1, ghost: null, ptr: new Map(), sheet: 0, dirty: false, saveT: 0 };
  const $ = (q) => ctx.root.querySelector(q);
  const P = () => st.bench.project, sheet = () => P().schematic.sheets[st.sheet], canEdit = () => !st.bench.deck, canDraw = () => canEdit() && !st.bench.flat;
  let cv, g, sc, sg, dpr = 1;

  // ---------------- 開く ----------------
  async function open(mode) {
    const p = ctx.getProject(), has = !!(p?.sim?.useDeck || p?.schematic.sheets.some((s) => s.components.length));
    st.speed = 0; st.flow = 1; st.run = true;
    await load(mode || (has ? 'current' : 'free'));
  }
  async function load(mode, id) {
    st.mode = mode; st.undo = []; st.sel = null; st.tool = null; st.sheet = 0; st.dirty = false;
    let proj;
    if (mode === 'free') {
      const saved = id ? null : await ctx.getSetting?.('bench.free', null);
      if (id === 'empty') proj = emptyBench();
      else if (id) { proj = exampleBench(id); } else if (saved?.schematic) { proj = emptyBench(); proj.schematic = saved.schematic; proj.sim = saved.sim; } else proj = exampleBench('rlc');
      st.note = id && id !== 'empty' ? EXAMPLES.find((e) => e.id === id).note : '';
      if (id) save(proj);
    } else {
      proj = structuredClone(ctx.getProject()); proj.sim = { models: {}, sources: [], ...proj.sim }; st.note = '';
      if (!proj.sim.useDeck && proj.sim.sources.length) proj.sim.sources = proj.sim.sources.map((s) => ({ ...s }));
    }
    st.speed = Math.log10(proj.sim.speed || 1); st.pick = null; st.report = null; st.reviewing = false;
    if (mode === 'current') await recall(proj);
    st.review = { roles: {}, limit: {}, outs: [], ...proj.sim.review }; proj.sim.review = st.review;
    if (!proj.sim.useDeck) for (const s of proj.schematic.sheets) cleanupWires(s);
    // ラベルだけでつないだ図は、線が無くて流れが見えないので、つながりの図で見せる
    const s0 = flatSheet(proj), real = s0.components.filter((c) => !kindInfo(c.kind)?.power).length;
    st.bench = new Bench(proj, { flat: mode === 'current' && !proj.sim.useDeck && s0.wires.length < real / 2 });
    st.scopes = [];
    render(); restart(); defaultScopes(); fitView(false); loop();
  }
  // 指定した場所は、元の回路に書き込まずに端末へ覚えておく（回路・ファイルごと）
  const placeKey = (p) => `bench.places:${p.id || p.name}${p.sim.useDeck ? `:${p.sim.deckName}` : ''}`;
  async function recall(proj) {
    const k = await ctx.getSetting?.(placeKey(proj), null); if (!k) return;
    proj.sim.review = k.review;
    if (proj.sim.useDeck) proj.sim.benchSources = k.sources; else proj.sim.sources = [...proj.sim.sources.map((s) => k.sources.find((x) => x.name === s.name && x.pos === s.pos) || s), ...k.sources.filter((x) => x.at && !proj.sim.sources.some((s) => s.name === x.name) && proj.schematic.sheets.some((q) => q.components.some((c) => c.id === x.at.compId)))];
  }
  function save(proj = P()) {
    if (st.mode === 'current') { const s = proj.sim; ctx.setSetting?.(placeKey(proj), structuredClone({ review: s.review, sources: (s.useDeck ? s.benchSources : s.sources) || [] })); return; }
    clearTimeout(st.saveT);
    const data = { schematic: proj.schematic, sim: proj.sim };
    st.saveT = setTimeout(() => ctx.setSetting?.('bench.free', structuredClone(data)), 400);
  }

  function restart() {
    const b = st.bench; b.build({ reset: true });
    st.avg.clear(); st.phase.clear(); st.vmax = 1; st.imax = 1e-3; for (const s of st.scopes) s.t = [], s.v = [], s.i = [];
    st.log = new BenchLog(); st.parts = extParts(); st.wires = wireKey(); st.warned = new Map(); st.lastErr = ''; st.logAt = 0; logError(); if (b.live) record();
    timing(); banner();
  }

  // ---------------- 記録 ----------------
  const now = () => st.bench.live?.t ?? st.log.t[st.log.t.length - 1] ?? 0;
  /** 部品と、線につないだ電源の今の値 */
  function extParts() {
    const m = partState(st.bench.drawing), sim = P().sim;
    for (const e of st.bench.elements || []) if ((sim.benchSources || []).some((x) => x.name === e.name) || (!st.bench.deck && (sim.sources || []).some((x) => x.name === e.name))) m.set(`src:${e.name}`, { name: e.name, text: sourceText(e) + (!e.wave && st.review.supply?.[e.name]?.noise > 0 ? `＋ノイズ ${formatValue(st.review.supply[e.name].noise, 'V')}` : '') });
    return m;
  }
  const wireKey = () => (st.bench.deck ? '' : JSON.stringify(P().schematic.sheets.map((s) => s.wires.map((w) => [w.a, w.b]))));
  function logEdit() {
    if (st.bench.error && !st.bench.elements) return void logError();
    const b = extParts(), w = wireKey(), t = now();
    if (!logChanges(st.log, t, st.parts, b) && w !== st.wires) st.log.event(t, '線か配置を変えた', 'wire');
    st.parts = b; st.wires = w; st.log.cut(t); logError();
  }
  function logError() { const e = st.bench.error || st.bench.live?.error || ''; if (e && e !== st.lastErr) st.log.event(now(), `エラー: ${e}`); st.lastErr = e; }
  /** 記録する列。図に出ている端子の電圧と、部品の電流・電力 */
  function logCols() {
    const b = st.bench, d = b.drawing; if (d.logCols) return d.logCols;
    const nodes = new Map(), parts = []; for (const p of d.parts) { if (p.power || !p.idx) continue; p.pins.forEach((q, k) => { if (p.idx[k] > 0) nodes.set(p.idx[k], `V(${nodeName(q.node)})`); }); if (p.els?.length) parts.push([p, p.pins.length === 2 ? null : p.pins.map((q) => `I(${p.ref}:${q.name && q.name !== '~' ? q.name : q.num})`)]); }
    return (d.logCols = { nodes: [...nodes], parts });
  }
  function record() {
    const b = st.bench, L = b.live; if (!st.log.wants(L.t)) return;
    const { nodes, parts } = logCols(), row = nodes.map(([i, n]) => [n, b.v(i)]);
    for (const [p, names] of parts) { const r = b.read(p); if (names) names.forEach((n, k) => row.push([n, r.I[k]])); else row.push([`I(${p.ref})`, r.i]); row.push([`P(${p.ref})`, r.P]); }
    st.log.add(L.t, row);
  }
  function logText() {
    const b = st.bench;
    return st.log.text({ app: ctx.version, name: b.deck ? P().sim.deckName || 'ネットリスト' : P().name, parts: [...extParts().values()].map((x) => `${x.name}  ${x.text}`), notes: b.warnings, review: st.report && [st.report.old ? '（この後に回路か場所を変えています）' : '', ...reviewLines(st.report)].filter(Boolean), error: b.error || b.live?.error || '' });
  }
  async function saveLog(kind) {
    if (!st.log.t.length && kind === 'csv') { ctx.toast('まだ記録がありません。「動かす」を押してください', true); return; }
    if (kind === 'copy') { try { await navigator.clipboard.writeText(logText()); ctx.toast('ログをコピーしました'); } catch { ctx.toast('コピーできませんでした。「文章で保存」を使ってください', true); } return; }
    const d = new Date(), z = (n) => String(n).padStart(2, '0'), base = `pocketeda-run-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
    if (kind === 'csv') await ctx.download(`${base}.csv`, st.log.csv(), 'text/csv'); else await ctx.download(`${base}.txt`, logText());
  }

  function timing() {
    const b = st.bench; if (!b.elements) return;
    // 電源ノイズだけを見るときは、切り替えの波が 4 個入る時間にし、ひげも描ける細かさで計算する
    const only = st.review.play?.startsWith('noise:') && st.review.supply?.[st.review.play.slice(6)], fsw = only && kindOf(only) !== WORST && PROFILES[kindOf(only)].fsw;
    const a = fsw ? { T: 4 / fsw, fast: 0.25 / fsw } : autoTime(b.playing().elements); st.T = a.T; st.rate = a.T * 10 ** st.speed;
    b.setStep(Math.min((a.fast || a.T) / 50, st.rate / 40));
    const l = inputs().filter((x) => x.role === 'signal' && x.e.wave), box = $('[data-out="play"]');
    const nz = inputs().filter((x) => x.role === 'power' && !x.e.wave).flatMap((x) => [['noise', '電源ノイズだけ'], ['swing', '負荷の電流の揺れ']].filter(([k]) => st.review.supply?.[x.name]?.[k] > 0).map(([k, t]) => ({ v: `${k}:${x.name}`, t: `${t}　${nodeName(x.node)}　${formatValue(st.review.supply[x.name][k], k === 'noise' ? 'V' : 'A')}` }))), few = l.length < 2 && !nz.length;
    if (box) { box.hidden = few; box.innerHTML = few ? '' : `<span>動かす信号</span><select data-play><option value="">全部</option>${l.map((x) => `<option value="${esc(x.name)}"${st.review.play === x.name ? ' selected' : ''}>${esc(nodeName(x.node))}　${esc(sourceText(x.e))}</option>`).join('')}${nz.map((x) => `<option value="${esc(x.v)}"${st.review.play === x.v ? ' selected' : ''}>${esc(x.t)}</option>`).join('')}</select>`; }
    const el = $('[data-out="speed"]'); if (el) { const cut = Object.values(st.review.supply || {}).some((s) => s.noise > 0 && kindOf(s) !== WORST && noiseLines(kindOf(s), s.noise).at(-1).f > b.band); el.textContent = `1 秒で ${formatValue(st.rate, 's')}`; const c = $('[data-out="cut"]'); c.hidden = !cut; if (cut) c.textContent = `電源ノイズは ${formatValue(Number(b.band.toPrecision(2)), 'Hz')} までを乗せています。時間を遅くすると、速い成分も見えます`; }
  }

  const outsOf = (name) => st.review.outs.filter((o) => (st.review.pairs?.[name] || [o.node]).includes(o.node));
  /** 動かす信号を選ぶ（空なら全部）。波形は、その信号の入口と出力に替える */
  function play(name) {
    edit(() => { if (name) st.review.play = name; else delete st.review.play; });
    st.log.event(now(), /^(noise|swing):/.test(name) ? `${name.slice(6)} の${name[0] === 'n' ? '電源ノイズだけ' : '負荷の電流の揺れ'}を動かした` : name ? `動かす信号を ${name} だけにした` : '全部の信号を動かす');
    st.scopes = []; defaultScopes(); layout();
  }
  // 波形の初期の選び方: 動かす信号があればその入口と出力、無ければ電源と、出力らしい所
  function defaultScopes() {
    const on = st.review.play && inputs().find((x) => x.name === st.review.play), places = on && placesOf(st.bench);
    if (/^(noise|swing):/.test(st.review.play || '')) {
      // ノイズは直流の上の小さな波なので、上下を広げて見せる: 入口・そこから作る電源の線・最初の出力
      const x = inputs().find((q) => q.name === st.review.play.slice(6)), all = placesOf(st.bench), out = st.review.outs[0]?.node, l = x ? [x.node, ...all.map((q) => q.node).filter((n) => n !== x.node && nominalOf(n)).reverse().slice(0, 2), ...(out ? [out] : [])] : [];
      for (const n of l) { const pin = all.find((q) => q.node === n)?.pin; if (pin) addScope({ pin, zoom: true }); }
      if (st.scopes.length) return;
    }
    if (on) { for (const n of [on.node, ...outsOf(on.name).map((o) => o.node)]) { const pin = places.find((q) => q.node === n)?.pin; if (pin) addScope({ pin }); } if (st.scopes.length) return; }
    const d = st.bench.drawing, want = P().sim.scopes;
    if (want?.length) { for (const s of want) { const p = s.ref && d.parts.find((q) => q.ref === s.ref); if (p) addScope({ part: p.id }); else if (s.pin) addScope({ pin: s.pin }); } if (st.scopes.length) return; }
    const src = d.parts.find((p) => ['vac', 'vdc', 'battery', 'isrc'].includes(p.kind)); if (src) addScope({ part: src.id });
    const lab = d.labels.find((l) => /out|出力/i.test(l.text)), at = lab && d.parts.flatMap((p) => p.pins.map((q) => [p, q])).find(([p, q]) => !p.power && q.node.toLowerCase() === lab.text.toLowerCase());
    if (at) addScope({ pin: { compId: at[0].id, pin: at[1].num } });
    else { const c = [...d.parts].reverse().find((p) => ['resistor', 'electrolytic', 'capacitor', 'led'].includes(p.kind) && p.els?.length && p.pins.some((q) => q.node === '0')) || [...d.parts].reverse().find((p) => ['resistor', 'capacitor'].includes(p.kind)); if (c) addScope({ part: c.id }); }
  }
  function addScope(s) {
    const k = JSON.stringify([s.part, s.pin]); if (st.scopes.some((x) => x.k === k)) return;
    if (st.scopes.length >= 4) st.scopes.shift();
    st.scopes.push({ ...s, k, t: [], v: [], i: [], zoom: !!s.zoom });
    layout();
  }
  /** 波形の見る所 → { name, part, k（ピン） }。消えていれば null */
  function target(s) {
    const d = st.bench.drawing;
    if (s.part) { const p = d.parts.find((q) => q.id === s.part); return p?.idx ? { name: `${p.ref} ${p.value || ''}`, part: p } : null; }
    const p = d.parts.find((q) => q.id === s.pin.compId), k = p?.pins.findIndex((q) => q.num === s.pin.pin) ?? -1;
    return p?.idx && k >= 0 ? { name: `電圧 ${nodeName(p.pins[k].node)}`, part: p, k } : null;
  }
  const nodeName = (n) => (n === '0' ? 'GND' : /^Net-\(/.test(n || '') ? n.slice(5, -1) : n || '（未接続）');

  // ---------------- 画面 ----------------
  function render() {
    const cur = st.mode === 'current', deck = st.bench.deck, p = ctx.getProject(), many = cur && !deck && P().schematic.sheets.length > 1;
    ctx.root.innerHTML = `<div class="bench">
      <div class="bench-top">${iconBtn('data-b="close"', 'close', '閉じる', { cls: 'icon-btn' })}
        <div class="seg bench-mode"><button type="button" class="chip${cur ? ' on' : ''}" data-b="current">開いている回路</button><button type="button" class="chip${cur ? '' : ' on'}" data-b="free">自由に描く</button></div>
        ${iconBtn('data-b="menu"', cur ? 'more' : 'book', cur ? 'メニュー' : '例を選ぶ', { text: cur ? '' : '例' })}</div>
      <div class="bench-menu" hidden>${cur
    ? `${many ? `<label class="field small"><span>シート</span><select data-b-sheet>${P().schematic.sheets.map((s, i) => `<option value="${i}">${esc(s.name || i + 1)}</option>`).join('')}</select></label>` : ''}
          <button type="button" data-b="write"><b>${deck ? '変えた値をファイルの内容に書き込む' : 'ここでの変更を回路図に書き込む'}</b><span>書き込むまで、元の回路は変わりません</span></button>
          <button type="button" data-b="load"><b>LTspice・SPICE のファイルを読み込む</b><span>.asc・.net・.cir</span></button>
          ${deck ? '' : `<button type="button" data-b="flat"><b>${st.bench.flat ? '回路図の配置で見る' : 'つながりの図で見る'}</b><span>${st.bench.flat ? '部品を描き足す・動かすのはこちら' : 'ラベルでつないだ所も線で結んで見せます'}</span></button>`}
          <button type="button" data-b="judge"><b>良し悪しの判定を見る</b><span>波形の数値と直し方の案</span></button>
          <button type="button" data-b="reload"><b>元の回路に戻す</b><span>${esc(deck ? P().sim.deckName || 'ネットリスト' : p.name)}</span></button>`
    : `${EXAMPLES.map((e) => `<button type="button" data-ex="${e.id}"><b>${esc(e.name)}</b><span>${esc(e.note)}</span></button>`).join('')}<button type="button" data-ex="empty"><b>まっさらにする</b><span>今の図は消えます</span></button>`}</div>
      <div class="bench-stage"><canvas class="bench-cv" aria-label="動いている回路"></canvas>
        <div class="bench-info"><span data-out="time"></span><span data-out="lag"></span></div>
        <button type="button" class="icon-btn small bench-fit" data-b="fit" aria-label="全体を表示">⛶</button>
        <div class="bench-banner" hidden></div>
        <div class="bench-card" hidden></div></div>
      ${canDraw() ? `<div class="bench-tools"><button type="button" class="tool${st.tool ? '' : ' on'}" data-tool="">${icon('hand')}<span>触る</span></button>${TOOLS.map(([n, k, v, q], i) => `<button type="button" class="tool" data-tool="${i}">${icon(k, v, q)}<span>${n}</span></button>`).join('')}</div>` : ''}
      <div class="bench-ctl">${iconBtn('data-b="run"', st.run ? 'pause' : 'play', st.run ? '止める' : '動かす', { cls: 'btn primary' })}${iconBtn('data-b="reset"', 'restart', '最初から')}${iconBtn('data-b="review"', 'check', '審査', { text: '審査' })}${iconBtn('data-b="log"', 'log', 'ログ')}${canEdit() ? iconBtn('data-b="undo" disabled', 'undo', '戻す') : ''}<span class="bench-key"><i class="p"></i>＋<i class="n"></i>−<i class="c"></i>電流</span>
        <label data-out="play" hidden></label>
        <label><span>時間の速さ<i data-out="speed"></i></span><input type="range" data-r="speed" min="-3" max="3" step="0.1" value="${st.speed}"></label>
        <label><span>点の速さ</span><input type="range" data-r="flow" min="0.1" max="3" step="0.1" value="${st.flow}"></label></div><p class="note" data-out="cut" hidden></p>
      <canvas class="bench-sc" aria-label="波形"></canvas></div>`;
    cv = $('.bench-cv'); g = cv.getContext('2d'); sc = $('.bench-sc'); sg = sc.getContext('2d');
    ctx.root.querySelector('.bench').addEventListener('click', onClick);
    ctx.root.querySelector('.bench').addEventListener('input', onInput);
    ctx.root.querySelector('.bench').addEventListener('change', (e) => { if (e.target.matches('[data-play]')) play(e.target.value);
      const { sup, name } = e.target.dataset; if (!sup) return;
      const t = e.target.value.trim(), word = sup === 'at' || sup === 'kind', v = word ? t : parseValue(t.replace(/(Hz|[VAΩ])$/i, '')); if (!word && t && !(v > 0)) { ctx.toast('値は 0.3 や 50m のように入れてください', true); return; }
      edit(() => { const s = ((st.review.supply ??= {})[name] ??= {}); if (t) s[sup] = v; else delete s[sup]; if (sup === 'kind' && PROFILES[t]) s.noise = PROFILES[t].pp; }); if (['swing', 'kind', 'noise'].includes(sup)) card(); });
    $('[data-b-sheet]')?.addEventListener('change', (e) => { st.sheet = Number(e.target.value); st.bench.sheet = st.sheet; st.sel = null; st.scopes = []; st.bench.build(); defaultScopes(); fitView(); card(); });
    cv.addEventListener('pointerdown', down); cv.addEventListener('pointermove', move); cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(e.offsetX, e.offsetY, e.deltaY < 0 ? 1.15 : 1 / 1.15); }, { passive: false });
    sc.addEventListener('click', (e) => { const n = st.scopes.length, i = Math.floor((e.offsetY / sc.clientHeight) * n); if (st.scopes[i]) select({ scope: st.scopes[i] }); });
    layout();
  }
  function icon(kind, value, prm) {
    if (kind === 'hand') return '<svg viewBox="-6 -6 12 12"><path d="M-3 -4 L4 0.5 L0.6 1 L2.4 4.4 L1 5 L-0.8 1.7 L-3 4 Z"/></svg>';
    if (kind === 'wire') return '<svg viewBox="-6 -6 12 12"><path d="M-5 3 L0 3 L0 -3 L5 -3"/></svg>';
    if (/^PULSE/.test(value || '')) return '<svg viewBox="-6 -6 12 12"><path d="M-5 2.5 L-2.5 2.5 L-2.5 -2.5 L0.5 -2.5 L0.5 2.5 L3 2.5 L3 -2.5 L5 -2.5"/></svg>';
    const s = getSymbol({ kind, props: { ...kindInfo(kind).props } }), b = s.bbox, w = Math.max(b.x1 - b.x0, b.y1 - b.y0) + 1, cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    return `<svg viewBox="${cx - w / 2} ${cy - w / 2} ${w} ${w}" style="stroke-width:${w / 26}">${s.graphics.map((q) => (q.t === 'line' ? `<path d="M${q.x1} ${q.y1}L${q.x2} ${q.y2}"/>` : q.t === 'rect' ? `<path d="M${q.x0} ${q.y0}H${q.x1}V${q.y1}H${q.x0}Z"/>` : q.t === 'circle' ? `<circle cx="${q.cx}" cy="${q.cy}" r="${q.r}"/>` : q.t === 'path' ? `<path d="${q.d}"/>` : '')).join('')}${prm?.push ? '<path d="M0 -4V-1.6M-1.6 -4H1.6"/>' : ''}</svg>`;
  }
  function layout() {
    if (!cv) return;
    sc.style.height = `${st.scopes.length ? clamp(st.scopes.length, 1, 4) * (innerHeight < 700 ? 58 : 78) : 0}px`;
    dpr = Math.min(2, devicePixelRatio || 1);
    for (const c of [cv, sc]) { const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr); if (c.width !== w || c.height !== h) { c.width = w; c.height = h; } }
  }
  function fitView(all = true) {
    layout();
    const l = st.bench.drawing.parts.map((p) => p.bbox), w = st.bench.drawing.wires.flatMap((q) => [q.a, q.b]);
    const xs = [...l.flatMap((b) => [b.x0, b.x1]), ...w.map((p) => p.x)], ys = [...l.flatMap((b) => [b.y0, b.y1]), ...w.map((p) => p.y)];
    if (!xs.length) { st.cam = { s: 9, x: cv.clientWidth / 2, y: cv.clientHeight / 2 }; return; }
    const x0 = Math.min(...xs) - 3, x1 = Math.max(...xs) + 6, y0 = Math.min(...ys) - 4, y1 = Math.max(...ys) + 3, W = cv.clientWidth, H = cv.clientHeight - 24;
    const s = clamp(Math.min(W / (x1 - x0), H / (y1 - y0)), 0.8, 16);
    // 大きな図は、開いたときは読める大きさで左上（電源の側）から。⛶ で全体
    if (!all && s < 4.5) { st.cam = { s: 5, x: 20 - 5 * x0, y: 90 - 5 * y0 }; return; }
    st.cam = { s, x: (W - s * (x0 + x1)) / 2, y: 24 + (H - s * (y0 + y1)) / 2 };
  }
  function zoomAt(px, py, f) { const c = st.cam, s = clamp(c.s * f, 0.8, 40), k = s / c.s; c.x = px - (px - c.x) * k; c.y = py - (py - c.y) * k; c.s = s; }

  /** 動かない・動いて見えない理由と、その場でできること */
  function banner() {
    const el = $('.bench-banner'); if (!el) return;
    const b = st.bench; let h = '';
    if (st.pick) { el.hidden = false; el.classList.remove('err'); el.innerHTML = `<p><b>${ROLE[st.pick]}</b>にする線か端子に触れてください。</p><button type="button" class="btn" data-b="nopick">やめる</button>`; return; }
    if (b.error) h = `<p>${esc(b.error)}</p>`;
    else if (b.live?.error) h = `<p>${esc(b.live.error)}</p>`;
    else {
      const src = (b.elements || []).filter((e) => e.type === 'V' || e.type === 'I'), moving = src.filter((e) => e.wave || Math.abs(e.dc || 0) > 0), drawn = src.filter((e) => !/_(REF|OFF)$/.test(e.name)), ac = drawn.filter((e) => e.ac?.mag > 0);
      if (!moving.filter((e) => drawn.includes(e)).length) h = ac.length ? `<p>電源 ${esc(ac.map((e) => e.name).join('・'))} は周波数特性用で、時間では動きません。</p><button type="button" class="btn primary" data-b="acsin">サイン波（1kHz）にして動かす</button>`
        : !b.drawing.parts.length ? '<p>下の部品を選んで、画面を指でなぞると置けます。</p>' : `<p>電源がつながっていません。${b.deck ? '' : '下の「直流」「交流」を置くか、'.slice(b.flat ? 99 : 0)}電圧をかけたい線に触れて「電源入力にする」を押してください。</p>`;
      else if (b.drawing.type === 'flat' && !st.note) h = `<p>ラベルのつながりを線で描いた図です。${b.drawing.hidden ? `計算に入らない部品 ${b.drawing.hidden} 個（IC・コネクタなど）は出していません。` : ''}</p>`;
      else if (st.note) h = `<p>${esc(st.note)}</p>`;
    }
    el.hidden = !h; el.innerHTML = h ? `${h}<button type="button" class="icon-btn small" data-b="nobanner" aria-label="消す">✕</button>` : '';
    el.classList.toggle('err', !!(b.error || b.live?.error));
  }

  // ---------------- 変更 ----------------
  /** 審査の結果が今の回路のものか: 動かす信号・波形の選び方は審査に関係しないので外す */
  const reviewKey = () => { const { scopes, review, ...sim } = P().sim, { play: _, ...rv } = review || {}; return JSON.stringify([P().schematic, sim, rv, [...st.bench.values]]); };
  const snap = () => JSON.stringify([P().schematic, P().sim, [...st.bench.values]]);
  function edit(fn, key = '') {
    const before = snap();
    fn();
    if (snap() === before) return;
    // つまみを動かしている間は 1 回分にまとめる
    if (!key || st.undoKey !== key) st.undo.push(before);
    st.undoKey = key; if (st.undo.length > 60) st.undo.shift();
    changed();
  }
  function changed() {
    st.dirty = true; if (st.report) st.report.old = st.report.key !== reviewKey(); st.bench.build(); logEdit(); timing(); banner(); save();
    const u = $('[data-b="undo"]'); if (u) u.disabled = !st.undo.length;
  }
  function undo() {
    const s = st.undo.pop(); if (!s) return;
    const [sch, sim, values] = JSON.parse(s); P().schematic = sch; P().sim = sim; st.review = sim.review ??= { roles: {}, limit: {}, outs: [] }; st.bench.values = new Map(values); st.undoKey = ''; st.sel = null; changed(); card();
  }
  const comp = (p) => sheet().components.find((c) => c.id === p.id);
  const setModel = (id, params) => { const m = P().sim.models; m[id] = { ...m[id], params: { ...m[id]?.params, ...params } }; };
  function toggle(p, on) {
    const now = p.params.state === 'closed', next = on ?? !now;
    if (now === next) return;
    edit(() => setModel(p.id, { state: next ? 'closed' : 'open' }), `sw${p.id}`); st.undoKey = '';
    card(true);
  }

  // ---------------- 触る ----------------
  const toSheet = (e) => { const r = cv.getBoundingClientRect(); return { x: (e.clientX - r.left - st.cam.x) / st.cam.s, y: (e.clientY - r.top - st.cam.y) / st.cam.s, px: e.clientX - r.left, py: e.clientY - r.top }; };
  const snapped = (q) => snapTarget(sheet(), q, 18 / st.cam.s) || { x: Math.round(q.x), y: Math.round(q.y) };
  /** 触れた物: { part } か { node, pin } か null */
  function hit(q) {
    const d = st.bench.drawing, tol = 16 / st.cam.s;
    let pin = null, pd = tol;
    for (const p of d.parts) if (!p.power) p.pins.forEach((z) => { const r = Math.hypot(z.x - q.x, z.y - q.y); if (r < pd) { pd = r; pin = { node: z.node, pin: { compId: p.id, pin: z.num } }; } });
    for (const m of markers()) if (Math.hypot(m.x - q.x, m.y - q.y) < 2.2 + tol / 3) return m.out ? { node: m.out, pin: null } : { src: m.name };
    let best = null, ba = Infinity;
    for (const p of d.parts) {
      const b = p.bbox, pad = Math.max(0.3, Math.min(1.5, tol / 2)), a = (b.x1 - b.x0) * (b.y1 - b.y0);
      if (q.x > b.x0 - pad && q.x < b.x1 + pad && q.y > b.y0 - pad && q.y < b.y1 + pad && a < ba) { best = p; ba = a; }
    }
    // 端子のすぐそば（部品の長さの 1/5 まで）は線として扱う
    if (best && pin && !(best.power) && pd > Math.max(best.bbox.x1 - best.bbox.x0, best.bbox.y1 - best.bbox.y0) * 0.2) pin = null;
    if (best && !pin) return { part: best };
    if (pin) return pin;
    let w0 = null, wd = tol;
    for (const w of d.wires) { const r = distToSegment(q, w.a, w.b); if (r < wd) { wd = r; w0 = w; } }
    if (!w0) return null;
    const p = d.parts.find((z) => !z.power && z.pins.some((k) => k.node === w0.node)), k = p?.pins.find((z) => z.node === w0.node);
    return { node: w0.node, wire: w0.id, pin: k ? { compId: p.id, pin: k.num } : null };
  }
  function down(e) {
    cv.setPointerCapture?.(e.pointerId);
    const q = toSheet(e); st.ptr.set(e.pointerId, q);
    if (st.ptr.size === 2) { const [a, b] = [...st.ptr.values()]; st.pinch = { d: Math.hypot(a.px - b.px, a.py - b.py), x: (a.px + b.px) / 2, y: (a.py + b.py) / 2 }; st.act = null; st.ghost = null; return; }
    if (st.ptr.size > 2) return;
    if (st.tool != null) { const a = snapped(q); st.act = { t: 'draw', a, b: a }; st.ghost = { a, b: a }; return; }
    const h = hit(q);
    st.act = { t: 'tap', q, h, cam: { ...st.cam } };
    if (h?.part?.kind === 'switch' && h.part.params.push && canEdit()) { st.act.push = h.part.id; toggle(h.part, true); }
  }
  function move(e) {
    if (!st.ptr.has(e.pointerId)) return;
    const q = toSheet(e); st.ptr.set(e.pointerId, q);
    if (st.pinch && st.ptr.size === 2) {
      const [a, b] = [...st.ptr.values()], d = Math.hypot(a.px - b.px, a.py - b.py), x = (a.px + b.px) / 2, y = (a.py + b.py) / 2;
      zoomAt(x, y, d / Math.max(1, st.pinch.d)); st.cam.x += x - st.pinch.x; st.cam.y += y - st.pinch.y; st.pinch = { d, x, y }; return;
    }
    const a = st.act; if (!a) return;
    if (a.t === 'draw') { a.b = snapped(q); st.ghost = { a: a.a, b: a.b }; return; }
    if (a.t === 'tap' && Math.hypot(q.px - a.q.px, q.py - a.q.py) > 8 && !a.push) {
      // 選んである部品は動かす。ほかは画面を動かす
      if (canDraw() && a.h?.part && st.sel?.part === a.h.part.id) { a.t = 'move'; a.before = snap(); a.done = { x: 0, y: 0 }; } else a.t = 'pan';
    }
    if (a.t === 'pan') { st.cam.x = a.cam.x + q.px - a.q.px; st.cam.y = a.cam.y + q.py - a.q.py; }
    if (a.t === 'move') {
      const dx = Math.round(q.x - a.q.x) - a.done.x, dy = Math.round(q.y - a.q.y) - a.done.y;
      if (dx || dy) { moveSelection(sheet(), new Set([`c:${a.h.part.id}`]), dx, dy); a.done.x += dx; a.done.y += dy; st.bench.build(); }
    }
  }
  function up(e) {
    st.ptr.delete(e.pointerId);
    if (st.pinch) { if (!st.ptr.size) st.pinch = null; st.act = null; return; }
    const a = st.act; st.act = null; st.ghost = null;
    if (!a) return;
    if (a.push) { const p = st.bench.drawing.parts.find((x) => x.id === a.push); if (p) toggle(p, false); select({ part: a.push }); return; }
    if (e.type === 'pointercancel') { if (a.t === 'move') changed(); return; }
    if (a.t === 'move') { st.undo.push(a.before); st.undoKey = ''; changed(); return; }
    if (a.t === 'draw') return void place(a.a, a.b);
    if (a.t !== 'tap') return;
    const h = a.h;
    if (st.pick) {
      // 部品の真ん中に触れたら、近い方の端子とみなす
      let to = h?.node ? h : null; if (h?.part && !h.part.power) { const q = [...h.part.pins].sort((m, n) => Math.hypot(m.x - a.q.x, m.y - a.q.y) - Math.hypot(n.x - a.q.x, n.y - a.q.y))[0]; to = { node: q.node, pin: { compId: h.part.id, pin: q.num } }; }
      if (!to) return;
      const role = st.pick; if (assign(role, to)) { st.pick = null; banner(); select({ review: true }); } return;
    }
    if (!h) { select(null); return; }
    if (h.part?.kind === 'switch' && canEdit()) toggle(h.part);
    if (h.src) select({ src: h.src });
    else if (h.part && !(h.part.power && !canEdit())) select({ part: h.part.id });
    else if (h.node) select({ node: h.node, pin: h.pin, wire: h.wire });
  }
  function place(a, b) {
    const [, kind, value, prm] = TOOLS[st.tool], moved = a.x !== b.x || a.y !== b.y;
    let id = null;
    edit(() => {
      const sh = sheet();
      if (kind === 'wire') { if (moved) addWirePath(sh, routeL(a, b, Math.abs(b.x - a.x) >= Math.abs(b.y - a.y))); return; }
      if (isTwo(kind)) {
        // なぞらずに触れただけなら、電源は縦、ほかは横に置く
        const v = ['vdc', 'vac', 'isrc'].includes(kind), c = drawTwo(sh, kind, a, moved ? b : { x: a.x + (v ? 0 : 8), y: a.y - (v ? 8 : 0) }, value ? { value } : {}).c; id = c.id;
      } else { const c = addComponent(sh, kind, b.x, b.y, value ? { value } : {}); id = c.id; if (moved && kind === 'gnd') addWirePath(sh, routeL(a, b, Math.abs(b.x - a.x) >= Math.abs(b.y - a.y))); cleanupWires(sh); }
      if (prm) setModel(id, prm);
    });
    st.note = ''; banner();
    if (kind !== 'wire' && kind !== 'gnd') select({ part: id });
  }

  // ---------------- 選んだ物のカード ----------------
  function select(s) { st.sel = s; st.undoKey = ''; card(); }
  const selPart = () => st.sel?.part && st.bench.drawing.parts.find((p) => p.id === st.sel.part);
  const range = (k, label, v, lo, hi, log, text) => `<label class="bench-row"><span>${label}</span><input type="range" data-k="${k}" data-log="${log ? 1 : ''}" min="${log ? Math.log10(lo) : lo}" max="${log ? Math.log10(hi) : hi}" step="${log ? 0.01 : (hi - lo) / 200}" value="${log ? Math.log10(clamp(v, lo, hi)) : clamp(v, lo, hi)}"><input type="text" inputmode="text" data-t="${k}" value="${esc(text)}"></label>`;
  /** 電源の中身（直流・サイン・方形波）。それ以外の波は raw */
  function srcOf(s) {
    const n = (x) => { const v = parseValue(x ?? '0'); return Number.isFinite(v) ? v : 0; }, w = s.wave || { type: 'none', p: [] }, p = w.p || [];
    if (w.type === 'none' || !w.type) return { type: 'dc', v: n(s.dc), f: 1000, off: 0, duty: 50 };
    if (w.type === 'sin') return { type: 'sin', off: n(p[0]), v: n(p[1]), f: n(p[2]) || 1000, duty: 50 };
    if (w.type === 'pulse' && n(p[6]) > 0) return { type: 'pulse', off: n(p[0]), v: n(p[1]) - n(p[0]), f: 1 / n(p[6]), duty: clamp((n(p[5]) / n(p[6])) * 100, 1, 99) };
    return { type: 'other', name: w.type };
  }
  function srcTo(o, old) {
    const N = spiceNum, keep = { acMag: old?.acMag || '', acPh: old?.acPh || '' };
    if (o.type === 'dc') return { ...keep, dc: N(o.v), wave: { type: 'none', p: [] } };
    if (o.type === 'sin') return { ...keep, dc: N(o.off), wave: { type: 'sin', p: [N(o.off), N(o.v), N(o.f)] } };
    const T = 1 / o.f, tr = T / 1000;
    return { ...keep, dc: N(o.off), wave: { type: 'pulse', p: [N(o.off), N(o.off + o.v), '0', N(tr), N(tr), N((T * o.duty) / 100 - tr), N(T)] } };
  }
  const elSrc = (e) => ({ dc: spiceNum(e.dc || 0), acMag: e.ac?.mag ? spiceNum(e.ac.mag) : '', wave: e.wave ? { type: e.wave.type, p: e.wave.p.map(String) } : { type: 'none', p: [] } });
  const toEl = (s) => ({ dc: parseValue(s.dc) || 0, wave: s.wave.type === 'none' ? undefined : { type: s.wave.type, p: s.wave.p.map((x) => parseValue(x)) } });
  function srcForm(o, u) {
    const sel = `<div class="seg">${[['dc', '直流'], ['sin', 'サイン波'], ['pulse', '方形波']].map(([k, l]) => `<button type="button" class="chip${o.type === k ? ' on' : ''}" data-src="${k}">${l}</button>`).join('')}</div>`;
    if (o.type === 'other') return `${sel}<p class="note">今は ${esc(o.name.toUpperCase())} の波です。上を押すと置き換わります。</p>`;
    const a = Math.max(Math.abs(o.v) * 3, u === 'A' ? 0.01 : 12);
    return sel + range('v', o.type === 'dc' ? (u === 'A' ? '電流' : '電圧') : o.type === 'sin' ? '山の高さ' : '高さ', o.v, o.type === 'dc' ? -a : 0, a, false, formatValue(o.v, u))
      + (o.type === 'dc' ? '' : range('f', '周波数', o.f, 1, 1e6, true, formatValue(o.f, 'Hz')) + range('off', o.type === 'sin' ? '中心' : '低い側', o.off, -a, a, false, formatValue(o.off, u)))
      + (o.type === 'pulse' ? range('duty', '高い時間 %', o.duty, 1, 99, false, String(Math.round(o.duty))) : '')
      + (o.type === 'sin' && u === 'V' ? `<p class="note">実効値 <b data-rms>${formatValue(Math.abs(o.v) / Math.SQRT2, 'V')}</b>（コンセントは 100V・山の高さ 141V）</p>` : '');
  }
  /** いま選んでいる電源: { get, set } */
  const srcAccess = () => (st.sel?.src ? accessOf(st.sel.src) : accessOf(selPart()?.ref));
  function accessOf(name) {
    const sim = P().sim, own = (st.bench.deck ? sim.benchSources : sim.sources)?.some((x) => x.name === name), p = own ? null : st.bench.drawing.parts.find((q) => q.ref && q.ref === name);
    if (own) {
      if (st.bench.deck) { const s = sim.benchSources.find((x) => x.name === name); return s && { u: 'V', get: () => elSrc(s.el), set: (v) => { s.el = toEl(v); } }; }
      const s = sim.sources.find((x) => x.name === name); return s && { u: s.type === 'I' ? 'A' : 'V', get: () => s, set: (v) => Object.assign(s, v) };
    }
    if (!p || !['vdc', 'vac', 'isrc'].includes(p.kind)) return null;
    const u = p.kind === 'isrc' ? 'A' : 'V';
    if (p.deck) { const e = p.els?.[0]; return e && { u, get: () => elSrc(e), set: (v) => { const el = toEl(v); st.bench.values.set(e.name, el); } }; }
    const c = comp(p); return { u, get: () => sourceFromSpice(c.props.value, u === 'A' ? 'I' : 'V'), set: (v) => { c.props.value = sourceToSpice(v); if (u === 'V') c.kind = v.wave.type === 'none' ? 'vdc' : 'vac'; } };
  }
  /** 審査でのこの電源の役と、出せる電流の上限 */
  function roleForm(name) {
    const role = inputs().find((x) => x.name === name)?.role || 'power', lim = st.review.limit[name];
    return `<div class="bench-row"><span>審査では</span><div class="seg">${['power', 'signal'].map((k) => `<button type="button" class="chip${role === k ? ' on' : ''}" data-role="${k}" data-name="${esc(name)}">${ROLE[k]}</button>`).join('')}</div></div>${role === 'power' ? `<label class="bench-row"><span>出せる上限</span><input type="text" data-limit="${esc(name)}" value="${lim ? esc(formatValue(lim, 'A')) : ''}" placeholder="例 500m"><small>空なら判定しません（USB 2.0 の機器は 500mA）</small></label>${supplyForm(name)}` : pairForm(name)}`;
  }
  /** 直流に乗ったノイズの絵（切り替えの波 6 個ぶん）と、元にした測定値 */
  function noisePic(s, dc) {
    const p = PROFILES[kindOf(s)], l = noiseLines(kindOf(s), s.noise), T = 6 / p.fsw, y = Array.from({ length: 600 }, (_, i) => noiseAt(l, (T * i) / 600)), top = s.noise * 0.75;
    const at = (v) => (40 - (v / top) * 34).toFixed(1), z = formatValue(s.noise / 2, 'V');
    return `<figure class="noise-pic"><svg viewBox="0 0 300 80" role="img" aria-label="直流に乗ったノイズの波形"><path class="mid" d="M0 40H300"/><path d="M${y.map((v, i) => `${i / 2} ${at(v)}`).join('L')}"/></svg>
      <figcaption>真ん中の線が ${formatValue(dc, 'V')}、上下は ±${z} ほど。横幅 ${formatValue(T, 's')}・切り替え ${formatValue(p.fsw, 'Hz')}</figcaption>
      <details><summary>元にした測定値</summary><p>山から谷 ${formatValue(p.pp, 'V')}・実効 ${formatValue(p.rms, 'V')}。${esc(p.note)}。出典: ${esc(p.src)}。大きさと周波数は測定値、成分の割り振りは仮定です。実物で大きく違うので、測った値があれば「ノイズ」に入れてください。</p></details></figure>`;
  }
  /** 電源の質: 出口の抵抗・最低の電圧・ノイズ・負荷の電流の揺れ。入れた物だけ審査する */
  function supplyForm(name) {
    const x = inputs().find((q) => q.name === name); if (!x || x.e.type !== 'V' || x.e.wave) return '';
    const s = st.review.supply?.[name] || {}, row = (k, label, u, ph, note) => `<label class="bench-row"><span>${label}</span><input type="text" data-sup="${k}" data-name="${esc(name)}" value="${s[k] ? esc(formatValue(s[k], u)) : ''}" placeholder="${ph}"><small>${note}</small></label>`;
    return `<div class="bench-row"><span>電圧ロスとノイズ</span><button type="button" class="btn" data-phone="${esc(name)}">スマホの USB を想定</button><small>目安の値が入ります。測った値があれば直してください</small></div>`
      + row('r', '出口の抵抗', 'Ω', '例 0.3', 'スマホの出口・コネクタ・ケーブル（往復）の合計') + row('min', '最低の電圧', 'V', '例 4.75', '下がったときも動くかを見ます')
      + `<label class="bench-row"><span>ノイズの種類</span><select data-sup="kind" data-name="${esc(name)}">${[...Object.entries(PROFILES).map(([k, p]) => [k, p.name]), [WORST, '厳しめ（どの周波数でも同じ大きさ）']].map(([k, t]) => `<option value="${k}"${kindOf(s) === k ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`
      + row('noise', 'ノイズ', 'V', '例 50m', '山から谷まで。空ならノイズなし') + (s.noise > 0 && kindOf(s) !== WORST ? noisePic(s, Math.abs(x.e.dc || 0)) : '')
      + (kindOf(s) === WORST || s.swing ? row('f', '揺れの周波数', 'Hz', '例 1k', '動かして見るときの速さ。審査では 10Hz から上を全部見ます') : '')
      + row('swing', '負荷の電流の揺れ', 'A', '例 50m', 'マイコンなどの電流が増減する幅')
      + (s.swing ? `<label class="bench-row"><span>揺れる負荷の場所</span><select data-sup="at" data-name="${esc(name)}">${placesOf(st.bench).filter((q) => q.node === x.node || nominalOf(q.node)).map((q) => `<option value="${esc(q.node)}"${q.node === (s.at || x.node) ? ' selected' : ''}>${esc(nodeName(q.node))}</option>`).join('')}</select></label>` : '');
  }
  /** 信号と出力が 2 つ以上あるとき、この信号で見る出力（選ばなければ全部） */
  function pairForm(name) {
    if (st.review.outs.length < 2 || inputs().filter((x) => x.role === 'signal').length < 2) return '';
    const on = outsOf(name);
    return `<div class="bench-row"><span>この信号で見る出力</span><div class="seg">${st.review.outs.map((o) => `<button type="button" class="chip${on.includes(o) ? ' on' : ''}" data-pair="${esc(o.node)}" data-name="${esc(name)}">${esc(nodeName(o.node))}</button>`).join('')}</div></div>`;
  }
  function card(soft = false) {
    const el = $('.bench-card'); if (!el) return;
    if (soft && el.hidden) return;
    const s = st.sel, x = '<button type="button" class="icon-btn small" data-b="unsel" aria-label="閉じる">✕</button>';
    let h = '';
    const p = selPart(), acc = s && srcAccess();
    if (p) {
      const kind = p.kind === 'box' ? '部品' : kindInfo(p.kind)?.label.replace('（シミュ）', '') || '', u = UNIT[p.kind], val = p.deck ? p.els?.[0]?.value : u ? parseValue(p.raw) : NaN;
      h = `<div class="bench-head"><b>${esc(p.ref || kind)}</b><span>${esc(p.ref ? kind : '')}</span>${p.power ? '' : iconBtn('data-b="scope"', 'scope', '波形に出す')}${canDraw() ? iconBtn('data-b="rot"', 'rotate', '回す') + iconBtn('data-b="flip"', 'flip', '裏返す') + iconBtn('data-b="del"', 'trash', '消す', { cls: 'btn danger' }) : ''}${x}</div>`;
      if (!p.power) h += '<div class="bench-live" data-live></div>';
      if (acc) h += srcForm(srcOf(acc.get()), acc.u) + roleForm(p.ref);
      else if (p.kind === 'switch' && canEdit()) h += `<div class="seg"><button type="button" class="chip${p.params.state === 'closed' ? '' : ' on'}" data-sw="open">切</button><button type="button" class="chip${p.params.state === 'closed' ? ' on' : ''}" data-sw="closed">入</button><button type="button" class="chip${p.params.push ? ' on' : ''}" data-sw="push">押している間だけ入</button></div>`;
      else if (u && val > 0) { const v0 = st.sel.v0 ??= val; h += range('val', { Ω: '抵抗', F: '容量', H: 'インダクタンス' }[u], val, near12(v0) / 1000, near12(v0) * 1000, true, formatValue(val, u)); if (p.kind === 'pot') h += range('pos', 'つまみの位置 %', (Number(p.params.pos ?? 0.5)) * 100, 0, 100, false, String(Math.round((p.params.pos ?? 0.5) * 100))); }
      else if (!p.deck && !p.power) {
        const list = CHOICES[p.kind] || builtinChoices(p.kind).filter((c) => p.kind !== 'zener' || /BZT|ツェナー/.test(c.key + c.label)).map((c) => c.key), l = list.includes(p.raw) || !p.raw ? list : [p.raw, ...list];
        h += p.kind === 'battery' ? `<label class="bench-row"><span>電圧</span><input type="text" data-t="text" value="${esc(p.raw)}"></label>` : list.length > 1 ? `<label class="bench-row"><span>種類</span><select data-sel>${l.map((k) => `<option${k === p.raw ? ' selected' : ''}>${esc(k)}</option>`).join('')}</select></label>` : '';
      } else if (p.deck && !p.power) h += `<p class="note">${esc(p.value || '')}</p>`;
      const row = !p.deck && st.bench.rows?.get(p.ref); if (row && (row.status !== 'on' || row.note)) h += `<p class="note${row.status === 'error' ? ' warn-note' : ''}">${esc(row.note || row.model)}</p>`;
    } else if (s?.node) {
      h = `<div class="bench-head"><b>${esc(nodeName(s.node))}</b><span>線・端子</span>${s.pin && s.node !== '0' ? '<button type="button" class="btn" data-b="scope">波形に出す</button><button type="button" class="btn" data-b="attach">電源入力にする</button><button type="button" class="btn" data-b="attachsig">信号入力にする</button><button type="button" class="btn" data-b="asout">出力にする</button>' : ''}${s.wire && canDraw() ? '<button type="button" class="btn danger" data-b="del">線を消す</button>' : ''}${x}</div><div class="bench-live" data-live></div>`;
    } else if (s?.src && acc) h = `<div class="bench-head"><b>${esc(s.src)}</b><span>GND との間につないだ${st.review.roles[s.src] === 'signal' ? '信号' : '電源'}</span><button type="button" class="btn danger" data-b="del">外す</button>${x}</div><div class="bench-live" data-live></div>${srcForm(srcOf(acc.get()), acc.u)}${roleForm(s.src)}`;
    else if (s?.review) h = reviewCard(x);
    else if (s?.log) h = `<div class="bench-head"><b>実行ログ</b><span data-logn></span><button type="button" class="btn" data-log="txt">文章で保存</button><button type="button" class="btn" data-log="csv">波形を CSV で保存</button><button type="button" class="btn" data-log="copy">コピー</button>${x}</div><pre class="bench-log" data-logtext></pre>`;
    else if (s?.scope && st.scopes.includes(s.scope)) h = `<div class="bench-head"><b>${esc(target(s.scope)?.name || '')}</b><button type="button" class="btn" data-b="zoom">${s.scope.zoom ? '0V から表示' : '波だけ拡大'}</button><button type="button" class="btn danger" data-b="noscope">消す</button>${x}</div><div class="bench-live" data-live></div>`;
    el.hidden = !h; el.innerHTML = h;
    if (h && p) { // カードに隠れたら、見える所まで図を上げる
      const y = p.bbox.y1 * st.cam.s + st.cam.y, lim = cv.clientHeight - el.offsetHeight - 8; if (y > lim) st.cam.y -= Math.min(y - lim, p.bbox.y0 * st.cam.s + st.cam.y - 30);
    }
    live(true);
  }
  /** 値の表示（1 秒に 8 回） */
  function live(force) {
    const el = $('[data-live]'), now = performance.now(); if (!force && now - (st.liveAt || 0) < 125) return; st.liveAt = now;
    const tm = $('[data-out="time"]'); if (tm && st.bench.live) tm.textContent = `経過 ${formatValue(st.bench.live.t, 's')}`;
    const lg = $('[data-out="lag"]'); if (lg) lg.textContent = st.run && st.lag < 0.8 ? `計算が追いつかず ${Math.max(1, Math.round(st.lag * 100))}% の速さ` : '';
    const lt = $('[data-logtext]');
    if (lt && (force || now - (st.logAt || 0) > 1000)) { st.logAt = now; lt.textContent = logText().split('\n').slice(4).join('\n'); $('[data-logn]').textContent = `${st.log.t.length} 点 × ${st.log.cols.size} 項目`; }
    if (!el || !st.bench.live) return;
    const s = st.sel, p = selPart(), b = st.bench, cell = (k, v) => `<span><small>${k}</small>${v}</span>`;
    if (p?.idx) {
      const r = b.read(p), a = st.avg.get(p.id), d = a && danger(p, a);
      el.innerHTML = (r.v != null ? cell('電圧', formatValue(r.v, 'V')) + cell('電流', formatValue(r.i, 'A')) : p.pins.map((q, k) => cell(esc(q.name && q.name !== '~' ? q.name : `端子 ${q.num}`), `${formatValue(r.V[k], 'V')}<br>${formatValue(r.I[k] * p.same[k], 'A')}${p.same[k] > 1 ? `（${p.same[k]} 本の合計）` : ''}`)).join('')) + cell(['vdc', 'vac', 'isrc', 'battery'].includes(p.kind) ? '出している電力' : '電力', formatValue(['vdc', 'vac', 'isrc', 'battery'].includes(p.kind) ? -r.P : r.P, 'W')) + (d ? `<em>${esc(d)}${p.kind === 'resistor' ? '（1/4W の抵抗では焼けます）' : ''}</em>` : '');
    } else if (s?.node) el.innerHTML = cell('GND からの電圧', formatValue(b.live.v(s.node), 'V'));
    else if (s?.src) { const e = b.live.sim.elements.find((q) => q.name === s.src); if (e) el.innerHTML = cell('電圧', formatValue(b.v(e.ni[0]) - b.v(e.ni[1]), 'V')) + cell('流れ出る電流', formatValue(-b.cur(e)[0], 'A')); }
    else if (s?.scope) { const m = measure(s.scope); if (m) el.innerHTML = cell('最大', formatValue(m.hi, 'V')) + cell('最小', formatValue(m.lo, 'V')) + cell('波の大きさ', formatValue(m.hi - m.lo, 'V')) + cell('平均', formatValue(m.avg, 'V')) + cell('実効値', formatValue(m.rms, 'V')) + (m.f ? cell('周波数', formatValue(m.f, 'Hz')) : '') + (m.ihi != null ? cell('電流の最大', formatValue(m.ihi, 'A')) : ''); }
  }
  function measure(s) {
    const w = waveStats(s.t, s.v); return w && { ...w, ihi: s.i.length ? s.i.reduce((a, x) => Math.max(a, Math.abs(x)), 0) : null };
  }

  function setKey(k, v, text) {
    const p = selPart(), acc = srcAccess();
    if (acc) { const o = srcOf(acc.get()); if (k === 'f' && !(v > 0)) return false; o[k] = v; edit(() => acc.set(srcTo(o, acc.get())), `${k}${p?.id || st.sel.src}`); const r = $('[data-rms]'); if (r) r.textContent = formatValue(Math.abs(o.v) / Math.SQRT2, 'V'); return true; }
    if (!p) return false;
    if (k === 'text') { if (!(parseValue(String(text).replace(/V$/i, '')) > 0)) return false; edit(() => { comp(p).props.value = text; }); return true; }
    if (k === 'pos') { edit(() => setModel(p.id, { pos: clamp(v / 100, 0, 1) }), `pos${p.id}`); return true; }
    if (!(v > 0)) return false;
    if (p.deck) edit(() => st.bench.values.set(p.els[0].name, { value: v }), `val${p.id}`); else edit(() => { comp(p).props.value = spiceNum(v); }, `val${p.id}`);
    return true;
  }
  const show = (k, v) => { const p = selPart(), acc = srcAccess(); return k === 'duty' || k === 'pos' ? String(Math.round(v)) : formatValue(v, k === 'f' ? 'Hz' : acc ? acc.u : UNIT[p?.kind] || ''); };
  /** 結果で押した所を、画面の見える所へ */
  function reveal(c) {
    const p = st.bench.drawing.parts.find((q) => (c.part ? q.id === c.part : !q.power && q.pins.some((k) => k.node === c.node))); if (!p) return;
    const q = c.part ? { x: (p.bbox.x0 + p.bbox.x1) / 2, y: (p.bbox.y0 + p.bbox.y1) / 2 } : p.pins.find((k) => k.node === c.node), s = Math.max(st.cam.s, 5);
    st.cam = { s, x: cv.clientWidth / 2 - q.x * s, y: Math.max(60, (cv.clientHeight - $('.bench-card').offsetHeight) / 2) - q.y * s };
  }
  function onInput(e) {
    const d = e.target.dataset;
    if (d.place) { const v = placesOf(st.bench).find((q) => q.node === e.target.value); if (v) { assign(d.place, v); card(); } return; }
    if (d.limit != null && !d.bound) {
      d.bound = '1'; e.target.addEventListener('change', () => { const v = parseValue(e.target.value.replace(/A$/i, '')); if (e.target.value.trim() && !(v > 0)) { ctx.toast('電流は 500m や 1.5 のように入れてください', true); return; } edit(() => { if (v > 0) st.review.limit[d.limit] = v; else delete st.review.limit[d.limit]; }); });
      return;
    }
    if (d.r === 'speed') { st.speed = Number(e.target.value); if (st.mode === 'free') { P().sim.speed = 10 ** st.speed; save(); } timing(); return; }
    if (d.r === 'flow') { st.flow = Number(e.target.value); return; }
    if (e.type === 'input' && d.k) {
      let v = Number(e.target.value); if (d.log) { v = 10 ** v; if (d.k === 'val') v = near12(v); else v = Number(v.toPrecision(2)); } else v = Number(v.toPrecision(3));
      if (setKey(d.k, v)) $(`[data-t="${d.k}"]`).value = show(d.k, v);
      return;
    }
    if (d.sel != null) edit(() => { comp(selPart()).props.value = e.target.value; });
    if (d.t && !e.target.dataset.bound) {
      e.target.dataset.bound = 1;
      e.target.addEventListener('change', () => {
        const v = parseValue(e.target.value.replace(/Hz$|[ΩVAFH%]$/i, '')), ok = d.t === 'text' ? setKey('text', 0, e.target.value.trim()) : Number.isFinite(v) && setKey(d.t, v);
        if (!ok) { ctx.toast(`「${e.target.value}」は使えません（例: 4.7k・100n・50）`, true); card(); return; }
        const r = $(`[data-k="${d.t}"]`); if (r) r.value = r.dataset.log ? Math.log10(v) : v;
      });
    }
  }
  const ROLE = { power: '電源入力', signal: '信号入力', out: '出力' };
  const inputs = () => inputsOf(st.bench, st.review.roles);
  const NONE = { type: 'none', p: [] };
  /** 場所 { node, pin } を、電源入力・信号入力・出力にする。すでに電源がつながっていれば、それを使う */
  function assign(role, at, v) {
    if (!at?.node || at.node === '0') { ctx.toast('GND は 0V の基準です。別の場所を選んでください', true); return false; }
    const rv = st.review, sim = P().sim;
    if (role === 'out') { edit(() => { if (!rv.outs.some((o) => o.node === at.node)) rv.outs.push({ node: at.node, pin: at.pin }); }); if (at.pin) addScope({ pin: at.pin }); return true; }
    const has = inputs().find((x) => x.node === at.node && x.e.n.includes('0')) || (st.bench.elements || []).filter((e) => e.type === 'V' && e.n.includes('0') && e.n.includes(at.node) && !/[.#:]/.test(e.name)).map((e) => ({ name: e.name, e }))[0];
    const guess = v ?? nominalOf(at.node) ?? 5, want = role === 'power' ? { dc: spiceNum(guess), acMag: '', acPh: '', wave: NONE } : { dc: '0', acMag: '', acPh: '', wave: { type: 'sin', p: ['0', '1', '1k'] } };
    let name = has?.name;
    if (!name) { const used = new Set([...(sim.sources || []), ...(sim.benchSources || [])].map((x) => x.name)); let n = 1; while (used.has(`VT${n}`) || st.bench.drawing.parts.some((p) => p.ref === `VT${n}`)) n++; name = `VT${n}`; }
    edit(() => {
      rv.roles[name] = role;
      if (!has) { if (st.bench.deck) (sim.benchSources ??= []).push({ name, node: at.node, at: at.pin, el: toEl(want) }); else sim.sources.push({ type: 'V', name, pos: at.node, neg: 'GND', ...want, at: at.pin }); }
      else if ((role === 'power') === !!has.e.wave || (role === 'power' && !has.e.dc)) { const a = accessOf(name); a?.set(role === 'power' && has.e.wave?.type === 'pulse' ? { ...want, dc: spiceNum(Math.max(has.e.wave.p[0], has.e.wave.p[1])) } : want); }
    });
    if (st.bench.error) { ctx.toast(st.bench.error, true); undo(); return false; }
    if (at.pin) addScope({ pin: at.pin });
    return name;
  }
  function attach(role = 'power') { const name = st.sel?.pin && assign(role, st.sel); if (name === true) card(); else if (name) selectSource(name); }
  const selectSource = (name) => { const p = st.bench.drawing.parts.find((q) => q.ref === name); select(p ? { part: p.id } : { src: name }); };

  // ---------------- 審査 ----------------
  function reviewCard(x) {
    const l = inputs(), sel = (role) => `<select data-place="${role}"><option value="">＋ 名前から選ぶ</option>${placesOf(st.bench).map((q) => `<option value="${esc(q.node)}">${esc(nodeName(q.node))}</option>`).join('')}</select><button type="button" class="btn" data-pick="${role}">図で指す</button>`;
    const group = (role, note) => `<div class="bench-role ${role}"><b>${ROLE[role]}</b>${role === 'out' ? st.review.outs.map((o, i) => `<span class="chip on">${esc(nodeName(o.node))}<button type="button" data-unout="${i}" aria-label="外す">✕</button></span>`).join('') : l.filter((q) => q.role === role).map((q) => `<button type="button" class="chip on" data-input="${esc(q.name)}">${esc(nodeName(q.node))}　${esc(sourceText(q.e))}</button>`).join('')}<div class="bench-place">${sel(role)}</div>${note ? `<small>${note}</small>` : ''}</div>`;
    const rep = st.report, mark = { ok: '○', warn: '△', bad: '×', info: '・' };
    return `<div class="bench-head"><b>審査</b><span>${st.reviewing ? esc(st.reviewing) : '場所を指定して「審査する」'}</span><button type="button" class="btn primary" data-b="${st.reviewing ? 'stopreview' : 'doreview'}">${st.reviewing ? '止める' : '審査する'}</button>${x}</div>
      ${rep ? `<div class="bench-report${rep.old ? ' old' : ''}"><p><b>${rep.count.bad ? `× 直す所 ${rep.count.bad} 件` : rep.count.warn ? '△ 確かめる所があります' : '○ 計算に入った範囲では、問題は見つかりません'}</b>${rep.count.warn ? `　△ ${rep.count.warn} 件` : ''}${rep.old ? '　（回路か場所を変える前の結果です）' : ''}</p>${rep.sections.map((s, i) => `<h4>${esc(s.title)}</h4>${s.checks.map((c, k) => `<div class="rv ${c.s}"><i>${mark[c.s]}</i><button type="button" data-go="${i}:${k}"${c.node || c.part ? '' : ' disabled'}>${esc(c.text)}</button>${c.want ? `<button type="button" class="btn" data-want="${i}:${k}">ここを電源入力 ${formatValue(c.v, 'V')} にする</button>` : ''}</div>`).join('')}`).join('')}</div>` : ''}
      ${group('power', '押すと電圧と、出せる電流の上限を決められます')}${group('signal', '押すと大きさ・周波数・波の形を決められます')}${group('out', '指定すると、信号の倍率・歪み・通る周波数を調べます')}`;
  }
  async function doReview() {
    if (!st.bench.live) { ctx.toast(st.bench.error || '計算できる回路がありません', true); return; }
    if (!inputs().length) { ctx.toast('先に、電源入力か信号入力の場所を指定してください', true); return; }
    const b = st.bench, key = reviewKey(), run = st.run; st.stopReview = false; st.reviewing = '準備しています'; st.run = false; card();
    const say = (t) => { st.reviewing = t; const el = $('.bench-head > span'); if (el && st.sel?.review) el.textContent = t; };
    try {
      const r = await runReview(b, { roles: st.review.roles, limit: st.review.limit, outs: st.review.outs.map((o) => o.node), pairs: st.review.pairs, supply: st.review.supply }, { onProgress: say, shouldStop: () => st.stopReview || st.bench !== b || ctx.root.hidden });
      if (st.bench !== b) return;
      r.key = key; r.old = key !== reviewKey(); st.report = r; st.log.event(now(), `審査した: × ${r.count.bad} 件、△ ${r.count.warn} 件`);
    } catch (e) { if (st.bench === b) ctx.toast(e.message, e.message !== '止めました'); } finally { if (st.bench === b) { st.reviewing = false; st.run = run; if (st.sel?.review) card(); } }
  }

  /** 図に描かれていない電源の印の場所 */
  function markers() {
    const d = st.bench.drawing, sim = P().sim, out = [];
    for (const s of [...(st.bench.deck ? sim.benchSources || [] : sim.sources || [])]) {
      const node = s.node ?? (s.pos === 'GND' ? '0' : s.pos), p = d.parts.find((q) => q.id === s.at?.compId) || d.parts.find((q) => !q.power && q.pins.some((k) => k.node === node)), q = p?.pins.find((k) => k.num === s.at?.pin) || p?.pins.find((k) => k.node === node);
      if (q) out.push({ name: s.name, node, x: q.x, y: q.y - 2.6, px: q.x, py: q.y });
    }
    const io = inputs(), names = new Set(out.map((m) => m.name));
    for (const m of out) m.role = io.find((x) => x.name === m.name)?.role || 'power';
    for (const o of st.review.outs) { const p = d.parts.find((q) => !q.power && q.pins.some((k) => k.node === o.node)), q = d.parts.find((z) => z.id === o.pin?.compId)?.pins.find((k) => k.num === o.pin.pin && k.node === o.node) || p?.pins.find((k) => k.node === o.node); if (q && !names.has(o.node)) out.push({ out: o.node, role: 'out', x: q.x, y: q.y - 2.6, px: q.x, py: q.y }); }
    return out;
  }

  async function onClick(e) {
    const ex = e.target.closest('[data-ex]'); if (ex) { $('.bench-menu').hidden = true; await load('free', ex.dataset.ex); return; }
    const t = e.target.closest('[data-tool]');
    if (t) { st.tool = t.dataset.tool === '' || String(st.tool) === t.dataset.tool ? null : Number(t.dataset.tool); ctx.root.querySelectorAll('.bench-tools .tool').forEach((b) => b.classList.toggle('on', b.dataset.tool === String(st.tool ?? ''))); if (st.tool != null) select(null); return; }
    const sw = e.target.closest('[data-sw]');
    if (sw) { const p = selPart(); if (sw.dataset.sw === 'push') edit(() => setModel(p.id, { push: !p.params.push, state: 'open' })); else edit(() => setModel(p.id, { state: sw.dataset.sw })); card(); return; }
    const d = e.target.closest('[data-pick],[data-input],[data-unout],[data-go],[data-want],[data-role],[data-pair]')?.dataset;
    if (d?.pick) { st.pick = d.pick; st.tool = null; select(null); banner(); return; }
    if (d?.input) { selectSource(d.input); return; }
    if (d?.unout) { edit(() => { st.review.outs.splice(Number(d.unout), 1); }); card(); return; }
    const ph = e.target.closest('[data-phone]')?.dataset.phone;
    if (ph) { edit(() => { st.review.supply = { ...st.review.supply, [ph]: { ...st.review.supply?.[ph], ...PHONE_USB } }; }); card(); return; }
    if (d?.pair) {
      const all = st.review.outs.map((o) => o.node), l = outsOf(d.name).map((o) => o.node), n = l.includes(d.pair) ? l.filter((x) => x !== d.pair) : [...l, d.pair];
      edit(() => { st.review.pairs ??= {}; if (n.length === all.length) delete st.review.pairs[d.name]; else st.review.pairs[d.name] = n; }); card(); return;
    }
    if (d?.role) { edit(() => { st.review.roles[d.name] = d.role; }); card(); return; }
    if (d?.go || d?.want) {
      const [i, k] = (d.go || d.want).split(':'), c = st.report.sections[i].checks[k], pin = placesOf(st.bench).find((q) => q.node === c.node)?.pin;
      if (d.want) { if (assign('power', { node: c.node, pin }, c.v)) card(); return; }
      select(c.part ? { part: c.part } : { node: c.node, pin }); reveal(c); return;
    }
    const lg = e.target.closest('[data-log]'); if (lg?.tagName === 'BUTTON') { await saveLog(lg.dataset.log); return; }
    const src = e.target.closest('[data-src]');
    if (src) {
      const acc = srcAccess(), o = srcOf(acc.get()), type = src.dataset.src, was = o.type;
      if (was === type) return;
      const n = was === 'other' ? { v: 5, f: 1000, off: 0, duty: 50 } : { ...o, f: was === 'dc' ? 1000 : o.f, off: was === 'dc' || type === 'dc' ? 0 : o.off };
      edit(() => acc.set(srcTo({ ...n, type, v: type === 'dc' ? n.v : Math.abs(n.v) || 5 }, acc.get()))); card(); return;
    }
    const b = e.target.closest('[data-b]')?.dataset.b; if (!b) return;
    const s = st.sel, menu = $('.bench-menu'); if (b !== 'menu') menu.hidden = true;
    switch (b) {
      case 'close': close(); break;
      case 'menu': menu.hidden = !menu.hidden; break;
      case 'free': if (st.mode !== 'free') await load('free'); break;
      case 'current': if (st.mode !== 'current') await load('current'); break;
      case 'reload': await load('current'); break;
      case 'load': if (await ctx.loadDeck()) await load('current'); break;
      case 'judge': stop(); ctx.openJudge?.(); break;
      case 'write': write(); break;
      case 'flat': st.bench.flat = !st.bench.flat; st.bench.build(); st.sel = null; st.tool = null; render(); timing(); banner(); fitView(false); loop(); break;
      case 'fit': fitView(); break;
      case 'run': st.run = !st.run; { const r = $('[data-b="run"]'); r.innerHTML = face(st.run ? 'pause' : 'play'); r.ariaLabel = r.title = st.run ? '止める' : '動かす'; } break;
      case 'reset': restart(); break;
      case 'log': select(st.sel?.log ? null : { log: true }); break;
      case 'undo': undo(); break;
      case 'nobanner': st.note = ''; $('.bench-banner').hidden = true; break;
      case 'unsel': select(null); break;
      case 'rot': edit(() => rotateSelection(sheet(), new Set([`c:${s.part}`]))); break;
      case 'flip': edit(() => mirrorSelection(sheet(), new Set([`c:${s.part}`]))); break;
      case 'del':
        edit(() => { if (s.part) deleteSelection(sheet(), new Set([`c:${s.part}`])); else if (s.wire) deleteSelection(sheet(), new Set([`w:${s.wire}`])); else if (st.bench.deck) P().sim.benchSources = P().sim.benchSources.filter((x) => x.name !== s.src); else P().sim.sources = P().sim.sources.filter((x) => x.name !== s.src); if (s.src) { delete st.review.roles[s.src]; delete st.review.limit[s.src]; } });
        st.scopes = st.scopes.filter((x) => target(x)); layout(); select(null); break;
      case 'scope': addScope(s.part ? { part: s.part } : { pin: s.pin }); select(null); break;
      case 'attach': attach(); break;
      case 'attachsig': attach('signal'); break;
      case 'asout': attach('out'); break;
      case 'review': st.pick = null; banner(); select(st.sel?.review ? null : { review: true }); break;
      case 'doreview': await doReview(); break;
      case 'stopreview': st.stopReview = true; break;
      case 'nopick': st.pick = null; banner(); select({ review: true }); break;
      case 'zoom': s.scope.zoom = !s.scope.zoom; card(); break;
      case 'noscope': st.scopes = st.scopes.filter((x) => x !== s.scope); layout(); select(null); break;
      case 'acsin': {
        const els = st.bench.elements.filter((q) => (q.type === 'V' || q.type === 'I') && q.ac?.mag > 0 && !q.wave), amp = (q) => ({ dc: spiceNum(q.dc || 0), acMag: spiceNum(q.ac.mag), acPh: '', wave: { type: 'sin', p: [spiceNum(q.dc || 0), spiceNum(q.ac.mag), '1k'] } });
        edit(() => { for (const q of els) { if (st.bench.deck) st.bench.values.set(q.name, toEl(amp(q))); else { const ss = P().sim.sources.find((x) => x.name === q.name), c = P().schematic.sheets.flatMap((x) => x.components).find((x) => x.ref === q.name); if (ss) Object.assign(ss, amp(q)); else if (c) { c.props.value = sourceToSpice(amp(q)); if (c.kind === 'vdc') c.kind = 'vac'; } } } });
        restart(); break;
      }
      default: break;
    }
  }
  function write() {
    if (!st.dirty) { ctx.toast('まだ何も変えていません'); return; }
    if (st.bench.deck) {
      const ch = [...st.bench.values].filter(([, v]) => v.value > 0).map(([k, v]) => [k, v.value]), other = st.bench.values.size - ch.length + (P().sim.benchSources?.length || 0);
      const { text, missed } = writeDeckValues(ctx.getProject().sim.deck, ch);
      if (ch.length > missed.length) ctx.applyDeck(text);
      ctx.toast([ch.length > missed.length ? `${ch.length - missed.length} 個の値を書き込みました` : '', missed.length ? `${missed.join('・')} は書き込めません` : '', other ? '電源の変更はここだけのものです（書き込みません）' : ''].filter(Boolean).join('。') || '書き込む値がありません', !!missed.length);
      return;
    }
    const sim = P().sim; ctx.applySheets(structuredClone(P().schematic.sheets), structuredClone(sim.models), sim.sources.map(({ at, ...s }) => s));
    st.dirty = false; ctx.toast('回路図に書き込みました（回路図の「元に戻す」で戻せます）');
  }

  // ---------------- 動かす ----------------
  function loop() { cancelAnimationFrame(st.raf); st.last = 0; const f = (now) => { if (ctx.root.hidden || !cv?.isConnected) return; st.raf = requestAnimationFrame(f); frame(now); }; st.raf = requestAnimationFrame(f); }
  function frame(now) {
    const dt = st.last ? Math.min(0.1, (now - st.last) / 1000) : 0; st.last = now;
    const b = st.bench, L = b.live;
    if (L && st.run && !L.error && dt) {
      const want = dt * st.rate, tg = st.scopes.map((s) => [s, target(s)]).filter(([, x]) => x);
      try {
        const got = L.advance(want, 14, () => { record(); for (const [s, x] of tg) { let v, i = null; if (x.k != null) v = b.v(x.part.idx[x.k]); else { const r = b.read(x.part); v = r.v ?? r.V[0]; i = r.i ?? r.I[0]; } s.t.push(L.t); s.v.push(v); if (i != null) s.i.push(i); } });
        st.lag = st.lag * 0.9 + 0.1 * (got / want);
      } catch (e) { L.error = e.message; logError(); banner(); }
      const keep = L.t - 5 * st.rate;
      for (const s of st.scopes) if (s.t.length > 64 && s.t[Math.floor(s.t.length / 4)] < keep) { const k = s.t.findIndex((x) => x >= keep); if (k > 0) { s.t.splice(0, k); s.v.splice(0, k); if (s.i.length) s.i.splice(0, k); } }
    }
    if (!cv.width) layout();
    draw(st.run && L && !L.error ? dt : 0); drawScopes(); live();
  }

  const mix = (v) => { const f = clamp(v / st.vmax, -1, 1), a = Math.abs(f) ** 0.7, to = f >= 0 ? [40, 235, 100] : [255, 80, 80], q = [118, 128, 142].map((c, i) => Math.round(c + (to[i] - c) * a)); return `rgb(${q})`; };
  /** 部品の絵を、線（端子ごと）・本体・塗り・文字に分ける（図面ごとに 1 回） */
  function shape(p) {
    if (p.shape) return p.shape;
    const body = new Path2D(), fill = new Path2D(), leads = p.pins.map(() => null), ends = p.pins.map(() => null), text = [], m = new DOMMatrix(p.m), k = Math.hypot(p.m[0], p.m[1]);
    const closed = p.params.state === 'closed';
    const sq = p.kind === 'vac' && /^パルス|↔/.test(p.value);
    for (const q0 of p.prims) {
      const q = sq && q0.t === 'path' ? { ...q0, d: 'M-1.2 0.7 L-0.6 0.7 L-0.6 -0.7 L0 -0.7 L0 0.7 L0.6 0.7 L0.6 -0.7 L1.2 -0.7' } : q0;
      if (q.t === 'line') {
        let q1 = q; if (p.kind === 'switch' && q.x1 === -1.3 && closed) q1 = { x1: -1.2, y1: 0, x2: 1.2, y2: 0 };
        const a = apply(p.m, q1.x1, q1.y1), b = apply(p.m, q1.x2, q1.y2), at = p.pins.findIndex((z, i) => !leads[i] && (Math.hypot(z.x - a.x, z.y - a.y) < 0.02 || Math.hypot(z.x - b.x, z.y - b.y) < 0.02));
        if (at >= 0) { const near = Math.hypot(p.pins[at].x - a.x, p.pins[at].y - a.y) < 0.02; leads[at] = [a, b]; ends[at] = near ? b : a; } else { body.moveTo(a.x, a.y); body.lineTo(b.x, b.y); }
      } else if (q.t === 'text') text.push({ ...apply(p.m, q.x, q.y - q.size * 0.35), s: q.size * k, text: q.text, a: q.anchor });
      else {
        const o = new Path2D(); if (q.t === 'rect') o.rect(q.x0, q.y0, q.x1 - q.x0, q.y1 - q.y0); else if (q.t === 'circle') { o.moveTo(q.cx + q.r, q.cy); o.arc(q.cx, q.cy, q.r, 0, 7); } else o.addPath(new Path2D(q.d));
        (q.fill ? fill : body).addPath(o, m);
      }
    }
    // トランジスタの中の電流の通り道
    const L = (l) => l.map(([x, y]) => apply(p.m, x, y));
    const route = /^[np]pn$|^pnp$/.test(p.kind) ? { 3: L([[2, -4], [2, -2], [-0.8, -0.6]]), 1: L([[-4, 0], [-0.8, 0]]), 2: L([[2, 4], [2, 2], [-0.8, 0.6]]) } : /mos$/.test(p.kind) ? { 3: L([[2, -4], [2, -1.5], [-0.6, -1.5], [-0.6, 0]]), 1: L([[-4, 0], [-1.2, 0]]), 2: L([[2, 4], [2, 1.5], [-0.6, 1.5], [-0.6, 0]]) } : null;
    return (p.shape = { body, fill, leads, ends, text, route });
  }
  function dots(key, pts, i, dt) {
    let len = 0; for (let k = 1; k < pts.length; k++) len += Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y);
    const GAP = 2.2, f = Math.abs(i) / st.imax; if (!(f > 2e-4) || len < 0.1) return;
    // 電流は桁で違うので、速さは平方根で縮める（大きいほど速いのは同じ）
    let ph = ((st.phase.get(key) || 0) + Math.sign(i) * Math.sqrt(f) * 9 * st.flow * dt) % GAP; if (ph < 0) ph += GAP; st.phase.set(key, ph);
    const r = clamp(2.1 / st.cam.s, 0.16, 0.42);
    for (let s = ph, k = 1, at = 0; s < len; s += GAP) {
      let d = Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y);
      while (s > at + d && k < pts.length - 1) { at += d; k++; d = Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y); }
      const u = d ? (s - at) / d : 0, x = pts[k - 1].x + (pts[k].x - pts[k - 1].x) * u, y = pts[k - 1].y + (pts[k].y - pts[k - 1].y) * u; g.moveTo(x + r, y); g.arc(x, y, r, 0, 7);
    }
  }
  function draw(dt) {
    const { cam, bench: b } = st, d = b.drawing, on = !!b.live, W = cv.width / dpr, H = cv.height / dpr;
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.fillStyle = '#0b0e12'; g.fillRect(0, 0, W, H);
    g.setTransform(dpr * cam.s, 0, 0, dpr * cam.s, dpr * cam.x, dpr * cam.y); g.lineCap = 'round'; g.lineJoin = 'round';
    if (st.tool != null && cam.s > 5) { g.fillStyle = '#2a3340'; for (let x = Math.ceil(-cam.x / cam.s); x < (W - cam.x) / cam.s; x += 2) for (let y = Math.ceil(-cam.y / cam.s); y < (H - cam.y) / cam.s; y += 2) g.fillRect(x - 0.06, y - 0.06, 0.12, 0.12); }
    const lw = clamp(2.2 / cam.s, 0.18, 0.6);
    let vm = 0, im = 0; const reads = new Map();
    if (on) for (const p of d.parts) if (!p.power) { const r = b.read(p); reads.set(p, r); for (const v of r.V) vm = Math.max(vm, Math.abs(v)); if (p.els.length) for (const i of r.I) im = Math.max(im, Math.abs(i)); }
    // 色と点の速さの基準: 最近の最大（ゆっくり下がる）
    const decay = Math.exp(-dt / 4); st.vmax = Math.max(vm, st.vmax * decay, 0.5); st.imax = Math.max(im, st.imax * decay, 1e-6);
    const col = (i) => (on && i >= 0 ? mix(b.v(i)) : '#76808e');
    // 線
    g.lineWidth = lw;
    for (const w of d.wires) { g.strokeStyle = col(w.idx); g.beginPath(); g.moveTo(w.a.x, w.a.y); g.lineTo(w.b.x, w.b.y); g.stroke(); }
    if (!d.joints) { const n = new Map(); for (const q of [...d.wires.flatMap((w) => [w.a, w.b]), ...d.parts.flatMap((p) => p.pins)]) { const k = `${q.x.toFixed(2)},${q.y.toFixed(2)}`, o = n.get(k) || { x: q.x, y: q.y, n: 0 }; o.n++; n.set(k, o); } d.joints = [...n.values()].filter((o) => o.n > 2); d.open = d.type === 'sheet' ? [...n.values()].filter((o) => o.n === 1) : []; }
    g.fillStyle = '#c4ccd8'; g.beginPath(); for (const j of d.joints) { g.moveTo(j.x + lw * 1.3, j.y); g.arc(j.x, j.y, lw * 1.3, 0, 7); } g.fill();
    if (d.open.length) { g.strokeStyle = '#e6b450'; g.lineWidth = lw * 0.6; g.beginPath(); for (const j of d.open) { g.moveTo(j.x + lw * 1.8, j.y); g.arc(j.x, j.y, lw * 1.8, 0, 7); } g.stroke(); }
    // 部品
    for (const p of d.parts) {
      const s = shape(p), r = reads.get(p), sel = st.sel?.part === p.id; g.lineWidth = lw;
      if (sel) { g.fillStyle = 'rgba(63,182,168,.22)'; g.fillRect(p.bbox.x0 - 0.8, p.bbox.y0 - 0.8, p.bbox.x1 - p.bbox.x0 + 1.6, p.bbox.y1 - p.bbox.y0 + 1.6); }
      if (p.kind === 'led' && r) { const f = clamp(r.i / 0.012, 0, 1.4), c = { x: (p.pins[0].x + p.pins[1].x) / 2, y: (p.pins[0].y + p.pins[1].y) / 2 }; if (f > 0.01) { const G = g.createRadialGradient(c.x, c.y, 0, c.x, c.y, 4.5), rgb = LED[String(p.raw).toLowerCase()] || LED.red; G.addColorStop(0, `rgba(${rgb},${Math.min(1, 0.25 + f)})`); G.addColorStop(0.35, `rgba(${rgb},${0.55 * Math.min(1, f)})`); G.addColorStop(1, `rgba(${rgb},0)`); g.fillStyle = G; g.beginPath(); g.arc(c.x, c.y, 4.5, 0, 7); g.fill(); } }
      let body = '#c4ccd8';
      if (p.power) body = col(p.idx?.[0] ?? -1);
      else if (on && p.pins.length === 2 && p.idx) { const [a, c] = p.pins, G = g.createLinearGradient(a.x, a.y, c.x, c.y); G.addColorStop(0.3, col(p.idx[0])); G.addColorStop(0.7, col(p.idx[1])); body = G; }
      g.strokeStyle = body; g.fillStyle = body; g.stroke(s.body); g.fill(s.fill);
      s.leads.forEach((l, k) => { if (!l) return; g.strokeStyle = p.idx ? col(p.idx[k]) : body; g.beginPath(); g.moveTo(l[0].x, l[0].y); g.lineTo(l[1].x, l[1].y); g.stroke(); });
    }
    // 電流の点
    if (on) {
      g.fillStyle = '#ffd83d'; g.beginPath();
      const I = b.flow((p, k) => (reads.get(p)?.I[k] ?? 0));
      d.wires.forEach((w, k) => dots(`w${k}`, [w.a, w.b], I[k], dt));
      for (const [p, r] of reads) {
        const s = shape(p);
        if (p.pins.length === 2) dots(p.id, [p.pins[0], p.pins[1]], r.I[0], dt);
        else p.pins.forEach((q, k) => { const path = s.route?.[q.num] || (s.ends[k] && [q, s.ends[k]]); if (path) dots(`${p.id}:${k}`, path, r.I[k], dt); });
      }
      g.fill();
    }
    // 文字
    const fs = clamp(11 / cam.s, 0.9, 1.7), txt = (t, x, y, size, a = 'left', c = '#9aa6b6') => { if (size * cam.s < 6.5) return; g.font = `${size}px sans-serif`; g.textAlign = a; g.fillStyle = c; g.fillText(t, x, y); };
    g.textBaseline = 'middle';
    for (const p of d.parts) {
      for (const t of shape(p).text) txt(t.text, t.x, t.y, t.s, t.a === 'middle' ? 'center' : t.a === 'end' ? 'right' : 'left', '#9aa6b6');
      if (p.power) { if (p.kind === 'power') continue; continue; }
      const r = p.bbox, horiz = r.x1 - r.x0 >= r.y1 - r.y0 || p.pins.length > 3, name = [p.ref, p.kind === 'switch' ? '' : p.value].filter(Boolean).join(' ');
      if (horiz) txt(name, (r.x0 + r.x1) / 2, r.y0 - fs * 0.7, fs, 'center', '#dfe5ee'); else { txt(p.ref, r.x1 + 0.5, (r.y0 + r.y1) / 2 - fs * 0.6, fs, 'left', '#dfe5ee'); txt(p.value, r.x1 + 0.5, (r.y0 + r.y1) / 2 + fs * 0.6, fs); }
      const q = reads.get(p);
      if (q) {
        // ならした値。切り替わりの一瞬の尖りで警告が出ないように、1 回の動きを抑える
        const a = st.avg.get(p.id) || { P: 0, i: 0, v: 0 }, k = 1 - Math.exp(-dt * 3), go = (o, x, m) => o + clamp(x - o, -(Math.abs(o) * 3 + m), Math.abs(o) * 3 + m) * k; a.P = go(a.P, q.P, 1); if (q.i != null) { a.i = go(a.i, q.i, 0.1); a.v = go(a.v, q.v, 20); } st.avg.set(p.id, a);
        const w = danger(p, a), kind = w.replace(/ [\d.].*/, ''); if (kind !== (st.warned.get(p.id) || '')) { st.warned.set(p.id, kind); st.log.event(now(), kind ? `警告 ${p.ref}: ${w}` : `${p.ref} の警告が消えた`); }
        if (w) { const ts = clamp(11 / cam.s, 0.9, 2.2); g.font = `bold ${ts}px sans-serif`; const tw = g.measureText(w).width, x = clamp((r.x0 + r.x1) / 2, (-cam.x + 4) / cam.s + tw / 2, (W - cam.x - 4) / cam.s - tw / 2), y = r.y1 + ts; g.fillStyle = '#7a1f1b'; g.fillRect(x - tw / 2 - 0.4, y - ts * 0.7, tw + 0.8, ts * 1.4); txt(w, x, y, ts, 'center', '#fff'); }
      }
    }
    for (const l of d.labels) txt(l.text, l.x + 0.3, l.y - fs * 0.7, fs, 'left', '#9fd3ff');
    for (const m of markers()) {
      const c = { power: '#ff9d3d', signal: '#5ab8ff', out: '#c792ff' }[m.role], sel = m.name && st.sel?.src === m.name; g.strokeStyle = sel ? '#3fb6a8' : c; g.lineWidth = lw; g.beginPath(); g.moveTo(m.px, m.py); g.lineTo(m.px, m.y + 1.3); g.moveTo(m.x + 1.3, m.y); g.arc(m.x, m.y, 1.3, 0, 7); g.stroke();
      txt({ power: '+', signal: '~', out: '▷' }[m.role], m.x, m.y, 1.8, 'center', c); txt(`${ROLE[m.role]}${m.name ? ` ${m.name}` : ''}`, m.x + 1.7, m.y, fs, 'left', c);
    }
    if (st.sel?.node) { g.strokeStyle = '#3fb6a8'; g.lineWidth = lw * 0.8; for (const w of d.wires) if (w.node === st.sel.node) { const n = { x: (w.b.y - w.a.y), y: -(w.b.x - w.a.x) }, l = Math.hypot(n.x, n.y) || 1; for (const z of [-1, 1]) { g.beginPath(); g.moveTo(w.a.x + (n.x / l) * lw * 1.6 * z, w.a.y + (n.y / l) * lw * 1.6 * z); g.lineTo(w.b.x + (n.x / l) * lw * 1.6 * z, w.b.y + (n.y / l) * lw * 1.6 * z); g.stroke(); } } }
    if (st.ghost) { const { a, b: e } = st.ghost, kind = TOOLS[st.tool]?.[1]; g.strokeStyle = '#3fb6a8'; g.lineWidth = lw * 1.4; g.setLineDash(kind === 'wire' ? [] : [0.8, 0.8]); g.beginPath(); const pts = routeL(a, e, Math.abs(e.x - a.x) >= Math.abs(e.y - a.y)); pts.forEach((q, k) => (k ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y))); g.stroke(); g.setLineDash([]); for (const q of [a, e]) { g.beginPath(); g.arc(q.x, q.y, 0.7, 0, 7); g.stroke(); } }
  }

  function drawScopes() {
    const W = sc.width / dpr, H = sc.height / dpr, n = st.scopes.length; if (!n || !W) return;
    const h = H / n, L = st.bench.live, t1 = L?.t ?? 0, span = 4 * st.rate;
    sg.setTransform(dpr, 0, 0, dpr, 0, 0); sg.fillStyle = '#0b0e12'; sg.fillRect(0, 0, W, H); sg.textBaseline = 'alphabetic';
    st.scopes.forEach((s, k) => {
      const y0 = k * h + 16, ph = h - 20, tg = target(s), m = measureFast(s, t1 - span);
      sg.strokeStyle = '#333d4c'; sg.lineWidth = 1; sg.beginPath(); sg.moveTo(0, k * h + 0.5); sg.lineTo(W, k * h + 0.5); sg.stroke();
      if (st.sel?.scope === s) { sg.fillStyle = 'rgba(63,182,168,.12)'; sg.fillRect(0, k * h, W, h); }
      sg.font = '11px sans-serif'; sg.textAlign = 'left'; sg.fillStyle = '#dfe5ee'; sg.fillText(tg?.name || '（消えた所）', 6, k * h + 12);
      if (!m) return;
      const lo = s.zoom ? m.lo : Math.min(0, m.lo), hi = s.zoom ? m.hi : Math.max(0, m.hi), flat = hi - lo < 1e-9 + Math.abs(hi) * 1e-6, a = flat ? lo - 1 : lo, z = flat ? hi + 1 : hi;
      const Y = (v) => y0 + ph - ((v - a) / (z - a)) * ph;
      if (a <= 0 && z >= 0) { sg.strokeStyle = '#3a4656'; sg.beginPath(); sg.moveTo(0, Y(0)); sg.lineTo(W, Y(0)); sg.stroke(); }
      const line = (arr, YY, color) => { sg.strokeStyle = color; sg.lineWidth = 1.6; sg.beginPath(); let px = null, mn = 0, mx = 0, go = false; for (let i = m.from; i < s.t.length; i++) { const x = Math.floor(((s.t[i] - (t1 - span)) / span) * W), y = YY(arr[i]); if (x === px) { if (y < mn) mn = y; if (y > mx) mx = y; continue; } if (px != null) { sg.lineTo(px, mn); if (mx !== mn) sg.lineTo(px, mx); } if (!go) { sg.moveTo(x, y); go = true; } px = x; mn = mx = y; } if (px != null) { sg.lineTo(px, mn); sg.lineTo(px, mx); } sg.stroke(); };
      if (s.i.length) { const q = Math.max(m.ihi, -m.ilo, 1e-12); const il = Math.min(0, m.ilo), ih = Math.max(0, m.ihi), d = ih - il < q * 1e-6 ? 1 : ih - il; line(s.i, (v) => y0 + ph - ((v - il) / d) * ph, 'rgba(255,216,61,.8)'); }
      line(s.v, Y, '#3fe27a');
      const last = s.v[s.v.length - 1]; sg.textAlign = 'right'; sg.fillStyle = '#3fe27a'; let x = W - 6; const put = (t, c) => { sg.fillStyle = c; sg.fillText(t, x, k * h + 12); x -= sg.measureText(t).width + 10; };
      put(s.zoom ? `揺れ ${formatValue(m.hi - m.lo, 'V', 3)}（拡大）` : `最大 ${formatValue(m.hi, 'V')} 最小 ${formatValue(m.lo, 'V')}`, '#8fbf9f'); put(formatValue(last, 'V'), '#3fe27a'); if (s.i.length) put(formatValue(s.i[s.i.length - 1], 'A'), '#ffd83d');
    });
  }
  function measureFast(s, from) {
    let k = 0; while (k < s.t.length && s.t[k] < from) k++; if (s.t.length - k < 2) return null;
    const m = { from: k, hi: -Infinity, lo: Infinity, ihi: -Infinity, ilo: Infinity };
    for (let i = k; i < s.t.length; i++) { if (s.v[i] > m.hi) m.hi = s.v[i]; if (s.v[i] < m.lo) m.lo = s.v[i]; if (s.i.length) { if (s.i[i] > m.ihi) m.ihi = s.i[i]; if (s.i[i] < m.ilo) m.ilo = s.i[i]; } }
    return m;
  }

  function stop() { cancelAnimationFrame(st.raf); }
  function close() { stop(); ctx.close(); }
  /** 端末の戻る操作。中で戻る所があれば true */
  function back() {
    const m = $('.bench-menu'); if (m && !m.hidden) { m.hidden = true; return true; }
    if (st.pick) { st.pick = null; banner(); return true; }
    if (st.tool != null) { $('[data-tool=""]').click(); return true; }
    if (st.sel) { select(null); return true; }
    stop(); return false;
  }
  window.addEventListener('resize', () => { if (cv?.isConnected && !ctx.root.hidden) { layout(); } });
  return { open, back, stop, state: st, load, frame };
}
