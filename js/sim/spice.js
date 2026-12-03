// SPICE の文（ネットリスト・.model・.subckt）の読み書き
//
// 読む: R C L K V I E F G H B S W D Q M X の素子、.model（D NPN PNP NMOS PMOS VDMOS SW CSW）、.subckt〜.ends（入れ子・params:）、
//       .param・.func・{式}、LTspice の寄生分（Rser・Rpar・Cpar・Lser）、行の続き（先頭の +）、注釈（* と ;）
//       .lib・.include は中身を読めない（ファイルが無い）ので、ライブラリに貼ってもらう。JFET・伝送線路・POLY・Laplace は扱えない
// 書く: ngspice で読める形（KiCad の回路シミュレータと同じ ngspice）か LTspice の形。名前の頭の文字は素子の種類に合わせる

import { parseValue, spiceNum } from './units.js';
import { evalConst, splitAssign, parseFunc, printExpr } from './expr.js';

export class SpiceError extends Error {}

const num = (t) => {
  const v = parseValue(t, { spice: true });
  if (!Number.isFinite(v)) throw new SpiceError(`数として読めません: ${t}`);
  return v;
};

/** 行に分ける（続きの行をつなぎ、注釈を消す） */
export function spiceLines(text) {
  const out = [];
  for (const raw of String(text).replace(/\r/g, '').split('\n')) {
    let s = raw.replace(/;.*$/, '').replace(/\$ .*$/, '').trimEnd();
    if (!s.trim() || /^\s*\*/.test(s)) continue;
    if (/^\s*\+/.test(s)) { if (out.length) out[out.length - 1] += ' ' + s.replace(/^\s*\+/, ''); continue; }
    out.push(s.trim());
  }
  return out;
}

/** .model の文 → { name, type, params, meta } */
export function parseModelLine(line) {
  const m = line.match(/^\.model\s+(\S+)\s+([a-z]+)\s*\(?([\s\S]*?)\)?\s*$/i);
  if (!m) throw new SpiceError(`.model の書き方が違います: ${line}`);
  let type = m[2].toLowerCase();
  if (type === 'ako') throw new SpiceError(`.model ${m[1]}: AKO（別のモデルの写し）は扱えません。元のモデルの値を書いてください`);
  if (!MODEL_TYPES.includes(type)) throw new SpiceError(`.model ${m[1]}: 種類 ${m[2]} は扱えません（${MODEL_TYPES.map((x) => x.toUpperCase()).join('・')}）`);
  const params = {}, meta = {};
  const body = m[3].replace(/[()]/g, ' ');
  for (const kv of body.matchAll(/([a-z][a-z0-9_]*)\s*=\s*(\{[^}]*\}|[^\s=]+)/gi)) {
    const k = kv[1].toUpperCase();
    const v = parseValue(kv[2], { spice: true });
    // LTspice のモデルは mfg=… type=… iave=… のような説明の項目を持つ（数でなければ説明として残す）
    if (Number.isFinite(v)) params[k] = v; else meta[k] = kv[2];
  }
  // VDMOS の pchan（値なしの旗）
  if (type === 'vdmos' && /\bpchan\b/i.test(body.replace(/[a-z0-9_]+\s*=\s*\S+/gi, ''))) params.PCHAN = 1;
  if ((type === 'nmos' || type === 'pmos') && params.LEVEL && params.LEVEL !== 1) throw new SpiceError(`.model ${m[1]}: MOSFET はレベル 1（と LTspice の VDMOS）だけ扱えます（LEVEL=${params.LEVEL}）`);
  return { name: m[1], type, params, meta };
}
const MODEL_TYPES = ['d', 'npn', 'pnp', 'nmos', 'pmos', 'vdmos', 'sw', 'csw'];

/** 値と波形（V・I の行の後ろ） */
function parseSource(tokens) {
  const src = { dc: 0 };
  const s = tokens.join(' ').replace(/\b(rser|rpar|cpar)\s*=\s*\S+/gi, '');
  const dc = s.match(/^\s*(?:dc\s+)?([^\s(]+)(?=\s|$)/i);
  if (dc && !/^(ac|sin|pulse|pwl|exp)$/i.test(dc[1])) src.dc = num(dc[1]);
  const dcKw = s.match(/\bdc\s+([^\s(]+)/i);
  if (dcKw) src.dc = num(dcKw[1]);
  const ac = s.match(/\bac\s+([^\s(]+)(?:\s+([^\s(a-z][^\s(]*))?/i);
  if (ac) src.ac = { mag: num(ac[1]), ph: ac[2] ? num(ac[2]) : 0 };
  const w = s.match(/\b(sin|pulse|pwl|exp)\s*\(([^)]*)\)/i);
  if (w) src.wave = { type: w[1].toLowerCase(), p: w[2].trim().split(/[\s,]+/).filter(Boolean).map(num) };
  return src;
}

/** {式} を数に置き換える（B 素子の式は置き換えない） */
function substBraces(line, scope) {
  if (!line.includes('{')) return line;
  // 字句の頭の {…} だけ（KiCad のネット名 /~{RESET} の中の波括弧は式ではない）
  return line.replace(/(^|[\s=,(])\{([^{}]*)\}/g, (all, pre, ex) => {
    try { return pre + spiceNum(evalConst(ex, scope)); } catch (e) { throw new SpiceError(`${line.split(/\s+/)[0]}: {${ex}} を計算できません（${e.message}）`); }
  });
}

const ANALYSIS_RE = /^\.(op|dc|ac|tran|noise|tf)\b/i;
const DIRECTIVE_RE = /^\.(step|meas|measure|four|fourier|ic|nodeset|temp|options?|save|probe|print|plot|backanno|global|control|endc|end|width|savebias|loadbias|wave|net)\b/i;

/**
 * ネットリストを読む（ngspice・LTspice の書き方）
 * @param opt { title: 1 行目が題名か, params: Map, funcs: Map（外から与える .param・.func）, keepParams: 外の params を評価済みとして .param を読み直さない（.step） }
 * @returns { elements, models, subckts, analyses: [行], directives: [行], includes: [行], params, funcs, title }
 */
export function parseSpice(text, opt = {}) {
  const { title = true } = opt;
  // SPICE のファイルは 1 行目が題名（注釈の * で始まっていても題名）
  let body = String(text);
  const out = { elements: [], models: new Map(), subckts: new Map(), analyses: [], directives: [], includes: [], title: '', params: new Map(opt.params || []), funcs: new Map(opt.funcs || []) };
  if (title) { const i = body.indexOf('\n'); out.title = (i < 0 ? body : body.slice(0, i)).replace(/^\*\s*/, '').trim(); body = i < 0 ? '' : body.slice(i + 1); }
  const lines = spiceLines(body);
  // 1 回目: サブ回路の外の .param・.func（どこに書いてあっても回路全体で使える。LTspice と同じ）
  {
    let d = 0;
    for (const l of lines) {
      const low = l.toLowerCase();
      if (low.startsWith('.subckt')) { d++; continue; }
      if (low.startsWith('.ends')) { d--; continue; }
      if (d) continue;
      try {
        if (low.startsWith('.func')) { const f = parseFunc(l); out.funcs.set(f.name, f); }
        else if (/^\.params?\b/.test(low) && !opt.keepParams) for (const a of splitAssign(l.replace(/^\.params?\s*/i, ''))) out.params.set(a.name.toLowerCase(), evalConst(a.expr, out));
      } catch (e) { throw new SpiceError(`${l}: ${e.message}`); }
    }
  }
  let sub = null, depth = 0;
  for (const l of lines) {
    const low = l.toLowerCase();
    if (low.startsWith('.subckt')) {
      if (sub) { depth++; sub.lines.push(l); continue; }
      const head = l.replace(/\bparams:\s*/i, ' ');
      const t = head.split(/\s+/);
      // 端子は最初の「名前=値」（「名前 = 値」も）の前まで
      const rest = t.slice(2);
      let k = rest.findIndex((x, i) => x.includes('=') || /^=/.test(rest[i + 1] || ''));
      if (k < 0) k = rest.length;
      sub = { name: t[1], ports: rest.slice(0, k), defaults: splitAssign(rest.slice(k).join(' ')), lines: [] };
      continue;
    }
    if (low.startsWith('.ends')) {
      if (depth) { depth--; sub.lines.push(l); continue; }
      if (!sub) throw new SpiceError('.ends に対応する .subckt がありません');
      out.subckts.set(sub.name.toLowerCase(), sub); sub = null; continue;
    }
    if (sub) { sub.lines.push(l); continue; }
    if (low.startsWith('.model')) { const m = parseModelLine(substBraces(l, out)); out.models.set(m.name.toLowerCase(), m); continue; }
    if (/^\.(params?|func)\b/.test(low)) continue;
    if (/^\.(lib|include|inc)\b/.test(low)) { out.includes.push(l); continue; }
    if (ANALYSIS_RE.test(low)) { out.analyses.push(l); continue; }
    if (DIRECTIVE_RE.test(low)) { if (!/^\.(end|backanno|control|endc)\b/.test(low)) out.directives.push(l); continue; }
    if (low.startsWith('.')) throw new SpiceError(`扱えない文です: ${l.split(/\s+/)[0]}`);
    out.elements.push(parseElementLine(l, out));
  }
  if (sub) throw new SpiceError(`.subckt ${sub.name} に .ends がありません`);
  return out;
}

/**
 * 素子の行 → 素子（モデルはまだ名前のまま）
 * @param scope { params, funcs }（{式} を数にする）
 */
export function parseElementLine(l0, scope = {}) {
  const c0 = l0.trim()[0]?.toUpperCase();
  // B 素子と E・G の value= は式のまま（V() を含む）
  const exprM = l0.match(/^(\S+)\s+(\S+)\s+(\S+)\s+(?:(?:\S+\s+\S+\s+)?)?(V|I|value)\s*=\s*([\s\S]+)$/i);
  if (c0 === 'B' || ((c0 === 'E' || c0 === 'G') && /\bvalue\s*=/i.test(l0))) {
    if (!exprM) throw new SpiceError(`${l0.split(/\s+/)[0]}: B 素子は「B名 ノード ノード V=式」か「I=式」で書きます`);
    let mode = exprM[4].toUpperCase();
    if (mode === 'VALUE') mode = c0 === 'E' ? 'V' : 'I';
    // LTspice の B 素子の後ろの項目（Rpar= など）は外す
    const expr = exprM[5].replace(/\s+\b(rpar|cpar|tc1|tc2|ic|vprxy|iprxy)\s*=\s*\S+\s*$/i, '').trim();
    return { type: 'B', name: exprM[1], n: [exprM[2], exprM[3]], mode, expr, scope: { params: scope.params, funcs: scope.funcs } };
  }
  const l = substBraces(l0, scope);
  const t = l.split(/\s+/);
  const name = t[0], c = name[0].toUpperCase();
  const params = {};
  for (const kv of t.slice(1).join(' ').matchAll(/([a-z][a-z0-9_]*)\s*=\s*([^\s=]+)/gi)) params[kv[1].toUpperCase()] = kv[2];
  const pos = t.slice(1).filter((x) => !x.includes('='));
  const pnum = (k) => (params[k] != null ? numOrParam(params[k], scope) : undefined);
  switch (c) {
    case 'R': case 'C': case 'L': {
      const vtok = pos[2] ?? params[c] ?? params.VALUE;
      if (pos.length < 2 || vtok == null) throw new SpiceError(`${name}: ノード 2 つと値が要ります`);
      const e = { type: c, name, n: [pos[0], pos[1]], value: numOrParam(vtok, scope) };
      if (params.IC) e.ic = num(params.IC);
      if (!(e.value > 0)) throw new SpiceError(`${name}: 値は 0 より大きくしてください`);
      // LTspice の寄生分（Rser・Rpar・Cpar・Lser）
      for (const k of ['RSER', 'RPAR', 'CPAR', 'LSER']) if (params[k] != null) { const v = pnum(k); if (v > 0) (e.par ||= {})[k] = v; }
      return e;
    }
    case 'V': case 'I': {
      const e = { type: c, name, n: [pos[0], pos[1]], ...parseSource(t.slice(3).map((x) => (/^[a-z_]\w*$/i.test(x) && scope.params?.has(x.toLowerCase()) ? spiceNum(scope.params.get(x.toLowerCase())) : x))) };
      if (c === 'V' && params.RSER) { const v = pnum('RSER'); if (v > 0) e.par = { RSER: v }; }
      return e;
    }
    case 'E': case 'G': {
      if (/^poly/i.test(pos[2] || '')) throw new SpiceError(`${name}: POLY は扱えません（B 素子の式で書いてください）`);
      if (/\blaplace\s*=/i.test(l)) throw new SpiceError(`${name}: Laplace は扱えません`);
      if (pos.length < 5) throw new SpiceError(`${name}: ノード 4 つと利得が要ります（式は value={…} で）`);
      const e = { type: c, name, n: pos.slice(0, 4) };
      if (c === 'E') e.gain = numOrParam(pos[4], scope); else e.gm = numOrParam(pos[4], scope);
      return e;
    }
    case 'F': case 'H': {
      if (/^poly/i.test(pos[2] || '')) throw new SpiceError(`${name}: POLY は扱えません`);
      if (pos.length < 4) throw new SpiceError(`${name}: ノード 2 つ・電流を測る電圧源・${c === 'F' ? '利得' : '伝達抵抗'}が要ります`);
      return { type: c, name, n: [pos[0], pos[1]], ctrl: pos[2], gain: numOrParam(pos[3], scope) };
    }
    case 'S': {
      if (pos.length < 5) throw new SpiceError(`${name}: 「S名 ノード ノード 制御+ 制御− モデル」で書きます`);
      return { type: 'S', name, n: pos.slice(0, 4), modelName: pos[4], init: /^on$/i.test(pos[5] || '') };
    }
    case 'W': {
      if (pos.length < 4) throw new SpiceError(`${name}: 「W名 ノード ノード 電圧源 モデル」で書きます`);
      return { type: 'W', name, n: pos.slice(0, 2), ctrl: pos[2], modelName: pos[3], init: /^on$/i.test(pos[4] || '') };
    }
    case 'D': return { type: 'D', name, n: [pos[0], pos[1]], modelName: pos[2], area: pos[3] ? num(pos[3]) : 1 };
    case 'Q': return { type: 'Q', name, n: [pos[0], pos[1], pos[2]], modelName: pos[pos.length >= 5 && !/^\d/.test(pos[4]) ? 4 : 3], area: 1 };
    case 'M': {
      // LTspice の VDMOS は 3 端子（M名 D G S モデル）。4 端子は D G S B モデル
      const three = pos.length === 4 || (pos.length >= 4 && !params.W && !params.L && pos.length < 5);
      if (three) return { type: 'M', name, n: [pos[0], pos[1], pos[2], pos[2]], modelName: pos[3], W: params.W ? num(params.W) : null, L: params.L ? num(params.L) : null, m: params.M ? num(params.M) : 1 };
      return { type: 'M', name, n: [pos[0], pos[1], pos[2], pos[3]], modelName: pos[4], W: params.W ? num(params.W) : null, L: params.L ? num(params.L) : null, m: params.M ? num(params.M) : 1 };
    }
    case 'X': {
      // X名 ノード… サブ回路名 [params:] a=1 b=2（LTspice は params: なしでも書ける）
      const rest = t.slice(1).join(' ').replace(/\bparams:\s*/i, ' ');
      const kv = splitAssign(rest);
      const firstKv = kv.length ? rest.indexOf(`${kv[0].name}`, rest.search(new RegExp(`\\b${kv[0].name}\\s*=`))) : -1;
      const posX = (firstKv >= 0 ? rest.slice(0, firstKv) : rest).trim().split(/\s+/).filter(Boolean);
      return { type: 'X', name, n: posX.slice(0, -1), subckt: posX[posX.length - 1], inst: kv };
    }
    case 'K': {
      // 結合: K名 L名 L名 [L名 …] 結合係数（LTspice は 3 つ以上のインダクタも書ける）
      if (pos.length < 3) throw new SpiceError(`${name}: インダクタ 2 つと結合係数が要ります（例: K1 L1 L2 0.999）`);
      return { type: 'K', name, n: [], l: pos.slice(0, -1), k: numOrParam(pos[pos.length - 1], scope) };
    }
    default: throw new SpiceError(`${name}: 素子 ${c} は扱えません（R C L K V I E F G H B S W D Q M X のみ。JFET・伝送線路は未対応）`);
  }
}

/** 数か .param の名前 */
function numOrParam(t, scope) {
  const low = String(t).toLowerCase();
  if (scope?.params?.has(low)) return scope.params.get(low);
  return num(t);
}

/** LTspice の VDMOS → レベル 1 の MOSFET ＋ 直列抵抗（近似。Cgd の電圧依存・ボディダイオードの N・Rb は使わない） */
function vdmosModel(p) {
  const pmos = !!p.PCHAN;
  return {
    type: pmos ? 'pmos' : 'nmos', VTO: (p.VTO ?? 0) * (pmos && (p.VTO ?? 0) > 0 ? -1 : 1), KP: p.KP ?? 1, LAMBDA: p.LAMBDA ?? 0,
    CGSO: p.CGS ?? 0, CGDO: p.CGDMAX != null ? ((p.CGDMAX + (p.CGDMIN ?? p.CGDMAX)) / 2) : (p.CGD ?? 0), IS: p.IS ?? 1e-14,
    RD: p.RD ?? 0, RS: p.RS ?? 0, vdmos: true,
  };
}

/**
 * サブ回路を展開し、モデルを素子に付ける
 * @param parsed parseSpice の結果（ほかのライブラリの models・subckts を足してよい）
 * @returns 素子の並び（ノード名は文字列、GND は '0'）
 */
export function flatten(parsed, { models = parsed.models, subckts = parsed.subckts } = {}) {
  const out = [];
  const modelOf = (nm, kind) => {
    const m = models.get(String(nm).toLowerCase());
    if (!m) throw new SpiceError(`モデル ${nm} がありません（.model で定義してください${parsed.includes?.length ? `。${parsed.includes.map((x) => x.split(/\s+/)[1]).join('・')} の中身はライブラリに貼ってください` : ''}）`);
    if (kind === 'D' && m.type !== 'd') throw new SpiceError(`モデル ${nm} はダイオードではありません`);
    if (kind === 'Q' && m.type !== 'npn' && m.type !== 'pnp') throw new SpiceError(`モデル ${nm} はバイポーラではありません`);
    if (kind === 'M' && !['nmos', 'pmos', 'vdmos'].includes(m.type)) throw new SpiceError(`モデル ${nm} は MOSFET ではありません`);
    if (kind === 'S' && m.type !== 'sw') throw new SpiceError(`モデル ${nm} は電圧制御スイッチ（SW）ではありません`);
    if (kind === 'W' && m.type !== 'csw') throw new SpiceError(`モデル ${nm} は電流制御スイッチ（CSW）ではありません`);
    if (m.type === 'vdmos') return vdmosModel(m.params);
    return { type: m.type, ...m.params };
  };
  const expand = (els, prefix, map, depth, scope) => {
    if (depth > 20) throw new SpiceError('サブ回路の入れ子が深すぎます');
    const nm = (n) => { const s = String(n); if (s === '0' || /^gnd$/i.test(s)) return '0'; if (map && map.has(s)) return map.get(s); return prefix ? `${prefix}.${s}` : s; };
    const en = (x) => (prefix ? `${prefix}.${x}` : x);
    for (const e0 of els) {
      const e = { ...e0, name: en(e0.name), n: e0.n.map(nm) };
      if (e.type === 'K') {
        // 3 つ以上なら 2 つずつの組に
        const ls = e0.l.map(en);
        for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) out.push({ type: 'K', name: ls.length > 2 ? `${e.name}#${i}${j}` : e.name, n: [], l: [ls[i], ls[j]], k: e.k });
        continue;
      }
      if (e.type === 'F' || e.type === 'H' || e.type === 'W') e.ctrl = en(e0.ctrl);
      if (e.type === 'B') {
        const sc = { params: new Map([...(scope?.params || []), ...(e0.scope?.params || [])]), funcs: new Map([...(scope?.funcs || []), ...(e0.scope?.funcs || [])]) };
        try { e.expr = printExpr(e0.expr, { ...sc, mapV: (a, b) => [nm(a), nm(b)], mapI: en }); } catch (err) { throw new SpiceError(`${e.name}: 式 ${e0.expr}: ${err.message}`); }
        delete e.scope;
      }
      if (e.type === 'X') {
        const sc = subckts.get(String(e0.subckt).toLowerCase());
        if (!sc) throw new SpiceError(`サブ回路 ${e0.subckt} がありません${parsed.includes?.length ? `（${parsed.includes.map((x) => x.split(/\s+/)[1]).join('・')} の中身はライブラリに貼ってください）` : ''}`);
        if (sc.ports.length !== e.n.length) throw new SpiceError(`${e0.name}: サブ回路 ${sc.name} の端子の数 ${sc.ports.length} と、つないだノードの数 ${e.n.length} が違います`);
        // パラメータ: 回路全体 → サブ回路の既定値 → 呼び出しの値
        const outer = { params: scope?.params || parsed.params || new Map(), funcs: scope?.funcs || parsed.funcs || new Map() };
        const p2 = new Map(outer.params);
        try {
          for (const a of sc.defaults || []) p2.set(a.name.toLowerCase(), evalConst(a.expr, { params: p2, funcs: outer.funcs }));
          for (const a of e0.inst || []) p2.set(a.name.toLowerCase(), evalConst(a.expr, outer));
        } catch (err) { throw new SpiceError(`${e0.name}: パラメータ: ${err.message}`); }
        const inner = parseSpice(sc.lines.join('\n'), { title: false, params: p2, funcs: outer.funcs });
        const m2 = new Map(sc.ports.map((p, i) => [p, e.n[i]]));
        // サブ回路の中の .model / .subckt はそのサブ回路の中だけで使う
        const saveM = new Map(models), saveS = new Map(subckts);
        for (const [k, v] of inner.models) models.set(k, v);
        for (const [k, v] of inner.subckts) subckts.set(k, v);
        expand(inner.elements, e.name, m2, depth + 1, { params: inner.params, funcs: inner.funcs });
        models.clear(); for (const [k, v] of saveM) models.set(k, v);
        subckts.clear(); for (const [k, v] of saveS) subckts.set(k, v);
        continue;
      }
      if (e.type === 'D' || e.type === 'Q' || e.type === 'M' || e.type === 'S' || e.type === 'W') {
        e.model = modelOf(e0.modelName, e.type);
        if (e.type === 'D' && e.area && e.area !== 1) e.model = { ...e.model, IS: (e.model.IS ?? 1e-14) * e.area };
        if (e.type === 'M') {
          if (!e.n[3]) e.n[3] = e.n[2];
          const mm = e0.m || 1;
          if (e.model.vdmos) {
            // VDMOS: 幅・長さは使わない（KP がそのまま β）。Rd・Rs は直列抵抗の内部ノード
            e.W = mm; e.L = 1;
            const { RD, RS } = e.model;
            if (RD > 0) { const d = `${e.name}#d`; out.push({ type: 'R', name: `${e.name}#rd`, n: [e.n[0], d], value: RD / mm, internal: true }); e.n[0] = d; }
            if (RS > 0) { const s = `${e.name}#s`; out.push({ type: 'R', name: `${e.name}#rs`, n: [s, e.n[2]], value: RS / mm, internal: true }); if (e.n[3] === e.n[2]) e.n[3] = s; e.n[2] = s; }
          } else { e.W = (e0.W ?? 1e-4) * mm; e.L = e0.L ?? 1e-4; }
        }
      }
      // LTspice の寄生分を素子に分ける
      if (e.par) {
        const P = e.par; delete e.par;
        if (e.type === 'C' || e.type === 'L' || e.type === 'V') {
          const ends = [e.n[0], e.n[1]];
          let a = e.n[0];
          if (P.RSER) { const x = `${e.name}#rs`; out.push({ type: 'R', name: `${e.name}#rser`, n: [a, x], value: P.RSER, internal: true }); a = x; }
          if (P.LSER && e.type === 'C') { const x = `${e.name}#ls`; out.push({ type: 'L', name: `${e.name}#lser`, n: [a, x], value: P.LSER, internal: true }); a = x; }
          e.n = [a, e.n[1]];
          if (P.RPAR) out.push({ type: 'R', name: `${e.name}#rpar`, n: ends, value: P.RPAR, internal: true });
          if (P.CPAR) out.push({ type: 'C', name: `${e.name}#cpar`, n: ends, value: P.CPAR, internal: true });
        }
      }
      out.push(e);
    }
  };
  expand(parsed.elements, '', null, 0, { params: parsed.params || new Map(), funcs: parsed.funcs || new Map() });
  return out;
}

/** 素子の並び → 回路（ノードの並び） */
export function toCircuit(elements) {
  const nodes = ['0'];
  const seen = new Set(['0']);
  for (const e of elements) for (const n of e.n) if (!seen.has(n)) { seen.add(n); nodes.push(n); }
  return { nodes, elements };
}

// ---------------- 書く ----------------
const PREFIX = { K: 'K', R: 'R', C: 'C', L: 'L', V: 'V', I: 'I', E: 'E', G: 'G', F: 'F', H: 'H', B: 'B', S: 'S', W: 'W', D: 'D', Q: 'Q', M: 'M', OA: 'X' };

/** 名前を SPICE の名前に（頭の文字を種類に合わせ、使えない文字を _ に） */
export function spiceName(type, name) {
  const p = PREFIX[type] || 'X';
  const s = String(name).replace(/[^A-Za-z0-9_]/g, '_');
  return s[0]?.toUpperCase() === p ? s : `${p}${s}`;
}

/** ノード名を SPICE のノード名に（GND → 0、使えない文字を _ に。重なれば番号を足す） */
export function nodeNamer() {
  const map = new Map([['0', '0']]), used = new Set(['0']);
  return (n) => {
    const s = String(n);
    if (map.has(s)) return map.get(s);
    let b = s.replace(/[^A-Za-z0-9_]/g, '_') || 'n';
    if (/^\d/.test(b)) b = `n${b}`;
    let nm = b;
    for (let i = 2; used.has(nm.toLowerCase()); i++) nm = `${b}_${i}`;
    used.add(nm.toLowerCase()); map.set(s, nm);
    return nm;
  };
}

function srcText(e) {
  const parts = [`DC ${spiceNum(e.dc || 0)}`];
  if (e.ac) parts.push(`AC ${spiceNum(e.ac.mag || 0)} ${spiceNum(e.ac.ph || 0)}`);
  if (e.wave) parts.push(`${e.wave.type.toUpperCase()}(${e.wave.p.map(spiceNum).join(' ')})`);
  return parts.join(' ');
}

const modelParams = (m, keys) => keys.filter((k) => m[k] !== undefined && Number.isFinite(m[k])).map((k) => `${k}=${spiceNum(m[k])}`).join(' ');

/**
 * 回路 → ngspice（または LTspice）のネットリスト
 * @param circuit { elements }（engine と同じ素子。OA はサブ回路にする）
 * @param opt { title, analyses: [行], probes, names: ノード名の対応を返す先, dialect: 'ngspice'|'ltspice', params: Map（valueExpr を {式} で書き、.param を足す）, funcs }
 */
export function writeSpice(circuit, opt = {}) {
  const nn = nodeNamer();
  const lt = opt.dialect === 'ltspice';
  const elName = new Map(circuit.elements.map((e) => [e.name, spiceName(e.type, e.name)]));
  const refName = (x) => elName.get(x) || spiceName('V', x);
  const lines = [`* ${opt.title || 'Pocket EDA'}`];
  const models = new Map(), subs = new Map();
  const mkey = (prefix, m) => {
    const k = JSON.stringify(m);
    if (!models.has(k)) models.set(k, { name: `${prefix}${models.size + 1}`, m });
    return models.get(k).name;
  };
  for (const e of circuit.elements) {
    const n = e.n.map(nn);
    const nm = spiceName(e.type, e.name);
    switch (e.type) {
      case 'R': case 'C': case 'L': lines.push(`${nm} ${n[0]} ${n[1]} ${e.valueExpr && opt.params ? `{${printExpr(e.valueExpr, { dialect: lt ? 'ltspice' : 'ngspice', funcs: opt.funcs })}}` : spiceNum(e.value)}${e.ic != null && e.type !== 'R' ? ` IC=${spiceNum(e.ic)}` : ''}`); break;
      case 'V': case 'I': lines.push(`${nm} ${n[0]} ${n[1]} ${srcText(e)}`); break;
      case 'K': lines.push(`${nm} ${e.l.map((x) => spiceName('L', x)).join(' ')} ${spiceNum(e.k)}`); break;
      case 'E': lines.push(`${nm} ${n.join(' ')} ${spiceNum(e.gain)}`); break;
      case 'G': lines.push(`${nm} ${n.join(' ')} ${spiceNum(e.gm)}`); break;
      case 'F': case 'H': lines.push(`${nm} ${n[0]} ${n[1]} ${refName(e.ctrl)} ${spiceNum(e.gain)}`); break;
      case 'B': {
        const ex = printExpr(e.expr, { dialect: lt ? 'ltspice' : 'ngspice', mapV: (a, b) => [nn(a), nn(b)], mapI: refName });
        lines.push(`${nm} ${n[0]} ${n[1]} ${e.mode}=${ex}`);
        break;
      }
      case 'S': lines.push(`${nm} ${n.join(' ')} ${mkey('SWMOD', { t: 'sw', ...e.model })}${e.init ? ' ON' : ''}`); break;
      case 'W': lines.push(`${nm} ${n[0]} ${n[1]} ${refName(e.ctrl)} ${mkey('CSWMOD', { t: 'csw', ...e.model })}${e.init ? ' ON' : ''}`); break;
      case 'D': lines.push(`${nm} ${n[0]} ${n[1]} ${mkey('DMOD', { t: 'D', ...e.model })}`); break;
      case 'Q': lines.push(`${nm} ${n[0]} ${n[1]} ${n[2]} ${mkey('QMOD', { t: e.model.type, ...e.model })}`); break;
      case 'M': lines.push(`${nm} ${n[0]} ${n[1]} ${n[2]} ${n[3] ?? n[2]} ${mkey('MMOD', { t: e.model.type, ...e.model })} W=${spiceNum(e.W ?? 1)} L=${spiceNum(e.L ?? 1)}`); break;
      case 'OA': {
        const m = e.model, rails = e.n.length >= 5;
        const key = JSON.stringify([m, rails]);
        if (!subs.has(key)) subs.set(key, { name: `PEDA_OPAMP${subs.size + 1}`, m, rails });
        lines.push(`${nm} ${n.slice(0, rails ? 5 : 3).join(' ')} ${subs.get(key).name}`);
        break;
      }
      default: throw new SpiceError(`書けない素子: ${e.type}`);
    }
  }
  for (const { name, m } of models.values()) {
    if (m.t === 'D') lines.push(`.model ${name} D(${modelParams(m, ['IS', 'N', 'RS', 'BV', 'IBV', 'CJO', 'VJ', 'M', 'TT'])})`);
    else if (m.t === 'sw') lines.push(`.model ${name} SW(${modelParams({ RON: 1, ROFF: 1e12, VT: 0, VH: 0, ...m }, ['RON', 'ROFF', 'VT', 'VH'])})`);
    else if (m.t === 'csw') lines.push(`.model ${name} CSW(${modelParams({ RON: 1, ROFF: 1e12, IT: 0, IH: 0, ...m }, ['RON', 'ROFF', 'IT', 'IH'])})`);
    else if (m.t === 'npn' || m.t === 'pnp') lines.push(`.model ${name} ${m.t.toUpperCase()}(${modelParams(m, ['IS', 'BF', 'BR', 'NF', 'NR', 'VAF', 'CJE', 'VJE', 'MJE', 'CJC', 'VJC', 'MJC', 'TF'])})`);
    else lines.push(`.model ${name} ${m.t.toUpperCase()}(LEVEL=1 ${modelParams(m, ['VTO', 'KP', 'LAMBDA', 'CGSO', 'CGDO', 'IS'])})`);
  }
  for (const { name, m, rails } of subs.values()) {
    const A0 = m.A ?? 1e5, gbw = m.GBW ?? 1e6, rout = m.ROUT ?? 10, voh = m.VOH ?? 1.5, vol = m.VOL ?? 0.05;
    const vh = rails ? `(V(vcc)-${spiceNum(voh)})` : '15', vl = rails ? `(V(vee)+${spiceNum(vol)})` : '(-15)';
    lines.push(`.subckt ${name} inp inn out${rails ? ' vcc vee' : ''}`);
    lines.push(`* Pocket EDA のオペアンプ（開ループ利得 ${A0}・GBW ${gbw}Hz・出力抵抗 ${rout}Ω・出力は電源の間で飽和）`);
    lines.push(`G1 0 int inp inn ${spiceNum(A0)}`);
    lines.push('R1 int 0 1');
    lines.push(`C1 int 0 ${spiceNum(1 / (2 * Math.PI * (gbw / A0)))}`);
    lines.push(`B1 x 0 V=(${vh}+${vl})/2+(${vh}-${vl})/2*tanh((V(int)-(${vh}+${vl})/2)/max((${vh}-${vl})/2,1m))`);
    lines.push(`R2 x out ${spiceNum(rout)}`);
    lines.push('.ends');
  }
  // .param（値を {式} のまま書いたとき）
  if (opt.params) for (const [k, v] of opt.params) lines.push(`.param ${k}=${spiceNum(v)}`);
  for (const a of opt.analyses || []) lines.push(a);
  if (lt) lines.push('.backanno');
  lines.push('.end');
  if (opt.names) for (const e of circuit.elements) for (const x of e.n) opt.names.set(String(x), nn(x));
  return lines.join('\n') + '\n';
}
