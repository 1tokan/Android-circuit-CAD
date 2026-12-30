// 回路図エディタ（操作・UI）
// データの変更は必ず ctx.edit(fn, label) を通す（履歴と自動保存に乗せるため）。

import { snapPt } from './geom.js';
import { KINDS, KIND_GROUPS, POWER_NETS, kindInfo, clampPinCount } from './symbols.js';
import { missingGroups } from '../library/quickpick.js';
import { sourceFormHtml, bindSourceForm, readSourceForm, sourceFromSpice, sourceToSpice } from '../sim/waveform.js';
import {
  addComponent, addWirePath, addLabel, routeL, hitTest, itemsInRect, snapTarget, isConnectable,
  moveSelection, rotateSelection, mirrorSelection, deleteSelection, describeSelection, findItem,
  isRefTaken, annotate, copySelection, pasteItems, compRect,
} from './model.js';
import { flatSheet, allComps, newSheet, moveToSheet, freeRef, sheetBounds } from './sheets.js';
import { ALIGN_MODES, alignMoves } from '../core/align.js';
import { computeConnectivity } from './connectivity.js';
import { renderSheet, symbolPreviewSVG } from './render.js';
import { esc } from '../core/util.js';
import { iconBtn } from '../ui/icons.js';

const $ = (s) => document.querySelector(s);

export const MODE_TOOLS = ['select', 'place', 'wire', 'label', 'power'];

/**
 * @param ctx {
 *   svg, content, vp, getSheet():sheet, edit(fn,label):bool, onViewChange(), ui:{toast, ask, prompt},
 *   isActive():bool, onSelectionChange(), getProject(), setSheet(番号), hl:{net}, setHl(net), viewCenter(), openFind()
 * }
 */
export function createSchematicEditor(ctx) {
  const st = {
    tool: 'select',
    sel: new Set(),
    multi: false,
    placeKind: 'resistor',
    placePart: null,   // ライブラリの部品を配置するとき
    placeRot: 0,
    powerNet: 'VCC',
    lastLabel: 'NET1',
    wire: { pts: [], hFirst: true },
    drag: null,        // {type:'move'|'box'|'wire'|'place', from, to}
    hover: null,
    conn: null,
    clip: null,        // コピーしたもの（プロジェクトを開き直しても残る）
  };

  const tol = (info) => ((info?.pointerType === 'touch') ? 22 : 12) / ctx.vp.scale;
  const sheet = () => ctx.getSheet();
  const edit = (fn, label) => ctx.edit(() => fn(sheet()), label);
  const sheets = () => ctx.getProject().schematic.sheets;
  /** 追加した部品の番号を、ほかのシートとも重ならないようにする */
  const uniqueRef = (c) => { if (sheets().length > 1) c.ref = freeRef(ctx.getProject(), c.ref, c.id); return c; };

  // ---------------- 描画 ----------------
  function render() {
    if (!ctx.isActive()) return;
    let sh = sheet();
    const preview = {};
    if (st.drag?.type === 'move' && st.drag.to) {
      sh = structuredClone(sh);
      moveSelection(sh, st.sel, st.drag.to.x - st.drag.from.x, st.drag.to.y - st.drag.from.y);
    }
    if (st.drag?.type === 'box' && st.drag.to) preview.rect = { a: st.drag.from, b: st.drag.to };
    if (st.tool === 'wire') {
      const last = st.wire.pts[st.wire.pts.length - 1];
      const target = st.drag?.type === 'wire' ? st.drag.to : st.hover;
      if (last && target) preview.wire = routeL(last, targetPoint(target, 12 / ctx.vp.scale), st.wire.hFirst);
      if (last) preview.wireStart = st.wire.pts[0];
      if (!last && st.hover) preview.cursor = targetPoint(st.hover, 12 / ctx.vp.scale);
    }
    if (st.tool === 'place' || st.tool === 'power') {
      const at = st.drag?.type === 'place' ? st.drag.to : st.hover;
      if (at) preview.ghost = ghostComp(snapPt(at));
    }
    st.conn = computeConnectivity(sheet());
    const conn = sh === sheet() ? st.conn : computeConnectivity(sh);
    ctx.content.innerHTML = renderSheet(sh, { selection: st.sel, conn, preview, hl: ctx.hl.net ? hlNet() : null });
    renderCtxBar();
  }

  /** 強調中のネット（全部のシートから。無くなっていれば null） */
  const hlNet = () => computeConnectivity(flatSheet(ctx.getProject())).nets.find((n) => n.name === ctx.hl.net) || null;

  function ghostComp(p) {
    const kind = st.tool === 'power' ? (st.powerNet === 'GND' ? 'gnd' : 'power') : st.placeKind;
    const info = kindInfo(kind);
    const partProps = st.tool === 'place' && st.placePart ? ctx.partProps(st.placePart) : {};
    return { id: 'ghost', kind, ref: info.prefix + '?', x: p.x, y: p.y, rot: st.placeRot, mirror: false,
      props: { ...info.props, ...(info.power ? { net: st.powerNet } : {}), ...partProps } };
  }

  function targetPoint(p, t) { return snapTarget(sheet(), p, t) || snapPt(p); }

  // ---------------- 状態表示バー（キャンバス上部） ----------------
  function renderCtxBar() {
    const bar = $('#ctxbar');
    const chips = [];
    const chip = (act, ic, label, on = false, text = '') => iconBtn(`data-ctx="${act}"`, ic, label, { cls: `chip${on ? ' on' : ''}`, text });
    if (st.tool === 'select') {
      chips.push(chip('multi', 'multi', st.multi ? '複数選択 ON' : '複数選択', st.multi));
      if (st.sel.size) {
        const d = describeSelection(sheet(), st.sel);
        const n = st.sel.size;
        chips.push(`<span class="chip-info">${n === 1 && d.comps.length ? esc(d.comps[0].ref) : `${n}個選択`}</span>`);
        if (n === 1 && (d.comps.length || d.labels)) chips.push(chip('props', 'edit', '属性'));
        const one = n === 1 && d.comps.length === 1 ? d.comps[0] : null;
        const oi = one ? kindInfo(one.kind) : null;
        if (one && oi && !oi.power && !oi.virtual && ctx.pickLcsc) chips.push(chip('lcsc', 'tag', one.props?.lcsc ? `品番 ${one.props.lcsc}` : '品番を探す', !one.props?.lcsc, one.props?.lcsc || '品番を探す'));
        chips.push(chip('copy', 'copy', 'コピー'), chip('hl', 'mark', 'ネットを強調'));
        if (sheets().length > 1) chips.push(chip('toSheet', 'pages', '別のシートへ移す'));
        if (d.comps.length > 1) chips.push(chip('align', 'align', 'そろえる・等間隔'));
        chips.push(chip('clear', 'close', '選択を解除')); // 回転・ミラー・削除は下のツール
      } else {
        const empty = !sheet().components.length;
        chips.push(chip('ai', 'ai', 'Claude で作る', empty, empty ? 'Claude で作る' : ''));
        const miss = ctx.pickLcsc ? missingGroups({ components: allComps(ctx.getProject()) }).reduce((a, g) => a + g.length, 0) : 0;
        const all = sheets();
        chips.push(chip('sheets', 'pages', `シート: ${sheet().name}（${all.indexOf(sheet()) + 1}/${all.length}）`, false, all.length > 1 ? `${all.indexOf(sheet()) + 1}/${all.length} ${sheet().name}` : ''));
        if (!empty || all.length > 1) chips.push(chip('find', 'search', '部品・ネットを探す'));
        if (st.clip) chips.push(chip('paste', 'paste', '貼り付け', true));
        if (miss) chips.push(chip('lcscAll', 'tag', `品番なし ${miss} 個`, false, `なし ${miss}`));
        if (empty) chips.push('<span class="chip-info hint">タップで選択・長押し＋ドラッグで範囲選択</span>');
      }
    } else if (st.tool === 'place') {
      chips.push(chip('pick', 'parts', '部品を選ぶ', false, `${st.placePart ? st.placePart.name : kindInfo(st.placeKind).label} ▾`), chip('ghostRot', 'rotate', '置く向き', false, `${st.placeRot}°`));
      chips.push(chip('library', 'book', '部品ライブラリ'));
      chips.push('<span class="chip-info hint">タップした位置に配置</span>');
    } else if (st.tool === 'wire') {
      chips.push(chip('bend', st.wire.hFirst ? 'hv' : 'vh', st.wire.hFirst ? '曲げ: 横→縦' : '曲げ: 縦→横'));
      if (st.wire.pts.length) chips.push(chip('finish', 'done', '配線を終了', true));
      chips.push(`<span class="chip-info hint">${st.wire.pts.length ? '次の点をタップ（ピン・配線で自動終了）' : '始点をタップ'}</span>`);
    } else if (st.tool === 'label') {
      chips.push(`<span class="chip-info hint">配線やピンの上をタップしてネット名を付ける</span>`);
    } else if (st.tool === 'power') {
      chips.push(chip('pickPower', 'bolt', '電源記号を選ぶ', false, `${st.powerNet} ▾`), chip('ghostRot', 'rotate', '置く向き', false, `${st.placeRot}°`));
    }
    if (ctx.hl.net) chips.push(chip('hlOff', 'close', `強調をやめる（${ctx.hl.net}）`, true, ctx.hl.net));
    bar.innerHTML = chips.join('');
  }

  async function onCtx(act) {
    switch (act) {
      case 'multi': st.multi = !st.multi; break;
      case 'props': await editProps(); break;
      case 'lcsc': { const k = [...st.sel][0]; if (k?.startsWith('c:')) await ctx.pickLcsc([findItem(sheet(), k)]); break; }
      case 'lcscAll': await ctx.pickAllMissing(); break;
      case 'clear': setSel(new Set()); break;
      case 'copy': copy(); return;
      case 'paste': paste(); return;
      case 'hl': await highlight(); return;
      case 'hlOff': ctx.setHl(null); return;
      case 'align': await align(); break;
      case 'sheets': await sheetDialog(); break;
      case 'toSheet': await moveSheet(); return;
      case 'find': ctx.openFind(); return;
      case 'pick': openPicker(); break;
      case 'library': ctx.openLibrary(); return;
      case 'ai': ctx.openAi?.(); return;
      case 'ghostRot': st.placeRot = (st.placeRot + 90) % 360; break;
      case 'bend': st.wire.hFirst = !st.wire.hFirst; break;
      case 'finish': st.wire.pts = []; break;
      case 'pickPower': await pickPowerNet(); break;
      default: break;
    }
    render();
  }

  // ---------------- コピー・貼り付け・整列・強調 ----------------
  function copy() {
    const clip = copySelection(sheet(), st.sel);
    if (!clip) return;
    // 別のプロジェクトにも貼れるように、使っている部品データとシミュのモデルも持っておく
    clip.parts = [...new Set(clip.components.map((c) => c.props?.partId).filter(Boolean))].map((id) => ctx.getProjectPart(id)).filter(Boolean).map((p) => structuredClone(p));
    clip.models = structuredClone(Object.fromEntries(clip.components.map((c) => [c.id, ctx.getProject().sim?.models?.[c.id]]).filter(([, m]) => m)));
    st.clip = clip;
    setSel(new Set());
    ctx.ui.toast('コピーしました。貼り付けは上のボタンから（ほかのシート・プロジェクトにも貼れます）');
  }
  function paste() {
    if (!st.clip) return;
    // 画面の中央に置く。元のものと重なるときは少しずらす
    const b = sheetBounds(st.clip), v = snapPt(ctx.viewCenter());
    let dx = Math.round(v.x - (b.x0 + b.x1) / 2), dy = Math.round(v.y - (b.y0 + b.y1) / 2);
    const has = new Set(sheet().components.map((c) => `${c.x},${c.y}`)), hit = () => (st.clip.components.length ? st.clip.components.some((c) => has.has(`${c.x + dx},${c.y + dy}`)) : !dx && !dy);
    for (let i = 0; i < 50 && hit(); i++) { dx += 4; dy += 4; }
    let r;
    for (const p of st.clip.parts) if (!ctx.getProject().library.parts.some((q) => q.id === p.id)) ctx.onPartUsed(p);
    edit((s) => { r = pasteItems(s, st.clip, dx, dy, (ref) => freeRef(ctx.getProject(), ref)); }, '貼り付け');
    ctx.addModels([...r.ids].filter(([from]) => st.clip.models[from]).map(([from, to]) => [to, structuredClone(st.clip.models[from])]));
    if (st.tool !== 'select') setTool('select');
    setSel(r.sel);
    ctx.ui.toast('貼り付けました。そのままドラッグで動かせます');
  }
  async function align() {
    const m = await ctx.ui.ask('そろえる', ALIGN_MODES.map(([k, l]) => `<button type="button" class="btn list-btn" data-key="${k}">${l}</button>`).join(''), [{ label: '閉じる', value: '' }], true);
    if (!m) return;
    edit((s) => {
      const boxes = s.components.filter((c) => st.sel.has(`c:${c.id}`)).map((c) => ({ id: `c:${c.id}`, ...compRect(c) }));
      for (const [id, d] of alignMoves(boxes, m)) moveSelection(s, new Set([id]), d.dx, d.dy); // 1 個ずつ動かすと、つながった配線が追従する
    }, 'そろえる');
  }
  async function highlight() {
    const nets = st.conn.nets.filter((n) => n.wires.some((id) => st.sel.has(`w:${id}`)) || n.labels.some((id) => st.sel.has(`l:${id}`)) || n.pins.some((p) => st.sel.has(`c:${p.compId}`))).map((n) => n.name);
    for (const k of st.sel) { const c = k[0] === 'c' && findItem(sheet(), k); if (c && kindInfo(c.kind)?.power) nets.push(c.props.net); }
    const net = await ctx.pickNet([...new Set(nets)]);
    if (net) { st.sel = new Set(); ctx.setHl(net); }
  }

  // ---------------- シート ----------------
  async function sheetDialog() {
    const all = sheets(), cur = all.indexOf(sheet());
    const btn = (k, l) => `<button type="button" class="btn list-btn" data-key="${k}">${l}</button>`;
    const r = await ctx.ui.ask('シート', `${all.map((s, i) => `<button type="button" class="btn list-btn${i === cur ? ' primary' : ''}" data-key="go${i}">${i + 1}. ${esc(s.name)}<small>（部品 ${s.components.filter((c) => !kindInfo(c.kind)?.power).length}）</small></button>`).join('')}
      <p class="note">同じ名前のネットラベル・電源記号は、シートをまたいでつながります。</p>${btn('add', '＋ シートを追加')}${btn('name', `「${esc(sheet().name)}」の名前を変える`)}${all.length > 1 ? btn('del', `「${esc(sheet().name)}」を削除`) : ''}`,
      [{ label: '閉じる', value: '' }], true);
    if (r?.startsWith('go')) ctx.setSheet(Number(r.slice(2)));
    if (r === 'add') {
      const name = await ctx.ui.prompt('シートの名前', `Sheet${all.length + 1}`);
      if (!name?.trim()) return;
      ctx.edit(() => { sheets().push(newSheet(name.trim())); }, 'シートを追加');
      ctx.setSheet(sheets().length - 1);
    }
    if (r === 'name') { const name = await ctx.ui.prompt('シートの名前', sheet().name); if (name?.trim()) edit((s) => { s.name = name.trim(); }, 'シートの名前'); }
    if (r === 'del') {
      const n = sheet().components.length;
      if (n && (await ctx.ui.ask(`「${sheet().name}」を削除`, `<p>このシートの部品・記号 ${n} 個と配線も消えます（元に戻すで戻せます）。</p>`, [{ label: 'キャンセル', value: '' }, { label: '削除', value: 'ok', cls: 'danger' }])) !== 'ok') return;
      ctx.edit(() => { sheets().splice(cur, 1); }, 'シートを削除');
      ctx.setSheet(Math.max(0, cur - 1));
    }
  }
  /** 選んだものを別のシートへ */
  async function moveSheet() {
    const all = sheets(), cur = sheet();
    if (!st.sel.size) { ctx.ui.toast('先に部品や配線を選択してください'); return; }
    const r = await ctx.ui.ask('どのシートへ移しますか', all.map((s, i) => (s === cur ? '' : `<button type="button" class="btn list-btn" data-key="${i}">${i + 1}. ${esc(s.name)}</button>`)).join('') + '<p class="note">選んでいない配線との接続は切れます。ネットラベルでつないでください。</p>', [{ label: '閉じる', value: '' }], true);
    if (r === '' || r === undefined) return;
    const sel = st.sel;
    edit((s) => moveToSheet(s, sheets()[Number(r)], sel), 'シートへ移す');
    ctx.setSheet(Number(r));
    setSel(sel);
  }

  // ---------------- ツール・アクション ----------------
  function setTool(t) {
    if (!MODE_TOOLS.includes(t)) { action(t); return; }
    st.tool = t;
    st.wire.pts = [];
    st.drag = null;
    if (t === 'place') openPicker();
    if (t === 'power' && !st.powerChosen) pickPowerNet().then(render);
    if (t !== 'select') setSel(new Set(), false);
    ctx.onToolChange?.(t);
    render();
  }

  function action(a) {
    if (a === 'rotate' && st.tool !== 'select' && !st.sel.size) { st.placeRot = (st.placeRot + 90) % 360; render(); return; }
    if (!st.sel.size) { ctx.ui.toast('先に部品や配線を選択してください'); return; }
    if (a === 'rotate') edit((s) => rotateSelection(s, st.sel), '回転');
    if (a === 'mirror') edit((s) => mirrorSelection(s, st.sel), 'ミラー');
    if (a === 'delete') { edit((s) => deleteSelection(s, st.sel), '削除'); setSel(new Set(), false); }
    render();
  }

  function setSel(s, doRender = true) {
    st.sel = s;
    ctx.onSelectionChange?.();
    if (doRender) render();
  }

  // ---------------- ジェスチャー ----------------
  function onTap(p, info) {
    const sh = sheet();
    switch (st.tool) {
      case 'select': {
        const k = hitTest(sh, p, tol(info));
        if (!k) { if (!st.multi && !info.shift && !info.ctrl) setSel(new Set()); return; }
        if (st.multi || info.shift || info.ctrl) {
          const n = new Set(st.sel);
          n.has(k) ? n.delete(k) : n.add(k);
          setSel(n);
        } else setSel(new Set([k]));
        return;
      }
      case 'place': placeAt(p); return;
      case 'power': placeAt(p); return;
      case 'wire': wireClick(p, info); return;
      case 'label': labelAt(p, info); return;
      default: break;
    }
  }

  function onLongPress(p, info) {
    if (st.tool !== 'select') { onTap(p, info); return; }
    const k = hitTest(sheet(), p, tol(info));
    if (k) { setSel(new Set([k])); editProps(); }
  }

  function onDragStart(p, info) {
    const sh = sheet();
    if (st.tool === 'select') {
      const k = hitTest(sh, p, tol(info));
      if (k && !info.longPress) {
        if (!st.sel.has(k)) setSel(st.multi || info.shift ? new Set([...st.sel, k]) : new Set([k]), false);
        st.drag = { type: 'move', from: snapPt(p), to: null };
        return true;
      }
      // 空白: マウス・ペンは範囲選択、タッチは長押し後のみ範囲選択（通常はパン）
      if (info.pointerType !== 'touch' || info.longPress) {
        st.drag = { type: 'box', from: p, to: p, add: st.multi || info.shift };
        return true;
      }
      return false;
    }
    if (st.tool === 'wire') {
      // タッチ: ピン・配線端・直前の点から引き出したときだけ配線ドラッグ。それ以外はパン
      if (info.pointerType === 'touch' && !info.longPress) {
        const last = st.wire.pts[st.wire.pts.length - 1];
        const nearLast = last && Math.hypot(p.x - last.x, p.y - last.y) <= tol(info);
        if (!nearLast && !(st.wire.pts.length === 0 && snapTarget(sh, p, tol(info)))) return false;
      }
      if (!st.wire.pts.length) st.wire.pts = [targetPoint(p, tol(info))];
      st.drag = { type: 'wire', from: p, to: p };
      return true;
    }
    if (st.tool === 'place' || st.tool === 'power') {
      if (info.pointerType === 'touch' && !info.longPress) return false;
      st.drag = { type: 'place', from: p, to: p };
      return true;
    }
    return false;
  }

  function onDragMove(p) {
    if (!st.drag) return;
    st.drag.to = st.drag.type === 'move' ? snapPt(p) : p;
    render();
  }

  function onDragEnd(p, info) {
    const d = st.drag;
    st.drag = null;
    if (!d) return;
    if (d.type === 'move') {
      const to = snapPt(p);
      edit((s) => moveSelection(s, st.sel, to.x - d.from.x, to.y - d.from.y), '移動');
    } else if (d.type === 'box') {
      const found = itemsInRect(sheet(), d.from, p);
      setSel(d.add ? new Set([...st.sel, ...found]) : found, false);
    } else if (d.type === 'wire') {
      wireClick(p, info);
      return;
    } else if (d.type === 'place') {
      placeAt(p);
      return;
    }
    render();
  }

  function onDragCancel() { st.drag = null; render(); }

  // ---------------- 各ツールの処理 ----------------
  function placeAt(p) {
    const at = snapPt(p);
    const kind = st.tool === 'power' ? (st.powerNet === 'GND' ? 'gnd' : 'power') : st.placeKind;
    let placed;
    const part = st.tool === 'place' ? st.placePart : null;
    edit((s) => {
      const extra = kind === 'power' || kind === 'gnd' ? { net: st.powerNet } : part ? ctx.partProps(part) : {};
      placed = uniqueRef(addComponent(s, kind, at.x, at.y, extra));
      placed.rot = st.placeRot;
    }, '部品配置');
    if (part) ctx.onPartUsed(part);
    ctx.ui.toast(`${placed.ref} を配置しました`);
    render();
  }

  /** 外部（部品一覧からのドラッグ）からの配置 */
  function placeKindAt(kind, p) {
    st.placeKind = kind;
    st.placePart = null;
    st.tool = 'place';
    ctx.onToolChange?.('place');
    placeAt(p);
  }

  function wireClick(p, info) {
    const sh = sheet();
    const target = targetPoint(p, tol(info));
    const pts = st.wire.pts;
    if (!pts.length) { st.wire.pts = [target]; render(); return; }
    const last = pts[pts.length - 1];
    if (last.x === target.x && last.y === target.y) { st.wire.pts = []; render(); return; } // 同じ点で終了
    const endsOnSomething = isConnectable(sh, target);
    edit((s) => addWirePath(s, routeL(last, target, st.wire.hFirst)), '配線');
    if (endsOnSomething) st.wire.pts = [];
    else st.wire.pts = [...pts, target];
    render();
  }

  async function labelAt(p, info) {
    const at = targetPoint(p, tol(info));
    const name = await ctx.ui.prompt('ネットラベル', st.lastLabel);
    if (name === null || !name.trim()) return;
    st.lastLabel = nextLabelName(name.trim());
    edit((s) => addLabel(s, at.x, at.y, name), 'ラベル');
    if (!isConnectable(sheet(), at)) ctx.ui.toast('ラベルが配線・ピンに接していません', true);
    render();
  }

  function nextLabelName(n) {
    const m = n.match(/^(.*?)(\d+)$/);
    return m ? `${m[1]}${Number(m[2]) + 1}` : n;
  }

  async function pickPowerNet() {
    const btns = POWER_NETS.map((n) => `<button type="button" class="btn list-btn" data-key="${n}">${n}</button>`).join('') +
      '<button type="button" class="btn list-btn" data-key="__custom">その他（名前を入力）</button>';
    let r = await ctx.ui.ask('電源記号', btns, [{ label: '閉じる', value: '' }], true);
    if (!r) return;
    if (r === '__custom') {
      r = await ctx.ui.prompt('電源ネット名', '+3V3');
      if (!r || !r.trim()) return;
      r = r.trim();
    }
    st.powerNet = r;
    st.powerChosen = true;
    if (st.tool !== 'power') { st.tool = 'power'; ctx.onToolChange?.('power'); }
  }

  // ---------------- 部品一覧（下からのシート） ----------------
  function openPicker() {
    const pk = $('#picker');
    const grid = $('#picker-grid');
    if (!grid.childElementCount) {
      // 組ごと（受動部品・ダイオード・トランジスタと IC・電源と入出力・シミュ用）に並べる
      grid.innerHTML = KIND_GROUPS.map((g) => `<div class="pick-group"><h3 class="pick-h">${esc(g.label)}</h3><div class="pick-cells">${g.kinds.map((kind) => {
        const k = kindInfo(kind);
        return `<button type="button" class="pick" data-kind="${k.kind}" data-words="${esc(`${k.label} ${k.kind} ${k.prefix} ${k.props?.value || ''}`.toLowerCase())}">${symbolPreviewSVG(k.kind, k.props)}<span>${esc(k.label)}</span></button>`;
      }).join('')}</div></div>`).join('');
      grid.querySelectorAll('.pick').forEach(bindPickItem);
      const q = $('#picker-q');
      q?.addEventListener('input', () => {
        const w = q.value.trim().toLowerCase().normalize('NFKC');
        grid.querySelectorAll('.pick').forEach((b) => { b.hidden = !!w && !b.dataset.words.normalize('NFKC').includes(w); });
        grid.querySelectorAll('.pick-group').forEach((g) => { g.hidden = !g.querySelector('.pick:not([hidden])'); });
      });
    }
    grid.querySelectorAll('.pick').forEach((b) => b.classList.toggle('on', b.dataset.kind === st.placeKind));
    pk.hidden = false;
  }
  function closePicker() { $('#picker').hidden = true; }

  /** タップ: 配置する部品に選ぶ / ドラッグ: キャンバスに落とした位置へ配置 */
  function bindPickItem(btn) {
    let start = null, ghost = null;
    btn.addEventListener('pointerdown', (e) => { start = { x: e.clientX, y: e.clientY, id: e.pointerId }; btn.setPointerCapture(e.pointerId); });
    btn.addEventListener('pointermove', (e) => {
      if (!start || e.pointerId !== start.id) return;
      if (!ghost && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) {
        ghost = document.createElement('div');
        ghost.className = 'drag-ghost';
        ghost.innerHTML = btn.innerHTML;
        document.body.append(ghost);
        $('#picker').classList.add('dragging');
      }
      if (ghost) { ghost.style.left = `${e.clientX}px`; ghost.style.top = `${e.clientY}px`; }
    });
    const finish = (e, ok) => {
      if (!start || e.pointerId !== start.id) return;
      const kind = btn.dataset.kind;
      if (ghost) {
        ghost.remove(); ghost = null;
        $('#picker').classList.remove('dragging');
        const r = ctx.svg.getBoundingClientRect();
        const pr = $('#picker').getBoundingClientRect();
        const inCanvas = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        const inPicker = e.clientX >= pr.left && e.clientX <= pr.right && e.clientY >= pr.top && e.clientY <= pr.bottom;
        if (ok && inCanvas && !inPicker) {
          closePicker();
          placeKindAt(kind, ctx.vp.screenToWorld(e.clientX - r.left, e.clientY - r.top));
        }
      } else if (ok) {
        st.placeKind = kind;
        st.placePart = null;
        st.tool = 'place';
        ctx.onToolChange?.('place');
        closePicker();
        ctx.ui.toast(`${kindInfo(kind).label}: キャンバスをタップして配置`);
        render();
      }
      start = null;
    };
    btn.addEventListener('pointerup', (e) => finish(e, true));
    btn.addEventListener('pointercancel', (e) => finish(e, false));
  }

  // ---------------- 属性編集 ----------------
  async function editProps() {
    if (st.sel.size !== 1) return;
    const k = [...st.sel][0];
    const item = findItem(sheet(), k);
    if (!item) return;
    if (k.startsWith('l:')) {
      const name = await ctx.ui.prompt('ネットラベル名', item.name);
      if (name && name.trim()) edit((s) => { findItem(s, k).name = name.trim(); }, 'ラベル名');
      render();
      return;
    }
    if (!k.startsWith('c:')) return;
    const c = item;
    const info = kindInfo(c.kind);
    const f = (name, label, val, attrs = '') => `<label class="field"><span>${label}</span><input type="text" name="${name}" value="${esc(val)}" ${attrs}></label>`;
    let html;
    if (info.power) {
      html = f('net', 'ネット名', c.props.net);
    } else if (info.virtual) {
      // シミュレーション用の信号源: 基板・BOM に載らないので、部品番号と電圧・周波数など（保存は SPICE の書き方）
      let cur;
      try { cur = sourceFromSpice(c.props.value, c.kind === 'isrc' ? 'I' : 'V'); } catch { cur = sourceFromSpice('', 'V'); }
      html = f('ref', '部品番号', c.ref, 'autocapitalize="characters"') + sourceFormHtml(cur, c.kind === 'isrc' ? 'A' : 'V') +
        '<p class="note">シミュレーション用の信号源です（基板・BOM・CPL には載りません）。値は 100、4.7k、1m（ミリ）、1Meg（メガ）のように書けます。</p>';
    } else {
      html = f('ref', '部品番号', c.ref, 'autocapitalize="characters"') + f('value', info.valueLabel || '値・型番', c.props.value) +
        f('footprint', 'フットプリント', c.props.footprint) + f('lcsc', 'LCSC品番', c.props.lcsc, 'placeholder="例: C17414"') +
        f('mpn', 'メーカー型番', c.props.mpn) + f('manufacturer', 'メーカー', c.props.manufacturer);
      if (c.kind === 'ic' || c.kind === 'connector') {
        html += f('pinCount', 'ピン数', c.props.pinCount, 'inputmode="numeric"') +
          f('pinNames', 'ピン名（カンマ区切り、1番から）', c.props.pinNames, 'placeholder="例: VCC,GND,SDA,SCL"');
      }
      html += `<label class="field check"><input type="checkbox" name="dnp" ${c.props.dnp ? 'checked' : ''}> 実装しない（BOM/CPLから除外）</label>`;
      const part = c.props.partId ? ctx.getProjectPart(c.props.partId) : null;
      html += part
        ? `<p class="note">部品データ: <b>${esc(part.name)}</b>${part.lcsc ? `（${esc(part.lcsc)}）` : ''}。フットプリントとピン↔パッド対応は部品データのものを使います。</p>`
        : '<p class="note">部品データ未割り当て。「ライブラリから選ぶ」でLCSC品番・フットプリント・ピン対応をまとめて設定できます。</p>';
    }
    const askP = ctx.ui.ask(`${c.ref} の属性`, `<div class="form">${html}</div>`,
      [{ label: 'キャンセル', value: '' }, ...(info.power || info.virtual ? [] : [...(ctx.pickLcsc ? [{ label: 'LCSC で探す', value: 'lcsc' }] : []), { label: 'ライブラリから選ぶ', value: 'lib' }]), ...(c.props.partId ? [{ label: '部品データを外す', value: 'unlink' }] : []), { label: '保存', value: 'ok', cls: 'primary' }]);
    if (info.virtual) bindSourceForm($('#dialog-body'));
    const r = await askP;
    if (r === 'lib') { ctx.openLibrary({ key: k, ref: c.ref }); return; }
    if (r === 'unlink') { edit((s) => { delete findItem(s, k).props.partId; }, '部品データを外す'); render(); return; }
    // 「LCSC で探す」は、入力した値を先に保存してから探す（値・足形を直してから探すことがある）
    const wantLcsc = r === 'lcsc';
    if (r !== 'ok' && !wantLcsc) return;
    const v = (n) => $(`#dialog-body [name="${n}"]`);
    if (info.power) {
      const net = v('net').value.trim();
      if (!net) return;
      edit((s) => {
        const x = findItem(s, k);
        x.props.net = net;
        if (net === 'GND' && x.kind === 'power') x.kind = 'gnd';
        if (net !== 'GND' && x.kind === 'gnd' && !/GND|VSS/i.test(net)) x.kind = 'power';
      }, '属性');
      render();
      return;
    }
    const ref = v('ref').value.trim().toUpperCase();
    if (!/^[A-Z#]+\d+$/.test(ref)) { ctx.ui.toast('部品番号は「英字＋数字」で入力してください（例: R1）', true); return; }
    if (isRefTaken({ components: allComps(ctx.getProject()) }, ref, c.id)) { ctx.ui.toast(`${ref} は既に使われています`, true); return; }
    if (info.virtual) {
      const wf = readSourceForm($('#dialog-body'));
      if (wf.error) { ctx.ui.toast(wf.error, true); return; }
      edit((s) => { const x = findItem(s, k); x.ref = ref; x.props.value = sourceToSpice(wf); }, '属性');
      render();
      return;
    }
    edit((s) => {
      const x = findItem(s, k);
      x.ref = ref;
      for (const n of ['value', 'footprint', 'lcsc', 'mpn', 'manufacturer']) x.props[n] = v(n).value.trim();
      x.props.lcsc = x.props.lcsc.toUpperCase();
      x.props.dnp = v('dnp').checked;
      if (x.kind === 'ic' || x.kind === 'connector') {
        x.props.pinCount = x.kind === 'ic' ? clampPinCount(v('pinCount').value, 1, 256) : clampPinCount(v('pinCount').value, 1, 64);
        x.props.pinNames = v('pinNames').value.trim();
      }
    }, '属性');
    if (c.props.lcsc && !/^C\d+$/.test(c.props.lcsc)) ctx.ui.toast('LCSC品番は「C＋数字」の形式です（例: C17414）', true);
    render();
    if (wantLcsc) { await ctx.pickLcsc([findItem(sheet(), k)]); render(); }
  }

  function reannotate() {
    ctx.edit(() => annotate(sheets()), '部品番号の振り直し');
    render();
  }

  // ---------------- キーボード（タブレット＋キーボード用） ----------------
  function onKey(e) {
    if (!ctx.isActive() || e.target.closest('input, textarea, dialog')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && ['c', 'v'].includes(k)) { if (k === 'c' ? st.sel.size : st.clip) { e.preventDefault(); k === 'c' ? copy() : paste(); } return; }
    if (k === 'escape') { st.wire.pts = []; st.drag = null; if (st.tool !== 'select') setTool('select'); else setSel(new Set()); }
    else if (k === 'r') action('rotate');
    else if (k === 'm' || k === 'x') action('mirror');
    else if (k === 'delete' || k === 'backspace') action('delete');
    else if (k === 'w') setTool('wire');
    else if (k === 'l') setTool('label');
    else if (k === 'p') setTool('place');
    else if (k === 's' && !e.ctrlKey && !e.metaKey) setTool('select');
    else if (k === 'e' && st.sel.size === 1) editProps();
    else return;
    e.preventDefault();
  }

  // ---------------- 初期化 ----------------
  // ジェスチャーは app.js が1か所で登録し、作業中のエディタへ振り分ける
  const gestures = {
    onChange: ctx.onViewChange,
    onTap, onLongPress, onDragStart, onDragMove, onDragEnd, onDragCancel,
    onHover: (p) => { if (st.tool !== 'select') { st.hover = p; render(); } },
  };
  ctx.svg.addEventListener('pointerleave', () => { if (ctx.isActive() && st.hover) { st.hover = null; render(); } });
  // ダブルクリックで属性: マウス・ペンのみ（タッチの連続タップは複数選択の追加・解除と衝突するため。タッチは長押し）
  let lastPointerType = 'mouse';
  ctx.svg.addEventListener('pointerdown', (e) => { lastPointerType = e.pointerType; }, true);
  ctx.svg.addEventListener('dblclick', (e) => {
    if (!ctx.isActive() || st.tool !== 'select' || st.multi || lastPointerType === 'touch') return;
    const r = ctx.svg.getBoundingClientRect();
    const k = hitTest(sheet(), ctx.vp.screenToWorld(e.clientX - r.left, e.clientY - r.top), 12 / ctx.vp.scale);
    if (k) { setSel(new Set([k])); editProps(); }
  });
  $('#ctxbar').addEventListener('click', (e) => { if (!ctx.isActive()) return; const a = e.target.closest('[data-ctx]')?.dataset.ctx; if (a) onCtx(a); });
  $('#picker-close').addEventListener('click', closePicker);
  document.addEventListener('keydown', onKey);

  /** ライブラリの部品を配置モードにする */
  function setPlacePart(part) {
    st.placePart = part;
    st.placeKind = part.kind;
    st.tool = 'place';
    st.placeRot = 0;
    setSel(new Set(), false);
    ctx.onToolChange?.('place');
    render();
  }

  /** 複数の部品に同じ部品データを割り当てる（元に戻すは 1 回で。LCSC 品番の近道から） */
  function assignParts(keys, part) {
    const every = () => ({ components: allComps(ctx.getProject()) }); // ほかのシートの部品も
    const live = keys.filter((k) => findItem(every(), k));
    if (!live.length) return [];
    edit(() => {
      for (const k of live) {
        const x = findItem(every(), k);
        x.kind = part.kind;
        Object.assign(x.props, ctx.partProps(part));
        if (!part.symbol?.pinCount) { delete x.props.pinCount; delete x.props.pinNames; delete x.props.pinTypes; }
      }
    }, 'LCSC 品番の割り当て');
    ctx.onPartUsed(part);
    render();
    return live;
  }

  /** 回路図の部品にライブラリの部品データを割り当てる（シンボル種別が違えば種別も変える） */
  function assignPart(key, part) {
    const c = findItem(sheet(), key);
    if (!c) return null;
    const kindChanged = c.kind !== part.kind;
    edit((s) => {
      const x = findItem(s, key);
      x.kind = part.kind;
      Object.assign(x.props, ctx.partProps(part));
      if (!part.symbol?.pinCount) { delete x.props.pinCount; delete x.props.pinNames; }
    }, '部品データ割り当て');
    ctx.onPartUsed(part);
    setSel(new Set([key]), false);
    render();
    return { ref: c.ref, kindChanged };
  }

  return {
    state: st,
    gestures,
    vp: ctx.vp,
    render,
    setPlacePart,
    assignPart,
    assignParts,
    setTool,
    action,
    editProps,
    reannotate,
    resetForProject() { st.sel = new Set(); st.wire.pts = []; st.drag = null; st.tool = 'select'; closePicker(); },
    selectionSummary: () => describeSelection(sheet(), st.sel),
    connectivity: () => computeConnectivity(sheet()),
  };
}
