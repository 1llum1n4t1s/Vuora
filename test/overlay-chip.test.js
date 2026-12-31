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

describe("ダイアログの背後の動画の判定", () => {
  // 実際の Node.contains は自分自身にも true を返す。
  const video = { contains: (node) => node === video };
  const box = { left: 100, top: 100, width: 640, height: 360 };
  /** nodes を子孫に持つ要素。rect は矩形、hit は elementFromPoint の結果にする場合の最寄りのダイアログ。 */
  const element = (nodes = [], rect = box) => {
    const el = { contains: (node) => node === el || nodes.includes(node), getBoundingClientRect: () => rect };
    return el;
  };
  const hitIn = (dialog) => {
    const hit = { closest: () => dialog };
    return hit;
  };
  const behind = ({ modals = [], hit = null } = {}) => {
    const { document, Chip } = load();
    document.querySelectorAll = (selector) => (selector === ":modal" ? modals : []);
    document.elementFromPoint = () => hit;
    return Chip.isBehindDialog(video, box, 200, 200);
  };

  it("モーダルもダイアログも無ければ背後ではない", () => assert.equal(behind(), false));
  it("動画を含まないモーダルがあれば背後", () => assert.equal(behind({ modals: [element()] }), true));
  it("動画を含むモーダルの中は背後ではない", () => assert.equal(behind({ modals: [element([video])] }), false));
  it("動画自身が全画面（:modal）なら背後ではない", () => assert.equal(behind({ modals: [video] }), false));
  it("動画を含まないモーダルが後ろに控えていても、ポインターの下が別なら背後ではない", () => {
    assert.equal(behind({ modals: [element(), element([video])], hit: hitIn(null) }), false);
  });
  it("全画面の上に開いたモーダルがポインターの下にあれば背後", () => {
    const hit = hitIn(null);
    assert.equal(behind({ modals: [element([video]), element([hit])], hit }), true);
  });
  it("動画からはみ出すダイアログの下なら背後", () => {
    const dialog = element([], { left: 0, top: 0, width: 1280, height: 720 });
    assert.equal(behind({ hit: hitIn(dialog) }), true);
  });
  it("動画の枠に収まるダイアログ（プレーヤーの表示）は背後にしない", () => {
    const dialog = element([], { left: 100, top: 400, width: 640, height: 60 });
    assert.equal(behind({ hit: hitIn(dialog) }), false);
  });
  it("動画を含むダイアログの中は背後ではない", () => {
    const dialog = element([video], { left: 0, top: 0, width: 1280, height: 720 });
    assert.equal(behind({ hit: hitIn(dialog) }), false);
  });
});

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
