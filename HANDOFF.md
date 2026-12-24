# HANDOFF — Pocket EDA（2026-12-24、0.16.0 / build 44）

「pocketEDAの続き」で始めるときは、このファイルと CLAUDE.md だけ読む（README・registry.js・サンプル JSON は必要な行だけ `grep`）。
最初の返答は「現状・今回やること・完了条件」を 3 行で示し、利用者の指示が無ければ「次の一手」の 1 から始める。

## 現状
- main = 0.16.0（135285b）。CI（APK・実機テスト API 30/34/35）成功、APK は apk ブランチ。単体テスト 228 件成功（2026-12-24 に確認）
- 動く: 回路図 → PCB → 自動配線 → ERC/DRC → Gerber/BOM/CPL、KiCad 書き出し、Claude での回路設計、3D、在庫確認、信号経路・基板どうしの接続の審査
- 一部だけ（registry.js の status: partial）: `sim`（LTspice 互換のシミュレーション）、`kicadin`（KiCad 読み込み）。できないことは各 note に書いてある
- サンプル USB DAC アンプ（60×34mm・4 層）: ERC・DRC・KiCad 7.0.11 の DRC とも誤り 0（0.16.0 の出荷時の記録）

## 決定事項
- 守ること・モデルの使い分け・試験の順・出荷の手順は CLAUDE.md。未実装を完成扱いしない、LCSC に無い部品は使わない
- サンプルのヘッドホンアンプは PAM8908JER（TPA6132A2 が在庫切れのため）。再生帯域は 20Hz〜20kHz
- 検査の既定値は JLCPCB の製造能力（js/check/rules.js）。自動配線は余裕を持たせた `routeRules`
- KiCad から読んだ基板は、形を変えるまで KiCad の塗りで調べる（`kicadFillKey`）

## 次の一手（上から）
1. KiCad 読み込みの残り: 塗り直しでベタの優先度を使う（値は js/io/kicad-pcb-read.js の `priority`、使う側は js/pcb/zonefill.js）→ 長方形でない外形・反対面の SMD パッド・禁止領域
   - 完了条件: tests/kicad-import.test.mjs に試験を足し、`node tests/tools/kicad-import-verify.mjs` で KiCad と照合、registry の note を直す
2. 大きな基板の DRC が遅い（KiCad デモ video で約 2 分半）: js/check/drc.js
3. 基板どうしの審査の残り: 電圧レベル・電流とコネクタの定格・差動（js/check/interboard.js）
4. シミュレータの残り: 極零・感度・1/f 雑音・JFET・伝送線路など（js/sim/）。.asc の読み込みは照合手段が無いので後回し

## 利用者の返事待ち
- docs/SIM_TEST.md の手順での実機確認の結果
- スピーカー（MAX98357A）の帯域制限をどうするか。ファームウェア（未実装）か出口の LC フィルタか。LC は基板が大きくなり DF 40 の要件とぶつかる
- elegiant-audio（KiCad）の設計の問題を伝え済み: 重なったビア 2 か所（USB_DM・GND）、U10-8・U10-9 と GND の間隔 0.099mm

## 環境の注意
- jlcsearch はシェルから届かない。`gh pr`・`gh issue` は不可（`gh api repos/…` を使う）
- 実機テストは API 34 が不安定。ship.sh が 1 回だけ再実行する
- このメモは枝 handoff-20261224 にだけある（main は 0.16.0 のまま）。次の作業はこの枝から続け、出荷のときに main へ入れる
- 版ごとの経緯: https://claude.ai/artifact/G5DQrYDukJjYSQPjXi27qm （普段は読まない。「push 待ち」の記述は古く、実際は済み）
