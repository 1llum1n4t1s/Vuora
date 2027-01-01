"use strict";

/**
 * ルーペ機能 content script。
 *
 * 全 http(s) サイトの top frame に注入され、popup の master トグルが ON になったら
 * `chrome.tabs.captureVisibleTab` 経由でタブの静止画 (JPEG) を取得し、
 * 円形レンズ (position: fixed, border-radius: 50%) に background-image として貼り付ける。
 * mousemove でレンズ DOM の left/top と background-position を 60fps で更新し、
 * カーソル下の領域を拡大表示する。
 *
 * 設計上の不変条件:
 *   - 全 6 つの内部状態 (isActive / captureInFlight / pendingRecapture /
 *     recaptureTimer / currentBlobURL / currentZoom + currentSize) を IIFE クロージャに閉じ込め
 *   - 左クリックで OFF: storage の loupeEnabled を false に書き戻し、即座に DOM 撤去
 *   - 再キャプチャ trigger: 初回 / scroll (500ms debounced) / MutationObserver(childList, subtree:false) / resize
 *   - メモリ管理: DataURL → Blob URL に変換し、cleanup 時に必ず URL.revokeObjectURL
 *   - rAF コアレスで mousemove をスロットリング（60fps、追加 throttle 不要）
 *   - visibilitychange でタブ非表示時に cleanup（古い画面が新タブで残らない）
 *
 * 論理分割（同一 IIFE 内のクロージャ共有変数で疎結合）:
 *   - LensView: DOM 構築・スタイル更新・破棄
 *   - CaptureCoordinator: background との sendMessage / Blob URL ライフサイクル / 再キャプチャ debounce
 *   - EventHandler: addEventListener / removeEventListener / rAF コアレス
 *
 * 共通ガード:
 *   - window === window.top: top frame 限定（manifest all_frames:false と二重防御）
 *   - window.__cpaLoupeRunning: 同一フレーム二重実行防止
 */
(() => {
  if (window !== window.top) return;
  if (window.__cpaLoupeRunning === true) return;
  window.__cpaLoupeRunning = true;
  document.getElementById(Loupe.LENS_ID)?.remove();

  /** ルーペが現在 active かどうか */
  let isActive = false;
  /** readSettingsAndApply の並列実行を防ぐ dedup フラグ (/rere レビュー B1-E3) */
  let applyInFlight = false;
  /** applyInFlight 中に再呼び出しが来たら 1 回だけ後追い実行する */
  let applyQueued = false;

  /** キャプチャリクエスト in-flight かどうか（重複リクエスト防止） */
  let captureInFlight = false;

  /** in-flight 中に再キャプチャがスケジュールされたか（フライト完了後に再実行する） */
  let pendingRecapture = false;

  /**
   * キャプチャシーケンス番号（epoch）。
   * `deactivate()` で増加させることで、過去の `requestCaptureAndUpdate()` が await から戻った時点で
   * 「自分は古いリクエストだ」と検知できる。ON→OFF→ON の高速切替で旧キャプチャ画像が新セッションに
   * 紛れ込む stale フラッシュを防ぐためのガード（Phase 6 レビュー指摘 B 対応）。
   */
  let captureSeq = 0;

  /** 再キャプチャ debounce の setTimeout ID */
  let recaptureTimer = null;

  /** 現在の Blob URL（cleanup 時に revokeObjectURL する対象） */
  let currentBlobURL = null;

  /** 現在の倍率 */
  let currentZoom = Loupe.DEFAULT_ZOOM;

  /** 現在のレンズ直径 px */
  let currentSize = Loupe.SIZE_DEFAULT;

  /** ページ DOM に置くレンズホスト（closed Shadow DOM の外側。Blob URL は保持しない） */
  let lensHostEl = null;
  /** closed Shadow DOM 内の背景描画要素 */
  let lensEl = null;

  /** 倍率バッジ要素 */
  let badgeEl = null;

  /** rAF ID（mousemove スロットリング用） */
  let rafId = null;

  /** 最後のマウス位置 */
  let lastMouseX = 0;
  let lastMouseY = 0;

  /** MutationObserver インスタンス */
  let domObserver = null;

  /**
   * レンズ DOM を構築して <body> に append。
   * 初期位置は画面外 (-9999) で、mousemove が来てから可視位置に更新される。
   */
  function buildLensDOM() {
    if (lensHostEl) destroyLensDOM();

    lensHostEl = document.createElement("div");
    lensHostEl.id = Loupe.LENS_ID;
    lensHostEl.className = Loupe.CLASS_LENS;
    lensHostEl.style.left = "-9999px";
    lensHostEl.style.top = "-9999px";

    const shadow = lensHostEl.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .surface { position:absolute; inset:0; overflow:hidden; border-radius:50%;
        background-repeat:no-repeat; pointer-events:none; will-change:background-position; }
      .${Loupe.CLASS_CROSSHAIR} { position:absolute; top:50%; left:50%;
        transform:translate(-50%,-50%); width:22px; height:22px; pointer-events:none;
        background:radial-gradient(circle,rgba(255,255,255,.25) 0%,rgba(255,255,255,0) 60%);
        border-radius:50%; }
      .${Loupe.CLASS_CROSSHAIR}::before, .${Loupe.CLASS_CROSSHAIR}::after {
        content:""; position:absolute; background:rgba(255,255,255,.75); pointer-events:none;
        box-shadow:0 0 2px rgba(0,0,0,.5); }
      .${Loupe.CLASS_CROSSHAIR}::before { width:100%; height:1px; top:50%; left:0;
        transform:translateY(-50%); }
      .${Loupe.CLASS_CROSSHAIR}::after { width:1px; height:100%; top:0; left:50%;
        transform:translateX(-50%); }
      .${Loupe.CLASS_BADGE} { position:absolute; bottom:12%; right:14%; padding:3px 8px;
        border-radius:10px; background:rgba(0,0,0,.55); color:rgba(255,255,255,.95);
        font:600 11px/1 system-ui,-apple-system,"Segoe UI","IBM Plex Sans JP",sans-serif;
        letter-spacing:.04em; text-shadow:0 1px 2px rgba(0,0,0,.6); pointer-events:none;
        user-select:none; white-space:nowrap; }
    `;
    lensEl = document.createElement("div");
    lensEl.className = "surface";

    const crosshair = document.createElement("div");
    crosshair.className = Loupe.CLASS_CROSSHAIR;
    crosshair.setAttribute("aria-hidden", "true");

    badgeEl = document.createElement("div");
    badgeEl.className = Loupe.CLASS_BADGE;
    badgeEl.setAttribute("aria-hidden", "true");

    lensEl.appendChild(crosshair);
    lensEl.appendChild(badgeEl);
    shadow.appendChild(style);
    shadow.appendChild(lensEl);

    applyLensSize();
    applyBackgroundImage();
    applyBadgeText();

    lensHostEl.setAttribute("popover", "manual");
    document.body.appendChild(lensHostEl);
    showOnTop();
  }

  /** top layer の一番上へ出し直す。popover が使えなければ属性を外し、z-index だけの表示にする。 */
  function showOnTop() {
    if (!lensHostEl) return;
    try { lensHostEl.hidePopover?.(); } catch { }
    try {
      lensHostEl.showPopover();
    } catch {
      lensHostEl.removeAttribute("popover");
    }
  }

  /** 出し直しの最短間隔（ミリ秒）。ページ側にも最前面へ出し直す処理があると、互いの通知で終わらなくなる。 */
  const RAISE_INTERVAL_MS = 250;
  let raisedAt = 0;
  let raiseTimer = 0;

  /** レンズより後に開いたモーダル・全画面は上に出るので出し直す（自分の通知と閉じる通知は無視する）。 */
  function onTopLayerChange(event) {
    if (event.target === lensHostEl || event.newState === "closed" || raiseTimer) return;
    const wait = raisedAt + RAISE_INTERVAL_MS - Date.now();
    if (wait > 0) raiseTimer = setTimeout(raise, wait);
    else raise();
  }

  function raise() {
    raiseTimer = 0;
    raisedAt = Date.now();
    if (lensHostEl?.getAttribute("popover") === "manual") showOnTop();
  }

  /**
   * レンズの直径だけを更新する。`background-size` 等の画像表示パラメータは触らず、
   * 呼び出し元が必要に応じて `applyBackgroundImage()` を別途呼ぶ責務とする
   * (暗黙の連鎖呼び出しを避けて副作用を明示化)。
   */
  function applyLensSize() {
    if (!lensHostEl) return;
    lensHostEl.style.width = `${currentSize}px`;
    lensHostEl.style.height = `${currentSize}px`;
  }

  /** background-image (Blob URL) + background-size を更新 */
  function applyBackgroundImage() {
    if (!lensEl) return;
    if (currentBlobURL) {
      lensEl.style.backgroundImage = `url("${currentBlobURL}")`;
      lensEl.style.backgroundSize = `${window.innerWidth * currentZoom}px ${window.innerHeight * currentZoom}px`;
    } else {
      lensEl.style.backgroundImage = "none";
      lensEl.style.backgroundColor = "rgba(0,0,0,0.2)";
    }
  }

  /** 倍率バッジテキスト更新（例: "2.5×"） */
  function applyBadgeText() {
    if (!badgeEl) return;
    badgeEl.textContent = `${currentZoom}×`;
  }

  /** レンズ位置と background-position を更新（rAF callback で呼ばれる） */
  function applyLensPosition() {
    rafId = null;
    if (!lensHostEl || !lensEl || !isActive) return;
    if (!lensHostEl.isConnected) reattachLens();

    const r = currentSize / 2;
    const pos = Loupe.computeLensPosition(lastMouseX, lastMouseY, currentSize);
    const bg = Loupe.computeBackgroundPosition(lastMouseX, lastMouseY, currentZoom, r);

    lensHostEl.style.left = `${pos.left}px`;
    lensHostEl.style.top = `${pos.top}px`;
    lensEl.style.backgroundPosition = `${bg.bgX}px ${bg.bgY}px`;
  }

  /**
   * ページが body や中身を丸ごと差し替えて外れたレンズを、今の body へ付け直す。
   * マウス移動のときだけ行う（監視の通知で行うと、消し続けるページと付け外しを繰り返すため）。
   */
  function reattachLens() {
    if (!document.body) return;
    domObserver?.disconnect();
    document.body.appendChild(lensHostEl);
    if (lensHostEl.getAttribute("popover") === "manual") showOnTop();
    observeBody();
    scheduleRecapture();
  }

  function destroyLensDOM() {
    if (lensHostEl) {
      lensHostEl.remove();
      lensHostEl = null;
      lensEl = null;
      badgeEl = null;
    }
  }

  /**
   * background に LOUPE_REQUEST_CAPTURE を送って DataURL を取得し、
   * Blob URL に変換して currentBlobURL に保持する。古い Blob URL は revoke する。
   *
   * 同時に複数の capture が走らないように captureInFlight でガードし、
   * 進行中に scheduleRecapture が呼ばれた場合は pendingRecapture フラグで完了後に再実行する。
   *
   * @returns {Promise<boolean>} 成功なら true（lens 更新が完了）、失敗なら false
   */
  async function requestCaptureAndUpdate() {
    if (!chrome.runtime?.id) {
      deactivate();
      return false;
    }
    if (captureInFlight) {
      pendingRecapture = true;
      return false;
    }
    captureInFlight = true;
    const mySeq = captureSeq;
    let success = false;
    let showLens = null;
    try {
      const wasOnScreen = isLensOnScreen();
      showLens = hideLens();
      if (wasOnScreen) {
        await waitForPaint();
        if (!isActive || mySeq !== captureSeq) return false;
      }
      const res = await chrome.runtime.sendMessage({
        action: Actions.LOUPE_REQUEST_CAPTURE,
      });
      showLens?.();
      if (!isActive || mySeq !== captureSeq) return false;
      if (res?.ok && typeof res.dataUrl === "string") {
        const newBlobURL = await dataUrlToBlobURL(res.dataUrl);
        if (!isActive || mySeq !== captureSeq) {
          URL.revokeObjectURL(newBlobURL);
          return false;
        }
        revokeCurrentBlobURL();
        currentBlobURL = newBlobURL;
        applyBackgroundImage();
        success = true;
      } else {
        console.warn("[Vuora] loupe capture failed:", res?.error);
      }
    } catch (err) {
      console.warn("[Vuora] loupe capture exception:", err);
    } finally {
      showLens?.();
      captureInFlight = false;
      if (pendingRecapture && isActive) {
        pendingRecapture = false;
        scheduleRecapture();
      }
    }
    return success;
  }

  /** レンズが viewport に一部でも掛かっているか（起動直後は画面外 -9999 に置いてある）。 */
  function isLensOnScreen() {
    if (!lensHostEl) return false;
    const left = parseFloat(lensHostEl.style.left);
    const top = parseFloat(lensHostEl.style.top);
    return left > -currentSize && top > -currentSize && left < window.innerWidth && top < window.innerHeight;
  }

  /** レンズを隠し、元の表示へ戻す関数を返す（2 回呼んでも同じ結果になる）。 */
  function hideLens() {
    const style = lensHostEl.style;
    const value = style.getPropertyValue("visibility");
    const priority = style.getPropertyPriority("visibility");
    style.setProperty("visibility", "hidden", "important");
    return () => {
      if (value) style.setProperty("visibility", value, priority);
      else style.removeProperty("visibility");
    };
  }

  /** 隠した状態が画面へ反映されるまで rAF 2 回分待つ（rAF が来ない場合は約 100ms で打ち切る）。 */
  function waitForPaint() {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 100);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      }));
    });
  }

  /** DataURL を Blob URL に変換（メモリ管理を revokeObjectURL で明示制御可能にする） */
  async function dataUrlToBlobURL(dataUrl) {
    try {
      const decoded = Loupe.decodeDataUrl(dataUrl);
      if (decoded) return URL.createObjectURL(new Blob([decoded.bytes], { type: decoded.mime }));
    } catch {
    }
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    return URL.createObjectURL(blob);
  }

  /** 現在の Blob URL を解放（leak 防止） */
  function revokeCurrentBlobURL() {
    if (currentBlobURL) {
      URL.revokeObjectURL(currentBlobURL);
      currentBlobURL = null;
    }
  }

  /** 再キャプチャを debounce してスケジュール */
  function scheduleRecapture() {
    if (!isActive) return;
    clearTimeout(recaptureTimer);
    recaptureTimer = setTimeout(() => {
      recaptureTimer = null;
      requestCaptureAndUpdate();
    }, Loupe.RECAPTURE_DEBOUNCE_MS);
  }

  function onMouseMove(e) {
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
    if (rafId === null) {
      rafId = requestAnimationFrame(applyLensPosition);
    }
  }

  function onScroll() {
    scheduleRecapture();
  }

  function onResize() {
    scheduleRecapture();
    applyBackgroundImage();
  }

  /**
   * クリックでルーペ OFF。capture phase で listen して、サイト側 click ハンドラより先に
   * stopPropagation することで「ルーペを閉じるためのクリックがサイト側で副作用を起こす」のを防ぐ。
   * 左クリック (button === 0) のみで OFF（中クリック / 右クリックは無視してサイト側に渡す）。
   */
  function onClickOff(e) {
    if (!e.isTrusted || e.detail === 0 || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    deactivate();
    chrome.storage.local.set({ [StorageKeys.LOUPE_ENABLED]: false }).catch(() => {});
  }

  function onVisibilityChange() {
    if (document.hidden && isActive) {
      deactivate();
      return;
    }
    if (!document.hidden && !isActive) {
      readSettingsAndApply();
    }
  }

  function onDomMutation() {
    scheduleRecapture();
  }

  function attachEventListeners() {
    document.addEventListener("mousemove", onMouseMove, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", onResize, { passive: true });
    document.addEventListener("click", onClickOff, { capture: true });
    document.addEventListener("toggle", onTopLayerChange, true);
    document.addEventListener("fullscreenchange", onTopLayerChange, true);

    observeBody();
  }

  function observeBody() {
    if (!document.body) return;
    domObserver = new MutationObserver(onDomMutation);
    domObserver.observe(document.body, { childList: true, subtree: false });
  }

  function detachEventListeners() {
    document.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("scroll", onScroll, { capture: true });
    window.removeEventListener("resize", onResize);
    document.removeEventListener("click", onClickOff, { capture: true });
    document.removeEventListener("toggle", onTopLayerChange, true);
    document.removeEventListener("fullscreenchange", onTopLayerChange, true);
    clearTimeout(raiseTimer);
    raiseTimer = 0;

    if (domObserver) {
      domObserver.disconnect();
      domObserver = null;
    }
  }

  /**
   * ルーペを有効化する。
   *
   * 1. DOM 構築 + リスナー登録（レンズは初回 capture の応答後に見せる。失敗時は「読み込み中」表示になる）
   * 2. background に capture 要求 → DataURL → Blob URL → applyBackgroundImage
   *
   * @param {number} zoom 倍率（validateZoom で正規化済の値を想定）
   * @param {number} size レンズ直径 px（clampSize で正規化済の値を想定）
   */
  async function activate(zoom, size) {
    const newZoom = Loupe.validateZoom(zoom);
    const newSize = Loupe.clampSize(size);

    if (isActive) {
      const sizeChanged = newSize !== currentSize;
      const zoomChanged = newZoom !== currentZoom;
      currentZoom = newZoom;
      currentSize = newSize;
      if (sizeChanged) {
        applyLensSize();
        applyBackgroundImage();
      }
      if (zoomChanged) {
        applyBadgeText();
        if (!sizeChanged) applyBackgroundImage();
      }
      return;
    }

    if (!document.body) return;

    isActive = true;
    currentZoom = newZoom;
    currentSize = newSize;

    buildLensDOM();
    attachEventListeners();
    await requestCaptureAndUpdate();
  }

  function deactivate() {
    if (!isActive) return;
    isActive = false;

    captureSeq++;

    clearTimeout(recaptureTimer);
    recaptureTimer = null;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingRecapture = false;

    detachEventListeners();
    destroyLensDOM();
    revokeCurrentBlobURL();
  }

  /**
   * storage から最新値を読んで isActive と同期。
   *
   * 並列実行ガード (/rere レビュー B1-E3):
   *   storage.onChanged / runtime.onMessage / visibilitychange 復帰 / 初期評価が
   *   重なると activate と deactivate が race し、DOM 状態とリスナー状態が不整合になる経路がある。
   *   applyInFlight フラグで in-flight 中の追加呼び出しは applyQueued で 1 回だけ後追い実行する
   *   (Promise.all で複数 await が並列に走るのを直列化)。
   */
  async function readSettingsAndApply() {
    if (applyInFlight) {
      applyQueued = true;
      return;
    }
    applyInFlight = true;
    try {
      const s = await chrome.storage.local.get([
        StorageKeys.LOUPE_ENABLED,
        StorageKeys.LOUPE_ZOOM,
        StorageKeys.LOUPE_SIZE,
      ]);
      const enabled = s[StorageKeys.LOUPE_ENABLED] === true;
      if (enabled && !document.hidden && chrome.runtime?.id) {
        await activate(s[StorageKeys.LOUPE_ZOOM], s[StorageKeys.LOUPE_SIZE]);
      } else {
        deactivate();
      }
    } catch {
    } finally {
      applyInFlight = false;
      if (applyQueued) {
        applyQueued = false;
        setTimeout(() => readSettingsAndApply(), 0);
      }
    }
  }

  chrome.runtime.onMessage.addListener((req, sender) => {
    if (!SenderCheck.isFromBackground(sender)) return;
    if (req?.action !== Actions.APPLY_LOUPE_CS) return;
    readSettingsAndApply();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (
      StorageKeys.LOUPE_ENABLED in changes ||
      StorageKeys.LOUPE_ZOOM in changes ||
      StorageKeys.LOUPE_SIZE in changes
    ) {
      readSettingsAndApply();
    }
  });

  window.addEventListener("pagehide", (e) => {
    if (e.persisted) return;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    deactivate();
  });

  document.addEventListener("visibilitychange", onVisibilityChange);

  readSettingsAndApply();
})();
