"use strict";

/**
 * 動画ガンマ補正・動画の回転を動画上で操作する部品（isolated world）。
 *
 * YouTube の共通オーバーレイ（youtube-video-adjust.js）と、YouTube 以外の動画に出すチップ
 * （video-adjust-overlay.js）が共有する。配置と外観は呼び出し側が決める。
 *   - ガンマ: 動かしている間は video-gamma.js の公開口でこのフレームへ試し、指を離したときに background が保存する。
 *   - 回転: video-rotate.js の公開口を呼ぶだけで、保存しない。
 * どちらの公開口も別の注入エントリにあるため、操作した時点で引く。
 *
 * 画像のガンマ補正・回転（image-adjust.js）も、保存先と操作の相手を渡して同じ部品を使う。
 * 両方の注入エントリで読み込むので、二重に読み込まれても再評価しない。
 */
(() => {
  if (globalThis.__cpaVideoAdjust) return;

  const SETTINGS = Object.freeze({
    gamma: StorageKeys.VIDEO_GAMMA_ENABLED,
    gammaValue: StorageKeys.VIDEO_GAMMA_VALUE,
    rotate: StorageKeys.VIDEO_ROTATE_ENABLED,
    crop: StorageKeys.VIDEO_CROP_ENABLED,
    tools: StorageKeys.VIDEO_TOOLS_ENABLED,
  });

  function i18n(key, fallback) {
    try {
      const message = chrome?.i18n?.getMessage?.(key);
      if (message) return message;
    } catch { /* context 失効時は既定文言 */ }
    return fallback;
  }

  /** 表示の設定を購読する。初回取得より先に届いた変更通知を、古い初回値で上書きしない。 */
  function watchSettings(onChange) {
    const state = { gamma: false, gammaValue: VideoGamma.DEFAULT, rotate: false, crop: false, tools: false };
    const updated = new Set();
    const assign = (name, value) => { state[name] = name === "gammaValue" ? VideoGamma.clampValue(value ?? VideoGamma.DEFAULT) : value === true; };
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      let changed = false;
      for (const [name, key] of Object.entries(SETTINGS)) {
        if (!(key in changes)) continue;
        updated.add(name);
        assign(name, changes[key].newValue);
        changed = true;
      }
      if (changed) onChange(state);
    });
    const read = (restoring) => chrome.storage.local.get(Object.values(SETTINGS)).then((stored) => {
      const before = JSON.stringify(state);
      for (const [name, key] of Object.entries(SETTINGS)) if (!updated.has(name)) assign(name, stored[key]);
      // 復帰で設定が変わっていなければ、表示を作り直さない。
      if (!restoring || JSON.stringify(state) !== before) onChange(state);
    }).catch(() => { /* 拡張の context 失効など。次の変更通知で再評価する */ });
    read(false);
    // bfcache 凍結中の storage.onChanged は、Firefox では復帰後も配送されないため読み直す。
    window.addEventListener("pageshow", (event) => {
      if (!event.persisted || !chrome.runtime?.id) return;
      updated.clear();
      read(true);
    });
  }

  /** ガンマのスライダーと、現在値の表示を兼ねた「1.0 に戻す」ボタン。action は保存を頼むメッセージ、preview は保存前の値を試す関数。 */
  function createGammaControl({ action = Actions.VIDEO_GAMMA_SET_VALUE, preview = (value) => window.__cpaVideoGamma?.preview(value) } = {}) {
    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = String(VideoGamma.SLIDER_MIN);
    slider.max = String(VideoGamma.SLIDER_MAX);
    slider.step = String(VideoGamma.SLIDER_STEP);
    slider.setAttribute("aria-label", i18n("videoGammaSubLabel", "Gamma value"));
    slider.title = i18n("videoGammaSubDesc", "1.0 means no correction");
    const reset = document.createElement("button");
    reset.type = "button";
    reset.title = i18n("videoGammaResetBtn", "Reset to 1.0");

    let saved = VideoGamma.DEFAULT;
    let dragging = false;
    let pending = false;
    let sequence = 0;

    function show(value) {
      const text = value.toFixed(2);
      slider.value = String(VideoGamma.valueToSlider(value));
      describe(text);
    }
    function describe(text) {
      slider.setAttribute("aria-valuetext", text);
      reset.textContent = text;
      reset.setAttribute("aria-label", `${text} ${reset.title}`);
    }
    async function commit(value) {
      const current = ++sequence;
      pending = true;
      show(value);
      preview(value);
      let ok = false;
      try {
        ok = (await chrome.runtime.sendMessage({ action, data: { value } }))?.ok === true;
      } catch { /* 保存できなければ下で元の値へ戻す */ }
      if (current !== sequence) return;
      pending = false;
      if (ok) {
        saved = value;
      } else {
        show(saved);
        preview(saved);
      }
    }

    slider.addEventListener("pointerdown", () => { dragging = true; });
    // lostpointercapture は、操作中に要素が隠れて pointerup が届かなかったときの解除も兼ねる。
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      slider.addEventListener(type, () => {
        dragging = false;
        // つまみにフォーカスを残すと、矢印などのサイトのキー操作がここへ向かう。
        slider.blur();
      });
    }
    slider.addEventListener("input", () => {
      // 前の保存の結果で、いま動かしている値を巻き戻さない。
      sequence++;
      pending = false;
      const value = VideoGamma.sliderToValue(slider.value);
      describe(value.toFixed(2));
      preview(value);
    });
    // ページの JS が作ったイベントでは、全タブ共通の設定を書き換えない。
    slider.addEventListener("change", (event) => { if (event.isTrusted) void commit(VideoGamma.sliderToValue(slider.value)); });
    reset.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.isTrusted) void commit(VideoGamma.DEFAULT);
    });
    show(saved);

    return {
      slider,
      reset,
      isDragging: () => dragging,
      /** 保存値の変化を表示へ反映する（操作中・保存中は上書きしない）。 */
      setValue(value) {
        saved = VideoGamma.clampValue(value);
        if (!dragging && !pending) show(saved);
      },
    };
  }

  /** 左へ・右へ・元に戻すのボタン。getVideo が動画を返せばその動画だけ、なければ再生中の動画を回す（rotate・name を渡せば画像にも使える）。 */
  function createRotateButtons(getVideo = () => null, {
    rotate = (op) => window.__cpaVideoRotate?.rotate(op, getVideo()), name = i18n("videoRotateName", "Rotate video"),
  } = {}) {
    return [
      [VideoRotate.OP_LEFT, "videoRotateLeft", "Left 90°"],
      [VideoRotate.OP_RIGHT, "videoRotateRight", "Right 90°"],
      [VideoRotate.OP_RESET, "videoRotateReset", "Reset"],
    ].map(([op, key, fallback]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = i18n(key, fallback);
      button.title = `${name}: ${button.textContent}`;
      button.setAttribute("aria-label", button.title);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        rotate(op);
      });
      return button;
    });
  }

  globalThis.__cpaVideoAdjust = Object.freeze({ i18n, watchSettings, createGammaControl, createRotateButtons });
})();
