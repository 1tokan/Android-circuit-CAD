// 式（LTspice・ngspice の {式}・.param・.func・B 素子の V= / I=・.meas の式）
//
// 数: 10k・1.5Meg・2u（SPICE の書き方。M = ミリ）。演算: + - * / ** ^ 比較 (< > <= >= == !=) && || ! 三項 ?:
// 関数: LTspice の組み込み（abs sqrt exp ln log log10 sin … if limit min max pow pwr pwrs sgn u uramp buf inv table …）
// 信号: V(a)・V(a,b)・I(素子)、time（過渡の時刻）
// 比較・論理の結果は 1 / 0（LTspice と同じ）。log() は自然対数（LTspice・ngspice と同じ）

import { parseValue } from './units.js';

export class ExprError extends Error {}

// ---------------- 字句 ----------------
function tokenize(src) {
  const s = String(src);
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    // 数（.5・1e-3・10k・1.5Meg・4k7 は扱わない＝式の中では SPICE の書き方）
    const mNum = s.slice(i).match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?:meg|mil|[tgkmunpfµμ])?[a-zA-Z]*/i);
    if (mNum) {
      const v = parseValue(mNum[0], { spice: true });
      if (!Number.isFinite(v)) throw new ExprError(`数として読めません: ${mNum[0]}`);
      out.push({ t: 'num', v, at: i }); i += mNum[0].length; continue;
    }
    const mId = s.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$.]*/);
    // V(…)・I(…) の中は名前のまま 1 つの字句にする（5VSYS・/~{RESET}・3.3VA のようなネット名を数や記号として読まない）
    const sig = mId && /^[vi]$/i.test(mId[0]) && s.slice(i + 1).match(/^\s*\(/);
    if (sig) {
      const open = i + 1 + sig[0].length - 1;
      let depth = 0, close = -1;
      for (let j = open; j < s.length; j++) { if (s[j] === '(') depth++; else if (s[j] === ')' && --depth === 0) { close = j; break; } }
      if (close < 0) throw new ExprError(`「)」が要ります: ${s}`);
      out.push({ t: 'sig', k: mId[0].toLowerCase(), raw: s.slice(open + 1, close).split(',').map((x) => x.trim()), at: i });
      i = close + 1; continue;
    }
    if (mId) { out.push({ t: 'id', v: mId[0], at: i }); i += mId[0].length; continue; }
    const two = s.slice(i, i + 2);
    if (['**', '<=', '>=', '==', '!=', '&&', '||'].includes(two)) { out.push({ t: 'op', v: two, at: i }); i += 2; continue; }
    // LTspice の式の中の {…} は括弧と同じ
    if (c === '{' || c === '}') { out.push({ t: 'op', v: c === '{' ? '(' : ')', at: i }); i++; continue; }
    if ('+-*/^()<>,!?:&|%'.includes(c)) { out.push({ t: 'op', v: c === '&' ? '&&' : c === '|' ? '||' : c, at: i }); i++; continue; }
    if (c === '=') { out.push({ t: 'op', v: '==', at: i }); i++; continue; }
    throw new ExprError(`式の中の文字「${c}」を読めません`);
  }
  return out;
}

// ---------------- 構文（再帰下降） ----------------
function parse(src) {
  const tk = tokenize(src);
  let p = 0;
  const peek = () => tk[p], next = () => tk[p++];
  const isOp = (v) => tk[p]?.t === 'op' && tk[p].v === v;
  const expect = (v) => { if (!isOp(v)) throw new ExprError(`「${v}」が要ります: ${src}`); p++; };
  const ternary = () => {
    const c = or();
    if (isOp('?')) { p++; const a = ternary(); expect(':'); const b = ternary(); return { k: 'if', c, a, b }; }
    return c;
  };
  const bin = (sub, ops) => () => {
    let l = sub();
    while (tk[p]?.t === 'op' && ops.includes(tk[p].v)) { const op = next().v; l = { k: 'bin', op, l, r: sub() }; }
    return l;
  };
  const unary = () => {
    if (isOp('-')) { p++; return { k: 'neg', a: unary() }; }
    if (isOp('+')) { p++; return unary(); }
    if (isOp('!')) { p++; return { k: 'not', a: unary() }; }
    return power();
  };
  const power = () => {
    const b = primary();
    if (isOp('**') || isOp('^')) { p++; return { k: 'bin', op: '**', l: b, r: unary() }; } // 右結合
    return b;
  };
  const mul = bin(unary, ['*', '/', '%']);
  const add = bin(mul, ['+', '-']);
  const cmp = bin(add, ['<', '>', '<=', '>=', '==', '!=']);
  const and = bin(cmp, ['&&']);
  const or = bin(and, ['||']);
  function primary() {
    const t = next();
    if (!t) throw new ExprError(`式が途中で終わっています: ${src}`);
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'sig') {
      if (!t.raw[0]) throw new ExprError(`${t.k.toUpperCase()}() の中が空です`);
      return t.k === 'v' ? { k: 'v', a: t.raw[0], b: t.raw[1] || '0' } : { k: 'i', name: t.raw[0] };
    }
    if (t.t === 'op' && t.v === '(') { const e = ternary(); expect(')'); return e; }
    if (t.t === 'id') {
      const name = t.v;
      if (isOp('(')) {
        p++;
        const low = name.toLowerCase();
        const args = [];
        if (!isOp(')')) { args.push(ternary()); while (isOp(',')) { p++; args.push(ternary()); } }
        expect(')');
        return { k: 'call', name: low, args };
      }
      return { k: 'id', name };
    }
    throw new ExprError(`式を読めません（「${t.v}」の所）: ${src}`);
  }
  const e = ternary();
  if (p < tk.length) throw new ExprError(`式の終わりに余分なもの「${tk[p].v}」: ${src}`);
  return e;
}

// ---------------- 組み込み関数 ----------------
const tableFn = (x, ...xy) => {
  if (xy.length < 2) return 0;
  const n = Math.floor(xy.length / 2);
  if (x <= xy[0]) return xy[1];
  for (let k = 1; k < n; k++) {
    const x0 = xy[2 * k - 2], y0 = xy[2 * k - 1], x1 = xy[2 * k], y1 = xy[2 * k + 1];
    if (x <= x1) return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return xy[2 * n - 1];
};
const FN = {
  abs: Math.abs, sqrt: (x) => Math.sqrt(Math.max(0, x)), exp: (x) => Math.exp(Math.min(x, 700)),
  ln: (x) => Math.log(x), log: (x) => Math.log(x), log10: Math.log10,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, atan2: Math.atan2,
  arcsin: Math.asin, arccos: Math.acos, arctan: Math.atan,
  sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, asinh: Math.asinh, acosh: Math.acosh, atanh: Math.atanh,
  floor: Math.floor, ceil: Math.ceil, int: Math.trunc, round: Math.round, hypot: Math.hypot,
  min: (...a) => Math.min(...a), max: (...a) => Math.max(...a),
  pow: (x, y) => Math.pow(x, y), pwr: (x, y) => Math.pow(Math.abs(x), y), pwrs: (x, y) => Math.sign(x) * Math.pow(Math.abs(x), y),
  sgn: Math.sign, sign: (x, y) => Math.abs(x) * Math.sign(y), u: (x) => (x > 0 ? 1 : 0), uramp: (x) => (x > 0 ? x : 0),
  buf: (x) => (x > 0.5 ? 1 : 0), inv: (x) => (x > 0.5 ? 0 : 1),
  limit: (x, a, b) => Math.min(Math.max(x, Math.min(a, b)), Math.max(a, b)),
  if: (c, a, b) => (c ? a : b), table: tableFn,
  sqr: (x) => x * x, mod: (x, y) => x % y,
};
// 複素数 [re, im] を受ける関数（AC）
const CPLX = {
  mag: ([r, i]) => Math.hypot(r, i), db: ([r, i]) => 20 * Math.log10(Math.max(Math.hypot(r, i), 1e-300)),
  ph: ([r, i]) => (Math.atan2(i, r) * 180) / Math.PI, phase: ([r, i]) => (Math.atan2(i, r) * 180) / Math.PI,
  re: ([r]) => r, real: ([r]) => r, im: ([, i]) => i, imag: ([, i]) => i,
};
FN.db = (x) => 20 * Math.log10(Math.max(Math.abs(x), 1e-300));
FN.mag = Math.abs;
export const FUNCTIONS = Object.keys(FN);

/**
 * 式を関数にする
 * @param src 式の文字列（{ } は外してあってもなくてもよい）
 * @param scope { params: Map(名前小文字 → 数), funcs: Map(名前小文字 → { args, body }) }
 * @returns { eval(env), deps: [{ k:'v', a, b } | { k:'i', name }], usesTime, constant }
 *   env: { v(a, b), i(name), time }
 */
export function compileExpr(src, scope = {}) {
  const text = String(src).trim(); // { } は括弧として読む
  const ast = parse(text);
  const params = scope.params || new Map(), funcs = scope.funcs || new Map();
  const deps = [], seen = new Set();
  let usesTime = false;
  const build = (n, locals, depth = 0) => {
    if (depth > 50) throw new ExprError('.func の呼び出しが深すぎます');
    switch (n.k) {
      case 'num': return () => n.v;
      case 'id': {
        const low = n.name.toLowerCase();
        if (locals && locals.has(low)) { const idx = locals.get(low); return (env, a) => a[idx]; }
        if (low === 'time') { usesTime = true; return (env) => env.time ?? 0; }
        if (low === 'pi') return () => Math.PI;
        if (low === 'e') return () => Math.E;
        if (low === 'temp') return (env) => env.temp ?? 27;
        if (low === 'freq') return (env) => env.freq ?? 0;
        if (low === 'true') return () => 1;
        if (low === 'false') return () => 0;
        if (params.has(low)) { const v = params.get(low); return () => v; }
        // .meas の結果など、実行時に決まる名前
        return (env) => { const v = env.param?.(low); if (v == null || !Number.isFinite(v)) throw new ExprError(`名前 ${n.name} が定義されていません（.param で決めてください）`); return v; };
      }
      case 'v': {
        const key = `v:${n.a}:${n.b}`;
        if (!seen.has(key)) { seen.add(key); deps.push({ k: 'v', a: n.a, b: n.b }); }
        return (env) => env.v(n.a, n.b);
      }
      case 'i': {
        const key = `i:${n.name}`;
        if (!seen.has(key)) { seen.add(key); deps.push({ k: 'i', name: n.name }); }
        return (env) => env.i(n.name);
      }
      case 'neg': { const a = build(n.a, locals, depth); return (env, l) => -a(env, l); }
      case 'not': { const a = build(n.a, locals, depth); return (env, l) => (a(env, l) ? 0 : 1); }
      case 'if': { const c = build(n.c, locals, depth), a = build(n.a, locals, depth), b = build(n.b, locals, depth); return (env, l) => (c(env, l) ? a(env, l) : b(env, l)); }
      case 'bin': {
        const a = build(n.l, locals, depth), b = build(n.r, locals, depth);
        switch (n.op) {
          case '+': return (e, l) => a(e, l) + b(e, l);
          case '-': return (e, l) => a(e, l) - b(e, l);
          case '*': return (e, l) => a(e, l) * b(e, l);
          case '/': return (e, l) => a(e, l) / b(e, l);
          case '%': return (e, l) => a(e, l) % b(e, l);
          case '**': return (e, l) => Math.pow(a(e, l), b(e, l));
          case '<': return (e, l) => +(a(e, l) < b(e, l));
          case '>': return (e, l) => +(a(e, l) > b(e, l));
          case '<=': return (e, l) => +(a(e, l) <= b(e, l));
          case '>=': return (e, l) => +(a(e, l) >= b(e, l));
          case '==': return (e, l) => +(a(e, l) === b(e, l));
          case '!=': return (e, l) => +(a(e, l) !== b(e, l));
          case '&&': return (e, l) => +(!!a(e, l) && !!b(e, l));
          case '||': return (e, l) => +(!!a(e, l) || !!b(e, l));
          default: throw new ExprError(`演算子 ${n.op}`);
        }
      }
      case 'call': {
        const args = n.args.map((x) => build(x, locals, depth));
        const uf = funcs.get(n.name);
        if (uf) {
          if (uf.args.length !== args.length) throw new ExprError(`.func ${n.name} の引数は ${uf.args.length} 個です`);
          const loc = new Map(uf.args.map((a, k) => [a.toLowerCase(), k]));
          const body = build(uf.ast || (uf.ast = parse(uf.body)), loc, depth + 1);
          return (e, l) => body(e, args.map((f) => f(e, l)));
        }
        // AC の .meas: mag()・db()・ph()・re()・im() は複素数のまま受け取る
        if (CPLX[n.name] && n.args.length === 1 && (n.args[0].k === 'v' || n.args[0].k === 'i')) {
          const a0 = n.args[0], g = CPLX[n.name], real = args[0];
          return (e, l) => (e.cplx ? g(a0.k === 'v' ? e.cplx.v(a0.a, a0.b) : e.cplx.i(a0.name)) : g([real(e, l), 0]));
        }
        const f = FN[n.name];
        if (!f) throw new ExprError(`関数 ${n.name}() は扱えません`);
        if (n.name === 'if' && args.length === 3) { const [c, a, b] = args; return (e, l) => (c(e, l) ? a(e, l) : b(e, l)); }
        return (e, l) => f(...args.map((g) => g(e, l)));
      }
      default: throw new ExprError('式');
    }
  };
  const fn = build(ast, null);
  return { eval: (env = {}) => fn(env, null), deps, get usesTime() { return usesTime; }, constant: !deps.length && !usesTime, src: text };
}

/** 信号を含まない式を数にする（.param・{式}） */
export function evalConst(src, scope = {}) {
  const c = compileExpr(src, scope);
  if (c.deps.length) throw new ExprError(`ここでは V()・I() を使えません: ${src}`);
  const v = c.eval({ time: 0, param: (n) => scope.params?.get(n) });
  if (!Number.isFinite(v)) throw new ExprError(`式の値が数になりません: ${src}`);
  return v;
}

/**
 * .param の行を順に評価して表にする（後の .param は前の名前を使える。LTspice と同じく、後に書いた同じ名前が勝つ）
 * @param lines ['.param a=1 b={a*2}', ...]
 */
export function paramTable(lines, base = new Map(), funcs = new Map()) {
  const params = new Map(base);
  for (const l of lines) {
    const body = l.replace(/^\.param\s*/i, '');
    for (const m of splitAssign(body)) params.set(m.name.toLowerCase(), evalConst(m.expr, { params, funcs }));
  }
  return params;
}

/** 「a=1 b = {x*2} c=3k」→ [{ name, expr }]（式の中の空白・括弧を壊さない） */
export function splitAssign(s) {
  // 括弧・波括弧の外にある「名前 =」（== は除く）だけを区切りにする
  const marks = [];
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '{') { depth++; continue; }
    if (c === ')' || c === '}') { depth--; continue; }
    if (depth || !/[A-Za-z_]/.test(c) || (i > 0 && !/[\s,]/.test(s[i - 1]))) continue;
    const m = s.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*/);
    if (m) { marks.push({ at: i, name: m[1], start: i + m[0].length }); i += m[0].length - 1; }
  }
  return marks.map((mk, k) => ({ name: mk.name, expr: s.slice(mk.start, k + 1 < marks.length ? marks[k + 1].at : s.length).trim().replace(/,$/, '').trim() }));
}

/** .func の行 → { 名前小文字: { args, body } } */
export function parseFunc(line) {
  const m = line.match(/^\.func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*=?\s*([\s\S]+)$/i);
  if (!m) throw new ExprError(`.func の書き方が違います: ${line}`);
  return { name: m[1].toLowerCase(), args: m[2].split(',').map((x) => x.trim()).filter(Boolean), body: m[3].trim().replace(/^\{([\s\S]*)\}$/, '$1') };
}

/**
 * 式を書き直す（.param・.func を数と式に展開し、V()・I() の名前を付け替える）。
 * B 素子をサブ回路の外へ展開するときと、ngspice / LTspice のネットリストに書くときに使う
 * @param opt { params, funcs, mapV(a, b) → [a, b], mapI(name) → name, dialect: 'ngspice'|'ltspice' }
 */
export function printExpr(src, opt = {}) {
  const text = String(src).trim(); // { } は括弧として読む
  const params = opt.params || new Map(), funcs = opt.funcs || new Map();
  const lt = opt.dialect === 'ltspice';
  const mapV = opt.mapV || ((a, b) => [a, b]), mapI = opt.mapI || ((x) => x);
  const num = (v) => (Number.isInteger(v) && Math.abs(v) < 1e15 ? String(v) : v.toPrecision(15).replace(/\.?0+(e|$)/, '$1'));
  const pr = (n, locals, depth = 0) => {
    if (depth > 50) throw new ExprError('.func の呼び出しが深すぎます');
    switch (n.k) {
      case 'num': return num(n.v);
      case 'id': {
        const low = n.name.toLowerCase();
        if (locals?.has(low)) return `(${locals.get(low)})`;
        if (params.has(low)) return num(params.get(low));
        if (low === 'pi') return num(Math.PI);
        return low === 'e' ? num(Math.E) : n.name;
      }
      case 'v': { const [a, b] = mapV(n.a, n.b); return b === '0' ? `V(${a})` : `V(${a},${b})`; }
      case 'i': return `I(${mapI(n.name)})`;
      case 'neg': return `(-${pr(n.a, locals, depth)})`;
      case 'not': return `(!${pr(n.a, locals, depth)})`;
      case 'if': return lt ? `if(${pr(n.c, locals, depth)},${pr(n.a, locals, depth)},${pr(n.b, locals, depth)})` : `(${pr(n.c, locals, depth)} ? ${pr(n.a, locals, depth)} : ${pr(n.b, locals, depth)})`;
      case 'bin': {
        const l = pr(n.l, locals, depth), r = pr(n.r, locals, depth);
        if (n.op === '**') return `pow(${l},${r})`; // LTspice の ^ は XOR なので pow で書く
        const op = n.op === '&&' ? (lt ? '&' : '&&') : n.op === '||' ? (lt ? '|' : '||') : n.op;
        return `(${l}${op}${r})`;
      }
      case 'call': {
        const uf = funcs.get(n.name);
        if (uf) {
          const loc = new Map(uf.args.map((a, k) => [a.toLowerCase(), pr(n.args[k], locals, depth)]));
          return `(${pr(uf.ast || (uf.ast = parse(uf.body)), loc, depth + 1)})`;
        }
        const a = n.args.map((x) => pr(x, locals, depth));
        if (n.name === 'if' && !lt) return `(${a[0]} ? ${a[1]} : ${a[2]})`;
        if (n.name === 'log' && !lt) return `ln(${a[0]})`;
        return `${n.name}(${a.join(',')})`;
      }
      default: throw new ExprError('式');
    }
  };
  return pr(parse(text), null);
}
