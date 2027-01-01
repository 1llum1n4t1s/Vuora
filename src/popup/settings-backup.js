(() => {
  "use strict";
  const backup = globalThis.SettingsBackup;
  const exportButton = document.getElementById("settingsExport");
  const importButton = document.getElementById("settingsImport");
  const input = document.getElementById("settingsImportFile");
  const status = document.getElementById("settingsBackupStatus");
  const say = (key) => { status.textContent = chrome.i18n.getMessage(key); };
  const busy = (value) => {
    exportButton.disabled = value;
    importButton.disabled = value;
  };
  if (sessionStorage.getItem("settingsImportSuccess")) {
    Promise.resolve(globalThis.Localizer?.ready).catch(() => {}).then(() => say("settingsImportSuccess"));
  }
  exportButton.addEventListener("click", async () => {
    busy(true);
    let url;
    try {
      const stored = await chrome.storage.local.get(backup.keys);
      const text = backup.stringify(stored, chrome.runtime.getManifest().version);
      url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      const now = new Date();
      const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
      a.download = `vuora-settings-${date}.json`;
      document.body.append(a);
      a.click();
      a.remove();
      say("settingsExportSuccess");
    } catch { say("settingsExportError"); }
    finally {
      if (url) setTimeout(() => URL.revokeObjectURL(url), 10000);
      busy(false);
    }
  });
  importButton.addEventListener("click", () => input.click());

  const confirmBox = document.getElementById("settingsImportConfirm");
  const confirmText = document.getElementById("settingsImportConfirmText");
  const confirmButton = document.getElementById("settingsImportConfirmBtn");
  const cancelButton = document.getElementById("settingsImportCancel");
  const text = (key, ...subs) => (typeof globalThis.i18n === "function" ? globalThis.i18n(key, ...subs) : chrome.i18n.getMessage(key, subs));
  /** 解析済みで確認待ちのファイル本文。null なら確認中のファイルは無い。 */
  let pendingText = null;
  let importing = false;
  const closeConfirm = () => { pendingText = null; confirmBox.hidden = true; confirmText.textContent = ""; };

  /** 上書きされる内容の要約（例: YouTube 12/40 active, Equalizer, Blocked channels 4）。 */
  const describe = (item) => {
    const names = { youtube: "tabYoutube", x: "tabX", instagram: "tabInstagram", tiktok: "tabTiktok", wikipedia: "tabWikipedia", amazon: "groupAmazon", googlePhotos: "tabGooglePhotos" };
    if (item.id in names) return `${text(names[item.id])} ${text("pillTemplate", String(item.on), String(item.total))}`;
    if (item.id === "tune") return text("tabTune");
    if (item.id === "eq") return text("volumeEqLabel");
    if (item.id === "blocked") return `${text("sfBlockedChannelsTitle")} ${item.count}`;
    if (item.id === "ngWords") return `${text("settingsBackupNgWords")} ${item.count}`;
    return `${text("historyTitle")} ${item.count}`;
  };
  const errorKey = { size: "settingsImportErrorSize", json: "settingsImportErrorJson", version: "settingsImportErrorVersion" };

  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    closeConfirm();
    status.textContent = "";
    busy(true);
    let body = null;
    try {
      if (file.size > backup.MAX_BYTES) { say(errorKey.size); return; }
      body = await file.text();
      const record = backup.parse(body);
      const items = backup.summarize(record).map(describe);
      confirmText.textContent = text("settingsImportConfirm", String(Object.keys(record).length),
        items.length > 0 ? items.join(", ") : text("tabSettings"));
      pendingText = body;
      confirmBox.hidden = false;
      cancelButton.focus();
    } catch {
      say(errorKey[body === null ? "" : backup.diagnose(body)] ?? "settingsImportError");
    }
    finally {
      busy(false);
      input.value = "";
    }
  });
  cancelButton.addEventListener("click", () => { closeConfirm(); importButton.focus(); });
  confirmButton.addEventListener("click", async () => {
    if (importing || pendingText === null) return;
    importing = true;
    const body = pendingText;
    busy(true);
    confirmButton.disabled = cancelButton.disabled = true;
    try {
      globalThis.settingsImportInProgress = true;
      const result = await chrome.runtime.sendMessage({ action: Actions.IMPORT_SETTINGS, data: body });
      if (!result?.ok) throw new Error("import-failed");
      sessionStorage.setItem("settingsImportSuccess", "1");
      closeConfirm();
      if (globalThis.reloadPopup({ keepDraft: false })) {
        sessionStorage.removeItem("settingsImportSuccess");
        say("settingsImportSuccess");
      }
    } catch {
      closeConfirm();
      say("settingsImportError");
    }
    finally {
      globalThis.settingsImportInProgress = false;
      importing = false;
      busy(false);
      confirmButton.disabled = cancelButton.disabled = false;
    }
  });
})();
