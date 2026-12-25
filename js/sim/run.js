// シミュレーションを実行する（画面とテストで共通）
//
// SPICE 指令（project.sim.directives、またはネットリストの中）を LTspice と同じ意味で使う:
//   .param・.func（{式} の値）、.step（値を変えて繰り返す）、.meas・.four（結果から値を取り出す）、.temp、
//   解析の文（.op .dc .ac .tran .noise .tf）があれば画面の設定より優先する
import { Simulator, SimError } from './engine.js';
import { buildCircuit, simSettings, analysisParams, tieIsolated } from './circuit.js';
import { parseSpice, flatten, toCircuit, writeSpice, spiceName, SpiceError } from './spice.js';
import { evalConst, splitAssign, parseFunc, ExprError, resolveParams, setRandomSeed } from './expr.js';
import { parseMeas, runMeasures, parseFour, fourier, parseStep, stepCombos, dataset, MeasError } from './measure.js';
import { parseValue, formatValue } from './units.js';
import { DIODES, BJTS, MOSFETS, lookup, UNIVERSAL_OPAMP, UNIVERSAL_RE } from './models.js';

const wrap = (fn) => { try { return fn(); } catch (e) { if (e instanceof SpiceError || e instanceof ExprError || e instanceof MeasError) throw new SimError(e.message); throw e; } };

/** SPICE の数（M = ミリ）を画面の設定の書き方（SI）に直す */
const si = (t) => { const v = parseValue(t, { spice: true }); if (!Number.isFinite(v)) throw new SimError(`数として読めません: ${t}`); return String(v); };

/** 解析の文（.tran など）→ 画面の設定と同じ形 */
export function analysisFromLine(line, base) {
  const a = structuredClone(base);
  const t = line.trim().split(/\s+/);
  const kind = t[0].toLowerCase().slice(1);
  const outSpec = (s) => {
    const m = String(s || '').match(/^([VI])\(([^,)]+)(?:,([^)]+))?\)$/i);
    if (!m) throw new SimError(`${line}: 出力は V(ノード) か V(ノード,ノード) で書きます`);
    if (m[1].toUpperCase() === 'I') return { out: '', ref: '', iout: m[2].trim() };
    return { out: m[2].trim(), ref: (m[3] || '').trim(), iout: '' };
  };
  // V(a, b) のように括弧の中に空白があっても 1 つにまとめる
  const joined = line.trim().replace(/\(\s*([^)]*?)\s*\)/g, (x, inner) => `(${inner.replace(/\s+/g, '')})`).split(/\s+/);
  switch (kind) {
    case 'op': a.type = 'op'; break;
    case 'tran': {
      const nums = t.slice(1).filter((x) => !/^(uic|startup|steady|nodiscard|step)$/i.test(x));
      if (t.some((x) => /^(steady|step)$/i.test(x))) throw new SimError(`${line}: steady・step は扱えません`);
      a.type = 'tran';
      if (nums.length === 1) { a.tran.tstop = si(nums[0]); a.tran.tstep = String(Number(si(nums[0])) / 1000); }
      else { a.tran.tstep = si(nums[0]); a.tran.tstop = si(nums[1]); }
      // LTspice の刻み 0 は「自動」
      if (!(Number(a.tran.tstep) > 0)) a.tran.tstep = String(Number(a.tran.tstop) / 1000);
      a.tran.tstart = nums[2] ? si(nums[2]) : '0';
      a.tran.tmax = nums[3] ? si(nums[3]) : '';
      a.tran.uic = t.some((x) => /^uic$/i.test(x));
      a.tran.startup = t.some((x) => /^startup$/i.test(x));
      break;
    }
    case 'ac': {
      if (/^list$/i.test(t[1] || '')) { a.type = 'ac'; a.ac = { scale: 'list', list: t.slice(2).map(si).join(' ') }; break; }
      if (!/^(dec|oct|lin)$/i.test(t[1] || '')) throw new SimError(`${line}: .ac は dec・oct・lin・list で書きます`);
      a.type = 'ac'; a.ac = { scale: t[1].toLowerCase(), points: si(t[2]), fstart: si(t[3]), fstop: si(t[4]) };
      break;
    }
    case 'dc': {
      const r = t.slice(1).filter((x) => !/^lin$/i.test(x));
      const li = r.findIndex((x) => /^list$/i.test(x)), sc = r.findIndex((x) => /^(dec|oct)$/i.test(x));
      if (li >= 0 && li < 2) { const q = r.filter((x, i) => i !== li); a.type = 'dc'; a.dc = { src: q[0], scale: 'list', list: q.slice(1).map(si).join(' '), src2: '' }; break; }
      const scale = sc >= 0 && sc < 2 ? r.splice(sc, 1)[0].toLowerCase() : 'lin';
      if (r.some((x) => /^(dec|oct|list)$/i.test(x))) throw new SimError(`${line}: 2 つ目の電源は等間隔（lin）だけ扱えます`);
      a.type = 'dc'; a.dc = { src: r[0], scale, start: si(r[1]), stop: si(r[2]), step: si(r[3]), src2: r[4] || '', start2: r[5] ? si(r[5]) : '', stop2: r[6] ? si(r[6]) : '', step2: r[7] ? si(r[7]) : '' };
      break;
    }
    case 'noise': {
      const o = outSpec(joined[1]);
      if (o.iout) throw new SimError(`${line}: 雑音の出力は電圧 V(…) で書きます`);
      a.type = 'noise';
      if (/^list$/i.test(joined[3] || '')) { a.noise = { ...o, src: joined[2], scale: 'list', list: joined.slice(4).map(si).join(' ') }; break; }
      a.noise = { ...o, src: joined[2], scale: (joined[3] || 'dec').toLowerCase(), points: si(joined[4]), fstart: si(joined[5]), fstop: si(joined[6]) };
      break;
    }
    case 'tf': { a.type = 'tf'; a.tf = { ...outSpec(joined[1]), src: joined[2] }; break; }
    default: throw new SimError(`${line}: 解析の文を読めません`);
  }
  return a;
}

/**
 * SPICE 指令を読む
 * @returns { paramLines, funcs, params, analysis（行。無ければ null）, steps, meas, fours, temp, notes, deck（ネットリストで計算するときの parseSpice の結果） }
 */
export function readDirectives(s) {
  const d = { paramLines: [], funcs: new Map(), analysis: null, steps: [], meas: [], fours: [], temp: 27, notes: [], deck: null, ics: [], nodesets: [], options: {}, net: null, waves: [], measLines: [] };
  let lines = [];
  // 指令の欄（行の続き + と注釈 ; も扱う）。.param・.func はネットリストより先に読む（ネットリストの {式} で使える）
  const own = String(s.directives || '').replace(/\r/g, '').split('\n').reduce((acc, raw) => {
    const l = raw.replace(/;.*$/, '').trimEnd();
    if (!l.trim() || /^\s*\*/.test(l)) return acc;
    if (/^\s*\+/.test(l) && acc.length) acc[acc.length - 1] += ' ' + l.replace(/^\s*\+/, ''); else acc.push(l.trim());
    return acc;
  }, []);
  for (const l of own) {
    const low = l.toLowerCase();
    if (/^\.params?\b/.test(low)) d.paramLines.push(l);
    else if (low.startsWith('.func')) wrap(() => { const f = parseFunc(l); d.funcs.set(f.name, f); });
    else if (!low.startsWith('.')) throw new SimError(`SPICE 指令の欄には「.」で始まる文だけを書きます: ${l}（部品は回路図に置くか、ネットリストを読み込んでください）`);
    else lines.push(l);
  }
  if (s.useDeck) {
    const st0 = stepFirst([...lines, ...String(s.deck).split(/\r?\n/)].filter((l) => /^\s*\.step\b/i.test(l)).map((l) => wrap(() => parseStep(l.trim()))));
    d.deck = wrap(() => parseSpice(s.deck, { params: paramValues(d.paramLines, st0, d.funcs), funcs: d.funcs }));
    lines = [...d.deck.analyses, ...d.deck.directives, ...lines];
    // .param は parseSpice が評価済み。.step で変えるときに評価し直せるよう、元の行も取る（後に書いた方が勝つ）
    d.paramLines = [...d.paramLines, ...deckParamLines(s.deck)];
    for (const [k, f] of d.deck.funcs) d.funcs.set(k, f);
    if (d.deck.includes.length) d.notes.push(`${d.deck.includes.join('・')}: ファイルは読めないので、使うモデルはライブラリに貼ってください`);
  }
  for (const l of lines) {
    const low = l.toLowerCase();
    if (/^\.(op|dc|ac|tran|noise|tf)\b/.test(low)) { d.analysis = l; continue; }
    if (low.startsWith('.step')) { d.steps.push(wrap(() => parseStep(l))); continue; }
    if (/^\.meas(ure)?\b/.test(low)) { d.measLines.push(l); continue; }
    if (/^\.four(ier)?\b/.test(low)) { d.fours.push(wrap(() => parseFour(l))); continue; }
    if (low.startsWith('.temp')) { const v = parseValue(l.split(/\s+/)[1], { spice: true }); if (!Number.isFinite(v)) throw new SimError(`${l}: 温度を読めません`); d.temp = v; continue; }
    if (/^\.(lib|include|inc)\b/.test(low)) { d.notes.push(`${l}: ファイルは読めないので、中身をライブラリに貼ってください`); continue; }
    if (/^\.(ic|nodeset)\b/.test(low)) {
      const to = low.startsWith('.ic') ? d.ics : d.nodesets, items = [...l.matchAll(/\b([VI])\s*\(\s*([^)]+?)\s*\)\s*=\s*(\{[^}]*\}|\S+)/gi)];
      if (!items.length) throw new SimError(`${l}: 「V(ノード)=値」「I(インダクタ)=値」で書きます`);
      for (const m of items) to.push({ k: m[1].toUpperCase(), name: m[2], expr: m[3] });
      continue;
    }
    if (/^\.opt(ions?)?\b/.test(low)) {
      const unused = [];
      for (const m of l.replace(/^\.\S+/, '').matchAll(/([a-z]\w*)(?:\s*=\s*(\S+))?/gi)) {
        const k = m[1].toLowerCase(), v = m[2] == null ? NaN : parseValue(m[2], { spice: true });
        if (['reltol', 'abstol', 'vntol', 'tnom', 'temp', 'maxstep'].includes(k) && Number.isFinite(v)) d.options[k] = v;
        else if (!['plotwinsize', 'numdgt', 'measdgt', 'method', 'baudrate', 'noopiter', 'list', 'nomarch', 'meascplxfmt'].includes(k)) unused.push(k);
      }
      if (d.options.temp != null) d.temp = d.options.temp;
      if (unused.length) d.notes.push(`.options の ${unused.join('・')} は使わずに計算します`);
      continue;
    }
    if (low.startsWith('.net')) {
      const q = l.slice(4).replace(/\(\s*([^)]*?)\s*\)/g, (x, i) => `(${i.replace(/\s+/g, '')})`).trim().split(/\s+/), o = q[0]?.match(/^([VI])\(([^,)]+)(?:,([^)]+))?\)$/i), kv = Object.fromEntries(splitAssign(l).map((x) => [x.name.toLowerCase(), x.expr]));
      const src = o ? q[1] : q[0];
      if (!src || src.includes('=')) throw new SimError(`${l}: 「.net V(出力) 入力の源 [Rin=50] [Rout=50]」で書きます`);
      d.net = { src, out: o && o[1].toUpperCase() === 'V' ? { a: o[2], b: o[3] || '0' } : null, rElem: o && o[1].toUpperCase() === 'I' ? o[2] : null, rin: kv.rin, rout: kv.rout };
      continue;
    }
    if (low.startsWith('.wave')) {
      const q = l.match(/^\.wave\s+("[^"]+"|\S+)\s+(\d+)\s+(\S+)\s+([\s\S]+)$/i), bits = Number(q?.[2]), rate = q ? parseValue(q[3], { spice: true }) : NaN;
      if (!q || ![8, 16, 24, 32].includes(bits) || !(rate >= 1 && rate <= 4294967)) throw new SimError(`${l}: 「.wave 名前.wav 16 48k V(L) V(R)」で書きます（ビット数は 8・16・24・32）`);
      d.waves.push({ file: q[1].replace(/"/g, '').replace(/^.*[\\/]/, ''), bits, rate: Math.round(rate), signals: q[4].match(/[VI]\([^)]*\)/gi) || [] });
      continue;
    }
    if (/^\.(save|probe|print|plot|backanno|width|global|machine|savebias|loadbias)\b/.test(low)) { if (!/^\.(backanno|save|probe|print|plot|width|global)\b/.test(low)) d.notes.push(`${l.split(/\s+/)[0]} は使わずに計算します`); continue; }
    throw new SimError(`扱えない指令: ${l}`);
  }
  d.params = paramValues(d.paramLines, stepFirst(d.steps), d.funcs);
  d.meas = measOf(d, d);
  return d;
}

/** .step param の最初の値（.param を書かなくても使えるように） */
const stepFirst = (steps) => new Map(steps.filter((s) => s.target.kind === 'param').map((s) => [s.target.name.toLowerCase(), s.values[0]]));

/** .meas を読む。AT・TD・FROM・TO の {式} は、その組の .param で数にする */
const measOf = (d, scope) => d.measLines.map((l) => wrap(() => parseMeas(l.replace(/\b(AT|TD|FROM|TO)(\s*=\s*|\s+)\{([^{}]*)\}/gi, (all, k, eq, ex) => `${k}${eq}${evalConst(ex, scope)}`))));

/** ネットリストのサブ回路の外の .param 行 */
function deckParamLines(text) {
  const out = [];
  let depth = 0;
  for (const raw of String(text).split(/\r?\n/).slice(1)) {
    const l = raw.trim(), low = l.toLowerCase();
    if (low.startsWith('.subckt')) depth++;
    else if (low.startsWith('.ends')) depth--;
    else if (!depth && /^\.params?\b/.test(low)) out.push(l);
  }
  return out;
}

/** .param を順に評価（fixed の名前は .step の値のまま変えない） */
function paramValues(lines, fixed, funcs) {
  return wrap(() => resolveParams(lines.flatMap((l) => splitAssign(l.replace(/^\.params?\s*/i, ''))), new Map(fixed), funcs, fixed));
}

/** 回路を作る（回路図か、読み込んだネットリスト） */
function makeCircuit(project, s, d, scope, opt) {
  if (!d.deck) return buildCircuit(project, { netlist: opt.netlist, scope });
  return wrap(() => {
    const deck = parseSpice(s.deck, { params: scope.params, funcs: scope.funcs, keepParams: true });
    const lib = parseSpice(s.lib || '', { title: false, params: scope.params, funcs: scope.funcs });
    const models = new Map([...lib.models, ...deck.models]), subckts = new Map([...lib.subckts, ...deck.subckts]);
    // .step のモデルの値
    for (const { model, param, value } of opt.modelSteps || []) { const m = models.get(model); if (m) models.set(model, { ...m, params: { ...m.params, [param]: value } }); else throw new SpiceError(`.step: モデル ${model} がありません`); }
    // .model の無い型番（LTspice の標準ライブラリの 1N4148・2N3904 など）は、内蔵モデルにあれば使う
    const warnings = [], borrowed = [];
    for (const e of deck.elements) {
      const nm = e.modelName, k = nm?.toLowerCase();
      if (!k || models.has(k)) continue;
      const m = e.type === 'D' ? lookup(DIODES, nm) : e.type === 'Q' ? lookup(BJTS, nm) : e.type === 'M' ? lookup(MOSFETS, nm) : null;
      if (!m) continue;
      const { type, ...p } = m.m ?? m;
      models.set(k, e.type === 'M' ? { name: nm, type: 'vdmos', params: { VTO: p.VTO, KP: p.KP, LAMBDA: p.LAMBDA, CGS: p.CGSO, CGD: p.CGDO, IS: p.IS, ...(type === 'pmos' ? { PCHAN: 1 } : {}) } } : { name: nm, type: type || 'd', params: p });
      borrowed.push(nm);
    }
    for (const e of deck.elements) if (e.type === 'X' && UNIVERSAL_RE.test(e.subckt) && !subckts.has(e.subckt.toLowerCase())) {
      subckts.set(e.subckt.toLowerCase(), parseSpice(UNIVERSAL_OPAMP).subckts.get('level2')); borrowed.push(`${e.name}（${e.subckt}）`);
    }
    const elements = flatten(deck, { models, subckts, ci: true });
    if (borrowed.length) warnings.push(`${borrowed.join('・')}: .model が無いので、Pocket EDA の内蔵モデルで計算します`);
    tieIsolated(elements, warnings);
    if (!elements.some((e) => e.n.includes('0'))) warnings.push('ノード 0（GND）につながる素子がありません');
    return { circuit: toCircuit(elements), rows: [], warnings, deck: true };
  });
}

/** 計算する回路の素子と設定を、計算せずに取り出す。analysis: 使う解析（指令・.tran の文があればそれ） */
export function circuitOf(project, opt = {}) {
  const s = simSettings(project), d = readDirectives(s);
  const b = makeCircuit(project, s, d, { params: d.params, funcs: d.funcs }, opt);
  const analysis = d.analysis ? wrap(() => analysisFromLine(d.analysis.replace(/\{([^{}]*)\}/g, (x, ex) => String(evalConst(ex, d))), s.analysis)) : s.analysis;
  return { ...b, d, s, analysis };
}

/**
 * @param opt { netlist, analysis（設定を上書き）, override: Map(素子名 → 値)（チューニング）, onProgress, shouldStop }
 * @returns {
 *   type, names, warnings, rows, ms, meas: [{ name, value, step }], four: [{ signal, step, dc, harm, thd }],
 *   op:    { values, devices }                         動作点
 *   dc:    { x, y, groups, src, src2 }                 直流スイープ
 *   ac:    { f, re, im }                               交流
 *   tran:  { t, y, steps, rejects }                    過渡
 *   noise: { f, onoise, inoise, gain, contrib, totalOut, totalIn, out, src }  雑音
 *   tf:    { gain, rin, rout, out, src }               伝達関数
 *   stepRuns: [{ label, values, …上と同じ }]（.step があるとき。最初の 1 つは上と同じ）
 * }
 */
export async function runSimulation(project, opt = {}) {
  const t0 = Date.now();
  const s = simSettings(project);
  const d = readDirectives(s);
  let a = opt.analysis || s.analysis;
  if (!opt.analysis && d.analysis) a = wrap(() => analysisFromLine(d.analysis.replace(/\{([^{}]*)\}/g, (x, ex) => String(evalConst(ex, d))), s.analysis));
  if (d.deck && !d.analysis && !opt.analysis) throw new SimError('読み込んだネットリストに解析の文（.tran・.ac・.dc・.op・.noise・.tf）がありません');
  const p = analysisParams(a);
  let combos = wrap(() => stepCombos(d.steps));
  const steps = combos.length;
  if (opt.single) combos = combos.slice(0, 1); // .step の最初の組だけ
  const runs = [];
  const warnings = [...d.notes];
  let first = null;
  for (let ci = 0; ci < combos.length; ci++) {
    const combo = combos[ci];
    const fixed = new Map();
    let temp = d.temp;
    const named = [], modelSteps = [];
    for (const { target, value } of combo) {
      if (target.kind === 'param') fixed.set(target.name.toLowerCase(), value);
      else if (target.kind === 'temp') temp = value;
      else if (target.kind === 'model') modelSteps.push({ model: target.model, param: target.param, value });
      else named.push({ name: target.name, value });
    }
    setRandomSeed(ci + 1); // mc()・gauss() は組ごとに違う値、やり直しても同じ値
    const params = paramValues(d.paramLines, fixed, d.funcs);
    const scope = { params, funcs: d.funcs };
    const b = makeCircuit(project, s, d, scope, { ...opt, modelSteps });
    if (!first) { first = b; warnings.push(...b.warnings); }
    const els = b.circuit.elements;
    if (!d.deck) for (const { model, param, value } of modelSteps) {
      const hit = els.filter((e) => e.modelName?.toLowerCase() === model);
      if (!hit.length) throw new SimError(`.step: モデル ${model} を使う部品がありません（部品のモデルで「SPICE」を選んだものだけ変えられます）`);
      for (const e of hit) e.model = { ...e.model, [param]: value };
    }
    opt.patch?.(els); // 素子を直接書き換える（波形で設計: 部品の値と信号源）
    if (opt.override) for (const e of els) if (opt.override.has(e.name)) e.value = opt.override.get(e.name);
    for (const { name, value } of named) {
      const e = els.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!e) throw new SimError(`.step: ${name} が回路にありません（.step param 名前 … か、電源・部品の名前）`);
      if (e.type === 'V' || e.type === 'I') { e.dc = value; delete e.wave; }
      else if (['R', 'C', 'L'].includes(e.type)) e.value = value;
      else throw new SimError(`.step: ${name} の値は変えられません（電源・抵抗・コンデンサ・インダクタだけ）`);
    }
    if (a.type === 'ac' && !els.some((e) => (e.type === 'V' || e.type === 'I') && e.ac && e.ac.mag)) {
      // 足した信号源・回路図の交流電源のうち最初の 1 つを AC 1 にする（何度も止まるより、知らせて進める）
      const cand = [...s.sources.map((x) => x.name), ...(opt.netlist?.simSources || []).filter((x) => x.kind === 'vac').map((x) => x.ref)];
      const e = els.find((x) => (x.type === 'V' || x.type === 'I') && cand.some((c) => c && c.toLowerCase() === x.name.toLowerCase()));
      if (!e) throw new SimError('AC の大きさを入れた信号源がありません（信号源の「AC」に 1 などを入れてください）');
      e.ac = { mag: 1, ph: 0 };
      if (ci === 0) warnings.push(`AC の大きさを入れた信号源が無いので、${e.name} を AC 1 として計算しました（信号源の「AC」で変えられます）`);
    }
    const sim = new Simulator(b.circuit, { temp, ...Object.fromEntries(['reltol', 'abstol', 'vntol', 'tnom'].filter((k) => d.options[k] != null).map((k) => [k, d.options[k]])) });
    const pick = (list, what) => {
      const v = [], i = new Map();
      for (const c of list) {
        const val = wrap(() => evalConst(c.expr, scope));
        if (c.k === 'V') { const [p, q] = c.name.split(',').map((x) => x.trim()); const n = sim.findNode(p); if (!n || (q && q !== '0')) throw new SimError(`${what}: ノード ${c.name} が回路にありません（1 つのノードの電圧だけ指定できます）`); v.push([n, val]); } else { const e = sim.elements.find((x) => x.name.toLowerCase() === c.name.toLowerCase() && x.type === 'L'); if (!e) throw new SimError(`${what}: インダクタ ${c.name} が回路にありません`); i.set(e, val); }
      }
      return { v, i };
    };
    sim.nodeset = pick(d.nodesets, '.nodeset').v;
    const r = { label: combo.map((c) => `${c.target.name}=${formatValue(c.value)}`).join(' '), values: combo };
    if (a.type === 'op') {
      const q = sim.op();
      Object.assign(r, { names: q.names, op: { values: q.values, devices: q.devices, method: q.method } });
    } else if (a.type === 'dc') {
      if (!a.dc.src) throw new SimError('スイープする信号源を選んでください');
      const q = sim.dc(a.dc.src, p.values, a.dc.src2 || null, p.values2);
      Object.assign(r, { names: q.names, dc: { x: q.x, y: q.y, groups: q.groups, src: a.dc.src, src2: a.dc.src2 } });
    } else if (a.type === 'ac') {
      const q = sim.ac(p.freqs);
      if (d.net) {
        const rv = (x) => (x == null ? undefined : wrap(() => evalConst(x, scope)));
        const find = (x) => els.find((e) => e.name.toLowerCase() === x.toLowerCase() && e.type === 'R');
        if (d.net.rElem && !find(d.net.rElem)) throw new SimError(`.net: 抵抗 ${d.net.rElem} がありません`);
        const z = sim.net({ ...d.net, rElem: d.net.rElem && find(d.net.rElem).name, rin: rv(d.net.rin), rout: rv(d.net.rout) }, p.freqs);
        q.names.push(...z.names); q.re.push(...z.re); q.im.push(...z.im);
      }
      Object.assign(r, { names: q.names, ac: { f: q.f, re: q.re, im: q.im } });
    } else if (a.type === 'noise') {
      if (!a.noise.out) throw new SimError('雑音の出力のネットを選んでください');
      if (!a.noise.src) throw new SimError('雑音の入力の信号源を選んでください（入力換算に使います）');
      const q = sim.noise({ a: a.noise.out === 'GND' ? '0' : a.noise.out, b: a.noise.ref && a.noise.ref !== 'GND' ? a.noise.ref : '0' }, a.noise.src, p.freqs);
      Object.assign(r, { names: ['V(onoise)', 'V(inoise)'], noise: { ...q, out: a.noise.out, ref: a.noise.ref, src: a.noise.src } });
    } else if (a.type === 'tf') {
      if (!(a.tf.out || a.tf.iout)) throw new SimError('伝達関数の出力を選んでください');
      if (!a.tf.src) throw new SimError('伝達関数の入力の信号源を選んでください');
      const q = sim.tf(a.tf.iout ? { i: a.tf.iout } : { a: a.tf.out === 'GND' ? '0' : a.tf.out, b: a.tf.ref && a.tf.ref !== 'GND' ? a.tf.ref : '0' }, a.tf.src);
      Object.assign(r, { names: [], tf: { ...q, out: a.tf.iout ? `I(${a.tf.iout})` : `V(${a.tf.out}${a.tf.ref ? `,${a.tf.ref}` : ''})`, src: a.tf.src } });
    } else {
      const q = await sim.tran(p.tstep, p.tstop, {
        tstart: p.tstart, tmax: Math.min(p.tmax ?? Infinity, d.options.maxstep || Infinity), uic: p.uic, startup: p.startup, ic: pick(d.ics, '.ic'), shouldStop: opt.shouldStop,
        onProgress: opt.onProgress ? (f) => opt.onProgress((ci + f) / combos.length) : undefined,
      });
      Object.assign(r, { names: q.names, tran: { t: q.t, y: q.y, steps: q.steps, rejects: q.rejects } });
    }
    // .meas・.four
    const ds = dataset(r);
    r.meas = d.meas.length ? runMeasures(d.measLines.some((l) => l.includes('{')) ? measOf(d, scope) : d.meas, ds, scope) : [];
    r.four = [];
    if (r.tran) {
      for (const f of d.fours) for (const sig of f.signals) {
        const key = sig.replace(/\s+/g, '');
        const i = r.names.findIndex((n) => n.toLowerCase() === key.toLowerCase());
        if (i < 0) { r.four.push({ signal: sig, error: `${sig} が結果にありません` }); continue; }
        try { r.four.push({ signal: r.names[i], freq: f.freq, ...fourier(r.tran.t, r.tran.y[i], f.freq, f.nharm, f.nper) }); } catch (e) { r.four.push({ signal: sig, error: e.message }); }
      }
    } else if (d.fours.length && ci === 0) warnings.push('.four は過渡解析のときだけ計算します');
    runs.push(r);
    if (opt.shouldStop?.() && ci < combos.length - 1) throw new SimError('中止しました');
    if (opt.onProgress && a.type !== 'tran') { opt.onProgress((ci + 1) / combos.length); await new Promise((res) => setTimeout(res, 0)); }
  }
  const head = runs[0];
  const out = { ...head, type: a.type, warnings, rows: first.rows, elements: first.circuit.elements, deck: !!d.deck, analysisFrom: d.analysis && !opt.analysis ? d.analysis : null };
  out.meas = runs.flatMap((r) => r.meas.map((m) => ({ ...m, step: r.label })));
  out.four = runs.flatMap((r) => r.four.map((f) => ({ ...f, step: r.label })));
  if (runs.length > 1) out.stepRuns = runs;
  if (opt.single && steps > 1) warnings.push(`.step の ${steps} 通りのうち、最初の値だけで計算しました`);
  out.scope = { params: d.params, funcs: d.funcs };
  if (d.waves.length && out.tran) out.waves = d.waves;
  else if (d.waves.length) warnings.push('.wave は過渡解析のときだけ書き出せます');
  if (d.net && a.type !== 'ac') warnings.push('.net は AC 解析のときだけ計算します');
  out.ms = Date.now() - t0;
  return out;
}

/**
 * SPICE ネットリストを書き出す（ngspice の .cir か LTspice の .net）。SPICE 指令（.param・.step・.meas・.four・.temp）も書く。
 * ngspice は .step を読めないので注釈にする。部品名の .step（Pocket EDA の追加）は LTspice も読めないので注釈にする
 */
export function exportNetlist(project, { version = '', dialect = 'ngspice', netlist } = {}) {
  const s = simSettings(project);
  const lt = dialect === 'ltspice';
  if (s.useDeck) return s.deck.endsWith('\n') ? s.deck : `${s.deck}\n`;
  const d = readDirectives(s);
  const scope = { params: d.params, funcs: d.funcs };
  const b = buildCircuit(project, { netlist, scope });
  const a = d.analysis ? analysisFromLine(d.analysis, s.analysis) : s.analysis;
  const lines = [];
  if (!lt) lines.push('.options rshunt=1e12'); // 全ノードから GND へ 1TΩ（Pocket EDA の計算と同じ）
  if (d.temp !== 27) lines.push(`.temp ${d.temp}`);
  const ox = Object.entries(d.options).filter(([k]) => k !== 'temp' && (lt || k !== 'maxstep'));
  if (ox.length) lines.push(`.options ${ox.map(([k, v]) => `${k}=${v}`).join(' ')}`);
  for (const [k, l] of [['.ic', d.ics], ['.nodeset', d.nodesets]]) for (const c of l) if (lt || c.k === 'V') lines.push(`${k} ${c.k}(${c.name})=${c.expr}`);
  if (d.net && lt) lines.push(`.net ${d.net.out ? `V(${d.net.out.a}${d.net.out.b !== '0' ? `,${d.net.out.b}` : ''}) ` : d.net.rElem ? `I(${d.net.rElem}) ` : ''}${d.net.src}${d.net.rin ? ` Rin=${d.net.rin}` : ''}${d.net.rout ? ` Rout=${d.net.rout}` : ''}`);
  if (lt) for (const w of d.waves) lines.push(`.wave ${w.file} ${w.bits} ${w.rate} ${w.signals.join(' ')}`);
  for (const [, f] of d.funcs) lines.push(`.func ${f.name}(${f.args.join(',')}) {${f.body}}`);
  for (const st of d.steps) {
    const isElem = st.target.kind === 'name' && b.circuit.elements.some((e) => e.name.toLowerCase() === st.target.name.toLowerCase() && ['R', 'C', 'L'].includes(e.type));
    if (!lt) lines.push(`* ${st.line}（ngspice は .step を読めません）`);
    else if (isElem) lines.push(`* ${st.line}（部品名の .step は Pocket EDA だけ。LTspice では値を {名前} にして .step param で）`);
    else lines.push(st.line);
  }
  const srcName = (nm) => { const e = b.circuit.elements.find((x) => x.name.toLowerCase() === String(nm).toLowerCase()); return e ? spiceName(e.type, e.name) : nm; };
  lines.push(siToSpiceLine(analysisLineOf(a, srcName)));
  // ngspice の .meas は db(V(x)) ではなく vdb(x) と書く
  const ngMeas = (l) => l.replace(/\b(db|mag|ph|phase|re|real|im|imag)\(\s*V\(([^()]*)\)\s*\)/gi, (all, f, inner) => `v${{ db: 'db', mag: 'm', ph: 'p', phase: 'p', re: 'r', real: 'r', im: 'i', imag: 'i' }[f.toLowerCase()]}(${inner})`);
  for (const m of d.meas) lines.push(lt ? m.line : ngMeas(m.line));
  for (const f of d.fours) lines.push(`.four ${f.freq} ${f.nharm} ${f.nper} ${f.signals.join(' ')}`);
  const names = new Map();
  let deck = writeSpice(b.circuit, { title: `Pocket EDA ${version}: ${project.name}`, analyses: lines, dialect, params: d.params, funcs: d.funcs, names });
  const notes = b.rows.filter((r) => r.status !== 'on').map((r) => `* ${r.ref}（${r.value}）: ${r.note}`);
  deck = deck.replace(/\n/, `\n* 回路図のネット GND をノード 0 にしています${lt ? '（LTspice 形式）' : ''}\n${notes.join('\n')}${notes.length ? '\n' : ''}`);
  // .meas・.four の V(ネット名) を書き出したノード名に合わせる
  return deck.replace(/^(\.ic.*|\.nodeset.*|\.net.*|\.wave.*|\.meas.*|\.four.*|\.noise.*|\.tf.*)$/gim, (l) => l.replace(/\b(V|I|vdb|vm|vp|vr|vi)\(([^)]*)\)/gi, (all, k, inner) => (k.toUpperCase() !== 'I' ? `${k}(${inner.split(',').map((x) => names.get(x.trim()) || (x.trim() === 'GND' ? '0' : x.trim())).join(',')})` : all)));
}

const siToSpiceLine = (line) => line.replace(/(\d)M(?![eE][gG])/g, '$1Meg');
function analysisLineOf(a, sn = (x) => x) {
  if (a.type === 'op') return '.op';
  if (a.type === 'dc') return a.dc.scale === 'list' ? `.dc ${sn(a.dc.src)} list ${a.dc.list}` : `.dc ${a.dc.scale === 'dec' || a.dc.scale === 'oct' ? `${a.dc.scale} ` : ''}${sn(a.dc.src)} ${a.dc.start} ${a.dc.stop} ${a.dc.step}${a.dc.src2 ? ` ${sn(a.dc.src2)} ${a.dc.start2} ${a.dc.stop2} ${a.dc.step2}` : ''}`;
  if (a.type === 'ac') return a.ac.scale === 'list' ? `.ac list ${a.ac.list}` : `.ac ${a.ac.scale} ${a.ac.points} ${a.ac.fstart} ${a.ac.fstop}`;
  if (a.type === 'noise') return `.noise V(${a.noise.out}${a.noise.ref ? `,${a.noise.ref}` : ''}) ${sn(a.noise.src)} ${a.noise.scale === 'list' ? `list ${a.noise.list}` : `${a.noise.scale} ${a.noise.points} ${a.noise.fstart} ${a.noise.fstop}`}`;
  if (a.type === 'tf') return `.tf ${a.tf.iout ? `I(${sn(a.tf.iout)})` : `V(${a.tf.out}${a.tf.ref ? `,${a.tf.ref}` : ''})`} ${sn(a.tf.src)}`;
  return `.tran ${a.tran.tstep} ${a.tran.tstop} ${a.tran.tstart || 0}${a.tran.tmax ? ` ${a.tran.tmax}` : ''}${a.tran.uic ? ' uic' : ''}${a.tran.startup ? ' startup' : ''}`;
}
