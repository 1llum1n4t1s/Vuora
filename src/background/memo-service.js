(() => {
  "use strict";
  const K = StorageKeys;
  const PORT_NAME = "vuora-memo";
  const DEBOUNCE_MS = 1000;
  const ports = new Set();
  const edits = [];
  let writing = null;
  let changes = 0;
  let timer = null;
  let ownWrite = "";
  let editWrite = null;
  const lastSent = new WeakMap();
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
  const separator = (origin) => {
    let text = "";
    const key = origin === "local" ? "memoConflictSeparatorLocal" : "memoConflictSeparator";
    try { text = chrome.i18n?.getMessage?.(key) || ""; } catch { }
    return `\n\n${text || "----------"}\n\n`;
  };

  async function readText(vault, raw) {
    try {
      if (!vault || typeof raw !== "string") return null;
      return await MemoCrypto.decrypt(await MemoCrypto.importKey(raw), vault.keyId, vault.rev, vault);
    } catch { return null; }
  }

  function mergeOrigin(existingOrigin, origin) {
    const prior = existingOrigin || "local";
    const merged = prior === origin ? origin : "mixed";
    return { merged, headOrigin: merged === "mixed" && prior !== "mixed" ? prior : null };
  }

  async function buildConflict(loserVault, loserRaw, winnerVault, winnerRaw, existing, origin) {
    if (!loserVault || !loserRaw) return existing || null;
    const loserText = await readText(loserVault, loserRaw);
    if (loserText === "") return existing || null;
    if (loserText !== null && loserText === await readText(winnerVault, winnerRaw)) return existing || null;
    if (!existing) return { keyId: loserVault.keyId, raw: loserRaw, rev: loserVault.rev, iv: loserVault.iv, ct: loserVault.ct, origin };
    const old = await readText(existing, existing.raw);
    if (loserText === null) return existing;
    if (old === null) return { keyId: loserVault.keyId, raw: loserRaw, rev: loserVault.rev, iv: loserVault.iv, ct: loserVault.ct, origin };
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
    const edit = edits.at(-1);
    if (edit) {
      text = edit.text;
      unreadable = false;
    }
    const conflict = s[K.MEMO_CONFLICT];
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
      state.conflictId = conflict.iv;
    }
    if (unreadable) state.unreadable = true;
    return state;
  }
  async function buildState() {
    for (;;) {
      const before = changes;
      const state = await readState();
      if (before === changes) return state;
    }
  }

  function broadcast(message, except = null) {
    for (const port of ports) {
      if (port === except) continue;
      try { port.postMessage(message); } catch { ports.delete(port); }
    }
  }
  let stateChain = Promise.resolve();
  function sendState(send) {
    const run = stateChain.then(async () => { send(await buildState()); });
    stateChain = run.catch(() => {});
    return run;
  }
  async function broadcastState(except = null) {
    if (![...ports].some((port) => port !== except)) return;
    try { await sendState((state) => broadcast({ event: "state", ...state }, except)); } catch { }
  }

  function splitToLimit(text) {
    let low = 0;
    let high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (MemoCrypto.storedBytes(text.slice(0, mid)) <= MemoCrypto.LIMIT_BYTES) low = mid;
      else high = mid - 1;
    }
    const newline = text.lastIndexOf("\n", low - 1) + 1;
    if (newline > low / 2) low = newline;
    else if (text.codePointAt(low - 1) > 0xffff) low -= 1;
    return { head: text.slice(0, low), rest: text.slice(low) };
  }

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
    ownWrite = stampId(vault);
    await chrome.storage.local.set(out);
    if (edit) editWrite = { id: stampId(vault), token: edit.id };
    return stampId(vault);
  }
  const isContinuation = (edit, next) => next.seen.has(edit.id) && (edit.port === next.port || !ports.has(edit.port));
  const continueWith = (edit, { id, text, seq, port }) => { Object.assign(edit, { id, text, seq, port }); };

  async function saveEdits(target) {
    while (edits.includes(target)) {
      const edit = edits[0];
      writing = edit;
      let baseId = null;
      try { baseId = await persistLocked(edit.text, edit); } catch { }
      writing = null;
      changes += 1;
      if (baseId === null) {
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
      try { edit.port.postMessage({ event: "saved", seq: edit.seq, baseId }); } catch { ports.delete(edit.port); }
      await broadcastState(edit.port);
    }
  }

  async function flush() {
    clearTimeout(timer);
    timer = null;
    const target = edits.at(-1);
    await enqueue(() => saveEdits(target));
  }

  function onEdit(port, { text, seq, baseId, rootId }) {
    if (MemoCrypto.storedBytes(text) > MemoCrypto.LIMIT_BYTES) {
      try { port.postMessage({ event: "saveError", reason: "tooLarge" }); } catch { ports.delete(port); }
      return;
    }
    const base = typeof baseId === "string" ? baseId : "";
    const root = typeof rootId === "string" ? rootId : base;
    const next = { id: crypto.randomUUID(), text, seq: Number.isSafeInteger(seq) ? seq : null, port, seen: new Set([base, root]), root, failed: false };
    const sent = lastSent.get(port);
    if (sent?.base === base) next.seen.add(sent.id);
    lastSent.set(port, { id: next.id, base });
    const last = edits.at(-1);
    if (last && last !== writing && isContinuation(last, next)) continueWith(last, next);
    else {
      if (last && last !== writing) flush();
      edits.push(next);
    }
    changes += 1;
    clearTimeout(timer);
    timer = setTimeout(() => { flush(); }, DEBOUNCE_MS);
  }

  async function resolveConflict(action, conflictId) {
    if (action === "append") await flush();
    const res = await enqueue(async () => {
      const s = await chrome.storage.local.get([K.MEMO_VAULT, K.MEMO_KEY, K.MEMO_CONFLICT]);
      const conflict = s[K.MEMO_CONFLICT];
      if (!conflict) return { ok: false, reason: "none" };
      if (action === "discard") {
        if (conflict.iv !== conflictId) return { ok: true };
        await chrome.storage.local.remove(K.MEMO_CONFLICT);
        return { ok: true };
      }
      const loser = await readText(conflict, conflict.raw);
      if (loser === null) return { ok: false, reason: "io" };
      const vault = s[K.MEMO_VAULT];
      const key = s[K.MEMO_KEY];
      const current = vault ? (key && key.keyId === vault.keyId ? await readText(vault, key.raw) : null) : "";
      if (current === null) return { ok: false, reason: "io" };
      const text = current ? current + (conflict.origin === "mixed" ? "" : separator(conflict.origin)) + loser : loser;
      if (MemoCrypto.storedBytes(text) > MemoCrypto.LIMIT_BYTES) {
        if (current) return { ok: false, reason: "tooLarge" };
        const { head, rest } = splitToLimit(text);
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
    if (!SenderCheck.isFromPopup(port.sender)) {
      port.disconnect();
      return;
    }
    ports.add(port);
    port.onMessage.addListener((msg) => { onMessage(port, msg); });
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
