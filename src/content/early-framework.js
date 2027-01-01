"use strict";

/**
 * Early script 共通フレームワーク (/rere レビュー D-2 / #17 リファクタ)。
 *
 * 4 つの document_start early script (YouTube / Instagram / TikTok / X) が
 * 共通して持つボイラープレート (style 注入・storage 取得・onChanged 購読) を
 * 1 か所に集約する。各 early script は最小限のサイト固有ロジック (MutationObserver, force-hide,
 * URL redirect 等) だけを書き、共通部分は `window.__cpaEarlyFramework.setup(config)` を呼ぶ。
 *
 * 設計判断:
 *   - **actions.js には依存しない** (early と同じ最速注入原則を維持)
 *   - **manifest 各 document_start エントリの `js` 配列で本ファイルを **先頭** に置く** ことで
 *     framework → 各 early の順にロードされ、`window.__cpaEarlyFramework` が定義済みの状態で
 *     each early が走る
 *   - フレームワーク自体に MutationObserver や URL redirect ロジックは持たない (サイト差異が
 *     大きすぎる)。これらは各 early script に残す
 *   - `__cpaEarlyFrameworkLoaded` で同一 isolated world 二重ロードを防ぐ (manifest に
 *     framework が複数エントリで列挙されるため)
 */

(() => {
  if (window.__cpaEarlyFrameworkLoaded) return;
  window.__cpaEarlyFrameworkLoaded = true;

  /**
   * Early FOUC 防止の共通セットアップ。
   *
   * @param {Object} config
   * @param {string} [config.styleId] - <style> 要素の id (重複注入防止)
   * @param {string} [config.cssText] - <html> 直下に同期 prepend する CSS rule 群
   * @param {string[]} [config.preClasses=[]] - context 失効時に解除する所有クラス名群
   * @param {string[]} config.storageKeys - chrome.storage.local から取得するキー
   * @param {(stored: Record<string, any>) => void} config.onEvaluate - 設定変更時のコールバック
   *
   * 動作:
   *   1. styleId / cssText 指定があれば <style> 同期注入
   *   2. 設定未取得の間はクラス・inline style による非表示を行わない
   *   3. storage.local.get で初期評価 → onEvaluate(stored) 呼び出し
   *   4. storage.onChanged で監視対象キーが変化したら再評価
   *      (両キーが newValue を持つときは直読みで IPC 1 回節約)
   *   5. pre クラスが付いている間だけ visibilitychange / focus / pageshow で context 失効を確認し、
   *      失効していればクラスを撤去する（失効後は 4 の chrome イベントが届かないため）
   */
  function setup(config) {
    const {
      styleId,
      cssText,
      preClasses = [],
      storageKeys,
      onEvaluate,
    } = config;

    if (cssText && styleId && !document.getElementById(styleId)) {
      const style = document.createElement("style");
      style.id = styleId;
      style.textContent = cssText;
      document.documentElement.appendChild(style);
    }

    const RESUME_EVENTS = [
      [document, "visibilitychange"],
      [window, "focus"],
      [window, "pageshow"],
    ];
    let watchingOrphan = false;
    const isOrphaned = () => {
      try { return !chrome.runtime?.id; } catch { return true; }
    };
    const onResume = (event) => {
      if (isOrphaned()) {
        evaluate({});
        return;
      }
      if (event?.type !== "pageshow" || !event.persisted) return;
      notifiedKeys.clear();
      readSettings(true);
    };
    const syncOrphanWatch = () => {
      const applied = preClasses.some((cls) => document.documentElement.classList.contains(cls));
      if (applied === watchingOrphan) return;
      watchingOrphan = applied;
      for (const [target, type] of RESUME_EVENTS) {
        if (applied) target.addEventListener(type, onResume);
        else target.removeEventListener(type, onResume);
      }
    };

    const evaluate = (stored) => {
      if (isOrphaned()) {
        for (const cls of preClasses) document.documentElement.classList.remove(cls);
        onEvaluate({});
      } else {
        onEvaluate(stored);
      }
      syncOrphanWatch();
    };

    const stored = {};
    const notifiedKeys = new Set();
    let readGeneration = 0;
    const readSettings = async (restoring = false) => {
      const generation = ++readGeneration;
      const before = JSON.stringify(stored);
      try {
        const result = await chrome.storage.local.get(storageKeys);
        if (generation !== readGeneration) return;
        for (const key of storageKeys) {
          if (!notifiedKeys.has(key)) stored[key] = result[key];
        }
        if (!restoring || JSON.stringify(stored) !== before) evaluate({ ...stored });
      } catch {
        if (generation !== readGeneration) return;
        if (!restoring || isOrphaned()) evaluate({ ...stored });
      }
    };

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (!chrome.runtime?.id) {
        readGeneration++;
        evaluate({});
        return;
      }
      const touched = storageKeys.some((k) => k in changes);
      if (!touched) return;
      readGeneration++;
      notifiedKeys.clear();
      for (const key of storageKeys) {
        if (!(key in changes)) continue;
        notifiedKeys.add(key);
        stored[key] = changes[key].newValue;
      }
      evaluate({ ...stored });
      const allChanged = storageKeys.every((k) => changes[k] !== undefined);
      if (allChanged) return;
      readSettings();
    });

    readSettings();
  }

  window.__cpaEarlyFramework = { setup };
})();
