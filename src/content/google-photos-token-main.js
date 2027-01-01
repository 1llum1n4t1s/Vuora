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
