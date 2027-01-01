"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { FakeElement, createDocument } = require("./_fake-dom");

const context = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/content/crop-core.js"), "utf8"), context, { filename: "src/content/crop-core.js" });
const Core = context.__cpaCrop;
const plain = (value) => JSON.parse(JSON.stringify(value ?? null));
const REGION = { x: 0.25, y: 0.25, w: 0.5, h: 0.5, on: true };

describe("入れ直し前の inline 値の片付け（読み込み時に 1 回）", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/content/crop-core.js"), "utf8");
  const element = (document, styles, attrs) => {
    const el = new FakeElement("video");
    for (const [name, value] of Object.entries(styles)) el.style.setProperty(name, value, "important");
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    document.body.append(el);
    return el;
  };
  const reload = (document) => vm.runInContext(source, vm.createContext({ document, Event }));
  const value = (el, name) => el.style.getPropertyValue(name);

  it("当てた値のままのプロパティだけ元へ戻し、属性を消す", () => {
    const document = createDocument();
    const el = element(document, { scale: "2", translate: "9px" }, {
      "data-cpa-style-crop": JSON.stringify({ scale: ["1.5", "", "2", "important"], translate: ["", "", "3px", "important"] }),
    });
    reload(document);
    assert.deepEqual([value(el, "scale"), el.style.getPropertyPriority("scale"), value(el, "translate"), el.getAttribute("data-cpa-style-crop")],
      ["1.5", "", "9px", null]);
  });

  it("書き換えられた属性（壊れた JSON・許可外のプロパティ・文字列以外）は使わずに消す", () => {
    const document = createDocument();
    const broken = element(document, { scale: "2" }, { "data-cpa-style-crop": "{" });
    const foreign = element(document, { color: "red", scale: "2" }, {
      "data-cpa-style-rotate": JSON.stringify({ color: ["blue", "", "red", "important"], scale: [1, "", "2", "important"] }),
    });
    reload(document);
    assert.deepEqual([value(broken, "scale"), value(foreign, "color"), value(foreign, "scale")], ["2", "red", "2"]);
    assert.deepEqual([broken.getAttribute("data-cpa-style-crop"), foreign.getAttribute("data-cpa-style-rotate")], [null, null]);
  });

  it("回転の残りを戻してから、拡大の目印を外して通知する", () => {
    const document = createDocument();
    const el = element(document, { rotate: "90deg" }, {
      "data-cpa-game-crop": "",
      "data-cpa-style-rotate": JSON.stringify({ rotate: ["", "", "90deg", "important"] }),
    });
    const seen = [];
    el.dispatchEvent = (event) => seen.push([event.type, value(el, "rotate"), el.hasAttribute("data-cpa-game-crop")]);
    reload(document);
    assert.deepEqual(seen, [["__cpa-game-crop-hold", "", false]]);
  });
});

describe("resizeRegion", () => {
  it("a corner handle moves its two edges and keeps the opposite corner", () => {
    assert.deepStrictEqual(plain(Core.resizeRegion(REGION, "se", { x: 0.9, y: 0.8 })), { x: 0.25, y: 0.25, w: 0.65, h: 0.55, on: true });
  });
  it("an edge handle moves only that edge", () => {
    assert.deepStrictEqual(plain(Core.resizeRegion(REGION, "w", { x: 0.1, y: 0.9 })), { x: 0.1, y: 0.25, w: 0.65, h: 0.5, on: true });
  });
  it("dragging an edge past the opposite edge stops at the minimum size without flipping", () => {
    const r = plain(Core.resizeRegion(REGION, "e", { x: 0, y: 0.5 }));
    assert.equal(r.x, 0.25);
    assert.ok(Math.abs(r.w - Core.MIN_SIZE) < 1e-9, "最小の大きさ（浮動小数の誤差は許す）");
  });
  it("dragging beyond the video is clamped to its edge", () => {
    const r = plain(Core.resizeRegion(REGION, "nw", { x: -2, y: -2 }));
    assert.deepStrictEqual([r.x, r.y, r.w, r.h], [0, 0, 0.75, 0.75]);
  });
  it("the minimum-size result survives normalizeRegion despite float error", () => {
    const shrunk = Core.resizeRegion({ x: 0.3, y: 0.3, w: 0.4, h: 0.4, on: true }, "nw", { x: 0.9, y: 0.9 });
    assert.notEqual(Core.normalizeRegion(shrunk), null);
  });
});

describe("moveRegion", () => {
  it("moves without changing the size", () => {
    assert.deepStrictEqual(plain(Core.moveRegion(REGION, 0.1, -0.05)), { x: 0.35, y: 0.2, w: 0.5, h: 0.5, on: true });
  });
  it("stops at the edges of the video", () => {
    const r = plain(Core.moveRegion(REGION, 5, -5));
    assert.deepStrictEqual([r.x, r.y], [0.5, 0]);
  });
});

describe("snapValue", () => {
  it("snaps to 0 and 1 within 10px of the edge", () => {
    assert.deepStrictEqual([Core.snapValue(0.01, 800), Core.snapValue(0.99, 800)], [0, 1]);
  });
  it("leaves values farther than 10px from the edge", () => {
    assert.deepStrictEqual([Core.snapValue(0.02, 800), Core.snapValue(0.5, 800)], [0.02, 0.5]);
  });
  it("leaves the value when the size is unknown", () => {
    assert.equal(Core.snapValue(0.001, 0), 0.001);
  });
});

describe("snapMoved", () => {
  const box = { width: 800, height: 450 };
  it("snaps a moved region's edge to the video edge and keeps its size", () => {
    const r = plain(Core.snapMoved({ x: 0.005, y: 0.4, w: 0.5, h: 0.5 }, box));
    assert.deepStrictEqual([r.x, r.w], [0, 0.5]);
  });
  it("snaps the far edge too", () => {
    const r = plain(Core.snapMoved({ x: 0.495, y: 0.25, w: 0.5, h: 0.5 }, box));
    assert.deepStrictEqual([r.x, r.w], [0.5, 0.5]);
  });
});

describe("hitTest", () => {
  const rect = { left: 100, top: 100, right: 300, bottom: 200 };
  it("a corner within 14px hits the corner handle", () => {
    assert.equal(Core.hitTest(rect, 110, 108), "nw");
  });
  it("the middle of an edge hits the edge handle", () => {
    assert.deepStrictEqual([Core.hitTest(rect, 200, 100), Core.hitTest(rect, 300, 150)], ["n", "e"]);
  });
  it("a handle can be grabbed from outside the region", () => {
    assert.equal(Core.hitTest(rect, 308, 207), "se");
  });
  it("the inside of the region moves it", () => {
    assert.equal(Core.hitTest(rect, 200, 150), "move");
  });
  it("outside the region and the handles hits nothing", () => {
    assert.equal(Core.hitTest(rect, 50, 50), null);
  });
});

describe("videoBox（offsetParent が無い動画）", () => {
  const seen = { left: 280, top: -280, width: 720, height: 1280, right: 1000, bottom: 1000 };
  const video = ({ position = "fixed", width = 1280 } = {}) => ({
    offsetParent: null, offsetWidth: width, offsetHeight: 720, position, hasAttribute: () => false, getBoundingClientRect: () => seen,
  });
  const box = (target, angle) => {
    context.window = { __cpaVideoRotate: { angle: () => angle } };
    context.getComputedStyle = (el) => ({ position: el.position });
    return plain(Core.videoBox(target));
  };

  it("回転した position: fixed の動画は、回転前の枠を返す", () => {
    assert.deepStrictEqual(box(video(), 90), { left: 0, top: 0, width: 1280, height: 720, right: 1280, bottom: 720 });
  });
  for (const [title, target, angle] of [
    ["回転していなければ", video(), 0],
    ["position: fixed でなければ", video({ position: "static" }), 90],
    ["大きさが 0 なら", video({ width: 0 }), 90],
  ]) {
    it(`${title}見かけの矩形のまま返す`, () => assert.deepStrictEqual(box(target, angle), seen));
  }
});
