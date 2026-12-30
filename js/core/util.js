// 共通の小さな道具（複数のモジュールで同じものを持たないためにここへ集める）

/** HTML に埋め込む文字列のエスケープ */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * 製造データのファイル名の頭（英数字と _ . - だけ。JLCPCB などのアップロードで、全角文字の名前が通らないため）。
 * 「mini USB DAC（サンプル）」→ mini_USB_DAC。英数字の残らない名前は board-<プロジェクト番号の頭 6 文字>（別の基板と混ざらないように）
 */
export function fabFileBase(name, id = '') {
  const s = String(name ?? '').normalize('NFKC').replace(/\(サンプル\)/g, '').replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[_.-]+|[_.-]+$/g, '').slice(0, 50).replace(/[_.-]+$/, '');
  return s || ['board', String(id).replace(/^prj_/, '').replace(/[^A-Za-z0-9]/g, '').slice(0, 6)].filter(Boolean).join('-');
}

/** ファイル名に付ける日時（端末の時刻。202612301852、sec なら秒まで） */
export function fileStamp(d = new Date(), sec = false) {
  const z = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}${z(d.getHours())}${z(d.getMinutes())}${sec ? z(d.getSeconds()) : ''}`;
}

/** 一覧で見分けられる名前にする: 同じ名前があれば「名前 2」「名前 3」… */
export function uniqueName(name, taken) {
  const has = new Set(taken);
  if (!has.has(name)) return name;
  const base = name.replace(/ \d+$/, '');
  let n = 2;
  while (has.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/** Union-Find（接続の計算用） */
export class DSU {
  constructor() { this.p = new Map(); }
  add(a) { if (!this.p.has(a)) this.p.set(a, a); }
  find(a) {
    let r = a;
    while (this.p.get(r) !== r) r = this.p.get(r);
    while (this.p.get(a) !== r) { const n = this.p.get(a); this.p.set(a, r); a = n; }
    return r;
  }
  union(a, b) { const x = this.find(a), y = this.find(b); if (x !== y) this.p.set(x, y); }
}
