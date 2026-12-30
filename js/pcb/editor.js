// PCB レイアウトエディタ（操作・UI）
// データの変更は必ず ctx.edit(fn, label) を通す（PCB用の元に戻す履歴と自動保存に乗せる）
import {
  ensurePcb, toNm, toMm, arrangeInBoard, copperLayers, layerName, fpBox, boardRect, routePath, snapMm, addTrackPath, addVia, addBoardZone, addText, addHole, setOutlineRect, addCornerHoles, SCREW_HOLES,
  hitTest, itemsInRect, moveSelection, rotateSelection, flipSelection, deleteSelection, findItem, boardSizeText, importNetlist,
  copySelection, pasteItems, clipCenter, alignBoxes, boardShape, boardHoles,
} from './model.js';
import { computePcbConnectivity, snapTarget } from './connectivity.js';
import { drcRules } from '../check/rules.js';
import { autoroute } from './autoroute.js';
import { placeRefdes, refdesConflicts } from './shapes.js';
import { addStitchVias, planeSplitCrossings } from './stitch.js';
import { closeViaPairs, mergeCloseVias } from './viafix.js';
import { fixStarvedThermals, starvedPads } from './thermalfix.js';
import { repairUnrouted } from './routefix.js';
import { cachedFills } from './zonefill.js';
import { netWidthFor, currentSettings } from '../check/current.js';
import { renderPcb } from './render.js';
import { ALIGN_MODES, alignMoves } from '../core/align.js';
import { esc } from '../core/util.js';
import { iconBtn } from '../ui/icons.js';

const $ = (s) => document.querySelector(s);
export const PCB_MODE_TOOLS = ['select', 'route', 'via', 'zone', 'outline', 'text'];
const WIDTHS = [0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.8, 1.0];

/**
 * @param ctx { svg, content, vp, getProject, edit(fn,label), ui:{toast, ask, prompt}, isActive(), onSelectionChange(), onToolChange(), getNetlist(), resolveFp(c), hl:{net}, setHl(net), pickNet(nets), viewCenter(), openFind() }
 */
export function createPcbEditor(ctx) {
  const st = {
    tool: 'select', sel: new Set(), multi: false, layer: 'F.Cu', diagonalFirst: false,
    route: { pts: [], net: null }, drag: null, hover: null, holeMode: false, conn: null,
    show: { hiddenLayers: new Set(), silk: true, ratsnest: true }, measure: null, clip: null, // measure: 測る点の配列（null = 測っていない）
  };
  const pcb = () => ensurePcb(ctx.getProject());
  const S = () => pcb().settings;
  const tol = (info) => ((info?.pointerType === 'touch') ? 22 : 10) / ctx.vp.scale;
  const grid = () => toMm(S().grid);
  const snapPt = (p) => ({ x: snapMm(p.x, grid()), y: snapMm(p.y, grid()) });
  const edit = (fn, label) => ctx.edit(() => fn(pcb()), label);

  /**
   * ドラッグ量 → 実際の移動量。選択の基準（最初の部品・ビア・文字・穴の位置）が移動後にグリッドに乗るようにする。
   * 最初からグリッドからずれている部品も、動かせばグリッドにそろう。
   */
  function snappedDelta(from, to) {
    const raw = { x: to.x - from.x, y: to.y - from.y };
    const anchorKey = [...st.sel].find((k) => 'fvxh'.includes(k[0]));
    const o = anchorKey && findItem(pcb(), anchorKey);
    if (!o) return { x: snapMm(raw.x, grid()), y: snapMm(raw.y, grid()) };
    const ax = toMm(o.x), ay = toMm(o.y);
    return { x: snapMm(ax + raw.x, grid()) - ax, y: snapMm(ay + raw.y, grid()) - ay };
  }

  /** 触れる対象になるもの（隠した層の配線・ベタ、隠したシルクの文字は選べない） */
  function visible() {
    const p = pcb(), h = st.show.hiddenLayers;
    if (!h.size && st.show.silk) return p;
    const on = (o) => !h.has(o.layer);
    return { ...p, tracks: p.tracks.filter(on), zones: p.zones.filter(on), keepouts: (p.keepouts || []).filter((k) => k.layers.some((l) => !h.has(l))), texts: st.show.silk ? p.texts : [],
      footprints: st.show.silk ? p.footprints : p.footprints.filter((f) => !h.has(f.side === 'bottom' ? 'B.Cu' : 'F.Cu')) };
  }
  /** 測る点: パッド・ビア・配線の端・穴の中心・基板の角に吸い付く */
  function measurePoint(p, t) {
    const s = snapTarget(pcb(), p, t, st.layer), c = [...boardHoles(pcb()).map((h) => ({ x: toMm(h.x), y: toMm(h.y) })), ...boardShape(pcb()).rings.flat(), ...(s ? [s] : [])];
    const near = c.map((q) => [Math.hypot(q.x - p.x, q.y - p.y), q]).filter(([d]) => d <= t).sort((a, b) => a[0] - b[0])[0]?.[1] || s || p;
    return { x: near.x, y: near.y };
  }

  // ---------------- 描画 ----------------
  let refillTimer = null;
  function scheduleRefill() {
    clearTimeout(refillTimer);
    refillTimer = setTimeout(() => {
      refillTimer = null;
      if (st.drag || !ctx.isActive()) { if (st.drag) scheduleRefill(); return; }
      st.conn = computePcbConnectivity(pcb(), { rules: drcRules(ctx.getProject()) });
      render();
      ctx.onSelectionChange?.();
    }, 350);
  }
  function render() {
    if (!ctx.isActive()) return;
    let board = pcb();
    const preview = {};
    if (st.drag?.type === 'move' && st.drag.to) {
      board = structuredClone(board);
      const d = snappedDelta(st.drag.from, st.drag.to);
      moveSelection(board, st.sel, d.x, d.y);
    }
    if (st.drag?.type === 'box' && st.drag.to) preview.rect = { a: st.drag.from, b: st.drag.to };
    if (st.tool === 'route') {
      const last = st.route.pts[st.route.pts.length - 1];
      const target = st.drag?.type === 'route' ? st.drag.to : st.hover;
      if (last && target) {
        const t = snapTarget(pcb(), target, 12 / ctx.vp.scale, st.layer);
        preview.route = routePath(last, t || snapPt(target), S().angleMode, st.diagonalFirst);
        preview.layer = st.layer;
        preview.width = toMm(S().trackWidth);
      }
      if (last) preview.routeStart = st.route.pts[0];
      if (!last && st.hover) preview.cursor = snapTarget(pcb(), st.hover, 12 / ctx.vp.scale, st.layer) || snapPt(st.hover);
    }
    preview.measure = st.measure;
    const rules = drcRules(ctx.getProject());
    // ベタの塗り直しは重いので、編集直後は前回の塗りを薄く表示し、手が止まってから塗り直す
    st.conn = computePcbConnectivity(pcb(), { rules, allowStaleFill: true });
    if (st.conn.fillStale) scheduleRefill();
    const conn = board === pcb() ? st.conn : computePcbConnectivity(board, { rules, allowStaleFill: true });
    ctx.content.innerHTML = renderPcb(board, { selection: st.sel, conn, activeLayer: st.layer, show: st.show, hl: ctx.hl.net, preview });
    renderCtxBar();
  }

  function renderCtxBar() {
    const bar = $('#ctxbar');
    const chip = (act, ic, label, on = false, text = '') => iconBtn(`data-pctx="${act}"`, ic, label, { cls: `chip${on ? ' on' : ''}`, text });
    if (!copperLayers(pcb()).includes(st.layer)) st.layer = 'F.Cu'; // 層数を減らしたとき
    const layerChip = chip('layer', 'layers', `層: ${layerName(st.layer)}`, st.layer !== 'F.Cu', layerName(st.layer));
    const info = `<span class="chip-info">${esc(boardSizeText(pcb()))}・未配線 <b>${st.conn?.unrouted ?? 0}</b>${st.conn?.shorts.length ? ` ・<span class="err">短絡 ${st.conn.shorts.length}</span>` : ''}</span>`;
    const c = [];
    if (st.measure) {
      const [a, b] = st.measure;
      c.push(chip('measure', 'ruler', '測るのをやめる', true), `<span class="chip-info">${b ? `<b>${Math.hypot(b.x - a.x, b.y - a.y).toFixed(3)} mm</b>（横 ${Math.abs(b.x - a.x).toFixed(3)}・縦 ${Math.abs(b.y - a.y).toFixed(3)}）` : a ? '2 点目をタップ' : '測る 1 点目をタップ（パッド・穴・基板の角に吸い付きます）'}</span>`);
    } else if (st.tool === 'select') {
      if (!pcb().footprints.length) c.push(chip('import', 'sync', 'ネットリストを読み込む', true, 'ネットリストを読み込む'));
      else c.push(chip('import', 'sync', 'ネットリスト再読込'));
      const br = boardRect(pcb());
      const outside = pcb().footprints.filter((f) => { const b = fpBox(f); return b.x1 < br.x0 || b.x0 > br.x1 || b.y1 < br.y0 || b.y0 > br.y1; }).length;
      if (outside) c.push(chip('arrange', 'arrange', `基板内に並べる（${outside}）`, true, `並べる ${outside}`));
      if (!outside && st.conn?.unrouted) c.push(chip('autoroute', 'route', `自動配線（${st.conn.unrouted}）`, true, `自動配線 ${st.conn.unrouted}`));
      const refBad = outside ? 0 : refdesConflicts(pcb());
      if (refBad) c.push(chip('refdes', 'number', `部品番号の位置を整える（${refBad}）`, false, `番号 ${refBad}`));
      if (!outside && !st.conn?.unrouted && pcb().zones.some((z) => z.net === 'GND' && (z.layer === 'F.Cu' || z.layer === 'B.Cu'))) c.push(chip('stitch', 'via', 'GND のつなぎビア', false, 'GND'));
      const closeVias = outside ? 0 : closeViaPairs(pcb(), drcRules(ctx.getProject())).length;
      if (closeVias) c.push(chip('viamerge', 'via', `近すぎるビアをまとめる（${closeVias}）`, true, `まとめる ${closeVias}`));
      // サーマルのスポークが足りないパッド（KiCad の starved thermal）。ふさいでいる配線を引き直す
      const starved = outside || st.conn?.unrouted || !pcb().zones.length ? 0 : starvedPads(pcb(), drcRules(ctx.getProject()), cachedFills(pcb(), drcRules(ctx.getProject()), { allowStale: true }).fills).length;
      if (starved) c.push(chip('thermalfix', 'alert', `スポーク不足を直す（${starved}）`, true, `スポーク ${starved}`));
      c.push(chip('multi', 'multi', st.multi ? '複数選択 ON' : '複数選択', st.multi), layerChip);
      if (st.sel.size) c.push(chip('props', 'edit', '属性'), chip('flip', 'flip', '裏返す'), chip('copy', 'copy', 'コピー'), chip('hl', 'mark', 'ネットを強調'), ...(st.sel.size > 1 ? [chip('align', 'align', 'そろえる・等間隔')] : []), chip('clear', 'close', '選択を解除')); // 回転・削除は下のツール
      else c.push(chip('view', 'eye', '層の表示', st.show.hiddenLayers.size > 0 || !st.show.silk || !st.show.ratsnest), chip('measure', 'ruler', '距離を測る'), chip('find', 'search', '部品・ネットを探す'), ...(st.clip ? [chip('paste', 'paste', '貼り付け', true)] : []));
      c.push(info);
    } else if (st.tool === 'route') {
      c.push(layerChip, chip('width', 'width', '配線の幅', false, `${toMm(S().trackWidth)}mm`), chip('angle', 'angle', '曲げる角度', false, { 45: '45°', 90: '90°', free: '自由' }[S().angleMode]), chip('posture', st.diagonalFirst ? 'diag' : 'straight', st.diagonalFirst ? '斜め→直線' : '直線→斜め'));
      if (st.route.pts.length) c.push(chip('via', 'via', 'ビアで層移動'), chip('finish', 'done', '配線を終了', true));
      c.push(`<span class="chip-info hint">${st.route.pts.length ? `${esc(st.route.net || 'ネットなし')}: 次の点をタップ` : 'パッド・配線端・ビアをタップして開始'}</span>`, info);
    } else if (st.tool === 'via') {
      c.push(`<span class="chip-info hint">タップした位置にビア（外径${toMm(S().viaDiameter)}/穴${toMm(S().viaDrill)}mm）</span>`, info);
    } else if (st.tool === 'zone') {
      c.push(layerChip, `<span class="chip-info hint">基板をタップしてベタ（塗りつぶし）を作成</span>`);
    } else if (st.tool === 'outline') {
      c.push(chip('size', 'size', '基板サイズ', false, boardSizeText(pcb())), chip('hole', 'via', '取付穴を追加', st.holeMode, st.holeMode ? 'タップで配置' : '取付穴'), chip('cornerholes', 'corners', '四隅に取付穴'));
    } else if (st.tool === 'text') {
      c.push(layerChip, `<span class="chip-info hint">タップした位置にシルク文字（${st.layer === 'F.Cu' ? '表' : '裏'}）</span>`);
    }
    if (ctx.hl.net) c.push(chip('hlOff', 'close', `強調をやめる（${ctx.hl.net}）`, true, ctx.hl.net));
    bar.innerHTML = c.join('');
  }

  async function onCtx(a) {
    switch (a) {
      case 'import': await importFromSchematic(); break;
      case 'arrange': {
        let r;
        edit((p) => { r = arrangeInBoard(p); }, '基板内に並べる');
        if (r?.notFit.length) ctx.ui.toast(`${r.moved.length}個を並べました。入りきらない部品: ${r.notFit.join(', ')}（基板を大きくしてください）`, true);
        else if (r) ctx.ui.toast(`${r.moved.length}個を基板内に並べました。位置を整えてから配線してください`);
        break;
      }
      case 'autoroute': await autorouteDialog(); break;
      case 'refdes': {
        let r;
        edit((p) => { r = placeRefdes(p); }, '部品番号の位置');
        ctx.ui.toast(r.conflicts.length ? `${r.moved.length}個を動かしました。置き場所が見つからない番号: ${r.conflicts.join(', ')}（部品の間を空けるか、属性で番号を隠してください）` : `${r.moved.length}個の部品番号をパッドに重ならない位置へ動かしました`, !!r.conflicts.length);
        break;
      }
      case 'stitch': {
        // 表裏の GND のベタを内層とつなぐビア。電源層の分割をまたぐ配線の近くを先に、残りは 3mm 格子
        const rules = drcRules(ctx.getProject());
        let r, cross = [];
        edit((p) => {
          for (const [sig, plane] of [['B.Cu', 'In2.Cu'], ['F.Cu', 'In1.Cu'], ['B.Cu', 'In1.Cu'], ['F.Cu', 'In2.Cu']]) if (p.zones.some((z) => z.layer === plane)) cross.push(...planeSplitCrossings(p, rules, { signalLayer: sig, planeLayer: plane }));
          r = addStitchVias(p, rules, { near: cross, nearRadiusMm: 1.5, pitchMm: 3 });
        }, 'つなぎビア');
        ctx.ui.toast(`つなぎビアを ${r.added.length} 本打ちました（電源層の分割をまたぐ ${cross.length} か所のうち ${r.nearHit} か所の近く）`);
        break;
      }
      case 'viamerge': {
        // 穴の縁どうしが近すぎる同じネットのビア（製造できない）を 1 つにまとめ、配線をつなぎ直す
        let r;
        edit((p) => { r = mergeCloseVias(p, drcRules(ctx.getProject())); }, '近すぎるビアをまとめる');
        ctx.ui.toast(r.kept.length ? `${r.merged} 組をまとめました。${r.kept.length} 組は周りが狭くまとめられません（DRC の位置を確認して手で直してください）` : `近すぎるビアを ${r.merged} 組まとめました`, !!r.kept.length);
        break;
      }
      case 'thermalfix': await thermalFix(); break;
      case 'cornerholes': await cornerHolesDialog(); break;
      case 'multi': st.multi = !st.multi; break;
      case 'layer': setLayer(nextLayer()); break;
      case 'view': await viewDialog(); break;
      case 'measure': st.measure = st.measure ? null : []; break;
      case 'find': ctx.openFind(); return;
      case 'copy': copy(); return;
      case 'paste': paste(); return;
      case 'align': await align(); break;
      case 'hl': {
        const nets = [...st.sel].map((k) => findItem(pcb(), k)).filter(Boolean).flatMap((o) => (o.padNets ? Object.values(o.padNets) : [o.net])).filter(Boolean);
        const net = await ctx.pickNet([...new Set(nets)]);
        if (net) { st.sel = new Set(); ctx.setHl(net); }
        return;
      }
      case 'hlOff': ctx.setHl(null); return;
      case 'props': await editProps(); break;
      case 'flip': action(a); return;
      case 'clear': setSel(new Set(), false); break;
      case 'width': await pickWidth(); break;
      case 'angle': edit((p) => { p.settings.angleMode = { 45: '90', 90: 'free', free: '45' }[p.settings.angleMode]; }, '配線角度'); break;
      case 'posture': st.diagonalFirst = !st.diagonalFirst; break;
      case 'via': routeVia(); break;
      case 'finish': st.route = { pts: [], net: null }; break;
      case 'size': await outlineDialog(); break;
      case 'hole': st.holeMode = !st.holeMode; break;
      default: break;
    }
    render();
  }

  /** 作業層を変える（隠していたら出す） */
  function setLayer(l) { st.layer = l; st.show.hiddenLayers.delete(l); }

  async function viewDialog() {
    const cu = copperLayers(pcb()), box = (name, label, on) => `<label class="field check"><input type="checkbox" name="${name}" ${on ? 'checked' : ''}> ${label}</label>`;
    const r = await ctx.ui.ask('表示するもの', `<div class="form">${cu.map((l) => box(l, `${esc(layerName(l))}（${l}）${l === st.layer ? '・作業層' : ''}`, !st.show.hiddenLayers.has(l))).join('')}${box('silk', 'シルク（文字・部品の枠）', st.show.silk)}${box('ratsnest', '未配線の線', st.show.ratsnest)}</div><p class="note">画面の表示だけで、製造データは変わりません。隠した層の配線は選べません。</p>`,
      [{ label: '全部出す', value: 'all' }, { label: '作業層だけ', value: 'solo' }, { label: 'OK', value: 'ok', cls: 'primary' }]);
    if (!r) return;
    const v = (n) => document.querySelector(`#dialog-body [name="${n}"]`).checked;
    st.show = r === 'all' ? { hiddenLayers: new Set(), silk: true, ratsnest: true }
      : r === 'solo' ? { ...st.show, hiddenLayers: new Set(cu.filter((l) => l !== st.layer)) }
        : { hiddenLayers: new Set(cu.filter((l) => !v(l))), silk: v('silk'), ratsnest: v('ratsnest') };
    // 作業層を隠したら、出ている層を作業層に
    if (st.show.hiddenLayers.has(st.layer)) setLayer(cu.find((l) => !st.show.hiddenLayers.has(l)) || st.layer);
    setSel(new Set(), false);
  }

  // ---------------- コピー・貼り付け・整列 ----------------
  function copy() {
    const clip = copySelection(pcb(), st.sel);
    if (!clip.items.length) { ctx.ui.toast('部品は回路図でコピーし、PCB で「ネットリスト再読込」をしてください（PCB で写せるのは配線・ビア・ベタ・文字・穴）', true); return; }
    st.clip = clip;
    setSel(new Set());
    ctx.ui.toast(`${clip.items.length} 個をコピーしました${clip.parts ? `（部品 ${clip.parts} 個は回路図でコピーしてください）` : ''}`);
  }
  function paste() {
    if (!st.clip) return;
    const c = clipCenter(st.clip), v = ctx.viewCenter(), nets = new Set([...pcb().footprints.flatMap((f) => Object.values(f.padNets || {})), ...pcb().zones.map((z) => z.net)].filter(Boolean));
    const g = grid(), d = { x: snapMm(v.x - c.x, g), y: snapMm(v.y - c.y, g) };
    if (Math.hypot(d.x, d.y) < 1) { d.x += snapMm(2, g); d.y += snapMm(2, g); }
    let r;
    edit((p) => { r = pasteItems(p, st.clip, d.x, d.y, nets); }, '貼り付け');
    if (st.tool !== 'select') setTool('select');
    setSel(r.sel);
    ctx.ui.toast(r.skipped ? `貼り付けました。この基板に無い層のもの ${r.skipped} 個は置いていません` : '貼り付けました。そのままドラッグで動かせます', !!r.skipped);
  }
  async function align() {
    const m = await ctx.ui.ask('そろえる', ALIGN_MODES.map(([k, l]) => `<button type="button" class="btn list-btn" data-key="${k}">${l}</button>`).join('') + '<p class="note">部品・ビア・文字・穴をそろえます。つながっている配線は動きません。</p>', [{ label: '閉じる', value: '' }], true);
    if (!m) return;
    if (alignBoxes(pcb(), st.sel).length < 2) { ctx.ui.toast('そろえるには、部品・ビア・文字・穴を 2 個以上選んでください（ロック中の部品は除く）'); return; }
    edit((p) => { for (const [id, d] of alignMoves(alignBoxes(p, st.sel), m)) moveSelection(p, new Set([id]), d.dx, d.dy); }, 'そろえる');
  }

  // ---------------- ツール・アクション ----------------
  function setTool(t) {
    if (!PCB_MODE_TOOLS.includes(t)) { action(t); return; }
    st.tool = t;
    st.route = { pts: [], net: null };
    st.drag = null;
    st.holeMode = false;
    st.measure = null;
    if (t !== 'select') setSel(new Set(), false);
    ctx.onToolChange?.(t);
    if (t === 'outline') outlineDialog().then(render);
    render();
  }

  function action(a) {
    if (!st.sel.size) { ctx.ui.toast('先に部品や配線を選択してください'); return; }
    if (a === 'rotate') edit((p) => rotateSelection(p, st.sel), '回転');
    if (a === 'flip') edit((p) => flipSelection(p, st.sel), '裏返し');
    if (a === 'delete') {
      const locked = [...st.sel].some((k) => findItem(pcb(), k)?.locked);
      edit((p) => deleteSelection(p, st.sel), '削除');
      if (locked) ctx.ui.toast('ロック中の部品は削除しませんでした');
      setSel(new Set(), false);
    }
    render();
  }

  function setSel(s, doRender = true) {
    st.sel = s;
    ctx.onSelectionChange?.();
    if (doRender) render();
  }

  // ---------------- ジェスチャー ----------------
  function onTap(p, info) {
    if (st.measure) { const q = measurePoint(p, tol(info)); st.measure = st.measure.length === 1 ? [st.measure[0], q] : [q]; render(); return; }
    switch (st.tool) {
      case 'select': {
        const k = hitTest(visible(), p, tol(info), st.layer);
        if (!k) { if (!st.multi && !info.shift && !info.ctrl) setSel(new Set()); return; }
        if (st.multi || info.shift || info.ctrl) { const n = new Set(st.sel); n.has(k) ? n.delete(k) : n.add(k); setSel(n); }
        else setSel(new Set([k]));
        return;
      }
      case 'route': routeClick(p, info); return;
      case 'via': {
        const t = snapTarget(pcb(), p, tol(info), st.layer);
        const at = t && t.kind !== 'pad' ? t : snapPt(p);
        edit((b) => addVia(b, at.x, at.y, t?.net || null), 'ビア');
        render();
        return;
      }
      case 'zone': zoneDialog(); return;
      case 'outline': if (st.holeMode) { const at = snapPt(p); holeAt(at); } return;
      case 'text': textAt(snapPt(p)); return;
      default: break;
    }
  }

  function onLongPress(p, info) {
    if (st.measure || st.tool !== 'select') { onTap(p, info); return; }
    const k = hitTest(visible(), p, tol(info), st.layer);
    if (k) { setSel(new Set([k])); editProps(); }
  }

  function onDragStart(p, info) {
    if (st.measure) return false;
    if (st.tool === 'select') {
      const k = hitTest(visible(), p, tol(info), st.layer);
      if (k && !info.longPress && !k.startsWith('z:')) {
        if (!st.sel.has(k)) setSel(st.multi || info.shift ? new Set([...st.sel, k]) : new Set([k]), false);
        st.drag = { type: 'move', from: p, to: null };
        return true;
      }
      if (info.pointerType !== 'touch' || info.longPress) { st.drag = { type: 'box', from: p, to: p, add: st.multi || info.shift }; return true; }
      return false;
    }
    if (st.tool === 'route') {
      const last = st.route.pts[st.route.pts.length - 1];
      const near = last ? Math.hypot(p.x - last.x, p.y - last.y) <= tol(info) : !!snapTarget(pcb(), p, tol(info), st.layer);
      if (info.pointerType === 'touch' && !info.longPress && !near) return false;
      if (!last) { routeClick(p, info); if (!st.route.pts.length) return false; }
      st.drag = { type: 'route', from: p, to: p };
      return true;
    }
    return false;
  }

  function onDragMove(p) {
    if (!st.drag) return;
    st.drag.to = p;
    render();
  }

  function onDragEnd(p, info) {
    const d = st.drag;
    st.drag = null;
    if (!d) return;
    if (d.type === 'move') {
      const dd = snappedDelta(d.from, p);
      const moved = edit((b) => moveSelection(b, st.sel, dd.x, dd.y), '移動');
      if (!moved && [...st.sel].some((k) => findItem(pcb(), k)?.locked)) ctx.ui.toast('ロック中の部品は動かせません');
    } else if (d.type === 'box') {
      const found = itemsInRect(visible(), d.from, p);
      setSel(d.add ? new Set([...st.sel, ...found]) : found, false);
    } else if (d.type === 'route') { routeClick(p, info); return; }
    render();
  }
  function onDragCancel() { st.drag = null; render(); }

  // ---------------- 配線 ----------------
  function routeClick(p, info) {
    const b = pcb();
    const t = snapTarget(b, p, tol(info), st.layer);
    if (!st.route.pts.length) {
      if (!t) { ctx.ui.toast('パッド・配線の端・ビアをタップして配線を始めてください'); return; }
      st.route = { pts: [{ x: t.x, y: t.y }], net: t.net, startKey: t.key };
      render();
      return;
    }
    const last = st.route.pts[st.route.pts.length - 1];
    if (t && t.net && st.route.net && t.net !== st.route.net) {
      ctx.ui.toast(`別のネット（${t.net}）には接続できません。いまの配線は ${st.route.net} です`, true);
      return;
    }
    const at = t ? { x: t.x, y: t.y } : snapPt(p);
    if (Math.hypot(at.x - last.x, at.y - last.y) < 1e-6) { st.route = { pts: [], net: null }; render(); return; }
    const net = st.route.net || t?.net || null;
    edit((bb) => addTrackPath(bb, routePath(last, at, bb.settings.angleMode, st.diagonalFirst), st.layer, bb.settings.trackWidth, net), '配線');
    if (t && t.key !== st.route.startKey) st.route = { pts: [], net: null };
    else st.route = { ...st.route, net, pts: [...st.route.pts, at] };
    render();
  }

  /** 作業層を次へ（表 → 内層1 → … → 裏 → 表） */
  function nextLayer() {
    const cu = copperLayers(pcb());
    return cu[(cu.indexOf(st.layer) + 1) % cu.length];
  }

  async function routeVia() {
    const last = st.route.pts[st.route.pts.length - 1];
    if (!last) return;
    const cu = copperLayers(pcb()).filter((l) => l !== st.layer);
    let to = cu.length === 1 ? cu[0] : null;
    if (!to) {
      // 4・6層: 移る層を選ぶ（ビアは全層を貫通）
      to = await ctx.ui.ask('ビアで移る層', cu.map((l) => `<button type="button" class="btn list-btn" data-key="${l}">${esc(layerName(l))}（${l}）</button>`).join(''), [{ label: 'キャンセル', value: '' }], true);
      if (!to) return;
    }
    edit((b) => addVia(b, last.x, last.y, st.route.net), 'ビア');
    setLayer(to);
    ctx.ui.toast(`ビアを置いて${layerName(to)}に移りました`);
    render();
  }

  async function pickWidth() {
    const btns = WIDTHS.map((w) => `<button type="button" class="btn list-btn" data-key="${w}">${w} mm</button>`).join('');
    const r = await ctx.ui.ask('配線幅', `<p class="note">設計ルールの最小配線幅は ${drcRules(ctx.getProject()).minTrackWidthMm}mm です（DRCで検査）。電源・GNDは太めに。</p>${btns}`, [{ label: '閉じる', value: '' }], true);
    if (r) edit((b) => { b.settings.trackWidth = toNm(Number(r)); }, '配線幅');
  }

  // ---------------- 自動配線 ----------------
  let routing = false;
  async function autorouteDialog() {
    if (routing) return;
    const b = pcb(), cu = copperLayers(b), rules = drcRules(ctx.getProject());
    const inner = cu.filter((l) => l !== 'F.Cu' && l !== 'B.Cu');
    const sigW = Math.max(rules.minTrackWidthMm, 0.15);
    const html = `<div class="form">
      <label class="field"><span>使う層</span><select name="layers">
        <option value="F.Cu,B.Cu">表と裏</option>
        ${inner.length ? `<option value="F.Cu,${inner[inner.length - 1]},B.Cu" selected>表・裏＋${esc(layerName(inner[inner.length - 1]))}（内層1枚を信号にも使う）</option>` : ''}
        <option value="F.Cu">表だけ</option>
      </select></label>
      <label class="field"><span>信号の線幅 (mm)</span><input type="text" name="w" inputmode="decimal" value="${sigW}"></label>
      <label class="field"><span>電源・GND の線幅 (mm)</span><input type="text" name="pw" inputmode="decimal" value="0.3"></label>
      ${Object.keys(currentSettings(ctx.getProject()).nets).length ? `<p class="note">電流を設定したネット（${Object.keys(currentSettings(ctx.getProject()).nets).map(esc).join('・')}）は、電流から求めた幅で引きます（検査 →「電流」）。</p>` : ''}
      <label class="field check"><input type="checkbox" name="repair" checked> 引けなかった接続は、邪魔な配線をはがして引き直す</label>
      <p class="note">まだつながっていない接続（未配線 ${st.conn?.unrouted ?? 0} 本）を、設計ルールの間隔を守って引きます。今ある配線・ビアは動かしません。引けなかった接続は一覧で知らせます（部品を動かすか手で引いてください）。終わったら「元に戻す」で取り消せます。内層のベタ（GND・電源の面）へはビアでつながっていれば配線済みとみなします。</p>
    </div>`;
    const r = await ctx.ui.ask('自動配線', html, [{ label: 'キャンセル', value: '' }, { label: '配線する', value: 'ok', cls: 'primary' }]);
    if (r !== 'ok') return;
    const layers = $('#dialog-body [name="layers"]').value.split(',');
    const w = Number($('#dialog-body [name="w"]').value), pw = Number($('#dialog-body [name="pw"]').value);
    const repair = $('#dialog-body [name="repair"]').checked;
    if (!(w >= rules.minTrackWidthMm) || !(pw >= w)) { ctx.ui.toast(`線幅は ${rules.minTrackWidthMm}mm 以上、電源は信号以上にしてください`, true); return; }
    routing = true;
    const work = structuredClone({ ...b });
    const t0 = Date.now();
    let res;
    try {
      ctx.ui.toast('自動配線中…');
      const prj = ctx.getProject();
      const opts = { layers, trackWidth: w, powerWidth: pw, netWidth: (n) => Math.max(0, ...layers.map((l) => netWidthFor(prj, n, l))), yieldEvery: 2 };
      res = await autoroute(work, rules, { ...opts, onProgress: (d, n) => { if (Date.now() - t0 > 400) ctx.ui.toast(`自動配線中… ${d}/${n}`); } });
      // 引けなかった接続は、邪魔な配線をはがして順番を変えて引き直す（全部引けたときだけ採用）
      if (res.failed.length && repair) {
        ctx.ui.toast(`引けなかった ${res.failed.length} 本を引き直しています…`);
        const rr = await repairUnrouted(work, rules, res.failed, { route: opts, tries: 6 });
        res.failed = rr.failed;
      }
    } catch (e) {
      routing = false;
      ctx.ui.toast(`自動配線に失敗しました: ${e.message}`, true);
      return;
    }
    routing = false;
    edit((p) => { p.tracks = work.tracks; p.vias = work.vias; }, '自動配線');
    render();
    const sec = ((Date.now() - t0) / 1000).toFixed(1);
    if (res.failed.length) {
      const list = res.failed.map((f) => `<li>${esc(f.net)}: ${esc(f.a)} → ${esc(f.b)}</li>`).join('');
      await ctx.ui.ask('自動配線の結果', `<p>${res.routed.length} 本引きました（ビア ${res.vias} 個・${sec} 秒）。引けなかった接続が ${res.failed.length} 本あります。</p><ul class="plain">${list}</ul><p class="note">周りの部品を少し離すか、別の層を選んで、もう一度実行してください。</p>`, [{ label: '閉じる', value: '' }]);
    } else ctx.ui.toast(`${res.routed.length} 本を引きました（ビア ${res.vias} 個・${sec} 秒）。検査（DRC）で確認してください`);
  }

  /** スポーク不足のパッドについて、通り道をふさぐ配線をはがして引き直す（良くならなければ元のまま） */
  async function thermalFix() {
    if (routing) return;
    const prj = ctx.getProject(), rules = drcRules(prj);
    routing = true;
    const work = structuredClone({ ...pcb() });
    let r;
    try {
      ctx.ui.toast('スポークの通り道を空けて引き直しています…');
      const layers = copperLayers(work).filter((l) => l === 'F.Cu' || l === 'B.Cu');
      r = await fixStarvedThermals(work, rules, { rounds: 4, route: { layers, powerWidth: 0.15, netWidth: (n) => Math.max(0, ...layers.map((l) => netWidthFor(prj, n, l))), yieldEvery: 4 } });
    } catch (e) {
      routing = false;
      ctx.ui.toast(`引き直しに失敗しました: ${e.message}`, true);
      return;
    }
    routing = false;
    if (r.after < r.before) edit((p) => { p.tracks = work.tracks; p.vias = work.vias; }, 'スポーク不足を直す');
    ctx.ui.toast(r.after ? `スポーク不足 ${r.before} → ${r.after} か所。残りは部品の間が狭く通り道が取れません（部品を少し離すか、その部品を「ベタとのつなぎ方: 直結」に）` : `スポーク不足 ${r.before} か所を直しました（引き直したネット: ${r.rerouted.join('・')}）`, !!r.after);
    render();
  }

  async function cornerHolesDialog() {
    const opts = Object.entries(SCREW_HOLES).map(([k, v]) => `<option value="${k}" ${k === 'M3' ? 'selected' : ''}>${k}（穴 ${v.drillMm}mm・頭の範囲 φ${v.keepoutMm}）</option>`).join('');
    const r = await ctx.ui.ask('四隅に取付穴', `<div class="form"><label class="field"><span>ネジ</span><select name="screw">${opts}</select></label>
      <p class="note">長方形の基板の四隅に、非メッキの取付穴を置きます。穴の中心は角から「ネジの頭の範囲の半径 ＋ 0.5mm」。頭の範囲には配線・ビア・ベタ・部品を置きません（DRC・自動配線・ベタ・KiCad 書き出しで同じ範囲）。</p></div>`,
    [{ label: 'キャンセル', value: '' }, { label: '置く', value: 'ok', cls: 'primary' }]);
    if (r !== 'ok') return;
    const screw = $('#dialog-body [name="screw"]').value;
    let added = [];
    edit((p) => { added = addCornerHoles(p, { screw }); }, '四隅の取付穴');
    ctx.ui.toast(added.length ? `${screw} の取付穴を ${added.length} 個置きました。DRC で部品・配線との間隔を確認してください` : '四隅には既に取付穴があります');
  }

  // ---------------- その他のツール ----------------
  function netNames() {
    const s = new Set();
    for (const f of pcb().footprints) Object.values(f.padNets || {}).forEach((n) => s.add(n));
    return [...s].sort((a, b) => (b === 'GND') - (a === 'GND') || a.localeCompare(b));
  }

  async function zoneDialog() {
    const nets = netNames();
    if (!nets.length) { ctx.ui.toast('先にネットリストを読み込んでください', true); return; }
    const html = `<label class="field"><span>ネット</span><select name="net">${nets.map((n) => `<option ${n === 'GND' ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
      <label class="field"><span>層</span><select name="layer">${copperLayers(pcb()).map((l) => `<option value="${l}" ${st.layer === l ? 'selected' : ''}>${esc(layerName(l))} (${l})</option>`).join('')}<option value="both">表と裏</option></select></label>
      <p class="note">基板外形から縁のクリアランス分内側に作り、別ネットの銅・取付穴の周りを抜いて塗ります（同ネットのパッドはサーマルでつなぐ）。4・6層では内層を GND・電源の面にするのが一般的です。</p>`;
    const r = await ctx.ui.ask('ベタ（GNDポリゴン）', `<div class="form">${html}</div>`, [{ label: 'キャンセル', value: '' }, { label: '作成', value: 'ok', cls: 'primary' }]);
    if (r !== 'ok') return;
    const net = $('#dialog-body [name="net"]').value, layer = $('#dialog-body [name="layer"]').value;
    const edge = drcRules(ctx.getProject()).boardEdgeClearanceMm;
    edit((b) => { for (const l of layer === 'both' ? ['F.Cu', 'B.Cu'] : [layer]) addBoardZone(b, l, net, Math.max(0.5, edge)); }, 'ベタ');
    ctx.ui.toast(`${net} のベタを作成しました`);
    render();
  }

  async function outlineDialog() {
    const o = pcb().outline;
    const r = await ctx.ui.ask('基板外形（長方形）', `<div class="form">
      <label class="field"><span>幅 (mm)</span><input type="text" name="w" inputmode="decimal" value="${toMm(o.w)}"></label>
      <label class="field"><span>高さ (mm)</span><input type="text" name="h" inputmode="decimal" value="${toMm(o.h)}"></label>
      ${o.type === 'poly' ? '<p class="note">今は KiCad から読んだ長方形でない形です。大きさを変えて保存すると長方形になります（「元に戻す」で戻せます）。</p>' : ''}
      <p class="note">左上が原点 (0,0) です。層数・板厚・色などの製造仕様は「出力」タブで設定します。</p></div>`,
    [{ label: 'キャンセル', value: '' }, { label: '保存', value: 'ok', cls: 'primary' }]);
    if (r !== 'ok') return;
    const w = Number($('#dialog-body [name="w"]').value), h = Number($('#dialog-body [name="h"]').value);
    if (!(w >= 5 && w <= 500 && h >= 5 && h <= 500)) { ctx.ui.toast('幅・高さは 5〜500mm で入力してください', true); return; }
    if (o.type === 'poly' && w === toMm(o.w) && h === toMm(o.h)) return; // 変えていなければ、読み込んだ形のまま
    edit((b) => setOutlineRect(b, w, h), '基板外形');
    ctx.ui.toast(`基板サイズ ${boardSizeText(pcb())}`);
    render();
  }

  async function holeAt(at) {
    const r = await ctx.ui.prompt('取付穴の直径 (mm)', '3.2');
    if (r === null) return;
    const d = Number(r);
    if (!(d >= 0.5 && d <= 10)) { ctx.ui.toast('直径は 0.5〜10mm で入力してください', true); return; }
    edit((b) => addHole(b, at.x, at.y, d), '取付穴');
    render();
  }

  async function textAt(at) {
    const r = await ctx.ui.prompt(`シルク文字（${st.layer === 'F.Cu' ? '表' : '裏'}）`, '');
    if (!r || !r.trim()) return;
    edit((b) => addText(b, at.x, at.y, r.trim(), st.layer === 'F.Cu' ? 'F.SilkS' : 'B.SilkS', 1), '文字');
    render();
  }

  // ---------------- ネットリスト読込 ----------------
  async function importFromSchematic() {
    const nl = await ctx.getNetlist();
    if (!nl) return;
    if (nl.summary.errors) {
      const go = await ctx.ui.ask('ネットリストにエラーがあります', `<p>エラー ${nl.summary.errors}件。メニュー →「ネットリスト」で内容を確認できます。このまま読み込みますか？</p>`, [{ label: 'やめる', value: '' }, { label: '読み込む', value: 'ok' }]);
      if (go !== 'ok') return;
    }
    let rep;
    edit((b) => { rep = importNetlist(b, nl, ctx.resolveFp); }, 'ネットリスト読込');
    const msg = [`追加 ${rep.added.length}`, `更新 ${rep.updated.length}`, `削除 ${rep.removed.length}`].join('・');
    if (rep.noFootprint.length) ctx.ui.toast(`${msg}。フットプリントが無く置けない部品: ${rep.noFootprint.join(', ')}`, true);
    else ctx.ui.toast(`ネットリストを読み込みました（${msg}）`);
    if (rep.added.length) ctx.fitAll?.();
    render();
  }

  // ---------------- 属性 ----------------
  async function editProps() {
    if (st.sel.size !== 1) return;
    const key = [...st.sel][0];
    const o = findItem(pcb(), key);
    if (!o) return;
    const f = (name, label, val, attrs = 'inputmode="decimal"') => `<label class="field"><span>${label}</span><input type="text" name="${name}" value="${esc(val)}" ${attrs}></label>`;
    let html = '', title = '';
    const k = key[0];
    if (k === 'f') {
      title = `${o.ref}（${o.fpDef.name}）`;
      html = f('x', 'X (mm)', toMm(o.x)) + f('y', 'Y (mm)', toMm(o.y)) + f('rot', '回転 (°)', o.rot || 0) +
        `<label class="field"><span>実装面</span><select name="side"><option value="top" ${o.side !== 'bottom' ? 'selected' : ''}>表</option><option value="bottom" ${o.side === 'bottom' ? 'selected' : ''}>裏</option></select></label>` +
        `<label class="field check"><input type="checkbox" name="locked" ${o.locked ? 'checked' : ''}> 位置をロック</label>` +
        `<label class="field"><span>ベタとのつなぎ方</span><select name="zoneConnect"><option value="" ${o.zoneConnect !== 'solid' ? 'selected' : ''}>サーマル（スポーク）</option><option value="solid" ${o.zoneConnect === 'solid' ? 'selected' : ''}>直結（IC・放熱用。小さいチップ部品は立ち上がりやすい）</option></select></label>` +
        `<p class="note">値: ${esc(o.value)}${o.lcsc ? `・LCSC ${esc(o.lcsc)}` : ''}${o.fpDef.generated ? '・フットプリントは推定（要確認）' : ''}</p>`;
    } else if (k === 't') {
      title = `配線（${o.net || 'ネットなし'}）`;
      html = f('width', '幅 (mm)', toMm(o.width)) + `<label class="field"><span>層</span><select name="layer">${copperLayers(pcb()).map((l) => `<option value="${l}" ${o.layer === l ? 'selected' : ''}>${esc(layerName(l))}</option>`).join('')}</select></label>`;
    } else if (k === 'v') {
      title = `ビア（${o.net || 'ネットなし'}）`;
      html = f('diameter', '外径 (mm)', toMm(o.diameter)) + f('drill', '穴径 (mm)', toMm(o.drill));
    } else if (k === 'x') {
      title = 'シルク文字';
      html = f('text', '文字', o.text, '') + f('size', '文字高さ (mm)', toMm(o.size)) + f('rot', '回転 (°)', o.rot || 0);
    } else if (k === 'h') {
      title = '取付穴';
      html = f('drill', '直径 (mm)', toMm(o.drill)) + f('keepout', 'ネジの頭の範囲の直径 (mm、0 = なし)', o.keepout ? toMm(o.keepout) : 0) + '<p class="note">頭の範囲には配線・ビア・ベタ・部品を置きません（M3 なら 6.0 が目安）。</p>';
    } else if (k === 'k') {
      const no = [['tracks', '配線'], ['vias', 'ビア'], ['pads', 'パッド'], ['pour', 'ベタ'], ['parts', '部品']].filter(([p]) => o[p]).map(([, l]) => l);
      title = `禁止領域${o.name ? `（${o.name}）` : ''}`;
      html = `<p class="note">層: ${o.layers.map(layerName).join('・')}<br>置かないもの: ${no.join('・') || 'なし'}</p>`;
    } else if (k === 'z') {
      title = `ベタ（${o.net}・${o.layer === 'F.Cu' ? '表' : '裏'}）`;
      html = f('clearance', '他ネットとのクリアランス (mm)', toMm(o.clearance));
    }
    const r = await ctx.ui.ask(title, `<div class="form">${html}</div>`, [{ label: 'キャンセル', value: '' }, { label: '保存', value: 'ok', cls: 'primary' }]);
    if (r !== 'ok') return;
    const v = (n) => $(`#dialog-body [name="${n}"]`);
    const num = (n, min, max) => { const x = Number(v(n).value); if (!Number.isFinite(x) || x < min || x > max) throw new Error(`${n} の値が範囲外です`); return x; };
    try {
      edit((b) => {
        const x = findItem(b, key);
        if (k === 'f') { x.x = toNm(num('x', -1000, 1000)); x.y = toNm(num('y', -1000, 1000)); x.rot = ((num('rot', -360, 360) % 360) + 360) % 360; x.side = v('side').value; x.locked = v('locked').checked; if (v('zoneConnect').value === 'solid') x.zoneConnect = 'solid'; else delete x.zoneConnect; }
        if (k === 't') { x.width = toNm(num('width', 0.05, 10)); x.layer = v('layer').value; }
        if (k === 'v') { const d = num('diameter', 0.2, 5), h = num('drill', 0.1, 4); if (h >= d) throw new Error('穴径は外径より小さくしてください'); x.diameter = toNm(d); x.drill = toNm(h); }
        if (k === 'x') { x.text = v('text').value; x.size = toNm(num('size', 0.3, 10)); x.rot = ((num('rot', -360, 360) % 360) + 360) % 360; }
        if (k === 'h') { x.drill = toNm(num('drill', 0.3, 10)); const kp = num('keepout', 0, 20); if (kp > toMm(x.drill)) x.keepout = toNm(kp); else delete x.keepout; }
        if (k === 'z') x.clearance = toNm(num('clearance', 0.1, 5));
      }, '属性');
    } catch (e) { ctx.ui.toast(e.message, true); }
    render();
  }

  function onKey(e) {
    if (!ctx.isActive() || e.target.closest('input, textarea, dialog, select')) return;
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && ['c', 'v'].includes(key)) { if (key === 'c' ? st.sel.size : st.clip) { e.preventDefault(); key === 'c' ? copy() : paste(); } return; }
    if (key === 'escape') { st.measure = null; st.route = { pts: [], net: null }; st.drag = null; if (st.tool !== 'select') setTool('select'); else setSel(new Set()); }
    else if (key === 'r') action('rotate');
    else if (key === 'f') action('flip');
    else if (key === 'delete' || key === 'backspace') action('delete');
    else if (key === 'x') setTool('route');
    else if (key === 'v') { if (st.tool === 'route' && st.route.pts.length) { routeVia(); render(); } else setTool('via'); }
    else if (key === 'l') { setLayer(nextLayer()); render(); }
    else if (key === 'e' && st.sel.size === 1) editProps();
    else return;
    e.preventDefault();
  }

  $('#ctxbar').addEventListener('click', (e) => { if (!ctx.isActive()) return; const a = e.target.closest('[data-pctx]')?.dataset.pctx; if (a) onCtx(a); });
  ctx.svg.addEventListener('pointerleave', () => { if (ctx.isActive() && st.hover) { st.hover = null; render(); } });
  document.addEventListener('keydown', onKey);

  return {
    state: st,
    vp: ctx.vp,
    gestures: {
      onChange: ctx.onViewChange, onTap, onLongPress, onDragStart, onDragMove, onDragEnd, onDragCancel,
      onHover: (p) => { if (st.tool !== 'select') { st.hover = p; render(); } },
    },
    render, setTool, action, editProps, importFromSchematic,
    resetForProject() { st.sel = new Set(); st.route = { pts: [], net: null }; st.drag = null; st.tool = 'select'; st.layer = 'F.Cu'; st.measure = null; st.show = { hiddenLayers: new Set(), silk: true, ratsnest: true }; },
    /** 最新の接続（ベタも塗り直す） */
    connectivity: () => computePcbConnectivity(pcb(), { rules: drcRules(ctx.getProject()) }),
    /** 画面に出ている接続（ベタは塗り直し待ちのことがある。サイドパネル用） */
    lastConnectivity: () => st.conn || computePcbConnectivity(pcb(), { rules: drcRules(ctx.getProject()), allowStaleFill: true }),
    selectionInfo: () => [...st.sel].map((k) => ({ key: k, item: findItem(pcb(), k) })),
  };
}
