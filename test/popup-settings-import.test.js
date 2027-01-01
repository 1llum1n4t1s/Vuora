"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const G = require("./_load-actions");
require("../src/lib/settings-backup");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "popup", "settings-backup.js"), "utf8");
const file = (settings) => JSON.stringify({ format: "vuora-settings", version: 1, settings });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = ({ send = () => Promise.resolve({ ok: true }), getMessage = (key) => key, session = {}, Localizer, waits = false } = {}) => {
  const handlers = {};
  const element = (id) => ({
    id, hidden: true, disabled: false, textContent: "", value: "", files: [], focused: 0,
    addEventListener: (type, fn) => { handlers[`${id}:${type}`] = fn; },
    focus() { this.focused += 1; }, click() {},
  });
  const els = Object.fromEntries(["settingsExport", "settingsImport", "settingsImportFile", "settingsBackupStatus",
    "settingsImportConfirm", "settingsImportConfirmText", "settingsImportConfirmBtn", "settingsImportCancel"].map((id) => [id, element(id)]));
  const sent = [];
  const stored = { ...session };
  let reloads = 0;
  const context = vm.createContext({
    Localizer,
    document: { getElementById: (id) => els[id] },
    sessionStorage: { getItem: (k) => stored[k] ?? null, setItem: (k, v) => { stored[k] = v; }, removeItem: (k) => { delete stored[k]; } },
    chrome: { i18n: { getMessage }, runtime: { sendMessage: (message) => { sent.push(message); return send(message); } } },
    reloadPopup: () => { reloads += 1; return waits; },
    Actions: G.Actions, SettingsBackup: globalThis.SettingsBackup,
  });
  vm.runInContext(SOURCE, context);
  const choose = async (body, size = body.length) => {
    els.settingsImportFile.files = [{ size, text: () => Promise.resolve(body) }];
    await handlers["settingsImportFile:change"]();
  };
  return { context, els, sent, choose, handlers, reloads: () => reloads, stored };
};

describe("the settings export", () => {
  it("the file name uses the local date", async () => {
    const link = { click() {}, remove() {} };
    const { context, handlers } = setup();
    context.Date = class {
      getFullYear() { return 2027; }
      getMonth() { return 0; }
      getDate() { return 5; }
      toISOString() { return "2027-01-04T23:00:00.000Z"; }
    };
    context.chrome.storage = { local: { get: () => Promise.resolve({}) } };
    context.chrome.runtime.getManifest = () => ({ version: "1.0.0" });
    Object.assign(context.document, { createElement: () => link, body: { append() {} } });
    Object.assign(context, { Blob, URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} }, setTimeout() {} });
    await handlers["settingsExport:click"]();
    assert.equal(link.download, "vuora-settings-2027-01-05.json");
  });
});

describe("the settings import confirmation", () => {
  const valid = file({ [G.StorageKeys.SEARCH_FIXER_FEATURES]: { connectionMonitor: true } });

  it("the success notice after a reload waits for the chosen language", async () => {
    let ready;
    let language = "browser";
    const s = setup({ session: { settingsImportSuccess: "1" }, getMessage: (key) => `${language}:${key}`,
      Localizer: { ready: new Promise((resolve) => { ready = resolve; }) } });
    await flush();
    assert.equal(s.els.settingsBackupStatus.textContent, "");
    delete s.stored.settingsImportSuccess;
    language = "chosen";
    ready();
    await flush();
    assert.equal(s.els.settingsBackupStatus.textContent, "chosen:settingsImportSuccess");
  });

  it("choosing a file only asks for confirmation", async () => {
    const s = setup();
    await s.choose(valid);
    assert.deepEqual([s.els.settingsImportConfirm.hidden, s.sent.length, s.els.settingsImportConfirmText.textContent.length > 0], [false, 0, true]);
  });

  it("the NG word count is shown with its own label", async () => {
    const s = setup({ getMessage: (key, subs) => (subs?.length ? `${key}(${[].concat(subs).join("|")})` : key) });
    await s.choose(file({ [G.StorageKeys.SEARCH_FIXER_NG_WORDS]: ["APEX", "VALORANT"] }));
    assert.equal(s.els.settingsImportConfirmText.textContent, "settingsImportConfirm(1|settingsBackupNgWords 2)");
  });

  it("cancel changes nothing", async () => {
    const s = setup();
    await s.choose(valid);
    s.handlers["settingsImportCancel:click"]();
    await s.handlers["settingsImportConfirmBtn:click"]();
    assert.deepEqual([s.els.settingsImportConfirm.hidden, s.sent.length, s.reloads()], [true, 0, 0]);
  });

  it("a double click on Import sends the message once", async () => {
    const s = setup();
    await s.choose(valid);
    const a = s.handlers["settingsImportConfirmBtn:click"]();
    const b = s.handlers["settingsImportConfirmBtn:click"]();
    await Promise.all([a, b]);
    assert.deepEqual([s.sent.length, s.sent[0].action, s.reloads()], [1, G.Actions.IMPORT_SETTINGS, 1]);
  });

  it("a held reload shows the success at once and leaves no flag for after the reload", async () => {
    const s = setup({ waits: true });
    await s.choose(valid);
    await s.handlers["settingsImportConfirmBtn:click"]();
    assert.deepEqual([s.els.settingsBackupStatus.textContent, s.stored.settingsImportSuccess], ["settingsImportSuccess", undefined]);
  });

  it("an immediate reload keeps the flag for the notice after it", async () => {
    const s = setup();
    await s.choose(valid);
    await s.handlers["settingsImportConfirmBtn:click"]();
    assert.deepEqual([s.els.settingsBackupStatus.textContent, s.stored.settingsImportSuccess], ["", "1"]);
  });

  it("a failed import closes the confirmation and reports the error", async () => {
    const s = setup({ send: () => Promise.reject(new Error("down")) });
    await s.choose(valid);
    await s.handlers["settingsImportConfirmBtn:click"]();
    await flush();
    assert.deepEqual([s.els.settingsImportConfirm.hidden, s.els.settingsBackupStatus.textContent, s.reloads(), s.els.settingsImportConfirmBtn.disabled],
      [true, "settingsImportError", 0, false]);
  });

  it("each failure kind has its own message", async () => {
    const s = setup();
    const out = [];
    for (const [body, size] of [[valid, 6 * 1024 * 1024], ["{", undefined], [JSON.stringify({ format: "vuora-settings", version: 2, settings: {} }), undefined], ["[]", undefined]]) {
      await s.choose(body, size ?? body.length);
      out.push(s.els.settingsBackupStatus.textContent);
    }
    assert.deepEqual(out, ["settingsImportErrorSize", "settingsImportErrorJson", "settingsImportErrorVersion", "settingsImportError"]);
  });
});
