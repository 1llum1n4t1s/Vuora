"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const scripts = ["crop-core", "video-place"].map((name) => new vm.Script(fs.readFileSync(path.join(__dirname, `../src/content/${name}.js`), "utf8")));

const load = (site = {}) => {
  const inline = new Map();
  const attrs = new Map();
  let now = 0;
  let frame = null;
  let timer = null;
  const listeners = new Map();
  const copies = [];
  const video = {
    offsetWidth: 800, offsetHeight: 450, isConnected: true, className: "", animations: [], hovered: null,
    getAnimations() { return this.animations; },
    closest() { return this.hovered; },
    getAttribute: (name) => attrs.get(name) ?? null, setAttribute: (name, value) => attrs.set(name, value), removeAttribute: (name) => attrs.delete(name),
    style: { getPropertyValue: (name) => inline.get(name)?.[0] ?? "", getPropertyPriority: (name) => inline.get(name)?.[1] ?? "",
      setProperty: (name, value, priority) => inline.set(name, [value, priority]), removeProperty: (name) => inline.delete(name) },
  };
  const observers = [];
  const context = vm.createContext({
    chrome: { runtime: { id: "extension" } },
    MutationObserver: class { constructor(fn) { this.fn = fn; observers.push(this); } observe(target) { this.target = target; } disconnect() { this.target = null; } },
    window: {}, performance: { now: () => now },
    document: { hidden: false, querySelectorAll: () => copies, addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener: (type) => listeners.delete(type) },
    getComputedStyle: () => ({ transform: "none", transformOrigin: "400px 225px", translate: "none", scale: "none", ...site,
      ...Object.fromEntries([...inline].map(([name, [value]]) => [name, value])), ...(site.drawn && { transform: site.drawn }) }),
    requestAnimationFrame: (fn) => { frame = fn; return 1; }, cancelAnimationFrame: () => { frame = null; },
    setTimeout: (fn) => { timer = fn; return 1; }, clearTimeout: () => { timer = null; },
  });
  for (const script of scripts) script.runInContext(context);
  return {
    video, site, inline, attrs, listeners, copies, place: context.__cpaVideoPlace,
    styleChanged() { for (const { fn, target } of observers) if (target) fn([{ target }]); },
    get scheduled() { return (frame ?? timer) !== null; },
    tick() { now += 1000; const fn = frame ?? timer; if (frame) frame = null; else timer = null; fn?.(); },
    style: () => Object.fromEntries([...inline].filter(([name]) => !name.startsWith("--cpa-")).map(([name, [value]]) => [name, value])),
  };
};

const CENTERED = "matrix(1, 0, 0, 1, -400, -225)";
const QUARTER = { scale: 2, clip: "inset(0px)", width: 400, height: 225, focusX: -200, focusY: -112.5 };

describe("サイトの配置と合わせた拡大・回転", () => {
  for (const [name, site, part, expected] of [
    ["中央寄せの黒帯除去", { transform: CENTERED }, ["fill", [1.5, 1.5]], { scale: "1.5", translate: "200px 112.5px" }],
    ["中央寄せの回転", { transform: CENTERED }, ["rotate", { angle: 90, scale: 0.5 }], { rotate: "90deg", scale: "0.5", translate: "-512.5px -25px" }],
    ["中央寄せの範囲拡大", { transform: CENTERED }, ["crop", () => QUARTER], { scale: "2", translate: "800px 450px", "clip-path": "inset(0px)" }],
    ["左右反転の黒帯除去", { transform: "matrix(-1, 0, 0, 1, 0, 0)" }, ["fill", [1.5, 1.5]], { scale: "1.5" }],
    ["個別プロパティの中央寄せ", { translate: "-50% -50%" }, ["crop", () => QUARTER], { scale: "2", translate: "calc(-50% + 400px) calc(-50% + 225px)", "clip-path": "inset(0px)" }],
    ["個別プロパティの反転", { scale: "-1 1" }, ["fill", [1.5, 1.5]], { scale: "-1.5 1.5" }],
    ["個別プロパティで回したサイトの動画", { rotate: "180deg", transform: "matrix(1, 0, 0, 1, 50, 0)" }, ["fill", [1.5, 1.5]], { scale: "1.5", translate: "25px 0px" }],
    ["左上が軸の黒帯除去", { transformOrigin: "0px 0px" }, ["fill", [1.5, 1.5]], { scale: "1.5", translate: "-200px -112.5px" }],
  ]) {
    it(name, () => {
      const env = load(site);
      env.place.set(env.video, ...part);
      assert.deepEqual(env.style(), expected);
      env.place.set(env.video, part[0], null);
      assert.deepEqual([env.style(), env.inline.size, env.listeners.size, env.scheduled], [{}, 0, 0, false]);
    });
  }

  it("反転した動画では、画面上の範囲を映像の座標へ直せるよう向きを渡す", () => {
    const env = load({ transform: "matrix(-1, 0, 0, 1, 0, 0)" });
    let box;
    env.place.set(env.video, "crop", (value) => { box = value; return QUARTER; });
    assert.deepEqual([box.flipX, box.flipY, env.style().translate], [true, false, "-400px 225px"]);
  });

  it("拡大中は黒帯除去を重ねず、やめると戻す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    env.place.set(env.video, "crop", () => QUARTER);
    assert.equal(env.style().scale, "2");
    env.place.set(env.video, "crop", null);
    assert.deepEqual(env.style(), { scale: "1.5" });
  });

  it("範囲の指定中は何も当てず、終わると戻す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    env.place.suspend(env.video, true);
    assert.deepEqual(env.style(), {});
    env.place.suspend(env.video, false);
    assert.deepEqual(env.style(), { scale: "1.5" });
  });
});

describe("当てている間のサイトの変化", () => {
  it("一時的な移動が終わると、ずれを残さない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    env.site.transform = "matrix(1, 0, 0, 1, 80, 0)";
    env.tick();
    assert.equal(env.style().translate, "-40px 0px");
    env.site.transform = "none";
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.5" });
  });

  it("ホバーで変わるサイトの倍率を読み直す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    env.site.scale = "1.1";
    env.video.hovered = env.video;
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.65" });
    env.site.scale = "none";
    env.video.hovered = null;
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.5" });
  });

  it("祖先の属性で変わるサイトの倍率を読み直す", () => {
    const env = load({ scale: "0.5" });
    const parent = { attributes: [{ name: "class", value: "small" }], parentElement: null };
    env.video.parentElement = parent;
    env.place.set(env.video, "fill", [1.5, 1.5]);
    env.site.scale = "none";
    parent.attributes = [];
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.5" });
  });

  it("きっかけが分からない変化も、しばらくすると読み直す", () => {
    const env = load({ scale: "0.5" });
    env.place.set(env.video, "fill", [1.5, 1.5]);
    env.site.scale = "none";
    env.tick();
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.5" });
  });

  it("サイトが元と同じ値を入れ直しても、補正を当て直す", () => {
    const env = load();
    env.inline.set("scale", ["1", ""]);
    env.place.set(env.video, "fill", [1.5, 1.5]);
    env.inline.set("scale", ["1", ""]);
    env.tick();
    assert.deepEqual(env.inline.get("scale"), ["1.5", "important"]);
  });

  it("複製された動画に残る前の倍率を重ねない", () => {
    const env = load();
    env.inline.set("scale", ["1.5", "important"]);
    env.inline.set("--cpa-own", [JSON.stringify({ scale: ["", "", "1.5", "important"] }), ""]);
    env.place.set(env.video, "fill", [1.5, 1.5]);
    assert.deepEqual(env.style(), { scale: "1.5" });
    env.place.set(env.video, "fill", null);
    assert.deepEqual(env.style(), {});
  });

  it("サイトが保存しておいた自分の古い値を戻しても、重ねず、OFF で残さない", () => {
    const env = load({ transform: CENTERED });
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const before = new Map(env.inline);
    Object.assign(env.video, { offsetWidth: 1200, offsetHeight: 800 });
    Object.assign(env.site, { transform: "matrix(1, 0, 0, 1, -600, -400)", transformOrigin: "600px 400px" });
    env.tick();
    assert.equal(env.style().translate, "300px 200px");
    for (const [name, value] of before) env.inline.set(name, value);
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.5", translate: "300px 200px" });
    for (const [name, value] of before) env.inline.set(name, value);
    env.place.set(env.video, "fill", null);
    assert.deepEqual(env.style(), {});
  });

  it("保存した style を戻す前にサイトが倍率を変えていても、元の値へ戻す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const before = new Map(env.inline);
    env.inline.set("scale", ["2", ""]);
    env.site.scale = "2";
    env.tick();
    for (const [name, value] of before) env.inline.set(name, value);
    env.site.scale = "none";
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.5" });
    env.place.set(env.video, "fill", null);
    assert.deepEqual(env.style(), {});
  });

  it("サイトの値が、前に当てた値と同じでもサイトの値として扱う", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    for (const value of ["2", "1.5"]) {
      env.inline.set("scale", [value, "important"]);
      env.tick();
    }
    assert.equal(env.style().scale, "2.25");
    env.place.set(env.video, "fill", null);
    assert.deepEqual(env.inline.get("scale"), ["1.5", "important"]);
  });

  it("補正を外した後にサイトが古い style を戻しても、もう一度の補正で重ねない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const before = new Map(env.inline);
    env.place.set(env.video, "fill", null);
    for (const [name, value] of before) env.inline.set(name, value);
    env.place.set(env.video, "fill", [1.5, 1.5]);
    assert.deepEqual(env.style(), { scale: "1.5" });
    env.place.set(env.video, "fill", null);
    assert.equal(env.inline.size, 0);
  });

  it("サイトが倍率だけを保存して戻しても、自分の値を重ねない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.333, 1.333]);
    env.inline.set("scale", ["1.2", ""]);
    env.site.scale = "1.2";
    env.tick();
    env.inline.set("scale", ["1.333", ""]);
    env.site.scale = "none";
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.333" });
    env.place.set(env.video, "fill", null);
    assert.deepEqual(env.style(), {});
  });

  it("補正を外した後にサイトが古い style を戻したら、すぐ外す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const before = new Map(env.inline);
    env.place.set(env.video, "fill", null);
    for (const [name, value] of before) env.inline.set(name, value);
    env.styleChanged();
    assert.equal(env.inline.size, 0);
  });

  const absorb = (env, transform) => {
    for (const prop of ["translate", "rotate", "scale"]) env.inline.set(prop, ["none", ""]);
    env.inline.set("transform", [transform, ""]);
  };

  const BAKED = "matrix(1.5, 0, 0, 1.5, 0, 50)";
  const absorbFill = (env) => {
    absorb(env, BAKED);
    env.site.transform = BAKED;
    env.tick();
  };

  it("アニメーションライブラリが補正を transform へ取り込んだら重ねず、外して当て直しても重ねない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    assert.deepEqual([env.style().scale, env.style().translate], ["none", "none"]);
    env.place.set(env.video, "fill", null);
    assert.equal(Number(env.style().scale).toFixed(3), "0.667");
    env.place.set(env.video, "fill", [1.5, 1.5]);
    assert.equal(env.style().scale, "none");
  });

  it("取り込まれた分をサイトが上書きして元の形に戻ったら、当て直す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    env.inline.set("transform", ["scale(1)", ""]);
    env.site.transform = "none";
    env.tick();
    env.tick();
    assert.equal(env.style().scale, "1.5");
    env.place.set(env.video, "fill", null);
    assert.equal(env.style().scale, "none");
  });

  it("取り込まれた後も、操作の判定に使う枠は元の大きさのまま", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const before = env.place.siteBox(env.video);
    absorbFill(env);
    const after = env.place.siteBox(env.video);
    assert.deepEqual([after.width, after.height], [before.width, before.height]);
  });

  it("取り込まれた後に回すと、取り込まれた倍率を除いて当てる", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    env.place.set(env.video, "fill", null);
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.75 });
    assert.deepEqual([env.style().rotate, env.style().scale], ["90deg", "0.5"]);
  });

  const CROPPED = "matrix(2, 0, 0, 2, 400, 225)";
  const absorbCrop = (env) => {
    env.place.set(env.video, "crop", () => QUARTER);
    absorb(env, CROPPED);
    env.site.transform = CROPPED;
    env.tick();
  };

  it("範囲拡大が取り込まれても、操作の判定に使う枠は元の場所のまま", () => {
    const env = load();
    absorbCrop(env);
    const { left, top, width, height } = env.place.siteBox(env.video);
    assert.deepEqual([left, top, width, height, env.style().scale], [0, 0, 800, 450, "none"]);
  });

  it("取り込まれた範囲拡大の倍率だけが消えたら、位置を重ねず倍率を当て直す", () => {
    const env = load();
    absorbCrop(env);
    const moved = "matrix(1, 0, 0, 1, 400, 225)";
    env.inline.set("transform", [moved, ""]);
    env.site.transform = moved;
    env.tick();
    env.tick();
    assert.deepEqual([env.style().scale, env.style().translate], ["2", "-400px -225px"]);
  });

  it("倍率 1 の範囲拡大が取り込まれても、移動を重ねない", () => {
    const env = load();
    env.place.set(env.video, "crop", () => ({ ...QUARTER, scale: 1 }));
    const moved = "matrix(1, 0, 0, 1, 200, 112.5)";
    absorb(env, moved);
    env.site.transform = moved;
    env.tick();
    env.tick();
    assert.deepEqual([env.style().scale, env.style().translate], ["none", "none"]);
  });

  const bake = (env, transform) => {
    absorb(env, transform);
    env.site.transform = transform;
    env.tick();
    env.tick();
  };

  for (const before of [0, 0.8, 1.2]) {
    it(`元の倍率が ${before} の動画をサイトが等倍へ動かしたら、補正を当て直す`, () => {
      const env = load({ transform: `matrix(${before}, 0, 0, ${before}, 0, 0)` });
      env.place.set(env.video, "fill", [1.5, 1.5]);
      bake(env, "matrix(1, 0, 0, 1, 0, 0)");
      assert.equal(env.style().scale, "1.5");
    });
  }

  it("取り込まれた回転の倍率だけをサイトが書き換えたら、枠に収まる倍率を当て直す", () => {
    const env = load();
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    bake(env, "matrix(0, 1.05, -1.05, 0, 0, 0)");
    assert.deepEqual([env.style().rotate, env.style().scale], ["none", "0.5"]);
  });

  const shown = (env) => {
    const [, now] = /^matrix\(([^,]+)/.exec(env.site.transform);
    return Number(now) * Number(env.style().scale === "none" ? 1 : env.style().scale);
  };

  it("サイトの倍率が途中で止まりながら変わっても、見た目の倍率が跳ばない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const sizes = [1.5];
    for (const size of [1.5, 1.4, 1.3, 1.2, 1.1, 1, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5]) {
      bake(env, `matrix(${size}, 0, 0, ${size}, 0, 0)`);
      sizes.push(shown(env));
    }
    const jumps = sizes.slice(1).map((size, index) => Math.abs(size - sizes[index]));
    assert.ok(Math.max(...jumps) < 0.16, sizes.join());
    assert.ok(Math.abs(shown(env) - 1.5) < 0.001);
  });

  it("取り込まれた後にサイトが動かしたら、次の確認を待たずに合わせ直す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    const moving = "matrix(1.2, 0, 0, 1.2, 0, 0)";
    env.inline.set("transform", [moving, ""]);
    env.site.transform = moving;
    env.styleChanged();
    assert.ok(Math.abs(shown(env) - 1.5) < 0.001);
  });

  it("取り込まれた後に奥へ傾けても、縮んだ分を補正し直さない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    bake(env, "matrix3d(1.5, 0, 0, 0, 0, 0.75, 1.299, 0, 0, -0.866, 0.5, 0, 0, 0, 0, 1)");
    assert.equal(env.style().scale, "none");
  });

  it("取り込まれた後に傾けながら広げても、見た目の倍率が元へ戻らない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    bake(env, "matrix3d(0.9093, 0, -0.525, 0, 0, 1.05, 0, 0, 0.5, 0, 0.866, 0, 0, 0, 0, 1)");
    assert.ok(Math.abs(1.05 * Number(env.style().scale) - 1.5) < 0.001, env.style().scale);
  });

  it("取り込まれた範囲拡大をサイトが少しずつ戻る向きへ動かしても、移動を重ねない", () => {
    const env = load();
    env.place.set(env.video, "crop", () => QUARTER);
    for (const x of [400, 300, 190, 100, 20]) {
      bake(env, `matrix(2, 0, 0, 2, ${x}, 225)`);
      assert.equal(env.style().translate, "none", String(x));
    }
    bake(env, "matrix(2, 0, 0, 2, 0, 225)");
    assert.equal(env.style().translate, "400px 0px");
  });

  it("取り込まれた90度回転をサイトが途中で止めながら回しても、元の向きに戻るまで重ねない", () => {
    const env = load();
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    for (const angle of [117, 160, 234, 300, 351]) {
      const [cos, sin] = [Math.cos(angle * Math.PI / 180) / 2, Math.sin(angle * Math.PI / 180) / 2];
      bake(env, `matrix(${cos}, ${sin}, ${-sin}, ${cos}, 0, 0)`);
      assert.equal(env.style().rotate, "none", String(angle));
    }
    bake(env, "matrix(0.5, 0, 0, 0.5, 0, 0)");
    assert.equal(env.style().rotate, "90deg");
  });

  it("取り込まれた動画の複製に当てても、補正を重ねない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    const copy = load({ transform: env.site.transform });
    for (const [name, value] of env.inline) copy.inline.set(name, [...value]);
    copy.place.set(copy.video, "fill", [1.5, 1.5]);
    assert.equal(copy.style().scale, "none");
  });

  it("複製した直後にサイトが取り込んでも、補正を重ねない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const copy = load();
    for (const [name, value] of env.inline) copy.inline.set(name, [...value]);
    absorbFill(copy);
    copy.place.set(copy.video, "fill", [1.5, 1.5]);
    assert.equal(copy.style().scale, "none");
  });

  it("取り込まれた回転を倍率 0 で閉じて開いても、重ねて回さない", () => {
    const env = load();
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    bake(env, "matrix(0, 0.5, -0.5, 0, 0, 0)");
    bake(env, "matrix(0, 0, 0, 0, 0, 0)");
    assert.equal(env.style().rotate, "none");
  });

  it("取り込まれた範囲拡大をサイトが割合で大きく動かしても、移動を重ねない", () => {
    const env = load();
    env.place.set(env.video, "crop", () => QUARTER);
    bake(env, "matrix(2, 0, 0, 2, 400, 225)");
    env.inline.set("transform", ["translate(-100%, 0%) translate(400px, 225px) scale(2, 2)", ""]);
    env.site.transform = "matrix(2, 0, 0, 2, -400, 225)";
    const computed = env.site.transform;
    env.video.style.getPropertyValue = (name) => (name === "transform" ? "translate(-100%, 0%) translate(400px, 225px) scale(2, 2)" : env.inline.get(name)?.[0] ?? "");
    env.inline.set("transform", [computed, ""]);
    env.tick();
    env.tick();
    assert.equal(env.style().translate, "none");
  });

  it("取り込まれた後にサイトが倍率だけ書いても、補正を重ねない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    env.inline.set("scale", ["1.05", ""]);
    env.tick();
    assert.equal(env.style().scale, "1.05");
  });

  it("取り込まれた状態の style を戻されたら、今の設定ではなく保存時の補正を除いて当てる", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    const saved = [...env.inline].map(([name, value]) => [name, [...value]]);
    const baked = env.site.transform;
    env.inline.clear();
    env.site.transform = "none";
    env.tick();
    env.place.set(env.video, "fill", [1.2, 1.2]);
    env.inline.clear();
    for (const [name, value] of saved) env.inline.set(name, value);
    env.site.transform = baked;
    env.place.set(env.video, "fill", [1.2, 1.2]);
    assert.equal(env.style().scale, "0.8");
  });

  it("ライブラリが先に触っていた動画の複製は、取り込み済みとみなさない", () => {
    const env = load({ transform: "matrix(1, 0, 0, 1, 5, 0)" });
    for (const prop of ["translate", "rotate", "scale"]) env.inline.set(prop, ["none", ""]);
    env.inline.set("transform", ["matrix(1, 0, 0, 1, 5, 0)", ""]);
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    const copy = load();
    for (const [name, value] of env.inline) copy.inline.set(name, [...value]);
    copy.place.set(copy.video, "rotate", { angle: 90, scale: 0.5 });
    assert.deepEqual([copy.style().rotate, copy.style().scale], ["90deg", "0.5"]);
  });

  it("サイトの行列だけが動き続ける間は、止まるまで控えを書き直さない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const first = env.inline.get("--cpa-baked")[0];
    for (const size of [1.1, 1.2, 1.3]) {
      env.site.transform = `matrix(${size}, 0, 0, ${size}, 0, 0)`;
      env.tick();
      assert.equal(env.inline.get("--cpa-baked")[0], first);
    }
    env.tick();
    assert.notEqual(env.inline.get("--cpa-baked")[0], first);
  });

  it("控えに、サイトの属性セレクターに当たりうる語を入れない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    assert.match(env.inline.get("--cpa-baked")[0], /^[\d.,[\]-]+$/);
  });

  it("外した後に取り込まれた分が消えたら、打ち消しも消す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    env.place.set(env.video, "fill", null);
    env.inline.delete("transform");
    env.site.transform = "none";
    env.styleChanged();
    assert.equal(env.style().scale, "none");
    assert.equal(env.inline.has("--cpa-baked"), false);
    assert.deepEqual([env.scheduled, env.listeners.size], [false, 0]);
  });

  it("取り込まれた動画が位置だけ動く間は、配置を測り直さない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorb(env, "translate(5px, 0px) scale(1.5)");
    env.site.drawn = BAKED;
    env.tick();
    let reads = 0;
    Object.defineProperty(env.video, "offsetWidth", { get: () => { reads += 1; return 800; } });
    env.inline.set("transform", ["translate(9px, 0px) scale(1.5)", ""]);
    env.styleChanged();
    assert.equal(reads, 0);
    env.inline.set("transform", ["translate(9px, 0px) scale(1.4)", ""]);
    env.styleChanged();
    assert.ok(reads > 0);
  });

  for (const isOffFirst of [true, false]) {
    it(`取り込まれた動画を${isOffFirst ? "外してから DOM から外し" : "DOM から外してから外し"}、後で戻しても打ち消す`, () => {
      const env = load();
      env.place.set(env.video, "fill", [1.5, 1.5]);
      absorbFill(env);
      const detach = () => {
        env.video.isConnected = false;
        Object.assign(env.video, { offsetWidth: 0, offsetHeight: 0 });
      };
      if (!isOffFirst) detach();
      env.place.set(env.video, "fill", null);
      if (isOffFirst) detach();
      env.tick();
      env.tick();
      env.styleChanged();
      assert.equal(env.scheduled, true);
      Object.assign(env.video, { isConnected: true, offsetWidth: 800, offsetHeight: 450 });
      env.tick();
      assert.equal(Number(env.style().scale).toFixed(3), "0.667");
    });
  }

  it("何も変わらない間は控えを書き直さない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    env.tick();
    let writes = 0;
    const { setProperty, removeProperty } = env.video.style;
    env.video.style.setProperty = (...args) => { writes += args[0] === "--cpa-baked"; setProperty(...args); };
    env.video.style.removeProperty = (...args) => { writes += args[0] === "--cpa-baked"; removeProperty(...args); };
    env.tick();
    assert.equal(writes, 0);
  });

  it("サイトが transform を空にしたら、複製用の控えも消す", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    assert.ok(env.inline.has("--cpa-baked"));
    env.place.set(env.video, "fill", null);
    env.inline.delete("transform");
    env.styleChanged();
    assert.equal(env.inline.has("--cpa-baked"), false);
  });

  for (const text of ["{", "[]", '{"applied":{}}', "null", "[1,0,1,0,0,1,0,0,800,450,0,0,0,0,1.5,0,0]"]) {
    it(`壊れた控え ${text} は使わない`, () => {
      const env = load();
      env.inline.set("--cpa-baked", [text, ""]);
      env.place.set(env.video, "fill", [1.5, 1.5]);
      assert.equal(env.style().scale, "1.5");
    });
  }

  it("取り込まれた90度回転をサイトがさらに180度回しても、縦向きのままにする", () => {
    const env = load();
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    bake(env, "matrix(0, -0.5, 0.5, 0, 0, 0)");
    assert.deepEqual([env.style().rotate, env.style().scale], ["none", "none"]);
  });

  it("取り込まれた回転をサイトが左右反転しても、重ねて回さない", () => {
    const env = load();
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    bake(env, "matrix(0, -1, -0.5, 0, 0, 0)");
    assert.deepEqual([env.style().rotate, env.style().scale], ["none", "1 0.5"]);
  });

  it("中央寄せの範囲拡大が取り込まれた後に枠が広がったら、中央寄せも追従させる", () => {
    const env = load({ transform: CENTERED });
    env.place.set(env.video, "crop", ({ width, height }) => ({ ...QUARTER, focusX: width / 4, focusY: height / 4 }));
    bake(env, "matrix(2, 0, 0, 2, -800, -450)");
    env.video.offsetWidth = 1000;
    env.video.offsetHeight = 550;
    env.site.transformOrigin = "500px 275px";
    env.tick();
    assert.equal(env.style().translate, "-200px -100px");
    assert.deepEqual([env.place.siteBox(env.video).left, env.place.siteBox(env.video).top], [-500, -275]);
  });

  it("動いている途中に続けて当て直しても、止まるまで向きは決め直さない", () => {
    const env = load();
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    bake(env, "matrix(0, 0.5, -0.5, 0, 0, 0)");
    const moving = "matrix(0.5, 0, 0, 0.5, 0, 0)";
    env.inline.set("transform", [moving, ""]);
    env.site.transform = moving;
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    env.place.set(env.video, "rotate", { angle: 90, scale: 0.5 });
    assert.equal(env.style().rotate, "none");
    env.tick();
    assert.equal(env.style().rotate, "90deg");
  });

  it("サイトが transform を空にしたら、取り込みの記録を捨てて当て直す", () => {
    const env = load({ transform: "matrix(1.05, 0, 0, 1.05, 0, 0)" });
    env.place.set(env.video, "fill", [1.5, 1.5]);
    absorbFill(env);
    env.inline.delete("transform");
    env.site.transform = "none";
    env.tick();
    assert.equal(env.style().scale, "1.5");
  });

  it("補正を外した後に戻された倍率も、もう一度の補正で重ねない", () => {
    const env = load();
    env.place.set(env.video, "fill", [1.333, 1.333]);
    env.place.set(env.video, "fill", null);
    env.inline.set("scale", ["1.333", ""]);
    env.place.set(env.video, "fill", [1.333, 1.333]);
    assert.deepEqual(env.style(), { scale: "1.333" });
  });

  it("使わなくなった古い値が戻ってきたら外す", () => {
    const env = load({ transform: CENTERED });
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const before = new Map(env.inline);
    env.site.transform = "none";
    env.tick();
    for (const [name, value] of before) env.inline.set(name, value);
    env.tick();
    assert.deepEqual(env.style(), { scale: "1.5" });
  });

  it("補正が要らない複製に残った倍率も外す", () => {
    const env = load();
    const mark = () => {
      env.inline.set("scale", ["1.5", "important"]);
      env.inline.set("--cpa-own", [JSON.stringify({ scale: ["", "", "1.5", "important"] }), ""]);
    };
    mark();
    env.place.set(env.video, "fill", null);
    assert.deepEqual([env.style(), env.inline.size], [{}, 0]);
  });

  it("非表示の間は前の位置を保つ", () => {
    const env = load({ transform: CENTERED });
    env.place.set(env.video, "fill", [1.5, 1.5]);
    const before = env.style();
    Object.assign(env.video, { offsetWidth: 0, offsetHeight: 0 });
    Object.assign(env.site, { transform: "translate(-50%, -50%)", transformOrigin: "50% 50%" });
    env.tick();
    assert.deepEqual(env.style(), before);
  });

  it("戻っていく途中の値ではなく、行き先の値をサイトの値として使う", () => {
    const env = load({ scale: "1.4" });
    env.video.animations = [{ transitionProperty: "scale", effect: { getKeyframes: () => [{ scale: "1.5" }, { scale: "none" }] } }];
    env.place.set(env.video, "fill", [1.5, 1.5]);
    assert.deepEqual(env.style(), { scale: "1.5" });
  });
});
