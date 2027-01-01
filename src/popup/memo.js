(() => {
  "use strict";
  const PORT_NAME = "vuora-memo";
  const CURSOR_KEY = "vuoraMemoCursor";
  const SYNC_LABELS = {
    off: "memoSyncOff", working: "memoSyncWorking", ready: "memoSyncReady",
    error: "memoSyncError", quota: "memoSyncQuota",
  };
  const $ = (id) => document.getElementById(id);
  const text = $("memoText");
  const usage = $("memoUsage");
  const saveState = $("memoSaveState");
  const syncState = $("memoSyncState");
  const conflict = $("memoConflict");
  const conflictAppend = $("memoConflictAppend");
  const conflictDiscard = $("memoConflictDiscard");
  const reloadNote = $("memoReloadNote");
  if (!text) return;
  const t = (key, subs) => chrome.i18n.getMessage(key, subs);

  let port = null;
  let nextId = 1;
  const pending = new Map();
  let limit = 24576;
  let restored = false;
  let edited = false;
  let reloadRequest = null;
  globalThis.reloadPopup = ({ keepDraft = true } = {}) => {
    reloadRequest = { keepDraft: keepDraft && (reloadRequest?.keepDraft ?? true) };
    flushReload();
    return reloadRequest !== null;
  };
  function flushReload() {
    if (!reloadRequest) return;
    if (edited) {
      reloadNote.textContent = t("memoReloadWaiting");
      return;
    }
    const { keepDraft } = reloadRequest;
    reloadRequest = null;
    reloadNote.textContent = "";
    if (keepDraft) {
      try { globalThis.keepNgWordsDraft?.(); } catch { }
    }
    location.reload();
  }
  let seq = 0;
  let baseId;
  let rootId;
  let loaded = false;
  let loading = false;
  const RETRY_DELAYS = [1000, 4000, 16000];
  let retries = 0;
  text.readOnly = true;
  text.setAttribute("aria-busy", "true");
  function markLoaded() {
    loaded = true;
    text.removeAttribute("aria-busy");
  }

  function showUsage(bytes) {
    usage.textContent = t("memoUsage", [String(bytes), String(limit)]);
    usage.classList.toggle("is-over", bytes > limit);
  }
  const byteLength = (value) => new TextEncoder().encode(JSON.stringify(value)).length - 2;

  function saveCursor() {
    try {
      sessionStorage.setItem(CURSOR_KEY, JSON.stringify([text.selectionStart, text.selectionEnd]));
    } catch { }
  }
  function restoreCursor() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(CURSOR_KEY) || "null");
      if (!Array.isArray(saved)) return;
      const end = text.value.length;
      text.setSelectionRange(Math.min(saved[0] | 0, end), Math.min(saved[1] | 0, end));
    } catch { }
  }

  function handleMessage(message) {
    if (message?.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    if (message?.event === "state") applyState(message);
    else if (message?.event === "saved") {
      if (text.readOnly) return;
      if (message.seq !== seq) {
        if (edited && message.baseId !== undefined) rootId = message.baseId;
        return;
      }
      if (message.baseId !== undefined) {
        baseId = message.baseId;
        rootId = undefined;
      }
      edited = false;
      saveState.textContent = t("memoSaved");
      saveState.classList.remove("is-error");
      flushReload();
    } else if (message?.event === "saveError") {
      saveState.textContent = t(message.reason === "tooLarge" ? "memoTooLarge" : "memoSaveError");
      saveState.classList.add("is-error");
    }
  }

  function hideConflict() {
    const focused = document.activeElement;
    conflict.hidden = true;
    if (focused === conflictAppend || focused === conflictDiscard) text.focus();
  }

  let conflictId;
  function showConflict(state) {
    conflictId = state.conflictId;
    if (state.conflict !== true) {
      hideConflict();
      return;
    }
    conflict.hidden = false;
    const note = conflict.querySelector?.(".memo-note");
    if (note) note.textContent = t(state.conflictOrigin === "local" ? "memoConflictLocal" : "memoConflict");
  }

  function applyState(state) {
    if (Number.isFinite(state.limit)) limit = state.limit;
    const incoming = typeof state.text === "string" ? state.text : "";
    markLoaded();
    if (state.unreadable === true) {
      saveState.textContent = t("memoUnreadable");
      saveState.classList.add("is-error");
      syncState.textContent = t(SYNC_LABELS[state.sync] || SYNC_LABELS.off);
      showConflict(state);
      if (edited) return;
      text.value = "";
      text.readOnly = true;
      showUsage(0);
      restored = true;
      flushReload();
      return;
    }
    text.readOnly = false;
    if (!edited || incoming === text.value) {
      if (incoming !== text.value) text.value = incoming;
      if (state.baseId !== undefined) {
        baseId = state.baseId;
        rootId = state.rootId;
      }
      if (state.unsaved === undefined) edited = false;
      saveState.textContent = t({ failed: "memoSaveError", saving: "memoSaving" }[state.unsaved] ?? "memoSaved");
      saveState.classList.toggle("is-error", state.unsaved === "failed");
    }
    if (!restored) {
      restored = true;
      restoreCursor();
    }
    showUsage(Number.isFinite(state.bytes) && !edited ? state.bytes : byteLength(text.value));
    syncState.textContent = t(SYNC_LABELS[state.sync] || SYNC_LABELS.off);
    showConflict(state);
    flushReload();
  }

  function connect() {
    if (port) return port;
    port = chrome.runtime.connect({ name: PORT_NAME });
    port.onMessage.addListener(handleMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      for (const resolve of pending.values()) resolve({ ok: false });
      pending.clear();
    });
    return port;
  }
  function send(message) {
    try {
      connect().postMessage(message);
      return true;
    } catch {
      port = null;
      return false;
    }
  }
  function request(message) {
    return new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      if (!send({ id, ...message })) {
        pending.delete(id);
        resolve({ ok: false });
      }
    });
  }

  text.addEventListener("input", () => {
    edited = true;
    saveState.textContent = t("memoSaving");
    saveState.classList.remove("is-error");
    showUsage(byteLength(text.value));
    seq += 1;
    if (!send({ type: "edit", text: text.value, seq, baseId, rootId })) {
      saveState.textContent = t("memoSaveError");
      saveState.classList.add("is-error");
    }
  });
  for (const type of ["select", "keyup", "click", "blur"]) text.addEventListener(type, saveCursor);
  window.addEventListener("pagehide", saveCursor);

  async function resolveConflict(action) {
    const focused = document.activeElement;
    const pressed = focused === conflictAppend || focused === conflictDiscard ? focused : null;
    conflictAppend.disabled = true;
    conflictDiscard.disabled = true;
    const response = await request({ type: "resolveConflict", action, conflictId });
    conflictAppend.disabled = false;
    conflictDiscard.disabled = false;
    if (response?.ok) showConflict(response);
    else if (response?.reason === "none") hideConflict();
    else {
      saveState.textContent = t(response?.reason === "tooLarge" ? "memoTooLarge" : "memoSaveError");
      saveState.classList.add("is-error");
    }
    const now = document.activeElement;
    if (pressed && (!now || now === document.body || now === pressed)) (conflict.hidden ? text : pressed).focus();
  }
  conflictAppend.addEventListener("click", () => { resolveConflict("append"); });
  conflictDiscard.addEventListener("click", () => { resolveConflict("discard"); });

  async function load() {
    if (loaded || loading) return;
    loading = true;
    text.setAttribute("aria-busy", "true");
    const response = await request({ type: "status" });
    loading = false;
    if (response?.ok && typeof response.text === "string") {
      applyState(response);
      return;
    }
    if (loaded) return;
    text.removeAttribute("aria-busy");
    saveState.textContent = t("memoLoadError");
    saveState.classList.add("is-error");
    if (retries < RETRY_DELAYS.length) setTimeout(load, RETRY_DELAYS[retries++]);
  }
  for (const type of ["focus", "click"]) text.addEventListener(type, () => { load(); });

  let refreshing = false;
  async function refresh() {
    if (port || !loaded || refreshing) return;
    refreshing = true;
    const response = await request({ type: "status" });
    refreshing = false;
    if (response?.ok && typeof response.text === "string") applyState(response);
  }
  const WATCHED = [StorageKeys.MEMO_VAULT, StorageKeys.MEMO_CONFLICT, StorageKeys.MEMO_SYNC_STATUS];
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && WATCHED.some((key) => key in changes)) refresh();
  });

  Promise.resolve(globalThis.Localizer?.ready).catch(() => {}).then(() => {
    showUsage(0);
    load();
  });
})();
