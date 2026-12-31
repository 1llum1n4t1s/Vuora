# サイト別・メディア機能のテストファイル

概要は [test-files.md](test-files.md)。

| ファイル | 担当 |
|---|---|
| `test/instagram-cleaner.test.js` / `instagram-video-controls.test.js` | Instagram のコメントと本文の分離・動画再生抑止と個別解除・リダイレクト通知・Space/repeat とシーク操作、OFF・context 失効時の復元 |
| `test/image-downloader.test.js` | TikTok の挿入先、共有コンテナ内の画像別ボタンの所有・URL・位置・撤去 |
| `test/x-media-expand.test.js` | X のメディア欄に複数枚の画像を並べる機能: ページ側リーダー（`x-media-grid-main.js`）の応答と拡大表示、`x-cleaner.js` の差し込み・警告付きの投稿の除外・URL の検証・撤去、メディア欄の縦横比の受け渡し（段の分け方と大きさは `test/actions-normalizers.test.js`） |
| `test/image-adjust.test.js` | 画像ガンマ補正・画像の回転（`image-adjust.js`）の対象の大きさ、背景で描く画像の扱い、保存と失敗時の巻き戻し、回転の復元と差し替え、チップの条件、OFF・context 失効での撤去 |
| `test/vitrina-checks` / `vitrina-compose` / `vitrina-config` / `vitrina-png`（`.test.js`） | `webstore/vitrina/lib/` の純粋関数: 画像の検査（フォント不一致・UI 欠け・寸法）、テンプレート差し込みとスライド本文、設定の検証と文言解決、PNG の RGB 変換と JPEG 寸法（差し込み値に別のプレースホルダーが含まれる場合の希望挙動は `it.skip` で記録） |
| `test/wikipedia-reader-layout` / `wikipedia-reader-parts` / `wikipedia-reader-render`（`.test.js`） | wikipedia-reader.js の新レイアウトの移設と復元、目次・参照プレビューなどの部品、render と後始末 |
| `test/wikipedia-reader-surfaces.test.js` | テーマと食い違う面の置換、省略した図表のボタン、サイトの明暗指定の同期、脚注カードのリンク組み直しと表示の譲り合い |
| `test/amazon-delivery-total` / `amazon-product-badges` / `x-tiktok-cleaner` / `x-tiktok-early` / `instagram-early` / `volume-booster-mes`（`.test.js`） | 定期おトク便の配送合計、ランキング移動と販売元バッジ、X・TikTok のクラス付与と pre クラス、X の返信の監視の開始と停止（返信の判定は `test/actions-normalizers.test.js`）、Instagram の先制リダイレクトと非表示、Firefox 専用 MediaElementSource 方式の音量ブースター |
| `test/google-photos-core` / `google-photos-api` / `google-photos-token-main` / `google-photos-cache` / `google-photos-cleanup`（`.test.js`） | Google フォトの整理: 応答の読み取りと組み分け・削除対象の決定 / 再試行・ページング・送信内容 / ページの値の受け渡し / 指紋の保存（アカウント別・寸法の照合・削除） / 確認前に送らないこと・途中停止・復元・絞り込みと一括選択・確認済みの組の保護と一括選択の取り消し・拡大表示での選択・期間の確認での除外・直前の移動の取り消し・結果の保持と確認前の読み直し・OFF 時の撤去。実ブラウザの流れは `scripts/verify-google-photos.js`（偽の応答を使い、実際のアカウントには触れない） |
| `test/image-downloader-source` / `image-downloader-host` / `image-downloader-download`（`.test.js`） | 対象にできる画像の判定（srcset の既知不具合は `it.skip` で記録）、画像とボタン挿入先の判定、ダウンロード処理 |
| `test/image-downloader-video.test.js` | X の動画の保存ボタン: 投稿者が許可した動画だけに出すこと、ページ側リーダーへの問い合わせ、MP4 の取得と失敗の通知 |
| `test/background-apply-settings` / `background-loupe-capture` / `background-messages` / `background-volume`（`.test.js`） | APPLY_SETTINGS とショートカット、ルーペの captureVisibleTab 中継、保存系メッセージの送信元・入力・世代検証、音量ブースター制御 |
