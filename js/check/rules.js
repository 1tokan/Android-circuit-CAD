// 設計ルール（DRC・ベタ塗り・製造データで共通）
// 既定値は JLCPCB の製造能力（2026-12-02 確認）。層数・銅厚・レジストの色で変わる値は projectBaseRules で切り替える。
// プロジェクトの board.rules には「利用者が変えた値」だけを入れる（既定値をコピーして持たない＝食い違いを作らない）。

// 出典: JLCPCB「PCB Manufacturing & Assembly Capabilities」（https://jlcpcb.com/capabilities/pcb-capabilities、2026-12-02 確認）
// 「JLC」と書いた値は同ページの値そのもの。「自前」は同ページに無いので Pocket EDA が決めた余裕の値

/** 1〜2層・外層 1oz の既定 */
const RULES_2L = {
  minTrackWidthMm: 0.10,       // JLC: 配線幅（1-2 層 1oz 0.10mm）
  minClearanceMm: 0.10,        // JLC: 配線の間隔（1-2 層 1oz 0.10mm）
  minPadClearanceMm: 0.10,     // JLC: パッド-配線（1oz 0.1mm。「できれば十分大きく」）
  minPadToPadMm: 0.15,         // JLC: パッド-パッド（異なるネット 0.15mm）
  boardEdgeClearanceMm: 0.2,   // JLC: 銅と外形（ルーター加工 0.2mm。V カットは 0.4mm）
  innerEdgeClearanceMm: 0.3,   // 自前: 内層の銅と外形（JLC に記載なし。2層では使わない）
  minViaDrillMm: 0.15,         // JLC: ビアの穴（最小 0.15mm）
  minViaDiameterMm: 0.25,      // JLC: ビアの外径（最小 0.25mm）
  minViaAnnularMm: 0.05,       // JLC: ビアの外径は穴より 0.1mm 以上大きく（ランド片側 0.05mm）
  stdViaDrillMm: 0.3,          // JLC: 穴 0.1・0.15mm、または穴 0.2・0.25mm で外径 0.45mm 未満は追加料金 → 追加料金なしは穴 0.3mm 以上か外径 0.45mm 以上
  stdViaDiameterMm: 0.45,
  minAnnularRingMm: 0.18,      // JLC: スルーホールのランド（2 層 1oz の最小 0.18mm。推奨 0.25mm）
  minPthDrillMm: 0.15,         // JLC: 穴の最小（2 層以上 0.15mm。0.1mm は割高）
  maxDrillMm: 6.3,             // JLC: 穴の最大 6.3mm（それ以上はルーター加工）
  minHoleToHoleMm: 0.45,       // JLC: パッドの穴どうし 0.45mm（穴の縁から縁）
  minSameNetHoleMm: 0.2,       // JLC: ビアの穴どうし 0.2mm（ネットによらず）
  minNpthToCopperMm: 0.2,      // JLC: 非メッキ穴と配線 0.2mm
  minSilkToPadMm: 0.15,        // JLC: シルクとパッド 0.15mm
  minSilkWidthMm: 0.15,        // JLC: シルクの線幅 0.15mm
  minSilkTextHeightMm: 1.0,    // JLC: シルク文字の高さ 1.0mm
  maskExpansionMm: 0,          // JLC: レジストの開口はパッドと 1:1
  minMaskBridgeMm: 0.10,       // JLC: レジストのブリッジ（1oz 緑・赤・黄・青・紫 0.10mm、黒・白 0.13mm、2oz 0.20mm）
  minThermalSpokes: 2,         // 自前: サーマルでベタにつなぐパッドのスポークの最小本数（KiCad の既定と同じ）
};

/** 4・6層・外層 1oz の既定（JLC: 配線と間隔 0.09mm、ランド 0.15mm（推奨 0.20mm））。内層は外形から離す（自前） */
const RULES_ML = {
  ...RULES_2L,
  minTrackWidthMm: 0.09,
  minClearanceMm: 0.09,
  minAnnularRingMm: 0.15,
  innerEdgeClearanceMm: 0.4,
};

/** 層数に応じた既定のルール（外層 1oz） */
export function baseRules(layers = 2) {
  return { ...(layers >= 4 ? RULES_ML : RULES_2L) };
}

/**
 * 製造仕様（外層の銅厚・レジストの色）まで入れた既定（JLC の値）
 *  - 外層 2oz: 配線と間隔 1-2 層 0.16mm・多層 0.15mm、ランド 0.254mm、レジストのブリッジ 0.20mm
 *  - レジストが黒・白: ブリッジ 0.13mm
 */
export function projectBaseRules(project) {
  const r = baseRules(layerCount(project));
  const fab = project?.board?.fab || {};
  if (Number(fab.outerCopperOz) >= 2) {
    const w = layerCount(project) >= 4 ? 0.15 : 0.16;
    Object.assign(r, { minTrackWidthMm: w, minClearanceMm: w, minAnnularRingMm: 0.254, minMaskBridgeMm: 0.2 });
  } else if (fab.maskColor === 'black' || fab.maskColor === 'white') r.minMaskBridgeMm = 0.13;
  return r;
}

/** 2層の既定（後方互換のための名前。層数が分かるところでは baseRules を使う） */
export const DRC_DEFAULTS = Object.freeze({ ...RULES_2L });

/** プロジェクトの層数（PCB 設定が持つ） */
export function layerCount(project) {
  return project?.pcb?.settings?.layers || 2;
}

/** プロジェクトの実効ルール = 層数の既定 ＋ 利用者が変えた値 */
export function drcRules(project) {
  return { ...projectBaseRules(project), ...(project?.board?.rules || {}) };
}

/** ルールの一部を既定値で補う（層数が分からないとき） */
export function withDefaults(rules = {}) {
  return { ...RULES_2L, ...rules };
}

/**
 * 自動配線・スティッチングで使う間隔（検査の最小値より広め）
 * JLCPCB は「パッド-配線 0.1mm は最小。できれば十分大きく」としているので、自動で引く配線は 0.127mm（4・6 層は 0.09mm）・パッドから 0.2mm・
 * 穴どうし 0.5mm（ビアどうし 0.254mm）・非メッキ穴から 0.254mm・外形から 0.3mm を下限にして、製造の余裕を残す。利用者がルールを広げればそちらを使う
 */
export function routeRules(rules, layers = 2) {
  return {
    ...rules,
    minClearanceMm: Math.max(rules.minClearanceMm, layers >= 4 ? 0.09 : 0.127),
    minPadClearanceMm: Math.max(rules.minPadClearanceMm, 0.2),
    minHoleToHoleMm: Math.max(rules.minHoleToHoleMm, 0.5),
    minNpthToCopperMm: Math.max(rules.minNpthToCopperMm, 0.254),
    boardEdgeClearanceMm: Math.max(rules.boardEdgeClearanceMm, 0.3),
    minSameNetHoleMm: Math.max(rules.minSameNetHoleMm, 0.254),
  };
}
