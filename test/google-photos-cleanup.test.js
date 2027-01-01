"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadContentScript, FakeNode, createFakeDocument } = require("./_content-harness");

class Node extends FakeNode {
  constructor(tag) { super(tag); this.handlers = {}; this.open = false; }
  append(...nodes) {
    super.append(...nodes.map((node) => {
      if (typeof node !== "string") return node;
      const text = new Node("#text");
      text.textContent = node;
      return text;
    }));
  }
  addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
  fire(type, event = {}) { for (const fn of this.handlers[type] ?? []) fn({ target: this, preventDefault() {}, ...event }); }
  focus() {}
  get style() { return this.styles ??= {}; }
  async decode() {}
  setPointerCapture() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 }; }
  showModal() { this.open = true; }
  close() { this.open = false; this.fire("close"); }
}

const DAY = new Date(2026, 0, 2, 12).getTime();
const photo = (key, extra = {}) => ({
  mediaKey: key, dedupKey: "d-" + key, thumb: "https://lh3.googleusercontent.com/" + key, width: 400, height: 300, takenAt: DAY,
  uploadedAt: 1, favorite: false, archived: false, video: false, fileName: "a.jpg", size: 10, spaceTaken: 10, owned: true, ...extra,
});
const picture = () => {
  const data = new Uint8ClampedArray(32 * 32 * 4);
  for (let i = 0; i < 1024; i++) data.fill(128 + 100 * Math.sin(i / 9) * Math.cos(i / 90), i * 4, i * 4 + 3);
  return data;
};
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };

class BusyError extends Error {}
class StoppedError extends Error { constructor(sent) { super("stopped"); this.sent = sent; } }

const load = ({ items = [photo("a"), photo("b")], albums = [], skipped = 0, short = 0, cached = [], storage = null, thumb = () => picture(), width = { now: 4 }, albumList, move, restore, library, batch = 2 } = {}) => {
  const core = {};
  loadContentScript("../lib/google-photos-core.js", { globalThis: core });
  const document = createFakeDocument();
  document.createElement = (tag) => new Node(tag);
  document.createElementNS = (_, tag) => new Node(tag);
  document.head = new Node("head");
  const calls = { list: 0, move: [], restore: [], thumbs: [], saved: [], pruned: [], cleared: 0 };
  const Cache = {
    load: async (account) => { calls.account = account; if (cached === "broken") throw new Error("broken"); return (item) => (cached.includes(item.mediaKey) ? core.__cpaGooglePhotos.fingerprint(picture()) : undefined); },
    save: async (account, entries) => { calls.saved.push(...entries.map((entry) => entry.item.mediaKey)); if (cached === "broken") throw new Error("broken"); },
    prune: async (account, items) => { calls.pruned.push(...items.map((entry) => entry.mediaKey)); },
    clear: async () => { calls.cleared++; },
  };
  const Api = {
    MOVE_BATCH: batch, SignInError: class extends Error {}, StoppedError, BusyError,
    thumbWidth: () => width.now, resetThumbWidth() {},
    listLibrary: library ?? (async (signal, onPage) => { calls.list++; onPage(items.length, items); return { items: items.map((entry) => ({ ...entry })), skipped }; }),
    listAlbumKeys: albumList ?? (async () => ({ keys: new Set(albums), short })),
    fillInfo: async () => {},
    readStorage: async (signal) => { calls.storageSignal = signal; return storage; },
    readThumb: async (item) => { calls.thumbs.push(item.mediaKey); return thumb(item.mediaKey); },
    moveToTrash: async (keys, canSend) => { calls.move.push(keys); await move?.(calls.move.length, canSend, Api); },
    restore: async (keys) => { calls.restore.push(keys); await restore?.(calls.restore.length); },
  };
  const keyListeners = new Set();
  const others = {};
  const listenersOf = (type) => (type.startsWith("key") ? keyListeners : others[type] ??= new Set());
  const window = {
    addEventListener: (type, fn) => listenersOf(type).add(fn),
    removeEventListener: (type, fn) => listenersOf(type).delete(fn),
  };
  window.top = window;
  const chrome = { runtime: { id: "x", getURL: (file) => "chrome-extension://x/" + file }, i18n: { getUILanguage: () => "ja" } };
  const location = { origin: "https://photos.google.com", pathname: "/u/1/", reload() {} };
  const clock = { now: DAY };
  const FakeDate = class extends Date { static now() { return clock.now; } };
  let update;
  let tick;
  const viewer = {};
  loadContentScript("google-photos-viewer.js", { document, window, globalThis: viewer });
  loadContentScript("google-photos-cleanup.js", {
    window, document, location, chrome, Date: FakeDate,
    globalThis: { __cpaGooglePhotos: core.__cpaGooglePhotos, __cpaGooglePhotosApi: Api, __cpaGooglePhotosCache: Cache, __cpaGooglePhotosViewer: viewer.__cpaGooglePhotosViewer },
    setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => { tick = null; },
    ScanRunner: { safeMsg: (key, fallback) => fallback },
    StorageKeys: { GOOGLE_PHOTOS_CLEANUP_ENABLED: "k" }, Actions: { APPLY_GOOGLE_PHOTOS_CLEANUP_CS: "a" },
    CleanerCore: { subscribeBoolean: ({ onUpdate }) => { update = onUpdate; } },
  });
  const nodes = () => [...document.body.descendants()];
  const find = (label) => nodes().find((node) => node.tagName === "BUTTON" && (node.textContent === label || node.getAttribute("aria-label") === label));
  const text = () => document.body.textContent;
  const click = async (label) => {
    const target = find(label);
    assert.ok(target, "ボタンがない: " + label + " / " + text());
    target.fire("click");
    await settle();
  };
  return { api: Api, document, calls, clock, chrome, location, keyListeners, listenersOf, nodes, find, text, click, set: (value) => update(value), tick: () => tick?.() };
};
const scan = async (h) => {
  h.set(true);
  await h.click("Clean up photos");
  await h.click("Find duplicates");
  for (let i = 0; i < 200 && /Comparing/.test(h.text()); i++) await settle();
};

describe("the launcher", () => {
  it("adds nothing while OFF and makes no request until a search starts", async () => {
    const h = load();
    h.set(false);
    assert.equal(h.document.body.children.length, 0);
    h.set(true);
    assert.equal(h.document.body.children.length, 1);
    await h.click("Clean up photos");
    assert.equal(h.calls.list, 0);
  });
  it("stops reading the storage size when switched OFF", async () => {
    const h = load();
    h.set(true);
    await h.click("Clean up photos");
    h.set(false);
    assert.equal(h.calls.storageSignal.aborted, true);
  });
  it("hides over a single opened photo and removes itself when the extension is gone", () => {
    const h = load();
    h.set(true);
    h.location.pathname = "/u/1/photo/x";
    h.tick();
    assert.equal(h.document.body.children[0].hidden, true);
    h.chrome.runtime.id = undefined;
    h.tick();
    assert.deepEqual([h.document.body.children.length, h.document.head.children.length, h.keyListeners.size], [0, 0, 0]);
  });
});

describe("duplicate photos", () => {
  it("sends nothing before the confirmation, then only the copy, and can undo it", async () => {
    const h = load();
    await scan(h);
    await h.click("Review and move to trash");
    assert.deepEqual(h.calls.move, []);
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move, [["d-b"]]);
    await h.click("Undo");
    assert.deepEqual(h.calls.restore, [["d-b"]]);
    assert.equal(h.find("Undo"), undefined);
  });
  it("selects nothing at first when the copy is in an album", async () => {
    const h = load({ items: [photo("a", { favorite: true }), photo("b")], albums: ["d-b"] });
    await scan(h);
    assert.equal(h.find("Review and move to trash").disabled, true);
  });
  it("removes the launcher and dialog a previous content script left behind when it starts", () => {
    const h = load();
    const leftovers = ["__cpa-gphotos-launcher", "__cpa-gphotos"].map((name) => {
      const node = h.document.createElement("div");
      node.classList.add(name);
      h.document.body.append(node);
      return node;
    });
    h.set(true);
    assert.deepEqual([h.document.body.children.length, leftovers.filter((node) => node.parentElement).length], [1, 0]);
  });
  it("does not let every photo of a group be selected", async () => {
    const h = load();
    await scan(h);
    const cards = h.nodes().filter((node) => node.getAttribute("aria-pressed") !== null);
    assert.deepEqual(cards.map((card) => card.getAttribute("aria-pressed")), ["false", "true"]);
    cards[0].fire("click");
    assert.deepEqual(cards.map((card) => card.getAttribute("aria-pressed")), ["false", "true"]);
  });
  it("keeps every photo in the results when very many look alike", async () => {
    const items = Array.from({ length: 400 }, (_, i) => photo("p" + i, { takenAt: DAY + i * 5000, fileName: "s" + i + ".jpg" }));
    items.push(photo("copy", { takenAt: DAY + 300 * 5000, fileName: "s300.jpg", size: 9 }));
    const h = load({ items });
    await scan(h);
    assert.match(h.text(), /Groups of similar items: 1/);
    assert.equal(h.nodes().filter((node) => node.getAttribute("aria-pressed") !== null).length, 401);
    await h.click("Review and move to trash");
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move, [["d-copy"]]);
  });
  it("compares videos only with videos, shows their length, and moves only the copy", async () => {
    const video = (key, extra) => photo(key, { video: true, duration: 65000, fileName: "a.mp4", ...extra });
    const h = load({ items: [video("a", { size: 100 }), video("b"), photo("c")] });
    await scan(h);
    assert.match(h.text(), /Groups of similar items: 1/);
    assert.equal(h.text().split("▶ 1:05").length, 3);
    await h.click("Review and move to trash");
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move, [["d-b"]]);
  });
  it("finds copies of a video whose first frames differ or are black", async () => {
    const video = (key, extra) => photo(key, { video: true, duration: 65000, fileName: "a.mp4", size: 5000000, ...extra });
    const flat = (key) => (key === "a" ? picture() : new Uint8ClampedArray(32 * 32 * 4));
    const h = load({ items: [video("a", { size: 5000152 }), video("b"), video("other", { fileName: "z.mp4" }), photo("c")], thumb: flat });
    await scan(h);
    assert.match(h.text(), /Groups of similar items: 1/);
    await h.click("Review and move to trash");
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move, [["d-b"]]);
  });
  it("refuses to act on results older than 30 minutes", async () => {
    const h = load();
    await scan(h);
    await h.click("Review and move to trash");
    h.clock.now += 31 * 60 * 1000;
    await h.click("Move to trash");
    assert.deepEqual([h.calls.move, h.calls.list], [[], 2]);
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move, [["d-b"]]);
  });
});

const five = () => ["a", "b", "c", "d", "e"].map((key) => photo(key));
/** 日付を指定して確認画面まで進める。 */
const range = async (h, from = "2026-01-02") => {
  h.set(true);
  await h.click("Clean up photos");
  await h.click("Delete by date");
  const input = h.nodes().find((node) => node.getAttribute("type") === "date");
  input.fire("change", { target: { value: from } });
  await h.click("Check matching items");
};

describe("the viewer", () => {
  it("shows the zoom level in the extension's UI language", async () => {
    const h = load();
    h.chrome.i18n.getUILanguage = () => "de";
    await scan(h);
    await h.click("Compare");
    assert.ok(h.nodes().some((node) => node.textContent === "1,0×"), h.text());
  });
});

describe("reading while the list is still loading", () => {
  /** 一覧の 1 ページ目を渡したところで止まる。 */
  const paused = (first, rest) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    return { release, library: async (signal, onPage) => { onPage(first.length, first); await gate; onPage(first.length + rest.length, rest); return { items: [...first, ...rest].map((entry) => ({ ...entry })), skipped: 0 }; } };
  };
  it("starts with the first page, skips other people's photos and repeats, and ends with the same result", async () => {
    const { release, library } = paused([photo("a"), photo("o", { owned: false }), photo("a2", { dedupKey: "d-a" })], [photo("b")]);
    const h = load({ library });
    await scan(h);
    assert.deepEqual(h.calls.thumbs, ["a"]);
    release();
    await settle();
    assert.deepEqual(h.calls.thumbs, ["a", "b"]);
    assert.match(h.text(), /Groups of similar items: 1/);
  });
  it("stops reading pictures when the albums can't be read, and shows no results", async () => {
    let listSignal;
    const h = load({
      library: (signal, onPage) => { listSignal = signal; onPage(1, [photo("a")]); return new Promise((resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); }); },
      albumList: async () => { await new Promise((resolve) => setImmediate(resolve)); throw new Error("offline"); },
    });
    await scan(h);
    assert.equal(listSignal.aborted, true);
    assert.match(h.text(), /Couldn't continue/);
    assert.deepEqual(h.calls.pruned, []);
  });
  it("stops everything and keeps what was read when cancelled", async () => {
    const { release, library } = paused([photo("a")], [photo("b")]);
    const h = load({ library });
    await scan(h);
    await h.click("Cancel");
    release();
    await settle();
    assert.deepEqual([h.calls.thumbs, h.calls.saved, h.calls.pruned], [["a"], ["a"], []]);
    assert.doesNotMatch(h.text(), /Groups of similar items/);
  });
  it("reads every picture even when the server asks for fewer at once", async () => {
    const width = { now: 4 };
    const items = ["a", "b", "c", "d", "e", "f", "g", "h"].map((key) => photo(key));
    const h = load({ items, width, thumb: () => { width.now = 1; return picture(); } });
    await scan(h);
    assert.deepEqual([...h.calls.thumbs].sort(), items.map((entry) => entry.mediaKey));
  });
});

describe("reviewing many groups", () => {
  /** 時刻の同じ 2 枚（a・b）、時刻の違う 2 枚（c・d）、動画 2 本（v・w）。最初に選ばれるのは b だけ。 */
  const many = () => {
    const look = (seed) => { const data = picture(); for (let i = 0; i < 1024; i++) data.fill(128 + 100 * Math.sin(i / (3 + seed * 5)) * Math.cos(i / (40 + seed * 90)), i * 4, i * 4 + 3); return data; };
    const shift = 5000;
    return load({
      items: [photo("a", { fileName: "IMG_1.jpg" }), photo("b", { fileName: "IMG_2.jpg" }), photo("c", { takenAt: DAY + 100000 }), photo("d", { takenAt: DAY + 100000 + shift }),
        photo("v", { video: true, duration: 5000, takenAt: DAY + 200000 }), photo("w", { video: true, duration: 5500, takenAt: DAY + 200000 + shift })],
      thumb: (key) => look({ a: 0, b: 0, c: 1, d: 1, v: 2, w: 2 }[key]),
    });
  };
  const pressed = (h) => h.nodes().filter((node) => node.getAttribute("aria-pressed") === "true").length;
  const pick = (h, name) => h.nodes().filter((node) => node.getAttribute("name") === "__cpa-gphotos-filter")[name].fire("change");
  const key = (h, name, extra) => { for (const fn of h.keyListeners) fn({ type: "keydown", key: name, stopImmediatePropagation() {}, preventDefault() {}, ...extra }); };
  const position = (h) => h.nodes().find((node) => node.className.includes("__position")).textContent;

  it("selects in bulk only in the groups that are shown", async () => {
    const h = many();
    await scan(h);
    assert.match(h.text(), /Groups shown: 3/);
    pick(h, 1);
    assert.match(h.text(), /Groups shown: 1/);
    await h.click("Keep one per group");
    pick(h, 0);
    assert.equal(pressed(h), 1);
    pick(h, 4);
    assert.match(h.text(), /Groups shown: 2/);
    await h.click("Keep one per group");
    pick(h, 0);
    assert.equal(pressed(h), 3);
    await h.click("Keep all");
    assert.equal(pressed(h), 2);
    pick(h, 1);
    await h.click("Clear selection");
    pick(h, 3);
    assert.match(h.text(), /Groups shown: 1/);
  });
  it("compares one pair at a time, selects there, and goes back to the list with Escape", async () => {
    const h = many();
    await scan(h);
    await h.click("Compare");
    assert.match(position(h), /^Group 1 \/ 3/);
    key(h, "x");
    key(h, "x", { repeat: true });
    assert.match(h.text(), /Selected: 2/);
    await h.click("Keep only left, next");
    assert.match(position(h), /^Group 2 \/ 3/);
    key(h, "ArrowDown");
    key(h, "ArrowDown");
    assert.match(position(h), /^Group 3 \/ 3/);
    await h.click("Swap left and right");
    await h.click("Keep only left, next");
    assert.match(h.text(), /Selected: 2/);
    key(h, "Escape");
    assert.match(h.text(), /Groups of similar items: 3/);
    assert.equal(pressed(h), 2);
    assert.ok(h.nodes().some((node) => node.tagName === "DIALOG"));
  });
  it("comes back to the group that was being compared when the screen was closed", async () => {
    const h = many();
    await scan(h);
    await h.click("Compare");
    key(h, "ArrowDown");
    const focused = [];
    h.nodes().find((node) => node.tagName === "DIALOG").close();
    await h.click("Clean up photos");
    const proto = Object.getPrototypeOf(h.nodes()[0]);
    const { focus } = proto;
    proto.focus = function () { focused.push(this.textContent); };
    try { await h.click("Back to results"); } finally { proto.focus = focus; }
    assert.match(focused.at(-1), /^Group 2 \/ 3/);
  });
  it("keeps the hand-made choice and the way back through moves made elsewhere", async () => {
    const h = load({ items: [photo("a"), photo("b"), photo("c"), photo("z", { takenAt: DAY + 40 * 86400000 })] });
    await scan(h);
    await h.click("Mark as reviewed");
    await h.click("Back to start");
    await range(h);
    for (const box of h.nodes().filter((node) => node.className.includes("__month"))) { box.open = true; box.fire("toggle"); }
    h.nodes().filter((node) => node.className === "__cpa-gphotos__tile").filter((_, i) => i !== 1).forEach((node) => node.fire("click"));
    await h.click("Move to trash");
    assert.equal(h.calls.move.flat().length, 1);
    await h.click("Back to results");
    assert.match(h.text(), /Reviewed: 0 \/ 1/);
    assert.equal(pressed(h), 0);
    h.nodes().filter((node) => node.className === "__cpa-gphotos__photo")[1].fire("click");
    await h.click("Back to start");
    await h.click("Back to results");
    assert.equal(pressed(h), 1);
    assert.match(h.text(), /Reviewed: 1 \/ 1/);
    await h.click("Review and move to trash");
    await h.click("Back to results");
    await h.click("Undo the last move (1)");
    await h.click("Back to results");
    assert.equal(h.nodes().filter((node) => node.className === "__cpa-gphotos__photo").length, 4);
  });
  it("does not bring a moved copy back as selected when the one it copies was deleted, edited or archived meanwhile", async () => {
    for (const change of [(items) => items.splice(items.findIndex((entry) => entry.mediaKey === "a"), 1), (items) => { items.find((entry) => entry.mediaKey === "a").thumb += "-edited"; },
      (items) => { items.find((entry) => entry.mediaKey === "a").archived = true; }]) {
      const items = [photo("a", { favorite: true }), photo("b", { favorite: true }), photo("c")];
      const h = load({ items });
      await scan(h);
      assert.equal(pressed(h), 1);
      await h.click("Review and move to trash");
      await h.click("Move to trash");
      await h.click("Back to results");
      h.nodes().filter((node) => node.className === "__cpa-gphotos__photo")[1].fire("click");
      items.splice(items.findIndex((entry) => entry.mediaKey === "c"), 1);
      change(items);
      await h.click("Review and move to trash");
      await h.click("Back to results").catch(() => {});
      if (h.find("Back to start")) await h.click("Back to start");
      await h.click("Undo the last move (1)");
      await h.click("Back to results");
      assert.equal(pressed(h), 0);
      assert.match(h.text(), /Reviewed: 0 \/ 1/);
    }
  });
  it("counts a review as finished when every group is decided and nothing is selected", async () => {
    const h = load({ items: [photo("a"), photo("b"), photo("c")] });
    await scan(h);
    const asks = () => { let asked = false; for (const fn of h.listenersOf("beforeunload")) fn({ preventDefault() { asked = true; } }); return asked; };
    await h.click("Keep only the first");
    assert.equal(asks(), true);
    await h.click("Keep all");
    assert.equal(asks(), false);
  });
  it("keeps the undo of a bulk selection when a later one changes nothing", async () => {
    const h = many();
    await scan(h);
    await h.click("Clear selection");
    await h.click("Clear selection");
    assert.equal(h.find("Undo bulk selection").hidden, false);
    await h.click("Undo bulk selection");
    assert.equal(pressed(h), 1);
  });
  it("jumps to the first group when none is in view", async () => {
    const h = many();
    await scan(h);
    await h.click("Next not reviewed");
    assert.doesNotMatch(h.text(), /All groups shown are reviewed/);
  });
  it("calls copies near-identical even when all of them are in albums", async () => {
    const h = load({ items: [photo("a"), photo("b")], albums: ["d-a", "d-b"] });
    await scan(h);
    assert.match(h.text(), /Near-identical · Same time taken/);
  });
  it("ignores the second click of a double click where moving or deciding would follow", async () => {
    const h = many();
    await scan(h);
    await h.click("Review and move to trash");
    h.find("Move to trash").fire("click", { detail: 2, timeStamp: performance.now() });
    await settle();
    assert.equal(h.calls.move.length, 0);
    await h.click("Back to results");
    await h.click("Compare");
    h.find("Keep only left, next").fire("click", { detail: 1 });
    h.find("Keep only left, next").fire("click", { detail: 2 });
    assert.match(position(h), /^Group 2 \/ 3/);
    assert.match(h.text(), /Reviewed: 1 \/ 3/);
  });
  it("keeps the groups decided by hand when selecting in bulk, and can undo the bulk selection", async () => {
    const h = many();
    await scan(h);
    await h.click("Keep all");
    await h.click("Keep one per group");
    assert.match(h.text(), /Reviewed: 1 \/ 3/);
    assert.match(h.text(), /Reviewed groups left unchanged: 1/);
    assert.equal(pressed(h), 2);
    await h.click("Undo bulk selection");
    assert.equal(pressed(h), 1);
    assert.equal(h.find("Undo bulk selection").hidden, true);
  });
  it("goes on to the next group that is not reviewed yet, with one key", async () => {
    const h = many();
    await scan(h);
    await h.click("Compare");
    key(h, "k");
    assert.match(position(h), /^Group 2 \/ 3/);
    key(h, "ArrowDown");
    key(h, "r");
    assert.match(position(h), /^Group 2 \/ 3/);
    key(h, "l");
    assert.match(h.text(), /All groups shown are reviewed/);
    assert.match(h.text(), /Selected: 2/);
    key(h, "Escape");
    pick(h, 5);
    assert.match(h.text(), /No groups match this filter/);
    await h.click("Show all groups");
    assert.match(h.text(), /Groups shown: 3/);
  });
  it("leads from the last group to the confirmation, and never through a double click", async () => {
    const h = many();
    await scan(h);
    await h.click("Compare");
    const review = () => h.nodes().filter((node) => node.tagName === "BUTTON" && node.textContent === "Review and move to trash").at(-1);
    key(h, "ArrowDown");
    key(h, "ArrowDown");
    assert.match(position(h), /^Group 3 \/ 3.*Last group/);
    assert.equal(h.nodes().filter((node) => node.tagName === "BUTTON" && node.hidden && /Review and move/.test(node.textContent)).length, 0);
    review().fire("click", { detail: 2 });
    assert.match(position(h), /^Group 3/);
    review().fire("click", { detail: 1 });
    assert.match(h.text(), /Move to trash\? Items: 1/);
    assert.equal(h.calls.move.length, 0);
    const focused = [];
    const proto = Object.getPrototypeOf(h.nodes()[0]);
    const { focus } = proto;
    proto.focus = function () { focused.push(this.textContent); };
    try { await h.click("Back to results"); } finally { proto.focus = focus; }
    assert.match(focused.at(-1), /^Group 3 \/ 3/);
    await h.click("Clear selection");
    await h.click("Compare");
    key(h, "ArrowUp");
    key(h, "ArrowDown");
    key(h, "ArrowDown");
    assert.equal(review().disabled, true);
  });
  it("offers deleting by date when there are no duplicates", async () => {
    const h = load({ items: [photo("a")] });
    await scan(h);
    await h.click("Delete by date");
    assert.ok(h.find("Check matching items"));
  });
  it("says which favorites and album items were kept without asking", async () => {
    const h = load({ items: [photo("a", { favorite: true }), photo("b"), photo("c")], albums: ["d-c"] });
    await scan(h);
    await h.click("Keep only the first");
    assert.match(h.text(), /also kept: 1/);
    assert.equal(pressed(h), 1);
  });
  it("lets the last move be undone after leaving its result, and does not suggest a reload while groups are left", async () => {
    const h = many();
    await scan(h);
    await h.click("Review and move to trash");
    assert.match(h.text(), /From 1 groups/);
    await h.click("Move to trash");
    assert.match(h.text(), /reloading clears the search results/);
    assert.equal(h.find("Reload page"), undefined);
    key(h, "Escape");
    assert.match(h.text(), /Groups of similar items: 2/);
    key(h, "Escape");
    await h.click("Undo the last move (1)");
    assert.deepEqual(h.calls.restore, h.calls.move);
    await h.click("Back to results");
    assert.match(h.text(), /Groups of similar items: 3/);
    assert.equal(h.nodes().some((node) => /Undo the last move/.test(node.textContent) && node.tagName === "BUTTON"), false);
  });
  it("does not let the last kept photo of a group be selected while comparing", async () => {
    const h = load();
    await scan(h);
    await h.click("Compare");
    await h.click("Swap left and right");
    key(h, "x");
    assert.match(h.text(), /At least one item in each group is kept/);
    assert.match(h.text(), /Selected: 1/);
  });
  it("continues from the results after closing the screen, after a move, and after an undo", async () => {
    const h = many();
    await scan(h);
    await h.click("Keep one per group");
    h.nodes().find((node) => node.tagName === "DIALOG").close();
    await h.click("Clean up photos");
    await h.click("Back to results");
    assert.equal(pressed(h), 3);
    await h.click("Keep all");
    await h.click("Review and move to trash");
    await h.click("Move to trash");
    assert.equal(h.calls.move.flat().length, 2);
    await h.click("Back to results");
    assert.match(h.text(), /Groups of similar items: 1/);
    assert.equal(pressed(h), 0);
    await h.click("Back to start");
    await h.click("Back to results");
    assert.match(h.text(), /Groups of similar items: 1/);
    const undone = load();
    await scan(undone);
    await undone.click("Review and move to trash");
    await undone.click("Move to trash");
    await undone.click("Undo");
    await undone.click("Back to results");
    assert.equal(pressed(undone), 1);
  });
  it("reads the list again before the confirmation when the page was left or time has passed, and respects new favorites", async () => {
    for (const leave of [(h) => { for (const fn of h.listenersOf("blur")) fn(); }, (h) => { h.clock.now += 31 * 60 * 1000; }]) {
      const items = [photo("a"), photo("b"), photo("c")];
      let broken = false;
      const h = load({ items, albumList: async () => { if (broken) throw new Error("offline"); return { keys: new Set(), short: 0 }; } });
      await scan(h);
      leave(h);
      broken = true;
      await h.click("Review and move to trash");
      assert.match(h.text(), /Couldn't continue/);
      await h.click("Back to results");
      assert.equal(pressed(h), 2);
      broken = false;
      items[1].favorite = true;
      await h.click("Review and move to trash");
      assert.match(h.text(), /they changed after the search: 1/);
      await h.click("Move to trash");
      assert.deepEqual(h.calls.move, [["d-c"]]);
    }
  });
});

describe("results after something else changed", () => {
  it("applies a list that another task has read again before confirming", async () => {
    const items = [photo("a"), photo("b"), photo("c", { takenAt: DAY + 9 * 86400000 })];
    const h = load({ items });
    await scan(h);
    items.shift();
    for (const fn of h.listenersOf("blur")) fn();
    await h.click("Back to start");
    await range(h);
    await h.click("Back to the dates");
    await h.click("Back to start");
    await h.click("Back to results");
    await h.click("Review and move to trash");
    assert.match(h.text(), /they changed after the search: 1/);
    assert.equal(h.find("Move to trash"), undefined);
    assert.deepEqual(h.calls.move, []);
  });
  it("does not select a copy as near-identical once the one it copies has been moved", async () => {
    const h = load({ items: [photo("a"), photo("b"), photo("c", { takenAt: DAY + 5000 })] });
    await scan(h);
    await h.click("Clear selection");
    const cards = h.nodes().filter((node) => node.getAttribute("aria-pressed") !== null && node.getAttribute("aria-pressed") !== undefined);
    cards[0].fire("click");
    await h.click("Review and move to trash");
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move, [["d-a"]]);
    await h.click("Back to results");
    await h.click("Mark as not reviewed");
    await h.click("Select near-identical only");
    assert.match(h.text(), /Selected: 0/);
  });
});

describe("saved prints", () => {
  it("fetches only photos that are not saved yet, then saves those and drops the ones that are gone", async () => {
    const h = load({ items: [photo("a"), photo("b", { takenAt: DAY + 5000 })], cached: ["a"] });
    await scan(h);
    assert.deepEqual([h.calls.account, h.calls.thumbs, h.calls.saved, h.calls.pruned], ["/u/1", ["b"], ["b"], ["b", "a"]]);
    assert.match(h.text(), /Group 1 \/ 1 \(10 B\)/);
  });

  it("keeps working when only unreadable photos are left to fetch, but stops when nothing can be read", async () => {
    const lost = Array.from({ length: 250 }, (_, i) => photo("x" + i));
    const thumb = () => { throw new Error("gone"); };
    const h = load({ items: [...lost, photo("a", { size: 9 }), photo("b")], cached: ["a", "b"], thumb });
    await scan(h);
    assert.match(h.text(), /Groups of similar items: 1/);
    const broken = load({ items: lost, thumb });
    await scan(broken);
    assert.match(broken.text(), /Couldn't continue/);
    assert.ok(broken.calls.thumbs.length < lost.length);
  });
  it("asks no further when the server stays busy, and compares what could be read", async () => {
    const h = load({ items: [photo("a", { size: 9 }), photo("b"), photo("c"), photo("d")], cached: ["d"], width: { now: 1 }, thumb: (key) => { if (key === "b") throw new BusyError(); return picture(); } });
    await scan(h);
    assert.match(h.text(), /Groups of similar items: 1/);
    assert.deepEqual([h.calls.thumbs, h.calls.saved], [["a", "b"], ["a"]]);
    const nothing = load({ thumb: () => { throw new BusyError(); } });
    await scan(nothing);
    assert.match(nothing.text(), /Couldn't continue/);
  });

  it("selects a copy with another file size, but not one whose colors were changed", async () => {
    const tinted = () => { const data = picture(); for (let i = 0; i < 1024; i++) { data[i * 4] += 25; data[i * 4 + 2] -= 25; } return data; };
    for (const [thumb, disabled] of [[picture, false], [(key) => (key === "b" ? tinted() : picture()), true]]) {
      const h = load({ items: [photo("a"), photo("b", { size: 9 })], thumb });
      await scan(h);
      assert.match(h.text(), /Groups of similar items: 1/);
      assert.equal(h.find("Review and move to trash").disabled, disabled);
    }
  });
  it("reads a photo again when its picture changed while the page was open", async () => {
    const items = [photo("a"), photo("b", { takenAt: DAY + 5000 })];
    const h = load({ items });
    await scan(h);
    items[1].thumb += "-edited";
    h.clock.now += 31 * 60 * 1000;
    await h.click("Back to start");
    await h.click("Find duplicates");
    assert.deepEqual(h.calls.thumbs, ["a", "b", "b"]);
  });
  it("searches normally when the saved data cannot be used", async () => {
    const h = load({ cached: "broken" });
    await scan(h);
    assert.deepEqual(h.calls.thumbs, ["a", "b"]);
    assert.match(h.text(), /Groups of similar items: 1/);
  });
  it("are deleted when switched OFF, also when the page opens with the feature OFF, but not when the extension is updated", () => {
    const h = load();
    h.set(false);
    assert.equal(h.calls.cleared, 1);
    h.set(true);
    h.set(false);
    assert.equal(h.calls.cleared, 2);
    h.set(true);
    h.chrome.runtime.id = undefined;
    h.tick();
    assert.equal(h.calls.cleared, 2);
  });
});

describe("notes on the screen", () => {
  it("shows how the storage is split", async () => {
    const h = load({ storage: { used: 3072, total: 10240, photos: 1024 } });
    h.set(true);
    await h.click("Clean up photos");
    assert.match(h.text(), /Google Photos: 1 KB \/ Gmail, Drive and others: 2 KB/);
  });
  it("warns before moving favorites or album items, and only then", async () => {
    const h = load({ items: [photo("a", { favorite: true }), photo("b")], albums: ["d-b"] });
    await scan(h);
    h.nodes().filter((node) => node.getAttribute("aria-pressed") !== null)[1].fire("click");
    await h.click("Review and move to trash");
    assert.match(h.text(), /favorites \(0\) and items in albums \(1\)/);
    const plain = load();
    await scan(plain);
    await plain.click("Review and move to trash");
    assert.doesNotMatch(plain.text(), /This includes favorites/);
  });
});

describe("deleting by date", () => {
  it("refuses a half-typed date instead of treating it as no limit", async () => {
    const h = load();
    h.set(true);
    await h.click("Clean up photos");
    await h.click("Delete by date");
    const [from, to] = h.nodes().filter((node) => node.getAttribute("type") === "date");
    from.fire("change", { target: { value: "2026-01-01" } });
    to.validity = { badInput: true };
    await h.click("Check matching items");
    assert.equal(h.calls.list, 0);
    assert.match(h.text(), /Enter the full year/);
    assert.deepEqual([from, to].map((input) => input.getAttribute("aria-invalid") ?? null), [null, "true"]);
    to.fire("input");
    assert.doesNotMatch(h.text(), /Enter the full year/);
    to.validity = {};
    to.fire("change", { target: { value: "2025-12-31" } });
    await h.click("Check matching items");
    assert.match(h.text(), /Set the end date to the start date or later/);
    assert.equal(h.calls.list, 0);
  });
  it("fills in common ranges without starting a search", async () => {
    const h = load({ items: [photo("a"), photo("old", { takenAt: new Date(2020, 11, 31, 12).getTime() }), photo("new", { takenAt: new Date(2021, 0, 3, 12).getTime() })] });
    h.set(true);
    await h.click("Clean up photos");
    await h.click("Delete by date");
    const values = () => h.nodes().filter((node) => node.getAttribute("type") === "date").map((input) => input.value);
    await h.click("Last year");
    assert.deepEqual(values(), ["2025-01-01", "2025-12-31"]);
    await h.click("5 or more years ago");
    assert.deepEqual(values(), ["", "2021-01-02"]);
    assert.equal(h.calls.list, 0);
    await h.click("Check matching items");
    assert.match(h.text(), /Items: 1T/);
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move, [["d-old"]]);
  });
  it("shows the conditions, what is kept, and unreadable items before moving", async () => {
    const h = load({ items: [photo("a"), photo("b", { favorite: true }), photo("c"), photo("d")], albums: ["d-c", "d-d"], skipped: 4, short: 3 });
    await range(h);
    const text = h.text();
    for (const part of [/Dates you set: .*2026.* – no limit/, /Type: Photos and videos/, /Favorites 1 \/ Items in albums 2/, /Dates of these items: .*2026/, /couldn't be read and are not included: 4/, /couldn't be checked: 3/]) assert.match(text, part);
  });
  it("moves only what was not excluded in the confirmation, also after checking again", async () => {
    const h = load({ items: [...five(), photo("old", { takenAt: DAY + 40 * 86400000 })] });
    await range(h);
    const months = h.nodes().filter((node) => node.className.includes("__month"));
    assert.equal(months.length, 2);
    months[1].open = true;
    months[1].fire("toggle");
    const tiles = () => h.nodes().filter((node) => node.className === "__cpa-gphotos__tile");
    assert.equal(tiles().length, 5);
    tiles()[1].fire("click");
    assert.match(h.text(), /To move: 5/);
    await h.click("Exclude this month");
    assert.match(h.text(), /Move to trash\? Items: 4/);
    await h.click("Back to the dates");
    await h.click("Check matching items");
    assert.match(h.text(), /Move to trash\? Items: 4/);
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move.flat(), ["d-a", "d-c", "d-d", "d-e"]);
  });
  it("keeps an exclusion when the same item is listed in another order the next time", async () => {
    const items = [photo("a"), photo("b", { dedupKey: "D" }), photo("b2", { dedupKey: "D" })];
    const h = load({ items });
    await range(h);
    h.nodes().find((node) => node.className.includes("__month")).fire("toggle");
    const tiles = h.nodes().filter((node) => node.className === "__cpa-gphotos__tile");
    tiles[1].fire("click");
    items.reverse();
    h.find("Close").fire("click");
    await h.click("Clean up photos");
    await range(h);
    assert.equal(h.calls.list, 2);
    assert.match(h.text(), /Items: 1T/);
    await h.click("Move to trash");
    assert.deepEqual(h.calls.move, [["d-a"]]);
  });
  it("does not call a stop before a retry a failure unless something was already sent", async () => {
    for (const [sent, pattern] of [[false, /Done: 0Not processed: 5/], [true, /Done: 0Unknown: up to 2 \(check the trash\)Not processed: 3/]]) {
      const h = load({ items: five(), move: () => { throw new StoppedError(sent); } });
      await range(h);
      await h.click("Move to trash");
      assert.match(h.text(), pattern);
    }
  });
  it("reads nothing without a date", async () => {
    const h = load();
    await range(h, "");
    assert.equal(h.calls.list, 0);
    assert.match(h.text(), /Enter a start date, an end date, or both/);
  });
  it("sends in batches, and Stop ends it after the batch in flight", async () => {
    let release;
    const h = load({ items: five(), move: (n) => (n === 2 ? new Promise((resolve) => { release = resolve; }) : null) });
    await range(h);
    await h.click("Move to trash");
    await h.click("Stop");
    assert.match(h.text(), /Stopping\. Waiting for the items already sent/);
    release();
    await settle();
    assert.deepEqual(h.calls.move, [["d-a", "d-b"], ["d-c", "d-d"]]);
    assert.match(h.text(), /Stopped partway.*Not processed: 1/);
    await h.click("Undo");
    assert.deepEqual(h.calls.restore, [["d-a", "d-b"], ["d-c", "d-d"]]);
  });
  it("stops at a failure and offers to undo only what was confirmed", async () => {
    const h = load({ items: five(), move: (n) => { if (n === 2) throw new Error("bad"); } });
    await range(h);
    await h.click("Move to trash");
    assert.equal(h.calls.move.length, 2);
    assert.match(h.text(), /Stopped partway.*didn't confirm the last step/);
    await h.click("Undo");
    assert.deepEqual(h.calls.restore, [["d-a", "d-b"]]);
    assert.match(h.text(), /unknown for some items \(up to 2\)/);
  });
  it("continues with only the rest after a failure, and can still undo everything", async () => {
    const h = load({ items: five(), move: async (n) => { if (n === 2) throw new Error("HTTP 503"); } });
    await range(h);
    await h.click("Move to trash");
    await h.click("Continue with the rest");
    assert.deepEqual(h.calls.move.slice(2).flat().sort(), h.calls.move[1].concat(["a", "b", "c", "d", "e"].map((k) => "d-" + k).filter((k) => !h.calls.move.slice(0, 2).flat().includes(k))).sort());
    assert.equal(h.find("Continue with the rest"), undefined);
    await h.click("Undo");
    assert.equal(new Set(h.calls.restore.flat()).size, 5);
  });
  it("starts again with fewer photos after a failure, and keeps warning about the unknown ones when stopped at once", async () => {
    const h = load({ batch: 100, items: Array.from({ length: 300 }, (_, i) => photo("p" + i)), move: async (n) => { if (n === 1) throw new Error("timeout"); throw new StoppedError(false); } });
    await range(h);
    await h.click("Move to trash");
    await h.click("Continue with the rest");
    assert.deepEqual(h.calls.move.map((part) => part.length), [100, 50]);
    assert.match(h.text(), /Unknown: up to 100 /);
  });
  it("does not continue with results that became old while stopped", async () => {
    const h = load({ items: five(), move: async (n) => { if (n === 2) throw new Error("HTTP 503"); } });
    await range(h);
    await h.click("Move to trash");
    h.clock.now += 31 * 60 * 1000;
    await h.click("Continue with the rest");
    assert.equal(h.calls.move.length, 2);
    assert.match(h.text(), /These results are old/);
    await h.click("Undo");
    assert.deepEqual(h.calls.restore, [["d-a", "d-b"]]);
  });
  it("says why nothing was sent instead of asking to check the trash", async () => {
    const h = load({ items: five(), move: (n, canSend, Api) => { throw Object.assign(new Api.SignInError(), { sent: false }); } });
    await range(h);
    await h.click("Move to trash");
    assert.match(h.text(), /Couldn't confirm your sign-in.*Not processed: 5/);
    assert.doesNotMatch(h.text(), /Unknown/);
  });
  it("keeps the unknown result and offers a reload first when the sign-in expired after a send", async () => {
    const h = load({ items: five(), move: (n, canSend, Api) => { throw Object.assign(new Api.SignInError(), { sent: true }); } });
    await range(h);
    await h.click("Move to trash");
    assert.match(h.text(), /didn't confirm the last step.*Couldn't confirm your sign-in.*Unknown: up to 2 /);
    assert.match(h.find("Reload page").className, /btn--primary/);
    assert.doesNotMatch(h.find("Continue with the rest").className, /btn--primary/);
  });
  it("warns in the confirmation when archived items are included", async () => {
    const h = load({ items: [photo("a", { archived: true }), photo("b")] });
    await range(h);
    assert.match(h.text(), /This includes archived items \(1\)\./);
    const plainList = load();
    await range(plainList);
    assert.doesNotMatch(plainList.text(), /archived/i);
  });
  it("asks before leaving the page while items are being moved, and while a review would be lost", async () => {
    let release;
    const h = load({ move: () => new Promise((resolve) => { release = resolve; }) });
    const asks = (page) => { let asked = false; for (const fn of page.listenersOf("beforeunload")) fn({ preventDefault() { asked = true; } }); return asked; };
    await range(h);
    assert.equal(asks(h), false);
    await h.click("Move to trash");
    assert.equal(asks(h), true);
    release();
    await settle();
    assert.equal(asks(h), false);
    const reviewing = load({ items: [photo("a"), photo("b"), photo("c")] });
    await scan(reviewing);
    assert.equal(asks(reviewing), false);
    await reviewing.click("Mark as reviewed");
    assert.equal(asks(reviewing), true);
    reviewing.set(false);
    assert.equal(asks(reviewing), false);
  });
  it("reads the list again after the page was left, but not when nothing could have changed", async () => {
    const h = load();
    await range(h);
    for (const [leave, count] of [[() => {}, 1], [() => { for (const fn of h.listenersOf("blur")) fn(); }, 2], [async () => { h.nodes().find((node) => node.tagName === "DIALOG").close(); await h.click("Clean up photos"); await h.click("Delete by date"); }, 3]]) {
      if (h.find("Move to trash")) await h.click("Back to the dates");
      await leave();
      await h.click("Check matching items");
      assert.equal(h.calls.list, count);
    }
  });
  it("does not fall back to the old list when reading it again was cancelled or failed", async () => {
    for (const cancelled of [true, false]) {
      let n = 0;
      const items = [photo("a"), photo("b")];
      const h = load({ items, albumList: async (signal) => {
        if (++n === 2 && !cancelled) throw new Error("HTTP 500");
        if (n === 2) await new Promise((resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); });
        return { keys: new Set(), short: 0 };
      } });
      await range(h);
      await h.click("Back to the dates");
      for (const fn of h.listenersOf("blur")) fn();
      items[1].favorite = true;
      await h.click("Check matching items");
      if (cancelled) await h.click("Cancel");
      if (h.find("Try again")) await h.click("Try again");
      else {
        if (!h.find("Check matching items")) await h.click("Delete by date");
        await h.click("Check matching items");
      }
      assert.equal(h.calls.list, 3);
      await h.click("Move to trash");
      assert.deepEqual(h.calls.move, [["d-a"]]);
    }
  });
  it("lets a restore that failed halfway be continued with the rest", async () => {
    const h = load({ items: five(), restore: (n) => { if (n === 2) throw new Error("bad"); } });
    await range(h);
    await h.click("Move to trash");
    await h.click("Undo");
    await h.click("Undo");
    assert.deepEqual(h.calls.restore, [["d-a", "d-b"], ["d-c", "d-d"], ["d-c", "d-d", "d-e"]]);
    assert.match(h.text(), /Restored: 5/);
  });
  it("sends nothing more after OFF, even when turned ON again at once", async () => {
    let release;
    const h = load({ items: five(), move: (n) => (n === 1 ? new Promise((resolve) => { release = resolve; }) : null) });
    await range(h);
    await h.click("Move to trash");
    h.set(false);
    assert.equal(h.document.body.children.length, 0);
    h.set(true);
    await h.click("Clean up photos");
    assert.match(h.text(), /Please wait/);
    release();
    await settle();
    assert.equal(h.calls.move.length, 1);
    assert.match(h.text(), /Stopped partway.*Done: 2/);
  });
  it("keeps the screen open on Escape while moving, and keeps the page's shortcuts away", async () => {
    let release;
    const h = load({ move: () => new Promise((resolve) => { release = resolve; }) });
    await range(h);
    await h.click("Move to trash");
    const seen = [];
    const key = { type: "keydown", key: "Escape", preventDefault: () => seen.push("prevent"), stopImmediatePropagation: () => seen.push("stop") };
    for (const fn of h.keyListeners) fn(key);
    assert.deepEqual(seen, ["stop", "prevent"]);
    assert.match(h.text(), /Please wait/);
    release();
    await settle();
    assert.match(h.text(), /Moved to trash/);
  });
});

describe("a failed read", () => {
  it("offers a reload first when only that can help", async () => {
    const h = load();
    h.api.listLibrary = async () => { throw new h.api.SignInError(); };
    await scan(h);
    assert.match(h.find("Reload page").className, /btn--primary/);
  });
  it("says so instead of showing an empty result, and can be tried again", async () => {
    let fail = true;
    const h = load({ library: async () => { if (fail) throw new Error("offline"); return { items: [], skipped: 0 }; } });
    await scan(h);
    assert.match(h.text(), /Couldn't reach Google Photos/);
    fail = false;
    await h.click("Try again");
    assert.match(h.text(), /No duplicates found/);
  });
});
