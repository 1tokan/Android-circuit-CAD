// Pocket EDA 起動・UIシェル
import {
  createProject, touch, serializeProject, parseProject, asCopy, safeFileName, ProjectFormatError, normalizeProject,
} from './core/project.js';
import * as store from './core/storage.js';
import { AutoSaver } from './core/autosave.js';
import { MODULES, WORKSPACES, TOOLS } from './modules/registry.js';
import { icon, face } from './ui/icons.js';
import { Viewport, attachGestures } from './ui/viewport.js';
import { createPcbEditor } from './pcb/editor.js';
import { ensurePcb, boardRect, toMm } from './pcb/model.js';
import { History } from './core/history.js';
import { createSchematicEditor } from './schematic/editor.js';
import { pickLcsc, pickAllMissing } from './library/quickpick.js';
import { createLibrary } from './library/library.js';
import { createPartsView } from './library/view.js';
import { createJlcsearch } from './library/jlcsearch.js';
import { displayValue, partFootprint } from './library/parts.js';
import { getFootprint } from './library/footprints.js';
import { generateNetlist, netlistStatus, formatNetlistText, hash } from './netlist/netlist.js';
import { createCheckView } from './check/view.js';
import { ercStatus } from './check/erc.js';
import { drcStatus } from './check/drc.js';
import { createOutputView } from './output/view.js';
import { createSimView } from './sim/view.js';
import { createLabView } from './sim/labview.js';
import { createBenchView } from './sim/benchview.js';
import { simSettings } from './sim/circuit.js';
import { spiceNum } from './sim/units.js';
import { createAiView } from './ai/view.js';
import { applySpec, projectFromSpec } from './ai/spec.js';
import { esc, fileStamp, uniqueName } from './core/util.js';
import { flatSheet, locate } from './schematic/sheets.js';
import { log as alog, logError, projectSummary, installErrorHooks, getLog, clearLog, formatLog, flushLog } from './core/applog.js';

const $ = (s) => document.querySelector(s);
const APP_VERSION = '0.34.0';

const state = {
  project: null,
  workspace: 'schematic',
  vp: new Viewport({ scale: 8 }),
  saver: null,
  history: null,
  editor: null,
  sheet: 0, // 表示中のシートの番号
  hl: { net: null }, // 強調しているネット（回路図と PCB で共通）
  pcbVp: new Viewport({ scale: 12 }),
  pcbHistory: null,
  pcbEditor: null,
  lib: createLibrary(),
  online: createJlcsearch(),
  partsView: null,
  checkView: null,
  outputView: null,
  aiView: null,
  backupDue: true, // 次の保存で世代を増やすか。検査の結果だけの変更では増やさない（直近 10 回の設計の履歴が、検査のたびに押し出されないように）
  marker: null, // 検査結果の「表示」で示す位置 {ws, x, y}
  assign: null, // 部品データの割り当て先 {key, ref}
};

/** 表示中のシート（元に戻すで減ったときは最後のシート） */
const curSheet = () => { const s = state.project.schematic.sheets; return s[Math.min(state.sheet, s.length - 1)]; };

// ---------------- 保存まわり ----------------
const SAVE_LABEL = { idle: ['dirty', '—'], dirty: ['dirty', '未保存（触れると今すぐ保存）'], saving: ['sync', '保存中'], saved: ['done', '保存済み'], error: ['alert', '保存に失敗しました（触れるともう一度）'] };

function setSaveState(s, err) {
  const el = $('#save-state');
  el.dataset.state = s;
  el.innerHTML = icon(SAVE_LABEL[s][0]);
  el.title = SAVE_LABEL[s][1];
  el.setAttribute('aria-label', el.title);
  if (s === 'error') toast('保存に失敗しました: ' + (err?.message || err), true);
}

async function saveNow() {
  if (!state.project) return;
  const backup = state.backupDue;
  state.backupDue = false;
  try { await store.saveProject(state.project, { backup }); } catch (e) { state.backupDue ||= backup; throw e; }
  clearPending(state.project.id, state.project.revision);
}

// ---- 緊急退避 ----
// ページを閉じる・再読込する瞬間の IndexedDB 保存は非同期で間に合わないことがある。
// 未保存の変更があれば同期 API の localStorage に退避し、次回起動時に復元する。
const PENDING_KEY = 'pocket-eda:pending';
function writePending() {
  if (!state.project || !state.saver?.dirty) return;
  try { localStorage.setItem(PENDING_KEY, JSON.stringify({ id: state.project.id, revision: state.project.revision, project: state.project })); }
  catch { /* 容量超過などは諦める（IndexedDB 側の保存は続行） */ }
}
function clearPending(id, revision) {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.id === id && p.revision <= revision) localStorage.removeItem(PENDING_KEY);
  } catch { /* 無視 */ }
}
/** 退避分が保存済みより新しければ IndexedDB に書き戻す。復元したプロジェクトIDを返す */
async function recoverPending() {
  let pending;
  try { pending = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null'); } catch { pending = null; }
  if (!pending?.project) return null;
  try {
    const saved = await store.loadProject(pending.id);
    if (!saved || pending.revision > saved.revision) {
      const p = normalizeProject(pending.project);
      await store.saveProject(p);
      localStorage.removeItem(PENDING_KEY);
      return p.id;
    }
    localStorage.removeItem(PENDING_KEY);
  } catch (e) { console.warn('退避データを復元できません', e); }
  return null;
}

/** プロジェクトを変更する唯一の入口。全モジュールはこれを使う */
export function mutateProject(fn, reason = 'edit') {
  fn(state.project);
  if (!String(reason).startsWith('check:')) state.backupDue = true;
  if (!['undo', 'redo'].includes(reason) && !String(reason).startsWith('check:')) alog('op', String(reason), projectSummary(state.project));
  touch(state.project);
  state.saver.markDirty();
  renderHeader();
  renderUndo();
  if (state.workspace === 'check' && state.checkView && !String(reason).startsWith('check:')) state.checkView.render();
  if (state.workspace === 'output' && state.outputView && !String(reason).startsWith('check:')) state.outputView.render();
}

/** 回路図の編集（元に戻す履歴に積む）。変化が無ければ保存もしない */
function editSchematic(fn, label) {
  let changed = false;
  changed = state.history.record(() => { fn(); }, label);
  if (changed) { mutateProject(() => {}, label); renderSidePanel(); }
  return changed;
}

/** 作業中の画面のエディタと履歴 */
function activeEditor() { return state.workspace === 'pcb' ? state.pcbEditor : state.workspace === 'schematic' ? state.editor : null; }
// 出力タブでの変更（部品の実装向きの補正）は PCB の履歴に積む
function activeHistory() { return ['pcb', 'output'].includes(state.workspace) ? state.pcbHistory : state.workspace === 'schematic' ? state.history : null; }
function activeVp() { return state.workspace === 'pcb' ? state.pcbVp : state.vp; }

/** PCB の編集（PCB用の元に戻す履歴に積む） */
function editPcb(fn, label) {
  let result;
  const changed = state.pcbHistory.record(() => { result = fn(); }, label);
  if (changed) { mutateProject(() => {}, label); renderSidePanel(); }
  return result === undefined ? changed : result;
}

function undoRedo(kind) {
  const h = activeHistory(), ed = activeEditor();
  if (!h) return;
  const sheets = () => (h === state.history ? state.project.schematic.sheets.map((s) => JSON.stringify(s)) : []), before = sheets();
  const l = kind === 'undo' ? h.undo() : h.redo();
  if (l === null) return;
  // 見えていないシートが変わったときは、そのシートを出す
  const after = sheets(), changed = after.flatMap((s, i) => (s !== before[i] ? [i] : []));
  if (after.length > 1 && changed.length && !changed.includes(state.sheet)) { state.sheet = changed[0]; fitSchematic(); renderCanvas(); }
  state.sheet = Math.min(state.sheet, state.project.schematic.sheets.length - 1);
  mutateProject(() => {}, kind);
  alog('undo', `${kind === 'undo' ? '元に戻す' : 'やり直す'}: ${l}（${state.workspace}）`, projectSummary(state.project));
  if (ed) { ed.state.sel = new Set(); ed.render(); }
  renderSidePanel();
  toast(`${kind === 'undo' ? '元に戻す' : 'やり直す'}: ${l}`);
}
function undo() { undoRedo('undo'); }
function redo() { undoRedo('redo'); }
function renderUndo() {
  const h = activeHistory();
  $('#btn-undo').disabled = !h?.canUndo();
  $('#btn-redo').disabled = !h?.canRedo();
}

async function openProject(project) {
  if (state.project && state.saver.dirty) await state.saver.flush();
  state.project = project;
  state.sheet = 0;
  state.hl.net = null;
  alog('open', `プロジェクトを開く「${project.name}」`, projectSummary(project));
  ensurePcb(project);
  state.history.clear();
  state.pcbHistory.clear();
  state.editor.resetForProject();
  state.pcbEditor.resetForProject();
  fitPcb();
  state.saver.dirty = false;
  state.backupDue = false;
  setSaveState('saved');
  await store.setSetting('lastProjectId', project.id);
  state.saver.setEnabled(true); // 自動保存は常に入（切る設定は 0.26.0 で廃止）
  renderAll();
}

/** 端末にある名前と重ならない名前 */
const freeName = async (name) => uniqueName(name, (await store.listProjects()).map((s) => s.name));

async function newProject(name) {
  const p = createProject(name);
  p.name = await freeName(p.name);
  await store.saveProject(p);
  await openProject(p);
  toast(`「${p.name}」を作成しました`);
}

// ---------------- 描画 ----------------
function renderAll() { renderHeader(); renderNav(); renderToolbar(); renderOverlay(); renderSidePanel(); renderUndo(); renderCanvas(); }

function renderHeader() {
  $('#project-name').textContent = state.project?.name ?? '—';
  document.title = state.project ? `${state.project.name} - Pocket EDA` : 'Pocket EDA';
}

function renderNav() {
  $('#ws-nav').replaceChildren(...WORKSPACES.map((ws) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.ws = ws.id;
    if (ws.id === state.workspace) b.setAttribute('aria-current', 'page');
    b.innerHTML = face(ws.icon, ws.label);
    b.setAttribute('aria-label', ws.label);
    b.onclick = () => { state.marker = null; switchWorkspace(ws.id); };
    return b;
  }));
}

function renderToolbar() {
  $('#toolbar').replaceChildren(...(TOOLS[state.workspace] || []).map((t) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tool';
    b.title = t.label;
    b.setAttribute('aria-label', t.label);
    b.dataset.tool = t.id;
    if (activeEditor()?.state.tool === t.id) b.classList.add('on');
    b.innerHTML = `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="${t.icon}"/></svg>`;
    b.onclick = () => { activeEditor().setTool(t.id); renderToolbar(); };
    return b;
  }));
}

/** PCB の表示を基板と部品が全部入るように合わせる */
function fitPcb() {
  const svg = $('#canvas');
  const { width, height } = svg.getBoundingClientRect();
  if (!width || !state.project) return;
  const pcb = ensurePcb(state.project);
  const r = boardRect(pcb);
  let x0 = r.x0, y0 = r.y0, x1 = r.x1, y1 = r.y1;
  for (const f of pcb.footprints) { const x = toMm(f.x), y = toMm(f.y); x0 = Math.min(x0, x - 3); y0 = Math.min(y0, y - 3); x1 = Math.max(x1, x + 3); y1 = Math.max(y1, y + 3); }
  state.pcbVp.fit({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, width, Math.max(100, height - 80), 16);
  state.pcbVp.y -= 60 / state.pcbVp.scale; // 上部のチップ分ずらす
}

// ---------------- 部品ライブラリ連携 ----------------
/** 部品データ → 回路図の部品属性 */
function partProps(part) {
  return {
    partId: part.id, value: displayValue(part),
    footprint: partFootprint(part)?.id || (typeof part.footprint === 'object' ? part.footprint.id : part.footprint),
    lcsc: part.lcsc, mpn: part.mpn, manufacturer: part.manufacturer,
    ...(part.symbol?.pinCount ? { pinCount: part.symbol.pinCount, pinNames: part.symbol.pinNames || '' } : {}),
  };
}
/** 使った部品データをプロジェクトにコピー（プロジェクト単体で完結させるため） */
function usePartInProject(part) {
  const cur = state.project.library.parts.find((p) => p.id === part.id);
  if (cur && JSON.stringify(cur) === JSON.stringify(part)) return;
  mutateProject((p) => {
    p.library.parts = p.library.parts.filter((x) => x.id !== part.id);
    p.library.parts.push(structuredClone(part));
  }, 'library');
}
function switchWorkspace(id) { if (id !== state.workspace) alog('app', `画面: ${id}`); state.workspace = id; renderAll(); }

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * 戻る操作（Android の戻るボタン・戻るジェスチャー）。
 * 開いているものを閉じる → 操作中のツールを取り消す → 回路図へ戻る、の順。何もなければ false（アプリを閉じてよい）。
 */
function handleBack() {
  const dlg = $('#dialog');
  if (dlg.open) { dlg.close(''); return true; }
  if (!$('#viewer3d').hidden) { closeOverlay('#viewer3d'); return true; }
  if (!$('#ai-view').hidden) { closeOverlay('#ai-view'); return true; }
  if (!$('#lab-view').hidden) { if (!state.labView.back()) closeOverlay('#lab-view'); return true; }
  if (!$('#bench-view').hidden) { if (!state.benchView.back()) closeOverlay('#bench-view'); return true; }
  if (!$('#menu').hidden) { $('#menu').hidden = true; return true; }
  if (!$('#drawer').hidden) { closeDrawer(); return true; }
  if (!$('#picker').hidden) { $('#picker').hidden = true; return true; }
  const ed = activeEditor();
  if (ed && (ed.state.tool !== 'select' || ed.state.sel.size || ed.state.measure)) {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    renderToolbar(); renderSidePanel();
    return true;
  }
  if (state.workspace !== 'schematic') { state.marker = null; switchWorkspace('schematic'); return true; }
  return false;
}

/** Android アプリ版（Capacitor）で動いているか */
const NATIVE = !!globalThis.Capacitor?.isNativePlatform?.();

/**
 * ファイルの書き出し。ブラウザはダウンロード、Android アプリ版は
 * キャッシュに書いてから共有シート（Googleドライブ・ファイル・メール等へ保存・送信）を開く。
 */
async function download(name, text, type = 'text/plain') {
  const binary = text instanceof Uint8Array;
  alog('io', `書き出し ${name}（${text.length} ${binary ? 'バイト' : '文字'}）`);
  if (NATIVE) {
    const { Filesystem, Share } = globalThis.Capacitor.Plugins;
    try {
      const r = binary
        ? await Filesystem.writeFile({ path: name, data: toBase64(text), directory: 'CACHE' }) // encoding 無し = base64 のバイナリ
        : await Filesystem.writeFile({ path: name, data: text, directory: 'CACHE', encoding: 'utf8' });
      await Share.share({ title: name, files: [r.uri], dialogTitle: `${name} を保存・共有` });
    } catch (e) {
      if (!/cancel/i.test(String(e?.message))) { logError(e, `書き出し ${name}`); toast('書き出せませんでした: ' + (e?.message || e), true); }
    }
    return;
  }
  const blob = new Blob([text], { type });
  state.lastDownload = { name, size: blob.size, type }; // テスト・確認用
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/**
 * 製造データの保存（[{ name, data, type }]）。Android アプリ版は端末の「ダウンロード」へ直接書く（Android 11 以降は許可が要らない）。
 * 書けないときは、まとめて共有シートを開く。同じ名前のファイルは新しい内容で上書きする
 * @returns {{ saved, names, where }}  names = 実際の名前（前のアプリが作ったファイルは上書きできないので、日時を付けて保存する）
 */
async function save(list, { quiet = false } = {}) {
  if (!NATIVE) {
    for (const [i, f] of list.entries()) { if (i) await new Promise((r) => setTimeout(r, 400)); await download(f.name, f.data, f.type); }
    const names = list.map((f) => f.name);
    if (!quiet) toast(`${names.join('・')} を書き出しました`);
    return { saved: true, names, where: 'ブラウザのダウンロード先' };
  }
  const { Filesystem, Share } = globalThis.Capacitor.Plugins;
  const write = (path, data, directory) => Filesystem.writeFile(data instanceof Uint8Array ? { path, data: toBase64(data), directory } : { path, data, directory, encoding: 'utf8' });
  const names = [];
  try {
    for (const f of list) {
      let name = f.name;
      try { await write(`Download/${name}`, f.data, 'EXTERNAL_STORAGE'); } catch {
        name = f.name.replace(/(\.[a-z]+)$/, `-${fileStamp(new Date(), true)}$1`);
        await write(`Download/${name}`, f.data, 'EXTERNAL_STORAGE');
      }
      names.push(name);
      alog('io', `「ダウンロード」に保存 ${name}（${f.data.length} ${f.data instanceof Uint8Array ? 'バイト' : '文字'}）`);
    }
    if (!quiet) toast(`${names.join('・')} を「ダウンロード」に保存しました`);
    return { saved: true, names, where: '端末の「ダウンロード」' };
  } catch (e) {
    logError(e, '「ダウンロード」への保存（共有シートに切り替え）');
    try {
      const files = [];
      for (const f of list) files.push((await write(f.name, f.data, 'CACHE')).uri);
      await Share.share({ title: list[0].name, files, dialogTitle: '保存・共有' });
    } catch (e2) {
      if (!/cancel/i.test(String(e2?.message))) { logError(e2, '書き出し'); toast('書き出せませんでした: ' + (e2?.message || e2), true); }
    }
    return { saved: false, names: list.map((f) => f.name) };
  }
}

// ---------------- ネットリスト ----------------
async function renderPcbSidePanel(el) {
  const pcb = ensurePcb(state.project);
  const conn = state.pcbEditor.lastConnectivity();
  const row = (k, v) => `<div class="kv"><span>${k}</span><b>${esc(v)}</b></div>`;
  let html = `<h2>PCB</h2>` + row('基板サイズ', `${toMm(pcb.outline.w).toFixed(1)} × ${toMm(pcb.outline.h).toFixed(1)} mm`) +
    row('部品', pcb.footprints.length) + row('配線', pcb.tracks.length) + row('ビア', pcb.vias.length) + row('ベタ', pcb.zones.length) +
    row('未配線', conn.unrouted + (conn.fillStale ? '（ベタ塗り直し中）' : '')) + (conn.shorts.length ? `<p class="err">短絡の疑い: ${conn.shorts.map((s) => s.join('/')).map(esc).join('、')}</p>` : '');
  const nls = netlistStatus(state.project);
  const ds = drcStatus(state.project, pcb), dr = state.project.checks?.drc;
  html += `<p class="kv">DRC: ${{ none: '未実行', current: `最新（エラー${dr?.summary.errors ?? 0}・警告${dr?.summary.warnings ?? 0}）`, stale: '<span class="warn">変更後に未実行</span>' }[ds]}</p>`;
  if (pcb.footprints.length && (nls !== 'current' || pcb.netlistHash !== state.project.netlist?.sourceHash)) html += '<p class="warn">回路図が変わっています。ネットリストを再読込してください</p>';
  const sel = state.pcbEditor.selectionInfo();
  if (sel.length === 1 && sel[0].item) {
    const { key, item } = sel[0];
    if (key[0] === 'f') html += `<h2>選択中: ${esc(item.ref)}</h2>` + row('値', item.value) + row('フットプリント', item.fpDef.name) + row('位置', `${toMm(item.x).toFixed(2)}, ${toMm(item.y).toFixed(2)} mm`) + row('回転・面', `${item.rot}°・${item.side === 'bottom' ? '裏' : '表'}`);
    else if (key[0] === 't') html += `<h2>配線</h2>` + row('ネット', item.net || '—') + row('幅', `${toMm(item.width)} mm`) + row('層', item.layer);
    else if (key[0] === 'v') html += `<h2>ビア</h2>` + row('ネット', item.net || '—') + row('外径/穴', `${toMm(item.diameter)} / ${toMm(item.drill)} mm`);
    html += `<button class="btn small-btn" id="btn-side-pprops">属性を編集</button>`;
  } else if (sel.length) html += `<h2>${sel.length}個選択中</h2>`;
  el.innerHTML = html;
  $('#btn-side-pprops')?.addEventListener('click', () => state.pcbEditor.editProps());
}

async function showNetlist() {
  const nl = generateNetlist(state.project);
  mutateProject((p) => { p.netlist = nl; }, 'netlist');
  renderSidePanel();
  const errs = nl.problems.filter((x) => x.level === 'error');
  const warns = nl.problems.filter((x) => x.level === 'warning');
  const list = (arr, cls) => (arr.length ? `<ul class="${cls}">${arr.slice(0, 40).map((x) => `<li>${esc(x.message)}</li>`).join('')}${arr.length > 40 ? `<li>…ほか${arr.length - 40}件</li>` : ''}</ul>` : '');
  const nets = nl.nets.map((n) => `<li><b>${esc(n.name)}</b><br><small>${n.nodes.map((x) => `${esc(x.ref)}-${esc(x.pad)}`).join(', ')}</small></li>`).join('');
  const html = `<p>部品 <b>${nl.summary.components}</b>・ネット <b>${nl.summary.nets}</b>・エラー <b class="${errs.length ? 'err' : ''}">${errs.length}</b>・警告 ${warns.length}</p>` +
    (errs.length ? '<p class="err">エラーを直すまで、PCB には正しく読み込めません。</p>' : '<p class="ok">✓ エラーなし（ノードは「部品番号-パッド番号」）</p>') +
    list(errs, 'errs') + list(warns, 'warns') + `<h4>ネット</h4><ul class="netlist">${nets || '<li>ネットはありません</li>'}</ul>`;
  const r = await ask('ネットリスト', html, [{ label: '閉じる', value: '' }, { label: 'テキスト書出', value: 'txt' }, { label: 'JSON書出', value: 'json', cls: 'primary' }]);
  const base = safeFileName(state.project.name);
  if (r === 'json') download(`${base}.netlist.json`, JSON.stringify(nl, null, 2), 'application/json');
  if (r === 'txt') download(`${base}.netlist.txt`, formatNetlistText(nl));
}

function renderOverlay() {
  const canvas = !!activeEditor();
  $('#ctxbar').hidden = !canvas;
  $('#toolbar').hidden = !canvas;
  $('#btn-zoom-fit').hidden = !canvas;
  $('#app').classList.toggle('no-tools', !canvas);
  $('#content').style.display = state.workspace === 'schematic' ? '' : 'none';
  $('#pcb-content').style.display = state.workspace === 'pcb' ? '' : 'none';
  for (const [id, view] of [['parts', state.partsView], ['check', state.checkView], ['output', state.outputView], ['sim', state.simView]]) {
    $(`#${id}-view`).hidden = state.workspace !== id;
    if (state.workspace === id) view.render();
  }
}

function renderSidePanel() {
  const el = $('#sel-info');
  if (state.workspace === 'pcb' && state.pcbEditor && state.project) { renderPcbSidePanel(el); return; }
  if (!state.editor || state.workspace !== 'schematic') { el.innerHTML = ''; return; }
  const d = state.editor.selectionSummary();
  const sh = curSheet();
  const conn = state.editor.connectivity();
  let html = `<h2>回路図</h2><p class="kv">部品 ${sh.components.filter((c) => c.kind !== 'power' && c.kind !== 'gnd').length}・配線 ${sh.wires.length}・ネット ${conn.nets.filter((n) => n.pins.length >= 2 || n.named).length}・未接続ピン ${conn.unconnectedPins.length}</p>`;
  const nls = netlistStatus(state.project);
  html += `<p class="kv">ネットリスト: ${{ none: '未生成', current: `最新（エラー${state.project.netlist?.summary.errors ?? 0}）`, stale: '<span class="warn">回路図が変更されています。再生成してください</span>' }[nls]}</p>`;
  const es = ercStatus(state.project), er = state.project.checks?.erc;
  html += `<p class="kv">ERC: ${{ none: '未実行', current: `最新（エラー${er?.summary.errors ?? 0}・警告${er?.summary.warnings ?? 0}）`, stale: '<span class="warn">変更後に未実行</span>' }[es]}</p>`;
  if (d.comps.length === 1 && state.editor.state.sel.size === 1) {
    const c = d.comps[0];
    const row = (k, v) => `<div class="kv"><span>${k}</span><b>${esc(v || '—')}</b></div>`;
    html += `<h2>選択中: ${esc(c.ref)}</h2>` + row('値', c.props.value ?? c.props.net) + row('フットプリント', c.props.footprint) +
      row('LCSC', c.props.lcsc) + row('部品データ', c.props.partId ? (state.project.library.parts.find((p) => p.id === c.props.partId)?.name || '（見つかりません）') : '未割り当て') + row('向き', `${c.rot}°${c.mirror ? '・反転' : ''}`) +
      `<button class="btn small-btn" id="btn-side-props">属性を編集</button>`;
  } else if (state.editor.state.sel.size) {
    html += `<h2>${state.editor.state.sel.size}個選択中</h2>`;
  }
  el.innerHTML = html;
  $('#btn-side-props')?.addEventListener('click', () => state.editor.editProps());
}

function renderCanvas() {
  const svg = $('#canvas');
  const { width, height } = svg.getBoundingClientRect();
  const vp = activeVp();
  $('#world').setAttribute('transform', `scale(${vp.scale}) translate(${-vp.x} ${-vp.y})`);
  // 見えている範囲だけグリッドを敷く
  const x0 = Math.floor(vp.x / 10) * 10, y0 = Math.floor(vp.y / 10) * 10;
  const w = Math.ceil(width / vp.scale / 10 + 2) * 10, h = Math.ceil(height / vp.scale / 10 + 2) * 10;
  for (const id of ['#grid-minor-rect', '#grid-major-rect']) {
    const r = $(id);
    r.setAttribute('x', x0); r.setAttribute('y', y0); r.setAttribute('width', w); r.setAttribute('height', h);
  }
  // 拡大率が低いと点グリッドが密になりすぎるので隠す
  $('#grid-minor-rect').style.display = vp.scale < 4 ? 'none' : '';
  activeEditor()?.render();
  renderMarker();
}

/** Claude で回路を作る */
async function openAi() {
  alog('app', '画面: Claude で回路を作る');
  $('#ai-view').hidden = false;
  await state.aiView.open();
}
/** 回路図から作ったネットリスト（古ければ作り直す。保存はしない） */
const simNetlist = () => (netlistStatus(state.project) === 'current' && state.project.netlist ? state.project.netlist : generateNetlist(state.project));
/** シミュで決めた値を回路図の部品に書く */
const applySimValue = (ref, value) => editSchematic(() => {
      for (const sh of state.project.schematic.sheets) for (const c of sh.components) if (c.ref === ref) c.props = { ...c.props, value };
    }, `値 ${ref}`);
/** 波形で設計（はじめての人向けのシミュレータ） */
async function openLab(id) {
  alog('app', '画面: 波形で設計');
  $('#lab-view').hidden = false;
  await state.labView.open(typeof id === 'string' ? id : undefined);
}
/** 動かして試す（回路が動き続ける画面） */
async function openBench(mode) {
  alog('app', '画面: 動かして試す');
  $('#bench-view').hidden = false;
  await state.benchView.open(typeof mode === 'string' ? mode : undefined);
}
function closeOverlay(id) { $(id).hidden = true; $(id).innerHTML = ''; }

/** 回路図の部品が全部入るように表示を合わせる */
function fitSchematic() {
  const sh = curSheet();
  const svg = $('#canvas');
  const { width, height } = svg.getBoundingClientRect();
  if (!sh.components.length || !width) { centerOrigin(); return; }
  const xs = sh.components.map((c) => c.x), ys = sh.components.map((c) => c.y);
  const x0 = Math.min(...xs) - 15, y0 = Math.min(...ys) - 15, x1 = Math.max(...xs) + 15, y1 = Math.max(...ys) + 15;
  state.vp.fit({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, width, Math.max(100, height - 80), 16);
  state.vp.y -= 60 / state.vp.scale;
}

/** AI の回路仕様を作図する（replace: 今のプロジェクト、new: 新しいプロジェクト） */
async function applyAiSpec(c, mode) {
  try {
    let report;
    if (mode === 'new') {
      const r = projectFromSpec(c, { library: state.lib.all() });
      r.project.ai = { ...(r.project.ai || {}), history: structuredClone(state.project.ai?.history || []) };
      await store.saveProject(r.project);
      await openProject(r.project);
      report = r.report;
    } else {
      editSchematic(() => { report = applySpec(state.project, c, { library: state.lib.all() }); }, 'Claude の回路を作図');
      mutateProject(() => {}, 'ai');
    }
    closeOverlay('#ai-view');
    switchWorkspace('schematic');
    fitSchematic();
    renderCanvas();
    const erc = state.checkView.run('erc', { quiet: true });
    toast(`${report.placed} 個の部品を作図しました（新しい部品データ ${report.newParts.length}）。ERC: エラー ${erc.summary.errors}・警告 ${erc.summary.warnings}`);
  } catch (e) {
    toast('作図できません: ' + (e.message || e), true);
  }
}

/** 3D 表示（three.js は重いので開くときに読み込む） */
async function open3d() {
  try {
    const { openViewer3d } = await import('./view3d/viewer.js');
    alog('app', '画面: 3D');
    $('#viewer3d').hidden = false;
    await openViewer3d({ root: $('#viewer3d'), project: state.project, pcb: ensurePcb(state.project), onClose: () => closeOverlay('#viewer3d') });
  } catch (e) {
    console.error(e);
    toast('3D 表示を開けませんでした: ' + (e?.message || e), true);
  }
}

/** 検査結果の位置の印（画面上で一定の大きさ） */
function renderMarker() {
  const g = $('#check-marker');
  const m = state.marker;
  if (!m || m.ws !== state.workspace) { g.innerHTML = ''; return; }
  const k = 1 / activeVp().scale;
  const r = 16 * k, t = 26 * k;
  g.innerHTML = `<circle cx="${m.x}" cy="${m.y}" r="${r}" stroke-width="${3 * k}"/><path d="M${m.x - t} ${m.y}h${t - r}M${m.x + r} ${m.y}h${t - r}M${m.x} ${m.y - t}v${t - r}M${m.x} ${m.y + r}v${t - r}" stroke-width="${3 * k}"/>`;
}

// ---------------- ネットの強調・探す ----------------
function setHl(net) {
  state.hl.net = net;
  renderCanvas();
  if (net) toast(`${net} を強調しています（回路図と PCB の両方）`);
}
/** ネットが 1 つならそれ、いくつもあれば選んでもらう（やめたら空） */
async function pickNet(nets) {
  if (!nets.length) { toast('ネットにつながっていません'); return ''; }
  if (nets.length === 1) return nets[0];
  return ask('強調するネット', nets.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((n) => `<button type="button" class="btn list-btn" data-key="${esc(n)}">${esc(n)}</button>`).join(''), [{ label: '閉じる', value: '' }], true);
}
/** 画面の中央（作業中の画面の座標） */
function viewCenter() {
  const { width, height } = $('#canvas').getBoundingClientRect();
  return activeVp().screenToWorld(width / 2, height / 2);
}
/** 部品番号・値・ネット名で探す。部品は選んで中央へ、ネットは強調する */
async function openFind() {
  const pcb = state.workspace === 'pcb', norm = (s) => String(s).normalize('NFKC').toLowerCase();
  const items = pcb ? state.project.pcb.footprints.map((f) => ({ k: `f:${f.id}`, name: f.ref, sub: f.value, at: { x: toMm(f.x), y: toMm(f.y) } }))
    : state.project.schematic.sheets.flatMap((s, i, all) => s.components.filter((c) => !['power', 'gnd'].includes(c.kind)).map((c) => ({ k: `c:${c.id}`, name: c.ref, sub: `${c.props?.value ?? ''}${all.length > 1 ? `・${s.name}` : ''}`, at: { x: c.x, y: c.y }, sheet: i })));
  const nets = pcb ? [...new Set(state.project.pcb.footprints.flatMap((f) => Object.values(f.padNets || {})).filter(Boolean))] : simNetlist().nets.map((n) => n.name);
  items.push(...nets.map((n) => ({ k: `n:${n}`, name: n, sub: 'ネット' })));
  items.sort((a, b) => (a.k[0] === 'n') - (b.k[0] === 'n') || a.name.localeCompare(b.name, 'en', { numeric: true }));
  const p = ask('探す', `<input type="search" id="find-q" placeholder="部品番号・値・ネット名" aria-label="部品番号・値・ネット名で探す" autocomplete="off">
    <div id="find-list">${items.map((x) => `<button type="button" class="btn list-btn" data-key="${esc(x.k)}" data-words="${esc(norm(`${x.name} ${x.sub}`))}"><b>${esc(x.name)}</b> <small>${esc(x.sub)}</small></button>`).join('')}</div>`, [{ label: '閉じる', value: '' }], true);
  const q = $('#find-q'), btns = [...$('#find-list').children];
  q.oninput = () => { const w = norm(q.value.trim()); btns.forEach((b) => { b.hidden = !b.dataset.words.includes(w); }); };
  q.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); btns.find((b) => !b.hidden)?.click(); } };
  q.focus();
  const key = await p, x = items.find((i) => i.k === key);
  if (!x) return;
  if (key[0] === 'n') { setHl(x.name); return; }
  jumpTo(state.workspace, x.at, '', x.sheet ?? null);
  activeEditor().state.sel = new Set([key]);
  renderCanvas(); renderSidePanel();
}

/** 図面（回路図・基板）を PDF・PNG で書き出す */
async function printDialog() {
  const r = await ask('図面を書き出す', `<div class="form">
      <label class="field check"><input type="checkbox" name="sch" checked> 回路図（シートごとに 1 ページ）</label>
      <label class="field check"><input type="checkbox" name="pcb" checked> 基板（組立図と、銅の層ごと）</label>
      <label class="field check"><input type="checkbox" name="actual"> 基板を原寸（1:1）にする</label></div>
      <p class="note">PDF は拡大しても粗くならない線で書きます。製造には Gerber（出力タブ）を使ってください。</p>`,
    [{ label: 'キャンセル', value: '' }, { label: 'PNG', value: 'png' }, { label: 'PDF', value: 'pdf', cls: 'primary' }]);
  if (!r) return;
  const v = (n) => $(`#dialog-body [name="${n}"]`).checked, opt = { sch: v('sch'), pcb: v('pcb'), actual: v('actual') };
  try {
    const { printFiles } = await import('./output/print.js');
    const files = await printFiles(state.project, { ...opt, format: r, conn: opt.pcb ? state.pcbEditor.connectivity() : null, base: `${safeFileName(state.project.name)}-drawing`, date: fmtTime(Date.now()) });
    if (!files.length) { toast('書き出す図がありません', true); return; }
    await save(files);
  } catch (e) { logError(e, '図面の書き出し'); toast('図面を書き出せませんでした: ' + (e?.message || e), true); }
}

/** 検査結果などの位置へ移動して印を出す。sheet = シートの番号（省くと、at は全部のシートを並べた位置とみなす） */
function jumpTo(ws, at, message, sheet = null) {
  if (ws === 'schematic') { if (sheet === null) { const l = locate(state.project, at); sheet = l.index; at = l; } state.sheet = sheet; }
  state.marker = { ws, x: at.x, y: at.y };
  state.workspace = ws;
  renderAll();
  const { width, height } = $('#canvas').getBoundingClientRect();
  const vp = ws === 'pcb' ? state.pcbVp : state.vp;
  vp.scale = Math.max(vp.scale, ws === 'pcb' ? 24 : 12);
  vp.x = at.x - width / 2 / vp.scale;
  vp.y = at.y - (height / 2 - 30) / vp.scale;
  renderCanvas();
  if (message) toast(message);
}

let rafPending = false;
function scheduleCanvas() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; renderCanvas(); });
}

function centerOrigin() {
  const { width, height } = $('#canvas').getBoundingClientRect();
  state.vp.scale = 8;
  state.vp.x = -width / 2 / 8;
  state.vp.y = -height / 2 / 8;
}

// ---------------- プロジェクト一覧 ----------------
async function openDrawer() {
  $('#drawer').hidden = false;
  $('#drawer-backdrop').hidden = false;
  state.pickProjects = null;
  $('#project-q').value = '';
  await renderProjectList();
}
function closeDrawer() { $('#drawer').hidden = true; $('#drawer-backdrop').hidden = true; }

async function renderProjectList() {
  const list = await store.listProjects();
  const ul = $('#project-list'), q = $('#project-q'), pick = state.pickProjects; // pick: 選んでいる ID の集合（選ぶモードのとき）
  $('#project-tools').hidden = list.length < 2;
  if (!list.length) { ul.innerHTML = '<li class="empty">プロジェクトはありません</li>'; return; }
  const tools = () => { $('#btn-pick').textContent = pick ? 'やめる' : '選ぶ'; $('#btn-pick-del').hidden = !pick; $('#btn-pick-del').disabled = !pick?.size; $('#btn-pick-del').textContent = `削除（${pick?.size || 0}）`; };
  tools();
  const words = q.value.normalize('NFKC').toLowerCase().trim();
  const shown = list.filter((s) => s.name.normalize('NFKC').toLowerCase().includes(words));
  if (!shown.length) { ul.innerHTML = '<li class="empty">見つかりません</li>'; return; }
  ul.replaceChildren(...shown.map((s) => {
    const li = document.createElement('li');
    if (s.id === state.project?.id) li.className = 'current';
    const open = document.createElement('button');
    open.className = 'open';
    const b = s.board;
    open.innerHTML = `<b></b><small>${fmtTime(s.updatedAt)}・部品${b ? b.parts : s.componentCount}${b ? `・${b.w.toFixed(1)}×${b.h.toFixed(1)}mm ${b.layers}層・配線${b.tracks}` : '・基板なし'}</small>`;
    open.querySelector('b').textContent = s.name;
    if (pick) {
      const mark = () => { li.classList.toggle('picked', pick.has(s.id)); open.setAttribute('aria-pressed', pick.has(s.id)); };
      open.onclick = () => { pick.has(s.id) ? pick.delete(s.id) : pick.add(s.id); mark(); tools(); };
      mark(); li.append(open);
      return li;
    }
    open.onclick = async () => {
      const p = await store.loadProject(s.id);
      if (p) { await openProject(p); closeDrawer(); }
    };
    const del = document.createElement('button');
    del.className = 'icon-btn';
    del.setAttribute('aria-label', `${s.name}を削除`);
    del.textContent = '🗑';
    del.onclick = () => confirmDelete([s]);
    li.append(open, del);
    return li;
  }));
}

async function confirmDelete(list) {
  const ok = await ask(list.length > 1 ? `${list.length} 件のプロジェクトを削除` : `「${list[0].name}」を削除`,
    `${list.length > 1 ? `<ul class="plain">${list.map((s) => `<li>${esc(s.name)}<br><small class="note">${fmtTime(s.updatedAt)}</small></li>`).join('')}</ul>` : ''}<p>保存履歴も含めて端末から削除します。元に戻せません。</p>`,
    [{ label: 'キャンセル', value: '' }, { label: '削除', value: 'del', cls: 'danger' }]);
  if (ok !== 'del') return;
  // 開いているものを消すときは、残りの保存が消した後に走って生き返らないように、先に済ませる
  if (list.some((s) => s.id === state.project?.id)) await state.saver.flush();
  for (const s of list) await store.deleteProject(s.id);
  alog('io', `プロジェクトを削除: ${list.map((s) => s.name).join('・')}`);
  state.pickProjects = null;
  if (list.some((s) => s.id === state.project?.id)) {
    const rest = await store.listProjects();
    if (rest.length) await openProject(await store.loadProject(rest[0].id));
    else await newProject('新規プロジェクト');
  }
  await renderProjectList();
  toast('削除しました');
}

// ---------------- 入出力 ----------------
function exportProject() {
  download(`${safeFileName(state.project.name)}.pocketeda.json`, serializeProject(state.project), 'application/json');
  toast('JSONを書き出しました');
}

/** 全プロジェクトと自分の部品を 1 つの ZIP に */
async function backupAll() {
  await state.saver.flush();
  toast('保存用のファイルを作っています…');
  try {
    const { makeBackup } = await import('./core/backup.js');
    const all = [];
    for (const s of await store.listProjects()) all.push(await store.loadProject(s.id));
    await save([{ name: `pocketeda-backup-${fileStamp()}.zip`, data: await makeBackup(all, await store.listUserParts(), { app: APP_VERSION }), type: 'application/zip' }], { quiet: true })
      .then((r) => { if (r.saved) toast(`${all.length} 件を ${r.names[0]} に保存しました（${r.where}）。戻すときは「読込」で選びます`); });
  } catch (e) { logError(e, '全体の保存'); toast('保存できませんでした: ' + (e?.message || e), true); }
}

/** 全体のバックアップなら戻す。違う ZIP なら false */
async function restoreAll(file) {
  let b;
  try {
    const [{ readBackup }, { unzip }] = await Promise.all([import('./core/backup.js'), import('./io/unzip.js')]);
    b = readBackup(await unzip(await file.arrayBuffer()));
  } catch { return false; } // 読めない ZIP は、KiCad の読み込みが理由を出す
  if (!b) return false;
  await state.saver.flush(); // 開いているものの最新と比べる
  const cur = new Map((await store.listProjects()).map((s) => [s.id, s]));
  const fresh = b.projects.filter((p) => !cur.has(p.id)), same = b.projects.filter((p) => { const c = cur.get(p.id); return c && c.revision === p.revision && c.updatedAt === p.updatedAt; });
  const differ = b.projects.filter((p) => !fresh.includes(p) && !same.includes(p));
  const r = await ask('バックアップから戻す', `<p>${b.createdAt ? `${fmtTime(b.createdAt)} の保存。` : ''}プロジェクト ${b.projects.length} 件・自分の部品 ${b.parts.length} 件</p>
    <ul class="plain"><li>この端末に無いもの: ${fresh.length} 件（追加）</li><li>同じもの: ${same.length} 件（何もしない）</li><li>中身が違うもの: ${differ.length} 件${differ.length ? `<br><small class="note">${differ.map((p) => esc(p.name)).join('・')}</small>` : ''}</li></ul>
    ${b.errors.length ? `<p class="err">読めなかったもの: ${b.errors.map(esc).join('、')}</p>` : ''}`,
    [{ label: 'キャンセル', value: '' }, ...(differ.length ? [{ label: '違うものは上書き', value: 'over', cls: 'danger' }, { label: '違うものはコピーで追加', value: 'copy', cls: 'primary' }] : [{ label: '戻す', value: 'copy', cls: 'primary' }])]);
  if (!r) return true;
  for (const p of fresh) await store.saveProject(p);
  for (const p of differ) {
    // 上書きしても前の内容は保存履歴に残る（履歴は番号順なので、番号を進めておく）
    if (r === 'over') { p.revision = Math.max(p.revision, cur.get(p.id).revision) + 1; await store.saveProject(p); } else { const c = asCopy(p); c.name = await freeName(`${p.name}（バックアップ）`); await store.saveProject(c); }
  }
  if (b.parts.length) { const have = new Set((await store.listUserParts()).map((p) => p.id)); await store.putParts(b.parts.filter((p) => r === 'over' || !have.has(p.id))); await state.lib.load(); }
  alog('io', `バックアップから戻す: 追加 ${fresh.length}・同じ ${same.length}・違う ${differ.length}（${r}）`);
  if (r === 'over' && differ.some((p) => p.id === state.project.id)) await openProject(await store.loadProject(state.project.id));
  await renderProjectList();
  toast(`戻しました（追加 ${fresh.length + (r === 'copy' ? differ.length : 0)} 件${r === 'over' ? `・上書き ${differ.length} 件` : ''}）`);
  return true;
}

async function importFile(file) {
  let p;
  try {
    let text = await file.text();
    // 不具合の報告ファイル（ログ＋プロジェクト）も読める
    try { const j = JSON.parse(text); if (j?.format === 'pocketeda-report' && j.project) text = JSON.stringify(j.project); } catch { /* ふつうの JSON として読む */ }
    p = parseProject(text);
  } catch (e) {
    toast(e instanceof ProjectFormatError ? e.message : '読み込めませんでした: ' + e.message, true);
    return;
  }
  const existing = await store.loadProject(p.id);
  if (existing) {
    const r = await ask('同じプロジェクトが端末にあります',
      `<p>端末内:「${esc(existing.name)}」(${fmtTime(existing.updatedAt)})<br>読込:「${esc(p.name)}」(${fmtTime(p.updatedAt)})</p>`,
      [{ label: 'キャンセル', value: '' }, { label: 'コピーとして追加', value: 'copy' }, { label: '上書き', value: 'over', cls: 'danger' }]);
    if (!r) return;
    if (r === 'copy') { p = asCopy(p); p.name = await freeName(p.name); }
  }
  await store.saveProject(p);
  await openProject(p);
  closeDrawer();
  toast(`「${p.name}」を読み込みました`);
}

async function readKicad(list) {
  const [{ importKicadProject, collectKicadFiles }, { unzip }] = await Promise.all([import('./io/kicad-import.js'), import('./io/unzip.js')]);
  return importKicadProject(await collectKicadFiles(list, unzip));
}
/** 端末のファイルを選ぶ。やめたら []（独自の拡張子は Android で選べなくなるので、種類は絞らない） */
const pickFiles = () => new Promise((resolve) => {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.multiple = true; inp.hidden = true;
  inp.onchange = () => { resolve([...inp.files]); inp.remove(); };
  inp.addEventListener('cancel', () => { resolve([]); inp.remove(); });
  document.body.append(inp);
  inp.click();
});

/** KiCad のプロジェクトを読み込む（中身を見せてから追加する） */
async function importKicad(list) {
  let res;
  try {
    res = await readKicad(list);
  } catch (e) {
    alog('io', 'KiCad の読み込みに失敗', { error: e.message, files: list.map((f) => f.name) });
    toast('KiCad のファイルを読み込めませんでした: ' + e.message, true);
    return;
  }
  const { project, report } = res;
  const li = (a) => a.map((x) => `<li>${esc(x)}</li>`).join('');
  const html = `<p><b>${esc(project.name)}</b></p><ul class="plain">${li(report.lines)}</ul>`
    + (report.warnings.length ? `<p class="warn">確かめてほしいこと</p><ul class="plain note">${li(report.warnings.slice(0, 30))}${report.warnings.length > 30 ? `<li>ほか ${report.warnings.length - 30} 件</li>` : ''}</ul>` : '')
    + (report.approx.length ? `<p class="warn">形を近い形に置き換えたもの</p><ul class="plain note">${li(report.approx)}</ul>` : '')
    + '<p class="note">回路図は部品を並べ直し、ピンにネットラベルを付けた形になります（接続は KiCad と同じ）。基板は部品の位置・配線・ベタをそのまま読みます。ベタの塗りは読み込み後に塗り直してください。</p>';
  alog('io', 'KiCad の読み込み', { name: project.name, lines: report.lines, warnings: report.warnings.length, approx: report.approx });
  const ok = await ask('KiCad のプロジェクトを読み込む', html, [{ label: 'キャンセル', value: '' }, { label: '新しいプロジェクトとして追加', value: 'ok', cls: 'primary' }]);
  if (!ok) return;
  project.name = await freeName(project.name);
  await store.saveProject(project);
  await openProject(project);
  closeDrawer();
  toast(`「${project.name}」を KiCad から読み込みました`);
}

// ---------------- サンプル ----------------
// アプリに同梱した設計例。開くたびに新しいプロジェクトとして追加する（元のサンプルは変わらない）
export const SAMPLES = [
  { id: 'mini-usb-dac', file: './samples/mini-usb-dac.json', name: 'mini USB DAC',
    desc: 'USB-C（ESP32-S3 SuperMini）→ PCM5100A → 3.5mm ヘッドホン。Si4732 のラジオ・JJY・microSD スロット付き（SD とラジオは同時に使えない。SD のファームは未実装）。56.3×18mm・4層・配線済み。シミュ →「動かして試す」→「審査」で、スマホの USB 電源の電圧ロスとノイズまで調べられる' },
  { id: 'usb-dac-amp', file: './samples/usb-dac-amp.json', name: 'USB DAC アンプ',
    desc: 'USB-C（バスパワー）→ ESP32-S3（USB オーディオ）→ 32bit DAC。3.5mm ヘッドホンと 8Ω スピーカー 2ch。60×34mm・4層・配線済み' },
];

async function sampleText(s) {
  const res = await fetch(s.file);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
/** 開いているのが前の版のサンプルの写しか（古い設計のまま発注しないように、製造データを書き出す前に確かめる）。0.31 までの写しには印が無いので、名前と部品の構成で見る */
async function sampleIsOld(p) {
  const s = SAMPLES.find((x) => (p.sample ? x.id === p.sample.id : p.name.startsWith(`${x.name}（サンプル）`)));
  if (!s) return false;
  try {
    const text = await sampleText(s);
    if (p.sample) return p.sample.hash !== hash(text);
    const parts = (q) => q.schematic.sheets.flatMap((sh) => sh.components.map((c) => `${c.ref}|${c.props?.lcsc || ''}`)).sort().join();
    return parts(p) !== parts(parseProject(text));
  } catch { return false; } // 確かめられないときは書き出しを止めない
}

async function openSample(id = null) {
  let s = SAMPLES.find((x) => x.id === id);
  if (!s) {
    const r = await ask('サンプルを開く', `<ul class="plain">${SAMPLES.map((x) => `<li><b>${esc(x.name)}</b><br><span class="note">${esc(x.desc)}</span></li>`).join('')}</ul><p class="note">新しいプロジェクトとして追加します。部品の値・品番は設計例です。発注前に必ずデータシートで確かめてください。</p>`,
      [{ label: 'キャンセル', value: '' }, ...SAMPLES.map((x) => ({ label: `「${x.name}」を開く`, value: x.id, cls: 'primary' }))]);
    s = SAMPLES.find((x) => x.id === r);
    if (!s) return null;
  }
  let p;
  try {
    const text = await sampleText(s), h = hash(text);
    // 画面から選んだとき、同じ版をもう開いていれば、増やさずにそれを開ける
    const had = !id && (await store.listProjects()).find((x) => x.sample?.id === s.id && x.sample.hash === h);
    if (had) {
      const r = await ask(`「${s.name}」はもう開いたことがあります`, `<p>「${esc(had.name)}」（${fmtTime(had.updatedAt)}）が端末にあります。</p>`,
        [{ label: 'キャンセル', value: '' }, { label: '新しく追加', value: 'new' }, { label: '続きを開く', value: 'had', cls: 'primary' }]);
      if (!r) return null;
      if (r === 'had') { p = await store.loadProject(had.id); await openProject(p); fitSchematic(); renderCanvas(); closeDrawer(); return p; }
    }
    p = asCopy(parseProject(text));
    p.name = await freeName(`${s.name}（サンプル）`);
    p.sample = { id: s.id, hash: h };
  } catch (e) {
    toast('サンプルを読み込めませんでした: ' + e.message, true);
    return null;
  }
  await store.saveProject(p);
  await openProject(p);
  fitSchematic();
  renderCanvas();
  closeDrawer();
  toast(`サンプル「${s.name}」を開きました`);
  return p;
}

async function showBackups() {
  const rows = await store.listBackups(state.project.id);
  if (!rows.length) { toast('保存履歴はありません'); return; }
  const body = rows.map((r) => `<button type="button" class="btn list-btn" data-key="${r.key}">${fmtTime(r.savedAt)}（rev ${r.revision}）</button>`).join('');
  const key = await ask('保存履歴から復元', `<p>直近${store.MAX_BACKUPS}回分の保存を保持しています。</p>${body}`, [{ label: '閉じる', value: '' }], true);
  if (!key) return;
  const b = await store.loadBackup(Number(key));
  if (!b) return;
  // 今の状態を先に保存（履歴に残る）。開き直すので、元に戻すの履歴と選択は空になる（別の版どうしが混ざらないように）
  await state.saver.flush();
  b.revision = Math.max(b.revision, state.project.revision) + 1;
  b.updatedAt = Date.now();
  await store.saveProject(b);
  await openProject(b);
  toast('復元しました');
}

// ---------------- 汎用UI ----------------
/** ログを見る・書き出す（不具合の報告用。送信はしない） */
async function showLog() {
  const header = () => ({
    'Pocket EDA': `${APP_VERSION}（${NATIVE ? 'Android アプリ' : 'ブラウザ'}）`,
    '端末': navigator.userAgent,
    '書き出した日時': new Date().toLocaleString('ja-JP'),
    'プロジェクト': state.project ? `${state.project.name}（${JSON.stringify(projectSummary(state.project))}）` : '-',
  });
  for (;;) {
    const entries = getLog();
    const errors = entries.filter((e) => e.k === 'error').length;
    const shown = entries.slice(-200);
    setTimeout(() => { const v = document.getElementById('log-view'); if (v) v.scrollTop = v.scrollHeight; }, 0);
    const r = await ask(`ログ（${entries.length} 件・エラー ${errors} 件）`,
      `<p class="note">操作・検査の結果・エラーをこの端末にだけ記録しています（新しいものが下、最大 600 件）。不具合を報告するときは「プロジェクトと一緒に書き出す」で、操作の記録と今の設計を 1 つのファイルにできます。</p>
       <pre class="log-view" id="log-view">${esc(formatLog(shown))}</pre>`,
      [{ label: '閉じる', value: '' }, { label: '消去', value: 'clear', cls: 'danger' }, { label: 'ログを書き出す', value: 'txt' }, { label: 'プロジェクトと一緒に書き出す', value: 'report', cls: 'primary' }]);
    const stamp = fileStamp();
    if (r === 'clear') { clearLog(); alog('app', 'ログを消去'); continue; }
    if (r === 'txt') { flushLog(); await download(`pocketeda-log-${stamp}.txt`, formatLog(getLog(), header())); }
    if (r === 'report') {
      flushLog();
      const rep = { format: 'pocketeda-report', version: 1, app: APP_VERSION, native: NATIVE, ua: navigator.userAgent, createdAt: new Date().toISOString(), logText: formatLog(getLog(), header()), project: JSON.parse(serializeProject(state.project)) };
      await download(`${safeFileName(state.project.name)}-report-${stamp}.json`, JSON.stringify(rep), 'application/json');
    }
    return;
  }
}

function ask(title, html, buttons, listMode = false) {
  const dlg = $('#dialog');
  $('#dialog-title').textContent = title;
  $('#dialog-body').innerHTML = html;
  $('#dialog-actions').replaceChildren(...buttons.map((b) => {
    const el = document.createElement('button');
    el.className = 'btn ' + (b.cls || '');
    el.value = b.value;
    el.textContent = b.label;
    return el;
  }));
  return new Promise((resolve) => {
    if (listMode) {
      $('#dialog-body').querySelectorAll('[data-key]').forEach((el) => {
        el.onclick = () => { dlg.close(el.dataset.key); };
      });
    }
    dlg.onclose = () => resolve(dlg.returnValue);
    dlg.returnValue = '';
    dlg.showModal();
  });
}

/** LCSC 品番の近道に渡すもの */
function quickCtx() {
  return {
    lib: state.lib, online: state.online, ui: { ask, toast },
    sheet: () => flatSheet(state.project),
    assign: (keys, part) => state.editor.assignParts(keys, part),
  };
}

/** 1行入力。Enterキーでも確定できる。キャンセル時は null */
async function promptTextWithValue(title, value) {
  const p = ask(title, `<input type="text" id="dlg-input" maxlength="80" enterkeyhint="done">`,
    [{ label: 'キャンセル', value: '' }, { label: 'OK', value: 'ok', cls: 'primary' }]);
  const inp = $('#dlg-input');
  inp.value = value;
  inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#dialog').close('ok'); } };
  inp.select();
  const r = await p;
  return r === 'ok' ? inp.value : null;
}

let toastTimer;
function toast(msg, isError = false) {
  if (isError) alog('error', `表示したエラー: ${msg}`);
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 5000 : 2200);
}

function fmtTime(t) {
  const d = new Date(t);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${z(d.getMonth() + 1)}/${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
}

// ---------------- イベント配線 ----------------
function bindUI() {
  $('#btn-projects').onclick = openDrawer;
  $('#btn-drawer-close').onclick = closeDrawer;
  $('#drawer-backdrop').onclick = closeDrawer;
  $('#btn-new').onclick = async () => {
    const name = await promptTextWithValue('新規プロジェクト', '新規プロジェクト');
    if (name === null) return;
    await newProject(name);
    closeDrawer();
  };
  $('#project-q').oninput = renderProjectList;
  $('#btn-pick').onclick = () => { state.pickProjects = state.pickProjects ? null : new Set(); renderProjectList(); };
  $('#btn-pick-del').onclick = async () => { const l = (await store.listProjects()).filter((s) => state.pickProjects?.has(s.id)); if (l.length) confirmDelete(l); };
  $('#btn-import').onclick = () => $('#file-import').click();
  $('#btn-sample').onclick = () => openSample();
  $('#btn-backup-all').onclick = backupAll;
  $('#file-import').onchange = async (e) => {
    const list = [...e.target.files];
    e.target.value = '';
    if (!list.length) return;
    if (list.length === 1 && /\.zip$/i.test(list[0].name) && await restoreAll(list[0])) return;
    // KiCad（.kicad_pro・.kicad_sch・.kicad_pcb、またはそれを入れた .zip）
    if (list.some((f) => /\.(zip|kicad_pro|kicad_sch|kicad_pcb|sch)$/i.test(f.name))) importKicad(list);
    else importFile(list[0]);
  };
  $('#project-name').onclick = async () => {
    const name = await promptTextWithValue('プロジェクト名', state.project.name);
    if (name === null || !name.trim() || name.trim() === state.project.name) return;
    mutateProject((p) => { p.name = name.trim(); }, 'rename');
  };
  const manualSave = async () => {
    state.saver.dirty = true;
    try { await state.saver.flush(); toast('保存しました'); } catch { /* setSaveStateで表示済み */ }
  };
  $('#save-state').onclick = manualSave;

  const menu = $('#menu');
  menu.innerHTML = [['netlist', 'list', 'ネットリスト'], ['annotate', 'number', '番号の振り直し'], ['print', 'print', '図面（PDF・PNG）'], ['export', 'up', 'JSON 書き出し'], ['duplicate', 'copy', '複製'],
    ['backups', 'history', '保存履歴'], ['log', 'log', 'ログ'], ['about', 'info', 'アプリについて']]
    .map(([act, ic, label]) => `<button type="button" role="menuitem" data-act="${act}">${face(ic, label)}</button>`).join('');
  $('#btn-menu').onclick = (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; };
  document.addEventListener('click', (e) => { if (!menu.contains(e.target)) menu.hidden = true; });
  menu.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    menu.hidden = true;
    if (act === 'export') exportProject();
    if (act === 'duplicate') {
      const c = asCopy(state.project);
      c.name = await freeName(c.name);
      await store.saveProject(c);
      await openProject(c);
      toast('複製しました');
    }
    if (act === 'print') printDialog();
    if (act === 'backups') showBackups();
    if (act === 'annotate') { state.editor.reannotate(); toast('部品番号を位置順に振り直しました'); }
    if (act === 'netlist') showNetlist();
    if (act === 'log') showLog();
    if (act === 'about') {
      ask('Pocket EDA', `<p>${NATIVE ? 'Androidアプリ版 ' : ''}バージョン ${APP_VERSION}</p><p>データはこの端末のブラウザ内（IndexedDB）に保存されます。端末変更やブラウザのデータ削除に備えて、JSON書き出しでバックアップしてください。</p>
        <details><summary>機能ごとの対応状況とできないこと</summary><ul class="module-status">${MODULES.map((m) => `<li><span>${esc(m.name)}${m.note ? `<br><small class="note">${esc(m.note)}</small>` : ''}</span><span class="badge ${m.status}">${{ ready: '実装済み', partial: '一部', planned: '未実装' }[m.status]}</span></li>`).join('')}</ul></details>`,
        [{ label: '閉じる', value: '' }]);
    }
  });
  // 絵だけのボタンは、長押しで名前を出す（そのときは押したことにしない）
  let holdTimer, held = false;
  document.addEventListener('pointerdown', (e) => {
    clearTimeout(holdTimer); held = false;
    const b = e.target.closest?.('button[aria-label]');
    if (b) holdTimer = setTimeout(() => { held = true; toast(b.getAttribute('aria-label')); }, 500);
  }, true);
  for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, () => clearTimeout(holdTimer), true);
  document.addEventListener('click', (e) => { if (held) { held = false; e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  document.addEventListener('contextmenu', (e) => { if (e.target.closest?.('button')) e.preventDefault(); });

  // キャンバス（ジェスチャーは回路図エディタが登録する）
  const svg = $('#canvas');
  $('#btn-undo').onclick = undo;
  $('#btn-redo').onclick = redo;
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, dialog')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && activeEditor()) { e.preventDefault(); openFind(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  });
  $('#btn-zoom-fit').onclick = () => { if (state.workspace === 'pcb') fitPcb(); else fitSchematic(); renderCanvas(); };
  // ジェスチャーは1か所で登録し、作業中の画面のエディタへ振り分ける
  attachGestures(svg, () => activeVp(), new Proxy({}, {
    get: (_, name) => (name === 'onChange' ? scheduleCanvas : activeEditor()?.gestures?.[name]),
  }));
  new ResizeObserver(scheduleCanvas).observe(svg);

  // Android の戻るボタン: アプリ内で戻れるところまで戻り、それ以上は保存してアプリを背面へ
  const AppPlugin = globalThis.Capacitor?.Plugins?.App;
  if (NATIVE && AppPlugin) {
    AppPlugin.addListener('backButton', async () => {
      if (handleBack()) return;
      try { await state.saver.flush(); } catch { /* 保存失敗は表示済み */ }
      AppPlugin.minimizeApp();
    });
    // 背面に回るときに保存
    AppPlugin.addListener('pause', () => { writePending(); state.saver.flush().catch(() => {}); });
  }

  // オンライン状態
  window.addEventListener('offline', () => toast('オフラインです（設計作業は続けられます）'));
}

// ---------------- 起動 ----------------
async function boot() {
  installErrorHooks(window);
  alog('app', `起動 ${APP_VERSION}（${NATIVE ? 'Android アプリ' : 'ブラウザ'}）`, { webview: navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] || navigator.userAgent.slice(0, 160), screen: `${screen.width}x${screen.height}@${devicePixelRatio}` });
  state.saver = new AutoSaver(saveNow, { onState: setSaveState });
  // 退避は保存(flush)より先に同期で行う
  window.addEventListener('pagehide', writePending);
  window.addEventListener('beforeunload', writePending);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') writePending(); });
  state.saver.attachLifecycle(window);
  state.history = new History(
    () => state.project.schematic,
    (s) => { state.project.schematic = s; },
  );
  // 回路図と PCB のエディタで同じもの
  const shared = { hl: state.hl, setHl, pickNet, viewCenter, openFind };
  state.editor = createSchematicEditor({
    svg: $('#canvas'),
    content: $('#content'),
    vp: state.vp,
    getSheet: curSheet,
    getProject: () => state.project,
    setSheet: (i) => { state.sheet = i; state.marker = null; state.editor.state.sel = new Set(); state.editor.state.wire.pts = []; fitSchematic(); renderCanvas(); renderSidePanel(); },
    addModels: (list) => { if (list.length) mutateProject((p) => { p.sim = simSettings(p); Object.assign(p.sim.models, Object.fromEntries(list)); }, '貼り付け（モデル）'); },
    ...shared,
    edit: (fn, label) => editSchematic(fn, label),
    onViewChange: scheduleCanvas,
    isActive: () => !!state.project && state.workspace === 'schematic',
    onSelectionChange: () => renderSidePanel(),
    onToolChange: () => renderToolbar(),
    ui: { toast, ask, prompt: promptTextWithValue },
    partProps,
    onPartUsed: usePartInProject,
    getProjectPart: (id) => state.project.library.parts.find((p) => p.id === id) || state.lib.get(id),
    openLibrary: (target = null) => { state.assign = target; switchWorkspace('parts'); },
    openAi: () => openAi(),
    // LCSC 品番の近道（部品を選ぶ →「品番を探す」→ 候補に触れる）
    pickLcsc: (comps) => pickLcsc(quickCtx(), comps.filter(Boolean)),
    pickAllMissing: async () => { const n = await pickAllMissing(quickCtx()); if (n) toast(`${n} 個に品番を割り当てました`); state.editor.render(); },
  });
  state.pcbHistory = new History(() => state.project.pcb, (s) => { state.project.pcb = s; });
  state.pcbEditor = createPcbEditor({
    svg: $('#canvas'),
    content: $('#pcb-content'),
    vp: state.pcbVp,
    getProject: () => state.project,
    ...shared,
    edit: (fn, label) => editPcb(fn, label),
    onViewChange: scheduleCanvas,
    isActive: () => !!state.project && state.workspace === 'pcb',
    onSelectionChange: () => renderSidePanel(),
    onToolChange: () => renderToolbar(),
    ui: { toast, ask, prompt: promptTextWithValue },
    fitAll: () => { fitPcb(); renderCanvas(); },
    // 回路図からネットリストを用意（古ければ作り直して保存）
    getNetlist: async () => {
      if (netlistStatus(state.project) !== 'current') {
        const nl = generateNetlist(state.project);
        mutateProject((p) => { p.netlist = nl; }, 'netlist');
      }
      return state.project.netlist;
    },
    resolveFp: (c) => {
      const part = c.partId ? state.project.library.parts.find((p) => p.id === c.partId) : null;
      return (part && partFootprint(part)) || getFootprint(c.footprint);
    },
  });
  state.checkView = createCheckView({
    root: $('#check-view'),
    getProject: () => state.project,
    getPcb: () => ensurePcb(state.project),
    mutate: (fn, reason) => { mutateProject(fn, reason); renderNav(); },
    jump: jumpTo,
    ask, toast, fmtTime,
    // 基板どうしの接続: 保存してあるプロジェクト・KiCad のファイルから、つなぐ基板を取り込む
    listProjects: () => store.listProjects(),
    loadProject: (id) => store.loadProject(id),
    pickFiles,
    importKicad: async (list) => (await readKicad(list)).project,
  });
  state.outputView = createOutputView({
    root: $('#output-view'),
    getProject: () => state.project,
    getPcb: () => ensurePcb(state.project),
    version: APP_VERSION,
    toast, ask, download, save, fmtTime,
    log: (kind, msg, data) => alog(kind, msg, data),
    runDrc: () => state.checkView.run('drc', { quiet: true }),
    sampleIsOld: () => sampleIsOld(state.project),
    editPcb: (fn, label) => editPcb(fn, label),
    mutate: (fn, reason) => mutateProject(fn, reason),
    open3d: () => open3d(),
    online: state.online,
    // 在庫のない部品の代わりを探す（回路図の部品に割り当て直す。足形が変わったら PCB はネットリストから更新）
    pickAlt: async (refs) => {
      const sheet = flatSheet(state.project);
      const comps = refs.map((r) => sheet.components.find((c) => c.ref === r)).filter(Boolean);
      if (!comps.length) { toast('回路図に同じ部品番号が見つかりません', true); return; }
      const r = await pickLcsc(quickCtx(), comps, { replace: true });
      if (r === 'ok') toast('割り当てました。足形が変わったときは、PCB で「ネットリストから更新」してください');
    },
  });
  state.simView = createSimView({
    root: $('#sim-view'),
    openLab, openBench,
    getProject: () => state.project,
    // 回路図から作ったネットリスト（古ければ作り直す。保存はしない）
    getNetlist: simNetlist,
    mutate: (fn, reason) => mutateProject(fn, reason),
    // チューニングで決めた値を回路図の部品へ
    applyValue: applySimValue,
    version: APP_VERSION,
    log: (kind, msg, data) => alog(kind, msg, data),
    ask, toast, download,
    // LTspice・ngspice のネットリスト（.net・.cir）を読む
    pickFiles,
  });
  state.benchView = createBenchView({
    root: $('#bench-view'),
    download, version: APP_VERSION,
    getProject: () => state.project,
    loadDeck: () => state.simView.loadDeck(),
    openJudge: () => { closeOverlay('#bench-view'); openLab('own'); },
    // 試した結果を回路図へ（回路図の「元に戻す」で戻せる）
    applySheets: (sheets, models, sources) => {
      editSchematic(() => { state.project.schematic.sheets = sheets; }, '動かして試した変更');
      mutateProject((p) => { p.sim = { ...simSettings(p), models, sources }; }, 'sim');
    },
    applyDeck: (deck) => { mutateProject((p) => { p.sim.deck = deck; }, 'sim:deck'); state.simView.render(); },
    toast,
    getSetting: (k, d) => store.getSetting(k, d),
    setSetting: (k, v) => store.setSetting(k, v),
    close: () => closeOverlay('#bench-view'),
  });
  state.labView = createLabView({
    root: $('#lab-view'),
    getProject: () => state.project,
    getNetlist: simNetlist,
    mutate: (fn, reason) => mutateProject(fn, reason),
    applyValue: applySimValue,
    loadDeck: () => state.simView.loadDeck(),
    toast, log: alog,
    getSetting: (k, d) => store.getSetting(k, d),
    setSetting: (k, v) => store.setSetting(k, v),
    close: () => closeOverlay('#lab-view'),
    // 新しいプロジェクトに回路図を作り、同じ条件のシミュレーションを用意する。できたら true
    toSchematic: async ({ circuit, tran }, probes) => {
      const old = state.project.id;
      await applyAiSpec(circuit, 'new');
      if (state.project.id === old) return false;
      mutateProject((p) => { p.sim = simSettings(p); p.sim.analysis.type = 'tran'; Object.assign(p.sim.analysis.tran, { tstep: spiceNum(tran[0]), tstop: spiceNum(tran[1]) }); p.sim.probes = probes.map((x) => `V(${x})`); }, 'sim');
      return true;
    },
  });
  state.aiView = createAiView({
    root: $('#ai-view'),
    getProject: () => state.project,
    mutate: (fn, reason) => mutateProject(fn, reason),
    applySpec: applyAiSpec,
    ask, toast,
    getSetting: (k, d) => store.getSetting(k, d),
    setSetting: (k, v) => store.setSetting(k, v),
    close: () => closeOverlay('#ai-view'),
  });
  state.partsView = createPartsView({
    root: $('#parts-view'),
    lib: state.lib,
    online: state.online,
    setOnlineBase: async (v) => { state.online.setBase(v); await store.setSetting('jlcsearchBase', v || null); },
    ui: { toast, ask, download },
    assignTarget: () => state.assign,
    cancelAssign: () => { state.assign = null; },
    onPlace: (part) => {
      state.assign = null;
      switchWorkspace('schematic');
      state.editor.setPlacePart(part);
      renderToolbar();
      if (!partFootprint(part)) toast(`${part.name}: フットプリント未設定です（部品画面の「編集」で設定するまでネットリストはエラー）。キャンバスをタップして配置`, true);
      else toast(`${part.name}: キャンバスをタップして配置`);
    },
    onAssign: (part) => {
      const t = state.assign;
      state.assign = null;
      switchWorkspace('schematic');
      const r = state.editor.assignPart(t.key, part);
      if (r) toast(`${r.ref} に「${part.name}」を割り当てました${r.kindChanged ? '（シンボルが変わりました。配線を確認してください）' : ''}`, r.kindChanged);
    },
  });
  bindUI();
  centerOrigin();

  try {
    await store.openDB();
  } catch (e) {
    toast('保存領域を開けません: ' + e.message, true);
    return;
  }
  store.requestPersistence();
  try { await state.lib.load(); } catch (e) { toast('部品ライブラリを読み込めません: ' + e.message, true); }
  const jb = await store.getSetting('jlcsearchBase');
  if (jb) state.online.setBase(jb);

  const recovered = await recoverPending();
  if (recovered) await store.setSetting('lastProjectId', recovered);
  const lastId = await store.getSetting('lastProjectId');
  let p = lastId ? await store.loadProject(lastId).catch(() => null) : null;
  if (!p) {
    const list = await store.listProjects();
    p = list.length ? await store.loadProject(list[0].id) : null;
  }
  if (p) await openProject(p);
  else await newProject('はじめてのプロジェクト');
  if (recovered) toast('前回保存しきれなかった変更を復元しました');

  // Android アプリ版はファイルを内蔵しているので Service Worker は不要
  if ('serviceWorker' in navigator && location.protocol !== 'file:' && !NATIVE) {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW登録失敗', e));
  }
  document.documentElement.dataset.ready = '1';
}

// 開発・テスト用の操作口（コンソールから使える）
window.pocketEDA = { state, openSample, jumpTo, back: handleBack, openProject, openAi, openLab, openBench, open3d, applyAiSpec, native: NATIVE, mutateProject, editSchematic, editPcb, undo, redo, store, showNetlist, saveNow: () => state.saver.flush(), version: APP_VERSION };

boot();
