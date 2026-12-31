"use strict";
// Google フォトの整理の純粋ロジック。誤削除に直結する判断（組み分け・最初の選択・送信対象の決定）と、
// 応答の形が変わったときに「0 件」と取り違えないことを固定する。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const context = vm.createContext({ URL });
vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/lib/google-photos-core.js"), "utf8"), context);
const Core = context.__cpaGooglePhotos;
const plain = (value) => JSON.parse(JSON.stringify(value));
const isFormatError = (error) => error instanceof Core.FormatError;

const row = (key, { thumb = "https://lh3.googleusercontent.com/" + key, w = 400, h = 300, at = 1000, dedup = "d-" + key, uploaded = 1, flags, extra = {} } = {}) =>
  [key, [thumb, w, h], at, dedup, 0, uploaded, null, flags, extra];
const item = (key, extra = {}) => ({
  mediaKey: key, dedupKey: "d-" + key, thumb: "", width: 400, height: 300, takenAt: 5000, uploadedAt: 1,
  favorite: false, inAlbum: false, archived: false, video: false, fileName: "a.jpg", size: 10, spaceTaken: 10, owned: true, ...extra,
});
/** 32×32 の RGBA を明るさの関数から作る。 */
const image = (light) => {
  const data = new Uint8ClampedArray(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) data.fill(light(x, y), (y * 32 + x) * 4, (y * 32 + x) * 4 + 3);
  return data;
};
const scene = (x, y) => 128 + 60 * Math.sin(x / 5) + 50 * Math.cos((y + x / 2) / 7) + (x > 20 && y < 9 ? 40 : 0);
const other = (x, y) => 128 + 70 * Math.sin(y / 3) + 40 * Math.cos((x * y) / 60);
const scenePrint = Core.fingerprint(image(scene));

describe("parseEnvelope", () => {
  const line = (id, payload) => JSON.stringify([["wrb.fr", id, payload, null]]);
  it("finds the payload among length lines and other rpc ids", () => {
    const body = [")]}'", "", "123", line("other", "[1]"), "45", line("lcxiM", "[[],null]")].join("\n");
    assert.deepEqual(plain(Core.parseEnvelope("lcxiM", body)), [[], null]);
  });
  it("reports a broken payload as a format change", () => {
    assert.throws(() => Core.parseEnvelope("lcxiM", line("lcxiM", "[1")), isFormatError);
  });
  it("rejects a failed call and a response without the rpc id", () => {
    assert.throws(() => Core.parseEnvelope("lcxiM", line("lcxiM", null)), isFormatError);
    assert.throws(() => Core.parseEnvelope("lcxiM", "<html>wrb.fr</html>"), isFormatError);
  });
});

describe("parseLibraryPage", () => {
  it("reads the fields that decide what may be deleted", () => {
    const page = Core.parseLibraryPage([[row("a", { flags: [[27]], extra: { 163238866: [1], 76647426: [1200] } }), row("b")], "next"]);
    assert.deepEqual(plain(page.items.map(({ mediaKey, dedupKey, favorite, video, duration, owned }) => ({ mediaKey, dedupKey, favorite, video, duration, owned }))), [
      { mediaKey: "a", dedupKey: "d-a", favorite: true, video: true, duration: 1200, owned: false },
      { mediaKey: "b", dedupKey: "d-b", favorite: false, video: false, duration: 0, owned: true },
    ]);
    assert.equal(page.next, "next");
  });
  it("drops rows whose thumbnail is not on Google's image hosts", () => {
    const urls = ["https://evil.example/x", "http://lh3.googleusercontent.com/x", "https://googleusercontent.com.evil.example/x", "https://u@lh3.googleusercontent.com/x"];
    const page = Core.parseLibraryPage([[row("ok"), ...urls.map((thumb, i) => row("n" + i, { thumb }))], null]);
    assert.deepEqual(plain(page.items.map((entry) => entry.mediaKey)), ["ok"]);
  });
  it("treats an empty library as empty but unreadable rows as a format change", () => {
    assert.deepEqual(plain(Core.parseLibraryPage([null, null])), { items: [], next: null, skipped: 0 });
    assert.throws(() => Core.parseLibraryPage([[["a"], ["b"]], null]), isFormatError);
    assert.throws(() => Core.parseLibraryPage({}), isFormatError);
  });
});

describe("page marks and partly unreadable rows", () => {
  it("does not take an unreadable page mark for the last page", () => {
    for (const parse of [Core.parseLibraryPage, Core.parseAlbumsPage]) assert.throws(() => parse([[], ["next"]]), isFormatError);
    assert.throws(() => Core.parseAlbumItemsPage([null, [], 5]), isFormatError);
  });
  it("leaves out a row whose favorite mark cannot be known, and counts it", () => {
    const page = Core.parseLibraryPage([[row("a"), row("b").slice(0, 8)], null]);
    assert.deepEqual([page.items.length, page.skipped], [1, 1]);
  });
});

describe("album pages", () => {
  it("fail when even one row is unreadable, so protection is never partial", () => {
    assert.deepEqual(plain(Core.parseAlbumsPage([[["al1"], ["al2", { 72930366: [0, 0, 0, 7] }]], "n"])), { albums: [{ key: "al1", count: null }, { key: "al2", count: 7 }], next: "n" });
    assert.deepEqual(plain(Core.parseAlbumItemsPage([null, [row("a")], null])), { dedupKeys: ["d-a"], next: null });
    assert.throws(() => Core.parseAlbumsPage([[["al1"], []], null]), isFormatError);
    assert.throws(() => Core.parseAlbumItemsPage([null, [row("a"), ["b"]], null]), isFormatError);
  });
});

describe("mergeLibrary", () => {
  it("picks the same row however the rows arrive", () => {
    const rows = [item("a", { dedupKey: "D" }), item("b", { dedupKey: "D", favorite: true })];
    assert.deepEqual(Core.mergeLibrary(rows, new Set()), Core.mergeLibrary(rows.toReversed(), new Set()));
  });
  it("merges rows of one dedupKey, keeps a favorite mark from any row, marks album items and drops others' photos", () => {
    const merged = Core.mergeLibrary([item("a"), item("a2", { dedupKey: "d-a", favorite: true }), item("b"), item("c", { owned: false })], new Set(["d-b"]));
    assert.deepEqual(plain(merged.map(({ mediaKey, favorite, inAlbum }) => [mediaKey, favorite, inAlbum])), [["a", true, false], ["b", false, true]]);
  });
});

describe("selectRange", () => {
  const at = (day, hour = 12) => new Date(2026, 0, day, hour).getTime();
  const items = [item("d1", { takenAt: at(1, 0) }), item("d2", { takenAt: at(2, 23), video: true }), item("d3", { takenAt: at(3, 0), favorite: true }), item("d4", { takenAt: at(4), inAlbum: true }), item("none", { takenAt: 0 })];
  const pick = (options) => plain(Core.selectRange(items, { from: "", to: "", kind: "all", keepFavorites: false, keepAlbums: false, ...options })?.map((entry) => entry.mediaKey) ?? null);
  it("includes both end days and never items without a date", () => {
    assert.deepEqual(pick({ from: "2026-01-01", to: "2026-01-02" }), ["d1", "d2"]);
    assert.deepEqual(pick({ from: "2026-01-03" }), ["d3", "d4"]);
    assert.deepEqual(pick({ to: "2026-01-04" }), ["d1", "d2", "d3", "d4"]);
  });
  it("filters by type and protects favorites and album items", () => {
    assert.deepEqual(pick({ to: "2026-01-09", kind: "video" }), ["d2"]);
    assert.deepEqual(pick({ to: "2026-01-09", kind: "photo", keepFavorites: true, keepAlbums: true }), ["d1"]);
  });
  it("refuses a missing, malformed or reversed range instead of matching everything", () => {
    assert.deepEqual([pick({}), pick({ from: "0024-01-01" }), pick({ from: "x", to: "2026-01-02" }), pick({ from: "2026-01-02", to: "x" }), pick({ from: "2026-01-03", to: "2026-01-02" })], [null, null, null, null, null]);
  });
});

describe("fingerprint / compare", () => {
  const landscape = { width: 400, height: 300 };
  it("matches the same scene through brightness changes and rejects another scene", () => {
    const brighter = Core.fingerprint(image((x, y) => scene(x, y) * 0.9 + 12));
    assert.ok(Core.compare(landscape, landscape, scenePrint, brighter) >= Core.SIMILAR);
    assert.ok(Core.compare(landscape, landscape, scenePrint, Core.fingerprint(image(other))) < Core.SIMILAR);
  });
  it("matches a photo turned by 90 or 180 degrees only when the shape fits", () => {
    const quarter = Core.fingerprint(image((x, y) => scene(y, 31 - x)));
    const half = Core.fingerprint(image((x, y) => scene(31 - x, 31 - y)));
    assert.ok(Core.compare(landscape, { width: 300, height: 400 }, scenePrint, quarter) >= Core.SIMILAR);
    assert.ok(Core.compare(landscape, landscape, scenePrint, half) >= Core.SIMILAR);
    assert.equal(Core.compare(landscape, { width: 300, height: 300 }, scenePrint, scenePrint), 0);
    assert.equal(Core.compare(landscape, { width: 0, height: 0 }, scenePrint, scenePrint), 0);
  });
  it("has no fingerprint for a flat image", () => {
    assert.equal(Core.fingerprint(image(() => 0)), null);
  });
});

describe("createMatcher", () => {
  it("finds exactly the pairs that comparing every photo finds, also at the limit and for rotated photos", () => {
    let seed = 7;
    const random = (limit) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % limit; };
    const size = 24;
    const photos = [];
    const prints = [];
    for (let i = 0; i < 400; i++) {
      // 20 種類の元から、周波数を 0〜15 ビット、ほかを少し変え、向きも変えたものを作る。
      const base = Int32Array.from({ length: size }, (_, word) => Math.imul((i % 20) * 24 + word + 1, 0x9e3779b1));
      const turn = random(4);
      const print = Int32Array.from({ length: size }, (_, word) => base[(word + turn * 6) % size]);
      for (let flips = random(16); flips > 0; flips--) for (let side = 0; side < 4; side++) print[side * 6 + 4 + random(2)] ^= 1 << random(32);
      for (let flips = random(6); flips > 0; flips--) print[random(4) * 6 + random(4)] ^= 1 << random(32);
      prints.push(print);
      photos.push(turn % 2 ? { width: 300, height: 400 } : { width: 400, height: 300 });
    }
    const matches = Core.createMatcher(photos, prints);
    let total = 0;
    for (let i = 0; i < photos.length; i++) {
      const expected = photos.map((_, j) => j).filter((j) => j > i && Core.compare(photos[i], photos[j], prints[i], prints[j]) >= Core.SIMILAR);
      assert.deepEqual(plain(matches(i)), expected);
      total += expected.length;
    }
    assert.ok(total > 100, "似た組が少なすぎる: " + total);
  });
});

describe("isNearlySame", () => {
  const same = (extra, print = scenePrint) => Core.isNearlySame(item("a"), item("b", extra), scenePrint, print);
  it("accepts a copy whose file size differs, because Google Photos already merges identical files", () => {
    const named = (a, b) => Core.isNearlySame(item("a", { fileName: a }), item("b", { fileName: b, size: 9 }), scenePrint, scenePrint);
    for (const [a, b] of [["IMG_1.jpg", "IMG_1.JPG"], ["IMG_1.jpg", "IMG_1 (1).jpg"], ["trip (1).jpg", "trip (1) (2026-10-31T22_09_39.186).jpg"], ["trip (1).jpg", "trip (1) - Copy.jpg"], ["IMG_1 (2026-10-31T22_09_39.186).HEIC", "IMG_1.HEIC"], ["Game_20240117_224106(1).png", "Game_20240117_224106.png"], ["IMG_1.heic", "IMG_1.jpg"], ["IMG_1.jpg", "IMG_1 - コピー.jpg"], ["IMG_1.jpg", "received_abc.jpeg"]]) assert.equal(named(a, b), true, a + " / " + b);
    // 連写・編集版・RAW と JPEG の組・名前不明
    for (const [a, b] of [["IMG_1.jpg", "IMG_2.jpg"], ["IMG_1.jpg", "IMG_1-edited.jpg"], ["IMG_1~2.jpg", "IMG_1.jpg"], ["IMG_1.dng", "IMG_1.jpg"], ["IMG_1.jpg", ""],
      ["trip (1).jpg", "trip (2).jpg"], ["20200101_120000.jpg", "20200101_120000(0).jpg"], ["PXL_20200101_120000.jpg", "PXL_20200101_120000(0).jpg"], ["trip (1).jpg", "trip (2) (2026-10-31T22_09_39.186).jpg"], ["trip (2).jpg", "trip (1) - Copy.jpg"],
      ["20200101_120000.jpg", "20200101_120000(0) (2026-10-31T22_09_39.186).jpg"], ["IMG_1 (2026-10-31T22_09_39.186).jpg", "IMG_1 (2026-10-31T22_09_39.686).jpg"], ["IMG_E1234.JPG", "IMG_1234.JPG"],
      ["00000IMG_00000_BURST20200101120000_COVER.jpg", "00001IMG_00001_BURST20200101120000.jpg"],
      ["PXL_1.PORTRAIT-01.COVER.jpg", "PXL_1.PORTRAIT-02.ORIGINAL.jpg"]]) assert.equal(named(a, b), false, a + " / " + b);
  });
  it("tells apart pictures that differ only in color or in a small area", () => {
    const pixels = image(scene);
    const same = (edit, extra) => { const copy = Uint8ClampedArray.from(pixels); for (let i = 0; i < 1024; i++) edit(copy, i * 4, i); return Core.isNearlySame(item("a", { size: 2000000 }), item("b", { size: 1500000, ...extra }), scenePrint, Core.fingerprint(copy)); };
    const tint = (data, at) => { data[at] = Math.max(0, data[at] - 18); };
    assert.equal(same((data, at, i) => { data[at] += i % 2 ? 4 : -4; }), true);
    assert.equal(same(tint), false);
    // 容量がほぼ同じ同名のファイルは、色の情報だけが違う複製
    assert.deepEqual([same(tint, { size: 1997000 }), same(tint, { size: 1996000 }), same(tint, { size: 1997000, fileName: "z.jpg" })], [true, false, false]);
    assert.equal(same((data, at) => { data[at] = 255; data[at + 2] = 0; }, { size: 1997000 }), false);
  });
  it("needs the same dimensions, time and look", () => {
    assert.deepEqual([same({}), same({ fileName: "z.jpg" })], [true, true]);
    assert.deepEqual([same({ width: 401 }), same({ takenAt: 6000 }), same({}, Core.fingerprint(image(other)))], [false, false, false]);
  });
  it("accepts the 16-megapixel copy made by Google, but no other smaller or edited picture", () => {
    const big = { width: 6000, height: 4000, size: 12065372, fileName: "R0000394.JPG" };
    const small = { width: 4898, height: 3265, size: 2164795, fileName: "R0000394.JPG" };
    const shifted = (by) => { const data = image(scene); for (let i = 0; i < 1024; i++) data[i * 4] = Math.max(0, data[i * 4] - by); return Core.fingerprint(data); };
    const check = (keep, copy, print = scenePrint) => Core.isNearlySame(item("a", { ...big, ...keep }), item("b", { ...small, ...copy }), scenePrint, print);
    assert.deepEqual([check(), check({}, {}, shifted(3)), check({}, { fileName: "R0000394 (1).JPG" })], [true, true, true]);
    assert.deepEqual([
      check({}, {}, shifted(7)), // 弱い編集
      check({}, { fileName: "R0000394-編集済み.JPG" }),
      check({}, { size: 12065000 }), // 容量が元のままの編集版
      check({}, { width: 3000, height: 2000 }), // ほかの縮小版
      check({}, { width: 4618, height: 3464 }), // 切り抜き
      check(small, big), // 小さい方を残して元を消さない
      check({ width: 9792, height: 6528 }, { width: 4896, height: 3264 }), // 拡大版とカメラの原本
      check({ size: 0 }), check({}, { size: 0 }), check({}, { size: 14000000 }), // 容量が不明・小さい方が重い
    ], Array(10).fill(false));
    for (const [w, h, x, y] of [[6880, 2880, 6182, 2588], [8064, 6048, 4618, 3464], [3537, 4665, 3482, 4593], [7647, 4317, 5323, 3005]]) {
      assert.equal(check({ width: w, height: h }, { width: x, height: y }), true, w + "x" + h);
    }
  });
  it("does not select an original that is larger than the protected copy, nor a photo with motion when only a still would stay", () => {
    const check = (keep, copy) => Core.isNearlySame(item("a", keep), item("b", copy), scenePrint, scenePrint);
    assert.deepEqual([check({ size: 300000, favorite: true }, { size: 5000000 }), check({ size: 300000, favorite: true }, { size: 303000 }), check({ size: 5000000 }, { size: 300000 })], [false, true, true]);
    assert.deepEqual([check({}, { motion: true }), check({ motion: true }, { motion: true }), check({ motion: true }, {})], [false, true, true]);
    const { items } = Core.parseLibraryPage([[row("live", { extra: { 146008172: [null, 2204] } }), row("still")], null]);
    assert.deepEqual(plain(items.map((entry) => entry.motion)), [true, false]);
  });
  it("does not trust missing details", () => {
    assert.equal(Core.isNearlySame(item("a", { size: 0, fileName: "" }), item("b", { size: 0, fileName: "" }), scenePrint, scenePrint), false);
    assert.equal(Core.isNearlySame(item("a", { takenAt: 0 }), item("b", { takenAt: 0 }), scenePrint, scenePrint), false);
  });
});

describe("videos", () => {
  const movie = (key, extra) => item(key, { video: true, duration: 60000, width: 3440, height: 1440, size: 72000000, fileName: "a.mp4", ...extra });
  const alike = (a, b) => Core.compare(a, b, scenePrint, scenePrint) >= Core.SIMILAR;
  it("are compared only with videos of about the same length", () => {
    assert.deepEqual([
      alike(movie("a"), movie("b", { duration: 60900 })),
      alike(movie("a"), movie("b", { duration: 61100 })), // 切り出し・始まりが同じ別の動画
      alike(movie("a"), movie("b", { duration: 0 })),
      alike(movie("a"), item("b", { width: 3440, height: 1440 })),
    ], [true, false, false, false]);
  });
  it("are selected only when the file is the same or was clearly compressed", () => {
    const check = (copy, keep, print = scenePrint) => Core.isNearlySame(movie("a", keep), movie("b", copy), scenePrint, print);
    assert.deepEqual([
      check({ size: 8000000, duration: 60050 }), // Google の圧縮版
      check({ size: 8000000, fileName: "a (1).MP4" }), check({ size: 70000000, duration: 60200 }), // 容量が少しだけ違う圧縮版・境界
      check({ size: 72000152, width: 1920, height: 804 }), // 中身が同じで、寸法だけ縮小後の値
    ], [true, true, true, true]);
    assert.deepEqual([
      check({ size: 8000000, fileName: "a.mov" }), check({ size: 8000000, fileName: "export.mp4" }), // 変換・書き出しの元かもしれない
      check({ size: 8000000, duration: 60201 }), // 境界
      check({ size: 72000000 }, { size: 8000000, favorite: true }), // 圧縮版を残して元を消さない
      check({ size: 8000000, width: 1920, height: 804 }),
      check({ size: 8000000, duration: 60300 }),
      check({ size: 8000000, takenAt: 6000 }),
      check({ size: 8000000, fileName: "b1.mp4" }, { fileName: "b2.mp4" }),
      check({ size: 0 }), check({ size: 8000000 }, { size: 0 }), check({ duration: 0 }, { duration: 0 }),
      check({ size: 8000000 }, {}, Core.fingerprint(image(other))),
      check({ video: false, duration: 0 }),
    ], Array(13).fill(false));
  });
  it("are matched by name, time and length even when the first frame differs or is black", () => {
    const tinted = (amount, everywhere) => { const print = Int32Array.from(scenePrint); const bytes = new Uint8Array(print.buffer, 96); for (let i = 0; i < bytes.length; i += everywhere ? 1 : 32) bytes[i] += bytes[i] < 128 ? amount : -amount; return print; };
    const otherPrint = Core.fingerprint(image(other));
    const check = (copy, a = scenePrint, b = scenePrint) => Core.isNearlySame(movie("a"), movie("b", copy), a, b);
    assert.deepEqual([
      check({ size: 72000512, duration: 60900 }, scenePrint, otherPrint), // 付加情報だけの差
      check({ size: 72000152 }, null, null), check({ size: 8000000 }, null, null),
      check({ size: 8000000 }, scenePrint, tinted(16)),
    ], Array(4).fill(true));
    assert.deepEqual([
      check({ size: 72000513, duration: 60900 }, scenePrint, otherPrint),
      check({ size: 72000152, fileName: "c.mp4" }, null, null), check({ size: 72000152, takenAt: 6000 }, null, null),
      check({ size: 8000000 }, null, scenePrint), Core.isNearlySame(movie("a"), movie("b", { size: 8000000 })), // 絵を読めなかった
      check({ size: 8000000 }, scenePrint, tinted(17)),
      check({ size: 8000000 }, scenePrint, tinted(12, true)), // 色調を変えた版
      Core.isVideoPair(item("a"), item("b"), scenePrint, scenePrint), // 写真
    ], Array(8).fill(false));
    const later = { takenAt: movie("a").takenAt + 1000 };
    const list = [movie("a"), movie("late", later), item("photo"), movie("small", { width: 1920 }), movie("b")];
    const pairs = (prints) => plain(Core.findVideoPairs(list, new Map(prints)).map((pair) => pair.map((entry) => entry.mediaKey)));
    const dim = new Map([["a", null], ["late", null], ["photo", null], ["small", null]]);
    assert.deepEqual(pairs(dim), [["a", "late"], ["a", "b"]]);
    assert.deepEqual([...Core.videoCandidates(list, dim)].sort(), ["a", "b", "late"]);
    const dark = (extra, print = null) => [Core.isVideoPair, Core.isNearlySame].map((test) => test(movie("a"), movie("b", { ...later, ...extra }), print, print));
    assert.deepEqual([dark(), dark({ fileName: "c.mp4" }), dark({}, scenePrint)], [[true, false], [false, false], [false, false]]);
    assert.deepEqual(plain(Core.findVideoPairs(list, new Map()).map((pair) => pair.map((entry) => entry.mediaKey))), [["a", "b"]]);
  });
  it("keep the original when a compressed favorite leads the group", async () => {
    const items = [movie("fav", { size: 8000000, favorite: true }), movie("original"), movie("small", { size: 8000100 })];
    const all = new Map(items.map((entry) => [entry.mediaKey, new Set(items.filter((x) => x !== entry).map((x) => x.mediaKey))]));
    const [group] = await Core.buildGroups(items, all, new Map(items.map((entry) => [entry.mediaKey, scenePrint])));
    assert.deepEqual([group.items.length, [...group.suggested]], [3, ["small"]]);
  });
  it("have no fingerprint when only the play mark is visible", () => {
    const marked = image((x, y) => ((x - 16) ** 2 + (y - 16) ** 2 < 16 ? 255 : 0));
    assert.notEqual(Core.fingerprint(marked), null);
    assert.equal(Core.fingerprint(marked, true), null);
    assert.deepEqual(plain(Core.fingerprint(image(scene), true)), plain(scenePrint));
  });
  it("stay videos when their length can't be read", () => {
    const { items } = Core.parseLibraryPage([[[], [0], [null, 1]].map((value, i) => row("v" + i, { extra: { 76647426: value } })), null]);
    assert.deepEqual(plain(items.map(({ video, duration }) => [video, duration])), Array(3).fill([true, 0]));
  });
  it("show their length", () => {
    assert.deepEqual([400, 65000, 3725000].map(Core.formatDuration), ["0:01", "1:05", "1:02:05"]);
  });
});

describe("buildGroups", () => {
  const build = async (items, pairs) => {
    const neighbours = new Map();
    for (const [a, b] of pairs) for (const [from, to] of [[a, b], [b, a]]) neighbours.set(from, (neighbours.get(from) ?? new Set()).add(to));
    return plain((await Core.buildGroups(items, neighbours, new Map(items.map((entry) => [entry.mediaKey, scenePrint]))))
      .map((group) => ({ items: group.items.map((entry) => entry.mediaKey), suggested: [...group.suggested] })));
  };
  it("does not chain A-B and B-C into one group", async () => {
    const groups = await build([item("a", { size: 30 }), item("b", { size: 20 }), item("c", { size: 10 })], [["a", "b"], ["b", "c"]]);
    assert.deepEqual(groups.map((group) => group.items), [["a", "b"]]);
  });
  it("keeps favorites first, then album items, then the larger photo", async () => {
    const groups = await build([item("small", { width: 40, height: 30 }), item("big"), item("album", { inAlbum: true }), item("fav", { favorite: true })],
      [["fav", "small"], ["fav", "big"], ["fav", "album"], ["album", "big"]]);
    assert.deepEqual(groups, [{ items: ["fav", "album", "big", "small"], suggested: ["big"] }]);
  });
});

describe("results that are reviewed for a long time", () => {
  it("finds groups with the same time taken", () => {
    const times = (...list) => Core.hasSameTime({ items: list.map((takenAt, i) => item("t" + i, { takenAt })) });
    assert.deepEqual([times(5000, 9000, 5999), times(5000, 6000), times(0, 0)], [true, false, false]);
  });
  it("drops from the selection what changed after the search, and the whole group when the kept one changed", () => {
    const check = (change, picked = ["b", "c"]) => {
      const groups = [{ items: ["a", "b", "c"].map((key) => item(key)), suggested: ["b", "c"] }];
      const selected = new Set(picked);
      const latest = ["a", "b", "c"].map((key) => item(key));
      const dropped = Core.refreshGroups(groups, selected, change(latest));
      return [dropped, [...selected].join(""), groups[0].items.map((entry) => entry.mediaKey).join(""), plain(groups[0].suggested).join("")];
    };
    const edit = (key, extra) => (items) => items.map((entry) => (entry.mediaKey === key ? { ...entry, ...extra } : entry));
    const thumb = "https://lh3.googleusercontent.com/edited";
    assert.deepEqual(check((items) => items), [0, "bc", "abc", "bc"]);
    assert.deepEqual(check(edit("b", { favorite: true })), [1, "c", "abc", "bc"]);
    assert.deepEqual(check(edit("b", { inAlbum: true })), [1, "c", "abc", "bc"]);
    assert.deepEqual(check(edit("b", { thumb })), [1, "c", "abc", "c"]);
    assert.deepEqual(check((items) => items.filter((entry) => entry.mediaKey !== "b")), [1, "c", "ac", "c"]);
    assert.deepEqual(check(edit("a", { thumb })), [2, "", "abc", ""]);
    assert.deepEqual(check((items) => items.slice(1)), [2, "", "bc", ""]);
  });
});

describe("archived photos", () => {
  const build = async (items) => {
    const all = new Map(items.map((entry) => [entry.mediaKey, new Set(items.filter((other) => other !== entry).map((other) => other.mediaKey))]));
    const [group] = await Core.buildGroups(items, all, new Map(items.map((entry) => [entry.mediaKey, scenePrint])));
    return [group.items.map((entry) => entry.mediaKey).join(""), [...group.suggested].sort().join(""), [...group.same].sort().join("")];
  };

  it("reads the archived mark of a row", () => {
    const marked = row("a");
    marked.splice(8, 0, null, null, null, null, null, true);
    const short = row("c");
    short.splice(8, 0, null, null, null, null, null);
    const page = Core.parseLibraryPage([[marked, row("b"), short], null]);
    assert.deepEqual(plain(page.items.map((entry) => entry.archived)), [true, false, false]);
  });
  it("treats a photo as visible when any of its rows is visible", () => {
    const merged = (first, second) => Core.mergeLibrary([item("a", { archived: first }), item("a2", { dedupKey: "d-a", archived: second })], new Set())[0].archived;
    assert.deepEqual([merged(true, false), merged(false, true), merged(true, true), merged(false, false)], [false, false, true, false]);
  });
  it("never selects a visible copy to keep an archived one", () => {
    const check = (keep, other) => Core.isNearlySame(item("a", keep), item("b", other), scenePrint, scenePrint);
    assert.deepEqual([check({ archived: true }, {}), check({}, { archived: true }), check({ archived: true }, { archived: true })], [false, true, true]);
    const movie = { video: true, duration: 1000, fileName: "a.mp4" };
    assert.equal(check({ ...movie, archived: true }, movie), false);
  });
  it("keeps the visible one of equal copies, but never drops a larger archived original", async () => {
    assert.deepEqual(await build([item("a", { archived: true }), item("b", { uploadedAt: 9 })]), ["ba", "a", "a"]);
    assert.deepEqual(await build([item("a", { archived: true, size: 11 }), item("b")]), ["ab", "", ""]);
    assert.deepEqual(await build([item("a", { archived: true }), item("b", { archived: true })]), ["ab", "b", "b"]);
  });
  it("clears the selection when the kept one gets archived after the search, but not a choice made with it already archived", () => {
    const check = (before, after, picked = ["b"]) => {
      const groups = [{ items: ["a", "b"].map((key) => item(key, { archived: before.includes(key) })), suggested: ["b"], same: ["b"] }];
      const selected = new Set(picked);
      const dropped = Core.refreshGroups(groups, selected, ["a", "b"].map((key) => item(key, { archived: after.includes(key) })));
      return [dropped, [...selected].join(""), plain(groups[0].suggested).join(""), plain(groups[0].same).join(""), groups[0].items.map((entry) => Number(entry.archived)).join("")];
    };
    assert.deepEqual(check("", "a"), [1, "", "", "", "10"]);
    assert.deepEqual(check("", "a", []), [0, "", "", "", "10"]);
    assert.deepEqual(check("", "ab"), [0, "b", "b", "b", "11"]);
    assert.deepEqual(check("", "b"), [0, "b", "b", "b", "01"]);
    assert.deepEqual(check("a", "a"), [0, "b", "b", "b", "10"]);
    // 選んだアーカイブの写真が後から表示へ戻された場合も、残るのがアーカイブだけにならないようにする。
    assert.deepEqual(check("ab", "a"), [1, "", "", "", "10"]);
  });
});

describe("many videos that all look dark", () => {
  it("links each one to a limited number of others without losing any", () => {
    const items = Array.from({ length: 1500 }, (_, i) => item("v" + i, { video: true, duration: 60000, takenAt: 5000 + i * 2000, fileName: "a.mp4" }));
    const prints = new Map(items.map((entry) => [entry.mediaKey, null]));
    const pairs = Core.findVideoPairs(items, prints);
    assert.ok(pairs.length <= 150000);
    assert.equal(new Set(pairs.flat().map((entry) => entry.mediaKey)).size, 1500);
    assert.equal(Core.videoCandidates(items, prints).size, 1500);
  });
});

describe("copies inside a group", () => {
  it("keeps one of each color when the group mixes several colors", async () => {
    const tinted = (shift) => { const data = image(scene); for (let i = 0; i < 1024; i++) data[i * 4] = Math.max(0, data[i * 4] - shift); return Core.fingerprint(data); };
    const items = [item("red1", { size: 90 }), item("red2", { size: 80 }), item("blue1", { size: 70, takenAt: 900000 }), item("blue2", { size: 60, takenAt: 900000 }), item("blue3", { size: 70, takenAt: 900000, favorite: true })];
    const prints = new Map(items.map((entry) => [entry.mediaKey, entry.mediaKey.startsWith("red") ? scenePrint : tinted(60)]));
    const all = new Map(items.map((entry) => [entry.mediaKey, new Set(items.filter((other) => other !== entry).map((other) => other.mediaKey))]));
    const [group] = await Core.buildGroups(items, all, prints);
    assert.deepEqual([group.items.length, [...group.suggested].sort()], [5, ["blue1", "blue2", "red2"]]);
  });
});

describe("keepReason", () => {
  it("tells why the first one is suggested, and nothing when both are equal", () => {
    const reason = (first, second = {}) => Core.keepReason({ items: [item("a", first), item("b", second)] });
    assert.deepEqual([reason({ favorite: true }), reason({ inAlbum: true }), reason({ width: 500 }), reason({ size: 11 }), reason({}), reason({ size: 11, inAlbum: true }, { inAlbum: true })],
      ["favorite", "album", "pixels", "size", "", "size"]);
  });
});

describe("order of groups", () => {
  it("puts the group that frees the most first, not counting protected photos", async () => {
    const items = [item("a", { spaceTaken: 5 }), item("b", { spaceTaken: 5 }), item("c", { spaceTaken: 90, favorite: true }), item("d", { spaceTaken: 90, inAlbum: true }), item("e", { spaceTaken: 7 }), item("f", { spaceTaken: 7 })];
    const pairs = new Map([["a", "b"], ["c", "d"], ["e", "f"]].flatMap(([x, y]) => [[x, new Set([y])], [y, new Set([x])]]));
    const groups = await Core.buildGroups(items, pairs, new Map(items.map((entry) => [entry.mediaKey, scenePrint])));
    assert.deepEqual(plain(groups.map((group) => [group.items[0].mediaKey, Core.freeable(group)])), [["e", 7], ["a", 5], ["c", 0]]);
  });
});

describe("parseStorage", () => {
  it("gives the share of Google Photos only when it is plausible", () => {
    const storage = (...values) => plain(Core.parseStorage([0, 0, 0, 0, 0, 0, values]));
    assert.deepEqual(storage(10, 15, 0, 4), { used: 10, total: 15, photos: 4 });
    assert.equal(storage(10, 15).photos, null);
    assert.equal(storage(10, 15, 0, 11).photos, null);
    assert.equal(storage(), null);
  });
});

describe("resolveSelection", () => {
  const resolve = (groups, keys) => plain(Core.resolveSelection(groups.map((items) => ({ items })), new Set(keys)).map((entry) => entry.mediaKey));
  it("skips a group whose photos are all selected", () => {
    assert.deepEqual(resolve([[item("a"), item("b")], [item("c"), item("d")]], ["a", "b", "d"]), ["d"]);
  });
  it("never removes the dedupKey of a photo that stays, in this or another group", () => {
    assert.deepEqual(resolve([[item("a"), item("b", { dedupKey: "d-a" })], [item("c"), item("d", { dedupKey: "x" })], [item("e", { dedupKey: "x" }), item("f")]], ["b", "d", "f"]), ["f"]);
  });
});

describe("accountPrefix / formatBytes / parseInfo", () => {
  it("reads the account prefix only at the start", () => {
    assert.deepEqual(["/u/1/photo/x", "/u/12", "/photo/u/1", "/u/x"].map(Core.accountPrefix), ["/u/1", "/u/12", "", ""]);
  });
  it("formats sizes", () => {
    assert.deepEqual([0, 1536, 1024 ** 3 * 150].map((value) => Core.formatBytes(value, "en")), ["0 B", "1.5 KB", "150 GB"]);
  });
  it("counts storage only for items that use it", () => {
    const info = (key, space) => [key, [null, null, null, key + ".jpg", null, null, null, null, null, 9, space]];
    assert.deepEqual(plain(Core.parseInfo([[null, [info("a", [1, 7]), info("b", [2, 7])]]])), [
      { mediaKey: "a", fileName: "a.jpg", size: 9, spaceTaken: 7 }, { mediaKey: "b", fileName: "b.jpg", size: 9, spaceTaken: 0 }]);
  });
});
