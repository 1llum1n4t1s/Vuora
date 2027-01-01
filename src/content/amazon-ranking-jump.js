"use strict";

/**
 * Amazon 商品ページ「この商品が所属するランキングへ移動」ボタン content script。
 *
 * Amazon の商品詳細欄にある「Amazon 売れ筋ランキング」リンクは商品ページごとに出現位置が
 * バラバラで探しにくい。これを商品名と著者の下の 1 行リンク（「売れ筋ランキング 2,518位 人工知能 ›」）に集約し、
 * ワンクリックで「この商品が所属する一番細かいサブカテゴリ」のランキングへ（同じタブで）移動できるようにする。
 * 順位の数字は詳細欄の同じ行から読み取る（取れなければカテゴリ名だけ表示）。
 *
 * 設計判断:
 *   - master トグル `amazonRankingJumpEnabled` で制御（オプトイン・デフォルト OFF）。OFF でボタン撤去
 *   - top frame 限定（広告 iframe 等で副作用を出さないため）
 *   - 商品詳細コンテナ (id ベース) の中の `a[href*="bestsellers/"]` だけを走査するので、
 *     カテゴリページ等の無関係なベストセラーリンクを拾わず商品ページでのみボタンを出す（自己ゲート）
 *   - 移動先選定は AmazonRankingJump.selectTargetHref と同じロジック（細かいサブカテゴリ優先）
 *   - `<a href>` を生成して挿入するので、同じタブ移動はブラウザ標準ナビゲーションに任せる（独自 JS なし）
 *   - 外部送信ゼロ・純粋 DOM 操作。価格・履歴等の取得は一切行わない
 *   - MutationObserver で遅延読み込みされる商品詳細欄に追従。自分の DOM 書き込みによる再発火は
 *     disconnect → render → takeRecords → observe のガード + rAF coalesce で抑える（定期おトク便と同型）
 *   - 拡張機能リロード後の orphan content script は context invalidation guard で自停止する
 */

(() => {
  if (window.__cpaAmazonRankingJumpRunning) return;
  window.__cpaAmazonRankingJumpRunning = true;
  if (window !== window.top) return;

  /** 注入したボタン要素（差分更新で再利用） */
  let buttonEl = null;

  const ROOT = AmazonRankingJump.ROOT_CLASS;

  const runner = ScanRunner.create({
    render: scanAndRender,
    cleanup: removeButton,
  });
  removeButton();

  CleanerCore.subscribeBoolean({
    masterKey: StorageKeys.AMAZON_RANKING_JUMP_ENABLED,
    applyAction: Actions.APPLY_AMAZON_RANKING_JUMP_CS,
    onUpdate: apply,
  });

  function apply(enabled) {
    if (enabled) runner.start();
    else runner.stop();
  }

  /**
   * 商品詳細コンテナ内の売れ筋ランキングリンクを集め、移動先アンカーを 1 つ選ぶ。
   * 「一番細かいサブカテゴリ」= ノード id を持つサブカテゴリリンクのうち DOM 上で最後のもの。
   * @returns {HTMLAnchorElement|null}
   */
  function findTargetAnchor() {
    const anchors = [];
    for (const sel of AmazonRankingJump.DETAIL_CONTAINER_SELECTORS) {
      const container = document.querySelector(sel);
      if (!container) continue;
      container
        .querySelectorAll(AmazonRankingJump.BESTSELLER_LINK_SELECTOR)
        .forEach((a) => {
          if (a.href) anchors.push(a);
        });
    }
    const href = AmazonRankingJump.selectTargetHref(anchors.map((a) => a.href));
    return anchors.findLast((a) => a.href === href) ?? null;
  }

  function scanAndRender() {
    const target = findTargetAnchor();
    if (!target) {
      if (buttonEl) removeButton();
      return;
    }
    const rawName = (target.textContent || "").trim();
    const rank = AmazonRankingJump.parseRank(target.parentElement ? target.parentElement.textContent : "", rawName);
    upsertButton(target.href, AmazonRankingJump.categoryLabel(rawName), rank);
  }

  function upsertButton(href, categoryName, rank) {
    if (!buttonEl) buttonEl = buildButton();
    if (!buttonEl.isConnected) placeButton(buttonEl);
    if (buttonEl.getAttribute("href") !== href) buttonEl.setAttribute("href", href);

    const rankEl = buttonEl.querySelector(`.${ROOT}__rank`);
    const rankText = rank ? ScanRunner.safeMsg("amazonRankingJumpRank", `#${rank}`, String(rank)) : "";
    if (rankEl) {
      if (rankEl.textContent !== rankText) rankEl.textContent = rankText;
      rankEl.classList.toggle("hidden", rankText.length === 0);
    }

    const catEl = buttonEl.querySelector(`.${ROOT}__cat`);
    if (catEl) {
      const next = categoryName || "";
      if (catEl.textContent !== next) catEl.textContent = next;
      catEl.classList.toggle("hidden", next.length === 0);
    }

    const label = ScanRunner.safeMsg("amazonRankingJumpButton", "Best Sellers Rank");
    const full = [label, rankText, categoryName].filter(Boolean).join(" ");
    if (buttonEl.getAttribute("title") !== full) buttonEl.setAttribute("title", full);
  }

  function buildButton() {
    const a = document.createElement("a");
    a.className = ROOT;

    const icon = document.createElement("span");
    icon.className = `${ROOT}__icon`;
    icon.setAttribute("aria-hidden", "true");

    const label = document.createElement("span");
    label.className = `${ROOT}__label`;
    label.textContent = ScanRunner.safeMsg("amazonRankingJumpButton", "Best Sellers Rank");

    const rank = document.createElement("span");
    rank.className = `${ROOT}__rank hidden`;

    const cat = document.createElement("span");
    cat.className = `${ROOT}__cat hidden`;

    const chevron = document.createElement("span");
    chevron.className = `${ROOT}__chevron`;
    chevron.setAttribute("aria-hidden", "true");

    a.append(icon, label, rank, cat, chevron);
    return a;
  }

  /** ボタンを、販売元バッジと共有する 1 行（商品名と著者の下）へ入れる。 */
  function placeButton(btn) {
    AmazonProductBar.ensure(document).append(btn);
  }

  function removeButton() {
    if (buttonEl) {
      try { buttonEl.remove(); } catch {}
      buttonEl = null;
    }
    document.querySelectorAll(`.${ROOT}`).forEach((el) => el.remove());
    AmazonProductBar.prune(document);
  }
})();
