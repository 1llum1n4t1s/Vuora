"use strict";

/**
 * Google フォトの整理画面（重複した写真・動画の検出・期間を指定したまとめ削除）content script。
 *
 * 設計判断:
 *   - master トグル googlePhotosCleanupEnabled で制御（オプトイン・デフォルト OFF）。
 *     ON の間は右下に「写真を整理」ボタンだけを置き、ボタンを押すまで通信しない。
 *   - 判定の規則は google-photos-core.js、通信は google-photos-api.js。このファイルは画面と進行だけを持つ。
 *   - 削除はすべて Google フォトのゴミ箱への移動。確認画面を必ず挟み、移した直後は元に戻せる。
 *   - 一覧・選択・取り消し用の情報はこのページのメモリだけに置き、保存しない。指紋だけは次の検索のため
 *     google-photos-cache.js が端末内へ保存し、OFF にすると消す。
 *   - OFF・拡張機能の更新（context 失効）では、進行中の処理を止めて注入物をすべて外す。
 *     送信済みの 1 回分（最大 500 件）の移動だけは取り消せないため、その次から始めない。
 */
(() => {
  if (window.__cpaGooglePhotosCleanupRunning) return;
  window.__cpaGooglePhotosCleanupRunning = true;
  if (window !== window.top) return;

  const Core = globalThis.__cpaGooglePhotos;
  const Api = globalThis.__cpaGooglePhotosApi;
  const Cache = globalThis.__cpaGooglePhotosCache;
  const Viewer = globalThis.__cpaGooglePhotosViewer;
  /** 指紋をまとめて保存する枚数。 */
  const SAVE_BATCH = 500;
  /** 1 枚も読めないまま、この枚数を失敗したら検索を止める。 */
  const MAX_FAILURES = 200;
  const ROOT = "__cpa-gphotos";
  const GROUPS_PER_PAGE = 30;
  const SAMPLE_COUNT = 12;
  /** 1 枚に対して覚える似た相手の上限（同じ画像が大量にあるときのメモリの歯止め）。超えた分は組を作るときに引き直す。 */
  const MAX_NEIGHBOURS = 100;
  /** 読み込んだ一覧を使い回す時間と、その一覧にもとづく削除を認める時間。 */
  const REUSE_MS = 5 * 60 * 1000;
  const STALE_MS = 30 * 60 * 1000;
  /** 移動・復元の 1 回分がこれより長く返らなければ、待っていることを知らせる。 */
  const SLOW_MS = 8000;
  const MIN_BATCH = 10;
  /** 画面が替わってから、写真を動かすボタンのクリックを受けない時間。OS の二度押しの判定（500ms 前後）より長くする。 */
  const GUARD_MS = 700;
  /** 進み具合を読み上げへ伝える間隔（段階が変わったときは待たない）。 */
  const SPEAK_MS = 20000;
  /** 期間の確認で、1 か月ぶんを 1 度に並べる枚数。 */
  const TILES_PER_PAGE = 120;
  /** 復元の 1 回分。一部だけ処理されると残りがゴミ箱に残って消えるので、多くまとめられると確かめるまで控えめにする。 */
  const UNDO_BATCH = 100;

  let enabled = false;
  let timer = 0;
  /** @type {HTMLButtonElement|null} */
  let launcher = null;
  /** 同梱書体の宣言（ON の間だけ置く）。 */
  let fonts = null;
  /** @type {HTMLDialogElement|null} */
  let dialog = null;
  /** 見出しと、いつも見えていてほしい道具を置く欄（body だけがスクロールする）。 */
  let head = null;
  let body = null;
  let live = null;
  /** 画面の下に固定する操作の欄。スクロールする範囲の外なので、フォーカス中の部品に重ならない。 */
  let foot = null;
  /** 今の画面の見出し。 */
  let heading = null;
  /** 拡大表示の間だけ、キー操作を受け取る先。 */
  let viewer = null;
  /** Esc で 1 段戻る先（最初の画面では null で、Esc は画面を閉じる）。 */
  let goBack = null;
  /** 今の画面を出した時刻。 */
  let shownAt = 0;
  /** 直前の重複検索の結果（次の検索か OFF まで残す）。 */
  let results = null;
  /** 読み取り中の処理（閉じる・戻る・OFF で中止する）。 */
  let job = null;
  /** 直前に移したもの。このページにいる間は、最初の画面と一覧からも元に戻せる。 */
  let lastMove = null;
  /** 移動したものの容量（dedupKey → 空く容量）。結果の画面に出す。 */
  const sizes = new Map();
  /** 移動・復元の実行中（この間は閉じない）。 */
  let mutation = null;
  /** @type {{items: object[], skipped: number, short: number, loadedAt: number}|null} */
  let library = null;
  /** 読み込んだ一覧を使い回せるか。ページから離れた・画面を閉じた後は、お気に入りなどが変わっていることがある。 */
  let reusable = false;
  /** mediaKey → 指紋（null は比べられない画像）。同じページにいる間だけ使い回す。 */
  const prints = new Map();
  /** mediaKey → 指紋を作ったサムネイルの URL。編集で URL が変わったら作り直す。 */
  const sources = new Map();
  /** 期間の確認で、対象から外したもの。条件を変えて確認し直しても外したままにするため、読み直しても変わらない dedupKey で覚える。 */
  const excluded = new Set();
  const rangeForm = { from: "", to: "", kind: "all", keepFavorites: true, keepAlbums: true };

  /** 文言を引く。置換は $1・$2。 */
  function msg(key, fallback, ...values) {
    const subs = values.map(String);
    return ScanRunner.safeMsg(key, fallback.replace(/\$(\d)/g, (_, n) => subs[n - 1] ?? ""), subs);
  }
  /** 日付・数字の書式も、文言と同じ表示言語にそろえる。 */
  const locale = () => uiLanguage() || undefined;
  const count = (value) => value.toLocaleString(locale());
  const bytes = (value) => Core.formatBytes(value, locale());
  const day = (value) => new Date(value).toLocaleDateString(locale(), { dateStyle: "medium" });

  /** 起動ボタン・画面・popup で同じ名前を使う。 */
  const appName = () => msg("gphotosLauncher", "Clean up photos");

  // ---------- 部品 ----------

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (name === "class") node.className = value;
      else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else if (name in node && typeof value !== "string") node[name] = value;
      else node.setAttribute(name, value);
    }
    node.append(...children.filter((child) => child != null));
    return node;
  }

  const cls = (...names) => names.map((name) => ROOT + "__" + name).join(" ");
  const button = (label, onclick, kind = "plain", props = {}) =>
    el("button", { type: "button", class: cls("btn", "btn--" + kind), onclick, ...props }, label);
  /** 新しいタブで開く先（見た目はボタン）。行き先は印と読み上げ名の両方で伝え、about は対象のファイル名など。 */
  const linkButton = (label, href, about = "") => {
    const node = el("a", { class: cls("btn", "btn--plain"), href, target: "_blank", rel: "noopener" });
    setLink(node, label, about);
    return node;
  };
  function setLink(node, label, about = "") {
    node.replaceChildren(label, icon("external"));
    node.setAttribute("aria-label", label + about + " (" + msg("gphotosNewTab", "opens in a new tab") + ")");
  }
  /** 折りたためる使い方。文言は 1 行が 1 項目。 */
  const helpBox = (value, props = {}) => el("details", { class: cls("panel", "help"), ...props },
    el("summary", {}, msg("gphotosHelp", "How to use")), el("ul", {}, ...value.split("\n").map((line) => el("li", {}, line))));
  const para = (value, name = "text") => el("p", { class: cls(name) }, value);
  const actions = (...nodes) => el("div", { class: cls("actions") }, ...nodes);
  const photoUrl = (item) => accountUrl("/photo/" + encodeURIComponent(item.mediaKey));
  const accountUrl = (path) => location.origin + Core.accountPrefix(location.pathname) + path;

  /** 表示言語。ページの言語と違うことがあり、漢字の字形と書体の選択に使う。 */
  const uiLanguage = () => chrome.i18n?.getUILanguage() ?? "";

  /** popup と同じ書体。相対パスはページの URL に対して解決されるため、CSS ファイルではなくここで宣言する。 */
  const fontFaces = () => [["Regular", 400], ["SemiBold", 600]].map(([file, weight]) =>
    `@font-face { font-family: "${ROOT}-plex"; src: url("${chrome.runtime.getURL("src/popup/fonts/IBMPlexSansJP-" + file + ".woff2")}") format("woff2"); font-weight: ${weight}; font-display: swap; }`).join("\n");

  /** 線だけのアイコン（16×16）。意味は文字か aria-label で伝える。 */
  const ICONS = {
    check: "M3 8.5 6.5 12 13 4.5", close: "M4 4l8 8M12 4l-8 8", minus: "M3 8h10", plus: "M3 8h10M8 3v10",
    left: "M10 3 5 8l5 5", right: "M6 3l5 5-5 5", up: "M3 10l5-5 5 5", down: "M3 6l5 5 5-5",
    external: "M7 4H3.5v8.5H12V9M9.5 3H13v3.5M13 3 7.5 8.5",
    swap: "M3 5h10M10 2l3 3-3 3M13 11H3M6 8l-3 3 3 3",
  };
  function icon(name) {
    const make = (tag, props) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(props)) node.setAttribute(key, value);
      return node;
    };
    const node = make("svg", { class: cls("icon"), viewBox: "0 0 16 16", "aria-hidden": "true" });
    node.append(make("path", { d: ICONS[name] }));
    return node;
  }
  const iconButton = (name, label, onclick, kind = "icon") => button(icon(name), onclick, kind, { "aria-label": label, title: label });
  const switchRow = (label, checked, onchange) => el("label", { class: cls("check") }, label, el("span", { class: cls("switch") },
    el("input", { type: "checkbox", role: "switch", checked, onchange: (event) => onchange(event.target.checked) }), el("span")));
  /** 選択の印。文字だけ・色だけに頼らず、チェックの有無でも示す。 */
  function stateMark() {
    const label = el("span");
    const node = el("span", { class: cls("state") }, el("span", { class: cls("mark") }, icon("check")), label);
    return { node, set: (on) => { label.textContent = on ? msg("gphotosStateDelete", "To be moved") : msg("gphotosStateKeep", "Will be kept"); } };
  }

  /** 戻る先と、その行き先を書いたボタン。 */
  const toHome = () => ({ label: msg("gphotosToHome", "Back to start"), go: showHome });
  const toRange = () => ({ label: msg("gphotosToRange", "Back to the dates"), go: showRange });
  const toResults = (go) => ({ label: msg("gphotosBackToResults", "Back to results"), go });
  /** 二度押しの 2 回目が、替わったばかりの画面の同じ位置にあるボタンを押さないようにする（キー操作と読み上げの操作は detail が 0）。 */
  const guarded = (task) => (event) => { if (!(event?.detail > 0 && event.timeStamp - shownAt < GUARD_MS)) task(); };
  const backButton = (back, kind) => button(back.label, () => back.go(), kind);

  function announce(value) {
    if (live) live.textContent = value;
  }

  /**
   * 画面を差し替え、フォーカスを見出しへ移して読み上げの位置を先頭に戻す。
   * screen は広く使う画面の名前（CSS 用）、back は Esc で戻る先、tools・footer は上と下に固定する部品。
   */
  function show(title, nodes, { screen = "", back = null, tools = [], footer = [] } = {}) {
    if (!dialog) return;
    viewer = null;
    goBack = back?.go ?? null;
    shownAt = performance.now();
    dialog.dataset.screen = screen;
    heading = el("h1", { class: cls("title"), id: ROOT + "-title", tabindex: "-1" }, title);
    announce("");
    head.replaceChildren(heading, ...tools);
    body.replaceChildren(...nodes.filter(Boolean));
    foot.replaceChildren(...footer);
    foot.hidden = footer.length === 0;
    body.scrollTop = 0;
    heading.focus();
  }

  // ---------- 開閉 ----------

  function openDialog() {
    if (dialog || !enabled) return;
    head = el("div", { class: cls("head") });
    body = el("div", { class: cls("body") });
    foot = el("div", { class: cls("footer") });
    live = el("p", { class: cls("live"), role: "status" });
    dialog = el("dialog", { class: ROOT, lang: uiLanguage(), "aria-labelledby": ROOT + "-title" },
      iconButton("close", msg("gphotosClose", "Close"), requestClose, "close"), head, body, live, foot);
    dialog.addEventListener("cancel", (event) => {
      if (!mutation && !goBack) return;
      event.preventDefault();
      if (mutation) requestClose(); else goBack();
    });
    dialog.addEventListener("close", destroyDialog);
    document.body.append(dialog);
    dialog.showModal();
    // OFF → ON の直後など、前の送信がまだ終わっていないとき。終わると結果の画面に替わる。
    if (mutation) show(appName(), [para(msg("gphotosBusy", "Please wait until the current step finishes."))]);
    else showHome();
  }

  function requestClose() {
    if (mutation) announce(msg("gphotosBusy", "Please wait until the current step finishes."));
    else dialog?.close();
  }

  function destroyDialog() {
    job?.abort();
    job = null;
    reusable = false;
    dialog?.remove();
    dialog = null;
    head = null;
    body = null;
    live = null;
    foot = null;
    heading = null;
    viewer = null;
    goBack = null;
  }

  /**
   * 画面を開いている間、Google フォト側のショートカット（# で削除など）が裏で動くのを防ぐ。
   * Esc は 1 段だけ戻し、移動・復元の実行中は止める（cancel の取り消しだけでは、2 回目の Esc で閉じてしまう）。
   */
  function guardKeys(event) {
    if (!dialog?.open) return;
    event.stopImmediatePropagation();
    if (event.key === "Escape") {
      // 押し続けた Esc で、1 段戻った後にさらに戻ったり、画面まで閉じたりしないようにする。
      if (mutation || goBack || event.repeat) event.preventDefault();
      if (event.type !== "keydown") return;
      if (mutation) requestClose(); else if (!event.repeat) goBack?.();
    } else if (event.type === "keydown") viewer?.onKey(event);
  }

  // ---------- 進行 ----------

  /** 読み取りの処理を 1 つだけ走らせる。中止は静かに終わり、失敗は理由と再試行を出す。 */
  async function runJob(task, retry, back) {
    job?.abort();
    const current = new AbortController();
    job = current;
    try {
      await task(current.signal);
    } catch (error) {
      if (!current.signal.aborted && job === current) showError(error, retry, back);
    } finally {
      if (job === current) job = null;
    }
  }

  /** 見た目の進み具合は細かく変わるので、読み上げへは段階の変わり目と一定の間隔だけで伝える。 */
  function createSpeaker() {
    const node = el("p", { class: cls("spoken"), role: "status" });
    let stage = null;
    let spokenAt = 0;
    const say = (value) => {
      const kind = value.replace(/[\d.,\s]+/g, "");
      const now = performance.now();
      if (kind === stage && now - spokenAt < SPEAK_MS) return;
      stage = kind;
      spokenAt = now;
      node.textContent = value;
    };
    return { node, say };
  }

  function showProgress(title, back = toHome(), note = "") {
    const label = para("", "progress-label");
    const speaker = createSpeaker();
    const bar = el("progress", { class: cls("progress"), "aria-labelledby": ROOT + "-title" });
    const cancel = { go: () => { job?.abort(); back.go(); } };
    show(title, [label, speaker.node, bar, note ? para(note) : null, actions(button(msg("gphotosCancel", "Cancel"), cancel.go))], { back: cancel });
    return (value, done, total) => {
      label.textContent = value;
      speaker.say(value);
      if (total > 0) { bar.max = total; bar.value = done; } else bar.removeAttribute("value");
    };
  }

  /** 長い計算の途中で画面へ処理を返す。 */
  async function pause() {
    if (globalThis.scheduler?.yield) await scheduler.yield();
    else await new Promise((resolve) => { setTimeout(resolve, 0); });
  }

  /** 同時に進む作業の進み具合を、作業ごとに 1 行ずつ出す。棒は、総数の決まった作業のものだけを使う。 */
  function splitReport(report) {
    const lines = [];
    return (index) => (value, done, total) => {
      lines[index] = value;
      report(lines.filter(Boolean).join("\n"), done, total);
    };
  }

  /**
   * 一覧とアルバムを同時に読む。片方が失敗したら、もう片方も止める。
   * onPage は読めた分から順に受け取る（使い回すときは呼ばない）。
   */
  async function loadLibrary(signal, report, onPage = () => {}) {
    if (library && reusable && Date.now() - library.loadedAt < REUSE_MS) return library;
    // 読み直しが中止・失敗したとき、次の検索で古い一覧に戻らないようにする。
    library = null;
    reusable = true;
    const loadedAt = Date.now();
    const both = new AbortController();
    const linked = AbortSignal.any([signal, both.signal]);
    try {
      const [{ items: rows, skipped }, { keys: albumKeys, short }] = await Promise.all([
        Api.listLibrary(linked, (n, page) => {
          report(0)(msg("gphotosStepList", "Reading your library: $1 items", count(n)));
          onPage(page);
        }),
        Api.listAlbumKeys(linked, (n, total) =>
          report(1)(msg("gphotosStepAlbums", "Checking albums: $1 / $2", count(n), count(total)))),
      ]);
      signal.throwIfAborted();
      library = { items: Core.mergeLibrary(rows, albumKeys), skipped, short, loadedAt };
      return library;
    } catch (error) {
      both.abort();
      throw error;
    }
  }

  /** 一覧やアルバムを読み切れなかったときの警告。 */
  const readNotes = ({ skipped, short }) => [
    skipped > 0 ? para(msg("gphotosSkipped", "Items that couldn't be read and are not included: $1", count(skipped)), "warning") : null,
    short > 0 ? para(msg("gphotosAlbumsShort", "Albums with items that couldn't be checked: $1. Those items may be treated as not in an album.", count(short)), "warning") : null,
  ];

  // ---------- ホーム ----------

  function showHome() {
    if (mutation) return;
    job?.abort();
    const current = new AbortController();
    job = current;
    const storage = para("", "storage");
    show(appName(), [
      para(msg("gphotosIntro", "Items are moved to the Google Photos trash only after you confirm. Vuora does not save or send your photos or videos. Only small data for comparison is kept on this device, and it is erased when you turn this feature off.")),
      storage,
      actions(
        button(msg("gphotosFindDuplicates", "Find duplicates"), startScan, "primary"),
        button(msg("gphotosBulkDelete", "Delete by date"), showRange),
        results?.any() ? button(msg("gphotosBackToResults", "Back to results"), () => results.open()) : null,
        undoLastButton()),
    ]);
    void showStorage(storage, current.signal);
  }

  async function showStorage(node, signal) {
    try {
      const storage = await Api.readStorage(signal);
      if (!storage || !node.isConnected) return;
      node.textContent = storage.total > 0
        ? msg("gphotosStorage", "Google storage: $1 of $2 used", bytes(storage.used), bytes(storage.total))
        : msg("gphotosStorageUsed", "Google storage: $1 used", bytes(storage.used));
      if (storage.photos !== null) {
        node.append(el("br"), msg("gphotosStorageSplit", "Google Photos: $1 / Gmail, Drive and others: $2",
          bytes(storage.photos), bytes(storage.used - storage.photos)));
      }
    } catch { /* 容量は参考表示なので、読めなければ出さない */ }
  }

  const reasonOf = (error) => (error instanceof Api.SignInError
    ? msg("gphotosErrorSignIn", "Couldn't confirm your sign-in. Reload the page and try again.")
    : error instanceof Core.FormatError
      ? msg("gphotosErrorFormat", "Google Photos returned data this version can't read, so nothing was changed.")
      : msg("gphotosErrorNetwork", "Couldn't reach Google Photos. Wait a moment and try again."));

  const reloadButton = (kind) => button(msg("gphotosReload", "Reload page"), () => location.reload(), kind);

  const reloadLoses = () => msg("gphotosReloadLoses", "Reloading clears the search results and your selection.");

  function showError(error, retry, back = toHome()) {
    // ログインの確認は、ページを読み直さない限り何度試しても直らない。
    const signIn = error instanceof Api.SignInError;
    show(msg("gphotosErrorTitle", "Couldn't continue"), [
      para(reasonOf(error)),
      signIn && results?.left() ? para(reloadLoses(), "warning") : null,
      actions(backButton(back), button(msg("gphotosRetry", "Try again"), retry, signIn ? "plain" : "primary"), signIn ? reloadButton("primary") : null),
    ], { back });
  }

  // ---------- 重複の検索 ----------

  function startScan() {
    void runJob(async (signal) => {
      const report = showProgress(msg("gphotosScanning", "Finding duplicates"), toHome(), msg("gphotosCancelNote", "If you cancel, the items already compared are reused, so the next search is faster."));
      const parts = splitReport(report);
      const account = Core.accountPrefix(location.pathname);
      const both = new AbortController();
      const linked = AbortSignal.any([signal, both.signal]);
      let loaded;
      let failed;
      try {
        // 一覧を読み終わるのを待たず、届いた分からサムネイルを取り始める。
        const reader = startPrints(account, linked, parts(2));
        [loaded, failed] = await Promise.all([
          loadLibrary(linked, parts, reader.add).then((result) => { reader.finish(result.items); return result; }),
          reader.result,
        ]);
      } catch (error) {
        both.abort();
        throw error;
      }
      const photos = loaded.items;
      if (enabled) await Cache.prune(account, photos).catch(() => {});
      const { neighbours, rest } = await findNeighbours(photos.filter((item) => prints.get(item.mediaKey)), signal, report);
      // 絵がずれた・真っ暗な動画の複製は指紋では見つからないので、名前と容量を読んでから確かめる。
      const videos = Core.videoCandidates(photos, prints);
      const related = photos.filter((item) => neighbours.has(item.mediaKey) || videos.has(item.mediaKey));
      await Api.fillInfo(related, signal, (n, total) =>
        report(msg("gphotosStepInfo", "Reading file details: $1 / $2", count(n), count(total)), n, total));
      signal.throwIfAborted();
      for (const [a, b] of Core.findVideoPairs(related, prints)) linkBoth(neighbours, a.mediaKey, b.mediaKey);
      const groups = await Core.buildGroups(related, neighbours, prints, rest, comparing(related.length, signal, report));
      signal.throwIfAborted();
      showResults(groups, photos.length, failed, readNotes(loaded));
    }, startScan);
  }

  /** OFF の後は書かない（消した保存分を作り直さない）。保存の失敗は検索に影響しない。 */
  async function savePrints(account, entries) {
    if (enabled && entries.length > 0) await Cache.save(account, entries).catch(() => {});
  }

  /**
   * 指紋をそろえる作業を始める。写真は add で少しずつ渡し、全部渡したら finish を呼ぶ。
   * 保存分があればそれを使い、無い分だけ取得して保存する。
   * result は、読めなかった枚数。1 枚も読めなければ失敗する。
   */
  function startPrints(account, signal, report) {
    // 前の検索で混雑して減らした同時取得数を戻す（まだ混雑していれば、また減る）。
    Api.resetThumbWidth();
    const queue = [];
    const seen = new Set();
    const unsaved = [];
    const waiting = [];
    let closed = false;
    let next = 0;
    let done = 0;
    let failed = 0;
    let fetched = 0;
    let busy = false;
    let lastError = null;
    const wake = () => { for (const resolve of waiting.splice(0)) resolve(); };
    signal.addEventListener("abort", wake, { once: true });

    // 同じ中身の写真は、最初に届いた 1 件だけを読む。一覧がそろって代表が別の行に決まったものは、最後に読み足す。
    function add(items, final = false) {
      for (const item of items) {
        if (!item.owned || seen.has(final ? item.mediaKey : item.dedupKey)) continue;
        seen.add(item.dedupKey).add(item.mediaKey);
        queue.push(item);
      }
      wake();
    }
    const finish = (items) => { closed = true; add(items, true); };
    const flush = () => savePrints(account, unsaved.splice(0));

    async function readOne(item, saved) {
      if (busy) { failed++; return; }
      try {
        const print = Core.fingerprint(await Api.readThumb(item, signal), item.video);
        prints.set(item.mediaKey, print);
        fetched++;
        unsaved.push({ item, print });
        if (unsaved.length >= SAVE_BATCH) await flush();
      } catch (error) {
        signal.throwIfAborted();
        failed++;
        lastError = error;
        // 1 枚も読めないまま失敗が続くのは個別の写真の問題ではないので、全件を試さずに止める。
        // 前に読めた写真があるなら、今回の取得が読めない写真ばかりなだけなので続ける。
        // 混雑が解けないときも同じ。読めた写真があるなら、残りは取得せずに比べられなかった扱いにする。
        const usable = (entry) => prints.has(entry.mediaKey) || saved(entry) !== undefined;
        const stuck = error instanceof Api.BusyError;
        if ((stuck || failed >= MAX_FAILURES) && fetched === 0 && !queue.some(usable)) throw error;
        busy ||= stuck;
      }
    }

    async function work(id, saved) {
      // 混雑で同時取得数が減ったら、その分の担当は抜ける。
      while (id < Api.thumbWidth()) {
        signal.throwIfAborted();
        if (next >= queue.length) {
          if (closed) return;
          await new Promise((resolve) => { waiting.push(resolve); });
          continue;
        }
        const item = queue[next++];
        if (sources.get(item.mediaKey) !== item.thumb) prints.delete(item.mediaKey);
        sources.set(item.mediaKey, item.thumb);
        if (!prints.has(item.mediaKey)) {
          const print = saved(item);
          if (print === undefined) await readOne(item, saved);
          else prints.set(item.mediaKey, print);
        }
        done++;
        if (done % 20 === 0 || (closed && done === queue.length)) {
          // 総数が決まるまでは棒を動かさない。
          report(msg("gphotosStepThumbs", "Reading thumbnails: $1 / $2", count(done), count(queue.length)), done, closed ? queue.length : 0);
        }
      }
    }

    async function run() {
      const saved = await Cache.load(account, Core.PRINT_WORDS).catch(() => () => undefined);
      try {
        await Promise.all(Array.from({ length: Api.thumbWidth() }, (_, id) => work(id, saved)));
      } finally {
        // 途中で中止しても、読めた分は残す。
        await flush();
      }
      if (failed > 0 && failed === queue.length) throw lastError;
      return failed;
    }
    return { add, finish, result: run() };
  }

  /** 互いを相手として覚える。limit に達した側には足さず、onFull で知らせる。 */
  function linkBoth(neighbours, a, b, limit = Infinity, onFull = () => {}) {
    for (const [from, to] of [[a, b], [b, a]]) {
      const set = neighbours.get(from) ?? new Set();
      if (set.size < limit) set.add(to); else onFull(from);
      neighbours.set(from, set);
    }
  }

  /** 比較の進み具合を出し、50ms ごとに画面へ処理を返す関数を作る。 */
  function comparing(total, signal, report) {
    let deadline = performance.now() + 50;
    return (done) => {
      if (performance.now() < deadline) return undefined;
      report(msg("gphotosStepCompare", "Comparing: $1 / $2", count(done), count(total)), done, total);
      return pause().then(() => {
        signal.throwIfAborted();
        deadline = performance.now() + 50;
      });
    };
  }

  /**
   * 索引を使って似た組を探す。
   * rest は、似た相手が多すぎて表に書き切れなかった写真の、すべての相手を総当たりで引き直す関数（5 万枚で 1 回 10ms ほど）。
   * 回転した組の近さは比べる向きで少し変わるので、索引と同じく番号の小さい方から比べる。
   */
  async function findNeighbours(photos, signal, report) {
    const neighbours = new Map();
    const crowded = new Set();
    const similarTo = Core.createMatcher(photos, photos.map((item) => prints.get(item.mediaKey)));
    const step = comparing(photos.length, signal, report);
    for (let i = 0; i < photos.length; i++) {
      for (const j of similarTo(i)) {
        linkBoth(neighbours, photos[i].mediaKey, photos[j].mediaKey, MAX_NEIGHBOURS, (key) => crowded.add(key));
      }
      const paused = step(i + 1);
      if (paused) await paused;
    }
    const indexes = new Map(photos.map((item, i) => [item.mediaKey, i]));
    const rest = (key) => {
      if (!crowded.has(key)) return [];
      const i = indexes.get(key);
      return photos.filter((item, j) => {
        if (j === i) return false;
        const [a, b] = [photos[Math.min(i, j)], photos[Math.max(i, j)]];
        return Core.compare(a, b, prints.get(a.mediaKey), prints.get(b.mediaKey)) >= Core.SIMILAR;
      }).map((item) => item.mediaKey);
    };
    return { neighbours, rest };
  }

  // ---------- 結果 ----------

  function describe(item) {
    const parts = [];
    if (item.takenAt) parts.push(new Date(item.takenAt).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" }));
    if (item.video) parts.push("▶" + (item.duration > 0 ? " " + Core.formatDuration(item.duration) : ""));
    if (item.width && item.height) parts.push(item.width + "×" + item.height);
    if (item.size) parts.push(bytes(item.size));
    if (item.favorite) parts.push(msg("gphotosFavorite", "Favorite"));
    if (item.inAlbum) parts.push(msg("gphotosInAlbum", "In an album"));
    if (item.archived) parts.push(msg("gphotosArchived", "Archived"));
    return parts;
  }

  /** same に無い値だけを、色に頼らず太字と下線で示す。 */
  const marked = (values, same) => values.map((value) => el(same.has(value) ? "span" : "strong", {}, value));
  const factsOf = (item) => [item.fileName, ...describe(item)].filter(Boolean);
  const commonFacts = (items) => {
    const lists = items.map(factsOf);
    return new Set(lists[0].filter((value) => lists.every((list) => list.includes(value))));
  };
  /** 組になった理由。 */
  const groupNote = (group) => {
    const copies = [...group.same].length;
    return [
      copies === 0 ? msg("gphotosKindSimilar", "Similar")
        : copies >= group.items.length - 1 ? msg("gphotosKindSame", "Near-identical") : msg("gphotosKindPartly", "Some near-identical"),
      Core.hasSameTime(group) ? msg("gphotosFilterTime", "Same time taken") : msg("gphotosTimeDiffers", "Different times taken"),
    ].join(" · ");
  };
  /** 先頭の 1 枚を残す候補にした理由。 */
  const suggestedText = (group) => {
    const why = { favorite: msg("gphotosFavorite", "Favorite"), album: msg("gphotosInAlbum", "In an album"),
      pixels: msg("gphotosWhyPixels", "Most pixels"), size: msg("gphotosWhySize", "Largest file") }[Core.keepReason(group)];
    return msg("gphotosSuggested", "Suggested to keep") + (why ? ": " + why : "");
  };

  const spaceOf = (items) => items.reduce((sum, item) => sum + item.spaceTaken, 0);

  function showResults(groups, photoCount, failed, notes) {
    const warning = failed > 0
      ? para(msg("gphotosThumbsFailed", "Items that couldn't be read and were not compared: $1", count(failed)), "warning") : null;
    if (groups.length === 0) {
      results = null;
      show(msg("gphotosNoDuplicates", "No duplicates found"), [
        para(msg("gphotosChecked", "Items checked: $1", count(photoCount))), warning, ...notes,
        actions(backButton(toHome()), button(msg("gphotosBulkDelete", "Delete by date"), showRange, "primary")),
      ], { back: toHome() });
      return;
    }
    results = createResults(groups, warning, notes);
    results.open();
  }

  /** 組の絞り込み。「選択あり・なし」「未確認」は選んだ時点で決め、選び直しても表示中の組は動かさない。 */
  const FILTERS = {
    all: () => true,
    time: (group) => Core.hasSameTime(group),
    video: (group) => group.items[0].video,
    on: (group, isOn) => group.items.some(isOn),
    off: (group, isOn) => !group.items.some(isOn),
    todo: (group, isOn, isReviewed) => !isReviewed(group),
  };

  /**
   * 検索結果の一覧。画面を閉じても、移動の後でも、続きから見直せるように選択と位置を覚えておく。
   * open は一覧を出し、moved・restored は移動・復元したものを一覧へ反映する。any は一覧に出す組があるか、left は見直しが残っているか、
   * dirty はページを離れると見直しの手間が失われるか。
   */
  function createResults(found, warning, notes) {
    const selected = new Set(found.flatMap((group) => [...group.suggested]));
    const isOn = (item) => selected.has(item.mediaKey);
    /** 選択と照らし合わせ済みの一覧。ほかの操作が読み直した一覧は、まだ選択に反映していない。 */
    let checked = library;
    /** ゴミ箱へ移したもの（dedupKey）。元に戻せば、一覧へ戻す。 */
    const gone = new Set();
    // 移動や読み直しで組を作り直しても、同じ組だと分かるように番号を付ける。
    found.forEach((group, i) => { group.id = i; });
    /** 手で選び直したか、このままでよいと決めた組の番号。 */
    const reviewed = new Set();
    const isReviewed = (group) => reviewed.has(group.id);
    /** まとめて選び直す前の選択（組の番号 → 選んでいた写真）。 */
    let before = new Map();
    let protect = true;
    /** 絞り込みの欄を開いておくか。狭い画面では一覧を先に見せる。 */
    let panelOpen = !(window.innerWidth < 720 || window.innerHeight < 640);
    let helpOpen = panelOpen;
    let groups = found;
    let filter = "all";
    let shownGroups = groups;
    let visible = GROUPS_PER_PAGE;
    let scrolled = 0;
    /** 拡大表示のまま閉じたとき、続きから見直せるように覚えておく組の写真。 */
    let lastSeen = [];
    /** 選択が変わったときに見た目を合わせる処理（表示済みのカードぶん）。 */
    let refreshers = [];
    const summary = para("", "summary");
    const progress = para("", "summary");
    const undoBulk = button(msg("gphotosUndoBulk", "Undo bulk selection"), () => {
      for (const group of groups) if (before.has(group.id)) setGroup(group, group.items.filter((item) => before.get(group.id).includes(item)));
      before = new Map();
      heading.focus();
      refresh();
      announce(selectedText());
    });
    const next = button(msg("gphotosReview", "Review and move to trash"), review, "danger");

    const chosen = () => Core.resolveSelection(groups, selected);
    function refresh() {
      for (const update of refreshers) update();
      next.disabled = chosen().length === 0;
      summary.textContent = selectedText();
      progress.textContent = msg("gphotosProgress", "Reviewed: $1 / $2", count(groups.filter(isReviewed).length), count(groups.length));
      undoBulk.hidden = before.size === 0;
    }
    function selectedText() {
      const items = chosen();
      return msg("gphotosSelected", "Selected: $1 ($2)", count(items.length), bytes(spaceOf(items)));
    }

    // ---------- 選択 ----------

    /** 組の全部は選べない。切り替えられなければ理由を出す。 */
    function toggle(group, item) {
      if (isOn(item)) selected.delete(item.mediaKey);
      else if (group.items.every((other) => other === item || isOn(other))) {
        announce(msg("gphotosKeepOne", "At least one item in each group is kept."));
        return;
      } else selected.add(item.mediaKey);
      markReviewed(group);
      announce("");
    }
    /** 手で決めた組は、まとめて選び直した前の状態にも戻さない。 */
    function markReviewed(group, value = true) {
      if (value) reviewed.add(group.id); else reviewed.delete(group.id);
      before.delete(group.id);
    }
    const setGroup = (group, items) => {
      for (const item of group.items) selected.delete(item.mediaKey);
      // 残す側だけを先に移した組では、全部が選ばれないように先頭を残す。
      for (const item of items.length === group.items.length ? items.slice(1) : items) selected.add(item.mediaKey);
    };
    /** 1 件だけを残す。選ばずに残したお気に入り・アルバム内の件数を返す。 */
    const keepOne = (group, keep = group.items[0]) => {
      const others = group.items.filter((item) => item !== keep);
      const removable = others.filter((item) => !item.favorite && !item.inAlbum);
      setGroup(group, removable);
      return others.length - removable.length;
    };
    const keptText = (kept) => (kept > 0 ? msg("gphotosKeptProtected", "Favorites and items in albums were also kept: $1", count(kept)) : "");
    /** 組を手で決める。知らせることがあれば、その文を返す。 */
    const decide = (group, run) => {
      const note = keptText(run());
      markReviewed(group);
      announce(note);
      return note;
    };
    const keepOnly = (group, keep) => decide(group, () => keepOne(group, keep));
    const keepAll = (group) => decide(group, () => { setGroup(group, []); return 0; });
    const keepAsIs = (group) => decide(group, () => 0);
    /** 表示中の組だけをまとめて選び直す。ほかの組と、守る設定なら確認済みの組の選択は変えない。 */
    const bulk = (pick) => () => {
      const changed = new Map();
      let kept = 0;
      let skipped = 0;
      for (const group of shownGroups) {
        if (protect && isReviewed(group)) { skipped++; continue; }
        const was = group.items.filter(isOn);
        kept += pick(group);
        if (group.items.some((item) => isOn(item) !== was.includes(item))) changed.set(group.id, was);
      }
      // 何も変わらなかったときは、その前の一括選択を取り消せるままにする。
      if (changed.size > 0) before = changed;
      refresh();
      announce([selectedText(), keptText(kept), skipped > 0 ? msg("gphotosBulkSkipped", "Reviewed groups left unchanged: $1", count(skipped)) : ""].filter(Boolean).join(" "));
    };
    /** from の次から数えて、最初の未確認の組（無ければ -1）。 */
    const nextTodo = (from) => {
      for (let i = 1; i <= shownGroups.length; i++) {
        const at = (from + i) % shownGroups.length;
        if (!isReviewed(shownGroups[at])) return at;
      }
      return -1;
    };

    // ---------- 移動の前後 ----------

    /**
     * 確認画面へ進む。検索から時間がたったか、ページを離れていたら、お気に入りなどが変わっていることがあるので、
     * 一覧を読み直して選択に反映してから確認する。
     */
    function review() {
      if (chosen().length === 0) return;
      if (library && library === checked && reusable && Date.now() - library.loadedAt <= STALE_MS) {
        confirm();
        return;
      }
      void runJob(async (signal) => {
        const loaded = await loadLibrary(signal, splitReport(showProgress(msg("gphotosRechecking", "Checking for recent changes"), toResults(showSeen))));
        const chosenIn = (group) => group.items.filter(isOn).length;
        const was = groups.map(chosenIn);
        // 残す側が消えたか編集された組は、移動済みのものも、元に戻したときに複製として扱わない。
        const thumbs = new Map(loaded.items.map((item) => [item.mediaKey, item.thumb]));
        // 残す側が後からアーカイブされた組も同じ（元に戻したときに、表示中の写真だけを選び直させない）。
        const archived = new Set(loaded.items.filter((item) => item.archived).map((item) => item.mediaKey));
        const broken = new Set(groups.filter((group) => group.items.some((item) => !isOn(item)
          && (thumbs.get(item.mediaKey) !== item.thumb || (!item.archived && archived.has(item.mediaKey))))).map((group) => group.id));
        const dropped = Core.refreshGroups(groups, selected, loaded.items);
        // 手で決めた選択が変わった組は、もう一度見てもらう。
        groups.forEach((group, i) => { if (broken.has(group.id) || chosenIn(group) !== was[i]) reviewed.delete(group.id); });
        checked = library;
        before = new Map();
        // 移動したものは、元に戻したときに同じ組へ戻せるように残しておく。
        const latest = new Map(groups.map((group) => [group.id, group]));
        found = found.map((group) => {
          const now = latest.get(group.id) ?? group;
          if (now === group) return group;
          const away = group.items.filter((item) => gone.has(item.dedupKey));
          if (broken.has(group.id)) for (const item of away) selected.delete(item.mediaKey);
          const back = (keys) => { const all = new Set(broken.has(group.id) ? [] : keys); return away.filter((item) => all.has(item.mediaKey)).map((item) => item.mediaKey); };
          return { ...now, items: group.items.filter((item) => away.includes(item) || now.items.includes(item)),
            suggested: [...now.suggested, ...back(group.suggested)], same: [...now.same, ...back(group.same)] };
        }).filter((group) => group.items.length > 1);
        groups = groups.filter((group) => group.items.length > 1);
        shownGroups = shownGroups.filter((group) => group.items.length > 1);
        const changed = dropped > 0 ? para(msg("gphotosRechecked", "Deselected because they changed after the search: $1", count(dropped)), "warning") : null;
        if (chosen().length > 0) confirm([changed, ...readNotes(loaded)]);
        else show(msg("gphotosNoMatches", "No matching items"), [changed, actions(backButton(toResults(open), "primary"))], { back: toResults(open) });
      }, review, toResults(showSeen));
    }

    /** 比較画面から確認へ進んでいたら、見ていた組に戻る。 */
    const showSeen = () => showList(shownGroups.findIndex((group) => group.items.some((item) => lastSeen.includes(item))));

    function confirm(details = []) {
      const items = chosen();
      showConfirm(items, { back: toResults(showSeen), details, onStale: review, content: () => samplePairs(groups, new Set(items)) });
    }

    /** ゴミ箱へ移したものを除いて、一覧を出す。 */
    function open() {
      groups = found.map((group) => {
        const items = remaining(group);
        return items.length === group.items.length ? group : { ...group, items, ...Core.trimCopies(group, (item) => gone.has(item.dedupKey)) };
      }).filter((group) => group.items.length > 1);
      applyFilter();
      if (groups.length === 0) showHome(); else showSeen();
    }

    function applyFilter() {
      shownGroups = groups.filter((group) => FILTERS[filter](group, isOn, isReviewed));
    }

    // ---------- 表示 ----------

    function card(group, item, number, same) {
      const state = stateMark();
      const node = el("button", { type: "button", class: cls("photo"), onclick: () => { toggle(group, item); refresh(); } },
        el("img", { class: cls("thumb"), src: item.thumb + "=w336-h336", alt: item.fileName, loading: "lazy", decoding: "async" }), state.node,
        item === group.items[0] ? el("span", { class: cls("suggested") }, suggestedText(group)) : null,
        el("span", { class: cls("meta") }, ...marked(describe(item), same)),
        // 画像の代替文字で読み上げるので、ここは見た目だけにする。
        item.fileName ? el("span", { class: cls("name"), title: item.fileName, "aria-hidden": "true" }, ...marked([item.fileName], same)) : null);
      let shownState;
      const update = () => {
        const on = isOn(item);
        if (on === shownState) return;
        shownState = on;
        node.setAttribute("aria-pressed", String(on));
        state.set(on);
      };
      refreshers.push(update);
      update();
      const named = (label) => ({ "aria-label": label + ": " + item.fileName });
      return el("li", { class: cls("card") }, node, el("div", { class: cls("card-actions") },
        button(msg("gphotosZoom", "Compare"), () => showViewer(number, item.mediaKey), "plain", named(msg("gphotosZoom", "Compare"))),
        linkButton(msg("gphotosOpen", "Open"), photoUrl(item), ": " + item.fileName)));
    }

    /** 空けられる容量を添える（並び順の理由が分かるように）。 */
    const groupTitle = (group, number) => {
      const free = Core.freeable(group);
      return msg("gphotosGroup", "Group $1 / $2", count(number), count(shownGroups.length)) + (free > 0 ? " (" + bytes(free) + ")" : "");
    };

    function groupNode(group, number) {
      const same = commonFacts(group.items);
      const id = ROOT + "-group-" + number;
      const headButton = (label, onclick, kind = "plain") => button(label, onclick, kind, { "aria-describedby": id });
      const act = (run) => () => { run(group); refresh(); };
      const badge = el("span", { class: cls("badge") }, icon("check"), msg("gphotosReviewed", "Reviewed"));
      const mark = headButton("", act(() => { markReviewed(group, !isReviewed(group)); announce(""); }));
      const update = () => {
        badge.hidden = !isReviewed(group);
        mark.textContent = isReviewed(group) ? msg("gphotosUnmarkReviewed", "Mark as not reviewed") : msg("gphotosMarkReviewed", "Mark as reviewed");
      };
      refreshers.push(update);
      update();
      return el("section", { class: cls("group"), "data-count": String(Math.min(4, group.items.length)) }, el("div", { class: cls("group-head") },
        el("h2", { class: cls("group-title"), id, tabindex: "-1" }, groupTitle(group, number + 1)),
        el("span", { class: cls("reason") }, groupNote(group)), badge,
        el("div", { class: cls("actions") },
          headButton(msg("gphotosCompare", "Enlarge and compare"), () => showViewer(number), "primary"),
          headButton(msg("gphotosKeepFirst", "Keep only the first"), act((it) => keepOnly(it))),
          headButton(msg("gphotosKeepAll", "Keep all"), act(keepAll)), mark)),
      el("ul", { class: cls("cards") }, ...group.items.map((item) => card(group, item, number, same))));
    }

    /** focusOn を渡すと、その組が見える位置まで出して見出しへフォーカスを移す。渡さなければ前の位置に戻す。 */
    function showList(focusOn = -1) {
      const listNode = el("div", { class: cls("groups") });
      const shownCount = el("p", { class: cls("summary"), role: "status" });
      /** 最後に移った先か、フォーカスのある組。 */
      let cursor = -1;
      listNode.addEventListener("focusin", (event) => { cursor = [...listNode.children].findIndex((node) => node.contains(event.target)); });
      // 最後まで出すとこのボタンは消えるので、追加した最初の組へフォーカスを移す。
      const more = button(msg("gphotosShowMore", "Show more"), () => {
        const first = listNode.children.length;
        visible = first + GROUPS_PER_PAGE;
        addGroups();
        focusGroup(first);
      });
      const empty = el("div", { class: cls("empty") }, para(msg("gphotosFilterEmpty", "No groups match this filter.")),
        actions(button(msg("gphotosShowAll", "Show all groups"), () => { setFilter("all"); heading.focus(); })));
      function focusGroup(at) {
        const node = listNode.children[at];
        if (!node) return;
        cursor = at;
        node.scrollIntoView?.({ block: "start" });
        node.children[0].children[0].focus({ preventScroll: true });
      }
      /** 見えている組のうち、フォーカスのある組（無ければ一番上の組）の番号。 */
      function currentGroup() {
        const { top, bottom } = body.getBoundingClientRect();
        const isShown = (node) => { const box = node.getBoundingClientRect(); return box.bottom > top + 1 && box.top < bottom; };
        const nodes = [...listNode.children];
        return nodes[cursor] && isShown(nodes[cursor]) ? cursor : Math.max(-1, nodes.findIndex(isShown) - 1);
      }
      function jump() {
        const at = shownGroups.length > 0 ? nextTodo(currentGroup()) : -1;
        if (at < 0) { announce(msg("gphotosAllReviewed", "All groups shown are reviewed.")); return; }
        announce("");
        visible = Math.max(visible, at + 1);
        addGroups();
        focusGroup(at);
      }
      /** visible まで組を足す。 */
      function addGroups() {
        const from = listNode.children.length;
        listNode.append(...shownGroups.slice(from, visible).map((group, i) => groupNode(group, from + i)));
        more.hidden = listNode.children.length >= shownGroups.length;
      }
      function fill() {
        refreshers = [];
        cursor = -1;
        listNode.replaceChildren();
        addGroups();
        empty.hidden = shownGroups.length > 0;
        shownCount.textContent = msg("gphotosFilterCount", "Groups shown: $1", count(shownGroups.length));
        refresh();
      }
      const filters = [];
      function setFilter(name) {
        filter = name;
        for (const [other, input] of filters) input.checked = other === name;
        visible = GROUPS_PER_PAGE;
        applyFilter();
        fill();
        body.scrollTop = 0;
        announce("");
      }
      const option = (name, label) => {
        const input = el("input", { type: "radio", name: ROOT + "-filter", checked: filter === name, onchange: () => setFilter(name) });
        filters.push([name, input]);
        return el("label", { class: cls("segment") }, input, el("span", {}, label));
      };
      const toolbar = el("div", { class: cls("tools") },
        el("div", { class: cls("tools-bar") }, shownCount, progress, actions(
          button(msg("gphotosNextTodo", "Next not reviewed"), jump, "primary"),
          button(msg("gphotosToTop", "Back to top"), () => { body.scrollTop = 0; cursor = -1; heading.focus(); }),
          undoLastButton())),
        el("details", { class: cls("panel"), open: panelOpen, ontoggle: (event) => { panelOpen = event.target.open; } },
          el("summary", {}, msg("gphotosTools", "Filters and bulk selection")),
          el("fieldset", { class: cls("fieldset") }, el("legend", {}, msg("gphotosFilter", "Groups to show")),
            option("all", msg("gphotosFilterAll", "All")), option("time", msg("gphotosFilterTime", "Same time taken")),
            option("video", msg("gphotosKindVideo", "Videos only")), option("on", msg("gphotosFilterOn", "With a selection")),
            option("off", msg("gphotosFilterOff", "Without a selection")), option("todo", msg("gphotosFilterTodo", "Not reviewed"))),
          el("fieldset", { class: cls("fieldset") }, el("legend", {}, msg("gphotosBulk", "Select in all groups shown")),
            button(msg("gphotosSelectExact", "Select near-identical only"), bulk((group) => {
              const suggested = new Set(group.suggested);
              const copies = group.items.filter((item) => suggested.has(item.mediaKey));
              const removable = copies.filter((item) => !item.favorite && !item.inAlbum);
              setGroup(group, removable);
              return copies.length - removable.length;
            })),
            button(msg("gphotosSelectAll", "Keep one per group"), bulk((group) => keepOne(group))),
            button(msg("gphotosSelectNone", "Clear selection"), bulk((group) => { setGroup(group, []); return 0; })),
            undoBulk, switchRow(msg("gphotosProtectReviewed", "Don't change reviewed groups"), protect, (value) => { protect = value; }))));
      // 使い方は、最初に出したときだけ開いておく（狭い画面では、一覧を先に見せるため開かない）。
      const help = helpBox(msg("gphotosHelpResults", "Click an item to choose whether to move it.\nVideos are compared only by their first frame, length and file details, not by the rest of the footage."), { open: helpOpen });
      helpOpen = false;
      visible = Math.max(visible, focusOn + 1);
      lastSeen = [];
      show(msg("gphotosFound", "Groups of similar items: $1", count(groups.length)), [
        para(msg("gphotosResultsHint", "Only near-identical copies are selected at first. Slightly edited or burst photos may be among them, so check the selection before moving.")), help,
        warning, ...notes, empty, listNode, more,
      ], { screen: "list", back: toHome(), tools: [toolbar], footer: [summary, actions(backButton(toHome()), next)] });
      fill();
      if (focusOn >= 0) focusGroup(focusOn); else body.scrollTop = scrolled;
      const box = body;
      box.onscroll = () => { if (box === body && dialog.dataset.screen === "list") scrolled = box.scrollTop; };
      autoAdd(more, () => { visible = listNode.children.length + GROUPS_PER_PAGE; addGroups(); });
    }

    function showViewer(number, key) {
      const opened = Viewer.create({
        el, cls, button, iconButton, linkButton, setLink, helpBox, actions, msg, count, factsOf, commonFacts, marked, photoUrl, announce, groupTitle, groupNote, isReviewed,
        isOn, toggle, keepOnly, keepAsIs, nextTodo, refresh, review, canReview: () => chosen().length > 0, back: showList, seen: (items) => { lastSeen = items; },
      }, shownGroups, number, key);
      refreshers = [];
      show(msg("gphotosCompare", "Enlarge and compare"), [opened.node],
        { screen: "viewer", back: toResults(opened.back), footer: [el("div", { class: cls("tally") }, summary, progress), opened.footer] });
      viewer = opened;
      opened.open();
    }

    const remaining = (group) => group.items.filter((item) => !gone.has(item.dedupKey));
    /** 未確認の組か、まだ移していない選択が残っているか。 */
    const left = () => found.some((group) => {
      const items = remaining(group);
      return items.length > 1 && (!isReviewed(group) || items.some(isOn));
    });
    /** 移したものを一覧から外す。残す側がほかの操作で移された組は、選択を外して未確認に戻す。 */
    function moved(list) {
      before = new Map();
      const keys = new Set(list);
      for (const group of found) {
        if (!group.items.some((item) => keys.has(item.dedupKey) && !isOn(item))) continue;
        for (const item of group.items) selected.delete(item.mediaKey);
        reviewed.delete(group.id);
      }
      for (const key of keys) gone.add(key);
    }
    return {
      open, left, moved,
      any: () => found.some((group) => remaining(group).length > 1),
      dirty: () => reviewed.size > 0 && left(),
      restored: (keys) => { for (const key of keys) gone.delete(key); },
    };
  }

  /** 一覧の終わりが近づいたら続きを足す。使えない環境では「さらに表示」のボタンで足す。 */
  function autoAdd(more, add) {
    if (typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver((entries) => {
      if (!more.isConnected) { observer.disconnect(); return; }
      if (!entries.at(-1).isIntersecting) return;
      add();
      // 足しても見えたままなら、もう一度知らせてもらう。
      observer.unobserve(more);
      observer.observe(more);
    }, { root: body, rootMargin: "800px 0px" });
    observer.observe(more);
  }

  // ---------- 期間を指定した削除 ----------

  /** 端末の時刻帯での "YYYY-MM-DD"。 */
  const isoDay = (date) => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
  const limitText = (value) => (value ? day(value + "T00:00") : msg("gphotosNoLimit", "no limit"));

  function showRange() {
    /** 日付の欄。誤りは欄のすぐ下に出し、直し始めたら消す。 */
    const date = (name, label) => {
      const id = ROOT + "-" + name;
      const error = el("span", { class: cls("field-error"), id: id + "-error" });
      const input = el("input", { type: "date", class: cls("input"), id, value: rangeForm[name], "aria-describedby": id + "-error",
        oninput: clearErrors, onchange: (event) => { rangeForm[name] = event.target.value; clearErrors(); } });
      const fail = (value) => { error.textContent = value; input.setAttribute("aria-invalid", "true"); input.focus(); };
      return { name, input, error, fail, node: el("div", { class: cls("field") }, el("label", { for: id }, label), input, error) };
    };
    const clearErrors = () => { for (const each of [from, to]) { each.error.textContent = ""; each.input.removeAttribute("aria-invalid"); } };
    const from = date("from", msg("gphotosFrom", "From"));
    const to = date("to", msg("gphotosTo", "To"));
    /** 日付の誤りを、一覧を読み込む前に、原因のある欄で知らせる。 */
    function check() {
      // 入力途中の日付は値が空になる。「指定なし」と取り違えて範囲を広げない。
      const broken = [from, to].find(({ name, input }) => input.validity?.badInput
        || (rangeForm[name] && Core.selectRange([], { ...rangeForm, from: rangeForm[name], to: "" }) === null));
      if (broken) broken.fail(msg("gphotosDateIncomplete", "Enter the full year, month and day, from 1900 on."));
      else if (!rangeForm.from && !rangeForm.to) from.fail(msg("gphotosDateMissing", "Enter a start date, an end date, or both."));
      else if (Core.selectRange([], rangeForm) === null) to.fail(msg("gphotosDateOrder", "Set the end date to the start date or later."));
      else startRange();
    }
    /** よく使う期間を入れる。確かめてから進めるよう、検索は始めない。 */
    const preset = (label, start, end) => button(label, () => {
      for (const [{ name, input }, value] of [[from, start], [to, end]]) { rangeForm[name] = value; input.value = value; }
      clearErrors();
      announce(msg("gphotosConfirmRange", "Dates you set: $1 – $2", limitText(start), limitText(end)));
    });
    const today = new Date(Date.now());
    const last = today.getFullYear() - 1;
    const older = (years) => {
      const until = new Date(today.getFullYear() - years, today.getMonth(), today.getDate());
      // 2 月 29 日に開くと翌日へずれるので、月末に戻す。
      if (until.getMonth() !== today.getMonth()) until.setDate(0);
      return preset(msg("gphotosOlder", "$1 or more years ago", count(years)), "", isoDay(until));
    };
    const kind = (value, label) => el("label", { class: cls("segment") },
      el("input", { type: "radio", name: ROOT + "-kind", checked: rangeForm.kind === value,
        onchange: () => { rangeForm.kind = value; } }), el("span", {}, label));
    show(msg("gphotosBulkDelete", "Delete by date"), [
      para(msg("gphotosRangeHint", "Choose the dates taken. Set at least one of the two dates; both days are included. Dates use this device's time zone.")),
      el("div", { class: cls("fields") }, from.node, to.node),
      el("fieldset", { class: cls("fieldset") }, el("legend", {}, msg("gphotosPresets", "Shortcuts")),
        preset(msg("gphotosLastYear", "Last year"), last + "-01-01", last + "-12-31"), older(3), older(5), older(10)),
      el("fieldset", { class: cls("fieldset") }, el("legend", {}, msg("gphotosKind", "Type")),
        kind("all", msg("gphotosKindAll", "Photos and videos")), kind("photo", msg("gphotosKindPhoto", "Photos only")),
        kind("video", msg("gphotosKindVideo", "Videos only"))),
      el("fieldset", { class: cls("fieldset") }, el("legend", {}, msg("gphotosProtect", "Keep")),
        switchRow(msg("gphotosKeepFavorites", "Favorites"), rangeForm.keepFavorites, (value) => { rangeForm.keepFavorites = value; }),
        switchRow(msg("gphotosKeepAlbums", "Items in albums"), rangeForm.keepAlbums, (value) => { rangeForm.keepAlbums = value; })),
      actions(backButton(toHome()), button(msg("gphotosCheckTargets", "Check matching items"), check, "primary")),
    ], { back: toHome() });
  }

  /** 確認画面に出す条件の説明。保護で外した件数が 0 なら、保護が効いていないことにも気づける。 */
  function describeRange(all, options) {
    const matched = Core.selectRange(all, { ...options, keepFavorites: false, keepAlbums: false });
    const kept = [
      options.keepFavorites ? msg("gphotosKeepFavorites", "Favorites") + " " + count(matched.filter((item) => item.favorite).length) : "",
      options.keepAlbums ? msg("gphotosKeepAlbums", "Items in albums") + " " + count(matched.filter((item) => item.inAlbum).length) : "",
    ].filter(Boolean);
    const kind = { all: msg("gphotosKindAll", "Photos and videos"), photo: msg("gphotosKindPhoto", "Photos only"), video: msg("gphotosKindVideo", "Videos only") };
    return [
      para(msg("gphotosConfirmRange", "Dates you set: $1 – $2", limitText(options.from), limitText(options.to))),
      para(msg("gphotosKind", "Type") + ": " + kind[options.kind]),
      kept.length > 0 ? para(msg("gphotosProtect", "Keep") + ": " + kept.join(" / ")) : null,
    ];
  }

  function startRange() {
    const options = { ...rangeForm };
    void runJob(async (signal) => {
      const report = showProgress(msg("gphotosCheckTargets", "Check matching items"), toRange());
      const loaded = await loadLibrary(signal, splitReport(report));
      const items = Core.selectRange(loaded.items, options);
      const details = [...describeRange(loaded.items, options), ...readNotes(loaded)];
      if (items.length === 0) {
        show(msg("gphotosNoMatches", "No matching items"), [...details, actions(backButton(toRange(), "primary"))], { back: toRange() });
        return;
      }
      await Api.fillInfo(items, signal, (n, total) =>
        report(msg("gphotosStepInfo", "Reading file details: $1 / $2", count(n), count(total)), n, total));
      signal.throwIfAborted();
      showConfirm(items, { back: toRange(), details, skip: excluded, content: (update) => monthList(items, update) });
    }, startRange, toRange());
  }

  /** 月ごとに折りたたんだ全件。開いた月だけ画像を並べ、1 件ずつか月ごとに対象から外せる。 */
  function monthList(items, onChange) {
    const months = new Map();
    for (const item of items) {
      const at = new Date(item.takenAt);
      const key = at.getFullYear() * 12 + at.getMonth();
      if (months.has(key)) months.get(key).push(item); else months.set(key, [item]);
    }
    const refreshers = [];
    const changed = () => { for (const update of refreshers) update(); onChange(); };
    const restore = button("", () => {
      for (const item of items) excluded.delete(item.dedupKey);
      changed();
      heading.focus();
    });
    refreshers.push(() => {
      const out = items.filter((item) => excluded.has(item.dedupKey)).length;
      restore.hidden = out === 0;
      restore.textContent = msg("gphotosIncludeAll", "Include the excluded items again ($1)", count(out));
    });
    const tile = (item) => {
      const state = stateMark();
      const node = el("button", { type: "button", class: cls("tile"), title: describe(item).join(" / "), onclick: () => {
        if (excluded.has(item.dedupKey)) excluded.delete(item.dedupKey); else excluded.add(item.dedupKey);
        changed();
      } }, el("img", { class: cls("tile-image"), src: item.thumb + "=w336-h336", alt: item.fileName, loading: "lazy", decoding: "async" }), state.node,
      item.video && item.duration > 0 ? el("span", { class: cls("meta") }, Core.formatDuration(item.duration)) : null);
      let shown;
      const update = () => {
        const on = !excluded.has(item.dedupKey);
        if (on === shown) return;
        shown = on;
        node.setAttribute("aria-pressed", String(on));
        state.set(on);
      };
      refreshers.push(update);
      update();
      return el("li", {}, node);
    };
    const month = (group) => {
      const label = el("summary");
      const grid = el("ul", { class: cls("tiles") });
      const out = () => group.filter((item) => excluded.has(item.dedupKey)).length;
      const add = () => {
        const first = grid.children.length;
        grid.append(...group.slice(first, first + TILES_PER_PAGE).map(tile));
        more.hidden = grid.children.length >= group.length;
        return grid.children[first];
      };
      // 最後まで出すとこのボタンは消えるので、追加した最初の 1 枚へフォーカスを移す。
      const more = button(msg("gphotosShowMore", "Show more"), () => add().children[0].focus());
      const whole = button("", () => {
        const include = out() === group.length;
        for (const item of group) if (include) excluded.delete(item.dedupKey); else excluded.add(item.dedupKey);
        changed();
      });
      refreshers.push(() => {
        const left = group.length - out();
        label.textContent = new Date(group[0].takenAt).toLocaleDateString(locale(), { year: "numeric", month: "long" }) + " — "
          + msg("gphotosTargets", "To move: $1 ($2)", left === group.length ? count(left) : count(left) + " / " + count(group.length),
            bytes(spaceOf(group.filter((item) => !excluded.has(item.dedupKey)))));
        whole.textContent = left === 0 ? msg("gphotosMonthOn", "Include this month") : msg("gphotosMonthOff", "Exclude this month");
      });
      // 月が 1 つだけなら、開いた状態で見せる。
      const box = el("details", { class: cls("panel", "month"), open: months.size === 1, ontoggle: () => { if (box.open && grid.children.length === 0) add(); } },
        label, actions(whole), grid, more);
      return box;
    };
    const nodes = [para(msg("gphotosPickHint", "Open a month to see every item. Click an item to exclude it.")), actions(restore), ...[...months.values()].map(month)];
    for (const update of refreshers) update();
    return nodes;
  }

  // ---------- 確認・移動・取り消し ----------

  /** 重複の確認に出す見本。先頭の組に偏らないよう全体から均等に選び、残すものと並べる。 */
  function samplePairs(groups, moving) {
    const from = groups.filter((group) => group.items.some((item) => moving.has(item)));
    const size = Math.min(SAMPLE_COUNT, from.length);
    const figure = (item, on) => {
      const state = stateMark();
      state.set(on);
      return el("div", { class: cls("figure"), "data-trash": String(on) },
        el("img", { class: cls("sample"), src: item.thumb + "=w336-h336", alt: item.fileName, decoding: "async" }), state.node);
    };
    return [
      para(msg("gphotosConfirmGroups", "From $1 groups. At least one item in each group is kept.", count(from.length))),
      size < from.length ? para(msg("gphotosSampleNote", "Examples from $1 of the groups:", count(size))) : null,
      el("ul", { class: cls("samples") }, ...Array.from({ length: size }, (_, i) => {
        const { items } = from[Math.floor(i * from.length / size)];
        return el("li", {}, figure(items.find((item) => !moving.has(item)), false), figure(items.find((item) => moving.has(item)), true));
      })),
    ];
  }

  /**
   * skip は対象から外したもの、content は対象の中身を見せる部品を作る関数（外したときに呼ぶ関数を受け取る）、
   * onStale は、確認している間に一覧が古くなったときの進み先。
   */
  function showConfirm(items, { back, details = [], skip = new Set(), content, onStale = showStale }) {
    const targets = () => items.filter((item) => !skip.has(item.dedupKey));
    const about = el("div");
    const summary = el("p", { class: cls("summary"), role: "status" });
    const move = button(msg("gphotosMove", "Move to trash"), guarded(() => { void moveItems(targets(), onStale); }), "danger");
    const title = (moving) => msg("gphotosConfirmTitle", "Move to trash? Items: $1", count(moving.length));
    function update() {
      const moving = targets();
      const times = moving.map((item) => item.takenAt).filter(Boolean);
      const favorites = moving.filter((item) => item.favorite).length;
      const inAlbums = moving.filter((item) => item.inAlbum).length;
      const archived = moving.filter((item) => item.archived).length;
      const [oldest, newest] = times.reduce(([min, max], value) => [Math.min(min, value), Math.max(max, value)], [Infinity, -Infinity]);
      heading.textContent = title(moving);
      summary.textContent = msg("gphotosTargets", "To move: $1 ($2)", count(moving.length), bytes(spaceOf(moving)));
      move.disabled = moving.length === 0;
      about.replaceChildren(...[
        favorites + inAlbums > 0 ? para(msg("gphotosConfirmProtected", "This includes favorites ($1) and items in albums ($2).", count(favorites), count(inAlbums)), "warning") : null,
        archived > 0 ? para(msg("gphotosConfirmArchived", "This includes archived items ($1).", count(archived)), "warning") : null,
        times.length > 0 ? para(msg("gphotosConfirmDates", "Dates of these items: $1 – $2", day(oldest), day(newest))) : null,
      ].filter(Boolean));
    }
    show(title(items), [
      para(msg("gphotosConfirmText", "They are removed from Google Photos on all your synced devices. You can restore them from the trash, normally for 60 days.")),
      ...details, about, ...content(update),
    ], { screen: "confirm", back, footer: [summary, actions(backButton(back), move)] });
    update();
  }

  /**
   * size 件ずつ順に送る。止める指示・OFF・失敗では、その次から始めない。
   * 実測では応答時間は 1 回の件数によらず（25〜100 件で同じ）、同時に送っても順に処理されたので、なるべく多くまとめる。
   * @returns {Promise<{done: string[], failed: boolean, reason: string, signIn: boolean, size: number}>} 完了が確かめられたぶんと、
   *   送ったが結果の分からない失敗か、案内する理由（1 度も送れずに終わったときと、ログインの問題。ほかは空）、
   *   それがログインの問題か、1 回の件数
   */
  async function sendInBatches(keys, send, title, size) {
    const current = new AbortController();
    mutation = current;
    const canSend = () => !current.signal.aborted && enabled && Boolean(chrome.runtime?.id);
    const done = [];
    let failed = false;
    let reason = "";
    let signIn = false;
    // 途中でページを離れると、残りが送られず、元に戻すボタンも失われる。
    const onSending = (event) => event.preventDefault();
    window.addEventListener("beforeunload", onSending);
    const label = para("", "progress-label");
    const speaker = createSpeaker();
    const showCount = () => {
      label.textContent = count(done.length) + " / " + count(keys.length);
      speaker.say(label.textContent);
    };
    const bar = el("progress", { class: cls("progress"), max: keys.length, value: 0, "aria-labelledby": ROOT + "-title" });
    const stop = button(msg("gphotosStop", "Stop"), () => {
      current.abort();
      stop.disabled = true;
      slow.textContent = msg("gphotosStopping", "Stopping. Waiting for the items already sent to finish.");
      heading.focus();
    });
    // 混雑などで応答が遅い間は、止まったように見えないよう知らせる。
    const slow = para("");
    slow.setAttribute("role", "status");
    show(title, [label, speaker.node, bar, slow, actions(stop)]);
    showCount();
    let slowTimer = 0;
    try {
      while (done.length < keys.length && canSend()) {
        const part = keys.slice(done.length, done.length + size);
        slowTimer = setTimeout(() => {
          if (!current.signal.aborted) slow.textContent = msg("gphotosWaiting", "Waiting for Google Photos to respond. It retries automatically, which can take a few minutes.");
        }, SLOW_MS);
        await send(part, canSend, current.signal);
        clearTimeout(slowTimer);
        slow.textContent = "";
        done.push(...part);
        showCount();
        bar.value = done.length;
      }
    } catch (error) {
      // 送る前に止めただけなら失敗ではない。前の試行を送っていれば、結果は分からない。
      failed = error.sent !== false;
      // ログインの問題は、前の試行の結果が分からないときも、再読み込みが必要なことを伝える。
      signIn = error instanceof Api.SignInError;
      if (signIn || (!failed && !(error instanceof Api.StoppedError))) reason = reasonOf(error);
    } finally {
      clearTimeout(slowTimer);
      window.removeEventListener("beforeunload", onSending);
      if (mutation === current) mutation = null;
    }
    return { done, failed, reason, signIn, size };
  }

  const sizeOf = (keys) => bytes(keys.reduce((sum, key) => sum + (sizes.get(key) ?? 0), 0));

  /** 応答のないまま失敗したら、続きは件数を半分にして始める。 */
  const nextSize = ({ failed, size }) => (failed ? Math.max(MIN_BATCH, size >> 1) : size);

  const staleText = () => msg("gphotosStale", "These results are old. Check the items again so that recent changes are taken into account.");

  function showStale() {
    show(msg("gphotosErrorTitle", "Couldn't continue"), [
      para(staleText()),
      actions(backButton(toHome(), "primary")),
    ], { back: toHome() });
  }

  async function moveItems(items, onStale) {
    if (mutation) return;
    if (!library || Date.now() - library.loadedAt > STALE_MS) {
      onStale();
      return;
    }
    for (const item of items) sizes.set(item.dedupKey, item.spaceTaken);
    await moveKeys(items.map((item) => item.dedupKey), [], 0, Api.MOVE_BATCH);
  }

  /** moved は同じ確認のうち前回までに移せたぶん、before は keys の先頭のうち前回の結果が分からない件数。途中で止まったときは、残りの続きから始められる。 */
  async function moveKeys(keys, moved, before, size) {
    if (mutation) return;
    const result = await sendInBatches(keys, Api.moveToTrash, msg("gphotosMoving", "Moving to trash"), size);
    library = null;
    results?.moved(result.done);
    const all = [...moved, ...result.done];
    const rest = keys.slice(result.done.length);
    const unsure = Math.max(0, before - result.done.length, result.failed ? Math.min(size, rest.length) : 0);
    if (all.length > 0) lastMove = { keys: all, unsure };
    // 直前の移動の結果が分からないのに、その前の移動を「直前」として戻させない。
    else if (result.failed) lastMove = null;
    const stoppedAt = Date.now();
    /** 古くなっていれば始めずに false を返す。 */
    const resume = () => {
      if (Date.now() - stoppedAt > STALE_MS) return false;
      void moveKeys(rest, all, unsure, nextSize(result));
      return true;
    };
    showDone(result, {
      title: msg("gphotosMoved", "Moved to trash: $1 ($2)", count(all.length), sizeOf(all)), finished: all.length, unknown: unsure, left: rest.length - unsure,
      undoable: all.length > 0 ? lastMove : null, resume: rest.length > 0 ? resume : null,
    });
  }

  /**
   * 移したものを戻す。unsure は、移動の結果を確かめられなかった件数。復元しても分からないままなので、知らせ続ける。
   * before は前回までに戻せたもの。
   */
  async function undo({ keys, unsure, size = Math.min(UNDO_BATCH, Api.MOVE_BATCH), before = [] }) {
    if (mutation) return;
    const result = await sendInBatches(keys, Api.restore, msg("gphotosRestoring", "Restoring"), size);
    library = null;
    results?.restored(result.done);
    const rest = keys.slice(result.done.length);
    const back = [...before, ...result.done];
    const restored = back.length;
    const unknown = result.failed ? Math.min(size, rest.length) : 0;
    lastMove = rest.length > 0 ? { keys: rest, unsure, size: nextSize(result), before: back } : null;
    showDone(result, {
      title: msg("gphotosRestored", "Restored: $1 ($2)", count(restored), sizeOf(back)), finished: restored, unknown, left: rest.length - unknown, undoable: lastMove,
      note: unsure > 0 ? para(msg("gphotosUnsure", "The result of the earlier move is unknown for some items (up to $1). Check the trash.", count(unsure)), "warning") : null,
    });
  }

  /** 直前の移動を、完了の画面を離れた後でも元に戻せるボタン。 */
  function undoLastButton() {
    if (!lastMove) return null;
    const move = lastMove;
    return button(msg("gphotosUndoLast", "Undo the last move ($1)", count(move.keys.length)), guarded(() => { void undo(move); }));
  }

  /**
   * 移動・復元の結果。最後まで終わらなければ、完了・不明・未処理の件数を分けて出す。
   * undoable はまだ戻せるもの（移動の直後は移したぶん、復元が途中で止まったときは残り）、resume は残りの続きを始める関数。
   */
  function showDone({ failed, reason, signIn }, { title, finished, unknown, left, undoable, resume = null, note = null }) {
    // 見直す組が残っている間は、再読み込みを勧めない（検索結果と選択が消える）。
    const reviewing = Boolean(results?.left());
    const toList = results?.any() ? toResults(() => results.open()) : null;
    const mustReload = signIn;
    // 残りが古くなっても、移したぶんを元に戻すボタンと注意は残す。
    const next = resume ? button(msg("gphotosContinue", "Continue with the rest"), guarded(() => {
      if (resume()) return;
      next.hidden = true;
      heading.focus();
      announce(staleText());
    }), mustReload ? "plain" : "primary") : null;
    const complete = !failed && unknown + left === 0;
    const [main, other] = reviewing ? [toList, toHome()] : [toHome(), toList];
    const backIsMain = !next && !mustReload;
    show(complete ? title : msg("gphotosHalted", "Stopped partway"), [
      note,
      failed ? para(msg("gphotosUnconfirmed", "Google Photos didn't confirm the last step, so it is unknown whether it was done."), "warning") : null,
      reason ? para(reason, "warning") : null,
      complete ? null : el("ul", { class: cls("tally") }, ...[
        el("li", {}, msg("gphotosCountDone", "Done: $1", count(finished))),
        unknown > 0 ? el("li", {}, msg("gphotosCountUnknown", "Unknown: up to $1 (check the trash)", count(unknown))) : null,
        left > 0 ? el("li", {}, msg("gphotosCountLeft", "Not processed: $1", count(left))) : null,
      ]),
      para(reviewing && signIn ? reloadLoses() : reviewing
        ? msg("gphotosReloadLater", "Google Photos shows the change after you reload the page. Finish reviewing first: reloading clears the search results and your selection.")
        : msg("gphotosReloadHint", "Reload the page to see the change in Google Photos.")),
      // 戻る操作を先、いちばん勧める操作を最後に置く（ほかの画面と同じ並び）。
      actions(
        other ? backButton(other) : null,
        backIsMain ? null : backButton(main),
        undoable ? button(msg("gphotosUndo", "Undo"), guarded(() => { void undo(undoable); })) : null,
        linkButton(msg("gphotosOpenTrash", "Open trash"), accountUrl("/trash")),
        reviewing || mustReload ? null : reloadButton("plain"),
        next,
        mustReload ? reloadButton("primary") : null,
        backIsMain ? backButton(main, "primary") : null),
    ], { back: toList ?? toHome() });
  }

  // ---------- 起動ボタンと後始末 ----------

  /** ページから離れている間にお気に入りなどを変えられるので、次は一覧を読み直す（移動の期限は変えない）。 */
  function onAway() { reusable = false; }

  /** 見直しの途中でページを離れると、選択も結果も失われる。 */
  function onLeave(event) {
    if (results?.dirty()) event.preventDefault();
  }

  /** 写真を 1 枚で開いている間は、写真に重ならないようボタンを隠す。 */
  function tick() {
    if (!chrome.runtime?.id) { teardown(); return; }
    if (!launcher.isConnected) document.body.append(launcher);
    launcher.hidden = location.pathname.includes("/photo/");
  }

  function apply(value) {
    if (value !== enabled) {
      if (value) setup(); else teardown();
    }
    // 保存した指紋は OFF で消す。ページを開いていない間に OFF にされた分は、次に開いたときに消える。
    if (!value) void Cache.clear().catch(() => {});
  }

  function setup() {
    enabled = true;
    fonts = el("style", {}, fontFaces());
    document.head.append(fonts);
    launcher = el("button", { type: "button", class: ROOT + "-launcher", lang: uiLanguage(), onclick: openDialog },
      appName());
    for (const type of ["keydown", "keypress", "keyup"]) window.addEventListener(type, guardKeys, true);
    for (const type of ["blur", "visibilitychange"]) window.addEventListener(type, onAway);
    window.addEventListener("beforeunload", onLeave);
    timer = setInterval(tick, 1000);
    tick();
  }

  function teardown() {
    enabled = false;
    // すぐ ON に戻されても、画面を失った移動の続きを送らない。
    if (mutation) mutation.abort();
    clearInterval(timer);
    for (const type of ["keydown", "keypress", "keyup"]) window.removeEventListener(type, guardKeys, true);
    for (const type of ["blur", "visibilitychange"]) window.removeEventListener(type, onAway);
    window.removeEventListener("beforeunload", onLeave);
    destroyDialog();
    launcher?.remove();
    launcher = null;
    fonts?.remove();
    fonts = null;
    library = null;
    results = null;
    lastMove = null;
    excluded.clear();
    prints.clear();
    sources.clear();
    // 実行中の移動は、終わってから容量を出すのに使う（ON に戻されると結果の画面が出る）。
    if (!mutation) sizes.clear();
  }

  CleanerCore.subscribeBoolean({
    masterKey: StorageKeys.GOOGLE_PHOTOS_CLEANUP_ENABLED,
    applyAction: Actions.APPLY_GOOGLE_PHOTOS_CLEANUP_CS,
    onUpdate: apply,
  });
})();
