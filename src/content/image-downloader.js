"use strict";

/**
 * 画像ダウンロード機能（Instagram / TikTok / X 共通）。
 *
 * 各サイトのコンテンツ画像（動画サムネ / 投稿写真 / コミュニティ投稿等）にホバー時のダウンロード
 * ボタンを overlay 表示する。クリック時は `<a download>` + Blob URL 方式で保存する（`downloads`
 * permission は追加しない）。
 *
 * 機能の有効化条件は **各サイトクリーナーの features.imageDownload が true** であること。
 * サイトクリーナー master OFF 時は機能ごと無効になる。
 *
 * 動作の不変条件:
 *   - X の動画は、投稿者がダウンロードを許可したもの（投稿データの allow_download_status）だけにボタンを付ける。
 *     許可の有無と MP4 の URL は、ページ側リーダー（x-media-grid-main.js）が X の取得済みデータから答える
 *   - top frame 限定（`window === window.top`）。iframe 内 image は対象外
 *   - サイズ閾値 ImageDownloader.MIN_SIZE_PX 未満の画像（avatar / アイコン）は除外
 *   - 非表示画像は除外。X が透明な img の代わりに表示する同一写真の背景画像は対象
 *   - `__cpaImageDownloaderRunning` で同一フレーム二重実行防止
 *   - fetch 先は ImageDownloader.ALLOWED_HOSTS の CDN のみ（任意オリジンへの代理 fetch 防止）
 *   - fetch は `credentials: "omit"` + `redirect: "manual"` + `referrerPolicy: "no-referrer"` で
 *     クロスオリジン認証情報送信を回避する
 */
(function () {
  if (window.__cpaImageDownloaderRunning === true) return;
  window.__cpaImageDownloaderRunning = true;
  if (window !== window.top) return;

  const host = ImageDownloader.detectHost(location);
  if (!host) return;

  /** @readonly host → master / features の storage key 解決テーブル */
  const HOST_CONFIG = {
    instagram: {
      master: StorageKeys.INSTAGRAM_CLEANER_ENABLED,
      features: StorageKeys.INSTAGRAM_CLEANER_FEATURES,
      applyMsg: Actions.APPLY_INSTAGRAM_CLEANER_CS,
    },
    tiktok: {
      master: StorageKeys.TIKTOK_CLEANER_ENABLED,
      features: StorageKeys.TIKTOK_CLEANER_FEATURES,
      applyMsg: Actions.APPLY_TIKTOK_CLEANER_CS,
    },
    x: {
      master: StorageKeys.X_CLEANER_ENABLED,
      features: StorageKeys.X_CLEANER_FEATURES,
      applyMsg: Actions.APPLY_X_CLEANER_CS,
    },
  };
  const cfg = HOST_CONFIG[host];
  if (!cfg) return;

  /** scheduleScan の debounce 時間。SPA で大量 DOM 変更が走るので 200ms に集約。 */
  const SCAN_DEBOUNCE_MS = 200;
  const OBSERVER_OPTIONS = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "srcset", ...(host === ImageDownloader.HOSTS.X ? ["poster", "href", "inert", "data-testid", "role", "style", "class"] : [])],
  };
  /** triggerBlobDownload で `<a>` を DOM から外す前の delay。Chrome がダウンロードを内部キューに
   *  載せるまでの猶予を確保し、`URL.revokeObjectURL` が早すぎて Blob が破棄される race を防ぐ。
   *  低スペック環境や高負荷時の DL 失敗対策。 */
  const BLOB_CLEANUP_DELAY_MS = 200;
  /** 個別 fetch のタイムアウト。CDN 遅延 / ネットワーク不通時にボタンが永久 BUSY になるのを防ぐ。
   *  `AbortSignal.timeout` で打ち切る。画像取得は軽い確認用リクエストより重いので 10 秒を採用。AbortSignal.any は Chrome 116+ サポート、minimum_chrome_version 140 で問題なし。 */
  const FETCH_TIMEOUT_MS = 10_000;

  /** 動画は大きいので全体の時間では打ち切らず、データがこの時間届かないときだけ失敗にする。 */
  const VIDEO_STALL_TIMEOUT_MS = 30_000;
  /** 受信した動画をこの大きさごとに Blob へまとめ、長い動画がページのメモリに溜まり続けないようにする。 */
  const VIDEO_FLUSH_BYTES = 16 * 1024 * 1024;

  /** 取得中の画像の URL。サイトが要素やボタンを作り直しても、同じ画像を二重に保存しない（busy class とは独立）。 */
  const inFlightDownloads = new Set();
  /** 取得中の動画の URL。X は再生中に要素やボタンを作り直すので、要素ではなく動画ごとに管理する。 */
  const inFlightVideos = new Set();

  let active = false;
  let mutationObserver = null;
  let scanScheduled = false;
  /** fetch 群と画像 load 購読を一括解除する AbortController（OFF 時に abort） */
  let abortController = null;
  /** 拡張機能リロード後の orphan content script 検出フラグ。一度 true になったら以後の処理は全て早期 return。 */
  let contextInvalidated = false;
  const syncInvalidationWatch = globalThis.CleanerCore?.watchInvalidation(() => checkContextInvalidated()) ?? (() => {});

  /**
   * 拡張機能がリロードされた直後、古い content script は DOM 上に残り続けるが
   * `chrome.runtime.id` が undefined になる。この状態で `chrome.i18n.getMessage`
   * 等を呼ぶと "Extension context invalidated" で throw する。
   *
   * MutationObserver から `buildButton` → `chrome.i18n.getMessage` が呼ばれる経路で
   * 過去にこのエラーを実機 (TikTok) で確認したため、scheduleScan / scanAllImages の
   * 入口でガードする。判定 true 時は 1 度だけ cleanup を行い、以後の MO callback を
   * no-op 化する。`removeAllOverlays` は chrome API 非依存なので invalidation 後も
   * 安全に呼べる。
   */
  function checkContextInvalidated() {
    if (contextInvalidated) return true;
    try {
      if (!chrome.runtime || !chrome.runtime.id) {
        contextInvalidated = true;
      }
    } catch {
      contextInvalidated = true;
    }
    if (contextInvalidated) {
      if (mutationObserver) {
        try { mutationObserver.disconnect(); } catch {}
        mutationObserver = null;
      }
      if (abortController) {
        try { abortController.abort(); } catch {}
        abortController = null;
      }
      active = false;
      syncInvalidationWatch(false);
      try { removeAllOverlays(); } catch {}
    }
    return contextInvalidated;
  }

  /** X の画像ビューアー（拡大表示）。role=dialog は swipe-to-dismiss の外側にも付く。 */
  const X_SLIDE_SELECTOR = '[data-testid="swipe-to-dismiss"]';
  const X_VIEWER_SELECTOR = `${X_SLIDE_SELECTOR}, [role="dialog"]`;
  /** 拡大表示の左上にある X の「閉じる」（12px から 36px 四方）を避けるための、スライド左上からの距離。 */
  const X_VIEWER_CLOSE_CLEARANCE_PX = 60;

  /**
   * 各 adapter の責務:
   *   - isContentImage(img): コンテンツ画像（動画サムネ / 投稿写真 / コミュニティ投稿）なら true
   *   - resolveMaxResUrl(img): 最大解像度 URL → フォールバック URL の配列を返す（先頭から fetch
   *     して 200 OK を返したもので決定）
   *
   * 共通の前提: src 取得 / data: URI 排除 / サイズ閾値判定は decorateImage 側で済んでいる。
   * adapter は「サイト固有の DOM 構造判定」と「最大解像度 URL 解決」のみ担当する。
   */
  function findXPhotoHost(img) {
    const safeHost = node => {
      const control = node.closest('a, button, [role="button"], [role="link"]');
      const candidate = control ? control.parentElement : node;
      return candidate && !["BODY", "HTML", "MAIN", "ARTICLE"].includes(candidate.tagName)
        && !candidate.closest('a, button, [role="button"], [role="link"], [inert]') ? candidate : null;
    };
    for (let node = img.parentElement, depth = 0; node && depth < 5; node = node.parentElement, depth++) {
      if (["BODY", "HTML", "MAIN", "ARTICLE"].includes(node.tagName)) break;
      if (node.closest("[inert]")) continue;
      if (node.matches('[data-testid="tweetPhoto"], a[href*="/status/"][href*="/photo/"]')
        || node.querySelector(':scope > a[href*="/status/"][href*="/photo/"]')) return safeHost(node);
    }
    if (!img.closest(X_VIEWER_SELECTOR) || img.closest("[inert]")) return null;
    let parent = img.parentElement;
    while (parent && ["A", "SPAN", "PICTURE"].includes(parent.tagName)) parent = parent.parentElement;
    return parent ? safeHost(parent) : null;
  }

  const X_PLAYER_SELECTOR = '[data-testid="videoPlayer"]';
  const X_PAGE_CHANNEL = "__cpa_x_media_grid_v1";
  /** 投稿データがまだ見つからない動画を問い合わせ直す上限。 */
  const X_VIDEO_ASK_LIMIT = 3;
  /** 表紙画像のパス → 保存用 URL（許可されていない動画は空文字）。 */
  const xVideoUrls = new Map();
  const xVideoAsks = new Map();
  let xVideoRequestId = "";

  /** 動画を投稿データと結び付ける、表紙画像のパス（拡張子なし）。 */
  function xPosterPath(player) {
    try {
      const url = new URL(player.querySelector("video")?.poster || player.querySelector("img")?.src);
      return url.hostname === "pbs.twimg.com" ? url.pathname.replace(/\.\w+$/, "") : "";
    } catch { return ""; }
  }

  function findXVideoHost(player) {
    const hostEl = player.closest('[data-testid="tweetPhoto"]') ?? player.parentElement;
    if (!hostEl || ["BODY", "HTML", "MAIN", "ARTICLE"].includes(hostEl.tagName)) return null;
    return hostEl.closest('a, button, [role="button"], [role="link"], [inert]') ? null : hostEl;
  }

  function askXVideos(posters) {
    if (xVideoRequestId) return;
    const asked = [...posters].filter((poster) => (xVideoAsks.get(poster) ?? 0) < X_VIDEO_ASK_LIMIT).slice(0, 20);
    if (!asked.length) return;
    for (const poster of asked) xVideoAsks.set(poster, (xVideoAsks.get(poster) ?? 0) + 1);
    xVideoRequestId = crypto.randomUUID();
    window.postMessage(JSON.stringify({ channel: X_PAGE_CHANNEL, type: "videos-request", id: xVideoRequestId, posters: asked }), location.origin);
  }

  function onXVideoMessage(event) {
    if (!xVideoRequestId || event.source !== window || event.origin !== location.origin || typeof event.data !== "string") return;
    if (!event.data.includes(X_PAGE_CHANNEL)) return;
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data?.channel !== X_PAGE_CHANNEL || data.type !== "videos" || data.id !== xVideoRequestId) return;
    xVideoRequestId = "";
    for (const [poster, url] of Object.entries(data.videos ?? {})) {
      if (xVideoAsks.has(poster)) xVideoUrls.set(poster, ImageDownloader.xVideoUrl(url) ?? "");
    }
    scheduleScan();
  }

  const adapters = {
    instagram: {
      isContentImage(img) {
        if (img.closest('header, [role="banner"]')) return false;
        if (img.previousElementSibling?.tagName === "CANVAS") return false;
        if (img.closest('[role="button"][aria-label*="story" i], [data-testid*="story" i]')) return false;
        if (img.closest("nav, button")) return false;

        const inArticle = img.closest("article");
        const inPostLink = img.closest('a[href*="/p/"], a[href*="/reel/"]');
        const inDialog = img.closest('[role="dialog"]');
        return Boolean(inArticle || inPostLink || inDialog);
      },
      resolveMaxResUrl(img) {
        return collectSrcsetCandidates(img);
      },
    },

    tiktok: {
      isContentImage(img) {
        if (img.closest('[data-e2e*="avatar" i], [class*="DivAvatar"], [class*="Avatar"]')) return false;
        if (img.closest("button, [class*='IconWrapper']")) return false;

        const inModal = img.closest(
          '[class*="DivBrowserModeContainer"], [class*="DivVideoContainer"], [class*="DivPhotoVideoContainer"]'
        );
        const inFeedItem = img.closest('[data-e2e*="feed-item" i], [data-e2e*="user-post-item" i]');
        const inPostLink = img.closest('a[href*="/photo/"], a[href*="/video/"]');
        const inFeedVideo = img.closest('[data-e2e="feed-video"]');
        return Boolean(inModal || inFeedItem || inPostLink || inFeedVideo);
      },
      resolveMaxResUrl(img) {
        return collectSrcsetCandidates(img);
      },
    },
  };

  adapters.x = {
    isContentImage(img) {
      if (img.closest(X_PLAYER_SELECTOR)) return false;
      if (!ImageDownloader.xOriginalUrl(img.currentSrc || img.src)) return false;
      return Boolean(findXPhotoHost(img));
    },
    resolveMaxResUrl(img) {
      const url = ImageDownloader.xOriginalUrl(img.currentSrc || img.src);
      if (!url) return [];
      const candidates = [url];
      for (const format of ["jpg", "png"]) {
        const variant = new URL(url); variant.searchParams.set("format", format);
        if (!candidates.includes(variant.href)) candidates.push(variant.href);
      }
      return candidates;
    },
  };
  const adapter = adapters[host];

  /** 表示サイズ or 自然サイズが閾値を超えるか（width / height のいずれかで判定） */
  function passesSizeThreshold(img) {
    const w = Math.max(img.naturalWidth || 0, img.width || 0, img.clientWidth || 0);
    const h = Math.max(img.naturalHeight || 0, img.height || 0, img.clientHeight || 0);
    return w >= ImageDownloader.MIN_SIZE_PX || h >= ImageDownloader.MIN_SIZE_PX;
  }

  /**
   * `<img srcset>` を解析して最大幅の URL を先頭にした候補配列を返す。
   * srcset 解析失敗時は currentSrc / src を単独で返す。
   */
  function collectSrcsetCandidates(img) {
    const fallback = img.currentSrc || img.src || "";
    const srcset = img.srcset || "";
    if (!srcset) return fallback ? [fallback] : [];

    const parsed = [];
    for (const part of srcset.split(/(?<=\s\d+(?:\.\d+)?[wx])\s*,|,(?=\s)|(?<=\s),/)) {
      const m = part.trim().match(/^(\S+)\s+(\d+(?:\.\d+)?)(w|x)$/);
      if (!m) continue;
      parsed.push({ url: m[1], rank: parseFloat(m[2]) });
    }
    if (!parsed.length) return fallback ? [fallback] : [];
    parsed.sort((a, b) => b.rank - a.rank);

    const urls = parsed.map((p) => p.url);
    if (fallback && !urls.includes(fallback)) urls.push(fallback);
    return urls;
  }

  /**
   * 要素が画面上で実質可視か。computed style の display/visibility/opacity と offsetParent の
   * 両方で判定（display:none の祖先を持つ場合は offsetParent === null になる）。
   */
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const cs = getComputedStyle(el);
    if (el.offsetParent === null && cs.position !== "fixed") return false;
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    if (parseFloat(cs.opacity) === 0) return false;
    return true;
  }

  /** X は表示用の背景画像に透明な img を重ねる。背景も同一写真で可視の場合だけ対象にする。 */
  function hasVisibleXPhotoBackground(img) {
    if (host !== ImageDownloader.HOSTS.X || parseFloat(getComputedStyle(img).opacity) !== 0) return false;
    const photo = img.closest('[data-testid="tweetPhoto"]') || img.parentElement;
    const source = ImageDownloader.xOriginalUrl(img.currentSrc || img.src);
    if (!photo || !source) return false;
    for (let node = img; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden"
        || (node !== img && parseFloat(style.opacity) === 0)) return false;
    }
    return [...photo.children].some(node => {
      if (node === img || !isVisible(node)) return false;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const background = getComputedStyle(node).backgroundImage.match(/^url\(["']?(.*?)["']?\)$/);
      return background && ImageDownloader.xOriginalUrl(background[1]) === source;
    });
  }

  /**
   * `<img>` の overlay host となる祖先を返す。
   *
   * 深さ上限 4 は `<a> > <div> > <div> > <div> > <img>` のような浅い入れ子をカバーする
   * ために設定している。Instagram の投稿画像は概ね 2-3 階層内に `<a>` / `<figure>`
   * / コンテナ DOM があり、この上限で十分。深く辿りすぎると親の親まで巻き込んで他 UI への副作用
   * 範囲が広がるため意図的に浅く制限している。
   *
   * fallback パス（`<a>` / `<figure>` が見つからない場合）では、`hasOverlayingSibling()` で
   * 「兄弟に画像と完全重複する absolute/fixed overlay が居るか」を検査し、いれば host を 1 階層
   * 上げる。これは Instagram のモーダル投稿ビューが
   *   `_aagu > _aagv (img を含む) + DIV (透明クリック overlay, sibling)`
   * という構造を取っており、`_aagv` を host にすると (1) overlay の `:hover` が host に届かず
   * button が opacity:0 のまま、(2) overlay が source order で後の sibling のため z-index 競合で
   * button が裏に隠れる、の二重問題が発生するため。1 階層上げて `_aagu` を host にすれば
   * overlay と button が同じ stacking context の兄弟になり、button の z-index と overlay 内の
   * 子孫 hover の両方が解決する。
   */
  function findHostEl(img) {
    const el = findHostElBase(img);
    return host === ImageDownloader.HOSTS.INSTAGRAM ? liftOutOfAnchor(el) : el;
  }

  /** host が <a> の中（または <a> 自身）なら、その <a> の親を返す。安全な親が無ければ null。 */
  function liftOutOfAnchor(el) {
    if (!el) return null;
    const anchor = el.closest("a");
    if (!anchor) return el;
    const parent = anchor.parentElement;
    if (!parent || parent.tagName === "BODY" || parent.tagName === "HTML") return null;
    return parent;
  }

  function findHostElBase(img) {
    if (host === ImageDownloader.HOSTS.X) {
      return findXPhotoHost(img);
    }
    if (host === ImageDownloader.HOSTS.TIKTOK) {
      let el = img.parentElement;
      while (el && (el.tagName === "A" || el.tagName === "PICTURE" || el.tagName === "SPAN")) {
        el = el.parentElement;
      }
      if (!el || el.tagName === "BODY" || el.tagName === "HTML") return null;
      return el;
    }

    let el = img.parentElement;
    let depth = 0;
    while (el && depth < 4) {
      const tag = el.tagName;
      if (tag === "A" || tag === "FIGURE") return el;
      el = el.parentElement;
      depth++;
    }
    const direct = img.parentElement;
    if (host === ImageDownloader.HOSTS.INSTAGRAM && direct && hasOverlayingSibling(direct)) {
      const grandParent = direct.parentElement;
      if (grandParent) return grandParent;
    }
    return direct;
  }

  /**
   * img → host 要素の cache 付き解決。findHostEl の Instagram 分岐は強制レイアウト /
   * スタイル再計算（hasOverlayingSibling の getBoundingClientRect + 全 sibling getComputedStyle）
   * を伴うため、200ms 周期スイープの「src 未変更」高速パスで毎回再実行しない。
   * cache は「host がまだ document に接続され img を内包している」ときだけ有効とし、
   * DOM 再構築で構造が変わったら自動的に findHostEl 再計算へフォールバックする
   * （contains / isConnected はレイアウト誘発なしの安価な判定）。
   */
  const hostElCache = new WeakMap();
  /** 同じ host に複数画像がある場合も、button の click 対象と表示位置を画像ごとに一致させる。 */
  let overlayByImage = new WeakMap();
  /** DOM から切断された画像の所有 button を次回 scan で撤去するための走査対象。 */
  const decoratedImages = new Set();
  function resolveHostEl(img) {
    if (host === ImageDownloader.HOSTS.X) return findHostEl(img);
    const cached = hostElCache.get(img);
    if (cached && cached.isConnected && cached.contains(img)) return cached;
    const el = findHostEl(img);
    if (el) hostElCache.set(img, el);
    else hostElCache.delete(img);
    return el;
  }

  /**
   * 指定要素に「ほぼ同サイズで重なる absolute/fixed positioned な兄弟」が存在するか判定。
   * Instagram のモーダル投稿ビューが透明クリック overlay を sibling として配置する構造の検出用。
   * 80% 以上の重複面積を「重なっている」と見なす（小さなツールチップ等は誤検出しない）。
   * 呼び出しは findHostEl の `host === "instagram"` 経路に閉じ込めて他サイトへの誤動作を防ぐ。
   */
  function hasOverlayingSibling(el) {
    const parent = el.parentElement;
    if (!parent) return false;
    const elRect = el.getBoundingClientRect();
    if (elRect.width <= 0 || elRect.height <= 0) return false;
    for (const sibling of parent.children) {
      if (sibling === el) continue;
      const cs = getComputedStyle(sibling);
      if (cs.position !== "absolute" && cs.position !== "fixed") continue;
      const sRect = sibling.getBoundingClientRect();
      const overlapW = Math.min(sRect.right, elRect.right) - Math.max(sRect.left, elRect.left);
      const overlapH = Math.min(sRect.bottom, elRect.bottom) - Math.max(sRect.top, elRect.top);
      if (overlapW <= 0 || overlapH <= 0) continue;
      if (overlapW * overlapH >= elRect.width * elRect.height * 0.8) return true;
    }
    return false;
  }

  /**
   * host 要素が既に positioned (relative/absolute/fixed/sticky) かを判定。
   * static のときだけ `__cpa-img-dl-host` クラス (`position: relative`) を付け、それ以外は
   * 既存 position を尊重して `__cpa-img-dl-host-positioned` を当てる（CSS 側で position は
   * 触らず、子の overlay button の絶対配置のみ機能する）。
   *
   * これにより TikTok modal viewer (`DivBrowserModeContainer` 配下の `position: absolute`)
   * のレイアウトを壊さずに button を配置できる。
   */
  function applyHostPositionClass(hostEl) {
    if (
      hostEl.classList.contains(ImageDownloader.HOST_CLASS) ||
      hostEl.classList.contains(ImageDownloader.HOST_POSITIONED_CLASS)
    ) {
      return;
    }
    const pos = getComputedStyle(hostEl).position;
    if (pos === "static" || pos === "" ) {
      hostEl.classList.add(ImageDownloader.HOST_CLASS);
    } else {
      hostEl.classList.add(ImageDownloader.HOST_POSITIONED_CLASS);
    }
  }

  /** ボタンの見た目の状態に対応するクラス（失敗 / 完了）。busy は ImageDownloader.BUSY_CLASS。 */
  const FAILED_CLASS = "__cpa-img-dl-failed";
  const DONE_CLASS = "__cpa-img-dl-done";
  /** <a> の兄弟として挿入したボタンの印。表示条件を <a> の hover / focus に結び付ける（CSS 側）。 */
  const SIBLING_CLASS = "__cpa-img-dl-button-sibling";
  /** 失敗・完了を支援技術へ通知する、視覚的に隠した role=status の領域。 */
  const LIVE_CLASS = "__cpa-img-dl-live";
  /** 失敗 / 完了の見た目を元に戻すまでの時間 */
  const FAILED_RESET_MS = 3000;
  const DONE_RESET_MS = 1500;
  /** alt をラベルへ入れるときの最大文字数 */
  const ALT_LABEL_MAX = 60;

  /** アイコン名 → path 定義。すべて単色（currentColor）。 */
  const ICONS = {
    download: { d: "M12 3a1 1 0 0 1 1 1v9.59l3.3-3.3a1 1 0 1 1 1.4 1.42l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 0 1 1.4-1.42L11 13.59V4a1 1 0 0 1 1-1Zm-7 16a1 1 0 1 1 0 2h14a1 1 0 1 1 0-2H5Z" },
    busy: { d: "M12 3a9 9 0 1 0 9 9h-2.4A6.6 6.6 0 1 1 12 5.4V3Z" },
    failed: { d: "M12 3 22 20.5H2L12 3Zm-1 6.5v5h2v-5h-2Zm0 6.5v2h2v-2h-2Z", evenodd: true },
    done: { d: "M9.2 16.6 5.4 12.8a1 1 0 0 0-1.4 1.4l4.5 4.5a1 1 0 0 0 1.4 0L20 7.2a1 1 0 1 0-1.4-1.4L9.2 16.6Z" },
  };

  function buildIcon(kind = "download") {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", ICONS[kind].d);
    path.setAttribute("fill", "currentColor");
    if (ICONS[kind].evenodd) path.setAttribute("fill-rule", "evenodd");
    svg.appendChild(path);
    return svg;
  }

  function buildDownloadIcon() {
    return buildIcon("download");
  }

  /** ボタン内のアイコンを差し替える */
  function setButtonIcon(btn, kind) {
    const current = btn.children[0];
    if (current) current.remove();
    btn.appendChild(buildIcon(kind));
  }

  /** 失敗・完了の見た目を戻すタイマー（ボタンごとに 1 本だけ持つ） */
  const resetTimers = new WeakMap();

  /** 視覚的に隠した通知領域（無ければ作る）。読み上げのため、文言の差し込みより前に DOM へ置く。 */
  function ensureLiveRegion() {
    let region = document.querySelector(`.${LIVE_CLASS}`);
    if (region) return region;
    region = document.createElement("div");
    region.className = LIVE_CLASS;
    region.setAttribute("role", "status");
    region.setAttribute("aria-live", "polite");
    region.setAttribute("aria-atomic", "true");
    (document.body || document.documentElement).appendChild(region);
    return region;
  }

  let announceTimer;

  /** 失敗を支援技術へ通知し、数秒後に消す。ボタンが画面から外れた後でも伝わるよう、ボタンとは別に扱う。 */
  function announceFailure(text) {
    clearTimeout(announceTimer);
    ensureLiveRegion().textContent = text;
    announceTimer = setTimeout(() => {
      const region = document.querySelector(`.${LIVE_CLASS}`);
      if (region) region.textContent = "";
    }, FAILED_RESET_MS);
  }

  /** 失敗 / 完了を数秒だけボタンに表示し、自動で元に戻す。 */
  function showResult(btn, kind) {
    const previous = resetTimers.get(btn);
    if (previous !== undefined) clearTimeout(previous);
    btn.classList.remove(FAILED_CLASS, DONE_CLASS);
    btn.classList.add(kind === "failed" ? FAILED_CLASS : DONE_CLASS);
    setButtonIcon(btn, kind);
    const timer = setTimeout(() => {
      resetTimers.delete(btn);
      btn.classList.remove(FAILED_CLASS, DONE_CLASS);
      if (btn.isConnected && !btn.classList.contains(ImageDownloader.BUSY_CLASS)) setButtonIcon(btn, "download");
    }, kind === "failed" ? FAILED_RESET_MS : DONE_RESET_MS);
    resetTimers.set(btn, timer);
  }

  /** alt があれば「画像をダウンロード: alt」、無ければ従来の固定ラベル。 */
  function buildLabel(img) {
    const base = chrome.i18n.getMessage("imageDownloadButtonLabel") || "Download image";
    let alt = String((img.getAttribute && img.getAttribute("alt")) || "").replace(/\s+/g, " ").trim();
    if (!alt) return base;
    if (alt.length > ALT_LABEL_MAX) alt = alt.slice(0, ALT_LABEL_MAX).trimEnd() + "…";
    return chrome.i18n.getMessage("imageDownloadButtonNamed", [alt]) || `Download image: ${alt}`;
  }

  /**
   * button の位置を img の `getBoundingClientRect()` に揃える。host (button の親) のサイズが
   * img より大きいケース (TikTok の StyledCover が card 全体サイズで img が中央配置 等) に対応。
   * top / left を「host の左上から img の左上までの offset + INNER_PADDING_PX」で設定する。
   * CSS デフォルト (top:16px; left:16px) を上書きするので transform (hover アニメ) はそのまま機能する。
   *
   * TikTok のフィードカードは右上に photo icon、下部に like count overlay、サムネ全体が SPA の
   * クリックターゲットになっており、UI 要素が画像枠の近くに密集している。Instagram (16px) より
   * 大きめの 24px 余白にして UI 群との干渉を避ける。
   */
  function syncButtonPosition(button, img) {
    const hostEl = button.parentElement;
    if (!hostEl || !hostEl.isConnected) return;
    const hostRect = hostEl.getBoundingClientRect();
    const imgRect = img.getBoundingClientRect();
    if (imgRect.width <= 0 || imgRect.height <= 0) return;

    const padding = host === ImageDownloader.HOSTS.TIKTOK ? 24 : 16;
    let topPadding = padding;
    const slide = host === ImageDownloader.HOSTS.X ? img.closest(X_SLIDE_SELECTOR) : null;
    if (slide) {
      const slideRect = slide.getBoundingClientRect();
      if (imgRect.left - slideRect.left + padding < X_VIEWER_CLOSE_CLEARANCE_PX) {
        topPadding = Math.max(padding, X_VIEWER_CLOSE_CLEARANCE_PX - (imgRect.top - slideRect.top));
      }
    }
    const top = imgRect.top - hostRect.top + topPadding;
    const left = imgRect.left - hostRect.left + padding;
    button.style.top = top + "px";
    button.style.left = left + "px";
    button.style.right = "auto";
  }

  function buildButton(img, isVideo = false) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = ImageDownloader.BUTTON_CLASS;
    const dlLabel = isVideo
      ? chrome.i18n.getMessage("videoDownloadButtonLabel") || "Download video"
      : chrome.i18n.getMessage("imageDownloadButtonLabel") || "Download image";
    btn.setAttribute("aria-label", isVideo ? dlLabel : buildLabel(img));
    btn.title = dlLabel;
    btn.appendChild(buildDownloadIcon());
    ensureLiveRegion();
    btn.addEventListener(
      "click",
      (e) => {
        e.preventDefault();
        e.stopPropagation();
        onDownloadClick(btn, img);
      },
      true
    );
    btn.addEventListener(
      "mousedown",
      (e) => {
        e.preventDefault();
        e.stopPropagation();
      },
      true
    );
    return btn;
  }

  function setBusy(btn, busy) {
    if (busy) btn.classList.add(ImageDownloader.BUSY_CLASS);
    else btn.classList.remove(ImageDownloader.BUSY_CLASS);
    for (const name of ["aria-disabled", "aria-busy"]) {
      if (busy) btn.setAttribute(name, "true");
      else btn.removeAttribute(name);
    }
    if (busy) setButtonIcon(btn, "busy");
  }

  const buttonsWhere = (matches) => [...decoratedImages].map((el) => overlayByImage.get(el))
    .filter((overlay) => overlay && matches(overlay)).map((overlay) => overlay.button);
  const buttonsOfVideo = (videoUrl) => buttonsWhere((overlay) => overlay.videoUrl === videoUrl);
  const buttonsOfImage = (url) => buttonsWhere((overlay) => !overlay.videoUrl && overlay.src === url);

  function startBusy(buttons) {
    for (const button of buttons) {
      clearTimeout(resetTimers.get(button));
      resetTimers.delete(button);
      button.classList.remove(FAILED_CLASS, DONE_CLASS);
      setBusy(button, true);
    }
  }

  function finishBusy(buttons, outcome) {
    for (const button of buttons) {
      setBusy(button, false);
      if (outcome && active) showResult(button, outcome);
      else setButtonIcon(button, "download");
    }
  }

  async function onVideoDownloadClick(player, { videoUrl }) {
    if (!active || inFlightVideos.has(videoUrl)) return;
    if (xVideoUrls.get(xPosterPath(player)) !== videoUrl) {
      scheduleScan();
      return;
    }
    inFlightVideos.add(videoUrl);
    startBusy(buttonsOfVideo(videoUrl));
    const signal = abortController?.signal;
    let outcome = null;
    try {
      const blob = await fetchVideo(videoUrl, signal);
      if (!active || signal?.aborted) return;
      triggerBlobDownload(blob, ImageDownloader.buildFilename(host, blob.type));
      outcome = "done";
    } catch (err) {
      if (signal?.aborted) return;
      console.warn("[Vuora] video download failed:", err);
      outcome = "failed";
    } finally {
      inFlightVideos.delete(videoUrl);
      finishBusy(buttonsOfVideo(videoUrl), outcome);
      if (outcome === "failed" && active) {
        announceFailure(chrome.i18n.getMessage("videoDownloadFailed") || "Couldn't save the video");
      }
    }
  }

  async function onDownloadClick(btn, img) {
    const overlay = overlayByImage.get(img);
    if (overlay?.videoUrl) return onVideoDownloadClick(img, overlay);
    const url = img.currentSrc || img.src;
    if (!active || inFlightDownloads.has(url)) return;
    inFlightDownloads.add(url);
    const targets = () => {
      const buttons = buttonsOfImage(url);
      return buttons.length ? buttons : [btn];
    };
    startBusy(targets());
    let outcome = null;
    const signal = abortController ? abortController.signal : null;
    try {
      const candidates = adapter.resolveMaxResUrl(img);
      if (!candidates.length) throw new Error("no source URL");
      let result = null;
      if (host === ImageDownloader.HOSTS.X) {
        for (const candidate of candidates) {
          result = await fetchFirstAvailable([candidate], signal);
          if (result || !active || signal?.aborted) break;
        }
      } else result = await fetchFirstAvailable(candidates, signal);
      if (!result) throw new Error("all candidates failed");
      if (host === ImageDownloader.HOSTS.X && !/^image\/(jpeg|png|webp)$/i.test(result.blob.type)) throw new Error("not an X image");
      const { type } = result.blob;
      if (type && type !== "application/octet-stream" && !/^image\//i.test(type)) throw new Error("not an image");
      if (!active || (signal && signal.aborted)) return;
      const filename = ImageDownloader.buildFilename(host, result.blob.type);
      triggerBlobDownload(result.blob, filename);
      outcome = "done";
    } catch (err) {
      if (err && err.name === "AbortError") return;
      console.warn("[Vuora] image download failed:", err);
      outcome = "failed";
    } finally {
      inFlightDownloads.delete(url);
      finishBusy(targets(), outcome);
      if (outcome === "failed" && active) {
        announceFailure(chrome.i18n.getMessage("imageDownloadFailed") || "Couldn't save the image");
      }
    }
  }

  /**
   * 候補 URL を順に fetch し、最初に 200 OK を返したもので決定する。
   *
   * セキュリティ要件:
   *   - `credentials: "omit"` でクロスオリジン Cookie 送信を回避（Instagram / TikTok / X の
   *     公開 CDN は認証不要、ブラウザが既に `<img>` をロードできているなら同条件で fetch 可能）
   *   - `redirect: "manual"` で 302 経由の第三者ドメインへの認証情報送信経路を遮断。
   *     opaqueredirect レスポンスは ok が常に false 扱い → 次候補へスキップ
   *   - `referrerPolicy: "no-referrer"` でリファラ送信ゼロ
   *   - hostname を ImageDownloader.ALLOWED_HOSTS で検証 → 各サイトの正規 CDN 以外は弾く
   *     （攻撃者注入 `<img>` 経由の代理 fetch 防止）
   *
   * 優先順位付き並列化 (/rere レビュー C-#4 / C2-001):
   *   - 旧実装は for 逐次 fetch で最悪 N × RTT 直列。srcset が 3〜5 解像度のとき体感 1〜3 秒遅延。
   *   - 全候補を同時発射するが、成功候補より高優先の成否が確定した時点で勝者を返し、
   *     それより低優先の fetch/blob は個別 AbortController で中止する。
   *   - **「最大解像度優先」セマンティクスは維持**: 高優先候補が pending の間は低優先候補が
   *     先に成功しても確定しない。`Promise.any` のような最速応答優先にはしない。
   */
  async function fetchFirstAvailable(urls, signal) {
    const allowed = urls.filter((u) => u && ImageDownloader.isAllowedFetchUrl(host, u));
    if (!allowed.length) return null;
    const controllers = allowed.map(() => new AbortController());
    const states = allowed.map(() => ({ status: "pending", value: null }));

    return new Promise((resolve, reject) => {
      let settled = false;
      const makeAbortError = () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        return err;
      };
      const finish = (value, error = null) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener("abort", onExternalAbort);
        if (error) reject(error);
        else resolve(value);
      };
      const onExternalAbort = () => {
        controllers.forEach((controller) => controller.abort());
        finish(null, makeAbortError());
      };
      const evaluate = () => {
        if (settled) return;
        if (signal?.aborted) {
          onExternalAbort();
          return;
        }

        const firstPossible = states.findIndex((state) => state.status !== "rejected");
        if (firstPossible === -1) {
          finish(null);
          return;
        }

        const firstFulfilled = states.findIndex((state) => state.status === "fulfilled");
        if (firstFulfilled !== -1) {
          for (let i = firstFulfilled + 1; i < controllers.length; i++) controllers[i].abort();
        }
        if (states[firstPossible].status === "fulfilled") {
          finish(states[firstPossible].value);
        }
      };

      if (signal?.aborted) {
        onExternalAbort();
        return;
      }
      if (signal) signal.addEventListener("abort", onExternalAbort, { once: true });

      allowed.forEach((url, index) => {
        const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
        const combinedSignals = [controllers[index].signal, timeoutSignal];
        if (signal) combinedSignals.push(signal);
        fetch(url, {
          credentials: "omit",
          referrerPolicy: "no-referrer",
          redirect: "manual",
          signal: AbortSignal.any(combinedSignals),
        })
          .then(async (res) => {
            if (res.type === "opaqueredirect") throw new Error("opaqueredirect");
            if (!res.ok) throw new Error("not ok: " + res.status);
            const blob = await res.blob();
            if (!blob || blob.size === 0) throw new Error("empty blob");
            states[index] = { status: "fulfilled", value: { blob } };
          })
          .catch(() => {
            states[index] = { status: "rejected", value: null };
          })
          .finally(evaluate);
      });
    });
  }

  /** 許可された動画の MP4 を取得する。送信内容と URL の制限は fetchFirstAvailable と同じ。 */
  async function fetchVideo(url, signal) {
    if (!ImageDownloader.isAllowedFetchUrl(host, url)) throw new Error("not an X video");
    const stall = new AbortController();
    let timer = 0;
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(new Error("stalled")), VIDEO_STALL_TIMEOUT_MS);
    };
    wait();
    try {
      const res = await fetch(url, {
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "manual",
        signal: signal ? AbortSignal.any([stall.signal, signal]) : stall.signal,
      });
      const type = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (!res.ok || type !== "video/mp4") throw new Error("not an X video: " + res.status);
      const parts = [];
      let pending = [];
      let pendingBytes = 0;
      const flush = () => {
        if (pendingBytes) parts.push(new Blob(pending));
        pending = [];
        pendingBytes = 0;
      };
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        wait();
        pending.push(value);
        pendingBytes += value.byteLength;
        if (pendingBytes >= VIDEO_FLUSH_BYTES) flush();
      }
      flush();
      const blob = new Blob(parts, { type });
      if (blob.size === 0) throw new Error("empty blob");
      return blob;
    } finally {
      clearTimeout(timer);
      stall.abort();
    }
  }

  function triggerBlobDownload(blob, filename) {
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(blobUrl);
    }, BLOB_CLEANUP_DELAY_MS);
  }

  /**
   * decorateImage の冒頭で行う共通ガード。
   * 戻り値が文字列なら src（評価成功 = 続行可能 / 古いボタンの撤去判定にも使う）、
   * null なら「処理対象外」（接続切断・data: URI・サイズ未満・非可視）。
   */
  function readImageSrcOrNull(img) {
    if (!img || !img.isConnected) return null;
    const src = img.currentSrc || img.src;
    if (!src || src.startsWith("data:")) return null;
    if (!passesSizeThreshold(img)) return null;
    if (!isVisible(img) && !hasVisibleXPhotoBackground(img)) return null;
    return src;
  }

  function decorateImage(img) {
    const currentSrc = readImageSrcOrNull(img);
    if (!currentSrc) {
      detachOverlayForImage(img);
      return;
    }

    if (!adapter.isContentImage(img)) {
      detachOverlayForImage(img);
      return;
    }

    const overlay = overlayByImage.get(img);
    const lastSrc = overlay?.src ?? img.dataset[ImageDownloader.SCANNED_SRC_DATASET_KEY];

    if (lastSrc === currentSrc) {
      const hostElCached = resolveHostEl(img);
      if (
        hostElCached &&
        overlay &&
        overlay.hostEl === hostElCached &&
        overlay.button.parentElement === hostElCached
      ) {
        applyHostPositionClass(hostElCached);
        syncButtonPosition(overlay.button, img);
        return;
      }
    }

    if (overlay || lastSrc) {
      detachOverlayForImage(img);
    }

    const hostEl = resolveHostEl(img);
    if (!hostEl) return;

    applyHostPositionClass(hostEl);
    const button = buildButton(img);
    if (inFlightDownloads.has(currentSrc)) setBusy(button, true);
    const anchor = host === ImageDownloader.HOSTS.INSTAGRAM ? img.closest("a") : null;
    if (anchor && anchor.parentElement === hostEl) {
      button.classList.add(SIBLING_CLASS);
      anchor.after(button);
    } else {
      hostEl.appendChild(button);
    }
    const nextOverlay = { hostEl, button, src: currentSrc, loadHandler: null };
    overlayByImage.set(img, nextOverlay);
    decoratedImages.add(img);
    syncButtonPosition(button, img);
    if (!img.complete) {
      nextOverlay.loadHandler = () => {
        img.removeEventListener("load", nextOverlay.loadHandler);
        nextOverlay.loadHandler = null;
        if (overlayByImage.get(img) !== nextOverlay || !active || checkContextInvalidated()) return;
        syncButtonPosition(button, img);
      };
      img.addEventListener("load", nextOverlay.loadHandler, { once: true });
    }
    img.dataset[ImageDownloader.SCANNED_SRC_DATASET_KEY] = currentSrc;
  }

  /** X の動画 1 本を評価する。許可の有無がまだ分からなければ、問い合わせる表紙のパスを unknown へ足す。 */
  function decorateXVideo(player, unknown) {
    const poster = xPosterPath(player);
    if (poster && !xVideoUrls.has(poster)) unknown.add(poster);
    const videoUrl = xVideoUrls.get(poster);
    const rect = player.getBoundingClientRect();
    const hostEl = videoUrl && Math.max(rect.width, rect.height) >= ImageDownloader.MIN_SIZE_PX && isVisible(player)
      ? findXVideoHost(player) : null;
    const overlay = overlayByImage.get(player);
    if (overlay && overlay.videoUrl === videoUrl && overlay.hostEl === hostEl && overlay.button.parentElement === hostEl) {
      applyHostPositionClass(hostEl);
      syncButtonPosition(overlay.button, player);
      return;
    }
    detachOverlayForImage(player);
    if (!hostEl) return;
    applyHostPositionClass(hostEl);
    const button = buildButton(player, true);
    if (inFlightVideos.has(videoUrl)) setBusy(button, true);
    hostEl.appendChild(button);
    overlayByImage.set(player, { hostEl, button, src: poster, videoUrl, loadHandler: null });
    decoratedImages.add(player);
    syncButtonPosition(button, player);
  }

  /**
   * 1 つの img に紐づく overlay (host class + button) を撤去する。
   * 同じ hostEl に複数 img があるケースを考慮し、画像ごとの所有 button だけを外す。
   * host class は同じ host に別の所有 button が無いことを確認してから外す。
   */
  function detachOverlayForImage(img) {
    const overlay = overlayByImage.get(img);
    decoratedImages.delete(img);
    if (img.dataset[ImageDownloader.SCANNED_SRC_DATASET_KEY] !== undefined) {
      delete img.dataset[ImageDownloader.SCANNED_SRC_DATASET_KEY];
    }
    if (!overlay) return;
    overlayByImage.delete(img);
    if (overlay.loadHandler) {
      img.removeEventListener("load", overlay.loadHandler);
      overlay.loadHandler = null;
    }
    overlay.button.remove();
    const hostEl = overlay.hostEl;
    const hasAnotherButton = hostEl.querySelector(`:scope > .${ImageDownloader.BUTTON_CLASS}`);
    if (!hasAnotherButton) {
      hostEl.classList.remove(ImageDownloader.HOST_CLASS);
      hostEl.classList.remove(ImageDownloader.HOST_POSITIONED_CLASS);
    }
  }

  function scanAllImages() {
    if (!active) return;
    if (checkContextInvalidated()) return;
    const observer = mutationObserver;
    observer?.disconnect();
    try {
      for (const img of decoratedImages) {
        if (!img.isConnected) detachOverlayForImage(img);
      }
      const imgs = document.querySelectorAll("img");
      for (const img of imgs) {
        decorateImage(img);
      }
      if (host === ImageDownloader.HOSTS.X) {
        const unknown = new Set();
        for (const player of document.querySelectorAll(X_PLAYER_SELECTOR)) decorateXVideo(player, unknown);
        askXVideos(unknown);
      }
    } finally {
      if (active && observer && mutationObserver === observer && !checkContextInvalidated()) {
        observer.observe(document.documentElement, OBSERVER_OPTIONS);
      }
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    if (checkContextInvalidated()) return;
    scanScheduled = true;
    setTimeout(() => {
      scanScheduled = false;
      scanAllImages();
    }, SCAN_DEBOUNCE_MS);
  }

  function removeAllOverlays() {
    for (const img of decoratedImages) {
      const overlay = overlayByImage.get(img);
      if (overlay?.loadHandler) {
        img.removeEventListener("load", overlay.loadHandler);
        overlay.loadHandler = null;
      }
    }
    const sel =
      `.${ImageDownloader.BUTTON_CLASS},.${ImageDownloader.HOST_CLASS},` +
      `.${ImageDownloader.HOST_POSITIONED_CLASS},${ImageDownloader.SCANNED_SRC_ATTR_SELECTOR},.${LIVE_CLASS}`;
    document.querySelectorAll(`:is(${sel})`).forEach((el) => {
      if (el.classList.contains(ImageDownloader.BUTTON_CLASS) || el.classList.contains(LIVE_CLASS)) {
        el.remove();
        return;
      }
      el.classList.remove(ImageDownloader.HOST_CLASS, ImageDownloader.HOST_POSITIONED_CLASS);
      if (el.dataset[ImageDownloader.SCANNED_SRC_DATASET_KEY] !== undefined) {
        delete el.dataset[ImageDownloader.SCANNED_SRC_DATASET_KEY];
      }
    });
    overlayByImage = new WeakMap();
    decoratedImages.clear();
  }

  function startObserver() {
    if (mutationObserver) return;
    abortController = new AbortController();
    document.addEventListener("load", (event) => {
      const img = event.target;
      if (img?.tagName === "IMG" && !overlayByImage.has(img)) scheduleScan();
    }, { capture: true, signal: abortController.signal });
    window.addEventListener("resize", () => scheduleScan(), { signal: abortController.signal });
    if (host === ImageDownloader.HOSTS.X) window.addEventListener("message", onXVideoMessage, { signal: abortController.signal });
    mutationObserver = new MutationObserver(() => scheduleScan());
    mutationObserver.observe(document.documentElement, OBSERVER_OPTIONS);
    scheduleScan();
  }

  function stopObserver() {
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    syncInvalidationWatch(false);
    xVideoRequestId = "";
    xVideoAsks.clear();
    removeAllOverlays();
  }

  function computeActive(stored) {
    if (stored[cfg.master] !== true) return false;
    const features = stored[cfg.features];
    if (!features || typeof features !== "object") return false;
    return features.imageDownload === true;
  }

  function applyState(stored) {
    if (checkContextInvalidated()) return;
    const next = computeActive(stored);
    if (next === active) {
      if (active) scheduleScan();
      return;
    }
    active = next;
    if (active) startObserver();
    else stopObserver();
    syncInvalidationWatch(active);
  }

  let settingsGeneration = 0;
  let currentSettings = {};

  function readSettings(patch = {}) {
    if (checkContextInvalidated()) return;
    const generation = ++settingsGeneration;
    chrome.storage.local.get([cfg.master, cfg.features], (stored) => {
      const error = chrome.runtime.lastError;
      if (generation !== settingsGeneration || checkContextInvalidated() || error) return;
      currentSettings = { ...stored, ...patch };
      applyState(currentSettings);
    });
  }

  removeAllOverlays();

  Promise.resolve(globalThis.Localizer?.ready).catch(() => {}).then(() => readSettings());

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!(cfg.master in changes) && !(cfg.features in changes)) return;
    const masterChange = changes[cfg.master];
    const featuresChange = changes[cfg.features];
    const patch = {};
    if (masterChange) patch[cfg.master] = masterChange.newValue;
    if (featuresChange) patch[cfg.features] = featuresChange.newValue;
    currentSettings = { ...currentSettings, ...patch };
    applyState(currentSettings);
    if (masterChange && featuresChange) {
      ++settingsGeneration;
      return;
    }
    readSettings(patch);
  });

  chrome.runtime.onMessage.addListener((msg, sender, _sendResponse) => {
    if (!SenderCheck.isFromBackground(sender)) return false;
    const action = msg && msg.action;
    if (action !== cfg.applyMsg) return false;
    readSettings();
    return false;
  });

  window.addEventListener("pageshow", (e) => {
    if (e.persisted) readSettings();
  });

  window.addEventListener("pagehide", (e) => {
    if (e.persisted) return;
    stopObserver();
  });
})();
