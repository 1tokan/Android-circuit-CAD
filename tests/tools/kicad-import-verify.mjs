// KiCad 取り込みの照合: kicad-cli が書き出した穴（Excellon）の位置と、取り込んだ部品のパッド・ビアの穴の位置を比べる
// 使い方: node tests/tools/kicad-import-verify.mjs <file.kicad_pcb>…（kicad-cli が要る）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { readKicadPcb } from '../../js/io/kicad-pcb-read.js';
import { fpToBoard, padHoleLocal, toMm } from '../../js/pcb/model.js';

function readDrill(file) {
  const tools = {}, out = [];
  let cur = null, from = null;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let m;
    if ((m = /^T(\d+)C([\d.]+)/.exec(line))) tools[m[1]] = +m[2];
    else if ((m = /^T(\d+)$/.exec(line))) cur = tools[m[1]];
    else if ((m = /^G00X([-\d.]+)Y([-\d.]+)/.exec(line))) from = { x: +m[1], y: -+m[2] };
    else if ((m = /^G01X([-\d.]+)Y([-\d.]+)/.exec(line)) && from) { out.push({ x: (from.x + +m[1]) / 2, y: (from.y - +m[2]) / 2, d: cur, slot: true }); from = null; }
    else if ((m = /^X([-\d.]+)Y([-\d.]+)/.exec(line))) out.push({ x: +m[1], y: -+m[2], d: cur });
  }
  return out;
}

let bad = 0;
for (const f of process.argv.slice(2)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiv-'));
  execFileSync('kicad-cli', ['pcb', 'export', 'drill', '--format', 'excellon', '--excellon-units', 'mm', '--drill-origin', 'absolute', '--excellon-separate-th', '--excellon-oval-format', 'route', '-o', dir + '/', f], { stdio: 'ignore', env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
  const holes = fs.readdirSync(dir).filter((x) => x.endsWith('.drl')).flatMap((x) => readDrill(path.join(dir, x)));
  const r = readKicadPcb(fs.readFileSync(f, 'utf8'));
  const { x: ox, y: oy } = r.origin;
  const mine = [];
  for (const inst of r.pcb.footprints) {
    for (const p of inst.fpDef.pads) if (p.type === 'tht') { const h = padHoleLocal(p); const c = fpToBoard(inst, (h.a.x + h.b.x) / 2, (h.a.y + h.b.y) / 2); mine.push({ x: c.x + ox, y: c.y + oy, d: p.drill, slot: !!p.slot }); }
    for (const h of inst.fpDef.npth || []) { const c = fpToBoard(inst, h.x, h.y); mine.push({ x: c.x + ox, y: c.y + oy, d: h.d }); }
  }
  for (const v of r.pcb.vias) mine.push({ x: toMm(v.x) + ox, y: toMm(v.y) + oy, d: toMm(v.drill) });
  for (const h of r.pcb.holes) mine.push({ x: toMm(h.x) + ox, y: toMm(h.y) + oy, d: toMm(h.drill) });
  const near = (a, list) => list.find((b) => Math.hypot(a.x - b.x, a.y - b.y) < 0.01);
  const missing = holes.filter((h) => !near(h, mine));
  const extra = mine.filter((h) => !near(h, holes));
  const ok = !missing.length && !extra.length;
  if (!ok) bad++;
  console.log(`${ok ? 'OK' : 'NG'} ${path.basename(f)} kicad ${holes.length} / mine ${mine.length}${missing.length ? ` missing ${missing.length} e.g. ${JSON.stringify(missing.slice(0, 2))}` : ''}${extra.length ? ` extra ${extra.length} e.g. ${JSON.stringify(extra.slice(0, 2))}` : ''}`);
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exitCode = bad ? 1 : 0;
