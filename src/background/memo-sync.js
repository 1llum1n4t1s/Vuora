(() => {
  "use strict";
  const K = StorageKeys;
  const MS = globalThis.MemoService;
  const PREFIX = "vuora.memo.v1.";
  const HEAD = `${PREFIX}head`;
  const KEY = `${PREFIX}key`;
  const chunkKey = (i) => `${PREFIX}c${i}`;
  const UPLOAD_WAIT = 5000;
  const MIN_INTERVAL = 10000;
  const RETRY_DELAY = 15000;
  const MAX_RETRY = 3;
  const SEEN_MAX = 32;
  const REPAIR_AFTER = 3;
  let incompleteStreak = 0;
  let enabled = false;
  let generation = 0;
  let timer = null;
  let attempts = 0;
  let lastUpload = 0;
  let networkQueue = Promise.resolve();

  const ident = (vault) => ({ keyId: vault.keyId, rev: vault.rev, stamp: vault.stamp.slice() });
  const sameVault = (a, b) => Boolean(a && b) && a.keyId === b.keyId && a.rev === b.rev && MS.compareStamp(a.stamp, b.stamp) === 0;
  const validStamp = (s) => Array.isArray(s) && s.length === 3 && Number.isSafeInteger(s[0]) && s[0] >= 0 &&
    Number.isSafeInteger(s[1]) && s[1] >= 0 && typeof s[2] === "string" && /^[\w-]{1,64}$/.test(s[2]);
  const validIdent = (p) => Boolean(p) && typeof p.keyId === "string" && Number.isSafeInteger(p.rev) && validStamp(p.stamp);
  function mergeSeen(...stamps) {
    const latest = new Map();
    for (const s of stamps) {
      if (validStamp(s) && !(latest.has(s[2]) && MS.compareStamp(latest.get(s[2]), s) >= 0)) latest.set(s[2], s.slice());
    }
    return [...latest.values()].sort((a, b) => MS.compareStamp(b, a)).slice(0, SEEN_MAX);
  }
  const isSeen = (seen, stamp) => seen.some((s) => s[2] === stamp[2] && MS.compareStamp(s, stamp) >= 0);
  const validHead =(h) => Boolean(h) && h.v === 1 && typeof h.keyId === "string" && /^[\w-]{1,64}$/.test(h.keyId) &&
    Number.isSafeInteger(h.rev) && h.rev >= 0 && validStamp(h.stamp) && Number.isInteger(h.n) && h.n >= 1 && h.n <= 16 &&
    typeof h.iv === "string";
  const validVault = (v) => Boolean(v) && typeof v.keyId === "string" && Number.isSafeInteger(v.rev) && validStamp(v.stamp) &&
    typeof v.iv === "string" && typeof v.ct === "string";

  const setStatus = (status) => chrome.storage.local.set({ [K.MEMO_SYNC_STATUS]: status });

  async function readRemote() {
    const base = await chrome.storage.sync.get([HEAD, KEY]);
    const head = base[HEAD];
    if (!validHead(head)) return { state: "none" };
    const names = Array.from({ length: head.n }, (_, i) => chunkKey(i));
    const got = await chrome.storage.sync.get(names);
    const parts = [];
    for (const name of names) {
      const c = got[name];
      if (!c || c.id !== head.iv || typeof c.d !== "string") return { state: "incomplete", head };
      parts.push(c.d);
    }
    const rec = base[KEY];
    if (rec && rec.keyId !== head.keyId) return { state: "incomplete", head };
    const key = rec && typeof rec.raw === "string" ? { keyId: rec.keyId, raw: rec.raw } : null;
    const vault = { v: 1, keyId: head.keyId, rev: head.rev, stamp: head.stamp.slice(), iv: head.iv, ct: MemoCrypto.joinChunks(parts) };
    if (validIdent(head.p)) vault.p = { keyId: head.p.keyId, rev: head.p.rev, stamp: head.p.stamp.slice() };
    if (Array.isArray(head.seen)) vault.seen = mergeSeen(...head.seen);
    return { state: "ok", n: head.n, key, vault };
  }

  function decideReconcile(vault, rv, st) {
    const dirty = Boolean(vault) && !sameVault(st.base, vault);
    let adopt = false;
    let upload = false;
    let loser = null;
    if (!rv) upload = Boolean(vault);
    else if (!vault) adopt = true;
    else if (!sameVault(rv, vault)) {
      if (st.joined !== true) {
        adopt = true;
        loser = "local";
      } else if (MS.compareStamp(rv.stamp, vault.stamp) > 0) {
        adopt = true;
        const derived = Boolean(rv.p) && sameVault(rv.p, vault);
        const parallel = rv.seen ? !isSeen(rv.seen, vault.stamp)
          : dirty || !rv.p || MS.compareStamp(rv.p.stamp, vault.stamp) < 0;
        if (!derived && parallel) loser = "local";
      } else {
        upload = true;
        const seenBefore = sameVault(st.base, rv) || sameVault(st.lastLoser, rv) || sameVault(st.baseParent, rv);
        if (!seenBefore) loser = "remote";
      }
    }
    return { adopt, upload, loser };
  }

  function nextSyncState(st, vault, rv, adopt, upload, lastLoser) {
    const base = adopt ? ident(rv) : (rv && !upload && sameVault(rv, vault) ? ident(vault) : st.base);
    const next = { ...st, joined: true, ...(base ? { base } : {}), ...(lastLoser ? { lastLoser } : {}) };
    if (adopt) {
      if (rv.p) next.baseParent = rv.p;
      else delete next.baseParent;
    }
    return next;
  }

  function nextSeen(st, vault, rv) {
    return mergeSeen(...(Array.isArray(st.seen) ? st.seen : []), st.base?.stamp, st.baseParent?.stamp, vault?.stamp,
      ...(rv ? [...(rv.seen || []), rv.p?.stamp, rv.stamp] : []));
  }

  globalThis.MemoSync = { decideReconcile, nextSyncState, nextSeen };

  async function reconcile(remote, gen) {
    const s = await chrome.storage.local.get([K.MEMO_VAULT, K.MEMO_KEY, K.MEMO_SYNC_STATE, K.MEMO_CONFLICT]);
    if (!enabled || gen !== generation) return { upload: null };
    const vault = validVault(s[K.MEMO_VAULT]) ? s[K.MEMO_VAULT] : null;
    const keyRec = s[K.MEMO_KEY];
    const localRaw = vault && keyRec && keyRec.keyId === vault.keyId ? keyRec.raw : null;
    const st = s[K.MEMO_SYNC_STATE] || {};
    const rv = remote.state === "ok" ? remote.vault : null;
    const remoteRaw = rv ? (remote.key ? remote.key.raw : (keyRec && keyRec.keyId === rv.keyId ? keyRec.raw : null)) : null;
    const { adopt, upload, loser } = decideReconcile(vault, rv, st);
    const out = {};
    if (adopt) {
      if (!remoteRaw || await MS.readText(rv, remoteRaw) === null) throw new Error("memo sync: remote vault unreadable");
    }
    let conflict = s[K.MEMO_CONFLICT] || null;
    let lastLoser = st.lastLoser;
    if (loser === "local") conflict = await MS.buildConflict(vault, localRaw, rv, remoteRaw, conflict, "local");
    if (loser === "remote") {
      conflict = await MS.buildConflict(rv, remoteRaw, vault, localRaw, conflict, "remote");
      lastLoser = ident(rv);
    }
    if (conflict && conflict !== s[K.MEMO_CONFLICT]) out[K.MEMO_CONFLICT] = conflict;
    if (adopt) {
      const { p: _p, seen: _seen, ...adopted } = rv;
      out[K.MEMO_VAULT] = adopted;
      if (!keyRec || keyRec.keyId !== rv.keyId) out[K.MEMO_KEY] = { keyId: rv.keyId, raw: remoteRaw };
    }
    const seen = nextSeen(st, adopt && st.joined !== true ? null : vault, rv);
    out[K.MEMO_SYNC_STATE] = { ...nextSyncState(st, vault, rv, adopt, upload, lastLoser), seen };
    if (!enabled || gen !== generation) return { upload: null };
    await chrome.storage.local.set(out);
    if (!upload || !localRaw) return { upload: null };
    const parent = loser === "remote" ? ident(rv) : (sameVault(st.base, vault) ? st.baseParent : st.base);
    return { upload: { vault, key: { keyId: keyRec.keyId, raw: localRaw }, remoteN: remote.n || 0, base: parent || null, seen } };
  }

  async function repair(head, gen) {
    const s = await chrome.storage.local.get([K.MEMO_VAULT, K.MEMO_KEY, K.MEMO_SYNC_STATE]);
    if (!enabled || gen !== generation) return null;
    if ((s[K.MEMO_SYNC_STATE] || {}).joined !== true) return null;
    const vault = validVault(s[K.MEMO_VAULT]) ? s[K.MEMO_VAULT] : null;
    const keyRec = s[K.MEMO_KEY];
    if (!vault || !keyRec || keyRec.keyId !== vault.keyId || typeof keyRec.raw !== "string") return null;
    const same = head.keyId === vault.keyId && head.rev === vault.rev && MS.compareStamp(head.stamp, vault.stamp) === 0;
    if (!same && MS.compareStamp(vault.stamp, head.stamp) <= 0) return null;
    const st = s[K.MEMO_SYNC_STATE] || {};
    const parent = sameVault(st.base, vault) ? st.baseParent : st.base;
    return { vault, key: { keyId: keyRec.keyId, raw: keyRec.raw }, remoteN: head.n, base: parent || null, seen: nextSeen(st, vault, null) };
  }

  async function uploadVault({ vault, key, remoteN, base, seen }) {
    const chunks = MemoCrypto.splitChunks(vault.ct);
    const head = { v: 1, keyId: vault.keyId, rev: vault.rev, stamp: vault.stamp, n: chunks.length, iv: vault.iv, seen };
    if (base) head.p = { keyId: base.keyId, rev: base.rev, stamp: base.stamp };
    const data = { [HEAD]: head, [KEY]: { keyId: key.keyId, raw: key.raw } };
    chunks.forEach((d, i) => { data[chunkKey(i)] = { id: vault.iv, d }; });
    await chrome.storage.sync.set(data);
    lastUpload = Date.now();
    if (remoteN > chunks.length) {
      await chrome.storage.sync.remove(Array.from({ length: remoteN - chunks.length }, (_, i) => chunkKey(chunks.length + i)));
    }
    await MS.enqueue(async () => {
      const cur = (await chrome.storage.local.get(K.MEMO_SYNC_STATE))[K.MEMO_SYNC_STATE] || {};
      const next = { ...cur, joined: true, base: ident(vault) };
      if (base) next.baseParent = base;
      else delete next.baseParent;
      await chrome.storage.local.set({ [K.MEMO_SYNC_STATE]: next });
    });
  }

  async function synchronize(gen) {
    if (!enabled || gen !== generation) return;
    await MS.flush();
    if (!enabled || gen !== generation) return;
    await setStatus("working");
    const remote = await readRemote();
    let result;
    if (remote.state === "incomplete") {
      const fix = ++incompleteStreak >= REPAIR_AFTER ? await MS.enqueue(() => repair(remote.head, gen)) : null;
      if (!fix) throw new Error("memo sync: remote chunks incomplete");
      result = { upload: fix };
    } else {
      incompleteStreak = 0;
      result = await MS.enqueue(() => reconcile(remote, gen));
    }
    if (!enabled || gen !== generation) return;
    if (result.upload) await uploadVault(result.upload);
    if (!enabled || gen !== generation) return;
    attempts = 0;
    await setStatus("ready");
  }

  function failed(err, gen) {
    if (!enabled || gen !== generation) return;
    const quota = /quota|MAX_ITEMS|MAX_WRITE|QUOTA_BYTES/i.test(String(err?.message));
    console.warn("[Vuora] memo sync failed:", quota ? "quota" : String(err?.message));
    setStatus(quota ? "quota" : "error").catch(() => {});
    if (enabled && ++attempts <= MAX_RETRY) schedule(RETRY_DELAY, true);
  }

  function schedule(delay, fixed = false) {
    clearTimeout(timer);
    const wait = fixed ? delay : Math.max(delay, lastUpload + MIN_INTERVAL - Date.now());
    const gen = generation;
    timer = setTimeout(() => {
      networkQueue = networkQueue.then(() => synchronize(gen)).catch((err) => failed(err, gen));
    }, wait);
  }

  function setEnabled(on) {
    if (on === enabled) return;
    enabled = on;
    generation++;
    attempts = 0;
    incompleteStreak = 0;
    clearTimeout(timer);
    if (on) schedule(500, true);
    else setStatus("off").catch(() => {});
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync") {
      if (enabled && Object.keys(changes).some((key) => key.startsWith(PREFIX))) schedule(UPLOAD_WAIT);
      return;
    }
    if (area !== "local") return;
    if (K.SETTINGS_SYNC_ENABLED in changes) setEnabled(changes[K.SETTINGS_SYNC_ENABLED].newValue === true);
    else if (enabled && K.SETTINGS_SYNC_RETRY in changes) {
      attempts = 0;
      schedule(500);
    } else if (enabled && K.MEMO_VAULT in changes) schedule(UPLOAD_WAIT);
  });

  chrome.storage.local.get(K.SETTINGS_SYNC_ENABLED).then((r) => {
    if (r[K.SETTINGS_SYNC_ENABLED] === true) setEnabled(true);
    else setStatus("off").catch(() => {});
  }).catch(() => {});
})();
