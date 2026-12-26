// パッドの形の照合: KiCad の銅の形（pcbnew の GetEffectivePolygon）と、Pocket EDA が読んだ形を、パッドごとに面積で比べる
// 使い方: node tests/tools/pad-shape-verify.mjs <file.kicad_pcb>…（python3 の pcbnew = KiCad 7 が要る）。輪郭の差が平均 0.006mm（KiCad の円弧の近似 0.005mm ＋ 丸め）を超えたパッドを出す
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import pc from '../../js/vendor/polygon-clipping.js';
import { readKicadPcb } from '../../js/io/kicad-pcb-read.js';
import { allPads } from '../../js/pcb/model.js';
import { ringArea } from '../../js/pcb/zonefill.js';
import { padShape } from '../../js/pcb/shapes.js';
import { grownRings, capsuleRing } from '../../js/pcb/padring.js';

const PY = `
import pcbnew,sys,json,os
b=pcbnew.LoadBoard(sys.argv[1]); o=[]
for f in b.GetFootprints():
  for p in f.Pads():
    if p.GetAttribute()==pcbnew.PAD_ATTRIB_NPTH: continue
    l=pcbnew.F_Cu if p.IsOnLayer(pcbnew.F_Cu) else pcbnew.B_Cu
    if not p.IsOnLayer(l): continue
    s=p.GetEffectivePolygon()
    c=p.GetPosition()
    o.append(dict(id=f.GetReference()+'-'+p.GetNumber(),x=pcbnew.ToMM(c.x),y=pcbnew.ToMM(c.y),polys=[[[pcbnew.ToMM(q.x),pcbnew.ToMM(q.y)] for q in (s.Outline(i).CPoint(k) for k in range(s.Outline(i).PointCount()))] for i in range(s.OutlineCount())]))
with open(sys.argv[2],'w') as h: json.dump(o,h)
os._exit(0)
`;
const close = (r) => [...r, r[0]];
const polysOf = (s) => (s.type === 'cap' ? [[close(capsuleRing(s.a, s.b, s.r))]] : grownRings(s.pts, s.r || 0).map((r) => [r]));
const perimeter = (mp) => mp.reduce((s, poly) => s + poly.reduce((a, r) => a + r.reduce((l, q, i) => (i ? l + Math.hypot(q[0] - r[i - 1][0], q[1] - r[i - 1][1]) : 0), 0), 0), 0);
const area = (mp) => mp.reduce((s, poly) => s + poly.reduce((a, r, i) => a + (i ? -1 : 1) * Math.abs(ringArea(r)), 0), 0);
let bad = 0;
for (const f of process.argv.slice(2)) {
  const out = path.join(os.tmpdir(), `pads-${process.pid}.json`);
  execFileSync('python3', ['-c', PY, f, out], { stdio: ['ignore', 'ignore', 'ignore'] });
  const { pcb, report, origin } = readKicadPcb(fs.readFileSync(f, 'utf8'));
  const mine = allPads(pcb);
  let n = 0, worst = 0;
  for (const k of JSON.parse(fs.readFileSync(out, 'utf8'))) {
    const p = mine.find((q) => !q.used && Math.hypot(q.x + origin.x - k.x, q.y + origin.y - k.y) < 1e-3 && (`${q.ref}-${q.pad.num}` === k.id || q.pad.num === 'MP'));
    if (!p) { console.log(`  ${k.id}: 読んでいない`); bad++; continue; }
    p.used = true;
    const r = [1e5, 1e4, 1e3].reduce((ok, q) => { // 計算が失敗したら座標を丸めてやり直す（js/pcb/padring.js の unionRing と同じ）
      if (ok) return ok;
      const rd = (polys) => polys.map((poly) => poly.map((ring) => ring.map((v) => v.map((x) => Math.round(x * q) / q))));
      try {
        const A = pc.union(...rd(k.polys.map((g) => [close(g).map(([x, y]) => [x - origin.x, y - origin.y])]))), B = pc.union(...rd(polysOf(padShape(p.inst, p.pad))));
        return { A, a: area(A), b: area(B), d: area(pc.xor(A, B)) };
      } catch { return null; }
    }, null);
    if (!r) { console.log(`  ${k.id}: 比べられない（多角形の計算の失敗）`); bad++; continue; }
    const { A, a, b, d } = r;
    n++; worst = Math.max(worst, d / a);
    if (d > 0.006 * perimeter(A) + 0.001) { bad++; console.log(`  ${k.id}（${p.pad.shape}）: KiCad ${a.toFixed(3)} / Pocket EDA ${b.toFixed(3)} mm²、食い違い ${d.toFixed(4)}`); }
  }
  console.log(`${path.basename(f)}: パッド ${n} 個、食い違いの最大 ${(worst * 100).toFixed(2)}%${report?.approx?.length ? `。近似: ${report.approx.join('、')}` : ''}`);
}
process.exit(bad ? 1 : 0);
