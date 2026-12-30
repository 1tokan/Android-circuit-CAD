// 「検査」画面（ERC / DRC の実行と結果一覧）
// 結果はプロジェクトの checks.erc / checks.drc に保存し、回路図・PCB が変わったら「古い結果」と表示する。

import { runErc, ercStatus } from './erc.js';
import { runDrc, drcStatus } from './drc.js';
import { runSignals, signalStatus } from './signal.js';
import { runInterboard, interboardStatus, boardSnapshot } from './interboard.js';
import { log as alog, projectSummary } from '../core/applog.js';
import { drcRules, projectBaseRules, layerCount } from './rules.js';
import { esc } from '../core/util.js';
import { dBuV, radioSettings, radioStatus, runRadio } from './radio.js';
import { generateNetlist, netlistStatus } from '../netlist/netlist.js';
import { iconBtn } from '../ui/icons.js';
import { currentSettings, requiredWidthMm, viaCapacityA, layerOz, DEFAULT_TEMP_RISE } from './current.js';
import { isPowerNet } from '../ai/spec.js';
import { copperLayers } from '../pcb/model.js';


const RULE_LABELS = {
  minTrackWidthMm: '最小配線幅', minClearanceMm: '最小間隔（銅どうし）', minPadClearanceMm: '最小間隔（パッド-配線/ビア）', minPadToPadMm: '最小間隔（パッド-パッド）',
  boardEdgeClearanceMm: '基板外形と銅', minViaDrillMm: 'ビア最小穴径', minViaDiameterMm: 'ビア最小外径', minViaAnnularMm: 'ビア最小ランド幅',
  minAnnularRingMm: 'スルーホールパッド最小ランド幅', minPthDrillMm: 'スルーホール最小穴径', maxDrillMm: '最大穴径',
  minHoleToHoleMm: '穴どうし（パッド・取付穴）', minSameNetHoleMm: '穴どうし（ビア）', stdViaDrillMm: 'ビア: 追加料金なしの穴径', stdViaDiameterMm: 'ビア: 追加料金なしの外径', minThermalSpokes: 'サーマルのスポーク（本）', minNpthToCopperMm: '取付穴と銅', minSilkToPadMm: 'シルクとパッド',
  innerEdgeClearanceMm: '基板外形と銅（内層）', minMaskBridgeMm: 'レジストの最小ブリッジ幅',
  minSilkWidthMm: 'シルク最小線幅', minSilkTextHeightMm: 'シルク文字の最小高さ', maskExpansionMm: 'レジスト開口の広げ幅',
};

/**
 * @param ctx { root, getProject, getPcb, mutate(fn, reason), jump(kind, at), ask, toast, fmtTime }
 */
/** ルール値の単位（名前が Mm で終わるものは mm、ほかは本数） */
const ruleUnit = (k) => (/Mm$/.test(k) ? 'mm' : '');

const NAMES = { erc: 'ERC', drc: 'DRC', sig: '信号経路', ib: '基板どうしの接続', rf: '電波の干渉' };

export function createCheckView(ctx) {
  const st = { tab: 'erc', filter: 'all', busy: '' };

  function status(kind) {
    const p = ctx.getProject();
    return kind === 'erc' ? ercStatus(p) : kind === 'sig' ? signalStatus(p) : kind === 'ib' ? interboardStatus(p) : kind === 'rf' ? radioStatus(p, ctx.getPcb()) : drcStatus(p, ctx.getPcb());
  }

  function run(kind, { quiet = false } = {}) {
    const p = ctx.getProject();
    // ネットリストから調べる審査は、回路図が変わっていれば作り直してから（前の回路を調べて「問題なし」と出さないように）
    if (['sig', 'rf'].includes(kind) && p.netlist && netlistStatus(p) !== 'current') { const nl = generateNetlist(p); ctx.mutate((q) => { q.netlist = nl; }, 'netlist'); }
    const r = kind === 'erc' ? runErc(p) : kind === 'sig' ? runSignals(p, ctx.getPcb()) : kind === 'ib' ? runInterboard(p) : kind === 'rf' ? runRadio(p, ctx.getPcb()) : runDrc(p, ctx.getPcb());
    ctx.mutate((q) => { q.checks = { ...(q.checks || {}), [kind]: r }; }, `check:${kind}`);
    {
      // 検査の結果をログへ（エラーは規則ごとの件数と、最初の数件の内容・位置）
      const errs = r.issues.filter((i) => i.level === 'error');
      const byRule = {};
      for (const i of errs) byRule[i.rule] = (byRule[i.rule] || 0) + 1;
      alog('check', `${NAMES[kind]}: エラー ${r.summary.errors}・警告 ${r.summary.warnings}`,
        { ...projectSummary(p), errors: byRule, first: errs.slice(0, 8).map((i) => `${i.message}${i.at ? ` @(${(+i.at.x).toFixed(2)},${(+i.at.y).toFixed(2)})` : ''}`) });
    }
    st.tab = kind;
    render();
    if (!quiet) ctx.toast(`${NAMES[kind]}: エラー ${r.summary.errors}・警告 ${r.summary.warnings}`);
    return r;
  }

  /** 画面のボタンから: 「検査中」を描いてから順に計算する。計算中の連打では 2 度走らせない */
  async function runUi(kinds) {
    if (st.busy) return;
    const frame = () => new Promise((r) => { setTimeout(r, 30); });
    const sum = { errors: 0, warnings: 0 }, bad = [];
    try {
      for (const k of kinds) {
        st.busy = NAMES[k]; render(); await frame();
        const { summary: s } = run(k, { quiet: true });
        sum.errors += s.errors; sum.warnings += s.warnings; if (s.errors) bad.push(k);
      }
      await frame(); // 計算中に触れた分を、ここで捨てる
    } finally { st.busy = ''; }
    if (kinds.length > 1) st.tab = bad[0] || kinds[0];
    render();
    ctx.toast(`${kinds.length > 1 ? 'すべての検査' : NAMES[kinds[0]]}: エラー ${sum.errors}・警告 ${sum.warnings}`);
  }

  async function editRules() {
    const p = ctx.getProject();
    const n = layerCount(p);
    const base = projectBaseRules(p), R = drcRules(p);
    const rows = Object.keys(base).map((k) => `<label class="rule-row${R[k] !== base[k] ? ' changed' : ''}"><span>${esc(RULE_LABELS[k] || k)}</span><input type="number" step="${ruleUnit(k) ? '0.001' : '1'}" min="0" inputmode="decimal" data-rule="${k}" value="${R[k]}"><small>${ruleUnit(k) || '本'}</small></label>`).join('');
    const pr = ctx.ask(`DRCルール（${n}層・mm）`, `<p class="note">既定値は JLCPCB の製造能力（${n >= 4 ? '4・6層' : '1・2層'}・外層 ${p.board?.fab?.outerCopperOz || 1}oz・レジスト ${p.board?.fab?.maskColor || 'green'}）です。層数・銅厚・レジストの色を変えると既定値も変わります。ビアは穴 ${R.stdViaDrillMm}mm 以上か外径 ${R.stdViaDiameterMm}mm 以上なら追加料金なし。変えた値だけを保存します（色付きの行）。</p><div class="rules">${rows}</div>`,
      [{ label: 'キャンセル', value: '' }, { label: '既定に戻す', value: 'reset' }, { label: '保存', value: 'ok', cls: 'primary' }]);
    const inputs = [...document.querySelectorAll('#dialog-body [data-rule]')];
    const r = await pr;
    if (r === 'reset') { ctx.mutate((q) => { q.board.rules = {}; }, 'rules'); ctx.toast('既定のルールに戻しました'); }
    if (r === 'ok') {
      const over = {};
      for (const el of inputs) { const v = Number(el.value); if (Number.isFinite(v) && v >= 0 && v !== base[el.dataset.rule]) over[el.dataset.rule] = v; }
      ctx.mutate((q) => { q.board.rules = over; }, 'rules');
      ctx.toast(Object.keys(over).length ? `変えた値 ${Object.keys(over).length} 件を保存しました` : '既定値のままです');
    }
    render();
  }

  // ネットごとの最大電流（配線幅の検査と自動配線の線幅に使う）
  async function editCurrent() {
    const p = ctx.getProject(), pcb = ctx.getPcb();
    const s = currentSettings(p);
    const nets = [...new Set([...(pcb?.tracks || []).map((t) => t.net), ...(p.netlist?.nets || []).map((n) => n.name)].filter(Boolean))].sort();
    const shown = [...new Set([...Object.keys(s.nets), ...nets.filter((n) => isPowerNet(n))])];
    const inner = (pcb ? copperLayers(pcb) : []).some((l) => l !== 'F.Cu' && l !== 'B.Cu');
    const fmt = (v) => (Math.round(v * 1000) / 1000).toString();
    const widths = (I, dT) => {
      if (!(I > 0)) return '—';
      const o = requiredWidthMm(I, { oz: layerOz(p, 'F.Cu'), tempRiseC: dT });
      const i = inner ? requiredWidthMm(I, { internal: true, oz: layerOz(p, 'In1.Cu'), tempRiseC: dT }) : 0;
      return `外層 ${fmt(o)}mm${inner ? `・内層 ${fmt(i)}mm` : ''}`;
    };
    const row = (n) => `<label class="rule-row current-row${s.nets[n] ? ' changed' : ''}"><span>${esc(n)}<br><small data-w="${esc(n)}">${widths(s.nets[n], s.tempRiseC)}</small></span><input type="number" step="0.01" min="0" inputmode="decimal" data-net="${esc(n)}" value="${s.nets[n] ?? ''}" placeholder="—"><small>A</small></label>`;
    const others = nets.filter((n) => !shown.includes(n));
    const via = pcb?.vias?.length ? Math.min(...pcb.vias.map((v) => v.drill)) / 1e6 : (p.pcb?.settings?.viaDrill || 300000) / 1e6;
    const pr = ctx.ask('電流と配線幅', `<p class="note">ネットに流れる最大の電流を入れると、必要な配線幅を IPC-2221 の近似式で求め、DRC で細い配線を知らせます。自動配線もこの幅で引きます。空欄のネットは検査しません。銅厚は製造仕様（外層 ${layerOz(p, 'F.Cu')}oz${inner ? `・内層 ${layerOz(p, 'In1.Cu')}oz` : ''}）です。</p>
      <label class="rule-row"><span>許す温度上昇</span><input type="number" step="1" min="1" inputmode="decimal" data-trise value="${s.tempRiseC}"><small>℃</small></label>
      <p class="note">ビア1本（穴 ${fmt(via)}mm）の目安: <b data-via>${fmt(viaCapacityA(via, { tempRiseC: s.tempRiseC }))}</b>A</p>
      <div class="rules" id="current-rows">${shown.map(row).join('') || '<p class="note">電源のネットがありません。下から追加してください。</p>'}</div>
      ${others.length ? `<label class="field"><span>ネットを追加</span><select data-add><option value="">（選ぶ）</option>${others.map((n) => `<option>${esc(n)}</option>`).join('')}</select></label>` : ''}`,
      [{ label: 'キャンセル', value: '' }, { label: '保存', value: 'ok', cls: 'primary' }]);
    const body = document.querySelector('#dialog-body');
    const dT = () => Number(body.querySelector('[data-trise]').value) || DEFAULT_TEMP_RISE;
    const refresh = () => {
      if (!body.querySelector('[data-trise]')) return; // 別のダイアログに替わった後
      body.querySelectorAll('[data-net]').forEach((el) => { const w = body.querySelector(`[data-w="${CSS.escape(el.dataset.net)}"]`); if (w) w.textContent = widths(Number(el.value), dT()); });
      body.querySelector('[data-via]').textContent = fmt(viaCapacityA(via, { tempRiseC: dT() }));
    };
    body.addEventListener('input', refresh);
    body.querySelector('[data-add]')?.addEventListener('change', (e) => {
      const n = e.target.value; if (!n) return;
      body.querySelector('#current-rows').insertAdjacentHTML('beforeend', row(n));
      e.target.querySelector(`option[value="${CSS.escape(n)}"]`)?.remove(); e.target.value = '';
    });
    const r = await pr;
    body.removeEventListener('input', refresh); // #dialog-body は全ダイアログで共用。残すと次のダイアログで null を読む
    if (r !== 'ok') return;
    const trise = dT();
    const netsOut = {};
    body.querySelectorAll('[data-net]').forEach((el) => { const v = Number(el.value); if (el.value !== '' && v > 0) netsOut[el.dataset.net] = v; });
    ctx.mutate((q) => { q.board.current = { tempRiseC: trise, nets: netsOut }; }, 'current');
    ctx.toast(`電流を ${Object.keys(netsOut).length} ネットに設定しました。DRC を実行すると配線幅を検査します`);
    render();
  }

  // まだ実行していないときに出す説明
  const DESC = {
    erc: '回路図の未接続ピン・電源・出力の衝突などを検査します',
    drc: 'PCB の間隔・配線幅・穴・未配線・シルクなどを検査します',
    sig: 'USB・I2S・アナログ音声の信号が正しく受け渡され、目的の出力まで届くか（左右・極性・設定ピン・フィルター・レベル）を検査します',
    ib: 'ケーブル・コネクタでつなぐほかの基板の配線を取り込み、つないだピンどうしの電源・GND・信号を検査します',
    rf: 'ラジオ付きの基板で、音楽再生などのクロックの倍音がラジオの局に重なるか、ラジオの線が音声の線に乗るかを、周波数と配線の近さから見積もります',
  };

  // ---------- 電波の干渉 ----------
  async function editRadio() {
    const s = radioSettings(ctx.getProject());
    const pr = ctx.ask('聞く局とクロック', `<label class="field"><span>聞く局（カンマか改行で区切る）</span><textarea data-rf="stations" rows="3" placeholder="FM 80.0, AM 954, SW 3.925M">${esc(s.stations)}</textarea></label>
      <div class="form-row"><label class="field small"><span>音楽のサンプリング周波数（Hz）</span><input type="text" inputmode="numeric" data-rf="fs" value="${s.fs}"></label>
      <label class="field small"><span>I2S の 1 チャンネルの長さ（ビット）</span><select data-rf="slot">${[16, 24, 32].map((n) => `<option${n === s.slot ? ' selected' : ''}>${n}</option>`).join('')}</select></label></div>`,
    [{ label: 'キャンセル', value: '' }, { label: '保存して検査', value: 'ok', cls: 'primary' }]);
    const v = {}; const read = () => document.querySelectorAll('#dialog-body [data-rf]').forEach((e) => { v[e.dataset.rf] = e.value; }); read();
    const body = document.querySelector('#dialog-body'); body.addEventListener('input', read); const r = await pr; body.removeEventListener('input', read);
    if (r !== 'ok') return;
    const fs = Number(v.fs); if (!(fs >= 8000 && fs <= 768000)) { ctx.toast('サンプリング周波数は 8000〜768000 で入れてください', true); return; }
    ctx.mutate((q) => { q.board.radio = { fs, slot: Number(v.slot), stations: v.stations.trim() }; }, 'radio'); run('rf');
  }

  /** 帯域ごとの絵: 横 = 周波数、縦 = アンテナの線に乗る強さ（点線 = 受信できる弱さの目安） */
  function bandPic(b) {
    const W = 320, top = 60, low = -40, x = (f) => (((f - b.lo) / (b.hi - b.lo)) * W).toFixed(1), y = (v) => (72 - Math.max(0, Math.min(1, (dBuV(v) - low) / (top - low))) * 66).toFixed(1);
    const l = b.rows.filter((r) => r.v != null), col = ['#ffd43b', '#4dabf7', '#ff8787', '#63e6be', '#b197fc'];
    const mark = (r, i) => (r.data ? `<path d="M0 ${y(r.v)}H${W}" stroke="${col[i % 5]}" opacity=".5"/>` : r.tol ? `<rect x="${x(Math.max(b.lo, r.f - r.w))}" y="${y(r.v)}" width="${Math.max(2, x(Math.min(b.hi, r.f + r.w)) - x(Math.max(b.lo, r.f - r.w)))}" height="${(72 - y(r.v)).toFixed(1)}" fill="${col[i % 5]}" opacity=".3"/>` : `<path d="${r.freqs.map(([f, v]) => `M${x(f)} 72V${y(v)}`).join('')}" stroke="${col[i % 5]}"/>`);
    const un = b.rows.filter((r) => r.unknown).flatMap((r) => r.freqs.map(([f]) => `<path d="M${x(f)} 72V6" stroke="var(--fg2)" stroke-dasharray="2 3"/>`)).join(''), fq = (f) => (f >= 1e6 ? `${+(f / 1e6).toFixed(1)}MHz` : `${Math.round(f / 1e3)}kHz`), uv = (v) => (v == null ? '強さ不明' : `${dBuV(v).toFixed(0)}dBµV`);
    return `<figure class="rf-band"><figcaption><b>${esc(b.name)}</b> ${fq(b.lo)}〜${fq(b.hi)}</figcaption><svg viewBox="0 0 ${W} 74" role="img" aria-label="${esc(b.name)} に入るクロックの倍音">${l.slice(0, 5).map(mark).reverse().join('')}${un}<path d="M0 ${y(b.sens)}H${W}" stroke="var(--fg)" stroke-dasharray="5 4"/></svg>
      <ul>${l.slice(0, 5).map((r, i) => `<li><i style="background:${col[i % 5]}"></i>${esc(r.name)} <b>${uv(r.v)}</b></li>`).join('')}</ul></figure>`;
  }
  function radioTables(r) {
    if (!r.verdict) return '';
    const v = r.verdict, row = (ok, t, d) => `<li class="chain ${ok ? 'ok' : 'warning'}"><div>${ok ? '<span class="ok">✓</span>' : '<b class="warn">!</b>'} <b>${t}</b></div><small>${d}</small></li>`;
    return `<ul class="chains">${row(v.toAudio === 'ok', 'ラジオ → 音楽', !r.laid ? '配線が無いので計算していません' : v.toAudio === 'ok' ? `受信 IC は電波を出さず、ラジオの線から音声の線に乗る量も小さい（最大 ${+(v.toAudioV * 1e3).toPrecision(2)}mV。どれも耳に聞こえない高い周波数）` : '音声の線に乗る量が大きい所があります')}
      ${row(!v.toRadio.length, '音楽のクロックなど → ラジオ', !r.laid ? '重なる周波数だけを見ています' : v.toRadio.length ? `弱い局で雑音になり得ます: ${v.toRadio.map(esc).join('・')}` : 'アンテナの線に乗る量は、受信できる弱さより小さい')}</ul>
      ${r.stations.length ? `<table class="rf-st"><tr><th>聞く局</th><th>乗る雑音</th><th>要る受信の強さ</th></tr>${r.stations.map((s) => `<tr class="${s.status}"><td>${esc(s.text)}</td><td>${dBuV(s.v) < -20 ? 'ごく小さい' : `${dBuV(s.v).toFixed(0)}dBµV`}${s.unknown ? '＋強さ不明' : ''}</td><td>${Math.max(0, s.need)}dBµV 以上</td></tr>`).join('')}</table>` : '<p class="note">つまみのボタンで聞く局を登録すると、局ごとに調べます。</p>'}
      <details open><summary>帯域ごとの倍音（点線は受信できる弱さの目安）</summary>${r.bands.map(bandPic).join('')}</details>`;
  }

  function summaryCard(kind, title) {
    const p = ctx.getProject();
    const r = p.checks?.[kind];
    const s = status(kind);
    const badge = s === 'none' ? '<span class="badge planned">未実行</span>'
      : s === 'stale' ? '<span class="badge partial">古い結果</span>'
      : r.summary.errors ? `<span class="badge err">エラー ${r.summary.errors}</span>` : '<span class="badge ready">エラーなし</span>';
    const meta = r ? `<small>${esc(ctx.fmtTime(r.ranAt))} 実行・エラー ${r.summary.errors}・警告 ${r.summary.warnings}${s === 'stale' ? '<br><b class="warn">実行後に変更されています。もう一度実行してください</b>' : ''}</small>` : '';
    return `<div class="check-card${st.tab === kind ? ' on' : ''}" data-tab="${kind}">
      <div class="check-card-main"><b>${title}</b> ${badge}${meta}</div>
      <div class="check-card-actions">${kind === 'drc' ? iconBtn('data-rules', 'sliders', 'DRC のルール') + iconBtn('data-current', 'bolt', '電流と配線幅') : ''}${kind === 'ib' ? iconBtn('data-ib-add', 'plus', '基板を取り込む') + iconBtn('data-ib-links', 'link', 'つなぎ方') : ''}${kind === 'rf' ? iconBtn('data-radio', 'sliders', '聞く局とクロックの設定') : ''}${iconBtn(`data-run="${kind}"`, r ? 'sync' : 'play', `${title} を${r ? '再実行' : '実行'}`, { cls: 'btn primary' })}</div>
    </div>`;
  }

  function issueList(r) {
    const s = status(st.tab);
    const list = r.issues.filter((i) => st.filter === 'all' || i.level === st.filter);
    const where = ['drc', 'rf'].includes(st.tab) ? 'PCB' : '回路図';
    const items = list.map((i, k) => `<li class="issue ${i.level}">
        <span class="lv">${i.level === 'error' ? '✕' : i.level === 'info' ? 'i' : '!'}</span>
        <span class="msg">${esc(i.message)}</span>
        ${i.at && s !== 'stale' ? `<button class="btn small-btn" data-jump="${r.issues.indexOf(i)}" aria-label="${where}で表示">表示</button>` : ''}
      </li>`).join('');
    const filt = (v, l, n) => `<button class="chip${st.filter === v ? ' on' : ''}" data-filter="${v}">${l} ${n}</button>`;
    return `<div class="chips">${filt('all', 'すべて', r.issues.length)}${filt('error', 'エラー', r.summary.errors)}${filt('warning', '警告', r.summary.warnings)}${r.summary.infos != null ? filt('info', 'お知らせ', r.summary.infos) : ''}</div>` +
      (list.length ? `<ul class="issues">${items}</ul>` : `<p class="ok">✓ ${st.filter === 'all' ? '指摘はありません' : '該当なし'}（下の「検査した項目」の範囲で）</p>`);
  }

  /** 信号経路の一覧（入口 → 出口） */
  function chainList(r) {
    const mark = { ok: '<span class="ok">✓</span>', warning: '<b class="warn">!</b>', error: '<b class="err">✕</b>' };
    return `<ul class="chains">${r.chains.map((c) => `<li class="chain ${c.status}"><div>${mark[c.status] || ''} <b>${esc(c.title)}</b></div><small>${c.path.map(esc).join(' → ')}</small></li>`).join('') || '<li>音声・USB の信号が見つかりません</li>'}</ul>`;
  }

  function coverage(r) {
    const checked = r.checked.map((c) => `<li><span>${c.count ? `<b class="${r.issues.some((i) => i.rule === c.id && i.level === 'error') ? 'err' : 'warn'}">${c.count}件</b>` : '<span class="ok">✓</span>'}</span>${esc(c.label)}</li>`).join('');
    const un = r.unchecked.map((u) => `<li>${esc(u)}</li>`).join('');
    const rules = st.tab === 'drc' && r.rules ? `<details><summary>使ったルール値</summary><ul class="cover">${Object.keys(r.rules).map((k) => `<li><span>${r.rules[k]}${ruleUnit(k) || '本'}</span>${esc(RULE_LABELS[k] || k)}</li>`).join('')}</ul></details>` : '';
    return `<details open><summary>検査した項目（${r.checked.length}）</summary><ul class="cover">${checked}</ul></details>
      <details open><summary>検査していない項目（${r.unchecked.length}）</summary><ul class="uncovered">${un}</ul></details>${rules}`;
  }

  // ---------- 基板どうしの接続 ----------
  const IB = (p) => p.interboard || { boards: [], links: [] };
  const mutIB = (fn, reason) => ctx.mutate((q) => { q.interboard = { boards: [...(q.interboard?.boards || [])], links: [...(q.interboard?.links || [])] }; fn(q.interboard); }, reason);

  function boardList() {
    const ib = IB(ctx.getProject());
    if (!ib.boards.length) return '<p class="note">つなぐ基板がまだありません。「基板を取り込む」で、保存してあるプロジェクトか KiCad のファイルから配線を取り込みます。</p>';
    return `<ul class="ib-boards">${ib.boards.map((b) => `<li><b>${esc(b.name)}</b> <small>${b.source === 'kicad' ? 'KiCad' : 'プロジェクト'}・${esc(ctx.fmtTime(Date.parse(b.takenAt)))} 取り込み・コネクタ ${b.connectors.filter((c) => c.connector).length}</small>
      ${b.source === 'project' && b.sourceId ? `<button class="btn small-btn" data-ib-refresh="${esc(b.id)}">取り込み直す</button>` : ''}<button class="btn small-btn" data-ib-remove="${esc(b.id)}">外す</button></li>`).join('')}</ul>`;
  }

  function linkTables(r) {
    const mark = { ok: '<span class="ok">✓</span>', info: '<span>i</span>', warning: '<b class="warn">!</b>', error: '<b class="err">✕</b>' };
    const net = (x) => (x.net ? esc(x.net) : '<small class="muted">未接続</small>');
    return r.links.map((L) => `<details open class="ib-link"><summary>${esc(L.label)}（${{ straight: '1↔1', reverse: '1↔N（反転）', custom: '指定' }[L.map] || L.map}）</summary>
      <table class="bom ib-table"><thead><tr><th></th><th>ピン</th><th>ネット</th><th>ピン</th><th>ネット</th></tr></thead><tbody>
      ${L.rows.map((row) => `<tr class="${row.level === 'error' ? 'row-ng' : ''}" title="${esc(row.notes.join(' / '))}"><td>${mark[row.level] || ''}</td><td>${esc(row.a.num)}${row.a.name && row.a.name !== row.a.num ? ` <small>${esc(row.a.name)}</small>` : ''}</td><td>${net(row.a)}</td><td>${esc(row.b.num)}${row.b.name && row.b.name !== row.b.num ? ` <small>${esc(row.b.name)}</small>` : ''}</td><td>${net(row.b)}</td></tr>`).join('')}
      </tbody></table></details>`).join('');
  }

  async function importBoard() {
    const p = ctx.getProject();
    const list = (await ctx.listProjects()).filter((x) => x.id !== p.id);
    const opts = list.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
    const r = await ctx.ask('つなぐ基板を取り込む', `<p class="note">ケーブル・コネクタでこの基板とつなぐ基板の配線（部品とネット）を取り込みます。取り込んだ後で元を直したら「取り込み直す」を押してください。</p>
      ${list.length ? `<label class="field"><span>保存してあるプロジェクト</span><select data-ib-proj>${opts}</select></label>` : '<p class="note">ほかのプロジェクトがありません。</p>'}`,
    [{ label: 'キャンセル', value: '' }, { label: 'KiCad のファイルから', value: 'kicad' }, ...(list.length ? [{ label: '取り込む', value: 'proj', cls: 'primary' }] : [])]);
    let snap = null;
    if (r === 'proj') {
      const id = document.querySelector('#dialog-body [data-ib-proj]')?.value || list[0]?.id;
      const src = await ctx.loadProject(id);
      if (!src) throw new Error('プロジェクトを読み込めませんでした');
      snap = boardSnapshot(src, { name: src.name, source: 'project', sourceId: src.id });
    } else if (r === 'kicad') {
      const files = await ctx.pickFiles();
      if (!files.length) return;
      const src = await ctx.importKicad(files);
      snap = boardSnapshot(src, { name: src.name, source: 'kicad' });
    } else return;
    mutIB((ib) => { ib.boards.push(snap); }, '基板を取り込む');
    st.tab = 'ib';
    ctx.toast(`「${snap.name}」を取り込みました（コネクタ ${snap.connectors.filter((c) => c.connector).length}）。「つなぎ方」でコネクタどうしをつないでください`);
    render();
  }

  async function refreshBoard(id) {
    const b = IB(ctx.getProject()).boards.find((x) => x.id === id);
    const src = b?.sourceId && await ctx.loadProject(b.sourceId);
    if (!src) { ctx.toast('元のプロジェクトが見つかりません（削除された？）', true); return; }
    const snap = { ...boardSnapshot(src, { name: src.name, source: 'project', sourceId: src.id }), id: b.id };
    mutIB((ib) => { ib.boards = ib.boards.map((x) => (x.id === id ? snap : x)); }, '基板を取り込み直す');
    ctx.toast(`「${snap.name}」を取り込み直しました`);
    render();
  }

  function removeBoard(id) {
    mutIB((ib) => { ib.boards = ib.boards.filter((x) => x.id !== id); ib.links = ib.links.filter((L) => L.a.board !== id && L.b.board !== id); }, '取り込んだ基板を外す');
    render();
  }

  async function editLinks() {
    const p = ctx.getProject();
    const ib = IB(p);
    if (!ib.boards.length) { ctx.toast('先に「基板を取り込む」でつなぐ基板を取り込んでください', true); return; }
    const self = boardSnapshot(p, { name: `${p.name}（この基板）` });
    const boards = [['self', self], ...ib.boards.map((b) => [b.id, b])];
    const boardOpts = (sel) => boards.map(([id, b]) => `<option value="${esc(id)}"${id === sel ? ' selected' : ''}>${esc(b.name)}</option>`).join('');
    const connOpts = (bid) => { const b = boards.find(([id]) => id === bid)?.[1]; const cs = [...(b?.connectors || [])].sort((x, y) => Number(y.connector) - Number(x.connector) || x.ref.localeCompare(y.ref, 'en', { numeric: true })); return cs.map((c) => `<option value="${esc(c.ref)}">${esc(c.ref)} ${esc(c.value)}（${c.pins.length} ピン）${c.connector ? '' : '・部品'}</option>`).join(''); };
    const name = (bid) => boards.find(([id]) => id === bid)?.[1].name || '（無い基板）';
    const existing = ib.links.map((L) => `<li>${esc(name(L.a.board))} ${esc(L.a.ref)} ⇔ ${esc(name(L.b.board))} ${esc(L.b.ref)}（${{ straight: '1↔1', reverse: '反転', custom: esc(L.custom || '') }[L.map]}） <button class="btn small-btn" data-del-link="${esc(L.id)}">削除</button></li>`).join('');
    const pr = ctx.ask('コネクタどうしのつなぎ方', `<ul class="ib-boards">${existing || '<li class="note">まだありません</li>'}</ul>
      <p class="note">追加: どの基板のどのコネクタと、どの基板のどのコネクタを、どうつなぐか。ストレートのケーブルは 1↔1、フラットケーブルを裏返す・向かい合わせのコネクタは反転（1↔N）、それ以外は「1:2, 2:1」のように書きます。</p>
      <div class="ib-link-form">
        <label class="field"><span>基板 A</span><select data-a-board>${boardOpts('self')}</select></label>
        <label class="field"><span>コネクタ A</span><select data-a-ref>${connOpts('self')}</select></label>
        <label class="field"><span>基板 B</span><select data-b-board>${boardOpts(ib.boards[0].id)}</select></label>
        <label class="field"><span>コネクタ B</span><select data-b-ref>${connOpts(ib.boards[0].id)}</select></label>
        <label class="field"><span>ピンの対応</span><select data-map><option value="straight">1↔1（ストレート）</option><option value="reverse">1↔N（反転）</option><option value="custom">指定する</option></select></label>
        <label class="field" data-custom-row hidden><span>指定（A:B）</span><input data-custom placeholder="1:2, 2:1, 3:3"></label>
      </div>`, [{ label: '閉じる', value: '' }, { label: '追加', value: 'add', cls: 'primary' }]);
    const body = document.querySelector('#dialog-body');
    const q = (k) => body.querySelector(k);
    q('[data-a-board]').onchange = (e) => { q('[data-a-ref]').innerHTML = connOpts(e.target.value); };
    q('[data-b-board]').onchange = (e) => { q('[data-b-ref]').innerHTML = connOpts(e.target.value); };
    q('[data-map]').onchange = (e) => { q('[data-custom-row]').hidden = e.target.value !== 'custom'; };
    let del = null;
    body.querySelectorAll('[data-del-link]').forEach((b) => { b.onclick = () => { del = b.dataset.delLink; document.querySelector('#dialog-actions button[value=""]')?.click(); }; });
    const vals = () => ({ a: { board: q('[data-a-board]').value, ref: q('[data-a-ref]').value }, b: { board: q('[data-b-board]').value, ref: q('[data-b-ref]').value }, map: q('[data-map]').value, custom: q('[data-custom]').value.trim() });
    let v = null;
    const form = body.querySelector('.ib-link-form');
    form.addEventListener('change', () => { v = vals(); });
    v = vals();
    const r = await pr;
    if (del) { mutIB((x) => { x.links = x.links.filter((L) => L.id !== del); }, 'つなぎ方を削除'); render(); return editLinks(); }
    if (r !== 'add') { render(); return; }
    if (!v.a.ref || !v.b.ref) { ctx.toast('コネクタを選んでください', true); return; }
    if (v.a.board === v.b.board && v.a.ref === v.b.ref) { ctx.toast('同じコネクタどうしはつなげません', true); return; }
    if (v.map === 'custom' && !/\d/.test(v.custom)) { ctx.toast('ピンの対応を「1:2, 2:1」のように書いてください', true); return; }
    mutIB((x) => { x.links.push({ id: `l_${Date.now().toString(36)}`, ...v }); }, 'つなぎ方を追加');
    st.tab = 'ib';
    run('ib', { quiet: true });
    return editLinks();
  }

  function render() {
    const p = ctx.getProject();
    if (!p) { ctx.root.innerHTML = ''; return; }
    const r = p.checks?.[st.tab];
    ctx.root.innerHTML = `<div class="check-wrap">
      <div class="check-all"><button type="button" class="btn primary" data-run-all${st.busy ? ' disabled' : ''}>${st.busy ? `${st.busy} を検査中…` : 'すべて検査'}</button></div>
      <div class="check-cards">${summaryCard('erc', 'ERC 回路図')}${summaryCard('drc', 'DRC 基板')}${summaryCard('sig', '信号経路')}${summaryCard('ib', '基板どうしの接続')}${summaryCard('rf', '電波の干渉')}</div>
      ${st.tab === 'ib' ? boardList() : ''}
      <h3>${NAMES[st.tab]} の結果</h3>
      ${r ? (st.tab === 'sig' ? chainList(r) : st.tab === 'ib' ? linkTables(r) : st.tab === 'rf' ? radioTables(r) : '') + issueList(r) + coverage(r) : `<p class="note">まだ実行していません。▶ で実行します。</p><p class="note">${DESC[st.tab]}</p>`}
    </div>`;
    ctx.root.querySelectorAll('[data-run]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); runUi([b.dataset.run]); }; });
    ctx.root.querySelector('[data-run-all]').onclick = () => runUi(Object.keys(NAMES));
    ctx.root.querySelector('[data-rules]')?.addEventListener('click', (e) => { e.stopPropagation(); editRules(); });
    ctx.root.querySelector('[data-radio]')?.addEventListener('click', (e) => { e.stopPropagation(); editRadio(); });
    ctx.root.querySelector('[data-current]')?.addEventListener('click', (e) => { e.stopPropagation(); editCurrent(); });
    ctx.root.querySelector('[data-ib-add]')?.addEventListener('click', (e) => { e.stopPropagation(); importBoard().catch((er) => ctx.toast(er.message || String(er), true)); });
    ctx.root.querySelector('[data-ib-links]')?.addEventListener('click', (e) => { e.stopPropagation(); editLinks(); });
    ctx.root.querySelectorAll('[data-ib-refresh]').forEach((b) => { b.onclick = () => refreshBoard(b.dataset.ibRefresh).catch((er) => ctx.toast(er.message || String(er), true)); });
    ctx.root.querySelectorAll('[data-ib-remove]').forEach((b) => { b.onclick = () => removeBoard(b.dataset.ibRemove); });
    ctx.root.querySelectorAll('[data-tab]').forEach((c) => { c.onclick = () => { st.tab = c.dataset.tab; st.filter = 'all'; render(); }; });
    ctx.root.querySelectorAll('[data-filter]').forEach((b) => { b.onclick = () => { st.filter = b.dataset.filter; render(); }; });
    ctx.root.querySelectorAll('[data-jump]').forEach((b) => {
      b.onclick = () => { const i = r.issues[Number(b.dataset.jump)]; ctx.jump(['drc', 'rf'].includes(st.tab) ? 'pcb' : 'schematic', i.at, i.message); };
    });
  }

  return {
    render,
    run,
    editRules,
    editCurrent,
    importBoard,
    editLinks,
    setTab(t) { st.tab = t; st.filter = 'all'; render(); },
    get tab() { return st.tab; },
  };
}
