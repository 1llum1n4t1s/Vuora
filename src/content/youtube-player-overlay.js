(() => {
  "use strict";
  if (window.__cpaYouTubeOverlay) return;
  for (const old of document.querySelectorAll(".__cpa-ypc-overlay")) old.remove();

  const order = ["player", "crop", "gamma", "rotate", "broadcast"];

  function has(name) {
    return sections.has(name);
  }
  const sections = new Map();
  let root = null;
  let observer = null;
  let resizeObserver = null;
  let observedPlayer = null;
  let observedArea = null;
  let frame = null;
  let heartbeat = null;
  let stopped = false;

  function releaseHost() {
    observer?.disconnect();
    observer = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    observedPlayer = null;
    observedArea = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    clearInterval(heartbeat);
    heartbeat = null;
    root?.remove();
    root = null;
  }

  function shutdown() {
    stopped = true;
    releaseHost();
    sections.clear();
  }

  function sync() {
    try {
      if (!chrome.runtime.id) return shutdown();
    } catch {
      return shutdown();
    }
    if (!root || !sections.size) return;
    const targetPage = location.pathname === "/watch" || /^\/(embed|live)\//.test(location.pathname);
    const player = targetPage && (document.getElementById("movie_player") || document.querySelector(".html5-video-player"));
    const area = player && (player.querySelector(".ytp-chrome-bottom") || player.querySelector("player-fullscreen-action-menu .quick-actions-wrapper") || player.querySelector(".ytp-left-controls") || player.querySelector(".ytwPlayerControlsLeftControls") ||
      (/^\/embed\//.test(location.pathname) && document.querySelector("#player-controls player-fullscreen-action-menu .quick-actions-wrapper")));
    if (!area) {
      root.remove();
      return;
    }
    if (root.parentElement !== area) area.append(root);
    const areaRect = area.getBoundingClientRect();
    const playerRect = player.getBoundingClientRect();
    const availableHeight = Math.max(0, areaRect.top - playerRect.top - 8);
    root.style.setProperty("--ypc-available-height", `${availableHeight}px`);
    const availableWidth = Math.max(0, playerRect.right - root.getBoundingClientRect().left - 12);
    root.style.setProperty("--ypc-available-width", `${availableWidth}px`);
    const popoverMax = Math.max(120, availableHeight - root.getBoundingClientRect().height - 8);
    root.style.setProperty("--ypc-popover-max-height", `${popoverMax}px`);
    if (observedPlayer !== player || observedArea !== area) {
      resizeObserver ??= new ResizeObserver(scheduleSync);
      resizeObserver.disconnect();
      resizeObserver.observe(player);
      resizeObserver.observe(area);
      resizeObserver.observe(root);
      observedPlayer = player;
      observedArea = area;
    }
  }

  function scheduleSync() {
    if (frame === null) frame = requestAnimationFrame(() => { frame = null; sync(); });
  }

  function mount(name, node) {
    if (stopped || !order.includes(name)) return;
    const previous = sections.get(name);
    if (previous && previous !== node) previous.remove();
    sections.set(name, node);
    node.classList.add("__cpa-ypc-section");
    if (!root) {
      root = document.createElement("div");
      root.className = "__cpa-ypc-overlay";
      observer = new MutationObserver((records) => {
        if (records.some((record) => !root?.contains(record.target))) scheduleSync();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      heartbeat = setInterval(sync, 2000);
    }
    let index = 0;
    for (const key of order) {
      const section = sections.get(key);
      if (!section) continue;
      if (root.children[index] !== section) root.insertBefore(section, root.children[index] || null);
      index++;
    }
    sync();
  }

  function remove(name) {
    sections.get(name)?.remove();
    sections.delete(name);
    if (!sections.size) releaseHost();
  }

  window.__cpaYouTubeOverlay = Object.freeze({ mount, remove, has });
  window.addEventListener("pagehide", (event) => { if (!event.persisted) shutdown(); });
  window.addEventListener("pageshow", () => { if (sections.size) sync(); });
})();
