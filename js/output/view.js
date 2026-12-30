// 「出力」画面: 製造データ（Gerber・ドリル）の確認と書き出し
import { flatSheet } from '../schematic/sheets.js';
import { buildPlot } from './plot.js';
import { FAB_OPTIONS, LABELS, COLORS, adaptFab, checkFab, orderSheet, stackupText } from './fabspec.js';
import { layerName } from '../pcb/model.js';
import { gerberFiles } from './gerber.js';
import { makeZip } from './zip.js';
import { kicadFiles } from './kicad.js';
import { kicanvasPage, compareCounts } from './kicanvas.js';
import { drcStatus } from '../check/drc.js';
import { buildAssembly, bomCsv, cplCsv, pcbaService } from './assembly.js';
import { lcscUrl } from '../library/parts.js';
import { esc, fabFileBase } from '../core/util.js';
import { iconBtn } from '../ui/icons.js';


/** JLCPCB の見積もりのページ */
const JLC_QUOTE_URL = 'https://jlcpcb.com/quote';

// プレビューの色（基板を上から見た色に近づける）
const PREVIEW = {
  'Edge.Cuts': { color: '#e8d34a', label: '外形' },
  'B.Cu': { color: '#3b6fd6', label: '裏銅' },
  'In4.Cu': { color: '#2fb5c9', label: '内層4' },
  'In3.Cu': { color: '#d98c2b', label: '内層3' },
  'In2.Cu': { color: '#b55bd6', label: '内層2' },
  'In1.Cu': { color: '#3fb67a', label: '内層1' },
  'F.Cu': { color: '#c83a3a', label: '表銅' },
  'B.Mask': { color: '#6fa8ff', label: '裏レジスト開口' },
  'F.Mask': { color: '#ffb36b', label: '表レジスト開口' },
  'F.Paste': { color: '#b0b0b0', label: '表メタルマスク' },
  'B.Paste': { color: '#8c8c8c', label: '裏メタルマスク' },
  'B.SilkS': { color: '#a8b6ff', label: '裏シルク' },
  'F.SilkS': { color: '#f2f2f2', label: '表シルク' },
  drill: { color: '#000000', label: '穴' },
};
const ORDER = ['B.Cu', 'In4.Cu', 'In3.Cu', 'In2.Cu', 'In1.Cu', 'F.Cu', 'B.Mask', 'F.Mask', 'B.Paste', 'F.Paste', 'B.SilkS', 'F.SilkS', 'drill', 'Edge.Cuts'];

/** アパーチャ → SVG（at を原点とした相対座標） */
function apSvg(ap, at) {
  const t = `transform="translate(${at.x} ${at.y})"`;
  switch (ap.kind) {
    case 'C': return `<circle cx="${at.x}" cy="${at.y}" r="${ap.d / 2}"/>`;
    case 'R': return `<rect x="${at.x - ap.w / 2}" y="${at.y - ap.h / 2}" width="${ap.w}" height="${ap.h}"/>`;
    case 'O': { const r = Math.min(ap.w, ap.h) / 2; return `<rect x="${at.x - ap.w / 2}" y="${at.y - ap.h / 2}" width="${ap.w}" height="${ap.h}" rx="${r}"/>`; }
    case 'Poly': case 'OutlineRect': return `<polygon ${t} points="${ap.corners.map((c) => `${c.x},${c.y}`).join(' ')}"/>`;
    case 'RoundRect': {
      const c = ap.corners;
      return `<g ${t}><polygon points="${c.map((q) => `${q.x},${q.y}`).join(' ')}" stroke-width="${ap.r * 2}" stroke-linejoin="round" class="stroke-fill"/></g>`;
    }
    case 'Oval': return `<line ${t} x1="${ap.a.x}" y1="${ap.a.y}" x2="${ap.b.x}" y2="${ap.b.y}" stroke-width="${ap.d}" stroke-linecap="round" class="stroke"/>`;
    default: return '';
  }
}

export function plotLayerSvg(prims, color) {
  const out = [];
  let path = null; // ベタ: 外周（dark）と直後の穴（clear）を1つの evenodd パスにまとめる
  const ring = (r) => 'M' + r.map(([x, y]) => `${x} ${y}`).join('L') + 'Z';
  const flush = () => { if (path) out.push(`<path fill-rule="evenodd" d="${path}"/>`); path = null; };
  for (const p of prims) {
    if (p.t === 'region') {
      if (p.dark) { flush(); path = ring(p.rings); } else if (path) path += ring(p.rings);
      continue;
    }
    flush();
    if (p.t === 'flash') out.push(apSvg(p.ap, p.at));
    else if (p.t === 'line') out.push(`<line x1="${p.a.x}" y1="${p.a.y}" x2="${p.b.x}" y2="${p.b.y}" stroke-width="${p.w}" stroke-linecap="round" class="stroke"/>`);
  }
  flush();
  return `<g fill="${color}" stroke="${color}" style="--c:${color}">${out.join('')}</g>`;
}

/**
 * @param ctx { root, getProject, getPcb, version, toast, ask, download, runDrc, fmtTime, mutate, editPcb, open3d }
 */
export function createOutputView(ctx) {
  const st = { show: new Set(['Edge.Cuts', 'B.Cu', 'F.Cu', 'F.SilkS', 'drill']), last: null, boards: 5, tab: 'gerber' };
  let memo = { key: null, plot: null };

  function getPlot() {
    const p = ctx.getProject(), pcb = ctx.getPcb();
    const key = String(p.revision);
    if (memo.key !== key) memo = { key, plot: buildPlot(p, pcb) };
    return memo.plot;
  }

  function preview(plot) {
    const b = plot.board;
    const pad = 1.5;
    const vb = `${b.x0 - pad} ${b.y0 - pad} ${b.w + 2 * pad} ${b.h + 2 * pad}`;
    const g = [];
    g.push(`<path d="${b.rings.map((ring) => 'M' + ring.map((p) => `${p.x} ${p.y}`).join('L') + 'Z').join('')}" fill="#0d3b22" fill-rule="evenodd"/>`);
    for (const id of ORDER) {
      if (!st.show.has(id) || (!plot.layers[id] && id !== 'drill')) continue;
      if (id === 'drill') {
        g.push(`<g fill="#000" stroke="#000">${[...plot.drills.pth, ...plot.drills.npth].map((h) => h.slot ? `<path d="M${h.slot.a.x} ${h.slot.a.y}L${h.slot.b.x} ${h.slot.b.y}" stroke-width="${h.d}" stroke-linecap="round"/>` : `<circle cx="${h.x}" cy="${h.y}" r="${h.d / 2}" stroke="none"/>`).join('')}</g>`);
        continue;
      }
      g.push(`<g class="pl ${id.replace('.', '-')}" opacity="${/Mask/.test(id) ? 0.55 : 0.9}">${plotLayerSvg(plot.layers[id], PREVIEW[id].color)}</g>`);
    }
    return `<svg class="plot-preview" viewBox="${vb}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="製造データのプレビュー">${g.join('')}</svg>`;
  }

  function render() {
    const p = ctx.getProject();
    if (!p) { ctx.root.innerHTML = ''; return; }
    const pcb = ctx.getPcb();
    const plot = getPlot();
    const ds = drcStatus(p, pcb), dr = p.checks?.drc;
    const drcLine = ds === 'none' ? '<span class="warn">DRC 未実行</span>'
      : ds === 'stale' ? '<span class="warn">DRC は変更前の結果です</span>'
      : dr.summary.errors ? `<span class="err">DRC エラー ${dr.summary.errors} 件</span>` : '<span class="ok">DRC エラーなし</span>';
    const holes = plot.drills.pth.length + plot.drills.npth.length;
    const minDrill = Math.min(...[...plot.drills.pth, ...plot.drills.npth].map((h) => h.d), Infinity);
    const minTrack = Math.min(...pcb.tracks.map((t) => t.width / 1e6), Infinity);
    const nL = pcb.settings?.layers || 2;
    const fab = p.board.fab;
    const fabIssues = checkFab(fab, nL);
    const sheet = orderSheet({ layers: nL, fab, board: plot.board, files: plot.layerDefs.map((l) => '.' + l.ext.toUpperCase()), holes, minTrack: minTrack < Infinity ? minTrack : 0, minDrill: minDrill < Infinity ? minDrill : 0, smdParts: pcb.footprints.filter((f) => !f.dnp).length, pcba: pcbaService(p, pcb, pcb.footprints.filter((f) => !f.dnp).map((f) => ({ layer: f.side === 'bottom' ? 'Bottom' : 'Top' }))) });
    const chips = ORDER.filter((id) => id === 'drill' || plot.layers[id]).map((id) => `<button class="chip${st.show.has(id) ? ' on' : ''}" data-layer="${id}"><i style="background:${PREVIEW[id].color}"></i>${PREVIEW[id].label}</button>`).join('');
    const files = st.last ? `<details open><summary>前回書き出したファイル（${st.last.files.length}）</summary><ul class="files">${st.last.files.map((f) => `<li><span>${esc(f.name)}</span><small>${(f.content.length / 1024).toFixed(1)} KB</small></li>`).join('')}</ul><p class="note">${esc(ctx.fmtTime(st.last.at))}・ZIP ${(st.last.size / 1024).toFixed(1)} KB</p></details>` : '';
    const tabs = `<div class="chips seg">${[['gerber', '基板'], ['asm', '部品実装'], ['kicad', 'KiCad']].map(([k, l]) => `<button class="chip${st.tab === k ? ' on' : ''}" data-tab="${k}">${l}</button>`).join('')}</div>`;
    if (st.tab === 'kicad') { ctx.root.innerHTML = `<div class="check-wrap out-wrap">${tabs}${kicadHtml(pcb, nL)}</div>`; bindCommon(); ctx.root.querySelector('[data-kicad]').onclick = () => exportKicad(); ctx.root.querySelector('[data-kicanvas]').onclick = () => openKicanvas(); return; }
    if (st.tab === 'asm') { ctx.root.innerHTML = `<div class="check-wrap out-wrap">${tabs}${assemblyHtml()}</div>`; bindCommon(); bindAssembly(); return; }
    ctx.root.innerHTML = `<div class="check-wrap out-wrap">${tabs}
      <div class="check-card on">
        <div class="check-card-head"><b>Gerber・ドリル（JLCPCB 向け）</b>${drcLine}</div>
        <small>基板 ${plot.board.w.toFixed(1)} × ${plot.board.h.toFixed(1)} mm・${nL}層・部品 ${pcb.footprints.length}・穴 ${holes}${minDrill < Infinity ? `（最小 φ${minDrill.toFixed(2)}）` : ''}${minTrack < Infinity ? `・最小配線幅 ${minTrack.toFixed(3)} mm` : ''}</small>
        <div class="check-card-actions">${iconBtn('data-jlc', 'down', 'JLCPCB 用に Gerber・BOM・CPL をまとめて保存', { cls: 'btn primary', text: 'JLCPCB 用に保存' })}${iconBtn('data-export', 'down', 'Gerber の ZIP だけ保存', { text: 'ZIP' })}${iconBtn('data-3d', 'cube', '3D で見る', { text: '3D' })}${ds !== 'current' ? iconBtn('data-drc', 'check', 'DRC を実行', { text: 'DRC' }) : ''}</div>
      </div>
      ${fabHtml(nL, fab, fabIssues)}
      <h3>プレビュー（書き出す図形そのもの・上から見た向き）</h3>
      <div class="chips">${chips}</div>
      ${preview(plot)}
      ${plot.notes.length ? `<ul class="uncovered">${plot.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
      ${files}
      <details><summary>JLCPCB への注文</summary>
        <ol class="howto"><li>上の「JLCPCB 用に保存」で、Gerber の ZIP・BOM・CPL を端末の「ダウンロード」に保存（名前は英数字だけ）</li><li>続けて出る「JLCPCB を開く」で見積もりページへ。「Add gerber file」から ZIP をアップロード</li><li>表示された基板の画像と寸法を確認し、下の一覧のとおりに注文フォームを選ぶ${nL >= 4 ? '（4・6層は内層の順序 G1→L2… の確認を求められることがあります）' : ''}</li></ol>
        <pre class="order-sheet">${esc(sheet.text)}</pre><button class="btn small-btn" data-copy-sheet>一覧をコピー</button>
        <p class="note">部品実装（PCBA）を頼むときは、上の「部品実装」で BOM・CPL を書き出し、注文画面の「PCB Assembly」で BOM と CPL をアップロードします。</p>
      </details>
      <details><summary>出力するファイル</summary><ul class="cover">${plot.layerDefs.map((l) => `<li><span>.${l.ext}</span>${esc(l.name)}</li>`).join('')}<li><span>.drl</span>メッキ穴（PTH）・非メッキ穴（NPTH）のドリル（Excellon）</li></ul>
        <p class="note">Gerber は RS-274X（X2属性つき）・mm・4.6形式。Y は上向き（基板座標を反転）。</p></details>
    </div>`;
    bindCommon();
    ctx.root.querySelectorAll('[data-layer]').forEach((b) => { b.onclick = () => { const id = b.dataset.layer; st.show.has(id) ? st.show.delete(id) : st.show.add(id); render(); }; });
    bindFab(nL);
    ctx.root.querySelector('[data-3d]').onclick = () => ctx.open3d();
    ctx.root.querySelector('[data-copy-sheet]').onclick = async () => { try { await navigator.clipboard.writeText(sheet.text); ctx.toast('コピーしました'); } catch { ctx.toast('コピーできませんでした', true); } };
    ctx.root.querySelector('[data-export]').onclick = () => exportZip();
    ctx.root.querySelector('[data-jlc]').onclick = () => exportJlc();
    ctx.root.querySelector('[data-drc]')?.addEventListener('click', () => { ctx.runDrc(); render(); });
  }

  function sel(name, values, cur, label = (v) => v) {
    return `<select name="${name}">${values.map((v) => `<option value="${v ?? ''}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(label(v))}</option>`).join('')}</select>`;
  }

  /** 製造仕様（層数は PCB の設定、ほかは board.fab） */
  function fabHtml(nL, fab, issues) {
    const row = (l, html) => `<label class="field"><span>${l}</span>${html}</label>`;
    return `<details class="fab"${issues.length || st.fabOpen ? ' open' : ''}><summary>製造仕様（JLCPCB の注文フォームの項目）</summary>
      <div class="fab-grid">
        ${row('層数', sel('layers', FAB_OPTIONS.layers, nL, (v) => `${v}層`))}
        ${row('板厚', sel('thicknessMm', FAB_OPTIONS.thicknessMm[nL], fab.thicknessMm, (v) => `${v} mm`))}
        ${nL >= 4 ? row('積層構成', sel('stackup', FAB_OPTIONS.stackup[nL], fab.stackup)) : ''}
        ${row('外層銅厚', sel('outerCopperOz', FAB_OPTIONS.outerCopperOz, fab.outerCopperOz, (v) => `${v} oz`))}
        ${nL >= 4 ? row('内層銅厚', sel('innerCopperOz', FAB_OPTIONS.innerCopperOz, fab.innerCopperOz, (v) => `${v} oz`)) : ''}
        ${row('レジスト色', sel('maskColor', FAB_OPTIONS.maskColor, fab.maskColor, (v) => LABELS.maskColor[v]))}
        ${row('シルク色', sel('silkColor', FAB_OPTIONS.silkColor, fab.silkColor, (v) => LABELS.silkColor[v]))}
        ${row('表面処理', sel('finish', FAB_OPTIONS.finish, fab.finish, (v) => LABELS.finish[v]))}
        ${row('ビアの処理', sel('viaProcess', FAB_OPTIONS.viaProcess, fab.viaProcess, (v) => LABELS.viaProcess[v]))}
      </div>
      <p class="note"><i class="swatch" style="background:${COLORS.mask[fab.maskColor]}"></i> ${esc(stackupText(nL, fab))}</p>
      ${issues.length ? `<ul class="issues">${issues.map((x) => `<li class="issue ${x.level}"><span class="lv">${x.level === 'error' ? '✕' : '!'}</span><span class="msg">${esc(x.message)}</span></li>`).join('')}</ul>` : ''}
      ${nL >= 4 ? `<p class="note">内層: ${Array.from({ length: nL - 2 }, (_, i) => `In${i + 1}.Cu = ${layerName(`In${i + 1}.Cu`)}（L${i + 2}・.G${i + 1}）`).join('、')}。設計ルールは ${nL} 層の値（最小配線幅・間隔 0.09mm、ビア穴 0.2mm／外径 0.45mm）になります</p>` : ''}
    </details>`;
  }

  function bindFab(nL) {
    ctx.root.querySelector('.fab').ontoggle = (e) => { st.fabOpen = e.target.open; };
    ctx.root.querySelectorAll('.fab select').forEach((el) => {
      el.onchange = () => {
        const name = el.name;
        const raw = el.value;
        const v = raw === '' ? null : Number.isFinite(Number(raw)) ? Number(raw) : raw;
        if (name === 'layers') {
          // 層数は PCB の設定（元に戻せる）。製造仕様もその層数で選べる値に合わせる
          ctx.editPcb(() => { ctx.getPcb().settings.layers = v; }, `${v}層に変更`);
          ctx.mutate((q) => { q.board.fab = adaptFab(q.board.fab, v); }, 'fab');
          if (v < nL) {
            const inner = ctx.getPcb().tracks.filter((t) => /^In/.test(t.layer) && Number(t.layer[2]) > v - 2).length + ctx.getPcb().zones.filter((z) => /^In/.test(z.layer) && Number(z.layer[2]) > v - 2).length;
            if (inner) ctx.toast(`使えなくなった内層に配線・ベタが ${inner} 個あります（DRC で表示）`, true);
          }
        } else {
          ctx.mutate((q) => { q.board.fab = adaptFab({ ...q.board.fab, [name]: v }, nL); }, 'fab');
        }
        render();
      };
    });
  }

  /** KiCad 用の書き出し（回路図・PCB・ライブラリ・3D） */
  function kicadHtml(pcb, nL) {
    const prj = ctx.getProject();
    const base = String(prj.name).replace(/[\\/:*?"<>|\s]+/g, '_') || 'board';
    const sheet = flatSheet(prj);
    const nComp = sheet.components.filter((c) => !/^#/.test(c.ref) && !['power', 'gnd'].includes(c.kind)).length;
    return `<div class="check-card on">
        <div class="check-card-head"><b>KiCad プロジェクト一式</b></div>
        <small>回路図: 部品 ${nComp}・配線 ${sheet.wires.length}・ラベル ${(sheet.labels || []).length}／PCB: ${nL}層・部品 ${pcb.footprints.length}・配線 ${pcb.tracks.length}・ビア ${pcb.vias.length}・ベタ ${pcb.zones.length}・取付穴 ${pcb.holes.length}</small>
        <div class="check-card-actions">${iconBtn('data-kicad', 'down', 'KiCad 用 ZIP を書き出す', { cls: 'btn primary', text: 'ZIP' })}</div>
      </div>
      <div class="check-card">
        <div class="check-card-head"><b>スマホで KiCad 形式を読み直す（KiCanvas）</b></div>
        <small>書き出す .kicad_pcb を、Pocket EDA とは別に作られた KiCad ビューア KiCanvas に読ませて表示し、読めた部品・配線・ビア・ベタの数を照合します。KiCanvas 本体を kicanvas.org から読み込むのでネット接続が要ります（設計のデータは送りません）。</small>
        <div class="check-card-actions"><button class="btn" data-kicanvas>KiCanvas で表示</button></div>
      </div>
      <details open><summary>入っているファイル</summary><ul class="cover wide">
        <li><span>.kicad_pro</span>プロジェクト（設計ルール・ネットクラス）。これを開く</li>
        <li><span>.kicad_sch</span>回路図（部品・配線・ネットラベル・電源記号・未接続マーク）</li>
        <li><span>.kicad_pcb</span>基板（部品・パッド・ネット・配線・ビア・ベタの外形・取付穴・シルク・外形）</li>
        <li><span>.kicad_dru</span>KiCad の基本設定で表せないルール（パッドと配線の間隔・異なるネットの穴・内層と外形）</li>
        <li><span>PocketEDA.kicad_sym</span>回路図で使っているシンボル</li>
        <li><span>PocketEDA.pretty</span>基板で使っているフットプリント（部品ごとの .kicad_mod）</li>
        <li><span>PocketEDA.3dshapes</span>3D モデル（.wrl。Pocket EDA の 3D 表示と同じ簡易形状）</li>
        <li><span>*-lib-table</span>上の 2 つのライブラリをこのプロジェクトに登録する表（KiCad が自動で読む）</li>
      </ul></details>
      <details open><summary>KiCad での確かめ方</summary><ol class="howto">
        <li>ZIP を展開し、フォルダごとパソコンへ（中のファイル・フォルダは同じ場所に置いたまま）</li>
        <li>KiCad で ${esc(base)}.kicad_pro を開く（KiCad 7 の形式。8・9 でも開けます）。回路図エディタ・PCB エディタ・3D ビューアが使えます</li>
        <li>PCB のベタは外形だけが入っています。PCB エディタの「編集 → すべてのゾーンを塗りつぶす」（B キー）で塗る</li>
        <li>PCB エディタの「検査 → デザインルールチェッカー」で DRC（「回路図と PCB の整合をテスト」も使えます）</li>
      </ol>
      <p class="note">KiCad 7.0.11 で確かめていること: 回路図から KiCad が作るネットリストが Pocket EDA のネットリストとつながり・ネット名まで一致／基板のパッドの位置・ネットと回路図の一致／基板の各部品がライブラリの .kicad_mod と一致（KiCad のライブラリ照合で差なし）／3D モデルのファイルがそろっている。
      KiCad のネット名の決まりに合わせるため、ネットラベルのネットは先頭に「/」が付きます（例: /I2S_BCLK）。
      3D モデルは実物の形ではなく、Pocket EDA の 3D 表示と同じ箱・円柱の簡易形状です（LCSC の 3D モデルは公式の取得方法が無いため入れていません）。
      KiCad の DRC は Pocket EDA が調べない項目（サーマルのスポーク数・シルクと外形の間隔・コートヤードの重なりなど）も出します。</p></details>`;
  }

  async function exportKicad() {
    const p = ctx.getProject(), pcb = ctx.getPcb();
    if (!pcb.footprints.length) { ctx.toast('PCB に部品がありません', true); return null; }
    const files = kicadFiles({ ...p, pcb }, { version: ctx.version });
    const zip = makeZip(files);
    const name = `${files[0].name.split('/')[0]}-kicad.zip`;
    await ctx.download(name, zip, 'application/zip');
    ctx.toast(`${name} を書き出しました（KiCad で .kicad_pro を開いてください）`);
    return { files, zip, name };
  }

  /** KiCanvas で読み直す（全画面。sandbox の iframe） */
  function openKicanvas() {
    const p = ctx.getProject(), pcb = ctx.getPcb();
    if (!pcb.footprints.length) { ctx.toast('PCB に部品がありません', true); return null; }
    const files = kicadFiles({ ...p, pcb }, { version: ctx.version });
    const pcbFile = files.find((f) => f.name.endsWith('.kicad_pcb'));
    const fileName = pcbFile.name.split('/').pop();
    document.querySelector('.kicanvas-overlay')?.remove();
    const ov = document.createElement('div');
    ov.className = 'kicanvas-overlay';
    ov.innerHTML = `<div class="kicanvas-bar"><div><b>KiCanvas</b> <small>${esc(fileName)}</small><div class="kicanvas-status" role="status">KiCanvas を読み込み中…（ネット接続が要ります）</div></div><button class="btn" data-close>閉じる</button></div>`;
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('title', 'KiCanvas');
    frame.srcdoc = kicanvasPage(pcbFile.content, fileName);
    ov.appendChild(frame);
    document.body.appendChild(ov);
    const status = ov.querySelector('.kicanvas-status');
    const close = () => {
      window.removeEventListener('message', onMsg);
      // iframe にあったフォーカスをアプリへ戻す（消えた iframe にフォーカスが残ると、Android の戻るボタンなどのキーがアプリに届かない）
      try { frame.contentWindow?.blur?.(); } catch { /* 別オリジン */ }
      frame.blur?.();
      ov.remove();
      document.activeElement?.blur?.();
      document.body.setAttribute('tabindex', '-1');
      document.body.focus({ preventScroll: true });
      window.focus();
    };
    ov.querySelector('[data-close]').onclick = close;
    const result = { stage: 'loading' };
    function onMsg(e) {
      if (e.source !== frame.contentWindow || e.data?.type !== 'pocketeda-kicanvas') return;
      const m = e.data;
      if (m.stage === 'loaded') {
        const c = compareCounts(m, pcb);
        Object.assign(result, m, { compare: c });
        status.className = `kicanvas-status ${c.ok ? 'ok' : 'ng'}`;
        status.textContent = c.ok
          ? `読み込めました（KiCad 形式 ${m.version}）。部品 ${m.footprints}・パッド ${m.pads}・配線 ${m.segments}・ビア ${m.vias}・ベタ ${m.zones} が書き出しと一致`
          : `読み込めましたが数が違います: ${c.rows.filter((r) => !r.ok).map((r) => `${r.label} ${r.got}（書き出し ${r.want}）`).join('、')}`;
        ctx.log?.('check', `KiCanvas: ${status.textContent}`);
      } else if (m.stage === 'error') {
        if (result.stage === 'loaded') return; // 表示後の細かなエラーは状態を変えない
        result.errors = [...(result.errors || []), m.message];
        status.className = 'kicanvas-status ng';
        status.textContent = `KiCanvas でエラー: ${m.message}`;
        ctx.log?.('error', `KiCanvas: ${m.message}`);
      } else if (m.stage === 'neterror') {
        Object.assign(result, { stage: 'neterror' });
        status.className = 'kicanvas-status ng';
        status.textContent = 'KiCanvas を読み込めませんでした（ネット接続を確認してください）';
      } else if (m.stage === 'timeout' && result.stage !== 'loaded') {
        Object.assign(result, { stage: 'timeout' });
        status.className = 'kicanvas-status ng';
        status.textContent = '時間内に表示されませんでした（ネット接続、または KiCanvas が読めない内容の可能性）';
      }
      if (m.stage === 'loaded') result.stage = 'loaded';
    }
    window.addEventListener('message', onMsg);
    return result;
  }

  function bindCommon() {
    ctx.root.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { st.tab = b.dataset.tab; render(); }; });
  }

  function assembly() {
    return buildAssembly(ctx.getProject(), ctx.getPcb(), { boards: st.boards });
  }

  /**
   * BOM の LCSC 品番の今の在庫を jlcsearch（非公式）で確かめ、プロジェクトに記録する（project.lcscStock）。
   * 部品データの在庫・価格・区分も新しくする。通信できない品番は「未確認」のまま
   */
  async function refreshStock() {
    const codes = [...new Set(assembly().bom.map((r) => r.lcsc).filter(Boolean))];
    if (!codes.length) { ctx.toast('LCSC 品番のある部品がありません'); return; }
    const found = new Map();
    let failed = 0, done = 0;
    st.stockBusy = `0/${codes.length}`; render();
    const queue = [...codes];
    const worker = async () => {
      while (queue.length) {
        const code = queue.shift();
        try {
          const r = await ctx.online.search(code, { limit: 5 });
          const p = r.parts.find((x) => x.lcsc === code);
          if (p) found.set(code, p); else failed++;
        } catch { failed++; }
        st.stockBusy = `${++done}/${codes.length}`;
        const b = ctx.root.querySelector('[data-stock]'); if (b) b.textContent = `在庫を確かめています… ${st.stockBusy}`;
      }
    };
    try { await Promise.all([worker(), worker(), worker(), worker()]); } finally { st.stockBusy = null; }
    const at = new Date().toISOString();
    ctx.mutate((q) => {
      q.lcscStock = { ...(q.lcscStock || {}) };
      for (const [code, p] of found) q.lcscStock[code] = { stock: p.stock ?? null, at };
      for (const part of q.library?.parts || []) {
        const p = found.get(part.lcsc);
        if (!p) continue;
        part.stock = p.stock ?? part.stock;
        if (p.price?.length) part.price = p.price;
        if (p.jlc?.type && p.jlc.type !== 'unknown') part.jlc = { ...part.jlc, type: p.jlc.type };
        part.updatedAt = at;
      }
    }, '在庫の確認');
    const a = assembly();
    const out = a.bom.filter((r) => r.stock === 0), short = a.bom.filter((r) => r.stock > 0 && r.stock < r.need);
    ctx.toast(`${found.size} 種類の在庫を確かめました${failed ? `（${failed} 種類は見つからないか通信できませんでした）` : ''}。${out.length ? `在庫切れ ${out.length} 種類: ${out.map((r) => r.designators.join(',')).join('、')}` : '在庫切れはありません'}${short.length ? `・足りない ${short.length} 種類` : ''}`, !!out.length);
    ctx.log?.('io', `在庫の確認 ${found.size}/${codes.length}`, { out: out.map((r) => r.lcsc), failed });
    render();
  }

  function assemblyHtml() {
    const a = assembly();
    const errs = a.problems.filter((x) => x.level === 'error'), warns = a.problems.filter((x) => x.level === 'warning'), infos = a.problems.filter((x) => x.level === 'info');
    const list = (arr, cls) => (arr.length ? `<ul class="issues">${arr.map((x) => `<li class="issue ${x.level}"><span class="lv">${x.level === 'error' ? '✕' : x.level === 'info' ? 'i' : '!'}</span><span class="msg">${esc(x.message)}</span></li>`).join('')}</ul>` : '');
    const type = { basic: 'Basic', preferred: 'Preferred', extended: 'Extended', unknown: '—' };
    const stockCell = (r) => {
      if (!r.lcsc) return '—';
      const alt = ctx.pickAlt ? `<button class="btn alt-btn" data-alt="${esc(r.designators.join(','))}">代わりを探す</button>` : '';
      if (r.stock == null) return '<small class="muted">未確認</small>';
      if (r.stock === 0) return `<b class="err">在庫なし</b>${alt}`;
      if (r.stock < r.need) return `<b class="warn">${r.stock.toLocaleString()}</b><small>（要る数 ${r.need}）</small>${alt}`;
      return r.stock.toLocaleString();
    };
    const bomRows = a.bom.map((r) => `<tr${r.stock === 0 ? ' class="row-ng"' : ''}><td>${esc(r.comment)}</td><td>${esc(r.designators.join(', '))}</td><td>${esc(r.footprint)}</td><td>${r.lcsc ? `<a href="${esc(lcscUrl(r.lcsc))}" target="_blank" rel="noopener">${esc(r.lcsc)}</a>` : '<b class="err">なし</b>'}</td><td>${type[r.jlcType] || '—'}</td><td class="num">${r.qty}</td><td class="num">${stockCell(r)}</td><td class="num">${r.unitUsd != null ? '$' + r.unitUsd.toFixed(4) : '—'}</td></tr>`).join('');
    const cplRows = a.cpl.map((c) => `<tr><td>${esc(c.designator)}</td><td class="num">${c.x.toFixed(3)}</td><td class="num">${c.y.toFixed(3)}</td><td>${c.layer === 'Top' ? '表' : '裏'}</td><td class="num"><b>${+c.rotation.toFixed(2)}°</b><br><small>${+c.base.toFixed(2)}${c.pkgOffset ? ` + ${c.pkgOffset}` : ''}${c.manualOffset ? ` + ${c.manualOffset}` : ''}</small></td><td><button class="btn small-btn" data-rot="${esc(c.designator)}" data-d="-90">−90</button><button class="btn small-btn" data-rot="${esc(c.designator)}" data-d="90">+90</button></td></tr>`).join('');
    return `<div class="check-card on">
        <div class="check-card-head"><b>部品実装（JLCPCB PCBA 向け）</b>${errs.length ? `<span class="err">要修正 ${errs.length}</span>` : '<span class="ok">書き出せます</span>'}</div>
        <div class="asm-service" data-service="${a.summary.service.type}">注文の種類: <b>${a.summary.service.type === 'economic' ? 'エコノミー PCBA' : `標準 PCBA（${a.summary.service.sides === 'double' ? '両面' : '片面'}）`}</b></div>
        <small>実装する部品 ${a.summary.parts} 個・${a.summary.lines} 種類${a.summary.partsUsd != null ? `・部品代の目安 $${a.summary.partsUsd.toFixed(2)}（${a.summary.boards} 枚分・価格のある ${a.summary.pricedLines} 種類のみ。送料・実装費は別）` : ''}</small>
        <label class="opt">枚数 <input type="number" id="asm-boards" min="1" max="10000" value="${st.boards}" inputmode="numeric" style="width:90px"></label>
        <div class="check-card-actions">${iconBtn('data-bom', 'down', 'BOM を書き出す', { cls: 'btn primary', text: 'BOM' })}${iconBtn('data-cpl', 'down', 'CPL を書き出す', { cls: 'btn primary', text: 'CPL' })}${ctx.online ? iconBtn(`data-stock${st.stockBusy ? ' disabled' : ''}`, 'stock', '在庫を確かめる', { text: st.stockBusy ? `確認中 ${st.stockBusy}` : '在庫' }) : ''}</div>
      </div>
      ${list(errs)}${list(warns)}${list(infos)}
      <h3>BOM（${a.bom.length} 行）</h3>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Comment</th><th>Designator</th><th>Footprint</th><th>LCSC</th><th>区分</th><th>数</th><th>在庫</th><th>単価</th></tr></thead><tbody>${bomRows || '<tr><td colspan="8">部品がありません</td></tr>'}</tbody></table></div>
      <h3>CPL（${a.cpl.length} 行）</h3>
      <p class="note">座標は mm・Y 上向き（Gerber と同じ原点）。回転は反時計回りが正で「PCBでの向き ＋ パッケージ補正 ＋ 手動補正」。JLCPCB の注文画面のプレビューで向きがずれていたら、その部品の ±90 で直してから書き出し直してください。</p>
      <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Designator</th><th>Mid X</th><th>Mid Y</th><th>面</th><th>Rotation</th><th>補正</th></tr></thead><tbody>${cplRows || '<tr><td colspan="6">部品がありません</td></tr>'}</tbody></table></div>`;
  }

  function bindAssembly() {
    ctx.root.querySelector('#asm-boards').onchange = (e) => { st.boards = Math.max(1, Math.min(10000, Math.round(Number(e.target.value) || 1))); render(); };
    ctx.root.querySelector('[data-bom]').onclick = () => exportAssembly('bom');
    ctx.root.querySelector('[data-cpl]').onclick = () => exportAssembly('cpl');
    const sb = ctx.root.querySelector('[data-stock]');
    if (sb) sb.onclick = () => refreshStock().catch((e) => ctx.toast(e.message || String(e), true));
    ctx.root.querySelectorAll('[data-alt]').forEach((b) => { b.onclick = async () => { await ctx.pickAlt(b.dataset.alt.split(',')); render(); }; });
    ctx.root.querySelectorAll('[data-rot]').forEach((b) => {
      b.onclick = () => {
        const ref = b.dataset.rot, d = Number(b.dataset.d);
        ctx.editPcb(() => {
          const f = ctx.getPcb().footprints.find((q) => q.ref === ref);
          const v = (((Number(f.cplRotOffset) || 0) + d) % 360 + 360) % 360;
          if (v) f.cplRotOffset = v; else delete f.cplRotOffset;
        }, `${ref} の実装向きの補正`);
        render();
      };
    });
  }

  /** 実装できない部品があれば確かめる。続けるなら BOM・CPL の元、やめるなら null */
  async function assemblyChecked() {
    const a = assembly();
    if (!a.cpl.length) { ctx.toast('PCB に部品がありません', true); return null; }
    const errs = a.problems.filter((x) => x.level === 'error');
    if (errs.length) {
      const ok = await ctx.ask('このままでは実装できない部品があります', `<ul class="errs">${errs.map((x) => `<li>${esc(x.message)}</li>`).join('')}</ul>`,
        [{ label: 'やめる', value: '' }, { label: 'それでも書き出す', value: 'ok', cls: 'danger' }]);
      if (ok !== 'ok') return null;
    }
    return a;
  }
  const assemblyFile = (kind, a) => { const p = ctx.getProject(); return { name: `${fabFileBase(p.name, p.id)}-${kind === 'bom' ? 'BOM' : 'CPL'}.csv`, text: kind === 'bom' ? bomCsv(a) : cplCsv(a), type: 'text/csv' }; };

  async function exportAssembly(kind) {
    const a = await assemblyChecked();
    if (!a) return null;
    const { name, text, type } = assemblyFile(kind, a);
    await ctx.save([{ name, data: text, type }]);
    return { name, text };
  }

  /** 書き出す直前の状態で DRC をやり直し、Gerber の ZIP を作る。やめるなら null */
  async function gerberChecked() {
    const p = ctx.getProject(), pcb = ctx.getPcb();
    if (!pcb.footprints.length) { ctx.toast('PCB に部品がありません', true); return null; }
    if (await ctx.sampleIsOld?.()) {
      const ok = await ctx.ask('前の版のサンプルです', '<p class="warn">アプリに入っている今のサンプルと、版か部品の構成が違います。発注するなら、プロジェクト一覧の「サンプル」から新しい版を開いて書き出してください。自分で直した設計なら、そのまま書き出せます。</p>',
        [{ label: 'やめる', value: '' }, { label: 'このまま書き出す', value: 'ok', cls: 'primary' }]);
      if (ok !== 'ok') return null;
    }
    const r = ctx.runDrc();
    if (r.summary.errors) {
      const list = r.issues.filter((i) => i.level === 'error').slice(0, 6).map((i) => `<li>${esc(i.message)}</li>`).join('');
      const ok = await ctx.ask('DRC エラーがあります', `<p class="err">エラーが ${r.summary.errors} 件あります。このまま製造すると不良になるおそれがあります。</p><ul class="errs">${list}</ul>`,
        [{ label: 'やめる', value: '' }, { label: 'それでも書き出す', value: 'ok', cls: 'danger' }]);
      if (ok !== 'ok') return null;
    }
    memo.key = null;
    const base = fabFileBase(p.name, p.id);
    const files = gerberFiles(getPlot(), { project: base, version: ctx.version });
    return { files, zip: makeZip(files), name: `${base}-gerber.zip` };
  }

  async function exportZip() {
    const g = await gerberChecked();
    if (!g) return null;
    await ctx.save([{ name: g.name, data: g.zip, type: 'application/zip' }]);
    st.last = { files: g.files, size: g.zip.length, at: Date.now() };
    render();
    return { files: g.files, zip: g.zip };
  }

  /** JLCPCB に渡す 3 つ（Gerber の ZIP・BOM・CPL）を 1 度に保存し、注文のページを開けるようにする */
  async function exportJlc() {
    const g = await gerberChecked();
    if (!g) return null;
    const a = await assemblyChecked();
    if (!a) return null;
    const list = [{ name: g.name, data: g.zip, type: 'application/zip' }, ...['bom', 'cpl'].map((k) => { const f = assemblyFile(k, a); return { name: f.name, data: f.text, type: f.type }; })];
    const r = await ctx.save(list, { quiet: true });
    st.last = { files: g.files, size: g.zip.length, at: Date.now() };
    render();
    if (r?.saved) {
      const n = r.names, go = await ctx.ask('JLCPCB 用の 3 つを保存しました', `<p>${esc(r.where)}に入っています。</p><ol class="howto"><li>「Add gerber file」で <b>${esc(n[0])}</b></li><li>PCB Assembly を選んで進み、BOM に <b>${esc(n[1])}</b></li><li>CPL に <b>${esc(n[2])}</b></li></ol>`,
        [{ label: '閉じる', value: '' }, { label: 'JLCPCB を開く', value: 'ok', cls: 'primary' }]);
      if (go === 'ok') window.open(JLC_QUOTE_URL, '_blank', 'noopener');
    }
    return { names: list.map((f) => f.name), saved: r };
  }

  return { render, exportZip, exportJlc, exportAssembly, exportKicad, openKicanvas, getPlot, setTab(t) { st.tab = t; render(); } };
}
