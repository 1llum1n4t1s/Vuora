"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const G = require("./_load-actions");

const K = G.StorageKeys;
const LENS_ID = G.Loupe.LENS_ID;
const source = fs.readFileSync(path.join(__dirname, "../src/content/loupe.js"), "utf8");
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };

const BASE64_ABC = "YWJj";

class FakeElement {
  constructor() {
    const style = {};
    const priorities = new Map();
    Object.defineProperties(style, {
      setProperty: { value: (name, value, priority = "") => { style[name] = value; priorities.set(name, priority); } },
      getPropertyValue: { value: (name) => style[name] ?? "" },
      getPropertyPriority: { value: (name) => priorities.get(name) ?? "" },
      removeProperty: { value: (name) => { delete style[name]; priorities.delete(name); } },
    });
    this.style = style; this.children = []; this.id = ""; this.className = ""; this.attributes = {}; this.textContent = ""; this.parent = null; this.shadow = null; }
  attachShadow() { this.shadow = new FakeElement(); return this.shadow; }
  get isConnected() { let top = this; while (top.parent) top = top.parent; return top.isBody === true; }
  appendChild(child) { child.remove(); child.parent = this; this.children.push(child); return child; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
}

/**
 * ブラウザの代わりに、sendMessage（保留して手動で応答）・タイマー・rAF・リスナー表を持つ環境を組み立てる。
 * 起動時の初期評価（readSettingsAndApply）まで済ませて返す。
 */
const loadLoupe = async ({ stored = { [K.LOUPE_ENABLED]: true }, hidden = false, orphan = false, storageFails = false, popover = null, leftover = false } = {}) => {
  const storage = { ...stored };
  const writes = [];
  const body = new FakeElement();
  body.isBody = true;
  const documentListeners = new Map();
  const windowListeners = new Map();
  const observers = [];
  const captures = [];
  const timers = new Map();
  const frames = new Map();
  const blobs = [];
  const revoked = [];
  const warnings = [];
  const fetched = [];
  const hooks = {};
  let timerId = 0;
  let reads = 0;
  let onChanged;
  const messageListeners = [];
  const document = {
    hidden, body, documentElement: new FakeElement(),
    createElement: () => Object.assign(new FakeElement(), popover && {
      showPopover() { popover.calls.push("show"); if (popover.fails) throw new Error("NotSupportedError"); },
      hidePopover() { popover.calls.push("hide"); },
    }),
    getElementById: (id) => body.children.find((c) => c.id === id) ?? null,
    addEventListener(type, fn) { documentListeners.set(type, fn); },
    removeEventListener(type) { documentListeners.delete(type); },
  };
  const window = {
    innerWidth: 1000, innerHeight: 800,
    addEventListener(type, fn) { windowListeners.set(type, fn); },
    removeEventListener(type) { windowListeners.delete(type); },
  };
  window.top = window;
  const runtime = {
    id: orphan ? undefined : "test-extension",
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    sendMessage: () => new Promise((resolve, reject) => { captures.push({ resolve, reject }); }),
  };
  const clock = { now: 1000 };
  const context = vm.createContext({
    Date: { now: () => clock.now },
    window, document, console: { ...console, warn: (...args) => warnings.push(args) },
    Loupe: G.Loupe, StorageKeys: K, Actions: G.Actions,
    SenderCheck: { isFromBackground: (sender) => sender?.fromBackground === true },
    MutationObserver: class { constructor(fn) { this.fn = fn; observers.push(this); this.connected = false; } observe(target) { this.target = target; this.connected = true; } disconnect() { this.connected = false; } },
    requestAnimationFrame: (fn) => { const id = ++timerId; frames.set(id, fn); return id; },
    cancelAnimationFrame: (id) => { frames.delete(id); },
    setTimeout: (fn, ms) => { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    URL: {
      createObjectURL: (blob) => { blobs.push(blob); hooks.afterBlob?.(); return `blob:${blobs.length}`; },
      revokeObjectURL: (url) => { revoked.push(url); },
    },
    Blob, TextEncoder, atob, Uint8Array, decodeURIComponent,
    fetch: async (url) => { fetched.push(url); return { blob: async () => new Blob(["fetched"], { type: "image/png" }) }; },
    chrome: {
      runtime,
      storage: {
        local: {
          get: async (keys) => {
            reads++;
            if (storageFails) throw new Error("storage down");
            return Object.fromEntries(keys.filter((key) => key in storage).map((key) => [key, storage[key]]));
          },
          set: async (patch) => { writes.push({ ...patch }); Object.assign(storage, patch); },
        },
        onChanged: { addListener: (fn) => { onChanged = fn; } },
      },
    },
  });
  const old = leftover ? body.appendChild(Object.assign(new FakeElement(), { id: LENS_ID })) : null;
  vm.runInContext(source, context);
  await settle();
  const h = {
    old, clock,
    document, window, runtime, storage, writes, body, captures, blobs, revoked, warnings, fetched, observers, hooks,
    documentListeners, windowListeners, timers, frames,
    reads: () => reads,
    lens: () => body.children[0] ?? null,
    surface: () => body.children[0]?.shadow.children[1],
    badge: () => body.children[0]?.shadow.children[1].children[1],
    /** 保留中の最初の capture に応答する。 */
    respond: (index, response) => captures[index].resolve(response),
    runTimers: async () => { const due = [...timers.entries()]; timers.clear(); for (const [, timer] of due) timer.fn(); await settle(); },
    runFrames: () => { const due = [...frames.entries()]; frames.clear(); for (const [, fn] of due) fn(); },
    change: async (changes, area = "local") => { onChanged(changes, area); await settle(); },
    message: async (req, sender) => { for (const fn of messageListeners) fn(req, sender); await settle(); },
    set: async (patch) => { Object.assign(storage, patch); await h.change(Object.fromEntries(Object.keys(patch).map((k) => [k, {}]))); },
  };
  return h;
};

const okCapture = (dataUrl = `data:image/jpeg;base64,${BASE64_ABC}`) => ({ ok: true, dataUrl });

describe("loupe.css の host", () => {
  it("clip-path を持たず、border-radius で円形にする", () => {
    const css = fs.readFileSync(path.join(__dirname, "../src/content/loupe.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(css, /clip-path/);
    assert.match(css, /border-radius:\s*50%/);
  });
});

describe("readSettingsAndApply", () => {
  describe("起動時の判定", () => {
    it("a disabled loupe builds no lens", async () => {
      const h = await loadLoupe({ stored: { [K.LOUPE_ENABLED]: false } });
      assert.deepStrictEqual({ lens: h.lens(), captures: h.captures.length }, { lens: null, captures: 0 });
    });

    it("an enabled loupe builds a lens with the default size and zoom", async () => {
      const h = await loadLoupe();
      assert.deepStrictEqual(
        { id: h.lens().id, width: h.lens().style.width, height: h.lens().style.height, badge: h.badge().textContent, captures: h.captures.length },
        { id: LENS_ID, width: "220px", height: "220px", badge: "2.5×", captures: 1 },
      );
    });

    it("a stored zoom and size are applied", async () => {
      const h = await loadLoupe({ stored: { [K.LOUPE_ENABLED]: true, [K.LOUPE_ZOOM]: 4, [K.LOUPE_SIZE]: 300 } });
      assert.deepStrictEqual({ width: h.lens().style.width, badge: h.badge().textContent }, { width: "300px", badge: "4×" });
    });

    it("an invalid zoom and an oversized lens fall back to the allowed values", async () => {
      const h = await loadLoupe({ stored: { [K.LOUPE_ENABLED]: true, [K.LOUPE_ZOOM]: 7, [K.LOUPE_SIZE]: 5000 } });
      assert.deepStrictEqual({ width: h.lens().style.width, badge: h.badge().textContent }, { width: "1000px", badge: "2.5×" });
    });

    it("a hidden document builds no lens", async () => {
      const h = await loadLoupe({ hidden: true });
      assert.equal(h.lens(), null);
    });

    it("an orphaned content script builds no lens", async () => {
      const h = await loadLoupe({ orphan: true });
      assert.equal(h.lens(), null);
    });

    it("a storage failure leaves the loupe off without throwing", async () => {
      const h = await loadLoupe({ storageFails: true });
      assert.equal(h.lens(), null);
    });

    it("the lens shows a loading tint until the first capture arrives", async () => {
      const h = await loadLoupe();
      assert.deepStrictEqual(
        { image: h.surface().style.backgroundImage, color: h.surface().style.backgroundColor },
        { image: "none", color: "rgba(0,0,0,0.2)" },
      );
    });
  });

  describe("通知による再評価", () => {
    it("a storage change in another area is ignored", async () => {
      const h = await loadLoupe();
      h.storage[K.LOUPE_ENABLED] = false;
      await h.change({ [K.LOUPE_ENABLED]: {} }, "sync");
      assert.notEqual(h.lens(), null);
    });

    it("a change to an unrelated key is ignored", async () => {
      const h = await loadLoupe();
      h.storage[K.LOUPE_ENABLED] = false;
      await h.change({ unrelated: {} });
      assert.notEqual(h.lens(), null);
    });

    it("turning the loupe off removes the lens, the listeners and the observer", async () => {
      const h = await loadLoupe();
      h.respond(0, okCapture());
      await settle();
      await h.set({ [K.LOUPE_ENABLED]: false });
      assert.deepStrictEqual(
        { lens: h.lens(), mousemove: h.documentListeners.has("mousemove"), click: h.documentListeners.has("click"),
          scroll: h.windowListeners.has("scroll"), resize: h.windowListeners.has("resize"), observing: h.observers[0].connected },
        { lens: null, mousemove: false, click: false, scroll: false, resize: false, observing: false },
      );
    });

    it("a message from the background re-reads the settings", async () => {
      const h = await loadLoupe({ stored: { [K.LOUPE_ENABLED]: false } });
      h.storage[K.LOUPE_ENABLED] = true;
      await h.message({ action: G.Actions.APPLY_LOUPE_CS }, { fromBackground: true });
      assert.notEqual(h.lens(), null);
    });

    it("a message from anywhere else is ignored", async () => {
      const h = await loadLoupe({ stored: { [K.LOUPE_ENABLED]: false } });
      h.storage[K.LOUPE_ENABLED] = true;
      await h.message({ action: G.Actions.APPLY_LOUPE_CS }, { fromBackground: false });
      assert.equal(h.lens(), null);
    });

    it("a message with another action is ignored", async () => {
      const h = await loadLoupe({ stored: { [K.LOUPE_ENABLED]: false } });
      h.storage[K.LOUPE_ENABLED] = true;
      await h.message({ action: "SOMETHING_ELSE" }, { fromBackground: true });
      assert.equal(h.lens(), null);
    });

    it("a zoom change on an active lens updates the badge and the image size without a second lens", async () => {
      const h = await loadLoupe();
      h.respond(0, okCapture());
      await settle();
      await h.set({ [K.LOUPE_ZOOM]: 4 });
      assert.deepStrictEqual(
        { lenses: h.body.children.length, badge: h.badge().textContent, size: h.surface().style.backgroundSize },
        { lenses: 1, badge: "4×", size: "4000px 3200px" },
      );
    });

    it("a size change on an active lens resizes it without a second lens", async () => {
      const h = await loadLoupe();
      h.respond(0, okCapture());
      await settle();
      await h.set({ [K.LOUPE_SIZE]: 400 });
      assert.deepStrictEqual({ lenses: h.body.children.length, width: h.lens().style.width }, { lenses: 1, width: "400px" });
    });
  });

  describe("設定読み取りの重なり", () => {
    it("notifications that arrive during a read are collapsed into one follow-up read", async () => {
      const h = await loadLoupe({ stored: { [K.LOUPE_ENABLED]: false } });
      const before = h.reads();
      h.change({ [K.LOUPE_ENABLED]: {} });
      h.change({ [K.LOUPE_ENABLED]: {} });
      h.change({ [K.LOUPE_ENABLED]: {} });
      await settle();
      await h.runTimers();
      assert.equal(h.reads() - before, 2);
    });
  });
});

describe("requestCaptureAndUpdate", () => {
  it("a successful capture becomes the lens background", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    assert.deepStrictEqual(
      { image: h.surface().style.backgroundImage, size: h.surface().style.backgroundSize },
      { image: 'url("blob:1")', size: "2500px 2000px" },
    );
  });

  it("a failed response keeps the loading tint and logs the reason", async () => {
    const h = await loadLoupe();
    h.respond(0, { ok: false, error: "quota" });
    await settle();
    assert.deepStrictEqual(
      { image: h.surface().style.backgroundImage, warnings: h.warnings },
      { image: "none", warnings: [["[Vuora] loupe capture failed:", "quota"]] },
    );
  });

  it("a rejected request keeps the lens and logs the exception", async () => {
    const h = await loadLoupe();
    const error = new Error("Extension context invalidated");
    h.captures[0].reject(error);
    await settle();
    assert.deepStrictEqual(
      { lens: h.lens() !== null, warnings: h.warnings },
      { lens: true, warnings: [["[Vuora] loupe capture exception:", error]] },
    );
  });

  it("a result that arrives after the loupe was turned off is dropped", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    h.windowListeners.get("scroll")();
    await h.runTimers();
    await h.set({ [K.LOUPE_ENABLED]: false });
    h.respond(1, okCapture());
    await settle();
    assert.deepStrictEqual({ blobs: h.blobs.length, lens: h.lens() }, { blobs: 1, lens: null });
  });

  it("a loupe turned off while the image is being converted revokes the new blob URL", async () => {
    const h = await loadLoupe();
    h.hooks.afterBlob = () => {
      h.document.hidden = true;
      h.documentListeners.get("visibilitychange")();
    };
    h.respond(0, okCapture());
    await settle();
    assert.deepStrictEqual({ revoked: h.revoked, lens: h.lens() }, { revoked: ["blob:1"], lens: null });
  });

  it("a result from a previous session does not reach the new lens", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    h.windowListeners.get("scroll")();
    await h.runTimers();
    await h.set({ [K.LOUPE_ENABLED]: false });
    await h.set({ [K.LOUPE_ENABLED]: true });
    h.respond(1, okCapture());
    await settle();
    assert.deepStrictEqual({ blobs: h.blobs.length, image: h.surface().style.backgroundImage }, { blobs: 1, image: "none" });
  });

  it("the next capture revokes the previous blob URL", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    h.windowListeners.get("scroll")();
    await h.runTimers();
    h.respond(1, okCapture());
    await settle();
    assert.deepStrictEqual({ revoked: h.revoked, image: h.surface().style.backgroundImage }, { revoked: ["blob:1"], image: 'url("blob:2")' });
  });

  it("turning the loupe off revokes the current blob URL", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    await h.set({ [K.LOUPE_ENABLED]: false });
    assert.deepStrictEqual(h.revoked, ["blob:1"]);
  });

  it("a recapture requested during a capture runs once after it finishes", async () => {
    const h = await loadLoupe();
    h.windowListeners.get("scroll")();
    await h.runTimers();
    assert.equal(h.captures.length, 1, "進行中は新しい要求を送らない");
    h.respond(0, okCapture());
    await settle();
    await h.runTimers();
    assert.equal(h.captures.length, 2);
  });

  it("an orphaned content script removes the lens instead of capturing", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    h.runtime.id = undefined;
    h.windowListeners.get("scroll")();
    await h.runTimers();
    assert.deepStrictEqual({ lens: h.lens(), captures: h.captures.length, mousemove: h.documentListeners.has("mousemove") }, { lens: null, captures: 1, mousemove: false });
  });
});

describe("dataUrlToBlobURL", () => {
  const capturedBlob = async (dataUrl) => {
    const h = await loadLoupe();
    h.respond(0, okCapture(dataUrl));
    await settle();
    return h;
  };

  it("a base64 jpeg", async () => {
    const h = await capturedBlob(`data:image/jpeg;base64,${BASE64_ABC}`);
    assert.deepStrictEqual({ type: h.blobs[0].type, text: await h.blobs[0].text() }, { type: "image/jpeg", text: "abc" });
  });

  it("an image mime that is not allowed (svg) is downgraded to octet-stream", async () => {
    const h = await capturedBlob(`data:image/svg+xml;base64,${BASE64_ABC}`);
    assert.equal(h.blobs[0].type, "application/octet-stream");
  });

  it("a percent-encoded payload without base64", async () => {
    const h = await capturedBlob("data:image/png,a%20b");
    assert.deepStrictEqual({ type: h.blobs[0].type, text: await h.blobs[0].text() }, { type: "image/png", text: "a b" });
  });

  it("a payload that atob rejects falls back to fetch", async () => {
    const h = await capturedBlob("data:image/jpeg;base64,***");
    assert.deepStrictEqual({ fetched: h.fetched, type: h.blobs[0].type }, { fetched: ["data:image/jpeg;base64,***"], type: "image/png" });
  });

  it("a string that is not a data URL falls back to fetch", async () => {
    const h = await capturedBlob("not-a-data-url");
    assert.deepStrictEqual({ fetched: h.fetched, type: h.blobs[0].type }, { fetched: ["not-a-data-url"], type: "image/png" });
  });
});

describe("入力と環境変化", () => {
  it("mouse moves in one frame schedule a single position update", async () => {
    const h = await loadLoupe();
    h.documentListeners.get("mousemove")({ clientX: 500, clientY: 400 });
    h.documentListeners.get("mousemove")({ clientX: 510, clientY: 410 });
    assert.equal(h.frames.size, 1);
  });

  it("the frame places the lens and its image at the last mouse position", async () => {
    const h = await loadLoupe();
    h.documentListeners.get("mousemove")({ clientX: 500, clientY: 400 });
    h.runFrames();
    const position = G.Loupe.computeLensPosition(500, 400, 220);
    const background = G.Loupe.computeBackgroundPosition(500, 400, 2.5, 110);
    assert.deepStrictEqual(
      { left: h.lens().style.left, top: h.lens().style.top, position: h.surface().style.backgroundPosition },
      { left: `${position.left}px`, top: `${position.top}px`, position: `${background.bgX}px ${background.bgY}px` },
    );
  });

  const moved = (h) => { h.documentListeners.get("mousemove")({ clientX: 500, clientY: 400 }); h.runFrames(); };
  const watched = (h) => h.observers.filter((observer) => observer.connected).map((observer) => observer.target);

  it("a replaced body gets the lens back, is watched and captured again", async () => {
    const h = await loadLoupe();
    const lens = h.lens();
    const before = h.timers.size;
    const next = new FakeElement();
    h.body.isBody = false;
    next.isBody = true;
    h.document.body = next;
    moved(h);
    moved(h);
    assert.ok(next.children.length === 1 && next.children[0] === lens);
    assert.ok(watched(h).length === 1 && watched(h)[0] === next);
    assert.deepStrictEqual([h.body.children.length, h.timers.size - before], [0, 1]);
  });

  it("a lens removed by the page comes back to the same body", async () => {
    const h = await loadLoupe();
    const lens = h.lens();
    lens.remove();
    moved(h);
    assert.ok(h.lens() === lens);
    assert.equal(watched(h).length, 1);
  });

  it("a move while the page has no body waits for the next one", async () => {
    const h = await loadLoupe();
    const lens = h.lens();
    lens.remove();
    h.document.body = null;
    moved(h);
    assert.equal(lens.isConnected, false);
    h.document.body = h.body;
    moved(h);
    assert.equal(lens.isConnected, true);
  });

  it("a left click turns the loupe off, stops the click and writes the setting back", async () => {
    const h = await loadLoupe();
    const event = { button: 0, detail: 1, isTrusted: true, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
    h.documentListeners.get("click")(event);
    await settle();
    assert.deepStrictEqual(
      { lens: h.lens(), prevented: event.prevented, stopped: event.stopped, writes: h.writes },
      { lens: null, prevented: true, stopped: true, writes: [{ [K.LOUPE_ENABLED]: false }] },
    );
  });

  it("a right click is left to the page", async () => {
    const h = await loadLoupe();
    const event = { button: 2, detail: 1, isTrusted: true, preventDefault() { throw new Error("must not prevent"); }, stopPropagation() { throw new Error("must not stop"); } };
    h.documentListeners.get("click")(event);
    assert.deepStrictEqual({ lens: h.lens() !== null, writes: h.writes }, { lens: true, writes: [] });
  });

  for (const [title, props] of [["a programmatic click()", { isTrusted: false, detail: 0 }], ["a keyboard click", { isTrusted: true, detail: 0 }]]) {
    it(`${title} is left to the page`, async () => {
      const h = await loadLoupe();
      h.documentListeners.get("click")({ button: 0, ...props, preventDefault() { throw new Error("must not prevent"); }, stopPropagation() { throw new Error("must not stop"); } });
      assert.deepStrictEqual({ lens: h.lens() !== null, writes: h.writes }, { lens: true, writes: [] });
    });
  }

  it("a lens left by the previous script is removed at startup", async () => {
    const h = await loadLoupe({ stored: { [K.LOUPE_ENABLED]: false }, leftover: true });
    assert.equal(h.old.isConnected, false);
  });

  it("the lens goes to the top layer and is shown again above a dialog or fullscreen opened later", async () => {
    const popover = { calls: [] };
    const h = await loadLoupe({ popover });
    const reshow = (event) => { h.clock.now += 1000; popover.calls.length = 0; h.documentListeners.get("toggle")(event); return [...popover.calls]; };
    assert.deepStrictEqual([h.lens().attributes.popover, popover.calls.includes("show")], ["manual", true]);
    assert.deepStrictEqual(
      [reshow({ target: {}, newState: "open" }), reshow({ target: h.lens(), newState: "open" }), reshow({ target: {}, newState: "closed" })],
      [["hide", "show"], [], []],
    );
    h.clock.now += 1000;
    popover.calls.length = 0;
    h.documentListeners.get("fullscreenchange")({ target: {} });
    assert.deepStrictEqual(popover.calls, ["hide", "show"]);
  });

  it("notices in a burst are raised once more after the minimum interval, and OFF drops that timer", async () => {
    const popover = { calls: [] };
    const h = await loadLoupe({ popover });
    h.respond(0, okCapture());
    await settle();
    const open = () => h.documentListeners.get("toggle")({ target: {}, newState: "open" });
    const shows = () => popover.calls.filter((c) => c === "show").length;
    popover.calls.length = 0;
    h.timers.clear();
    open();
    open();
    open();
    assert.deepStrictEqual([shows(), [...h.timers.values()].map((t) => t.ms)], [1, [250]]);
    h.clock.now += 250;
    await h.runTimers();
    assert.equal(shows(), 2);
    open();
    await h.set({ [K.LOUPE_ENABLED]: false });
    assert.deepStrictEqual([...h.timers.values()].map((t) => t.ms), []);
  });

  it("loupe.css hides a ::backdrop that the site gives to popovers", () => {
    const css = fs.readFileSync(path.join(__dirname, "../src/content/loupe.css"), "utf8");
    assert.match(css, /#__cpa-loupe-lens::backdrop\s*\{\s*display:\s*none\s*!important;/);
  });

  it("falls back to the plain lens when it cannot become a popover", async () => {
    const h = await loadLoupe({ popover: { calls: [], fails: true } });
    assert.deepStrictEqual([h.lens() !== null, h.lens().attributes.popover], [true, undefined]);
  });

  it("scrolls in a burst collapse into one debounced recapture", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    h.windowListeners.get("scroll")();
    h.windowListeners.get("scroll")();
    assert.deepStrictEqual([...h.timers.values()].map((t) => t.ms), [G.Loupe.RECAPTURE_DEBOUNCE_MS]);
  });

  it("a resize recaptures and recomputes the image size", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    h.window.innerWidth = 2000;
    h.windowListeners.get("resize")();
    assert.deepStrictEqual({ size: h.surface().style.backgroundSize, timers: h.timers.size }, { size: "5000px 2000px", timers: 1 });
  });

  it("a change among the body children schedules a recapture", async () => {
    const h = await loadLoupe();
    h.observers[0].fn();
    assert.equal(h.timers.size, 1);
  });

  it("hiding the tab removes the lens but keeps the stored setting", async () => {
    const h = await loadLoupe();
    h.document.hidden = true;
    await h.documentListeners.get("visibilitychange")();
    assert.deepStrictEqual({ lens: h.lens(), writes: h.writes }, { lens: null, writes: [] });
  });

  it("coming back to the tab restores the lens while the setting is on", async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    h.document.hidden = true;
    await h.documentListeners.get("visibilitychange")();
    h.document.hidden = false;
    await h.documentListeners.get("visibilitychange")();
    await settle();
    assert.notEqual(h.lens(), null);
  });

  it("a page hide that is not a bfcache freeze removes the lens and the visibility listener", async () => {
    const h = await loadLoupe();
    h.windowListeners.get("pagehide")({ persisted: false });
    assert.deepStrictEqual({ lens: h.lens(), visibility: h.documentListeners.has("visibilitychange") }, { lens: null, visibility: false });
  });

  it("a page hide into the bfcache keeps the lens", async () => {
    const h = await loadLoupe();
    h.windowListeners.get("pagehide")({ persisted: true });
    assert.deepStrictEqual({ lens: h.lens() !== null, visibility: h.documentListeners.has("visibilitychange") }, { lens: true, visibility: true });
  });
});

describe("再撮影にレンズ自身を写さない", () => {
  /** 初回の撮影を済ませ、レンズを画面内へ置いてから、スクロールで再撮影を始める。 */
  const recapturing = async () => {
    const h = await loadLoupe();
    h.respond(0, okCapture());
    await settle();
    h.documentListeners.get("mousemove")({ clientX: 500, clientY: 400 });
    h.runFrames();
    h.windowListeners.get("scroll")();
    await h.runTimers();
    return h;
  };
  const visibility = (h) => [h.lens().style.getPropertyValue("visibility"), h.lens().style.getPropertyPriority("visibility")];
  const paint = async (h) => { h.runFrames(); h.runFrames(); await settle(); };

  it("2 回の描画を待ってから送り、応答したら画像の変換より前に戻す", async () => {
    const h = await recapturing();
    assert.deepStrictEqual([visibility(h), h.captures.length], [["hidden", "important"], 1]);
    h.runFrames();
    await settle();
    assert.equal(h.captures.length, 1);
    h.runFrames();
    await settle();
    assert.deepStrictEqual([visibility(h), h.captures.length], [["hidden", "important"], 2]);
    let atConversion;
    h.hooks.afterBlob = () => { atConversion = visibility(h); };
    h.respond(1, okCapture());
    await settle();
    assert.deepStrictEqual([atConversion, visibility(h)], [["", ""], ["", ""]]);
  });

  it("初回は画面外でも隠して送り、応答したら戻す", async () => {
    const h = await loadLoupe();
    assert.deepStrictEqual([visibility(h), h.captures.length], [["hidden", "important"], 1]);
    h.documentListeners.get("mousemove")({ clientX: 500, clientY: 400 });
    h.runFrames();
    assert.deepStrictEqual(visibility(h), ["hidden", "important"]);
    h.respond(0, okCapture());
    await settle();
    assert.deepStrictEqual(visibility(h), ["", ""]);
  });

  it("描画の通知が来なくても、上限の時間で送る", async () => {
    const h = await recapturing();
    assert.deepStrictEqual([...h.timers.values()].map((timer) => timer.ms), [100]);
    await h.runTimers();
    assert.equal(h.captures.length, 2);
  });

  it("撮影が失敗しても戻す", async () => {
    const h = await recapturing();
    await paint(h);
    h.captures[1].reject(new Error("quota"));
    await settle();
    assert.deepStrictEqual(visibility(h), ["", ""]);
  });

  it("待っている間に OFF になったら送らない", async () => {
    const h = await recapturing();
    await h.set({ [K.LOUPE_ENABLED]: false });
    await paint(h);
    assert.deepStrictEqual([h.lens(), h.captures.length], [null, 1]);
  });
});
