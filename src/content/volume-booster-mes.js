"use strict";

/**
 * 音量ブースター content script (MediaElementSource 方式、Firefox 専用パイプライン)。
 *
 * Firefox MV3 は `chrome.tabCapture` / `chrome.offscreen` 未対応のため、Chrome の
 * tabCapture → offscreen 経路が使えない。本 content script は **manifest.firefox.json のみ**
 * から全 http(s) ページの全フレームに注入され、ページ内の `<video>` / `<audio>` 要素へ
 * MediaElementSource + 19 処理ノードを attach する。出力は
 * `source → dryGain → destination` と
 * `source → preamp → eqFilters[0..9] → nightMode → gain → bassCut[0..1] → antiClip → ceiling → wetGain → destination`
 * に分岐し、wet 内の DSP 順序は offscreen.js の createAudioState と一致する。
 *
 * tabCapture と違い user gesture 不要で、popup を開かなくても storage 変化だけで
 * **全タブに自動適用** される (タブ共有バナーも出ない)。
 *
 * Chrome への影響ゼロの担保:
 *   - manifest.json (Chrome) は本ファイルを一切参照しない (Firefox 版 manifest 専用エントリ)
 *   - 冒頭の `chrome.runtime.getURL("")` スキーム検査 (`moz-extension://` = Gecko) で、万一
 *     Chrome 系環境にロードされても即 return する。
 *     ※ `typeof browser` 判定は Chrome 137+ が extension context に browser namespace を露出する
 *     ため判別子にならない。`chrome.tabCapture` の typeof 検査も「content script には Chrome でも
 *     露出しない」「AMO linter の UNSUPPORTED_API 警告対象」の 2 理由で使えない
 *
 * ⚠️ 最重要の前提 (敵対的レビューで確定): **Firefox では一度 MES で capture した要素は
 * `ctx.close()` しても直接出力に復帰しない** (要素は captured のまま = 無音)。したがって
 * 「detach して音を元に戻す」という回復手段は存在せず、設計は徹底的に **誤 attach の予防** と
 * **graph を生かしたまま bypass** に寄せる。`ctx.close()` は音声がもう不要な場面
 * (DOM 除去後の猶予経過 / pagehide 実破棄) の資源解放専用。
 *
 * 設計上の不変条件:
 *   - `<video>` / `<audio>` 1 要素に対して 1 AudioContext。WeakMap (STATE) + WeakRef レジストリ
 *     (ATTACHED) で管理する。設定の適用 / bypass は **ATTACHED レジストリを反復** して行う
 *     (document.querySelectorAll 依存だと shadow DOM へ移動した要素や detached 再生中の要素に
 *     設定変更が届かず、boost/mute が固着するため)。querySelectorAll は新規要素の発見にのみ使う。
 *   - attach 判定は三段: ① EME (`EME_HOSTS` 起動 skip + `mediaKeys != null` + `encrypted` event
 *     の事前検出)、② `readyState >= HAVE_METADATA` 待ち (DRM の encrypted event は metadata 確定
 *     までに発火するため、この gate だけで attach 前検出がほぼ確実になる)、③
 *     `VolumeBooster.classifyMesSource` (純粋関数): safe = 即 attach / probe = same-origin の
 *     1 バイト Range GET (`redirect: "manual"`) で opaqueredirect でないことを確認してから attach
 *     (same-origin → cross-origin redirect 配信の opaque taint 無音化を予防) / pending = 再評価
 *     待ち / unsafe = 恒久 skip。probe は same-origin への 1 バイト Range GET のみで
 *     外部送信ゼロを維持する。
 *   - `encrypted` event が attach 後に来ても **detach しない** (close しても復帰しないため無意味。
 *     DRM 区間は仕様上無音になるが、graph を維持すれば非 DRM ソースへの切替で自然回復する)。
 *   - master OFF / UNITY release も **detach せずニュートラル設定へ ramp して bypass 維持**。
 *   - orphan 化 (拡張リロード) 時も **close せず bypass 維持** (close すると再生中の音が死ぬ。
 *     bypass なら音はそのまま流れ続ける)。Firefox が content script sandbox ごと破棄して guard が
 *     走らない場合にも、dry/wet 出力 AudioParam へ予約した lease 期限後の automation が
 *     AudioContext 側で実行され、最大 20 秒程度で旧 graph は自動的に bypass へ戻る。
 *   - `ctx.close()` するのは: DOM から除去され 30 秒再挿入されなかった要素 (資源解放。即 close
 *     すると remove → 後で reinsert するプレーヤーで再挿入後が無音のままになるため猶予を置く) と
 *     pagehide (persisted=false) のみ。
 *   - AudioContext が autoplay policy で suspended のままだと attach 済み要素が無音になるため、
 *     attach 直後 + play / volumechange + document の pointerdown / keydown (user activation
 *     発生点) で resume を試行する。
 *   - storage.onChanged で音量関連 9 キーの変化を監視し、即座に全 state へ反映する
 *     (popup → storage 直書きが唯一のトリガー。メッセージ購読はしない)。
 *   - MutationObserver は「新規 media の発見」(active 時のみ) と「DOM 除去要素の猶予付き解放」の
 *     2 責務。**attach 済み要素が残っている間は master OFF でも切断しない** (切断すると bypass
 *     維持中の AudioContext が DOM 除去後に解放されず pagehide までリークする)。
 *
 * 二重実行防止: `window.__cpaVolumeBoosterMesRunning` で同一フレーム内の重複起動を弾く。
 */

(() => {
  if (window.__cpaVolumeBoosterMesRunning === true) return;
  window.__cpaVolumeBoosterMesRunning = true;

  try {
    if (!chrome.runtime.getURL("").startsWith("moz-extension://")) return;
  } catch {
    return;
  }

  if (VolumeBooster.isEmeHost(location.hostname)) return;

  const STATE = new WeakMap();
  const ATTACHED = new Set();
  const EME_DETECTED = new WeakSet();
  const ATTACH_REJECTED = new WeakSet();
  const ATTACHING = new WeakSet();
  let watchedMedia = new WeakSet();
  let listenerCtrl = new AbortController();
  let gestureResumeAttached = false;
  let orphaned = false;
  let tearingDown = false;
  const REPORTED_DIAGNOSTICS = new Set();

  function reportDiagnosticOnce(reasonCode) {
    if (REPORTED_DIAGNOSTICS.has(reasonCode)) return;
    REPORTED_DIAGNOSTICS.add(reasonCode);
    console.warn("[Vuora] Firefox MES diagnostic:", reasonCode);
  }

  function resumeContext(ctx) {
    try {
      ctx.resume().catch(() => reportDiagnosticOnce("mes-resume-failed"));
    } catch {
      reportDiagnosticOnce("mes-resume-failed");
    }
  }

  function isRuntimeAvailable() {
    try {
      return Boolean(chrome.runtime?.id)
        && chrome.runtime.getURL("").startsWith("moz-extension://");
    } catch {
      return false;
    }
  }

  function isInvalidContextError(error) {
    if (!isRuntimeAvailable()) return true;
    return /extension context invalidated/i.test(String(error?.message ?? ""));
  }

  const PROBE_CACHE = new Map();
  const PROBE_CACHE_MAX = 64;
  const PROBE_TIMEOUT_MS = 3000;
  const DETACH_GRACE_MS = 30_000;
  const DETACH_MAX_RETRIES = 10;
  const LEASE_HEARTBEAT_MS = 5_000;
  const LEASE_TIMEOUT_SECONDS = 20;
  let leaseHeartbeatTimer = null;
  let leaseHeartbeatGeneration = 0;
  let leaseHeartbeatCheckInFlight = false;

  const {
    applyCompressorPreset,
    createBassCutChain,
    createEqChain,
    createOutputCeiling,
    connectAudioGraph,
  } = AudioPipeline;

  /** @type {{enabled: boolean, gain: number, antiClip: boolean, nightMode: boolean, bassCut: boolean, muted: boolean, eqEnabled: boolean, eqGains: number[], eqPreamp: number}} */
  let currentSettings = {
    enabled: false,
    gain: VolumeBooster.DEFAULT,
    antiClip: false,
    nightMode: false,
    bassCut: false,
    muted: false,
    eqEnabled: false,
    eqGains: VolumeBooster.clampEqGains([]),
    eqPreamp: VolumeBooster.EQ_PREAMP_DEFAULT,
  };

  /** bypass (実質無処理) へ戻すためのニュートラル設定。 */
  const NEUTRAL_SETTINGS = Object.freeze({
    enabled: false,
    gain: VolumeBooster.UNITY,
    antiClip: false,
    nightMode: false,
    bassCut: false,
    muted: false,
    eqEnabled: false,
    eqGains: VolumeBooster.clampEqGains([]),
    eqPreamp: VolumeBooster.EQ_PREAMP_DEFAULT,
  });

  function isActive() {
    return currentSettings.enabled && !VolumeBooster.isUnityRelease(currentSettings);
  }

  /**
   * ATTACHED レジストリを反復し、GC 済みの WeakRef を掃除しながら fn(media, state) を呼ぶ。
   */
  function forEachAttached(fn) {
    for (const ref of ATTACHED) {
      const media = ref.deref();
      if (!media) {
        ATTACHED.delete(ref);
        continue;
      }
      const state = STATE.get(media);
      if (!state) {
        ATTACHED.delete(ref);
        continue;
      }
      fn(media, state);
    }
  }

  /**
   * media 要素の現在ソースの安全性分類。srcObject (MediaStream 等) は URL を持たず taint
   * しないため safe 扱い、それ以外は classifyMesSource (純粋関数) に委ねる。
   * @returns {"safe"|"probe"|"pending"|"unsafe"}
   */
  function mediaSourceSafety(media) {
    if (media.srcObject) return "safe";
    return VolumeBooster.classifyMesSource(media.currentSrc, media.crossOrigin, location.href);
  }

  /**
   * attach のエントリポイント。ガード → 安全性分類 → safe は即 attach / probe は
   * same-origin redirect probe を挟んでから attach。
   */
  function attachToMedia(media) {
    if (!(media instanceof HTMLMediaElement)) return;
    if (!isRuntimeAvailable()) {
      teardownOrphan();
      return;
    }
    if (STATE.has(media) || EME_DETECTED.has(media) || ATTACH_REJECTED.has(media) || ATTACHING.has(media)) return;
    if (media.mediaKeys != null) {
      EME_DETECTED.add(media);
      return;
    }
    if (media.readyState < HTMLMediaElement.HAVE_METADATA) return;
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
    if (media.paused) return;
    const safety = mediaSourceSafety(media);
    if (safety === "safe") {
      doAttach(media);
    } else if (safety === "probe") {
      probeAndAttach(media);
    }
  }

  /**
   * same-origin http(s) ソースの redirect probe。HTML 仕様上 currentSrc はリダイレクト前の
   * URL を返すため、same-origin → cross-origin redirect 配信だと opaque taint で無音化する。
   * `redirect: "manual"` で opaqueredirect が返らないことを確認してから attach する。
   * probe 失敗 / redirect 検出時は attach しない (音は普通に出る fail-safe)。
   * same-origin への 1 バイト Range GET のみなので外部送信ゼロは維持される。
   *
   * HEAD ではなく `Range: bytes=0-0` 付き GET を使う理由: サーバー / リバースプロキシが
   * HEAD と実際のメディア取得 (`<video>`/`<audio>` は Range GET で取得するのが一般的) を
   * 別ロジックで処理し、HEAD はリダイレクトしないが実 GET は cross-origin CDN にリダイレクトする
   * ケースがある。実際のメディア要求と同じ method/semantics で probe することで、この不整合による
   * 誤 safe 判定 (= 無音化) を防ぐ。
   */
  async function probeAndAttach(media) {
    const src = media.currentSrc;
    let ok = PROBE_CACHE.get(src);
    let cacheable = ok !== undefined;
    if (ok === undefined) {
      ATTACHING.add(media);
      try {
        const res = await fetch(src, {
          method: "GET",
          headers: { Range: "bytes=0-0" },
          redirect: "manual",
          credentials: "same-origin",
          cache: "no-store",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        ok = res.type !== "opaqueredirect";
        cacheable = true;
        res.body?.cancel().catch(() => {});
      } catch {
        ok = false;
      } finally {
        ATTACHING.delete(media);
      }
      if (cacheable) {
        if (PROBE_CACHE.size >= PROBE_CACHE_MAX) PROBE_CACHE.clear();
        PROBE_CACHE.set(src, ok);
      }
    }
    if (!ok) return;
    if (orphaned || !isActive()) return;
    if (media.currentSrc !== src) {
      evaluateMedia(media);
      return;
    }
    doAttach(media);
  }

  /**
   * MediaElementSource + 17 DSPノード + dry/wet出力GainNodeを構築する。
   * attach / DSP 例外は期待される EME 回避と分け、固定 reason code で一度だけ記録する。
   */
  function doAttach(media) {
    if (!isRuntimeAvailable()) {
      teardownOrphan();
      return;
    }
    if (STATE.has(media) || EME_DETECTED.has(media) || ATTACH_REJECTED.has(media) || ATTACHING.has(media)) return;
    if (media.mediaKeys != null) {
      EME_DETECTED.add(media);
      return;
    }
    ATTACHING.add(media);

    let ctx = null;
    let source = null;
    let dryBypassConnected = false;
    let failureStage = "prepare";
    try {
      ctx = new AudioContext();
      const eqChain = createEqChain(ctx);
      const nightModeNode = ctx.createDynamicsCompressor();
      const gainNode = ctx.createGain();
      const bassCutChain = createBassCutChain(ctx);
      const antiClipNode = ctx.createDynamicsCompressor();
      const ceilingNode = createOutputCeiling(ctx);
      const dryGainNode = ctx.createGain();
      const wetGainNode = ctx.createGain();
      dryGainNode.gain.value = 1;
      wetGainNode.gain.value = 0;
      applyCompressorPreset(nightModeNode, VolumeBooster.COMPRESSOR_BYPASS);
      applyCompressorPreset(antiClipNode, VolumeBooster.COMPRESSOR_BYPASS);
      failureStage = "capture";
      source = ctx.createMediaElementSource(media);
      failureStage = "connect";
      source.connect(dryGainNode);
      dryGainNode.connect(ctx.destination);
      dryBypassConnected = true;
      connectAudioGraph({
        source,
        eqChain,
        nightModeNode,
        gainNode,
        bassCutChain,
        antiClipNode,
        ceilingNode,
        destination: wetGainNode,
      });
      wetGainNode.connect(ctx.destination);
      failureStage = "register";

      /** @type {AudioState} */
      const state = {
        ctx,
        source,
        gainNode,
        preampNode: eqChain.preampNode,
        eqFilters: eqChain.eqFilters,
        nightModeNode,
        bassCutNodes: bassCutChain.bassCutNodes,
        antiClipNode,
        ceilingNode,
        dryGainNode,
        wetGainNode,
        lastSetPercent: VolumeBooster.UNITY,
        ref: new WeakRef(media),
      };
      STATE.set(media, state);
      ATTACHED.add(state.ref);

      if (ctx.state === "suspended") resumeContext(ctx);

      failureStage = "settings";
      applyStateSettings(state, currentSettings, true);
      syncLeaseHeartbeat();
    } catch {
      const reasonCode = {
        prepare: "mes-dsp-prepare-before-capture-failed",
        capture: "mes-attach-capture-failed",
        connect: "mes-dsp-connect-after-capture-failed",
        register: "mes-state-register-failed",
        settings: "mes-settings-apply-failed",
      }[failureStage];
      reportDiagnosticOnce(reasonCode);
      if (failureStage === "register") {
        ATTACH_REJECTED.add(media);
        return;
      }
      if (failureStage === "settings") return;
      ATTACH_REJECTED.add(media);
      if (ctx && source) {
        if (!dryBypassConnected) {
          try {
            source.connect(ctx.destination);
          } catch {
            reportDiagnosticOnce("mes-bypass-connect-failed");
          }
        }
      } else if (ctx) {
        ctx.close().catch(() => {});
      }
    } finally {
      ATTACHING.delete(media);
    }
  }

  /**
   * AudioParamの現在値を時刻nowへ固定して既存automationを取消し、targetへ短くrampする。
   * lease有効時は、その後ろへ期限時刻からneutralへ戻るrampを予約する。
   *
   * イベント順は常に
   * `anchor/cancel(now) → target ramp(now) → neutral ramp(deadline) → neutral固定(deadline+5τ)`。
   * heartbeatはdeadline前に同じ順序で予約を置き直すため、正常時のtargetがneutral予約で
   * 上書きされない。sandbox/timer消滅時だけ最後のneutral予約がAudioContext timeline上で発火する。
   */
  function scheduleLeasedParam(param, target, neutral, now, withLease) {
    try {
      if (typeof param.cancelAndHoldAtTime === "function") {
        param.cancelAndHoldAtTime(now);
      } else {
        const held = param.value;
        param.cancelScheduledValues(now);
        param.setValueAtTime(held, now);
      }
      param.setTargetAtTime(target, now, VolumeBooster.RAMP_TIME_CONSTANT);
      if (withLease) {
        const deadline = now + LEASE_TIMEOUT_SECONDS;
        param.setTargetAtTime(
          neutral,
          deadline,
          VolumeBooster.RAMP_TIME_CONSTANT,
        );
        param.setValueAtTime(
          neutral,
          deadline + VolumeBooster.RAMP_TIME_CONSTANT * 5,
        );
      }
      return true;
    } catch {
      reportDiagnosticOnce("mes-lease-automation-failed");
      return false;
    }
  }

  function scheduleOutputMix(state, active, withLease) {
    const now = state.ctx.currentTime;
    const dryOk = scheduleLeasedParam(state.dryGainNode.gain, active ? 0 : 1, 1, now, withLease);
    const wetOk = scheduleLeasedParam(state.wetGainNode.gain, active ? 1 : 0, 0, now, withLease);
    if (!dryOk || !wetOk) {
      scheduleLeasedParam(state.dryGainNode.gain, 1, 1, now, false);
      scheduleLeasedParam(state.wetGainNode.gain, 0, 0, now, false);
    }
  }

  function applyStateSettings(state, settings, withLease = false) {
    if (!withLease) scheduleOutputMix(state, false, false);
    AudioPipeline.applySettings(state, settings);
    if (withLease) scheduleOutputMix(state, true, true);
  }

  function applyStateSettingsSafely(state, settings, withLease) {
    try {
      applyStateSettings(state, settings, withLease);
    } catch {
      reportDiagnosticOnce("mes-settings-apply-failed");
      scheduleOutputMix(state, false, false);
    }
  }

  function stopLeaseHeartbeat() {
    leaseHeartbeatGeneration += 1;
    leaseHeartbeatCheckInFlight = false;
    if (leaseHeartbeatTimer !== null) {
      clearInterval(leaseHeartbeatTimer);
      leaseHeartbeatTimer = null;
    }
  }

  function refreshAudioParamLeases() {
    if (orphaned || !isRuntimeAvailable()) {
      stopLeaseHeartbeat();
      if (!orphaned) teardownOrphan();
      return;
    }
    if (leaseHeartbeatCheckInFlight) return;
    if (!isActive() || ATTACHED.size === 0) {
      stopLeaseHeartbeat();
      return;
    }
    const requestGeneration = leaseHeartbeatGeneration;
    leaseHeartbeatCheckInFlight = true;
    try {
      chrome.storage.local.get([StorageKeys.VOLUME_BOOSTER_ENABLED], (stored) => {
        let runtimeError = null;
        try {
          runtimeError = chrome.runtime.lastError ?? null;
        } catch {
          runtimeError = new Error("extension context invalidated");
        }
        if (requestGeneration !== leaseHeartbeatGeneration) return;
        leaseHeartbeatCheckInFlight = false;
        if (runtimeError || !isRuntimeAvailable()) {
          if (isInvalidContextError(runtimeError)) {
            teardownOrphan();
          } else {
            reportDiagnosticOnce("mes-lease-heartbeat-failed");
          }
          return;
        }
        if (stored?.[StorageKeys.VOLUME_BOOSTER_ENABLED] !== true) {
          currentSettings = { ...currentSettings, enabled: false };
          stopLeaseHeartbeat();
          forEachAttached((media, state) => applyStateSettingsSafely(state, NEUTRAL_SETTINGS, false));
          return;
        }
        if (!isActive() || ATTACHED.size === 0) {
          stopLeaseHeartbeat();
          return;
        }
        forEachAttached((media, state) => scheduleOutputMix(state, true, true));
        if (ATTACHED.size === 0) stopLeaseHeartbeat();
      });
    } catch (error) {
      if (requestGeneration !== leaseHeartbeatGeneration) return;
      leaseHeartbeatCheckInFlight = false;
      if (isInvalidContextError(error)) {
        teardownOrphan();
      } else {
        reportDiagnosticOnce("mes-lease-heartbeat-failed");
      }
    }
  }

  function syncLeaseHeartbeat() {
    if (orphaned || tearingDown || !isActive() || ATTACHED.size === 0) {
      stopLeaseHeartbeat();
      return;
    }
    if (leaseHeartbeatTimer !== null) return;
    leaseHeartbeatTimer = setInterval(refreshAudioParamLeases, LEASE_HEARTBEAT_MS);
  }

  /**
   * ctx.close で AudioContext を破棄する **資源解放専用** の後始末。
   * ⚠️ Firefox では close しても要素は captured のまま = 音声は直接出力に復帰しない。
   * したがって「音がもう不要」な場面 (DOM 除去後の猶予経過 / pagehide 実破棄) でのみ呼ぶこと。
   * 音を生かしたまま無効化したい場合は applyStateSettings(state, NEUTRAL_SETTINGS) を使う。
   */
  function detachFromMedia(media) {
    const state = STATE.get(media);
    if (!state) return;
    STATE.delete(media);
    ATTACHED.delete(state.ref);
    try {
      state.ctx.close().catch(() => {});
    } catch {
    }
    syncLeaseHeartbeat();
    if (!isActive() && ATTACHED.size === 0) disconnectObserver();
  }

  /**
   * 要素の attach 可否を再評価する (watchMedia の各イベントから呼ばれる)。
   * attach 済み要素には何もしない: src が unsafe に差し替わっても detach は無意味
   * (Firefox では close しても復帰しない)。taint したソースの区間は仕様上無音になるが、
   * graph を維持していれば安全なソースに戻った時点で音声も自然回復する。
   */
  function evaluateMedia(media) {
    if (orphaned) return;
    if (STATE.has(media)) return;
    if (!isActive()) return;
    attachToMedia(media);
  }

  /**
   * per-element listener を一度だけ登録する。listenerCtrl.signal に束ねるので
   * teardown 時は abort 一発で全解除される (video-fill.js metaListenerCtrl パターン)。
   */
  function watchMedia(media) {
    if (!(media instanceof HTMLMediaElement)) return;
    if (watchedMedia.has(media)) return;
    watchedMedia.add(media);
    const signal = listenerCtrl.signal;
    media.addEventListener("loadedmetadata", () => evaluateMedia(media), { signal });
    media.addEventListener("loadstart", () => evaluateMedia(media), { signal });
    media.addEventListener("play", () => {
      const state = STATE.get(media);
      if (state && state.ctx.state === "suspended") resumeContext(state.ctx);
      evaluateMedia(media);
    }, { signal });
    media.addEventListener("volumechange", () => {
      const state = STATE.get(media);
      if (state && state.ctx.state === "suspended") resumeContext(state.ctx);
    }, { signal });
    media.addEventListener("encrypted", () => {
      EME_DETECTED.add(media);
    }, { signal });
  }

  /**
   * suspended のまま取り残された AudioContext を user activation 発生点で resume する。
   * pointerdown / keydown は capture + passive で登録し、コストはレジストリ走査のみ。
   */
  function resumeSuspendedContexts() {
    if (orphaned) return;
    forEachAttached((media, state) => {
      if (state.ctx.state === "suspended") resumeContext(state.ctx);
    });
  }

  /**
   * sticky activation が無いため attachToMedia でスキップされていた要素を再試行する。
   * pointerdown/keydown (初回操作) で navigator.userActivation.hasBeenActive が true になった
   * 直後に呼ぶことで、無音化を避けて保留していた attach を安全なタイミングで実行する。
   */
  function retryPendingAttachments() {
    if (orphaned || !isActive()) return;
    for (const media of document.querySelectorAll("video, audio")) {
      if (!STATE.has(media)) attachToMedia(media);
    }
  }

  function ensureGestureResumeListeners() {
    if (gestureResumeAttached) return;
    gestureResumeAttached = true;
    const opts = { capture: true, passive: true, signal: listenerCtrl.signal };
    const onGesture = () => {
      resumeSuspendedContexts();
      retryPendingAttachments();
    };
    document.addEventListener("pointerdown", onGesture, opts);
    document.addEventListener("keydown", onGesture, opts);
  }

  /**
   * 設定を全 attach 済み要素へ適用し、active なら DOM を scan して新規要素を attach する。
   * 適用は ATTACHED レジストリ経由 (shadow DOM 移動 / detached 再生中の要素にも届く)。
   */
  function scanAndApply() {
    if (orphaned) return;
    stopLeaseHeartbeat();
    if (!isActive()) {
      forEachAttached((media, state) => applyStateSettingsSafely(state, NEUTRAL_SETTINGS, false));
      if (ATTACHED.size === 0) disconnectObserver();
      return;
    }
    ensureObserver();
    ensureGestureResumeListeners();
    forEachAttached((media, state) => applyStateSettingsSafely(state, currentSettings, true));
    for (const media of document.querySelectorAll("video, audio")) {
      watchMedia(media);
      if (!STATE.has(media)) attachToMedia(media);
    }
    syncLeaseHeartbeat();
  }

  const WATCHED_KEYS = VolumeBooster.SETTINGS_KEYS;
  const WATCHED_KEY_SET = new Set(WATCHED_KEYS);
  let settingsLoadGeneration = 0;

  function loadAndApply() {
    if (orphaned) return;
    if (!isRuntimeAvailable()) {
      teardownOrphan();
      return;
    }
    const generation = ++settingsLoadGeneration;
    try {
      chrome.storage.local.get(WATCHED_KEYS, (s) => {
        let runtimeError = null;
        try {
          runtimeError = chrome.runtime.lastError ?? null;
        } catch {
          runtimeError = new Error("extension context invalidated");
        }
        if (runtimeError || !isRuntimeAvailable()) {
          if (isInvalidContextError(runtimeError)) teardownOrphan();
          else reportDiagnosticOnce("mes-storage-read-failed");
          return;
        }
        if (orphaned) return;
        if (generation !== settingsLoadGeneration) return;
        currentSettings = VolumeBooster.normalizeSettings(s);
        scanAndApply();
      });
    } catch (error) {
      if (isInvalidContextError(error)) teardownOrphan();
      else reportDiagnosticOnce("mes-storage-read-failed");
    }
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (orphaned) return;
    if (!isRuntimeAvailable()) {
      teardownOrphan();
      return;
    }
    if (area !== "local") return;
    for (const key of Object.keys(changes)) {
      if (WATCHED_KEY_SET.has(key)) {
        loadAndApply();
        return;
      }
    }
  });

  let observer = null;

  /**
   * DOM から除去された attach 済み要素を、猶予後もまだ切断されたままなら ctx.close で解放する。
   * 即 close しないのは remove → 後で reinsert するプレーヤー (miniplayer 等) の再挿入後が
   * 無音のままになるのを避けるため (Firefox では close 後の復帰手段が無い)。
   * 猶予経過時点でまだ再生中 (`!paused && !ended`) なら、意図的に detached 状態で保持し続ける
   * プレーヤー実装の可能性が高いと判断し、close せず猶予を延長する (再スケジュール)。
   * 再接続されるか、再生が止まる/終わるまで close を保留する（DETACH_MAX_RETRIES 回まで）。
   */
  function scheduleDetachedCheck(media, retries = 0) {
    if (!STATE.has(media)) return;
    setTimeout(() => {
      if (orphaned) return;
      if (!STATE.has(media) || media.isConnected) return;
      if (!media.paused && !media.ended && retries < DETACH_MAX_RETRIES) {
        scheduleDetachedCheck(media, retries + 1);
        return;
      }
      detachFromMedia(media);
    }, DETACH_GRACE_MS);
  }

  function ensureObserver() {
    if (observer) return;
    observer = new MutationObserver((records) => {
      if (!isRuntimeAvailable()) {
        teardownOrphan();
        return;
      }
      for (const r of records) {
        for (const node of r.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (!isActive()) continue;
          if (node.matches?.("video, audio")) {
            watchMedia(node);
            attachToMedia(node);
          }
          node.querySelectorAll?.("video, audio").forEach((m) => {
            watchMedia(m);
            attachToMedia(m);
          });
        }
        for (const node of r.removedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches?.("video, audio")) scheduleDetachedCheck(node);
          if (node.querySelectorAll) {
            node.querySelectorAll("video, audio").forEach((media) => scheduleDetachedCheck(media));
          }
        }
      }
    });
    observer.observe(document.documentElement || document, {
      subtree: true,
      childList: true,
    });
  }

  function disconnectObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  /**
   * listener / observer を一括撤去する共通 teardown。
   * @param {boolean} closeContexts true = ctx.close で資源解放 (pagehide 実破棄のみ)。
   *   false = graph を bypass 維持 (orphan 化: close すると再生中の音が死ぬため)。
   */
  function teardownAll(closeContexts) {
    tearingDown = true;
    stopLeaseHeartbeat();
    try {
      disconnectObserver();
      listenerCtrl.abort();
      listenerCtrl = new AbortController();
      gestureResumeAttached = false;
      watchedMedia = new WeakSet();
      forEachAttached((media, state) => {
        if (closeContexts) {
          detachFromMedia(media);
        } else {
          applyStateSettingsSafely(state, NEUTRAL_SETTINGS, false);
        }
      });
    } finally {
      tearingDown = false;
    }
  }

  /**
   * 拡張機能リロード後の orphan 化検知時の teardown。graph は bypass 維持で残す
   * (Firefox では ctx.close しても音声が直接出力に復帰しない = close は音を殺すだけのため)。
   * guardが走らずsandboxごと消えた場合も、最後のlease予約がdry=1 / wet=0へ戻す。
   * 後継 content script の attach は MES 二重 attach 例外 → 恒久スキップに落ちるが、
   * 旧graphは期限後bypassとなり音は流れ続ける (ページ再読み込みで完全復旧)。
   */
  function teardownOrphan() {
    if (orphaned) return;
    orphaned = true;
    teardownAll(false);
  }

  window.addEventListener("pagehide", (event) => {
    if (event.persisted) {
      stopLeaseHeartbeat();
      return;
    }
    teardownAll(true);
  });

  window.addEventListener("pageshow", (event) => {
    if (event.persisted) loadAndApply();
  });

  loadAndApply();
})();
