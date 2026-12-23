"use strict";

/**
 * YouTube 以外の動画に出す「動画ガンマ補正」「動画の回転」の操作チップ（isolated world）。
 *
 * 動画の上にポインターを置くと、動画の左上にチップが出る（しばらく動かさないと消える）。
 *   - ガンマ値のスライダーと、現在値の表示（押すと 1.0 に戻す）。値は全タブ共通で保存する。
 *   - 左へ 90°・右へ 90°・元に戻す。ポインターを置いた動画だけを回し、保存しない。
 *
 * 再生速度・PiP（video-tools.js）とゲーム画面拡大（video-crop.js）のチップが出る設定のときは、その下の段に置く。
 * チップはシャドウ DOM（closed）の中に置く（サイトの CSS・スクリプトの影響を受けず、こちらもサイトへ影響しない）。
 * 全画面表示中は全画面の要素の中へ移して、全画面でも使えるようにする。
 *
 * 有効化: ポップアップの設定（videoGammaEnabled / videoRotateEnabled、どちらも既定 OFF）が ON の項目だけを出す。
 *   YouTube の動画ページは youtube-video-adjust.js が共通オーバーレイに出すため、ここでは扱わない
 *   （そのオーバーレイが出ないショート・ミニプレーヤー・チャンネルページなどと、埋め込みプレーヤー（iframe）は対象）。
 *
 * 二重実行防止: `window.__cpaVideoAdjustOverlayRunning` フラグで同一フレーム内の重複起動を弾く。
 */

(() => {
  if (window.__cpaVideoAdjustOverlayRunning === true) return;
  window.__cpaVideoAdjustOverlayRunning = true;
  if (!chrome?.runtime?.id) return;

  const Adjust = globalThis.__cpaVideoAdjust;
  const youtubeTop = window === window.top && /(^|\.)youtube\.com$/.test(location.hostname);
  const HOLD_ATTR = "data-cpa-game-crop";
  /** これより小さい動画（広告のサムネイル・アイコン等）にはチップを出さない。 */
  const MIN_WIDTH = 240;
  const MIN_HEIGHT = 135;
  /** これより狭い動画では、項目名を省く。再生速度のチップ（video-tools.js）が 1 段下がる幅でもある（PATTERN SYNC）。 */
  const NARROW_WIDTH = 420;
  /** 上端からの位置（1 段目・2 段目・3 段目）。 */
  const ROWS = [8, 48, 84];
  /** YouTube（ショート・ミニプレーヤーなど）は自身のボタンが上端にあるので、その下に置く。 */
  const YOUTUBE_TOP = 72;
  /** ポインターが動画の上で止まってから、チップを消すまでの時間（ミリ秒）。 */
  const HIDE_DELAY_MS = 2500;
  const FONT = "500 13px / 1 Roboto, system-ui, sans-serif";

  let state = null;
  let enabled = false;
  let host = null;
  let chip = null;
  let gamma = null;
  let groups = null;
  let labels = [];
  let chipVideo = null;
  let hovering = false;
  let hideTimer = 0;
  let pointer = null;
  let checkScheduled = false;

  // ---------- チップ ----------

  function setStyle(element, styles) {
    for (const [name, value] of Object.entries(styles)) element.style.setProperty(name, value);
    return element;
  }

  function styleButton(button) {
    setStyle(button, {
      flex: "none", height: "28px", padding: "0 8px", border: "0", "border-radius": "14px",
      background: "transparent", color: "#ffffff", font: FONT, "white-space": "nowrap", cursor: "pointer",
    });
    // クリックでフォーカスを奪わない（奪うとスペース・矢印などのサイトのキー操作がこのボタンへ向かう）。
    button.tabIndex = -1;
    button.addEventListener("mousedown", (event) => event.preventDefault());
    return button;
  }

  function makeGroup(text, controls) {
    const group = setStyle(document.createElement("div"), {
      display: "none", "align-items": "center", gap: "2px", padding: "4px", "border-radius": "18px", background: "rgba(18, 18, 18, 0.88)",
    });
    const label = setStyle(document.createElement("span"), { padding: "0 4px 0 8px", color: "rgba(255, 255, 255, 0.7)", font: FONT, "white-space": "nowrap" });
    label.textContent = text;
    labels.push(label);
    group.append(label, ...controls);
    return group;
  }

  function ensureHost() {
    if (host) return;
    host = setStyle(document.createElement("div"), {
      position: "fixed", left: "0", top: "0", width: "0", height: "0", "z-index": "2147483647", "pointer-events": "none",
    });
    const shadow = host.attachShadow({ mode: "closed" });
    chip = setStyle(document.createElement("div"), {
      position: "fixed", display: "none", "flex-wrap": "wrap", gap: "6px", width: "max-content", "pointer-events": "auto", "user-select": "none",
    });
    gamma = Adjust.createGammaControl();
    gamma.slider.tabIndex = -1;
    setStyle(gamma.slider, { flex: "none", width: "100px", margin: "0 4px", "accent-color": "#ffffff", cursor: "pointer" });
    setStyle(styleButton(gamma.reset), { "min-width": "46px", "font-variant-numeric": "tabular-nums" });
    groups = {
      gamma: makeGroup(Adjust.i18n("videoGammaSubLabel", "Gamma value"), [gamma.slider, gamma.reset]),
      rotate: makeGroup(Adjust.i18n("videoRotateName", "Rotate video"), Adjust.createRotateButtons(() => chipVideo).map(styleButton)),
    };
    chip.append(groups.gamma, groups.rotate);
    // チップ上の操作が、動画のプレーヤーの再生切り替えやショートカットへ届かないようにする。
    for (const type of ["pointerdown", "pointerup", "click", "dblclick", "keydown", "keyup", "contextmenu"]) {
      chip.addEventListener(type, (event) => event.stopPropagation());
    }
    // チップの上にポインターがある間は消さず、位置も動かさない（回転直後にボタンが逃げないようにする）。
    chip.addEventListener("pointerenter", () => {
      hovering = true;
      clearTimeout(hideTimer);
    });
    chip.addEventListener("pointerleave", () => {
      hovering = false;
      scheduleHide();
    });
    shadow.append(chip);
  }

  /** 全画面表示中は全画面の要素の中へ移す（外に置いたままだと全画面では見えない）。 */
  function mountHost() {
    ensureHost();
    const full = document.fullscreenElement;
    const parent = full && full.tagName !== "VIDEO" ? full : document.documentElement;
    if (host.parentNode !== parent) parent.append(host);
  }

  function updateChip() {
    if (!chip || !state) return;
    gamma.setValue(state.gammaValue);
    groups.gamma.style.setProperty("display", state.gamma ? "flex" : "none");
    groups.rotate.style.setProperty("display", state.rotate ? "flex" : "none");
  }

  function topOffset(width) {
    if (youtubeTop) return YOUTUBE_TOP;
    if (state.tools) return width < NARROW_WIDTH ? ROWS[2] : ROWS[1];
    return state.crop ? ROWS[1] : ROWS[0];
  }

  function placeChip() {
    if (!chip || !chipVideo) return;
    const box = videoBox(chipVideo);
    const left = Math.max(8, Math.min(Math.max(box.left, 0) + 8, window.innerWidth - 120));
    const right = Math.min(box.left + box.width, window.innerWidth) - 8;
    for (const label of labels) label.style.setProperty("display", box.width < NARROW_WIDTH ? "none" : "");
    chip.style.setProperty("top", `${Math.max(8, Math.min(box.top + topOffset(box.width), window.innerHeight - 44))}px`);
    chip.style.setProperty("left", `${left}px`);
    chip.style.setProperty("max-width", `${Math.max(112, right - left)}px`);
  }

  function showChip(video) {
    mountHost();
    chipVideo = video;
    updateChip();
    placeChip();
    chip.style.setProperty("display", "flex");
    scheduleHide();
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      // スライダーを動かしている間は、ポインターがチップの外へ出ても消さない。
      if (gamma?.isDragging()) scheduleHide();
      else hideChip();
    }, HIDE_DELAY_MS);
  }

  function hideChip() {
    clearTimeout(hideTimer);
    hideTimer = 0;
    hovering = false;
    chip?.style.setProperty("display", "none");
    chipVideo = null;
  }

  // ---------- ポインターの追従 ----------

  /**
   * 動画の枠。回転・ゲーム画面拡大の間は見かけの矩形が枠と食い違うため、変形前の配置から求める
   * （90 度回した動画が「小さい動画」と扱われて、元に戻すボタンを出せなくなるのを防ぐ）。
   */
  function videoBox(video) {
    const rect = video.getBoundingClientRect();
    const parent = video.offsetParent;
    if (!parent || !(video.hasAttribute(HOLD_ATTR) || window.__cpaVideoRotate?.angle(video))) return rect;
    const root = parent === document.body && getComputedStyle(parent).position === "static";
    const base = root ? { left: -window.scrollX, top: -window.scrollY } : parent.getBoundingClientRect();
    return {
      left: base.left + (root ? 0 : parent.clientLeft - parent.scrollLeft) + video.offsetLeft,
      top: base.top + (root ? 0 : parent.clientTop - parent.scrollTop) + video.offsetTop,
      width: video.offsetWidth,
      height: video.offsetHeight,
    };
  }

  /** ポインターが乗っている、十分な大きさの動画（重なるときは小さいほう）。 */
  function videoUnderPointer() {
    let best = null;
    for (const video of document.getElementsByTagName("video")) {
      const box = videoBox(video);
      if (box.width < MIN_WIDTH || box.height < MIN_HEIGHT) continue;
      if (pointer.x < box.left || pointer.x > box.left + box.width || pointer.y < box.top || pointer.y > box.top + box.height) continue;
      if (!best || box.width * box.height < best.area) best = { video, area: box.width * box.height };
    }
    return best?.video ?? null;
  }

  /** YouTube で、共通オーバーレイが操作を出している動画と、一覧のサムネイルのプレビュー。 */
  function isHandledByYouTube(video) {
    return Boolean(video.closest(".html5-video-player")?.querySelector(".__cpa-ypc-overlay") || video.closest("ytd-video-preview, #inline-preview-player"));
  }

  function check() {
    checkScheduled = false;
    if (!enabled || hovering || gamma?.isDragging()) return;
    const video = videoUnderPointer();
    if (video && !(youtubeTop && isHandledByYouTube(video))) showChip(video);
  }

  function onPointerMove(event) {
    if (!chrome?.runtime?.id) {
      disable();
      return;
    }
    pointer = { x: event.clientX, y: event.clientY };
    if (checkScheduled) return;
    checkScheduled = true;
    requestAnimationFrame(check);
  }

  /** チャット欄などの自動スクロールも届くので、スライダーを動かしている間は隠さない（隠すと操作が途切れる）。 */
  function onScroll() {
    if (!gamma?.isDragging()) hideChip();
  }

  function onFullscreenChange() {
    if (!host) return;
    mountHost();
    placeChip();
  }

  // ---------- 有効化 / 無効化 ----------

  function enable() {
    if (enabled) return;
    enabled = true;
    document.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    document.addEventListener("fullscreenchange", onFullscreenChange, true);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  }

  function disable() {
    if (!enabled) return;
    enabled = false;
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("fullscreenchange", onFullscreenChange, true);
    window.removeEventListener("scroll", onScroll, true);
    hideChip();
    host?.remove();
    host = null;
    chip = null;
    gamma = null;
    groups = null;
    labels = [];
  }

  Adjust.watchSettings((next) => {
    state = next;
    if (state.gamma || state.rotate) enable();
    else disable();
    updateChip();
  });
})();
