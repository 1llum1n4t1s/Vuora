// メモ帳の背景保存。popup との port 通信、デバウンス保存、暗号化しての local 保存を担う。
// service worker は止まりうるため、状態は毎回 storage から読み、メモリに持つのは未保存の平文（最長1秒）だけにする。
(() => {
  "use strict";
  const K = StorageKeys;
  const PORT_NAME = "vuora-memo";
  const DEBOUNCE_MS = 1000;
  const ports = new Set();
  // 保存待ち・保存に失敗した編集。古い順で、平文はここにだけ持つ（storage・ログには出さない）。
  // { id, text, seq, port, seen, root, failed }。id は本文が変わるたびに新しくし、まだ版になっていない本文の baseId として popup へ渡す。
  // seen は、この本文が元にした版・編集の識別子（Set）。保管庫の版がここに無ければ、見ていない版なので退避してから書く。
  // root は seen のうち保存済みの版。service worker が止まって id が分からなくなっても、popup が元の版を示せるよう state で渡す。
  const edits = [];
  let writing = null; // 書込み中の編集。本文を差し替えてはいけない。
  let changes = 0; // edits を変えるたびに増やす。state を組み立てる間に古くなったことを知るため。
  let timer = null;
  let ownWrite = ""; //自分が書いた保管庫の識別。自分の保存を popup へ送り返さないため。
  let editWrite = null; // 最後に編集で書いた版と、書く前の編集の id（{ id, token }）。書く前の本文を元にした編集を、書いた後も見分けるため。
  const lastSent = new WeakMap(); // port ごとの最後の編集（{ id, base }）。base が同じまま届いた編集は、その続きを書いたもの。
  // 保管庫・鍵・同期状態の読み書きを1本にそろえる（同期側も使う）。
  let chain = Promise.resolve();
  const enqueue = (operation) => {
    const run = chain.then(operation);
    chain = run.catch(() => {});
    return run;
  };

  const compareStamp = (a, b) => {
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
    }
    return 0;
  };
  const stampId = (vault) => `${vault.keyId}/${vault.rev}/${vault.stamp.join(",")}`;
  const nextStamp = (prev, device) => {
    const now = Date.now();
    if (Array.isArray(prev) && prev[0] >= now) return [prev[0], prev[1] + 1, device];
    return [now, 0, device];
  };
  // 退避の origin が "local"（この PC の以前の版）なら専用の区切り、それ以外は別 PC の版用の区切りを引く。
  const separator = (origin) => {
    let text = "";
    const key = origin === "local" ? "memoConflictSeparatorLocal" : "memoConflictSeparator";
    try { text = chrome.i18n?.getMessage?.(key) || ""; } catch { /* 既定の区切りを使う */ }
    return `\n\n${text || "----------"}\n\n`;
  };

  // 復号に失敗したら null。鍵・平文はエラーにも載せない。
  async function readText(vault, raw) {
    try {
      if (!vault || typeof raw !== "string") return null;
      return await MemoCrypto.decrypt(await MemoCrypto.importKey(raw), vault.keyId, vault.rev, vault);
    } catch { return null; }
  }

  // 既存の退避の出所と今回の出所から、退避全体の出所 merged と、本文の先頭へ区切りを付けるときの出所 headOrigin（不要なら null）を決める純粋関数。
  function mergeOrigin(existingOrigin, origin) {
    const prior = existingOrigin || "local";
    const merged = prior === origin ? origin : "mixed";
    return { merged, headOrigin: merged === "mixed" && prior !== "mixed" ? prior : null };
  }

  // 負けた側の暗号文を memoConflict の形へ。同じ平文なら不要、既存の退避があれば平文を連結して残す。origin は "local" | "remote"。
  async function buildConflict(loserVault, loserRaw, winnerVault, winnerRaw, existing, origin) {
    if (!loserVault || !loserRaw) return existing || null;
    const loserText = await readText(loserVault, loserRaw);
    if (loserText === "") return existing || null;
    if (loserText !== null && loserText === await readText(winnerVault, winnerRaw)) return existing || null;
    if (!existing) return { keyId: loserVault.keyId, raw: loserRaw, rev: loserVault.rev, iv: loserVault.iv, ct: loserVault.ct, origin };
    const old = await readText(existing, existing.raw);
    if (loserText === null) return existing;
    // 読めない退避は取り出せないので、読める負け側で置き換える（残すと、この後の退避がすべて捨てられる）。
    if (old === null) return { keyId: loserVault.keyId, raw: loserRaw, rev: loserVault.rev, iv: loserVault.iv, ct: loserVault.ct, origin };
    // 区切りは各部分の出所ごとに入れ、全体の origin は出所が混在すれば "mixed" にする。
    // 単独出所から混在に変わるときは、先頭の部分にも自分の出所の区切りを付けて保存する（mixed の本文は先頭が区切りで始まる）。
    const { merged, headOrigin } = mergeOrigin(existing.origin, origin);
    const head = headOrigin ? separator(headOrigin) : "";
    const enc = await MemoCrypto.encrypt(await MemoCrypto.importKey(winnerRaw), winnerVault.keyId, winnerVault.rev,
      head + old + separator(origin) + loserText);
    return { keyId: winnerVault.keyId, raw: winnerRaw, rev: winnerVault.rev, iv: enc.iv, ct: enc.ct, origin: merged };
  }

  async function readState() {
    const s = await chrome.storage.local.get([K.MEMO_VAULT, K.MEMO_KEY, K.MEMO_CONFLICT, K.MEMO_SYNC_STATUS]);
    let text = "";
    let unreadable = false;
    const vault = s[K.MEMO_VAULT];
    if (vault) {
      const key = s[K.MEMO_KEY];
      const plain = key && key.keyId === vault.keyId ? await readText(vault, key.raw) : null;
      if (plain === null) unreadable = true;
      else text = plain;
    }
    // まだ書けていない編集があれば、いちばん新しいものを見せる。
    const edit = edits.at(-1);
    if (edit) {
      text = edit.text;
      unreadable = false;
    }
    const conflict = s[K.MEMO_CONFLICT];
    // baseId はその本文の版の識別子。まだ版になっていない編集なら、その編集の id。
    const state = {
      text, bytes: MemoCrypto.storedBytes(text), limit: MemoCrypto.LIMIT_BYTES, baseId: edit ? edit.id : (vault ? stampId(vault) : ""),
      sync: s[K.MEMO_SYNC_STATUS] || "off", conflict: Boolean(conflict),
    };
    if (edit) {
      state.unsaved = edits.some((e) => e.failed) ? "failed" : "saving";
      state.rootId = edit.root;
    }
    if (conflict) {
      state.conflictOrigin = ["remote", "mixed"].includes(conflict.origin) ? conflict.origin : "local";
      state.conflictId = conflict.iv; // 破棄するとき、表示中の退避と同じものかを確かめるため。
    }
    if (unreadable) state.unreadable = true;
    return state;
  }
  async function buildState() {
    for (;;) {
      const before = changes;
      const state = await readState();
      // 読む間に編集や保存があれば読み直す（古い本文を送ると、popup の入力が巻き戻る）。
      if (before === changes) return state;
    }
  }

  function broadcast(message, except = null) {
    for (const port of ports) {
      if (port === except) continue;
      try { port.postMessage(message); } catch { ports.delete(port); }
    }
  }
  // state は組み立てた順に送る（後から組み立てたものが先に届くと、popup が古い本文へ戻る）。
  let stateChain = Promise.resolve();
  function sendState(send) {
    const run = stateChain.then(async () => { send(await buildState()); });
    stateChain = run.catch(() => {});
    return run;
  }
  async function broadcastState(except = null) {
    if (![...ports].some((port) => port !== except)) return;
    try { await sendState((state) => broadcast({ event: "state", ...state }, except)); } catch { /* 次の操作で再送される */ }
  }

  // 上限を超える退避を分ける。head は上限に収まる先頭、rest は残り。後半に改行があればそこで、なければ文字を割らない位置で切る。
  function splitToLimit(text) {
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (MemoCrypto.storedBytes(text.slice(0, mid)) <= MemoCrypto.LIMIT_BYTES) low = mid;
      else high = mid - 1;
    }
    // 先頭寄りの改行で切ると残りがほとんど減らないので、後半の改行だけを使う。
    const newline = text.lastIndexOf("\n", low - 1) + 1;
    if (newline > low / 2) low = newline;
    else if (text.codePointAt(low - 1) > 0xffff) low -= 1;
    return { head: text.slice(0, low), rest: text.slice(low) };
  }

  // enqueue の内側で呼ぶ。初回は鍵を生成し、鍵・保管庫・端末IDを1回の書込にまとめる。
  // edit は popup の編集（退避の追記は null）。edit が元にしていない版を上書きするときは、その版を先に退避する。
  // rest は退避の追記で本文に収まらなかった残り（{ text, origin }）。本文と同じ書込みで新しい退避にする。
  async function persistLocked(text, edit = null, rest = null) {
    const s = await chrome.storage.local.get([K.MEMO_VAULT, K.MEMO_KEY, K.MEMO_SYNC_STATE, K.MEMO_CONFLICT]);
    const out = {};
    const oldKey = s[K.MEMO_KEY];
    let key = oldKey;
    if (!key || typeof key.raw !== "string" || typeof key.keyId !== "string") {
      key = await MemoCrypto.generateKey();
      out[K.MEMO_KEY] = { keyId: key.keyId, raw: key.raw };
    }
    const state = s[K.MEMO_SYNC_STATE] || {};
    const device = state.device || crypto.randomUUID();
    if (!state.device) out[K.MEMO_SYNC_STATE] = { ...state, device };
    const prev = s[K.MEMO_VAULT];
    const prevRaw = prev && oldKey && oldKey.keyId === prev.keyId ? oldKey.raw : null;
    // 鍵が無い・復号できない保管庫は退避もできないので、編集で上書きせず失敗にする。
    if (edit && prev && await readText(prev, prevRaw) === null) throw new Error("memo-unreadable");
    const rev = (Number.isSafeInteger(prev?.rev) ? prev.rev : 0) + 1;
    const enc = await MemoCrypto.encrypt(await MemoCrypto.importKey(key.raw), key.keyId, rev, text);
    const vault = { v: 1, keyId: key.keyId, rev, stamp: nextStamp(prev?.stamp, device), iv: enc.iv, ct: enc.ct };
    out[K.MEMO_VAULT] = vault;
    const seen = prev && edit && (edit.seen.has(stampId(prev)) || (editWrite?.id === stampId(prev) && edit.seen.has(editWrite.token)));
    if (edit && prev && !seen) {
      const origin = prev.stamp?.[2] === device ? "local" : "remote";
      const conflict = await buildConflict(prev, prevRaw, vault, key.raw, s[K.MEMO_CONFLICT] || null, origin);
      if (conflict && conflict !== s[K.MEMO_CONFLICT]) out[K.MEMO_CONFLICT] = conflict;
    }
    if (rest) {
      const left = await MemoCrypto.encrypt(await MemoCrypto.importKey(key.raw), key.keyId, rev, rest.text);
      out[K.MEMO_CONFLICT] = { keyId: key.keyId, raw: key.raw, rev, iv: left.iv, ct: left.ct, origin: rest.origin };
    }
    ownWrite = stampId(vault); // onChanged が set の完了より先に来ても自分の書込みと判別できるよう、書込みの前に置く。
    await chrome.storage.local.set(out);
    if (edit) editWrite = { id: stampId(vault), token: edit.id };
    return stampId(vault);
  }
  // next は edit の本文の続きで、edit を置き換えてよいか。
  // 別の popup の続きは、その popup が閉じた後だけ置き換える（開いていれば、その編集の結果を知らせる必要がある）。
  const isContinuation = (edit, next) => next.seen.has(edit.id) && (edit.port === next.port || !ports.has(edit.port));
  // 続きの本文で置き換える。元にした版は、置き換える前の編集のものを保つ（続きを書いた popup がほかに見た版は、この本文に入っていない）。
  const continueWith = (edit, { id, text, seq, port }) => { Object.assign(edit, { id, text, seq, port }); };

  // target までの編集を、古い順に保存する（enqueue の内側で呼ぶ）。書けなければ残りも含めてメモリに残し、次の flush で古いものから書く。
  async function saveEdits(target) {
    while (edits.includes(target)) {
      const edit = edits[0];
      writing = edit;
      let baseId = null;
      try { baseId = await persistLocked(edit.text, edit); } catch { /* 下で失敗として扱う */ }
      writing = null;
      changes += 1;
      if (baseId === null) {
        // 書く間に続きの編集が届いていれば、古いほうは要らない。
        if (edits[1] && isContinuation(edit, edits[1])) {
          continueWith(edit, edits[1]);
          edits.splice(1, 1);
        }
        for (const e of edits) e.failed = true;
        for (const port of new Set(edits.map((e) => e.port))) {
          try { port.postMessage({ event: "saveError", reason: "io" }); } catch { ports.delete(port); }
        }
        await broadcastState();
        return;
      }
      edits.shift();
      for (const e of edits) {
        if (!e.seen.has(edit.id)) continue;
        e.seen.add(baseId);
        e.root = baseId;
      }
      // seq は保存した編集のもの。popup は最後に送った seq と一致したときだけ「編集中」を解除する。
      // seq は popup ごとの連番なので、送った popup だけへ返す。ほかの popup には新しい本文を送る。
      try { edit.port.postMessage({ event: "saved", seq: edit.seq, baseId }); } catch { ports.delete(edit.port); }
      await broadcastState(edit.port);
    }
  }

  // 未保存の編集を今すぐ保存する。失敗しても投げず、popup へ通知する。
  async function flush() {
    clearTimeout(timer);
    timer = null;
    const target = edits.at(-1);
    await enqueue(() => saveEdits(target));
  }

  function onEdit(port, { text, seq, baseId, rootId }) {
    if (MemoCrypto.storedBytes(text) > MemoCrypto.LIMIT_BYTES) {
      // 上限超過は切り捨てず通知だけにする。直前までの未保存の編集とタイマーは捨てない。
      try { port.postMessage({ event: "saveError", reason: "tooLarge" }); } catch { ports.delete(port); }
      return;
    }
    // baseId の無い編集はどの版とも不一致にして、保存済みの本文を退避してから書く。
    const base = typeof baseId === "string" ? baseId : "";
    const root = typeof rootId === "string" ? rootId : base;
    const next = { id: crypto.randomUUID(), text, seq: Number.isSafeInteger(seq) ? seq : null, port, seen: new Set([base, root]), root, failed: false };
    const sent = lastSent.get(port);
    if (sent?.base === base) next.seen.add(sent.id);
    lastSent.set(port, { id: next.id, base });
    const last = edits.at(-1);
    if (last && last !== writing && isContinuation(last, next)) continueWith(last, next);
    else {
      // 続きでない編集は、前の編集を上書きせずに先に保存する。
      if (last && last !== writing) flush();
      edits.push(next);
    }
    changes += 1;
    clearTimeout(timer);
    timer = setTimeout(() => { flush(); }, DEBOUNCE_MS);
  }

  async function resolveConflict(action, conflictId) {
    // 破棄は、表示中の退避だけが対象。先に保存すると、その保存で新しく退避した分まで消してしまう。
    if (action === "append") await flush();
    const res = await enqueue(async () => {
      const s = await chrome.storage.local.get([K.MEMO_VAULT, K.MEMO_KEY, K.MEMO_CONFLICT]);
      const conflict = s[K.MEMO_CONFLICT];
      if (!conflict) return { ok: false, reason: "none" };
      if (action === "discard") {
        // 見ていない退避は消さず、最新の state を返す。
        if (conflict.iv !== conflictId) return { ok: true };
        await chrome.storage.local.remove(K.MEMO_CONFLICT);
        return { ok: true };
      }
      const loser = await readText(conflict, conflict.raw);
      if (loser === null) return { ok: false, reason: "io" };
      const vault = s[K.MEMO_VAULT];
      const key = s[K.MEMO_KEY];
      // 保管庫が復号できないときは、追加で上書きして本文を失わないよう失敗にする。
      const current = vault ? (key && key.keyId === vault.keyId ? await readText(vault, key.raw) : null) : "";
      if (current === null) return { ok: false, reason: "io" };
      // mixed の退避は先頭が区切りで始まるため、ここでは足さない（二重にしない）。
      const text = current ? current + (conflict.origin === "mixed" ? "" : separator(conflict.origin)) + loser : loser;
      if (MemoCrypto.storedBytes(text) > MemoCrypto.LIMIT_BYTES) {
        if (current) return { ok: false, reason: "tooLarge" };
        // 本文が空なら、これ以上短くして収める方法が利用者に無い。収まる分だけ本文へ移し、残りは退避に残す。
        const { head, rest } = splitToLimit(text);
        // mixed の本文は先頭が区切りで始まる約束なので、切った位置の部分の区切りを付け直す。
        const part = head.lastIndexOf(separator("local")) > head.lastIndexOf(separator("remote")) ? "local" : "remote";
        await persistLocked(head, null, { text: (conflict.origin === "mixed" ? separator(part) : "") + rest, origin: conflict.origin });
        return { ok: true };
      }
      await persistLocked(text);
      await chrome.storage.local.remove(K.MEMO_CONFLICT);
      return { ok: true };
    });
    return res;
  }

  async function onMessage(port, msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "edit") {
      if (typeof msg.text === "string") onEdit(port, msg);
      return;
    }
    if (msg.id === undefined) return;
    const reply = (res) => { try { port.postMessage({ id: msg.id, ...res }); } catch { ports.delete(port); } };
    try {
      let res = { ok: false, reason: "badRequest" };
      if (msg.type === "status") res = { ok: true };
      else if (msg.type === "resolveConflict" && (msg.action === "append" || msg.action === "discard")) {
        res = await resolveConflict(msg.action, msg.conflictId);
      }
      if (res.ok) await sendState((state) => reply({ ...res, ...state }));
      else reply(res);
    } catch { reply({ ok: false, reason: "io" }); }
  }

  function onConnect(port) {
    if (port.name !== PORT_NAME) return;
    // popup 以外（content script など）からの接続は拒否する。
    if (!SenderCheck.isFromPopup(port.sender)) {
      port.disconnect();
      return;
    }
    ports.add(port);
    port.onMessage.addListener((msg) => { onMessage(port, msg); });
    // 閉じる前の編集を取りこぼさない。
    port.onDisconnect.addListener(() => {
      ports.delete(port);
      flush();
    });
  }

  chrome.runtime.onConnect.addListener(onConnect);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const vault = changes[K.MEMO_VAULT]?.newValue;
    const external = K.MEMO_VAULT in changes && !(vault && ownWrite === stampId(vault));
    if (external || K.MEMO_CONFLICT in changes || K.MEMO_SYNC_STATUS in changes) broadcastState();
  });

  globalThis.MemoService = { PORT_NAME, enqueue, flush, compareStamp, stampId, separator, readText, buildConflict, buildState, onConnect };
})();
