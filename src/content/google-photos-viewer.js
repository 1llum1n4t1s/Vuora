"use strict";

/**
 * Google フォトの整理画面の拡大表示。1 組の 2 枚を左右に並べ、同じ場所を同じ倍率で見比べる。
 *
 * 画面の枠・選択の状態・文言の引き方は google-photos-cleanup.js が持ち、ここは ui として受け取る。
 * 大きい画像は、表示した 2 枚ぶんだけ Google の画像配信から読む（保存しない）。
 */
(() => {
  if (globalThis.__cpaGooglePhotosViewer) return;

  const MAX_SCALE = 32;
  const STEP = 1.5;
  /** 全体表示で使う画像の長辺。これで足りない倍率にしたときだけ、元の寸法の画像を読む。 */
  const FIT_SIZE = 1600;
  /** 画像配信が受け付ける長辺の上限。 */
  const MAX_SIZE = 16383;
  /** 続けて切り替える間は大きい画像を読まず、止まってから読む（ms）。 */
  const LOAD_DELAY_MS = 120;
  /** ボタンとキーで 1 回に動かす量（枠の幅・高さに対する割合）。 */
  const PAN_STEP = 0.2;
  /** これ以上動いたら、クリックではなくドラッグとみなす（px）。 */
  const DRAG_SLOP = 4;

  /**
   * @param {object} ui 部品と、選択の読み書き（isOn・toggle・keepOnly・keepAsIs）
   * @param {object[]} groups 見比べる組
   * @param {number} start 最初に開く組の番号
   * @param {string} [key] 最初に見る写真（省略すると組の先頭と 2 枚目）
   */
  function create(ui, groups, start, key) {
    const { el, cls, button, iconButton, msg, count } = ui;
    let index = start;
    let left;
    let right;
    let loadTimer = 0;
    /** 次の組を先読みし終えた組の番号。 */
    let preloaded = -1;
    /** 左右で共通の表示位置。x・y は枠の幅・高さに対する割合。 */
    let view = { scale: 1, x: 0, y: 0 };
    const position = el("p", { class: cls("position"), role: "status" });
    const strip = el("ul", { class: cls("strip") });
    const panes = [makePane(msg("gphotosLeft", "Left")), makePane(msg("gphotosRight", "Right"))];

    function makePane(side) {
      const img = el("img", { class: cls("large"), alt: "", draggable: false, decoding: "async" });
      const note = el("p", { class: cls("note"), role: "status" });
      const frame = el("div", { class: cls("frame") }, img, note);
      const input = el("input", { type: "checkbox", role: "switch" });
      const meta = el("div", { class: cls("meta") });
      const open = ui.linkButton(msg("gphotosOpen", "Open"), "");
      const title = el("h2", { class: cls("pane-title") });
      const videoNote = el("p", { class: cls("frame-label") }, msg("gphotosVideoNote", "Video: only the first frame is shown"));
      const pane = { side, title, videoNote, img, note, frame, input, meta, open, item: null, level: 0, wanted: 0 };
      frame.append(videoNote);
      input.addEventListener("change", () => {
        ui.toggle(groups[index], pane.item);
        refresh();
      });
      listen(frame);
      pane.node = el("section", { class: cls("pane") }, title, frame, el("div", { class: cls("pane-foot") },
        el("label", { class: cls("check", "check--trash") }, msg("gphotosStateDelete", "To be moved"),
          el("span", { class: cls("switch") }, input, el("span"))), open), meta);
      return pane;
    }

    // ---------- 画像 ----------

    function setItem(pane, item, other) {
      if (pane.item !== item) {
        Object.assign(pane, { item, level: 0, wanted: 0 });
        pane.img.src = item.thumb + "=w336-h336";
        pane.img.alt = item.fileName;
        pane.note.textContent = "";
        pane.open.setAttribute("href", ui.photoUrl(item));
        pane.videoNote.hidden = !item.video;
        loadSoon();
      }
      const { items } = groups[index];
      pane.title.textContent = pane.side + " · " + count(items.indexOf(item) + 1) + " / " + count(items.length);
      // 左右に同じ名前の部品が並ぶので、読み上げでは側・番号・ファイル名を添える。
      const named = ": " + pane.side + " " + count(items.indexOf(item) + 1) + ", " + item.fileName;
      pane.input.setAttribute("aria-label", msg("gphotosStateDelete", "To be moved") + named);
      ui.setLink(pane.open, item.video ? msg("gphotosOpenVideo", "Open to play") : msg("gphotosOpen", "Open"), named);
      pane.meta.replaceChildren(...ui.marked(ui.factsOf(item), ui.commonFacts([item, other])));
    }

    function loadSoon() {
      clearTimeout(loadTimer);
      loadTimer = setTimeout(() => {
        if (!node.isConnected) return;
        for (const pane of panes) void sharpen(pane);
        if (preloaded === index) return;
        preloaded = index;
        // 続けて見ていく次の組を先に読んでおく。
        for (const item of groups[index + 1]?.items.slice(0, 2) ?? []) {
          const size = Math.min(FIT_SIZE, Math.max(item.width, item.height) || FIT_SIZE);
          el("img", { src: item.thumb + "=w" + size + "-h" + size });
        }
      }, LOAD_DELAY_MS);
    }

    /** 今の倍率に足りる大きさの画像へ差し替える。読めるまでは小さい画像のまま見せる。 */
    async function sharpen(pane) {
      const { item } = pane;
      const full = Math.max(item.width, item.height) || FIT_SIZE;
      const needed = Math.max(pane.frame.clientWidth, pane.frame.clientHeight) * view.scale * (window.devicePixelRatio || 1);
      const size = Math.min(needed > FIT_SIZE ? MAX_SIZE : FIT_SIZE, full);
      if (size <= pane.wanted) return;
      pane.wanted = size;
      const next = el("img", { src: item.thumb + "=w" + size + "-h" + size });
      const current = () => pane.item === item && size > pane.level;
      try {
        await next.decode();
        if (!current()) return;
        pane.level = size;
        pane.img.src = next.src;
        pane.note.textContent = "";
      } catch {
        if (!current()) return;
        // 次に倍率を変えたとき、もう一度試せるようにする。
        pane.wanted = pane.level;
        pane.note.textContent = msg("gphotosImageFailed", "Couldn't load the larger picture. A smaller one is shown.");
      }
    }

    // ---------- 倍率と位置 ----------

    /** 画像の 1 画素を画面の 1 画素に合わせる倍率。 */
    function actualScale() {
      const [{ frame }] = panes;
      const { width, height } = left.width * left.height >= right.width * right.height ? left : right;
      const fit = Math.min(frame.clientWidth / width, frame.clientHeight / height) * (window.devicePixelRatio || 1);
      return fit > 0 && Number.isFinite(fit) ? Math.min(MAX_SCALE, Math.max(1, 1 / fit)) : 4;
    }

    /** at は、動かさずに拡大する点（枠の中心からの割合）。 */
    function zoom(scale, at = { x: 0, y: 0 }) {
      const next = Math.min(MAX_SCALE, Math.max(1, scale));
      const ratio = next / view.scale;
      place(next, at.x - (at.x - view.x) * ratio, at.y - (at.y - view.y) * ratio);
    }

    function place(scale, x, y) {
      const limit = (scale - 1) / 2;
      const clamp = (value) => Math.min(limit, Math.max(-limit, value));
      view = { scale, x: clamp(x), y: clamp(y) };
      for (const pane of panes) {
        pane.img.style.transform = "translate(" + view.x * 100 + "%, " + view.y * 100 + "%) scale(" + scale + ")";
        pane.frame.dataset.zoomed = String(scale > 1);
      }
      level.textContent = scale.toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 }) + "×";
      const focused = [...pans.children].includes(document.activeElement);
      for (const node of pans.children) node.disabled = scale === 1;
      // 押せなくなったボタンにフォーカスが残ると、キー操作の位置が失われる。
      if (focused && scale === 1) fit.focus();
      loadSoon();
    }

    /** 見る場所を動かす（右へ動かすと、画像は左へずれる）。 */
    const pan = (right, down) => place(view.scale, view.x - right * PAN_STEP, view.y - down * PAN_STEP);

    function listen(frame) {
      let drag = null;
      const point = (event) => {
        const box = frame.getBoundingClientRect();
        return { x: (event.clientX - box.left) / box.width - 0.5, y: (event.clientY - box.top) / box.height - 0.5 };
      };
      frame.addEventListener("wheel", (event) => {
        event.preventDefault();
        // 細かく動くトラックパッドでも行き過ぎないよう、回した量に合わせる（行単位なら px に直す）。
        const turned = event.deltaY * (event.deltaMode === 0 ? 1 : 33) / 100;
        zoom(view.scale * STEP ** -Math.min(1, Math.max(-1, turned)), point(event));
      });
      frame.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || drag) return;
        frame.setPointerCapture(event.pointerId);
        drag = { id: event.pointerId, from: point(event), view, clientX: event.clientX, clientY: event.clientY, moved: false };
      });
      frame.addEventListener("pointermove", (event) => {
        if (drag?.id !== event.pointerId) return;
        drag.moved ||= Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) > DRAG_SLOP;
        if (!drag.moved) return;
        const now = point(event);
        place(view.scale, drag.view.x + now.x - drag.from.x, drag.view.y + now.y - drag.from.y);
      });
      frame.addEventListener("pointerup", (event) => {
        if (drag?.id !== event.pointerId) return;
        const { moved } = drag;
        drag = null;
        if (!moved) zoom(view.scale > 1 ? 1 : Math.max(2, actualScale()), point(event));
      });
      frame.addEventListener("pointercancel", () => { drag = null; });
    }

    // ---------- 組と写真の切り替え ----------

    function openGroup(next, itemKey) {
      index = next;
      const { items } = groups[index];
      const at = Math.max(1, items.findIndex((item) => item.mediaKey === itemKey));
      [left, right] = [items[0], items[at]];
      place(1, 0, 0);
      ui.seen(items);
      strip.replaceChildren(...items.map((item) => el("li", {}, el("button", {
        type: "button", class: cls("chip"), onclick: () => { if (item !== left) { right = item; refresh(); } },
      }, el("img", { src: item.thumb + "=w168-h168-c", alt: "", loading: "lazy", decoding: "async" })))));
      strip.hidden = items.length < 3;
      refresh();
    }

    function move(by) {
      const next = index + by;
      if (next < 0 || next >= groups.length) return;
      ui.announce("");
      openGroup(next);
    }

    /** 右の写真を切り替える（左に出しているものは飛ばす）。 */
    function step(by) {
      const others = groups[index].items.filter((item) => item !== left);
      right = others[(others.indexOf(right) + by + others.length) % others.length];
      refresh();
    }

    function swap() {
      [left, right] = [right, left];
      refresh();
    }

    /** 今の組を決めて、次の未確認の組へ進む。keep が無ければ選択はそのまま。 */
    function decide(keep) {
      const note = keep ? ui.keepOnly(groups[index], keep) : ui.keepAsIs(groups[index]);
      jump(note);
    }

    function jump(note = "") {
      const next = ui.nextTodo(index);
      if (next < 0) refresh(); else openGroup(next);
      ui.announce([note, next < 0 ? msg("gphotosAllReviewed", "All groups shown are reviewed.") : ""].filter(Boolean).join(" "));
    }

    function refresh() {
      const { items } = groups[index];
      setItem(panes[0], left, right);
      setItem(panes[1], right, left);
      for (const pane of panes) {
        pane.input.checked = ui.isOn(pane.item);
        pane.node.dataset.trash = String(pane.input.checked);
      }
      [...strip.children].forEach((node, i) => {
        const [chip] = node.children;
        const shown = items[i] === left || items[i] === right;
        chip.setAttribute("aria-current", String(shown));
        const on = ui.isOn(items[i]);
        chip.dataset.trash = String(on);
        chip.setAttribute("aria-label", [count(i + 1) + " / " + count(items.length), items[i].fileName,
          on ? msg("gphotosStateDelete", "To be moved") : msg("gphotosStateKeep", "Will be kept"),
          items[i] === left ? msg("gphotosShownLeft", "Shown on the left") : items[i] === right ? msg("gphotosShownRight", "Shown on the right") : ""].filter(Boolean).join(", "));
        if (items[i] === right) node.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      });
      position.textContent = [ui.groupTitle(groups[index], index + 1), ui.groupNote(groups[index]),
        ui.isReviewed(groups[index]) ? msg("gphotosReviewed", "Reviewed") : "",
        index === groups.length - 1 ? msg("gphotosLastGroup", "Last group") : ""].filter(Boolean).join(" · ");
      const isLast = index === groups.length - 1;
      const focused = document.activeElement;
      previous.disabled = index === 0;
      next.disabled = isLast;
      // 確認へ進むボタンは出し入れしない（並びがずれると、続けて押したときに隣のボタンを押してしまう）。
      review.disabled = !ui.canReview();
      // 押せなくなったボタンにフォーカスが残ると、キー操作の位置が失われる。
      if (focused?.disabled && [previous, next, review].includes(focused)) (focused === previous ? [next, review, leave] : [review, next, previous, leave]).find((node) => !node.disabled).focus();
      ui.refresh();
    }

    /** 二度押しの 2 回目で、まだ見ていない次の組まで決めないようにする。 */
    const settle = (task) => (event) => { if (!(event?.detail > 1)) task(); };
    /** キーでも押せるボタン。キーは見た目に添え、読み上げへは属性で伝える。 */
    const keyed = (label, key, onclick, kind) => button(el("span", {}, label, el("kbd", { class: cls("key"), "aria-hidden": "true" }, key)), onclick, kind, { "aria-keyshortcuts": key, "aria-label": label });
    const previous = button(msg("gphotosPrevGroup", "Previous group"), () => move(-1));
    const next = button(msg("gphotosNextGroup", "Next group"), () => move(1));
    const review = button(msg("gphotosReview", "Review and move to trash"), (event) => settle(ui.review)(event), "danger");
    const level = el("span", { class: cls("level") });
    const fit = button(msg("gphotosZoomFit", "Fit"), () => place(1, 0, 0));
    const pans = el("div", { class: cls("pans"), role: "group", "aria-label": msg("gphotosPan", "Move the view") },
      iconButton("left", msg("gphotosPanLeft", "Move the view left"), () => pan(-1, 0)), iconButton("up", msg("gphotosPanUp", "Move the view up"), () => pan(0, -1)),
      iconButton("down", msg("gphotosPanDown", "Move the view down"), () => pan(0, 1)), iconButton("right", msg("gphotosPanRight", "Move the view right"), () => pan(1, 0)));

    const back = () => ui.back(index);
    const leave = button(msg("gphotosBackToResults", "Back to results"), back);
    const node = el("div", { class: cls("viewer") },
      el("div", { class: cls("viewer-bar") }, position, el("div", { class: cls("viewer-tools") },
        iconButton("minus", msg("gphotosZoomOut", "Zoom out"), () => zoom(view.scale / STEP)), level,
        iconButton("plus", msg("gphotosZoomIn", "Zoom in"), () => zoom(view.scale * STEP)),
        fit,
        button(msg("gphotosZoomActual", "Actual size"), () => zoom(actualScale())),
        iconButton("swap", msg("gphotosSwap", "Swap left and right"), swap), pans)),
      el("div", { class: cls("panes") }, panes[0].node, panes[1].node),
      strip,
      ui.helpBox(msg("gphotosViewerHint", "Click a picture to enlarge that spot, and drag to move it; both sides move together.\n← → change the right picture\n↑ ↓ change the group\nShift + arrows move the enlarged view\nX switches whether the right picture is moved\n+ − 0 1 zoom\nEsc goes back")));
    const footer = ui.actions(leave, previous, next,
      keyed(msg("gphotosNextTodo", "Next not reviewed"), "N", () => jump()),
      keyed(msg("gphotosKeepAsIs", "Leave as is, next"), "K", settle(() => decide(null))),
      keyed(msg("gphotosKeepLeft", "Keep only left, next"), "L", settle(() => decide(left)), "primary"),
      keyed(msg("gphotosKeepRight", "Keep only right, next"), "R", settle(() => decide(right)), "primary"),
      review);

    /** キー操作。処理したら true。 */
    function onKey(event) {
      if (event.ctrlKey || event.metaKey || event.altKey) return false;
      const once = (task) => () => { if (!event.repeat) task(); };
      const run = {
        ArrowLeft: () => (event.shiftKey ? pan(-1, 0) : step(-1)), ArrowRight: () => (event.shiftKey ? pan(1, 0) : step(1)),
        ArrowUp: () => (event.shiftKey ? pan(0, -1) : move(-1)), ArrowDown: () => (event.shiftKey ? pan(0, 1) : move(1)),
        "+": () => zoom(view.scale * STEP), "=": () => zoom(view.scale * STEP), "-": () => zoom(view.scale / STEP),
        0: () => place(1, 0, 0), 1: () => zoom(actualScale()),
        x: once(() => { ui.toggle(groups[index], right); refresh(); }),
        n: once(() => jump()), k: once(() => decide(null)), l: once(() => decide(left)), r: once(() => decide(right)),
      }[event.key.length === 1 ? event.key.toLowerCase() : event.key];
      if (!run) return false;
      event.preventDefault();
      run();
      return true;
    }

    return { node, footer, back, onKey, open: () => openGroup(start, key) };
  }

  globalThis.__cpaGooglePhotosViewer = Object.freeze({ create });
})();
