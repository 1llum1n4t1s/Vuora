"use strict";
// overlay-chip.js（動画・画像の上に出す操作チップの共有部品）を vm で動かし、4 つの機能が頼る約束を確かめる。
// 判定: 残す。操作の遮断と全画面での置き場所は、各機能のテストでは一部のイベントしか通らない。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { FakeElement, createDocument } = require("./_fake-dom");

const source = fs.readFileSync(path.join(__dirname, "../src/content/overlay-chip.js"), "utf8");
const load = () => {
  const document = createDocument();
  document.fullscreenElement = null;
  document.createElement = (tag) => {
    const el = new FakeElement(tag);
    el.attachShadow = ({ mode }) => { el.shadowMode = mode; el.shadow = new FakeElement("shadow"); return el.shadow; };
    return el;
  };
  const context = vm.createContext({ document });
  vm.runInContext(source, context);
  return { document, context, Chip: context.__cpaOverlayChip };
};
/** イベントを送り、呼ばれたメソッドの名前を返す。 */
const fire = (element, type) => {
  const calls = [];
  element.dispatch(type, { preventDefault: () => calls.push("preventDefault"), stopPropagation: () => calls.push("stopPropagation") });
  return calls;
};
const noop = { onEnter() {}, onLeave() {} };

describe("操作チップの共有部品", () => {
  it("閉じたシャドウ DOM の中に、隠した状態で作る", () => {
    const { Chip } = load();
    const { host, shadow, chip } = Chip.createChip({ ...Chip.SURFACE, display: "flex" }, noop);
    assert.deepEqual([host.shadowMode, shadow.children[0] === chip, chip.style.getPropertyValue("display")], ["closed", true, "none"]);
  });

  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click", "dblclick", "keydown", "keyup", "contextmenu"]) {
    it(`${type} をページへ届かせない`, () => {
      const { Chip } = load();
      assert.deepEqual(fire(Chip.createChip({}, noop).chip, type), ["stopPropagation"]);
    });
  }

  it("ボタンはフォーカスを奪わず、クリックで操作だけを呼ぶ", () => {
    const { Chip } = load();
    let clicked = 0;
    const button = Chip.createButton(() => { clicked += 1; }, { padding: "0 10px" });
    assert.deepEqual([button.tabIndex, fire(button, "mousedown"), fire(button, "click"), clicked, button.style.getPropertyValue("padding")],
      [-1, ["preventDefault"], ["preventDefault", "stopPropagation"], 1, "0 10px"]);
  });

  for (const [tag, inside] of [["div", true], ["video", false], ["img", false]]) {
    it(`${tag} の全画面表示中は${inside ? "その中" : "ページの直下"}に置く`, () => {
      const { document, Chip } = load();
      const { host } = Chip.createChip({}, noop);
      document.fullscreenElement = new FakeElement(tag);
      Chip.mountHost(host);
      assert.equal(host.parentNode === (inside ? document.fullscreenElement : document.documentElement), true);
    });
  }

  it("二重に読み込まれても作り直さない", () => {
    const { context, Chip } = load();
    vm.runInContext(source, context);
    assert.equal(context.__cpaOverlayChip, Chip);
  });
});
