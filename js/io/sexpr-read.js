// KiCad の S 式（.kicad_pcb・.kicad_sch・.kicad_pro 以外の KiCad 6 以降のファイル）を読む
// 結果: 括弧 1 組 = 配列。先頭が名前（例: ['at', 1, 2]）。数値に見える語は数値、引用符つきは文字列のまま

/** S 式の文字列 → 入れ子の配列。壊れていれば例外 */
export function parseSexpr(text) {
  const s = String(text);
  let i = 0;
  const n = s.length;
  const stack = [];
  let cur = null, root = null;
  while (i < n) {
    const c = s[i];
    if (c === '(') { const a = []; if (cur) { cur.push(a); stack.push(cur); } else if (root) throw new Error('S 式: 最上位の括弧が 2 つあります'); else root = a; cur = a; i++; continue; }
    if (c === ')') { if (!cur) throw new Error(`S 式: ${i} 文字目の ) に対応する ( がありません`); cur = stack.pop() || null; i++; continue; }
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t') { i++; continue; }
    if (!cur) { if (c === '﻿') { i++; continue; } throw new Error('S 式ではありません（先頭が ( ではない）'); }
    if (c === '"') {
      let out = '';
      i++;
      while (i < n && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < n) { const e = s[i + 1]; out += e === 'n' ? '\n' : e === 't' ? '\t' : e; i += 2; } else out += s[i++];
      }
      if (i >= n) throw new Error('S 式: 閉じていない引用符があります');
      i++;
      cur.push({ s: out });
      continue;
    }
    let j = i;
    while (j < n && !' \n\r\t()"'.includes(s[j])) j++;
    const tok = s.slice(i, j);
    cur.push(/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(tok) ? Number(tok) : tok);
    i = j;
  }
  if (cur) throw new Error('S 式: 括弧が閉じていません（ファイルが途中で切れている）');
  if (!root) throw new Error('S 式が空です');
  return unwrap(root);
}

// 引用符つきの文字列は {s} で区別して読んだ（"1" と 1 を分けるため）。名前の位置以外は文字列に戻す
function unwrap(a) {
  return a.map((v) => (Array.isArray(v) ? unwrap(v) : v && typeof v === 'object' ? v.s : v));
}

/** 子の中から名前が name の最初のもの */
export const child = (node, name) => (Array.isArray(node) ? node.find((c) => Array.isArray(c) && c[0] === name) : undefined);
/** 子の中から名前が name のものすべて */
export const children = (node, name) => (Array.isArray(node) ? node.filter((c) => Array.isArray(c) && c[0] === name) : []);
/** (name v1 v2 …) の値（1 番目） */
export const val = (node, name, def = undefined) => { const c = child(node, name); return c && c.length > 1 ? c[1] : def; };
/** 子に語 word が単独で入っているか（例: (pad … locked)、KiCad 6 の hide） */
export const hasWord = (node, word) => Array.isArray(node) && node.includes(word);
/** (at x y [angle]) */
export const atOf = (node) => { const a = child(node, 'at'); return a ? { x: Number(a[1]) || 0, y: Number(a[2]) || 0, a: Number(a[3]) || 0 } : { x: 0, y: 0, a: 0 }; };
/** (property "Name" "Value" …) の表（KiCad 6 以降） */
export function props(node) {
  const o = {};
  for (const p of children(node, 'property')) o[String(p[1])] = p[2] == null ? '' : String(p[2]);
  return o;
}
/** (layers "F.Cu" …) の一覧 */
export const layersOf = (node) => (child(node, 'layers') || []).slice(1).map(String);
/** KiCad 5 以前の .kicad_pcb は (module …)。6 以降は (footprint …) */
export const isLegacyPcb = (root) => Array.isArray(root) && root[0] === 'kicad_pcb' && children(root, 'module').length > 0;
