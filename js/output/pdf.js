// 図形の並び（drawing.js の collect の結果）→ PDF。線と塗りはベクトルなので、拡大しても粗くならない。
// 英数字は PDF の標準フォント（Helvetica）、それ以外の文字（日本語・Ω など）は rasterText が返す高精細の絵で入れる。

// Helvetica の文字幅（1/1000 em、0x20〜0x7E。Adobe の AFM）
const W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
export const isPlain = (s) => /^[ -~]*$/.test(s);
export const textWidth = (s, size) => [...s].reduce((a, c) => a + W[c.charCodeAt(0) - 32], 0) * size / 1000;

const enc = new TextEncoder();
const n = (v) => String(+v.toFixed(3));
async function deflate(bytes) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
}
const hex16 = (s) => `<FEFF${Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, '0')).join('')}>`;

/**
 * @param pages [{ w, h（mm）, items }]
 *   items: { cmds: [['M',x,y]|['L',x,y]|['C',x1,y1,x2,y2,x,y]|['Z']], fill, stroke（[r,g,b] 0〜255 か null）, alpha, width, dash, evenodd }
 *        | { text, x, y, size, angle（度・時計回り）, anchor, fill, alpha }（mm・y は下向き）
 * @param rasterText async (text) => { w, h（px）, gray: Uint8Array（濃さ）, em: 1em の px, base: 上端から基線までの px, adv: 文字の幅 px }
 */
export async function makePdf(pages, { title = '', rasterText = null, now = new Date() } = {}) {
  const objs = [null]; // 1 から
  const add = (body) => objs.push(body) - 1;
  const stream = async (dict, bytes) => { const z = await deflate(bytes); return [`<< ${dict} /Filter /FlateDecode /Length ${z.length} >>\nstream\n`, z, '\nendstream']; };
  const catalog = add(''), tree = add(''), font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const gs = new Map(), images = new Map(), kids = [];
  const alphaName = (a) => { const k = Math.round(a * 100); if (!gs.has(k)) gs.set(k, { name: `G${k}`, id: add(`<< /Type /ExtGState /ca ${k / 100} /CA ${k / 100} >>`) }); return gs.get(k).name; };
  async function image(text) {
    if (!images.has(text)) {
      const r = await rasterText(text);
      const mask = add(await stream(`/Type /XObject /Subtype /Image /Width ${r.w} /Height ${r.h} /ColorSpace /DeviceGray /BitsPerComponent 8`, r.gray));
      images.set(text, { ...r, mask });
    }
    return images.get(text);
  }
  for (const pg of pages) {
    const out = ['q', `${n(72 / 25.4)} 0 0 ${n(-72 / 25.4)} 0 ${n(pg.h * 72 / 25.4)} cm`, '1 J 1 j'], used = new Map();
    const rgb = (c, op) => `${c.map((v) => n(v / 255)).join(' ')} ${op}`;
    for (const it of pg.items) {
      out.push('q');
      if (it.alpha < 0.995) out.push(`/${alphaName(it.alpha)} gs`);
      if (it.text !== undefined) {
        const t = (it.angle || 0) * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
        const shift = (w) => (it.anchor === 'middle' ? -w / 2 : it.anchor === 'end' ? -w : 0);
        out.push(`${n(c)} ${n(s)} ${n(-s)} ${n(c)} ${n(it.x)} ${n(it.y)} cm`);
        if (isPlain(it.text)) {
          out.push(`BT ${rgb(it.fill, 'rg')} /F1 ${n(it.size)} Tf 1 0 0 -1 ${n(shift(textWidth(it.text, it.size)))} 0 Tm (${it.text.replace(/[\\()]/g, '\\$&')}) Tj ET`);
        } else if (rasterText) {
          // 色ごとに、1×1 の色の絵へ文字の形のマスクを付ける
          const im = await image(it.text), k = it.size / im.em, key = `${im.mask}:${it.fill.join()}`;
          if (!im.ids) im.ids = new Map();
          if (!im.ids.has(key)) im.ids.set(key, add(await stream(`/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${im.mask} 0 R`, new Uint8Array(it.fill))));
          const id = im.ids.get(key);
          used.set(`I${id}`, id);
          out.push(`${n(im.w * k)} 0 0 ${n(-im.h * k)} ${n(shift(im.adv * k))} ${n((im.h - im.base) * k)} cm /I${id} Do`);
        }
      } else {
        for (const c of it.cmds) out.push(c[0] === 'Z' ? 'h' : `${c.slice(1).map(n).join(' ')} ${{ M: 'm', L: 'l', C: 'c' }[c[0]]}`);
        if (it.fill) out.splice(out.length - it.cmds.length, 0, rgb(it.fill, 'rg'));
        if (it.stroke) out.splice(out.length - it.cmds.length, 0, `${rgb(it.stroke, 'RG')} ${n(it.width)} w${it.dash?.length ? ` [${it.dash.map(n).join(' ')}] 0 d` : ''}`);
        out.push(it.fill && it.stroke ? (it.evenodd ? 'B*' : 'B') : it.fill ? (it.evenodd ? 'f*' : 'f') : it.stroke ? 'S' : 'n');
      }
      out.push('Q');
    }
    out.push('Q');
    const body = add(await stream('', enc.encode(out.join('\n'))));
    const res = `<< /Font << /F1 ${font} 0 R >> /ExtGState << ${[...gs.values()].map((g) => `/${g.name} ${g.id} 0 R`).join(' ')} >> /XObject << ${[...used].map(([k, id]) => `/${k} ${id} 0 R`).join(' ')} >> >>`;
    kids.push(add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${n(pg.w * 72 / 25.4)} ${n(pg.h * 72 / 25.4)}] /Resources ${res} /Contents ${body} 0 R >>`));
  }
  objs[catalog] = `<< /Type /Catalog /Pages ${tree} 0 R >>`;
  objs[tree] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] >>`;
  const z = (v) => String(v).padStart(2, '0');
  const info = add(`<< /Title ${hex16(title)} /Producer (Pocket EDA) /CreationDate (D:${now.getFullYear()}${z(now.getMonth() + 1)}${z(now.getDate())}${z(now.getHours())}${z(now.getMinutes())}${z(now.getSeconds())}) >>`);
  const parts = [], offs = [];
  let pos = 0;
  const put = (s) => { const b = typeof s === 'string' ? enc.encode(s) : s; parts.push(b); pos += b.length; };
  put('%PDF-1.4\n'); put(new Uint8Array([37, 226, 227, 207, 211, 10]));
  for (let i = 1; i < objs.length; i++) { offs.push(pos); put(`${i} 0 obj\n`); for (const s of [objs[i]].flat()) put(s); put('\nendobj\n'); }
  const xref = pos;
  put(`xref\n0 ${objs.length}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const buf = new Uint8Array(pos);
  let p = 0;
  for (const b of parts) { buf.set(b, p); p += b.length; }
  return buf;
}
