/**
 * Offscreen Document の役割:
 *   音量ブースター — chrome.tabCapture で取得した MediaStream を AudioContext に流し、
 *   GainNode で増幅して再出力する。AudioContext / GainNode は extension コンテキストで
 *   生かす必要があるため、service worker（再起動で消える）ではなく offscreen に置く。
 *
 * 「制限解除」機能（強制ペースト/コピー）の削除に伴い、クリップボード処理は
 * offscreen からも除去済み。reasons は USER_MEDIA + AUDIO_PLAYBACK のみ。
 */

"use strict";

/**
 * tabId → AudioState の Map。AudioContext は close するまで音声を増幅し続けるため
 * release 時に必ず close する。
 *
 * AudioState の構造（ノードチェーン: source → preampNode → eqFilters[0..9] → nightModeNode → gainNode → bassCutNodes[0..1] → antiClipNode → ceilingNode → destination）:
 *   - ctx: AudioContext
 *   - gainNode: GainNode（ユーザースライダーの 0-300% ブースト）
 *   - preampNode: GainNode（イコライザのプリアンプ、dB→倍率。EQ OFF 時は unity 1.0）
 *   - eqFilters: BiquadFilterNode[10]（10 バンド peaking イコライザ、EQ OFF 時は全 0dB でフラット = 素通り）
 *   - nightModeNode: DynamicsCompressorNode（ゲーム配信向けナイトモード圧縮、OFF 時はバイパス設定）
 *   - bassCutNodes: BiquadFilterNode[2]（壁ドン対策モード、highpass 2段で24dB/oct。OFF 時はカットオフ 0Hz で素通り）
 *   - antiClipNode: DynamicsCompressorNode（自動歪み防止 / リミッタ、OFF 時はバイパス設定）
 *   - ceilingNode: WaveShaperNode（自動歪み防止の最終段。ON 時だけ |x|>1 を ±1 に揃える。OFF 時は curve=null）
 *   - stream: MediaStream
 *
 * イコライザ (preamp + 10 バンド) / ナイトモード / 壁ドン対策 / 自動歪み防止は常時チェーン接続し、OFF 時は
 * それぞれ unity gain / 0dB / 0Hz / ratio:1 / curve=null のバイパス設定にする (ノード抜き差しによる無音・プチノイズを回避)。
 */
const audioStates = new Map();
/** @type {Map<number, Promise<{ctx: AudioContext, gainNode: GainNode, preampNode: GainNode, eqFilters: BiquadFilterNode[], nightModeNode: DynamicsCompressorNode, bassCutNodes: BiquadFilterNode[], antiClipNode: DynamicsCompressorNode, ceilingNode: WaveShaperNode, stream: MediaStream, lastSetPercent: number}>>} */
const audioInitPromises = new Map();
let audioReleaseGeneration = 0;
let activeReleaseAllCount = 0;

/**
 * DSP コア関数は src/lib/audio-pipeline.js に集約 (globalThis.AudioPipeline)。
 * 旧 MES 経路 (volume-booster.js) との物理コピー drift 解消が当初の抽出動機。MES 経路 +
 * 自動音量正規化の撤去後は compressor preset 適用 / filter preset 適用 / イコライザ適用 /
 * dB→gain 変換 / bass cut・EQ チェーン構築が残る。各 create*Chain は直列接続済みのチェーン
 * (head/tail 付き) を返すため、caller 側に DSP 段数や接続知識を重複させない。
 */
const {
  applyCompressorPreset,
  createBassCutChain,
  createEqChain,
  createOutputCeiling,
  connectAudioGraph,
} = AudioPipeline;

/**
 * 指定タブの GainNode 値と compressor 設定を反映する。未登録なら getUserMedia → AudioContext を構築する。
 *
 * @param {number} tabId 対象タブ ID
 * @param {string} streamId chrome.tabCapture.getMediaStreamId が返した stream ID
 * @param {number} gainPercent 0-300 の整数（％）
 * @param {boolean} antiClip 自動歪み防止 ON/OFF
 * @param {boolean} nightMode ナイトモード圧縮 ON/OFF
 * @param {boolean} bassCut 壁ドン対策モード（highpass で低音カット）ON/OFF
 * @param {boolean} muted ミュート ON/OFF（true なら gainPercent によらず 0 にランプ、lastSetPercent は保持）
 * @param {boolean} eqEnabled イコライザ ON/OFF
 * @param {number[]} eqGains イコライザ 10 バンド gain (dB, VolumeBooster.EQ_BANDS と同順)
 * @param {number} eqPreamp イコライザのプリアンプ (dB)
 * @returns {Promise<{ok: boolean, gain?: number, error?: string}>}
 */
async function volumeSetGain(tabId, streamId, gainPercent, antiClip, nightMode, bassCut, muted, eqEnabled, eqGains, eqPreamp) {
  try {
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return { ok: false, error: "invalid-tab-id" };
    }
    if (activeReleaseAllCount > 0) {
      return { ok: false, error: "release-all-in-progress" };
    }

    let state = audioStates.get(tabId);
    const pending = audioInitPromises.get(tabId);
    if (!state && pending) {
      try {
        state = await pending;
      } catch {
        state = audioStates.get(tabId);
      }
    }

    if (state && !isAudioStateLive(state)) {
      await disposeAudioState(tabId, state, true);
      state = null;
    }

    if (!state) {
      if (activeReleaseAllCount > 0) {
        return { ok: false, error: "release-all-in-progress" };
      }
      if (!streamId || typeof streamId !== "string") {
        return { ok: false, error: "invalid-stream-id" };
      }
      if (!/^[\x21-\x7e]{4,1024}$/.test(streamId)) {
        return { ok: false, error: "invalid-stream-id" };
      }

      const initPromise = createAudioState(tabId, streamId, audioReleaseGeneration);
      audioInitPromises.set(tabId, initPromise);
      try {
        state = await initPromise;
      } finally {
        if (audioInitPromises.get(tabId) === initPromise) {
          audioInitPromises.delete(tabId);
        }
      }
    }

    const clamped = AudioPipeline.applySettings(state, {
      gain: gainPercent, antiClip, nightMode, bassCut, muted, eqEnabled, eqGains, eqPreamp,
    });
    return { ok: true, gain: clamped };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

async function createAudioState(tabId, streamId, initGeneration) {
  let stream = null;
  let ctx = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });

    ctx = new AudioContext();
    if (ctx.state === "suspended") {
      try { await ctx.resume(); } catch (err) {
        console.warn("[Vuora] AudioContext.resume() failed:", err);
      }
    }
    const source = ctx.createMediaStreamSource(stream);
    const gainNode = ctx.createGain();
    const eqChain = createEqChain(ctx);
    const nightModeNode = ctx.createDynamicsCompressor();
    const bassCutChain = createBassCutChain(ctx);
    const antiClipNode = ctx.createDynamicsCompressor();
    const ceilingNode = createOutputCeiling(ctx);
    applyCompressorPreset(nightModeNode, VolumeBooster.COMPRESSOR_BYPASS);
    applyCompressorPreset(antiClipNode, VolumeBooster.COMPRESSOR_BYPASS);
    connectAudioGraph({
      source,
      eqChain,
      nightModeNode,
      gainNode,
      bassCutChain,
      antiClipNode,
      ceilingNode,
      destination: ctx.destination,
    });

    const state = {
      ctx,
      gainNode,
      preampNode: eqChain.preampNode,
      eqFilters: eqChain.eqFilters,
      nightModeNode,
      bassCutNodes: bassCutChain.bassCutNodes,
      antiClipNode,
      ceilingNode,
      stream,
      lastSetPercent: VolumeBooster.UNITY,
    };
    if (cleanedUp || initGeneration !== audioReleaseGeneration) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch {}
      try { await ctx.close(); } catch {}
      throw new Error(cleanedUp ? "cleanup-during-init" : "release-all-during-init");
    }
    audioStates.set(tabId, state);
    bindAudioStateEndHandlers(tabId, state);
    if (!isAudioStateLive(state)) {
      await disposeAudioState(tabId, state, true);
      throw new Error("capture-stream-ended-during-init");
    }
    return state;
  } catch (err) {
    console.warn("[Vuora] createAudioState failed for tab", tabId, ":", err);
    try { stream?.getTracks().forEach((t) => t.stop()); } catch {}
    if (ctx && ctx.state !== "closed") {
      try { await ctx.close(); } catch {}
    }
    throw err;
  }
}

const isAudioStateLive = (state) => {
  if (!state?.stream || state.stream.active === false) return false;
  const tracks = state.stream.getAudioTracks?.() ?? state.stream.getTracks?.() ?? [];
  return tracks.some((track) => track.readyState !== "ended");
};

const bindAudioStateEndHandlers = (tabId, state) => {
  const onEnded = () => {
    disposeAudioState(tabId, state, true).catch(() => {});
  };
  try { state.stream.addEventListener?.("inactive", onEnded, { once: true }); } catch {}
  try {
    state.stream.getAudioTracks().forEach((track) => {
      track.addEventListener?.("ended", onEnded, { once: true });
    });
  } catch {}
};

const disposeAudioState = async (tabId, state, notifyBackground) => {
  if (audioStates.get(tabId) !== state) return false;
  audioStates.delete(tabId);
  if (notifyBackground) {
    chrome.runtime.sendMessage({
      action: Offscreen.ACTION_VOLUME_STREAM_ENDED,
      tabId,
    }).catch(() => {});
  }
  try { state.stream?.getTracks().forEach((track) => track.stop()); } catch {}
  try { await state.ctx?.close(); } catch {}
  return true;
};

function volumeGetGain(tabId) {
  const state = audioStates.get(tabId);
  if (!state) return { gain: null };
  if (!isAudioStateLive(state)) {
    disposeAudioState(tabId, state, true).catch(() => {});
    return { gain: null };
  }
  return { gain: state.lastSetPercent };
}

async function volumeReleaseTab(tabId) {
  const pending = audioInitPromises.get(tabId);
  if (pending) {
    try { await pending; } catch {}
    if (audioInitPromises.get(tabId) === pending) {
      audioInitPromises.delete(tabId);
    }
  }
  const state = audioStates.get(tabId);
  if (!state) return { ok: true };
  try {
    await disposeAudioState(tabId, state, false);
  } catch (err) {
    console.warn("[Vuora] volumeReleaseTab close failed for tab", tabId, ":", err);
  }
  return { ok: true };
}

async function volumeReleaseAll() {
  audioReleaseGeneration += 1;
  activeReleaseAllCount += 1;
  try {
    const ids = Array.from(new Set([...audioStates.keys(), ...audioInitPromises.keys()]));
    const results = await Promise.allSettled(ids.map((id) => volumeReleaseTab(id)));
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === "rejected") {
        console.warn("[Vuora] volumeReleaseAll: tab", ids[i], "failed:", results[i].reason);
      }
    }
    return { ok: true };
  } finally {
    activeReleaseAllCount -= 1;
  }
}

function volumeQueryActive() {
  return { activeCount: audioStates.size, tabIds: [...audioStates.keys()] };
}

let cleanedUp = false;

function cleanupAllAudio() {
  cleanedUp = true;
  for (const state of audioStates.values()) {
    try {
      state.stream?.getTracks().forEach((t) => t.stop());
      state.ctx?.close();
    } catch {
    }
  }
  audioStates.clear();
  audioInitPromises.clear();
}
window.addEventListener("pagehide", cleanupAllAudio);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!SenderCheck.isFromBackground(sender)) return false;
  if (msg?.target !== Offscreen.TARGET) return false;

  if (msg.action === Offscreen.ACTION_VOLUME_SET_GAIN) {
    volumeSetGain(
      msg.tabId,
      msg.streamId,
      msg.gain,
      msg.antiClip,
      msg.nightMode,
      msg.bassCut,
      msg.muted,
      msg.eqEnabled,
      msg.eqGains,
      msg.eqPreamp
    ).then(sendResponse);
    return true;
  }
  if (msg.action === Offscreen.ACTION_VOLUME_GET_GAIN) {
    sendResponse(volumeGetGain(msg.tabId));
    return false;
  }
  if (msg.action === Offscreen.ACTION_VOLUME_RELEASE_TAB) {
    volumeReleaseTab(msg.tabId).then(sendResponse);
    return true;
  }
  if (msg.action === Offscreen.ACTION_VOLUME_RELEASE_ALL) {
    volumeReleaseAll().then(sendResponse);
    return true;
  }
  if (msg.action === Offscreen.ACTION_VOLUME_QUERY_ACTIVE) {
    sendResponse(volumeQueryActive());
    return false;
  }

  return false;
});
