// Google フォトのページ側リーダー（MAIN world）。権限 API・通信・保存を持たない。
//
// なぜ MAIN world か:
//   Google フォト自身の内部通信に要るページの値（セッションの照合用トークンなど）は window.WIZ_global_data にしかなく、
//   isolated world からは読めない。ページが元から持つ値を、同じページの isolated 側へ渡すだけで、外へは出さない。
//
// 動作: isolated world からの request（UUID の id 付き）に対してだけ tokens を返す。
(() => {
  "use strict";
  const CHANNEL = "__cpa_google_photos_tokens_v1";
  if (window.__cpaGooglePhotosTokenMainLoaded) return;
  window.__cpaGooglePhotosTokenMainLoaded = true;
  if (window !== window.top) return;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const str = (value) => (typeof value === "string" ? value : "");

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin || typeof event.data !== "string" || event.data.length > 512) return;
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data?.channel !== CHANNEL || data.type !== "request") return;
    if (typeof data.id !== "string" || !UUID_RE.test(data.id)) return;
    const page = window.WIZ_global_data ?? {};
    window.postMessage(JSON.stringify({
      channel: CHANNEL,
      type: "tokens",
      id: data.id,
      at: str(page.SNlM0e),
      sid: str(page.FdrFJe),
      bl: str(page.cfb2h),
      path: str(page.eptZe),
      rapt: str(page.Dbw5Ud),
    }), location.origin);
  });
})();
