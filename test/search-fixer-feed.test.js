"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadSearchFixer, fakeNode, fakeDocument } = require("./_search-fixer-harness");
const { createDocument, FakeElement } = require("./_fake-dom");

const createElement = (tag) => new FakeElement(tag);
const SEAM = "{ purgeFeedDistractions, removeDistractions, highlightThumbnails, get active() { return active; }, set active(v) { active = v; }, get features() { return features; }, set features(v) { features = v; }, get blockedChannelKeys() { return blockedChannelKeys; } }";
const METADATA_LINK = /ytLockupMetadataViewModelMetadata/;
const THUMB_ITEMS = "ytd-video-renderer.style-scope.ytd-item-section-renderer";

const setup = (flags, { pathname = "/", document } = {}) => {
  const env = loadSearchFixer({ seam: SEAM, pathname, document: document ?? fakeDocument() });
  env.fns.active = true;
  env.fns.features = Object.fromEntries(flags.map((flag) => [flag, true]));
  return env;
};

/** 隠れたページの中にある要素の closest。 */
const inHiddenPage = (selector) => (selector.includes("ytd-browse") ? fakeNode({ attrs: { hidden: "" } }) : null);

/** yt-lockup-view-model の偽物。判定に使う部品を spec で指定する。 */
const lockup = ({ shorts, watched, channel, title, h3, badges = [], mixLink, playlistLink, parent = null } = {}) => {
  const link = (href, text = "") => fakeNode({ attrs: { href }, text });
  return fakeNode({
    find: [
      ['a[href*="/shorts/"]', shorts ? link("/shorts/x") : null],
      [".ytThumbnailOverlayProgressBarHostWatchedProgressBar", watched ? fakeNode() : null],
      [METADATA_LINK, channel ? link(channel.href, channel.name) : null],
      ['a[href*="/watch"][title]', title ? fakeNode({ attrs: { title } }) : null],
      ["h3", h3 !== undefined ? fakeNode({ text: h3 }) : null],
      ['a[href*="&list=RD"]', mixLink ? link("/watch?v=1&list=RDx") : null],
      ['a[href*="playlist?list"]', playlistLink ? link("/playlist?list=PL1") : null],
    ],
    findAll: [[".ytBadgeShapeHost", badges.map((text) => fakeNode({ text }))]],
    closest: [["ytd-rich-item-renderer", parent]],
  });
};
const docWith = (lockups, extra = []) => fakeDocument({ findAll: [["yt-lockup-view-model", lockups], ...extra] });
const purge = (flags, cards, options = {}) => setup(flags, { document: docWith(cards), ...options }).fns.purgeFeedDistractions();

describe("purgeFeedDistractions", () => {
  describe("実行条件とカードの除去先", () => {
    it("フィード以外のページでは除去しない", () => {
      const shorts = lockup({ shorts: true });
      purge(["shortsBtn"], [shorts], { pathname: "/watch" });
      assert.equal(shorts.removed, false);
    });

    it("機能がすべて OFF なら除去しない", () => {
      const shorts = lockup({ shorts: true });
      purge([], [shorts]);
      assert.equal(shorts.removed, false);
    });

    it("マスターが OFF なら除去しない", () => {
      const shorts = lockup({ shorts: true });
      const env = setup(["shortsBtn"], { document: docWith([shorts]) });
      env.fns.active = false;
      env.fns.purgeFeedDistractions();
      assert.equal(shorts.removed, false);
    });

    it("切り離し済みのカードは判定しない", () => {
      const gone = lockup({ shorts: true });
      gone.isConnected = false;
      purge(["shortsBtn"], [gone]);
      assert.equal(gone.removed, false);
    });

    it("SPA 遷移で隠れたまま残る別ページのカードは除去しない", () => {
      const hidden = lockup({ shorts: true });
      hidden.closest = inHiddenPage;
      purge(["shortsBtn"], [hidden]);
      assert.equal(hidden.removed, false);
    });

    it("親の ytd-rich-item-renderer があれば、親ごと除去する", () => {
      const parent = fakeNode();
      const card = lockup({ shorts: true, parent });
      purge(["shortsBtn"], [card]);
      assert.deepEqual([parent.removed, card.removed], [true, false]);
    });

    it("親が切り離されていれば、カード自身を除去する", () => {
      const parent = fakeNode();
      parent.isConnected = false;
      const card = lockup({ shorts: true, parent });
      purge(["shortsBtn"], [card]);
      assert.deepEqual([parent.removed, card.removed], [false, true]);
    });

    it("親が無ければ、カード自身を除去する", () => {
      const card = lockup({ shorts: true });
      purge(["shortsBtn"], [card]);
      assert.equal(card.removed, true);
    });

    it("複数の条件に当たるカードも、除去は 1 回だけ", () => {
      const parent = fakeNode();
      let removals = 0;
      const original = parent.remove;
      parent.remove = () => { removals++; original(); };
      purge(["shortsBtn", "watched", "live", "mix"], [lockup({ shorts: true, watched: true, badges: ["LIVE"], parent })]);
      assert.equal(removals, 1);
    });
  });

  describe("Shorts・視聴済み", () => {
    it("Shorts リンクのカードは shortsBtn が ON なら除去する", () => {
      const shorts = lockup({ shorts: true });
      purge(["shortsBtn"], [shorts]);
      assert.equal(shorts.removed, true);
    });

    it("Shorts リンクのカードは shortsBtn が OFF なら残す", () => {
      const shorts = lockup({ shorts: true });
      purge(["watched"], [shorts]);
      assert.equal(shorts.removed, false);
    });

    it("視聴済みのカードは watched が ON なら除去する", () => {
      const watched = lockup({ watched: true });
      purge(["watched"], [watched]);
      assert.equal(watched.removed, true);
    });

    it("視聴済みのカードは watched が OFF なら残す", () => {
      const watched = lockup({ watched: true });
      purge(["shortsBtn"], [watched]);
      assert.equal(watched.removed, false);
    });

    it("どちらでもないカードは残す", () => {
      const plain = lockup({ title: "t" });
      purge(["shortsBtn", "watched"], [plain]);
      assert.equal(plain.removed, false);
    });
  });

  describe("ブロックリスト", () => {
    it("登録が 1 件も無ければ、カードを除去しない", () => {
      const card = lockup({ channel: { href: "/@Blocked", name: "b" } });
      purge(["channelBlocklist"], [card]);
      assert.equal(card.removed, false);
    });

    it("照合キーが一致するカードを除去する（大文字小文字は区別しない）", () => {
      const blocked = lockup({ channel: { href: "/@Blocked", name: "b" } });
      const env = setup(["channelBlocklist"], { document: docWith([blocked]) });
      env.fns.blockedChannelKeys.add("@blocked");
      env.fns.purgeFeedDistractions();
      assert.equal(blocked.removed, true);
    });

    it("登録があっても、別チャンネルのカードは残す", () => {
      const other = lockup({ channel: { href: "/@other", name: "o" } });
      const env = setup(["channelBlocklist"], { document: docWith([other]) });
      env.fns.blockedChannelKeys.add("@blocked");
      env.fns.purgeFeedDistractions();
      assert.equal(other.removed, false);
    });

    it("機能が OFF なら、登録があっても除去しない", () => {
      const blocked = lockup({ channel: { href: "/@blocked", name: "b" } });
      const env = setup(["shortsBtn"], { document: docWith([blocked]) });
      env.fns.blockedChannelKeys.add("@blocked");
      env.fns.purgeFeedDistractions();
      assert.equal(blocked.removed, false);
    });
  });

  describe("海外チャンネル除外", () => {
    it("題名・名前が他国の文字種のカードを除去する", () => {
      const foreign = lockup({ title: "한국어 영상", channel: { href: "/@kr", name: "채널" } });
      purge(["hideForeignChannels"], [foreign]);
      assert.equal(foreign.removed, true);
    });

    it("自国の文字種のカードは残す", () => {
      const home = lockup({ title: "日本語のタイトル", channel: { href: "/@jp", name: "チャンネル" } });
      purge(["hideForeignChannels"], [home]);
      assert.equal(home.removed, false);
    });

    it("文字種で決まらない（ラテン文字）カードは残す", () => {
      const latin = lockup({ title: "Plain title", channel: { href: "/@en", name: "Channel" } });
      purge(["hideForeignChannels"], [latin]);
      assert.equal(latin.removed, false);
    });

    it("題名は title 属性が無ければ h3 から取る", () => {
      const byH3 = lockup({ h3: "한국어 영상" });
      purge(["hideForeignChannels"], [byH3]);
      assert.equal(byH3.removed, true);
    });

    it("題名は title 属性を優先し、h3 の文字は使わない", () => {
      const byTitle = lockup({ title: "日本語", h3: "한국어 영상" });
      purge(["hideForeignChannels"], [byTitle]);
      assert.equal(byTitle.removed, false);
    });
  });

  describe("バッジ・リンクによる種類の判定", () => {
    const flagsOf = { mix: ["mix"], playlist: ["playlist"], live: ["live"], members: ["membersOnly"] };
    for (const [kind, badge] of [
      ["mix", "ミックスリスト"], ["mix", "Mix"],
      ["playlist", "12 本の動画"], ["playlist", "1 video"],
      ["live", "LIVE"], ["live", "ライブ"], ["live", "ステーション"],
      ["members", "メンバー限定"], ["members", "Members only"],
    ]) {
      it(`バッジ「${badge}」のカードは ${kind} が ON なら除去する`, () => {
        const card = lockup({ badges: [badge] });
        purge(flagsOf[kind], [card]);
        assert.equal(card.removed, true);
      });
    }

    it("無関係なバッジ（再生時間）のカードは残す", () => {
      const plain = lockup({ badges: ["12:34"] });
      purge(["mix", "playlist", "live", "membersOnly"], [plain]);
      assert.equal(plain.removed, false);
    });

    for (const [kind, badge] of [["mix", "Mix"], ["playlist", "3 videos"], ["members", "Members only"]]) {
      it(`live だけ ON なら、${kind} のバッジのカードは残す`, () => {
        const card = lockup({ badges: [badge] });
        purge(["live"], [card]);
        assert.equal(card.removed, false);
      });
    }

    it("live だけ ON なら、ライブのバッジのカードは除去する", () => {
      const live = lockup({ badges: ["LIVE"] });
      purge(["live"], [live]);
      assert.equal(live.removed, true);
    });

    it("バッジが無くても、&list=RD のリンクはミックスとして除去する", () => {
      const mix = lockup({ mixLink: true });
      purge(["mix"], [mix]);
      assert.equal(mix.removed, true);
    });

    it("バッジが無くても、playlist?list のリンクはプレイリストとして除去する", () => {
      const playlist = lockup({ playlistLink: true });
      purge(["playlist"], [playlist]);
      assert.equal(playlist.removed, true);
    });

    it("バッジもリンクも無いカードは残す", () => {
      const none = lockup();
      purge(["mix", "playlist"], [none]);
      assert.equal(none.removed, false);
    });

    it("ミックスとプレイリストの両方に当たるカードは、playlist だけ ON でも除去する", () => {
      const both = lockup({ badges: ["Mix"], playlistLink: true });
      purge(["playlist"], [both]);
      assert.equal(both.removed, true);
    });

    it("ミックスとプレイリストの両方に当たるカードは、mix だけ ON でも除去する", () => {
      const both = lockup({ badges: ["Mix"], playlistLink: true });
      purge(["mix"], [both]);
      assert.equal(both.removed, true);
    });
  });

  describe("おすすめセクション", () => {
    const section = ({ text = "", title, hasChips = false } = {}) => fakeNode({
      text,
      find: [
        ["ytd-chips-shelf-with-video-shelf-renderer", hasChips ? fakeNode() : null],
        ["ytd-rich-shelf-renderer #rich-shelf-header h2", null],
      ],
      findAll: [["*", [fakeNode({ text, children: [] })]], ["#title, yt-formatted-string", title === undefined ? [] : [fakeNode({ text: title })]]],
    });
    const sectionDoc = (sections, { chipsSections = [] } = {}) => fakeDocument({
      findAll: [
        [(selector) => selector.includes(":has("), chipsSections],
        ["ytd-rich-section-renderer", sections],
      ],
    });
    const purgeSections = (sections, options, flags = ["removeFeedSections"]) => setup(flags, { document: sectionDoc(sections, options) }).fns.purgeFeedDistractions();

    for (const text of ["その他のトピック", "Topics for you"]) {
      it(`チップ付きの「${text}」は除去する`, () => {
        const topics = section({ text, hasChips: true });
        purgeSections([topics], { chipsSections: [topics] });
        assert.equal(topics.removed, true);
      });
    }

    it("チップ付きでも、別の文言の棚は残す", () => {
      const other = section({ text: "別の棚", hasChips: true });
      purgeSections([other], { chipsSections: [other] });
      assert.equal(other.removed, false);
    });

    for (const title of ["ニュース速報", "Breaking news", "ゲームルーム", "Game Room"]) {
      it(`見出し要素が「${title}」のセクションは除去する`, () => {
        const target = section({ title });
        purgeSections([target]);
        assert.equal(target.removed, true);
      });
    }

    const reusedShelf = (...headings) => {
      const shelf = createElement("ytd-rich-section-renderer");
      for (const { text, hidden = false, href, inCard = false } of headings) {
        const box = createElement(inCard ? "ytd-rich-item-renderer" : "div");
        box.display = hidden ? "none" : "block";
        const link = createElement("a");
        if (href) link.setAttribute("href", href);
        const title = createElement("span");
        title.id = "title";
        title.textContent = text;
        link.append(title);
        box.append(link);
        shelf.append(box);
      }
      return shelf;
    };
    const purgeReused = (shelf, { flag = "removeFeedSections", pathname = "/" } = {}) => {
      const document = createDocument();
      document.body.append(shelf);
      const env = loadSearchFixer({
        seam: SEAM, pathname, document,
        globals: { getComputedStyle: (el) => ({ display: el.display ?? "block" }) },
      });
      env.fns.active = true;
      env.fns.features = { [flag]: true };
      env.fns.purgeFeedDistractions();
      return shelf;
    };

    it("使い回された棚は、隠れた前の見出しではなく今の見出し「ゲームルーム」で除去する", () => {
      const shelf = purgeReused(reusedShelf({ text: "ショート", hidden: true }, { text: "ゲームルーム" }));
      assert.equal(shelf.isConnected, false);
    });

    it("前の見出し「ゲームルーム」が隠れて残る別の棚は残す", () => {
      const shelf = purgeReused(reusedShelf({ text: "ゲームルーム", hidden: true }, { text: "ショート" }));
      assert.equal(shelf.isConnected, true);
    });

    it("見出しの文言が違っても、/playables へのリンクなら除去する", () => {
      const shelf = purgeReused(reusedShelf({ text: "Playables", href: "/playables" }));
      assert.equal(shelf.isConnected, false);
    });

    it("カードの中の題名が「ゲームルーム」でも棚は残す", () => {
      const shelf = purgeReused(reusedShelf({ text: "ショート", hidden: true }, { text: "ゲームルーム", inCard: true }));
      assert.equal(shelf.isConnected, true);
    });

    it("隠れて残る前の見出し「その他のトピック」では、別のチップ付きの棚を除去しない", () => {
      const shelf = reusedShelf({ text: "その他のトピック", hidden: true }, { text: "別の棚" });
      shelf.textContent = "その他のトピック別の棚";
      const document = sectionDoc([], { chipsSections: [shelf] });
      const env = loadSearchFixer({
        seam: SEAM, pathname: "/", document,
        globals: { getComputedStyle: (el) => ({ display: el.display ?? "block" }) },
      });
      shelf.querySelectorAll = () => shelf.children.flatMap((box) => [box, box.children[0], box.children[0].children[0]]);
      let removed = false;
      shelf.remove = () => { removed = true; };
      Object.defineProperty(shelf, "isConnected", { value: true });
      env.fns.active = true;
      env.fns.features = { removeFeedSections: true };
      env.fns.purgeFeedDistractions();
      assert.equal(removed, false);
    });

    it("使い回された「関連が強い」欄も、今の見出しで隠す", () => {
      const shelf = createElement("ytd-rich-section-renderer");
      const rich = createElement("ytd-rich-shelf-renderer");
      const header = createElement("div");
      header.id = "rich-shelf-header";
      const heading = createElement("h2");
      for (const box of [...reusedShelf({ text: "ショート", hidden: true }, { text: "関連が強い" }).children]) heading.append(box);
      header.append(heading);
      rich.append(header);
      shelf.append(rich);
      purgeReused(shelf, { flag: "hideSubscriptionsRelevant", pathname: "/feed/subscriptions" });
      assert.equal(shelf.classList.contains("__cpa-sfx-hide-subs-relevant"), true);
    });

    it("本文にだけ「ニュース速報」があり、見出しが別なら残す", () => {
      const bodyOnly = section({ text: "ニュース速報", title: "おすすめ" });
      purgeSections([bodyOnly]);
      assert.equal(bodyOnly.removed, false);
    });

    it("見出し要素が無く、本文にだけ「ゲームルーム」があるなら残す", () => {
      const noTitle = section({ text: "ゲームルーム" });
      purgeSections([noTitle]);
      assert.equal(noTitle.removed, false);
    });

    it("removeFeedSections が OFF ならチップ付きのセクションを除去しない", () => {
      const topics = section({ text: "その他のトピック", hasChips: true });
      purgeSections([topics], { chipsSections: [topics] }, ["shortsBtn"]);
      assert.equal(topics.removed, false);
    });

    it("removeFeedSections が OFF なら見出し一致のセクションも除去しない", () => {
      const news = section({ title: "ニュース速報" });
      purgeSections([news], {}, ["shortsBtn"]);
      assert.equal(news.removed, false);
    });

    it("切り離し済みのチップ付きセクションは触らない", () => {
      const topics = section({ text: "その他のトピック", hasChips: true });
      topics.isConnected = false;
      purgeSections([topics], { chipsSections: [topics] });
      assert.equal(topics.removed, false);
    });

    it("隠れたページのセクションは触らない", () => {
      const topics = section({ text: "その他のトピック", hasChips: true });
      topics.closest = inHiddenPage;
      purgeSections([topics], { chipsSections: [topics] });
      assert.equal(topics.removed, false);
    });

    it("切り離し済みの見出し一致セクションは触らない", () => {
      const news = section({ title: "ニュース速報" });
      news.isConnected = false;
      purgeSections([news]);
      assert.equal(news.removed, false);
    });
  });
});

describe("removeDistractions", () => {
  const resultsDoc = (tables) => fakeDocument({ findAll: tables });
  const ALL_TAG_FLAGS = ["shelf", "cardList", "channel", "reel", "secondary"];
  const IS_PARTS = {
    shelf: "ytd-shelf-renderer", cardList: "ytd-horizontal-card-list-renderer", channel: "ytd-channel-renderer",
    reel: "grid-shelf-view-model", secondary: "ytd-secondary-search-container-renderer",
  };
  const isQueryOf = (flags) => {
    const queries = [];
    setup(flags, { pathname: "/results", document: resultsDoc([[(selector) => { queries.push(selector); return false; }, []]]) }).fns.removeDistractions();
    return queries.find((query) => query.startsWith(":is("));
  };
  const removeBy = (flags, tables) => setup(flags, { pathname: "/results", document: resultsDoc(tables) }).fns.removeDistractions();

  describe("個別 renderer 系", () => {
    it("検索結果以外のページでは除去しない", () => {
      const el = fakeNode();
      setup(ALL_TAG_FLAGS, { pathname: "/", document: resultsDoc([[(selector) => selector.startsWith(":is("), [el]]]) }).fns.removeDistractions();
      assert.equal(el.removed, false);
    });

    it(":is() の走査で見つかった要素を除去する", () => {
      const el = fakeNode();
      removeBy(ALL_TAG_FLAGS, [[(selector) => selector.startsWith(":is("), [el]]]);
      assert.equal(el.removed, true);
    });

    it("隠れたページの要素は除去しない", () => {
      const hidden = Object.assign(fakeNode(), { closest: inHiddenPage });
      removeBy(ALL_TAG_FLAGS, [[(selector) => selector.startsWith(":is("), [hidden]]]);
      assert.equal(hidden.removed, false);
    });

    it("切り離し済みの要素は除去しない", () => {
      const stale = fakeNode();
      stale.isConnected = false;
      removeBy(ALL_TAG_FLAGS, [[(selector) => selector.startsWith(":is("), [stale]]]);
      assert.equal(stale.removed, false);
    });

    for (const [flag, part] of Object.entries(IS_PARTS)) {
      it(`${flag} だけ ON なら、:is() に ${part} だけを含める`, () => {
        const isQuery = isQueryOf([flag]);
        assert.deepEqual(Object.values(IS_PARTS).filter((other) => isQuery.includes(other)), [part]);
      });
    }

    it("全機能 ON なら、すべての部品を 1 回の :is() にまとめる", () => {
      const isQuery = isQueryOf(ALL_TAG_FLAGS);
      assert.deepEqual(Object.values(IS_PARTS).filter((part) => isQuery.includes(part)), Object.values(IS_PARTS));
    });

  });

  describe("動画カード", () => {
    const VIDEO_RENDERERS = "#primary ytd-item-section-renderer ytd-video-renderer";
    const renderer = ({ shortsLink, badges = [], verified, artist, resume, chapter } = {}) => fakeNode({
      find: [
        ["ytd-thumbnail a#thumbnail[href*='/shorts/']", shortsLink ? fakeNode() : null],
        ["ytd-thumbnail-overlay-resume-playback-renderer", resume ? fakeNode() : null],
        ["ytd-expandable-metadata-renderer", chapter ? fakeNode() : null],
      ],
      findAll: [
        ["#badges .ytBadgeShapeText, #badges .yt-badge-shape__text, #badges > div > p", badges.map((text) => fakeNode({ text }))],
        ["badge-shape[aria-label]", [verified && "Verified", artist && "Official Artist Channel"].filter(Boolean).map((label) => fakeNode({ attrs: { "aria-label": label } }))],
      ],
    });
    const removeCard = (flags, card) => removeBy(flags, [[VIDEO_RENDERERS, [card]]]);

    for (const [name, flag, spec] of [
      ["Shorts リンク", "shortsBtn", { shortsLink: true }],
      ["LIVE バッジ（前後の空白あり）", "live", { badges: [" LIVE "] }],
      ["PREMIERE バッジ（別のバッジと並ぶ）", "live", { badges: ["x", "PREMIERE"] }],
      ["認証済みバッジ", "verified", { verified: true }],
      ["公式アーティストバッジ", "artist", { artist: true }],
      ["再生途中のオーバーレイ", "watched", { resume: true }],
      ["チャプター", "chapter", { chapter: true }],
    ]) {
      it(`${name} のカードは ${flag} が ON なら除去する`, () => {
        const card = renderer(spec);
        removeCard([flag], card);
        assert.equal(card.removed, true);
      });
    }

    it("無関係なバッジのカードは残す", () => {
      const plain = renderer({ badges: ["4K"] });
      removeCard(["shortsBtn", "live", "verified", "artist", "watched", "chapter"], plain);
      assert.equal(plain.removed, false);
    });

    it("ON にしていない条件のカードは残す", () => {
      const live = renderer({ badges: ["LIVE"] });
      removeCard(["verified"], live);
      assert.equal(live.removed, false);
    });

    it("切り離し済みのカードは、条件に当たっても飛ばす", () => {
      const gone = renderer({ verified: true });
      gone.isConnected = false;
      removeCard(["verified"], gone);
      assert.equal(gone.removed, false);
    });
  });

  describe("日本語表示の実ページの構造", () => {
    const node = (tag, attrs = {}, ...children) => {
      const el = new FakeElement(tag);
      for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
      for (const child of children) {
        if (typeof child === "string") el.textContent = child;
        else el.append(child);
      }
      return el;
    };
    const badge = (label) => node("badge-shape", { class: "ytBadgeShapeHost ytBadgeShapeLive", "aria-label": label },
      node("div", { class: "ytBadgeShapeText" }, label));
    const removed = (flag, ...children) => {
      const document = createDocument();
      const card = node("ytd-video-renderer", {}, ...children);
      document.body.append(node("div", { id: "primary" }, node("ytd-item-section-renderer", {}, card)));
      setup([flag], { pathname: "/results", document }).fns.removeDistractions();
      return !card.isConnected;
    };

    for (const [name, flag, child] of [
      ["ライブ", "live", () => node("div", { id: "badges" }, badge("ライブ"))],
      ["メンバー限定", "membersOnly", () => node("div", { id: "badges" }, badge("メンバー限定"))],
      ["確認済み", "verified", () => node("badge-shape", { "aria-label": "確認済み" })],
      ["公式アーティスト（nbsp）", "artist", () => node("badge-shape", { "aria-label": "公式アーティスト\u00a0チャンネル" })],
      ["Official Artist Channel", "artist", () => node("badge-shape", { "aria-label": "Official Artist Channel" })],
    ]) {
      it(`${name} は ${flag} が ON なら除去する`, () => {
        assert.equal(removed(flag, child()), true);
      });
    }

    it("ライブのバッジは membersOnly だけが ON なら残す", () => {
      assert.equal(removed("membersOnly", node("div", { id: "badges" }, badge("ライブ"))), false);
    });

    for (const [name, flag, child] of [
      ["EN DIRECTO（クラスで判定）", "live", () => node("div", { id: "badges" }, badge("EN DIRECTO"))],
      ...["Nur für Kanalmitglieder", "Réservé\u00a0aux membres", "Solo para miembros", "Só para membros", "회원 전용", "会员专享", "頻道會員專屬"]
        .map((label) => [label, "membersOnly", () => node("div", { id: "badges" }, node("div", { class: "ytBadgeShapeText" }, label))]),
      ...["Bestätigt", "Verificada", "Validé", "인증됨", "Verificado", "已验证", "已驗證"]
        .map((label) => [label, "verified", () => node("badge-shape", { "aria-label": label })]),
      ...["公式アーティスト\u00a0チャンネル", "Offizieller Künstlerkanal", "Canal oficial de artista", "Chaîne d’artiste officielle", "Chaîne d'artiste officielle", "공식 아티스트 채널", "Canal oficial do artista", "音乐人官方频道", "藝人官方頻道"]
        .map((label) => [label, "artist", () => node("badge-shape", { "aria-label": label })]),
    ]) {
      it(`他言語の ${name} は ${flag} が ON なら除去する`, () => {
        assert.equal(removed(flag, child()), true);
      });
    }

    const lockupWith = (badgeClass, text) => {
      const document = createDocument();
      const card = node("yt-lockup-view-model", {},
        node("badge-shape", { class: `ytBadgeShapeHost ${badgeClass}` }, node("div", { class: "ytBadgeShapeText" }, text)));
      document.body.append(node("div", { id: "primary" }, card));
      return { document, card };
    };
    const coursePurged = (text) => {
      const { document, card } = lockupWith("", text);
      setup(["course"], { pathname: "/results", document }).fns.removeDistractions();
      return !card.isConnected;
    };

    it("フィードの配信中はサムネイルのバッジのクラスで除去する", () => {
      const { document, card } = lockupWith("ytBadgeShapeThumbnailLive", "EN VIVO");
      setup(["live"], { document }).fns.purgeFeedDistractions();
      assert.equal(card.isConnected, false);
    });

    for (const text of ["124 回のレッスン", "1 lesson", "12 lessons", "3 Lektionen", "1 Lektion", "5 lecciones", "8 leçons", "강의 12개", "4 lições", "12 节课", "9 堂課"]) {
      it(`コースのバッジ「${text}」は course が ON なら除去する`, () => {
        assert.equal(coursePurged(text), true);
      });
    }

    for (const text of ["54 本の動画", "12 videos", "ミックスリスト", "12:34", "レッスン", "lesson"]) {
      it(`コースでない lockup（${text}）は残す`, () => {
        assert.equal(coursePurged(text), false);
      });
    }
  });

  describe("視聴済みと履歴ページ", () => {
    it("履歴ページでは視聴済みのカードを残し、Shorts の除去は働く", () => {
      const [watched, shorts] = [lockup({ watched: true }), lockup({ shorts: true })];
      purge(["watched", "shortsBtn"], [watched, shorts], { pathname: "/feed/history" });
      assert.deepEqual([watched.removed, shorts.removed], [false, true]);
    });
  });

  describe("プレイリスト・ミックス（yt-lockup-view-model）", () => {
    const lockupItem = ({ badges = [], href } = {}) => fakeNode({
      findAll: [[".ytBadgeShapeHost, .yt-badge-shape__text", badges.map((text) => fakeNode({ text }))]],
      find: [['a[href*="list="]', href ? fakeNode({ attrs: { href } }) : null]],
    });
    const removeItem = (flags, item) => removeBy(flags, [["yt-lockup-view-model", [item]]]);

    for (const [name, flags, spec] of [
      ["ミックスのバッジ", ["mix"], { badges: ["ミックスリスト"] }],
      ["プレイリストのバッジ", ["playlist"], { badges: ["5 videos"] }],
      ["&list=RD のリンク", ["mix"], { href: "/watch?v=1&list=RDabc" }],
      ["start_radio のリンク", ["mix"], { href: "/watch?v=1&start_radio=1&list=XX" }],
      ["playlist?list のリンク", ["playlist"], { href: "/playlist?list=PL1" }],
      ["watch の &list=PL のリンク", ["playlist"], { href: "/watch?v=1&list=PL2" }],
    ]) {
      it(`${name} は、対応する機能が ON なら除去する`, () => {
        const item = lockupItem(spec);
        removeItem(flags, item);
        assert.equal(item.removed, true);
      });
    }

    it("list= の無いリンクは残す", () => {
      const plain = lockupItem({ href: "/watch?v=1" });
      removeItem(["playlist", "mix"], plain);
      assert.equal(plain.removed, false);
    });

    it("バッジもリンクも無ければ残す", () => {
      const none = lockupItem();
      removeItem(["playlist", "mix"], none);
      assert.equal(none.removed, false);
    });

    it("playlist だけ ON なら、ミックスは残す", () => {
      const mix = lockupItem({ badges: ["Mix"] });
      removeItem(["playlist"], mix);
      assert.equal(mix.removed, false);
    });

    it("playlist だけ ON なら、プレイリストは除去する", () => {
      const playlist = lockupItem({ badges: ["2 videos"] });
      removeItem(["playlist"], playlist);
      assert.equal(playlist.removed, true);
    });

    it("mix だけ ON なら、プレイリストは残す", () => {
      const playlist = lockupItem({ badges: ["2 videos"] });
      removeItem(["mix"], playlist);
      assert.equal(playlist.removed, false);
    });

    it("mix だけ ON なら、ミックスは除去する", () => {
      const mix = lockupItem({ badges: ["Mix"] });
      removeItem(["mix"], mix);
      assert.equal(mix.removed, true);
    });
  });
});

describe("highlightThumbnails", () => {
  const thumbDoc = (items, { dark = false } = {}) => {
    const doc = fakeDocument({ findAll: [[THUMB_ITEMS, items]] });
    if (dark) doc.documentElement.attrs.dark = "";
    return doc;
  };
  const highlight = (flags, doc, pathname = "/results") => setup(flags, { pathname, document: doc }).fns.highlightThumbnails();

  it("検索結果以外のページでは走査しない", () => {
    let scans = 0;
    highlight(["highlightThumb"], fakeDocument({ findAll: [[() => true, () => { scans++; return []; }]] }), "/");
    assert.equal(scans, 0);
  });

  it("OFF で未装飾なら走査しない", () => {
    let scans = 0;
    highlight([], fakeDocument({ findAll: [[() => true, () => { scans++; return []; }]] }));
    assert.equal(scans, 0);
  });

  it("ダークテーマでは、ダーク枠のクラスを付ける", () => {
    const item = fakeNode();
    highlight(["highlightThumb"], thumbDoc([item], { dark: true }));
    assert.deepEqual(item.classList.list(), ["__cpa-sfx-thumb-dark"]);
  });

  it("ダークテーマでは、反対のライト枠のクラスだけを外す", () => {
    const item = fakeNode({ classes: ["__cpa-sfx-thumb-light"] });
    highlight(["highlightThumb"], thumbDoc([item], { dark: true }));
    assert.deepEqual(item.classList.list(), ["__cpa-sfx-thumb-dark"]);
  });

  it("ダークテーマで既にダーク枠なら、そのまま 1 つだけ持つ", () => {
    const item = fakeNode({ classes: ["__cpa-sfx-thumb-dark"] });
    highlight(["highlightThumb"], thumbDoc([item], { dark: true }));
    assert.deepEqual(item.classList.list(), ["__cpa-sfx-thumb-dark"]);
  });

  it("ライトテーマでは、ライト枠のクラスを付ける", () => {
    const item = fakeNode();
    highlight(["highlightThumb"], thumbDoc([item]));
    assert.deepEqual(item.classList.list(), ["__cpa-sfx-thumb-light"]);
  });

  it("ライトテーマでは、反対のダーク枠のクラスだけを外す", () => {
    const item = fakeNode({ classes: ["__cpa-sfx-thumb-dark"] });
    highlight(["highlightThumb"], thumbDoc([item]));
    assert.deepEqual(item.classList.list(), ["__cpa-sfx-thumb-light"]);
  });

  it("結果があれば、装飾済みの印を付ける", () => {
    const doc = thumbDoc([fakeNode()]);
    highlight(["highlightThumb"], doc);
    assert.equal(doc.documentElement.classList.contains("__cpa-sfx-thumb-applied"), true);
  });

  it("結果が 0 件なら、装飾済みの印を付けない", () => {
    const doc = thumbDoc([]);
    highlight(["highlightThumb"], doc);
    assert.equal(doc.documentElement.classList.contains("__cpa-sfx-thumb-applied"), false);
  });

  it("OFF にしたら、装飾済みの枠クラスをすべて外す", () => {
    const item = fakeNode({ classes: ["__cpa-sfx-thumb-dark", "__cpa-sfx-thumb-light"] });
    const doc = thumbDoc([item]);
    doc.documentElement.classList.add("__cpa-sfx-thumb-applied");
    highlight([], doc);
    assert.deepEqual(item.classList.list(), []);
  });

  it("OFF にしたら、装飾済みの印も消す", () => {
    const doc = thumbDoc([fakeNode()]);
    doc.documentElement.classList.add("__cpa-sfx-thumb-applied");
    highlight([], doc);
    assert.equal(doc.documentElement.classList.contains("__cpa-sfx-thumb-applied"), false);
  });
});

describe("search-fixer: bfcache からの復帰", () => {
  it("通知を受けた後でも設定を読み直し、読み直し中の通知を優先する", async () => {
    const { loadSearchFixer } = require("./_search-fixer-harness");
    const { StorageKeys: K } = require("./_load-actions");
    const gets = [];
    const changes = [];
    const chrome = {
      runtime: { id: "extension", onMessage: { addListener() {} } },
      i18n: { getMessage: (key) => key },
      storage: { local: { get: () => new Promise((resolve) => gets.push(resolve)), set: () => Promise.resolve() }, onChanged: { addListener: (fn) => changes.push(fn) } },
    };
    const env = loadSearchFixer({ pathname: "/feed/trending", search: "", chrome, seam: "{ state: () => ({ active, gridItems }) }" });
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const pageshow = (persisted) => { for (const fn of env.listeners.get("pageshow") ?? []) fn({ persisted }); };
    const change = (value) => { for (const fn of changes) fn({ [K.SEARCH_FIXER_ENABLED]: { newValue: value } }, "local"); };
    await settle();
    gets[0]({});
    await settle();
    change(true);
    pageshow(false);
    assert.equal(gets.length, 1);
    pageshow(true);
    assert.equal(gets.length, 2);
    gets[1]({ [K.SEARCH_FIXER_ENABLED]: false });
    await settle();
    assert.equal(env.fns.state().active, false);
    pageshow(true);
    change(true);
    gets[2]({ [K.SEARCH_FIXER_ENABLED]: false });
    await settle();
    assert.equal(env.fns.state().active, true);
  });
});
