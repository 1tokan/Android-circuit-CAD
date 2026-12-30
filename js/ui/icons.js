// 画面のボタンの絵（24×24 の線画）。絵だけのボタンには必ず aria-label を付ける（長押しで名前が出る: js/app.js）
import { esc } from '../core/util.js';

const P = {
  // 作業領域
  sch: 'M8 5v14l11-7zM2 9h6M2 15h6M19 12h3',
  pcb: 'M4 4h16v16H4zM8 8h.01M16 16h.01M8 8v4l4 4h4M16 8h-4',
  parts: 'M7 7h10v10H7zM10 7V3M14 7V3M10 21v-4M14 21v-4M7 10H3M7 14H3M21 10h-4M21 14h-4',
  check: 'M6 4h12v17H6zM9 2.5h6v3H9zM9 13l2 2 4-4.5',
  out: 'M3 9l9-5 9 5v7l-9 5-9-5zM3 9l9 5 9-5M12 14v7',
  sim: 'M3 4v16h18M6 13c2-9 4-9 6 0s4 5 6-3',
  // 操作
  play: 'M7 4l12 8-12 8z', pause: 'M8 5v14M16 5v14', stop: 'M6 6h12v12H6z', restart: 'M5 5v14M19 5L9 12l10 7z',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  rotate: 'M20 12a8 8 0 1 1-3-6.2M20 4v5h-5', flip: 'M12 3v18M9 7l-5 5 5 5zM15 7l5 5-5 5z',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13', close: 'M6 6l12 12M18 6L6 18', done: 'M4 12.5l5 5L20 6.5',
  plus: 'M12 5v14M5 12h14', edit: 'M4 20l1-4L16 5l3 3L8 19zM14 7l3 3', sliders: 'M4 7h9M17 7h3M15 5v4M4 17h3M11 17h9M9 15v4',
  multi: 'M4 4h10v10H4zM18 9h2v11H9v-2', layers: 'M12 3l9 5-9 5-9-5zM3 12.5l9 5 9-5M3 16.5l9 5 9-5',
  sync: 'M20 11A8 8 0 0 0 6 6L4 8M4 4v4h4M4 13a8 8 0 0 0 14 5l2-2M20 20v-4h-4',
  down: 'M12 4v11M7 10l5 5 5-5M5 20h14', up: 'M12 15V4M7 9l5-5 5 5M5 20h14',
  gear: 'M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.2 2.2M16.2 16.2l2.2 2.2M18.4 5.6l-2.2 2.2M7.8 16.2l-2.2 2.2',
  globe: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM3 12h18M12 3c-5 5-5 13 0 18c5-5 5-13 0-18z',
  book: 'M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11', tag: 'M3 12V4h8l10 10-8 7zM7.5 8h.01',
  ai: 'M10 4l2 6 6 2-6 2-2 6-2-6-6-2 6-2zM19 3v5M16.5 5.5h5', bolt: 'M13 3L5 14h6l-1 7 8-11h-6z', link: 'M4 5h5v5H4zM15 14h5v5h-5zM9 7.5h6a2 2 0 0 1 2 2V14',
  cube: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9', list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  number: 'M9 4L7 20M17 4l-2 16M4 9h16M3.5 15h16', copy: 'M8 8h12v12H8zM16 8V4H4v12h4', history: 'M4 12a8 8 0 1 0 3-6.2L4 8M4 4v4h4M12 8v4l3 2',
  log: 'M6 3h9l4 4v14H6zM9 11h7M9 15h7', info: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM12 11v6M12 7.5h.01', more: 'M5 12h.01M12 12h.01M19 12h.01',
  scope: 'M3 5h18v14H3zM6 13c1.5-6 3-6 4.5-1s3 4 4.5-2 2-2 3 0', source: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM7 12c1.7-5 3.3-5 5 0s3.3 5 5 0',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6z', ruler: 'M3 16L16 3l5 5L8 21zM7 12l2 2M10 9l2 2M13 6l2 2',
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13a6.5 6.5 0 0 0 0-13zM15.5 15.5L21 21', paste: 'M8 4h8v3H8zM8 5H5v16h14V5h-3M9 12h6M9 16h6',
  align: 'M4 3v18M8 6h12v4H8zM8 14h7v4H8z', pages: 'M8 3h12v14H8zM8 7H4v14h12v-4', mark: 'M4 21h16M6 16l9-12 4 3-9 12H6z', print: 'M7 8V3h10v5M7 17H4V8h16v9h-3M7 14h10v7H7z',
  dirty: 'M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8z', alert: 'M12 4L2.5 20h19zM12 10v4M12 17h.01',
  width: 'M4 6h16M4 12h16M4 13h16M4 18h16M4 19h16M4 20h16', angle: 'M20 19H4L16 6M11 19a7 7 0 0 0-2-5',
  hv: 'M4 7h14v12M15 16l3 3 3-3', vh: 'M5 4v13h14M16 14l3 3-3 3', diag: 'M4 19l8-8h8', straight: 'M4 13h8l8-8',
  via: 'M12 6a6 6 0 1 0 0 12a6 6 0 0 0 0-12zM12 10a2 2 0 1 0 0 4a2 2 0 0 0 0-4z', size: 'M4 4h16v16H4zM8 12h8M10 10l-2 2 2 2M14 10l2 2-2 2',
  corners: 'M4 4h16v16H4zM8 8h.01M16 8h.01M8 16h.01M16 16h.01', arrange: 'M4 4h16v16H4zM8 8h3v3H8zM13 8h3v3h-3zM8 13h3v3H8zM13 13h3v3h-3z',
  route: 'M4 18h6l6-6V5M4 18h.01M16 5h.01', zip: 'M5 3h14v18H5zM12 3v2M12 7v2M12 11v2M10 15h4v3h-4z', table: 'M4 5h16v14H4zM4 10h16M4 14.5h16M10 5v14', stock: 'M4 9l8-5 8 5v11H4zM9 20v-6h6v6',
};

export const icon = (name) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="${P[name] || P.info}"/></svg>`;

/** ボタンの中身。text を付けると絵の横に短い文字（数・今の値）を出す */
export const face = (name, text = '') => `${icon(name)}${text !== '' ? `<span>${esc(String(text))}</span>` : ''}`;

/** 絵のボタン。attrs は data-… など（呼ぶ側で安全な文字列にする）。label は読み上げと長押しで出す名前 */
export const iconBtn = (attrs, name, label, { cls = 'btn', text = '' } = {}) =>
  `<button type="button" class="${cls} ib" ${attrs} aria-label="${esc(label)}" title="${esc(label)}">${face(name, text)}</button>`;
