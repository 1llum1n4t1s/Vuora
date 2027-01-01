if (typeof importScripts === "function") {
  importScripts("/src/shared/ui-localizer.js", "/src/lib/actions-core.js", "/src/lib/actions-video.js", "/src/lib/actions-loupe.js", "/src/lib/actions-volume.js", "/src/lib/actions.js", "/src/lib/settings-backup.js", "/src/background/settings-sync.js", "/src/lib/memo-crypto.js", "/src/background/memo-service.js", "/src/background/memo-sync.js");
}

const HAS_VOLUME_BOOSTER = typeof chrome.offscreen !== "undefined" && typeof chrome.tabCapture !== "undefined";

chrome.runtime.onInstalled.addListener(async () => {
  try { await Localizer.ready; await Localizer.ensureFresh(); } catch { }
  applyActionTitle();
});

function applyActionTitle() {
  try {
    const title = Localizer.t("defaultTitle");
    if (title) Promise.resolve(chrome.action.setTitle({ title })).catch(() => {});
  } catch { }
}
Localizer.ready.then(applyActionTitle, () => {});
Localizer.onChange(applyActionTitle);

chrome.runtime.onInstalled.addListener(() => globalThis.enqueueSettingsWrite(async () => {
  let youtubeMigrationComplete = false;
  try {
    const legacy = await chrome.storage.local.get([
      "ytShortsRemovalEnabled", StorageKeys.SEARCH_FIXER_FEATURES, StorageKeys.SEARCH_FIXER_ENABLED,
    ]);
    const existingFeatures =
      legacy?.[StorageKeys.SEARCH_FIXER_FEATURES] && typeof legacy[StorageKeys.SEARCH_FIXER_FEATURES] === "object"
        ? legacy[StorageKeys.SEARCH_FIXER_FEATURES]
        : {};
    const legacyShortsActive =
      legacy?.ytShortsRemovalEnabled === true || existingFeatures.removeShorts === true;
    const hasLegacySectionKeys =
      existingFeatures.removeTopicsSection !== undefined ||
      existingFeatures.removeBreakingNewsSection !== undefined;
    if (legacyShortsActive || hasLegacySectionKeys) {
      const mergedFeatures = SearchFixer.mergeFeatures(existingFeatures);
      if (legacyShortsActive) {
        if (existingFeatures.removeShortsShelf === undefined) mergedFeatures.removeShortsShelf = true;
        if (existingFeatures.removeShortsChip === undefined) mergedFeatures.removeShortsChip = true;
        if (existingFeatures.removeShortsSidebar === undefined) mergedFeatures.removeShortsSidebar = true;
        if (existingFeatures.redirectShortsUrl === undefined) mergedFeatures.redirectShortsUrl = true;
        if (existingFeatures.shortsBtn === undefined) mergedFeatures.shortsBtn = true;
      }
      const legacySectionActive =
        existingFeatures.removeTopicsSection === true ||
        existingFeatures.removeBreakingNewsSection === true;
      if (legacySectionActive && existingFeatures.removeFeedSections === undefined) {
        mergedFeatures.removeFeedSections = true;
      }
      const migrate = { [StorageKeys.SEARCH_FIXER_FEATURES]: mergedFeatures };
      if (legacy?.ytShortsRemovalEnabled === true && legacy[StorageKeys.SEARCH_FIXER_ENABLED] === undefined) {
        migrate[StorageKeys.SEARCH_FIXER_ENABLED] = true;
      }
      await chrome.storage.local.set(migrate);
    }
    youtubeMigrationComplete = true;
  } catch (err) {
    console.warn("[Vuora] onInstalled YouTube migration failed:", err);
  }

  await chrome.storage.local
    .remove([
      "copyPasteSettings",
      "enabled",
      "contextMenuAllowDomains",
      ...(youtubeMigrationComplete ? ["ytShortsRemovalEnabled"] : []),
      "popupCleanerAccordionOpen",
      "popupIgCleanerAccordionOpen",
      "searchFixerScope",
    ])
    .catch(() => {});

  let lastTab;
  try {
    lastTab = (await chrome.storage.local.get(StorageKeys.POPUP_LAST_TAB))[StorageKeys.POPUP_LAST_TAB];
  } catch (err) {
    console.warn("[Vuora] onInstalled POPUP_LAST_TAB read failed:", err);
  }
  if (lastTab === "assist") {
    await chrome.storage.local
      .set({ [StorageKeys.POPUP_LAST_TAB]: PopupTabs.TUNE })
      .catch(() => {});
  }

  await chrome.storage.local
    .remove([
      "keepAliveOrigins",
      "keepAliveEnabled",
      "keepAliveIntervalMs",
      "keepAliveHttpPingEnabled",
      "rtxEnhancerEnabled",
      "volumeBoosterNormalizeEnabled",
    ])
    .catch(() => {});

  const initialDefaults = {
    [StorageKeys.SEARCH_FIXER_ENABLED]: false,
    [StorageKeys.SEARCH_FIXER_FEATURES]: SearchFixer.mergeFeatures({}),
    [StorageKeys.SEARCH_FIXER_GRID_ITEMS]: 0,
    [StorageKeys.SEARCH_FIXER_BLOCKED_CHANNELS]: [],
    [StorageKeys.NOTEBOOK_LM_ACCOUNT_INDEX]: 0,
    [StorageKeys.AMAZON_DELIVERY_TOTAL_ENABLED]: false,
    [StorageKeys.AMAZON_RANKING_JUMP_ENABLED]: false,
    [StorageKeys.AMAZON_MERCHANT_INFO_ENABLED]: false,
    [StorageKeys.INSTAGRAM_CLEANER_ENABLED]: false,
    [StorageKeys.INSTAGRAM_CLEANER_FEATURES]: InstagramCleaner.mergeFeatures({}),
    [StorageKeys.TIKTOK_CLEANER_ENABLED]: false,
    [StorageKeys.TIKTOK_CLEANER_FEATURES]: TikTokCleaner.mergeFeatures({}),
    [StorageKeys.WIKIPEDIA_FEATURES]: WikipediaReader.mergeFeatures({}),
    [StorageKeys.X_CLEANER_ENABLED]: false,
    [StorageKeys.X_CLEANER_FEATURES]: XCleaner.mergeFeatures({}),
    [StorageKeys.VOLUME_BOOSTER_ENABLED]: false,
    [StorageKeys.VOLUME_BOOSTER_LAST_GAIN]: VolumeBooster.DEFAULT,
    [StorageKeys.VOLUME_BOOSTER_ANTI_CLIP_ENABLED]: false,
    [StorageKeys.VOLUME_BOOSTER_NIGHT_MODE_ENABLED]: false,
    [StorageKeys.VOLUME_BOOSTER_BASS_CUT_ENABLED]: false,
    [StorageKeys.VOLUME_BOOSTER_MUTED_ENABLED]: false,
    [StorageKeys.VOLUME_BOOSTER_EQ_ENABLED]: false,
    [StorageKeys.VOLUME_BOOSTER_EQ_GAINS]: VolumeBooster.clampEqGains([]),
    [StorageKeys.VOLUME_BOOSTER_EQ_PREAMP]: VolumeBooster.EQ_PREAMP_DEFAULT,
    [StorageKeys.VOLUME_BOOSTER_EQ_PRESET]: VolumeBooster.EQ_PRESET_DEFAULT,
    [StorageKeys.VIDEO_GAMMA_ENABLED]: false,
    [StorageKeys.VIDEO_GAMMA_VALUE]: VideoGamma.DEFAULT,
    [StorageKeys.VIDEO_FILL_ENABLED]: false,
    [StorageKeys.VIDEO_FILL_MODE]: VideoFill.DEFAULT_MODE,
    [StorageKeys.VIDEO_FILL_TARGET]: VideoFill.DEFAULT_TARGET,
    [StorageKeys.LOUPE_ENABLED]: false,
    [StorageKeys.LOUPE_ZOOM]: Loupe.DEFAULT_ZOOM,
    [StorageKeys.LOUPE_SIZE]: Loupe.SIZE_DEFAULT,
    [StorageKeys.COLOR_PICKER_HISTORY]: [],
    [StorageKeys.COLOR_PICKER_DEFAULT_FORMAT]: ColorPicker.DEFAULT_FORMAT,
    [StorageKeys.COLOR_PICKER_HEX_HASH]: true,
    [StorageKeys.POPUP_LAST_TAB]: PopupTabs.TUNE,
    [StorageKeys.POPUP_LAST_SUBTAB]: {},
  };
  let stored = null;
  try {
    stored = await chrome.storage.local.get(Object.keys(initialDefaults));
  } catch (err) {
    console.warn("[Vuora] onInstalled defaults read failed:", err);
  }
  const defaults = {};
  for (const key of stored ? Object.keys(initialDefaults) : []) {
    if (!youtubeMigrationComplete &&
        (key === StorageKeys.SEARCH_FIXER_ENABLED || key === StorageKeys.SEARCH_FIXER_FEATURES)) continue;
    if (!(key in stored)) defaults[key] = initialDefaults[key];
  }
  if (Object.keys(defaults).length > 0) {
    await chrome.storage.local.set(defaults).catch((err) => {
      console.warn("[Vuora] onInstalled defaults write failed:", err);
    });
  }

  await chrome.storage.local
    .set({ [StorageKeys.INSTALL_SENTINEL]: 1 })
    .catch(() => {});
}));

const loupeActivationGeneration = new Map();
chrome.tabs.onActivated.addListener(({ windowId }) => {
  loupeActivationGeneration.set(windowId, (loupeActivationGeneration.get(windowId) ?? 0) + 1);
});
chrome.windows?.onRemoved?.addListener((windowId) => loupeActivationGeneration.delete(windowId));

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === Offscreen.ACTION_VOLUME_STREAM_ENDED) {
    if (!SenderCheck.isFromOffscreen(sender)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    handleVolumeStreamEnded(request.tabId)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  } else if (request.action === "SAVE_POPUP_STORAGE") {
    if (!SenderCheck.isFromPopup(sender)) { sendResponse({ ok: false, error: "sender-rejected" }); return false; }
    const K = StorageKeys;
    const allowed = new Set([
      K.LOUPE_ZOOM, K.LOUPE_SIZE, K.VOLUME_BOOSTER_ENABLED, K.VOLUME_BOOSTER_LAST_GAIN,
      K.VOLUME_BOOSTER_ANTI_CLIP_ENABLED, K.VOLUME_BOOSTER_NIGHT_MODE_ENABLED,
      K.VOLUME_BOOSTER_BASS_CUT_ENABLED, K.VOLUME_BOOSTER_MUTED_ENABLED,
      K.VOLUME_BOOSTER_EQ_ENABLED, K.VOLUME_BOOSTER_EQ_GAINS, K.VOLUME_BOOSTER_EQ_PREAMP,
      K.VOLUME_BOOSTER_EQ_PRESET, K.COLOR_PICKER_DEFAULT_FORMAT, K.COLOR_PICKER_HEX_HASH, K.POPUP_LAST_TAB,
      K.SEARCH_FIXER_NG_WORDS,
    ]);
    let record;
    try {
      const data = request.data;
      if (!data || typeof data !== "object" || Array.isArray(data)
        || Object.keys(data).some((key) => !allowed.has(key))) throw new Error("invalid-setting");
      record = globalThis.SettingsBackup.parse(JSON.stringify({ format: "vuora-settings", version: 1, settings: data }));
      if (Object.keys(record).length !== Object.keys(data).length) throw new Error("invalid-setting");
    } catch {
      sendResponse({ ok: false, error: "invalid-setting" }); return false;
    }
    globalThis.enqueueSettingsWrite(async () => {
      const current = await chrome.storage.local.get(K.SETTINGS_SYNC_APPLIED);
      if ((current[K.SETTINGS_SYNC_APPLIED] ?? null) !== request.syncGeneration) throw new Error("stale-settings");
      await chrome.storage.local.set(record);
    }).then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error?.message === "stale-settings" ? "stale-settings" : "storage-failed" }));
    return true;
  } else if (request.action === "UPDATE_BLOCKED_CHANNELS") {
    const allowed = request.operation === "add" ? isFromYouTubeContentScript(sender, true)
      : request.operation === "remove" && SenderCheck.isFromPopup(sender);
    if (!allowed) { sendResponse({ ok: false, error: "sender-rejected" }); return false; }
    if (typeof request.key !== "string" || request.key.length > 128
      || (request.name !== undefined && typeof request.name !== "string")) {
      sendResponse({ ok: false, error: "invalid-channel" }); return false;
    }
    const [entry] = SearchFixer.normalizeBlockedChannels([{ key: request.key, name: request.name }]);
    if (!entry) { sendResponse({ ok: false, error: "invalid-channel" }); return false; }
    globalThis.enqueueSettingsWrite(async () => {
      const key = StorageKeys.SEARCH_FIXER_BLOCKED_CHANNELS;
      const stored = await chrome.storage.local.get(key);
      let channels = SearchFixer.normalizeBlockedChannels(stored[key]);
      if (request.operation === "remove") channels = channels.filter((item) => item.key !== entry.key);
      else if (!channels.some((item) => item.key === entry.key)) {
        if (channels.length >= SearchFixer.BLOCKED_CHANNELS_MAX) throw new Error("channel-limit");
        channels.push(entry);
      }
      await chrome.storage.local.set({ [key]: channels });
      return channels;
    }).then((channels) => sendResponse({ ok: true, channels }))
      .catch((error) => sendResponse({ ok: false, error: error?.message === "channel-limit" ? "channel-limit" : "storage-failed" }));
    return true;
  } else if (request.action === "SAVE_NOTEBOOK_ACCOUNT") {
    if (!isFromYouTubeContentScript(sender, true)) { sendResponse({ ok: false, error: "sender-rejected" }); return false; }
    if (typeof request.accountIndex !== "number" || !Number.isInteger(request.accountIndex)
      || NotebookLm.normalizeAccountIndex(request.accountIndex) !== request.accountIndex) {
      sendResponse({ ok: false, error: "invalid-account" }); return false;
    }
    globalThis.enqueueSettingsWrite(() => chrome.storage.local.set({ [StorageKeys.NOTEBOOK_LM_ACCOUNT_INDEX]: request.accountIndex }))
      .then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false, error: "storage-failed" }));
    return true;
  } else if (request.action === Actions.IMPORT_SETTINGS) {
    if (!SenderCheck.isFromPopup(sender)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    globalThis.enqueueSettingsWrite(async () => {
      const record = globalThis.SettingsBackup.parse(request.data);
      await chrome.storage.local.set({ ...record, [StorageKeys.SETTINGS_SYNC_APPLIED]: `import:${crypto.randomUUID()}` });
    }).then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false, error: "import-failed" }));
    return true;
  } else if (request.action === "UPDATE_COLOR_HISTORY") {
    if (!SenderCheck.isFromPopup(sender)) { sendResponse({ ok: false, error: "sender-rejected" }); return false; }
    const hex = ColorPicker.normalizeHex(request.hex);
    if (request.operation !== "clear" && (request.operation !== "add" || !hex || !Number.isFinite(request.ts))) {
      sendResponse({ ok: false, error: "invalid-history" }); return false;
    }
    globalThis.enqueueSettingsWrite(async () => {
      const key = StorageKeys.COLOR_PICKER_HISTORY;
      const stored = await chrome.storage.local.get(key);
      const seen = new Set();
      const current = [];
      for (const entry of Array.isArray(stored[key]) ? stored[key] : []) {
        const color = ColorPicker.normalizeHex(entry?.hex);
        if (!color || seen.has(color)) continue;
        seen.add(color);
        current.push({ hex: color, ts: Number.isFinite(Number(entry.ts)) ? Number(entry.ts) : Date.now() });
        if (current.length >= ColorPicker.HISTORY_LIMIT) break;
      }
      const next = request.operation === "clear" ? [] : [{ hex, ts: request.ts }, ...current.filter((entry) => entry.hex !== hex)].slice(0, ColorPicker.HISTORY_LIMIT);
      await chrome.storage.local.set({ [key]: next });
      return next;
    }).then((history) => sendResponse({ ok: true, history })).catch(() => sendResponse({ ok: false, error: "storage-failed" }));
    return true;
  } else if (request.action === "SAVE_POPUP_SUBTAB") {
    if (!SenderCheck.isFromPopup(sender)) { sendResponse({ ok: false, error: "sender-rejected" }); return false; }
    const patch = PopupTabs.normalizeSubTabs({ [request.groupKey]: request.subId });
    if (Object.keys(patch).length !== 1) { sendResponse({ ok: false, error: "invalid-subtab" }); return false; }
    globalThis.enqueueSettingsWrite(async () => {
      const key = StorageKeys.POPUP_LAST_SUBTAB;
      const current = await chrome.storage.local.get(key);
      await chrome.storage.local.set({ [key]: { ...PopupTabs.normalizeSubTabs(current[key]), ...patch } });
    }).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false, error: "storage-failed" }));
    return true;
  } else if (request.action === "APPLY_YOUTUBE_WATCH_FEATURE") {
    if (!isFromYouTubeContentScript(sender, false, true)) { sendResponse({ ok: false, error: "sender-rejected" }); return false; }
    if (!SearchFixer.FEATURES.some((feature) => feature.category === "watch_page" && feature.key === request.key) || typeof request.value !== "boolean") {
      sendResponse({ ok: false, error: "invalid-feature" }); return false;
    }
    globalThis.enqueueSettingsWrite(async () => {
      const K = StorageKeys;
      const current = await chrome.storage.local.get([K.SEARCH_FIXER_ENABLED, K.SEARCH_FIXER_FEATURES, K.SETTINGS_SYNC_APPLIED]);
      if ((current[K.SETTINGS_SYNC_APPLIED] ?? null) !== request.syncGeneration) throw new Error("stale-settings");
      if (current[K.SEARCH_FIXER_ENABLED] !== true) throw new Error("feature-disabled");
      await chrome.storage.local.set({ [K.SEARCH_FIXER_FEATURES]: SearchFixer.mergeFeatures({ ...current[K.SEARCH_FIXER_FEATURES], [request.key]: request.value }) });
    }).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: String(error.message) }));
    return true;
  } else if (request.action === "APPLY_YOUTUBE_PLAYER_SETTINGS") {
    if (!isFromYouTubeContentScript(sender, false, true)) { sendResponse({ ok: false, error: "sender-rejected" }); return false; }
    globalThis.enqueueSettingsWrite(async () => {
      const K = StorageKeys;
      const current = await chrome.storage.local.get([K.YOUTUBE_PLAYER_SETTINGS, K.SETTINGS_SYNC_APPLIED, K.SEARCH_FIXER_ENABLED]);
      if ((current[K.SETTINGS_SYNC_APPLIED] ?? null) !== request.syncGeneration) throw new Error("stale-settings");
      if (current[K.SEARCH_FIXER_ENABLED] !== true) throw new Error("feature-disabled");
      const value = SearchFixer.PLAYER_CONTROLS.mergeSettings(current[K.YOUTUBE_PLAYER_SETTINGS], request.data);
      await chrome.storage.local.set({ [K.YOUTUBE_PLAYER_SETTINGS]: value });
    }).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: String(error.message) }));
    return true;
  } else if (request.action === Actions.APPLY_SETTINGS) {
    if (!SenderCheck.isFromPopup(sender)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    handleApplySettings(request.data, request.syncGeneration)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => {
        console.warn("[Vuora] handleApplySettings failed:", err);
        sendResponse({ ok: false, error: String(err?.message ?? err) });
      });
    return true;
  } else if (request.action === Actions.VOLUME_BOOSTER_SET_GAIN) {
    if (!SenderCheck.isFromPopup(sender)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    if (!HAS_VOLUME_BOOSTER) {
      sendResponse({ ok: false, error: "volume-booster-unavailable" });
      return true;
    }
    setVolumeBoosterGain(
      request.data?.tabId,
      request.data?.gain,
      request.data?.antiClip,
      request.data?.nightMode,
      request.data?.bassCut,
      request.data?.muted,
      request.data?.eqEnabled,
      request.data?.eqGains,
      request.data?.eqPreamp
    )
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  } else if (request.action === Actions.VIDEO_GAMMA_SET_VALUE || request.action === Actions.IMAGE_GAMMA_SET_VALUE) {
    if (!SenderCheck.isFromContentScript(sender)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    const value = request.data?.value;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      sendResponse({ ok: false, error: "invalid-request" });
      return false;
    }
    const [enabledKey, valueKey] = request.action === Actions.VIDEO_GAMMA_SET_VALUE
      ? [StorageKeys.VIDEO_GAMMA_ENABLED, StorageKeys.VIDEO_GAMMA_VALUE]
      : [StorageKeys.IMAGE_GAMMA_ENABLED, StorageKeys.IMAGE_GAMMA_VALUE];
    globalThis.enqueueSettingsWrite(async () => {
      const current = await chrome.storage.local.get(enabledKey);
      if (current[enabledKey] !== true) throw new Error("feature-disabled");
      await chrome.storage.local.set({ [valueKey]: VideoGamma.clampValue(value) });
    }).then(() => sendResponse({ ok: true })).catch((error) => sendResponse({ ok: false, error: String(error.message) }));
    return true;
  } else if (request.action === Actions.LOUPE_REQUEST_CAPTURE) {
    if (!SenderCheck.isFromContentScript(sender)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    const tabId = sender.tab?.id;
    const windowId = sender.tab?.windowId;
    if (!Number.isInteger(tabId) || !Number.isInteger(windowId)) {
      sendResponse({ ok: false, error: "invalid-tab-id" });
      return true;
    }
    let responded = false;
    const safeRespond = (msg) => {
      if (responded) return;
      responded = true;
      sendResponse(msg);
    };
    const captureGeneration = loupeActivationGeneration.get(windowId) ?? 0;
    chrome.tabs
      .query({ active: true, windowId })
      .then((tabs) => {
        const activeTabId = tabs[0]?.id;
        if (activeTabId !== tabId) {
          safeRespond({ ok: false, error: "tab-not-active" });
          return null;
        }
        return chrome.tabs.captureVisibleTab(windowId, {
          format: "jpeg",
          quality: Loupe.CAPTURE_QUALITY,
        });
      })
      .then(async (dataUrl) => {
        if (dataUrl != null) {
          const tabs = await chrome.tabs.query({ active: true, windowId });
          if (tabs[0]?.id !== tabId || (loupeActivationGeneration.get(windowId) ?? 0) !== captureGeneration) {
            safeRespond({ ok: false, error: "tab-changed" });
            return;
          }
          safeRespond({ ok: true, dataUrl });
        } else {
          safeRespond({ ok: false, error: "no-capture" });
        }
      })
      .catch((err) => safeRespond({ ok: false, error: String(err?.message ?? err) }));
    return true;
  } else if (request.action === Actions.NOTEBOOK_LM_LIST) {
    if (!isFromYouTubeContentScript(sender, true)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    notebookLmClient.listNotebooks(request.data?.accountIndex, request.data?.accountEmail)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  } else if (request.action === Actions.NOTEBOOK_LM_SEND) {
    if (!isFromYouTubeContentScript(sender, true)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    notebookLmClient.send(request.data)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  } else if (request.action === Actions.NOTEBOOK_LM_ACCOUNTS) {
    if (!isFromYouTubeContentScript(sender, true)) {
      sendResponse({ ok: false, error: "sender-rejected" });
      return false;
    }
    notebookLmClient.listAccounts()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  }
  return false;
});

/**
 * NotebookLM 系メッセージの sender 検証（/rere RC-P）。
 *
 * `SenderCheck.isFromContentScript` は「自拡張の content script か」しか見ない。本拡張は
 * 全 http(s) サイトに content script を注入しているため、それだけでは「YouTube 由来のみ」
 * というコメント上の不変条件を実装できていなかった。Google セッション Cookie を使う RPC の
 * 起点なので、`sender.url` のオリジンまで確認して defense-in-depth を効かせる。
 */
function isFromYouTubeContentScript(sender, topFrameOnly = false, allowNoCookie = false) {
  if (!SenderCheck.isFromContentScript(sender)) return false;
  if (topFrameOnly && sender.frameId !== 0) return false;
  try {
    const url = new URL(sender.url ?? sender.tab?.url ?? "");
    const host = url.hostname.toLowerCase();
    if (host === "youtube.com" || host.endsWith(".youtube.com")) return true;
    return allowNoCookie && (url.protocol === "https:" || url.protocol === "http:") &&
      (host === "youtube-nocookie.com" || host.endsWith(".youtube-nocookie.com"));
  } catch {
    return false;
  }
}

const notebookLmClient = (() => {
  /** 未ログインはログイン画面への転送で分かる。429・5xx などの一時的な失敗を未ログインとみなさない。 */
  const notOkError = (res) => (res.type === "opaqueredirect" ? "not-authorized" : "network-failed");

  /**
   * NotebookLM トップページから build label (`bl`) と XSRF トークン (`at`) を取得する。
   *
   * 失敗理由を戻り値で区別する（/rere RC-J）。旧実装は「未ログイン」と「Google が HTML の
   * トークンキーを変えた」を同じ null に潰していたため、ログイン済みのユーザーに
   * 「ログインしてください」と表示して原因を誤誘導していた。
   *
   * @returns {Promise<{ok: true, bl: string, at: string} | {ok: false, error: string}>}
   */
  async function fetchNotebookLmTokens(accountIndex, accountEmail) {
    if (accountEmail !== undefined && accountEmail !== null
      && (typeof accountEmail !== "string" || accountEmail === "" || accountEmail.length > 320)) {
      return { ok: false, error: "invalid-account" };
    }
    let res;
    try {
      res = await fetch(NotebookLm.buildHomeUrl(accountIndex), {
        credentials: "include",
        redirect: "manual",
        signal: AbortSignal.timeout(NotebookLm.FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      logNotebookLm("token fetch failed", err);
      return { ok: false, error: "network-failed" };
    }
    if (!res.ok) {
      logNotebookLm(`token fetch not ok: status=${res.status} type=${res.type}`);
      return { ok: false, error: notOkError(res) };
    }
    let html;
    try {
      html = await res.text();
    } catch (err) {
      logNotebookLm("token body read failed", err);
      return { ok: false, error: "network-failed" };
    }
    const bl = NotebookLm.extractToken(html, "cfb2h");
    const at = NotebookLm.extractToken(html, "SNlM0e");
    if (bl && at) {
      if (accountEmail) {
        const email = NotebookLm.extractToken(html, NotebookLm.ACCOUNT_EMAIL_KEY);
        if (!email) {
          logNotebookLm("token page has no account email — NotebookLM 側の仕様変更の可能性");
          return { ok: false, error: "protocol-changed" };
        }
        if (email.toLowerCase() !== accountEmail.toLowerCase()) {
          logNotebookLm("account at this authuser differs from the one shown");
          await forgetAccounts();
          return { ok: false, error: "account-changed" };
        }
      } else if (NotebookLm.normalizeAccountIndex(accountIndex) > 0) {
        const email = NotebookLm.extractToken(html, NotebookLm.ACCOUNT_EMAIL_KEY);
        if (!email) {
          logNotebookLm("token page has no account email — NotebookLM 側の仕様変更の可能性");
          return { ok: false, error: "protocol-changed" };
        }
        const zero = await probeNotebookLmAccount(0).catch(() => ({ ok: false, error: "network-failed" }));
        if (!zero.ok && zero.error !== "not-authorized") return { ok: false, error: zero.error };
        if (zero.ok && zero.email.toLowerCase() === email.toLowerCase()) {
          logNotebookLm("authuser does not exist and resolves to the default account");
          await forgetAccounts();
          return { ok: false, error: "account-changed" };
        }
      }
      return { ok: true, bl, at, accountIndex: NotebookLm.normalizeAccountIndex(accountIndex) };
    }
    logNotebookLm(`token extraction failed (cfb2h=${!!bl} SNlM0e=${!!at}) — NotebookLM 側の仕様変更の可能性`);
    return { ok: false, error: "protocol-changed" };
  }

  /**
   * NotebookLM 連携の診断ログ。テレメトリは持たない方針なので、切り分け材料は
   * 開発者ツールのコンソールにだけ残す（/rere RC-J）。トークン等の秘密値は出さない。
   */
  function logNotebookLm(message, err) {
    if (err) console.warn(`[Vuora] NotebookLM: ${message}`, err);
    else console.warn(`[Vuora] NotebookLM: ${message}`);
  }

  /**
   * batchexecute を 1 回叩いて応答ボディ（テキスト）を返す。
   *
   * @param {{bl: string, at: string}} tokens fetchNotebookLmTokens の戻り値
   * @param {string} rpcId NotebookLm.RPC_* のいずれか
   * @param {string} payload `f.req` の内側に入れる JSON 文字列
   * @param {string} sourcePath `source-path` パラメータ（"/" または "/notebook/<id>"）
   * @returns {Promise<string|null>} 応答ボディ、失敗時 null
   */
  async function callNotebookLmRpc(tokens, rpcId, payload, sourcePath) {
    const { url, body } = NotebookLm.buildRpcRequest({
      rpcId,
      payload,
      sourcePath,
      bl: tokens.bl,
      at: tokens.at,
      reqId: 100000 + Math.floor(Math.random() * 900000),
      accountIndex: tokens.accountIndex,
    });
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        credentials: "include",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(NotebookLm.FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      logNotebookLm(`rpc ${rpcId} fetch failed`, err);
      return null;
    }
    if (!res.ok) {
      logNotebookLm(`rpc ${rpcId} not ok: status=${res.status} type=${res.type}`);
      return null;
    }
    try {
      return await res.text();
    } catch (err) {
      logNotebookLm(`rpc ${rpcId} body read failed`, err);
      return null;
    }
  }

  /**
   * ログイン中の Google アカウントを `authuser` の小さい順に列挙する（アカウント選択 UI 用）。
   *
   * 「アカウント 1」という番号だけでは**どれを選べばいいか分からない**ため、実際のメール
   * アドレスを出す。値は NotebookLM のトップページ HTML の `oPEP7c` キー（実機で確認）。
   *
   * 終了条件が要点: 存在しない `authuser` を指定しても Google はエラーにせず**既定アカウント
   * の HTML を返す**ので、「既出のメールアドレスが出たら打ち切り」でしか範囲を確定できない。
   * 1 回の probe が数百 KB の HTML 取得になるため、結果をキャッシュする
   * （SW のメモリに加え storage.local にも TTL 付きで保存するので、SW 再起動後も使い回せる）。
   *
   * @returns {Promise<{ok: true, at: number, accounts: Array<{index: number, email: string}>}
   *                  | {ok: false, error: string}>}
   */
  let cachedNotebookLmAccounts = null;
  let inFlightNotebookLmAccounts = null;

  /**
   * 1 アカウント分の probe。**メールアドレスが見つかった時点でストリームを打ち切る**。
   *
   * トップページ HTML は 1 件あたり約 330 KB あるが、目的のキーは先頭 10%（約 33 KB）に
   * 現れる（実測）。全文を読むと 10 アカウント probe で 3 MB を超えるため、逐次デコードして
   * 見つけ次第 abort する。`extractToken` は閉じ引用符まで要求するので、途中まで読んだ
   * バッファに対して使っても値が途中で切れることはない。
   *
   * @param {number} index `authuser` インデックス
   * @returns {Promise<{ok: true, email: string} | {ok: false, error: string}>}
   */
  async function probeNotebookLmAccount(index) {
    const ctrl = new AbortController();
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(NotebookLm.FETCH_TIMEOUT_MS)]);
    let res;
    try {
      res = await fetch(NotebookLm.buildHomeUrl(index), { credentials: "include", redirect: "manual", signal });
    } catch (err) {
      logNotebookLm(`account probe ${index} fetch failed`, err);
      return { ok: false, error: "network-failed" };
    }
    if (!res.ok) return { ok: false, error: notOkError(res) };
    const reader = res.body?.getReader?.();
    if (!reader) {
      const email = NotebookLm.extractToken(await res.text(), NotebookLm.ACCOUNT_EMAIL_KEY);
      return email ? { ok: true, email } : { ok: false, error: "protocol-changed" };
    }
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (buf.length < NotebookLm.ACCOUNT_SCAN_MAX_CHARS) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const email = NotebookLm.extractToken(buf, NotebookLm.ACCOUNT_EMAIL_KEY);
        if (email) return { ok: true, email };
      }
    } catch (err) {
      logNotebookLm(`account probe ${index} read failed`, err);
      return { ok: false, error: "network-failed" };
    } finally {
      try { ctrl.abort(); } catch { }
    }
    logNotebookLm(`account probe ${index}: メールアドレスを取得できません — 仕様変更の可能性`);
    return { ok: false, error: "protocol-changed" };
  }

  const isFresh = (cache) => cache && Number.isFinite(cache.at)
    && Date.now() >= cache.at && Date.now() - cache.at < NotebookLm.ACCOUNTS_CACHE_TTL_MS;
  const forgetStoredAccounts = () => chrome.storage.local.remove(StorageKeys.NOTEBOOK_LM_ACCOUNTS_CACHE)
    .catch((err) => logNotebookLm("account cache remove failed", err));
  let accountsGeneration = 0;
  function forgetAccounts() {
    accountsGeneration++;
    cachedNotebookLmAccounts = null;
    inFlightNotebookLmAccounts = null;
    return forgetStoredAccounts();
  }

  async function isSendEnabled() {
    const stored = await chrome.storage.local
      .get([StorageKeys.SEARCH_FIXER_ENABLED, StorageKeys.SEARCH_FIXER_FEATURES])
      .catch(() => ({}));
    return stored[StorageKeys.SEARCH_FIXER_ENABLED] === true
      && SearchFixer.mergeFeatures(stored[StorageKeys.SEARCH_FIXER_FEATURES]).notebookLmSend === true;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    const master = changes[StorageKeys.SEARCH_FIXER_ENABLED];
    const features = changes[StorageKeys.SEARCH_FIXER_FEATURES];
    if ((master && master.newValue !== true)
      || (features && SearchFixer.mergeFeatures(features.newValue).notebookLmSend !== true)) {
      forgetAccounts();
    }
  });

  chrome.storage.local.get(StorageKeys.NOTEBOOK_LM_ACCOUNTS_CACHE).then((stored) => {
    const cache = stored?.[StorageKeys.NOTEBOOK_LM_ACCOUNTS_CACHE];
    if (cache && !isFresh(cache)) return forgetStoredAccounts();
  }).catch((err) => logNotebookLm("account cache read failed", err));

  async function listNotebookLmAccounts() {
    if (isFresh(cachedNotebookLmAccounts)) return { ok: true, ...cachedNotebookLmAccounts };
    cachedNotebookLmAccounts = null;
    if (inFlightNotebookLmAccounts) return await inFlightNotebookLmAccounts;
    const generation = accountsGeneration;
    const listing = inFlightNotebookLmAccounts = (async () => {
      const stored = await chrome.storage.local
        .get(StorageKeys.NOTEBOOK_LM_ACCOUNTS_CACHE)
        .catch(() => ({}));
      const cache = stored?.[StorageKeys.NOTEBOOK_LM_ACCOUNTS_CACHE];
      if (
        cache && Array.isArray(cache.accounts) && cache.accounts.length > 0 &&
        isFresh(cache)
      ) {
        const stillValid = { at: cache.at, accounts: cache.accounts };
        if (generation === accountsGeneration) cachedNotebookLmAccounts = stillValid;
        return { ok: true, ...stillValid };
      }
      if (cache && !isFresh(cache)) await forgetStoredAccounts();
      const probes = await Promise.all(
        Array.from({ length: NotebookLm.MAX_ACCOUNT_INDEX + 1 }, (_, i) => probeNotebookLmAccount(i))
      );
      if (!probes[0].ok && probes[0].error === "not-authorized") return { ok: false, error: "not-authorized" };
      const accounts = [];
      const seen = new Set();
      let truncated = false;
      for (let i = 0; i < probes.length; i++) {
        const probe = probes[i];
        if (!probe.ok) {
          truncated = probe.error === "network-failed";
          break;
        }
        if (seen.has(probe.email)) break;
        seen.add(probe.email);
        accounts.push({ index: i, email: probe.email });
      }
      if (accounts.length === 0) return { ok: false, error: "protocol-changed" };
      const result = { at: Date.now(), accounts };
      if (!truncated && await isSendEnabled() && generation === accountsGeneration) {
        cachedNotebookLmAccounts = result;
        chrome.storage.local
          .set({ [StorageKeys.NOTEBOOK_LM_ACCOUNTS_CACHE]: result })
          .catch(() => {});
      }
      return { ok: true, ...result, ...(truncated && { partial: true }) };
    })();
    try {
      return await listing;
    } finally {
      if (inFlightNotebookLmAccounts === listing) inFlightNotebookLmAccounts = null;
    }
  }

  /** ノートブック一覧を返す（送信先セレクタ用）。 */
  async function listNotebookLmNotebooks(accountIndex, accountEmail) {
    const tokens = await fetchNotebookLmTokens(accountIndex, accountEmail);
    if (!tokens.ok) return { ok: false, error: tokens.error };
    const text = await callNotebookLmRpc(
      tokens,
      NotebookLm.RPC_LIST_NOTEBOOKS,
      JSON.stringify([null, 1, null, [2]]),
      "/"
    );
    if (text == null) return { ok: false, error: "rpc-failed" };
    const payload = NotebookLm.parseBatchPayload(text);
    if (payload == null) {
      logNotebookLm("notebook list payload unparsable — NotebookLM 側の仕様変更の可能性");
      return { ok: false, error: "protocol-changed" };
    }
    return { ok: true, notebooks: NotebookLm.normalizeNotebookList(payload) };
  }

  /**
   * 1 ノートブックあたりのソース上限を取得する（プラン依存。取れなければ保守的な既定値）。
   * 定数は actions.js の `NotebookLm` を単一情報源にする（/rere RC-O: 旧実装は同値の
   * マジックナンバーを background に再掲していて drift 予備軍だった）。
   */
  async function fetchNotebookLmSourceLimit(tokens) {
    const text = await callNotebookLmRpc(
      tokens,
      NotebookLm.RPC_SOURCE_LIMIT,
      NotebookLm.SOURCE_LIMIT_PAYLOAD,
      "/"
    ).catch(() => null);
    if (text == null) return NotebookLm.SOURCE_LIMIT_FALLBACK;
    return text.includes("notebooklm_plus_icon")
      ? NotebookLm.SOURCE_LIMIT_FALLBACK
      : NotebookLm.SOURCE_LIMIT_PLUS;
  }

  /**
   * URL 群を NotebookLM に送る。notebookId 未指定なら title でノートブックを新規作成する。
   *
   * @param {{urls?: string[], title?: string, notebookId?: string|null}} data
   * @returns {Promise<{ok: boolean, url?: string, added?: number, skipped?: number, error?: string}>}
   */
  async function sendToNotebookLm(data) {
    const urls = Array.isArray(data?.urls)
      ? [...new Set(data.urls.map((u) => NotebookLm.normalizeWatchUrl(u)).filter(Boolean))]
      : [];
    if (urls.length === 0) return { ok: false, error: "no-urls" };

    const hasRequestedNotebook = typeof data?.notebookId === "string" && data.notebookId.trim() !== "";
    const requestedNotebookId = NotebookLm.normalizeNotebookId(data?.notebookId);
    if (hasRequestedNotebook && requestedNotebookId === null) {
      return { ok: false, error: "invalid-notebook-id" };
    }

    const accountIndex = NotebookLm.normalizeAccountIndex(data?.accountIndex);
    const tokens = await fetchNotebookLmTokens(accountIndex, data?.accountEmail);
    if (!tokens.ok) return { ok: false, error: tokens.error };

    const createdHere = requestedNotebookId === null;
    let notebookId = requestedNotebookId;
    if (!notebookId) {
      const title = typeof data?.title === "string" && data.title.trim() !== ""
        ? data.title.trim().slice(0, 120)
        : "YouTube";
      const created = await callNotebookLmRpc(
        tokens,
        NotebookLm.RPC_CREATE_NOTEBOOK,
        JSON.stringify([title, null, null, NotebookLm.buildRequestOptions()]),
        "/"
      );
      notebookId = NotebookLm.extractNotebookId(created);
      if (!notebookId) {
        logNotebookLm("create: 応答からノートブック ID を取得できません — 仕様変更の可能性");
        return { ok: false, error: "create-failed" };
      }
    }

    const limit = await fetchNotebookLmSourceLimit(tokens);
    const used = Number.isInteger(data?.existingSources) && data.existingSources > 0 ? data.existingSources : 0;
    const room = Math.max(0, limit - used);
    const accepted = urls.slice(0, room);
    const sources = NotebookLm.buildSourcePayload(accepted);
    if (sources.length === 0) {
      return { ok: false, error: "notebook-full", notebookId, url: NotebookLm.buildNotebookUrl(notebookId, accountIndex) };
    }

    const added = await callNotebookLmRpc(
      tokens,
      NotebookLm.RPC_ADD_SOURCES,
      JSON.stringify([sources, notebookId, NotebookLm.buildRequestOptions()]),
      `/notebook/${notebookId}`
    );
    const addOk = added != null && NotebookLm.parseBatchPayload(added) != null;
    if (!addOk) {
      if (added != null) logNotebookLm("add: 200 応答だが payload を解釈できません — 仕様変更の可能性");
      return {
        ok: false,
        error: "add-failed",
        notebookId,
        createdHere,
        url: NotebookLm.buildNotebookUrl(notebookId, accountIndex),
      };
    }

    const url = NotebookLm.buildNotebookUrl(notebookId, accountIndex);
    let opened = false;
    try {
      await chrome.tabs.create({ url });
      opened = true;
    } catch (err) {
      logNotebookLm("送信先タブを開けませんでした（content script のリンクに退避）", err);
    }

    return {
      ok: true,
      url,
      opened,
      added: sources.length,
      skipped: urls.length - accepted.length,
    };
  }

  return {
    listAccounts: listNotebookLmAccounts,
    listNotebooks: listNotebookLmNotebooks,
    send: sendToNotebookLm,
  };
})();

chrome.tabs.onRemoved.addListener((tabId) => {
  if (!HAS_VOLUME_BOOSTER) return;
  rememberRemovedVolumeBoosterTab(tabId);
  boostedTabIds.delete(tabId);
  releaseVolumeBoosterTab(tabId).catch(() => {});
});

let cachedVolumeSettings = null;
let inFlightVolumeSettings = null;
let cacheSeqId = 0;
const VOLUME_SETTINGS_KEYS = VolumeBooster.SETTINGS_KEYS;

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (!HAS_VOLUME_BOOSTER) return;
  autoApplyVolumeBooster(tabId).catch(() => {});
});

async function autoApplyVolumeBooster(tabId) {
  await restoreBoostedVolumeTabs();
  if (!boostedTabIds.has(tabId)) return;
  if (cachedVolumeSettings === null) {
    const seqAtFetch = cacheSeqId;
    if (inFlightVolumeSettings?.seqId !== seqAtFetch) {
      inFlightVolumeSettings = {
        seqId: seqAtFetch,
        promise: chrome.storage.local.get(VOLUME_SETTINGS_KEYS),
      };
    }
    const fetchState = inFlightVolumeSettings;
    let fetched;
    try {
      fetched = await fetchState.promise;
    } finally {
      if (inFlightVolumeSettings === fetchState) inFlightVolumeSettings = null;
    }
    if (seqAtFetch !== cacheSeqId) {
      return autoApplyVolumeBooster(tabId);
    }
    cachedVolumeSettings = fetched;
  }
  const stored = cachedVolumeSettings;
  if (stored[StorageKeys.VOLUME_BOOSTER_ENABLED] !== true) return;
  const { gain, antiClip, nightMode, bassCut, muted, eqEnabled, eqGains, eqPreamp } =
    VolumeBooster.normalizeSettings(stored);
  await setVolumeBoosterGain(tabId, gain, antiClip, nightMode, bassCut, muted, eqEnabled, eqGains, eqPreamp, true);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (!HAS_VOLUME_BOOSTER) return;
  if (VOLUME_SETTINGS_KEYS.some((key) => key in changes)) {
    cachedVolumeSettings = null;
    cacheSeqId++;
    if (changes[StorageKeys.VOLUME_BOOSTER_ENABLED]?.newValue !== false) {
      restoreBoostedVolumeTabs().then(() => {
        for (const tabId of boostedTabIds) autoApplyVolumeBooster(tabId).catch(() => {});
      });
    }
  }
  if (
    StorageKeys.VOLUME_BOOSTER_ENABLED in changes &&
    changes[StorageKeys.VOLUME_BOOSTER_ENABLED].newValue === false
  ) {
    releaseAllVolumeBoosterTabs();
  }
});

function releaseAllVolumeBoosterTabs() {
  volumeReleaseGeneration += 1;
  const previousBarrier = volumeReleaseBarrier;
  const currentBarrier = previousBarrier
    .catch(() => {})
    .then(() => releaseAllVolumeBoosterTabsDirect())
    .catch(() => {});
  volumeReleaseBarrier = currentBarrier;
  return currentBarrier;
}

async function releaseAllVolumeBoosterTabsDirect() {
  await hydrateOffscreenState().catch(() => {});
  boostedTabIds.clear();
  const release = async () => {
    const res = await chrome.runtime.sendMessage({
      target: Offscreen.TARGET,
      action: Offscreen.ACTION_VOLUME_RELEASE_ALL,
    });
    if (!res) throw new Error("no-response");
    return res;
  };
  try {
    const res = await release().catch(async (err) => {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [chrome.runtime.getURL(Offscreen.PATH)],
      });
      if (contexts.length === 0) throw err;
      return release();
    });
    boostedTabIds.clear();
    if (res?.ok && offscreenState === "CLOSED") offscreenState = "OPEN";
  } catch {
  } finally {
    if (offscreenState !== "CLOSED") scheduleOffscreenClose();
  }
}

async function getActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab;
  } catch {
    return undefined;
  }
}

/**
 * Popup から設定変更を受けた際のエントリ。
 *
 * 責務:
 *   1. 設定値の正規化（clamp / merge）
 *   2. 同期世代の検証と変更キーだけの chrome.storage.local 保存
 *   3. active tab への即時通知（`notifyContentScripts` に委譲）
 *
 * 「制限解除」機能の削除に伴い、対応するハンドラ（contextMenus 再構築 /
 * MW インラインハンドラ除去 / clipboard 関連 / カスタム右クリック許可リスト）も削除済み。
 */
const APPLY_SETTINGS_KEYS = Object.freeze(SettingsSchema.map((entry) => entry.storageKey));

async function handleApplySettings(settings, syncGeneration) {
  return globalThis.enqueueSettingsWrite(() => applySettingsInner(settings, syncGeneration));
}

async function applySettingsInner(settings, syncGeneration) {
  const existing = await chrome.storage.local.get([...APPLY_SETTINGS_KEYS, StorageKeys.SETTINGS_SYNC_APPLIED]);
  if ((existing[StorageKeys.SETTINGS_SYNC_APPLIED] ?? null) !== syncGeneration) {
    throw new Error("stale-settings");
  }
  const merged = { ...existing };
  const featureFields = new Set(["searchFixerFeatures", "instagramCleanerFeatures",
    "tiktokCleanerFeatures", "xCleanerFeatures", "wikipediaFeatures", "wikipediaAppearance"]);
  const changed = SettingsSchema.filter(({ field }) => Object.hasOwn(settings ?? {}, field));
  for (const { field, storageKey } of changed) {
    merged[field] = featureFields.has(field)
      ? { ...existing[storageKey], ...settings[field] } : settings[field];
  }
  const normalized = normalizeSettings(merged);
  const record = toStorageRecord(normalized);
  await chrome.storage.local.set(Object.fromEntries(changed.map(({ storageKey }) => [storageKey, record[storageKey]])));
  await notifyContentScripts(normalized);
}

/**
 * popup から受け取った生の settings オブジェクトを正規化（clamp / merge / boolean 化）。
 *
 * boolean フィールドは `=== true` で厳格判定する（`!!` は禁止）。
 * 理由: storage に紛れ込んだ非 boolean 値（"false" 文字列・数値 1 など）が
 * `!!` だと truthy 判定されて誤って ON 化されうる。デフォルト OFF 方針を堅持するため、
 * 明示的な `true` のときだけ有効化する。
 *
 * **音量ブースターサブトグル (volumeBoosterAntiClipEnabled / NightMode / BassCut / Muted) は
 * APPLY_SETTINGS の対象外**: popup が VOLUME_BOOSTER_SET_GAIN メッセージで gain と一緒に
 * 渡してくるため、保存は popup の SAVE_POPUP_STORAGE（background の保存キュー）側で行う。
 * content script への配信も不要なので normalizeSettings / toStorageRecord には含めない。
 * 新しい音量関連 storage key を増やすときは、この方針を維持するか APPLY_SETTINGS 経路に
 * 統合するかを先に判断すること。
 *
 * **ルーペの zoom / size (loupeZoom / loupeSize) も APPLY_SETTINGS の対象外**: 同じく popup が
 * SAVE_POPUP_STORAGE 経由で保存し、content script は `storage.onChanged` で同期する。
 * loupeEnabled だけ APPLY_SETTINGS 経路に乗せて active tab への即時通知 (APPLY_LOUPE_CS) を担保する。
 * popup から storage.local へ直接書き込むのは settings-sync.js の同期トグル・再試行と、popup.js の
 * install センチネル復旧、および表示言語の選択（`Localizer.save`。端末内のみで同期・バックアップ対象外）だけで、
 * それ以外は保存キュー・同期世代を素通りさせないこと。
 */
function normalizeSettings(settings) {
  return {
    searchFixerEnabled: settings?.searchFixerEnabled === true,
    searchFixerFeatures: SearchFixer.mergeFeatures(settings?.searchFixerFeatures),
    searchFixerGridItems: SearchFixer.clampGridItems(settings?.searchFixerGridItems),
    amazonDeliveryTotalEnabled: settings?.amazonDeliveryTotalEnabled === true,
    amazonRankingJumpEnabled: settings?.amazonRankingJumpEnabled === true,
    amazonMerchantInfoEnabled: settings?.amazonMerchantInfoEnabled === true,
    googlePhotosCleanupEnabled: settings?.googlePhotosCleanupEnabled === true,
    instagramCleanerEnabled: settings?.instagramCleanerEnabled === true,
    instagramCleanerFeatures: InstagramCleaner.mergeFeatures(settings?.instagramCleanerFeatures),
    tiktokCleanerEnabled: settings?.tiktokCleanerEnabled === true,
    tiktokCleanerFeatures: TikTokCleaner.mergeFeatures(settings?.tiktokCleanerFeatures),
    wikipediaEnabled: settings?.wikipediaEnabled === true,
    wikipediaFeatures: WikipediaReader.mergeFeatures(settings?.wikipediaFeatures),
    wikipediaAppearance: WikipediaReader.normalizeAppearance(settings?.wikipediaAppearance),
    xCleanerEnabled: settings?.xCleanerEnabled === true,
    xCleanerFeatures: XCleaner.mergeFeatures(settings?.xCleanerFeatures),
    videoGammaEnabled: settings?.videoGammaEnabled === true,
    videoGammaValue: VideoGamma.clampValue(settings?.videoGammaValue),
    videoFillEnabled: settings?.videoFillEnabled === true,
    videoFillMode: VideoFill.normalizeMode(settings?.videoFillMode),
    videoFillTarget: VideoFill.normalizeTarget(settings?.videoFillTarget),
    videoCropEnabled: settings?.videoCropEnabled === true,
    videoToolsEnabled: settings?.videoToolsEnabled === true,
    videoRotateEnabled: settings?.videoRotateEnabled === true,
    imageGammaEnabled: settings?.imageGammaEnabled === true,
    imageGammaValue: VideoGamma.clampValue(settings?.imageGammaValue),
    imageRotateEnabled: settings?.imageRotateEnabled === true,
    loupeEnabled: settings?.loupeEnabled === true,
  };
}

/** 正規化済み settings から chrome.storage.local.set 用のレコードを構築。
 *  /rere B2-I003/D-003 修正: SettingsSchema から導出して手書き列挙を廃止。
 *  新 master トグル追加時の「toStorageRecord への追加忘れ」事故 (drift) を構造的に防止。
 *  各 entry は `{ field, storageKey }` を持ち、normalizeSettings の戻り値から storageKey 経由で
 *  storage レコードを generate する。normalizeSettings の戻り値キー (= field 名) と SettingsSchema
 *  の field が一致することは test/actions.test.js の "SettingsSchema" テストで保証されている。 */
function toStorageRecord(s) {
  return Object.fromEntries(
    SettingsSchema.map(({ field, storageKey }) => [storageKey, s[field]])
  );
}

/**
 * active tab に対して URL に応じた APPLY_* メッセージを配布する。
 * storage.onChanged でも全タブ同期されるが、active tab だけは即時反映するためこのパスが必要。
 *
 * 各ターゲットへの sendMessage は受信側が居ないと例外になるため `.catch(() => {})` でガード。
 * 全機能スキップになる非 HTTP(S) ページ (`chrome://`, `file://` 等) は早期 return。
 */
async function notifyContentScripts(s) {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  const url = tab.url ?? "";
  if (!url.startsWith("http://") && !url.startsWith("https://")) return;

  const TOP_FRAME = { frameId: 0 };

  const messages = [
    [{ action: Actions.APPLY_VIDEO_GAMMA_CS, data: {
      enabled: s.videoGammaEnabled,
      value: s.videoGammaValue,
    } }, undefined],
    [{ action: Actions.APPLY_VIDEO_FILL_CS, data: {
      enabled: s.videoFillEnabled,
      mode: s.videoFillMode,
      target: s.videoFillTarget,
    } }, undefined],
    [{ action: Actions.APPLY_VIDEO_CROP_CS, data: { enabled: s.videoCropEnabled } }, undefined],
    [{ action: Actions.APPLY_VIDEO_TOOLS_CS, data: { enabled: s.videoToolsEnabled } }, undefined],
    [{ action: Actions.APPLY_VIDEO_ROTATE_CS, data: { enabled: s.videoRotateEnabled } }, undefined],
    [{ action: Actions.APPLY_IMAGE_ADJUST_CS, data: {
      gamma: s.imageGammaEnabled,
      gammaValue: s.imageGammaValue,
      rotate: s.imageRotateEnabled,
    } }, undefined],
    [{ action: Actions.APPLY_LOUPE_CS, data: { enabled: s.loupeEnabled } }, TOP_FRAME],
  ];
  if (isYouTubeUrl(url)) {
    messages.push([{ action: Actions.APPLY_SEARCH_FIXER_CS, data: {
      enabled: s.searchFixerEnabled,
      features: s.searchFixerFeatures,
      gridItems: s.searchFixerGridItems,
    } }, TOP_FRAME]);
  }
  if (isAmazonAutoDeliveryUrl(url)) {
    messages.push([{ action: Actions.APPLY_AMAZON_DELIVERY_TOTAL_CS, data: {
      enabled: s.amazonDeliveryTotalEnabled,
    } }, TOP_FRAME]);
  }
  if (isAmazonUrl(url)) {
    messages.push([{ action: Actions.APPLY_AMAZON_RANKING_JUMP_CS, data: {
      enabled: s.amazonRankingJumpEnabled,
    } }, TOP_FRAME]);
    messages.push([{ action: Actions.APPLY_AMAZON_MERCHANT_INFO_CS, data: {
      enabled: s.amazonMerchantInfoEnabled,
    } }, TOP_FRAME]);
  }
  if (/^https:\/\/photos\.google\.com\//i.test(url)) {
    messages.push([{ action: Actions.APPLY_GOOGLE_PHOTOS_CLEANUP_CS, data: {
      enabled: s.googlePhotosCleanupEnabled,
    } }, TOP_FRAME]);
  }
  if (isInstagramUrl(url)) {
    messages.push([{ action: Actions.APPLY_INSTAGRAM_CLEANER_CS, data: {
      enabled: s.instagramCleanerEnabled,
      features: s.instagramCleanerFeatures,
    } }, TOP_FRAME]);
  }
  if (isTikTokUrl(url)) {
    messages.push([{ action: Actions.APPLY_TIKTOK_CLEANER_CS, data: {
      enabled: s.tiktokCleanerEnabled,
      features: s.tiktokCleanerFeatures,
    } }, TOP_FRAME]);
  }
  if (/^https?:\/\/(?:[a-z0-9-]+\.)*wikipedia\.org(?::\d+)?\//i.test(url)) {
    messages.push([{ action: Actions.APPLY_WIKIPEDIA_CS, data: {
      enabled: s.wikipediaEnabled, features: s.wikipediaFeatures, appearance: s.wikipediaAppearance,
    } }, TOP_FRAME]);
  }
  if (isXUrl(url)) {
    messages.push([{ action: Actions.APPLY_X_CLEANER_CS, data: {
      enabled: s.xCleanerEnabled,
      features: s.xCleanerFeatures,
    } }, TOP_FRAME]);
  }
  for (const [msg, opts] of messages) void safeSendMessage(tab.id, msg, opts);
}

/**
 * 受信側不在 reject (chrome:// / about: / 非マッチタブ / content script 未注入) は expected なので
 * silent skip する。CLAUDE.md「`chrome.runtime.sendMessage` の expected error」参照。
 */
function safeSendMessage(tabId, message, options) {
  const p = options
    ? chrome.tabs.sendMessage(tabId, message, options)
    : chrome.tabs.sendMessage(tabId, message);
  return p.catch(() => {});
}

function isYouTubeUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "youtube.com" || h.endsWith(".youtube.com");
  } catch {
    return false;
  }
}

function isAmazonAutoDeliveryUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (u.hostname.toLowerCase() !== "www.amazon.co.jp") return false;
    return /^\/(?:-\/[a-z]{2}(?:_[A-Z]{2})?\/)?auto-deliveries/.test(u.pathname);
  } catch {
    return false;
  }
}

/** www.amazon.co.jp の任意ページ（ランキング移動ボタンの対象。商品ページかは content script が自己判定） */
function isAmazonUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    return u.hostname.toLowerCase() === "www.amazon.co.jp";
  } catch {
    return false;
  }
}

function isInstagramUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "instagram.com" || h.endsWith(".instagram.com");
  } catch {
    return false;
  }
}

function isTikTokUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "tiktok.com" || h.endsWith(".tiktok.com");
  } catch {
    return false;
  }
}

/** X（旧 Twitter）。改名後も twitter.com は x.com へ転送されるだけで残っているため両方見る。 */
function isXUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return h === "x.com" || h.endsWith(".x.com") || h === "twitter.com" || h.endsWith(".twitter.com");
  } catch {
    return false;
  }
}

let offscreenState = "CLOSED";
let offscreenCreatingPromise = null;
let offscreenClosingPromise = null;
let offscreenIdleTimer = null;
let offscreenCloseGeneration = 0;
let activeVolumeSetGainCount = 0;
let volumeReleaseGeneration = 0;
let volumeReleaseBarrier = Promise.resolve();
/** @type {Set<number>} */
const boostedTabIds = new Set();
/** @type {Set<number>} setVolumeBoosterGain の in-flight 完了より先に閉じられたタブ ID */
const removedVolumeBoosterTabIds = new Set();
/** @type {Map<number, Promise<unknown>>} タブ単位のSET/RELEASE受信順キュー */
const volumeTabOperationQueues = new Map();

function enqueueVolumeTabOperation(tabId, operation) {
  const previous = volumeTabOperationQueues.get(tabId) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  volumeTabOperationQueues.set(tabId, current);
  const cleanup = () => {
    if (volumeTabOperationQueues.get(tabId) === current) {
      volumeTabOperationQueues.delete(tabId);
    }
  };
  current.then(cleanup, cleanup);
  return current;
}

const handleVolumeStreamEnded = async (tabId) => {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "invalid-tab-id" };
  }
  return await enqueueVolumeTabOperation(tabId, async () => {
    const current = await getVolumeBoosterGainDirect(tabId);
    if (!Number.isFinite(current?.gain)) {
      boostedTabIds.delete(tabId);
      scheduleOffscreenClose();
    }
    return { ok: true };
  });
};

function rememberRemovedVolumeBoosterTab(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return;
  removedVolumeBoosterTabIds.add(tabId);
  setTimeout(() => {
    removedVolumeBoosterTabIds.delete(tabId);
  }, 5 * 60 * 1000);
}

async function markVolumeBoosterTabActive(tabId) {
  if (removedVolumeBoosterTabIds.has(tabId)) {
    await releaseVolumeBoosterTabDirect(tabId).catch(() => {});
    return false;
  }
  boostedTabIds.add(tabId);
  return true;
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen) return false;

  if (offscreenClosingPromise) {
    try { await offscreenClosingPromise; } catch {}
  }

  const url = chrome.runtime.getURL(Offscreen.PATH);

  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url],
    });
    if (contexts.length > 0) {
      offscreenState = "OPEN";
      return true;
    }
  } catch (err) {
    console.warn("[Vuora] getContexts failed:", err);
    if (offscreenState === "OPEN") return true;
  }

  if (offscreenCreatingPromise) {
    try {
      const ok = await offscreenCreatingPromise;
      return ok === true;
    } catch {
      return false;
    }
  }

  offscreenState = "CREATING";
  const localPromise = chrome.offscreen
    .createDocument({
      url: Offscreen.PATH,
      reasons: Offscreen.REASONS,
      justification: "音量ブースター機能の AudioContext 維持と tabCapture ストリーム保持のため",
    })
    .then(() => {
      offscreenState = "OPEN";
      return true;
    })
    .catch((err) => {
      if (String(err?.message ?? "").includes("Only one offscreen document")) {
        offscreenState = "OPEN";
        return true;
      }
      console.warn("[Vuora] createDocument failed:", err);
      offscreenState = "CLOSED";
      if (offscreenCreatingPromise === localPromise) offscreenCreatingPromise = null;
      return false;
    });
  offscreenCreatingPromise = localPromise;
  return await localPromise;
}

function invalidateOffscreenCloseCycle() {
  offscreenCloseGeneration += 1;
  if (offscreenIdleTimer) clearTimeout(offscreenIdleTimer);
  offscreenIdleTimer = null;
}

function scheduleOffscreenClose() {
  invalidateOffscreenCloseCycle();
  const closeGeneration = offscreenCloseGeneration;
  offscreenIdleTimer = setTimeout(async () => {
    if (closeGeneration !== offscreenCloseGeneration) return;
    offscreenIdleTimer = null;
    if (!chrome.offscreen) return;
    if (offscreenState === "CREATING" || offscreenState === "CLOSING") return;
    if (activeVolumeSetGainCount > 0) {
      scheduleOffscreenClose();
      return;
    }
    const active = await isVolumeBoosterActive();
    if (closeGeneration !== offscreenCloseGeneration) return;
    if (active) {
      scheduleOffscreenClose();
      return;
    }
    if (offscreenState !== "OPEN") {
      if (offscreenState === "CLOSED") return;
      scheduleOffscreenClose();
      return;
    }
    if (closeGeneration !== offscreenCloseGeneration) return;
    offscreenState = "CLOSING";
    offscreenClosingPromise = chrome.offscreen
      .closeDocument()
      .catch(() => {})
      .finally(() => {
        offscreenState = "CLOSED";
        offscreenClosingPromise = null;
        offscreenCreatingPromise = null;
      });
  }, Offscreen.IDLE_MS);
}

let offscreenHydratePromise = null;
function hydrateOffscreenState() {
  offscreenHydratePromise ??= (async () => {
    const url = chrome.runtime.getURL(Offscreen.PATH);
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url],
    });
    if (contexts.length > 0 && offscreenState === "CLOSED") {
      offscreenState = "OPEN";
      scheduleOffscreenClose();
    }
  })().catch((err) => {
    offscreenHydratePromise = null;
    throw err;
  });
  return offscreenHydratePromise;
}
hydrateOffscreenState().catch(() => { });

let volumeRestorePromise = null;
function restoreBoostedVolumeTabs() {
  volumeRestorePromise ??= (async () => {
    await hydrateOffscreenState();
    if (offscreenState === "CLOSED") return;
    if (offscreenState !== "OPEN") throw new Error(`offscreen-${offscreenState}`);
    const generation = volumeReleaseGeneration;
    const res = await chrome.runtime.sendMessage({
      target: Offscreen.TARGET,
      action: Offscreen.ACTION_VOLUME_QUERY_ACTIVE,
    });
    if (!Array.isArray(res?.tabIds)) throw new Error("no-response");
    const tabIds = res.tabIds.filter((id) => Number.isInteger(id) && id > 0);
    const results = await Promise.allSettled(tabIds.map((tabId) => enqueueVolumeTabOperation(tabId, async () => {
      const current = await chrome.runtime.sendMessage({
        target: Offscreen.TARGET,
        action: Offscreen.ACTION_VOLUME_GET_GAIN,
        tabId,
      });
      if (!current) throw new Error("no-response");
      if (Number.isFinite(current.gain) && !removedVolumeBoosterTabIds.has(tabId) &&
          generation === volumeReleaseGeneration) {
        boostedTabIds.add(tabId);
      }
    })));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  })().catch((err) => {
    volumeRestorePromise = null;
    console.warn("[Vuora] restoring boosted tabs failed:", err);
  });
  return volumeRestorePromise;
}

async function isVolumeBoosterActive() {
  if (offscreenState === "CLOSED") return false;

  if (boostedTabIds.size > 0) return true;

  if (offscreenState !== "OPEN") {
    try {
      const url = chrome.runtime.getURL(Offscreen.PATH);
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [url],
      });
      if (contexts.length === 0) return false;
    } catch {
      return true;
    }
  }
  try {
    const res = await chrome.runtime.sendMessage({
      target: Offscreen.TARGET,
      action: Offscreen.ACTION_VOLUME_QUERY_ACTIVE,
    });
    if (!res) return true;
    return Number(res.activeCount ?? 0) > 0;
  } catch {
    return true;
  }
}

/**
 * 指定タブの音量を設定する。スライダー値が UNITY (100) のときは AudioContext を解放するだけで
 * 新規 tabCapture は呼ばない（リソース節約 + chrome:// 等での無駄なエラー回避）。
 *
 * `antiClip` / `nightMode` は popup から渡される DynamicsCompressor 機能フラグで、
 * offscreen 側で各 compressor のパラメータを切り替える。`bassCut`（壁ドン対策モード）は
 * highpass BiquadFilterNode の機能フラグ。いずれも OFF 時はチェーンに残したままバイパス
 * 設定（compressor は ratio:1、filter は frequency:0）にするため、トグル切替時に音切れは発生しない。
 */
async function setVolumeBoosterGain(tabId, gain, antiClip, nightMode, bassCut, muted, eqEnabled, eqGains, eqPreamp, existingOnly = false) {
  activeVolumeSetGainCount += 1;
  invalidateOffscreenCloseCycle();
  const operationGeneration = volumeReleaseGeneration;
  try {
    return await enqueueVolumeTabOperation(
      tabId,
      () => setVolumeBoosterGainImpl(
        tabId,
        gain,
        antiClip,
        nightMode,
        bassCut,
        muted,
        eqEnabled,
        eqGains,
        eqPreamp,
        operationGeneration,
        existingOnly,
      ),
    );
  } finally {
    activeVolumeSetGainCount -= 1;
    scheduleOffscreenClose();
  }
}

async function setVolumeBoosterGainImpl(
  tabId,
  gain,
  antiClip,
  nightMode,
  bassCut,
  muted,
  eqEnabled,
  eqGains,
  eqPreamp,
  operationGeneration,
  existingOnly,
) {
  await volumeReleaseBarrier.catch(() => {});
  if (operationGeneration !== volumeReleaseGeneration) {
    return { ok: false, error: "release-all-during-set" };
  }
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "invalid-tab-id" };
  }
  const clamped = VolumeBooster.clampValue(gain);
  const antiClipFlag = antiClip === true;
  const nightModeFlag = nightMode === true;
  const bassCutFlag = bassCut === true;
  const mutedFlag = muted === true;
  const eqActiveFlag = eqEnabled === true;

  if (
    VolumeBooster.isUnityRelease({
      gain: clamped,
      antiClip: antiClipFlag,
      nightMode: nightModeFlag,
      bassCut: bassCutFlag,
      muted: mutedFlag,
      eqEnabled: eqActiveFlag,
    })
  ) {
    await releaseVolumeBoosterTabDirect(tabId).catch(() => {});
    return { ok: true, gain: VolumeBooster.UNITY };
  }

  const ready = await ensureOffscreenDocument();
  if (!ready) return { ok: false, error: "offscreen-unavailable" };
  if (operationGeneration !== volumeReleaseGeneration) {
    return { ok: false, error: "release-all-during-set" };
  }

  const existing = await getVolumeBoosterGainDirect(tabId);
  if (operationGeneration !== volumeReleaseGeneration) {
    return { ok: false, error: "release-all-during-set" };
  }
  const sendGain = (streamId) => chrome.runtime.sendMessage({
    target: Offscreen.TARGET,
    action: Offscreen.ACTION_VOLUME_SET_GAIN,
    tabId,
    streamId,
    gain: clamped,
    antiClip: antiClipFlag,
    nightMode: nightModeFlag,
    bassCut: bassCutFlag,
    muted: mutedFlag,
    eqEnabled: eqActiveFlag,
    eqGains,
    eqPreamp,
  });
  if (Number.isFinite(existing?.gain)) {
    let res;
    try {
      res = await sendGain(null);
    } catch (err) {
      console.warn("[Vuora] existing-path sendMessage failed, falling through:", err);
    }
    if (operationGeneration !== volumeReleaseGeneration) {
      if (res?.ok) await releaseVolumeBoosterTabDirect(tabId).catch(() => {});
      return { ok: false, error: "release-all-during-set" };
    }
    if (res?.ok) {
      await markVolumeBoosterTabActive(tabId);
      return res;
    }
    if (res && res.error !== "invalid-stream-id") {
      return res;
    }
  }

  if (existingOnly) return { ok: false, error: "volume-stream-ended" };

  let streamId = null;
  try {
    const { promise, resolve, reject } = Promise.withResolvers();
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(id);
    });
    streamId = await promise;
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }

  if (operationGeneration !== volumeReleaseGeneration) {
    return { ok: false, error: "release-all-during-set" };
  }

  try {
    const res = await sendGain(streamId);
    if (operationGeneration !== volumeReleaseGeneration) {
      if (res?.ok) await releaseVolumeBoosterTabDirect(tabId).catch(() => {});
      return { ok: false, error: "release-all-during-set" };
    }
    if (res?.ok) {
      const marked = await markVolumeBoosterTabActive(tabId);
      if (!marked) {
        return { ok: false, error: "tab-closed-during-init" };
      }
    }
    return res ?? { ok: false, error: "no-response" };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

/**
 * getContexts なしで offscreen に直接 GET_GAIN を送る軽量バージョン (2-C1 修正)。
 * `ensureOffscreenDocument` が直前で ready=true を返した呼び出し経路では offscreen の
 * 存在は確定しているため、`getContexts` 1 往復を省略して RTT を約 50% 削減できる。
 */
async function getVolumeBoosterGainDirect(tabId) {
  if (typeof tabId !== "number") return { gain: null };
  try {
    const res = await chrome.runtime.sendMessage({
      target: Offscreen.TARGET,
      action: Offscreen.ACTION_VOLUME_GET_GAIN,
      tabId,
    });
    return { gain: res?.gain ?? null };
  } catch {
    return { gain: null };
  }
}

/**
 * 指定タブの AudioContext を解放（スライダー 100% 復帰時に呼ぶ）。
 *
 * 最適化として `chrome.runtime.getContexts` で「offscreen 不在なら早期 return」を行い
 * 無駄な sendMessage を抑制する。getContexts 自体が一時失敗した場合は release を
 * 諦めず sendMessage に fall-through し、受信側不在なら catch で握りつぶす。
 */
async function releaseVolumeBoosterTab(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return { ok: true };
  return await enqueueVolumeTabOperation(tabId, () => releaseVolumeBoosterTabDirect(tabId));
}

async function releaseVolumeBoosterTabDirect(tabId) {
  if (!Number.isInteger(tabId) || tabId <= 0) return { ok: true };
  boostedTabIds.delete(tabId);
  try {
    const url = chrome.runtime.getURL(Offscreen.PATH);
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [url],
    });
    if (contexts.length === 0) return { ok: true };
  } catch {
  }
  try {
    await chrome.runtime.sendMessage({
      target: Offscreen.TARGET,
      action: Offscreen.ACTION_VOLUME_RELEASE_TAB,
      tabId,
    });
  } catch {
  } finally {
    scheduleOffscreenClose();
  }
  return { ok: true };
}

chrome.commands?.onCommand?.addListener(async (command) => {
  const match = /^youtube-(quality|rate|volume)-(\d+)$/.exec(command);
  if (!match) return;
  const kind = match[1]; const index = Number(match[2]) - 1;
  if (index < 0 || index >= ({ quality: 9, rate: 8, volume: 5 })[kind]) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) await chrome.tabs.sendMessage(tab.id, { action: "YOUTUBE_PLAYER_COMMAND", kind, index });
  } catch { }
});
