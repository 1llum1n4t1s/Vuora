"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { FakeElement, createDocument, createObserverClass } = require("./_fake-dom");
const { Actions, StorageKeys: K, VideoGamma, VideoRotate } = require("./_load-actions");

const read = (name) => fs.readFileSync(path.join(__dirname, "../src/content", name), "utf8");
const sources = ["youtube-player-overlay.js", "video-adjust-core.js", "youtube-video-adjust.js"].map(read);
const settle = () => new Promise((resolve) => setImmediate(resolve));

const load = async ({ stored = {}, save = async () => ({ ok: true }) } = {}) => {
  const document = createDocument();
  const player = new FakeElement("div");
  player.className = "html5-video-player";
  player.id = "movie_player";
  player.rect = { left: 0, top: 100, right: 1000, bottom: 700, width: 1000, height: 600 };
  const area = new FakeElement("div");
  area.className = "ytp-chrome-bottom";
  area.rect = { left: 0, top: 400, right: 1000, bottom: 440, width: 1000, height: 40 };
  player.append(area);
  document.body.append(player);
  const rotated = [], previews = [], messages = [], listeners = [];
  const window = { addEventListener() {},
    __cpaVideoRotate: { rotate: (op, video) => rotated.push([op, video]) }, __cpaVideoGamma: { preview: (value) => previews.push(value) } };
  const context = vm.createContext({
    window, document, location: { pathname: "/watch" }, Actions, StorageKeys: K, VideoGamma, VideoRotate,
    chrome: { runtime: { id: "id", sendMessage: async (message) => { messages.push(message); return save(message); } }, i18n: { getMessage: (key) => key },
      storage: { local: { get: async () => stored }, onChanged: { addListener: (fn) => listeners.push(fn) } } },
    CustomEvent: class { constructor(type) { this.type = type; } },
    MutationObserver: createObserverClass([]), ResizeObserver: createObserverClass([]),
    requestAnimationFrame: () => 1, cancelAnimationFrame() {}, setInterval: () => 1, clearInterval() {},
  });
  for (const source of sources) vm.runInContext(source, context);
  await settle();
  const section = (name) => area.querySelector(`.__cpa-adjust-${name}`);
  return { section, rotated, previews, messages, player, document,
    slider: () => section("gamma").querySelector("input"), reset: () => section("gamma").querySelector("button"),
    change: (changes) => listeners.forEach((fn) => fn(Object.fromEntries(Object.entries(changes).map(([k, newValue]) => [k, { newValue }])), "local")) };
};
const event = (extra = {}) => ({ isTrusted: true, preventDefault() {}, stopPropagation() {}, ...extra });
const BRIGHT = 160;

describe("オーバーレイへの出し入れ", () => {
  for (const [title, stored, expected] of [
    ["どちらも OFF なら出さない", {}, [false, false]],
    ["ガンマだけ ON", { [K.VIDEO_GAMMA_ENABLED]: true }, [true, false]],
    ["回転だけ ON", { [K.VIDEO_ROTATE_ENABLED]: true }, [false, true]],
  ]) {
    it(title, async () => {
      const env = await load({ stored });
      assert.deepEqual([env.section("gamma") !== null, env.section("rotate") !== null], expected);
    });
  }

  it("開いたまま設定を切り替えると追従する", async () => {
    const env = await load();
    env.change({ [K.VIDEO_GAMMA_ENABLED]: true, [K.VIDEO_ROTATE_ENABLED]: true });
    assert.deepEqual([env.section("gamma") !== null, env.section("rotate") !== null], [true, true]);
    env.change({ [K.VIDEO_GAMMA_ENABLED]: false, [K.VIDEO_ROTATE_ENABLED]: false });
    assert.deepEqual([env.section("gamma"), env.section("rotate")], [null, null]);
  });
});

describe("ガンマの操作", () => {
  const stored = { [K.VIDEO_GAMMA_ENABLED]: true, [K.VIDEO_GAMMA_VALUE]: 1 };
  const value = VideoGamma.sliderToValue(BRIGHT);

  it("動かしている間は試すだけで、離したときに保存する", async () => {
    const env = await load({ stored });
    env.slider().value = String(BRIGHT);
    env.slider().dispatch("input", event());
    assert.deepEqual([env.previews, env.messages.length], [[value], 0]);
    env.slider().dispatch("change", event());
    await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(env.messages)), [{ action: Actions.VIDEO_GAMMA_SET_VALUE, data: { value } }]);
    assert.equal(env.reset().textContent, value.toFixed(2));
  });

  it("保存に失敗したら、保存済みの値へ戻す", async () => {
    const env = await load({ stored, save: async () => ({ ok: false }) });
    env.slider().value = String(BRIGHT);
    env.slider().dispatch("change", event());
    await settle();
    assert.deepEqual([env.reset().textContent, env.previews], ["1.00", [value, 1]]);
  });

  it("値のボタンで 1.0 に戻す", async () => {
    const env = await load({ stored: { ...stored, [K.VIDEO_GAMMA_VALUE]: 0.5 } });
    assert.equal(env.reset().textContent, "0.50");
    env.reset().dispatch("click", event());
    await settle();
    assert.deepEqual([env.messages[0].data.value, env.reset().textContent], [1, "1.00"]);
  });

  it("ページの JS が作ったイベントでは保存しない", async () => {
    const env = await load({ stored });
    env.slider().dispatch("change", event({ isTrusted: false }));
    env.reset().dispatch("click", event({ isTrusted: false }));
    await settle();
    assert.equal(env.messages.length, 0);
  });

  it("別のタブで変わった値を表示へ反映し、操作中は上書きしない", async () => {
    const env = await load({ stored });
    env.change({ [K.VIDEO_GAMMA_VALUE]: 2 });
    assert.equal(env.reset().textContent, "2.00");
    env.slider().blur = () => {};
    env.slider().dispatch("pointerdown", event());
    env.change({ [K.VIDEO_GAMMA_VALUE]: 0.5 });
    assert.equal(env.reset().textContent, "2.00");
  });
});

describe("回転の操作", () => {
  it("左へ・右へ・元に戻すを公開口へ渡す", async () => {
    const env = await load({ stored: { [K.VIDEO_ROTATE_ENABLED]: true } });
    for (const button of env.section("rotate").querySelectorAll("button")) button.dispatch("click", event());
    assert.deepEqual(env.rotated, [["left", null], ["right", null], ["reset", null]]);
  });

  it("別の動画が再生中でも、自分のプレーヤーの本編の動画を渡す", async () => {
    const env = await load({ stored: { [K.VIDEO_ROTATE_ENABLED]: true } });
    const preview = new FakeElement("video");
    env.document.body.prepend(preview);
    const video = new FakeElement("video");
    video.className = "html5-main-video";
    env.player.append(video);
    env.section("rotate").querySelectorAll("button")[0].dispatch("click", event());
    assert.equal(env.rotated[0][1], video);
  });

  it("操作欄がプレーヤーの外にあっても、プレーヤーの動画を渡す", async () => {
    const env = await load({ stored: { [K.VIDEO_ROTATE_ENABLED]: true } });
    const video = new FakeElement("video");
    env.player.append(video);
    const section = env.section("rotate");
    env.document.body.append(section);
    section.querySelectorAll("button")[0].dispatch("click", event());
    assert.equal(env.rotated[0][1], video);
  });

  it("チップ上の dblclick・キー・ポインター操作は動画へ伝えない", async () => {
    const env = await load({ stored: { [K.VIDEO_ROTATE_ENABLED]: true } });
    const stopped = [];
    const types = ["dblclick", "keydown", "keyup", "pointerdown"];
    for (const type of types) env.section("rotate").dispatch(type, { stopPropagation: () => stopped.push(type) });
    assert.deepEqual(stopped, types);
  });
});
