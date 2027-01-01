"use strict";

/**
 * src/lib/actions.js の保存値の正規化まわりの、cognitive complexity が高い（または正規表現を持つ）純粋関数のテスト。
 *
 * 対象: mergeBooleanFeatures（InstagramCleaner / TikTokCleaner / XCleaner の mergeFeatures 経由。
 * 関数自体は非公開）、XCleaner.isHomePath・mediaLayout、WikipediaReader.normalizeAppearance、PopupTabs.normalizeSubTabs。
 *
 * 実行: `bun test ./test/actions-normalizers.test.js`
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const G = require("./_load-actions");

const TIKTOK_DEFAULTS = { hideComments: false, hideSuggested: false, imageDownload: false };
const INSTAGRAM_DEFAULTS = {
  reels: false, explore: false, stories: false, storiesAll: false, threads: false, vanity: false,
  blockVideos: false, comments: false, notes: false, msgCounters: false, videoControls: false, imageDownload: false,
};
const X_DEFAULTS = {
  hideRightPane: false, hideTrends: false, hideWhoToFollow: false, hideMessagesDock: false, hidePromoted: false,
  hidePremiumUpsell: false, hideGrok: false, hideEngagementCounts: false, hideReplies: false, followingTabDefault: false,
  mediaExpand: false, mediaAspectRatio: false, imageDownload: false,
};

describe("mergeBooleanFeatures（各クリーナーの mergeFeatures 経由）", () => {
  const merge = (stored) => G.TikTokCleaner.mergeFeatures(stored);

  describe("保存値がオブジェクトでない", () => {
    for (const [name, stored] of [["undefined", undefined], ["null", null], ["数値 0", 0], ["文字列", "x"], ["空配列", []]]) {
      it(`${name}は既定値`, () => assert.deepEqual(merge(stored), TIKTOK_DEFAULTS));
    }

    it("InstagramCleaner は自分の既定値", () => assert.deepEqual(G.InstagramCleaner.mergeFeatures(undefined), INSTAGRAM_DEFAULTS));
    it("XCleaner は自分の既定値", () => assert.deepEqual(G.XCleaner.mergeFeatures(undefined), X_DEFAULTS));
  });

  describe("保存値がオブジェクト", () => {
    it("true の項目を採る", () => {
      assert.deepEqual(merge({ hideComments: true }), { ...TIKTOK_DEFAULTS, hideComments: true });
    });

    it("false の項目は false のまま", () => {
      assert.deepEqual(merge({ hideComments: false }), TIKTOK_DEFAULTS);
    });

    it("指定が無い項目は既定値で埋める", () => {
      assert.deepEqual(merge({ imageDownload: true }), { ...TIKTOK_DEFAULTS, imageDownload: true });
    });

    it("全項目 true", () => {
      assert.deepEqual(merge({ hideComments: true, hideSuggested: true, imageDownload: true }), { hideComments: true, hideSuggested: true, imageDownload: true });
    });

    for (const [name, value] of [["文字列 \"true\"", "true"], ["数値 1", 1], ["null", null]]) {
      it(`真偽値でない項目（${name}）は既定値`, () => assert.deepEqual(merge({ hideComments: value }), TIKTOK_DEFAULTS));
    }

    it("既定値に無いキーは捨てる", () => {
      assert.deepEqual(merge({ unknown: true }), TIKTOK_DEFAULTS);
    });

    it("空オブジェクトは既定値", () => {
      assert.deepEqual(merge({}), TIKTOK_DEFAULTS);
    });
  });

  describe("戻り値と入力の独立", () => {
    it("既定値と別のオブジェクトを返す", () => {
      assert.notEqual(merge({}), G.TikTokCleaner.DEFAULT_FEATURES);
    });

    it("返した値を書き換えても既定値は変わらない", () => {
      merge({ hideComments: true }).hideSuggested = true;
      assert.deepEqual({ ...G.TikTokCleaner.DEFAULT_FEATURES }, TIKTOK_DEFAULTS);
    });

    it("入力を変更しない", () => {
      const stored = { hideComments: true, unknown: 1 };
      merge(stored);
      assert.deepEqual(stored, { hideComments: true, unknown: 1 });
    });
  });

  describe("クリーナーごとの配線", () => {
    it("InstagramCleaner は自分の項目を採る", () => {
      assert.deepEqual(G.InstagramCleaner.mergeFeatures({ imageDownload: true, reels: true }), { ...INSTAGRAM_DEFAULTS, imageDownload: true, reels: true });
    });

    it("InstagramCleaner は他クリーナーの項目を捨てる", () => {
      assert.deepEqual(G.InstagramCleaner.mergeFeatures({ hideComments: true }), INSTAGRAM_DEFAULTS);
    });

    it("XCleaner は自分の項目を採る", () => {
      assert.deepEqual(G.XCleaner.mergeFeatures({ imageDownload: true, hideTrends: true }), { ...X_DEFAULTS, imageDownload: true, hideTrends: true });
    });

    it("XCleaner は他クリーナーの項目を捨てる", () => {
      assert.deepEqual(G.XCleaner.mergeFeatures({ reels: true }), X_DEFAULTS);
    });
  });
});

describe("XCleaner.isHomePath", () => {
  const home = [
    ["/home", "/home"],
    ["末尾スラッシュ付き", "/home/"],
    ["末尾スラッシュが重なる", "/home///"],
  ];
  for (const [name, path] of home) {
    it(`${name}は true`, () => assert.equal(G.XCleaner.isHomePath(path), true));
  }

  const notHome = [
    ["ルート", "/"],
    ["スラッシュだけが重なる", "///"],
    ["空文字", ""],
    ["サブパス", "/home/extra"],
    ["先頭に余計なパス", "/x/home"],
    ["大文字小文字が違う", "/Home"],
    ["探索", "/explore"],
    ["プロフィール", "/someone"],
    ["null", null],
    ["undefined", undefined],
    ["数値", 123],
  ];
  for (const [name, path] of notHome) {
    it(`${name}は false`, () => assert.equal(G.XCleaner.isHomePath(path), false));
  }
});

describe("XCleaner.mediaLayout", () => {
  const layout = (ratios) => G.XCleaner.mediaLayout(ratios, 3);
  const linesOf = (cells) => {
    const lines = [];
    for (let i = 0; i < cells.length; i += cells[i].gaps + 1) lines.push(cells[i].gaps + 1);
    return lines;
  };
  const splits = [
    ["正方形 3 枚は X と同じ 1 段", [1, 1, 1], [3]],
    ["縦長 3 枚は 1 段", [2 / 3, 2 / 3, 2 / 3], [3]],
    ["横長 3 枚は 1 段だと低くなるので分ける", [1.5, 1.5, 1.5], [1, 2]],
    ["細長い 1 枚は、隣を小さくしないよう別の段にする", [4, 2 / 3, 2 / 3], [1, 2]],
    ["正方形 4 枚は 2 + 2", [1, 1, 1, 1], [2, 2]],
    ["縦長 2 枚とほぼ正方形の 1 枚は、1 枚だけの段を作らず 1 段に収める", [0.73, 0.76, 1.138], [3]],
    ["縦長・正方形・細い縦長も 1 段に収める", [0.75, 1, 0.5], [3]],
  ];
  for (const [name, ratios, expected] of splits) it(name, () => assert.deepEqual(linesOf(layout(ratios)), expected));

  const near = (a, b) => Math.abs(a - b) < 1e-9;
  /** 条件に合わない組み合わせを、1〜5 枚の総当たりで集める。 */
  const violations = (kinds, isBad) => {
    const bad = [];
    const walk = (ratios) => {
      if (ratios.length && isBad(ratios, layout(ratios))) bad.push(ratios);
      if (ratios.length < 5) for (const kind of kinds) walk([...ratios, kind]);
    };
    walk([]);
    return bad;
  };

  it("どの組み合わせでも大きさの上限と下限を守り、段の幅をちょうど使い、極端な縦長は切り抜かない", () => {
    assert.deepEqual(violations([0.1, 0.4, 0.5, 0.7, 1, 1.5, 8], (ratios, cells) => {
      const sized = cells.every(({ share, ratio }, index) => {
        const height = share / ratio;
        const limit = ratios[index] < 0.5 ? 1 : 2 / 3;
        const width = ratios[index] < 0.5 ? near(ratio, ratios[index]) : share > Math.min(1, ratios[index]) / 3 - 1e-9;
        return width && height > 1 / 3 - 1e-9 && height < limit + 1e-9;
      });
      const used = cells.reduce((sum, { share, rest }) => sum + share + rest, 0);
      return cells.length !== ratios.length || !sized || !near(used, linesOf(cells).length);
    }), []);
  });

  it("3 枚以上の行は、極端な縦長が無ければどの段も右側を空けない", () => {
    assert.deepEqual(violations([0.5, 0.7, 1, 1.138, 1.5, 8], (ratios, cells) =>
      ratios.length >= 3 && cells.some(({ rest }) => rest > 1e-9)), []);
  });

  it("スマートフォンの縦長の画面 3 枚は、高さを伸ばして右端まで埋める", () => {
    const cells = layout([0.46, 0.46, 0.46]);
    assert.deepEqual(cells.map(({ share, ratio, rest }) => [share.toFixed(3), ratio.toFixed(2), rest.toFixed(3)]), Array(3).fill(["0.333", "0.46", "0.000"]));
  });

  it("1 枚だけの縦長は、右側を空けて縦横比を守る", () => {
    assert.deepEqual(layout([2 / 3]).map(({ share, ratio, rest }) => [share, ratio, rest].map((value) => value.toFixed(3))), [["0.444", "0.667", "0.556"]]);
  });
  for (const [name, before, after] of [["単独", [], []], ["後ろに縦長 2 枚", [], [2 / 3, 2 / 3]], ["前に縦長 2 枚", [2 / 3, 2 / 3], []], ["四分割が続く", [], [2.5, 2.5, 2.5, 2.5]]]) {
    it(`横長に四分割した 1 枚の絵は、幅いっぱいで縦に並べてつなげる（${name}）`, () => {
      for (const ratio of [1.91, 2, 2.25, 2.5]) {
        const cells = layout([...before, ...Array(4).fill(ratio), ...after]).slice(before.length, before.length + 4);
        assert.deepEqual(cells.map(({ share, gaps, rest }) => [share.toFixed(6), gaps, rest.toFixed(6)]), Array(4).fill(["1.000000", 0, "0.000000"]));
        assert.ok(cells.every((cell) => near(cell.ratio, ratio)));
      }
    });
  }

  describe("同じ形の 4 枚の投稿", () => {
    const visible = (ratios, ...starts) => {
      const cells = G.XCleaner.mediaLayout(ratios, 3, starts.map((start) => ({ start, size: 4 })))
        .map((cell, index) => ({ ...cell, index })).sort((one, other) => one.order - other.order);
      const lines = [];
      for (let i = 0; i < cells.length; i += cells[i].gaps + 1) lines.push(cells.slice(i, i + cells[i].gaps + 1));
      return lines;
    };
    const indexes = (lines) => lines.map((line) => line.map(({ index }) => index));
    const tall = 2 / 3;

    for (const ratio of [0.25, 4 / 9, 9 / 16, 2 / 3, 0.75, 0.76]) {
      it(`縦長（${ratio.toFixed(2)}）は横 1 段に 4 枚並べる`, () => {
        const lines = visible([...Array(4).fill(ratio), tall, tall], 0);
        assert.deepEqual(indexes(lines), [[0, 1, 2, 3], [4, 5]]);
        assert.ok(lines[0].every(({ share, rest }) => near(share, 0.25) && near(rest, 0)));
      });
    }

    for (const ratio of [4 / 9, 2.5]) {
      it(`両隣に 1 枚ずつあれば、先に両隣をまとめてから 4 枚を並べる（${ratio.toFixed(2)}）`, () => {
        const set = ratio < 1 ? [[1, 2, 3, 4]] : [[1], [2], [3], [4]];
        assert.deepEqual(indexes(visible([tall, ...Array(4).fill(ratio), tall], 1)), [[0, 5], ...set]);
      });
    }

    it("4 枚組に挟まれて 1 枚だけ残る縦長は、切り抜かずに右側を空ける", () => {
      const lines = visible([...Array(4).fill(0.5), tall, ...Array(4).fill(0.5)], 0, 5);
      assert.deepEqual([indexes(lines), lines[1][0].ratio.toFixed(3), lines[1][0].rest > 0.5], [[[0, 1, 2, 3], [4], [5, 6, 7, 8]], "0.667", true]);
    });

    for (const [name, ratios] of [["形のそろわない 4 枚", [0.5, 0.6, 0.5, 0.5]], ["正方形の 4 枚", [1, 1, 1, 1]], ["16:9 の 4 枚", Array(4).fill(16 / 9)]]) {
      it(`${name}は、まとめずに通常どおり並べる`, () => {
        const row = [...ratios, tall, tall];
        assert.deepEqual(G.XCleaner.mediaLayout(row, 3, [{ start: 0, size: 4 }]), G.XCleaner.mediaLayout(row, 3));
      });
    }
  });

  it("画像が無いか、縦横比の分からない画像があれば null", () => {
    assert.deepEqual([layout([]), layout([1, 0, 1])], [null, null]);
  });
});

describe("XCleaner.classifyReplyCells", () => {
  const post = { id: "100", author: "op" };
  const focal = { focal: true, id: "100", author: "op", article: true };
  const tweet = (id, author) => ({ focal: false, id: String(id), author, article: true });
  const gap = { focal: false, id: "", author: "", article: false };
  const cases = [
    ["返信先と表示中の投稿は対象外、後ろの返信は隠す", [tweet(50, "parent"), focal, gap, tweet(101, "a"), gap], ["", "", "hide", "hide", "hide"]],
    ["直後に続く本人の連投と「さらに表示」は残す", [focal, gap, tweet(101, "op"), tweet(102, "op"), gap, gap, tweet(103, "a")], ["", "hide", "keep", "keep", "keep", "hide", "hide"]],
    ["他人の返信より後ろにある本人の返信は隠す", [focal, tweet(101, "a"), tweet(102, "op")], ["", "hide", "hide"]],
    ["ID が小さいおすすめの投稿も、後ろなら隠す", [focal, tweet(101, "a"), tweet(9, "b")], ["", "hide", "hide"]],
    ["表示中の投稿が DOM から外れたら ID で前後を決める", [tweet(50, "parent"), tweet(101, "op"), tweet(102, "a")], ["", "keep", "hide"]],
    ["ID は桁数が違っても数値として比べる", [tweet(99, "a"), tweet(1000, "a")], ["", "hide"]],
    ["投稿者を読み取れない投稿は隠す", [focal, { ...tweet("", ""), article: true }], ["", "hide"]],
  ];
  for (const [name, cells, expected] of cases) {
    it(name, () => assert.deepEqual(G.XCleaner.classifyReplyCells(cells, post), expected));
  }
});

describe("WikipediaReader.normalizeAppearance", () => {
  const spec = G.WikipediaReader;
  const DEFAULTS = {
    theme: "original", font: "sans", fontSize: 18, contentWidth: 960, lineHeight: 1.85,
    headingFont: "inherit", linkStyle: "color", coverImage: "hide", borderRadius: "rounded", articleStyle: "full",
  };
  const norm = (input) => ({ ...spec.normalizeAppearance(input) });

  it("既定の外観は期待のリテラルと一致する", () => {
    assert.deepEqual({ ...spec.DEFAULT_APPEARANCE }, DEFAULTS);
  });

  describe("入力がオブジェクトでない", () => {
    for (const [name, value] of [["null", null], ["undefined", undefined], ["空オブジェクト", {}], ["文字列", "dark"], ["空配列", []]]) {
      it(`${name}は既定の外観`, () => assert.deepEqual(norm(value), DEFAULTS));
    }

    it("既定の外観と別のオブジェクトを返す", () => {
      assert.notEqual(spec.normalizeAppearance(null), spec.DEFAULT_APPEARANCE);
    });
  });

  describe("1 項目だけを渡す", () => {
    const cases = [
      ["theme: 既知の値", "theme", "dark", "dark"],
      ["theme: 新しいテーマ", "theme", "one-dark", "one-dark"],
      ["theme: 未知の値は original", "theme", "unknown", "original"],
      ["font: sans", "font", "sans", "sans"],
      ["font: serif", "font", "serif", "serif"],
      ["font: 未知の値は sans", "font", "bad", "sans"],
      ["fontSize: 範囲内", "fontSize", 20, 20],
      ["fontSize: 下限 14 ちょうど", "fontSize", 14, 14],
      ["fontSize: 下限 13 は 14 に揃える", "fontSize", 13, 14],
      ["fontSize: 上限 24 ちょうど", "fontSize", 24, 24],
      ["fontSize: 上限 25 は 24 に揃える", "fontSize", 25, 24],
      ["fontSize: 上限 99 は 24 に揃える", "fontSize", 99, 24],
      ["fontSize: 小数は丸める", "fontSize", 19.5, 20],
      ["fontSize: 下限の外の小数も揃える", "fontSize", 13.4, 14],
      ["fontSize: 上限の外の小数も揃える", "fontSize", 24.4, 24],
      ["fontSize: 文字列は既定", "fontSize", "20", 18],
      ["fontSize: NaN は既定", "fontSize", NaN, 18],
      ["fontSize: Infinity は既定", "fontSize", Infinity, 18],
      ["contentWidth: 範囲内", "contentWidth", 973, 973],
      ["contentWidth: 下限 640 ちょうど", "contentWidth", 640, 640],
      ["contentWidth: 下限 639 は 640 に揃える", "contentWidth", 639, 640],
      ["contentWidth: 下限 1 は 640 に揃える", "contentWidth", 1, 640],
      ["contentWidth: 上限 1200 ちょうど", "contentWidth", 1200, 1200],
      ["contentWidth: 上限 1201 は 1200 に揃える", "contentWidth", 1201, 1200],
      ["contentWidth: 上限 5000 は 1200 に揃える", "contentWidth", 5000, 1200],
      ["contentWidth: Infinity は既定", "contentWidth", Infinity, 960],
      ["lineHeight: 刻み 0.05 に丸める", "lineHeight", 1.32, 1.3],
      ["lineHeight: 刻みに合う値", "lineHeight", 1.55, 1.55],
      ["lineHeight: 下限 1.3 ちょうど", "lineHeight", 1.3, 1.3],
      ["lineHeight: 下限 1.29 は 1.3 に揃える", "lineHeight", 1.29, 1.3],
      ["lineHeight: 下限 0.5 は 1.3 に揃える", "lineHeight", 0.5, 1.3],
      ["lineHeight: 上限 2.4 ちょうど", "lineHeight", 2.4, 2.4],
      ["lineHeight: 上限 2.41 は 2.4 に揃える", "lineHeight", 2.41, 2.4],
      ["lineHeight: 上限 9 は 2.4 に揃える", "lineHeight", 9, 2.4],
      ["lineHeight: 文字列は既定", "lineHeight", "1.55", 1.85],
      ["lineHeight: NaN は既定", "lineHeight", NaN, 1.85],
      ["lineHeight: Infinity は既定", "lineHeight", Infinity, 1.85],
      ["lineHeight: -Infinity は既定", "lineHeight", -Infinity, 1.85],
      ["headingFont: inherit", "headingFont", "inherit", "inherit"],
      ["headingFont: sans", "headingFont", "sans", "sans"],
      ["headingFont: serif", "headingFont", "serif", "serif"],
      ["headingFont: 未知の値は inherit", "headingFont", "bad", "inherit"],
      ["linkStyle: underline", "linkStyle", "underline", "underline"],
      ["linkStyle: color", "linkStyle", "color", "color"],
      ["linkStyle: 未知の値は color", "linkStyle", "bad", "color"],
      ["coverImage: show", "coverImage", "show", "show"],
      ["coverImage: hide", "coverImage", "hide", "hide"],
      ["coverImage: 未知の値は hide", "coverImage", "bad", "hide"],
      ["coverImage: 真偽値は hide", "coverImage", true, "hide"],
      ["borderRadius: square", "borderRadius", "square", "square"],
      ["borderRadius: rounded", "borderRadius", "rounded", "rounded"],
      ["borderRadius: 未知の値は rounded", "borderRadius", "bad", "rounded"],
      ["articleStyle: full", "articleStyle", "full", "full"],
      ["articleStyle: pictures", "articleStyle", "pictures", "pictures"],
      ["articleStyle: text", "articleStyle", "text", "text"],
      ["articleStyle: 未知の値は full", "articleStyle", "bad", "full"],
    ];
    for (const [name, key, input, expected] of cases) {
      it(name, () => assert.deepEqual(norm({ [key]: input }), { ...DEFAULTS, [key]: expected }));
    }
  });

  describe("同梱書体", () => {
    const FONT_KEYS = ["noto-sans-jp", "ibm-plex-sans-jp", "m-plus-2", "m-plus-rounded-1c", "murecho", "zen-kaku-gothic-new", "line-seed-jp"];

    it("FONTS は 7 書体の key を持つ", () => {
      assert.deepEqual(spec.FONTS.map(({ key }) => key), FONT_KEYS);
    });

    for (const key of FONT_KEYS) {
      it(`font ${key} を採る`, () => assert.deepEqual(norm({ font: key }), { ...DEFAULTS, font: key }));
      it(`headingFont ${key} を採る`, () => assert.deepEqual(norm({ headingFont: key }), { ...DEFAULTS, headingFont: key }));
    }
  });

  describe("複数項目", () => {
    it("明示した値と範囲外を揃えた値を同時に返す", () => {
      assert.deepEqual(norm({ theme: "dark", font: "serif", fontSize: 99, contentWidth: 1 }), { ...DEFAULTS, theme: "dark", font: "serif", fontSize: 24, contentWidth: 640 });
    });

    it("旧設定は値を保ち、新しい項目は既定値で補う", () => {
      assert.deepEqual(norm({ theme: "dark", font: "serif", fontSize: 19, contentWidth: 973 }), { ...DEFAULTS, theme: "dark", font: "serif", fontSize: 19, contentWidth: 973 });
    });

    it("未知のキーは捨てる", () => {
      assert.deepEqual(norm({ unknown: true }), DEFAULTS);
    });

    it("入力を変更しない", () => {
      const input = { fontSize: 99 };
      spec.normalizeAppearance(input);
      assert.deepEqual(input, { fontSize: 99 });
    });
  });
});

describe("PopupTabs.normalizeSubTabs", () => {
  const norm = G.PopupTabs.normalizeSubTabs;

  for (const id of ["tune", "youtube", "x", "instagram", "tiktok", "wikipedia", "amazon", "picker", "memo", "settings"]) {
    it(`親タブ ${id} のサブタブを残す`, () => assert.deepEqual(norm({ [id]: "sub" }), { [id]: "sub" }));
  }

  it("全ての親タブを同時に残す", () => {
    const all = { tune: "a", youtube: "b", x: "c", instagram: "d", tiktok: "e", wikipedia: "f", amazon: "j", picker: "g", memo: "h", settings: "i" };
    assert.deepEqual(norm(all), all);
  });

  it("複数の親タブを同時に残す", () => {
    assert.deepEqual(norm({ tune: "video", youtube: "watch_page" }), { tune: "video", youtube: "watch_page" });
  });

  it("1 文字のサブタブ id も残す（空文字の内側すれすれ）", () => {
    assert.deepEqual(norm({ tune: "a" }), { tune: "a" });
  });

  it("未知の親タブは捨てる", () => {
    assert.deepEqual(norm({ nope: "x" }), {});
  });

  it("有効な親タブと未知の親タブが混在すると有効な方だけ残す", () => {
    assert.deepEqual(norm({ tune: "video", nope: "x" }), { tune: "video" });
  });

  it("文字列でない値は捨てる", () => {
    assert.deepEqual(norm({ tune: 1 }), {});
  });

  it("空文字は捨てる", () => {
    assert.deepEqual(norm({ youtube: "" }), {});
  });

  it("入力を変更しない", () => {
    const input = { tune: "video", nope: 1 };
    norm(input);
    assert.deepEqual(input, { tune: "video", nope: 1 });
  });

  for (const [name, value] of [["undefined", undefined], ["null", null], ["文字列", "tune"], ["配列", ["tune"]], ["数値 0", 0], ["false", false]]) {
    it(`壊れた値（${name}）は空オブジェクト`, () => assert.deepEqual(norm(value), {}));
  }
});
