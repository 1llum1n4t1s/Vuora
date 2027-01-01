(() => {
  if (window.__cpaBroadcastClockRunning) return;
  window.__cpaBroadcastClockRunning = true;

  if (window !== window.top) return;

  if (!chrome?.runtime?.id) return;

  const TIME_CLASS = "__cpa-bc-time";

  /** @type {HTMLElement | null} オーバーレイ root */
  let overlayEl = null;
  /** @type {HTMLElement | null} 時刻表示部 */
  let overlayTimeEl = null;

  /** @type {HTMLVideoElement | null} 現在追従中の video */
  let trackedVideo = null;
  /** @type {string | null} 現在の videoId */
  let currentVideoId = null;
  /** @type {{ startMs:number, endMs:(number|null), isLiveNow:boolean } | null} 現在動画の配信情報（アーカイブ確定時のみ非 null） */
  let broadcastInfo = null;
  /** 現在動画が配信由来でない通常動画と確定したか（メモリ上の負例）。sessionStorage の負例 cache は
   *  読み出し・JSON.parse・Promise 連鎖のコストがあり、書き込みに失敗（容量超過・サイトデータ遮断）すると
   *  rescan のたびに /watch を再取得してしまうため、動画が変わるまでメモリで再判定を止める。 */
  let broadcastNone = false;
  /** @type {string | null} fetch 進行中の videoId（重複 fetch 防止） */
  let fetchInFlightVideoId = null;
  let fetchAbort = null;
  /** same-origin fetch 失敗時の exponential backoff（search-fixer.js の確立パターンと同型:
   *  2s スタート → 倍々 → 60s 上限、成功で 0 リセット）。失敗は cache しない設計のため、
   *  高頻度 MutationObserver 経由の rescan が失敗 fetch を無制限に連打するのを構造的に防ぐ。
   *  配信中ライブ・公開待ち（アーカイブ化待ちで cache しない）への再 fetch もこの backoff で抑制される。 */
  let fetchBackoffMs = 0;
  let fetchLastFailedAt = 0;
  const FETCH_BACKOFF_INITIAL_MS = 2000;
  const FETCH_BACKOFF_MAX_MS = 60000;

  /** @type {MutationObserver | null} DOM 監視（video 出現 / SPA 遷移検知） */
  let mutationObserver = null;
  /** @type {boolean} 機能 ON / activate 中フラグ */
  let active = false;
  /** MutationObserver callback の rescan を rAF coalesce するフラグ */
  let rescanScheduled = false;

  /** @type {number} 最終 render 時刻（throttle 判定） */
  let lastRenderAt = 0;
  /** @type {ReturnType<typeof setTimeout> | null} 間引き明けの追従描画（撤去時に取り消す） */
  let trailingRenderTimer = null;

  /** chrome.i18n.getMessage の薄いラッパ（chrome 未注入時も throw しない） */
  function i18n(key, fallback) {
    try {
      if (chrome?.i18n?.getMessage) {
        const msg = chrome.i18n.getMessage(key);
        if (msg) return msg;
      }
    } catch {}
    return fallback ?? "";
  }

  /** sessionStorage 読み込み（解析失敗・利用不可は null） */
  function readSession(key) {
    try {
      const raw = window.sessionStorage.getItem(key);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  /** sessionStorage 書き込み（失敗は無視。QuotaExceeded も握りつぶす） */
  function writeSession(key, value) {
    try {
      window.sessionStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }

  /** watch ページ（/watch または /live/<id>）かどうか */
  function isWatchPage() {
    const p = location.pathname;
    return p === "/watch" || p.startsWith("/live/");
  }

  /** 現在の videoId を URL から取得（/watch?v= 優先、/live/ フォールバック） */
  function resolveVideoId() {
    return (
      BroadcastClock.extractVideoId(location.search) ||
      BroadcastClock.extractVideoId(location.pathname)
    );
  }

  /** 視聴ページのメイン `<video>` を返す。なければ null。SPA 遷移で残った別ページの動画（チャンネルの紹介動画など）は使わない。 */
  function findPlayerVideo() {
    const v = document.querySelector("#movie_player video") ??
      Array.from(document.querySelectorAll("ytd-player video, video")).find((el) => !SearchFixer.isInHiddenPage(el));
    return v instanceof HTMLVideoElement ? v : null;
  }

  /** 公開待ち。終了予定時刻が付くものや、予定を過ぎても始まらないものもあるため、開始か終了が未来なら公開待ちとみなす。 */
  function isUpcoming(info) {
    return info.startMs > Date.now() || info.endMs > Date.now();
  }

  /**
   * videoId の配信情報を解決する。sessionStorage cache を優先し、無ければ same-origin fetch。
   * @returns {Promise<{ startMs:number, endMs:(number|null), isLiveNow:boolean } | { none:true } | null>}
   *   - アーカイブ: { startMs, endMs, isLiveNow:false }
   *   - 通常動画（配信由来でない）: { none:true }（負例 cache）
   *   - 配信中ライブ / 公開待ち / 一時失敗: null（cache せず、次回再試行）
   */
  async function resolveBroadcastInfo(videoId, signal) {
    const cacheKey = BroadcastClock.CACHE_PREFIX + videoId;
    const cached = readSession(cacheKey);
    if (cached && (cached.none === true || (Number.isFinite(cached.endMs) && !isUpcoming(cached)))) return cached;

    let html = null;
    try {
      const res = await fetch(`/watch?v=${encodeURIComponent(videoId)}`, {
        credentials: "same-origin",
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(BroadcastClock.FETCH_TIMEOUT_MS)]),
      });
      if (!res.ok) return null;
      html = await res.text();
    } catch {
      return null;
    }
    if (!chrome?.runtime?.id) return null;

    if (/"isUpcoming"\s*:\s*true/.test(html)) return null;

    const info = BroadcastClock.parseLiveBroadcastDetails(html);
    if (!info) {
      const none = { none: true };
      writeSession(cacheKey, none);
      return none;
    }
    if (info.isLiveNow || info.endMs === null || isUpcoming(info)) {
      return null;
    }
    writeSession(cacheKey, info);
    return info;
  }

  function buildOverlay() {
    if (overlayEl) return overlayEl;
    overlayEl = document.createElement("div");
    overlayEl.className = "__cpa-ypc-group __cpa-bc-section";
    overlayEl.setAttribute("role", "status");
    overlayEl.setAttribute("aria-live", "off");
    const heading = document.createElement("div");
    heading.className = "__cpa-ypc-heading";
    const label = document.createElement("span");
    label.className = "__cpa-ypc-label";
    label.textContent = i18n("bcOverlayLabel", "Broadcast");
    heading.appendChild(label);
    overlayEl.appendChild(heading);
    overlayTimeEl = document.createElement("div");
    overlayTimeEl.className = TIME_CLASS;
    overlayTimeEl.textContent = "—";
    overlayEl.appendChild(overlayTimeEl);
    return overlayEl;
  }

  function attachOverlay() {
    if (!overlayEl) return;
    const overlay = window.__cpaYouTubeOverlay;
    if (!overlay.has("broadcast")) overlay.mount("broadcast", overlayEl);
  }

  function removeOverlay() {
    cancelTrailingRender();
    window.__cpaYouTubeOverlay.remove("broadcast");
    overlayEl = null;
    overlayTimeEl = null;
  }

  function scheduleRender() {
    const now = performance.now();
    const wait = BroadcastClock.RENDER_THROTTLE_MS - (now - lastRenderAt);
    if (wait > 0) {
      if (trailingRenderTimer === null) {
        trailingRenderTimer = setTimeout(() => {
          trailingRenderTimer = null;
          scheduleRender();
        }, wait);
      }
      return;
    }
    lastRenderAt = now;
    requestAnimationFrame(render);
  }

  function cancelTrailingRender() {
    if (trailingRenderTimer === null) return;
    clearTimeout(trailingRenderTimer);
    trailingRenderTimer = null;
  }

  function render() {
    if (!overlayEl || !overlayTimeEl || !trackedVideo || !broadcastInfo) return;
    const player = trackedVideo.closest?.(".html5-video-player");
    if (player && (player.classList.contains("ad-showing") || player.classList.contains("ad-interrupting"))) {
      if (overlayTimeEl.textContent !== "—") overlayTimeEl.textContent = "—";
      return;
    }
    const epoch = BroadcastClock.computeBroadcastEpochMs(broadcastInfo.startMs, trackedVideo.currentTime);
    const text = BroadcastClock.formatTimestamp(epoch);
    const display = text.replace(/　/g, "  ");
    if (display && overlayTimeEl.textContent !== display) {
      overlayTimeEl.textContent = display;
    }
  }

  function onTimeUpdate() {
    scheduleRender();
  }
  function onSeeked() {
    lastRenderAt = 0;
    scheduleRender();
  }
  function onLoadedMetadata() {
    rescan();
  }

  function attachVideoListeners(video) {
    if (!video) return;
    video.addEventListener("timeupdate", onTimeUpdate, true);
    video.addEventListener("seeked", onSeeked, true);
    video.addEventListener("loadedmetadata", onLoadedMetadata, true);
  }

  function detachVideoListeners(video) {
    if (!video) return;
    try {
      video.removeEventListener("timeupdate", onTimeUpdate, true);
      video.removeEventListener("seeked", onSeeked, true);
      video.removeEventListener("loadedmetadata", onLoadedMetadata, true);
    } catch {}
  }

  function showClock() {
    if (!chrome?.runtime?.id) return;
    buildOverlay();
    attachOverlay();
    lastRenderAt = 0;
    render();
  }

  function hideClock() {
    removeOverlay();
  }

  async function rescan() {
    if (!active || !chrome?.runtime?.id) return;

    if (!isWatchPage()) {
      resetVideoTracking();
      hideClock();
      return;
    }

    const videoId = resolveVideoId();
    if (!videoId) {
      resetVideoTracking();
      hideClock();
      return;
    }

    const video = findPlayerVideo();
    if (!video) {
      hideClock();
      return;
    }

    if (videoId !== currentVideoId) {
      try { fetchAbort?.abort(); } catch {}
      fetchAbort = null;
      currentVideoId = videoId;
      broadcastInfo = null;
      broadcastNone = false;
      fetchBackoffMs = 0;
      fetchLastFailedAt = 0;
      hideClock();
    }

    if (trackedVideo !== video) {
      detachVideoListeners(trackedVideo);
      trackedVideo = video;
      attachVideoListeners(video);
    }

    if (broadcastInfo) {
      showClock();
      return;
    }

    if (broadcastNone) return;

    if (fetchInFlightVideoId === videoId) return;
    if (fetchBackoffMs > 0 && Date.now() - fetchLastFailedAt < fetchBackoffMs) return;
    fetchInFlightVideoId = videoId;
    const controller = new AbortController();
    fetchAbort = controller;
    let info = null;
    try {
      info = await resolveBroadcastInfo(videoId, controller.signal);
    } finally {
      if (fetchInFlightVideoId === videoId) fetchInFlightVideoId = null;
      if (fetchAbort === controller) fetchAbort = null;
    }
    if (currentVideoId !== videoId) return;
    if (info) {
      fetchBackoffMs = 0;
    } else {
      fetchLastFailedAt = Date.now();
      fetchBackoffMs = fetchBackoffMs > 0
        ? Math.min(fetchBackoffMs * 2, FETCH_BACKOFF_MAX_MS)
        : FETCH_BACKOFF_INITIAL_MS;
    }

    if (!chrome?.runtime?.id || !active) return;
    if (currentVideoId !== videoId) return;

    if (info && !info.none && !info.isLiveNow) {
      broadcastInfo = info;
      showClock();
    } else {
      if (info?.none === true) broadcastNone = true;
      hideClock();
    }
  }

  function resetVideoTracking() {
    if (trackedVideo) {
      detachVideoListeners(trackedVideo);
      trackedVideo = null;
    }
    currentVideoId = null;
    broadcastInfo = null;
    broadcastNone = false;
  }

  function activate() {
    if (active) return;
    if (!chrome?.runtime?.id) return;
    active = true;

    rescan();

    mutationObserver = new MutationObserver(() => {
      if (!chrome?.runtime?.id) {
        deactivate();
        return;
      }
      if (rescanScheduled) return;
      rescanScheduled = true;
      requestAnimationFrame(() => {
        rescanScheduled = false;
        rescan();
      });
    });
    try {
      mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
    } catch {}

    document.addEventListener("yt-navigate-finish", onYtNavigateFinish, true);
  }

  function onYtNavigateFinish() {
    if (!active) return;
    requestAnimationFrame(() => {
      if (active) rescan();
    });
  }

  function deactivate() {
    if (!active) {
      hideClock();
      return;
    }
    active = false;
    try { fetchAbort?.abort(); } catch {}
    fetchAbort = null;
    resetVideoTracking();
    fetchInFlightVideoId = null;
    if (mutationObserver) {
      try { mutationObserver.disconnect(); } catch {}
      mutationObserver = null;
    }
    try {
      document.removeEventListener("yt-navigate-finish", onYtNavigateFinish, true);
    } catch {}
    hideClock();
  }

  /** master(searchFixerEnabled) AND サブ機能(broadcastClock) で有効判定 */
  function computeActive(masterRaw, featuresRaw) {
    if (masterRaw !== true) return false;
    return SearchFixer.mergeFeatures(featuresRaw).broadcastClock === true;
  }

  CleanerCore.subscribeStored({
    keys: [
      StorageKeys.SEARCH_FIXER_ENABLED,
      StorageKeys.SEARCH_FIXER_FEATURES,
    ],
    applyAction: Actions.APPLY_SEARCH_FIXER_CS,
    onStored(stored) {
      if (computeActive(stored[StorageKeys.SEARCH_FIXER_ENABLED], stored[StorageKeys.SEARCH_FIXER_FEATURES])) {
        activate();
      } else {
        deactivate();
      }
    },
  });

  window.addEventListener(
    "pagehide",
    (ev) => {
      if (ev.persisted) return;
      deactivate();
    },
    { once: false }
  );
})();
