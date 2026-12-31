// サイト適用は local のまま、変更時の更新情報で項目単位の後勝ちを行う。
(() => {
  "use strict";
  // popup の世代確認と保存を、同期受信の反映に対して不可分にする。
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
  // 同期でも popup / バックアップと同じ値域を守る。型だけ正しくても範囲外の値は受け入れない。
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
    // 配列の項目（NG ワード）は正規化が新しい配列を返すので、参照ではなく内容で比べる。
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
  // 配列の並べ替えやオブジェクトの列挙順を編集と誤認しない。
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
    // 同一更新IDに異なる値が入った破損データでも、全PCで同じ順序を選ぶ。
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
    // 固定32分割。追加・削除記録が増えても sync の512キー上限を食い潰さない。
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
    // 1回の保存失敗で後続のユーザー操作を停止しない。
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
  // 時刻0・カウンター0の削除と、プレイヤーの既定値は利用者の値ではない（旧版が未設定のキーを初参加で記録したもの）。
  const isPhantom = (id, record) => record.stamp[0] === 0 && record.stamp[1] === 0 &&
    (record.deleted === true || isPlayerDefault(id, record.value));
  // カウンターを1にして、stamp の辞書順だけで比べる旧版でも時刻0の削除に勝たせる。
  const outrankPhantom = (value) => ({ value, stamp: [0, 1, state.device] });
  // 参加した時点の設定は編集時刻が分からないので時刻0とし、先に参加した PC ほどカウンターを大きくする。
  // クラウドの記録が届く前に参加した新しい PC の値（初期値を含む）が、ほかの PC の設定を上書きしないため。
  const JOIN_COUNT_BASE = 8640000000000000;
  const joinStamp = () => [0, JOIN_COUNT_BASE - Date.now(), state.device];
  // 旧版で参加済みの端末の時刻0の値（保存済みの記録と、クラウドから受け取った記録）は、
  // これから参加するどの PC よりも先に参加したものとして扱う。
  const liftJoined = (id, record) => record.stamp[0] === 0 && record.stamp[1] <= 1 && !isPhantom(id, record)
    ? { ...record, stamp: [0, JOIN_COUNT_BASE + record.stamp[1], record.stamp[2]] } : record;
  const ITEM_MAX_BYTES = 8192;
  const byteLength = (text) => encodeURIComponent(text).replace(/%../g, "x").length;
  // 新しい版が値域を広げた等で、形と更新情報は正しいがこの版では値を読めない記録。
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
          // 読めない記録も時計には反映し、この後の手元の編集が勝つようにする。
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
  // 新しい版が足したサブ機能の記録は、この版が同じバケットを書いても消さない。state・local・画面へは入れず、
  // 取得した remote から送信内容へ写すだけにする。上限を超える分は写さない（1項目 8KB の超過は送信全体の失敗になる）。
  const UNKNOWN_MAX = 32;
  // 手元より新しい読めない記録と、手元が時刻0（編集時刻不明）の項目の読めない記録は、そのまま送信内容へ残す。
  // state には手元の値を残す（除外チャンネルの一覧は記録から作るため、記録が無いと消える）。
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
        // id は "機能群キー/サブ機能名"。先に写した値は非 ASCII を含み得るので、容量はバイト数で測る。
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
        // 旧版で既に保存された不正値はローカルで補正するが、新しい編集や削除として刻印しない。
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
    // まだイベントキューにある編集を先に記録する。比較と書込の間に await を挟まない。
    // OFFの保存後、変更通知が届く前でも受信した値で現在の設定を消さない。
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
        // 別項目の編集で後続の set を延期しても、完了した削除の投影値は進める。
        for (const key of removals) delete state.view[key];
        // remove待機中にOFFへ切り替わった場合も後続の上書きを止める。
        const afterRemoval = await chrome.storage.local.get(K.SETTINGS_SYNC_ENABLED);
        if (afterRemoval[K.SETTINGS_SYNC_ENABLED] !== true) return;
      }
      if (!active || epoch !== generation || rev !== revision) return;
      const next = { ...state, view, pendingRemovals: [] };
      // 設定と投影値を同じ書込にし、途中終了をユーザー編集と誤認しない。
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
        // 未リリースの旧試作形式は初回だけ読み替え、その後の実行経路から撤去する。
        const initialView = { ...state.view };
        for (const key of keys) {
          const record = remote[LEGACY_PREFIX + key];
          if (record?.removed === true) delete initialView[key];
          else if (record && Object.hasOwn(record, "value")) initialView[key] = record.value;
        }
        const initial = snapshot(initialView);
        for (const [id, value] of Object.entries(initial)) {
          // 未設定は削除ではないので記録しない（旧試作が明示した削除だけは残す）。
          if (value.deleted && remote[LEGACY_PREFIX + id]?.removed !== true) continue;
          // 既定値のままのプレイヤー設定は利用者の値として記録しない。
          if (isPlayerDefault(id, value.value)) continue;
          // 初参加の既存値は時刻不明（0）。既存のクラウド更新を優先する。
          const local = state.records[id];
          const phantom = !!local && !value.deleted && isPhantom(id, local);
          const record = { ...value, stamp: value.deleted ? [0, 0, state.device] : joinStamp() };
          if ((!local || phantom) && validRecord(id, record)) state.records[id] = record;
        }
        state.joined = true;
      }
      // 勝者を local に永続化してから適用・送信し、ブラウザ側の巻き戻りから回復する。
      await save();
      await globalThis.enqueueSettingsWrite(() => applyRecords(epoch));
      return Object.fromEntries(Object.entries(carryUnknown(carryUnreadable(buckets(), remote), remote))
        .filter(([key, value]) => !equal(remote[key], value)));
    });
    if (!uploads || !active || epoch !== generation) return;
    // 除外チャンネルだけが容量を超えることがあるので、通常設定を先に別の書込みで送る（1回の set は全体が失敗する）。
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
    // 容量超過・通信失敗・保存失敗のどれかを開発者コンソールで切り分けられるよう原因を残す
    // （状態値は従来どおり "error" のみで、外部送信は増えない）。
    console.warn("[Vuora] settings sync failed:", err);
    setStatus("error").catch(() => {});
    if (active && ++attempts <= 3) schedule(15000);
  }
  function schedule(delay = 5000) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      networkQueue = networkQueue.then(synchronize).catch((err) => {
        // 待つ間に OFF にされたら、OFF の表示を上書きしない。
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
    // 更新通知が set の完了より遅れても、受信反映を新しい編集として刻印しない。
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

  // 購読を登録してから初期値を取得し、MV3起動中の設定変更もキューで保持する。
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
      // 受信した削除の適用直後に終了しても、削除を新しいローカル操作にしない。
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
    // イベント記録前にプロセスが終了した差分は、再起動時刻で回復する。
    if (active && state.joined) recordChanges(snapshot(state.view), snapshot(view), Date.now());
    state.view = view;
    // 保存済みと同じ内容は書き直さない（空でない pendingRemovals は従来どおり消し込む）。
    if (!equal(saved, state) && !equal(saved, { ...state, pendingRemovals: [] })) await save();
    if ("_settingsSyncBaseline" in stored) await chrome.storage.local.remove("_settingsSyncBaseline");
    schedule(0);
  }).catch(failed);
})();
