"use strict";

/**
 * YouTube Shorts 関連 content script。
 *
 * v1.0.x で「Shorts 関連」単独カテゴリを廃止し、Shorts に関する各機能を他のフィルタと同列に
 * 並べる方針に変更。本ファイルでは以下 4 機能を独立フラグで制御する:
 *   - `removeShortsShelf`:   Shorts 棚（ホーム / 検索）削除 → 動画フィルタカテゴリ
 *   - `removeShortsChip`:    検索ページ上部の「Shorts」フィルタチップ削除 → 検索結果カテゴリ
 *   - `removeShortsSidebar`: 左サイドバーの「ショート」メニュー削除 → メニュー/UI カテゴリ
 *   - `redirectShortsUrl`:   `/shorts/<id>` URL を `/watch?v=<id>` にリダイレクト → 動画ページカテゴリ
 *
 * 個別 Shorts 動画（縦動画レンダラー）の削除は search-fixer.js の `shortsBtn` 機能が担当。
 *
 * オプトインで動作（デフォルト OFF）。`searchFixerEnabled` (master) AND いずれかの機能が
 * true のときに content script が起動する。外部送信・テレメトリ・localStorage は一切持たない。
 *
 * 設計判断:
 *   - search-fixer.js とは別ファイル: URL リダイレクトはサイト全体スコープで動かすため、
 *     検索ページ専用ロジックを持つ search-fixer.js とは責務分離する。同一 isolated world で
 *     動作するため共通定数 (Actions / StorageKeys / SearchFixer / YouTubeShorts) は共有。
 *   - 全フレーム inject ではなく top frame のみ: YouTube は埋め込みプレーヤーで動画 ID 単独の
 *     iframe を多数生成するため、すべてに observer をぶら下げると CPU を浪費する。
 *     Shorts UI は基本的にトップフレームの SPA に存在するため top のみで十分。
 */

(() => {
  if (window.__ytShortsRemoverRunning) return;
  window.__ytShortsRemoverRunning = true;

  if (window !== window.top) return;

  /** @type {MutationObserver|null} */
  let observer = null;
  /** @type {number|null} */
  let urlPollTimerId = null;
  /** 最後に置き換えを発行した動画 ID と時刻。進行中の遷移を出し直しで取り消さないために持つ。 */
  let issuedRedirect = null;
  /** 置き換えを出し直すまでの間隔（actions.js の REDIRECT_RETRY_MS と同じ値）。 */
  const REDIRECT_RETRY_MS = 10000;

  let shelfActive = false;
  let chipActive = false;
  let sidebarActive = false;
  let urlRedirectActive = false;

  /**
   * master enabled と features から各機能の活性フラグを返す。
   * いずれの DOM 削除機能（shelf / chip / sidebar）も独立で on/off できる。URL リダイレクトも独立。
   */
  function computeFlags(masterEnabled, features) {
    if (masterEnabled !== true) {
      return { shelf: false, chip: false, sidebar: false, urlRedirect: false };
    }
    const merged = SearchFixer.mergeFeatures(features);
    return {
      shelf: merged.removeShortsShelf === true,
      chip: merged.removeShortsChip === true,
      sidebar: merged.removeShortsSidebar === true,
      urlRedirect: merged.redirectShortsUrl === true,
    };
  }

  let masterEnabled = false;
  let currentFeatures = SearchFixer.mergeFeatures();

  CleanerCore.subscribe({
    masterKey: StorageKeys.SEARCH_FIXER_ENABLED,
    featuresKey: StorageKeys.SEARCH_FIXER_FEATURES,
    applyAction: Actions.APPLY_SEARCH_FIXER_CS,
    mergeFeatures: (raw) => SearchFixer.mergeFeatures(raw),
    onUpdate(patch) {
      if ("active" in patch) masterEnabled = patch.active;
      if ("features" in patch) currentFeatures = patch.features;
      apply(computeFlags(masterEnabled, currentFeatures));
    },
  });

  /**
   * 各機能フラグを反映する。4 機能（shelf / chip / sidebar / urlRedirect）を独立に on/off できる。
   * shelf/chip/sidebar のいずれかが true なら observer を起動、すべて false なら停止する。
   */
  function apply(flags) {
    const newAnyDom = flags.shelf || flags.chip || flags.sidebar;
    const oldAnyDom = shelfActive || chipActive || sidebarActive;

    shelfActive = flags.shelf;
    chipActive = flags.chip;
    sidebarActive = flags.sidebar;

    const html = document.documentElement;
    html.classList.toggle("__cpa-yt-shorts-hide-shelf", flags.shelf);
    html.classList.toggle("__cpa-yt-shorts-hide-chip", flags.chip);
    html.classList.toggle("__cpa-yt-shorts-hide-sidebar", flags.sidebar);

    if (newAnyDom !== oldAnyDom) {
      if (newAnyDom) {
        startObserver();
        purgeShortsDom();
      } else {
        stopObserver();
      }
    } else if (newAnyDom) {
      purgeShortsDom();
    }

    html.classList.toggle("__cpa-yt-shorts-redirect-active", flags.urlRedirect);

    if (flags.urlRedirect !== urlRedirectActive) {
      urlRedirectActive = flags.urlRedirect;
      if (flags.urlRedirect) {
        startUrlRedirectPoll();
        maybeRedirectShortsUrl();
      } else {
        stopUrlRedirectPoll();
      }
    }
  }

  function startObserver() {
    if (observer) return;
    observer = new MutationObserver(() => {
      scheduleScan(false);
    });
    const root = document.body || document.documentElement;
    if (!root) return;
    observer.observe(root, { childList: true, subtree: true });
    document.addEventListener("yt-navigate-finish", onYtNavigateFinish);
  }

  function stopObserver() {
    if (!observer) return;
    observer.disconnect();
    observer = null;
    document.removeEventListener("yt-navigate-finish", onYtNavigateFinish);
    if (scanTimerId) {
      clearTimeout(scanTimerId);
      scanTimerId = 0;
    }
    scanScheduled = false;
  }

  /** 拡張機能の更新・削除で失効したら、監視を止めて `<html>` のクラスも外す（manifest の CSS は残るため）。 */
  function stopForInvalidation() {
    masterEnabled = false;
    apply(computeFlags(false));
  }

  function onYtNavigateFinish() {
    scheduleScan(true);
  }

  let scanScheduled = false;
  let scanTimerId = 0;
  /**
   * Shorts 棚スキャンを予約する。
   * @param {boolean} immediate - true なら debounce を取り消して即時 scan する。
   *   SPA navigation 直後は immediate=true で hydrate と同フレームに走らせ、
   *   通常の mutation は immediate=false で 150ms debounce する。
   */
  function scheduleScan(immediate) {
    if (!chrome.runtime?.id) {
      stopForInvalidation();
      return;
    }
    if (immediate) {
      if (scanTimerId) {
        clearTimeout(scanTimerId);
        scanTimerId = 0;
      }
      scanScheduled = false;
      if (!shelfActive && !chipActive && !sidebarActive) return;
      purgeShortsDom();
      return;
    }
    if (scanScheduled) return;
    scanScheduled = true;
    scanTimerId = setTimeout(() => {
      scanScheduled = false;
      scanTimerId = 0;
      if (!shelfActive && !chipActive && !sidebarActive) return;
      purgeShortsDom();
    }, 150);
  }

  /**
   * 活性化されたフラグに応じて Shorts 棚 / チップ / サイドバーメニューの DOM を物理削除する。
   * フラグごとに対応するセレクタを集約 → `:is(...)` で 1 回の querySelectorAll に統合する。
   */
  function purgeShortsDom() {
    const sels = [];
    if (shelfActive) sels.push(...YouTubeShorts.SELECTORS_SHELF);
    if (chipActive) sels.push(...YouTubeShorts.SELECTORS_CHIP);
    if (sidebarActive) sels.push(...YouTubeShorts.SELECTORS_SIDEBAR);
    if (sels.length === 0) return;

    for (const node of document.querySelectorAll(":is(" + sels.join(",") + ")")) {
      if (node.matches("yt-chip-cloud-chip-renderer")) {
        const text = node.querySelector("#text")?.textContent?.trim();
        if (!YouTubeShorts.CHIP_LABELS.includes(text)) continue;
      }
      node.remove();
    }
  }

  function startUrlRedirectPoll() {
    if (urlPollTimerId !== null) return;
    urlPollTimerId = setInterval(maybeRedirectShortsUrl, YouTubeShorts.URL_POLL_MS);
  }

  function stopUrlRedirectPoll() {
    issuedRedirect = null;
    if (urlPollTimerId === null) return;
    clearInterval(urlPollTimerId);
    urlPollTimerId = null;
  }

  function maybeRedirectShortsUrl() {
    if (!chrome.runtime?.id) {
      stopForInvalidation();
      return;
    }
    try {
      const match = location.pathname.match(YouTubeShorts.SHORTS_PATH_RE);
      const videoId = match?.[1];
      if (!videoId) {
        issuedRedirect = null;
        return;
      }
      if (issuedRedirect?.videoId === videoId && Date.now() - issuedRedirect.at < REDIRECT_RETRY_MS) return;
      const newUrl = `${location.origin}/watch?v=${encodeURIComponent(videoId)}`;
      location.replace(newUrl);
      issuedRedirect = { videoId, at: Date.now() };
    } catch {
    }
  }
})();
