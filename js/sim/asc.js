// LTspice の回路図（.asc）→ ネットリスト（parseSpice で読む形）
//
// 部品の記号（.asy）は LTspice の中にあり、.asc には入っていない。よく使う記号の端子の位置は下の表に持つ
// （実物の .asy と、.asc と .net の組で確かめたものだけ）。ほかの記号は .asy を一緒に渡してもらう。
// 階層の回路図は、記号（.asy）と同じ名前の .asc を一緒に渡すとサブ回路にする。

export class AscError extends Error {}

// 名前: [接頭辞, 値, 端子（SPICE の順）[x, y] …]
const V2 = [[0, 16], [0, 96]], P2 = [[16, 16], [16, 96]], S2 = [[16, 0], [16, 64]], I2 = [[0, 0], [0, 80]];
const FET = [[48, 0], [0, 80], [48, 96]], BJT = [[64, 0], [0, 48], [64, 96]];
const SYMBOLS = {
  res: ['R', 'R', ...P2], res2: ['R', 'R', ...S2], cap: ['C', 'C', ...S2], polcap: ['C', 'C', ...S2], ind: ['L', 'L', ...P2], ind2: ['L', 'L', ...P2],
  voltage: ['V', 'V', ...V2], current: ['I', 'I', ...I2], bv: ['B', '', ...V2], bi: ['B', '', ...I2],
  diode: ['D', 'D', ...S2], schottky: ['D', 'D', ...S2], zener: ['D', 'D', ...S2], led: ['D', 'D', ...S2], varactor: ['D', 'D', ...S2],
  npn: ['QN', 'NPN', ...BJT], pnp: ['QP', 'PNP', ...BJT], nmos: ['MN', 'NMOS', ...FET], pmos: ['MP', 'PMOS', ...FET], nmos4: ['M', 'NMOS', ...FET, [48, 48]],
  e: ['E', 'E', ...V2, [-48, 32], [-48, 80]], sw: ['S', 'SW', ...V2, [-48, 80], [-48, 32]], tline: ['T', 'Td=50n Z0=50', [-48, -16], [-48, 16], [48, -16], [48, 16]],
  opamp2: ['X', 'opamp2', [-32, 80], [-32, 48], [0, 32], [0, 96], [32, 64]], universalopamp2: ['X', 'level2', [-32, 16], [-32, -16], [0, -32], [0, 32], [32, 0]],
  universalopamp: ['X', 'level2', [-32, 16], [-32, -16], [0, -32], [0, 32], [32, 0]],
  opamp: ['X', 'opamp', [-32, 48], [-32, 80], [32, 64]],
};
const DEFAULT_MODELS = ['D', 'NPN', 'PNP', 'NMOS', 'PMOS', 'NJF', 'PJF'];

/** ファイルの中身を文字に（UTF-8・UTF-16・Windows-1252。古い LTspice の µ は 1 バイト） */
export function decodeLtspice(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b.length > 3 && b[1] === 0 && b[3] === 0) return new TextDecoder('utf-16le').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('windows-1252').decode(b); }
}

const base = (p) => String(p).replace(/^.*[\\/]/, '').replace(/\.(asc|asy)$/i, '').toLowerCase();

/** .asy → { prefix, value, spiceModel, pins: [[x, y, 名前]]（SPICE の順の番号を添え字に。1 始まり） } */
function parseAsy(text) {
  const s = { attr: {}, pins: [] };
  let pin = null;
  for (const l of text.split(/\r?\n/)) {
    const t = l.trim().split(/\s+/);
    if (t[0] === 'PIN') { pin = [Number(t[1]), Number(t[2]), '']; } else if (t[0] === 'PINATTR' && t[1] === 'PinName' && pin) pin[2] = t.slice(2).join(' ');
    else if (t[0] === 'PINATTR' && t[1] === 'SpiceOrder' && pin) s.pins[Number(t[2])] = pin;
    else if (t[0] === 'SYMATTR') s.attr[t[1].toLowerCase()] = l.trim().split(/\s+/).slice(2).join(' ');
  }
  return s;
}

const turn = (o, [x, y]) => {
  if (o[0] === 'M') x = -x;
  switch (Number(o.slice(1))) { case 90: return [-y, x]; case 180: return [-x, -y]; case 270: return [y, -x]; default: return [x, y]; }
};

function readAsc(text) {
  const r = { wires: [], flags: [], syms: [], texts: [] };
  let sym = null;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim(), t = l.split(/\s+/);
    if (t[0] === 'WIRE') r.wires.push(t.slice(1, 5).map(Number));
    else if (t[0] === 'FLAG') r.flags.push([Number(t[1]), Number(t[2]), t.slice(3).join(' ')]);
    else if (t[0] === 'SYMBOL') { const o = t[t.length - 1]; sym = { name: t.slice(1, -3).join(' ').replace(/\\ /g, ' '), at: [Number(t[t.length - 3]), Number(t[t.length - 2])], o, a: {} }; r.syms.push(sym); } else if (t[0] === 'SYMATTR' && sym) sym.a[t[1].toLowerCase()] = l.replace(/^SYMATTR\s+\S+\s*/, '');
    else if (t[0] === 'BUSTAP') throw new AscError('バス（BUSTAP）のある回路図は読めません');
    else if (t[0] === 'TEXT') { const m = l.match(/^TEXT\s+\S+\s+\S+\s+\S+\s+\S+\s*([!;])([\s\S]*)$/); if (m && m[1] === '!') r.texts.push(...m[2].split('\\n')); }
  }
  return r;
}

/** 1 枚の回路図 → 行の並び。subs に下の階層を集める */
function sheet(text, name, files, subs) {
  const s = readAsc(text), key = (x, y) => `${x},${y}`;
  const par = new Map();
  const find = (a) => { if (!par.has(a)) par.set(a, a); let r = a; while (par.get(r) !== r) r = par.get(r); par.set(a, r); return r; };
  const join = (a, b) => par.set(find(a), find(b));
  // 端・端子・ラベルが配線の途中に乗っていれば、つながっている（交差だけならつながらない）
  const attach = (x, y) => { for (const [x1, y1, x2, y2] of s.wires) if (Math.min(x1, x2) <= x && x <= Math.max(x1, x2) && Math.min(y1, y2) <= y && y <= Math.max(y1, y2) && (x2 - x1) * (y - y1) === (y2 - y1) * (x - x1)) join(key(x, y), key(x1, y1)); };
  for (const [x1, y1, x2, y2] of s.wires) join(key(x1, y1), key(x2, y2));
  for (const [x1, y1, x2, y2] of s.wires) { attach(x1, y1); attach(x2, y2); }
  for (const [x, y, n] of s.flags) { attach(x, y); join(key(x, y), `=${n.toLowerCase()}`); }
  const parts = s.syms.map((y) => {
    const b = base(y.name), asy = files.get(`${b}.asy`), std = SYMBOLS[b];
    if (!asy && !std) throw new AscError(`記号 ${y.name.replace(/\\\\/g, '\\')} の端子の位置が分かりません。LTspice の lib/sym にある ${b}.asy を、.asc と一緒に選んでください`);
    let prefix, value, model = '', pins, a = y.a;
    if (asy) { const d = parseAsy(asy); a = { ...d.attr, ...y.a }; prefix = d.attr.prefix ?? ''; if (y.a.prefix) prefix = y.a.prefix; value = a.value ?? ''; model = a.spicemodel ?? ''; pins = d.pins.slice(1); } else { prefix = y.a.prefix || std[0]; value = y.a.value ?? std[1]; model = y.a.spicemodel ?? ''; pins = std.slice(2); }
    const pts = Array.from(pins, (p) => { if (!p) return null; const [dx, dy] = turn(y.o, p); const x = y.at[0] + dx, yy = y.at[1] + dy; attach(x, yy); find(key(x, yy)); return key(x, yy); });
    return { ...y, b, prefix, value, model, a, pts, pinNames: pins.map((p) => p?.[2] || '') };
  });
  // ネットの名前: ラベル（0 が優先）→ 無ければ N001…。1 つの端子だけなら NC_01…
  const names = new Map(), count = new Map();
  for (const p of parts) for (const q of p.pts) if (q) count.set(find(q), (count.get(find(q)) || 0) + 1);
  for (const [x, y, n] of s.flags) { const r = find(key(x, y)); if (n === '0' || !names.has(r)) names.set(r, n); }
  let nn = 0, nc = 0;
  const net = (q) => { const r = find(q); if (!names.has(r)) names.set(r, count.get(r) > 1 ? `N${String(++nn).padStart(3, '0')}` : `NC_${String(++nc).padStart(2, '0')}`); return names.get(r); };
  const lines = [], used = new Set();
  for (const p of parts) {
    const inst = (p.a.instname || '').replace(/\s+/g, '_');
    const tail = [p.a.value2, p.a.spiceline, p.a.spiceline2].filter(Boolean).join(' ');
    if (!p.prefix) {
      // 階層の部品
      const sub = files.get(`${p.b}.asc`);
      if (!sub) throw new AscError(`${inst}: 階層の回路図 ${p.b}.asc も一緒に選んでください`);
      if (!subs.has(p.b)) {
        subs.set(p.b, null); // 入れ子の途中
        const inner = sheet(sub, p.b, files, subs);
        subs.set(p.b, [`.subckt ${p.b} ${p.pinNames.join(' ')}`, ...inner.lines, ...inner.texts.filter((t) => /^\s*(\.(model|param|func|subckt|ends|lib|inc)|[^.*])/i.test(t)), `.ends ${p.b}`]);
      } else if (!subs.get(p.b)) throw new AscError(`階層の回路図 ${p.b} が自分自身を含んでいます`);
      lines.push(`X${inst} ${p.pts.map(net).join(' ')} ${p.b} ${tail}`.trim());
      continue;
    }
    const c = p.prefix[0].toUpperCase(), nm = inst[0]?.toUpperCase() === c ? inst : `${c}${inst}`;
    let n = Array.from(p.pts, (q) => (q ? net(q) : null));
    if (c === 'A') { const com = n[7] && !n[7].startsWith('NC_') ? n[7] : '0'; n = Array.from({ length: 8 }, (_, i) => (n[i] && !n[i].startsWith('NC_') ? n[i] : com)); } else n = n.filter((x) => x != null);
    if (/^M[NP]$/i.test(p.prefix)) n.push(n[2]);
    if (/^Q[NP]$/i.test(p.prefix)) n.push('0');
    if ('DQMJ'.includes(c)) used.add(p.value.split(/\s+/)[0].toUpperCase());
    lines.push([nm, ...n, p.model, p.value, tail].filter(Boolean).join(' '));
  }
  const texts = s.texts.map((t) => t.trimEnd()).filter((t) => t.trim());
  const defined = new Set(texts.map((t) => t.match(/^\s*\.model\s+(\S+)/i)?.[1]?.toUpperCase()));
  for (const m of DEFAULT_MODELS) if (used.has(m) && !defined.has(m)) lines.push(`.model ${m} ${m}`);
  // 絵（動かして試す画面用）。向き・大きさはそのまま、1 マス = 12 に縮める
  const k = 1 / 12, wires = s.wires.map(([x1, y1, x2, y2]) => [x1 * k, y1 * k, x2 * k, y2 * k, net(key(x1, y1))]);
  const art = { wires, flags: s.flags.map(([x, y, n]) => ({ x: x * k, y: y * k, name: n })), parts: parts.map((p) => {
    const inst = (p.a.instname || '').replace(/\s+/g, '_'), c = p.prefix[0]?.toUpperCase() || 'X', on = p.pts.filter(Boolean);
    return { ref: inst[0]?.toUpperCase() === c && p.prefix ? inst : `${c}${inst}`, hint: `${p.b} ${/^[QM][NP]/i.test(p.prefix) ? { QN: 'npn', QP: 'pnp', MN: 'nmos', MP: 'pmos' }[p.prefix.toUpperCase()] || '' : ''}`.trim(), pts: on.map((q) => q.split(',').map((v) => Number(v) * k)), nodes: on.map(net) };
  }) };
  return { lines, texts, art };
}

/** .asc の配置: { wires: [[x1,y1,x2,y2,ネット]], flags: [{x,y,name}], parts: [{ ref, hint, pts, nodes }] }（ネットの名前は ascToNetlist と同じ） */
export function ascDrawing(text, files = new Map()) { return sheet(text, '', files, new Map()).art; }

/**
 * @param text .asc の中身、name 題名、files: Map（小文字のファイル名 → 中身。.asy と階層の .asc）
 * @returns ネットリスト（1 行目は題名）
 */
export function ascToNetlist(text, name = 'LTspice', files = new Map()) {
  if (!/^\s*Version\s+4/i.test(text)) throw new AscError('LTspice の回路図（.asc）ではありません');
  const subs = new Map(), top = sheet(text, name, files, subs);
  return [`* ${name}`, ...top.lines, ...[...subs.values()].flat(), ...top.texts, '.backanno', '.end'].join('\n') + '\n';
}
