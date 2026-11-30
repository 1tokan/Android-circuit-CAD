// ZIP を展開する（保存のみ・deflate。deflate はブラウザ／Node の DecompressionStream を使う）
// 中央ディレクトリから読む（データ記述子つきの ZIP も大きさが分かる）。暗号化・ZIP64 は非対応

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('この環境では圧縮された ZIP を展開できません');
  const ds = new DecompressionStream('deflate-raw');
  const out = new Response(new Blob([bytes]).stream().pipeThrough(ds));
  return new Uint8Array(await out.arrayBuffer());
}

/** @returns Promise<[{ name, data: Uint8Array }]>（フォルダーは除く） */
export async function unzip(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  // 中央ディレクトリの終わり（末尾から探す。コメントは最大 65535 バイト）
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('ZIP ファイルではありません');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  if (p === 0xffffffff || count === 0xffff) throw new Error('ZIP64（とても大きな ZIP）には対応していません');
  // 前に別のデータが付いた ZIP（自己解凍形式など）: 目次の位置のずれを足す
  const cdSize = dv.getUint32(eocd + 12, true);
  const shift = eocd - cdSize - p;
  if (shift < 0) throw new Error('ZIP の目次が壊れています');
  p += shift;
  let total = 0;
  const LIMIT = 256 * 1024 * 1024; // 展開後の合計の上限（壊れた・悪意のある ZIP で端末のメモリを使い切らない）
  const out = [];
  const dec = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP の目次が壊れています');
    const flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true) + shift;
    if (csize === 0xffffffff || dv.getUint32(p + 24, true) === 0xffffffff) throw new Error('ZIP64（とても大きな ZIP）には対応していません');
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen)).replace(/\\/g, '/');
    p += 46 + nlen + xlen + clen;
    if (name.endsWith('/')) continue;
    if (flags & 1) throw new Error(`${name}: 暗号化された ZIP は展開できません`);
    if (lho + 30 > u8.length || dv.getUint32(lho, true) !== 0x04034b50) throw new Error(`${name}: ZIP のデータが壊れています`);
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    if (start + csize > u8.length) throw new Error(`${name}: ZIP が途中で切れています`);
    const raw = u8.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw.slice();
    else if (method === 8) data = await inflateRaw(raw);
    else throw new Error(`${name}: 圧縮方式 ${method} には対応していません`);
    total += data.length;
    if (total > LIMIT) throw new Error('展開すると大きすぎる ZIP です（256MB まで）');
    out.push({ name, data });
  }
  return out;
}
