// ベタの塗りの照合: KiCad が塗った結果（filled_polygon）と、Pocket EDA が塗り直した結果を、ベタごとに面積で比べる（優先度のある基板用）
// 使い方: node tests/tools/zone-fill-verify.mjs <塗り済みの file.kicad_pcb>…（kicad-cli は要らない）
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import pc from '../../js/vendor/polygon-clipping.js';
import { readKicadPcb } from '../../js/io/kicad-pcb-read.js';
import { fillAllZones, ringArea } from '../../js/pcb/zonefill.js';
import { toMm } from '../../js/pcb/model.js';

const area = (mp) => mp.reduce((s, poly) => s + poly.reduce((a, r, i) => a + (i ? -1 : 1) * Math.abs(ringArea(r)), 0), 0);

/** ベタごとの { net, layer, priority, kicad, mine, extra（KiCad に無い銅）, missing（足りない銅）}（mm²） */
export function compareFills(text) {
  const { pcb } = readKicadPcb(text);
  const fills = fillAllZones(pcb); // 鍵（kicadKey）を付けていないので Pocket EDA が塗る
  return pcb.zones.filter((z) => z.kicadFill).map((z) => {
    const k = pc.union(...z.kicadFill.map((r) => { const p = r.map((q) => [toMm(q.x), toMm(q.y)]); return [[...p, p[0]]]; }));
    const m = fills.get(z.id).polygons;
    const extra = m.length ? area(pc.difference(m, k)) : 0;
    return { net: z.net, layer: z.layer, priority: z.priority || 0, kicad: area(k), mine: area(m), extra, missing: area(k) - area(m) + extra };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) for (const f of process.argv.slice(2)) {
  console.log(f);
  for (const r of compareFills(fs.readFileSync(f, 'utf8'))) console.log(`  ${r.layer} ${r.net} 優先度 ${r.priority}: KiCad ${r.kicad.toFixed(2)} / Pocket EDA ${r.mine.toFixed(2)} mm²（余分 ${r.extra.toFixed(3)}・不足 ${r.missing.toFixed(3)}）`);
}
