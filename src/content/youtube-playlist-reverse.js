(() => {
  if (window.__cpaPlaylistReverseRunning) return;
  window.__cpaPlaylistReverseRunning = true;
  if (window !== window.top) return;
  if (!chrome?.runtime?.id) return;

  const CHANNEL = "__cpa_youtube_playlist_reverse_v1";
  const SESSION_KEY = "__cpa_yt_playlist_reverse";
  const MAX_LISTS = 50;
  const LIST_RE = /^[\w-]{2,64}$/;
  const PANEL_CLASS = "__cpa-ypr-reversed";
  const TOGGLE_CLASS = "__cpa-ypr-toggle";
  const PLAY_WRAP_CLASS = "__cpa-ypr-play-wrap";
  const PLAY_CLASS = "__cpa-ypr-play";
  const HEARTBEAT_MS = 2000;
  const SVG_NS = "http://www.w3.org/2000/svg";
  const ICON_PATH = "M7 3 3 7h3v10h2V7h3L7 3Zm10 18 4-4h-3V7h-2v10h-3l4 4Z";

  const SCROLL_WINDOW_MS = 2500;

  const session = crypto.randomUUID();
  let active = false;
  /** @type {{ key: string, until: number } | null} 再生中の動画を見える位置へ寄せる予定 */
  let pendingScroll = null;
  let scrolledKey = null;
  let observer = null;
  let renderScheduled = false;
  let heartbeat = null;
  let lastPosted = undefined;
  /** @type {string | null} 最後に /watch で見ていた再生リスト ID（ミニプレーヤー中の通知に使う） */
  let watchListId = null;
  /** @type {string[]} 逆順にした再生リスト ID（新しいものが末尾） */
  let reversedLists = loadLists();

  function i18n(key, fallback) {
    try {
      const message = chrome?.i18n?.getMessage?.(key);
      if (message) return message;
    } catch { }
    return fallback;
  }

  function loadLists() {
    try {
      const raw = JSON.parse(window.sessionStorage.getItem(SESSION_KEY) || "[]");
      return Array.isArray(raw) ? raw.filter((id) => typeof id === "string" && LIST_RE.test(id)).slice(-MAX_LISTS) : [];
    } catch {
      return [];
    }
  }

  function saveLists() {
    try { window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(reversedLists)); } catch { }
  }

  function isReversed(listId) {
    return !!listId && reversedLists.includes(listId);
  }

  function setReversed(listId, reversed) {
    reversedLists = reversedLists.filter((id) => id !== listId);
    if (reversed) reversedLists.push(listId);
    reversedLists = reversedLists.slice(-MAX_LISTS);
    saveLists();
  }

  /** URL の再生リスト ID。ミックス（RD〜）と不正な値は対象外。 */
  function currentListId() {
    const id = new URLSearchParams(location.search).get("list");
    return id && LIST_RE.test(id) && !id.startsWith("RD") ? id : null;
  }

  function post(message) {
    try { window.postMessage(JSON.stringify({ channel: CHANNEL, session, ...message }), location.origin); } catch { }
  }

  /**
   * 逆順にしている再生リスト ID を MAIN 側へ通知する（heartbeat を兼ねる）。
   * ミニプレーヤーは URL が /watch でなくなっても再生が続くため、直前に /watch で見ていた ID を使う
   * （その再生リストを再生中でなければ、MAIN 側は何もしない）。
   */
  function postState(force = false) {
    if (location.pathname === "/watch") watchListId = currentListId();
    const listId = isReversed(watchListId) ? watchListId : null;
    if (!force && listId === lastPosted) return;
    lastPosted = listId;
    post({ type: "state", listId });
  }

  function createIcon() {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", ICON_PATH);
    svg.append(path);
    return svg;
  }

  function stopEvent(event) {
    event.preventDefault();
    event.stopPropagation();
  }

  function createToggle() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = TOGGLE_CLASS;
    const label = document.createElement("span");
    label.className = "__cpa-ypr-state";
    button.append(createIcon(), label);
    button.addEventListener("click", (event) => {
      stopEvent(event);
      const listId = currentListId();
      if (!listId) return;
      setReversed(listId, !isReversed(listId));
      scrolledKey = null;
      pendingScroll = null;
      render();
    });
    return button;
  }

  function updateToggle(button, reversed) {
    const pressed = String(reversed);
    if (button.getAttribute("aria-pressed") !== pressed) button.setAttribute("aria-pressed", pressed);
    const title = reversed
      ? i18n("ytPlaylistReverseOnTitle", "Playing in reverse order (click to restore the original order)")
      : i18n("ytPlaylistReverseOffTitle", "Play this playlist in reverse order");
    if (button.title !== title) button.title = title;
    const text = reversed
      ? i18n("ytPlaylistReverseStateOn", "Reverse: ON")
      : i18n("ytPlaylistReverseStateOff", "Reverse: OFF");
    const label = button.querySelector(".__cpa-ypr-state");
    if (label && label.textContent !== text) label.textContent = text;
  }

  /** 動画ページの再生リスト欄（ループ・シャッフルの並び）に切り替えボタンを置く。 */
  function renderPanels(listId) {
    const reversed = isReversed(listId);
    for (const panel of document.querySelectorAll("ytd-playlist-panel-renderer")) {
      const container = panel.querySelector("#playlist-action-menu #top-level-buttons-computed")
        || panel.querySelector("#playlist-action-menu");
      let button = panel.querySelector(`.${TOGGLE_CLASS}`);
      if (!listId || !container) {
        button?.remove();
        panel.classList.remove(PANEL_CLASS);
        continue;
      }
      if (button && button.parentElement !== container) {
        button.remove();
        button = null;
      }
      if (!button) {
        button = createToggle();
        container.append(button);
      }
      updateToggle(button, reversed);
      panel.classList.toggle(PANEL_CLASS, reversed);
      if (reversed) revealSelected(panel, listId);
    }
  }

  /** 再生中の動画が一覧の表示範囲外なら、一覧の中だけをスクロールして中央へ寄せる（ページはスクロールしない）。 */
  function revealSelected(panel, listId) {
    const key = `${listId}:${new URLSearchParams(location.search).get("v") || ""}`;
    if (scrolledKey !== key && pendingScroll?.key !== key) pendingScroll = { key, until: Date.now() + SCROLL_WINDOW_MS };
    if (pendingScroll?.key !== key) return;
    if (Date.now() > pendingScroll.until) {
      pendingScroll = null;
      scrolledKey = key;
      return;
    }
    const selected = panel.querySelector("ytd-playlist-panel-video-renderer[selected]");
    const items = panel.querySelector("#items");
    let scroller = items?.parentElement;
    while (scroller && scroller !== panel && scroller.scrollHeight <= scroller.clientHeight) scroller = scroller.parentElement;
    if (!selected || !scroller || scroller === panel) return;
    const view = scroller.getBoundingClientRect();
    const box = selected.getBoundingClientRect();
    if (box.height === 0 || view.height === 0) return;
    if (box.top < view.top || box.bottom > view.bottom) {
      scroller.scrollTop += box.top - view.top - (view.height - box.height) / 2;
    }
  }

  /** 再生リストページで、読み込み済みの最後の動画を探す（index 引数が最大のリンク）。 */
  function lastItemLink(root, listId) {
    let best = null;
    for (const anchor of root.querySelectorAll('a[href*="/watch"]')) {
      let url;
      try { url = new URL(anchor.href, location.origin); } catch { continue; }
      if (url.origin !== location.origin || url.searchParams.get("list") !== listId) continue;
      const index = Number(url.searchParams.get("index"));
      if (Number.isInteger(index) && index > 0 && (!best || index > best.index)) best = { anchor, index };
    }
    return best?.anchor ?? null;
  }

  function createPlayButton(root) {
    const wrap = document.createElement("div");
    wrap.className = PLAY_WRAP_CLASS;
    const button = document.createElement("button");
    button.type = "button";
    button.className = PLAY_CLASS;
    const label = document.createElement("span");
    label.textContent = i18n("ytPlaylistReversePlay", "Play in reverse");
    button.title = i18n("ytPlaylistReversePlayTitle", "Start from the last video and play toward the first");
    button.append(createIcon(), label);
    button.addEventListener("click", (event) => {
      stopEvent(event);
      const listId = currentListId();
      if (!listId) return;
      const anchor = lastItemLink(root, listId);
      if (!anchor) return;
      setReversed(listId, true);
      anchor.click();
    });
    wrap.append(button);
    return wrap;
  }

  /** 再生リストページの「すべて再生」の隣に「逆順で再生」を置く。 */
  function renderPlaylistPage(listId) {
    const browse = document.querySelector('ytd-browse[page-subtype="playlist"]:not([hidden])');
    const placed = new Set();
    if (listId && browse) {
      for (const actions of browse.querySelectorAll("yt-flexible-actions-view-model")) {
        const playAll = [...actions.querySelectorAll('a[href*="/watch"]')].find((anchor) => {
          try { return new URL(anchor.href, location.origin).searchParams.get("list") === listId; } catch { return false; }
        });
        if (!playAll) continue;
        const action = playAll.closest(".ytFlexibleActionsViewModelAction") || playAll.parentElement;
        let wrap = actions.querySelector(`.${PLAY_WRAP_CLASS}`);
        if (!wrap) {
          wrap = createPlayButton(browse);
          action.after(wrap);
        }
        placed.add(wrap);
      }
    }
    for (const wrap of document.querySelectorAll(`.${PLAY_WRAP_CLASS}`)) {
      if (!placed.has(wrap)) wrap.remove();
    }
  }

  function removeUI() {
    for (const el of document.querySelectorAll(`.${TOGGLE_CLASS}, .${PLAY_WRAP_CLASS}`)) el.remove();
    for (const el of document.querySelectorAll(`.${PANEL_CLASS}`)) el.classList.remove(PANEL_CLASS);
  }

  function render() {
    if (!active) return;
    if (!chrome?.runtime?.id) {
      deactivate();
      return;
    }
    const listId = currentListId();
    renderPanels(location.pathname === "/watch" ? listId : null);
    renderPlaylistPage(location.pathname === "/playlist" ? listId : null);
    postState();
  }

  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      render();
    });
  }

  function onMessage(event) {
    if (event.source !== window || event.origin !== location.origin || typeof event.data !== "string" || event.data.length > 256) return;
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data?.channel === CHANNEL && data.type === "available" && active) postState(true);
  }

  function activate() {
    if (active) return;
    active = true;
    reversedLists = loadLists();
    lastPosted = undefined;
    observer = new MutationObserver(scheduleRender);
    try { observer.observe(document.documentElement, { childList: true, subtree: true }); } catch { }
    document.addEventListener("yt-navigate-finish", scheduleRender, true);
    window.addEventListener("message", onMessage);
    heartbeat = setInterval(() => {
      if (!chrome?.runtime?.id) {
        deactivate();
        return;
      }
      postState(true);
    }, HEARTBEAT_MS);
    render();
  }

  function deactivate() {
    if (!active) {
      removeUI();
      return;
    }
    active = false;
    observer?.disconnect();
    observer = null;
    clearInterval(heartbeat);
    heartbeat = null;
    document.removeEventListener("yt-navigate-finish", scheduleRender, true);
    window.removeEventListener("message", onMessage);
    removeUI();
    lastPosted = undefined;
    watchListId = null;
    post({ type: "stop" });
  }

  removeUI();

  CleanerCore.subscribeStored({
    keys: [StorageKeys.SEARCH_FIXER_ENABLED, StorageKeys.SEARCH_FIXER_FEATURES],
    applyAction: Actions.APPLY_SEARCH_FIXER_CS,
    onStored(stored) {
      const on = stored[StorageKeys.SEARCH_FIXER_ENABLED] === true
        && SearchFixer.mergeFeatures(stored[StorageKeys.SEARCH_FIXER_FEATURES]).playlistReverse === true;
      if (on) activate();
      else deactivate();
    },
  });

  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) deactivate();
  });
})();
