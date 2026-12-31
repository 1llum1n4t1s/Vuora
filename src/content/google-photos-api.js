"use strict";

/**
 * Google フォトとの通信（isolated world）。
 *
 * 公開 API では利用者のライブラリ全体を扱えないため、Google フォトの Web アプリ自身が使う内部の窓口
 * （batchexecute）を、開いているページと同じオリジンへ呼ぶ。送信先は photos.google.com と、
 * 応答に含まれる Google の画像配信（サムネイル）だけ。結果は呼び出し側のメモリにだけ渡し、保存しない。
 *
 * 仕様は非公開で予告なく変わりうる。形が想定と違うときは「0 件」とせず必ず例外にする。
 */
(() => {
  if (globalThis.__cpaGooglePhotosApi) return;
  const Core = globalThis.__cpaGooglePhotos;
  const CHANNEL = "__cpa_google_photos_tokens_v1";
  const TOKEN_TIMEOUT_MS = 5000;
  const REQUEST_TIMEOUT_MS = 60000;
  /** 写真を動かす呼び出しの試行回数と、やり直すまでの間隔の上限。何百回も続けて送るので、一時的な不調で全体を止めない。 */
  const MOVE_ATTEMPTS = 6;
  const MOVE_WAIT_MS = 30000;
  const ATTEMPTS = 3;
  /** 内部の窓口がログインの失効として返す状態コード。 */
  const SIGN_IN_STATUSES = [400, 401, 403];
  const BATCH = 100;
  /** ゴミ箱への移動・復元の 1 回分。 */
  const MOVE_BATCH = 500;
  /** 一覧を並行して読むときの、1 区間の長さと重なり（撮影日時の並びが前後しても漏らさないため）。 */
  const SPAN_MS = 90 * 24 * 60 * 60 * 1000;
  const OVERLAP_MS = 24 * 60 * 60 * 1000;
  /** 一覧以外の呼び出しの同時実行数。 */
  const RPC_LIMIT = 12;
  /** サムネイルの同時取得数。画像配信は 1 本の接続に多数の要求を重ねられる（HTTP/2・3）ので多めにする。 */
  const THUMB_LIMIT = 128;
  const THUMB_MINIMUM = 6;
  /** 混雑（429・503）を返されたときの試行回数。全員で待ってからやり直すので、普通の失敗より多く試す。 */
  const BUSY_ATTEMPTS = 6;
  let thumbWidth = THUMB_LIMIT;
  /** これまでに読めたサムネイルの数。混雑が全体のものか、その写真だけのものかを見分ける。 */
  let thumbsRead = 0;
  /** 混雑を返されたあと、次に送ってよい時刻。画像配信と内部の窓口は別のサーバーなので分ける。 */
  const thumbGate = { resumeAt: 0 };
  const rpcGate = { resumeAt: 0 };
  /** 同じ続きの印が返り続けたときの歯止め（500 件 × 4000 = 200 万件）。 */
  const MAX_PAGES = 4000;

  class SignInError extends Error {}
  /** 送る直前に止められた。sent は、それより前の試行を送っていて結果が分からないこと。 */
  class StoppedError extends Error {
    constructor(sent) { super("stopped"); this.sent = sent; }
  }
  class HttpError extends Error {
    constructor(status) { super("HTTP " + status); this.status = status; }
  }

  /** 画像配信の混雑が、休ませても解けない。残りも読めないので、呼び出し側は取得をやめる。 */
  class BusyError extends HttpError {}

  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  const isBusy = (error) => error instanceof HttpError && (error.status === 429 || error.status === 503);

  /** 混雑で休んでいる間は待つ。 */
  async function passGate(gate, signal) {
    const rest = gate.resumeAt - Date.now();
    if (rest > 0) await wait(rest, signal);
  }

  /** 同じ窓口の取得を全部休ませる。すでに休んでいる間に返った混雑（同時に送った分）なら false。 */
  function closeGate(gate, attempt) {
    const first = Date.now() >= gate.resumeAt;
    gate.resumeAt = Math.max(gate.resumeAt, Date.now() + 2000 * attempt);
    return first;
  }

  /** ページの値を MAIN world から受け取る。未ログイン・読めないときは SignInError。 */
  function readTokens() {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const finish = (error, value) => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => finish(new SignInError("tokens timeout")), TOKEN_TIMEOUT_MS);
      function onMessage(event) {
        if (event.source !== window || event.origin !== location.origin || typeof event.data !== "string") return;
        let data;
        try { data = JSON.parse(event.data); } catch { return; }
        if (data?.channel !== CHANNEL || data.type !== "tokens" || data.id !== id) return;
        // path は同じオリジン内の絶対パスだけを受け付ける。
        if (!data.at || !/^\/(?:[\w-]+\/)+$/.test(data.path)) finish(new SignInError("tokens missing"));
        else finish(null, data);
      }
      window.addEventListener("message", onMessage);
      window.postMessage(JSON.stringify({ channel: CHANNEL, type: "request", id }), location.origin);
    });
  }

  /**
   * 1 回の呼び出し。通信の失敗・429・5xx だけ間隔を空けて再試行する。読み取り（signal あり）は、混雑なら
   * 全体を休ませて多めに試す。写真を動かす呼び出し（signal なし）は、どの一時的な失敗でも間隔を延ばしながら多めに試す。
   * 同じ写真をもう一度送っても結果は変わらない。
   * canSend は写真を動かす呼び出し用。送る直前に毎回確かめ、false なら送らずに StoppedError にする
   * stop は、やり直すまでの待ち時間を切り上げる合図（送信中の通信は、結果が分からなくなるため中断しない）。
   */
  async function call(rpcid, args, signal, canSend = () => true, stop = undefined) {
    // 失敗の例外には、1 度でも送ったか（結果が分からないか）を sent で付ける。
    let sent = false;
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      try {
        if (signal) await passGate(rpcGate, signal);
        // 長い作業の途中で値が更新されても使えるよう、毎回ページから読む。
        const tokens = await readTokens();
        const query = new URLSearchParams({
          rpcids: rpcid, "source-path": location.pathname, "f.sid": tokens.sid, bl: tokens.bl, pageId: "none", rt: "c",
        });
        if (tokens.rapt) query.set("rapt", tokens.rapt);
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        if (!canSend()) throw new StoppedError(sent);
        const sentBefore = sent;
        sent = true;
        const response = await fetch(location.origin + tokens.path + "data/batchexecute?" + query, {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
          body: new URLSearchParams({
            "f.req": JSON.stringify([[[rpcid, JSON.stringify(args), null, "generic"]]]), at: tokens.at,
          }).toString(),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        // トークンかセッションの失効は、ページを再読み込みするまで直らない。拒否された試行は処理されていない。
        if (SIGN_IN_STATUSES.includes(response.status)) {
          sent = sentBefore;
          throw new SignInError("HTTP " + response.status);
        }
        if (!response.ok) throw new HttpError(response.status);
        return Core.parseEnvelope(rpcid, await response.text());
      } catch (error) {
        signal?.throwIfAborted();
        const permanent = error instanceof SignInError || error instanceof StoppedError || error instanceof Core.FormatError
          || (error instanceof HttpError && error.status < 500 && error.status !== 429);
        const pausing = Boolean(signal) && isBusy(error);
        if (permanent || attempt >= (!signal ? MOVE_ATTEMPTS : pausing ? BUSY_ATTEMPTS : ATTEMPTS)) {
          throw signal ? error : Object.assign(error, { sent });
        }
        if (!signal) {
          // 遅くなった理由（時間切れ・429 など）を後から確かめられるようにする。写真の情報は出さない。
          console.warn("[Vuora] Google フォトの移動・復元をやり直します: " + attempt + " 回目, " + error.name + " " + error.message + ", " + Math.round((Date.now() - startedAt) / 1000) + " 秒経過");
          // 裏のタブでは短いタイマーの繰り返しが 1 分おきに間引かれるので、1 回で待つ。止める指示では待つのだけをやめる。
          await wait(Math.min(1000 * 2 ** attempt, MOVE_WAIT_MS), stop).catch(() => {});
        } else if (pausing) closeGate(rpcGate, attempt);
        else await wait(1000 * attempt, signal);
      }
    }
  }

  /** 続きの印をたどって全ページを読む。onPage が false を返したらそこで終える。同じ印が戻ったら失敗にする。 */
  async function eachPage(fetchPage, onPage) {
    const seen = new Set();
    let token = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await fetchPage(token);
      if (onPage(result) === false || !result.next) return;
      if (seen.has(result.next)) break;
      seen.add(result.next);
      token = result.next;
    }
    throw new Core.FormatError("paging did not end");
  }

  /**
   * ライブラリの一覧を、撮影日時の新しい順に区切って並行して読む。続きの印は前のページを読まないと得られないが、
   * 「この日時以前」を指定すれば途中から読み始められる。
   * onPage は、これまでの件数と、今読めた項目を受け取る（読み終わる前から次の作業を始めるため）。
   * @returns {Promise<{items: object[], skipped: number}>} skipped は読めずに除いた行の数（区間の重なりは重ねて数えうる）
   */
  async function listLibrary(signal, onPage) {
    const items = [];
    const seen = new Set();
    let skipped = 0;
    /** これより新しい範囲は、読んだか、どれかの担当が読んでいる。 */
    let cursor = 0;
    let ended = false;
    /** 「この日時以前」の写真が無いと返った日時のうち、最も新しいもの。 */
    let emptyBefore = 0;
    const take = (page, start = 0) => {
      const added = page.items.filter((item) => !seen.has(item.mediaKey) && seen.add(item.mediaKey));
      for (const item of added) items.push(item);
      skipped += page.skipped;
      onPage(items.length, added);
      if (!page.next) {
        ended = true;
        if (page.items.length + page.skipped === 0) emptyBefore = Math.max(emptyBefore, start);
      }
      // 撮影日時の分からない項目（0）は、位置の目安にしない。
      return page.items.findLast((item) => item.takenAt > 0)?.takenAt ?? Infinity;
    };
    const fetchPage = async (token, before) => Core.parseLibraryPage(await call("lcxiM", [token, before, 500, null, 1, 3], signal));

    const first = await fetchPage(null, null);
    cursor = take(first) + OVERLAP_MS;
    if (ended) return { items, skipped };
    if (cursor === Infinity) {
      // 日時で区切れないので、続きの印だけで読む。
      await eachPage((token) => fetchPage(token ?? first.next, null), (page) => { take(page); });
      return { items, skipped };
    }
    await pool(Array.from({ length: RPC_LIMIT }), RPC_LIMIT, async () => {
      while (!ended && cursor > 0) {
        const start = cursor;
        const end = start - SPAN_MS;
        cursor = end;
        let from = start;
        await eachPage((token) => fetchPage(token, token ? null : start), (page) => {
          const last = take(page, from);
          if (page.items.length + page.skipped > 0) from = 0;
          if (last === Infinity) return true;
          // 写真の少ない時期は 1 ページで何区間も進むので、その分は読み始めない。
          cursor = Math.min(cursor, last + OVERLAP_MS);
          return end <= 0 || last >= end - OVERLAP_MS;
        });
      }
    });
    if (emptyBefore > 0) await confirmEnd();
    return { items, skipped };

    /**
     * 最も古い写真より前から読み始めた区間は、空で返る。空の応答だけで読み終わりとせず、読めた最も古い写真から最後まで
     * 読み直して確かめる。その写真が返らないか、無いはずの古い写真が見つかれば、一覧が欠けているので失敗にする。
     */
    async function confirmEnd() {
      const oldest = items.reduce((min, item) => (item.takenAt > 0 ? Math.min(min, item.takenAt) : min), Infinity);
      let rows = 0;
      await eachPage((token) => fetchPage(token, token ? null : oldest + OVERLAP_MS), (page) => {
        rows += page.items.length;
        take(page);
      });
      if (rows === 0 || items.some((item) => item.takenAt > 0 && item.takenAt < emptyBefore - OVERLAP_MS)) {
        throw new Core.FormatError("library: missing range");
      }
    }
  }

  /** どれかのアルバムに入っている写真の dedupKey。1 冊でも読めなければ失敗（保護漏れを防ぐ）。
   * @returns {Promise<{keys: Set<string>, short: number}>} short は、件数より少ない中身しか返らなかった、または件数が分からず空だったアルバムの数
   */
  async function listAlbumKeys(signal, onProgress) {
    const albums = [];
    await eachPage(
      async (token) => Core.parseAlbumsPage(await call("Z5xsfc", [token, null, null, null, 1, null, null, 100, [2], 5], signal)),
      (page) => { albums.push(...page.albums); });
    const keys = new Set();
    let short = 0;
    let done = 0;
    await pool(albums, RPC_LIMIT, async ({ key: album, count }) => {
      let rows = 0;
      await eachPage(
        async (token) => Core.parseAlbumItemsPage(await call("snAcKc", [album, token, null, null], signal)),
        (page) => { rows += page.dedupKeys.length; for (const key of page.dedupKeys) keys.add(key); });
      if (rows === 0 && count > 0) throw new Core.FormatError("album: items missing");
      if (count === null ? rows === 0 : rows < count) short++;
      onProgress(++done, albums.length);
    });
    // 件数の分からないアルバムがあるのに 1 件も得られないのは、中身の形が変わったとみなす。
    if (keys.size === 0 && albums.some((album) => album.count === null)) throw new Core.FormatError("albums: no items");
    return { keys, short };
  }

  /** 項目にファイル名と容量を書き込む。 */
  async function fillInfo(items, signal, onProgress) {
    const byKey = new Map(items.map((item) => [item.mediaKey, item]));
    let done = 0;
    await pool(Core.chunk(items, BATCH), RPC_LIMIT, async (part) => {
      const fields = Array(36).fill(null);
      fields[24] = [];
      fields[35] = [];
      const payload = await call("EWgK9e", [[[part.map((item) => [item.mediaKey])], [fields]]], signal);
      const details = Core.parseInfo(payload);
      if (details.length === 0) throw new Core.FormatError("info: no details");
      for (const info of details) {
        const item = byKey.get(info.mediaKey);
        if (item) Object.assign(item, { fileName: info.fileName, size: info.size, spaceTaken: info.spaceTaken });
      }
      done += part.length;
      onProgress(done, items.length);
    });
  }

  async function readStorage(signal) {
    return Core.parseStorage(await call("EzwWhf", [], signal));
  }

  const moveToTrash = (dedupKeys, canSend, stop) => call("XwAOJf", [null, 1, dedupKeys, 3], undefined, canSend, stop);
  const restore = (dedupKeys, canSend, stop) => call("XwAOJf", [null, 3, dedupKeys, 2], undefined, canSend, stop);

  /** 指紋用の小さなサムネイルを読み、32×32 の RGBA を返す。 */
  async function readThumb(item, signal) {
    const readBefore = thumbsRead;
    for (let attempt = 1; ; attempt++) {
      try {
        await passGate(thumbGate, signal);
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const response = await fetch(item.thumb + "=w128-h128", {
          credentials: "include", signal: AbortSignal.any([signal, timeout]),
        });
        if (!response.ok) throw new HttpError(response.status);
        thumbsRead++;
        const bitmap = await createImageBitmap(await response.blob());
        try {
          const canvas = new OffscreenCanvas(Core.SIDE, Core.SIDE);
          const context = canvas.getContext("2d", { willReadFrequently: true });
          context.imageSmoothingQuality = "high";
          // 透明な部分の色は読むたびに揺れるので、白い紙に置いた見た目にそろえる。
          context.fillStyle = "#fff";
          context.fillRect(0, 0, Core.SIDE, Core.SIDE);
          context.drawImage(bitmap, 0, 0, Core.SIDE, Core.SIDE);
          return context.getImageData(0, 0, Core.SIDE, Core.SIDE).data;
        } finally { bitmap.close(); }
      } catch (error) {
        signal.throwIfAborted();
        const busy = isBusy(error);
        if (busy && attempt >= BUSY_ATTEMPTS && thumbsRead === readBefore) throw new BusyError(error.status);
        if (attempt >= (busy ? BUSY_ATTEMPTS : ATTEMPTS) || (error instanceof HttpError && error.status < 500 && !busy)) throw error;
        if (busy) {
          // 全部の取得を休ませ、同時取得数も減らす。同じ混雑で返った分をまとめて 1 回と数える。
          if (closeGate(thumbGate, attempt)) thumbWidth = Math.max(THUMB_MINIMUM, thumbWidth >> 1);
        } else await wait(1000 * attempt, signal);
      }
    }
  }

  /** 同時実行数を limit までに抑えて全件を処理する。1 件でも投げたら残りを始めない。 */
  async function pool(items, limit, task) {
    let next = 0;
    let failed = false;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!failed && next < items.length) {
        const item = items[next++];
        try { await task(item); } catch (error) { failed = true; throw error; }
      }
    }));
  }

  globalThis.__cpaGooglePhotosApi = Object.freeze({
    MOVE_BATCH, thumbWidth: () => thumbWidth, resetThumbWidth: () => { thumbWidth = THUMB_LIMIT; }, SignInError, StoppedError, BusyError, pool, listLibrary, listAlbumKeys, fillInfo, readStorage, readThumb, moveToTrash, restore,
  });
})();
