"use strict";

/**
 * 動画黒帯除去（ワイド表示）content script。
 *
 * 全 http(s) ページの全フレームに注入され、`<video>` 要素を拡大して
 * ウルトラワイド画面のレターボックス黒帯を除去する。
 *
 * **方式: モニターの縦横比だけ設定で受け取り、動画側の縦横比は要素ごとに自動検出**
 *   - 設定 (`videoFillTarget`) = ユーザーが選んだモニターのプリセット id（→ 目標縦横比）。
 *   - 各 `<video>` の intrinsic 縦横比 (videoWidth/videoHeight) を読み、
 *     `VideoFill.computeScale` で「その動画を目標縦横比いっぱいに収める倍率」を
 *     動画ごとに算出し、video-place.js へ渡して当てる。
 *   - 16:9 でも 21:9 シネマでも 4:3 でも、動画ごとに正しい倍率を出すので破綻しない。
 *   - 焼き込み黒帯（動画フレーム内に最初から入っている上下帯）は videoWidth/videoHeight に
 *     現れないため検出不能（どのツールでも同じ原理的限界）。
 *
 * 設計メモ:
 *   - `loadedmetadata` で intrinsic サイズ確定を待つ（videoWidth=0 の段階では計算不能）。
 *   - MutationObserver(subtree) で SPA / 遅延追加された video を追従。
 *   - iframe 内 `<video>`（YouTube 埋め込み等）も対象にするため manifest の all_frames は true。
 *   - 拡張リロード後の orphan 化を `chrome.runtime?.id` で検知し、observer 切断 + 復元する。
 *
 * 二重実行防止: `window.__cpaVideoFillRunning` フラグで同一フレーム内の重複起動を弾く。
 */

(() => {
  if (window.__cpaVideoFillRunning === true) return;
  window.__cpaVideoFillRunning = true;

  let enabled = false;
  let mode = VideoFill.DEFAULT_MODE;
  let targetAspect = VideoFill.targetAspect(VideoFill.DEFAULT_TARGET);

  let observer = null;
  /** observer コールバックの全 video 再走査を rAF で coalesce するためのハンドル (0 = 未予約)。
   *  CodeRabbit 4 巡目: all_frames:true + YouTube 等の高頻度 DOM 変更で mutation バッチごとに
   *  scanAndApply() を同期実行すると冗長なフル走査が積み重なる。detach の即時 revert は同期のまま、
   *  再適用だけ 1 フレームに 1 回へ間引く。observer は childList のみ監視で自前の style 書き込みは
   *  observe 対象外なので、disconnect→render→takeRecords→observe ガードは不要 (無限ループしない)。 */
  let scanRaf = 0;
  let orphaned = false;
  /** /rere C2-Critical1 修正: loadedmetadata listener の一括 abort 用 AbortController。
   *  活性化時だけ生成し、revertAll() 時に abort して全 listener を解除する。 */
  let metaListenerCtrl = null;
  /** loadedmetadata listener を attach 済みの video 集合 (二重登録防止)。
   *  Codex 4 巡目 P2 修正: 旧実装は DOM プロパティ `__cpaVfMetaAttached` で追跡していたが、
   *  revertAll() の abort で listener を全解除しても、detach 済み video のマーカーは
   *  `document.getElementsByTagName("video")` の走査外で取り残された。すると SPA がその video を
   *  reinsert + ユーザーが再 ON したとき、stale マーカーで ensureMetaListener が早期 return し、
   *  metadata 未ロードなら transform が永久に当たらなかった。WeakSet にして abort 時に
   *  破棄して次の活性化時に `new WeakSet()` を作れば、detach 済みも含めた全 video の追跡を O(1) で一括リセットでき、
   *  iterate 不可ゆえの取り残しが構造的に起きない (DOM プロパティ汚染も解消)。 */
  let metaAttached = null;

  function isActive() {
    return enabled === true;
  }

  function applyToVideo(v) {
    if (!v.isConnected) return;
    if (v.hasAttribute("data-cpa-game-crop")) {
      revertVideo(v);
      return;
    }
    globalThis.__cpaVideoPlace.set(v, "fill", VideoFill.computeScale(targetAspect, v.videoWidth, v.videoHeight, mode));
  }

  function revertVideo(v) {
    globalThis.__cpaVideoPlace.set(v, "fill", null);
  }

  function revertAll() {
    if (!metaListenerCtrl) return;
    const vids = document.getElementsByTagName("video");
    for (let i = 0; i < vids.length; i++) revertVideo(vids[i]);
    metaListenerCtrl.abort();
    metaListenerCtrl = null;
    metaAttached = null;
  }

  function ensureMetaListener(v) {
    if (metaAttached.has(v)) return;
    metaAttached.add(v);
    const reapply = () => {
      if (isActive()) applyToVideo(v);
    };
    v.addEventListener("loadedmetadata", reapply, { signal: metaListenerCtrl.signal });
    v.addEventListener("resize", reapply, { signal: metaListenerCtrl.signal });
    v.addEventListener("__cpa-game-crop-hold", reapply, { signal: metaListenerCtrl.signal });
    v.addEventListener("__cpa-game-crop-hold", () => {
      if (v.hasAttribute("data-cpa-game-crop")) revertVideo(v);
    }, { capture: true, signal: metaListenerCtrl.signal });
  }

  function scanAndApply() {
    const vids = document.getElementsByTagName("video");
    for (let i = 0; i < vids.length; i++) {
      ensureMetaListener(vids[i]);
      applyToVideo(vids[i]);
    }
  }

  function scheduleScan() {
    if (scanRaf !== 0) return;
    scanRaf = requestAnimationFrame(() => {
      scanRaf = 0;
      if (!chrome.runtime?.id) { teardownOrphan(); return; }
      if (isActive()) scanAndApply();
    });
  }

  /** 拡張の更新・無効化の後は変更通知が届かず、DOM も変わらないページでは気づけないため、
   *  補正中だけ利用者の操作とタブの切り替えで context 失効を確かめる（video-rotate.js と PATTERN SYNC）。 */
  const ORPHAN_PROBES = ["pointermove", "visibilitychange"];
  function probeOrphan() {
    if (!chrome.runtime?.id) teardownOrphan();
  }

  function ensureObserver() {
    if (observer) return;
    for (const type of ORPHAN_PROBES) document.addEventListener(type, probeOrphan, { capture: true, passive: true });
    observer = new MutationObserver((records) => {
      if (!chrome.runtime?.id) {
        teardownOrphan();
        return;
      }
      if (!isActive()) return;
      for (const rec of records) {
        for (const node of rec.removedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === "VIDEO") {
            if (!node.isConnected) revertVideo(node);
          } else if (typeof node.querySelectorAll === "function") {
            const inner = node.querySelectorAll("video");
            for (let i = 0; i < inner.length; i++) {
              if (!inner[i].isConnected) revertVideo(inner[i]);
            }
          }
        }
      }
      scheduleScan();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function disconnectObserver() {
    for (const type of ORPHAN_PROBES) document.removeEventListener(type, probeOrphan, true);
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (scanRaf !== 0) {
      cancelAnimationFrame(scanRaf);
      scanRaf = 0;
    }
  }

  function teardownOrphan() {
    if (orphaned) return;
    orphaned = true;
    disconnectObserver();
    revertAll();
  }

  function applyState() {
    if (isActive()) {
      if (!metaListenerCtrl) {
        metaListenerCtrl = new AbortController();
        metaAttached = new WeakSet();
      }
      scanAndApply();
      ensureObserver();
    } else {
      disconnectObserver();
      revertAll();
    }
  }

  const updatedSettings = new Set();

  function applyStoredSettings(s, initial = false) {
    if (StorageKeys.VIDEO_FILL_ENABLED in s && (!initial || !updatedSettings.has(StorageKeys.VIDEO_FILL_ENABLED))) {
      if (!initial) updatedSettings.add(StorageKeys.VIDEO_FILL_ENABLED);
      enabled = s[StorageKeys.VIDEO_FILL_ENABLED] === true;
    }
    if (StorageKeys.VIDEO_FILL_MODE in s && (!initial || !updatedSettings.has(StorageKeys.VIDEO_FILL_MODE))) {
      if (!initial) updatedSettings.add(StorageKeys.VIDEO_FILL_MODE);
      mode = VideoFill.normalizeMode(s[StorageKeys.VIDEO_FILL_MODE]);
    }
    if (StorageKeys.VIDEO_FILL_TARGET in s && (!initial || !updatedSettings.has(StorageKeys.VIDEO_FILL_TARGET))) {
      if (!initial) updatedSettings.add(StorageKeys.VIDEO_FILL_TARGET);
      targetAspect = VideoFill.targetAspect(VideoFill.normalizeTarget(s[StorageKeys.VIDEO_FILL_TARGET]));
    }
    applyState();
  }

  function readSettingsAndApply() {
    if (!chrome.runtime?.id) {
      teardownOrphan();
      return;
    }
    chrome.storage.local
      .get([StorageKeys.VIDEO_FILL_ENABLED, StorageKeys.VIDEO_FILL_MODE, StorageKeys.VIDEO_FILL_TARGET])
      .then((s) => {
        applyStoredSettings({
          [StorageKeys.VIDEO_FILL_ENABLED]: s[StorageKeys.VIDEO_FILL_ENABLED],
          [StorageKeys.VIDEO_FILL_MODE]: s[StorageKeys.VIDEO_FILL_MODE],
          [StorageKeys.VIDEO_FILL_TARGET]: s[StorageKeys.VIDEO_FILL_TARGET],
        }, true);
      })
      .catch(() => {});
  }

  chrome.runtime.onMessage.addListener((req, sender) => {
    if (!SenderCheck.isFromBackground(sender)) return;
    if (req?.action !== Actions.APPLY_VIDEO_FILL_CS) return;
    const d = req.data ?? {};
    const patch = {};
    if (typeof d.enabled === "boolean") patch[StorageKeys.VIDEO_FILL_ENABLED] = d.enabled;
    if (typeof d.mode === "string") patch[StorageKeys.VIDEO_FILL_MODE] = d.mode;
    if (typeof d.target === "string") patch[StorageKeys.VIDEO_FILL_TARGET] = d.target;
    applyStoredSettings(patch);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const patch = {};
    for (const key of [StorageKeys.VIDEO_FILL_ENABLED, StorageKeys.VIDEO_FILL_MODE, StorageKeys.VIDEO_FILL_TARGET]) {
      if (key in changes) patch[key] = changes[key].newValue;
    }
    if (Object.keys(patch).length) applyStoredSettings(patch);
  });

  window.addEventListener("pagehide", (e) => {
    if (e.persisted) return;
    disconnectObserver();
    revertAll();
  });

  window.addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    updatedSettings.clear();
    readSettingsAndApply();
  });

  readSettingsAndApply();
})();
