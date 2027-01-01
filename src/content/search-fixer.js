"use strict";

/**
 * YouTube 機能拡張 content script（独自実装）。
 *
 * YouTube の検索結果・動画ページ・ホームグリッドの冗長 UI を非表示にするための DOM 操作と
 * CSS 注入を行う。外部送信ゼロ。設定は `chrome.storage.local` の `searchFixerEnabled` (master) /
 * `searchFixerFeatures` (個別) / `searchFixerGridItems` (数値) の 3 キーで管理する。
 *
 * 役割:
 *   - 検索結果ページ（/results）で `MutationObserver` を起動し、ノイズ要素を `removeDistractions()` で除去
 *   - 動画ページ（/watch）でコメント欄・ライブチャット欄非表示クラスを切り替え
 *   - ホームのリッチグリッドに列数 CSS を注入（4/5/6 のみ、0 は YouTube 既定）
 *   - 検索結果ページのキーワード非マッチ動画を `yt-ext-demoted` クラスでデモート（CSS 側でグレー化）
 *
 * 設計方針:
 *   - 除去カウンタのような動的フィードバック UI は持たない（ポップアップもシンプルなトグル UI に絞る）
 *   - top frame 限定で動かす（埋め込みプレーヤー iframe では検索ページが出ないため）
 *   - master OFF / すべての個別機能 OFF のときは observer / interval / 注入 CSS をすべて停止
 */

(() => {
  if (window.__cpaSearchFixerRunning) return;
  window.__cpaSearchFixerRunning = true;
  if (window !== window.top) return;

  /** @type {boolean} master トグル */
  let active = false;
  /** 破棄・context 失効後は遅延通知から再初期化しない。 */
  let orphanCleanupRan = false;
  /** @type {Record<string, boolean>} 個別機能フラグ（定数定義からマージ済み） */
  let features = SearchFixer.mergeFeatures({});
  const extractHandleFromHref = SearchFixer.extractHandleFromHref;
  /** @type {0|4|5|6} ホームグリッド列数（0 = YouTube デフォルト） */
  let gridItems = 0;
  /** @type {Set<string>} 検索結果から除外する正規化済みチャンネルキー（channelBlocklist 機能）。
   *  popup → storage 直書きで管理されるため APPLY_SEARCH_FIXER_CS メッセージには乗らず、
   *  初期 storage.get + storage.onChanged の 2 経路のみで同期する。 */
  let blockedChannelKeys = new Set();

  /** @type {MutationObserver|null} 検索ページ用 observer（active=true & 検索ページのとき走らせる） */
  let resultsObserver = null;
  /** @type {boolean} resultsObserver が現在 attach されているか（多重 disconnect 防止） */
  let observerAttached = false;
  let commentsObserver = null;
  let commentsScanRaf = 0;
  let commentsToggle = null;
  let commentsRevealed = false;
  /** @type {MutationObserver|null} ライブチャット公式折りたたみ用 observer */
  let liveChatObserver = null;
  let liveChatCollapseHandled = false;
  let liveChatNavigationPending = false;
  let liveChatCollapseInProgress = false;
  let liveChatClickAttempts = 0;
  /** @type {boolean} liveChatObserver が現在 attach されているか */
  let liveChatObserverAttached = false;
  /** @type {Node|null} liveChatObserver が現在観察しているターゲット（document or frame）。
   *  `reAttachLiveChatObserver` の冪等チェック用。 */
  let liveChatObserverTarget = null;
  /** @type {number} ライブチャット折りたたみ処理の rAF id */
  let liveChatCollapseRaf = 0;
  /**
   * ライブチャット close button 検出が空振りしたときのリトライ用タイマー id。
   * iframe.contentDocument は same-origin で読めるが、close button (`yt-live-chat-header-renderer
   * #close-button button`) は YouTube が hydration 完了後にようやく enabled 化するため、
   * 1 度の試行では disabled / 未生成な瞬間を踏んで空振りする。指数バックオフで最大 3 回再試行する。
   */
  let liveChatCollapseRetryTimer = 0;
  /** リトライ試行回数（0 始まり）。LIVE_CHAT_COLLAPSE_RETRY_DELAYS のインデックスを進める。 */
  let liveChatCollapseRetryAttempt = 0;
  /** 指数バックオフのディレイ（ms）。close button hydration の典型タイミングをカバーする幅で設定。
   *  pre クラス (display:none + visibility:hidden 併用) で見た目は即時に隠れているため、初回試行は短く取って
   *  hydration 完了次第すぐ click → pre クラス剥がし → 公式 collapsed bar 表示、を最速化する。 */
  const LIVE_CHAT_COLLAPSE_RETRY_DELAYS = Object.freeze([50, 200, 800]);

  /** hideLiveChat の先制非表示クラス。`<html>` に付ける。
   *  - 付与: youtube-early.js (document_start) / onNavigationStart (SPA start) /
   *         syncLiveChatCollapse (SPA finish)
   *  - 削除: clearLiveChatPreHide() 経由で 3 か所 (click 成功 / retry 上限 / detach)
   *  CSS 側 (`html.__cpa-sfx-hide-live-chat-pre ytd-live-chat-frame { display: none; visibility: hidden }`)
   *  + youtube-early.js の MutationObserver による inline force-hide で frame を完全に
   *  見えなくして体感ラグを消す。 */
  const LIVE_CHAT_PRE_HIDE_CLASS = "__cpa-sfx-hide-live-chat-pre";
  /** youtube-early.js が frame に当てる inline `display:none !important` のマーカー属性。
   *  pre クラス削除時にこれが付いた frame の inline display も剥がす必要がある。 */
  const LIVE_CHAT_FORCE_HIDE_ATTR = "data-cpa-force-hide";

  /** hideLiveChat の先制非表示を全部剥がす共通 helper。
   *  - `<html>` から pre クラスを剥がす
   *  - youtube-early.js が frame に当てた inline `display:none !important` を剥がす
   *  - youtube-early.js の MutationObserver は **disconnect しない** (storage.onChanged
   *    や SPA 遷移で pre クラスが再付与されたとき、新 frame に再度 force-hide できるよう
   *    常時維持)。observer 側で pre クラス無し guard により実質 no-op になる。 */
  function clearLiveChatPreHide() {
    cancelPreHideRelease();
    document.documentElement.classList.remove(LIVE_CHAT_PRE_HIDE_CLASS);
    window.__cpaRestoreAllLiveChatFrames?.();
    document
      .querySelectorAll(
        'ytd-live-chat-frame[' + LIVE_CHAT_FORCE_HIDE_ATTR + '="1"]'
      )
      .forEach((el) => {
        if (window.__cpaRestoreLiveChatFrame) window.__cpaRestoreLiveChatFrame(el);
        else {
          el.style.removeProperty("display");
          el.style.removeProperty("visibility");
          el.removeAttribute(LIVE_CHAT_FORCE_HIDE_ATTR);
        }
      });
  }

  /** click 成功後に frame の collapsed 化を待つ rAF id (二重起動防止)。 */
  let preHideReleaseRaf = 0;
  /** click 成功後の collapsed 待ち最大フレーム数 (60fps なら ≈500ms)。 */
  const PRE_HIDE_RELEASE_MAX_FRAMES = 30;

  function cancelPreHideRelease() {
    if (preHideReleaseRaf !== 0) {
      cancelAnimationFrame(preHideReleaseRaf);
      preHideReleaseRaf = 0;
    }
  }

  /**
   * click 成功直後に pre クラスを即剥がすと、YouTube が frame の collapsed transition を
   * DOM 反映する前に display:none が解除されて frame default expand state が paint
   * されてしまう（Edge 動画キャプチャで約 270ms expand 表示が見える現象を確認）。
   *
   * このため click 成功後は **frame に `collapsed` 属性が付くまで rAF で polling**
   * して、確認できたら pre クラス + inline force-hide を剥がす。タイムアウト
   * (PRE_HIDE_RELEASE_MAX_FRAMES) で fallback 剥がし。
   */
  function schedulePreHideRelease() {
    cancelPreHideRelease();
    let attempts = 0;
    const tick = () => {
      preHideReleaseRaf = 0;
      if (!f("hideLiveChat") || !isWatchPage()) return;
      const frame = document.querySelector("ytd-live-chat-frame");
      if (!frame) {
        liveChatCollapseInProgress = false;
        clearLiveChatPreHide();
        return;
      }
      if (frame.hasAttribute("collapsed")) {
        liveChatCollapseInProgress = false;
        liveChatCollapseHandled = true;
        window.__cpaLiveChatCollapseHandled = true;
        clearLiveChatPreHide();
        return;
      }
      if (++attempts >= PRE_HIDE_RELEASE_MAX_FRAMES) {
        liveChatCollapseInProgress = false;
        clearLiveChatPreHide();
        if (liveChatClickAttempts < 3) scheduleLiveChatCollapseRetry();
        else {
          liveChatCollapseHandled = true;
          window.__cpaLiveChatCollapseHandled = true;
        }
        return;
      }
      preHideReleaseRaf = requestAnimationFrame(tick);
    };
    preHideReleaseRaf = requestAnimationFrame(tick);
  }

  const STYLE_ID_HOME_GRID = "__cpa-sfx-home-grid-style";
  const STYLE_ID_SEARCH_GRID = "__cpa-sfx-search-grid-style";
  const STYLE_ID_DEMOTE = "__cpa-sfx-demote-style";

  const CLASS_DEMOTED = "cpa-sfx-demoted";
  let demoteSignatures = new WeakMap();

  const isResultsPage = () => location.pathname.startsWith("/results");
  const isWatchPage = () =>
    location.pathname.startsWith("/watch") ||
    location.pathname.startsWith("/live/") ||
    location.pathname.endsWith("/live");
  const isFeedPage = () => SearchFixer.isFeedPath(location.pathname);
  const isVideoFilterPage = () => isResultsPage() || isFeedPage();
  const f = (key) => !orphanCleanupRan && active && features[key] === true;

  const updatedSettings = new Set();
  let settingsRead = false;
  let restorePending = false;
  let restoreGeneration = 0;
  const readInitialSettings = () => chrome.storage.local.get([
    StorageKeys.SEARCH_FIXER_ENABLED,
    StorageKeys.SEARCH_FIXER_FEATURES,
    StorageKeys.SEARCH_FIXER_GRID_ITEMS,
    StorageKeys.SEARCH_FIXER_BLOCKED_CHANNELS,
  ]);
  /** 取得値のうち、通知で更新されていないキーを反映する。 */
  const applyReadSettings = (stored) => {
    if (!updatedSettings.has(StorageKeys.SEARCH_FIXER_ENABLED)) {
      active = stored[StorageKeys.SEARCH_FIXER_ENABLED] === true;
    }
    if (!updatedSettings.has(StorageKeys.SEARCH_FIXER_FEATURES)) {
      features = SearchFixer.mergeFeatures(stored[StorageKeys.SEARCH_FIXER_FEATURES]);
    }
    if (!updatedSettings.has(StorageKeys.SEARCH_FIXER_GRID_ITEMS)) {
      gridItems = SearchFixer.clampGridItems(stored[StorageKeys.SEARCH_FIXER_GRID_ITEMS]);
    }
    if (!updatedSettings.has(StorageKeys.SEARCH_FIXER_BLOCKED_CHANNELS)) {
      blockedChannelKeys = new Set(SearchFixer.normalizeBlockedChannels(stored[StorageKeys.SEARCH_FIXER_BLOCKED_CHANNELS]).map((channel) => channel.key));
    }
    settingsRead = true;
    onSettingsChanged();
  };
  (globalThis.Localizer?.ready ? globalThis.Localizer.ready.catch(() => {}).then(readInitialSettings) : readInitialSettings())
    .then(applyReadSettings)
    .catch(() => {});

  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    if (!chrome.runtime?.id) {
      cleanupAllSearchFixerStateForOrphan();
      return;
    }
    subsDocumentStale = true;
    subsSpaNavigated = true;
    restorePending = true;
    const generation = ++restoreGeneration;
    invalidateSubsRender();
    abortSubsListFetch();
    abortSubsLive();
    abortForeignCountryFetch();
    abortSubsThumbnailFetches();
    updatedSettings.clear();
    settingsRead = false;
    const resume = (apply) => {
      if (generation !== restoreGeneration) return;
      restorePending = false;
      document.querySelectorAll(`ytd-channel-renderer[${SUBS_CARD_MARKER_ATTR}]`)
        .forEach((card) => card.removeAttribute(SUBS_CARD_MARKER_ATTR));
      apply();
    };
    readInitialSettings().then(
      (stored) => resume(() => applyReadSettings(stored)),
      () => resume(onSettingsChanged),
    ).catch(() => {});
  });

  chrome.runtime.onMessage.addListener((request, sender) => {
    if (!SenderCheck.isFromBackground(sender)) return;
    if (request?.action !== Actions.APPLY_SEARCH_FIXER_CS) return;
    const data = request.data ?? {};
    updatedSettings.add(StorageKeys.SEARCH_FIXER_ENABLED);
    updatedSettings.add(StorageKeys.SEARCH_FIXER_FEATURES);
    updatedSettings.add(StorageKeys.SEARCH_FIXER_GRID_ITEMS);
    active = data.enabled === true;
    features = SearchFixer.mergeFeatures(data.features);
    gridItems = SearchFixer.clampGridItems(data.gridItems);
    onSettingsChanged();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    let touched = false;
    if (StorageKeys.SEARCH_FIXER_ENABLED in changes) {
      updatedSettings.add(StorageKeys.SEARCH_FIXER_ENABLED);
      active = changes[StorageKeys.SEARCH_FIXER_ENABLED].newValue === true;
      touched = true;
    }
    if (StorageKeys.SEARCH_FIXER_FEATURES in changes) {
      updatedSettings.add(StorageKeys.SEARCH_FIXER_FEATURES);
      features = SearchFixer.mergeFeatures(changes[StorageKeys.SEARCH_FIXER_FEATURES].newValue);
      touched = true;
    }
    if (StorageKeys.SEARCH_FIXER_GRID_ITEMS in changes) {
      updatedSettings.add(StorageKeys.SEARCH_FIXER_GRID_ITEMS);
      gridItems = SearchFixer.clampGridItems(changes[StorageKeys.SEARCH_FIXER_GRID_ITEMS].newValue);
      touched = true;
    }
    if (StorageKeys.SEARCH_FIXER_BLOCKED_CHANNELS in changes) {
      updatedSettings.add(StorageKeys.SEARCH_FIXER_BLOCKED_CHANNELS);
      blockedChannelKeys = new Set(SearchFixer.normalizeBlockedChannels(
        changes[StorageKeys.SEARCH_FIXER_BLOCKED_CHANNELS].newValue
      ).map((channel) => channel.key));
      touched = true;
    }
    if (touched) onSettingsChanged();
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", onSettingsChanged, { once: true });
  }
  const currentPageKey = () => (typeof location === "object" && location ? location.pathname + location.search : "");
  const subsLoadedUrl = currentPageKey();
  let subsSpaNavigated = false;
  document.addEventListener("yt-navigate-finish", () => {
    if (currentPageKey() !== subsLoadedUrl) subsSpaNavigated = true;
    if (active) clearProcessedMarks();
    onSettingsChanged();
  });
  document.addEventListener("yt-navigate-start", onNavigationStart);
  document.addEventListener("yt-page-data-updated", onLiveChatPageDataUpdated);
  document.addEventListener("yt-page-data-updated", onResultsPageDataUpdated);

  function onResultsPageDataUpdated() {
    if (orphanCleanupRan) return;
    scheduleScan();
  }

  /** SPA ナビゲーション開始時の cleanup。判定済みの印を捨て、新クエリでの再判定を許可する。 */
  function onNavigationStart() {
    if (orphanCleanupRan) return;
    stopSubsSortLabelRepair();
    commentsRevealed = false;
    removeCommentsToggle();
    detachLiveChatObserver();
    liveChatNavigationPending = true;
    liveChatCollapseHandled = false;
    window.__cpaLiveChatCollapseHandled = false;
    liveChatClickAttempts = 0;
    if (f("hideLiveChat")) {
      document.documentElement.classList.add(LIVE_CHAT_PRE_HIDE_CLASS);
    }
    if (active) clearProcessedMarks();
  }

  /** キーワード判定済みの印を外し、次の走査で判定し直させる。 */
  function clearProcessedMarks() {
    demoteSignatures = new WeakMap();
  }

  function onLiveChatPageDataUpdated() {
    if (orphanCleanupRan || !liveChatNavigationPending) return;
    liveChatNavigationPending = false;
    syncLiveChatCollapse();
  }

  /**
   * 設定 / URL 変更のたびに呼ばれる中央ディスパッチャ。
   * 各機能の必要性に応じて attach / detach / 適用 / 撤去を冪等に行う。
   */
  function onSettingsChanged() {
    if (orphanCleanupRan) return;
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    forgetSubsListWhenOff();
    applySubscriptionsRelevant();

    if (!active) {
      detachResultsObserver();
      clearThumbnailHighlight();
      removeAllBlockButtons();
      abortForeignCountryFetch();
      applyHomeGridStyle();
      applySearchGridStyle();
      applyDemoteStyleInjection();
      applyWatchPageClasses();
      syncLiveChatCollapse();
      applySubsFeatures();
      return;
    }

    applyHomeGridStyle();
    applySearchGridStyle();
    applyDemoteStyleInjection();
    if (!f("hideForeignChannels")) abortForeignCountryFetch();

    if (isVideoFilterPage()) {
      if (needsResultsObserver()) attachResultsObserver();
      else detachResultsObserver();
      removeDistractions();
      purgeFeedDistractions();
      highlightThumbnails();
      highlightMismatchedVideos();
    } else {
      detachResultsObserver();
      clearThumbnailHighlight();
      removeAllBlockButtons();
      abortForeignCountryFetch();
    }

    applyWatchPageClasses();
    syncLiveChatCollapse();
    applySubsFeatures();
  }

  /**
   * 左メニュー全件表示が OFF の間の登録・解除は分からないので、手元の一覧を捨てて次の ON で取り直させる。
   * 一覧キャッシュは sessionStorage（タブごと）なので、ON の別タブが保存したものは消えない。
   */
  function forgetSubsListWhenOff() {
    const known = (key) => settingsRead || updatedSettings.has(key);
    const off = (known(StorageKeys.SEARCH_FIXER_ENABLED) && !active)
      || (known(StorageKeys.SEARCH_FIXER_FEATURES) && !features.subsLeftnavInjectAll);
    if (!off) return;
    subsListStale = true;
    subsDocumentStale = true;
    subsSpaNavigated = true;
    try {
      if (sessionStorage.getItem(SUBS_CACHE_LIST_KEY) !== null) sessionStorage.removeItem(SUBS_CACHE_LIST_KEY);
    } catch {}
  }

  const RESULTS_SCAN_FEATURES = [
    "shelf", "cardList", "channel", "reel", "course", "secondary", "shortsBtn", "live", "membersOnly", "verified",
    "artist", "watched", "chapter", "playlist", "mix", "channelBlocklist", "hideForeignChannels", "highlightThumb",
    "demoteUnmatched", "searchGrid",
  ];
  const FEED_SCAN_FEATURES = [
    "removeFeedSections", "shortsBtn", "live", "playlist", "mix", "watched", "membersOnly", "hideForeignChannels",
    "channelBlocklist", "hideSubscriptionsRelevant", "homeGrid",
  ];
  function needsResultsObserver() {
    if (isResultsPage()) return RESULTS_SCAN_FEATURES.some(f);
    return FEED_SCAN_FEATURES.some(f) || gridItems === 4 || gridItems === 5 || gridItems === 6;
  }

  function attachResultsObserver() {
    if (observerAttached) return;
    resultsObserver = new MutationObserver((mutations) => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      if (!active) return;
      let needsScan = false;
      for (const m of mutations) {
        if (m.type === "childList" && m.addedNodes.length > 0) {
          needsScan = true;
          break;
        }
      }
      if (needsScan) scheduleScan();
    });
    resultsObserver.observe(document, {
      childList: true,
      subtree: true,
    });
    observerAttached = true;
  }

  function detachResultsObserver() {
    if (!observerAttached) return;
    resultsObserver?.disconnect();
    resultsObserver = null;
    observerAttached = false;
    if (scanRaf !== 0) {
      cancelAnimationFrame(scanRaf);
      scanRaf = 0;
    }
    scanScheduled = false;
  }

  function syncLiveChatCollapse() {
    if (!f("hideLiveChat") || !isWatchPage()) {
      detachLiveChatObserver();
      liveChatCollapseHandled = false;
      window.__cpaLiveChatCollapseHandled = false;
      liveChatClickAttempts = 0;
      return;
    }
    if (liveChatCollapseHandled || liveChatNavigationPending) return;
    document.documentElement.classList.add(LIVE_CHAT_PRE_HIDE_CLASS);
    attachLiveChatObserver();
    scheduleLiveChatCollapse();
  }

  function attachLiveChatObserver() {
    if (liveChatObserverAttached) return;
    liveChatObserver = new MutationObserver(handleLiveChatMutations);
    reAttachLiveChatObserver();
    liveChatObserverAttached = true;
  }

  /**
   * `liveChatObserver` の観察対象を「frame があるなら frame」「無ければ document」に切り替える。
   * 同じターゲットへの再 observe は冪等にスキップ。`force=true` で前回の disconnect 直後の再 attach を強制。
   */
  function reAttachLiveChatObserver(force) {
    if (!liveChatObserver) return;
    const frame = document.querySelector("ytd-live-chat-frame");
    const newTarget = frame ?? document;
    if (!force && newTarget === liveChatObserverTarget) return;
    liveChatObserver.disconnect();
    liveChatObserverTarget = newTarget;
    if (frame) {
      liveChatObserver.observe(frame, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["collapsed"],
      });
    } else {
      liveChatObserver.observe(document, {
        childList: true,
        subtree: true,
      });
    }
  }

  function handleLiveChatMutations(mutations) {
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    if (!f("hideLiveChat") || !isWatchPage()) return;
    for (const m of mutations) {
      if (m.type === "attributes" && m.attributeName === "collapsed") {
        scheduleLiveChatCollapse();
        return;
      }
      if (m.type === "childList" && m.addedNodes.length > 0) {
        scheduleLiveChatCollapse();
        return;
      }
    }
  }

  function detachLiveChatObserver() {
    liveChatCollapseInProgress = false;
    if (liveChatCollapseRaf !== 0) {
      cancelAnimationFrame(liveChatCollapseRaf);
      liveChatCollapseRaf = 0;
    }
    cancelLiveChatCollapseRetry();
    clearLiveChatPreHide();
    if (!liveChatObserverAttached) return;
    liveChatObserver?.disconnect();
    liveChatObserver = null;
    liveChatObserverAttached = false;
    liveChatObserverTarget = null;
  }

  /** リトライタイマー停止と試行回数リセット。新しいトリガー（mutation / load / settings 変更）が
   *  来たら呼び、次の collapse サイクルで再び 0 から指数バックオフを始められるようにする。 */
  function cancelLiveChatCollapseRetry() {
    if (liveChatCollapseRetryTimer !== 0) {
      clearTimeout(liveChatCollapseRetryTimer);
      liveChatCollapseRetryTimer = 0;
    }
    liveChatCollapseRetryAttempt = 0;
  }

  /** close button 検出失敗時に呼ぶ。指数バックオフで最大 LIVE_CHAT_COLLAPSE_RETRY_DELAYS 回まで
   *  collapseLiveChatIfNeeded を再試行する。上限到達後は何もしない（observer / load event で
   *  別契機が来たら cancelLiveChatCollapseRetry → 再開）。 */
  function scheduleLiveChatCollapseRetry() {
    if (!f("hideLiveChat") || !isWatchPage()) {
      cancelLiveChatCollapseRetry();
      return;
    }
    if (liveChatCollapseRetryTimer !== 0) return;
    if (liveChatCollapseRetryAttempt >= LIVE_CHAT_COLLAPSE_RETRY_DELAYS.length) {
      clearLiveChatPreHide();
      return;
    }
    const delay = LIVE_CHAT_COLLAPSE_RETRY_DELAYS[liveChatCollapseRetryAttempt];
    liveChatCollapseRetryAttempt += 1;
    liveChatCollapseRetryTimer = setTimeout(() => {
      liveChatCollapseRetryTimer = 0;
      if (!f("hideLiveChat") || !isWatchPage()) return;
      collapseLiveChatIfNeeded();
    }, delay);
  }

  function scheduleLiveChatCollapse() {
    if (liveChatCollapseRaf !== 0) return;
    liveChatCollapseRaf = requestAnimationFrame(() => {
      liveChatCollapseRaf = 0;
      cancelLiveChatCollapseRetry();
      reAttachLiveChatObserver();
      attachLiveChatIframeLoadListener();
      collapseLiveChatIfNeeded();
    });
  }

  /**
   * `ytd-live-chat-frame iframe.ytd-live-chat-frame` の load event に collapse 再試行を hook する。
   * iframe 出現直後は contentDocument が空 / readyState != complete のことがあり、
   * その状態で collapseLiveChatIfNeeded を呼ぶと close button 未ロードでスキップされる。
   * load 後にもう 1 度 scheduleLiveChatCollapse を呼ぶことで、close button が確実に
   * ready になったタイミングで click できる。
   *
   * 同じ iframe に複数回 listener を attach しないよう、要素自身に WeakSet 風 marker
   * (`__cpaLiveChatLoadAttached`) を立てて idempotent 化する。
   */
  function attachLiveChatIframeLoadListener() {
    const iframe = document.querySelector(
      "ytd-live-chat-frame iframe.ytd-live-chat-frame"
    );
    if (!iframe || iframe.__cpaLiveChatLoadAttached === true) return;
    iframe.__cpaLiveChatLoadAttached = true;
    iframe.addEventListener("load", () => {
      setTimeout(() => {
        if (f("hideLiveChat") && isWatchPage()) {
          cancelLiveChatCollapseRetry();
          collapseLiveChatIfNeeded();
        }
      }, 50);
    });
    try {
      const idoc = iframe.contentDocument;
      if (idoc && idoc.readyState === "complete") {
        setTimeout(() => {
          if (f("hideLiveChat") && isWatchPage()) {
            collapseLiveChatIfNeeded();
          }
        }, 50);
      }
    } catch {
    }
  }

  /**
   * ライブチャット panel の close button を探す。
   *
   * **重要**: 真の close button は `ytd-live-chat-frame` 配下の **iframe の中**
   * (`yt-live-chat-header-renderer #close-button button[aria-label="閉じる"]`) に存在する。
   * top frame の `document.querySelector` では届かないので、`iframe.contentDocument` 経由で
   * アクセスする。`youtube.com/watch` と `youtube.com/live_chat_replay` は same-origin
   * なので、SameOriginPolicy で contentDocument にアクセスできる。
   *
   * フォールバックとして top frame の `ytd-engagement-panel-section-list-renderer` 内や
   * 動画下カルーセルの「パネルを閉じる」 button も試す（YouTube UI が将来変わったときの保険）。
   *
   * いずれも disabled でないものだけ返す。
   */
  /**
   * engagement panel の target-id がライブチャットかを判定する。
   * 旧実装は `/chat/` で判定しており、YouTube 純正の「質問」(Gemini) パネル `PAyouchat` まで
   * ライブチャットとみなして閉じてしまい、質問機能が使えなくなっていた。
   */
  function isLiveChatPanelId(targetId) {
    const id = String(targetId || "").toLowerCase();
    return /live[-_]?chat/.test(id);
  }

  function findLiveChatPanelCloseButton() {
    const chatFrame = document.querySelector("ytd-live-chat-frame");
    const iframe = chatFrame?.querySelector("iframe.ytd-live-chat-frame");
    if (iframe) {
      try {
        const idoc = iframe.contentDocument;
        if (idoc) {
          const btn = idoc.querySelector(
            'yt-live-chat-header-renderer #close-button button[aria-label="閉じる"], ' +
            'yt-live-chat-header-renderer #close-button button[aria-label="Close"], ' +
            'yt-live-chat-header-renderer #close-button button'
          );
          if (btn && !btn.disabled) return btn;
        }
      } catch {
      }
    }

    if (!chatFrame && ![...document.querySelectorAll("ytd-engagement-panel-section-list-renderer")]
      .some((panel) => isLiveChatPanelId(panel.getAttribute("target-id")))) return null;

    const allBtns = document.querySelectorAll("button");
    for (const btn of allBtns) {
      if (btn.disabled) continue;
      const txt = (btn.textContent || "").trim();
      if (txt !== "パネルを閉じる" && txt !== "Close panel") continue;
      const owner = btn.closest("ytd-engagement-panel-section-list-renderer");
      if (owner && !isLiveChatPanelId(owner.getAttribute("target-id"))) continue;
      return btn;
    }

    const panels = document.querySelectorAll(
      'ytd-engagement-panel-section-list-renderer[visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]'
    );
    for (const panel of panels) {
      if (!isLiveChatPanelId(panel.getAttribute("target-id"))) continue;
      const btn = panel.querySelector(
        'button[aria-label*="閉じる"], button[aria-label*="Close"]'
      );
      if (btn && !btn.disabled) return btn;
    }

    return null;
  }

  /**
   * 「ユーザーがマウスで click した」のと等価な event sequence を発火する。
   *
   * `element.click()` は programmatic click で `isTrusted: false`、かつ pointer/mouse 系の
   * 中間イベントを発火しない。YouTube の一部ハンドラは `pointerdown`/`mousedown` を起点に
   * 動作するため、フル sequence (`pointerdown → mousedown → pointerup → mouseup → click`)
   * を順に dispatch することで、可能な限りユーザー操作と等価な扱いにする。
   *
   * iframe 内の要素を対象にする場合、`view` と Event コンストラクタはその iframe の window
   * から取らないと別 realm の event 扱いになって YouTube ハンドラが処理しない可能性があるため、
   * `btn.ownerDocument.defaultView` を使う。
   */
  function fireUserLikeClick(btn) {
    const win = btn.ownerDocument && btn.ownerDocument.defaultView;
    if (!win) {
      try { btn.click(); } catch {}
      return;
    }
    const init = { bubbles: true, cancelable: true, view: win, button: 0 };
    const PointerEv = win.PointerEvent || PointerEvent;
    const MouseEv = win.MouseEvent || MouseEvent;
    try { btn.dispatchEvent(new PointerEv("pointerdown", init)); } catch {}
    try { btn.dispatchEvent(new MouseEv("mousedown", init)); } catch {}
    try { btn.dispatchEvent(new PointerEv("pointerup", init)); } catch {}
    try { btn.dispatchEvent(new MouseEv("mouseup", init)); } catch {}
    try { btn.click(); } catch {}
  }

  function collapseLiveChatIfNeeded() {
    if (liveChatCollapseHandled || liveChatNavigationPending || !f("hideLiveChat") || !isWatchPage()) {
      cancelLiveChatCollapseRetry();
      return;
    }
    if (liveChatCollapseInProgress) return;

    const frame = document.querySelector("ytd-live-chat-frame");
    if (frame?.hasAttribute("collapsed")) {
      liveChatCollapseHandled = true;
      window.__cpaLiveChatCollapseHandled = true;
      detachLiveChatObserver();
      return;
    }

    const closeBtn = findLiveChatPanelCloseButton();
    if (!closeBtn) {
      scheduleLiveChatCollapseRetry();
      return;
    }
    cancelLiveChatCollapseRetry();
    liveChatCollapseInProgress = true;
    liveChatClickAttempts++;

    if (liveChatObserver) {
      liveChatObserver.disconnect();
      liveChatObserverTarget = null;
      try {
        fireUserLikeClick(closeBtn);
      } finally {
        liveChatObserver.takeRecords();
        reAttachLiveChatObserver(true);
      }
    } else {
      fireUserLikeClick(closeBtn);
    }

    schedulePreHideRelease();
  }

  let scanScheduled = false;
  let scanRaf = 0;
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    scanRaf = requestAnimationFrame(() => {
      scanRaf = 0;
      scanScheduled = false;
      if (!active || !isVideoFilterPage()) return;
      applySearchGridStyle();
      removeDistractions();
      highlightThumbnails();
      highlightMismatchedVideos();
      purgeFeedDistractions();
    });
  }

  /**
   * 有効化された機能群を 3 つのスキャンパスに集約して実行する。
   *
   * 旧実装は 13 機能 ON 時に最大 13 回の document-wide querySelectorAll を直列実行していたが、
   * 機能ドメインごとに以下のように統合することで最大 3 回に削減（O(K×M) → O(M)）:
   *   1. 個別 renderer タグ系（shelf / cardList / channel / reel / course / secondary）
   *      → 1 つの `:is(...)` セレクタに結合した 1 回の querySelectorAll で削除
   *   2. ytd-video-renderer 属性判定系（shortsBtn / live / verified / artist / watched / chapter）
   *      → 全 ytd-video-renderer を 1 回取得し、1 ループで属性チェック
   *   3. playlist / mix（独立した `.yt-lockup-view-model--horizontal` の badge/href 判定）
   *      → 1 回の querySelectorAll
   *
   * いずれの機能も OFF なら対応するパスをスキップ。
   */
  function removeDistractions() {
    if (!isResultsPage()) return;

    const tagSelectors = [];
    if (f("shelf")) {
      tagSelectors.push("#primary .ytd-two-column-search-results-renderer ytd-shelf-renderer");
    }
    if (f("cardList")) {
      tagSelectors.push("ytd-horizontal-card-list-renderer.ytd-item-section-renderer:not(:first-child)");
    }
    if (f("channel")) {
      tagSelectors.push("#primary .ytd-two-column-search-results-renderer ytd-channel-renderer");
    }
    if (f("reel")) {
      tagSelectors.push("#primary .ytd-two-column-search-results-renderer ytd-reel-shelf-renderer");
      tagSelectors.push("grid-shelf-view-model");
    }
    if (f("secondary")) {
      tagSelectors.push("ytd-secondary-search-container-renderer");
    }
    if (tagSelectors.length > 0) {
      document.querySelectorAll(`:is(${tagSelectors.join(",")})`).forEach((el) => {
        if (el.isConnected && !SearchFixer.isInHiddenPage(el)) el.remove();
      });
    }
    if (f("course")) {
      document.querySelectorAll("#primary yt-lockup-view-model").forEach((item) => {
        if (!item.isConnected || SearchFixer.isInHiddenPage(item)) return;
        const isCourse = Array.from(item.querySelectorAll("badge-shape, .ytBadgeShapeText"))
          .some((badge) => COURSE_BADGE_RE.test(badgeLabel(badge.textContent)));
        if (isCourse) item.remove();
      });
    }

    const checkShortsBtn = f("shortsBtn");
    const checkLive = f("live");
    const checkVerified = f("verified");
    const checkArtist = f("artist");
    const checkWatched = f("watched");
    const checkChapter = f("chapter");
    const checkMembersOnly = f("membersOnly");
    if (checkShortsBtn || checkLive || checkMembersOnly || checkVerified || checkArtist || checkWatched || checkChapter) {
      try {
        document
          .querySelectorAll("#primary ytd-item-section-renderer ytd-video-renderer")
          .forEach((renderer) => {
            if (!renderer.isConnected || SearchFixer.isInHiddenPage(renderer)) return;
            if (checkShortsBtn && renderer.querySelector("ytd-thumbnail a#thumbnail[href*='/shorts/']")) {
              renderer.remove();
              return;
            }
            if (checkLive && renderer.querySelector("#badges .ytBadgeShapeLive")) {
              renderer.remove();
              return;
            }
            if (checkLive || checkMembersOnly) {
              const badges = renderer.querySelectorAll("#badges .ytBadgeShapeText, #badges .yt-badge-shape__text, #badges > div > p");
              for (const badge of badges) {
                const text = badgeLabel(badge.textContent);
                if ((checkLive && FEED_LIVE_BADGE_TEXTS.has(text))
                  || (checkMembersOnly && FEED_MEMBERS_ONLY_BADGE_TEXTS.has(text))) {
                  renderer.remove();
                  return;
                }
              }
            }
            if (checkVerified || checkArtist) {
              const labels = Array.from(renderer.querySelectorAll("badge-shape[aria-label]"))
                .map((badge) => badgeLabel(badge.getAttribute("aria-label")));
              if ((checkVerified && labels.some((label) => VERIFIED_BADGE_LABELS.has(label)))
                || (checkArtist && labels.some((label) => ARTIST_BADGE_LABELS.has(label) || label.includes("公式アーティスト")))) {
                renderer.remove();
                return;
              }
            }
            if (checkWatched && renderer.querySelector("ytd-thumbnail-overlay-resume-playback-renderer")) {
              renderer.remove();
              return;
            }
            if (checkChapter && renderer.querySelector("ytd-expandable-metadata-renderer")) {
              renderer.remove();
              return;
            }
          });
      } catch {}
    }

    if (f("playlist") || f("mix")) {
      const checkPlaylist = f("playlist");
      const checkMix = f("mix");
      try {
        document.querySelectorAll("yt-lockup-view-model").forEach((item) => {
          if (!item.isConnected || SearchFixer.isInHiddenPage(item)) return;
          let isPlaylist = false;
          let isMix = false;
          const badgeTexts = Array.from(
            item.querySelectorAll(".ytBadgeShapeHost, .yt-badge-shape__text")
          ).map((b) => (b.textContent ?? "").trim());
          if (badgeTexts.some((t) => FEED_MIX_BADGE_TEXTS.has(t))) {
            isMix = true;
          } else if (badgeTexts.some((t) => FEED_PLAYLIST_BADGE_RE.test(t))) {
            isPlaylist = true;
          } else {
            const link = item.querySelector('a[href*="list="]');
            const href = link?.getAttribute("href") ?? "";
            if (href.includes("&list=RD") || href.includes("&start_radio=1")) {
              isMix = true;
            } else if (href.includes("/playlist?list=") || href.includes("&list=")) {
              isPlaylist = true;
            }
          }
          if (checkPlaylist && isPlaylist) item.remove();
          else if (checkMix && isMix) item.remove();
        });
      } catch {}
    }

    applyChannelBlocklist();

    applyForeignChannelFilter();
  }

  /**
   * YouTube ホームの公式「このチャンネルは表示しない」に相当する機能を検索結果に提供する。
   *
   *   1. 登録済みチャンネル（blockedChannelKeys）の動画カード (ytd-video-renderer) /
   *      チャンネルカード (ytd-channel-renderer) を検索結果から除去
   *   2. 未登録チャンネルのカードには hover 表示の 🚫 登録ボタンを注入
   *      （クリックで storage に追記 → storage.onChanged → 本関数の再実行で即時除去）
   *
   * 照合キーは `SearchFixer.extractChannelKeyFromHref`（"@handle" 小文字 or "UC..."）。
   * removeDistractions から呼ばれるため isResultsPage() ゲート済み。機能 OFF 時は
   * 注入済みボタンを全撤去する（onSettingsChanged の master OFF / ページ離脱経路からも呼ばれる）。
   */
  const BLOCK_BTN_CLASS = "__cpa-sfx-block-btn";
  const BLOCK_NOTE_CLASS = "__cpa-sfx-block-note";
  const BLOCK_NOTE_MS = 8000;

  function removeAllBlockButtons() {
    document.querySelectorAll(`.${BLOCK_BTN_CLASS}, .${BLOCK_NOTE_CLASS}`).forEach((el) => el.remove());
  }

  /**
   * ytd-video-renderer はレスポンシブ切替用に `ytd-channel-name` を複数 (非表示バリアント込み) 保持
   * している実機確認済みの罠がある。素朴な querySelector は文書順で先に現れる非表示側を掴んでしまい、
   * ensureBlockButton の挿入先がその非表示コンテナ内になってボタンが永久に見えなくなる。
   * `offsetParent !== null`（自身 or 祖先が display:none だと null になる）で実際に描画されている
   * 要素を選び、全滅時のみ先頭にフォールバックする。
   */
  function pickVisibleChannelName(renderer) {
    const candidates = renderer.querySelectorAll("ytd-channel-name");
    for (const el of candidates) {
      if (el.offsetParent !== null) return el;
    }
    return candidates[0] ?? null;
  }

  /** カード内のチャンネルリンク（`ytd-channel-name` 配下の a[href]）から key / name / 注入先を解決する。 */
  function resolveChannelInfo(renderer) {
    const channelName = pickVisibleChannelName(renderer);
    const link = channelName?.querySelector("a[href]") ?? renderer.querySelector("#main-link[href]");
    const href = link?.getAttribute("href") ?? "";
    const key = SearchFixer.extractChannelKeyFromHref(href);
    if (!key) return null;
    const name = (link?.textContent ?? "").trim() || renderer.querySelector("#text.ytd-channel-name")?.textContent?.trim() || key;
    return { key, name, channelName: channelName || link };
  }

  /** 登録ボタンをチャンネル名の隣に注入（既存があれば dataset のみ更新 — SPA の renderer 再利用対応）。 */
  function ensureBlockButton(info) {
    if (!chrome.runtime?.id) return;
    const host = info.channelName?.parentElement;
    if (!host) return;
    let btn = host.querySelector(`:scope > .${BLOCK_BTN_CLASS}`);
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = BLOCK_BTN_CLASS;
      btn.textContent = "🚫";
      btn.title = chrome.i18n.getMessage("sfBlockChannelBtnTitle") || "Hide this channel from search results";
      btn.setAttribute("aria-label", btn.title);
      btn.addEventListener("click", onBlockButtonClick);
      info.channelName.insertAdjacentElement("afterend", btn);
    }
    if (btn.dataset.cpaChannelKey !== info.key) removeBlockNote(btn);
    btn.dataset.cpaChannelKey = info.key;
    btn.dataset.cpaChannelName = info.name;
  }

  function removeBlockNote(btn) {
    const note = btn.nextElementSibling;
    if (note?.classList.contains(BLOCK_NOTE_CLASS)) note.remove();
  }

  /** ブロックできなかった理由を、押したボタンの隣に少しの間だけ出す。 */
  function showBlockNote(btn, message) {
    removeBlockNote(btn);
    const note = document.createElement("span");
    note.className = BLOCK_NOTE_CLASS;
    note.setAttribute("role", "alert");
    note.textContent = message;
    btn.insertAdjacentElement("afterend", note);
    setTimeout(() => note.remove(), BLOCK_NOTE_MS);
  }

  /** 登録ボタン click: 追記を background の共通キューへ送り、他の更新と直列化する。 */
  async function onBlockButtonClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (!chrome.runtime?.id) return;
    const btn = e.currentTarget;
    const key = btn?.dataset?.cpaChannelKey;
    const name = btn?.dataset?.cpaChannelName || key;
    if (!key) return;
    removeBlockNote(btn);
    try {
      const result = await chrome.runtime.sendMessage({
        action: "UPDATE_BLOCKED_CHANNELS", operation: "add", key, name,
      });
      if (!result?.ok) throw new Error(result?.error || "storage-failed");
    } catch (err) {
      console.warn("[Vuora] チャンネルブロックリストの保存に失敗:", err);
      if (!chrome.runtime?.id || !btn.isConnected || btn.dataset.cpaChannelKey !== key) return;
      showBlockNote(btn, err?.message === "channel-limit"
        ? chrome.i18n.getMessage("sfBlockChannelLimit") || "The block list is full. Unblock channels you no longer need in the extension popup."
        : chrome.i18n.getMessage("sfBlockChannelFailed") || "Couldn't block this channel. Try again.");
    }
  }

  function applyChannelBlocklist() {
    if (!f("channelBlocklist")) {
      removeAllBlockButtons();
      return;
    }
    try {
      const renderers = document.querySelectorAll(
          "#primary ytd-item-section-renderer ytd-video-renderer, " +
          "#primary .ytd-two-column-search-results-renderer ytd-channel-renderer"
        );
      const decisions = [];
      for (const renderer of renderers) {
        if (!renderer.isConnected || SearchFixer.isInHiddenPage(renderer)) continue;
        const info = resolveChannelInfo(renderer);
        if (info) decisions.push({ renderer, info, remove: blockedChannelKeys.has(info.key) });
        else renderer.querySelectorAll(`.${BLOCK_BTN_CLASS}, .${BLOCK_NOTE_CLASS}`).forEach((el) => el.remove());
      }
      for (const decision of decisions) {
        if (!decision.renderer.isConnected) continue;
        if (decision.remove) decision.renderer.remove();
        else ensureBlockButton(decision.info);
      }
    } catch {}
  }

  /**
   * 「自分の国以外のチャンネル」の動画を検索結果 / フィードから除去する。
   *
   * YouTube 標準の検索フィルタには国の条件が存在せず（「場所」は動画のジオタグ絞り込みで別物）、
   * ホーム等のフィードにはフィルタ UI 自体が無いため独自実装する。判定は 2 段ハイブリッド:
   *
   *   1. 言語ヒューリスティック `SearchFixer.detectTextOrigin`（fetch ゼロ・即時）
   *   2. 1 が unknown のカードだけ、チャンネルの `/@handle/about` を **同一オリジン** fetch して
   *      `"country"` を読む（外部送信ゼロを維持。結果はチャンネル単位で sessionStorage キャッシュ）
   *
   * fail-open 原則: 判定が付かない間 / 国非公開チャンネル / fetch 失敗はすべて「残す」。
   * 自国チャンネルを誤って消すほうが、海外チャンネルが残るより体験を壊すため。
   */
  /** @type {{region: string|null, lang: string, aliases: Set<string>, knownCountries: Set<string>}|null} 自国情報（初回利用時に解決） */
  let foreignHomeInfo = null;
  /** @type {Map<string, "home"|"foreign"|"unknown">} チャンネルキー → 判定結果（メモリキャッシュ） */
  const foreignOriginCache = new Map();
  /** @type {Map<string, string>} 未取得チャンネルキー → about ページのパス（fetch 待ち行列） */
  const foreignFetchQueue = new Map();
  /** @type {Set<string>} fetch 実行中のチャンネルキー（重複発射防止） */
  const foreignFetchInFlight = new Set();
  /** @type {Map<string, {count: number, at: number}>} 取得に失敗したチャンネル（このページの間だけ覚える） */
  const foreignFetchFailures = new Map();
  /** @type {AbortController|null} 進行中の about 取得をまとめて中断するためのコントローラ */
  let foreignFetchAbort = null;
  /** このページセッションで消費した about 取得の本数（FOREIGN_FETCH_SESSION_MAX の予算管理） */
  let foreignFetchBudgetUsed = 0;
  /** 予算枯渇の警告を 1 回だけ出すためのフラグ（毎スキャンでログを埋めない） */
  let foreignBudgetExhaustedLogged = false;
  /** 適用パスの例外を 1 回だけ警告するためのフラグ（同上） */
  let foreignFilterErrorLogged = false;
  let foreignRescanScheduled = false;

  /**
   * 自国の国コードと、照合用の 2 つの集合を解決する。
   *
   *   - `aliases`: 自国を指す表記の集合（国コード + 各ロケールでの国名）
   *   - `knownCountries`: **各ロケールで表現しうる全 region 名**の集合
   *
   * `knownCountries` があることで「既知の国名だが自国ではない」= `foreign` と
   * 「そもそも国名として解決できない」= `unknown`（残す）を分離できる（/rere RC-H）。
   * about の国名は YouTube の UI 言語でローカライズされ、ブラウザの `navigator.languages` とは
   * 独立に決まるため、照合ロケールには **`document.documentElement.lang`（YouTube の UI 言語）**
   * も含める。旧実装は navigator 由来 2 ロケールのみで照合し、外れた場合に `foreign` へ倒して
   * 自国チャンネルを一括除去する破綻があった。
   */
  function getForeignHomeInfo() {
    if (foreignHomeInfo) return foreignHomeInfo;
    const languages = Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? Array.from(navigator.languages)
      : [navigator.language].filter(Boolean);
    const region = SearchFixer.resolveHomeRegion(languages);
    const lang = (languages[0] || "").toLowerCase().split("-")[0];
    const aliases = new Set();
    const knownCountries = new Set();
    if (region) {
      /**
       * 既知の国名集合を作るための候補コード（AA〜ZZ の 676 通り）。
       * `Intl` は region コードの列挙 API を持たないため総当たりで引き、`Intl.DisplayNames` が
       * 変換できたものだけを既知の国名として採用する（未割り当てコードは入力がそのまま返る）。
       * ハードコードした国コード表を持たずに済み、ICU の更新にも自動追従する。
       * 生成は getForeignHomeInfo の初回呼び出し 1 回だけ。
       */
      const regionCodes = (() => {
        const out = [];
        for (let a = 65; a <= 90; a++) {
          for (let b = 65; b <= 90; b++) out.push(String.fromCharCode(a, b));
        }
        return out;
      })();
      aliases.add(region.toLowerCase());
      const pageLang = document.documentElement.getAttribute("lang");
      const locales = [pageLang, ...languages, "en"].filter(Boolean);
      const seenLocale = new Set();
      for (const locale of locales) {
        if (seenLocale.has(locale)) continue;
        seenLocale.add(locale);
        try {
          const display = new Intl.DisplayNames([locale], { type: "region" });
          const homeName = display.of(region);
          if (homeName) aliases.add(String(homeName).trim().toLowerCase());
          for (const code of regionCodes) {
            const name = display.of(code);
            if (name && name !== code) knownCountries.add(String(name).trim().toLowerCase());
          }
        } catch {
        }
      }
    }
    foreignHomeInfo = { region, lang, aliases, knownCountries };
    return foreignHomeInfo;
  }

  function readForeignCache(key) {
    const mem = foreignOriginCache.get(key);
    if (mem) return mem;
    try {
      const raw = sessionStorage.getItem(SearchFixer.FOREIGN_CACHE_PREFIX + key);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || Date.now() - (data.ts || 0) > SearchFixer.FOREIGN_CACHE_TTL_MS) return null;
      if (data.region !== getForeignHomeInfo().region) return null;
      if (data.origin !== "home" && data.origin !== "foreign" && data.origin !== "unknown") return null;
      foreignOriginCache.set(key, data.origin);
      return data.origin;
    } catch {
      return null;
    }
  }

  function writeForeignCache(key, origin) {
    foreignOriginCache.set(key, origin);
    try {
      sessionStorage.setItem(
        SearchFixer.FOREIGN_CACHE_PREFIX + key,
        JSON.stringify({ origin, region: getForeignHomeInfo().region, ts: Date.now() })
      );
    } catch {
    }
  }

  /**
   * カードの判定を返す。未確定のチャンネルは about fetch を予約して "unknown"（= 残す）を返す。
   *
   * @param {string|null} key チャンネルキー（"@handle" 小文字 or "UC..."）
   * @param {string} text タイトル + チャンネル名
   * @param {string|null} href チャンネルへのリンク href（about ページ URL の組み立てに使う）
   */
  function classifyCardOrigin(key, text, href) {
    const home = getForeignHomeInfo();
    if (!home.region) return "unknown";
    const byText = SearchFixer.detectTextOrigin(text, home.lang, home.region);
    if (byText !== "unknown") return byText;
    if (!key) return "unknown";
    const cached = readForeignCache(key);
    if (cached) return cached;
    enqueueForeignCountryFetch(key, href);
    return "unknown";
  }

  /**
   * about ページ取得を待ち行列に積む（同一チャンネルは 1 回だけ）。
   * セッション内の総取得数は `FOREIGN_FETCH_SESSION_MAX` で打ち切る（/rere RC-I）。
   * 固有スクリプトを持たない言語圏（en / de / fr 等）では全カードが判定不能になり、
   * 1 件 1〜3 MB の about ページを無制限に取りにいく経路があったため上限を設ける。
   */
  function enqueueForeignCountryFetch(key, href) {
    if (restorePending) return;
    if (foreignFetchInFlight.has(key) || foreignFetchQueue.has(key)) return;
    const failure = foreignFetchFailures.get(key);
    if (failure && (failure.count >= SearchFixer.FOREIGN_FETCH_FAILURE_MAX
      || Date.now() - failure.at < SearchFixer.FOREIGN_FETCH_RETRY_MS)) return;
    if (foreignFetchBudgetUsed >= SearchFixer.FOREIGN_FETCH_SESSION_MAX) {
      if (!foreignBudgetExhaustedLogged) {
        foreignBudgetExhaustedLogged = true;
        console.warn(
          `[Vuora] 海外チャンネル除外: about 取得の上限 ${SearchFixer.FOREIGN_FETCH_SESSION_MAX} 件に達したため、以降は判定を保留します（未判定のチャンネルは除外されません）`
        );
      }
      return;
    }
    const path = typeof href === "string" ? href.match(/^\/(?:@[^/?#]+|channel\/UC[\w-]+)/)?.[0] : null;
    if (!path) return;
    foreignFetchBudgetUsed++;
    foreignFetchQueue.set(key, path);
    pumpForeignCountryFetch();
  }

  /**
   * 待ち行列を同時実行数の上限まで消化する。
   * 機能 OFF / orphan 化のときは発射せずキューを捨てる（/rere RC-A: 旧実装は OFF 後も
   * キューが最後まで排水され、切ったはずの機能が MB 単位の取得を続けていた）。
   */
  function pumpForeignCountryFetch() {
    if (!chrome.runtime?.id || !active || !f("hideForeignChannels")) {
      abortForeignCountryFetch();
      return;
    }
    while (
      foreignFetchInFlight.size < SearchFixer.FOREIGN_FETCH_CONCURRENCY &&
      foreignFetchQueue.size > 0
    ) {
      const [key, path] = foreignFetchQueue.entries().next().value;
      foreignFetchQueue.delete(key);
      foreignFetchInFlight.add(key);
      void fetchChannelOrigin(key, path);
    }
  }

  /**
   * 待ち行列を破棄し、進行中の about 取得を中断する（chrome API 非依存なので orphan 後も安全）。
   * master OFF / サブ機能 OFF / ページ離脱 / orphan 化のすべてから呼ぶ。
   */
  function abortForeignCountryFetch() {
    foreignFetchBudgetUsed = Math.max(0, foreignFetchBudgetUsed - foreignFetchQueue.size);
    foreignFetchQueue.clear();
    try { foreignFetchAbort?.abort(); } catch {}
    foreignFetchAbort = null;
  }

  /**
   * チャンネルの about ページを same-origin fetch して国を判定し、キャッシュに書いて再スキャンする。
   * search-fixer.js の `/feed/channels` 取得と同じ same-origin 認証 fetch パターン
   * （`credentials: "same-origin"` + `redirect: "manual"`）。外部 CDN 向けの 4 原則とは別物。
   *
   * 判定は 3 値で、**確定できたときだけキャッシュする**（/rere RC-B）。旧実装は fetch 失敗も
   * 「国非公開の確定 unknown」と同じ値で永続化し、一時的な通信断がそのチャンネルの再判定を
   * 恒久的に潰していた。
   */
  async function fetchChannelOrigin(key, path) {
    const requestAbort = foreignFetchAbort || new AbortController();
    foreignFetchAbort = requestAbort;
    let origin = null;
    try {
      if (!chrome.runtime?.id) return;
      const res = await fetch(`${path}/about`, {
        credentials: "same-origin",
        redirect: "manual",
        signal: AbortSignal.any([
          requestAbort.signal,
          AbortSignal.timeout(SearchFixer.FOREIGN_FETCH_TIMEOUT_MS),
        ]),
      });
      if (res.ok) {
        const country = SearchFixer.parseChannelCountry(await res.text());
        const home = getForeignHomeInfo();
        origin = country
          ? SearchFixer.classifyCountryName(country, home.aliases, home.knownCountries)
          : "unknown";
      }
    } catch {
    } finally {
      if (requestAbort.signal.aborted) origin = null;
      foreignFetchInFlight.delete(key);
      if (origin) {
        writeForeignCache(key, origin);
        foreignFetchFailures.delete(key);
      }
      else if (requestAbort.signal.aborted) foreignFetchBudgetUsed--;
      else foreignFetchFailures.set(key, { count: (foreignFetchFailures.get(key)?.count ?? 0) + 1, at: Date.now() });
      pumpForeignCountryFetch();
      if (origin === "foreign") scheduleForeignRescan();
    }
  }

  /** fetch 結果を反映する再スキャン。1 フレーム 1 回に coalesce する。 */
  function scheduleForeignRescan() {
    if (foreignRescanScheduled) return;
    foreignRescanScheduled = true;
    requestAnimationFrame(() => {
      foreignRescanScheduled = false;
      if (!chrome.runtime?.id || !active || !f("hideForeignChannels")) return;
      removeDistractions();
      purgeFeedDistractions();
    });
  }

  /** 検索結果ページ (ytd-video-renderer / ytd-channel-renderer) への適用。 */
  function applyForeignChannelFilter() {
    if (!f("hideForeignChannels")) {
      abortForeignCountryFetch();
      return;
    }
    try {
      const renderers = document.querySelectorAll(
        "#primary ytd-item-section-renderer ytd-video-renderer, " +
        "#primary .ytd-two-column-search-results-renderer ytd-channel-renderer"
      );
      for (const renderer of renderers) {
        if (!renderer.isConnected || SearchFixer.isInHiddenPage(renderer)) continue;
        const link = renderer.querySelector('a[href^="/@"], a[href^="/channel/"]');
        const href = link?.getAttribute("href") ?? null;
        const key = SearchFixer.extractChannelKeyFromHref(href);
        const title = renderer.querySelector("#video-title")?.textContent ?? "";
        const channelName = [
          ...renderer.querySelectorAll("ytd-channel-name"),
          ...renderer.querySelectorAll('a[href^="/@"], a[href^="/channel/"]'),
        ].map(extractCleanText).find(Boolean) ?? "";
        if (classifyCardOrigin(key, `${title} ${channelName}`, href) === "foreign") {
          renderer.remove();
        }
      }
    } catch (err) {
      if (!foreignFilterErrorLogged) {
        foreignFilterErrorLogged = true;
        console.warn("[Vuora] 海外チャンネル除外の適用に失敗:", err);
      }
    }
  }

  /** フィードの yt-lockup-view-model 1 件分の判定（purgeFeedDistractions のループから呼ぶ）。 */
  function isForeignLockup(lockup) {
    const link = lockup.querySelector(
      '.ytLockupMetadataViewModelMetadata a.ytAttributedStringLink[href^="/channel/"], ' +
      '.ytLockupMetadataViewModelMetadata a.ytAttributedStringLink[href^="/@"]'
    );
    const href = link?.getAttribute("href") ?? null;
    const key = SearchFixer.extractChannelKeyFromHref(href);
    const titleEl = lockup.querySelector('a[href*="/watch"][title]');
    const title = titleEl?.getAttribute("title") ?? lockup.querySelector("h3")?.textContent ?? "";
    const channelName = link?.textContent ?? "";
    return classifyCardOrigin(key, `${title} ${channelName}`, href) === "foreign";
  }

  /**
   * フィードページで yt-lockup-view-model 配下の動画フィルタを実行する。
   *
   * 判定対象は ChromeMCP 実機検証済みの 5 機能 + チャンネルブロックリスト:
   *   - shortsBtn: a[href*="/shorts/"] を含むカード
   *   - playlist:  playlist?list= リンク or "N 本の動画" / "N videos" バッジ
   *   - mix:       &list=RD リンク or "ミックスリスト" バッジ
   *   - watched:   .ytThumbnailOverlayProgressBarHostWatchedProgressBar overlay
   *   - live:      バッジテキストが "LIVE" / "PREMIERE" / "ライブ配信中" / "プレミア公開"
   *   - channelBlocklist: メタデータ内のチャンネル名リンク (`resolveLockupChannelKey`) が
   *     登録済みチャンネルキーと一致するカード（2026-07-14 追加、検索結果限定から拡張）
   *   - hideForeignChannels: 自国以外のチャンネルのカード（`isForeignLockup`。文字種で即決できない
   *     ものは about ページ取得の完了後に `scheduleForeignRescan` 経由で後追い除去される）
   *
   * verified / artist は yt-lockup-view-model 配下のセレクタ未確定で次版持ち越し。
   * shelf / cardList / course / channel / secondary / chapter / reel は検索ページ固有 DOM の
   * ため対応 DOM がフィードに存在せず実装不要（既存 removeDistractions のみで完結）。
   *
   * 削除対象は親 `ytd-rich-item-renderer` ごと（リッチグリッド構造の整合性維持）。
   * 親が無い場合は lockup 自身を remove。
   */
  const FEED_PLAYLIST_BADGE_RE = /^\d+\s*本の動画$|^\d+\s*videos?$/i;
  const FEED_MIX_BADGE_TEXTS = new Set([
    "ミックスリスト",
    "Mix",
  ]);
  const FEED_LIVE_BADGE_TEXTS = new Set([
    "LIVE", "PREMIERE",
    "ライブ", "ライブ配信中",
    "プレミア", "プレミア公開",
    "ステーション", "STATION",
  ]);
  const badgeLabel = (text) => (text ?? "").replace(/\u00a0/g, " ").replace(/’/g, "'").trim();
  const FEED_MEMBERS_ONLY_BADGE_TEXTS = new Set([
    "メンバー限定", "Members only", "Nur für Kanalmitglieder", "Réservé aux membres",
    "Solo para miembros", "Só para membros", "회원 전용", "会员专享", "頻道會員專屬",
  ]);
  const VERIFIED_BADGE_LABELS = new Set([
    "Verified", "確認済み", "Bestätigt", "Verificada", "Validé", "인증됨", "Verificado", "已验证", "已驗證",
  ]);
  const ARTIST_BADGE_LABELS = new Set([
    "Official Artist Channel", "公式アーティスト チャンネル", "Offizieller Künstlerkanal", "Canal oficial de artista",
    "Chaîne d'artiste officielle", "공식 아티스트 채널", "Canal oficial do artista", "音乐人官方频道", "藝人官方頻道",
  ]);
  const COURSE_BADGE_RE = /^(?:\d[\d.,]*\s*(?:回のレッスン|lessons?|Lektion(?:en)?|lección|lecciones|leçons?|lição|lições|节课|堂課)|강의\s*\d[\d,]*개)$/i;

  /**
   * yt-lockup-view-model 内のチャンネル名リンクからブロックリスト照合用キーを取り出す（実機確認済み）。
   * ホーム / フィード系の縦型カードはチャンネル名がメタデータ内で
   * `a.ytAttributedStringLink[href="/channel/UC..."|"/@handle"]` としてリンク化されているが、
   * 視聴ページの関連動画欄（コンパクトカード variant）ではプレーンテキストでリンクが無く
   * 取得不能（null を返し、呼び出し側で安全に skip される）。
   */
  function resolveLockupChannelKey(lockup) {
    const link = lockup.querySelector(
      '.ytLockupMetadataViewModelMetadata a.ytAttributedStringLink[href^="/channel/"], ' +
      '.ytLockupMetadataViewModelMetadata a.ytAttributedStringLink[href^="/@"]'
    );
    return SearchFixer.extractChannelKeyFromHref(link?.getAttribute("href"));
  }

  function applySubscriptionsRelevant(enabled = active && features.hideSubscriptionsRelevant === true) {
    const hide = enabled && location.pathname === "/feed/subscriptions";
    for (const section of document.querySelectorAll("ytd-rich-section-renderer")) {
      const heading = section.querySelector("ytd-rich-shelf-renderer #rich-shelf-header h2");
      const titles = Array.from(heading?.querySelectorAll("#title") ?? []);
      const title = (titles.length > 1 ? visibleTitle(titles, section) : heading)?.textContent?.trim();
      section.classList.toggle("__cpa-sfx-hide-subs-relevant",
        hide && /^(関連が強い|Most relevant)$/i.test(title ?? ""));
    }
  }

  /**
   * YouTube は棚の要素を別の棚に使い回し、前の見出しを display:none のまま先頭に残す。
   * 今の棚の見出しとして、隠れていない最初のものを返す（section 自身の非表示は見ない）。
   */
  function visibleTitle(titles, section) {
    return titles.find((title) => {
      for (let el = title; el && el !== section; el = el.parentElement) {
        if (getComputedStyle(el).display === "none") return false;
      }
      return true;
    });
  }

  function purgeFeedDistractions() {
    applySubscriptionsRelevant();
    if (!isFeedPage()) return;

    if (f("removeFeedSections")) {
      const topicSections = document.querySelectorAll(
        "ytd-rich-section-renderer:has(ytd-chips-shelf-with-video-shelf-renderer)"
      );
      for (const section of topicSections) {
        if (!section.isConnected || SearchFixer.isInHiddenPage(section)) continue;
        const isTopic = (el) => /その他のトピック|Topics for you/.test(el.textContent ?? "");
        if (!isTopic(section)) continue;
        const labels = Array.from(section.querySelectorAll("*"))
          .filter((el) => isTopic(el) && !Array.from(el.children).some(isTopic));
        if (visibleTitle(labels, section)) section.remove();
      }

      const sections = document.querySelectorAll("ytd-rich-section-renderer");
      for (const section of sections) {
        if (!section.isConnected || SearchFixer.isInHiddenPage(section)) continue;
        const title = visibleTitle(
          Array.from(section.querySelectorAll("#title, yt-formatted-string"))
            .filter((el) => !el.closest("ytd-rich-item-renderer")),
          section
        );
        const titleText = title?.textContent ?? "";
        if (
          titleText.includes("ニュース速報") || titleText.includes("Breaking news") ||
          titleText.includes("ゲームルーム") || titleText.includes("Game Room") ||
          title?.closest('a[href^="/playables"]')
        ) {
          section.remove();
        }
      }
    }

    const checkShortsBtn = f("shortsBtn");
    const checkLive = f("live");
    const checkPlaylist = f("playlist");
    const checkMix = f("mix");
    const checkWatched = f("watched") && location.pathname !== "/feed/history";
    const checkMembersOnly = f("membersOnly");
    const checkChannelBlocklist = f("channelBlocklist") && blockedChannelKeys.size > 0;
    const checkForeign = f("hideForeignChannels");
    if (
      !(checkShortsBtn || checkLive || checkPlaylist || checkMix || checkWatched ||
        checkMembersOnly || checkChannelBlocklist || checkForeign)
    ) return;

    const lockups = document.querySelectorAll("yt-lockup-view-model");
    for (const lockup of lockups) {
      if (!lockup.isConnected || SearchFixer.isInHiddenPage(lockup)) continue;
      let shouldRemove = false;

      if (checkShortsBtn && lockup.querySelector('a[href*="/shorts/"]')) {
        shouldRemove = true;
      }
      else if (
        checkWatched &&
        lockup.querySelector(".ytThumbnailOverlayProgressBarHostWatchedProgressBar")
      ) {
        shouldRemove = true;
      }
      else if (checkChannelBlocklist && blockedChannelKeys.has(resolveLockupChannelKey(lockup))) {
        shouldRemove = true;
      }
      else if (checkForeign && isForeignLockup(lockup)) {
        shouldRemove = true;
      }
      else if (checkMix || checkPlaylist || checkLive || checkMembersOnly) {
        const badges = Array.from(lockup.querySelectorAll(".ytBadgeShapeHost"));
        const badgeTexts = badges.map((b) => badgeLabel(b.textContent));
        if (
          checkMix &&
          (badgeTexts.some((t) => FEED_MIX_BADGE_TEXTS.has(t)) ||
            !!lockup.querySelector('a[href*="&list=RD"]'))
        ) {
          shouldRemove = true;
        }
        else if (
          checkPlaylist &&
          (badgeTexts.some((t) => FEED_PLAYLIST_BADGE_RE.test(t)) ||
            !!lockup.querySelector('a[href*="playlist?list"]'))
        ) {
          shouldRemove = true;
        }
        else if (checkLive && (badgeTexts.some((t) => FEED_LIVE_BADGE_TEXTS.has(t))
          || !!lockup.querySelector(".ytBadgeShapeThumbnailLive"))) {
          shouldRemove = true;
        }
        else if (checkMembersOnly && badgeTexts.some((t) => FEED_MEMBERS_ONLY_BADGE_TEXTS.has(t))) {
          shouldRemove = true;
        }
      }

      if (shouldRemove) {
        const parent = lockup.closest("ytd-rich-item-renderer");
        if (parent && parent.isConnected) parent.remove();
        else lockup.remove();
      }
    }
  }

  function highlightThumbnails() {
    if (!isResultsPage()) return;
    const enabled = f("highlightThumb");
    const root = document.documentElement;
    if (!enabled && !root.classList.contains("__cpa-sfx-thumb-applied")) return;
    const isDark = root.hasAttribute("dark");
    const items = document.querySelectorAll(
      "ytd-video-renderer.style-scope.ytd-item-section-renderer"
    );
    const want = enabled ? (isDark ? "__cpa-sfx-thumb-dark" : "__cpa-sfx-thumb-light") : null;
    items.forEach((el) => {
      const cls = el.classList;
      for (const name of ["__cpa-sfx-thumb-dark", "__cpa-sfx-thumb-light"]) {
        if (name !== want && cls.contains(name)) cls.remove(name);
      }
      if (want && !cls.contains(want)) cls.add(want);
    });
    if (enabled && items.length > 0) {
      root.classList.add("__cpa-sfx-thumb-applied");
    } else {
      root.classList.remove("__cpa-sfx-thumb-applied");
    }
  }

  function clearThumbnailHighlight() {
    if (!document.documentElement.classList.contains("__cpa-sfx-thumb-applied")) return;
    document.documentElement.classList.remove("__cpa-sfx-thumb-applied");
    document
      .querySelectorAll(".__cpa-sfx-thumb-dark, .__cpa-sfx-thumb-light")
      .forEach((el) => el.classList.remove("__cpa-sfx-thumb-dark", "__cpa-sfx-thumb-light"));
  }

  function applyDemoteStyleInjection() {
    const enabled = f("demoteUnmatched");
    const existing = document.getElementById(STYLE_ID_DEMOTE);
    if (!enabled) {
      if (!existing) return;
      existing.remove();
      document
        .querySelectorAll(`.${CLASS_DEMOTED}`)
        .forEach((el) => el.classList.remove(CLASS_DEMOTED));
      clearProcessedMarks();
      return;
    }
    if (existing) return;
    const style = document.createElement("style");
    style.id = STYLE_ID_DEMOTE;
    style.textContent = `
      .${CLASS_DEMOTED} {
        opacity: 0.45;
        filter: grayscale(100%);
        transition: opacity 200ms ease, filter 200ms ease;
      }
      .${CLASS_DEMOTED} .metadata-snippet-container,
      .${CLASS_DEMOTED} #description-text { display: none !important; }
      .${CLASS_DEMOTED}:hover,
      .${CLASS_DEMOTED}:focus-within {
        opacity: 1;
        filter: grayscale(0%);
        background-color: rgba(192, 96, 90, 0.04);
      }
      .${CLASS_DEMOTED}:hover .metadata-snippet-container,
      .${CLASS_DEMOTED}:hover #description-text,
      .${CLASS_DEMOTED}:focus-within .metadata-snippet-container,
      .${CLASS_DEMOTED}:focus-within #description-text { display: block !important; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  const STOP_WORDS = new Set([
    "a", "an", "the", "is", "are", "of", "in", "on", "at", "for", "with", "by", "and", "or",
  ]);

  function highlightMismatchedVideos() {
    if (!isResultsPage()) return;
    if (!f("demoteUnmatched")) return;

    const params = new URLSearchParams(location.search);
    const query = (params.get("search_query") ?? "").trim();

    const keywords = query
      .toLowerCase()
      .split(/\s+/)
      .map((w) => w.replace(/^["“”＂]+|["“”＂]+$/g, ""))
      .filter((w) => w !== "" && !/^[a-z0-9]$/.test(w) && !STOP_WORDS.has(w));
    if (keywords.length === 0) {
      document.querySelectorAll(`.${CLASS_DEMOTED}`).forEach((el) => el.classList.remove(CLASS_DEMOTED));
      clearProcessedMarks();
      return;
    }

    document.querySelectorAll("ytd-video-renderer").forEach((video) => {
      const container = video.querySelector("#dismissible");
      if (!container) return;
      const titleText = (video.querySelector("#video-title")?.textContent ?? "").toLowerCase();
      if (!titleText.trim()) {
        container.classList.remove(CLASS_DEMOTED);
        demoteSignatures.delete(video);
        return;
      }
      const desc = video.querySelector(".metadata-snippet-text");
      const descText = desc ? (desc.textContent ?? "").toLowerCase() : "";
      const signature = JSON.stringify([keywords, titleText, descText]);
      if (demoteSignatures.get(video) === signature) return;
      demoteSignatures.set(video, signature);
      const hasMatch = keywords.some((kw) => titleText.includes(kw) || descText.includes(kw));
      container.classList.toggle(CLASS_DEMOTED, !hasMatch);
    });
  }

  function removeCommentsToggle() {
    commentsToggle?.remove();
    commentsToggle = null;
  }

  function stopCommentsControl() {
    commentsObserver?.disconnect();
    commentsObserver = null;
    if (commentsScanRaf) cancelAnimationFrame(commentsScanRaf);
    commentsScanRaf = 0;
    removeCommentsToggle();
    document.documentElement.classList.remove("__cpa-sfx-hide-comments");
  }

  function updateCommentsControl() {
    const comments = document.querySelector("ytd-comments#comments");
    if (!comments?.parentElement) {
      removeCommentsToggle();
      return;
    }
    if (!commentsToggle) {
      commentsToggle = document.createElement("button");
      commentsToggle.type = "button";
      commentsToggle.className = "__cpa-sfx-comments-toggle";
      commentsToggle.addEventListener("click", () => {
        commentsRevealed = !commentsRevealed;
        applyWatchPageClasses();
      });
    }
    const label = chrome.i18n.getMessage(commentsRevealed ? "sfHideCommentsButton" : "sfShowCommentsButton");
    if (commentsToggle.textContent !== label) commentsToggle.textContent = label;
    commentsToggle.setAttribute("aria-expanded", String(commentsRevealed));
    if (commentsToggle.nextElementSibling !== comments) comments.before(commentsToggle);
  }

  function applyWatchPageClasses() {
    if (f("hideComments") && isWatchPage()) {
      document.documentElement.classList.toggle("__cpa-sfx-hide-comments", !commentsRevealed);
      updateCommentsControl();
      if (!commentsObserver) {
        commentsObserver = new MutationObserver(() => {
          if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
          if (commentsScanRaf) return;
          commentsScanRaf = requestAnimationFrame(() => {
            commentsScanRaf = 0;
            updateCommentsControl();
          });
        });
        commentsObserver.observe(document, { childList: true, subtree: true });
      }
    } else {
      stopCommentsControl();
      commentsRevealed = false;
    }
  }

  function applyHomeGridStyle() {
    const existing = document.getElementById(STYLE_ID_HOME_GRID);
    const fixedCols = gridItems === 4 || gridItems === 5 || gridItems === 6;
    const valid = active && isFeedPage() && (fixedCols || f("homeGrid"));
    if (!valid) {
      if (existing) existing.remove();
      return;
    }
    const columnsDecl = fixedCols
      ? `repeat(${gridItems}, minmax(0, 1fr))`
      : "repeat(var(--ytd-rich-grid-items-per-row, 3), minmax(0, 1fr))";
    const cssRule = `
      ytd-rich-grid-renderer > #contents {
        display: grid !important;
        grid-template-columns: ${columnsDecl} !important;
        grid-auto-flow: row dense !important;
        column-gap: 16px !important;
        row-gap: 24px !important;
        align-items: start !important;
      }
      ytd-rich-grid-renderer > #contents > ytd-rich-item-renderer {
        width: auto !important;
        max-width: none !important;
        min-width: 0 !important;
        margin: 0 !important;
      }
      /* 全幅の棚 (Shorts 等) と infinite scroll トリガ (continuation) は 1 行全幅。
       * continuation は display:none にすると IntersectionObserver が発火せず追加読み込みが
       * 止まるため、隠さず grid-column span のみでレイアウト維持する。 */
      ytd-rich-grid-renderer > #contents > ytd-rich-section-renderer,
      ytd-rich-grid-renderer > #contents > ytd-continuation-item-renderer {
        grid-column: 1 / -1 !important;
      }
    `;
    if (existing) {
      if (existing.textContent !== cssRule) existing.textContent = cssRule;
      return;
    }
    const style = document.createElement("style");
    style.id = STYLE_ID_HOME_GRID;
    style.textContent = cssRule;
    (document.head || document.documentElement).appendChild(style);
  }

  function applySearchGridStyle() {
    const existing = document.getElementById(STYLE_ID_SEARCH_GRID);
    const enabled = f("searchGrid") && isResultsPage();
    if (!enabled) {
      if (existing) existing.remove();
      document
        .querySelectorAll("#contents.yt-grid-active")
        .forEach((c) => c.classList.remove("yt-grid-active"));
      return;
    }
    document
      .querySelectorAll("ytd-search ytd-section-list-renderer > #contents")
      .forEach((c) => c.classList.add("yt-grid-active"));

    const cssRule = buildSearchGridCss(gridItems);
    if (existing) {
      if (existing.textContent !== cssRule) existing.textContent = cssRule;
      return;
    }
    const style = document.createElement("style");
    style.id = STYLE_ID_SEARCH_GRID;
    style.textContent = cssRule;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildSearchGridCss(columns) {
    const columnsDecl =
      columns >= 4
        ? `repeat(${columns}, minmax(0, 1fr))`
        : "repeat(var(--ytd-rich-grid-items-per-row, 3), minmax(0, 1fr))";
    return `
      ytd-search ytd-two-column-search-results-renderer {
        width: 100% !important;
        max-width: 98% !important;
        margin: 0 auto !important;
      }
      ytd-search ytd-two-column-search-results-renderer #primary {
        max-width: 100% !important;
        padding-right: 0 !important;
      }
      ytd-search ytd-item-section-renderer { max-width: 100% !important; }
      /* grid クラスは全 section を束ねる外側コンテナ
       * (ytd-section-list-renderer > #contents) に付く。これを単一グリッドにする。 */
      ytd-search #contents.yt-grid-active {
        display: grid !important;
        grid-template-columns: ${columnsDecl} !important;
        /* align-items:start + grid-auto-rows:max-content でカードが行内の最長カードに
         * 引き伸ばされず、各カードが自身のコンテンツ高さに収まる（subsChannelsGrid と同様）。 */
        align-items: start !important;
        grid-auto-rows: max-content !important;
        column-gap: 16px !important;
        row-gap: 28px !important;
        margin-top: 24px !important;
      }
      /* 中間ラッパ (各 section と内側 #contents) を display:contents で畳み、全 section の
       * ytd-video-renderer を外側グリッドの直接アイテムとして連続配置する。これをやらないと
       * section ごとに独立グリッドになり、追加読み込みの新 section が左端から再配置されて
       * 境界に隙間ができる。 */
      ytd-search #contents.yt-grid-active > ytd-item-section-renderer,
      ytd-search #contents.yt-grid-active ytd-item-section-renderer > #contents {
        display: contents !important;
      }
      /* 空の構造ラッパは hide（mid-stream で 1 セル占有して隙間を作るのを防ぐ）。
       * section 内の #continuations は旧トリガで通常空。広告も消す。 */
      ytd-search #contents.yt-grid-active ytd-item-section-renderer > #header,
      ytd-search #contents.yt-grid-active ytd-item-section-renderer > #spinner-container,
      ytd-search #contents.yt-grid-active ytd-item-section-renderer > #continuations,
      ytd-search #contents.yt-grid-active ytd-search-pyv-renderer,
      ytd-search #contents.yt-grid-active ytd-ad-slot-renderer {
        display: none !important;
      }
      /* infinite scroll の本体トリガ (外側 ytd-continuation-item-renderer) は display:none に
       * すると IntersectionObserver が発火せず追加読み込みが止まるため、隠さず全幅 span で
       * レイアウト維持する（末尾に来るので隙間は最下部のみで実害なし）。 */
      ytd-search #contents.yt-grid-active > ytd-continuation-item-renderer {
        grid-column: 1 / -1 !important;
      }
      /* 動画以外の横長要素（棚 / チャンネル / 横スクロールリスト / プレイリスト lockup 等）は
       * display:contents で外側グリッドのアイテムに昇格するので 1 行全幅にする。
       * （shelf/channel/reel 等は対応機能 ON 時は removeDistractions が DOM 削除する。） */
      ytd-search #contents.yt-grid-active ytd-shelf-renderer,
      ytd-search #contents.yt-grid-active ytd-reel-shelf-renderer,
      ytd-search #contents.yt-grid-active grid-shelf-view-model,
      ytd-search #contents.yt-grid-active ytd-channel-renderer,
      ytd-search #contents.yt-grid-active ytd-horizontal-card-list-renderer,
      ytd-search #contents.yt-grid-active yt-lockup-view-model {
        grid-column: 1 / -1 !important;
      }
      ytd-search #contents.yt-grid-active ytd-video-renderer {
        width: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
        max-width: none !important;
      }
      ytd-search #contents.yt-grid-active ytd-video-renderer #dismissible {
        display: flex !important;
        flex-direction: column !important;
        height: 100% !important;
      }
      ytd-search #contents.yt-grid-active ytd-video-renderer ytd-thumbnail {
        width: 100% !important;
        max-width: 100% !important;
        min-width: 100% !important;
        aspect-ratio: 16 / 9;
        margin-right: 0 !important;
        margin-bottom: 12px !important;
      }
      ytd-search #contents.yt-grid-active ytd-video-renderer ytd-thumbnail a,
      ytd-search #contents.yt-grid-active ytd-video-renderer ytd-thumbnail img {
        border-radius: 12px !important;
      }
      /* 検索結果の text-wrapper は本来サムネ右の flex カラム（高さ 0 で overflow 前提）。
       * grid カードでは縦積みにするため display:block にして自然な高さを持たせる。
       * これをやらないと中の title / channel が height:0 の親に切られて見えなくなる。 */
      ytd-search #contents.yt-grid-active ytd-video-renderer .text-wrapper {
        display: block !important;
        width: 100% !important;
        padding-top: 4px !important;
      }
      /* ホームフィードのグリッドカードに見た目を揃えるため、検索固有のはみ出しノイズを除去。
       * metadata-snippet-container は通常版と -one-line 版の 2 バリアントあるので部分一致で両対応。 */
      ytd-search #contents.yt-grid-active ytd-video-renderer #description-text,
      ytd-search #contents.yt-grid-active ytd-video-renderer [class*="metadata-snippet-container"],
      ytd-search #contents.yt-grid-active ytd-video-renderer #buttons,
      ytd-search #contents.yt-grid-active ytd-video-renderer #expandable-metadata,
      ytd-search #contents.yt-grid-active ytd-video-renderer ytd-badge-supported-renderer {
        display: none !important;
      }
      ytd-search #contents.yt-grid-active ytd-video-renderer #channel-info {
        padding: 0 !important;
        margin-top: 6px !important;
      }
      ytd-search #contents.yt-grid-active ytd-video-renderer #video-title {
        font-size: 1.4rem !important;
        line-height: 2.0rem !important;
        font-weight: 500 !important;
        max-height: 4.0rem !important;
        display: -webkit-box !important;
        -webkit-line-clamp: 2 !important;
        -webkit-box-orient: vertical !important;
        overflow: hidden !important;
      }
      ytd-search #contents.yt-grid-active ytd-video-renderer .${CLASS_DEMOTED}:not(:hover):not(:focus-within) {
        opacity: 0.15;
      }
    `;
  }


  const SUBS_INJECT_MARKER = "__cpa-sfx-subs-injected";
  const SUBS_SHORTCUT_MARKER = "__cpa-sfx-subs-shortcut";
  const SUBS_TOOLBAR_ID = "__cpa-sfx-subs-toolbar";
  const SUBS_GRID_CLASS = "__cpa-sfx-subs-grid";
  const SUBS_THUMB_CLASS = "__cpa-sfx-subs-thumb";
  const SUBS_CARD_MARKER_ATTR = "data-cpa-subs-card";
  const SUBS_CACHE_LIST_KEY = "__cpa_subs_list_v4";
  try {
    sessionStorage.removeItem("__cpa_subs_list_v3");
  } catch {
  }
  const SUBS_LIST_CLASS = "__cpa-sfx-subs-list";
  const SUBS_LIVE_CLASS = "__cpa-sfx-subs-live";
  const SUBS_FRESH_CLASS = "__cpa-sfx-subs-fresh";
  const SUBS_GUIDE_CHANNEL = "__cpa_youtube_guide_subs_v1";
  const SUBS_CHANNEL_ID_RE = /^UC[\w-]{22}$/;
  const SUBS_GUIDE_TIMEOUT_MS = 1500;
  const SUBS_GUIDE_MAX_MESSAGE_CHARS = 256 * 1024;
  const SUBS_CACHE_THUMB_PREFIX = "__cpa_subs_thumb_v6::";
  const SUBS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

  /** @type {Promise<Array<{handle:string,name:string,href:string,avatarUrl:string}>>|null} */
  let subsListFetchInFlight = null;
  let subsListFetchAbort = null;
  /** 登録ボタンが押され、一覧の取り直しが要る。 */
  let subsListStale = false;
  /** 登録の確定前に古い一覧を保存しないため、遷移完了か guide の変化まで GET を出さない。 */
  let subsListWaiting = false;
  /** 表示中の /feed/channels の内容が、登録ボタンを押す前のもの。 */
  let subsDocumentStale = false;
  /** 取り直すまでと取り直しに失敗したときに使う、直前の一覧（sessionStorage の形）。 */
  let subsKeptList = null;
  const SUBSCRIBE_CONTROLS = "ytd-subscribe-button-renderer, yt-subscribe-button-view-model";
  /** sort-wipe 経路でカードの SUBS_CARD_MARKER_ATTR を一括 clear して再 observe するときに、
   * 直前の fetch がまだ in-flight なハンドルが再 trigger されて重複 fetch + 重複 cache write
   * を起こすバグを防ぐ。fetch 開始時に add、finally で delete。*/
  const subsThumbFetchingHandles = new Set();
  const subsThumbFetchQueue = [];
  const subsThumbWaitingCards = new Map();
  /** 取得に失敗したチャンネル。key → { card, attempts, timer }（待っていなければ timer は 0）。 */
  const subsThumbRetries = new Map();
  let subsThumbFetchActive = 0;
  let subsThumbFetchAbort = null;
  let subsThumbPatterns = null;
  /** @type {{toolbar:HTMLElement,search:HTMLInputElement,observer:IntersectionObserver|null}|null} */
  let subsGridState = null;
  /** @type {MutationObserver|null} ネイティブ sort dropdown 操作後の card 再 hydrate を検出する observer */
  let subsGridCardsObserver = null;
  /** @type {number} subsGridCardsObserver の debounce timer (150ms) */
  let subsGridCardsScanTimer = 0;
  /** @type {((this: Window, ev: UIEvent) => void) | null} window resize listener (responsive items-per-row) */
  let subsGridResizeListener = null;
  /** @type {number} resize debounce timer */
  let subsGridResizeTimer = 0;
  let subsSortRepair = null;
  let subsSortFrozen = false;
  /** @type {MutationObserver|null} leftnav の subs section #items を監視して再注入する observer */
  let leftnavInjectObserver = null;
  /** @type {Element|null} 観察中の subs section（同一 section への重複 attach 防止） */
  let leftnavSectionWatched = null;
  /** @type {MutationObserver|null} body 全体監視（subs section 出現待ち用、leftnav が SPA で破壊・再構築される間使用） */
  let leftnavBodyObserver = null;
  /** @type {number} leftnav 再注入の debounce timer */
  let leftnavReinjectTimer = 0;
  /** @type {number} body 全体監視の callback debounce timer (/rere C 3-C: 数十件/秒の mutation を 100ms 間隔に圧縮) */
  let leftnavBodyScanTimer = 0;
  /**
   * @type {string|null|undefined} YouTube アカウント ID メモ化キャッシュ。
   * undefined = 未取得 / null or string = キャッシュ済み (page reload まで再評価しない、/rere C 2-E)。
   */
  let _cachedYtAccountId = undefined;
  /** @type {number} fetchSubsList の exponential backoff 上限 (ms、上限 60s) (/rere B1-S2-4) */
  let subsListFetchBackoffMs = 0;
  /** @type {number} fetchSubsList が直近で失敗した時刻 (Date.now() 値) */
  let subsListFetchLastFailedAt = 0;
  /** @type {string|null} 応答待ちの guide 要求 id（最新の 1 件だけ受理する） */
  let subsGuidePendingId = null;
  let subsGuideTimer = 0;
  let subsGuideListening = false;
  /** @type {number} guide 応答が示した登録チャンネル section の添字（未確定 -1 = 見出し文言で探す） */
  let subsGuideSectionIndex = -1;
  /** @type {"section"|"collapsible"} subsGuideSectionIndex が指す要素の種類（旧 guide / 新 guide の折りたたみ欄） */
  let subsGuideContainer = "section";
  /** @type {number} 非同期の描画結果を、OFF・遷移・新しい応答の後に捨てるための世代番号 */
  let subsRenderGen = 0;
  /** 配信中取得（/feed/subscriptions の 1 ページ目）の結果。ページ内メモリだけに持ち、storage へは書かない。 */
  /** @type {{at:number, accountId:string|null, ids:Set<string>, handles:Set<string>}|null} */
  let subsLiveCache = null;
  /** @type {Promise<object|null>|null} 同時に走らせる配信中取得は 1 本だけ */
  let subsLiveInFlight = null;
  let subsLiveAbort = null;
  /** 最後に /feed/subscriptions へ GET を出した時刻（成功・失敗を問わない）と、連続の失敗回数 */
  let subsLiveLastGetAt = 0;
  let subsLiveFailures = 0;
  const SUBS_LIVE_MAX_BODY_CHARS = 8 * 1024 * 1024;

  /** 中央ディスパッチャ: onSettingsChanged から呼ばれる。各機能内で OFF 時 cleanup を実施。 */
  function applySubsFeatures() {
    ensureLeftnavObservers();
    applySubsLeftnavInjection();
    applySubsAllShortcut();
    applySubsChannelsGrid();
  }

  /**
   * leftnav の subs section に対して 2 段階の MutationObserver を仕掛ける:
   *   1) body 全体監視: subs section が hydrate されて DOM に出現するまで待つ
   *   2) section の #items 監視: YouTube が「もっと見る」展開・collapse 等で childList を
   *      書き換えて注入要素を消したときに再注入する
   */
  function ensureLeftnavObservers() {
    if (!f("subsLeftnavInjectAll") && !f("subsAllShortcut")) {
      detachLeftnavObservers();
      return;
    }
    const section = findSubsSection();
    if (!section) {
      if (!leftnavBodyObserver) {
        leftnavBodyObserver = new MutationObserver(() => {
          if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
          if (leftnavBodyScanTimer) return;
          leftnavBodyScanTimer = setTimeout(() => {
            leftnavBodyScanTimer = 0;
            const found = findSubsSection();
            if (found) {
              leftnavBodyObserver?.disconnect();
              leftnavBodyObserver = null;
              scheduleLeftnavReinject();
              attachItemsObserver(found);
            }
          }, 100);
        });
        leftnavBodyObserver.observe(document.body || document.documentElement, {
          subtree: true,
          childList: true,
        });
      }
      return;
    }
    attachItemsObserver(section);
  }

  function attachItemsObserver(section) {
    if (leftnavSectionWatched === section && leftnavInjectObserver) return;
    leftnavSectionWatched = section;
    if (leftnavInjectObserver) {
      leftnavInjectObserver.disconnect();
    }
    const items = subsItemsOf(section);
    if (!items) return;
    leftnavInjectObserver = new MutationObserver(() => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      if (!f("subsLeftnavInjectAll") && !f("subsAllShortcut")) return;
      subsListWaiting = false;
      scheduleLeftnavReinject();
    });
    leftnavInjectObserver.observe(items, { childList: true });
  }

  function detachLeftnavObservers() {
    if (leftnavBodyObserver) {
      leftnavBodyObserver.disconnect();
      leftnavBodyObserver = null;
    }
    if (leftnavInjectObserver) {
      leftnavInjectObserver.disconnect();
      leftnavInjectObserver = null;
    }
    leftnavSectionWatched = null;
    if (leftnavReinjectTimer) {
      clearTimeout(leftnavReinjectTimer);
      leftnavReinjectTimer = 0;
    }
    if (leftnavBodyScanTimer) {
      clearTimeout(leftnavBodyScanTimer);
      leftnavBodyScanTimer = 0;
    }
  }

  /** 連続 mutation を 1 回の再注入に圧縮するための debounce。 */
  function scheduleLeftnavReinject() {
    if (leftnavReinjectTimer) return;
    leftnavReinjectTimer = setTimeout(() => {
      leftnavReinjectTimer = 0;
      if (leftnavInjectObserver) {
        try { leftnavInjectObserver.disconnect(); } catch {}
      }
      try {
        applySubsLeftnavInjection();
        applySubsAllShortcut();
      } finally {
        const finalObserver = leftnavInjectObserver;
        const finalSection = leftnavSectionWatched;
        if (finalObserver && finalSection) {
          const freshItems = subsItemsOf(finalSection);
          if (freshItems) {
            finalObserver.takeRecords();
            finalObserver.observe(freshItems, { childList: true });
          }
        }
      }
    }, 80);
  }


  const SUBS_COLLAPSIBLE_TAG = "ytd-guide-collapsible-section-entry-renderer";

  /**
   * leftnav の「登録チャンネル」の欄を返す。guide 応答で添字が分かっていればそれを使い
   * （ロケール非依存）、未確定のときだけ見出しで識別する（新 guide は見出しのリンク先、旧 guide は a[title]）。
   */
  function findSubsSection() {
    if (subsGuideSectionIndex >= 0) {
      const tag = subsGuideContainer === "collapsible" ? SUBS_COLLAPSIBLE_TAG : "ytd-guide-section-renderer";
      const byIndex = document.querySelectorAll(tag)[subsGuideSectionIndex];
      if (isSubsSection(byIndex)) return byIndex;
    }
    const headers = document.querySelectorAll("ytd-guide-entry-renderer#header-entry");
    for (const e of headers) {
      const a = e.querySelector("a");
      const t = a?.getAttribute("title");
      const named = t === "登録チャンネル" || t === "Subscriptions";
      const collapsible = e.closest(SUBS_COLLAPSIBLE_TAG);
      if (collapsible?.querySelector("#section-items")
        && (a?.getAttribute("href") || "").startsWith("/feed/subscriptions")) {
        return collapsible;
      }
      if (named || (a?.getAttribute("href") || "").startsWith("/feed/channels")) {
        return e.closest("ytd-guide-section-renderer");
      }
    }
    return null;
  }

  /** 登録欄の項目コンテナ（新 guide の折りたたみ欄は #section-items、旧 guide は #items）。 */
  function subsItemsOf(section) {
    if (!section) return null;
    return section.querySelector(section.localName === SUBS_COLLAPSIBLE_TAG ? "#section-items" : "#items");
  }

  /**
   * section が登録欄か、ロケール非依存の印で確かめる。見出しのリンクが /feed/channels、または
   * 項目のリンクが /@ か /channel/UC（自前の要素は除く）。偽の添字・欄の並び変化で別の欄を選ばないため。
   * 折りたたみ欄でない section では、配下の折りたたみ欄の中のリンクを数えない（新 guide で全体を包む
   * section を、中の登録チャンネル欄のリンクで登録欄と取り違えないため）。
   */
  function isSubsSection(section) {
    const items = subsItemsOf(section);
    if (!items) return false;
    const headerLink = section.querySelector("ytd-guide-entry-renderer#header-entry a");
    if ((headerLink?.getAttribute("href") || "").startsWith("/feed/channels")) return true;
    const outer = section.localName !== SUBS_COLLAPSIBLE_TAG;
    for (const a of items.querySelectorAll("a")) {
      if (a.classList.contains(SUBS_INJECT_MARKER) || a.classList.contains(SUBS_SHORTCUT_MARKER)) continue;
      if (outer && a.closest(SUBS_COLLAPSIBLE_TAG)) continue;
      const href = a.getAttribute("href") || "";
      if (href.startsWith("/@") || href.startsWith("/channel/UC")) return true;
    }
    return false;
  }

  /** 表示中のチャンネル名を取得し、説明文を検索対象に含めない。 */
  function getSubsCardName(card, main = card.querySelector("#main-link")) {
    const title = main?.querySelector("#channel-title #text") || main?.querySelector("#channel-title");
    return extractCleanText(title || main);
  }

  /**
   * 入口: 機能 ON なら MAIN world の guide へ要求を出す（描画は応答が届いてから）。OFF なら全撤去。
   * 呼び出し元は設定変更・遷移・#items 変化・可視化・MAIN の available で、定期タイマーは持たない。
   */
  function applySubsLeftnavInjection() {
    if (!f("subsLeftnavInjectAll")) {
      teardownSubsLeftnav();
      return;
    }
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    ensureSubsGuideListeners();
    requestSubsGuide();
  }

  function ensureSubsGuideListeners() {
    if (subsGuideListening) return;
    subsGuideListening = true;
    window.addEventListener("message", onSubsGuideMessage);
    document.addEventListener("visibilitychange", onSubsGuideVisibility);
    document.addEventListener("yt-navigate-start", invalidateSubsRender);
    document.addEventListener("click", onSubsSubscribeClick, true);
    document.addEventListener("yt-navigate-finish", onSubsNavigateFinish);
    document.addEventListener("yt-page-data-updated", onSubsPageDataUpdated);
  }

  function onSubsSubscribeClick(event) {
    if (orphanCleanupRan || !event.target?.closest?.(SUBSCRIBE_CONTROLS)) return;
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    try {
      const data = JSON.parse(sessionStorage.getItem(SUBS_CACHE_LIST_KEY));
      if (data && Array.isArray(data.list)) subsKeptList = data;
      sessionStorage.removeItem(SUBS_CACHE_LIST_KEY);
    } catch {}
    subsListStale = true;
    subsListWaiting = true;
    subsDocumentStale = true;
    subsSpaNavigated = true;
    abortSubsListFetch();
    subsListFetchBackoffMs = 0;
  }

  function onSubsNavigateFinish() {
    subsListWaiting = false;
  }

  function onSubsPageDataUpdated() {
    subsDocumentStale = false;
  }

  /** 取り直し中だけ使う直前の一覧。別アカウントのものは使わない。 */
  function keptSubsList() {
    if (!subsListStale || !subsKeptList || subsKeptList.accountId !== getCurrentYouTubeAccountId()) return null;
    return subsKeptList.list;
  }

  function removeSubsGuideListeners() {
    if (!subsGuideListening) return;
    subsGuideListening = false;
    window.removeEventListener("message", onSubsGuideMessage);
    document.removeEventListener("visibilitychange", onSubsGuideVisibility);
    document.removeEventListener("yt-navigate-start", invalidateSubsRender);
    document.removeEventListener("click", onSubsSubscribeClick, true);
    document.removeEventListener("yt-navigate-finish", onSubsNavigateFinish);
    document.removeEventListener("yt-page-data-updated", onSubsPageDataUpdated);
    subsListWaiting = false;
  }

  function onSubsGuideVisibility() {
    if (orphanCleanupRan) return;
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    if (!document.hidden) requestSubsGuide();
  }

  /** 待機中の要求と応答待ちタイマーを破棄し、これから届く古い結果も捨てる。 */
  function invalidateSubsRender() {
    subsRenderGen++;
    subsGuidePendingId = null;
    if (subsGuideTimer) {
      clearTimeout(subsGuideTimer);
      subsGuideTimer = 0;
    }
  }

  function requestSubsGuide() {
    if (restorePending || !f("subsLeftnavInjectAll") || document.hidden) return;
    invalidateSubsRender();
    const id = crypto.randomUUID();
    subsGuidePendingId = id;
    subsGuideTimer = setTimeout(() => {
      if (subsGuidePendingId !== id) return;
      subsGuideTimer = 0;
      if (document.querySelector(`.${SUBS_LIST_CLASS}`)) return;
      subsGuideSectionIndex = -1;
      removeSubsList();
    }, SUBS_GUIDE_TIMEOUT_MS);
    window.postMessage(JSON.stringify({ channel: SUBS_GUIDE_CHANNEL, type: "request", id }), location.origin);
  }

  function onSubsGuideMessage(event) {
    if (orphanCleanupRan) return;
    if (event.source !== window || event.origin !== location.origin) return;
    if (typeof event.data !== "string" || event.data.length > SUBS_GUIDE_MAX_MESSAGE_CHARS) return;
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (!data || typeof data !== "object" || data.channel !== SUBS_GUIDE_CHANNEL) return;
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    if (data.type === "available") {
      requestSubsGuide();
      return;
    }
    if (data.type !== "guide-subs" || typeof data.id !== "string" || data.id !== subsGuidePendingId) return;
    if (!f("subsLeftnavInjectAll")) return;
    invalidateSubsRender();
    const payload = SearchFixer.normalizeGuideSubsPayload(data);
    if (!payload || !payload.entries || payload.entries.length === 0) {
      subsGuideSectionIndex = -1;
      removeSubsList();
      return;
    }
    subsGuideSectionIndex = payload.sectionIndex;
    subsGuideContainer = payload.container;
    ensureLeftnavObservers();
    renderSubsLeftnav(payload);
  }

  /** OFF・失効時: 自前のコンテナ・旧形式の要素・要求・監視を全て片付ける。 */
  function teardownSubsLeftnav() {
    invalidateSubsRender();
    subsGuideSectionIndex = -1;
    removeSubsGuideListeners();
    abortSubsListFetch();
    resetSubsLive();
    removeSubsList();
  }

  /** 自前コンテナと旧形式（#items 直下の a）を撤去する。ネイティブ要素には触れない。 */
  function removeSubsList() {
    const mine = document.querySelectorAll(`.${SUBS_LIST_CLASS}, .${SUBS_INJECT_MARKER}`);
    if (mine.length === 0) return;
    withSubsItemsObserverPaused(() => { mine.forEach((el) => el.remove()); });
  }

  /** 自前の DOM 書き込みで #items 監視が再発火しないよう、disconnect → 書き込み → takeRecords → observe で囲む。 */
  function withSubsItemsObserverPaused(write) {
    const observer = leftnavInjectObserver;
    if (observer) {
      observer.disconnect();
    }
    try {
      write();
    } finally {
      if (observer && leftnavInjectObserver === observer) {
        observer.takeRecords();
        const items = subsItemsOf(leftnavSectionWatched);
        if (items) {
          observer.observe(items, { childList: true });
        }
      }
    }
  }

  async function renderSubsLeftnav(payload) {
    const gen = ++subsRenderGen;
    let feed = null;
    try {
      feed = await fetchSubsList(payload.sort);
    } catch {
      feed = null;
    }
    if (gen !== subsRenderGen || !f("subsLeftnavInjectAll")) return;
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    const list = feed || [];
    const cached = readSubsLiveCache(true);
    paintSubsLeftnav(payload.entries, list, cached);
    if (!shouldScanSubsLive(payload, list)) return;
    const live = await scanSubsLiveChannels();
    if (gen !== subsRenderGen || !f("subsLeftnavInjectAll")) return;
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    if (live && live !== cached) paintSubsLeftnav(payload.entries, list, live);
  }

  /** 配信中の取得が要るか: タブ表示中・並べ替えが五十音順以外・guide に無い登録チャンネルがある。 */
  function shouldScanSubsLive(payload, feed) {
    if (!f("subsLeftnavInjectAll") || document.hidden) return false;
    if (payload.sort === "CHANNEL_ALPHABETICAL") return false;
    const guideIds = new Set(payload.entries.map((e) => e.id));
    return SearchFixer.planSubsLeftnav(payload.entries, feed).some((p) => !guideIds.has(p.key));
  }

  /** 保持中の配信中取得結果。アカウントが違えば捨てる。stale=true なら SUBS_LIVE_STALE_MS 以内まで使う。 */
  function readSubsLiveCache(stale) {
    const c = subsLiveCache;
    if (!c) return null;
    const age = Date.now() - c.at;
    if (c.accountId !== getCurrentYouTubeAccountId() || age >= SearchFixer.SUBS_LIVE_STALE_MS) {
      subsLiveCache = null;
      return null;
    }
    return age < (stale ? SearchFixer.SUBS_LIVE_STALE_MS : SearchFixer.SUBS_LIVE_TTL_MS) ? c : null;
  }

  /** 進行中の配信中取得だけを中止する。取得の間隔を守るため、前回の結果と待ち時間は残す。 */
  function abortSubsLive() {
    try { subsLiveAbort?.abort(); } catch {}
    subsLiveAbort = null;
    subsLiveInFlight = null;
  }

  /** 進行中の配信中取得を中止し、結果を破棄する。OFF→ON でも 3 分に 1 回までを守るため、待ち時間は残す。 */
  function resetSubsLive() {
    abortSubsLive();
    subsLiveCache = null;
  }

  /** 次の GET を出せるまでの待ち時間。成功後は TTL、失敗が続くと TTL から倍々で、上限は STALE。 */
  function subsLiveGetWaitMs() {
    const n = Math.max(0, subsLiveFailures - 1);
    return Math.min(SearchFixer.SUBS_LIVE_STALE_MS, SearchFixer.SUBS_LIVE_TTL_MS * 2 ** n);
  }

  /**
   * /feed/subscriptions の 1 ページ目だけから配信中チャンネルを得る（続きのページ・POST・Cookie の読み取りはしない）。
   * 同時に 1 本だけ。GET は成功・失敗を問わず「最後に GET を出した時刻から待ち時間以内」には出さない
   * （document から読む経路は GET ではないので対象外）。出せないときは STALE 以内の前回結果を返す。
   */
  function scanSubsLiveChannels() {
    if (restorePending) return Promise.resolve(null);
    const fresh = readSubsLiveCache(false);
    if (fresh) return Promise.resolve(fresh);
    if (subsLiveInFlight) return subsLiveInFlight;
    const stale = () => readSubsLiveCache(true);
    const fromDocument = readSubsFeedFromDocument();
    if (!fromDocument && subsLiveLastGetAt > 0 && Date.now() - subsLiveLastGetAt < subsLiveGetWaitMs()) {
      return Promise.resolve(stale());
    }
    const abort = new AbortController();
    subsLiveAbort = abort;
    const run = (async () => {
      await null;
      try {
        const json = fromDocument || await fetchSubsFeedFirstPage(abort.signal);
        if (abort.signal.aborted) return null;
        if (!json) throw new Error("no-data");
        const live = SearchFixer.parseSubsFeedLive(json);
        subsLiveCache = { at: Date.now(), accountId: getCurrentYouTubeAccountId(), ids: live.ids, handles: live.handles };
        subsLiveFailures = 0;
        return subsLiveCache;
      } catch {
        if (abort.signal.aborted) return null;
        subsLiveFailures++;
        return stale();
      } finally {
        if (subsLiveInFlight === run) {
          subsLiveInFlight = null;
          subsLiveAbort = null;
        }
      }
    })();
    subsLiveInFlight = run;
    return run;
  }

  /**
   * 表示中の /feed/subscriptions の ytInitialData。読込後に SPA 遷移が無く、読込から TTL 以内のときだけ使う
   * （document の中身は読込時のままで、古くなるため）。使えなければ null。
   */
  function readSubsFeedFromDocument() {
    if (location.pathname !== "/feed/subscriptions" || subsSpaNavigated) return null;
    if (typeof performance === "undefined" || performance.now() >= SearchFixer.SUBS_LIVE_TTL_MS) return null;
    for (const s of document.querySelectorAll("script")) {
      const t = s.textContent || "";
      if (t.indexOf("ytInitialData") === -1) continue;
      const raw = extractVarAssignmentJson(t, "ytInitialData");
      if (!raw) continue;
      try { return JSON.parse(raw); } catch { }
    }
    return null;
  }

  /** 同一オリジン GET で /feed/subscriptions の 1 ページ目の ytInitialData を取る。 */
  async function fetchSubsFeedFirstPage(signal) {
    subsLiveLastGetAt = Date.now();
    const res = await fetch("/feed/subscriptions", {
      credentials: "same-origin",
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(SearchFixer.SUBS_FETCH_TIMEOUT_MS)]),
    });
    if (!res.ok) return null;
    const declared = Number(res.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > SUBS_LIVE_MAX_BODY_CHARS) return null;
    const html = await res.text();
    if (typeof html !== "string" || html.length > SUBS_LIVE_MAX_BODY_CHARS) return null;
    const accountId = getCurrentYouTubeAccountId();
    if (accountId && SearchFixer.extractYouTubeAccountKey(html) !== accountId) return null;
    const raw = extractVarAssignmentJson(html, "ytInitialData");
    return raw ? JSON.parse(raw) : null;
  }

  /** guide の並び（配信中が先頭）＋ feed の追加分を、登録欄 #items の自前コンテナへ冪等に描画する。 */
  function paintSubsLeftnav(entries, feed, live) {
    const items = subsItemsOf(findSubsSection());
    if (!items) return;
    const plan = SearchFixer.planSubsLeftnav(entries, feed, live)
      .map((p) => ({ ...p, href: SearchFixer.normalizeChannelHref(p.href) }))
      .filter((p) => p.href !== "/" && p.name);
    if (plan.length === 0) {
      removeSubsList();
      return;
    }
    withSubsItemsObserverPaused(() => {
      for (const child of Array.from(items.children)) {
        if (child.classList.contains(SUBS_INJECT_MARKER)) child.remove();
      }
      for (const stray of document.querySelectorAll(`.${SUBS_LIST_CLASS}`)) {
        if (stray.parentNode !== items) stray.remove();
      }
      let box = Array.from(items.children).find((c) => c.classList.contains(SUBS_LIST_CLASS));
      if (!box) {
        box = document.createElement("div");
        box.className = SUBS_LIST_CLASS;
      }
      reconcileSubsEntries(box, plan);
      const expander = Array.from(items.children)
        .find((c) => c.localName === "ytd-guide-collapsible-entry-renderer") || null;
      if (box.parentNode !== items || box.nextElementSibling !== expander) items.insertBefore(box, expander);
    });
  }

  function subsEntrySig(p) {
    return `${p.name}\n${p.href}\n${p.avatarUrl || ""}`;
  }

  /** key で既存要素を再利用し、並びが違うときだけ移動する。2 回目の適用では DOM を一切変えない。 */
  function reconcileSubsEntries(box, plan) {
    const want = new Map(plan.map((p) => [p.key, p]));
    for (const el of Array.from(box.children)) {
      const p = want.get(el.getAttribute("data-cpa-key"));
      if (!p || el.getAttribute("data-cpa-sig") !== subsEntrySig(p)) el.remove();
    }
    const existing = new Map(Array.from(box.children).map((el) => [el.getAttribute("data-cpa-key"), el]));
    let cursor = box.firstElementChild;
    for (const p of plan) {
      const el = existing.get(p.key) || buildSubsLeftnavEntry(p);
      if (el === cursor) cursor = cursor.nextElementSibling;
      else box.insertBefore(el, cursor);
      syncSubsEntryState(el, p);
    }
    while (cursor) {
      const next = cursor.nextElementSibling;
      cursor.remove();
      cursor = next;
    }
  }

  function setAttrIfChanged(el, name, value) {
    if (value === null) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  function decodePathLower(path) {
    try { return decodeURIComponent(path).toLowerCase(); } catch { return String(path).toLowerCase(); }
  }

  /** 現在のページがそのチャンネルのページ（/@handle または配下）か。 */
  function isSubsEntryCurrent(href) {
    let target;
    try { target = new URL(href, location.origin).pathname; } catch { return false; }
    const t = decodePathLower(target);
    const here = decodePathLower(location.pathname);
    return here === t || here.startsWith(`${t}/`);
  }

  /** 配信中・NEW・現在ページの印を、値が変わるときだけ書く（名前・画像は sig で作り直す）。 */
  function syncSubsEntryState(el, p) {
    el.classList.toggle(SUBS_LIVE_CLASS, p.live === true);
    el.classList.toggle(SUBS_FRESH_CLASS, p.fresh === true);
    const label = p.live === true
      ? `${p.name} (${chrome.i18n.getMessage("subsLeftnavLiveLabel") || "Live now"})`
      : p.name;
    setAttrIfChanged(el, "title", label);
    setAttrIfChanged(el, "aria-label", p.live === true ? label : null);
    setAttrIfChanged(el, "aria-current", isSubsEntryCurrent(p.href) ? "page" : null);
  }

  function buildSubsLeftnavEntry(ch) {
    const link = document.createElement("a");
    link.className = SUBS_INJECT_MARKER;
    link.setAttribute("data-cpa-key", ch.key);
    link.setAttribute("data-cpa-sig", subsEntrySig(ch));
    link.href = SearchFixer.normalizeChannelHref(ch.href);
    link.title = ch.name;
    link.setAttribute("data-handle", ch.handle);
    const avatarUrl = normalizeAvatarUrl(ch.avatarUrl);
    if (avatarUrl) {
      const img = document.createElement("img");
      img.src = avatarUrl;
      img.alt = "";
      img.loading = "lazy";
      link.appendChild(img);
    } else {
      const fallback = document.createElement("span");
      fallback.className = "__cpa-sfx-leftnav-fallback";
      fallback.setAttribute("aria-hidden", "true");
      fallback.textContent = (ch.name || "?").slice(0, 1);
      link.appendChild(fallback);
    }
    const label = document.createElement("span");
    label.textContent = ch.name;
    link.appendChild(label);
    return link;
  }

  /**
   * YouTube のアバター URL は `//yt3.googleusercontent.com/...` のプロトコル相対形式で
   * DOM に入っているケースがある。chrome-extension:// 由来の処理経路で resolved-url を
   * そのまま使うと src が空扱いになるブラウザ実装があるため、明示的に https: を付ける。
   */
  function normalizeAvatarUrl(url) {
    if (!url || typeof url !== "string") return "";
    if (url.startsWith("//")) return "https:" + url;
    if (!url.startsWith("https://") && !url.startsWith("http://")) return "";
    return url;
  }

  /**
   * 登録チャンネル一覧を取得する。優先順位:
   *   1. sessionStorage のキャッシュ（24h 有効）
   *   2. 現在 /feed/channels に居る場合はページ DOM から取得
   *   3. それ以外は /feed/channels を同一オリジンで fetch して DOMParser でパース
   */
  async function fetchSubsList(guideSort) {
    const fromCache = readSubsListCache(guideSort);
    if (fromCache) return fromCache;
    if (restorePending) return null;
    if (location.pathname === "/feed/channels" && !subsDocumentStale && !subsListStale) {
      const list = parseSubsListFromDocument(document, true);
      if (list.length > 0) {
        if (list.every((c) => c.avatarUrl)) writeSubsListCache(list, guideSort);
        subsKeptList = { list, accountId: getCurrentYouTubeAccountId() };
        return list;
      }
    }
    if (subsListWaiting) return keptSubsList();
    if (subsListFetchInFlight) return subsListFetchInFlight;
    const accountId = getCurrentYouTubeAccountId();
    if (!accountId) return null;
    if (subsListFetchBackoffMs > 0 && Date.now() - subsListFetchLastFailedAt < subsListFetchBackoffMs) {
      return keptSubsList();
    }
    const run = (async () => {
      const abort = new AbortController();
      subsListFetchAbort = abort;
      try {
        const res = await fetch("/feed/channels", {
          credentials: "same-origin",
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.any([
            abort.signal,
            AbortSignal.timeout(SearchFixer.SUBS_FETCH_TIMEOUT_MS),
          ]),
        });
        if (abort.signal.aborted) return keptSubsList();
        if (!res.ok) {
          subsListFetchLastFailedAt = Date.now();
          subsListFetchBackoffMs = Math.min(60000, Math.max(2000, subsListFetchBackoffMs * 2));
          return keptSubsList();
        }
        const html = await res.text();
        if (abort.signal.aborted) return keptSubsList();
        if (SearchFixer.extractYouTubeAccountKey(html) !== accountId) {
          subsListFetchLastFailedAt = Date.now();
          subsListFetchBackoffMs = Math.min(60000, Math.max(2000, subsListFetchBackoffMs * 2));
          return keptSubsList();
        }
        const doc = new DOMParser().parseFromString(html, "text/html");
        const list = parseSubsListFromDocument(doc);
        if (list.length > 0) {
          writeSubsListCache(list, guideSort);
          subsListFetchBackoffMs = 0;
          subsListStale = false;
        } else if (keptSubsList()) {
          subsListFetchLastFailedAt = Date.now();
          subsListFetchBackoffMs = Math.min(60000, Math.max(2000, subsListFetchBackoffMs * 2));
          return keptSubsList();
        }
        return list;
      } catch {
        if (abort.signal.aborted) return keptSubsList();
        subsListFetchLastFailedAt = Date.now();
        subsListFetchBackoffMs = Math.min(60000, Math.max(2000, subsListFetchBackoffMs * 2));
        return keptSubsList();
      } finally {
        if (subsListFetchAbort === abort) {
          subsListFetchInFlight = null;
          subsListFetchAbort = null;
        }
      }
    })();
    subsListFetchInFlight = run;
    return run;
  }

  /**
   * @param {Document} doc
   * @param {boolean} [isLivePage] 表示中のページの document か（fetch で得た /feed/channels の文書は false）。
   *   表示中のページの ytInitialData は、FEchannels と確定でき、読込後に SPA 遷移が無いときだけ使う。
   */
  function parseSubsListFromDocument(doc, isLivePage = false) {
    const fromJson = isLivePage && subsSpaNavigated ? [] : parseSubsListFromYtInitialData(doc, isLivePage);
    if (fromJson.length > 0) return fromJson;
    return parseSubsListFromDom(doc);
  }

  /**
   * SSR 埋め込みの `<script>var ytInitialData = {...};</script>` から登録チャンネルを抽出。
   * 構造変更耐性のため再帰 walk で channelRenderer を探す。thumbnail.thumbnails の最大解像度
   * URL を採用（leftnav 24px / カード overlay 36px / カード中央 96px 表示の全用途を
   * 1 URL でカバー）。
   */
  function parseSubsListFromYtInitialData(doc, requireChannelsFeed = false) {
    let json = null;
    for (const s of doc.querySelectorAll("script")) {
      const t = s.textContent || "";
      if (t.indexOf("ytInitialData") === -1) continue;
      const raw = extractVarAssignmentJson(t, "ytInitialData");
      if (!raw) continue;
      try {
        json = JSON.parse(raw);
        break;
      } catch {
      }
    }
    if (!json || (requireChannelsFeed && !isChannelsFeedData(json))) return [];

    const channels = [];
    const seen = new Set();

    /**
     * @param {Record<string, any>|null|undefined} cr
     * @param {number} shelf sectionList 内の棚の順（折り返し分割された棚の判別用）
     */
    function pushChannel(cr, shelf) {
      if (!cr || typeof cr !== "object") return;
      const url =
        cr.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url ||
        cr.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl ||
        "";
      const handle = extractHandleFromHref(url) ?? "";
      const rawId = cr.channelId || cr.navigationEndpoint?.browseEndpoint?.browseId;
      const channelId = typeof rawId === "string" && SUBS_CHANNEL_ID_RE.test(rawId) ? rawId : "";
      const key = handle || channelId;
      if (!key || seen.has(key)) return;
      const name =
        cr.title?.simpleText ||
        (Array.isArray(cr.title?.runs)
          ? cr.title.runs.map((r) => (r && r.text) || "").join("")
          : "") ||
        "";
      if (!name) return;
      const thumbs = Array.isArray(cr.thumbnail?.thumbnails)
        ? cr.thumbnail.thumbnails
        : [];
      const best = thumbs.reduce(
        (acc, t) =>
          t && typeof t === "object" && t.url && (t.width || 0) > (acc?.width || 0)
            ? t
            : acc,
        null
      );
      const avatarUrl = best?.url || thumbs[0]?.url || "";
      seen.add(key);
      const href = handle ? url : `/channel/${channelId}`;
      channels.push({ handle, name, href, avatarUrl, channelId, shelf });
    }

    const tabs = json?.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
    let shelfIndex = 0;
    for (const tab of tabs) {
      const sections = tab?.tabRenderer?.content?.sectionListRenderer?.contents || [];
      for (const section of sections) {
        const items = section?.itemSectionRenderer?.contents || [];
        for (const item of items) {
          const shelfItems =
            item?.shelfRenderer?.content?.expandedShelfContentsRenderer?.items ||
            item?.shelfRenderer?.content?.horizontalListRenderer?.items ||
            item?.gridRenderer?.items ||
            [];
          for (const it of shelfItems) {
            pushChannel(it?.channelRenderer, shelfIndex);
          }
          shelfIndex++;
        }
      }
    }

    if (channels.length === 0) {
      /**
       * @param {unknown} node
       * @param {number} depth
       */
      function walk(node, depth) {
        if (depth > 12) return;
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          for (const item of node) walk(item, depth + 1);
          return;
        }
        const obj = /** @type {Record<string, any>} */ (node);
        if (obj.channelRenderer) pushChannel(obj.channelRenderer, 0);
        for (const k of Object.keys(obj)) walk(obj[k], depth + 1);
      }
      walk(json, 0);
    }

    return channels;
  }

  /**
   * 表示中のページの ytInitialData が /feed/channels（FEchannels）のものと確定できるか。
   * 印は tabs[].tabRenderer の tabIdentifier（実機の SSR で確認）か endpoint.browseEndpoint.browseId、
   * または responseContext.serviceTrackingParams の browse_id。どれも無ければ false（構造非依存の走査はしない）。
   */
  function isChannelsFeedData(json) {
    const tabs = json?.contents?.twoColumnBrowseResultsRenderer?.tabs;
    if (Array.isArray(tabs) && tabs.some((t) => t?.tabRenderer?.tabIdentifier === "FEchannels"
      || t?.tabRenderer?.endpoint?.browseEndpoint?.browseId === "FEchannels")) {
      return true;
    }
    const services = json?.responseContext?.serviceTrackingParams;
    return Array.isArray(services) && services.some((s) => Array.isArray(s?.params)
      && s.params.some((p) => p?.key === "browse_id" && p?.value === "FEchannels"));
  }

  /**
   * `<script>` 中の `var XXXX = {...};` から JSON 部分を balanced `{}` で取り出す。
   * 文字列リテラル内の `}` をエスケープ込みで無視するため、正規表現より堅牢
   * （`var XXX = {...};` の `};` パターンは JSON 内部にも頻出するため正規表現は破綻しやすい）。
   */
  function extractVarAssignmentJson(text, varName) {
    const startKey = `var ${varName}`;
    const idxKey = text.indexOf(startKey);
    if (idxKey === -1) return null;
    const idxEq = text.indexOf("=", idxKey);
    if (idxEq === -1) return null;
    let i = idxEq + 1;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== "{") return null;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (escape) { escape = false; continue; }
      if (inString) {
        if (c === "\\") escape = true;
        else if (c === "\"") inString = false;
        continue;
      }
      if (c === "\"") inString = true;
      else if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) return text.slice(i, j + 1);
      }
    }
    return null;
  }

  /**
   * フォールバック: DOM scan で取る旧経路。ytInitialData が見つからないときのみ使う。
   * lazy hydrate 前は `<img src>` が空のことが多いため、avatarUrl 取得率は低い。
   */
  function parseSubsListFromDom(doc) {
    const channels = [];
    const seen = new Set();
    const shelves = Array.from(doc.querySelectorAll("ytd-shelf-renderer"))
      .filter((shelf) => !SearchFixer.isInHiddenPage(shelf));
    doc.querySelectorAll("ytd-channel-renderer").forEach((ch) => {
      if (SearchFixer.isInHiddenPage(ch)) return;
      const mainLink = ch.querySelector("#main-link");
      const href = mainLink?.getAttribute("href") || "";
      const handle = extractHandleFromHref(href) ?? "";
      const channelId = (href.match(/\/channel\/(UC[\w-]{22})(?:[/?#]|$)/) || [])[1] || "";
      const key = handle || channelId;
      if (!key || seen.has(key)) return;
      const name = extractCleanText(mainLink);
      if (!name) return;
      seen.add(key);
      channels.push({
        handle,
        name,
        href,
        avatarUrl: ch.querySelector("#avatar img")?.getAttribute("src") || "",
        channelId,
        shelf: Math.max(0, shelves.indexOf(ch.closest("ytd-shelf-renderer"))),
      });
    });
    return channels;
  }

  /**
   * Polymer の `<yt-formatted-string>` 等は内部に同じテキストを 2 つ以上保持していることがあり、
   * `el.textContent` で取得すると "名前\n  \n  \n  名前" のように改行区切りで二重出力される。
   * 改行で分割して trim 後、最初の non-empty トークンを返すことで安定して 1 つの文字列を取り出す。
   */
  function extractCleanText(el) {
    if (!el) return "";
    const raw = el.textContent || "";
    const lines = raw.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return "";
    return lines[0];
  }

  function readSubsListCache(guideSort) {
    try {
      const raw = sessionStorage.getItem(SUBS_CACHE_LIST_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.list)) return null;
      if (!guideSort || data.sort !== guideSort) return null;
      if (Date.now() - (data.ts || 0) > SUBS_CACHE_TTL_MS) return null;
      const currentId = getCurrentYouTubeAccountId();
      if (!currentId || currentId !== data.accountId) return null;
      return data.list;
    } catch {
      return null;
    }
  }

  function writeSubsListCache(list, guideSort) {
    if (!Array.isArray(list) || list.length === 0) return;
    try {
      const accountId = getCurrentYouTubeAccountId();
      if (!accountId) return;
      sessionStorage.setItem(
        SUBS_CACHE_LIST_KEY,
        JSON.stringify({ list, ts: Date.now(), accountId, sort: guideSort })
      );
    } catch {
    }
  }

  /**
   * 現在ログイン中の YouTube アカウントを区別する文字列（ハッシュ。ID そのものは含まない）を返す。取れなければ null。
   * SESSION_INDEX だけでは、ログインし直した別アカウントでも同じ値になるため、DATASYNC_ID を含めて作る。
   */
  function getCurrentYouTubeAccountId() {
    if (_cachedYtAccountId !== undefined) return _cachedYtAccountId;
    let text = "";
    try {
      text = Array.from(document.querySelectorAll("script"), (s) => s.textContent || "").join("\n");
    } catch { }
    _cachedYtAccountId = SearchFixer.extractYouTubeAccountKey(text) || null;
    return _cachedYtAccountId;
  }


  function applySubsAllShortcut() {
    if (!chrome.runtime || !chrome.runtime.id) return;
    const existing = document.querySelector(`.${SUBS_SHORTCUT_MARKER}`);
    if (!f("subsAllShortcut")) {
      if (existing) existing.remove();
      return;
    }
    const itemsDiv = subsItemsOf(findSubsSection());
    if (!itemsDiv) return;
    if (existing) {
      if (existing.parentNode === itemsDiv) return;
      existing.remove();
    }
    const entry = document.createElement("a");
    entry.className = SUBS_SHORTCUT_MARKER;
    entry.href = "/feed/channels";
    const allSubsLabel = chrome.i18n.getMessage("subsAllShortcutLabel") || "All subscriptions";
    entry.title = allSubsLabel;
    entry.setAttribute("aria-label", allSubsLabel);
    const iconSpan = document.createElement("span");
    iconSpan.className = `${SUBS_SHORTCUT_MARKER}-icon`;
    iconSpan.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "24");
    svg.setAttribute("height", "24");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("fill", "currentColor");
    path.setAttribute(
      "d",
      "M3 5h14v2H3V5zm0 6h14v2H3v-2zm0 6h14v2H3v-2zm17-12h2v2h-2V5zm0 6h2v2h-2v-2zm0 6h2v2h-2v-2z"
    );
    svg.appendChild(path);
    iconSpan.appendChild(svg);
    const labelSpan = document.createElement("span");
    labelSpan.className = `${SUBS_SHORTCUT_MARKER}-label`;
    labelSpan.textContent = allSubsLabel;
    entry.appendChild(iconSpan);
    entry.appendChild(labelSpan);
    const before = [...itemsDiv.children].find((c) => c.localName === "ytd-guide-entry-renderer" && c.id !== "header-entry")
      ?? [...itemsDiv.children].find((c) => c.localName === "ytd-guide-collapsible-entry-renderer") ?? null;
    itemsDiv.insertBefore(entry, before);
  }


  function startSubsSortLabelRepair() {
    if (subsSortRepair || subsSortFrozen) return;
    const state = {
      trigger: null, popup: null, pending: null, timer: 0, followTimer: 0,
      observer: null, matchObserver: null, ownershipObserver: null, writes: new Map(), group: null,
      popups: new Set(),
    };
    subsSortRepair = state;
    const forgetChangedWrites = (records) => {
      for (const record of records) state.writes.delete(record.target);
    };
    state.ownershipObserver = new MutationObserver(forgetChangedWrites);
    const pruneWrites = () => {
      forgetChangedWrites(state.ownershipObserver.takeRecords());
      state.ownershipObserver.disconnect();
      for (const [node, write] of state.writes) {
        if (node.isConnected) state.ownershipObserver.observe(node, { characterData: true });
        else {
          if (node.data === write.value) node.data = write.original;
          state.writes.delete(node);
        }
      }
    };
    const headerSelector = ":scope > #header-container [role=tablist] button[role=combobox]";
    const clearFollow = () => {
      state.observer?.disconnect();
      state.observer = null;
      clearTimeout(state.followTimer);
      state.followTimer = 0;
      pruneWrites();
    };
    const clearPending = () => {
      state.pending = null;
      state.matchObserver?.disconnect();
      state.matchObserver = null;
    };
    const detachPopup = (popup) => {
      popup.removeEventListener("yt-service-request-sent", onSent, true);
      popup.removeEventListener("yt-service-request-completed", onCompleted, true);
      state.popups.delete(popup);
    };
    const prunePopups = () => {
      for (const popup of state.popups) {
        const hasRequest = state.group && Array.from(state.group.requests.values())
          .some((request) => request.popup === popup);
        if (popup !== state.popup && !hasRequest) detachPopup(popup);
      }
    };
    const settle = () => {
      const group = state.group;
      if (group && !state.pending && !group.requests.size &&
          group.finishes >= group.successes) {
        state.group = null;
        clearTimeout(state.timer);
        state.timer = 0;
      }
      prunePopups();
    };
    const blockGroup = () => {
      subsSortFrozen = true;
      clearPending();
      clearTimeout(state.timer);
      state.timer = 0;
      state.group = null;
      state.popup = null;
      for (const popup of state.popups) detachPopup(popup);
      state.stop();
      subsSortRepair = null;
    };
    const onTrigger = (event) => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      if (!event.isTrusted) return;
      const target = event.target instanceof Element ? event.target : null;
      const button = target?.closest("button[role=combobox]");
      const section = button?.closest("ytd-section-list-renderer");
      const valid = section && section.querySelector(headerSelector) === button;
      const key = event.type === "keydown" && (event.key === "Enter" || event.key === " ");
      if (valid && (event.type === "pointerdown" || key)) {
        state.trigger = { section, time: performance.now() };
      } else {
        state.trigger = null;
      }
    };
    const onPopup = (event) => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      const trigger = state.trigger;
      state.trigger = null;
      const popup = event.target;
      if (!trigger || performance.now() - trigger.time > 1000 || !trigger.section.isConnected ||
          !(popup instanceof Element) || !popup.matches("yt-sheet-view-model") ||
          !popup.querySelector("[role=menu] [role=menuitem]")) {
        const reused = state.group && Array.from(state.group.requests.values())
          .some((request) => request.popup === popup);
        if (reused) blockGroup();
        else {
          state.popup = null;
          prunePopups();
        }
        return;
      }
      if (subsSortFrozen) return;
      if (state.group && state.group.section !== trigger.section) {
        if (state.pending || state.group.requests.size ||
            state.group.finishes < state.group.successes) {
          blockGroup();
          return;
        }
        clearPending();
        clearTimeout(state.timer);
        state.timer = 0;
        state.group = null;
      }
      state.popup = popup;
      state.section = trigger.section;
      if (!state.popups.has(popup)) {
        state.popups.add(popup);
        popup.addEventListener("yt-service-request-sent", onSent, true);
        popup.addEventListener("yt-service-request-completed", onCompleted, true);
      }
      prunePopups();
    };
    const onSent = (event) => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      const target = event.target;
      const item = target instanceof Element && target.closest("[role=menuitem]");
      if (!item || !state.popup?.contains(item)) return;
      clearFollow();
      let group = state.group;
      if (!group) {
        group = { section: state.section, requests: new Map(), finishes: 0, successes: 0 };
        state.group = group;
        state.timer = setTimeout(() => {
          if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
          if (state.group !== group) return;
          if (state.pending || group.requests.size || group.finishes < group.successes) {
            blockGroup();
          } else {
            clearPending();
            settle();
          }
        }, 10000);
      } else {
        blockGroup();
        return;
      }
      clearPending();
      group.requests.set(target, { popup: state.popup });
      const label = item.textContent.trim();
      if (!label) { blockGroup(); return; }
      state.pending = { target, item, label, section: state.section, finished: false, urls: null };
    };
    const onCompleted = (event) => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      const target = event.target;
      const group = state.group;
      if (!group?.requests.has(target)) return;
      group.requests.delete(target);
      const pending = state.pending;
      try {
        const actions = event.detail.data.onResponseReceivedActions;
        const commands = actions.map((action) => action.reloadContinuationItemsCommand)
          .filter((command) => command?.targetId === "browse-feedFEchannels");
        if (commands.length !== 1) {
          blockGroup();
          return;
        }
        group.successes += 1;
        if (!pending || target !== pending.target) { settle(); return; }
        const contents = commands[0].continuationItems;
        const shelves = contents.flatMap((entry) => entry.itemSectionRenderer?.contents || [])
          .map((entry) => entry.shelfRenderer?.content?.expandedShelfContentsRenderer?.items)
          .filter(Array.isArray);
        if (shelves.length !== 1 || !shelves[0].length) { blockGroup(); return; }
        pending.urls = shelves[0].map((entry) => {
          const url = entry.channelRenderer?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url;
          return typeof url === "string" && /^\/(?:@[^/?#]+|channel\/UC[\w-]{10,64}|user\/[^/?#]+|c\/[^/?#]+)$/.test(url) ? url : null;
        });
        if (pending.urls.some((url) => !url)) { blockGroup(); return; }
        tryRepair();
      } catch {
        blockGroup();
      }
      prunePopups();
    };
    const onFinish = (event) => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      const group = state.group;
      if (!group || event.target !== group.section) return;
      group.finishes += 1;
      if (state.pending) { state.pending.finished = true; tryRepair(); }
      settle();
    };
    const tryRepair = () => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      const pending = state.pending;
      if (!pending?.finished || !pending.urls) return;
      const section = pending.section;
      const cards = Array.from(section.querySelectorAll("ytd-channel-renderer #main-link[href]"));
      if (!section.isConnected) return;
      if (cards.length < pending.urls.length ||
          !pending.urls.every((url, index) => cards[index].getAttribute("href") === url)) {
        if (!state.matchObserver) {
          state.matchObserver = new MutationObserver(tryRepair);
          state.matchObserver.observe(section, { childList: true, subtree: true, attributes: true,
            attributeFilter: ["href"] });
        }
        return;
      }
      const update = () => {
        if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
        pruneWrites();
        if (!section.isConnected || location.pathname !== "/feed/channels") return;
        const currentCards = Array.from(section.querySelectorAll("ytd-channel-renderer #main-link[href]"));
        if (currentCards.length < pending.urls.length ||
            !pending.urls.every((url, index) => currentCards[index].getAttribute("href") === url)) {
          clearFollow();
          return;
        }
        const chip = section.querySelector(`${headerSelector} .ytChipShapeText`);
        if (!chip || chip.childNodes.length !== 1 || chip.firstChild.nodeType !== Node.TEXT_NODE) return;
        const node = chip.firstChild;
        if (node.data === pending.label) return;
        forgetChangedWrites(state.ownershipObserver.takeRecords());
        state.ownershipObserver.disconnect();
        const previous = state.writes.get(node);
        const original = previous && node.data === previous.value ? previous.original : node.data;
        state.writes.set(node, { original, value: pending.label });
        node.data = pending.label;
        for (const written of state.writes.keys()) {
          state.ownershipObserver.observe(written, { characterData: true });
        }
      };
      clearPending();
      update();
      state.observer = new MutationObserver(update);
      state.observer.observe(section, { childList: true, characterData: true, subtree: true });
      state.followTimer = setTimeout(clearFollow, 5000);
      settle();
    };
    state.stop = () => {
      const group = state.group;
      if (group && (state.pending || group.requests.size || group.finishes < group.successes)) {
        subsSortFrozen = true;
      }
      clearPending();
      clearTimeout(state.timer);
      state.timer = 0;
      clearFollow();
      for (const popup of state.popups) detachPopup(popup);
      document.removeEventListener("pointerdown", onTrigger, true);
      document.removeEventListener("keydown", onTrigger, true);
      document.removeEventListener("yt-popup-opened", onPopup, true);
      document.removeEventListener("yt-reload-continuation-finish", onFinish, true);
      forgetChangedWrites(state.ownershipObserver.takeRecords());
      state.ownershipObserver.disconnect();
      for (const [node, write] of state.writes) {
        if (node.data === write.value) node.data = write.original;
      }
      state.writes.clear();
    };
    document.addEventListener("pointerdown", onTrigger, { capture: true, passive: true });
    document.addEventListener("keydown", onTrigger, { capture: true, passive: true });
    document.addEventListener("yt-popup-opened", onPopup, true);
    document.addEventListener("yt-reload-continuation-finish", onFinish, true);
  }

  function stopSubsSortLabelRepair() {
    if (!subsSortRepair) return;
    subsSortRepair.stop();
    subsSortRepair = null;
  }

  function applySubsChannelsGrid() {
    if (!chrome.runtime || !chrome.runtime.id) return;
    const enabled = f("subsChannelsGrid") && location.pathname === "/feed/channels";
    if (!enabled) {
      detachSubsChannelsGrid();
      return;
    }
    document.documentElement.classList.add(SUBS_GRID_CLASS);
    startSubsSortLabelRepair();
    ensureSubsGridToolbar();
    syncSubsGridItemsPerRow();
    startSubsGridResizeListener();
    scheduleSubsGridScan();
    startSubsGridCardsObserver();
    applySubsGridFilter();
  }

  /**
   * YouTube ネイティブ sort dropdown (左上「名前順」combobox) を操作すると
   * `ytd-channel-renderer` 群が再 hydrate されて新規ノードが追加される。
   * 新カードに対して inject (#avatar move + IntersectionObserver 登録) を再実行しないと
   * サムネ枠が空のまま「巨大アバター + サムネ無し」のレイアウト破壊に見えるため、
   * MutationObserver でカード内の名前・ハンドル・リンクの変化を即時反映し、
   * 構造の再構築やサムネの再登録は 150ms ごとにまとめて処理する。
   *
   * scheduleSubsGridScan / applyGridCardInlineStyle は冪等 (SUBS_CARD_MARKER_ATTR / data-cpa-subs-styled
   * で重複防止) なので何度呼んでも処理済みカードはスキップされる。
   */
  function refreshChangedSubsGridCards(records) {
    if (!subsGridState) return false;
    const cards = new Set();
    for (const record of records) {
      const target = record.target.nodeType === Node.ELEMENT_NODE
        ? record.target
        : record.target.parentElement;
      if (!target) continue;
      if (record.type === "attributes" && target.id !== "main-link") continue;
      if (record.type !== "attributes" &&
          !target.closest("#channel-title, #subscribers, #main-link, #info-section")) continue;
      const card = target.closest("ytd-channel-renderer");
      if (card?.isConnected && card.hasAttribute("data-cpa-subs-styled")) cards.add(card);
    }
    if (cards.size === 0) return false;
    const q = normalizeSubsSearch((subsGridState.search?.value || "").trim());
    const shelves = new Set();
    for (const card of cards) {
      applyGridCardInlineStyle(card);
      applySubsGridCardFilter(card, q);
      const shelf = card.closest("ytd-shelf-renderer");
      if (shelf) shelves.add(shelf);
    }
    for (const shelf of shelves) applySubsGridShelfFilter(shelf);
    return true;
  }

  function startSubsGridCardsObserver() {
    if (subsGridCardsObserver) return;
    subsGridCardsObserver = new MutationObserver((records) => {
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      const changedCards = refreshChangedSubsGridCards(records);
      if (subsGridCardsScanTimer) return;
      if (!changedCards && !records.some((record) => record.type === "childList")) return;
      subsGridCardsScanTimer = setTimeout(() => {
        subsGridCardsScanTimer = 0;
        if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
        if (!subsGridState) return;
        const toolbarMissing = !document.getElementById(SUBS_TOOLBAR_ID);
        if (toolbarMissing) {
          ensureSubsGridToolbar();
          document
            .querySelectorAll(`ytd-channel-renderer[${SUBS_CARD_MARKER_ATTR}]`)
            .forEach((c) => {
              c.removeAttribute(SUBS_CARD_MARKER_ATTR);
            });
        } else {
          placeSubsGridToolbar();
        }
        scheduleSubsGridScan();
        applySubsGridFilter();
      }, 150);
    });
    subsGridCardsObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["href"],
    });
  }

  function stopSubsGridCardsObserver() {
    if (subsGridCardsScanTimer) {
      clearTimeout(subsGridCardsScanTimer);
      subsGridCardsScanTimer = 0;
    }
    if (!subsGridCardsObserver) return;
    subsGridCardsObserver.disconnect();
    subsGridCardsObserver = null;
  }

  function detachSubsChannelsGrid() {
    stopSubsSortLabelRepair();
    document.documentElement.classList.remove(SUBS_GRID_CLASS);
    const tb = document.getElementById(SUBS_TOOLBAR_ID);
    if (tb) tb.remove();
    stopSubsGridCardsObserver();
    stopSubsGridResizeListener();
    abortSubsThumbnailFetches();
    if (subsGridState?.observer) {
      subsGridState.observer.disconnect();
    }
    if (!subsGridState) return;
    restoreSubsGridDom();
    subsGridState = null;
  }

  /**
   * このグリッドが付けたカード・棚の印と見た目を元に戻す。
   * residue は前の版の content script が残したもの（自分で隠した印の無い版があるので、印のあるカードは表示する）。
   */
  function restoreSubsGridDom(residue = false) {
    document
      .querySelectorAll(
        `ytd-channel-renderer[${SUBS_CARD_MARKER_ATTR}],` +
          ` ytd-channel-renderer[data-cpa-subs-styled],` +
          ` ytd-channel-renderer[${SUBS_HIDDEN_ATTR}]`
      )
      .forEach((card) => {
        card.removeAttribute(SUBS_CARD_MARKER_ATTR);
        if (residue) card.removeAttribute("hidden");
        showSubsGridCard(card);
        clearGridCardInlineStyle(card);
      });
    document
      .querySelectorAll("ytd-shelf-renderer[hidden][data-cpa-shelf-empty]")
      .forEach((s) => {
        s.removeAttribute("hidden");
        s.removeAttribute("data-cpa-shelf-empty");
      });
  }

  function ensureSubsGridToolbar() {
    const existingTb = document.getElementById(SUBS_TOOLBAR_ID);
    if (existingTb) {
      if (!subsGridState) {
        subsGridState = {
          toolbar: existingTb,
          search: existingTb.querySelector("input"),
          observer: null,
        };
      }
      return;
    }
    if (subsGridState?.toolbar) {
      placeSubsGridToolbar();
      return;
    }
    if (subsGridState?.observer) {
      subsGridState.observer.disconnect();
    }
    const toolbar = document.createElement("div");
    toolbar.id = SUBS_TOOLBAR_ID;

    const search = document.createElement("input");
    search.type = "search";
    search.placeholder = chrome.i18n.getMessage("subsSearchPlaceholder") || "Filter by channel name or handle";
    search.autocomplete = "off";
    search.spellcheck = false;
    let subsGridFilterTimer = 0;
    search.addEventListener("input", () => {
      if (subsGridFilterTimer) clearTimeout(subsGridFilterTimer);
      subsGridFilterTimer = setTimeout(() => {
        subsGridFilterTimer = 0;
        applySubsGridFilter();
      }, 80);
    });

    toolbar.append(search);
    subsGridState = { toolbar, search, observer: null };
    placeSubsGridToolbar();
  }

  /**
   * Toolbar を理想位置（shelf 直前）に配置。shelf がまだ DOM に居ない場合は MutationObserver
   * で出現を待ち、出現したら shelf 直前に移動する。これで body fallback のまま画面外に
   * 取り残される事故を防ぐ。
   */
  function placeSubsGridToolbar() {
    if (!subsGridState?.toolbar) return;
    const toolbar = subsGridState.toolbar;
    const sectionList = Array.from(document.querySelectorAll("ytd-section-list-renderer"))
      .find((list) => !SearchFixer.isInHiddenPage(list));
    if (!sectionList) {
      return;
    }
    const contents = sectionList.querySelector(":scope > #contents");
    const desiredParent = sectionList;
    const desiredNextSibling = contents || null;
    if (
      toolbar.parentElement !== desiredParent ||
      toolbar.nextElementSibling !== desiredNextSibling
    ) {
      desiredParent.insertBefore(toolbar, desiredNextSibling);
    }
  }

  /**
   * /feed/channels の grid items-per-row を viewport 連動で動的に決める。
   *
   * 重要発見 (実機計測):
   *   `--ytd-rich-grid-items-per-row` は YouTube が `ytd-rich-grid-renderer` の **inline style**
   *   としてのみ正しく更新する。`html` (document root) にも同名の変数が設定されているが、
   *   こちらは **STALE な値 (常に 4)** で viewport 変更に追従しない。
   *   /feed/channels には `ytd-rich-grid-renderer` が存在しないため、html の stale 値だけが
   *   見え、CSS の `var(--ytd-rich-grid-items-per-row)` が viewport に追従しない罠があった。
   *
   * 解決策: 自前で viewport 幅から items-per-row を計算し、
   *   `--cpa-sfx-subs-items-per-row` カスタム変数を html に設定する。
   *   CSS 側は `repeat(var(--cpa-sfx-subs-items-per-row, 3), ...)` でこれを参照する。
   *
   * breakpoint 値は feed/home の `ytd-rich-grid-renderer` inline style を複数 viewport で
   * 実測した結果に基づく:
   *   vw 2048 → 4 / vw 1900 → 3 / vw 1100 → 3 / vw 800 → 2
   *   ⇒ 4: vw >= 1980 / 3: vw >= 1085 / 2: vw >= 670 / 1: それ以下
   * (境界値は経験的近似。YouTube 内部の正確な閾値は不明だが、ユーザの体感と一致する範囲を採用)
   */
  function computeSubsGridItemsPerRow(vw) {
    if (vw >= 1980) return 4;
    if (vw >= 1085) return 3;
    if (vw >= 670) return 2;
    return 1;
  }

  function syncSubsGridItemsPerRow() {
    const fixed = gridItems === 4 || gridItems === 5 || gridItems === 6;
    const items = fixed ? gridItems : computeSubsGridItemsPerRow(window.innerWidth);
    document.documentElement.style.setProperty("--cpa-sfx-subs-items-per-row", String(items));
  }

  function startSubsGridResizeListener() {
    if (subsGridResizeListener) return;
    subsGridResizeListener = () => {
      if (subsGridResizeTimer) return;
      subsGridResizeTimer = setTimeout(() => {
        subsGridResizeTimer = 0;
        if (!document.documentElement.classList.contains(SUBS_GRID_CLASS)) return;
        syncSubsGridItemsPerRow();
      }, 100);
    };
    window.addEventListener("resize", subsGridResizeListener, { passive: true });
  }

  function stopSubsGridResizeListener() {
    if (!subsGridResizeListener) return;
    window.removeEventListener("resize", subsGridResizeListener);
    subsGridResizeListener = null;
    if (subsGridResizeTimer) {
      clearTimeout(subsGridResizeTimer);
      subsGridResizeTimer = 0;
    }
    document.documentElement.style.removeProperty("--cpa-sfx-subs-items-per-row");
  }

  function scheduleSubsGridScan() {
    if (!subsGridState) return;
    if (!subsGridState.observer) {
      const observer = new IntersectionObserver(
        (entries) => {
          if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
          if (!subsGridState || subsGridState.observer !== observer) return;
          for (const entry of entries) {
            if (entry.isIntersecting) {
              observer.unobserve(entry.target);
              queueSubsThumbnailFetch(entry.target);
            }
          }
        },
        { rootMargin: "300px 0px" }
      );
      subsGridState.observer = observer;
    }
    document.querySelectorAll("ytd-channel-renderer").forEach((card) => {
      applyGridCardInlineStyle(card);
      if (card.hasAttribute(SUBS_CARD_MARKER_ATTR)) return;
      card.setAttribute(SUBS_CARD_MARKER_ATTR, "");
      subsGridState.observer.observe(card);
    });
  }

  /**
   * グリッドカード内部要素に inline style を当てて YouTube ネイティブ CSS の
   * `!important` を確実に上書きする。CSS でも同じ宣言を入れているが、specificity
   * 戦争を避けるため inline で最終決定する。
   *
   * カードレイアウト (feed 動画カード準拠 / 2026-05-07 ゆろさん要件):
   *   ┌──────────────────────────┐
   *   │  サムネ 16:9 (角丸 12px)  │  ← #avatar-section
   *   └──────────────────────────┘
   *   [●36px] チャンネル名 (2 行)    ← #info-section (2 列 grid)
   *           チャンネル登録者数
   *
   * 重要操作: `#avatar` 要素を `#info-section` の先頭に move する。CSS だけでは
   *   要素の親変更ができないため。OFF 切替時 (clearGridCardInlineStyle) で復元。
   */
  function onSubsGridCardClick(e) {
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    if (subsGridState === null) return;
    if (e.target.closest("a")) return;
    const main = e.currentTarget.querySelector("#main-link");
    if (!main) return;
    const { ctrlKey, metaKey, shiftKey } = e;
    if (ctrlKey || metaKey || shiftKey) {
      main.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey, metaKey, shiftKey }));
    } else {
      main.click();
    }
  }

  /** #avatar を移す前の親と次の兄弟。OFF で同じ位置へ戻す。 */
  const avatarHomes = new WeakMap();

  function applyGridCardInlineStyle(card) {
    const main = card.querySelector("#main-link");
    if (main) {
      const cleanName = getSubsCardName(card, main);
      if (main.getAttribute("data-cpa-clean-name") !== cleanName) {
        main.setAttribute("data-cpa-clean-name", cleanName);
      }
    }
    const currentHref = (main?.getAttribute("href") || "").trim();
    const cachedHref = card.getAttribute("data-cpa-card-href") || "";
    if (currentHref && currentHref !== cachedHref) {
      card.setAttribute("data-cpa-card-href", currentHref);
      if (cachedHref) {
        const oldThumb = card.querySelector(`.${SUBS_THUMB_CLASS}`);
        if (oldThumb) oldThumb.remove();
        card.removeAttribute(SUBS_CARD_MARKER_ATTR);
        card.removeAttribute("data-cpa-subs-styled");
      }
    }

    if (card.hasAttribute("data-cpa-subs-styled")) return;
    card.setAttribute("data-cpa-subs-styled", "");
    const setIm = (el, prop, val) => {
      if (el && el.style) el.style.setProperty(prop, val, "important");
    };
    if (!card.hasAttribute("data-cpa-card-click")) {
      card.setAttribute("data-cpa-card-click", "");
      card.addEventListener("click", onSubsGridCardClick);
    }
    const info = card.querySelector("#info-section");
    const avatar = card.querySelector("#avatar");
    if (info && avatar && avatar.parentElement !== info) {
      avatarHomes.set(avatar, { parent: avatar.parentElement, next: avatar.nextElementSibling });
      info.insertBefore(avatar, info.firstElementChild);
    }
    const vc = card.querySelector("#video-count");
    if (vc && info && vc.parentElement !== info) {
      info.appendChild(vc);
    }
    if (info) {
      setIm(info, "position", "relative");
      setIm(info, "display", "flex");
      setIm(info, "flex-direction", "column");
      setIm(info, "align-items", "stretch");
      setIm(info, "gap", "4px");
      setIm(info, "padding", "12px 0 4px 48px");
      setIm(info, "margin", "0");
    }
    if (main) {
      setIm(main, "font-size", "0");
      setIm(main, "color", "transparent");
      setIm(main, "line-height", "0");
      setIm(main, "display", "block");
      setIm(main, "flex", "0 0 auto");
      setIm(main, "min-height", "auto");
      setIm(main, "max-height", "none");
      setIm(main, "width", "100%");
      setIm(main, "margin", "0");
      setIm(main, "padding", "0");
      setIm(main, "overflow", "visible");
    }
    const subs = card.querySelector("#subscribers");
    if (subs) {
      setIm(subs, "display", "none");
    }
    if (vc) {
      setIm(vc, "display", "block");
      setIm(vc, "font-size", "12px");
      setIm(vc, "line-height", "1.4");
      setIm(vc, "font-weight", "400");
      setIm(vc, "white-space", "nowrap");
      setIm(vc, "overflow", "hidden");
      setIm(vc, "text-overflow", "ellipsis");
      setIm(vc, "max-width", "100%");
      setIm(vc, "color", "var(--cpa-subs-fg-secondary)");
      setIm(vc, "font-feature-settings", '"tnum" 1');
      setIm(vc, "margin", "0");
      setIm(vc, "padding", "0");
      setIm(vc, "border", "0");
    }
    const desc = card.querySelector("#description");
    if (desc) setIm(desc, "display", "none");

    const memBtn = card.querySelector("#channel-memberships-button");
    if (memBtn) setIm(memBtn, "display", "none");
    const buttons = card.querySelector("#info-section > #buttons");
    if (buttons) setIm(buttons, "display", "none");

    if (main) {
      Array.from(main.children).forEach((c) => {
        if (c && c.style) c.style.setProperty("display", "none", "important");
      });
    }
  }

  /**
   * グリッド機能 OFF 時にカードへ当てた inline style と DOM 改変を撤去する。
   * `applyGridCardInlineStyle` で `#avatar` を `#info-section` に move したのと
   * `#main-link` に `data-cpa-clean-name` 属性を付けたのを元に戻す。
   */
  function clearGridCardInlineStyle(card) {
    card.removeAttribute("data-cpa-subs-styled");
    card.removeEventListener("click", onSubsGridCardClick);
    card.removeAttribute("data-cpa-card-click");
    card.removeAttribute("data-cpa-card-href");
    const props = [
      "display", "flex", "flex-direction", "gap", "position", "min-height", "max-height",
      "line-height", "font-size", "font-weight", "overflow", "white-space", "word-break",
      "width", "margin", "padding", "-webkit-line-clamp", "-webkit-box-orient", "text-overflow",
      "max-width", "color", "letter-spacing", "border", "padding-top", "border-top",
      "font-feature-settings", "grid-template-columns", "column-gap", "row-gap",
      "align-items", "grid-column", "grid-row",
    ];
    ["#info-section", "#info-section > #buttons", "#main-link", "#description",
     "#subscribers", "#video-count", "#channel-memberships-button"].forEach((sel) => {
      const el = card.querySelector(sel);
      if (el && el.style) {
        props.forEach((p) => el.style.removeProperty(p));
      }
    });
    const avatar = card.querySelector("#avatar");
    const avatarSection = card.querySelector("#avatar-section");
    const home = avatar && avatarHomes.get(avatar);
    if (home?.parent && card.contains(home.parent)) {
      home.parent.insertBefore(avatar, home.next?.parentElement === home.parent ? home.next : null);
    } else if (avatar && avatarSection) {
      const target = avatarSection.querySelector("a") ?? avatarSection;
      if (avatar.parentElement !== target) target.appendChild(avatar);
    }
    const vc = card.querySelector("#video-count");
    const metadata = card.querySelector("#metadata");
    if (vc && metadata && vc.parentElement !== metadata) {
      metadata.appendChild(vc);
    }
    const main = card.querySelector("#main-link");
    if (main) {
      main.removeAttribute("data-cpa-clean-name");
      Array.from(main.children).forEach((c) => {
        if (c && c.style) c.style.removeProperty("display");
      });
    }
    card.querySelectorAll(`.${SUBS_THUMB_CLASS}`).forEach((img) => img.remove());
  }

  /**
   * カードがビューポートに入ったタイミングで、対応するチャンネルの Featured 動画サムネを取得。
   * `/videos` と必要時の `/streams` HTML 内の videoId を候補に、**2 段階で並列 HEAD 篩い分け** (最大 10 件):
   *
   *   1. maxresdefault.jpg HEAD 200 を探す → 採用 (`https://i.ytimg.com/vi/{vid}/maxresdefault.jpg`, 1280x720)
   *   2. maxres に採用候補がなければ hqdefault.jpg HEAD 200 + 有効長さ > 30KB を探す → 採用 (Shorts / HD なし動画救済)
   *   3. それも見つからなければ thumbUrl=null (空白カード、灰色プレースホルダー画像は絶対表示しない)
   * null 保存は要求 HTML 取得済み・候補あり・全 maxres 404・全 hq が404または200かつ有効長さ30KB以下のときだけ。
   * 旧 v5 ロジックは「HTML 内最初の `videoId`」を盲信して削除済み動画の灰色プレースホルダー画像
   * (maxres 404 / 1097B、hq < 16KB) を表示してしまう問題があった (2026-05-13 ユロさん指摘で発覚)。
   * 旧 Stage2 (`/feeds/videos.xml?channel_id=...`) は YouTube が 2026-05 までに 404 化したため撤去。
   * @returns {Promise<boolean>} 通信の失敗で判定できず、取り直す価値があるとき true
   */
  async function fetchAndInjectThumbnail(card) {
    if (!f("subsChannelsGrid")) return;
    const mainLink = card.querySelector("#main-link");
    const key = SearchFixer.extractChannelKeyFromHref(mainLink?.getAttribute("href") || "");
    if (!key) return;
    const path = key.startsWith("@") ? `/${key}` : `/channel/${key}`;
    const cached = readSubsThumbCache(key);
    let thumbUrl;
    let unresolved = false;
    if (cached) {
      thumbUrl = cached.thumbUrl;
    } else {
      try {
        const signal = AbortSignal.any([
          subsThumbFetchAbort.signal,
          AbortSignal.timeout(SearchFixer.SUBS_FETCH_TIMEOUT_MS),
        ]);
        const videosHtml = await fetch(`${path}/videos`, { credentials: "same-origin", redirect: "manual", signal })
          .then((r) => (r.ok ? r.text() : null))
          .catch(() => null);
        if (signal.aborted) return true;
        const liveDetectedInVideos =
          videosHtml != null &&
          videosHtml.includes('"badgeStyle":"THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE"');
        let streamsHtml = null;
        if (!liveDetectedInVideos) {
          streamsHtml = await fetch(`${path}/streams`, { credentials: "same-origin", redirect: "manual", signal })
            .then((r) => (r.ok ? r.text() : null))
            .catch(() => null);
          if (signal.aborted) return true;
        }
        if (videosHtml === null && streamsHtml === null) return true;
        const pageFailed = videosHtml === null || (!liveDetectedInVideos && streamsHtml === null);

        const { LIVE_BADGE_RE, UPCOMING_TEXT_RE, VIDEO_ID_RE } = subsThumbPatterns ??= {
          LIVE_BADGE_RE: /"badgeStyle":"THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE"[\s\S]{0,400}?"animationActivationTargetId":"([a-zA-Z0-9_-]{11})"/g,
          UPCOMING_TEXT_RE: /"text":"(?:配信予定|Upcoming|Scheduled|Premieres|首播|Anstehend|À venir|Próximamente|Em breve|예정|即将开始|即將直播)[^"]*"[\s\S]{0,400}?"animationActivationTargetId":"([a-zA-Z0-9_-]{11})"/g,
          VIDEO_ID_RE: /"videoId":"([a-zA-Z0-9_-]{11})"/g,
        };

        const liveSet = new Set();
        const upcomingSet = new Set();
        const orderedVideos = [];
        const seen = new Set();

        for (const html of [videosHtml, streamsHtml]) {
          if (!html) continue;
          for (const m of html.matchAll(LIVE_BADGE_RE)) liveSet.add(m[1]);
          for (const m of html.matchAll(UPCOMING_TEXT_RE)) upcomingSet.add(m[1]);
          for (const m of html.matchAll(VIDEO_ID_RE)) {
            if (seen.has(m[1])) continue;
            seen.add(m[1]);
            orderedVideos.push(m[1]);
          }
        }

        const candidateIds = [
          ...liveSet,
          ...orderedVideos.filter((v) => !liveSet.has(v) && !upcomingSet.has(v)),
        ].slice(0, 10);
        const maxresChecks = await Promise.allSettled(
          candidateIds.map((vid) =>
            fetch(`https://i.ytimg.com/vi/${vid}/maxresdefault.jpg`, {
              method: "HEAD",
              credentials: "omit",
              redirect: "manual",
              referrerPolicy: "no-referrer",
              signal,
            }).then((r) => ({ vid, status: r.status }))
          )
        );
        if (signal.aborted) return true;
        let validVideoId = null;
        let thumbVariant = "maxresdefault";
        let confirmedMissing = false;
        for (let i = 0; i < candidateIds.length; i++) {
          const c = maxresChecks[i];
          if (c.status === "fulfilled" && c.value.status === 200) {
            validVideoId = candidateIds[i];
            break;
          }
        }
        if (!validVideoId) {
          const hqChecks = await Promise.allSettled(
            candidateIds.map((vid) =>
              fetch(`https://i.ytimg.com/vi/${vid}/hqdefault.jpg`, {
                method: "HEAD",
                credentials: "omit",
                redirect: "manual",
                referrerPolicy: "no-referrer",
                signal,
              }).then((r) => {
                const rawLength = r.headers.get("content-length");
                const len = rawLength !== null && /^\d+$/.test(rawLength)
                  && Number.isSafeInteger(Number(rawLength)) ? Number(rawLength) : null;
                return { vid, status: r.status, len };
              })
            )
          );
          if (signal.aborted) return true;
          for (let i = 0; i < candidateIds.length; i++) {
            const c = hqChecks[i];
            if (c.status === "fulfilled" && c.value.status === 200 && c.value.len > 30000) {
              validVideoId = candidateIds[i];
              thumbVariant = "hqdefault";
              break;
            }
          }
          confirmedMissing = videosHtml !== null && (liveDetectedInVideos || streamsHtml !== null)
            && candidateIds.length > 0 && maxresChecks.every((c) => c.status === "fulfilled" && c.value.status === 404)
            && hqChecks.every((c) => c.status === "fulfilled" && (c.value.status === 404
              || (c.value.status === 200 && c.value.len !== null && c.value.len <= 30000)));
        }
        thumbUrl = validVideoId
          ? `https://i.ytimg.com/vi/${validVideoId}/${thumbVariant}.jpg`
          : null;
        if (signal.aborted) return true;
        if (thumbUrl || confirmedMissing) {
          writeSubsThumbCache(key, { thumbUrl, ts: Date.now() });
        }
        unresolved = !thumbUrl && !confirmedMissing && (pageFailed || candidateIds.length > 0);
      } catch {
        return true;
      }
    }
    if (!thumbUrl) return unresolved;
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    if (subsGridState === null) return;
    if (!card.isConnected) return;
    const currentKey = SearchFixer.extractChannelKeyFromHref(
      card.querySelector("#main-link")?.getAttribute("href") || ""
    );
    if (currentKey !== key) return;
    if (card.querySelector(`.${SUBS_THUMB_CLASS}`)) return;
    const img = document.createElement("img");
    img.className = SUBS_THUMB_CLASS;
    img.referrerPolicy = "no-referrer";
    img.src = normalizeAvatarUrl(thumbUrl);
    img.loading = "lazy";
    img.alt = "";
    img.onerror = () => {
      img.onerror = null;
      const fallback = img.src
        .replace(/\/maxresdefault\.jpg([?#].*)?$/, "/mqdefault.jpg$1")
        .replace(/\/hqdefault\.jpg([?#].*)?$/, "/mqdefault.jpg$1");
      if (fallback !== img.src) img.src = fallback;
    };
    const slot = card.querySelector("#avatar-section") || card;
    slot.appendChild(img);
  }

  function queueSubsThumbnailFetch(card) {
    if (restorePending) return;
    const key = SearchFixer.extractChannelKeyFromHref(card.querySelector("#main-link")?.getAttribute("href") || "");
    if (!key) return;
    if (subsThumbFetchingHandles.has(key)) {
      subsThumbWaitingCards.set(key, card);
      return;
    }
    subsThumbFetchingHandles.add(key);
    subsThumbFetchQueue.push({ card, key });
    drainSubsThumbnailFetchQueue();
  }

  function drainSubsThumbnailFetchQueue() {
    if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
    if (!subsGridState || subsThumbFetchQueue.length === 0) return;
    if (!subsThumbFetchAbort) subsThumbFetchAbort = new AbortController();
    while (
      subsGridState &&
      subsThumbFetchActive < SearchFixer.SUBS_THUMB_FETCH_CONCURRENCY &&
      subsThumbFetchQueue.length > 0
    ) {
      const task = subsThumbFetchQueue.shift();
      subsThumbFetchActive++;
      const { signal } = subsThumbFetchAbort;
      fetchAndInjectThumbnail(task.card).then((failed) => {
        if (signal.aborted) return;
        if (failed) scheduleSubsThumbRetry(task);
        else clearSubsThumbRetry(task.key);
      }).finally(() => {
        subsThumbFetchingHandles.delete(task.key);
        subsThumbFetchActive--;
        if (!signal.aborted) requeueSubsThumbnailCard(task);
        drainSubsThumbnailFetchQueue();
      });
    }
  }

  function clearSubsThumbRetry(key) {
    clearTimeout(subsThumbRetries.get(key)?.timer);
    subsThumbRetries.delete(key);
  }

  /** 失敗したカードを、時間を空けて observer に戻す（画面外なら見えるまで取得しない）。 */
  function scheduleSubsThumbRetry({ card, key }) {
    const retry = subsThumbRetries.get(key) ?? { card, attempts: 0, timer: 0 };
    subsThumbRetries.set(key, retry);
    retry.card = card;
    if (retry.timer || retry.attempts >= SearchFixer.SUBS_THUMB_RETRY_MAX) return;
    retry.attempts++;
    retry.timer = setTimeout(() => {
      retry.timer = 0;
      if (!chrome.runtime?.id) { cleanupAllSearchFixerStateForOrphan(); return; }
      if (!retry.card.isConnected) return;
      subsGridState?.observer?.observe(retry.card);
    }, SearchFixer.SUBS_THUMB_RETRY_MS * retry.attempts);
  }

  function requeueSubsThumbnailCard(task) {
    const card = subsThumbWaitingCards.get(task.key);
    subsThumbWaitingCards.delete(task.key);
    if (!card || card === task.card || !subsGridState || !f("subsChannelsGrid")) return;
    if (!card.isConnected || card.querySelector(`.${SUBS_THUMB_CLASS}`)) return;
    if (SearchFixer.extractChannelKeyFromHref(card.querySelector("#main-link")?.getAttribute("href") || "") !== task.key) return;
    queueSubsThumbnailFetch(card);
  }

  function abortSubsThumbnailFetches() {
    subsThumbWaitingCards.clear();
    for (const key of [...subsThumbRetries.keys()]) clearSubsThumbRetry(key);
    for (const task of subsThumbFetchQueue.splice(0)) subsThumbFetchingHandles.delete(task.key);
    try { subsThumbFetchAbort?.abort(); } catch {}
    subsThumbFetchAbort = null;
  }

  function abortSubsListFetch() {
    try { subsListFetchAbort?.abort(); } catch {}
    subsListFetchAbort = null;
    subsListFetchInFlight = null;
  }

  function readSubsThumbCache(key) {
    try {
      const raw = sessionStorage.getItem(SUBS_CACHE_THUMB_PREFIX + key);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || Date.now() - (data.ts || 0) > SUBS_CACHE_TTL_MS) return null;
      return data;
    } catch {
      return null;
    }
  }

  function writeSubsThumbCache(key, data) {
    try {
      sessionStorage.setItem(
        SUBS_CACHE_THUMB_PREFIX + key,
        JSON.stringify(data)
      );
    } catch {
    }
  }

  /** 検索語・名前・ハンドルを同じ形にそろえる（全角半角の違いを吸収。かなとカナは区別する）。 */
  const normalizeSubsSearch = (text) => text.normalize("NFKC").toLowerCase();

  /** 自分が隠したカードだけに付ける印。YouTube が隠したカードは表示しない。 */
  const SUBS_HIDDEN_ATTR = "data-cpa-subs-hidden";

  function showSubsGridCard(card) {
    if (!card.hasAttribute(SUBS_HIDDEN_ATTR)) return;
    card.removeAttribute(SUBS_HIDDEN_ATTR);
    card.removeAttribute("hidden");
  }

  function applySubsGridCardFilter(card, q) {
    const isHidden = card.hasAttribute("hidden");
    if (!q) {
      showSubsGridCard(card);
      return;
    }
    const name = normalizeSubsSearch(getSubsCardName(card));
    const handleSlot = normalizeSubsSearch(card.querySelector("#subscribers")?.textContent || "");
    const shouldShow = name.includes(q) || handleSlot.includes(q);
    if (shouldShow) {
      showSubsGridCard(card);
    } else if (!isHidden) {
      card.setAttribute("hidden", "");
      card.setAttribute(SUBS_HIDDEN_ATTR, "");
    }
  }

  function applySubsGridShelfFilter(shelf) {
    const cards = shelf.querySelectorAll("ytd-channel-renderer");
    if (cards.length === 0) return;
    const visible = Array.from(cards).some((c) => !c.hasAttribute("hidden"));
    const shelfHidden = shelf.hasAttribute("hidden");
    if (visible && shelf.hasAttribute("data-cpa-shelf-empty")) {
      shelf.removeAttribute("hidden");
      shelf.removeAttribute("data-cpa-shelf-empty");
    } else if (!visible && !shelfHidden) {
      shelf.setAttribute("hidden", "");
      shelf.setAttribute("data-cpa-shelf-empty", "");
    }
  }

  function applySubsGridFilter() {
    if (!subsGridState) return;
    const q = normalizeSubsSearch((subsGridState.search?.value || "").trim());
    document.querySelectorAll("ytd-channel-renderer").forEach((card) => applySubsGridCardFilter(card, q));
    document.querySelectorAll("ytd-shelf-renderer").forEach(applySubsGridShelfFilter);
  }

  /**
   * extension reload で content script が orphan 化したとき、MutationObserver / setInterval /
   * setTimeout / window resize listener が止まらず CPU を消費し続けるリスクがあった。
   * 他 9 ファイルの PATTERN SYNC (CLAUDE.md「Extension context invalidation guard PATTERN SYNC」)
   * に倣って、各 MO callback 入口で chrome.runtime?.id を確認し、orphan 検知時に全 observer /
   * timer / listener を停止する共通 cleanup を呼ぶ。
   *
   * pagehide でも同関数を呼んで browser cleanup を補助する。
   *
   * 多経路から呼ばれても `orphanCleanupRan` フラグで 1 回だけ実行される (再 attach 防止)。
   */
  function cleanupAllSearchFixerStateForOrphan() {
    if (orphanCleanupRan) return;
    orphanCleanupRan = true;
    const oldGridState = subsGridState;
    if (oldGridState) {
      try { detachSubsChannelsGrid(); } catch {}
    }
    subsGridState = null;
    oldGridState?.observer?.disconnect();
    try { stopSubsSortLabelRepair(); } catch {}
    try { applySubscriptionsRelevant(false); } catch {}
    active = false;
    try { applyHomeGridStyle(); } catch {}
    try { applySearchGridStyle(); } catch {}
    try { applyDemoteStyleInjection(); } catch {}
    try { clearThumbnailHighlight(); } catch {}
    try { detachResultsObserver(); } catch {}
    try { document.removeEventListener("yt-page-data-updated", onResultsPageDataUpdated); } catch {}
    try { detachLiveChatObserver(); } catch {}
    try { stopCommentsControl(); } catch {}
    try { detachLeftnavObservers(); } catch {}
    try { stopSubsGridCardsObserver(); } catch {}
    try { stopSubsGridResizeListener(); } catch {}
    try { removeAllBlockButtons(); } catch {}
    try { abortForeignCountryFetch(); } catch {}
    try { abortSubsListFetch(); } catch {}
    try { resetSubsLive(); } catch {}
    try { teardownSubsLeftnav(); } catch {}
    try { abortSubsThumbnailFetches(); } catch {}
    try { document.querySelectorAll(`.${SUBS_SHORTCUT_MARKER}`).forEach((el) => el.remove()); } catch {}
  }

  window.addEventListener(
    "pagehide",
    (e) => {
      if (!e.persisted) cleanupAllSearchFixerStateForOrphan();
    }
  );

  const residueSelector = [
    `.${SUBS_GRID_CLASS}`, `#${SUBS_TOOLBAR_ID}`, ".__cpa-sfx-comments-toggle", `.${BLOCK_BTN_CLASS}`, `.${BLOCK_NOTE_CLASS}`,
    `[${SUBS_CARD_MARKER_ATTR}]`, "[data-cpa-subs-styled]", `[${SUBS_HIDDEN_ATTR}]`, "[data-cpa-shelf-empty]",
  ].join(", ");
  if (document.querySelector(residueSelector)) {
    document.documentElement.classList.remove(SUBS_GRID_CLASS);
    document.querySelectorAll(`#${SUBS_TOOLBAR_ID}, .__cpa-sfx-comments-toggle`).forEach((el) => el.remove());
    restoreSubsGridDom(true);
    removeAllBlockButtons();
  }

})();
