"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const G = require("./_load-actions.js");
const { loadContentScript } = require("./_content-harness.js");
const { FakeElement, createDocument, createObserverClass, tree } = require("./_instagram-dom.js");

const CHANNEL = "__cpa_x_media_grid_v1";
const ORIGIN = "https://x.com";
const ID = "123e4567-e89b-42d3-a456-426614174000";
const media = (name) => `https://pbs.twimg.com/media/${name}.jpg`;

class MediaElement extends FakeElement {
  hasAttribute(name) { return this.attributes.has(name); }
  toggleAttribute(name, force) { if (force) this.setAttribute(name, ""); else this.removeAttribute(name); }
  after(...nodes) { for (const node of nodes.reverse()) this.insertAdjacentElement("afterend", node); }
  set href(value) { this.setAttribute("href", value); }
}
const upgrade = (el) => { Object.setPrototypeOf(el, MediaElement.prototype); el.children.forEach(upgrade); return el; };

describe("x-media-grid-main.js", () => {
  const TWEET = {
    extended_entities: {
      media: [
        { type: "video", media_url_https: "https://pbs.twimg.com/v.jpg" },
        { type: "photo", media_url_https: media("B"), original_info: { width: 800, height: 600 }, ext_alt_text: "説明" },
        { type: "photo", media_url_https: media("C") },
      ],
    },
  };
  const load = ({ props = [], top = true } = {}) => {
    const listeners = [];
    const posted = [];
    const assigned = [];
    const link = { __reactFiber$x: props.reduceRight((parent, memoizedProps) => ({ memoizedProps, return: parent }), null) };
    const window = { addEventListener: (type, fn) => listeners.push(fn), postMessage: (data, target) => posted.push([JSON.parse(data), target]) };
    window.top = top ? window : {};
    const location = { origin: ORIGIN, pathname: "/user/media", search: "?filter=photo", assign: (path) => assigned.push(path) };
    const globals = { window, location, document: { querySelector: () => link } };
    loadContentScript("x-media-grid-main.js", globals);
    loadContentScript("x-media-grid-main.js", globals);
    const send = (data, event = {}) => {
      for (const fn of listeners) fn({ source: window, origin: ORIGIN, data: typeof data === "string" ? data : JSON.stringify({ channel: CHANNEL, ...data }), ...event });
    };
    return { listeners, posted, assigned, send };
  };
  const store = (entities) => ({ store: { getState: () => ({ entities: { tweets: { entities } } }) } });
  const request = (extra = {}) => ({ type: "request", id: ID, ids: ["10"], ...extra });

  it("投稿者が保存を許可した動画だけ、最も高画質の MP4 の URL を返す", () => {
    const video = (name, allow, extra = {}) => ({
      type: "video", media_url_https: `https://pbs.twimg.com/thumb/${name}.jpg`,
      ...(allow === undefined ? {} : { allow_download_status: { allow_download: allow } }),
      video_info: { variants: [
        { content_type: "video/mp4", bitrate: 1, url: "low" }, { content_type: "application/x-mpegURL", url: "list" },
        { content_type: "video/mp4", bitrate: 9, url: "high" },
      ] }, ...extra,
    });
    const h = load({ props: [store({ 1: { extended_entities: { media: [
      video("yes", true), video("no", false), video("unset"), video("gif", true, { type: "animated_gif" }),
    ] } }, 2: {} })] });
    h.send({ type: "videos-request", id: ID, posters: ["/thumb/yes", "/thumb/no", "/thumb/unset", "/thumb/gif", "/thumb/unknown", "bad path"] });
    assert.deepStrictEqual(h.posted.map(([data]) => [data.type, data.videos]), [
      ["videos", { "/thumb/yes": "high", "/thumb/no": "", "/thumb/unset": "", "/thumb/gif": "" }],
    ]);
  });

  for (const [name, order] of [["不許可が先", [false, true, true]], ["許可が先", [true, false, true]]]) {
    it(`同じ表紙の動画で許可が食い違えば、保存を許可しない（${name}）`, () => {
      const tweets = Object.fromEntries(order.map((allow, i) => [i + 1, { extended_entities: { media: [{
        type: "video", media_url_https: "https://pbs.twimg.com/media/P.jpg", allow_download_status: { allow_download: allow },
        video_info: { variants: [{ content_type: "video/mp4", url: "high" }] },
      }] } }]));
      const h = load({ props: [store(tweets)] });
      h.send({ type: "videos-request", id: ID, posters: ["/media/P"] });
      assert.deepStrictEqual(h.posted[0][0].videos, { "/media/P": "" });
    });
  }

  it("写真だけを元の並びの番号つきで、1 回だけ自分のオリジンへ返す", () => {
    const h = load({ props: [{}, store({ 10: TWEET })] });
    h.send(request({ ids: ["10", "11"] }));
    assert.deepStrictEqual(h.posted, [[{
      channel: CHANNEL, type: "media", id: ID,
      media: { 10: [
        { n: 2, total: 3, url: media("B"), width: 800, height: 600, alt: "説明" },
        { n: 3, total: 3, url: media("C"), width: 0, height: 0, alt: "" },
      ] },
    }, ORIGIN]]);
  });

  it("context の value にある store も使う", () => {
    const h = load({ props: [{ value: store({ 10: TWEET }) }] });
    h.send(request());
    assert.equal(h.posted[0][0].media[10].length, 2);
  });

  it("store が無いか、読み取りに失敗したら空を返す", () => {
    const broken = { store: { getState: () => { throw new Error("changed"); } } };
    const media = [[], [broken]].map((props) => { const h = load({ props }); h.send(request()); return h.posted[0][0].media; });
    assert.deepStrictEqual(media, [{}, {}]);
  });

  it("形の合わない要求と、よそから届いた要求には答えない", () => {
    const h = load({ props: [store({ 10: TWEET })] });
    for (const data of ["{", { ...request(), channel: "x" }, request({ type: "media" }), request({ id: "1" }), request({ ids: "10" }), request({ pad: "x".repeat(9000) })]) h.send(data);
    h.send(request(), { origin: "https://evil.example" });
    h.send(request(), { source: {} });
    assert.deepStrictEqual(h.posted, []);
  });

  it("open は、X の一覧を残したまま写真ページへ進む", () => {
    const pushed = [];
    const h = load({ props: [{ history: { push: (...args) => pushed.push(args), listen() {} } }] });
    h.send({ type: "open", path: "/user/status/10/photo/2" });
    assert.deepStrictEqual([pushed, h.assigned], [[["/user/status/10/photo/2", { fromApp: true, previousPath: "/user/media?filter=photo" }]], []]);
  });

  it("history が見つからなければ、通常のリンクとして開く", () => {
    const h = load();
    h.send({ type: "open", path: "/user/status/10/photo/2" });
    assert.deepStrictEqual(h.assigned, ["/user/status/10/photo/2"]);
  });

  it("open は写真ページ以外のパスを受け付けない", () => {
    const h = load();
    for (const path of ["//evil.example", "/user/status/10/photo/2?x=1", "/settings", 5]) h.send({ type: "open", path });
    assert.deepStrictEqual(h.assigned, []);
  });

  it("frame の中では何もしない", () => assert.equal(load({ top: false }).listeners.length, 0));
});

describe("x-cleaner.js のメディア欄", () => {
  const item = (index, id, { path = `/user/status/${id}/photo/1`, blur = false, img = true } = {}) => {
    const src = `https://pbs.twimg.com/media/I${id}?format=jpg&name=360x360`;
    const photo = tree("img", { src });
    Object.assign(photo, { src, complete: true, naturalWidth: 100, naturalHeight: 100 });
    const frame = tree("div", {}, img ? [photo] : []);
    frame.filter = blur ? "blur(30px)" : "none";
    const li = tree("li", { id: `verticalGridItem-${index}-profile-photo-grid-0` }, [tree("a", { href: path }, [frame])]);
    li.style.width = "calc(33.3333% - 2.66667px)";
    return li;
  };
  const photos = (...names) => names.map((name, index) => ({ n: index + 1, total: names.length, url: media(name), width: 200, height: 100, alt: "" }));

  const setup = (items, { features = ["mediaExpand"] } = {}) => {
    const document = createDocument();
    const createElement = document.createElement;
    document.createElement = (tag) => upgrade(createElement(tag));
    const row = tree("ul", {}, items);
    document.body.append(row);
    upgrade(document.documentElement);
    const observers = [];
    const posted = [];
    const messageListeners = new Set();
    const window = {
      addEventListener: (type, fn) => { if (type === "message") messageListeners.add(fn); },
      removeEventListener: (type, fn) => messageListeners.delete(fn),
      postMessage: (data) => posted.push(JSON.parse(data)),
    };
    window.top = window;
    const chrome = { runtime: { id: "extension-id" } };
    let config;
    loadContentScript("x-cleaner.js", {
      window, document, chrome,
      location: { pathname: "/user/media", origin: ORIGIN },
      CleanerCore: { subscribe: (value) => { config = value; }, watchInvalidation: () => () => {} },
      StorageKeys: G.StorageKeys, Actions: G.Actions, XCleaner: G.XCleaner,
      MutationObserver: createObserverClass(observers),
      getComputedStyle: (el) => ({ filter: el.filter ?? "none" }),
      crypto: { randomUUID: () => ID },
    });
    config.onUpdate({ active: true, features: G.XCleaner.mergeFeatures(Object.fromEntries(features.map((key) => [key, true]))) });
    const reply = (data, message = {}, event = {}) => {
      for (const fn of [...messageListeners]) fn({ source: window, origin: ORIGIN, data: JSON.stringify({ channel: CHANNEL, type: "media", id: ID, media: data, ...message }), ...event });
    };
    return {
      row, items, posted, chrome, reply, config,
      extras: () => row.querySelectorAll("[data-cpa-x-media-extra]"),
      order: () => row.children.map((li) => li.getAttribute("data-cpa-x-media-extra") ?? "X"),
      rescan: () => observers[0].callback(),
      listening: () => messageListeners.size + document.listenerCount("load") + document.listenerCount("error"),
      settle: () => document.dispatch("load", { target: items[0] }),
      ratios: () => items.map((li) => li.style.getPropertyValue("--cpa-x-media-ratio")),
    };
  };
  const three = () => [item(0, "10"), item(1, "11"), item(2, "12")];

  it("一覧にある投稿をまとめて 1 回だけ問い合わせる", () => {
    const h = setup(three());
    h.rescan();
    assert.deepStrictEqual(h.posted, [{ channel: CHANNEL, type: "request", id: ID, ids: ["10", "11", "12"] }]);
  });

  it("答えの無い投稿の問い合わせは 3 回で止める", () => {
    const h = setup(three());
    for (let i = 0; i < 5; i++) h.reply({});
    assert.equal(h.posted.length, 3);
  });

  it("2 枚目以降を、その投稿の 1 枚目の直後に並べる", () => {
    const h = setup(three());
    h.reply({ 10: photos("A"), 11: photos("B1", "B2", "B3"), 12: photos("C1", "C2") });
    assert.deepStrictEqual(h.order(), ["X", "X", "11/2", "11/3", "X", "12/2"]);
  });

  it("足した画像は、表示用のサイズを Cookie とリファラなしで読み、写真ページへリンクする", () => {
    const h = setup(three());
    h.reply({ 10: photos("A1", "A2"), 11: [], 12: [] });
    const link = h.extras()[0].children[0];
    const { src, crossOrigin, referrerPolicy, alt } = link.children[0];
    assert.deepStrictEqual([link.getAttribute("href"), src, crossOrigin, referrerPolicy, alt],
      ["/user/status/10/photo/2", "https://pbs.twimg.com/media/A2?format=jpg&name=small", "anonymous", "no-referrer", "2/2"]);
  });

  it("走査を繰り返しても、足した要素を作り直さない", () => {
    const h = setup(three());
    h.reply({ 10: photos("A1", "A2"), 11: [], 12: [] });
    const before = h.extras()[0];
    h.rescan();
    assert.deepStrictEqual([h.extras().length, h.extras()[0] === before], [1, true]);
  });

  it("縦横比の表示が ON なら画像ごとの縦横比、OFF なら正方形にする", () => {
    const ratio = (features) => {
      const h = setup(three(), { features });
      h.reply({ 10: photos("A1", "A2"), 11: [], 12: [] });
      return h.extras()[0].style.getPropertyValue("--cpa-x-media-ratio");
    };
    assert.deepStrictEqual([ratio(["mediaExpand"]), ratio(["mediaExpand", "mediaAspectRatio"])], ["1.00000", "2.00000"]);
  });

  for (const [name, total, expected] of [["4 枚とも並ぶ投稿は、両隣より後ろで 1 段にまとめる", 4, ["0", "2", "1"]], ["一部しか並ばない投稿は、まとめない", 5, ["0", "1", "5"]]]) {
    it(name, () => {
      const items = three();
      for (const li of items) Object.assign(li.querySelector("img"), { naturalWidth: 100, naturalHeight: 200 });
      const h = setup(items, { features: ["mediaExpand", "mediaAspectRatio"] });
      const strips = photos("B1", "B2", "B3", "B4").map((photo) => ({ ...photo, total, width: 100, height: 200 }));
      h.reply({ 10: photos("A"), 11: strips, 12: photos("C") });
      assert.deepStrictEqual(h.items.map((li) => li.style.getPropertyValue("--cpa-x-media-order")), [expected[0], expected[1], expected[2]]);
      h.config.onUpdate({ active: false, features: G.XCleaner.mergeFeatures({}) });
      assert.deepStrictEqual(h.items.map((li) => li.style.getPropertyValue("--cpa-x-media-order")), ["", "", ""]);
    });
  }

  it("動画から始まる投稿の写真も並べ、全部は並ばないので複数枚の印を残す", () => {
    const h = setup([item(0, "10", { path: "/user/status/10/video/1" }), item(1, "11"), item(2, "12")]);
    h.reply({ 10: [{ ...photos("A1", "A2")[1], total: 3 }], 11: photos("B1", "B2"), 12: [] });
    assert.deepStrictEqual([h.order(), h.items.map((li) => li.hasAttribute("data-cpa-x-media-expanded"))],
      [["X", "10/2", "X", "11/2", "X"], [false, true, false]]);
  });

  for (const [name, options] of [["ぼかされた", { blur: true }], ["隠された", { img: false }]]) {
    it(`X に${name}投稿は展開しない`, () => {
      const h = setup([item(0, "10", options), item(1, "11"), item(2, "12")]);
      h.reply({ 10: photos("A1", "A2"), 11: [], 12: [] });
      assert.deepStrictEqual(h.order(), ["X", "X", "X"]);
    });
  }

  it("X の画像の配信元でない URL と、番号のおかしい写真は捨てる", () => {
    const h = setup(three());
    const bad = ["https://evil.example/media/A.jpg", "http://pbs.twimg.com/media/A.jpg", "https://pbs.twimg.com/media/A.jpg?x=1", undefined];
    h.reply({ 10: [...bad.map((url, index) => ({ n: index + 2, total: 9, url })), { n: 0, total: 9, url: media("A") }], 11: [], 12: [] });
    assert.deepStrictEqual(h.order(), ["X", "X", "X"]);
  });

  it("問い合わせと合わない答えは使わない", () => {
    const h = setup(three());
    const data = { 10: photos("A1", "A2") };
    h.reply(data, { id: "other" });
    h.reply(data, { channel: "other" });
    h.reply(data, {}, { origin: "https://evil.example" });
    h.reply(data, {}, { source: {} });
    assert.deepStrictEqual(h.order(), ["X", "X", "X"]);
  });

  describe("クリック", () => {
    const click = (event = {}, alive = true) => {
      const h = setup(three());
      h.reply({ 10: photos("A1", "A2"), 11: [], 12: [] });
      h.posted.length = 0;
      if (!alive) h.chrome.runtime.id = undefined;
      const link = h.extras()[0].children[0];
      let prevented = false;
      link.dispatch("click", { currentTarget: link, button: 0, preventDefault: () => { prevented = true; }, stopPropagation() {}, ...event });
      return [prevented, h.posted];
    };

    it("ふつうのクリックは、X の拡大表示を開くよう頼む", () => {
      assert.deepStrictEqual(click(), [true, [{ channel: CHANNEL, type: "open", path: "/user/status/10/photo/2" }]]);
    });
    it("新しいタブで開く操作と、拡張機能の失効後のクリックはブラウザに任せる", () => {
      assert.deepStrictEqual([click({ ctrlKey: true }), click({ button: 1 }), click({}, false)], [[false, []], [false, []], [false, []]]);
    });
  });

  for (const [name, stop] of [
    ["OFF にする", (h) => h.config.onUpdate({ active: false })],
    ["拡張機能が失効する", (h) => { h.chrome.runtime.id = undefined; h.rescan(); }],
  ]) {
    it(`${name}と、足した要素・印・変数・受信を全部外す`, () => {
      const h = setup(three());
      h.reply({ 10: photos("A1", "A2"), 11: [], 12: [] });
      stop(h);
      const marks = [h.row, ...h.items].flatMap((el) => [...el.attributes.keys()].filter((key) => key.startsWith("data-cpa")));
      assert.deepStrictEqual([h.order(), marks, h.items.map((li) => li.style.values.size), h.listening()], [["X", "X", "X"], [], [0, 0, 0], 0]);
    });
  }

  describe("元の縦横比で表示", () => {
    const setSize = (li, width, height, extra = {}) => { Object.assign(li.querySelector("img"), { naturalWidth: width, naturalHeight: height, complete: true, ...extra }); return li; };
    const portrait = (index, id) => setSize(item(index, id), 200, 300);
    const ratio = (items) => setup(items, { features: ["mediaAspectRatio"] });

    it("行の全画像が読み込み済みなら縦横比を渡し、投稿の問い合わせはしない", () => {
      const h = ratio([portrait(0, "10"), portrait(1, "11"), portrait(2, "12")]);
      assert.deepStrictEqual([h.ratios(), h.posted], [["0.66667", "0.66667", "0.66667"], []]);
    });

    it("読み込み中の画像がある行は触らず、読み込みが終わったら渡す", () => {
      const pending = setSize(item(2, "12"), 0, 0, { complete: false });
      const h = ratio([portrait(0, "10"), portrait(1, "11"), pending]);
      const before = h.ratios();
      setSize(pending, 200, 300);
      h.settle();
      assert.deepStrictEqual([before, h.ratios()], [["", "", ""], ["0.66667", "0.66667", "0.66667"]]);
    });

    it("img がまだ無い行は触らない", () => {
      assert.deepStrictEqual(ratio([portrait(0, "10"), item(1, "11", { img: false })]).ratios(), ["", ""]);
    });

    it("読み込みに失敗した画像は正方形として扱う", () => {
      assert.deepStrictEqual(ratio([setSize(item(0, "10"), 0, 0), item(1, "11"), item(2, "12")]).ratios(), ["1.00000", "1.00000", "1.00000"]);
    });

    it("別サイズへ差し替わって端数が変わっても、最初の縦横比を使い続ける", () => {
      const items = [portrait(0, "10"), portrait(1, "11"), portrait(2, "12")];
      const h = ratio(items);
      setSize(items[0], 199, 300);
      h.rescan();
      assert.deepStrictEqual(h.ratios(), ["0.66667", "0.66667", "0.66667"]);
    });

    it("別の画像に使い回され、読み込み中になった行は元の表示へ戻す", () => {
      const items = [portrait(0, "10"), portrait(1, "11"), portrait(2, "12")];
      const h = ratio(items);
      setSize(items[0], 0, 0, { complete: false, src: "https://pbs.twimg.com/media/NEW?format=jpg&name=360x360" });
      h.rescan();
      assert.deepStrictEqual([h.ratios(), h.row.hasAttribute("data-cpa-x-media-row")], [["", "", ""], false]);
    });
  });
});
