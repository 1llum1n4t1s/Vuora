(() => {
  if (window.__cpaNotebookLmRunning) return;
  window.__cpaNotebookLmRunning = true;

  if (window !== window.top) return;
  if (!chrome?.runtime?.id) return;

  const ROOT_CLASS = "__cpa-nlm-root";
  const BTN_CLASS = "__cpa-nlm-btn";
  const PANEL_CLASS = "__cpa-nlm-panel";

  for (const name of [ROOT_CLASS, PANEL_CLASS]) document.querySelectorAll("." + name).forEach((node) => node.remove());

  /** DOM 再スキャンの rAF coalesce 間隔を超えて連打しないための最小間隔（件数ラベル更新用）。 */
  const COUNT_REFRESH_MS = 800;
  /** rAF が発火しない環境（バックグラウンドタブ）で走査を保証するフォールバック間隔。 */
  const RESCAN_FALLBACK_MS = 250;

  /** @type {HTMLElement | null} */ let rootEl = null;
  /** @type {HTMLButtonElement | null} */ let btnEl = null;
  /** @type {HTMLElement | null} */ let panelEl = null;
  /** @type {MutationObserver | null} */ let mutationObserver = null;
  let active = false;
  let rescanScheduled = false;
  let lastCountAt = 0;
  /** @type {number|null} スロットル窓の末尾で 1 回だけ件数を再計算するタイマー */
  let trailingCountTimer = null;
  /** @type {number|null} rAF が来ない（バックグラウンドタブ）ときに走査を保証するタイマー */
  let rescanFallbackTimer = null;
  let sending = false;
  /** 送信結果（失敗・スキップ件数）をボタンに残す時間 */
  const RESULT_HOLD_MS = 4000;
  /** @type {number|null} 結果を表示している間だけ動くタイマー。動作中はラベルを書き換えない */
  let resultHoldTimer = null;
  /** @type {Array<{id: string, name: string, sources: number, emoji: string}> | null} 取得済みノートブック一覧 */
  let notebooks = null;
  /** 送信先の Google アカウント (`authuser`)。マルチログイン環境での誤送信対策（/rere D-5） */
  let accountIndex = 0;
  /** @type {Array<{index: number, email: string}> | null} ログイン中アカウント（取得できるまで null） */
  let accounts = null;
  let accountsAt = 0;
  let accountsPartial = false;
  let accountsExpiryTimer = null;
  let accountsLoading = null;
  let accountNotice = "";
  let notebooksRequestId = 0;
  let accountsRequestId = 0;
  /** @type {"loading"|"list"|"error"} パネルの表示状態（後から届いたデータで誤って上書きしないため） */
  let panelState = "loading";
  /** ボタンを実際に置けたときに 1 回だけ走る送信先の事前取得（初回クリックの待ちを消す） */
  let prefetchStarted = false;

  /** chrome.i18n.getMessage の薄いラッパ（orphan 化後も throw しない） */
  function i18n(key, fallback) {
    try {
      if (chrome?.i18n?.getMessage) {
        const msg = chrome.i18n.getMessage(key);
        if (msg) return msg;
      }
    } catch {}
    return fallback ?? "";
  }


  /**
   * 現在のページがどの送信パターンに当たるかを返す。
   * @returns {"watch"|"results"|"playlist"|"channel"|null}
   */
  function detectPageKind() {
    const path = location.pathname;
    if (path === "/watch") return "watch";
    if (path === "/results") return "results";
    if (path === "/playlist") return "playlist";
    if (/^\/(?:@[^/]+|channel\/UC[\w-]+|c\/[^/]+|user\/[^/]+)\/(?:videos|streams)$/.test(path)) {
      return "channel";
    }
    return null;
  }

  /**
   * 送信対象の watch URL を集める。
   *
   * 一括系ページでは **描画済みのカードだけ**が対象になる（YouTube は遅延読み込みなので、
   * ユーザーがスクロールした分だけ増える）。この挙動はボタンの件数表示でそのまま見えるため、
   * 「全部入っていない」と誤解されない設計にしてある。
   *
   * @param {"watch"|"results"|"playlist"|"channel"} kind
   * @returns {string[]} 正規化済み watch URL（重複除去済み、MAX_COLLECT 件で打ち切り）
   */
  function collectUrls(kind) {
    if (kind === "watch") {
      const url = NotebookLm.normalizeWatchUrl(location.href);
      return url ? [url] : [];
    }
    const anchors = document.querySelectorAll(
      'ytd-search #contents a[href*="/watch?v="], ' +
      'ytd-browse #contents a[href*="/watch?v="], ' +
      'ytd-playlist-video-list-renderer a[href*="/watch?v="]'
    );
    const out = [];
    const seen = new Set();
    for (const a of anchors) {
      if (SearchFixer.isInHiddenPage(a)) continue;
      if (SearchFixer.isNgWordHidden(a)) continue;
      const url = NotebookLm.normalizeWatchUrl(a.getAttribute("href"));
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push(url);
      if (out.length >= NotebookLm.MAX_COLLECT) break;
    }
    return out;
  }

  /** 新規ノートブックの既定タイトルをページ種別ごとに組み立てる。 */
  function buildDefaultTitle(kind) {
    const stripSuffix = (s) => String(s || "").replace(/\s*-\s*YouTube\s*$/, "").trim();
    if (kind === "results") {
      const q = new URLSearchParams(location.search).get("search_query");
      if (q) return `YouTube: ${q}`;
    }
    const title = stripSuffix(document.title);
    return title ? `YouTube: ${title}` : "YouTube";
  }

  /** ボタンのラベル（件数入り）を組み立てる。 */
  /**
   * ボタンのラベルを組み立てる。
   *
   * **文言はページ種別によらず「Gemini Notebook」で統一する**。ページ内の既存ボタン列
   * （チャンネル登録・すべて再生・高評価/共有）に混ざる位置に置くため、説明的な長い文言だと
   * 行が押し広げられて周囲のレイアウトを崩す（実機で確認 / 2026-07-29）。何が送られるかは
   * 押した先のパネルで分かるので、ボタン側は宛先名 + 件数だけに絞る。
   */
  function buildButtonLabel(kind, count) {
    const label = i18n("nlmSendLabel", "Gemini Notebook");
    return kind === "watch" ? label : `${label} (${count})`;
  }

  const sendingLabel = () => `📓 ${i18n("nlmSending", "Sending…")}`;


  /**
   * ページ種別ごとのボタン挿入位置。
   *
   * 参考にした拡張機能（YouTube to NotebookLM）と**同じアンカーと同じ寄せ方向**に合わせてある。
   * 視聴ページなら高評価 / 共有の並び、検索結果ならフィルタボタンの隣、プレイリストと
   * チャンネルならタイトル見出しの行に、YouTube 純正ボタン風の見た目で並ぶ。
   *
   * `selectors` は上から順に試し、最初に見つかったものの**直前**に挿入する。
   * アンカーがまだ描画されていない場合は挿入せず、MutationObserver の次の走査で再試行する
   * （SPA の遅延描画に強い。参考拡張は「1 秒待って 1 回だけ再取得」だが、こちらは observer 駆動）。
   */
  const BUTTON_ANCHORS = Object.freeze({
    watch: Object.freeze({
      selectors: Object.freeze([
        Object.freeze({ selector: '[role="main"] yt-button-view-model.ytd-menu-renderer' }),
        Object.freeze({ selector: "ytd-watch-metadata #actions #top-level-buttons-computed" }),
        Object.freeze({ selector: "ytd-watch-metadata #actions" }),
      ]),
      float: "right",
    }),
    results: Object.freeze({
      selectors: Object.freeze([
        Object.freeze({ selector: '[role="main"] ytd-button-renderer.ytd-search-header-renderer' }),
        Object.freeze({ selector: "ytd-search-header-renderer ytd-button-renderer" }),
      ]),
      float: "left",
    }),
    playlist: Object.freeze({
      selectors: Object.freeze([
        Object.freeze({ selector: '[role="main"] yt-flexible-actions-view-model', insert: "after", row: true }),
        Object.freeze({ selector: '[role="main"] .dynamic-text-view-model-wiz__h1' }),
        Object.freeze({ selector: '[role="main"] .dynamicTextViewModelH1' }),
        Object.freeze({ selector: "ytd-playlist-header-renderer h1" }),
      ]),
      float: "right",
    }),
    channel: Object.freeze({
      selectors: Object.freeze([
        Object.freeze({
          selector: '[role="main"] yt-page-header-view-model yt-flexible-actions-view-model yt-subscribe-button-view-model',
          insert: "after",
        }),
        Object.freeze({
          selector: '[role="main"] yt-page-header-view-model yt-flexible-actions-view-model',
          insert: "after",
        }),
        Object.freeze({ selector: '[role="main"] .dynamic-text-view-model-wiz__h1' }),
        Object.freeze({ selector: '[role="main"] .dynamicTextViewModelH1' }),
        Object.freeze({ selector: "ytd-channel-name #text" }),
      ]),
      float: "none",
    }),
  });

  /**
   * 現在のページ種別に対応するアンカー要素を返す（見つからなければ null）。
   *
   * **必ず「実際に描画されている」要素を選ぶ**（実機で確定した不具合の修正 / 2026-07-26）。
   * YouTube はレイアウト variant 用の非表示要素を同じクラス名で先に置くことがあり、
   * 素朴な `querySelector` は文書順で先に来る `display: none` 側を掴んでしまう。
   * プレイリストページでは `.dynamicTextViewModelH1` が 2 つあり、1 つ目が
   * `div#header { display: none }` の中にあるため、そこに挿すとボタンが 0×0 で見えなくなる。
   * （search-fixer.js の `pickVisibleChannelName` が踏んだのと同じ罠。）
   *
   * 判定は `getClientRects().length`。`offsetParent` は `position: fixed` の要素で
   * 可視でも null になるため使わない。
   */
  function findAnchor(kind) {
    const spec = BUTTON_ANCHORS[kind];
    if (!spec) return null;
    for (const entry of spec.selectors) {
      for (const el of document.querySelectorAll(entry.selector)) {
        if (!el.isConnected) continue;
        if (el.getClientRects().length === 0) continue;
        return { el, insert: entry.insert === "after" ? "after" : "before", row: entry.row === true };
      }
    }
    return null;
  }

  function ensureUi() {
    if (rootEl) return;
    rootEl = document.createElement("div");
    rootEl.className = ROOT_CLASS;

    btnEl = document.createElement("button");
    btnEl.type = "button";
    btnEl.className = BTN_CLASS;
    btnEl.setAttribute("aria-expanded", "false");
    btnEl.addEventListener("click", onButtonClick);

    rootEl.appendChild(btnEl);
  }

  function removeUi() {
    closePanel();
    try { rootEl?.remove(); } catch {}
    rootEl = null;
    btnEl = null;
  }

  /**
   * ボタンの挿入位置・寄せ方向・ラベルを現在のページ内容に同期する。
   * 対象外ページ / 送信対象ゼロ / アンカー未描画のときは DOM から取り外す。
   */
  function syncButton() {
    if (!active || !btnEl || !rootEl) return;
    const kind = detectPageKind();
    if (!kind) {
      detachButton();
      return;
    }
    const anchor = findAnchor(kind);
    if (!anchor) {
      detachButton();
      return;
    }
    const count = kind === "watch" ? 1 : collectUrls(kind).length;
    const placed = anchor.insert === "after"
      ? anchor.el.nextElementSibling === rootEl
      : anchor.el.previousElementSibling === rootEl;
    if (!placed) {
      try {
        if (anchor.insert === "after") anchor.el.after(rootEl);
        else anchor.el.before(rootEl);
      } catch {
        return;
      }
    }
    rootEl.classList.toggle("__cpa-nlm-root--row", anchor.row);
    rootEl.style.float = anchor.row ? "none" : BUTTON_ANCHORS[kind].float;
    if (!sending && resultHoldTimer === null) {
      const label = `📓 ${buildButtonLabel(kind, count)}`;
      if (btnEl.textContent !== label) btnEl.textContent = label;
    } else if (sending && btnEl.textContent === "") {
      btnEl.textContent = sendingLabel();
    }
    void prefetchDestinations();
  }

  /**
   * 送信先候補（Google アカウント一覧 / ノートブック一覧）をページ表示中に 1 回だけ先読みする。
   *
   * 取得はどちらも Gemini Notebook からの読み取りのみで、YouTube の視聴内容や動画 URL は
   * 送らない（動画 URL が出ていくのは従来どおりユーザーが送信を押した瞬間だけ）。
   */
  async function prefetchDestinations() {
    if (prefetchStarted || !active || !chrome?.runtime?.id) return;
    prefetchStarted = true;
    void loadAccounts();
    void loadNotebooks();
  }

  /** ボタンをページから取り外す（要素自体は使い回すので再挿入は安い）。 */
  function detachButton() {
    closePanel();
    try { rootEl?.remove(); } catch {}
  }

  function onButtonClick(ev) {
    if (!ev.isTrusted) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (sending) return;
    if (panelEl) {
      closePanel();
      return;
    }
    openPanel();
  }

  /**
   * ポップオーバーを開く。
   *
   * ボタンがページ内（`#actions` の flex 行や見出し行）に入ったため、パネルを子要素にすると
   * 祖先の `overflow` で切れる。`position: fixed` で body 直下に置き、ボタンの実座標から
   * 位置を計算する方式にして、どのアンカーに挿さっても同じ見え方になるようにする。
   */
  function openPanel({ keepNotice = false } = {}) {
    if (!rootEl || !btnEl) return;
    if (!keepNotice) accountNotice = "";
    expireAccounts();
    panelEl = document.createElement("div");
    panelEl.className = PANEL_CLASS;
    panelEl.id = PANEL_CLASS;
    panelEl.setAttribute("role", "group");
    panelEl.setAttribute("aria-label", i18n("nlmPickNotebook", "Destination notebook"));
    if (notebooks) renderPanelList(); else renderPanelLoading();
    document.body.appendChild(panelEl);
    positionPanel();
    btnEl.setAttribute("aria-expanded", "true");
    btnEl.setAttribute("aria-controls", panelEl.id);
    document.addEventListener("click", onOutsideClick, true);
    document.addEventListener("keydown", onPanelKeydown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", closePanel, true);
    if (accountNotice) {
      void showAccountNotice(accountNotice);
      return;
    }
    void loadNotebooks();
    void loadAccounts();
  }

  /** ボタンの実座標からパネル位置を決める（viewport 外へはみ出さないよう clamp する）。 */
  function positionPanel() {
    if (!panelEl || !btnEl?.isConnected) return;
    const rect = btnEl.getBoundingClientRect();
    const width = panelEl.offsetWidth || 320;
    const height = panelEl.offsetHeight || 200;
    const margin = 8;
    let top = rect.bottom + 6;
    if (top + height > window.innerHeight - margin) {
      top = Math.max(margin, rect.top - height - 6);
    }
    let left = rect.right - width;
    left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - width - margin));
    panelEl.style.top = `${Math.round(top)}px`;
    panelEl.style.left = `${Math.round(left)}px`;
  }

  function closePanel() {
    try { panelEl?.remove(); } catch {}
    panelEl = null;
    btnEl?.setAttribute("aria-expanded", "false");
    btnEl?.removeAttribute("aria-controls");
    try {
      document.removeEventListener("click", onOutsideClick, true);
      document.removeEventListener("keydown", onPanelKeydown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", closePanel, true);
    } catch {}
  }

  function onScroll(ev) {
    if (ev.target === panelEl) return;
    closePanel();
  }

  function onOutsideClick(ev) {
    if (!panelEl) return;
    if (rootEl?.contains(ev.target) || panelEl.contains(ev.target)) return;
    closePanel();
  }

  function onPanelKeydown(ev) {
    if (ev.key === "Escape") closePanel();
  }

  /**
   * 読み込み中のパネルを描画する。
   *
   * **見出し・アカウント選択・新規作成まで含めて描く**（本体は一覧の部分だけ後から入る）。
   * 旧実装は読み込み中に「読み込み中…」の 1 行しか出しておらず、取得完了の瞬間に中身が
   * 丸ごと差し替わるため、**空のドロップダウンが一瞬出てから埋まる**ように見えていた。
   */
  function renderPanelLoading() {
    panelState = "loading";
    renderPanelShell(() => {
      const msg = document.createElement("div");
      msg.className = "__cpa-nlm-msg";
      msg.textContent = i18n("nlmLoading", "Loading notebooks…");
      return [msg];
    });
  }

  /**
   * パネルの外枠（見出し / アカウント選択 / 新規作成）を描き、本体を `buildBody` で足す。
   * 読み込み中と一覧表示で共通にすることで、状態が変わっても枠が動かない（＝ちらつかない）。
   *
   * @param {() => HTMLElement[]} buildBody 外枠の下に足す要素
   */
  function renderPanelShell(buildBody) {
    if (!panelEl) return;
    const focusKey = panelEl.contains(document.activeElement)
      ? document.activeElement.dataset.nlmFocusKey : undefined;
    panelEl.textContent = "";

    const head = document.createElement("div");
    head.className = "__cpa-nlm-head";
    head.textContent = i18n("nlmPickNotebook", "Destination notebook");
    panelEl.appendChild(head);
    panelEl.appendChild(renderAccountRow());

    const create = document.createElement("button");
    create.type = "button";
    create.className = "__cpa-nlm-item __cpa-nlm-item--new";
    create.dataset.nlmFocusKey = "new";
    create.textContent = i18n("nlmNewNotebook", "+ Create a new notebook");
    create.addEventListener("click", (ev) => {
      if (!ev.isTrusted) return;
      void send(null);
    });
    panelEl.appendChild(create);

    for (const el of buildBody()) panelEl.appendChild(el);
    positionPanel();
    if (focusKey !== undefined && panelEl.isConnected && document.activeElement === document.body) {
      (findByFocusKey(focusKey) || create || btnEl)?.focus({ preventScroll: true });
    }
  }

  const findByFocusKey = (key) => Array.from(panelEl.querySelectorAll("[data-nlm-focus-key]"))
    .find((el) => el.dataset.nlmFocusKey === key);

  function renderPanelError(text) {
    if (!panelEl) return;
    const hadFocus = panelEl.contains(document.activeElement);
    const accountFocused = hadFocus && document.activeElement.dataset.nlmFocusKey === "account";
    panelState = "error";
    panelEl.textContent = "";
    const msg = document.createElement("div");
    msg.className = "__cpa-nlm-msg __cpa-nlm-msg--error";
    msg.textContent = text;
    panelEl.appendChild(msg);
    panelEl.appendChild(renderAccountRow());
    const open = document.createElement("button");
    open.type = "button";
    open.className = "__cpa-nlm-item";
    open.textContent = i18n("nlmOpenNotebookLm", "Open Gemini Notebook");
    open.addEventListener("click", () => {
      window.open(`${NotebookLm.ORIGIN}/`, "_blank", "noopener");
      closePanel();
    });
    panelEl.appendChild(open);
    positionPanel();
    if (hadFocus && panelEl.isConnected && document.activeElement === document.body) {
      ((accountFocused && findByFocusKey("account")) || open).focus({ preventScroll: true });
    }
  }

  /**
   * アカウント切替行を描画する（/rere D-5）。
   *
   * マルチログイン環境では既定アカウント（u/0）に解決されるため、普段 Workspace など
   * 別アカウントで NotebookLM を使っている人は**意図しないアカウントに動画 URL が入る**。
   * アカウント名は NotebookLM の HTML から確実に取れる保証がないので、`authuser` の
   * インデックスを選ばせる方式にした。**選ぶと一覧がそのアカウントのものに切り替わる**ので、
   * 表示されたノートブック名を見れば正しいかどうかがその場で分かる（自己検証できる UI）。
   */
  function renderAccountRow() {
    const row = document.createElement("div");
    row.className = "__cpa-nlm-account";

    const label = document.createElement("span");
    label.className = "__cpa-nlm-account-label";
    label.textContent = i18n("nlmAccount", "Google account");

    const select = document.createElement("select");
    select.dataset.nlmFocusKey = "account";
    select.className = "__cpa-nlm-account-select";
    select.setAttribute("aria-label", i18n("nlmAccount", "Google account"));
    const numberedLabel = (i) => (i === 0
      ? i18n("nlmAccountDefault", "Default (0)")
      : i18n("nlmAccountNth", "Account {0}").replace("{0}", String(i)));
    for (let i = 0; i <= NotebookLm.MAX_ACCOUNT_INDEX; i++) {
      const opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = accounts?.find((a) => a.index === i)?.email || numberedLabel(i);
      select.appendChild(opt);
    }
    select.value = String(accountIndex);
    select.addEventListener("change", (ev) => {
      if (!ev.isTrusted) return;
      accountIndex = NotebookLm.normalizeAccountIndex(select.value);
      persistAccountIndex(accountIndex);
      accountNotice = "";
      notebooks = null;
      renderPanelLoading();
      void loadNotebooks();
    });

    row.append(label, select);
    return row;
  }

  /** 選択したアカウントを保存する（次回以降も同じ送信先を使う）。 */
  function persistAccountIndex(value) {
    if (!chrome?.runtime?.id) return;
    try {
      chrome.runtime.sendMessage({ action: "SAVE_NOTEBOOK_ACCOUNT", accountIndex: value }).catch(() => {});
    } catch {
    }
  }

  /** ノートブック一覧（＋新規作成）を描画する。 */
  function renderPanelList() {
    panelState = "list";
    const displayedNotebooks = notebooks;
    renderPanelShell(() => {
      if (!notebooks || notebooks.length === 0) {
        const empty = document.createElement("div");
        empty.className = "__cpa-nlm-msg";
        empty.textContent = i18n("nlmEmpty", "No existing notebooks");
        return [empty];
      }
      const list = document.createElement("div");
      list.className = "__cpa-nlm-list";
      for (const nb of notebooks) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "__cpa-nlm-item";
        item.dataset.nlmFocusKey = `notebook:${nb.id}`;
        const name = document.createElement("span");
        name.className = "__cpa-nlm-name";
        name.textContent = `${nb.emoji} ${nb.name}`;
        const count = document.createElement("span");
        count.className = "__cpa-nlm-count";
        count.textContent = String(nb.sources);
        item.append(name, count);
        item.addEventListener("click", (ev) => {
          if (!ev.isTrusted) return;
          if (displayedNotebooks === notebooks) void send(nb.id, nb.sources);
        });
        list.appendChild(item);
      }
      return [list];
    });
  }

  /**
   * ログイン中の Google アカウントを取得してセレクタをメールアドレス表示に差し替える。
   *
   * メールと authuser の対応を先に更新し、その後でノートブック一覧を取得する。
   * 取得失敗時は古いメールを使わず番号表示で続行する。
   */
  function expireAccounts() {
    if (!accounts || (Date.now() >= accountsAt
      && Date.now() - accountsAt < NotebookLm.ACCOUNTS_CACHE_TTL_MS)) return false;
    accounts = null;
    accountsAt = 0;
    notebooks = null;
    notebooksRequestId++;
    prefetchStarted = false;
    accountNotice = "";
    if (panelEl) renderPanelLoading();
    return true;
  }

  async function loadAccounts() {
    if (!active || !chrome?.runtime?.id) return;
    expireAccounts();
    if (accounts && !accountsPartial) return;
    if (accountsLoading) return await accountsLoading;
    const requestId = ++accountsRequestId;
    const loading = (async () => {
      try {
        const res = await chrome.runtime.sendMessage({ action: Actions.NOTEBOOK_LM_ACCOUNTS });
        if (!active || !chrome?.runtime?.id || requestId !== accountsRequestId) return;
        if (!res?.ok || !Array.isArray(res.accounts) || res.accounts.length === 0
          || !Number.isFinite(res.at) || Date.now() < res.at
          || Date.now() - res.at >= NotebookLm.ACCOUNTS_CACHE_TTL_MS) return;
        accounts = res.accounts;
        accountsAt = res.at;
        accountsPartial = res.partial === true;
        clearTimeout(accountsExpiryTimer);
        accountsExpiryTimer = setTimeout(() => {
          accountsExpiryTimer = null;
          if (!active) return;
          expireAccounts();
          if (rootEl?.isConnected) void loadNotebooks();
        }, Math.max(1, accountsAt + NotebookLm.ACCOUNTS_CACHE_TTL_MS - Date.now()));
        if (!panelEl || panelState === "error") return;
        if (panelState === "list") renderPanelList();
        else renderPanelLoading();
      } catch {
      }
    })();
    accountsLoading = loading;
    try { await loading; } finally {
      if (accountsLoading === loading) accountsLoading = null;
    }
  }

  /** 画面に出している送信先のメール（分かるときだけ）。background がページの実アカウントと照合する。 */
  function shownAccount() {
    const email = accounts?.find((a) => a.index === accountIndex)?.email;
    return email ? { accountEmail: email } : {};
  }

  /** ログイン順が変わった: 古いアカウント一覧を捨てる（次の読込で取り直す）。 */
  function forgetAccounts() {
    accountsRequestId++;
    accountsLoading = null;
    accounts = null;
    accountsAt = 0;
  }

  /** 送信先の選び直しを案内する。アカウント一覧は必要なときだけ1回取り直し、候補は読まない。 */
  async function showAccountNotice(text) {
    accountNotice = text;
    notebooks = null;
    notebooksRequestId++;
    const hadFocus = !!panelEl?.contains(document.activeElement);
    renderPanelError(text);
    await loadAccounts();
    if (accountNotice !== text || !panelEl || !accounts) return;
    renderPanelShell(() => {
      const msg = document.createElement("div");
      msg.className = "__cpa-nlm-msg __cpa-nlm-msg--error";
      msg.textContent = text;
      return [msg];
    });
    if (hadFocus && document.activeElement === document.body) {
      findByFocusKey("account")?.focus({ preventScroll: true });
    }
  }

  async function loadNotebooks() {
    if (!active || !chrome?.runtime?.id || accountNotice) return;
    expireAccounts();
    if (!accounts) {
      notebooks = null;
      if (panelEl) renderPanelLoading();
    }
    const requestId = ++notebooksRequestId;
    const requestedAccount = accountIndex;
    const isCurrent = () => active && chrome?.runtime?.id
      && requestId === notebooksRequestId && requestedAccount === accountIndex;
    try {
      await loadAccounts();
      if (!isCurrent()) return;
      const res = await chrome.runtime.sendMessage({ action: Actions.NOTEBOOK_LM_LIST, data: { accountIndex: requestedAccount, ...shownAccount() } });
      if (expireAccounts()) { void loadNotebooks(); return; }
      if (!isCurrent()) return;
      if (res?.error === "account-changed") {
        forgetAccounts();
        await showAccountNotice(formatError(res.error));
        return;
      }
      if (!res?.ok) {
        if (panelEl && !notebooks) renderPanelError(formatError(res?.error));
        return;
      }
      notebooks = res.notebooks ?? [];
      if (panelEl) renderPanelList();
    } catch {
      if (!isCurrent()) return;
      if (panelEl && !notebooks) renderPanelError(formatError("rpc-failed"));
    }
  }

  /**
   * エラーコードをロケールメッセージに翻訳する。
   * 「未ログイン」と「NotebookLM 側の仕様変更」を別文言にする（/rere RC-J）。
   * 旧実装は両方を「ログインしてください」に潰していて、ログイン済みユーザーを誤誘導していた。
   */
  function formatError(code) {
    switch (code) {
      case "account-changed":
        return i18n("nlmErrorAccountChanged", "Couldn't confirm the selected Google account. Choose the destination again.");
      case "not-authorized":
        return i18n("nlmErrorAuth", "Please sign in to Gemini Notebook");
      case "protocol-changed":
        return i18n("nlmErrorProtocol", "Can't connect — Gemini Notebook changed its interface");
      case "network-failed":
        return i18n("nlmErrorNetwork", "Could not reach Gemini Notebook");
      case "notebook-full":
        return i18n("nlmErrorFull", "This notebook has reached its source limit");
      case "no-urls":
        return i18n("nlmErrorNoUrls", "No videos found to send");
      case "create-failed":
      case "add-failed":
      case "rpc-failed":
        return i18n("nlmErrorRpc", "Failed to send to Gemini Notebook");
      default:
        return i18n("nlmErrorUnknown", "Failed to send to Gemini Notebook");
    }
  }

  /**
   * 送信本体。notebookId が null なら新規ノートブックを作る。
   * 完了したら作成／追加先のノートブックを新しいタブで開く。
   *
   * @param {string|null} notebookId 送信先。null で新規作成
   * @param {number} existingSources 既存ソース数（残容量の計算に使う）
   */
  async function send(notebookId, existingSources = 0) {
    if (!active || sending || !chrome?.runtime?.id) return;
    const expired = expireAccounts();
    accountNotice = "";
    if (expired || (accountsLoading && !shownAccount().accountEmail)) {
      if (!expired) {
        notebooks = null;
        renderPanelLoading();
      }
      void loadNotebooks();
      return;
    }
    const kind = detectPageKind();
    if (!kind) return;
    const urls = collectUrls(kind);
    if (urls.length === 0) {
      renderPanelError(formatError("no-urls"));
      return;
    }
    sending = true;
    clearResultHold();
    let resultShown = false;
    closePanel();
    if (btnEl) btnEl.textContent = sendingLabel();
    try {
      const res = await chrome.runtime.sendMessage({
        action: Actions.NOTEBOOK_LM_SEND,
        data: { urls, notebookId, existingSources, accountIndex, ...shownAccount(), title: buildDefaultTitle(kind) },
      });
      if (!chrome?.runtime?.id) return;
      if (res?.ok || res?.url) {
        notebooksRequestId++;
        notebooks = null;
      }
      if (res?.ok) {
        if (res.skipped > 0 && btnEl) {
          resultShown = true;
          btnEl.textContent = `📓 ${i18n("nlmSkipped", "{0} item(s) skipped (source limit)").replace("{0}", String(res.skipped))}`;
        }
        if (!res.opened && res.url) showNotebookLink(res.url);
      } else if (btnEl) {
        resultShown = true;
        btnEl.textContent = `⚠ ${formatError(res?.error)}`;
        if (res?.url) showNotebookLink(res.url);
        if (res?.error === "account-changed") {
          forgetAccounts();
          accountNotice = formatError(res.error);
          if (btnEl.isConnected) openPanel({ keepNotice: true });
          else void showAccountNotice(accountNotice);
        }
      }
    } catch {
      if (btnEl) {
        resultShown = true;
        btnEl.textContent = `⚠ ${formatError("rpc-failed")}`;
      }
    } finally {
      sending = false;
      if (resultShown) holdResult();
      else setTimeout(syncButton, RESULT_HOLD_MS);
    }
  }

  function holdResult() {
    clearResultHold();
    resultHoldTimer = setTimeout(() => {
      resultHoldTimer = null;
      syncButton();
    }, RESULT_HOLD_MS);
  }

  function clearResultHold() {
    clearTimeout(resultHoldTimer);
    resultHoldTimer = null;
  }

  /** ボタンの上に「ノートブックを開く」リンクを出す（新しいタブが開けなかったときの受け皿）。 */
  function showNotebookLink(url) {
    if (!rootEl) return;
    closePanel();
    panelState = "error";
    panelEl = document.createElement("div");
    panelEl.className = PANEL_CLASS;
    const link = document.createElement("a");
    link.className = "__cpa-nlm-item __cpa-nlm-item--new";
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = i18n("nlmOpenNotebook", "Open the notebook that was created");
    panelEl.appendChild(link);
    document.body.appendChild(panelEl);
    positionPanel();
    document.addEventListener("click", onOutsideClick, true);
    document.addEventListener("keydown", onPanelKeydown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", closePanel, true);
  }


  function scheduleRescan() {
    if (rescanScheduled) return;
    rescanScheduled = true;
    requestAnimationFrame(runRescan);
    rescanFallbackTimer = setTimeout(runRescan, RESCAN_FALLBACK_MS);
  }

  function runRescan() {
    if (!rescanScheduled) return;
    rescanScheduled = false;
    if (rescanFallbackTimer !== null) {
      clearTimeout(rescanFallbackTimer);
      rescanFallbackTimer = null;
    }
    if (!active) return;
    const now = Date.now();
    const wait = COUNT_REFRESH_MS - (now - lastCountAt);
    if (wait > 0) {
      if (trailingCountTimer === null) {
        trailingCountTimer = setTimeout(() => {
          trailingCountTimer = null;
          if (!active) return;
          lastCountAt = Date.now();
          syncButton();
        }, wait);
      }
      return;
    }
    lastCountAt = now;
    syncButton();
  }

  function activate() {
    if (active) return;
    active = true;
    ensureUi();
    syncButton();
    mutationObserver = new MutationObserver(() => {
      if (!chrome?.runtime?.id) { deactivate(); return; }
      if (!active) return;
      scheduleRescan();
    });
    mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener("yt-navigate-finish", onYtNavigateFinish, true);
    document.addEventListener(SearchFixer.NG_WORD_HIDDEN_EVENT, scheduleRescan);
  }

  function deactivate() {
    if (!active && !rootEl) return;
    active = false;
    notebooksRequestId++;
    accountsRequestId++;
    clearTimeout(accountsExpiryTimer);
    accountsExpiryTimer = null;
    accountsLoading = null;
    accounts = null;
    accountsAt = 0;
    prefetchStarted = false;
    accountNotice = "";
    try { mutationObserver?.disconnect(); } catch {}
    mutationObserver = null;
    try { document.removeEventListener("yt-navigate-finish", onYtNavigateFinish, true); } catch {}
    try { document.removeEventListener(SearchFixer.NG_WORD_HIDDEN_EVENT, scheduleRescan); } catch {}
    clearTrailingCountTimer();
    clearResultHold();
    removeUi();
    notebooks = null;
  }

  /** トレーリング再計算タイマーを解除する（deactivate で呼ぶ）。 */
  function clearTrailingCountTimer() {
    if (trailingCountTimer !== null) {
      clearTimeout(trailingCountTimer);
      trailingCountTimer = null;
    }
    if (rescanFallbackTimer !== null) {
      clearTimeout(rescanFallbackTimer);
      rescanFallbackTimer = null;
    }
    rescanScheduled = false;
  }

  function onYtNavigateFinish() {
    if (!active) return;
    clearResultHold();
    requestAnimationFrame(() => {
      if (!active) return;
      lastCountAt = 0;
      syncButton();
    });
  }

  function computeActive(masterRaw, featuresRaw) {
    if (masterRaw !== true) return false;
    return SearchFixer.mergeFeatures(featuresRaw).notebookLmSend === true;
  }

  CleanerCore.subscribeStored({
    keys: [
      StorageKeys.SEARCH_FIXER_ENABLED,
      StorageKeys.SEARCH_FIXER_FEATURES,
      StorageKeys.NOTEBOOK_LM_ACCOUNT_INDEX,
    ],
    changeKeys: [StorageKeys.SEARCH_FIXER_ENABLED, StorageKeys.SEARCH_FIXER_FEATURES, StorageKeys.NOTEBOOK_LM_ACCOUNT_INDEX],
    applyAction: Actions.APPLY_SEARCH_FIXER_CS,
    onStored(stored) {
      const nextAccountIndex = NotebookLm.normalizeAccountIndex(stored[StorageKeys.NOTEBOOK_LM_ACCOUNT_INDEX]);
      const accountChanged = nextAccountIndex !== accountIndex;
      if (accountChanged) {
        accountIndex = nextAccountIndex;
        accountNotice = "";
        notebooksRequestId++;
        notebooks = null;
      }
      if (computeActive(stored[StorageKeys.SEARCH_FIXER_ENABLED], stored[StorageKeys.SEARCH_FIXER_FEATURES])) {
        const wasActive = active;
        activate();
        if (accountChanged && wasActive) {
          if (panelEl) renderPanelLoading();
          if (panelEl || prefetchStarted) void loadNotebooks();
        }
      } else {
        deactivate();
      }
    },
  });

  window.addEventListener("pagehide", (ev) => {
    if (ev.persisted) return;
    deactivate();
  });
})();
