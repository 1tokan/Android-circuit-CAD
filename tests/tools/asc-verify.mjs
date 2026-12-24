// LTspice の .asc の読み込みを、LTspice が作った .net と比べる（同じ名前の組があるフォルダを渡す）
// 使い方: node tests/tools/asc-verify.mjs <フォルダ>（例: nunobrum/spicelib の examples/testfiles）
// 比べるもの: 素子の名前と、つながり（自動で付くネット名 N001 は番号が違ってよいので、1 対 1 に対応するか）
import fs from 'node:fs';
import path from 'node:path';
import { ascToNetlist, decodeLtspice } from '../../js/sim/asc.js';

const dir = process.argv[2];
const files = new Map(fs.readdirSync(dir).filter((f) => /\.(asc|asy)$/i.test(f)).map((f) => [f.toLowerCase(), decodeLtspice(fs.readFileSync(path.join(dir, f)))]));
const elems = (t) => { const m = new Map(); let d = 0; for (const l of t.split(/\r?\n/).slice(1)) { if (/^\s*\.subckt/i.test(l)) d++; if (!d && /^[a-z]/i.test(l)) { const k = l.replace('§', '').split(/\s+/); m.set(k[0].toUpperCase(), k.slice(1)); } if (/^\s*\.ends/i.test(l)) d--; } return m; };
const NODES = { R: 2, C: 2, L: 2, V: 2, I: 2, D: 2, B: 2, E: 4, G: 4, M: 4, Q: 4, S: 4, T: 4, A: 8 };
let bad = 0, ok = 0;
for (const f of fs.readdirSync(dir).filter((x) => /\.asc$/i.test(x)).sort()) {
  const net = path.join(dir, f.replace(/\.asc$/i, '.net'));
  let mine;
  try { mine = ascToNetlist(files.get(f.toLowerCase()), f, files); } catch (e) { console.log(`--  ${f}: ${e.message}`); continue; }
  if (!fs.existsSync(net)) { console.log(`読  ${f}: .net が無い（読めた）`); continue; }
  if (/\.qsch/i.test(decodeLtspice(fs.readFileSync(net)).split('\n')[0])) { console.log(`--  ${f}: .net は QSPICE の回路図から作ったもの`); continue; }
  const a = elems(mine), b = elems(decodeLtspice(fs.readFileSync(net))), errs = [], m = new Map(), rev = new Map();
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k), y = b.get(k);
    if (!x || !y) { errs.push(`${k} が${x ? ' .net に' : ' 変換後に'}無い`); continue; }
    const n = k[0] === 'X' ? Math.min(x.length, y.length) - 1 : NODES[k[0]] || 2;
    for (let i = 0; i < n; i++) {
      const auto = /^N(C_)?\d+$/i;
      if ((auto.test(x[i]) !== auto.test(y[i])) || (!auto.test(x[i]) && x[i] !== y[i]) || (m.has(x[i]) && m.get(x[i]) !== y[i]) || (rev.has(y[i]) && rev.get(y[i]) !== x[i])) errs.push(`${k} の端子 ${i + 1}: ${x[i]} / ${y[i]}`);
      m.set(x[i], y[i]); rev.set(y[i], x[i]);
    }
  }
  if (errs.length) bad++; else ok++;
  console.log(`${errs.length ? 'NG' : 'ok'}  ${f}: 素子 ${b.size} 個 ${errs.slice(0, 5).join('、')}`);
}
console.log(`一致 ${ok} 件・不一致 ${bad} 件`);
process.exit(bad ? 1 : 0);
