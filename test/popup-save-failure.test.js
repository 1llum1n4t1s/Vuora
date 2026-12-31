"use strict";
// popup が直接保存する設定の保存失敗: 通知と表示の復元を、popup.js 全体を起動して確かめる。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const G = require("./_load-actions");
const { runPopup } = require("./_popup-ui-env");

const K = G.StorageKeys;
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };

/** 保存（SAVE_POPUP_STORAGE・チャンネル解除）を失敗させられる popup を開く。 */
const open = async ({ gecko = false, stored = {} } = {}) => {
  const radios = {};
  const popup = await runPopup({ gecko, stored, tabs: [{ id: 7, url: "https://example.com/" }], prepare: (doc) => {
    for (const format of ["hex", "rgb"]) {
      radios[format] = doc.createElement("input");
      radios[format].setAttribute("name", "defaultFormat");
      radios[format].value = format;
      doc.body.append(radios[format]);
    }
  } });
  popup.radios = radios;
  await flush();
  const env = { popup, saves: [], gains: [], fail: true, $: (id) => popup.document.getElementById(id) };
  popup.chrome.runtime.sendMessage = async (message) => {
    if (message.action === "SAVE_POPUP_STORAGE") {
      env.saves.push(Object.keys(message.data));
      if (typeof env.fail === "function") return env.fail(message);
      return { ok: !env.fail };
    }
    if (message.action === G.Actions.VOLUME_BOOSTER_SET_GAIN) env.gains.push(JSON.parse(JSON.stringify(message.data)));
    if (message.action === "UPDATE_BLOCKED_CHANNELS") return { ok: false };
    return { ok: true };
  };
  env.change = async (id, props, type = "change") => {
    Object.assign(env.$(id), props);
    env.$(id).dispatch(type);
    await flush();
  };
  env.status = () => env.$("statusMsg").textContent;
  return env;
};

const percent = (env) => G.VolumeBooster.sliderPositionToPercent(env.$("volumeSlider").value);
const position = (value) => String(G.VolumeBooster.percentToSliderPosition(value));
const boosterOn = { [K.VOLUME_BOOSTER_ENABLED]: true, [K.VOLUME_BOOSTER_LAST_GAIN]: 150 };

describe("a failed save of a popup setting", () => {
  it("returns the loupe size to the saved one", async () => {
    const env = await open({ stored: { [K.LOUPE_SIZE]: 200 } });
    const before = env.$("loupeSizeSlider").value;
    await env.change("loupeSizeSlider", { value: "300" });
    assert.deepEqual([env.status(), env.$("loupeSizeSlider").value], ["applyError", before]);
  });

  it("returns the # option to the saved one", async () => {
    const env = await open();
    await env.change("hexHashCheck", { checked: false });
    assert.deepEqual([env.status(), env.$("hexHashCheck").checked], ["applyError", true]);
  });

  it("returns the copy format to the saved one", async () => {
    const env = await open();
    const { hex, rgb } = env.popup.radios;
    rgb.checked = true;
    hex.checked = false;
    rgb.dispatch("change");
    await flush();
    assert.deepEqual([env.status(), hex.checked, rgb.checked], ["applyError", true, false]);
  });

  it("only reports on Chrome, where the sound changes apart from the save", async () => {
    const env = await open({ stored: boosterOn });
    await env.change("volumeSlider", { value: position(200) });
    assert.deepEqual([env.status(), percent(env)], ["applyError", 200]);
  });

  it("returns the volume to the saved one on Firefox", async () => {
    const env = await open({ gecko: true, stored: boosterOn });
    await env.change("volumeSlider", { value: position(200) });
    assert.deepEqual([env.status(), percent(env)], ["applyError", 150]);
  });

  it("keeps the slider while it is being dragged", async () => {
    const env = await open({ gecko: true, stored: boosterOn });
    await env.change("volumeSlider", { value: position(200) }, "input");
    await new Promise((resolve) => setTimeout(resolve, 150));
    await flush();
    assert.deepEqual([env.saves.length, env.status(), percent(env)], [1, "", 200]);
  });

  it("does not undo a later operation", async () => {
    const env = await open({ gecko: true, stored: boosterOn });
    let reject;
    env.fail = () => new Promise((resolve) => { reject = () => resolve({ ok: false }); });
    await env.change("volumeSlider", { value: position(200) });
    const first = reject;
    env.fail = false;
    await env.change("volumeSlider", { value: position(250) });
    first();
    await flush();
    assert.deepEqual([env.status(), percent(env)], ["", 250]);
  });

  it("shows the booster as on again when turning it off cannot be saved", async () => {
    const env = await open({ stored: boosterOn });
    await env.change("volumeBoosterToggle", { checked: false });
    assert.deepEqual([env.status(), env.$("volumeBoosterToggle").checked, env.gains], ["applyError", true, []]);
  });

  it("releases the tab once when turning the booster on cannot be saved", async () => {
    const env = await open({ stored: { [K.VOLUME_BOOSTER_LAST_GAIN]: 150 } });
    await env.change("volumeBoosterToggle", { checked: true });
    assert.deepEqual([env.status(), env.$("volumeBoosterToggle").checked], ["applyError", false]);
    assert.deepEqual(env.gains.map((g) => [g.gain, g.antiClip, g.nightMode, g.bassCut, g.muted, g.eqEnabled]),
      [[150, false, false, false, false, false], [100, false, false, false, false, false]]);
  });

  it("reports a failed channel unblock", async () => {
    const env = await open({ stored: { [K.SEARCH_FIXER_BLOCKED_CHANNELS]: [{ key: "@a", name: "A" }] } });
    const remove = env.popup.document.querySelector(".blocked-remove");
    remove.dispatch("click");
    await flush();
    assert.equal(env.status(), "applyError");
  });
});

describe("the notice of a failed save", () => {
  it("is cleared once the same setting is saved", async () => {
    const env = await open();
    await env.change("hexHashCheck", { checked: false });
    env.fail = false;
    await env.change("hexHashCheck", { checked: false });
    assert.equal(env.status(), "");
    // 文の無い成功の帯（✓ だけ）を残さない。
    assert.equal(env.$("statusMsg").className, "footer-status");
  });

  it("stays while another setting is still unsaved", async () => {
    const env = await open();
    await env.change("hexHashCheck", { checked: false });
    await env.change("loupeSizeSlider", { value: "300" });
    env.fail = false;
    await env.change("hexHashCheck", { checked: false });
    assert.equal(env.status(), "applyError");
    await env.change("loupeSizeSlider", { value: "300" });
    assert.equal(env.status(), "");
  });

  it("stays when it also reports a failure that was not a popup save", async () => {
    const env = await open({ stored: { [K.SEARCH_FIXER_BLOCKED_CHANNELS]: [{ key: "@a", name: "A" }] } });
    await env.change("hexHashCheck", { checked: false });
    env.popup.document.querySelector(".blocked-remove").dispatch("click");
    await flush();
    env.fail = false;
    await env.change("hexHashCheck", { checked: false });
    assert.equal(env.status(), "applyError");
  });
});

describe("a volume drag on Firefox", () => {
  it("is not undone by an earlier failure that is still reading the saved value", async () => {
    const env = await open({ gecko: true, stored: boosterOn });
    const get = env.popup.chrome.storage.local.get;
    let release;
    env.popup.chrome.storage.local.get = () => new Promise((resolve) => { release = () => resolve(get()); });
    await env.change("volumeSlider", { value: position(200) });
    env.fail = false;
    await env.change("volumeSlider", { value: position(250) }, "input");
    release();
    await flush();
    assert.equal(percent(env), 250);
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  it("is still returned to the saved volume when its change cannot be saved", async () => {
    const env = await open({ gecko: true, stored: boosterOn });
    await env.change("volumeSlider", { value: position(200) }, "input");
    await env.change("volumeSlider", { value: position(200) });
    assert.deepEqual([env.status(), percent(env)], ["applyError", 150]);
  });
});

describe("the volume hint", () => {
  it("is not rewritten with the same text", async () => {
    const env = await open({ stored: boosterOn });
    env.fail = false;
    const hint = env.$("volumeHint");
    env.popup.chrome.tabs.query = async () => [];
    await env.change("volumeSlider", { value: position(200) });
    let writes = 0;
    const text = hint.textContent;
    Object.defineProperty(hint, "textContent", { configurable: true, get: () => text, set: () => { writes += 1; } });
    await env.change("volumeSlider", { value: position(250) });
    assert.deepEqual([text, writes], ["volumeErrorUnsupportedPage", 0]);
  });
});
