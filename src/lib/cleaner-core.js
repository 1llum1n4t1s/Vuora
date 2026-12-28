"use strict";

/**
 * cleaner-core.js — content script の設定購読共通ランタイム
 *
 * /opop で抽出した共通モジュール。Instagram / TikTok クリーナーが同型コピーで持っていた
 * 「master + features の 2 キー設定購読 3 経路 (初期 storage.get / runtime.onMessage gate /
 * storage.onChanged 部分更新)」を集約する。
 * 単一 boolean の直接通知は subscribeBoolean、保存値を直列再取得する通知は subscribeStored が担う。
 * 直接通知と保存値再取得の契約は分け、サイト固有の状態・適用処理は呼び出し側に残す。
 *
 * 設計判断:
 *   - active / features の保持と applyBodyClasses / 固有ロジック (Instagram の DOM スイープ・
 *     URL guard・i18n watchdog 等) は各 cs に残す。本モジュールは「購読 3 経路のセットアップ +
 *     変化通知」だけを担う最小責務 (early-framework.js / scan-runner.js と同じ「boilerplate 集約 +
 *     サイト固有ロジックは各 cs に残す」思想)。共通ベースに固有ロジックを押し込まないことで
 *     config 肥大化を避ける。
 *   - onUpdate(patch) で変化を通知する。patch は { active?, features? } で、storage.onChanged の
 *     片方のキーだけ変わったケースに対応するため変わったものだけ含む (各 cs が現在値を保持して
 *     部分更新する。変わってないキーが undefined で上書きされる罠を回避)。
 *
 * 二重ロード許容: 各 content_scripts エントリで個別ロードされても __cpaCleanerCoreLoaded ガードで
 * 2 回目以降は即 return する (actions.js / scan-runner.js と同じパターン)。
 */

(() => {
  if (window.__cpaCleanerCoreLoaded === true) return;
  window.__cpaCleanerCoreLoaded = true;

  /**
   * bfcache 凍結中の storage.onChanged は、Firefox では復帰後も配送されないため、復帰時に呼び直す。
   * @param {() => void} restore
   */
  function onBfcacheRestore(restore) {
    window.addEventListener("pageshow", (event) => {
      if (event.persisted && chrome?.runtime?.id) restore();
    });
  }

  /**
   * master + features 2 キーの設定購読 3 経路をセットアップする。
   * @param {Object} config
   * @param {string} config.masterKey       master トグルの storage key
   * @param {string} config.featuresKey     features オブジェクトの storage key
   * @param {string} config.applyAction     background から来る APPLY_*_CS action 名
   * @param {(raw: any) => Object} config.mergeFeatures  features を正規化する関数 (this 非依存に
   *   束縛するため呼び出し側でアローラップして渡す)
   * @param {(patch: {active?: boolean, features?: Object}) => void} config.onUpdate
   *   変化通知。変わったキーだけ patch に含む (active / features)。各 cs が現在値に部分適用する。
   */
  function subscribe(config) {
    const { masterKey, featuresKey, applyAction, mergeFeatures, onUpdate } = config;
    let masterNotified = false;
    let featuresNotified = false;
    /** 直近に通知した値（復帰時に変化の無いキーを通知し直さない）。 */
    const last = {};
    const notify = (patch) => {
      Object.assign(last, patch);
      onUpdate(patch);
    };

    // 経路 1: 初期 storage.get — master / features 両方を通知
    // 選んだ表示言語の読み込みを待ってから適用し、最初の描画から同じ言語で表示する。
    Promise.resolve(globalThis.Localizer?.ready).catch(() => {})
      .then(() => chrome.storage.local.get([masterKey, featuresKey]))
      .then((stored) => {
        // 初期取得より後の通知をキーごとに優先し、未通知キーだけを補完する。
        const patch = {};
        if (!masterNotified) patch.active = stored[masterKey] === true;
        if (!featuresNotified) patch.features = mergeFeatures(stored[featuresKey]);
        if ("active" in patch || "features" in patch) notify(patch);
      })
      .catch(() => {});

    onBfcacheRestore(() => {
      masterNotified = false;
      featuresNotified = false;
      chrome.storage.local.get([masterKey, featuresKey]).then((stored) => {
        const patch = {};
        const active = stored[masterKey] === true;
        const features = mergeFeatures(stored[featuresKey]);
        if (!masterNotified && active !== last.active) patch.active = active;
        if (!featuresNotified && JSON.stringify(features) !== JSON.stringify(last.features)) patch.features = features;
        if ("active" in patch || "features" in patch) notify(patch);
      }).catch(() => {});
    });

    // 経路 2: background からの APPLY_*_CS — enabled / features 両方を通知
    chrome.runtime.onMessage.addListener((request, sender) => {
      if (!SenderCheck.isFromBackground(sender)) return;
      if (request?.action !== applyAction) return;
      const data = request.data ?? {};
      masterNotified = true;
      featuresNotified = true;
      notify({
        active: data.enabled === true,
        features: mergeFeatures(data.features),
      });
    });

    // 経路 3: storage.onChanged — 変わったキーだけ通知 (片方だけ変わるケースに対応)
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      const patch = {};
      if (masterKey in changes) {
        masterNotified = true;
        patch.active = changes[masterKey].newValue === true;
      }
      if (featuresKey in changes) {
        featuresNotified = true;
        patch.features = mergeFeatures(changes[featuresKey].newValue);
      }
      if ("active" in patch || "features" in patch) notify(patch);
    });
  }

  /** 単一 boolean の直接通知。読み取り失敗時は現在の状態を保持する。 */
  function subscribeBoolean({ masterKey, applyAction, onUpdate }) {
    let notified = false;
    let last;
    const notify = (value) => {
      last = value;
      onUpdate(value);
    };
    // 選んだ表示言語の読み込みを待ってから適用し、最初の描画から同じ言語で表示する。
    Promise.resolve(globalThis.Localizer?.ready).catch(() => {})
      .then(() => chrome.storage.local.get(masterKey))
      .then((stored) => {
        if (!notified) notify(stored[masterKey] === true);
      })
      .catch(() => {});

    onBfcacheRestore(() => {
      notified = false;
      chrome.storage.local.get(masterKey).then((stored) => {
        const value = stored[masterKey] === true;
        if (!notified && value !== last) notify(value);
      }).catch(() => {});
    });

    chrome.runtime.onMessage.addListener((request, sender) => {
      if (!SenderCheck.isFromBackground(sender)) return;
      if (request?.action !== applyAction) return;
      notified = true;
      notify(request.data?.enabled === true);
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (masterKey in changes) {
        notified = true;
        notify(changes[masterKey].newValue === true);
      }
    });
  }

  /**
   * 通知を契機に保存値を再取得し、並行する要求は 1 回の後追いへまとめる。
   * changeKeys は取得キーの一部だけを変更契機にする場合に指定する。
   * onStored のサイト固有適用を含めて失敗時は保持し、次の通知で再試行する。
   */
  function subscribeStored({ keys, changeKeys = keys, applyAction, onStored }) {
    let inFlight = false;
    let queued = false;
    /** 直近に適用できた保存値（復帰時に同じなら適用し直さない）。 */
    let applied;

    async function readSettingsAndApply(restoring = false) {
      if (!chrome?.runtime?.id) return;
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      try {
        // 選択した表示言語の読み込みを待ってから適用し、最初の描画から同じ言語で表示する。
        try { await globalThis.Localizer?.ready; } catch { /* 標準の言語で続ける */ }
        const stored = await chrome.storage.local.get(keys);
        if (!chrome?.runtime?.id) return;
        const signature = JSON.stringify(stored);
        if (restoring && signature === applied) return;
        applied = undefined;
        onStored(stored);
        applied = signature;
      } catch {
        // 次の storage.onChanged / APPLY で再試行する。
      } finally {
        inFlight = false;
        if (queued) {
          queued = false;
          readSettingsAndApply();
        }
      }
    }

    readSettingsAndApply();
    onBfcacheRestore(() => { readSettingsAndApply(true); });
    try {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (!chrome?.runtime?.id) return;
        if (areaName !== "local") return;
        if (changeKeys.some((key) => key in changes)) readSettingsAndApply();
      });
    } catch {}

    try {
      chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (!chrome?.runtime?.id) return;
        if (!SenderCheck.isFromBackground(sender)) return;
        if (request?.action !== applyAction) return;
        readSettingsAndApply();
        try { sendResponse({ ok: true }); } catch {}
      });
    } catch {}
  }

  /**
   * 拡張機能の更新・削除で失効した content script の表示変更を、利用者がページへ戻ったときに撤去する。
   * chrome のイベントは失効後に届かず、manifest の CSS は残るため、クラスを外すきっかけを DOM の変化だけに頼らない。
   * 返した関数へ true を渡した間だけ監視する（機能を使っていないページには何も足さない）。
   * @param {() => void} cleanup chrome API に依存しない撤去処理。失効を見つけたときに 1 回だけ呼ぶ。
   * @returns {(applied: boolean) => void}
   */
  function watchInvalidation(cleanup) {
    const events = [[document, "visibilitychange"], [window, "focus"], [window, "pageshow"]];
    let watching = false;
    const onResume = () => {
      try { if (chrome.runtime?.id) return; } catch { /* 失効として扱う */ }
      sync(false);
      cleanup();
    };
    const sync = (applied) => {
      if (applied === watching) return;
      watching = applied;
      for (const [target, type] of events) {
        if (applied) target.addEventListener(type, onResume);
        else target.removeEventListener(type, onResume);
      }
    };
    return sync;
  }

  globalThis.CleanerCore = Object.freeze({ subscribe, subscribeBoolean, subscribeStored, watchInvalidation });
})();
