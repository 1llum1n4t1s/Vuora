"use strict";
// Google フォトとの通信。送る内容、再試行する失敗としない失敗、ページングの終わり方を、偽の fetch で確かめる。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const ORIGIN = "https://photos.google.com";
const ok = (rpcid, payload) => ({ ok: true, status: 200, text: async () => JSON.stringify([["wrb.fr", rpcid, JSON.stringify(payload)]]) });
const status = (code) => ({ ok: false, status: code });
const row = (key) => [key, ["https://lh3.googleusercontent.com/" + key, 4, 3], 1000, "d-" + key, 0, 1, null, null, {}];

/** answer(rpcid, args, 回数) が応答を返す。待ち時間は飛ばし、トークンの時間切れだけは tokens: null のとき発火する。 */
const load = (answer, { tokens = { at: "at", sid: "s", bl: "b", path: "/_/PhotosUi/", rapt: "" } } = {}) => {
  const calls = [];
  const waits = [];
  const listeners = new Set();
  const window = {
    location: { origin: ORIGIN, pathname: "/u/1/" }, crypto: { randomUUID: () => "id-" + calls.length },
    URL, URLSearchParams, AbortController,
    AbortSignal: { timeout: () => new AbortController().signal, any: (signals) => AbortSignal.any(signals) },
    setTimeout: (fn, ms) => {
      if (ms === 5000 || ms === 60000) { if (!tokens) queueMicrotask(fn); return 0; }
      waits.push(ms); queueMicrotask(fn); return 0;
    },
    console: { warn() {} },
    clearTimeout: () => {},
    addEventListener: (type, fn) => listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
    createImageBitmap: async () => ({ close() {} }),
    OffscreenCanvas: class { getContext() { return { fillRect() {}, drawImage() {}, getImageData: () => ({ data: "pixels" }) }; } },
    fetch: async (url, options) => {
      if (!options.body) { calls.push({ url }); return answer("thumb", url, calls.length); }
      const [[[rpcid, args]]] = JSON.parse(new URLSearchParams(options.body).get("f.req"));
      calls.push({ rpcid, args: JSON.parse(args), url: new URL(url), options });
      const result = answer(rpcid, JSON.parse(args), calls.length);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  window.window = window;
  const context = vm.createContext(window);
  const self = vm.runInContext("window", context);
  window.postMessage = (data) => {
    if (!tokens) return;
    const { channel, id } = JSON.parse(data);
    queueMicrotask(() => { for (const fn of [...listeners]) fn({ source: self, origin: ORIGIN, data: JSON.stringify({ channel, type: "tokens", id, ...tokens }) }); });
  };
  for (const file of ["src/lib/google-photos-core.js", "src/content/google-photos-api.js"]) vm.runInContext(read(file), context);
  return { api: context.__cpaGooglePhotosApi, Core: context.__cpaGooglePhotos, calls, waits, listeners };
};
const signal = () => new AbortController().signal;

describe("the request", () => {
  it("goes to the page's own origin with the page's values and rejects redirects", async () => {
    const h = load(() => ok("XwAOJf", []));
    await h.api.moveToTrash(["k1", "k2"]);
    const [{ url, args, options }] = h.calls;
    assert.equal(url.origin + url.pathname, ORIGIN + "/_/PhotosUi/data/batchexecute");
    assert.deepEqual([url.searchParams.get("rpcids"), url.searchParams.get("source-path"), url.searchParams.has("rapt")], ["XwAOJf", "/u/1/", false]);
    assert.deepEqual([options.method, options.credentials, options.redirect, new URLSearchParams(options.body).get("at")], ["POST", "same-origin", "error", "at"]);
    assert.deepEqual(args, [null, 1, ["k1", "k2"], 3]);
    assert.equal(h.listeners.size, 0);
  });
  it("restores with its own operation", async () => {
    const h = load(() => ok("XwAOJf", []));
    await h.api.restore(["k1"]);
    assert.deepEqual(h.calls[0].args, [null, 3, ["k1"], 2]);
  });
  for (const [name, tokens] of [["no answer from the page", null], ["no token", { at: "", path: "/_/X/" }], ["a path on another host", { at: "a", path: "//evil.example/" }]]) {
    it("is not sent with " + name, async () => {
      const h = load(() => ok("XwAOJf", []), { tokens });
      await assert.rejects(h.api.moveToTrash(["k"]), (error) => error instanceof h.api.SignInError && error.sent === false);
      assert.equal(h.calls.length, 0);
    });
  }
});

describe("retries", () => {
  it("repeats network errors, 429 and 5xx with growing waits, then succeeds", async () => {
    const h = load((id, args, n) => [new Error("offline"), status(503), ok(id, [])][n - 1]);
    await h.api.moveToTrash(["k"]);
    assert.deepEqual([h.calls.length, h.waits], [3, [2000, 4000]]);
  });
  it("gives up a move after six attempts", async () => {
    const h = load(() => status(429));
    await assert.rejects(h.api.moveToTrash(["k"]), (error) => /HTTP 429/.test(error.message) && error.sent === true);
    assert.equal(h.calls.length, 6);
  });
  it("waits for the server when the server is busy", async () => {
    const h = load((id, args, n) => (n <= 2 ? status(429) : ok(id, [[row("a")], null])));
    const { items } = await h.api.listLibrary(signal(), () => {});
    assert.deepEqual([items.length, h.calls.length], [1, 3]);
    assert.ok(Math.max(...h.waits) > 1000);
  });
  it("does not repeat a refusal or an unreadable response", async () => {
    for (const response of [status(400), { ok: true, text: async () => "<html>" }]) {
      const h = load(() => response);
      await assert.rejects(h.api.moveToTrash(["k"]));
      assert.equal(h.calls.length, 1);
    }
  });
  it("treats 400, 401 and 403 as an expired sign-in, counting only the earlier attempts as sent", async () => {
    for (const code of [400, 401, 403]) {
      for (const [before, sent] of [[[], false], [[500], true]]) {
        const h = load((id, args, n) => status(before[n - 1] ?? code));
        await assert.rejects(h.api.moveToTrash(["k"]), (error) => error instanceof h.api.SignInError && error.sent === sent);
        assert.equal(h.calls.length, before.length + 1);
      }
      const reading = load(() => status(code));
      await assert.rejects(reading.api.listLibrary(signal(), () => {}), (error) => error instanceof reading.api.SignInError);
      assert.equal(reading.calls.length, 1);
    }
    const other = load(() => status(404));
    await assert.rejects(other.api.moveToTrash(["k"]), (error) => !(error instanceof other.api.SignInError) && error.sent === true);
  });
  it("stops at once when cancelled", async () => {
    const controller = new AbortController();
    const h = load(() => { controller.abort(); return new Error("aborted"); });
    await assert.rejects(h.api.listLibrary(controller.signal, () => {}));
    assert.equal(h.calls.length, 1);
  });
});

describe("a stop request", () => {
  it("prevents sending, also when it comes before a retry", async () => {
    for (const [allowed, sent] of [[0, false], [1, true]]) {
      let checks = 0;
      const h = load(() => status(503));
      await assert.rejects(h.api.moveToTrash(["k"], () => checks++ < allowed), (error) => error instanceof h.api.StoppedError && error.sent === sent);
      assert.equal(h.calls.length, allowed);
    }
  });
});

describe("listing", () => {
  it("follows every page and reports the running count", async () => {
    const h = load((id, [token]) => ok(id, token ? [[row("b")], null] : [[row("a")], "t1"]));
    const counts = [];
    const { items } = await h.api.listLibrary(signal(), (n) => counts.push(n));
    assert.deepEqual([Array.from(items, (item) => item.mediaKey), counts.at(-1)], [["a", "b"], 2]);
  });
  /** 撮影日時の新しい順の一覧を、日時の指定と続きの印で返す偽のサーバー。 */
  const library = (times, size, strict = false) => load((id, [token, before]) => {
    const from = token ? Number(token) : before === null ? 0 : times.findIndex((time) => (strict ? time < before : time <= before));
    const page = from < 0 ? [] : times.slice(from, from + size).map((time, i) => { const entry = row("p" + (from + i)); entry[2] = time; return entry; });
    return ok(id, [page, from >= 0 && from + size < times.length ? String(from + size) : null]);
  });
  it("reads every item exactly once from several dates at the same time", async () => {
    const day = 86400000;
    const now = 20000 * day;
    for (const times of [
      Array.from({ length: 900 }, (_, i) => now - i * 3 * day),
      // 長い空白・同じ日時の大量の写真・古い写真
      [...Array(40).fill(now), ...Array.from({ length: 50 }, (_, i) => now - 4000 * day - i * day), ...Array(60).fill(now - 9000 * day), 5, 1],
      [now, now - 1],
    ]) {
     for (const strict of [false, true]) {
      const h = library(times, 7, strict);
      let streamed = 0;
      const { items } = await h.api.listLibrary(signal(), (n, page) => { streamed += page.length; });
      assert.deepEqual([items.length, new Set(items.map((item) => item.mediaKey)).size, streamed], [times.length, times.length, times.length]);
     }
    }
  });
  it("does not take an empty range for the end, and fails when older photos show that a range is missing", async () => {
    const day = 86400000;
    const times = Array.from({ length: 900 }, (_, i) => (20000 - i * 3) * day);
    let lost = 0;
    const load2 = (drop, viaToken = false) => load((id, [token, before]) => {
      if (token === "empty") return ok(id, []);
      if (before !== null && drop(before) && !lost++) return ok(id, viaToken ? [null, "empty"] : []);
      const from = token ? Number(token) : before === null ? 0 : times.findIndex((time) => time <= before);
      if (from < 0) return ok(id, []); // 本物は、最も古い写真より前を指定すると空の配列を返す
      return ok(id, [times.slice(from, from + 7).map((time, i) => { const entry = row("p" + (from + i)); entry[2] = time; return entry; }), from + 7 < times.length ? String(from + 7) : null]);
    });
    assert.equal((await load2(() => false).api.listLibrary(signal(), () => {})).items.length, 900);
    // 途中の区間・最も古い写真を含む区間
    for (const [until, viaToken] of [[19000, false], [17400, false], [19000, true], [17400, true]]) {
      lost = 0;
      const broken = load2((before) => before < until * day && before > 17303 * day, viaToken);
      await assert.rejects(broken.api.listLibrary(signal(), () => {}), (error) => error instanceof broken.Core.FormatError);
      assert.ok(lost > 0);
    }
  });
  it("does not add many requests for a small or sparse library", async () => {
    const h = library([2e12, 1e12, 1000], 500);
    await h.api.listLibrary(signal(), () => {});
    assert.equal(h.calls.length, 1);
  });
  it("still reads everything when no date is known", async () => {
    const h = library(Array(20).fill(0), 7);
    assert.equal((await h.api.listLibrary(signal(), () => {})).items.length, 20);
  });
  it("fails instead of looping when the same page mark comes back", async () => {
    const h = load((id) => ok(id, [[row("a")], "same"]));
    await assert.rejects(h.api.listLibrary(signal(), () => {}), (error) => error instanceof h.Core.FormatError);
  });
  it("collects the photos of every album and fails if one album cannot be read", async () => {
    const albums = (bad) => load((id, [first]) => {
      if (id === "Z5xsfc") return ok(id, [[["al1"], ["al2"]], null]);
      return first === bad ? status(404) : ok(id, [null, [row("p-" + first)], null]);
    });
    const { keys, short } = await albums().api.listAlbumKeys(signal(), () => {});
    assert.deepEqual([...keys].sort(), ["d-p-al1", "d-p-al2"]);
    assert.equal(short, 0);
    await assert.rejects(albums("al2").api.listAlbumKeys(signal(), () => {}), /HTTP 404/);
  });
  it("fails when an album that should have photos comes back empty", async () => {
    const read = (albums) => load((id) => ok(id, id === "Z5xsfc" ? [albums, null] : [null, null, null])).api.listAlbumKeys(signal(), () => {});
    const counted = (n) => ["al", { 72930366: [0, 0, 0, n] }];
    await assert.rejects(read([counted(3)]), /items missing/);
    await assert.rejects(read([["al"]]), /no items/);
    assert.equal((await read([counted(0)])).keys.size, 0);
    assert.equal((await read([])).keys.size, 0);
  });
  it("counts an album that returned fewer photos than it has", async () => {
    const h = load((id) => ok(id, id === "Z5xsfc" ? [[["al", { 72930366: [0, 0, 0, 2] }]], null] : [null, [row("a")], null]));
    assert.equal((await h.api.listAlbumKeys(signal(), () => {})).short, 1);
  });
  it("counts an empty album whose size is unknown", async () => {
    const h = load((id, [album]) => ok(id, id === "Z5xsfc" ? [[["al1"], ["al2"]], null] : [null, album === "al1" ? [row("a")] : null, null]));
    assert.equal((await h.api.listAlbumKeys(signal(), () => {})).short, 1);
  });
  it("fails when no details can be read", async () => {
    const h = load((id) => ok(id, []));
    await assert.rejects(h.api.fillInfo([{ mediaKey: "a" }], signal(), () => {}), /no details/);
  });
  it("fills in details by key and leaves items without details unchanged", async () => {
    const h = load((id) => ok(id, [[null, [["a", [null, null, null, "a.jpg", null, null, null, null, null, 9, [1, 7]]]]]]));
    const items = [{ mediaKey: "a", size: 0 }, { mediaKey: "b", size: 0 }];
    await h.api.fillInfo(items, signal(), () => {});
    assert.deepEqual(items, [{ mediaKey: "a", size: 9, fileName: "a.jpg", spaceTaken: 7 }, { mediaKey: "b", size: 0 }]);
  });
});

describe("thumbnails", () => {
  const picture = { ok: true, blob: async () => ({}) };
  it("slows everything down together when the server is busy, and still reads the picture", async () => {
    const h = load((id, url, n) => (n <= 2 ? status(429) : picture));
    const before = h.api.thumbWidth();
    assert.equal(await h.api.readThumb({ thumb: "https://lh3.googleusercontent.com/a" }, signal()), "pixels");
    assert.equal(h.calls.length, 3);
    assert.ok(h.api.thumbWidth() < before && h.api.thumbWidth() >= 6);
    assert.ok(h.waits.length > 0 && Math.max(...h.waits) > 1000);
  });
  it("reports that the server stays busy only when no other picture could be read meanwhile", async () => {
    for (const others of [false, true]) {
      const h = load((id, url) => (url.startsWith("ok") ? picture : status(429)));
      const reading = h.api.readThumb({ thumb: "busy" }, signal());
      if (others) await h.api.readThumb({ thumb: "ok" }, signal());
      await assert.rejects(reading, (error) => /HTTP 429/.test(error.message) && error instanceof h.api.BusyError === !others);
    }
  });
  it("keeps its speed after an ordinary failure and does not repeat a missing picture", async () => {
    const h = load((id, url, n) => (n === 1 ? status(500) : n === 2 ? picture : status(404)));
    const before = h.api.thumbWidth();
    await h.api.readThumb({ thumb: "a" }, signal());
    await assert.rejects(h.api.readThumb({ thumb: "b" }, signal()), /HTTP 404/);
    assert.deepEqual([h.calls.length, h.api.thumbWidth()], [3, before]);
  });
});

describe("pool", () => {
  it("keeps to the limit and starts nothing after a failure", async () => {
    const { api } = load(() => null);
    let running = 0;
    let peak = 0;
    const started = [];
    await assert.rejects(api.pool([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      peak = Math.max(peak, ++running);
      await Promise.resolve();
      running--;
      if (n === 2) throw new Error("bad");
    }), /bad/);
    assert.equal(peak, 2);
    assert.ok(started.length < 6);
  });
});
