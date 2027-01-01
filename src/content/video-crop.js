"use strict";

/**
 * YouTube 以外の動画のゲーム画面拡大（isolated world）。
 *
 * 動画の外側に枠・コメント欄・立ち絵を置き、ゲーム映像を一部にクロップしている配信で、利用者が
 * 指定した範囲だけをその動画の枠いっぱいへ拡大する。YouTube（youtube-game-crop.js）と同じ機能で、
 * 範囲の計算と範囲エディタ（確定前にハンドルで調整できる）は crop-core.js を共有する。
 *
 * 操作: 動画の上にポインターを置くと、動画の右上に「ゲーム画面」チップが出る（しばらく動かさないと消える）。
 *   - 「範囲を指定」「範囲を変更」: 動画全体を見せて範囲を囲み、ハンドルで調整して「確定」する
 *   - 「拡大: ON/OFF」: 指定した範囲を使うかどうかの切り替え（範囲は消さない）
 *   - 「削除」: 指定した範囲を消す
 *
 * 保存: しない。範囲は動画要素ごとにメモリに持ち、ページを読み込み直すまで保持する（同じ要素で別の動画へ
 *   切り替わっても残る。任意のサイトへ保存先を作らないため。YouTube はチャンネルごとに保存する）。
 *
 * 表示: 範囲を video-place.js へ渡し、回転・サイトの配置と合わせて当てる。拡大中は黒帯除去を、指定中は
 *   回転と黒帯除去を一時的に外す（同じ動画で重ねると囲んだ範囲とずれるため）。
 *
 * チップと範囲エディタはシャドウ DOM の中に置く（サイトの CSS・スクリプトの影響を受けず、こちらもサイトへ
 * 影響しない）。全画面表示中は全画面の要素の中へ移して、全画面でも使えるようにする。
 *
 * 有効化: 独立したマスタートグル `videoCropEnabled`（既定 OFF）。YouTube 機能拡張の設定
 *   （`searchFixerFeatures.gameCrop`）とは別で、YouTube 本体のページは youtube-game-crop.js が担当し、
 *   ここでは扱わない（チップが二重に出ないようにする。YouTube の埋め込みプレーヤー（iframe）は対象）。
 *
 * 二重実行防止: `window.__cpaVideoCropRunning` フラグで同一フレーム内の重複起動を弾く。
 */

(() => {
  if (window.__cpaVideoCropRunning === true) return;
  window.__cpaVideoCropRunning = true;
  const Core = globalThis.__cpaCrop;
  const Chip = globalThis.__cpaOverlayChip;
  const Place = globalThis.__cpaVideoPlace;
  if (!Core || !Place || !chrome?.runtime?.id) return;
  if (window === window.top && /(^|\.)youtube\.com$/.test(location.hostname)) return;

  const STORAGE_KEY = StorageKeys.VIDEO_CROP_ENABLED;

  let enabled = false;
  /** video → { x, y, w, h, on }（メモリだけ） */
  const regions = new WeakMap();
  /** 拡大を当てている video（無効化・撤去時に戻す）。detach したものは間引く。 */
  const cropped = new Set();
  /** 監視用の listener を取り付け済みの video */
  const watched = new WeakSet();
  let resizeObserver = null;
  let host = null;
  let shadow = null;
  let chip = null;
  let parts = null;
  let chipVideo = null;
  let hideTimer = 0;
  /** チップの上にポインターがある（この間は消さず、下の動画の判定もしない）。 */
  let hovering = false;
  let pruneTimer = 0;
  let pointer = null;
  let stopPointer = null;
  let checkScheduled = false;
  /** 範囲の指定中: { video, editor, frame, raf } */
  let editing = null;

  function i18n(key, fallback) {
    try {
      const message = chrome?.i18n?.getMessage?.(key);
      if (message) return message;
    } catch { }
    return fallback;
  }

  /** 要素内の映像部分（object-fit: contain 相当。fill は要素全体）。映像サイズが未確定なら要素全体。 */
  function contentRect(box, video) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!(vw > 0) || !(vh > 0) || getComputedStyle(video).objectFit === "fill") {
      return { left: box.left, top: box.top, width: box.width, height: box.height };
    }
    const fit = getComputedStyle(video).objectFit === "cover" ? Math.max : Math.min;
    const scale = fit(box.width / vw, box.height / vh);
    const width = vw * scale;
    const height = vh * scale;
    return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
  }

  /** 映像部分のうち要素の中に見えている矩形（cover では映像が要素からはみ出す）。 */
  function visibleRect(box, video) {
    const content = contentRect(box, video);
    const left = Math.max(content.left, box.left);
    const top = Math.max(content.top, box.top);
    return {
      left, top,
      width: Math.min(content.left + content.width, box.left + box.width) - left,
      height: Math.min(content.top + content.height, box.top + box.height) - top,
    };
  }

  function restoreVideo(video) {
    Place.set(video, "crop", null);
    Place.suspend(video, editing?.video === video);
    cropped.delete(video);
  }

  function regionView(video, region, { width, height, flipX, flipY }) {
    const box = { left: 0, top: 0, width, height };
    const content = contentRect(box, video);
    const local = { ...region, x: flipX ? 1 - region.x - region.w : region.x, y: flipY ? 1 - region.y - region.h : region.y };
    const view = Core.computeView(local, content, { width, height }, box);
    return view && {
      scale: view.scale, clip: view.clip,
      width: local.w * content.width, height: local.h * content.height,
      focusX: content.left + (local.x + local.w / 2) * content.width - width / 2,
      focusY: content.top + (local.y + local.h / 2) * content.height - height / 2,
    };
  }

  /** 動画の枠いっぱいに範囲を拡大する。描画できない寸法なら元に戻す。 */
  function applyToVideo(video, region) {
    if (!(video.offsetWidth > 0) || !(video.offsetHeight > 0)) {
      restoreVideo(video);
      return;
    }
    cropped.add(video);
    watch(video);
    Place.suspend(video, false);
    Place.set(video, "crop", (box) => regionView(video, region, box));
  }

  /** 保存している範囲に合わせて、映像へ当てる／戻す。 */
  function refresh(video) {
    if (!video.isConnected) {
      restoreVideo(video);
      return;
    }
    if (editing?.video === video) return;
    const region = regions.get(video);
    if (enabled && region?.on) applyToVideo(video, region);
    else restoreVideo(video);
  }

  /** 枠の大きさ・映像の実寸が変わったら当て直す。 */
  function watch(video) {
    if (!watched.has(video)) {
      watched.add(video);
      const again = () => { if (enabled) refresh(video); };
      video.addEventListener("loadedmetadata", again);
      video.addEventListener("resize", again);
    }
    if (typeof ResizeObserver === "function") {
      resizeObserver ??= new ResizeObserver((entries) => { for (const entry of entries) if (enabled) refresh(entry.target); });
    }
    resizeObserver?.observe(video);
  }

  function pruneDetached() {
    for (const video of Array.from(cropped)) {
      if (!video.isConnected) restoreVideo(video);
    }
  }

  function stopEditing() {
    if (!editing) return;
    const current = editing;
    editing = null;
    cancelAnimationFrame(current.raf);
    current.editor.destroy();
    current.frame.remove();
  }

  /** 範囲の指定を終えた動画へ、結果を反映する。 */
  function finishEditing(video) {
    stopEditing();
    refresh(video);
  }

  function startEditing(video) {
    stopEditing();
    hideChip();
    mountHost();
    restoreVideo(video);
    Place.suspend(video, true);
    const frame = document.createElement("div");
    frame.style.setProperty("position", "fixed");
    frame.style.setProperty("pointer-events", "auto");
    shadow.append(frame);
    const placeFrame = () => {
      const rect = video.getBoundingClientRect();
      frame.style.setProperty("left", `${rect.left}px`);
      frame.style.setProperty("top", `${rect.top}px`);
      frame.style.setProperty("width", `${rect.width}px`);
      frame.style.setProperty("height", `${rect.height}px`);
    };
    placeFrame();
    const editor = Core.createEditor({
      container: frame,
      getContentBox: () => contentRect(video.getBoundingClientRect(), video),
      getVisibleBox: () => visibleRect(video.getBoundingClientRect(), video),
      initial: regions.get(video) ?? null,
      labels: {
        hint: i18n("gcHint", "Drag to select the game screen (Esc to cancel)"),
        hintAdjust: i18n("gcHintAdjust", "Drag the handles to adjust, then confirm (Esc to cancel)"),
        confirm: i18n("gcConfirm", "Confirm"),
        cancel: i18n("gcCancel", "Cancel"),
      },
      onConfirm(region) {
        regions.set(video, { ...region, on: true });
        finishEditing(video);
      },
      onCancel: () => finishEditing(video),
    });
    editing = { video, editor, frame, raf: 0 };
    let last = "";
    const follow = () => {
      if (!editing || editing.video !== video) return;
      if (!video.isConnected || !enabled) {
        finishEditing(video);
        return;
      }
      mountHost();
      const rect = video.getBoundingClientRect();
      const now = `${rect.left}|${rect.top}|${rect.width}|${rect.height}`;
      if (now !== last) {
        last = now;
        placeFrame();
        editor.refresh();
      }
      editing.raf = requestAnimationFrame(follow);
    };
    editing.raf = requestAnimationFrame(follow);
  }

  function ensureHost() {
    if (host) return;
    ({ host, shadow, chip } = Chip.createChip({ ...Chip.SURFACE, gap: "4px" }, {
      onEnter() {
        hovering = true;
        clearTimeout(hideTimer);
      },
      onLeave() {
        hovering = false;
        clearTimeout(hideTimer);
        hideTimer = setTimeout(hideChip, Chip.HIDE_DELAY_MS);
      },
    }));
    const label = Chip.createLabel(i18n("gcLabel", "Game screen"), { padding: "0 6px 0 8px", color: Chip.TEXT });
    const makeButton = (onClick) => Chip.createButton(onClick, { padding: "0 10px" });
    parts = {
      toggle: makeButton(() => {
        const region = chipVideo && regions.get(chipVideo);
        if (!region) return;
        regions.set(chipVideo, { ...region, on: !region.on });
        refresh(chipVideo);
        updateChip();
      }),
      select: makeButton(() => { if (chipVideo) startEditing(chipVideo); }),
      remove: makeButton(() => {
        if (!chipVideo) return;
        regions.delete(chipVideo);
        refresh(chipVideo);
        updateChip();
      }),
    };
    chip.append(label, parts.toggle, parts.select, parts.remove);
  }

  function mountHost() {
    ensureHost();
    Chip.mountHost(host);
  }

  function updateChip() {
    if (!parts || !chipVideo) return;
    const region = regions.get(chipVideo);
    const on = region?.on === true;
    const set = (el, text, title) => {
      if (el.textContent !== text) el.textContent = text;
      el.title = title;
      el.setAttribute("aria-label", title);
    };
    set(parts.toggle,
      on ? i18n("gcToggleOn", "Zoom: ON") : i18n("gcToggleOff", "Zoom: OFF"),
      on ? i18n("gcToggleOnTitle", "Zoomed to the game screen. Click to show the whole video") : i18n("gcToggleOffTitle", "Showing the whole video. Click to zoom to the saved game screen"));
    parts.toggle.setAttribute("aria-pressed", String(on));
    parts.toggle.style.setProperty("background", on ? "#ffffff" : "transparent");
    parts.toggle.style.setProperty("color", on ? "#0f0f0f" : Chip.TEXT);
    parts.toggle.style.setProperty("display", region ? "" : "none");
    set(parts.select, region ? i18n("gcReselect", "Change area") : i18n("gcSelect", "Select area"), i18n("gcSelectTitle", "Drag on the video to select the game screen"));
    set(parts.remove, i18n("gcRemove", "Delete"), i18n("gcRemoveTitleVideo", "Delete the game screen area selected for this video"));
    parts.remove.style.setProperty("display", region ? "" : "none");
    parts.remove.style.setProperty("color", Chip.TEXT_MUTED);
  }

  function placeChip() {
    if (!chip || !chipVideo) return;
    const rect = Chip.placementBox(chipVideo, Core.videoBox);
    const right = Math.min(rect.left + rect.width, window.innerWidth);
    chip.style.setProperty("top", `${Math.max(8, Math.min(rect.top + 8, window.innerHeight - 44))}px`);
    chip.style.setProperty("right", `${Math.max(8, window.innerWidth - right + 8)}px`);
  }

  function showChip(video) {
    mountHost();
    chipVideo = video;
    updateChip();
    placeChip();
    chip.style.setProperty("display", "flex");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideChip, Chip.HIDE_DELAY_MS);
  }

  function hideChip() {
    clearTimeout(hideTimer);
    hideTimer = 0;
    hovering = false;
    chip?.style.setProperty("display", "none");
    chipVideo = null;
  }

  function check() {
    checkScheduled = false;
    if (!enabled || editing || hovering) return;
    const video = pointer && Chip.videoAt(pointer.x, pointer.y, Core.videoBox);
    if (video) showChip(video);
    else if (chipVideo) hideChip();
  }

  function onPointer(position) {
    if (!chrome?.runtime?.id) {
      disable();
      return;
    }
    pointer = position;
    if (checkScheduled || editing) return;
    checkScheduled = true;
    requestAnimationFrame(check);
  }

  function onFullscreenChange() {
    if (!host) return;
    const parent = host.parentNode;
    mountHost();
    placeChip();
    if (host.parentNode === parent || !chipVideo) return;
    hovering = false;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideChip, Chip.HIDE_DELAY_MS);
  }

  function enable() {
    if (enabled) return;
    enabled = true;
    stopPointer = Chip.watchPointer(onPointer);
    document.addEventListener("fullscreenchange", onFullscreenChange, true);
    window.addEventListener("scroll", hideChip, { capture: true, passive: true });
    pruneTimer = setInterval(pruneDetached, 30000);
    for (const video of document.getElementsByTagName("video")) {
      if (!regions.has(video)) continue;
      watch(video);
      refresh(video);
    }
  }

  function disable() {
    const wasEnabled = enabled;
    enabled = false;
    if (wasEnabled) {
      stopPointer();
      document.removeEventListener("fullscreenchange", onFullscreenChange, true);
      window.removeEventListener("scroll", hideChip, true);
    }
    clearInterval(pruneTimer);
    pruneTimer = 0;
    const video = editing?.video;
    stopEditing();
    if (video) restoreVideo(video);
    hideChip();
    for (const cropVideo of Array.from(cropped)) restoreVideo(cropVideo);
    resizeObserver?.disconnect();
    resizeObserver = null;
    host?.remove();
    host = null;
    shadow = null;
    chip = null;
    parts = null;
  }

  async function load() {
    if (!chrome.runtime?.id) {
      disable();
      return;
    }
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      if (stored[STORAGE_KEY] === true) enable();
      else disable();
    } catch { }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(STORAGE_KEY in changes)) return;
    void load();
  });
  chrome.runtime.onMessage.addListener((req, sender) => {
    if (!SenderCheck.isFromBackground(sender)) return;
    if (req?.action !== Actions.APPLY_VIDEO_CROP_CS || typeof req.data?.enabled !== "boolean") return;
    if (req.data.enabled) enable();
    else disable();
  });
  void load();

  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) disable();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) void load();
  });
})();
