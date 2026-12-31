"use strict";

/**
 * 動画・画像の上に出す操作チップの共有部品（isolated world、全 http(s) ページの全フレーム）。
 *
 * 再生速度・PiP（video-tools.js）、ゲーム画面拡大（video-crop.js）、動画のガンマ補正・回転（video-adjust-overlay.js）、
 * 画像のガンマ補正・回転（image-adjust.js）が使う。見た目の値、シャドウ DOM のホスト、操作の遮断、動画がダイアログの
 * 背後にあるかの判定、ポインターの下の見えている動画の選択を持ち、中身・位置・出し入れの条件は呼び出し側が決める。YouTube の共通オーバーレイ内のチップは、プレーヤーの CSS に従うので対象外。
 *
 * 使い方:
 *   const { host, shadow, chip } = Chip.createChip(Chip.SURFACE, { onEnter, onLeave });
 *   chip.append(Chip.createLabel("名前"), Chip.createButton(onClick));
 *   Chip.mountHost(host);
 */
(() => {
  if (globalThis.__cpaOverlayChip) return;

  /** ポインターが止まってから、チップを消すまでの時間（ミリ秒）。 */
  const HIDE_DELAY_MS = 2500;
  /** これより狭い動画・画像では、項目名を省く・段を下げるなどして、ほかのチップと重ならないようにする。 */
  const NARROW_WIDTH = 420;
  /** これより小さい動画（広告のサムネイル・アイコン等）にはチップを出さない。 */
  const MIN_VIDEO_WIDTH = 240;
  const MIN_VIDEO_HEIGHT = 135;
  const FONT = "500 13px / 1 Roboto, system-ui, sans-serif";
  /** 明るい映像の上でも読める文字色。muted は項目名や控えめな操作に使う。 */
  const TEXT = "#ffffff";
  const TEXT_MUTED = "rgba(255, 255, 255, 0.7)";
  /** 操作を横に並べる、角の丸い暗い面。表示するときに display を flex にする。 */
  const SURFACE = Object.freeze({
    display: "none", "align-items": "center", gap: "2px", padding: "4px", "border-radius": "18px", background: "rgba(18, 18, 18, 0.88)",
  });
  const SHIELDED_EVENTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click", "dblclick", "keydown", "keyup", "contextmenu"];

  const DIALOG_SELECTOR = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]';

  function setStyle(element, styles) {
    for (const [name, value] of Object.entries(styles)) element.style.setProperty(name, value);
    return element;
  }

  /** ボタンをチップの見た目にする。styles で一部だけ変えられる。 */
  function styleButton(button, styles = {}) {
    setStyle(button, {
      flex: "none", height: "28px", padding: "0 8px", border: "0", "border-radius": "14px",
      background: "transparent", color: TEXT, font: FONT, "white-space": "nowrap", cursor: "pointer", ...styles,
    });
    // クリックでフォーカスを奪わない（奪うとスペース・矢印などのサイトのキー操作がこのボタンへ向かう）。
    button.tabIndex = -1;
    button.addEventListener("mousedown", (event) => event.preventDefault());
    return button;
  }

  function createButton(onClick, styles) {
    const button = styleButton(document.createElement("button"), styles);
    button.type = "button";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  function createLabel(text, styles = {}) {
    const label = setStyle(document.createElement("span"), { padding: "0 4px 0 8px", color: TEXT_MUTED, font: FONT, "white-space": "nowrap", ...styles });
    label.textContent = text;
    return label;
  }

  /**
   * 画面基準で置くチップを、閉じたシャドウ DOM の中に作る（サイトの CSS・スクリプトの影響を受けず、こちらも影響しない）。
   * onEnter / onLeave はポインターの出入り。チップの上にある間は消さないために使う。
   */
  function createChip(styles, { onEnter, onLeave }) {
    const host = setStyle(document.createElement("div"), {
      position: "fixed", left: "0", top: "0", width: "0", height: "0", "z-index": "2147483647", "pointer-events": "none",
    });
    const chip = setStyle(document.createElement("div"), { ...styles, position: "fixed", display: "none", "pointer-events": "auto", "user-select": "none" });
    // チップ上の操作を、プレーヤーの再生切り替え・画像のリンク・外側クリックの判定・ショートカットへ届かせない。
    for (const type of SHIELDED_EVENTS) chip.addEventListener(type, (event) => event.stopPropagation());
    chip.addEventListener("pointerenter", onEnter);
    chip.addEventListener("pointerleave", onLeave);
    const shadow = host.attachShadow({ mode: "closed" });
    shadow.append(chip);
    return { host, shadow, chip };
  }

  /**
   * ポインターの位置 { x, y } を onPointer へ知らせる。ページ（フレーム）の外へ出たら null を渡す。戻り値は監視をやめる関数。
   * 外へ出たときと iframe に入ったときは pointermove が届かなくなるので、pointerout で補う。
   */
  function watchPointer(onPointer) {
    const onMove = (event) => onPointer({ x: event.clientX, y: event.clientY });
    const onOut = (event) => {
      // タッチは指を離しただけで届く。ここで消すと、タップで出したチップを押せない。
      if (event.pointerType === "touch") return;
      if (!event.relatedTarget) onPointer(null);
      else if (/^I?FRAME$/.test(event.relatedTarget.tagName)) onMove(event);
    };
    document.addEventListener("pointermove", onMove, { capture: true, passive: true });
    document.addEventListener("pointerout", onOut, { capture: true, passive: true });
    return () => {
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("pointerout", onOut, true);
    };
  }

  /** ホストをページへ置く。全画面表示中は全画面の要素の中へ移す（外に置いたままだと見えない）。 */
  function mountHost(host) {
    const full = document.fullscreenElement;
    // 動画・画像そのものの全画面では、中に要素を置いても表示されない。
    const parent = full && !/^(VIDEO|IMG)$/.test(full.tagName) ? full : document.documentElement;
    if (host.parentNode !== parent) parent.append(host);
  }

  /**
   * ポインター (x, y) の位置で、動画がダイアログの背後にあるか。box は動画の枠。
   * 背後の動画に出したチップは、手前のダイアログの操作を邪魔する。
   */
  function isBehindDialog(video, box, x, y) {
    // :modal には全画面の要素も含まれる。
    const modals = [...document.querySelectorAll(":modal")];
    const outside = modals.filter((modal) => !modal.contains(video));
    if (modals.length && outside.length === modals.length) return true;
    const hit = document.elementFromPoint(x, y);
    // 動画を含むもの（全画面など）の上に、別のモーダルが開いている場合。
    if (outside.some((modal) => modal.contains(hit))) return true;
    const dialog = hit?.closest(DIALOG_SELECTOR);
    if (!dialog || dialog.contains(video)) return false;
    // 動画の枠に収まるダイアログは、プレーヤー自身の表示とみなす。
    const rect = dialog.getBoundingClientRect();
    return rect.left < box.left - 1 || rect.top < box.top - 1 ||
      rect.left + rect.width > box.left + box.width + 1 || rect.top + rect.height > box.top + box.height + 1;
  }

  /** absolute / fixed の子孫の位置の基準になる要素か（transform など。position による基準は含まない）。 */
  function isFixedContainer(style) {
    return [style.transform, style.translate, style.rotate, style.scale, style.perspective, style.filter, style.backdropFilter]
      .some((value) => value && value !== "none") ||
      /paint|layout|strict|content/.test(style.contain) ||
      /transform|translate|rotate|scale|perspective|filter|contain/.test(style.willChange);
  }

  /**
   * 動画の枠 box のうち、祖先の overflow で切り取られずに見えている部分。見えていなければ null。
   * カルーセルの枠の外へ送られた動画は、矩形だけが隣の欄の上に重なって残る。
   */
  function visibleBox(video, box) {
    if (video.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return null;
    let { left, top } = box;
    let right = left + box.width;
    let bottom = top + box.height;
    let { position } = getComputedStyle(video);
    let node = video;
    // 全画面・モーダルの要素は最前面に出るので、その外側の祖先には切り取られない。
    while (node !== document.fullscreenElement && !node.matches?.(":modal")) {
      node = node.assignedSlot ?? node.parentElement ?? node.parentNode?.host;
      // html / body の overflow はページ全体のスクロールになり、枠では切り取らない。
      if (!node || node === document.body || node === document.documentElement) break;
      const style = getComputedStyle(node);
      if (style.display === "contents") continue;
      // absolute / fixed の要素は、位置の基準より内側にある祖先には切り取られない。
      if ((position === "fixed" || (position === "absolute" && style.position === "static")) && !isFixedContainer(style)) continue;
      position = style.position;
      if (style.display === "inline") continue;
      const paint = /paint|strict|content/.test(style.contain);
      const clipX = paint || style.overflowX !== "visible";
      const clipY = paint || style.overflowY !== "visible";
      if (!clipX && !clipY) continue;
      const rect = node.getBoundingClientRect();
      if (clipX) {
        left = Math.max(left, rect.left);
        right = Math.min(right, rect.left + rect.width);
      }
      if (clipY) {
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.top + rect.height);
      }
      if (right <= left || bottom <= top) return null;
    }
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  }

  /** チップを置く基準の枠。videoBox は crop-core.js の動画の枠の計算。 */
  function placementBox(video, videoBox) {
    const box = videoBox(video);
    return visibleBox(video, box) ?? box;
  }

  /** (x, y) の位置に見えている、十分な大きさの動画（重なるときは小さいほう）。 */
  function videoAt(x, y, videoBox) {
    const inside = (box) => x >= box.left && x <= box.left + box.width && y >= box.top && y <= box.top + box.height;
    let best = null;
    for (const video of document.getElementsByTagName("video")) {
      const box = videoBox(video);
      if (box.width < MIN_VIDEO_WIDTH || box.height < MIN_VIDEO_HEIGHT || !inside(box)) continue;
      const visible = visibleBox(video, box);
      if (!visible || !inside(visible) || isBehindDialog(video, box, x, y)) continue;
      const area = box.width * box.height;
      if (!best || area < best.area) best = { video, area };
    }
    return best?.video ?? null;
  }

  globalThis.__cpaOverlayChip = Object.freeze({
    HIDE_DELAY_MS, NARROW_WIDTH, TEXT_MUTED, TEXT, SURFACE, setStyle, styleButton, createButton, createLabel, createChip, watchPointer, mountHost, isBehindDialog, placementBox, videoAt,
  });
})();
