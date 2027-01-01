"use strict";

/**
 * Instagram クリーナー content script（独自実装）。
 *
 * 設定は `chrome.storage.local` の `instagramCleanerEnabled` (master) と
 * `instagramCleanerFeatures` (オブジェクト) の 2 キーで管理する。
 *
 * 役割:
 *   - master + features に応じて document.documentElement にクラスを付け外しし、CSS 側の表示制御を駆動
 *   - Reels / Explore / Stories の URL を有効時にホームへリダイレクト
 *   - 投稿内 <video> をブロックする際、親 <article> にマーカークラスを付ける
 *   - 投稿内の数値表示ボタン（いいね数等）に hide マーカークラスを付ける
 *
 * 設計方針:
 *   - 隠蔽セレクタは aria-label / href / role / data-pagelet / SVG path data など
 *     Instagram の DOM が公開している意味論的属性のみで構成（難読化 class への依存を排除）
 *   - master OFF 時は observer / interval / 装飾クラスをすべて停止
 *   - 寄付ボタン注入・多言語ローカライズ・フォント変更・グレースケール / 正方形化等は実装しない
 *     （クリーンアップ目的に絞る）
 */

(() => {
  if (window.__cpaInstagramCleanerRunning) return;
  window.__cpaInstagramCleanerRunning = true;
  if (window !== window.top) return;

  /** 件数の表記。桁区切り（1,234）と省略の単位（12K・1.2万）を含む。 */
  const COUNT = String.raw`\d[\d,.]*\s*(?:[kmb]|千|万|億)?`;
  const VIEW_COMMENTS_RE = new RegExp(String.raw`view\s+(?:all\s+)?${COUNT}\s+(?:comment|repl)`, "i");
  const COMMENT_COUNT_RE = new RegExp(String.raw`^${COUNT}\s+comments?$`, "i");
  const REPLIES_JA_RE = new RegExp(String.raw`^返信(?:を表示|を見る|${COUNT}\s*件)`, "i");
  const COMMENT_COUNT_JA_RE = new RegExp(String.raw`^${COUNT}\s*件のコメント`, "i");

  /** @type {boolean} master トグル */
  let active = false;
  /** @type {Record<string, boolean>} 個別機能フラグ（定数定義からマージ済み） */
  let features = InstagramCleaner.mergeFeatures({});

  /** @type {number|null} dirty sweep の debounce タイマー */
  let domSweepTimer = null;
  /** @type {number|null} SPA 取りこぼし防止用の低頻度 fallback タイマー */
  let domSweepFallbackTimer = null;
  /** @type {MutationObserver|null} React DOM 変更を dirty 化する単一 observer */
  let domSweepObserver = null;
  let domSweepDirty = false;
  /** @type {number|null} URL リダイレクト用ポーリングタイマー */
  let urlGuardTimer = null;
  /** blockVideos ON 中だけ登録する再生抑止 listener の状態 */
  let blockVideoPlayListenerActive = false;
  const publicCommentContainers = new Set();

  /** @type {Set<string>} 警告済み機能キー */
  const i18nWarned = new Set();
  const I18N_WATCHDOG_SELECTORS = Object.freeze({
    reels: 'a[href="/reels/"], a[href="/reels"], a[href^="/reels/?"], a[href^="/reels?"], ' +
      'a[href$="/reels/"][role="link"]:not([href^="/explore/"]), [aria-label="Reels"], [aria-label="リール"]',
    explore: 'a[href="/explore/"], a[href="/explore"], a[href^="/explore/?"], a[href^="/explore?"], ' +
      '[aria-label="Explore"], [aria-label="発見"]',
    threads: 'a[href*="threads.net"], a[href*="threads.com"], [aria-label="Threads"], [aria-label="スレッド"]',
  });

  const NOTICE_CLASS = InstagramCleaner.REDIRECT_NOTICE_CLASS;
  const NOTICE_AUTO_CLOSE_MS = 12000;
  /** @type {HTMLElement|null} 表示中のリダイレクト通知 */
  let noticeEl = null;
  let noticeFeature = null;
  /** @type {number|null} 通知の自動クローズタイマー */
  let noticeTimer = null;

  function readSession(key) {
    try { return window.sessionStorage.getItem(key); } catch { return null; }
  }
  function writeSession(key, value) {
    try { window.sessionStorage.setItem(key, value); } catch {}
  }
  function removeSession(key) {
    try { window.sessionStorage.removeItem(key); } catch {}
  }
  /** i18n 文言の取得。取得できない（context 失効・キー未定義）ときは英語の fallback を使う。 */
  function msg(key, fallback, substitution) {
    try {
      return chrome.i18n?.getMessage(key, substitution) || fallback;
    } catch {
      return fallback;
    }
  }
  /** @type {number|null} React 遅延 hydrate を待つ 1.5s 遅延チェック用タイマー */
  let i18nWatchdogTimer = null;

  const f = (key) => active && features[key] === true;

  document
    .querySelectorAll(`.${InstagramCleaner.BLOCKED_NOTE_CLASS}, .${NOTICE_CLASS}`)
    .forEach((el) => el.remove());
  cleanupMarkers();

  CleanerCore.subscribe({
    masterKey: StorageKeys.INSTAGRAM_CLEANER_ENABLED,
    featuresKey: StorageKeys.INSTAGRAM_CLEANER_FEATURES,
    applyAction: Actions.APPLY_INSTAGRAM_CLEANER_CS,
    mergeFeatures: (raw) => InstagramCleaner.mergeFeatures(raw),
    onUpdate: (patch) => {
      if ("active" in patch) active = patch.active;
      if ("features" in patch) features = patch.features;
      onSettingsChanged();
    },
  });

  function onSettingsChanged() {
    applyBodyClasses();
    if (!f("comments")) clearPublicCommentContainers();
    syncBlockVideoPlaybackGuard();
    if (!f("blockVideos")) clearBlockedVideoUi();
    syncRedirectNotice();
    if (active) {
      if (hasSweepFeature()) startDomSweep();
      else stopDomSweep();
      startUrlGuard();
    } else {
      stopDomSweep();
      stopUrlGuard();
      cleanupMarkers();
    }
  }

  /** 各機能フラグに応じて document(.documentElement) にクラスを付け外し。 */
  function applyBodyClasses() {
    const root = document.documentElement;
    if (!root) return;
    for (const [key, className] of Object.entries(InstagramCleaner.BODY_CLASS)) {
      root.classList.toggle(className, f(key));
    }
    syncStoriesAllClass();
    if (i18nWatchdogTimer !== null) {
      clearTimeout(i18nWatchdogTimer);
      i18nWatchdogTimer = null;
    }
    if (!active) return;
    i18nWatchdogTimer = setTimeout(() => {
      i18nWatchdogTimer = null;
      if (active && chrome.runtime?.id) checkI18nWatchdog();
    }, 1500);
  }

  /** @type {string|null} 「今回だけ開く」で開いて見ている機能 */
  let viewingFeature = null;

  /**
   * 今のページが「今回だけ開く」で許可されているか。許可の期限は新しく開くときだけに使い、
   * 見ている途中で切れても、そのページと、そこから開いた投稿・リールを見ている間は閉じない。
   */
  function isOpenAllowed() {
    const path = location.pathname;
    const feature = InstagramCleaner.redirectFeatureForPath(path);
    if (viewingFeature && (!f(viewingFeature) || (feature ? feature !== viewingFeature : !/^\/(?:[\w.]{1,30}\/)?(?:p|reels?|tv)\/[\w-]+/i.test(path)))) {
      viewingFeature = null;
    }
    if (!feature) return false;
    if (f(feature) && InstagramCleaner.isRedirectAllowed(readSession(InstagramCleaner.REDIRECT_ALLOW_KEY), feature, Date.now())) {
      viewingFeature = feature;
    }
    return viewingFeature === feature;
  }

  /** 「今回だけ開く」で許可されたストーリーを表示している間だけ、ストーリーを隠すクラスを外す。 */
  function syncStoriesAllClass() {
    const allowed = isOpenAllowed() && viewingFeature === "storiesAll";
    document.documentElement?.classList.toggle(InstagramCleaner.BODY_CLASS.storiesAll, f("storiesAll") && !allowed);
  }

  /**
   * 機能 ON なのに対応セレクタが DOM に見当たらない場合、Instagram 側の UI 変更で機能が
   * silent failure している可能性を開発者コンソールに 1 度だけ警告する (#10)。
   * 警告は機能キーごとに 1 回限りで、本番ユーザーへの直接通知は出さない。
   */
  function checkI18nWatchdog() {
    if (!active) return;
    if (!document.body || document.body.children.length === 0) return;
    for (const [key, selector] of Object.entries(I18N_WATCHDOG_SELECTORS)) {
      if (i18nWarned.has(key)) continue;
      if (!features[key]) continue;
      if (document.querySelector(selector)) continue;
      i18nWarned.add(key);
      console.warn(
        `[Vuora] Instagram クリーナー: 機能 "${key}" のセレクタ "${selector}" が DOM にマッチしません。Instagram の UI 変更でセレクタが古くなっている可能性があります。`
      );
    }
  }

  const DOM_SWEEP_DEBOUNCE_MS = 300;
  const DOM_SWEEP_FALLBACK_MS = 5000;

  function hasSweepFeature() {
    return f("blockVideos") || f("vanity") || f("comments") || f("msgCounters");
  }

  function markDomSweepDirty() {
    if (!active || !hasSweepFeature()) return;
    domSweepDirty = true;
    if (document.hidden || domSweepTimer !== null) return;
    domSweepTimer = setTimeout(() => {
      domSweepTimer = null;
      if (!domSweepDirty || document.hidden || !active || !hasSweepFeature()) return;
      domSweepDirty = false;
      sweepOnce();
    }, DOM_SWEEP_DEBOUNCE_MS);
  }

  function startDomSweep() {
    if (!domSweepObserver && document.documentElement) {
      domSweepObserver = new MutationObserver(markDomSweepDirty);
      domSweepObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
    if (domSweepFallbackTimer === null) {
      domSweepFallbackTimer = setInterval(markDomSweepDirty, DOM_SWEEP_FALLBACK_MS);
    }
    markDomSweepDirty();
  }

  function stopDomSweep() {
    if (domSweepObserver) {
      domSweepObserver.disconnect();
      domSweepObserver = null;
    }
    if (domSweepTimer !== null) {
      clearTimeout(domSweepTimer);
      domSweepTimer = null;
    }
    if (domSweepFallbackTimer !== null) {
      clearInterval(domSweepFallbackTimer);
      domSweepFallbackTimer = null;
    }
    domSweepDirty = false;
  }

  function sweepOnce() {
    if (!chrome.runtime?.id) {
      deactivateOrphan();
      return;
    }
    if (document.hidden) return;
    if (!hasSweepFeature()) return;
    if (f("blockVideos")) markArticlesContainingVideo();
    if (f("vanity")) markCounterButtons();
    if (f("comments")) markCommentElements();
    if (f("msgCounters")) markMessageBadges();
  }

  /**
   * `<article>` 内の `<video>` を停止し、親 `<article>` にマーカークラスを付与する。
   * 動画自体の隠蔽は CSS 側の `video { display: none }` に任せ、動画の枠には置き換え表示
   * （ラベルと「この動画を再生」ボタン）を挿入する。解除済み（ALLOW クラス付き）の記事は触らない。
   */
  function markArticlesContainingVideo() {
    try {
      document.querySelectorAll("." + InstagramCleaner.BLOCKED_NOTE_CLASS).forEach((note) => {
        if (note.previousElementSibling?.localName !== "video") note.remove();
      });
      document
        .querySelectorAll("article video")
        .forEach((video) => {
          const article = video.closest("article");
          if (article) article.classList.add(InstagramCleaner.ARTICLE_VIDEO_CLASS);
          if (isArticleAllowed(video)) return;
          pauseBlockedVideo(video);
          if (article) ensureBlockedNote(video, article);
        });
    } catch {
    }
  }

  /**
   * 解除した投稿の shortcode を記事に控える属性。再注入後の script も読むので、属性に置く。
   */
  const ALLOWED_POST_ATTRIBUTE = "data-cpa-ig-allowed-post";

  /** 記事の時刻リンクが指す投稿の shortcode。1 つに決まらなければ null。 */
  function postShortcode(article) {
    const found = new Set();
    for (const time of article.querySelectorAll("a[href] time")) {
      const match = (time.closest("a").getAttribute("href") ?? "").match(/^\/(?:[\w.]{1,30}\/)?(?:p|reels?|tv)\/([\w-]+)/i);
      if (match) found.add(match[1]);
    }
    return found.size === 1 ? [...found][0] : null;
  }

  /** 利用者が「この動画を再生」で解除した投稿の動画か。 */
  function isArticleAllowed(video) {
    const article = video.closest("article");
    if (!article?.classList.contains(InstagramCleaner.ARTICLE_ALLOW_CLASS)) return false;
    const allowed = article.getAttribute(ALLOWED_POST_ATTRIBUTE);
    const current = allowed && postShortcode(article);
    if (!current || current === allowed) return true;
    article.classList.remove(InstagramCleaner.ARTICLE_ALLOW_CLASS);
    article.removeAttribute(ALLOWED_POST_ATTRIBUTE);
    return false;
  }

  /** 動画の隣（再生領域のコンテナ内）へ置き換え表示を 1 つだけ挿入する。 */
  function ensureBlockedNote(video, article) {
    if (!video.parentElement) return;
    if (video.nextElementSibling?.classList.contains(InstagramCleaner.BLOCKED_NOTE_CLASS)) return;
    const note = document.createElement("div");
    note.className = InstagramCleaner.BLOCKED_NOTE_CLASS;
    const label = document.createElement("span");
    label.className = InstagramCleaner.BLOCKED_NOTE_CLASS + "-label";
    label.textContent = msg("instagramBlockedLabel", "Video blocked by Vuora");
    const play = document.createElement("button");
    play.setAttribute("type", "button");
    play.className = InstagramCleaner.BLOCKED_NOTE_CLASS + "-btn";
    play.textContent = msg("instagramBlockedPlay", "Play this video");
    play.addEventListener("click", (event) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      const current = note.previousElementSibling;
      allowArticleVideo(article, current?.localName === "video" ? current : video);
    });
    note.append(label, play);
    try {
      const frameHeight = video.parentElement.getBoundingClientRect?.().height;
      if (Number.isFinite(frameHeight) && frameHeight > 200) {
        note.style.minHeight = Math.round(Math.min(frameHeight, 1200)) + "px";
      }
    } catch {
    }
    video.insertAdjacentElement("afterend", note);
  }

  /** その記事だけ動画ブロックを解除し、置き換え表示を外して再生を試みる。 */
  function allowArticleVideo(article, video) {
    article.classList.add(InstagramCleaner.ARTICLE_ALLOW_CLASS);
    const shortcode = postShortcode(article);
    if (shortcode) article.setAttribute(ALLOWED_POST_ATTRIBUTE, shortcode);
    else article.removeAttribute(ALLOWED_POST_ATTRIBUTE);
    article.querySelectorAll("." + InstagramCleaner.BLOCKED_NOTE_CLASS).forEach((note) => note.remove());
    try {
      const played = video.play();
      if (played && typeof played.catch === "function") played.catch(() => {});
    } catch {}
  }

  /** blockVideos が無効になったとき、置き換え表示・解除印・記事マーカーをすべて撤去する。 */
  function clearBlockedVideoUi() {
    try {
      const cls = InstagramCleaner;
      document
        .querySelectorAll(`:is(.${cls.BLOCKED_NOTE_CLASS}, .${cls.ARTICLE_ALLOW_CLASS}, .${cls.ARTICLE_VIDEO_CLASS})`)
        .forEach((el) => {
          if (el.classList.contains(cls.BLOCKED_NOTE_CLASS)) {
            el.remove();
            return;
          }
          el.classList.remove(cls.ARTICLE_ALLOW_CLASS);
          el.removeAttribute(ALLOWED_POST_ATTRIBUTE);
          el.classList.remove(cls.ARTICLE_VIDEO_CLASS);
        });
    } catch {}
  }

  /**
   * DM 入口リンク内の未読数バッジ（数字だけのテキスト）にマーカーを付ける。
   * aria-label の言語に依存しない構造判定。アイコン（svg）を含む親までは広げない。
   */
  function markMessageBadges() {
    try {
      document
        .querySelectorAll('a[href="/direct/inbox/"] *:not(.' + InstagramCleaner.MSG_BADGE_CLASS + ")")
        .forEach((el) => {
          if (el.children.length > 0 || !InstagramCleaner.isMessageBadgeText(el.textContent)) return;
          const link = el.closest("a");
          let target = el;
          const text = el.textContent.trim();
          while (
            target.parentElement && target.parentElement !== link &&
            target.parentElement.textContent.trim() === text && !target.parentElement.querySelector("svg")
          ) target = target.parentElement;
          target.classList.add(InstagramCleaner.MSG_BADGE_CLASS);
        });
    } catch {}
  }

  /** CSS で隠した動画がバックグラウンド再生を続けないよう、blockVideos ON 中は即座に停止する。 */
  function pauseBlockedVideo(video) {
    try {
      video.pause();
    } catch {}
  }

  function onBlockedVideoPlay(event) {
    const video = event.target;
    if (!f("blockVideos") || video?.localName !== "video" || !video.closest("article")) return;
    if (isArticleAllowed(video)) return;
    pauseBlockedVideo(video);
  }

  function syncBlockVideoPlaybackGuard() {
    if (f("blockVideos")) {
      if (!blockVideoPlayListenerActive) {
        document.addEventListener("play", onBlockedVideoPlay, true);
        blockVideoPlayListenerActive = true;
      }
      markArticlesContainingVideo();
      return;
    }
    if (blockVideoPlayListenerActive) {
      document.removeEventListener("play", onBlockedVideoPlay, true);
      blockVideoPlayListenerActive = false;
    }
  }

  /** 投稿本文の時刻を除外し、コメント permalink 内の時刻だけを持つ項目か判定する。 */
  function isConfirmedCommentItem(element) {
    const permalink = element.querySelector('a[href*="/c/"]')?.getAttribute("href") ?? "";
    if (!/^\/(?:p|reels?|tv)\/[^/?#]+\/c\/[^/?#]+/i.test(permalink)) return false;
    const allTimes = element.querySelectorAll("time");
    if (allTimes.length === 0) return false;
    return element.querySelectorAll('a[href*="/c/"] time').length === allTimes.length;
  }

  function getPublicCommentId(element, shortcode) {
    if (!isConfirmedCommentItem(element)) return null;
    const links = element.querySelectorAll('a[href*="/c/"]');
    let commentId = null;
    for (const link of links) {
      const match = (link.getAttribute("href") ?? "").match(/^\/(?:p|reels?|tv)\/([^/?#]+)\/c\/([^/?#]+)\/?(?:[?#].*)?$/i);
      if (match?.[1] !== shortcode || (commentId !== null && commentId !== match[2])) return null;
      commentId = match[2];
    }
    return commentId;
  }

  function isEmptyCommentLoader(element) {
    if (element.textContent.trim() ||
      element.querySelector("a, time, input, textarea, button, img, picture, video, audio, [contenteditable]")) return false;
    let loader = element;
    while (loader.localName === "div") {
      if (loader.getAttribute("data-visualcompletion") === "loading-state" &&
        loader.getAttribute("role") === "progressbar") return true;
      if (loader.children.length !== 1) return false;
      loader = loader.children[0];
    }
    return false;
  }

  function isCommentViewLink(a) {
    if (/^\/(?:[\w.]{1,30}\/)?(?:p|reels?|tv)\/[^/?#]+\/comments\/?$/i.test(a.getAttribute("href") ?? "")) return true;
    if (a.children.length > 3) return false;
    const text = (a.textContent ?? "").trim();
    if (text.length === 0 || text.length > 60) return false;
    return VIEW_COMMENTS_RE.test(text) ||
      COMMENT_COUNT_RE.test(text) ||
      /^see\s+(all|more)\s+comments?/i.test(text) ||
      /^view\s+previous\s+comments?/i.test(text) ||
      /コメント.{0,8}件.{0,8}(見る|表示)/.test(text) ||
      REPLIES_JA_RE.test(text) ||
      COMMENT_COUNT_JA_RE.test(text);
  }

  const isCommentTextarea = (textarea) => /comment|コメント/i.test(
    (textarea.getAttribute("aria-label") ?? "") + " " + (textarea.getAttribute("placeholder") ?? ""));

  /**
   * 要素が別の内容に使い回され、コメントでなくなったものの印を外す。
   * 描画の途中（中身が空）や、コメント以外の項目が加わっただけのリストは隠したままにする。
   */
  function clearStaleCommentMarks() {
    const { COMMENT_VIEW_CLASS, COMMENT_LIST_CLASS, COMMENT_INPUT_CLASS } = InstagramCleaner;
    for (const a of document.querySelectorAll("." + COMMENT_VIEW_CLASS)) {
      if ((a.textContent ?? "").trim() && !isCommentViewLink(a)) a.classList.remove(COMMENT_VIEW_CLASS);
    }
    for (const list of document.querySelectorAll("." + COMMENT_LIST_CLASS)) {
      const items = [...list.children];
      if (items.length > 0 && !items.some((item) => isConfirmedCommentItem(item) || isEmptyCommentLoader(item))) {
        list.classList.remove(COMMENT_LIST_CLASS);
      }
    }
    for (const form of document.querySelectorAll("." + COMMENT_INPUT_CLASS)) {
      if (form.children.length > 0 && ![...form.querySelectorAll("textarea")].some(isCommentTextarea)) {
        form.classList.remove(COMMENT_INPUT_CLASS);
      }
    }
  }

  function clearPublicCommentContainers() {
    for (const container of publicCommentContainers) {
      container.classList.remove(InstagramCleaner.COMMENT_LIST_CLASS);
    }
    publicCommentContainers.clear();
  }

  /**
   * コメント関連要素を JS で識別し、安全な範囲で隠蔽用マーカークラスを付ける。
   *
   * 対象 (4 種):
   *   1. **コメント入力フォーム** — `<textarea>` の aria-label/placeholder に "comment"/"コメント" を含む
   *      要素の親 `<form>`。他要素を巻き込むリスクが低いため form スコープで安全。
   *   2. **「View all N comments」/「N 件のコメントを見る」リンク** — `article` 内の `<a>` で
   *      テキストが英語/日本語の view-all パターンにマッチ。子要素 4+ のコンテナはスキップ。
   *   3. **コメントリスト `<ul>`（ホームフィード用）** — `article` 内の `<ul>` で以下を全て満たす:
   *      - `<li>` の数が 1〜15（それ以上は別種の UL の可能性が高い）
   *      - 80% 以上の `<li>` がユーザープロフィールリンク (`/<username>/`) を含む
   *      - 全 `<li>` がコメント固有の `/p/<shortcode>/c/<comment-id>/` permalink を含む
   *   4. **コメントリストコンテナ（投稿詳細ページ + モーダル — UL/DIV 両対応）** —
   *      `<article>` 不在の `/p/`, `/reel/`, `/tv/` 直接アクセス、およびフィード/プロフィールから
   *      クリックで開く `[role="dialog"]` モーダル表示の両方をカバー。コメントは
   *      `<ul class="_a9z6">`（直系 `<div>`）または `<div>` 直下に並ぶ。コメント入力 textarea
   *      が存在 + モーダル、または投稿詳細 URL の `main[role="main"]` 配下で、子 2〜50 個 /
   *      全子の全 `<time>` がコメント permalink 内にある / 70%+ が `/<username>/` を持つ /
   *      異なる username が 2 種類以上（入力欄のない公開詳細では直系コメントごとに異なる ID）
   *      — を全部満たす最内 container をマーク。
   *
   * 安全策（前回の「投稿本体を巻き込む」事故を防ぐ）:
   *   - 4 はモーダルを優先し、モーダル外では投稿詳細 URL の main だけを走査する
   *   - 入力欄のない公開詳細ページは URL の投稿 shortcode と全コメントの一致を追加確認する。
   *     空の loading 専用子だけを例外にし、プロフィール / DM / 検索結果は走査しない。
   *   - 3 / 4 はコメント permalink を肯定条件にし、投稿本文を含む `_a9z6` は明示除外する
   *   - 4 は **全時刻がコメント permalink 内 + 2 username または公開詳細の一意なコメント ID**を要件にし、
   *     投稿本文 / タグ付けユーザーパネル / liked_by 行 / 単一ユーザー繰り返し UI を除外する
   *   - 4 は article ガードを敢えて持たない（モーダル投稿は `<dialog>` 内の `<article>` で wrap
   *     されるため）。3. と重複マーク発生時は同 class の冪等 add で CSS 効果は同一。
   *   - 既処理は `:not()` で除外して 300ms ごとの再走査コストを削減
   */
  function markCommentElements() {
    try {
      clearPublicCommentContainers();
      clearStaleCommentMarks();
      document.querySelectorAll("textarea[aria-label], textarea[placeholder]").forEach((textarea) => {
        if (!isCommentTextarea(textarea)) return;
        const form = textarea.closest("form");
        if (form && !form.classList.contains(InstagramCleaner.COMMENT_INPUT_CLASS)) {
          form.classList.add(InstagramCleaner.COMMENT_INPUT_CLASS);
        }
      });

      document
        .querySelectorAll("article a:not(." + InstagramCleaner.COMMENT_VIEW_CLASS + ")")
        .forEach((a) => {
          if (isCommentViewLink(a)) a.classList.add(InstagramCleaner.COMMENT_VIEW_CLASS);
        });

      document
        .querySelectorAll("article ul:not(." + InstagramCleaner.COMMENT_LIST_CLASS + ")")
        .forEach((ul) => {
          const items = ul.querySelectorAll(":scope > li");
          if (items.length === 0 || items.length > 15) return;
          let userLinkCount = 0;
          let allConfirmedComments = true;
          for (const li of items) {
            if (!isConfirmedCommentItem(li)) {
              allConfirmedComments = false;
              break;
            }
            const link = li.querySelector("a[href^='/']");
            const href = link?.getAttribute("href") ?? "";
            if (/^\/[\w.]{1,30}\/?($|\?)/.test(href)) {
              userLinkCount++;
            }
          }
          if (
            !ul.classList.contains("_a9z6") &&
            allConfirmedComments &&
            userLinkCount / items.length >= 0.8
          ) {
            ul.classList.add(InstagramCleaner.COMMENT_LIST_CLASS);
          }
        });

      const commentInputSelector =
        'textarea[aria-label*="comment" i], textarea[aria-label*="コメント"], textarea[placeholder*="comment" i], textarea[placeholder*="コメント"]';
      const firstDialog = document.querySelector('[role="dialog"]');
      const dialog = firstDialog?.querySelector(commentInputSelector) ? firstDialog :
        Array.from(document.querySelectorAll('[role="dialog"]')).find((candidate) => candidate.querySelector(commentInputSelector));
      const dialogCommentInput = dialog?.querySelector(commentInputSelector);
      const detailPath = location.pathname.match(/^\/(?:[\w.]{1,30}\/)?(?:p|reels?|tv)\/([\w-]+)\/?$/i);
      const isDetailPath = detailPath || /^\/(?:p|reels?|tv)\/[^/]+(?:\/|$)/i.test(location.pathname);
      const detectionRoot = dialogCommentInput ? dialog : (isDetailPath ? document.querySelector('main[role="main"]') : null);
      const hasCommentInput = dialogCommentInput || detectionRoot?.querySelector(commentInputSelector);
      const publicShortcode = !dialogCommentInput && !hasCommentInput ? detailPath?.[1] : null;
      if (detectionRoot && (hasCommentInput || publicShortcode)) {
        const candidateSelector =
          "ul:not(." + InstagramCleaner.COMMENT_LIST_CLASS + "), div:not(." + InstagramCleaner.COMMENT_LIST_CLASS + ")";
        const matches = [];
        detectionRoot.querySelectorAll(candidateSelector).forEach((container) => {
          const children = container.children;
          const len = children.length;
          if (len < 2 || len > 50) return;
          if (container.classList.contains("_a9z6")) return;
          let userLinkCount = 0;
          let confirmedCommentCount = 0;
          let loaderCount = 0;
          let allChildrenAccounted = true;
          const handles = new Set();
          const publicCommentIds = new Set();
          for (const child of children) {
            if (publicShortcode && isEmptyCommentLoader(child)) {
              loaderCount++;
              continue;
            }
            const link = child.querySelector("a[href^='/']");
            const href = link?.getAttribute("href") ?? "";
            const m = href.match(/^\/([\w.]{1,30})\/?($|\?)/);
            if (m) {
              userLinkCount++;
              handles.add(m[1]);
            }
            let confirmed = false;
            if (publicShortcode) {
              const commentId = getPublicCommentId(child, publicShortcode);
              if (commentId !== null) {
                confirmed = true;
                publicCommentIds.add(commentId);
              }
            } else {
              confirmed = isConfirmedCommentItem(child);
            }
            if (!confirmed) {
              allChildrenAccounted = false;
              break;
            }
            confirmedCommentCount++;
          }
          if (!allChildrenAccounted) return;
          if (
            confirmedCommentCount >= 2 &&
            confirmedCommentCount + loaderCount === len &&
            userLinkCount / (len - loaderCount) >= 0.7 &&
            (publicShortcode ? publicCommentIds.size === confirmedCommentCount : handles.size >= 2)
          ) {
            if (
              container.querySelector("._a9z6") ||
              container.querySelector("article") ||
              container.querySelector("." + InstagramCleaner.COMMENT_LIST_CLASS)
            ) return;
            matches.push(container);
          }
        });
        for (const container of matches) {
          if (matches.some((other) => other !== container && container.contains(other))) continue;
          container.classList.add(InstagramCleaner.COMMENT_LIST_CLASS);
          if (publicShortcode) publicCommentContainers.add(container);
        }
      }
    } catch {
    }
  }

  const counterButtonText = new WeakMap();

  /**
   * 「数値表示」要素にマーカークラス `__cpa-ig-hide-counter` を付ける（CSS 側で `display:none`）。
   *
   * 対象 (2 系統):
   *   1. **フィード `<article>` 内の `<button>`** — いいね数 / 再生回数等。
   *      `^\d` 先頭の純粋な数値テキスト（カンマ・小数点・空白 + 末尾単位 k/M/万/億/千）のみ対象。
   *      「$5」「いいね 1234」等の記号 / ラベル混在ボタンは対象外。
   *   2. **プロフィールヘッダの `<a>` / `<span>`** — 「投稿XXX件」「フォロワーXXX人」「フォロー中XXX人」
   *      および英語版 "N posts" / "N followers" / "N following"。
   *      Instagram が `<a>` の href を空にしたため CSS attribute セレクタが効かず、
   *      テキストパターン + `<header>` スコープで識別する。
   *
   * 安全策:
   *   - スコープを `<article>` または `<header>` 配下に限定して誤マッチを抑制
   *   - `<span>` は直系子 ≤1 に限定して wrapper span を除外
   *   - テキスト長 ≤30 文字に限定
   *   - (1) は文字列が変わっていない確認済みボタンの再判定を省いて 300ms 再走査コストを抑える。
   *     (2) は要素の再利用に追従するため毎回判定する（header 内だけなので軽い）
   */
  function markCounterButtons() {
    try {
      document
        .querySelectorAll("article button")
        .forEach((btn) => {
          const raw = btn.textContent ?? "";
          if (counterButtonText.get(btn) === raw &&
              btn.classList.contains(InstagramCleaner.VANITY_CHECKED_CLASS)) return;
          counterButtonText.set(btn, raw);
          btn.classList.add(InstagramCleaner.VANITY_CHECKED_CLASS);
          const text = raw.trim();
          const isCounter = !!text && text.length <= 30 &&
            /^\d[\d,.\s]*(?:k|m|b|億|万|千|t)?$/i.test(text);
          if (isCounter) btn.classList.add(InstagramCleaner.VANITY_HIDE_CLASS);
          else btn.classList.remove(InstagramCleaner.VANITY_HIDE_CLASS);
        });

      for (const headerEl of document.querySelectorAll("header")) {
        if (headerEl.closest("article")) continue;
        const prefixRe = /^(?:(?:フォロワー|フォロー中|フォロー|投稿)[\s・]*[\d,.]|(?:followers?|following|posts?)[\s・]+\d)/i;
        const suffixRe = /^[\d,.\s]+(?:k|m|b|億|万|千)?(?:\s*(?:件|人)|\s+(?:followers?|following|posts?))$/i;
        const isCounterText = (t) => prefixRe.test(t) || suffixRe.test(t);

        const syncCounterMark = (el, eligible) => {
          const text = (el.textContent ?? "").trim();
          el.classList.toggle(InstagramCleaner.VANITY_HIDE_CLASS, eligible && text.length <= 30 && isCounterText(text));
        };

        headerEl.querySelectorAll("a").forEach((a) => syncCounterMark(a, true));

        headerEl.querySelectorAll("span").forEach((s) => syncCounterMark(s, s.children.length <= 1));
      }
    } catch {}
  }


  function startUrlGuard() {
    if (urlGuardTimer !== null) return;
    checkUrlRedirect();
    if (!active) return;
    urlGuardTimer = setInterval(checkUrlRedirect, 300);
  }

  function stopUrlGuard() {
    if (urlGuardTimer === null) return;
    clearInterval(urlGuardTimer);
    urlGuardTimer = null;
  }

  /** @type {string|null} 直前に判定したパス */
  let guardedPath = null;
  /** @type {number|null} このパスでリダイレクトを発行した時刻 */
  let redirectIssuedAt = null;

  function checkUrlRedirect() {
    if (!chrome.runtime?.id) {
      deactivateOrphan();
      return;
    }
    if (!active) return;
    syncStoriesAllClass();
    if (document.hidden) return;
    const path = location.pathname;
    const now = Date.now();
    if (path !== guardedPath) {
      redirectIssuedAt = guardedPath === null
        ? InstagramCleaner.redirectIssuedTime(readSession(InstagramCleaner.REDIRECT_FLAG_KEY), path, now)
        : null;
      guardedPath = path;
    }
    const feature = InstagramCleaner.redirectFeatureForPath(path);
    if (!feature || !f(feature)) return;
    if (isOpenAllowed()) return;
    if (redirectIssuedAt !== null && now - redirectIssuedAt < InstagramCleaner.REDIRECT_RETRY_MS) return;
    redirectIssuedAt = now;
    writeSession(
      InstagramCleaner.REDIRECT_FLAG_KEY,
      InstagramCleaner.buildRedirectFlag(feature, path, now)
    );
    try {
      window.location.replace("/");
    } catch {
      window.location.href = "/";
    }
  }

  /** 通知を撤去しタイマーを止める（挿入 DOM を残さない）。 */
  function removeRedirectNotice() {
    if (noticeTimer !== null) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    if (noticeEl) {
      try { noticeEl.remove(); } catch {}
      noticeEl = null;
    }
    noticeFeature = null;
  }

  function restartNoticeTimer() {
    if (noticeTimer !== null) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(removeRedirectNotice, NOTICE_AUTO_CLOSE_MS);
  }

  /** 設定変更のたびに呼ぶ。無効なら撤去し、有効で未表示ならホーム着地後の通知を 1 回だけ出す。 */
  function syncRedirectNotice() {
    if (!active || !chrome.runtime?.id || (noticeFeature && !f(noticeFeature))) {
      removeRedirectNotice();
      return;
    }
    if (noticeEl || !document.body) return;
    if (InstagramCleaner.redirectFeatureForPath(location.pathname)) return;
    const flag = InstagramCleaner.parseRedirectFlag(readSession(InstagramCleaner.REDIRECT_FLAG_KEY), Date.now());
    if (!flag || !f(flag.feature)) return;
    removeSession(InstagramCleaner.REDIRECT_FLAG_KEY);
    showRedirectNotice(flag.feature, flag.path);
  }

  function showRedirectNotice(feature, path) {
    const names = {
      reels: msg("instagramRedirectNameReels", "Reels"),
      explore: msg("instagramRedirectNameExplore", "Explore"),
      storiesAll: msg("instagramRedirectNameStories", "Stories"),
    };
    const name = names[feature];
    const root = document.createElement("div");
    root.className = NOTICE_CLASS;
    const status = document.createElement("div");
    status.setAttribute("role", "status");
    status.className = NOTICE_CLASS + "-text";
    status.textContent = msg("instagramRedirectNotice", `Vuora kept ${name} from opening`, name);
    const open = document.createElement("button");
    open.setAttribute("type", "button");
    open.className = NOTICE_CLASS + "-btn";
    open.textContent = msg("instagramRedirectOpenOnce", "Open this time");
    open.addEventListener("click", () => {
      writeSession(
        InstagramCleaner.REDIRECT_ALLOW_KEY,
        InstagramCleaner.addRedirectAllow(readSession(InstagramCleaner.REDIRECT_ALLOW_KEY), feature, Date.now())
      );
      removeRedirectNotice();
      try { window.location.assign(path); } catch {}
    });
    const close = document.createElement("button");
    close.setAttribute("type", "button");
    close.className = NOTICE_CLASS + "-btn";
    close.textContent = msg("instagramRedirectDismiss", "Close");
    close.addEventListener("click", removeRedirectNotice);
    root.addEventListener("mouseenter", () => { if (noticeTimer !== null) { clearTimeout(noticeTimer); noticeTimer = null; } });
    root.addEventListener("focusin", () => { if (noticeTimer !== null) { clearTimeout(noticeTimer); noticeTimer = null; } });
    root.addEventListener("mouseleave", () => { if (!root.matches(":focus-within")) restartNoticeTimer(); });
    root.addEventListener("focusout", (event) => {
      if (!root.contains(event.relatedTarget) && !root.matches(":hover")) restartNoticeTimer();
    });
    root.append(status, open, close);
    document.body.append(root);
    noticeEl = root;
    noticeFeature = feature;
    restartNoticeTimer();
  }

  window.addEventListener("pagehide", removeRedirectNotice);
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    viewingFeature = null;
    checkUrlRedirect();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && active) {
      checkUrlRedirect();
      markDomSweepDirty();
    }
  });

  function deactivateOrphan() {
    active = false;
    features = InstagramCleaner.mergeFeatures({});
    onSettingsChanged();
  }

  function cleanupMarkers() {
    try {
      const markerClasses = [
        InstagramCleaner.ARTICLE_VIDEO_CLASS,
        InstagramCleaner.VANITY_HIDE_CLASS,
        InstagramCleaner.VANITY_CHECKED_CLASS,
        InstagramCleaner.COMMENT_INPUT_CLASS,
        InstagramCleaner.COMMENT_VIEW_CLASS,
        InstagramCleaner.COMMENT_LIST_CLASS,
        InstagramCleaner.MSG_BADGE_CLASS,
      ];
      const selector = ":is(" + markerClasses.map((c) => "." + c).join(",") + ")";
      document.querySelectorAll(selector).forEach((el) => {
        for (const cls of markerClasses) {
          el.classList.remove(cls);
        }
      });
    } catch {}
  }
})();
