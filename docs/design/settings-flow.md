# 設定と DOM 機能のデータフロー

[DESIGN.md](../../DESIGN.md) から分割した詳細です。

```text
利用者
  → Popup
  → Background の APPLY_SETTINGS（同期世代の検証・部分更新）
  → chrome.storage.local
  → APPLY_*_CS 通知 / Content Script の storage.onChanged
  → DOM / CSS / video 要素へ適用
```

`APPLY_SETTINGS` は受理順に直列で保存し、`APPLY_*_CS` 通知は送るだけで応答を待ちません。ダイアログ表示中などで応答しないタブを待つと、以後の保存が止まるためです。

音量の詳細設定やルーペの倍率・サイズなどは popup が `SAVE_POPUP_STORAGE` で background へ渡し、保存キューを通して `storage.local` へ保存し、各設定の購読先へ反映します。

動画・画像の上のガンマスライダーは、操作中はそのフレームで試し、確定時に `VIDEO_GAMMA_SET_VALUE` / `IMAGE_GAMMA_SET_VALUE` で background へ渡します。全タブ共通の値をページ側の操作で書き換えないよう、信頼されたイベントだけを送り、background は content script からの要求でガンマ補正が ON のときだけ保存します。回転の角度は保存しません。後から足した `videoRotateEnabled` / `videoCropEnabled` / `videoToolsEnabled` / `imageGammaEnabled` / `imageGammaValue` / `imageRotateEnabled` / `googlePhotosCleanupEnabled` / `wikipediaEnabled` と `wikipediaAppearance` は、インストール・更新時に補完しません。後から更新した端末の補完値が新しい編集として同期され、他端末の ON や外観を消すためです。未設定は読み取り側が OFF / 既定値として扱います。

popup 側で保存を遅らせたり確認を挟んだりする操作は 2 つです。カラーピッカー履歴の全削除は、画面だけ先に空にして 5 秒の Undo 猶予を置き、猶予切れ・別カテゴリへの移動・色の追加・popup を閉じる操作のいずれかで background へ確定します。保留中に別の場所で履歴が変わった場合は削除を送りません（元に戻すと保存は行いません）。設定の読み込みは、解析と要約の確認を popup で終えてから `IMPORT_SETTINGS` を 1 回だけ送ります。いずれも既存の保存経路と世代検証は変わりません。画面側の詳細は [popup の画面構成](popup-layout.md)を参照してください。

設定名・既定値・storage 変換は `SettingsSchema`、メッセージ名は `Actions`、機能一覧は各 `FEATURES` 配列を正本にします。background は既存 storage と partial payload をマージして正規化し、content script は初期取得・メッセージ・`storage.onChanged` のいずれから更新されても同じ状態へ収束します。
