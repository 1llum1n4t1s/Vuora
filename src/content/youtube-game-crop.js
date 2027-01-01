(() => {
  if (window.__cpaGameCropRunning) return;
  window.__cpaGameCropRunning = true;
  if (window !== window.top) return;
  if (!chrome?.runtime?.id) return;

  const Crop = SearchFixer.GAME_CROP;
  const Core = globalThis.__cpaCrop;
  if (!Core) return;
  const STORE_KEY = Crop.STORAGE_KEY;
  const SECTION_CLASS = "__cpa-gc-section";
  const PROPS = ["translate", "scale", "clip-path", "transform-origin"];
  const HOLD_ATTR = "data-cpa-game-crop";
  const HOLD_EVENT = "__cpa-game-crop-hold";

  let active = false;
  let observer = null;
  let resizeObserver = null;
  let videoObserver = null;
  let observedPlayer = null;
  let observedVideo = null;
  /** video に付けた listener の一括解除用 */
  let videoListeners = null;
  let renderScheduled = false;
  let section = null;
  let parts = null;
  /** 選択中のレイヤー情報（null = 選択していない） */
  let selecting = null;
  /** チャンネルを特定できない動画の範囲（動画 ID → 範囲）。保存しない。 */
  const temporary = new Map();
  /** 保存データ（チャンネルキー → 範囲）。localStorage の写し。 */
  let store = loadStore();
  /** 直近の保存が失敗し、store がページ内にしか無い状態 */
  let unsaved = false;
  /** video → 退避した元の inline 値と自分が当てた値（crop-core.js の record） */
  const originals = new WeakMap();
  let lastApplied = "";

  function i18n(key, fallback) {
    try {
      const message = chrome?.i18n?.getMessage?.(key);
      if (message) return message;
    } catch { }
    return fallback;
  }

  function loadStore() {
    try { return Core.normalizeStore(JSON.parse(window.localStorage.getItem(STORE_KEY) || "{}")); } catch { return {}; }
  }

  function saveStore() {
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify(Core.normalizeStore(store)));
      unsaved = false;
    } catch {
      unsaved = true;
    }
  }

  function onStorage(event) {
    if (event.key !== STORE_KEY && event.key !== null) return;
    store = loadStore();
    unsaved = false;
    scheduleRender();
  }

  function onPageShow(event) {
    if (!event.persisted || !active || unsaved) return;
    store = loadStore();
    scheduleRender();
  }

  function isWatchPage() {
    return location.pathname === "/watch" || location.pathname.startsWith("/live/");
  }

  function findPlayer() {
    return isWatchPage() ? (document.getElementById("movie_player") || document.querySelector(".html5-video-player")) : null;
  }

  function findVideo(player) {
    return player?.querySelector("video.html5-main-video") || player?.querySelector("video") || null;
  }

  function isAd(player) {
    return player.classList.contains("ad-showing") || player.classList.contains("ad-interrupting");
  }

  function videoId() {
    return new URLSearchParams(location.search).get("v") || location.pathname.split("/")[2] || "";
  }

  /** チャンネル欄がまだ前の動画のものか（SPA 遷移直後）。video-id が無ければ判定せず false。 */
  function isOwnerStale() {
    const shown = document.querySelector("ytd-watch-flexy")?.getAttribute("video-id");
    return !!shown && shown !== videoId();
  }

  /** 動画の投稿チャンネルの識別子。取得できないときは null。 */
  function currentChannelKey() {
    if (isOwnerStale()) return null;
    const links = document.querySelectorAll(
      "ytd-watch-metadata ytd-video-owner-renderer a[href], #owner a[href], ytd-watch-metadata #channel-name a[href]"
    );
    for (const link of links) {
      const key = Crop.channelKey(link.getAttribute("href"));
      if (key) return key;
    }
    return null;
  }

  /** 現在の動画の保存キーと、保存対象かどうか。 */
  function currentTarget() {
    const channel = currentChannelKey();
    return channel ? { key: channel, persistent: true } : { key: `v:${videoId()}`, persistent: false };
  }

  function getRegion(target) {
    return target.persistent ? store[target.key] ?? null : temporary.get(target.key) ?? null;
  }

  function setRegion(target, region) {
    if (target.persistent) {
      delete store[target.key];
      if (region) store[target.key] = region;
      store = Core.normalizeStore(store);
      saveStore();
    } else if (region) temporary.set(target.key, region);
    else temporary.delete(target.key);
  }

  /** video 要素のプレーヤー内の位置（offset の連鎖。transform の影響を受けない）。 */
  function layoutBox(video, player) {
    let left = 0;
    let top = 0;
    let el = video;
    while (el && el !== player) {
      left += el.offsetLeft;
      top += el.offsetTop;
      el = el.offsetParent;
    }
    if (el !== player) return null;
    return { left, top, width: video.offsetWidth, height: video.offsetHeight };
  }

  /** 要素内の映像部分（object-fit: contain 相当）。映像サイズが未確定なら要素全体。 */
  function contentRect(box, video) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!(vw > 0) || !(vh > 0)) return box;
    const scale = Math.min(box.width / vw, box.height / vh);
    const width = vw * scale;
    const height = vh * scale;
    return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
  }

  /** 黒帯除去を外す（on）／戻す。通知は同期で届くので、直後の寸法・inline 値は切り替え後のもの。 */
  function holdVideo(video, on) {
    if (video.hasAttribute(HOLD_ATTR) === on) return;
    if (on) video.setAttribute(HOLD_ATTR, "");
    else video.removeAttribute(HOLD_ATTR);
    video.dispatchEvent(new Event(HOLD_EVENT));
  }

  function restoreVideo(video) {
    const record = originals.get(video);
    if (record) {
      for (const prop of PROPS) Core.revertInline(video, record, prop);
      Core.persistInline(video, "crop", record);
      originals.delete(video);
      lastApplied = "";
    }
    holdVideo(video, !!selecting);
  }

  function applyToVideo(video, player, region) {
    const box = layoutBox(video, player);
    const view = box && Core.computeView(region, contentRect(box, video), { width: player.clientWidth, height: player.clientHeight }, box);
    if (!view) {
      restoreVideo(video);
      return;
    }
    holdVideo(video, true);
    const signature = `${view.scale}|${view.translateX}|${view.translateY}|${view.clip}`;
    let record = originals.get(video);
    if (record && signature === lastApplied && PROPS.every((prop) => Core.isOwnInline(video, record, prop))) return;
    if (!record) originals.set(video, record = { saved: {}, applied: {} });
    lastApplied = signature;
    Core.writeInline(video, record, "transform-origin", "0 0");
    Core.writeInline(video, record, "scale", String(view.scale));
    Core.writeInline(video, record, "translate", `${view.translateX}px ${view.translateY}px`);
    Core.writeInline(video, record, "clip-path", view.clip);
    Core.persistInline(video, "crop", record);
  }

  function endSelecting() {
    if (!selecting) return;
    const current = selecting;
    selecting = null;
    current.editor.destroy();
  }

  /** 要素内の映像部分の画面上の矩形（範囲は映像部分に対する割合で持つ。適用側の contentRect と同じ基準）。 */
  function contentClientRect(video) {
    return contentRect(video.getBoundingClientRect(), video);
  }

  function startSelecting(player, video) {
    endSelecting();
    restoreVideo(video);
    holdVideo(video, true);
    const startedVideo = videoId();
    const saved = getRegion(currentTarget());
    const editor = Core.createEditor({
      container: player,
      getContentBox: () => contentClientRect(video),
      initial: saved,
      labels: {
        hint: i18n("gcHint", "Drag to select the game screen (Esc to cancel)"),
        hintAdjust: i18n("gcHintAdjust", "Drag the handles to adjust, then confirm (Esc to cancel)"),
        confirm: i18n("gcConfirm", "Confirm"),
        cancel: i18n("gcCancel", "Cancel"),
      },
      onConfirm(region) {
        endSelecting();
        if (videoId() === startedVideo) setRegion(currentTarget(), { ...region, on: true });
        scheduleRender();
      },
      onCancel() {
        endSelecting();
        scheduleRender();
      },
    });
    selecting = { layer: editor.layer, editor, videoId: startedVideo };
  }

  function makeButton(className, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `__cpa-gc-button ${className}`;
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  function buildSection() {
    section = document.createElement("div");
    section.className = `__cpa-ypc-group ${SECTION_CLASS}`;
    const label = document.createElement("span");
    label.className = "__cpa-ypc-label";
    label.textContent = i18n("gcLabel", "Game screen");
    parts = {
      label,
      toggle: makeButton("__cpa-gc-toggle", () => {
        const target = currentTarget();
        const region = getRegion(target);
        if (region) setRegion(target, { ...region, on: !region.on });
        scheduleRender();
      }),
      select: makeButton("__cpa-gc-select", () => {
        const player = findPlayer();
        const video = findVideo(player);
        if (player && video) startSelecting(player, video);
      }),
      remove: makeButton("__cpa-gc-remove", () => {
        setRegion(currentTarget(), null);
        scheduleRender();
      }),
    };
    section.append(label, parts.toggle, parts.select, parts.remove);
    for (const el of [section]) {
      for (const type of ["dblclick", "keydown", "keyup", "pointerdown"]) el.addEventListener(type, (event) => event.stopPropagation());
    }
  }

  function updateSection(region) {
    const hasRegion = !!region;
    const on = hasRegion && region.on;
    const set = (el, text, title) => {
      if (el.textContent !== text) el.textContent = text;
      if (el.title !== title) el.title = title;
      el.setAttribute("aria-label", title);
    };
    set(parts.toggle,
      on ? i18n("gcToggleOn", "Zoom: ON") : i18n("gcToggleOff", "Zoom: OFF"),
      on ? i18n("gcToggleOnTitle", "Zoomed to the game screen. Click to show the whole video") : i18n("gcToggleOffTitle", "Showing the whole video. Click to zoom to the saved game screen"));
    parts.toggle.setAttribute("aria-pressed", String(on));
    parts.toggle.hidden = !hasRegion;
    set(parts.select,
      hasRegion ? i18n("gcReselect", "Change area") : i18n("gcSelect", "Select area"),
      i18n("gcSelectTitle", "Drag on the video to select the game screen"));
    set(parts.remove, i18n("gcRemove", "Delete"), i18n("gcRemoveTitle", "Delete the saved game screen area for this channel"));
    parts.remove.hidden = !hasRegion;
  }

  function releaseVideo() {
    if (observedVideo) restoreVideo(observedVideo);
    videoObserver?.disconnect();
    videoObserver = null;
    videoListeners?.abort();
    videoListeners = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    observedVideo = null;
    observedPlayer = null;
  }

  function removeSection() {
    window.__cpaYouTubeOverlay?.remove("crop");
    section = null;
    parts = null;
  }

  function render() {
    if (!active) return;
    if (!chrome?.runtime?.id) {
      deactivate();
      return;
    }
    const temporaryKey = `v:${videoId()}`;
    for (const key of temporary.keys()) {
      if (key !== temporaryKey) temporary.delete(key);
    }
    const player = findPlayer();
    const video = findVideo(player);
    if (!player || !video) {
      endSelecting();
      releaseVideo();
      removeSection();
      return;
    }
    if (observedPlayer !== player || observedVideo !== video) {
      endSelecting();
      releaseVideo();
      observedPlayer = player;
      observedVideo = video;
      resizeObserver = new ResizeObserver(scheduleRender);
      resizeObserver.observe(player);
      resizeObserver.observe(video);
      videoObserver = new MutationObserver(scheduleRender);
      videoObserver.observe(video, { attributes: true, attributeFilter: ["style"] });
      videoListeners = new AbortController();
      video.addEventListener("loadedmetadata", scheduleRender, { signal: videoListeners.signal });
      video.addEventListener("resize", scheduleRender, { signal: videoListeners.signal });
    }
    if (selecting && selecting.videoId !== videoId()) endSelecting();
    selecting?.editor.refresh();
    if (section && isOwnerStale() && !isAd(player)) return;
    const target = currentTarget();
    const pending = temporary.get(temporaryKey);
    if (target.persistent && pending) {
      temporary.delete(temporaryKey);
      setRegion(target, pending);
    }
    const region = getRegion(target);
    if (!section) buildSection();
    updateSection(region);
    const overlay = window.__cpaYouTubeOverlay;
    if (overlay && !overlay.has("crop")) overlay.mount("crop", section);
    if (selecting || isAd(player) || !region?.on) restoreVideo(video);
    else applyToVideo(video, player, region);
  }

  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      render();
    });
  }

  function activate() {
    if (active) return;
    active = true;
    store = loadStore();
    observer = new MutationObserver((records) => {
      if (records.some((record) => !(section?.contains(record.target) || selecting?.layer.contains(record.target)))) scheduleRender();
    });
    try { observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "href", "video-id"] }); } catch { }
    document.addEventListener("yt-navigate-finish", scheduleRender, true);
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", onPageShow);
    render();
  }

  function deactivate() {
    const wasActive = active;
    active = false;
    observer?.disconnect();
    observer = null;
    document.removeEventListener("yt-navigate-finish", scheduleRender, true);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("pageshow", onPageShow);
    endSelecting();
    releaseVideo();
    if (wasActive || section) removeSection();
    for (const video of document.querySelectorAll("video")) restoreVideo(video);
  }

  CleanerCore.subscribeStored({
    keys: [StorageKeys.SEARCH_FIXER_ENABLED, StorageKeys.SEARCH_FIXER_FEATURES],
    applyAction: Actions.APPLY_SEARCH_FIXER_CS,
    onStored(stored) {
      const on = stored[StorageKeys.SEARCH_FIXER_ENABLED] === true
        && SearchFixer.mergeFeatures(stored[StorageKeys.SEARCH_FIXER_FEATURES]).gameCrop === true;
      if (on) activate();
      else deactivate();
    },
  });

  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) deactivate();
  });
})();
