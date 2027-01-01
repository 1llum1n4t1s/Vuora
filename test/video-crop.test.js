"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Actions, StorageKeys } = require("./_load-actions");
const { FakeElement, createDocument, createObserverClass } = require("./_fake-dom");

const source = fs.readFileSync(path.join(__dirname, "../src/content/video-crop.js"), "utf8");
const coreSource = fs.readFileSync(path.join(__dirname, "../src/content/crop-core.js"), "utf8");
const placeSource = fs.readFileSync(path.join(__dirname, "../src/content/video-place.js"), "utf8");
const chipSource = fs.readFileSync(path.join(__dirname, "../src/content/overlay-chip.js"), "utf8");
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** 800x450 の動画（映像 1920x1080）を 1 本置いたページ。 */
const load = async ({ stored = false, hostname = "example.com", top = true, modals = [], objectFit = "contain" } = {}) => {
  const document = createDocument();
  const querySelectorAll = document.querySelectorAll.bind(document);
  document.querySelectorAll = (selector) => (selector === ":modal" ? modals : querySelectorAll(selector));
  document.elementFromPoint = () => null;
  const hosts = [];
  document.createElement = (tag) => {
    const el = new FakeElement(tag);
    el.attachShadow = () => { el.shadow = new FakeElement("shadow"); hosts.push(el); return el.shadow; };
    return el;
  };
  const resizeObservers = [];
  const frames = [];
  let timer = null;
  let message;
  const storageChanged = [];
  const video = new FakeElement("video");
  document.body.append(video);
  Object.assign(video, { offsetWidth: 800, offsetHeight: 450, videoWidth: 1920, videoHeight: 1080 });
  video.rect = { left: 0, top: 0, right: 800, bottom: 450, width: 800, height: 450 };
  const events = {};
  const window = { innerWidth: 1280, innerHeight: 720, addEventListener: (type, fn) => { events[type] = fn; }, removeEventListener() {} };
  const values = { [StorageKeys.VIDEO_CROP_ENABLED]: stored };
  window.top = top ? window : {};
  document.fullscreenElement = null;
  const chrome = { runtime: { id: "extension", onMessage: { addListener: (fn) => { message = fn; } } },
    storage: { local: { get: async () => ({ ...values }) }, onChanged: { addListener: (fn) => storageChanged.push(fn) } },
    i18n: { getMessage: () => "" } };
  const context = vm.createContext({ window, document, chrome, location: { hostname }, StorageKeys, Actions, Event,
    SenderCheck: { isFromBackground: (sender) => sender?.fromBackground === true },
    getComputedStyle: () => ({ objectFit }),
    ResizeObserver: createObserverClass(resizeObservers),
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; }, cancelAnimationFrame() {},
    setTimeout: (fn, ms) => { if (ms !== 250) timer = fn; return ms; }, clearTimeout: (id) => { if (id !== 250) timer = null; }, performance: { now: () => 0 }, setInterval: () => 1, clearInterval() {} });
  vm.runInContext(coreSource, context);
  vm.runInContext(placeSource, context);
  vm.runInContext(chipSource, context);
  vm.runInContext(source, context);
  await settle();
  const env = { document, video, values,
    async pageshow(persisted = true) { events.pageshow?.({ persisted }); await settle(); }, hosts, resizeObservers, storageChanged,
    flush() { for (let i = 0; i < 10 && frames.length; i++) frames.splice(0).forEach((fn) => fn()); },
    send(data, sender = { fromBackground: true }, action = Actions.APPLY_VIDEO_CROP_CS) { message({ action, data }, sender); },
    hover(x = 100, y = 100) { document.dispatch("pointermove", { clientX: x, clientY: y }); env.flush(); },
    /** 予約中の「チップを消す」タイマーを進める（予約が無ければ何も起きない）。 */
    elapse() { const fn = timer; timer = null; fn?.(); },
    get chip() { return hosts[0]?.shadow.children[0]; },
    prop: (name) => [video.style.getPropertyValue(name), video.style.getPropertyPriority(name)],
    click(button) { button.dispatch("click", { preventDefault() {}, stopPropagation() {} }); },
    button: (index) => env.chip.children[index] };
  return env;
};

/** 範囲の指定を始め、ドラッグで囲んで「確定」する（x 200→600, y 112.5→337.5 は、動画の中央 1/2）。 */
const selectHalf = (env) => {
  env.hover();
  env.click(env.button(2));
  const frame = env.hosts[0].shadow.children.find((child) => child !== env.chip);
  const layer = frame.querySelector(".__cpa-gc-layer");
  const event = (x, y) => ({ clientX: x, clientY: y, button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {} });
  layer.dispatch("pointerdown", event(200, 112.5));
  layer.dispatch("pointermove", event(600, 337.5));
  layer.dispatch("pointerup", event(600, 337.5));
  env.click(frame.querySelector(".__cpa-gc-confirm"));
  env.flush();
};

/** 範囲の指定を始めて from から to へ引き、「確定」する。 */
const selectArea = (env, from, to) => {
  env.hover();
  env.click(env.button(2));
  const frame = env.hosts[0].shadow.children.find((child) => child !== env.chip);
  const layer = frame.querySelector(".__cpa-gc-layer");
  const event = ([x, y]) => ({ clientX: x, clientY: y, button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {} });
  layer.dispatch("pointerdown", event(from));
  layer.dispatch("pointermove", event(to));
  layer.dispatch("pointerup", event(to));
  env.click(frame.querySelector(".__cpa-gc-confirm"));
  env.flush();
};

describe("object-fit: cover の映像", () => {
  const cover = async () => {
    const env = await load({ stored: true, objectFit: "cover" });
    Object.assign(env.video, { videoWidth: 1000, videoHeight: 1000 });
    return env;
  };

  const applied = (env) => [Math.round(Number(env.prop("scale")[0]) * 100) / 100, env.prop("translate")[0].split(" ").map((v) => Math.round(parseFloat(v)) + 0)];

  it("枠の左上 1/4 を囲むと、はみ出しを含めた映像の表示矩形で拡大する", async () => {
    const env = await cover();
    selectArea(env, [0, 0], [400, 225]);
    assert.deepEqual(applied(env), [2, [400, 225]]);
  });

  it("枠の外まで引いても、範囲は見えている映像に収まる", async () => {
    const env = await cover();
    selectArea(env, [400, 225], [900, 600]);
    assert.deepEqual(applied(env), [2, [-400, -225]]);
  });
});

describe("入れ直しに備えた退避の記録", () => {
  const MARK = "--cpa-own";

  it("当てている間だけ、元の値と当てた値を属性に持つ", async () => {
    const env = await load({ stored: true });
    env.video.style.setProperty("scale", "1.5", "");
    selectHalf(env);
    assert.deepEqual(JSON.parse(env.prop(MARK)[0]).scale, ["1.5", "", "2", "important"]);
    env.send({ enabled: false });
    assert.deepEqual([env.prop("scale"), env.prop(MARK)[0]], [["1.5", ""], ""]);
  });

  it("サイトが書き換えた値は、当て直すときに元の値として取り直す", async () => {
    const env = await load({ stored: true });
    selectHalf(env);
    env.video.style.setProperty("scale", "3", "");
    for (const observer of env.resizeObservers) observer.callback([{ target: env.video }]);
    env.flush();
    assert.deepEqual([env.prop("scale"), JSON.parse(env.prop(MARK)[0]).scale], [["2", "important"], ["3", "", "2", "important"]]);
    env.send({ enabled: false });
    assert.deepEqual(env.prop("scale"), ["3", ""]);
  });
});

describe("起動条件", () => {
  it("YouTube 本体の top frame では何も始めない（専用の content script が担当する）", async () => {
    const env = await load({ stored: true, hostname: "www.youtube.com" });
    env.hover();
    assert.deepEqual([env.hosts.length, env.storageChanged.length], [0, 0]);
  });

  it("YouTube の埋め込み iframe では動く", async () => {
    const env = await load({ stored: true, hostname: "www.youtube.com", top: false });
    env.hover();
    assert.equal(env.hosts.length, 1);
  });

  it("設定が OFF のままなら、ポインターを置いてもチップを作らない", async () => {
    const env = await load({ stored: false });
    env.hover();
    assert.equal(env.hosts.length, 0);
  });
});

describe("有効化の切り替え", () => {
  it("保存された設定が ON なら、動画にポインターを置くとチップが出る", async () => {
    const env = await load({ stored: true });
    env.hover();
    assert.deepEqual([env.chip.style.getPropertyValue("display"), env.chip.style.getPropertyValue("right")], ["flex", "488px"]);
  });

  it("モーダルの背後の動画にはチップを出さない", async () => {
    const env = await load({ stored: true, modals: [{ contains: () => false }] });
    env.hover();
    assert.equal(env.hosts.length, 0);
  });

  it("チップの上でポインターを動かしている間は消えず、離れてから消える", async () => {
    const env = await load({ stored: true });
    env.hover();
    env.chip.dispatch("pointerenter", {});
    env.hover(120, 20);
    env.elapse();
    assert.equal(env.chip.style.getPropertyValue("display"), "flex");
    env.chip.dispatch("pointerleave", {});
    env.elapse();
    assert.equal(env.chip.style.getPropertyValue("display"), "none");
  });

  it("動画の外へ動かすと、時間を待たずに消える", async () => {
    const env = await load({ stored: true });
    env.hover();
    env.hover(900, 100);
    assert.equal(env.chip.style.getPropertyValue("display"), "none");
  });

  it("全画面の切り替えで置き場所が変わったら、離れた通知が無くても消える", async () => {
    const env = await load({ stored: true });
    env.hover();
    env.chip.dispatch("pointerenter", {});
    env.document.fullscreenElement = env.document.body;
    env.document.dispatch("fullscreenchange", {});
    env.elapse();
    assert.equal(env.chip.style.getPropertyValue("display"), "none");
  });

  it("background の通知で ON/OFF でき、OFF でチップのホストを撤去する", async () => {
    const env = await load({ stored: false });
    env.send({ enabled: true });
    env.hover();
    assert.equal(env.hosts[0].isConnected, true);
    env.send({ enabled: false });
    assert.equal(env.hosts[0].isConnected, false);
  });

  it("background 以外の送信元・真偽値でない値・別の action は無視する", async () => {
    const env = await load({ stored: false });
    env.send({ enabled: true }, { fromBackground: false });
    env.send({ enabled: "true" });
    env.send({ enabled: true }, { fromBackground: true }, Actions.APPLY_VIDEO_TOOLS_CS);
    env.hover();
    assert.equal(env.hosts.length, 0);
  });
});

describe("範囲の確定から映像への適用", () => {
  const HALF_STYLE = [["2", "important"], ["0px 0px", "important"]];
  const styleOf = (env) => [env.prop("scale"), env.prop("translate")];

  it("囲んで確定すると、映像へ拡大・移動を important で当てる", async () => {
    const env = await load({ stored: true });
    selectHalf(env);
    assert.deepEqual(styleOf(env), HALF_STYLE);
  });

  it("元の inline 値は、削除したときに元へ戻る", async () => {
    const env = await load({ stored: true });
    env.video.style.setProperty("scale", "1.1", "");
    selectHalf(env);
    env.hover();
    env.click(env.button(3));
    assert.deepEqual([env.prop("scale"), env.prop("translate")], [["1.1", ""], ["", ""]]);
  });

  it("OFF にすると映像を元に戻し、ON に戻すと保持している範囲を当て直して監視も張り直す", async () => {
    const env = await load({ stored: true });
    selectHalf(env);
    env.send({ enabled: false });
    assert.deepEqual(env.prop("scale"), ["", ""]);
    env.send({ enabled: true });
    assert.deepEqual(styleOf(env), HALF_STYLE);
    const observed = env.resizeObservers.at(-1);
    assert.equal(observed.connected && observed.targets.some((entry) => entry.target === env.video), true);
  });

  it("「拡大: OFF」にすると映像を戻し、範囲は残す", async () => {
    const env = await load({ stored: true });
    selectHalf(env);
    env.hover();
    env.click(env.button(1));
    assert.deepEqual([env.prop("scale"), env.button(1).getAttribute("aria-pressed")], [["", ""], "false"]);
  });
});

describe("bfcache からの復帰", () => {
  it("通知を受けた後でも設定を読み直し、OFF になっていればチップを撤去する", async () => {
    const env = await load({ stored: false });
    env.send({ enabled: true });
    env.hover();
    env.values[StorageKeys.VIDEO_CROP_ENABLED] = false;
    await env.pageshow(false);
    assert.equal(env.hosts[0].isConnected, true);
    await env.pageshow();
    assert.equal(env.hosts[0].isConnected, false);
  });
});

describe("拡大中の動画のチップ", () => {
  it("拡大で広がった見かけの矩形ではなく、変形前の枠に合わせて置く", async () => {
    const env = await load({ stored: true });
    selectHalf(env);
    Object.assign(env.video, { offsetLeft: 0, offsetTop: 0,
      offsetParent: { clientLeft: 0, clientTop: 0, scrollLeft: 0, scrollTop: 0, getBoundingClientRect: () => ({ left: 0, top: 0 }) } });
    env.video.rect = { left: -400, top: -225, right: 1200, bottom: 675, width: 1600, height: 900 };
    env.hover();
    assert.deepEqual([env.chip.style.getPropertyValue("right"), env.chip.style.getPropertyValue("top")], ["488px", "8px"]);
  });
});
