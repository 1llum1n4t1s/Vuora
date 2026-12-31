"use strict";
// early-framework.js の setup（style 注入・storage 取得と通知の合流・context 失効時の撤去）。
// storage と chrome.runtime.id だけを差し替えた vm で、onEvaluate に渡る値と pre クラスを確かめる。
// DOM の復帰イベント（visibilitychange / focus / pageshow）での撤去は early-orphan.test.js が見る。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../src/content/early-framework.js"), "utf8");
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(name) { this.values.add(name); }
  remove(name) { this.values.delete(name); }
  contains(name) { return this.values.has(name); }
}

/** get は呼び出しごとに保留し、テストが任意の順で解決・失敗させる。 */
const setupFramework = () => {
  const root = { classList: new FakeClassList(), children: [], appendChild(el) { this.children.push(el); } };
  const document = {
    documentElement: root,
    getElementById: (id) => root.children.find((el) => el.id === id) ?? null,
    createElement: () => ({ id: "", textContent: "" }),
    addEventListener() {}, removeEventListener() {},
  };
  const pageshows = new Set();
  const window = { document, addEventListener: (type, fn) => { if (type === "pageshow") pageshows.add(fn); },
    removeEventListener: (type, fn) => { if (type === "pageshow") pageshows.delete(fn); } };
  window.window = window;
  const gets = [];
  const changeListeners = [];
  window.chrome = {
    runtime: { id: "test-extension" },
    storage: {
      local: { get: (keys) => new Promise((resolve, reject) => { gets.push({ keys, resolve, reject }); }) },
      onChanged: { addListener: (fn) => changeListeners.push(fn) },
    },
  };
  const context = vm.createContext(window);
  vm.runInContext(source, context);
  return {
    root, window, gets,
    evaluated: [],
    run(config) {
      this.evaluated.length = 0;
      window.__cpaEarlyFramework.setup({ onEvaluate: (stored) => this.evaluated.push({ ...stored }), ...config });
    },
    pageshow(persisted = true) { for (const fn of [...pageshows]) fn({ type: "pageshow", persisted }); },
    changed(changes, area = "local") { for (const fn of changeListeners) fn(changes, area); },
  };
};

describe("early-framework setup", () => {
  describe("読み込み", () => {
    it("a second load in the same world keeps the first setup", () => {
      const h = setupFramework();
      const first = h.window.__cpaEarlyFramework;
      vm.runInContext(source, vm.createContext(h.window));
      assert.equal(h.window.__cpaEarlyFramework, first);
    });
  });

  describe("style 注入", () => {
    it("a new style id is prepended once", () => {
      const h = setupFramework();
      h.run({ styleId: "early-style", cssText: ".a{display:none}", storageKeys: ["k"] });
      h.run({ styleId: "early-style", cssText: ".a{display:none}", storageKeys: ["k"] });
      assert.deepStrictEqual(h.root.children, [{ id: "early-style", textContent: ".a{display:none}" }]);
    });

    it("no css text injects nothing", () => {
      const h = setupFramework();
      h.run({ styleId: "early-style", storageKeys: ["k"] });
      assert.deepStrictEqual(h.root.children, []);
    });
  });

  describe("初期取得", () => {
    it("stored values reach onEvaluate", async () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a", "b"] });
      const requested = h.gets.map((g) => g.keys);
      h.gets[0].resolve({ a: 1, b: 2 });
      await settle();
      assert.deepStrictEqual({ requested, evaluated: h.evaluated }, { requested: [["a", "b"]], evaluated: [{ a: 1, b: 2 }] });
    });

    it("a failed read evaluates with no values", async () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a"] });
      h.gets[0].reject(new Error("storage down"));
      await settle();
      assert.deepStrictEqual(h.evaluated, [{}]);
    });

    it("nothing is evaluated before the first read settles", () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a"] });
      assert.deepStrictEqual(h.evaluated, []);
    });
  });

  describe("storage.onChanged", () => {
    it("a change in another area is ignored", async () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a"] });
      h.changed({ a: { newValue: 1 } }, "sync");
      assert.deepStrictEqual({ evaluated: h.evaluated, reads: h.gets.length }, { evaluated: [], reads: 1 });
    });

    it("a change to untouched keys is ignored", () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a"] });
      h.changed({ other: { newValue: 1 } });
      assert.deepStrictEqual({ evaluated: h.evaluated, reads: h.gets.length }, { evaluated: [], reads: 1 });
    });

    it("a change to every key evaluates at once without another read", () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a", "b"] });
      h.changed({ a: { newValue: 1 }, b: { newValue: 2 } });
      assert.deepStrictEqual({ evaluated: h.evaluated, reads: h.gets.length }, { evaluated: [{ a: 1, b: 2 }], reads: 1 });
    });

    it("a change to one key evaluates at once and reads the rest", () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a", "b"] });
      h.changed({ a: { newValue: 1 } });
      assert.deepStrictEqual({ evaluated: h.evaluated, reads: h.gets.length }, { evaluated: [{ a: 1 }], reads: 2 });
    });

    it("a notified value wins over the read result", async () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a", "b"] });
      h.changed({ a: { newValue: "new" } });
      h.gets[1].resolve({ a: "old", b: 2 });
      await settle();
      assert.deepStrictEqual(h.evaluated, [{ a: "new" }, { a: "new", b: 2 }]);
    });

    it("a deletion notice is kept as undefined", async () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a", "b"] });
      h.changed({ a: { oldValue: true } });
      h.gets[1].resolve({ a: true, b: 2 });
      await settle();
      assert.deepStrictEqual(h.evaluated, [{ a: undefined }, { a: undefined, b: 2 }]);
    });

    it("a read that started before a change is discarded", async () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a"] });
      h.changed({ a: { newValue: "new" } });
      h.gets[0].resolve({ a: "stale" });
      await settle();
      assert.deepStrictEqual(h.evaluated, [{ a: "new" }]);
    });

    it("a failed read that started before a change is discarded", async () => {
      const h = setupFramework();
      h.run({ storageKeys: ["a"] });
      h.changed({ a: { newValue: "new" } });
      h.gets[0].reject(new Error("storage down"));
      await settle();
      assert.deepStrictEqual(h.evaluated, [{ a: "new" }]);
    });
  });

  // 凍結中に変わった値は通知されない（Firefox の bfcache）。後の通知の追い読みで最新の保存値に追いつくか。
  describe("通知されなかった変更の追い読み", () => {
    const start = async (saved) => {
      const h = setupFramework();
      h.run({ storageKeys: ["master", "feature"], preClasses: ["pre"], onEvaluate: (stored) => {
        if (stored.master && stored.feature) h.root.classList.add("pre"); else h.root.classList.remove("pre");
      } });
      h.gets[0].resolve({ ...saved });
      await settle();
      return h;
    };

    it("凍結中にマスターが ON になった後、個別機能を切り替えてもクラスが外れない", async () => {
      const h = await start({ master: true, feature: false });
      h.changed({ master: { newValue: false } });
      h.gets[1].resolve({ master: false, feature: false });
      await settle();
      // ここで凍結中にマスターが ON（通知なし）。
      h.changed({ feature: { newValue: true } });
      h.gets[2].resolve({ master: true, feature: true });
      await settle();
      assert.equal(h.root.classList.contains("pre"), true);
    });

    it("凍結中に OFF になった機能のクラスは、マスターだけ ON にしても追い読みの後に残らない", async () => {
      const h = await start({ master: false, feature: false });
      h.changed({ feature: { newValue: true } });
      h.gets[1].resolve({ master: false, feature: true });
      await settle();
      // ここで凍結中に機能が OFF（通知なし）。
      h.changed({ master: { newValue: true } });
      h.gets[2].resolve({ master: true, feature: false });
      await settle();
      assert.equal(h.root.classList.contains("pre"), false);
    });
  });

  describe("context 失効", () => {
    it("a change after the context is gone removes the pre classes and evaluates with no values", () => {
      const h = setupFramework();
      h.run({ preClasses: ["pre-a", "pre-b"], storageKeys: ["a"] });
      h.root.classList.add("pre-a");
      h.root.classList.add("pre-b");
      h.window.chrome.runtime.id = undefined;
      h.changed({ a: { newValue: 1 } });
      assert.deepStrictEqual({ evaluated: h.evaluated, classes: [...h.root.classList.values] }, { evaluated: [{}], classes: [] });
    });

    it("a read that settles after the context is gone removes the pre classes", async () => {
      const h = setupFramework();
      h.run({ preClasses: ["pre-a"], storageKeys: ["a"] });
      h.root.classList.add("pre-a");
      h.window.chrome.runtime.id = undefined;
      h.gets[0].resolve({ a: 1 });
      await settle();
      assert.deepStrictEqual({ evaluated: h.evaluated, classes: [...h.root.classList.values] }, { evaluated: [{}], classes: [] });
    });
  });
});

describe("early-framework: bfcache からの復帰", () => {
  it("pre クラスが付いていれば、通知を受けた後でも読み直し、変わったときだけ評価する", async () => {
    const h = setupFramework();
    const evaluated = [];
    h.run({ storageKeys: ["a"], preClasses: ["pre"], onEvaluate: (stored) => {
      evaluated.push({ ...stored });
      if (stored.a) h.root.classList.add("pre"); else h.root.classList.remove("pre");
    } });
    h.gets[0].resolve({ a: false });
    await settle();
    h.pageshow();
    assert.equal(h.gets.length, 1);
    h.changed({ a: { newValue: true } });
    evaluated.length = 0;
    h.pageshow(false);
    h.pageshow();
    assert.equal(h.gets.length, 2);
    h.gets[1].resolve({ a: true });
    await settle();
    h.pageshow();
    h.gets[2].reject(new Error("storage down"));
    await settle();
    h.pageshow();
    h.gets[3].resolve({ a: false });
    await settle();
    assert.deepStrictEqual([evaluated, h.root.classList.contains("pre")], [[{ a: false }], false]);
  });
});
