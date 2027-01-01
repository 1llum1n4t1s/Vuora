(() => {
  "use strict";
  let writeChain = Promise.resolve();
  globalThis.enqueueSettingsWrite = (operation) => {
    const run = writeChain.then(operation);
    writeChain = run.catch(() => {});
    return run;
  };
  const K = StorageKeys;
  const PREFIX = "vuora.settings.v2.";
  const LEGACY_PREFIX = "vuora.settings.v1.";
  const EQ = "equalizer";
  const playerGroups = Object.keys(SearchFixer.PLAYER_CONTROLS.DEFAULT_SETTINGS);
  const playerPrefix = K.YOUTUBE_PLAYER_SETTINGS + "/";
  const eqKeys = [K.VOLUME_BOOSTER_EQ_ENABLED, K.VOLUME_BOOSTER_EQ_GAINS,
    K.VOLUME_BOOSTER_EQ_PREAMP, K.VOLUME_BOOSTER_EQ_PRESET];
  const features = new Map([
    [K.SEARCH_FIXER_FEATURES, SearchFixer], [K.INSTAGRAM_CLEANER_FEATURES, InstagramCleaner],
    [K.TIKTOK_CLEANER_FEATURES, TikTokCleaner], [K.X_CLEANER_FEATURES, XCleaner],
    [K.WIKIPEDIA_FEATURES, WikipediaReader],
  ]);
  const scalarKeys = [...new Set([
    ...SettingsSchema.map(({ storageKey }) => storageKey).filter((key) => !features.has(key)),
    K.VOLUME_BOOSTER_ENABLED, K.VOLUME_BOOSTER_LAST_GAIN,
    K.VOLUME_BOOSTER_ANTI_CLIP_ENABLED, K.VOLUME_BOOSTER_NIGHT_MODE_ENABLED,
    K.VOLUME_BOOSTER_BASS_CUT_ENABLED, K.VOLUME_BOOSTER_MUTED_ENABLED,
    K.LOUPE_ZOOM, K.LOUPE_SIZE, K.COLOR_PICKER_DEFAULT_FORMAT, K.COLOR_PICKER_HEX_HASH,
    K.SEARCH_FIXER_NG_WORDS,
  ])];
  const keys = [K.YOUTUBE_PLAYER_SETTINGS, ...scalarKeys, ...features.keys(), ...eqKeys, K.SEARCH_FIXER_BLOCKED_CHANNELS];
  const scalarNormalizers = new Map([
    [K.WIKIPEDIA_APPEARANCE, WikipediaReader.normalizeAppearance],
    [K.SEARCH_FIXER_GRID_ITEMS, SearchFixer.clampGridItems],
    [K.VOLUME_BOOSTER_LAST_GAIN, VolumeBooster.clampValue],
    [K.VIDEO_GAMMA_VALUE, VideoGamma.clampValue],
    [K.IMAGE_GAMMA_VALUE, VideoGamma.clampValue],
    [K.VIDEO_FILL_MODE, VideoFill.normalizeMode], [K.VIDEO_FILL_TARGET, VideoFill.normalizeTarget],
    [K.LOUPE_ZOOM, Loupe.validateZoom], [K.LOUPE_SIZE, Loupe.clampSize],
    [K.COLOR_PICKER_DEFAULT_FORMAT, ColorPicker.normalizeFormat],
    [K.SEARCH_FIXER_NG_WORDS, SearchFixer.normalizeNgWords],
  ]);
  const normalizeScalar = (id, value) => scalarNormalizers.has(id)
    ? scalarNormalizers.get(id)(value) : id === K.COLOR_PICKER_HEX_HASH ? value !== false : value === true;
  const validScalar = (id, value) => id === K.WIKIPEDIA_APPEARANCE
    ? WikipediaReader.isValidAppearance(value)
    : scalarNormalizers.has(id)
    ? equal(value, normalizeScalar(id, value)) : typeof value === "boolean";
  const fixedBuckets = new Map(scalarKeys.map((key) => [key, key]));
  fixedBuckets.set(EQ, EQ);
  for (const group of playerGroups) fixedBuckets.set(playerPrefix + group, playerPrefix + group);
  for (const [key, spec] of features) {
    for (const name of Object.keys(spec.DEFAULT_FEATURES)) fixedBuckets.set(`${key}/${name}`, key);
  }
  const channelPrefix = `${K.SEARCH_FIXER_BLOCKED_CHANNELS}/`;
  const CHANNEL_BUCKET = "channels.";
  const channelId = (key) => channelPrefix + encodeURIComponent(key);
  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
    }
    return value;
  };
  const equal = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
  const pack = (value) => value === undefined ? { deleted: true } : { value };
  const payload = (record) => record.deleted === true ? { deleted: true } : { value: record.value };
  const compare = (a, b) => {
    for (let i = 0; i < 3; i++) {
      if (a.stamp[i] !== b.stamp[i]) return a.stamp[i] > b.stamp[i] ? 1 : -1;
    }
    const av = JSON.stringify(stable(payload(a)));
    const bv = JSON.stringify(stable(payload(b)));
    return av === bv ? 0 : av > bv ? 1 : -1;
  };
  const channelKey = (id) => {
    if (!id.startsWith(channelPrefix)) return null;
    try {
      const key = decodeURIComponent(id.slice(channelPrefix.length));
      return SearchFixer.normalizeBlockedChannels([{ key }])[0]?.key === key ? key : null;
    } catch { return null; }
  };
  const bucketFor = (id) => {
    if (fixedBuckets.has(id)) return fixedBuckets.get(id);
    const key = channelKey(id);
    if (!key) return null;
    let hash = 2166136261;
    for (const char of key) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
    return `${CHANNEL_BUCKET}${(hash >>> 0) % 32}`;
  };
  const validStamp = (s) => Array.isArray(s) && s.length === 3 && Number.isSafeInteger(s[0]) && s[0] >= 0 &&
    s[0] <= 8640000000000000 && Number.isSafeInteger(s[1]) && s[1] >= 0 && s[1] < Number.MAX_SAFE_INTEGER &&
    typeof s[2] === "string" && /^[\w-]{1,64}$/.test(s[2]);
  const validRecord = (id, record) => {
    if (!bucketFor(id) || !record || typeof record !== "object") return false;
    if (!validStamp(record.stamp)) return false;
    if (record.deleted === true) return id !== EQ && !features.has(bucketFor(id));
    if (!Object.hasOwn(record, "value")) return false;
    if (id.startsWith(playerPrefix)) {
      const group = id.slice(playerPrefix.length);
      return equal(record.value, SearchFixer.PLAYER_CONTROLS.normalizeSettings({ [group]: record.value })[group]);
    }
    if (features.has(bucketFor(id))) return typeof record.value === "boolean";
    if (id === EQ) return record.value && typeof record.value === "object" &&
      eqKeys.every((key) => Object.hasOwn(record.value, key)) && equal(record.value, snapshot(record.value)[EQ].value);
    if (id.startsWith(channelPrefix)) {
      const entry = SearchFixer.normalizeBlockedChannels([record.value])[0];
      return entry?.key === channelKey(id) && equal(entry, record.value);
    }
    return validScalar(id, record.value);
  };
  const snapshot = (view) => {
    const out = Object.fromEntries(scalarKeys.map((key) => [key, pack(view[key])]));
    for (const [key, spec] of features) {
      for (const [name, value] of Object.entries(spec.mergeFeatures(view[key]))) out[`${key}/${name}`] = { value };
    }
    const player = SearchFixer.PLAYER_CONTROLS.normalizeSettings(view[K.YOUTUBE_PLAYER_SETTINGS]);
    for (const group of playerGroups) out[playerPrefix + group] = { value: player[group] };
    out[EQ] = { value: {
      [K.VOLUME_BOOSTER_EQ_ENABLED]: view[K.VOLUME_BOOSTER_EQ_ENABLED] === true,
      [K.VOLUME_BOOSTER_EQ_GAINS]: VolumeBooster.clampEqGains(view[K.VOLUME_BOOSTER_EQ_GAINS]),
      [K.VOLUME_BOOSTER_EQ_PREAMP]: VolumeBooster.clampEqPreamp(view[K.VOLUME_BOOSTER_EQ_PREAMP]),
      [K.VOLUME_BOOSTER_EQ_PRESET]: VolumeBooster.normalizeEqPreset(view[K.VOLUME_BOOSTER_EQ_PRESET]),
    } };
    for (const entry of SearchFixer.normalizeBlockedChannels(view[K.SEARCH_FIXER_BLOCKED_CHANNELS])) {
      out[channelId(entry.key)] = { value: entry };
    }
    return out;
  };

  let state;
  let active = false;
  let generation = 0;
  let revision = 0;
  let stateQueue = Promise.resolve();
  let networkQueue = Promise.resolve();
  let timer;
  let attempts = 0;
  const expected = new Map();
  const setStatus = (value) => chrome.storage.local.set({ [K.SETTINGS_SYNC_STATUS]: value });
  const save = () => chrome.storage.local.set({ [K.SETTINGS_SYNC_STATE]: state });
  const enqueue = (fn) => {
    const result = stateQueue.then(fn);
    stateQueue = result.catch(() => {});
    return result;
  };
  const observe = (stamp) => {
    if (stamp[0] > state.clock[0] || (stamp[0] === state.clock[0] && stamp[1] > state.clock[1])) {
      state.clock = stamp.slice(0, 2);
    }
  };
  const nextStamp = (at) => {
    const time = Math.max(at, state.clock[0]);
    const count = time === state.clock[0] ? state.clock[1] + 1 : 0;
    state.clock = [time, count];
    return [time, count, state.device];
  };
  const recordChanges = (before, after, at) => {
    const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((id) => !equal(before[id], after[id]) &&
        validRecord(id, { ...(after[id] || { deleted: true }), stamp: [0, 0, "validation"] }));
    if (!changed.length) return;
    const stamp = nextStamp(at);
    for (const id of changed) state.records[id] = { ...(after[id] || { deleted: true }), stamp };
  };
  const isPlayerDefault = (id, value) => id.startsWith(playerPrefix) &&
    equal(value, SearchFixer.PLAYER_CONTROLS.DEFAULT_SETTINGS[id.slice(playerPrefix.length)]);
  const isPhantom = (id, record) => record.stamp[0] === 0 && record.stamp[1] === 0 &&
    (record.deleted === true || isPlayerDefault(id, record.value));
  const outrankPhantom = (value) => ({ value, stamp: [0, 1, state.device] });
  const JOIN_COUNT_BASE = 8640000000000000;
  const joinStamp = () => [0, JOIN_COUNT_BASE - Date.now(), state.device];
  const liftJoined = (id, record) => record.stamp[0] === 0 && record.stamp[1] <= 1 && !isPhantom(id, record)
    ? { ...record, stamp: [0, JOIN_COUNT_BASE + record.stamp[1], record.stamp[2]] } : record;
  const ITEM_MAX_BYTES = 8192;
  const byteLength = (text) => encodeURIComponent(text).replace(/%../g, "x").length;
  const isUnreadable = (id, record) => !!record && typeof record === "object" && record.deleted !== true &&
    Object.hasOwn(record, "value") && validStamp(record.stamp) && !validRecord(id, record) &&
    byteLength(JSON.stringify(record)) <= ITEM_MAX_BYTES;
  const merge = (remote) => {
    let changed = false;
    for (const [key, bucket] of Object.entries(remote)) {
      if (!key.startsWith(PREFIX) || bucket?.version !== 2 || !bucket.items || typeof bucket.items !== "object") continue;
      for (const [id, record] of Object.entries(bucket.items)) {
        if (PREFIX + bucketFor(id) !== key) continue;
        if (!validRecord(id, record)) {
          if (isUnreadable(id, record)) observe(record.stamp);
          continue;
        }
        const local = state.records[id];
        const received = liftJoined(id, { ...payload(record), stamp: record.stamp.slice() });
        let next = !local || compare(received, local) > 0 ? received : local;
        if (local && isPhantom(id, record) !== isPhantom(id, local)) {
          const kept = isPhantom(id, record) ? local : received;
          if (!kept.deleted) next = kept.stamp[0] === 0 && kept.stamp[1] === 0 ? outrankPhantom(kept.value) : kept;
        }
        if (next !== local) {
          state.records[id] = next;
          changed = true;
        }
        observe(next.stamp);
        observe(record.stamp);
      }
    }
    return changed;
  };
  const buckets = () => {
    const out = {};
    for (const [id, record] of Object.entries(state.records)) {
      const key = PREFIX + bucketFor(id);
      (out[key] ||= { version: 2, items: {} }).items[id] = record;
    }
    return out;
  };
  const UNKNOWN_MAX = 32;
  const carryUnreadable = (out, remote) => {
    for (const key of Object.keys(out)) {
      const items = remote[key]?.version === 2 ? remote[key].items : null;
      if (!items || typeof items !== "object") continue;
      for (const [id, record] of Object.entries(items)) {
        if (PREFIX + bucketFor(id) !== key || !isUnreadable(id, record)) continue;
        const local = state.records[id];
        if (local && local.stamp[0] !== 0 && compare({ stamp: record.stamp }, { stamp: local.stamp }) <= 0) continue;
        const next = { ...out[key], items: { ...out[key].items, [id]: record } };
        if (byteLength(key + JSON.stringify(next)) <= ITEM_MAX_BYTES) out[key] = next;
      }
    }
    return out;
  };
  const carryUnknown = (out, remote) => {
    for (const feature of features.keys()) {
      const key = PREFIX + feature;
      const items = remote[key]?.version === 2 ? remote[key].items : null;
      if (!out[key] || !items || typeof items !== "object") continue;
      let count = 0;
      for (const id of Object.keys(items).sort()) {
        const record = items[id];
        if (count >= UNKNOWN_MAX || !id.startsWith(`${feature}/`) || bucketFor(id) !== null ||
            !/^\w{1,64}$/.test(id.slice(feature.length + 1)) ||
            typeof record?.value !== "boolean" || !validStamp(record.stamp)) continue;
        const next = { ...out[key], items: { ...out[key].items, [id]: { value: record.value, stamp: record.stamp.slice() } } };
        if (byteLength(key + JSON.stringify(next)) > ITEM_MAX_BYTES) break;
        out[key] = next;
        count++;
      }
    }
    return out;
  };
  const project = () => {
    const view = { ...state.view };
    for (const key of scalarKeys) {
      const record = state.records[key];
      if (!record) {
        if (Object.hasOwn(view, key) && (key === K.WIKIPEDIA_APPEARANCE || !validScalar(key, view[key]))) view[key] = normalizeScalar(key, view[key]);
        continue;
      }
      if (record.deleted) delete view[key];
      else view[key] = key === K.WIKIPEDIA_APPEARANCE ? WikipediaReader.normalizeAppearance(record.value) : record.value;
    }
    for (const [key, spec] of features) {
      view[key] = spec.mergeFeatures(view[key]);
      for (const name of Object.keys(spec.DEFAULT_FEATURES)) {
        const record = state.records[`${key}/${name}`];
        if (record) view[key][name] = record.value;
      }
    }
    view[K.YOUTUBE_PLAYER_SETTINGS] = SearchFixer.PLAYER_CONTROLS.normalizeSettings(view[K.YOUTUBE_PLAYER_SETTINGS]);
    for (const group of playerGroups) {
      const record = state.records[playerPrefix + group];
      if (record) view[K.YOUTUBE_PLAYER_SETTINGS][group] = record.deleted ? SearchFixer.PLAYER_CONTROLS.DEFAULT_SETTINGS[group] : record.value;
    }
    if (state.records[EQ]) Object.assign(view, state.records[EQ].value);
    view[K.SEARCH_FIXER_BLOCKED_CHANNELS] = SearchFixer.normalizeBlockedChannels(Object.entries(state.records)
      .filter(([id, record]) => id.startsWith(channelPrefix) && !record.deleted)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, record]) => record.value));
    return view;
  };

  async function applyRecords(epoch) {
    const rev = revision;
    const latest = await chrome.storage.local.get([...keys, K.SETTINGS_SYNC_ENABLED]);
    if (latest[K.SETTINGS_SYNC_ENABLED] !== true || !active || epoch !== generation ||
        rev !== revision || !equal(snapshot(latest), snapshot(state.view))) return;
    const view = project();
    const updates = {};
    const removals = [];
    for (const key of keys) {
      if (equal(latest[key], view[key])) continue;
      if (view[key] === undefined) {
        expected.set(key, { oldValue: latest[key], newValue: undefined });
        removals.push(key);
      }
      else updates[key] = view[key];
    }
    if (!removals.length && !Object.keys(updates).length) return;
    try {
      if (removals.length) {
        state.pendingRemovals = removals;
        await save();
        const current = await chrome.storage.local.get(K.SETTINGS_SYNC_ENABLED);
        if (current[K.SETTINGS_SYNC_ENABLED] !== true || !active || epoch !== generation || rev !== revision) {
          for (const key of removals) expected.delete(key);
          return;
        }
        await chrome.storage.local.remove(removals);
        for (const key of removals) delete state.view[key];
        const afterRemoval = await chrome.storage.local.get(K.SETTINGS_SYNC_ENABLED);
        if (afterRemoval[K.SETTINGS_SYNC_ENABLED] !== true) return;
      }
      if (!active || epoch !== generation || rev !== revision) return;
      const next = { ...state, view, pendingRemovals: [] };
      await chrome.storage.local.set({ ...updates, [K.SETTINGS_SYNC_STATE]: next,
        [K.SETTINGS_SYNC_APPLIED]: crypto.randomUUID() });
      state = next;
    } catch (error) {
      for (const key of removals) expected.delete(key);
      throw error;
    }
  }

  async function synchronize() {
    await stateQueue;
    if (!active) return;
    const epoch = generation;
    await setStatus("working");
    const remote = await chrome.storage.sync.get(null);
    const uploads = await enqueue(async () => {
      if (!active || epoch !== generation) return null;
      merge(remote);
      if (!state.joined) {
        const initialView = { ...state.view };
        for (const key of keys) {
          const record = remote[LEGACY_PREFIX + key];
          if (record?.removed === true) delete initialView[key];
          else if (record && Object.hasOwn(record, "value")) initialView[key] = record.value;
        }
        const initial = snapshot(initialView);
        for (const [id, value] of Object.entries(initial)) {
          if (value.deleted && remote[LEGACY_PREFIX + id]?.removed !== true) continue;
          if (isPlayerDefault(id, value.value)) continue;
          const local = state.records[id];
          const phantom = !!local && !value.deleted && isPhantom(id, local);
          const record = { ...value, stamp: value.deleted ? [0, 0, state.device] : joinStamp() };
          if ((!local || phantom) && validRecord(id, record)) state.records[id] = record;
        }
        state.joined = true;
      }
      await save();
      await globalThis.enqueueSettingsWrite(() => applyRecords(epoch));
      return Object.fromEntries(Object.entries(carryUnknown(carryUnreadable(buckets(), remote), remote))
        .filter(([key, value]) => !equal(remote[key], value)));
    });
    if (!uploads || !active || epoch !== generation) return;
    const isChannel = ([key]) => key.startsWith(PREFIX + CHANNEL_BUCKET);
    const parts = [Object.entries(uploads).filter((entry) => !isChannel(entry)), Object.entries(uploads).filter(isChannel)];
    for (const part of parts) {
      if (!part.length) continue;
      await chrome.storage.sync.set(Object.fromEntries(part));
      if (!active || epoch !== generation) return;
    }
    const legacyKeys = keys.map((key) => LEGACY_PREFIX + key).filter((key) => key in remote);
    if (legacyKeys.length) await chrome.storage.sync.remove(legacyKeys);
    if (!active || epoch !== generation) return;
    attempts = 0;
    await setStatus("ready");
  }

  function failed(err) {
    console.warn("[Vuora] settings sync failed:", err);
    setStatus("error").catch(() => {});
    if (active && ++attempts <= 3) schedule(15000);
  }
  function schedule(delay = 5000) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      networkQueue = networkQueue.then(synchronize).catch((err) => {
        if (active) failed(err);
      });
    }, delay);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync") {
      const remote = Object.fromEntries(Object.entries(changes).filter(([key]) => key.startsWith(PREFIX))
        .map(([key, change]) => [key, change.newValue]));
      if (!Object.keys(remote).length) return;
      enqueue(async () => { if (active && merge(remote)) await save(); }).catch(failed);
      schedule();
      return;
    }
    if (area !== "local") return;
    if (K.SETTINGS_SYNC_APPLIED in changes &&
        !String(changes[K.SETTINGS_SYNC_APPLIED].newValue).startsWith("import:")) return;
    const patch = {};
    for (const key of keys) {
      if (!(key in changes) || equal(changes[key].oldValue, changes[key].newValue)) continue;
      if (expected.has(key) && equal(expected.get(key).newValue, changes[key].newValue) &&
          equal(expected.get(key).oldValue, changes[key].oldValue)) {
        expected.delete(key);
        continue;
      }
      patch[key] = changes[key].newValue;
    }
    const toggled = K.SETTINGS_SYNC_ENABLED in changes;
    if (!toggled && !Object.keys(patch).length && !(K.SETTINGS_SYNC_RETRY in changes)) return;
    const at = Date.now();
    if (toggled) generation++;
    if (Object.keys(patch).length || toggled) revision++;
    enqueue(async () => {
      if (toggled) active = changes[K.SETTINGS_SYNC_ENABLED].newValue === true;
      const before = active ? snapshot(state.view) : null;
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete state.view[key];
        else state.view[key] = value;
      }
      if (toggled) {
        state.joined = false;
        state.records = {};
        attempts = 0;
      }
      if (active) recordChanges(before, snapshot(state.view), at);
      await save();
      if (!active) await setStatus("off");
      schedule(toggled ? 0 : 5000);
    }).catch(failed);
  });

  enqueue(async () => {
    const stored = await chrome.storage.local.get(
      [...keys, K.SETTINGS_SYNC_ENABLED, K.SETTINGS_SYNC_STATE, "_settingsSyncBaseline"]);
    active = stored[K.SETTINGS_SYNC_ENABLED] === true;
    const saved = stored[K.SETTINGS_SYNC_STATE];
    state = { device: crypto.randomUUID(), clock: [0, 0], records: {}, view: {}, joined: false };
    if (saved && typeof saved.device === "string" && /^[\w-]{1,64}$/.test(saved.device)) {
      state.device = saved.device;
      if (Array.isArray(saved.clock) && saved.clock.length === 2 &&
          Number.isSafeInteger(saved.clock[0]) && saved.clock[0] >= 0 && saved.clock[0] <= 8640000000000000 &&
          Number.isSafeInteger(saved.clock[1]) && saved.clock[1] >= 0 && saved.clock[1] < Number.MAX_SAFE_INTEGER) {
        state.clock = saved.clock.slice();
      }
      state.joined = saved.joined === true;
      state.view = Object.fromEntries(keys.filter((key) => Object.hasOwn(saved.view || {}, key))
        .map((key) => [key, saved.view[key]]));
      for (const key of saved.pendingRemovals || []) {
        if (keys.includes(key) && !(key in stored)) delete state.view[key];
      }
      for (const [id, record] of Object.entries(saved.records || {})) {
        if (validRecord(id, record)) {
          state.records[id] = state.joined ? liftJoined(id, record) : record;
          observe(state.records[id].stamp);
        }
      }
    }
    const view = Object.fromEntries(keys.filter((key) => key in stored).map((key) => [key, stored[key]]));
    if (active && state.joined) recordChanges(snapshot(state.view), snapshot(view), Date.now());
    state.view = view;
    if (!equal(saved, state) && !equal(saved, { ...state, pendingRemovals: [] })) await save();
    if ("_settingsSyncBaseline" in stored) await chrome.storage.local.remove("_settingsSyncBaseline");
    schedule(0);
  }).catch(failed);
})();
