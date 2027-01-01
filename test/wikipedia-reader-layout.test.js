"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadWikipediaReader, buildArticlePage, el } = require("./_wikipedia-harness");

const WIDE = "(min-width: 1000px)";
const MODERN = "__cpa-wiki-modern";

const setup = (pageOptions = {}, loadOptions = {}) => {
  const env = loadWikipediaReader(loadOptions);
  env.messages = { wikipediaSiteMenu: "Menu", wikipediaArticleInfo: "Info", wikipediaDisplaySettings: "Display" };
  const page = buildArticlePage(env.doc, pageOptions);
  return { env, page, fns: env.fns, doc: env.doc };
};
const orderOf = (parent) => parent.children.map((child) => child.className || child.id || child.tagName);
const isModern = (doc) => doc.documentElement.classList.contains(MODERN);
/** 基本情報の表の本体を、項目/値の行の並びから作る。 */
const rowsOf = (...rows) => [{ rows: rows.map((cells) => ({ cells })) }];
const th = { tagName: "TH", rowSpan: 1, colSpan: 1 };
const td = { tagName: "TD", rowSpan: 1, colSpan: 1 };
const compactOf = (tBodies) => {
  const { page, fns } = setup({ infobox: true });
  page.infobox.tBodies = tBodies;
  fns.buildModernLayout();
  return fns.modern.facts.classList.contains("__cpa-wiki-facts-compact");
};

describe("wikipedia-reader.js の再注入", () => {
  const snapshot = (node) => [node.className || node.id || node.tagName, ...node.children.map(snapshot)];
  const descendants = (node) => node.children.flatMap((child) => [child, ...descendants(child)]);
  /** 代表画像つきの基本情報を持つ記事を、前の script が全面表示で描いた状態にする。 */
  const staged = () => {
    const ctx = setup({ infobox: true, description: "説明" });
    const { doc, page, fns } = ctx;
    const image = el(doc, "img", { attrs: { width: "200" } });
    page.infobox.append(el(doc, "a", { classes: ["mw-file-description"], children: [image] }));
    page.article.append(el(doc, "div", { classes: ["navbox"], text: "nav" }));
    const before = snapshot(doc.body);
    const siteNodes = descendants(doc.body);
    fns.enabled = true;
    fns.features = { ...fns.features, readableLayout: true, stickyContents: false };
    fns.appearance = { ...fns.appearance, articleStyle: "compact" };
    fns.render();
    return { ...ctx, before, siteNodes };
  };
  const reinject = ({ doc }) => loadWikipediaReader({ doc });
  const lost = ({ siteNodes }) => siteNodes.filter((node) => !node.isConnected);
  const own = (doc) => doc.body.querySelectorAll('[class*="__cpa-wiki-"]').map((node) => node.className);

  it("前の構造を元の配置へ戻し、自分の表示とクラスを外す", () => {
    const ctx = staged();
    assert.ok(ctx.page.infobox.closest(".__cpa-wiki-lead") === null && ctx.doc.querySelector(".__cpa-wiki-lead"));
    assert.ok(ctx.doc.querySelector(".__cpa-wiki-omitted"));
    reinject(ctx);
    assert.deepStrictEqual(
      { tree: snapshot(ctx.doc.body), own: own(ctx.doc), html: ctx.doc.documentElement.className, lost: lost(ctx).length,
        marks: ctx.siteNodes.filter((node) => node.getAttribute("data-cpa-wiki-moved") !== null).length },
      { tree: ctx.before, own: [], html: "", lost: 0, marks: 0 }
    );
  });

  it("移動先の枠へサイトが足したノードも失わない", () => {
    const ctx = staged();
    const added = el(ctx.doc, "div", { id: "site-added" });
    ctx.doc.querySelector(".__cpa-wiki-footer").append(added);
    reinject(ctx);
    assert.deepStrictEqual([added.isConnected, lost(ctx).length, own(ctx.doc)], [true, 0, []]);
  });

  const breakages = [
    ["目印が複製された", ({ doc, page }) => doc.querySelector(".__cpa-wiki-notices").append(
      el(doc, "div", { attrs: { "data-cpa-wiki-moved": page.header.getAttribute("data-cpa-wiki-moved") } }))],
    ["位置のコメントが消えた", ({ page, doc }) => {
      const number = page.header.getAttribute("data-cpa-wiki-moved");
      const walk = (node) => node.children.forEach((child) => {
        if (child.nodeType === 8 && child.textContent.endsWith(":" + number)) child.remove(); else walk(child);
      });
      walk(doc.body);
    }],
    ["移動先が自分の子孫になった", ({ page, doc }) => {
      const number = page.header.getAttribute("data-cpa-wiki-moved");
      page.header.append(doc.createComment("vuora-article-position:" + number));
      const walk = (node) => [...node.children].forEach((child) => {
        if (child.nodeType === 8 && child.parentElement !== page.header && child.textContent.endsWith(":" + number)) child.remove(); else walk(child);
      });
      walk(doc.body);
    }],
  ];
  for (const [name, breakIt] of breakages) {
    it(`${name}ときも、サイトのノードを失わず枠を外す`, () => {
      const ctx = staged();
      breakIt(ctx);
      reinject(ctx);
      assert.deepStrictEqual([lost(ctx), ctx.doc.querySelector(".__cpa-wiki-shell"), ctx.page.header.isConnected], [[], null, true]);
    });
  }

  /** 前の script が描いた明暗指定・書体指定・除外クラスを持つ状態にする。 */
  const themed = (readableLayout) => {
    const ctx = setup();
    const { doc, env, fns } = ctx;
    const root = doc.documentElement;
    root.classList.add("skin-theme-clientpref-day");
    const own = el(doc, "div", { classes: ["notheme"] });
    const frame = el(doc, "div", { attrs: { style: 'background-image: url("a.png")' } });
    env.styles.set(frame, { get backgroundImage() { return frame.classList.contains("notheme") ? 'url("a.png")' : "none"; } });
    ctx.page.article.append(own, frame);
    fns.enabled = true;
    fns.features = { ...fns.features, readableLayout, stickyContents: false };
    fns.appearance = { ...fns.appearance, theme: "one-dark", font: "noto" };
    fns.render();
    return { ...ctx, root, own, frame };
  };
  const themeState = ({ root, own, frame, doc }) => ({
    html: root.className, base: root.getAttribute("data-cpa-wiki-site-theme"), styles: doc.head.children.length,
    notheme: [own.classList.contains("notheme"), frame.classList.contains("notheme")],
  });

  for (const readableLayout of [true, false]) {
    it(`サイトの明暗指定・書体指定・足した notheme を戻す（全面表示 ${readableLayout}）`, () => {
      const ctx = themed(readableLayout);
      assert.deepStrictEqual([ctx.root.classList.contains("skin-theme-clientpref-night"), ctx.frame.classList.contains("notheme"), ctx.doc.head.children.length], [true, true, 1]);
      reinject(ctx);
      assert.deepStrictEqual(themeState(ctx), { html: "skin-theme-clientpref-day", base: null, styles: 0, notheme: [true, false] });
    });
  }

  it("通常の解除は控えた明暗指定を消す", () => {
    const ctx = themed(true);
    ctx.fns.cleanup();
    assert.equal(ctx.root.getAttribute("data-cpa-wiki-site-theme"), null);
  });

  const siteScript = (theme, anonymous) => `(function(){var className="client-js ${theme} vector-toc-available";` +
    (anonymous ? "var cookie=document.cookie.match(/(?:^|; )enwikimwclientpreferences=([^;]+)/);" : "") + "}());";
  const NIGHT = "skin-theme-clientpref-night";
  const DAY = "skin-theme-clientpref-day";
  for (const [name, script, cookie, expected] of [
    ["ページの既定", siteScript(DAY, true), "", DAY],
    ["利用者が選んだ設定", siteScript(DAY, true), "a=1; enwikimwclientpreferences=vector-toc-clientpref-0%2Cskin-theme-clientpref-os", "skin-theme-clientpref-os"],
    ["ログイン中の設定", siteScript(NIGHT, false), "enwikimwclientpreferences=skin-theme-clientpref-day", NIGHT],
    ["手がかりなし", null, "enwikimwclientpreferences=skin-theme-clientpref-day", NIGHT],
  ]) {
    it(`明暗の控えがない 1.3.2 からの更新では、サイト本来の明暗へ戻す（${name}）`, () => {
      const ctx = themed(true);
      ctx.root.removeAttribute("data-cpa-wiki-site-theme");
      ctx.doc.cookie = cookie;
      if (script) {
        const node = el(ctx.doc, "script");
        node.textContent = script;
        ctx.doc.head.append(node);
      }
      reinject(ctx);
      assert.equal(ctx.root.className, expected);
    });
  }

  it("控えた明暗指定が既知の値でなければ使わない", () => {
    const ctx = themed(false);
    ctx.root.setAttribute("data-cpa-wiki-site-theme", "evil");
    reinject(ctx);
    assert.deepStrictEqual([ctx.root.className, ctx.root.getAttribute("data-cpa-wiki-site-theme")], ["skin-theme-clientpref-night", null]);
  });

  it("サイトの要素へ付けた面のクラス・背景の変数・見出しの id・脚注の参照を外す", () => {
    const ctx = setup();
    const { doc, page } = ctx;
    const box = el(doc, "div", { classes: ["__cpa-wiki-surface", "__cpa-wiki-flat", "box"] });
    box.style.setProperty("--cpa-wiki-bg", "none");
    const text = el(doc, "span", { classes: ["__cpa-wiki-t-ink"] });
    const heading = el(doc, "h2", { id: "__cpa-wiki-section-0" });
    const link = el(doc, "a", { attrs: { "aria-describedby": "site-note __cpa-wiki-reference" } });
    const alone = el(doc, "a", { attrs: { "aria-describedby": "__cpa-wiki-reference" } });
    page.article.append(box, text, heading, link, alone);
    reinject(ctx);
    assert.deepStrictEqual(
      [box.className, box.style.getPropertyValue("--cpa-wiki-bg"), text.className, heading.id, link.getAttribute("aria-describedby"), alone.getAttribute("aria-describedby")],
      ["box", "", "", "", "site-note", null]
    );
  });

  /** 目印を公開済み 1.3.2 の形（番号もノードの属性も無いコメント）にする。 */
  const legacy = (ctx) => {
    const leadNumber = ctx.doc.querySelector(".__cpa-wiki-lead").children[0].getAttribute("data-cpa-wiki-moved");
    for (const node of ctx.siteNodes) node.removeAttribute("data-cpa-wiki-moved");
    const walk = (node) => node.children.forEach((child) => {
      if (child.nodeType !== 8) return walk(child);
      child.textContent = child.textContent.endsWith(":" + leadNumber) ? "vuora-lead-image" : "vuora-article-position";
    });
    walk(ctx.doc.body);
    return ctx;
  };

  it("1.3.2 の目印からも元の配置へ戻す", () => {
    const ctx = legacy(staged());
    reinject(ctx);
    assert.deepStrictEqual([snapshot(ctx.doc.body), lost(ctx)], [ctx.before, []]);
  });

  it("1.3.2 の目印の数が合わなければ、ノードを失わず枠の位置へ出す", () => {
    const ctx = legacy(staged());
    ctx.doc.body.append(ctx.doc.createComment("vuora-article-position"));
    reinject(ctx);
    assert.deepStrictEqual([lost(ctx), ctx.doc.querySelector(".__cpa-wiki-shell"), ctx.page.header.parentElement], [[], null, ctx.page.inner]);
  });

  it("通常の解除は目印を残さない", () => {
    const ctx = staged();
    ctx.fns.cleanup();
    assert.deepStrictEqual(
      [snapshot(ctx.doc.body), ctx.siteNodes.filter((node) => node.getAttribute("data-cpa-wiki-moved") !== null).length],
      [ctx.before, 0]
    );
  });
});

describe("wikipedia-reader.js layout", () => {
  describe("buildModernLayout", () => {
    describe("組み込まないページ", () => {
      const cases = [
        ["別スキン", ({ page }) => page, { skin: false }],
        ["ヘッダー無し", ({ page }) => page.header.remove()],
        ["題名バー無し", ({ page }) => page.titlebar.remove()],
        ["ツールバー無し", ({ doc }) => doc.querySelector(".vector-page-toolbar").remove()],
        ["題名（h1）無し", ({ page }) => page.titlebar.children[0].remove()],
        ["記事本文無し", ({ page }) => page.article.remove()],
        ["記事本文が #content の外", ({ page, doc }) => doc.body.append(page.article.parentElement)],
      ];
      for (const [name, breakPage, pageOptions] of cases) {
        it(`${name}は何も組み込まない`, () => {
          const ctx = setup(pageOptions);
          breakPage(ctx);
          ctx.fns.buildModernLayout();
          assert.deepStrictEqual({ modern: ctx.fns.modern, html: isModern(ctx.doc) }, { modern: null, html: false });
        });
      }
    });

    it("殻はヘッダー・お知らせ・読書グリッド・フッターの順で、記事の外枠の末尾へ置く", () => {
      const { page, fns } = setup();
      fns.buildModernLayout();
      const shell = page.inner.children.at(-1);
      assert.deepStrictEqual({ shell: shell.className, parts: shell.children.map((c) => c.className), grid: shell.children[2].children.map((c) => c.className || c.id) }, {
        shell: "__cpa-wiki-shell",
        parts: ["__cpa-wiki-topbar", "__cpa-wiki-notices", "__cpa-wiki-reading-grid", "__cpa-wiki-footer"],
        grid: ["__cpa-wiki-rail", "content"],
      });
    });

    it("ヘッダー・お知らせ・フッターの実ノードを殻の各部へ移し、html に印を付ける", () => {
      const { page, fns, doc } = setup();
      fns.buildModernLayout();
      const [topbar, notices, , footer] = page.inner.children.at(-1).children;
      assert.deepStrictEqual({ topbar: topbar.children, notices: notices.children, footer: footer.children, html: isModern(doc) }, {
        topbar: [page.header], notices: [page.siteNotice], footer: [page.footer], html: true,
      });
    });

    it("左メニューは折りたたみ（見出し付き）へ入れ、レールに置く", () => {
      const { page, fns } = setup();
      fns.buildModernLayout();
      const menu = fns.modern.rail.children[0];
      assert.deepStrictEqual({ menu: menu.className, summary: menu.children[0].textContent, nativeMenu: menu.children[1], same: fns.modern.siteMenu === menu }, {
        menu: "__cpa-wiki-site-menu", summary: "Menu", nativeMenu: page.nativeMenu, same: true,
      });
    });

    it("左メニューが無いページではサイトメニューを作らず、レールは空", () => {
      const { page, fns } = setup({ menu: false });
      fns.buildModernLayout();
      assert.deepStrictEqual({ siteMenu: fns.modern.siteMenu, rail: fns.modern.rail.children.length, footerHost: page.footer.parentElement.className }, {
        siteMenu: undefined, rail: 0, footerHost: "__cpa-wiki-footer",
      });
    });

    it("お知らせ・フッターが無いページでも組み込む", () => {
      const { page, fns, doc } = setup({ notices: false, footer: false });
      fns.buildModernLayout();
      const [, notices, , footer] = page.inner.children.at(-1).children;
      assert.deepStrictEqual({ notices: notices.children, footer: footer.children, html: isModern(doc) }, { notices: [], footer: [], html: true });
    });

    it("移した実ノードの元の位置にはコメントの目印を残す", () => {
      const { fns } = setup();
      fns.buildModernLayout();
      assert.deepStrictEqual(fns.modern.moves.map(({ anchor }) => [anchor.nodeType, anchor.textContent]), Array.from({ length: 6 }, (_, i) => [8, `vuora-article-position:${i + 1}`]));
    });

    it("2回目の呼び出しは何も変えない", () => {
      const { page, fns } = setup();
      fns.buildModernLayout();
      const state = fns.modern;
      const before = { moves: state.moves.length, inner: page.inner.children.length };
      fns.buildModernLayout();
      assert.deepStrictEqual({ same: fns.modern === state, moves: state.moves.length, inner: page.inner.children.length }, { same: true, ...before });
    });

    describe("説明文", () => {
      it("題名バーの直後に独自ノードとして置く", () => {
        const { page, fns } = setup({ description: "A thing" });
        fns.buildModernLayout();
        const header = page.titlebar.parentElement.children[page.titlebar.parentElement.children.indexOf(page.titlebar) + 1];
        assert.deepStrictEqual({ header: header.className, text: header.children[0].className, content: header.children[0].textContent, same: fns.modern.header === header }, {
          header: "__cpa-wiki-article-header", text: "__cpa-wiki-description", content: "A thing", same: true,
        });
      });

      it("前後の空白は取り除く", () => {
        const { fns } = setup({ description: " Short text " });
        fns.buildModernLayout();
        assert.equal(fns.modern.header.children[0].textContent, "Short text");
      });

      it("題名バーが #content の直下に無ければ #content の先頭に置く", () => {
        const { page, fns } = setup({ description: "Lead" });
        const wrapper = el(page.content.ownerDocument, "div", { classes: ["wrapper"] });
        page.content.insertBefore(wrapper, page.titlebar);
        wrapper.append(page.titlebar);
        fns.buildModernLayout();
        assert.equal(orderOf(page.content)[0], "__cpa-wiki-article-header");
      });

      it("説明文が無ければ見出しノードを作らない", () => {
        const { fns } = setup();
        fns.buildModernLayout();
        assert.equal(fns.modern.header, undefined);
      });

      it("空白だけの説明文は見出しノードを作らない", () => {
        const { fns } = setup({ description: "   " });
        fns.buildModernLayout();
        assert.equal(fns.modern.header, undefined);
      });
    });

    describe("基本情報", () => {
      it("導入部の元の位置の折りたたみへ入れ、見出しを付ける", () => {
        const { page, fns } = setup({ infobox: true });
        fns.buildModernLayout();
        const facts = page.article.children[0];
        const [summary, body] = facts.children;
        assert.deepStrictEqual({ cls: facts.className, summary: summary.textContent, body: body.className, same: fns.modern.facts === facts }, {
          cls: "__cpa-wiki-facts __cpa-wiki-facts-compact", summary: "Info", body: "__cpa-wiki-facts-body", same: true,
        });
        assert.strictEqual(body.children[0], page.infobox);
        assert.strictEqual(facts.children[2], fns.modern.more);
      });

      it("広い画面では開いて始める", () => {
        const { fns } = setup({ infobox: true }, { media: { [WIDE]: true } });
        fns.buildModernLayout();
        assert.equal(fns.modern.facts.open, true);
      });

      it("狭い画面では閉じて始める", () => {
        const { fns } = setup({ infobox: true });
        fns.buildModernLayout();
        assert.equal(fns.modern.facts.open, false);
      });

      it("見出しを押すと利用者が操作したと記録する", () => {
        const { fns } = setup({ infobox: true });
        fns.buildModernLayout();
        fns.modern.facts.children[0].dispatch("click");
        assert.equal(fns.modern.factsTouched, true);
      });

      it("基本情報が無ければ作らない", () => {
        const { fns } = setup();
        fns.buildModernLayout();
        assert.equal(fns.modern.facts, undefined);
      });

      it("ナビボックス内の表は基本情報として扱わない", () => {
        const { page, fns } = setup({ infobox: true });
        const navbox = el(page.article.ownerDocument, "div", { classes: ["navbox"] });
        page.article.append(navbox);
        navbox.append(page.infobox);
        fns.buildModernLayout();
        assert.equal(fns.modern.facts, undefined);
      });

      it("メタデータ内の表は基本情報として扱わない", () => {
        const { page, fns } = setup({ infobox: true });
        const box = el(page.article.ownerDocument, "div", { classes: ["metadata"] });
        page.article.append(box);
        box.append(page.infobox);
        fns.buildModernLayout();
        assert.equal(fns.modern.facts, undefined);
      });

      describe("コンパクト表示の判定", () => {
        const cases = [
          ["項目/値の1行", rowsOf([th, td]), true],
          ["項目/値の行と、項目だけの行", rowsOf([th, td], [th]), true],
          ["項目/値の行と、結合した1セルだけの行", rowsOf([th, td], [{ ...th, colSpan: 2 }]), true],
          ["値のセルが colSpan 2", rowsOf([th, { ...td, colSpan: 2 }]), false],
          ["値のセルが rowSpan 2", rowsOf([th, { ...td, rowSpan: 2 }]), false],
          ["項目のセルが rowSpan 2", rowsOf([{ ...th, rowSpan: 2 }, td]), false],
          ["値/値の行だけで項目が無い", rowsOf([td, td]), false],
          ["1行に3セル", rowsOf([th, td, td]), false],
          ["項目だけの1セル（2セルの行が無い）", rowsOf([th]), false],
          ["行が無い", [], false],
        ];
        for (const [name, tBodies, expected] of cases) {
          it(`${name}は${expected ? "コンパクト" : "元の表のまま"}`, () => {
            assert.equal(compactOf(tBodies), expected);
          });
        }
      });
    });

    describe("右の表示パネル", () => {
      it("閉じた折りたたみへ移す", () => {
        const { page, fns } = setup();
        fns.buildModernLayout();
        const display = fns.modern.display;
        assert.deepStrictEqual({ cls: display.className, summary: display.children[0].textContent, nav: display.children[1], parent: display.parentElement === page.columnEnd }, {
          cls: "__cpa-wiki-display", summary: "Display", nav: page.appearanceNav, parent: true,
        });
      });

      it("パネルが無ければ作らない", () => {
        const { fns } = setup({ appearance: false });
        fns.buildModernLayout();
        assert.equal(fns.modern.display, undefined);
      });
    });

    describe("基本情報の大きさの監視", () => {
      it("基本情報があれば、基本情報と本文の2つを1つの observer で監視する", () => {
        const { env, fns } = setup({ infobox: true });
        fns.buildModernLayout();
        assert.deepStrictEqual({ observers: env.observers.length, targets: env.observers[0].targets.map((t) => t.target) }, { observers: 1, targets: [fns.modern.facts, fns.modern.content] });
      });

      it("基本情報が無ければ監視しない", () => {
        const { env, fns } = setup();
        fns.buildModernLayout();
        assert.equal(env.observers.length, 0);
      });
    });

    describe("再構築", () => {
      it("記事が差し替わったら古い殻を戻して作り直す", () => {
        const { page, fns, doc } = setup();
        fns.buildModernLayout();
        const first = fns.modern;
        const nextArticle = el(doc, "div", { classes: ["mw-parser-output"] });
        page.article.parentElement.replaceChildren(nextArticle);
        fns.buildModernLayout();
        assert.deepStrictEqual({ rebuilt: fns.modern !== first, article: fns.modern.article === nextArticle, oldShell: first.shell.isConnected }, { rebuilt: true, article: true, oldShell: false });
      });

      it("殻が外されたら古い状態を捨てる（ヘッダーなどは殻と共に失われ、作り直せない）", () => {
        const { fns, doc } = setup();
        fns.buildModernLayout();
        fns.modern.shell.remove();
        fns.buildModernLayout();
        assert.deepStrictEqual({ modern: fns.modern, html: isModern(doc) }, { modern: null, html: false });
      });

      it("本文の位置の目印が消えたら作り直す", () => {
        const { fns } = setup();
        fns.buildModernLayout();
        const first = fns.modern;
        first.contentAnchor.remove();
        fns.buildModernLayout();
        assert.deepStrictEqual({ rebuilt: fns.modern !== first, anchorConnected: fns.modern.contentAnchor.isConnected }, { rebuilt: true, anchorConnected: true });
      });

      it("別スキンに変わったら戻すだけで作らない", () => {
        const { fns, doc } = setup();
        fns.buildModernLayout();
        doc.body.className = "ns-0 action-view";
        fns.buildModernLayout();
        assert.deepStrictEqual({ modern: fns.modern, html: isModern(doc) }, { modern: null, html: false });
      });
    });

    describe("フォーカス", () => {
      it("組み込む前にフォーカスしていた要素へ、組み込み後もフォーカスを戻す", () => {
        const { page, fns, doc } = setup();
        const link = el(doc, "a");
        page.article.append(link);
        link.focus();
        fns.buildModernLayout();
        assert.equal(doc.activeElement, link);
      });

      it("フォーカスが body にあるときは戻さない", () => {
        const { fns, doc } = setup();
        doc.activeElement = doc.body;
        doc.body.focus = () => { doc.body.refocused = true; };
        fns.buildModernLayout();
        assert.equal(doc.body.refocused, undefined);
      });
    });

    it("URL のハッシュが基本情報の中を指していれば、組み込みの最後に祖先を開いて目標までスクロールする", () => {
      const { page, fns, doc } = setup({ infobox: true }, { url: "https://ja.wikipedia.org/wiki/Test#inbox" });
      const target = el(doc, "span", { id: "inbox" });
      page.infobox.append(target);
      fns.buildModernLayout();
      assert.deepStrictEqual({ open: fns.modern.facts.open, scrolled: target.scrolled }, { open: true, scrolled: [{ block: "start" }] });
    });
  });

  describe("restoreModernLayout", () => {
    it("組み込んでいなければ何もしない", () => {
      const { fns, doc } = setup();
      const before = orderOf(doc.body);
      fns.restoreModernLayout();
      assert.deepStrictEqual({ html: isModern(doc), body: orderOf(doc.body), modern: fns.modern }, { html: false, body: before, modern: null });
    });

    it("移した実ノードを元の親・元の順序へ戻し、殻と独自ノードと印を消す", () => {
      const { page, fns, doc } = setup({ description: "d", infobox: true });
      const before = { body: orderOf(doc.body), inner: orderOf(page.inner), content: orderOf(page.content), article: orderOf(page.article), column: orderOf(page.columnEnd) };
      fns.buildModernLayout();
      fns.restoreModernLayout();
      assert.deepStrictEqual({
        body: orderOf(doc.body), inner: orderOf(page.inner), content: orderOf(page.content), article: orderOf(page.article), column: orderOf(page.columnEnd),
        modern: fns.modern, html: isModern(doc),
      }, { ...before, modern: null, html: false });
    });

    it("基本情報の監視を止める", () => {
      const { env, fns } = setup({ infobox: true });
      fns.buildModernLayout();
      fns.restoreModernLayout();
      assert.equal(env.observers[0].connected, false);
    });

    it("予約済みの基本情報の測定を取り消す", () => {
      const { env, fns } = setup({ infobox: true });
      fns.buildModernLayout();
      fns.modern.factsFrame = 7;
      env.frames[6] = { fn() {} };
      fns.restoreModernLayout();
      assert.equal(env.frames[6].cancelled, true);
    });

    it("殻は取り除く", () => {
      const { fns } = setup();
      fns.buildModernLayout();
      const { shell } = fns.modern;
      fns.restoreModernLayout();
      assert.equal(shell.isConnected, false);
    });

    it("殻の中にある目次は壊さず、body へ移して維持する", () => {
      const { fns, doc } = setup({ headings: [] });
      fns.listeners = new AbortController();
      fns.buildModernLayout();
      const heading = el(doc, "h2", { id: "h", children: [el(doc, "span", { classes: ["mw-headline"], text: "H" })] });
      fns.modern.article.append(heading);
      fns.buildContents();
      fns.modern.rail.append(fns.contents);
      const toc = fns.contents;
      fns.restoreModernLayout();
      assert.deepStrictEqual({ parent: toc.parentElement === doc.body, kept: fns.contents === toc }, { parent: true, kept: true });
    });

    it("移動先にサイトが後から足したノードも元の位置へ戻す", () => {
      const { fns, doc } = setup();
      fns.buildModernLayout();
      fns.modern.shell.children[1].append(el(doc, "div", { id: "late" }));
      fns.restoreModernLayout();
      assert.deepStrictEqual(orderOf(doc.body), ["vector-header-container", "vector-sitenotice-container", "late", "mw-page-container", "footer"]);
    });

    it("元の位置の目印をサイトが消していれば、実ノードを元の親の末尾へ戻す", () => {
      const { page, fns } = setup();
      fns.buildModernLayout();
      fns.modern.moves.find((move) => move.node === page.content).anchor.remove();
      fns.restoreModernLayout();
      assert.deepStrictEqual({ parent: page.content.parentElement === page.inner, connected: page.content.isConnected }, { parent: true, connected: true });
    });

    it("サイトがページ全体を作り直していたら、殻の中の古いノードは戻さず捨てる", () => {
      const { page, fns, doc } = setup();
      fns.buildModernLayout();
      page.container.remove();
      doc.body.append(el(doc, "div", { classes: ["mw-page-container"] }));
      fns.restoreModernLayout();
      assert.deepStrictEqual({ header: page.header.isConnected, footer: page.footer.isConnected }, { header: false, footer: false });
    });

    it("同じ id のノードをサイトが別に作っていれば、古い実ノードは戻さない", () => {
      const { page, fns, doc } = setup();
      fns.buildModernLayout();
      doc.body.append(el(doc, "footer", { id: "footer" }));
      page.inner.remove();
      fns.restoreModernLayout();
      assert.equal(page.footer.isConnected, false);
    });

    it("目印が消え元の親も外れていれば、実ノードを body の末尾へ戻す", () => {
      const { page, fns, doc } = setup();
      fns.buildModernLayout();
      fns.modern.moves.find((move) => move.node === page.content).anchor.remove();
      doc.body.append(fns.modern.shell);
      page.container.remove();
      fns.restoreModernLayout();
      assert.equal(page.content.parentElement, doc.body);
    });

    describe("フォーカス", () => {
      it("解除前にフォーカスしていた要素にフォーカスを戻す", () => {
        const { page, fns, doc } = setup();
        fns.buildModernLayout();
        const link = el(doc, "a");
        page.article.append(link);
        doc.activeElement = link;
        link.focus = () => { link.refocused = true; };
        fns.restoreModernLayout();
        assert.equal(link.refocused, true);
      });

      it("フォーカスしていた要素が外れていれば戻さない", () => {
        const { page, fns, doc } = setup();
        fns.buildModernLayout();
        const link = el(doc, "a");
        page.article.append(link);
        doc.activeElement = link;
        link.focus = () => { link.refocused = true; };
        link.remove();
        fns.restoreModernLayout();
        assert.equal(link.refocused, undefined);
      });
    });
  });

  describe("revealHashTarget", () => {
    const noOpen = [
      ["ハッシュが無い", ""],
      ["壊れた符号化", "#%E0%A4%A"],
      ["存在しない id", "#missing"],
      ["殻の外の要素", "#outside"],
    ];
    for (const [name, hash] of noOpen) {
      it(`${name}なら何も開かない`, () => {
        const { fns, doc } = setup({}, { url: `https://ja.wikipedia.org/wiki/Test${hash}` });
        const outside = el(doc, "details", { children: [el(doc, "p", { id: "outside" })] });
        doc.body.append(outside);
        fns.buildModernLayout();
        fns.revealHashTarget();
        assert.deepStrictEqual({ open: outside.open, scrolled: outside.children[0].scrolled }, { open: false, scrolled: undefined });
      });
    }

    it("組み込んでいなければ開かず、スクロールもしない", () => {
      const { fns, doc } = setup({}, { url: "https://ja.wikipedia.org/wiki/Test#x" });
      const target = el(doc, "span", { id: "x" });
      doc.body.append(target);
      fns.revealHashTarget();
      assert.equal(target.scrolled, undefined);
    });

    it("目標が閉じた折りたたみの中なら、開いて目標までスクロールする（符号化された id を復号する）", () => {
      const { fns, doc, page } = setup({ infobox: true }, { url: "https://ja.wikipedia.org/wiki/Test#%41bc" });
      fns.buildModernLayout();
      const target = el(doc, "span", { id: "Abc" });
      page.infobox.append(target);
      fns.modern.facts.open = false;
      fns.revealHashTarget();
      assert.deepStrictEqual({ open: fns.modern.facts.open, scrolled: target.scrolled }, { open: true, scrolled: [{ block: "start" }] });
    });

    it("祖先が入れ子で閉じていれば、すべて開く", () => {
      const { fns, doc, page } = setup({ infobox: true }, { url: "https://ja.wikipedia.org/wiki/Test#deep" });
      fns.buildModernLayout();
      const inner = el(doc, "details");
      const target = el(doc, "span", { id: "deep", children: [] });
      inner.append(target);
      page.infobox.append(inner);
      fns.modern.facts.open = false;
      fns.revealHashTarget();
      assert.deepStrictEqual({ outer: fns.modern.facts.open, inner: inner.open, scrolled: target.scrolled }, { outer: true, inner: true, scrolled: [{ block: "start" }] });
    });

    it("祖先がすべて開いていればスクロールしない", () => {
      const { fns, doc, page } = setup({ infobox: true }, { url: "https://ja.wikipedia.org/wiki/Test#t" });
      fns.buildModernLayout();
      const target = el(doc, "span", { id: "t" });
      page.infobox.append(target);
      fns.modern.facts.open = true;
      fns.revealHashTarget();
      assert.equal(target.scrolled, undefined);
    });
  });
});
