"use strict";
// video-rotate.js（動画の 90 度回転の content script）を vm で動かし、inline style の適用・復元と対象の選び方を確かめる。
// 倍率の計算式（VideoRotate の純粋関数）は actions-video.test.js が見る。
// 判定: 残す。元の inline 値の退避と復元、対象動画の選別、送信元の検証は、本番ソースを vm で動かす層でしか証明できない。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { VideoRotate, Actions, StorageKeys } = require("./_load-actions");

const script = new vm.Script(fs.readFileSync(path.join(__dirname, "../src/content/video-rotate.js"), "utf8"));

const makeVideo = ({ width = 1280, height = 720, playing = true, inline = {} } = {}) => {
  const values = new Map(Object.entries(inline).map(([k, v]) => [k, [v, "important"]]));
  const attrs = new Set();
  const listeners = {};
  return { nodeType: 1, tagName: "VIDEO", isConnected: true, offsetWidth: width, offsetHeight: height,
    videoWidth: 1920, videoHeight: 1080, paused: !playing, ended: false, readyState: 4, values,
    getBoundingClientRect: () => ({ width, height, top: 0, left: 0, bottom: height, right: width }),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    hasAttribute: (name) => attrs.has(name),
    // ゲーム画面拡大の目印と通知（付け外しの直後に、同期で通知する）。
    hold(on) { if (on) attrs.add("data-cpa-game-crop"); else attrs.delete("data-cpa-game-crop"); listeners["__cpa-game-crop-hold"]?.(); },
    style: { getPropertyValue: (k) => values.get(k)?.[0] ?? "", getPropertyPriority: (k) => values.get(k)?.[1] ?? "",
      setProperty: (k, v, p) => values.set(k, [v, p]), removeProperty: (k) => values.delete(k) } };
};

const fixture = (videos, { enabled = true } = {}) => {
  let message;
  let changed;
  const events = {};
  const chrome = { runtime: { id: "extension", onMessage: { addListener: (fn) => { message = fn; } } },
    storage: { local: { get: () => new Promise(() => {}) }, onChanged: { addListener: (fn) => { changed = fn; } } } };
  const document = { getElementsByTagName: () => videos };
  const win = { innerWidth: 1280, innerHeight: 720, addEventListener: (name, fn) => { events[name] = fn; } };
  const context = vm.createContext({ window: win,
    document, chrome, VideoRotate, Actions, StorageKeys,
    SenderCheck: { isFromBackground: (sender) => sender?.fromBackground === true } });
  script.runInContext(context);
  const send = (data, sender = { fromBackground: true }, action = Actions.APPLY_VIDEO_ROTATE_CS) => message({ action, data }, sender);
  if (enabled) send({ enabled: true });
  return {
    send,
    change(newValue) { changed({ [StorageKeys.VIDEO_ROTATE_ENABLED]: { newValue } }, "local"); },
    pagehide(persisted = false) { events.pagehide({ persisted }); },
    // 操作チップ（video-adjust-core.js）が呼ぶ、同じ isolated world の公開口。
    rotate: (op, video) => win.__cpaVideoRotate.rotate(op, video),
    angle: (video) => win.__cpaVideoRotate.angle(video),
  };
};

const styleOf = (video) => ({ rotate: video.values.get("rotate"), scale: video.values.get("scale") });

describe("動画の回転（video-rotate.js）", () => {
  it("再生中の動画を右へ回すと、rotate と枠に収める scale を inline !important で当てる", () => {
    const video = makeVideo();
    fixture([video]).rotate("right");
    assert.deepStrictEqual(styleOf(video), { rotate: ["90deg", "important"], scale: ["0.5625", "important"] });
  });

  it("180 度は scale を当てない", () => {
    const video = makeVideo();
    const f = fixture([video]);
    f.rotate("right");
    f.rotate("right");
    assert.deepStrictEqual(styleOf(video), { rotate: ["180deg", "important"], scale: undefined });
  });

  it("左へ回すと 270 度になる", () => {
    const video = makeVideo();
    fixture([video]).rotate("left");
    assert.equal(video.values.get("rotate")[0], "270deg");
  });

  it("4 回右へ回すと元の inline 値（無ければプロパティごと）へ戻る", () => {
    const video = makeVideo({ inline: { rotate: "5deg" } });
    const f = fixture([video]);
    for (let i = 0; i < 4; i++) f.rotate("right");
    assert.deepStrictEqual(styleOf(video), { rotate: ["5deg", "important"], scale: undefined });
  });

  it("reset で元に戻す", () => {
    const video = makeVideo();
    const f = fixture([video]);
    f.rotate("right");
    f.rotate("reset");
    assert.deepStrictEqual(styleOf(video), { rotate: undefined, scale: undefined });
  });

  it("別の機能が scale を上書きしていたら、元へ戻すときにその値を残す", () => {
    const video = makeVideo();
    const f = fixture([video]);
    f.rotate("right");
    video.values.set("scale", ["2", "important"]);
    f.rotate("reset");
    assert.deepStrictEqual(styleOf(video), { rotate: undefined, scale: ["2", "important"] });
  });

  it("再生中の動画があれば、停止中の動画には触れない", () => {
    const playing = makeVideo();
    const paused = makeVideo({ playing: false });
    fixture([paused, playing]).rotate("right");
    assert.deepStrictEqual([playing.values.has("rotate"), paused.values.has("rotate")], [true, false]);
  });

  it("再生中の動画が無いときは、表示領域の 25% 以上ある最大の動画を回す", () => {
    const large = makeVideo({ playing: false });
    const small = makeVideo({ playing: false, width: 320, height: 180 });
    fixture([small, large]).rotate("right");
    assert.deepStrictEqual([large.values.has("rotate"), small.values.has("rotate")], [true, false]);
  });

  it("小さな停止中の動画だけなら何もしない", () => {
    const small = makeVideo({ playing: false, width: 320, height: 180 });
    fixture([small]).rotate("right");
    assert.equal(small.values.has("rotate"), false);
  });

  it("設定が OFF の間は回さない", () => {
    const video = makeVideo();
    fixture([video], { enabled: false }).rotate("right");
    assert.equal(video.values.has("rotate"), false);
  });

  it("保存した設定の変更で有効になり、OFF にすると元に戻す", () => {
    const video = makeVideo();
    const f = fixture([video], { enabled: false });
    f.change(true);
    f.rotate("right");
    assert.deepStrictEqual([video.values.get("rotate")[0], f.angle(video)], ["90deg", 90]);
    f.change(false);
    assert.deepStrictEqual([video.values.has("rotate"), f.angle(video)], [false, 0]);
  });

  it("background 以外の送信元・別のアクション・真偽値でない値では有効にしない", () => {
    const video = makeVideo();
    const f = fixture([video], { enabled: false });
    f.send({ enabled: true }, { fromBackground: false });
    f.send({ enabled: true }, { fromBackground: true }, "other");
    f.send({ enabled: "true" });
    f.rotate("right");
    assert.equal(video.values.has("rotate"), false);
  });

  it("動画を指定すると、再生中かどうかに関係なくその動画だけを回し、戻す", () => {
    const playing = makeVideo();
    const paused = makeVideo({ playing: false });
    const f = fixture([playing, paused]);
    f.rotate("right", paused);
    f.rotate("right", playing);
    f.rotate("reset", paused);
    assert.deepStrictEqual([playing.values.has("rotate"), paused.values.has("rotate")], [true, false]);
  });

  it("未知の操作は無視する", () => {
    const video = makeVideo();
    fixture([video]).rotate("up");
    assert.equal(video.values.has("rotate"), false);
  });

  it("ページ破棄の遷移で元へ戻し、bfcache 凍結では触れない", () => {
    const video = makeVideo();
    const f = fixture([video]);
    f.rotate("right");
    f.pagehide(true);
    assert.equal(video.values.has("rotate"), true);
    f.pagehide(false);
    assert.equal(video.values.has("rotate"), false);
  });

  describe("ゲーム画面拡大との重なり", () => {
    it("拡大が始まると回転を外し、終わると当て直す", () => {
      const video = makeVideo();
      fixture([video]).rotate("right");
      video.hold(true);
      assert.deepStrictEqual(styleOf(video), { rotate: undefined, scale: undefined });
      video.hold(false);
      assert.deepStrictEqual(styleOf(video), { rotate: ["90deg", "important"], scale: ["0.5625", "important"] });
    });

    it("拡大中の動画へ回す操作は、角度を覚えるだけで書き込まず、拡大が終わると反映する", () => {
      const video = makeVideo();
      const f = fixture([video]);
      video.hold(true);
      f.rotate("right");
      assert.deepStrictEqual(styleOf(video), { rotate: undefined, scale: undefined });
      video.hold(false);
      assert.deepStrictEqual(styleOf(video), { rotate: ["90deg", "important"], scale: ["0.5625", "important"] });
    });

    it("拡大中は拡大した範囲の中心を軸に transform で回し、拡大が終わると rotate / scale へ戻す", () => {
      const video = makeVideo();
      const f = fixture([video]);
      video.values.set("scale", ["2", "important"]);
      video.values.set("clip-path", ["inset(0px 640px 360px 0px)", "important"]);
      video.hold(true);
      f.rotate("right");
      assert.deepStrictEqual(video.values.get("transform"),
        ["translate(320px, 180px) rotate(90deg) scale(0.5625) translate(-320px, -180px)", "important"]);
      assert.equal(video.values.get("rotate"), undefined);
      video.values.delete("scale");
      video.values.delete("clip-path");
      video.hold(false);
      assert.deepStrictEqual({ ...styleOf(video), transform: video.values.get("transform") },
        { rotate: ["90deg", "important"], scale: ["0.5625", "important"], transform: undefined });
    });

    it("範囲の指定中（拡大の値が無い）は回さない", () => {
      const video = makeVideo();
      const f = fixture([video]);
      video.hold(true);
      f.rotate("right");
      assert.equal(video.values.has("transform"), false);
    });

    it("拡大の値を元の値と取り違えず、元に戻すと scale を残さない", () => {
      const video = makeVideo();
      const f = fixture([video]);
      video.hold(true);
      video.values.set("scale", ["2", "important"]);
      f.rotate("right");
      video.values.delete("scale");
      video.hold(false);
      f.rotate("reset");
      assert.deepStrictEqual(styleOf(video), { rotate: undefined, scale: undefined });
    });
  });
});
