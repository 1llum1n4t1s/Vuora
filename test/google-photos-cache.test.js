"use strict";
// 指紋の保存。IndexedDB は最小の偽物に置き換え、キーと値の扱い・後始末を確かめる。
// 本物の IndexedDB での保存・再利用・削除は scripts/verify-google-photos.js が見る。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadContentScript } = require("./_content-harness");

const load = ({ failWrites = false } = {}) => {
  const rows = new Map();
  const state = { open: 0, deleted: 0 };
  const later = (result) => { const target = {}; setImmediate(() => { target.result = result; target.onsuccess?.(); }); return target; };
  const within = (range) => [...rows.keys()].filter((key) => key >= range[0] && key < range[1]).sort();
  const store = {
    getAllKeys: (range) => later(within(range)), getAll: (range) => later(within(range).map((key) => rows.get(key))),
    put: (value, key) => { rows.set(key, value); }, delete: (key) => { rows.delete(key); },
  };
  const database = {
    close: () => { state.open--; },
    transaction: () => {
      const transaction = { objectStore: () => store, error: new Error("quota") };
      setTimeout(() => (failWrites ? transaction.onabort() : transaction.oncomplete()), 5);
      return transaction;
    },
  };
  const target = {};
  loadContentScript("google-photos-cache.js", {
    globalThis: target, IDBKeyRange: { bound: (from, to, a, b) => { assert.deepEqual([a, b], [false, true]); return [from, to]; } },
    indexedDB: { open: () => { state.open++; return later(database); }, deleteDatabase: () => { state.deleted++; rows.clear(); return later(); } },
  });
  return { cache: target.__cpaGooglePhotosCache, rows, state };
};
const item = (mediaKey, width = 4, height = 3) => ({ mediaKey, width, height, thumb: "https://x/" + mediaKey });
const print = Int32Array.of(1, -2, 3);

describe("google-photos-cache", () => {
  it("returns saved prints, including the mark for a photo that cannot be compared", async () => {
    const { cache, state } = load();
    await cache.save("", [{ item: item("a"), print }, { item: item("b"), print: null }]);
    const find = await cache.load("", 3);
    assert.deepEqual([find(item("a")), find(item("b")), find(item("c"))], [print, null, undefined]);
    assert.equal(state.open, 0);
  });
  it("ignores a print whose photo changed size or picture, and broken values", async () => {
    const { cache, rows } = load();
    await cache.save("", [{ item: item("a"), print }]);
    await cache.save("", [{ item: item("b"), print }]);
    rows.set("|b", rows.get("|b").slice(0, -1));
    rows.set("|c", "4x3");
    rows.set("|d", 7);
    const find = await cache.load("", 3);
    for (const entry of [item("a", 5), { ...item("a"), thumb: "https://x/edited" }, item("b"), item("c"), item("d")]) assert.equal(find(entry), undefined);
  });
  it("keeps accounts apart when reading and when removing photos that are gone", async () => {
    const { cache, rows } = load();
    for (const account of ["", "/u/1", "/u/10"]) await cache.save(account, [{ item: item("a"), print }, { item: item("b"), print }]);
    assert.equal((await cache.load("/u/2", 3))(item("a")), undefined);
    await cache.prune("/u/1", [item("b")]);
    assert.deepEqual([...rows.keys()].sort(), ["/u/10|a", "/u/10|b", "/u/1|b", "|a", "|b"]);
  });
  it("reports a failed write and still closes the database", async () => {
    const { cache, state } = load({ failWrites: true });
    await assert.rejects(cache.save("", [{ item: item("a"), print }]), /quota/);
    assert.equal(state.open, 0);
  });
  it("deletes everything", async () => {
    const { cache, rows, state } = load();
    await cache.save("", [{ item: item("a"), print }]);
    await cache.clear();
    assert.deepEqual([rows.size, state.deleted], [0, 1]);
  });
});
