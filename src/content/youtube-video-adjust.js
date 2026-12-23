// YouTube のプレーヤー操作オーバーレイに「動画ガンマ補正」「動画の回転」を出す。
// 補正と回転そのものは video-gamma.js / video-rotate.js（全サイト共通）が行い、ここは操作の入口だけを持つ。
// ポップアップの設定（videoGammaEnabled / videoRotateEnabled）が ON の項目だけを出し、他の項目の表示には左右されない。
(() => {
  "use strict";
  if (window.__cpaYouTubeVideoAdjust) return;
  window.__cpaYouTubeVideoAdjust = true;

  const Adjust = globalThis.__cpaVideoAdjust;
  let gamma = null;
  let gammaSection = null;
  let rotateSection = null;

  function buildSection(name, labelText, controls) {
    const el = document.createElement("div");
    el.className = `__cpa-ypc-group __cpa-adjust-section __cpa-adjust-${name}`;
    const label = document.createElement("span");
    label.className = "__cpa-ypc-label";
    label.textContent = labelText;
    el.append(label, ...controls);
    // チップ上の操作が動画の再生切り替えやショートカットへ届かないようにする。
    for (const type of ["dblclick", "keydown", "keyup", "pointerdown"]) el.addEventListener(type, (event) => event.stopPropagation());
    return el;
  }

  function buildGamma() {
    gamma = Adjust.createGammaControl();
    gamma.slider.className = "__cpa-adjust-slider";
    gamma.reset.className = "__cpa-adjust-button __cpa-adjust-value";
    return buildSection("gamma", Adjust.i18n("videoGammaSubLabel", "Gamma value"), [gamma.slider, gamma.reset]);
  }

  function buildRotate() {
    const buttons = Adjust.createRotateButtons();
    for (const button of buttons) button.className = "__cpa-adjust-button";
    return buildSection("rotate", Adjust.i18n("videoRotateName", "Rotate video"), buttons);
  }

  Adjust.watchSettings((state) => {
    const overlay = window.__cpaYouTubeOverlay;
    if (!overlay) return;
    if (state.gamma) {
      gammaSection ??= buildGamma();
      gamma.setValue(state.gammaValue);
      if (!overlay.has("gamma")) overlay.mount("gamma", gammaSection);
    } else overlay.remove("gamma");
    if (state.rotate) {
      rotateSection ??= buildRotate();
      if (!overlay.has("rotate")) overlay.mount("rotate", rotateSection);
    } else overlay.remove("rotate");
  });
})();
