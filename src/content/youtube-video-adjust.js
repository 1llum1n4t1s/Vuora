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
    for (const type of ["dblclick", "keydown", "keyup", "pointerdown"]) el.addEventListener(type, (event) => event.stopPropagation());
    return el;
  }

  function buildGamma() {
    gamma = Adjust.createGammaControl();
    gamma.slider.className = "__cpa-adjust-slider";
    gamma.reset.className = "__cpa-adjust-button __cpa-adjust-value";
    return buildSection("gamma", Adjust.i18n("videoGammaSubLabel", "Gamma value"), [gamma.slider, gamma.reset]);
  }

  /** 操作欄が出ている自分のプレーヤーの動画。埋め込みの新 UI では操作欄がプレーヤーの兄弟になる。 */
  function ownVideo() {
    const player = rotateSection.closest(".html5-video-player") || document.getElementById("movie_player") || document.querySelector(".html5-video-player");
    return player?.querySelector("video.html5-main-video") || player?.querySelector("video") || null;
  }

  function buildRotate() {
    const buttons = Adjust.createRotateButtons(ownVideo);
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
