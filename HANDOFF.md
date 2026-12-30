# HANDOFF — Pocket EDA（2026-12-30、0.33.0）

「pocketEDAの続き」で始めるときは、このファイルと CLAUDE.md だけ読む（README・registry.js・サンプル JSON は必要な行だけ `grep`）。
最初の返答は「現状・今回やること・完了条件」を 3 行で示し、利用者の指示が無ければ「次の一手」の 1 から始める。

## 現状
- 0.33.0: コピー・貼り付け、ネットの強調、層の表示、全体の保存、測る、探す、図面（PDF・PNG）、整列、複数シート（README の「0.33.0」）。計算は全シートを 1 枚に並べた flatSheet を見る（sheets[0] を直接見ない）。枝 features-20261230（handoff-20261230 も同じ。main には未マージ）。APK は配布済み。エミュレータ試験は API 30・34・35 とも通った回があるが、34・35 は戻るキーが届かない失敗がときどき出る（0.32.0 でも同じ。エミュレータ側）
- 0.32.0: 利用者のログから見つけた不具合の修正と整理（一覧は README の「0.32.0」）。DRC の打ち切りの数え落とし、検査で保存履歴が押し出される、信号経路の古い判定、復元後の元に戻す、動かして試すの 3 件、「すべて検査」、一覧の検索・まとめて削除、前の版のサンプルの警告（app.js の sampleIsOld、project.sample）。APK は配布済み。実機テストは API 30・34・35 とも 1 回目で成功
- 0.31.0: 「JLCPCB 用に保存」（js/output/view.js の exportJlc、js/app.js の save。端末の「ダウンロード」へ直接・英数字の名前 = util.js の fabFileBase）。電波の干渉の基準面に裏面・内層の GND（radio.js の gndCover）。ファームの静かなモードは 1tokan/mini-usb-dac の枝 quiet-radio。枝は kicad-pads-20261226 → jlc-save-20261226（handoff-20261226 も同じ）、main にマージ済み。APK は配布済み。実機テストは API 30・34・35 とも成功（1 回目は時間切れで失敗、再実行で成功）
- 0.30.0: 斜め（pad.rot）・特殊形状・台形・角落とし・穴からずれた銅のパッド（shape 'poly'・pad.ring。形は js/pcb/padring.js、向きと大きさは geom2d.js の padPoint・padBox・padReach・padExit）。画面・Gerber（FreePoly マクロ）・ベタ・DRC・自動配線・KiCad への書き戻しに使う。照合: KiCad 7 のデモ 14 件＋tests/fixtures/pad-shapes で銅の形（`node tests/tools/pad-shape-verify.mjs`）、Gerber の絵、DRC の間隔が一致。塗り直しのスポークの向き（円のアンカーは KiCad では 45°）と、ずれた銅でのスポークの位置は KiCad と違う。main にマージ済み。APK は配布済み。実機テスト: 試行 3 で API 30・34・35 とも成功（試行 1・2 は毎回違う項目が 2 件ずつ失敗 = 共有シート・戻るボタン・KiCanvas の時間切れ。試験の不安定さとみられるが、原因は未調査）
- 0.29.0: KiCad の長方形でない外形・切り抜き（outline.type 'poly'。形は model.js の `boardShape`）、反対面のパッド（pad.opp）、禁止領域（pcb.keepouts・fpDef.keepouts、`boardKeepouts`、DRC の keepout_area）。KiCad 7.0.11 と照合済み（tests/fixtures の outline-cutout・keepout）。StickHub の GND の残りの差は、縁の間隔（KiCad 側 0、こちらは最小 0.5mm）が主で、残り 16〜26mm² は未調査。APK は配布済み。実機テスト: API 30・35 は成功、API 34 は 3 回とも失敗（戻るボタン・Gerber ZIP の保存。落ちる項目は毎回少し違い、0.28.2 は API 34 が成功していたので、エミュレータのせいとは言い切れない）
- main = 0.28.1（mini USB DAC を発注版に差し替え = DAC PCM5100A・R12・R17・C29/C30、CPL の QFN の回転補正を 90° → 270°）。0.28.0（検査タブに「電波の干渉」= js/check/radio.js。結合は桁の見当で、実機の測定とは未照合）。0.27.0（USB の 5V をノイズ込みの直流に: js/sim/noise.js。測定値は出典つき。スマホの実測は 1 台だけなので、利用者が測ったら PROFILES.phone を直す）。0.26.0（画面の整理: ボタンは js/ui/icons.js の絵＋aria-label、長押しで名前。下のツールは回路図・PCB だけ。サンプル mini USB DAC を追加 = 1tokan/mini-usb-dac の docs/pocketeda-sim/*.json の写し。向こうを直したら上書きし tests/e2e-sample.mjs の期待値を直す）。0.25.0（ベタの優先度: 塗り直し・接続・DRC・KiCad 書き出し）。0.24.0（電圧ロス・電源ノイズの審査: js/sim/supply.js）。0.23.0（信号ごとに見る出力 `sim.review.pairs`・動かす信号 `sim.review.play`。使う例は 1tokan/mini-usb-dac の build/pocketeda_sim.mjs）。0.22.0（入力の場所を指定する審査: js/sim/review.js）。0.21.0（実行ログ: js/sim/benchlog.js）。0.20.0（回路を動かして試す: js/sim/live.js・bench.js・benchview.js。例を足すなら EXAMPLES に。残り: IC のモデル、描いた図を新しいプロジェクトにする、リレーの接点の連動）
- 動く: 回路図 → PCB → 自動配線 → ERC/DRC → Gerber/BOM/CPL、KiCad 書き出し、Claude での回路設計、3D、在庫確認、信号経路・基板どうしの接続の審査
- 一部だけ（registry.js の status: partial）: `sim`（LTspice 互換のシミュレーション）、`kicadin`（KiCad 読み込み）。できないことは各 note に書いてある
- サンプル USB DAC アンプ（60×34mm・4 層）: ERC・DRC・KiCad 7.0.11 の DRC とも誤り 0（0.16.0 の出荷時の記録）

## 決定事項
- 守ること・モデルの使い分け・試験の順・出荷の手順は CLAUDE.md。未実装を完成扱いしない、LCSC に無い部品は使わない
- サンプルのヘッドホンアンプは PAM8908JER（TPA6132A2 が在庫切れのため）。再生帯域は 20Hz〜20kHz
- 検査の既定値は JLCPCB の製造能力（js/check/rules.js）。自動配線は余裕を持たせた `routeRules`
- KiCad から読んだ基板は、形を変えるまで KiCad の塗りで調べる（`kicadFillKey`）

## 次の一手（上から）
1. （0.30.0 で KiCad 読み込みの形は完了。残りは小さい: 離れた銅のある特殊形状、楕円の非メッキ穴、スポークの向きの読み込み。外形・禁止領域・特殊形状をアプリで描く機能は無い）
2. 大きな基板の DRC: ベタの塗り直しが遅い（KiCad デモ video で約 50 秒、うち約 40 秒が js/pcb/zonefill.js の多角形の計算。塗り直しが無ければ約 8 秒）
3. 基板どうしの審査の残り: 電圧レベル・電流とコネクタの定格・差動（js/check/interboard.js）
4. シミュレータの残り（js/sim/。一覧は registry.js の `sim` の note の「未実装」）: 損失のある線路 O・U、SAMPLEHOLD・COUNTER などの A 素子、非線形の L（Flux・Chan）、IGBT。.asc を Pocket EDA の回路図にする変換は js/sim/asc.js を土台に。極零・感度は LTspice に無いので対象外

## 利用者の返事待ち
- mini-usb-dac は発注データを渡した（main にマージ済み）。利用者の端末のログでは、20:52〜20:54 に**修正前の古いサンプル**（部品 55・PCM5102A）から書き出していた。注意は伝えた。発注したかは返事待ち
- docs/SIM_TEST.md の手順での実機確認の結果
- スピーカー（MAX98357A）の帯域制限をどうするか。ファームウェア（未実装）か出口の LC フィルタか。LC は基板が大きくなり DF 40 の要件とぶつかる
- elegiant-audio（KiCad）の設計の問題を伝え済み: 重なったビア 2 か所（USB_DM・GND）、U10-8・U10-9 と GND の間隔 0.099mm

## 環境の注意
- E2E はサーバー無しで `SERVE=route node tests/e2e-xxx.mjs`
- jlcsearch はシェルから届かない。`gh pr`・`gh issue` は不可（`gh api repos/…` を使う）
- 実機テストは API 34 が不安定。ship.sh が 1 回だけ再実行する
- LTspice との照合: `node tests/tools/sim-ngspice-lt.mjs`、`node tests/tools/asc-verify.mjs <フォルダ>`（組は github の nunobrum/spicelib の examples/testfiles）。LTspice の実物の波形とは比べていない
- 版ごとの経緯: https://claude.ai/artifact/G5DQrYDukJjYSQPjXi27qm （普段は読まない。「push 待ち」の記述は古く、実際は済み）
