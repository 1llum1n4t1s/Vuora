# メモ帳

[DESIGN.md](../../DESIGN.md) から分割した詳細です。

popup の 9 番目のタブ `memo`（`picker` と `settings` の間）は、1 つだけのメモを編集します。マスタートグルはなく常時利用できます。パスフレーズやロックはなく、常に開いたまま編集します。外部通信の例外番号は増やさず、同期はプライバシーポリシーの例外 4（設定同期）に含めます。

## 暗号（`src/lib/memo-crypto.js`、`globalThis.MemoCrypto`）

- 鍵は初回保存時に WebCrypto で生成するランダム 256bit の AES-GCM 鍵（DEK）です。鍵 ID は生成時のランダム 16 バイトの hex です。
- 暗号は AES-256-GCM、IV は毎回 96bit の乱数です。AAD は `vuora-memo/1/body/<keyId>/<rev>` で、鍵 ID と改訂番号を暗号文へ結び付け、差し替え・巻き戻しを復号失敗にします。
- 平文は `{"t":text}` を UTF-8 化し、256 バイト単位まで 0x00 で埋めてから暗号化します（長さの秘匿）。保存形式は `v:1` を持ちます。
- 取り込んだ鍵は `extractable:false` の `CryptoKey` として使います。鍵・平文はログ・エラーメッセージへ出しません。
- 本文の上限は、実際に保存する形（JSON エスケープ後の UTF-8、`storedBytes`）で 24,576 バイト（`LIMIT_BYTES`）です。改行・引用符などは 2 バイト以上に数えます。上限は同期の有無に関係なく同じです。超過は切り捨てず保存を拒否し、使用量とエラーを表示します。
- 公開 API は `generateKey` / `importKey` / `encrypt` / `decrypt` / `LIMIT_BYTES` / `splitChunks`（既定 7000 文字）/ `joinChunks` です。

## 端末内の保存（`src/background/memo-service.js`）

- local に `memoVault`（`{v, keyId, rev, stamp, iv, ct}`）と `memoKey`（`{keyId, raw}`）を保存します。鍵は暗号文と同じ端末内にあるため、この暗号化は保存データを平文で直接読めなくするためのもので、端末を操作できる人に対する保護ではありません。
- popup とは port `vuora-memo` で接続し、`SenderCheck.isFromPopup(port.sender)` で検証して、それ以外は切断します。popup から service worker へは `status`・`resolveConflict`（応答あり）と `edit`（応答なし）、service worker から popup へは `state`・`saved`・`saveError`（`tooLarge` / `io`）を送ります。`saved` と `saveError` は編集を送った popup だけに返し、ほかに開いている popup には新しい本文を `state` で送ります。
- 編集は元にした版（`baseId`）を添えて保存します。本文がまだ書けていないときや、入力中に自分の前の編集が保存されたときは、元になった保存済みの版（`rootId`）も添えます。保存済みの版が、その本文の元にした版のどれでもないときは、その版を `memoConflict` へ退避してから書きます（追記の直後や、popup を2つ開いているときに本文を失わないため）。
- 退避の破棄は、`state` の `conflictId` が今の退避と一致するときだけ消します（押すまでに増えた退避を消さないため）。
- 退避を本文へ追加するとき、合わせて上限を超えるなら失敗にします。本文が空の場合だけは、収まる先頭を本文へ移し、残りを退避に残します。
- `edit` は 1 秒のデバウンスで暗号化して保存し（改訂番号と更新印を進める）、port 切断時は即保存します。平文は `storage`・`sessionStorage`・ログに出しません。設定同期による popup 再読込後は、カーソル位置だけ `sessionStorage` から戻します。
- popup の textarea は、最初の正常な state を受け取るまで読み取り専用です。`status` が失敗したらエラーを表示し、間隔を空けた3回の再取得と欄の操作（フォーカス・クリック）でやり直します。
- service worker の停止で port が切れた後は、`memoVault` / `memoConflict` / `memoSyncStatus` の変更を `storage.onChanged` で受けたときだけ `status` を 1 件ずつ送って取り直します（切断直後に接続し直して service worker を起こし続けないため）。入力中の本文は上書きしません。
- popup の再読込（受信反映・言語切替・設定の読み込み）は `reloadPopup` を通します。本文がまだ保存できていない間（保存待ち・上限超過・保存失敗・送信失敗）は待ち、どのタブでも見える下端に 1 文を出して、未保存でなくなった時点で 1 回だけ再読込します。本文は控えません。設定の読み込みで待つときは、成功の表示をその場で出します。入力中に保管庫が読めなくなった場合は、本文を残してエラーだけを出します。
- 書込みに失敗した編集は service worker のメモリに古い順で残し、次の編集・切断・同期で古いものから書きます。同じ popup の続きの編集と、閉じた popup の未保存の本文を開き直して書いた続きは最後の1つにまとめ、別の popup の編集は上書きしません。未保存の本文には一時的な識別子を付け、`state` の `baseId` で返します。`state` の `unsaved`（`saving` / `failed`）は、本文がまだ書けていないことを示します。
- 保存済みの本文を復号できない（鍵が無い・鍵 ID 不一致・復号失敗）ときは、編集で上書きせず `saveError`（`io`）を返します。
- メモは設定バックアップ JSON に含めません（バックアップは許可リスト方式で、メモのキーを許可しません）。

## 同期（`src/background/memo-sync.js`）

設定同期が ON のとき、鍵と暗号文を `vuora.memo.v1.` 接頭辞で `storage.sync` に載せます（Google / Mozilla アカウントにアクセスできる人は復号可能）。競合時は負けた版を端末内の `memoConflict` に退避し、全文を失いません。詳細は [memo-sync.md](memo-sync.md) を参照してください。

## 状態キー

`memoVault`・`memoKey`・`_memoSyncState`・`memoSyncStatus`（`off` / `working` / `ready` / `error` / `quota`）・`memoConflict` は `StorageKeys`（`src/lib/actions-core.js`）の定義です。

## 検証

`test/memo-crypto.test.js`（AAD・改訂番号の改ざん、別鍵での復号失敗）、`test/memo-service.test.js`（平文が storage に現れない、popup 以外の接続拒否）、`test/memo-sync.test.js`（1 アップロード = `set` 1 回、古い更新印の無視、競合で全文が残る）、`test/popup-memo.test.js`（popup 側）。
