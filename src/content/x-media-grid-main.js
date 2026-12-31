// X のプロフィールのメディア欄と、投稿の動画のページ側リーダー（MAIN world）。権限 API・通信・保存を持たない。
//
// なぜ MAIN world か:
//   メディア欄は複数枚の投稿でも 1 枚目しか DOM に描かない。残りの画像の URL と寸法は、X が一覧を表示するために
//   取得済みの投稿データ（React の親要素が持つ Redux store）にだけあり、isolated world からは読めない。
//   画像を押したときの拡大表示も、X 自身の画面遷移（history.push）を呼ばないと、ページ全体の読み直しになる。
//
// 動作（どちらも isolated world からの要求に応じるだけ）:
//   - request（UUID の id と投稿 ID の一覧）→ media（見つかった投稿ごとの写真の URL・寸法・説明文）
//   - videos（UUID の id と、動画の表紙画像のパスの一覧）→ videos（見つかった動画ごとの保存用 URL。投稿者が保存を
//     許可していない動画は空文字）
//   - open（写真ページのパス）→ X の拡大表示を開く。遷移の仕組みが見つからなければ通常のリンクとして開く
(() => {
  "use strict";
  const CHANNEL = "__cpa_x_media_grid_v1";
  if (window.__cpaXMediaGridMainLoaded) return;
  window.__cpaXMediaGridMainLoaded = true;
  if (window !== window.top) return;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const STATUS_ID_RE = /^\d{1,20}$/;
  const PHOTO_PATH_RE = /^\/\w{1,20}\/status\/\d{1,20}\/photo\/\d{1,2}$/;
  const GRID_LINK_SELECTOR = 'li[id^="verticalGridItem-"][id*="-profile-"] a';
  const MAX_IDS = 200;
  const PLAYER_SELECTOR = '[data-testid="videoPlayer"]';
  const POSTER_PATH_RE = /^\/[\w/-]{1,200}$/;
  const MAX_VIDEOS = 20;
  const MAX_DEPTH = 400;

  const str = (value) => (typeof value === "string" ? value : "");

  /** selector の要素から React の親をたどり、pick が値を返した最初のものを返す。 */
  function findInParents(pick, selector = GRID_LINK_SELECTOR) {
    const link = document.querySelector(selector);
    const key = link && Object.keys(link).find((name) => name.startsWith("__reactFiber$"));
    let fiber = key ? link[key] : null;
    for (let depth = 0; fiber && depth < MAX_DEPTH; depth++, fiber = fiber.return) {
      const props = fiber.memoizedProps;
      const found = props && typeof props === "object" ? pick(props) : null;
      if (found) return found;
    }
    return null;
  }

  const pickStore = (props) =>
    [props.store, props.value?.store].find((store) => typeof store?.getState === "function");
  const pickHistory = (props) =>
    (typeof props.history?.push === "function" && typeof props.history.listen === "function" ? props.history : null);

  /** 投稿の写真。n は拡大表示の URL（/photo/N）の番号で、動画と混ざった投稿でも元の並びの位置を使う。 */
  function photosOf(tweet) {
    const media = tweet?.extended_entities?.media;
    if (!Array.isArray(media)) return null;
    return media.flatMap((item, index) => (item?.type === "photo" ? [{
      n: index + 1,
      total: media.length,
      url: str(item.media_url_https),
      width: Number(item.original_info?.width) || 0,
      height: Number(item.original_info?.height) || 0,
      alt: str(item.ext_alt_text),
    }] : []));
  }

  function readMedia(ids) {
    const tweets = findInParents(pickStore)?.getState()?.entities?.tweets?.entities;
    const media = {};
    for (const id of ids) {
      const photos = photosOf(tweets?.[id]);
      if (photos) media[id] = photos;
    }
    return media;
  }

  const posterPath = (url) => {
    try { return new URL(url).pathname.replace(/\.\w+$/, ""); } catch { return ""; }
  };

  /** 投稿者がダウンロードを許可した動画（X のアプリが保存の項目を出す動画）だけ、最も高画質の MP4 の URL を返す。 */
  function downloadUrl(item) {
    if (item.type !== "video" || item.allow_download_status?.allow_download !== true) return "";
    const files = (item.video_info?.variants ?? []).filter((file) => file?.content_type === "video/mp4");
    files.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
    return str(files[0]?.url);
  }

  function readVideos(posters) {
    const tweets = findInParents(pickStore, PLAYER_SELECTOR)?.getState()?.entities?.tweets?.entities ?? {};
    const wanted = new Set(posters);
    const videos = {};
    for (const tweet of Object.values(tweets)) {
      const media = tweet?.extended_entities?.media;
      for (const item of Array.isArray(media) ? media : []) {
        if (item?.type === "photo") continue;
        const poster = posterPath(item?.media_url_https);
        if (!wanted.has(poster)) continue;
        // 同じ表紙で食い違う動画は、どちらの投稿か決められないので保存の対象にしない。
        const url = downloadUrl(item);
        videos[poster] = (videos[poster] ?? url) === url ? url : "";
      }
    }
    return videos;
  }

  function open(path) {
    const history = findInParents(pickHistory);
    if (!history) {
      location.assign(path);
      return;
    }
    history.push(path, { fromApp: true, previousPath: location.pathname + location.search });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin || typeof event.data !== "string" || event.data.length > 8192) return;
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data?.channel !== CHANNEL) return;
    if (data.type === "open") {
      if (typeof data.path === "string" && PHOTO_PATH_RE.test(data.path)) open(data.path);
      return;
    }
    if (data.type === "videos-request" && typeof data.id === "string" && UUID_RE.test(data.id) && Array.isArray(data.posters)) {
      const posters = data.posters.filter((path) => typeof path === "string" && POSTER_PATH_RE.test(path)).slice(0, MAX_VIDEOS);
      let videos = {};
      try { videos = readVideos(posters); } catch { /* X の内部構造が変わったときは、保存ボタンを出さない */ }
      window.postMessage(JSON.stringify({ channel: CHANNEL, type: "videos", id: data.id, videos }), location.origin);
      return;
    }
    if (data.type !== "request" || typeof data.id !== "string" || !UUID_RE.test(data.id) || !Array.isArray(data.ids)) return;
    const ids = data.ids.filter((id) => typeof id === "string" && STATUS_ID_RE.test(id)).slice(0, MAX_IDS);
    let media = {};
    try { media = readMedia(ids); } catch { /* X の内部構造が変わったときは、展開せず X の表示のままにする */ }
    window.postMessage(JSON.stringify({ channel: CHANNEL, type: "media", id: data.id, media }), location.origin);
  });
})();
