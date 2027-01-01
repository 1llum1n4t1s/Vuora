"use strict";

/**
 * Instagram コメント欄非表示の document_start 注入。flash 体感ラグ消滅用。
 *
 * 役割: hideComments (= instagramCleanerFeatures.comments) が ON のとき、各コメント UL
 * (`ul._a9ym`) の親 `<div>` を instagram-cleaner.js (document_idle + 300ms ポーリング) が
 * JS マーカーを付けるより前に `display: none` で先制非表示にする。Modal 投稿
 * (フィード/プロフィールから投稿クリックで開く `[role="dialog"]`) + 直接 `/p/` URL アクセス
 * 両方の UL 構造ケースを即時カバー。
 *
 * 重要: `_a9z6`（外側 UL）は **post caption も同居** しているため、これを丸ごと隠すと
 * caption まで巻き込む。代わりに `_a9ym`（per-comment UL）の親 div を `:has(> ul._a9ym)`
 * で識別して隠すことで、caption を残しコメントだけを正確に消す。
 *
 * 仕組み（オプトイン方式）:
 *   1. document_start でクラス条件付きの `<style>` だけを同期注入する。
 *   2. storage から master と comments が明示的に ON と判明したら pre クラスを付与し、
 *      既存 `_a9ym` の親 div を inline 非表示にして MutationObserver を開始する。
 *   3. OFF・取得失敗・context 失効時は所有スタイルを復元し observer を止める。
 *      設定通知は再評価し、ON 復帰時には既存要素と後続 DOM の両方に適用する。
 *   設定読取前の FOUC は許容し、未選択ユーザーのサイト表示を変えない。
 *
 * 設計判断:
 *   - actions.js は **ロードしない**（最速注入のため依存ゼロ、生 storage key string 使用）
 *   - top frame 限定（Instagram 埋め込みは別オリジン iframe で対象外）
 *   - **DIV 構造のコメントレイアウト（一部 post）は安定 class が無いためここではカバー不能**
 *     → instagram-cleaner.js の structural triple-gate detection が fallback として動作
 *   - 同名 class `__cpa-ig-comments` ではなく **専用 pre クラス** を使う理由:
 *     instagram-cleaner.js が `__cpa-ig-comments` を applyBodyClasses 内で
 *     features.comments の真偽値で toggle するため、初期化中の race window で
 *     一瞬剥がされる可能性を回避する
 */

(() => {
  if (window !== window.top) return;
  if (window.__cpaIgEarlyRunning) return;
  window.__cpaIgEarlyRunning = true;

  const PRE_CLASS = "__cpa-ig-comments-pre";
  const STYLE_ID = "__cpa-ig-early-hide-comments";
  const FORCE_HIDE_ATTR = "data-cpa-ig-force-hide";
  const forcedWrappers = new Map();

  const path = location.pathname;
  const REELS_RE = /^\/reels\/?$/i;
  const EXPLORE_RE = /^\/explore\/?$/i;
  const STORIES_RE = /^\/stories(\/|$)/i;
  const redirectFeature = REELS_RE.test(path) ? "reels"
    : EXPLORE_RE.test(path) ? "explore"
    : STORIES_RE.test(path) ? "storiesAll" : null;
  const isRedirectAllowed = (feature) => {
    try {
      const map = JSON.parse(sessionStorage.getItem("__cpaIgRedirectAllow"));
      return !!map && typeof map[feature] === "number" && map[feature] > Date.now();
    } catch {
      return false;
    }
  };
  if (redirectFeature && !isRedirectAllowed(redirectFeature)) {
    const latestSettings = {};
    const onRedirectSettingsChanged = (changes, areaName) => {
      if (areaName !== "local") return;
      for (const key of ["instagramCleanerEnabled", "instagramCleanerFeatures"]) {
        if (key in changes) latestSettings[key] = changes[key].newValue;
      }
    };
    chrome.storage.onChanged.addListener(onRedirectSettingsChanged);
    chrome.storage.local
      .get(["instagramCleanerEnabled", "instagramCleanerFeatures"])
      .then((stored) => {
        if (!chrome.runtime?.id) return;
        if (stored.instagramCleanerEnabled !== true) return;
        const feats = stored.instagramCleanerFeatures;
        if (!feats || typeof feats !== "object") return;
        const shouldRedirect = feats[redirectFeature] === true;
        const latest = { ...stored, ...latestSettings };
        const latestFeats = latest.instagramCleanerFeatures;
        const stillEnabled = latest.instagramCleanerEnabled === true && !!latestFeats &&
          latestFeats[redirectFeature] === true;
        if (shouldRedirect && stillEnabled && !isRedirectAllowed(redirectFeature)) {
          try {
            sessionStorage.setItem(
              "__cpaIgRedirect",
              JSON.stringify({ feature: redirectFeature, path, time: Date.now() })
            );
          } catch {}
          try { location.replace("/"); }
          catch { location.href = "/"; }
        }
      })
      .catch(() => {})
      .finally(() => {
        chrome.storage.onChanged.removeListener(onRedirectSettingsChanged);
      });
  }

  const forceHideParent = (ymUl) => {
    const wrapper = ymUl?.parentElement;
    if (!wrapper || forcedWrappers.has(wrapper)) return;
    forcedWrappers.set(wrapper, {
      value: wrapper.style.getPropertyValue("display"),
      priority: wrapper.style.getPropertyPriority("display"),
    });
    wrapper.style.setProperty("display", "none", "important");
    wrapper.setAttribute(FORCE_HIDE_ATTR, "1");
  };

  const restoreWrapper = (el, original) => {
    if (el.style.getPropertyValue("display") === "none"
      && el.style.getPropertyPriority("display") === "important") {
      if (original.value) el.style.setProperty("display", original.value, original.priority);
      else el.style.removeProperty("display");
    }
    el.removeAttribute(FORCE_HIDE_ATTR);
    forcedWrappers.delete(el);
  };

  let observerActive = false;
  const ensureObserverActive = () => {
    if (observerActive) return;
    observer.observe(document, { childList: true, subtree: true });
    observerActive = true;
  };
  const disconnectObserver = () => {
    if (!observerActive) return;
    try { observer.disconnect(); } catch {}
    observerActive = false;
  };

  const observer = new MutationObserver((mutations) => {
    if (!chrome.runtime?.id) {
      offRevert();
      return;
    }
    let removed = false;
    for (const m of mutations) {
      if (m.removedNodes.length) removed = true;
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === "UL" && node.classList.contains("_a9ym")) {
          forceHideParent(node);
        } else if (node.querySelector) {
          node.querySelectorAll("ul._a9ym").forEach(forceHideParent);
        }
      }
    }
    if (removed) {
      for (const [el, original] of forcedWrappers) {
        if (!el.isConnected || !el.querySelector(":scope > ul._a9ym")) restoreWrapper(el, original);
      }
    }
  });
  const offRevert = () => {
    document.documentElement.classList.remove(PRE_CLASS);
    for (const [el, original] of forcedWrappers) restoreWrapper(el, original);
    disconnectObserver();
  };

  const onApply = () => {
    document.documentElement.classList.add(PRE_CLASS);
    ensureObserverActive();
    document.querySelectorAll("ul._a9ym").forEach(forceHideParent);
  };

  __cpaEarlyFramework.setup({
    styleId: STYLE_ID,
    cssText:
      "html." + PRE_CLASS + " div:has(> ul._a9ym) { display: none !important; }",
    preClasses: [PRE_CLASS],
    storageKeys: ["instagramCleanerEnabled", "instagramCleanerFeatures"],
    onEvaluate(stored) {
      const enabled = stored.instagramCleanerEnabled === true;
      const commentsOn = !!(
        stored.instagramCleanerFeatures &&
        stored.instagramCleanerFeatures.comments === true
      );
      if (enabled && commentsOn) onApply();
      else offRevert();
    },
  });
})();
