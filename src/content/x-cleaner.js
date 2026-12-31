"use strict";

/**
 * X（旧 Twitter）クリーナー content script（独自実装）。
 *
 * 設定は `chrome.storage.local` の `xCleanerEnabled` (master) と `xCleanerFeatures`
 * (オブジェクト) の 2 キーで管理する。TikTok クリーナーと同じ body クラス駆動 CSS が基本で、
 * `followingTabDefault`（タブのクリック）・`hideReplies`（返信セルの印付け）・
 * `mediaAspectRatio`（画像の縦横比の読み取り）・`mediaExpand`（画像の追加）だけ JS の処理が要る。
 *
 * 役割:
 *   - master + features に応じて `<html>` にクラスを付け外しし、CSS 側の表示制御を駆動
 *   - followingTabDefault ON のとき、ホームで「おすすめ」が選ばれていたら「フォロー中」へ切り替える
 *   - hideReplies ON のとき、投稿ページと画像の拡大表示で、返信と投稿者本人の連投を見分けて印を付ける
 *   - mediaAspectRatio ON のとき、プロフィールのメディア欄の各画像に縦横比と幅の配分を渡す
 *   - mediaExpand ON のとき、複数枚の投稿の 2 枚目以降をメディア欄へ足す（一覧は x-media-grid-main.js から受け取る）
 *
 * 設計方針:
 *   - セレクタは `data-testid` + `:has()` の**構造マッチのみ**。X の `aria-label` は UI 言語で
 *     ローカライズされる（実機で「トレンド」「プレミアムプラスにアップグレード」を確認）ため、
 *     文言に依存すると日本語環境でしか動かない
 *   - master OFF 時は body クラスを全部剥がして元の X UI に戻す
 *   - タブ切替は**ユーザー操作と競合させない**: ホームで、かつ「おすすめ」が選択中のときだけ、
 *     1 回のページ表示につき 1 回だけクリックする。ユーザーが自分で「おすすめ」に戻したら
 *     （＝こちらのクリック後の選択変更）二度と介入しない
 */

(() => {
  if (window.__cpaXCleanerRunning) return;
  window.__cpaXCleanerRunning = true;
  if (window !== window.top) return;

  /** @type {boolean} master トグル */
  let active = false;
  /** @type {Record<string, boolean>} 個別機能フラグ（定数定義からマージ済み） */
  let features = XCleaner.mergeFeatures({});

  /** SPA 遷移ごとに 1 回だけタブ切替を試すためのキー（現在の pathname + 試行済みフラグ） */
  let tabSwitchPath = null;
  let tabSwitchDone = false;
  /** @type {Element | null} 今のホーム表示で選択を確認した「フォロー中」タブ。遷移直後に残る前ページのタブと区別するため要素で持つ */
  let followingSeen = null;
  /** ホーム以外で見たタブ。URL が /home に変わった直後は前のページのタブが残るので、ホームのタブと区別する */
  const otherPageTabs = new WeakSet();
  /** ホームで確認したタブ（離れた直後に残っていても、他のページのタブとして数えない） */
  const homeTabs = new WeakSet();
  /** パスが変わったことに気づいた時刻 */
  let pathChangedAt = 0;
  /** @type {number | null} 前のページのタブが残ったままのときの再確認用 */
  let staleTabTimer = null;
  /** 前のページのタブと同じ要素を、ホームのタブとして扱うまでの時間（X が要素を使い回した場合の備え） */
  const STALE_TAB_WAIT_MS = 3000;
  /** 利用者が「おすすめ」に戻したか。文書の寿命の間は切り替えない */
  let userChoseForYou = false;
  /** @type {MutationObserver | null} タブ描画待ちの observer（followingTabDefault ON のときだけ張る） */
  let observer = null;
  /** @type {number | null} rAF coalesce 用 */
  let scanRaf = null;
  /** @type {number | null} rAF が発火しない環境（バックグラウンドタブ）用のフォールバックタイマー */
  let scanTimer = null;
  /** バックグラウンドタブでも走査を保証する間隔（youtube-notebooklm.js と同じ理由・同じ値）。 */
  const RESCAN_FALLBACK_MS = 250;

  // master が false ならすべて false 扱い。
  const f = (key) => active && features[key] === true;

  /** 失効した後に残るクラスと監視を、ページへ戻ったときに撤去する。 */
  const syncInvalidationWatch = CleanerCore.watchInvalidation(() => onSettingsChanged());

  // ---------- 状態購読 ----------
  // 設定購読 3 経路 (初期 get / onMessage / onChanged 部分更新) は CleanerCore に集約。
  CleanerCore.subscribe({
    masterKey: StorageKeys.X_CLEANER_ENABLED,
    featuresKey: StorageKeys.X_CLEANER_FEATURES,
    applyAction: Actions.APPLY_X_CLEANER_CS,
    mergeFeatures: (raw) => XCleaner.mergeFeatures(raw),
    onUpdate: (patch) => {
      if ("active" in patch) active = patch.active;
      if ("features" in patch) features = patch.features;
      onSettingsChanged();
    },
  });

  // ---------- 設定変更ディスパッチャ ----------
  function onSettingsChanged() {
    applyBodyClasses();
    syncTabWatcher();
    syncReplyWatcher();
    syncMediaWatcher();
    syncInvalidationWatch(active && Object.values(features).some((on) => on === true));
  }

  /** 各機能フラグに応じて `<html>` にクラスを付け外し。 */
  function applyBodyClasses() {
    // zombie guard (PATTERN SYNC): orphan 化した content script が遅延発火した場合でも
    // body class を確実に剥がして UI を素に戻す保険。
    if (!chrome.runtime?.id) {
      active = false;
    }
    const root = document.documentElement;
    if (!root) return;
    for (const [key, className] of Object.entries(XCleaner.BODY_CLASS)) {
      root.classList.toggle(className, f(key));
    }
  }

  // ---------- followingTabDefault（ホームを「フォロー中」で開く） ----------

  /** 機能 ON のときだけ observer を張り、OFF / orphan で確実に外す。 */
  function syncTabWatcher() {
    if (!f("followingTabDefault") || !chrome.runtime?.id) {
      detachTabWatcher();
      return;
    }
    if (!observer) {
      observer = new MutationObserver(scheduleTabScan);
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    scheduleTabScan();
  }

  function detachTabWatcher() {
    if (scanRaf !== null) {
      cancelAnimationFrame(scanRaf);
      scanRaf = null;
    }
    if (scanTimer !== null) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    if (staleTabTimer !== null) {
      clearTimeout(staleTabTimer);
      staleTabTimer = null;
    }
    try { observer?.disconnect(); } catch { /* 切断済みなら無視 */ }
    observer = null;
    // 監視していない間の選択変更は追えないので、確認済みの状態は持ち越さない。
    followingSeen = null;
  }

  /**
   * MutationObserver の高頻度発火を 1 フレーム 1 回に圧縮する。
   *
   * **rAF だけに頼らない**（実機で確認 / 2026-07-28）: バックグラウンドタブでは
   * `requestAnimationFrame` が発火しないため、別タブで開いた X ではタブ切替が永久に走らなかった。
   * youtube-notebooklm.js と同じく、タイマーを併用して走査を保証する。
   */
  function scheduleTabScan() {
    if (scanRaf === null) {
      scanRaf = requestAnimationFrame(() => {
        scanRaf = null;
        switchToFollowingTab();
      });
    }
    if (scanTimer === null) {
      scanTimer = setTimeout(() => {
        scanTimer = null;
        switchToFollowingTab();
      }, RESCAN_FALLBACK_MS);
    }
  }

  /**
   * ホームで「おすすめ」が選択中なら「フォロー中」タブをクリックする。
   *
   * タブは**位置で特定する**（index 0 = おすすめ / 1 = フォロー中）。ピン留めしたリストは
   * 3 番目以降に並ぶので先頭 2 つの順序は変わらず、ロケールにも依存しない。
   * SPA 遷移で pathname が変わったら試行フラグをリセットし、同じページでは 1 回しか押さない。
   * 同じホーム表示で「フォロー中」の選択を確認した後に「おすすめ」へ変わったら利用者の操作とみなし、
   * 以後は文書の寿命の間切り替えない。ホームを離れて戻ったときの再描画は利用者の操作とみなさない。
   */
  function switchToFollowingTab() {
    if (!chrome.runtime?.id) {
      onSettingsChanged();
      return;
    }
    if (!f("followingTabDefault")) return;

    const path = location.pathname;
    if (path !== tabSwitchPath) {
      tabSwitchPath = path;
      tabSwitchDone = false;
      followingSeen = null;
      pathChangedAt = Date.now();
    }
    if (userChoseForYou) return;

    const tabs = document.querySelectorAll('[role="tablist"] [role="tab"]');
    if (!XCleaner.isHomePath(path)) {
      // 投稿画面（/compose/…）は背後の画面に重なる。直接開くと背後がホームなので、別ページのタブとして数えない。
      // /compose/articles は自分のタブを持つ独立したページなので含めない。
      if (/^\/(?:compose|intent)\/(?:post|tweet)(?:\/|$)/.test(path)) return;
      for (const tab of tabs) if (!homeTabs.has(tab)) otherPageTabs.add(tab);
      return;
    }
    const forYou = tabs[XCleaner.TAB_INDEX.FOR_YOU];
    const following = tabs[XCleaner.TAB_INDEX.FOLLOWING];
    if (!forYou || !following) return;  // まだ描画されていない → 次の走査に任せる
    if (otherPageTabs.has(following)) {
      // 前のページのタブがまだ残っている。押さずに、描き直しを待つ。
      const rest = STALE_TAB_WAIT_MS - (Date.now() - pathChangedAt);
      if (rest > 0) {
        staleTabTimer ??= setTimeout(() => {
          staleTabTimer = null;
          switchToFollowingTab();
        }, rest);
        return;
      }
      otherPageTabs.delete(following);
    }
    homeTabs.add(forYou);
    homeTabs.add(following);

    // すでに「フォロー中」なら何もしない（X は最後に見たタブを覚えているのでこの分岐が普通）
    if (following.getAttribute("aria-selected") === "true") {
      tabSwitchDone = true;
      followingSeen = following;
      return;
    }
    if (forYou.getAttribute("aria-selected") !== "true") return;
    if (followingSeen === following) userChoseForYou = true;
    if (tabSwitchDone || userChoseForYou) return;

    tabSwitchDone = true;  // click 前に立てて、再入で連打しないようにする
    following.click();
  }

  // ---------- hideReplies（投稿の返信を隠す） ----------

  const CELL_SELECTOR = '[data-testid="cellInnerDiv"]';
  /** 表示中の投稿。一覧の投稿は tabindex="0"、開いている投稿だけ "-1" になる */
  const FOCAL_SELECTOR = 'article[data-testid="tweet"][tabindex="-1"]';
  const REPLY_ATTR = "data-cpa-x-reply";
  const REPLY_LIST_ATTR = "data-cpa-x-reply-list";
  const REPLY_HEIGHT_VAR = "--cpa-x-reply-list-height";
  const AVATAR_PREFIX = "UserAvatar-Container-";

  /** @type {MutationObserver | null} */
  let replyObserver = null;
  /** @type {ResizeObserver | null} 残すセルの高さの変化（返信の入力欄が伸びる等）を拾う */
  let replyResizeObserver = null;
  /** @type {number | null} */
  let replyRaf = null;
  /** @type {number | null} rAF が発火しないバックグラウンドタブ用 */
  let replyTimer = null;
  /** @type {WeakMap<Element, {id: string, author: string}>} 一覧 → 表示中の投稿 */
  const replyPosts = new WeakMap();
  /** 大きさを監視中のセル */
  let observedCells = new Set();

  function syncReplyWatcher() {
    if (!f("hideReplies") || !chrome.runtime?.id) {
      detachReplyWatcher();
      return;
    }
    if (!replyObserver) {
      replyObserver = new MutationObserver(scheduleReplyScan);
      replyObserver.observe(document.documentElement, { childList: true, subtree: true });
      replyResizeObserver = new ResizeObserver(scheduleReplyScan);
    }
    scheduleReplyScan();
  }

  function detachReplyWatcher() {
    if (replyRaf !== null) cancelAnimationFrame(replyRaf);
    if (replyTimer !== null) clearTimeout(replyTimer);
    replyRaf = replyTimer = null;
    if (!replyObserver) return;
    replyObserver.disconnect();
    replyResizeObserver.disconnect();
    replyObserver = replyResizeObserver = null;
    observedCells = new Set();
    for (const cell of document.querySelectorAll(`[${REPLY_ATTR}]`)) cell.removeAttribute(REPLY_ATTR);
    for (const list of document.querySelectorAll(`[${REPLY_LIST_ATTR}]`)) clearReplyList(list);
  }

  function scheduleReplyScan() {
    replyRaf ??= requestAnimationFrame(() => {
      replyRaf = null;
      scanReplies();
    });
    replyTimer ??= setTimeout(() => {
      replyTimer = null;
      scanReplies();
    }, RESCAN_FALLBACK_MS);
  }

  function clearReplyList(list) {
    list.removeAttribute(REPLY_LIST_ATTR);
    list.style.removeProperty(REPLY_HEIGHT_VAR);
  }

  function readReplyCell(element) {
    const article = element.querySelector("article");
    const href = article?.querySelector("a:has(time)")?.getAttribute("href") ?? "";
    const avatar = article?.querySelector(`[data-testid^="${AVATAR_PREFIX}"]`)?.getAttribute("data-testid") ?? "";
    return {
      article: article !== null,
      focal: element.querySelector(FOCAL_SELECTOR) !== null,
      id: /\/status\/(\d+)/.exec(href)?.[1] ?? "",
      author: avatar.slice(AVATAR_PREFIX.length).toLowerCase(),
    };
  }

  /** 投稿ページ本体と画像の拡大表示は別々の一覧を持つので、一覧ごとに判定する。 */
  function scanReplies() {
    if (!chrome.runtime?.id) {
      onSettingsChanged();
      return;
    }
    if (!f("hideReplies")) return;

    const lists = new Set();
    for (const cell of document.querySelectorAll(CELL_SELECTOR)) lists.add(cell.parentElement);
    const visibleCells = new Set();
    for (const list of lists) scanReplyList(list, visibleCells);

    for (const cell of observedCells) if (!visibleCells.has(cell)) replyResizeObserver?.unobserve(cell);
    for (const cell of visibleCells) if (!observedCells.has(cell)) replyResizeObserver?.observe(cell);
    observedCells = visibleCells;
  }

  function scanReplyList(list, visibleCells) {
    const elements = [...list.children].filter((child) => child.matches(CELL_SELECTOR));
    const cells = elements.map(readReplyCell);
    const focal = cells.find((cell) => cell.focal);
    if (focal) {
      if (focal.id) replyPosts.set(list, { id: focal.id, author: focal.author });
      else replyPosts.delete(list);
    }
    let post = replyPosts.get(list);
    // 一覧の要素が別の投稿に使い回されたときは、前の投稿の判定を持ち越さない。
    const pathId = /\/status\/(\d+)/.exec(location.pathname)?.[1];
    if (!focal && post && pathId && pathId !== post.id) post = undefined;
    if (!post) {
      for (const element of elements) element.removeAttribute(REPLY_ATTR);
      clearReplyList(list);
      return;
    }

    const states = XCleaner.classifyReplyCells(cells, post);
    let height = 0;
    elements.forEach((element, index) => {
      const state = states[index];
      if (state) {
        if (element.getAttribute(REPLY_ATTR) !== state) element.setAttribute(REPLY_ATTR, state);
      } else {
        element.removeAttribute(REPLY_ATTR);
      }
      if (state === "hide") return;
      visibleCells.add(element);
      const top = Number(/translateY\((-?[\d.]+)px\)/.exec(element.style.transform)?.[1] ?? 0);
      height = Math.max(height, top + element.offsetHeight);
    });
    list.setAttribute(REPLY_LIST_ATTR, "");
    const value = `${Math.ceil(height)}px`;
    if (list.style.getPropertyValue(REPLY_HEIGHT_VAR) !== value) list.style.setProperty(REPLY_HEIGHT_VAR, value);
  }

  // ---------- mediaAspectRatio / mediaExpand（プロフィールのメディア欄） ----------

  /** プロフィールのメディア欄の 1 枚。拡大表示中は URL が変わるので、パスではなく id で見分ける */
  const MEDIA_ITEM_SELECTOR = 'li[id^="verticalGridItem-"][id*="-profile-"]';
  const MEDIA_ATTR = "data-cpa-x-media";
  const MEDIA_ROW_ATTR = "data-cpa-x-media-row";
  const MEDIA_EXPANDED_ATTR = "data-cpa-x-media-expanded";
  /** 足した 2 枚目以降。値は「投稿 ID/番号」 */
  const MEDIA_EXTRA_ATTR = "data-cpa-x-media-extra";
  const MEDIA_RATIO_VAR = "--cpa-x-media-ratio";
  const MEDIA_SHARE_VAR = "--cpa-x-media-share";
  const MEDIA_GAPS_VAR = "--cpa-x-media-gaps";
  const MEDIA_REST_VAR = "--cpa-x-media-rest";
  const MEDIA_CHANNEL = "__cpa_x_media_grid_v1";
  /** 一覧のリンク先。動画から始まる投稿は /video/1 になる */
  const MEDIA_LINK_PATH = /^(\/\w+\/status\/(\d+))\/(?:photo|video)\/(\d+)$/;
  const MEDIA_URL = /^https:\/\/pbs\.twimg\.com\/media\/([\w-]+)\.(jpg|png|webp)$/;
  /** 投稿データが見つからないときに問い合わせ直す上限 */
  const MEDIA_REQUEST_LIMIT = 3;

  /** @type {MutationObserver | null} */
  let mediaObserver = null;
  /** @type {Map<string, number>} 画像の URL（サイズ指定を除く）→ 縦横比。描き直された行を最初から正しい高さにする */
  const mediaRatios = new Map();
  /** @type {Map<string, {n: number, total: number, src: string, ratio: number, alt: string}[]>} 投稿 ID → 写真。描き直された行をすぐ展開する */
  const mediaPhotos = new Map();
  /** @type {Map<string, number>} 投稿 ID → 問い合わせた回数 */
  const mediaRequests = new Map();
  /** 返事待ちの問い合わせ。返事が来るまで次を送らない */
  let mediaRequestId = "";

  const mediaGridOn = () => f("mediaAspectRatio") || f("mediaExpand");

  function syncMediaWatcher() {
    if (!mediaGridOn() || !chrome.runtime?.id) {
      detachMediaWatcher();
      return;
    }
    if (!mediaObserver) {
      // 描画前に高さを決めたいので、フレームやタイマーへ遅らせず、その場で処理する。
      mediaObserver = new MutationObserver(scanMediaGrid);
      mediaObserver.observe(document.documentElement, { childList: true, subtree: true });
      // load / error は伝播しないので capture で受ける。
      document.addEventListener("load", onMediaImageSettled, true);
      document.addEventListener("error", onMediaImageSettled, true);
      window.addEventListener("message", onMediaMessage);
    }
    scanMediaGrid();
  }

  function detachMediaWatcher() {
    if (!mediaObserver) return;
    mediaObserver.disconnect();
    mediaObserver = null;
    mediaRequestId = "";
    mediaRequests.clear();
    document.removeEventListener("load", onMediaImageSettled, true);
    document.removeEventListener("error", onMediaImageSettled, true);
    window.removeEventListener("message", onMediaMessage);
    for (const row of document.querySelectorAll(`[${MEDIA_ROW_ATTR}]`)) collapseMediaRow(row);
  }

  function onMediaImageSettled(event) {
    if (event.target?.closest?.(MEDIA_ITEM_SELECTOR)) scanMediaGrid();
  }

  function clearMediaItem(item) {
    item.removeAttribute(MEDIA_ATTR);
    item.style.removeProperty(MEDIA_RATIO_VAR);
    item.style.removeProperty(MEDIA_SHARE_VAR);
    item.style.removeProperty(MEDIA_GAPS_VAR);
    item.style.removeProperty(MEDIA_REST_VAR);
  }

  /** @returns {number} 幅 / 高さ。まだ分からなければ 0 */
  function readMediaRatio(item) {
    const img = item.querySelector('a img[src^="https://pbs.twimg.com/"]');
    if (!img) return 0;
    const key = img.src.split("?")[0];
    // X は表示幅に合わせて別サイズの画像へ差し替える。端数で縦横比がわずかに変わり、幅の変更と差し替えが
    // 繰り返されないよう、最初に分かった値を使い続ける。
    const known = mediaRatios.get(key);
    if (known) return known;
    if (!img.complete) return 0;
    // 読み込みに失敗した画像は正方形のままにして、同じ行のほかの画像を待たせない。
    if (!(img.naturalWidth > 0 && img.naturalHeight > 0)) return 1;
    const ratio = img.naturalWidth / img.naturalHeight;
    mediaRatios.set(key, ratio);
    return ratio;
  }

  /** 行の高さが変わると、X の仮想リストが後ろの行の位置を自分で直す（実機で確認 / 2026-12-29）。 */
  function scanMediaGrid() {
    if (!chrome.runtime?.id) {
      onSettingsChanged();
      return;
    }
    if (!mediaGridOn()) return;

    const rows = new Map();
    for (const item of document.querySelectorAll(MEDIA_ITEM_SELECTOR)) {
      const items = rows.get(item.parentElement);
      if (items) items.push(item);
      else rows.set(item.parentElement, [item]);
    }
    const unknown = new Set();
    for (const [row, items] of rows) scanMediaRow(row, items, unknown);
    requestMediaPhotos(unknown);
  }

  function scanMediaRow(row, items, unknown) {
    // X は列数を `width: calc(33.3333% - …)` の割合で表す。
    const percent = Number(/([\d.]+)%/.exec(items[0].style.width)?.[1] ?? 100);
    const columns = Math.round(100 / percent);
    const keepRatio = f("mediaAspectRatio");
    const ratios = items.map(keepRatio ? readMediaRatio : () => 1);
    const extras = items.map((item) => (f("mediaExpand") ? extraPhotos(item, unknown) : []));

    const all = items.flatMap((item, index) =>
      [ratios[index], ...extras[index].map((photo) => (keepRatio ? photo.ratio : 1))]);
    const cells = keepRatio || all.length > items.length ? XCleaner.mediaLayout(all, columns) : null;
    if (!cells) {
      if (row.hasAttribute(MEDIA_ROW_ATTR)) collapseMediaRow(row);
      return;
    }
    expandMediaRow(row, items, extras).forEach((cell, index) => placeMediaCell(cell, cells[index]));
  }

  function placeMediaCell(cell, { ratio, share, gaps, rest }) {
    setMediaVar(cell, MEDIA_RATIO_VAR, ratio);
    setMediaVar(cell, MEDIA_SHARE_VAR, share);
    setMediaVar(cell, MEDIA_GAPS_VAR, gaps);
    setMediaVar(cell, MEDIA_REST_VAR, rest);
    if (!cell.hasAttribute(MEDIA_ATTR)) cell.setAttribute(MEDIA_ATTR, "");
  }

  function setMediaVar(item, name, number) {
    const value = number.toFixed(5);
    if (item.style.getPropertyValue(name) !== value) item.style.setProperty(name, value);
  }

  // ---------- mediaExpand（複数枚の投稿を全部並べる） ----------

  /** 1 枚目に続けて並べる写真。データがまだ無い投稿は unknown へ入れ、X の表示のままにする。 */
  function extraPhotos(item, unknown) {
    const link = item.querySelector("a");
    const [, post, id, shown] = MEDIA_LINK_PATH.exec(link?.getAttribute("href") ?? "") ?? [];
    if (!id) return [];
    const photos = mediaPhotos.get(id);
    if (!photos) {
      unknown.add(id);
      return [];
    }
    const rest = photos.filter((photo) => photo.n !== Number(shown));
    if (rest.length === 0 || isMediaCovered(item)) return [];
    return rest.map((photo) => ({ ...photo, id, href: `${post}/photo/${photo.n}` }));
  }

  /**
   * X が閲覧注意などで 1 枚目を隠しているか。隠れている投稿の残りを見せてしまわないよう、展開しない。
   * X は警告付きの画像を、上の枠に filter: blur(30px) を当てるか、img を描かずに隠す。
   */
  function isMediaCovered(item) {
    const img = item.querySelector("a img");
    if (!img) return true;
    for (let node = img; node && node !== item; node = node.parentElement) {
      if (getComputedStyle(node).filter.includes("blur")) return true;
    }
    return false;
  }

  /** 足りない写真を差し込み、行の全部の枠を並び順で返す。並びが同じなら DOM に触らない。 */
  function expandMediaRow(row, items, extras) {
    const current = [...row.querySelectorAll(`[${MEDIA_EXTRA_ATTR}]`)];
    const keyOf = (photo) => `${photo.id}/${photo.n}`;
    const wanted = extras.flat().map(keyOf);
    const children = [...row.children];
    const inPlace = current.length === wanted.length
      && current.every((cell, index) => cell.getAttribute(MEDIA_EXTRA_ATTR) === wanted[index])
      && items.every((item, index) => extras[index].every((photo, offset) =>
        children[children.indexOf(item) + offset + 1]?.getAttribute(MEDIA_EXTRA_ATTR) === keyOf(photo)));
    if (!inPlace) {
      for (const cell of current) cell.remove();
      items.forEach((item, index) => item.after(...extras[index].map((photo) => buildMediaExtra(photo, keyOf(photo)))));
    }
    // 動画が混ざった投稿は全部は並ばないので、複数枚の印を残す。
    items.forEach((item, index) => item.toggleAttribute(MEDIA_EXPANDED_ATTR, extras[index].length > 0 && extras[index].length + 1 === extras[index][0].total));
    if (!row.hasAttribute(MEDIA_ROW_ATTR)) row.setAttribute(MEDIA_ROW_ATTR, "");
    return [...row.children].filter((cell) => items.includes(cell) || cell.hasAttribute(MEDIA_EXTRA_ATTR));
  }

  function collapseMediaRow(row) {
    row.removeAttribute(MEDIA_ROW_ATTR);
    for (const cell of row.querySelectorAll(`[${MEDIA_EXTRA_ATTR}]`)) cell.remove();
    for (const item of row.querySelectorAll(`[${MEDIA_EXPANDED_ATTR}]`)) item.removeAttribute(MEDIA_EXPANDED_ATTR);
    for (const item of row.querySelectorAll(`[${MEDIA_ATTR}]`)) clearMediaItem(item);
  }

  function buildMediaExtra(photo, key) {
    const cell = document.createElement("li");
    cell.setAttribute(MEDIA_EXTRA_ATTR, key);
    const link = document.createElement("a");
    link.href = photo.href;
    const img = document.createElement("img");
    img.alt = photo.alt || `${photo.n}/${photo.total}`;
    // 画像の取得では Cookie とリファラを送らない（docs/privacy-policy.md の例外 1）。src より先に設定する。
    img.crossOrigin = "anonymous";
    img.referrerPolicy = "no-referrer";
    img.src = photo.src;
    link.append(img);
    link.addEventListener("click", openMediaExtra);
    cell.append(link);
    return cell;
  }

  /** ふつうのクリックは X の拡大表示で開く。新しいタブで開く操作などはブラウザに任せる。 */
  function openMediaExtra(event) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !chrome.runtime?.id) return;
    event.preventDefault();
    event.stopPropagation();
    postMediaMessage({ type: "open", path: event.currentTarget.getAttribute("href") });
  }

  function postMediaMessage(message) {
    window.postMessage(JSON.stringify({ channel: MEDIA_CHANNEL, ...message }), location.origin);
  }

  /** 写真の一覧は X が取得済みの投稿データにだけあるので、ページ側の x-media-grid-main.js へ問い合わせる。 */
  function requestMediaPhotos(unknown) {
    if (mediaRequestId) return;
    const ids = [...unknown].filter((id) => (mediaRequests.get(id) ?? 0) < MEDIA_REQUEST_LIMIT).slice(0, 200);
    if (ids.length === 0) return;
    for (const id of ids) mediaRequests.set(id, (mediaRequests.get(id) ?? 0) + 1);
    mediaRequestId = crypto.randomUUID();
    postMediaMessage({ type: "request", id: mediaRequestId, ids });
  }

  function onMediaMessage(event) {
    if (!mediaRequestId || event.source !== window || event.origin !== location.origin || typeof event.data !== "string") return;
    if (!event.data.includes(MEDIA_CHANNEL)) return;
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data?.channel !== MEDIA_CHANNEL || data.type !== "media" || data.id !== mediaRequestId) return;
    mediaRequestId = "";
    for (const [id, photos] of Object.entries(data.media ?? {})) {
      if (mediaRequests.has(id) && Array.isArray(photos)) mediaPhotos.set(id, photos.flatMap(readMediaPhoto));
    }
    scanMediaGrid();
  }

  /** ページから届いた値なので、X の画像の配信元だけを受け付けて URL を組み直す。 */
  function readMediaPhoto(photo) {
    const match = MEDIA_URL.exec(photo?.url);
    if (!match || !Number.isInteger(photo.n) || photo.n < 1) return [];
    const ratio = photo.width > 0 && photo.height > 0 ? photo.width / photo.height : 1;
    return [{
      n: photo.n,
      total: Number(photo.total) || 0,
      src: `https://pbs.twimg.com/media/${match[1]}?format=${match[2]}&name=small`,
      ratio,
      alt: typeof photo.alt === "string" ? photo.alt : "",
    }];
  }

  // SPA 遷移（pushState / popstate）でも走査する。X は history API で画面遷移するため、
  // MutationObserver だけだと「DOM が変わらない遷移」を取りこぼす。
  window.addEventListener("popstate", scheduleTabScan);

  window.addEventListener("pagehide", (ev) => {
    // bfcache 凍結（persisted=true）は observer も凍結されるので温存する。
    if (ev.persisted) return;
    detachTabWatcher();
    detachReplyWatcher();
    detachMediaWatcher();
  });
})();
