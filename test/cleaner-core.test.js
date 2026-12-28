"use strict";

/**
 * src/lib/cleaner-core.js の CleanerCore.subscribeStored（cognitive complexity が高い）のテスト。
 * chrome.storage / chrome.runtime / Localizer は偽物（fake）に差し替え、content script と同じく
 * 分離した vm コンテキストでスクリプトを評価する。subscribe / subscribeBoolean は cccc 基準以下のため書かない。
 *
 * 再取得の有無は storage.local.get の回数ではなく、onStored に渡った値（何回目の読み取りの結果か）で確かめる。
 * serve() が保留中の get を「n 回目の読み取り」の印（{ read: n }）で解決するため、余分な読み取りも欠けた読み取りも applied に現れる。
 *
 * 実行: `bun test ./test/cleaner-core.test.js`
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "lib", "cleaner-core.js"), "utf8");
const KEYS = ["masterKey", "featuresKey"];

/** マイクロタスクを使い切る（実時間は待たない）。 */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/**
 * 新しい content script コンテキストを作り、cleaner-core.js を評価する。
 * storage.local.get は呼び出しごとに保留中の Promise を返し、テストが resolve / reject する（serve() でまとめて解決もできる）。
 */
const setup = ({ localizerReady, addListenerThrows = false, ...rest } = {}) => {
  // runtimeId に undefined を明示したときは「無効な context」として扱う（既定値で潰さない）
  const runtimeId = "runtimeId" in rest ? rest.runtimeId : "extension-id";
  const gets = [];
  const changeListeners = [];
  const messageListeners = [];
  const chrome = {
    runtime: {
      id: runtimeId,
      onMessage: { addListener: (listener) => messageListeners.push(listener) },
    },
    storage: {
      local: {
        get: (keys) => new Promise((resolve, reject) => {
          const call = {
            keys,
            answered: false,
            resolve: (value) => { call.answered = true; resolve(value); },
            reject: (error) => { call.answered = true; reject(error); },
          };
          gets.push(call);
        }),
      },
      onChanged: {
        addListener: (listener) => {
          if (addListenerThrows) throw new Error("addListener failed");
          changeListeners.push(listener);
        },
      },
    },
  };
  const windowListeners = [];
  const sandbox = {
    window: { addEventListener: (type, listener) => windowListeners.push({ type, listener }) },
    chrome,
    SenderCheck: { isFromBackground: (sender) => sender?.id === "background" },
  };
  if (localizerReady) sandbox.Localizer = { ready: localizerReady };
  const context = vm.createContext(sandbox);
  vm.runInContext(SOURCE, context);

  const applied = [];
  return {
    CleanerCore: () => context.CleanerCore,
    changed(changes) { for (const listener of changeListeners) listener(changes, "local"); },
    pageshow(persisted = true) { for (const l of windowListeners) if (l.type === "pageshow") l.listener({ persisted }); },
    chrome,
    gets,
    applied,
    messageListeners,
    subscribe(overrides = {}) {
      context.CleanerCore.subscribeStored({
        keys: KEYS,
        applyAction: "APPLY_TEST_CS",
        onStored: (stored) => applied.push(stored),
        ...overrides,
      });
    },
    /** 保留中の get を、n 回目の読み取りなら { read: n } で解決し、後追いの読み取りも同様に解決する。 */
    async serve() {
      for (let round = 0; round < 3; round++) {
        await settle();
        for (const call of gets.filter((candidate) => !candidate.answered)) call.resolve({ read: gets.indexOf(call) + 1 });
      }
      await settle();
    },
    /** storage.onChanged を発火する。 */
    change(changes, area = "local") {
      for (const listener of changeListeners) listener(changes, area);
    },
    /** background からのメッセージを送り、sendResponse に渡された値を返す。 */
    message(request, sender = { id: "background" }) {
      const responses = [];
      for (const listener of messageListeners) listener(request, sender, (value) => responses.push(JSON.parse(JSON.stringify(value))));
      return responses;
    },
  };
};

/** 購読して初回の読み込み（{}）まで済ませる。 */
const subscribed = async (overrides) => {
  const t = setup();
  t.subscribe(overrides);
  await settle();
  t.gets[0].resolve({});
  await settle();
  return t;
};

describe("CleanerCore.subscribeStored", () => {
  describe("初回の読み込み", () => {
    it("保存値を取得して onStored に渡す", async () => {
      const t = setup();
      t.subscribe();
      await settle();
      t.gets[0].resolve({ masterKey: true });
      await settle();
      assert.deepEqual(t.applied, [{ masterKey: true }]);
    });

    it("keys を storage.local.get に渡す", async () => {
      const t = setup();
      t.subscribe();
      await settle();
      assert.deepEqual(t.gets.map((call) => call.keys), [KEYS]);
    });

    it("拡張機能の context が無効なら取得せず、onStored も呼ばない", async () => {
      const t = setup({ runtimeId: undefined });
      t.subscribe();
      await t.serve();
      assert.deepEqual(t.applied, []);
    });

    it("取得中に context が無効になったら onStored を呼ばない", async () => {
      const t = setup();
      t.subscribe();
      await settle();
      t.chrome.runtime.id = undefined;
      t.gets[0].resolve({ masterKey: true });
      await settle();
      assert.deepEqual(t.applied, []);
    });

    it("表示言語の読み込みを待ってから取得する", async () => {
      let ready;
      const t = setup({ localizerReady: new Promise((resolve) => { ready = resolve; }) });
      t.subscribe();
      await t.serve();
      const beforeReady = [...t.applied];
      ready();
      await t.serve();
      assert.deepEqual({ beforeReady, afterReady: t.applied }, { beforeReady: [], afterReady: [{ read: 1 }] });
    });

    it("表示言語の読み込みが失敗しても取得を続ける", async () => {
      const t = setup({ localizerReady: Promise.reject(new Error("locale failed")) });
      t.subscribe();
      await t.serve();
      assert.deepEqual(t.applied, [{ read: 1 }]);
    });
  });

  describe("失敗からの回復", () => {
    it("取得が失敗しても例外にせず、次の通知で再試行する", async () => {
      const t = setup();
      t.subscribe();
      await settle();
      t.gets[0].reject(new Error("get failed"));
      await settle();
      t.change({ masterKey: {} });
      await settle();
      t.gets[1].resolve({ masterKey: true });
      await settle();
      assert.deepEqual(t.applied, [{ masterKey: true }]);
    });

    it("onStored が例外を投げても、次の通知で再試行する", async () => {
      const t = setup();
      let calls = 0;
      t.subscribe({ onStored: () => { calls++; if (calls === 1) throw new Error("apply failed"); } });
      await settle();
      t.gets[0].resolve({});
      await settle();
      t.change({ masterKey: {} });
      await settle();
      t.gets[1].resolve({});
      await settle();
      assert.equal(calls, 2);
    });
  });

  describe("並行する通知のまとめ", () => {
    it("取得中の通知は 1 回の後追いにまとめる", async () => {
      const t = setup();
      t.subscribe();
      await settle();
      t.change({ masterKey: {} });
      t.change({ featuresKey: {} });
      t.change({ masterKey: {} });
      await settle();
      // 取得中の通知は新しい取得を始めず、resolve で初めて後追いが 1 回だけ走る
      assert.equal(t.gets.length, 1);
      t.gets[0].resolve({ n: 1 });
      await t.serve();
      assert.equal(t.gets.length, 2);
      assert.deepEqual(t.applied, [{ n: 1 }, { read: 2 }]);
    });

    it("取得中に通知が無ければ後追いしない", async () => {
      const t = setup();
      t.subscribe();
      await settle();
      t.gets[0].resolve({});
      await t.serve();
      assert.deepEqual(t.applied, [{}]);
    });
  });

  describe("storage.onChanged", () => {
    it("keys のどれかが変わったら再取得する", async () => {
      const t = await subscribed();
      t.change({ featuresKey: {} });
      await t.serve();
      assert.deepEqual(t.applied, [{}, { read: 2 }]);
    });

    it("keys 以外が変わっても再取得しない", async () => {
      const t = await subscribed();
      t.change({ otherKey: {} });
      await t.serve();
      assert.deepEqual(t.applied, [{}]);
    });

    it("local 以外の領域の変化は無視する", async () => {
      const t = await subscribed();
      t.change({ masterKey: {} }, "sync");
      await t.serve();
      assert.deepEqual(t.applied, [{}]);
    });

    it("changeKeys を指定したら、その一部だけを契機にする（契機のキー）", async () => {
      const t = await subscribed({ changeKeys: ["featuresKey"] });
      t.change({ featuresKey: {} });
      await t.serve();
      assert.deepEqual(t.applied, [{}, { read: 2 }]);
    });

    it("changeKeys を指定したら、その一部だけを契機にする（契機でないキー）", async () => {
      const t = await subscribed({ changeKeys: ["featuresKey"] });
      t.change({ masterKey: {} });
      await t.serve();
      assert.deepEqual(t.applied, [{}]);
    });

    it("context が無効なら再取得しない", async () => {
      const t = await subscribed();
      t.chrome.runtime.id = undefined;
      t.change({ masterKey: {} });
      await t.serve();
      assert.deepEqual(t.applied, [{}]);
    });
  });

  describe("APPLY メッセージ", () => {
    it("background からの applyAction で再取得し、{ ok: true } を返す", async () => {
      const t = await subscribed();
      const responses = t.message({ action: "APPLY_TEST_CS" });
      await t.serve();
      assert.deepEqual({ applied: t.applied, responses }, { applied: [{}, { read: 2 }], responses: [{ ok: true }] });
    });

    it("別の action は無視する", async () => {
      const t = await subscribed();
      const responses = t.message({ action: "OTHER" });
      await t.serve();
      assert.deepEqual({ applied: t.applied, responses }, { applied: [{}], responses: [] });
    });

    it("request が undefined でも例外にしない", async () => {
      const t = await subscribed();
      const responses = t.message(undefined);
      await t.serve();
      assert.deepEqual({ applied: t.applied, responses }, { applied: [{}], responses: [] });
    });

    it("background 以外の送信元は無視する", async () => {
      const t = await subscribed();
      const responses = t.message({ action: "APPLY_TEST_CS" }, { id: "page" });
      await t.serve();
      assert.deepEqual({ applied: t.applied, responses }, { applied: [{}], responses: [] });
    });

    it("context が無効なら無視する", async () => {
      const t = await subscribed();
      t.chrome.runtime.id = undefined;
      const responses = t.message({ action: "APPLY_TEST_CS" });
      await t.serve();
      assert.deepEqual({ applied: t.applied, responses }, { applied: [{}], responses: [] });
    });

    it("sendResponse が例外を投げても再取得は行う", async () => {
      const t = await subscribed();
      for (const listener of t.messageListeners) {
        listener({ action: "APPLY_TEST_CS" }, { id: "background" }, () => { throw new Error("port closed"); });
      }
      await t.serve();
      assert.deepEqual(t.applied, [{}, { read: 2 }]);
    });
  });

  describe("リスナー登録の失敗", () => {
    it("storage.onChanged の登録が失敗しても、メッセージの購読と初回の読み込みは行う", async () => {
      const t = setup({ addListenerThrows: true });
      t.subscribe();
      await t.serve();
      assert.deepEqual({ applied: t.applied, messageListeners: t.messageListeners.length }, { applied: [{ read: 1 }], messageListeners: 1 });
    });
  });
});

describe("bfcache からの復帰", () => {
  it("subscribe: 通知を受けた後でも読み直し、変わったキーだけを通知する", async () => {
    const env = setup();
    const patches = [];
    env.CleanerCore().subscribe({ masterKey: "m", featuresKey: "f", applyAction: "A", mergeFeatures: (raw) => ({ ...raw }), onUpdate: (patch) => patches.push({ ...patch }) });
    await settle();
    env.gets[0].resolve({});
    await settle();
    env.changed({ m: { newValue: true }, f: { newValue: { a: true } } });
    patches.length = 0;
    env.pageshow(false);
    env.pageshow();
    await settle();
    assert.equal(env.gets.length, 2);
    env.gets[1].resolve({ m: false, f: { a: true } });
    await settle();
    env.pageshow();
    await settle();
    env.gets[2].reject(new Error("storage down"));
    await settle();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(patches)), [{ active: false }]);
  });

  it("subscribeBoolean: 読み直しの間に届いた通知を優先する", async () => {
    const env = setup();
    const values = [];
    env.CleanerCore().subscribeBoolean({ masterKey: "m", applyAction: "A", onUpdate: (value) => values.push(value) });
    await settle();
    env.gets[0].resolve({ m: true });
    await settle();
    env.changed({ m: { newValue: true } });
    env.pageshow();
    await settle();
    env.gets[1].resolve({ m: false });
    await settle();
    env.pageshow();
    await settle();
    env.changed({ m: { newValue: true } });
    env.gets[2].resolve({ m: false });
    await settle();
    assert.deepStrictEqual(values, [true, true, false, true]);
  });

  it("subscribeStored: 復帰で読み直し、前回と同じ保存値なら適用し直さない", async () => {
    const env = setup();
    env.subscribe();
    await settle();
    env.gets[0].resolve({ masterKey: true });
    await settle();
    env.pageshow(false);
    env.pageshow();
    await settle();
    assert.equal(env.gets.length, 2);
    env.gets[1].resolve({ masterKey: true });
    await settle();
    env.pageshow();
    await settle();
    env.gets[2].resolve({ masterKey: false });
    await settle();
    assert.deepStrictEqual(env.applied, [{ masterKey: true }, { masterKey: false }]);
  });
});

describe("CleanerCore.watchInvalidation", () => {
  const watched = () => {
    const targets = { document: new EventTarget(), window: new EventTarget() };
    const chrome = { runtime: { id: "extension-id" } };
    const context = vm.createContext({ ...targets, chrome });
    vm.runInContext(SOURCE, context);
    let cleanups = 0;
    const sync = context.CleanerCore.watchInvalidation(() => { cleanups++; });
    const fire = () => {
      targets.document.dispatchEvent(new Event("visibilitychange"));
      targets.window.dispatchEvent(new Event("focus"));
      targets.window.dispatchEvent(new Event("pageshow"));
    };
    return { chrome, sync, fire, cleanups: () => cleanups };
  };

  it("失効した後、ページへ戻ったときに 1 回だけ撤去する", () => {
    const w = watched();
    w.sync(true);
    w.fire();
    const alive = w.cleanups();
    w.chrome.runtime.id = undefined;
    w.fire();
    w.fire();
    assert.deepEqual([alive, w.cleanups()], [0, 1]);
  });

  it("使っていない間は監視しない", () => {
    const w = watched();
    w.sync(true);
    w.sync(false);
    w.chrome.runtime.id = undefined;
    w.fire();
    assert.equal(w.cleanups(), 0);
  });
});
