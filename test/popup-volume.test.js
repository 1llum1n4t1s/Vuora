"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const G = require("./_load-actions");
const { loadPopupFunctions } = require("./_popup-source");
const { runPopup } = require("./_popup-ui-env");
const K = G.StorageKeys;
const copy = (value) => JSON.parse(JSON.stringify(value));

describe("formatVolumeError", () => {
  const setup = () => {
    const warnings = [];
    const context = loadPopupFunctions(["formatVolumeError", "i18n"], {
      chrome: { i18n: { getMessage: (key) => key } },
      console: { warn: (...args) => warnings.push(args) },
    });
    return { context, warnings };
  };

  it("no error", () => {
    assert.equal(setup().context.formatVolumeError(undefined), "volumeErrorUnsupportedPage");
  });

  it("an empty string", () => {
    assert.equal(setup().context.formatVolumeError(""), "volumeErrorUnsupportedPage");
  });

  it("an invalid tab id code", () => {
    assert.equal(setup().context.formatVolumeError("invalid-tab-id"), "volumeErrorInvalidTab");
  });

  it("an unavailable offscreen document code", () => {
    assert.equal(setup().context.formatVolumeError("offscreen-unavailable"), "volumeErrorOffscreenUnavailable");
  });

  it("an invalid stream id code", () => {
    assert.equal(setup().context.formatVolumeError("invalid-stream-id"), "volumeErrorInvalidStream");
  });

  for (const text of ["No tab with id: 12", "Cannot find the tab", "The tab was not found", "Invalid tab"]) {
    it(`a closed tab message (${text})`, () => {
      assert.equal(setup().context.formatVolumeError(text), "volumeErrorTabClosed");
    });
  }

  for (const text of ["Tab capture not granted", "Extension has not been invoked: user gesture required"]) {
    it(`a missing gesture message (${text})`, () => {
      assert.equal(setup().context.formatVolumeError(text), "volumeErrorUserGesture");
    });
  }

  for (const text of ["Cannot capture a tab with this URL", "Cannot access chrome://extensions", "edge://settings is blocked"]) {
    it(`an unsupported page message (${text})`, () => {
      assert.equal(setup().context.formatVolumeError(text), "volumeErrorUnsupportedPage");
    });
  }

  it("a tab that another capture already holds", () => {
    assert.equal(setup().context.formatVolumeError("Cannot capture a tab with an active stream."), "volumeErrorInvalidStream");
  });

  it("a tab closed while the booster was starting", () => {
    assert.equal(setup().context.formatVolumeError("tab-closed-during-init"), "volumeErrorTabClosed");
  });

  it("a number zero is treated as no error", () => {
    assert.equal(setup().context.formatVolumeError(0), "volumeErrorUnsupportedPage");
  });

  it("a code inside a longer text", () => {
    assert.equal(setup().context.formatVolumeError("failed: offscreen-unavailable (retry)"), "volumeErrorOffscreenUnavailable");
  });

  it("a permission message", () => {
    assert.equal(setup().context.formatVolumeError("Permission denied"), "volumeErrorPermission");
  });

  it("an Error object is read through its message text", () => {
    assert.equal(setup().context.formatVolumeError(new Error("invalid-stream-id")), "volumeErrorInvalidStream");
  });

  it("an unknown message hides the raw text and logs it", () => {
    const { context, warnings } = setup();

    assert.equal(context.formatVolumeError("internal detail 42"), "volumeErrorUnknown");
    assert.deepEqual(warnings, [["[Vuora popup] Unknown volume error:", "internal detail 42"]]);
  });
});

describe("updateMuteBtnVisual", () => {
  const setup = ({ muted, messages = (key) => key, icon } = {}) => {
    const attributes = new Map();
    const button = { setAttribute: (name, value) => attributes.set(name, value) };
    const context = loadPopupFunctions(["updateMuteBtnVisual"], {
      $volumeMuteBtn: button, $volumeMuteIcon: icon, volumeMuted: muted, i18n: messages,
    });
    return { context, attributes, button };
  };
  const iconWith = (use) => ({ querySelector: (selector) => (selector === "use" ? use : null) });

  it("muted with an icon", () => {
    const hrefs = [];
    const { context, attributes } = setup({ muted: true, icon: iconWith({ setAttribute: (name, value) => hrefs.push([name, value]) }) });

    context.updateMuteBtnVisual();

    assert.deepEqual([...attributes], [["aria-pressed", "true"], ["aria-label", "volumeMuteAriaOn"], ["title", "volumeMuteTitleOn"]]);
    assert.deepEqual(hrefs, [["href", "#ic-mute"]]);
  });

  it("not muted with an icon", () => {
    const hrefs = [];
    const { context, attributes } = setup({ muted: false, icon: iconWith({ setAttribute: (name, value) => hrefs.push([name, value]) }) });

    context.updateMuteBtnVisual();

    assert.deepEqual([...attributes], [["aria-pressed", "false"], ["aria-label", "volumeMuteAriaOff"], ["title", "volumeMuteTitleOff"]]);
    assert.deepEqual(hrefs, [["href", "#ic-volume"]]);
  });

  it("messages missing from the locale keep the existing label and title", () => {
    const { context, attributes } = setup({ muted: true, messages: () => "" });

    context.updateMuteBtnVisual();

    assert.deepEqual([...attributes], [["aria-pressed", "true"]]);
  });

  it("no icon element", () => {
    const { context, attributes } = setup({ muted: true, icon: null });

    context.updateMuteBtnVisual();

    assert.equal(attributes.get("aria-pressed"), "true");
  });

  it("an icon without a use element", () => {
    const { context, attributes } = setup({ muted: true, icon: iconWith(null) });

    context.updateMuteBtnVisual();

    assert.equal(attributes.get("aria-pressed"), "true");
  });

  it("no mute button", () => {
    const context = loadPopupFunctions(["updateMuteBtnVisual"], { $volumeMuteBtn: null, volumeMuted: true, i18n: () => { throw new Error("unreachable"); } });

    assert.doesNotThrow(() => context.updateMuteBtnVisual());
  });
});

describe("pushVolumeNow", () => {
  const setup = ({ mes = false, master = true, connected = true, tab = { id: 7 }, send = async () => ({ ok: true }), save = async () => {} } = {}) => {
    const log = { saved: [], messages: [], hints: [], logged: [], tabLookups: 0 };
    const body = { isConnected: connected };
    const context = loadPopupFunctions(["pushVolumeNow", "savePopupSetting", "formatVolumeError", "i18n"], {
      settingOperations: new Map(), volumeDragging: false,
      restoreFailedSettings: async () => false, notifyApplyError() {}, resolveApplyError() {},
      StorageKeys: K, Actions: G.Actions, VolumeBooster: G.VolumeBooster, VOLUME_BOOSTER_VIA_MES: mes,
      document: { body },
      chrome: {
        i18n: { getMessage: (key) => key },
        runtime: { sendMessage: async (message) => { log.messages.push(copy(message)); return send(message, body); } },
      },
      $volumeBoosterToggle: { checked: master }, $volumeAntiClipToggle: { checked: true },
      $volumeNightModeToggle: { checked: false }, $volumeBassCutToggle: { checked: true },
      $volumeEqToggle: { checked: true }, volumeMuted: true,
      eqGains: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], eqPreamp: -2, eqPreset: "custom",
      savePopupStorage: async (record) => { log.saved.push(copy(record)); return save(); },
      logStorageError: (name) => (error) => log.logged.push([name, error.message]),
      setVolumeHint: (...args) => log.hints.push(args),
      getActiveHttpTab: async () => { log.tabLookups++; return tab; },
      console: { warn() {} },
    });
    return { context, log, body };
  };
  const settle = () => new Promise(setImmediate);

  it("the master toggle is off", async () => {
    const { context, log } = setup({ master: false });

    await context.pushVolumeNow(150);

    assert.deepEqual(log, { saved: [], messages: [], hints: [], logged: [], tabLookups: 0 });
  });

  it("the document is already detached", async () => {
    const { context, log } = setup({ connected: false });

    await context.pushVolumeNow(150);

    assert.deepEqual(log, { saved: [], messages: [], hints: [], logged: [], tabLookups: 0 });
  });

  it("an HTTP tab accepts the boost", async () => {
    const { context, log } = setup();

    await context.pushVolumeNow(150);

    assert.deepEqual(log.saved, [{
      [K.VOLUME_BOOSTER_LAST_GAIN]: 150, [K.VOLUME_BOOSTER_ANTI_CLIP_ENABLED]: true,
      [K.VOLUME_BOOSTER_NIGHT_MODE_ENABLED]: false, [K.VOLUME_BOOSTER_BASS_CUT_ENABLED]: true,
      [K.VOLUME_BOOSTER_MUTED_ENABLED]: true,
    }]);
    assert.deepEqual(log.messages, [{
      action: G.Actions.VOLUME_BOOSTER_SET_GAIN,
      data: { tabId: 7, gain: 150, antiClip: true, nightMode: false, bassCut: true, muted: true,
        eqEnabled: true, eqGains: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], eqPreamp: -2 },
    }]);
    assert.deepEqual(log.hints, [[""]]);
  });

  it("a gain above the maximum is clamped in both the record and the message", async () => {
    const { context, log } = setup();

    await context.pushVolumeNow(5000);

    assert.equal(log.saved[0][K.VOLUME_BOOSTER_LAST_GAIN], 300);
    assert.equal(log.messages[0].data.gain, 300);
  });

  it("a gain below the minimum is clamped in both the record and the message", async () => {
    const { context, log } = setup();

    await context.pushVolumeNow(-50);

    assert.deepEqual([log.saved[0][K.VOLUME_BOOSTER_LAST_GAIN], log.messages[0].data.gain], [G.VolumeBooster.MIN, G.VolumeBooster.MIN]);
  });

  it("two pushes in a row save and send each time", async () => {
    const { context, log } = setup();

    await context.pushVolumeNow(150);
    await context.pushVolumeNow(200);

    assert.deepEqual([log.saved.map((r) => r[K.VOLUME_BOOSTER_LAST_GAIN]), log.messages.map((m) => m.data.gain), log.hints], [[150, 200], [150, 200], [[""], [""]]]);
  });

  it("the Firefox path logs a failed record write and still clears the hint", async () => {
    const { context, log } = setup({ mes: true, save: async () => { throw new Error("quota"); } });

    await context.pushVolumeNow(150);
    await settle();

    assert.deepEqual([log.logged, log.messages, log.hints], [[["volume-pushVolumeNow", "quota"]], [], [[""]]]);
  });

  it("the Firefox path saves the equalizer too and sends no message", async () => {
    const { context, log } = setup({ mes: true });

    await context.pushVolumeNow(150);

    assert.deepEqual(log.saved, [{
      [K.VOLUME_BOOSTER_LAST_GAIN]: 150, [K.VOLUME_BOOSTER_ANTI_CLIP_ENABLED]: true,
      [K.VOLUME_BOOSTER_NIGHT_MODE_ENABLED]: false, [K.VOLUME_BOOSTER_BASS_CUT_ENABLED]: true,
      [K.VOLUME_BOOSTER_MUTED_ENABLED]: true, [K.VOLUME_BOOSTER_EQ_ENABLED]: true,
      [K.VOLUME_BOOSTER_EQ_GAINS]: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [K.VOLUME_BOOSTER_EQ_PREAMP]: -2,
      [K.VOLUME_BOOSTER_EQ_PRESET]: "custom",
    }]);
    assert.deepEqual(log.messages, []);
    assert.equal(log.tabLookups, 0);
    assert.deepEqual(log.hints, [[""]]);
  });

  it("a failed record write is logged and does not stop the boost", async () => {
    const { context, log } = setup({ save: async () => { throw new Error("quota"); } });

    await context.pushVolumeNow(150);
    await settle();

    assert.deepEqual(log.logged, [["volume-pushVolumeNow", "quota"]]);
    assert.equal(log.messages.length, 1);
  });

  it("no usable tab", async () => {
    const { context, log } = setup({ tab: null });

    await context.pushVolumeNow(150);

    assert.deepEqual(log.messages, []);
    assert.deepEqual(log.hints, [["volumeErrorUnsupportedPage", true]]);
  });

  it("the document is detached while looking up the tab", async () => {
    const { context, log, body } = setup();
    const lookup = context.getActiveHttpTab;
    context.getActiveHttpTab = async () => { body.isConnected = false; return lookup(); };

    await context.pushVolumeNow(150);

    assert.deepEqual(log.messages, []);
    assert.deepEqual(log.hints, []);
  });

  it("background reports a known error", async () => {
    const { context, log } = setup({ send: async () => ({ ok: false, error: "invalid-tab-id" }) });

    await context.pushVolumeNow(150);

    assert.deepEqual(log.hints, [["volumeErrorInvalidTab", true]]);
  });

  it("background answers without a body", async () => {
    const { context, log } = setup({ send: async () => undefined });

    await context.pushVolumeNow(150);

    assert.deepEqual(log.hints, [["volumeErrorUnsupportedPage", true]]);
  });

  it("the message cannot be delivered", async () => {
    const { context, log } = setup({ send: async () => { throw new Error("no receiver"); } });

    await context.pushVolumeNow(150);

    assert.deepEqual(log.hints, [["volumeErrorCommunication", true]]);
  });

  it("the document is detached while waiting for a successful answer", async () => {
    const { context, log } = setup({ send: async (message, body) => { body.isConnected = false; return { ok: true }; } });

    await context.pushVolumeNow(150);

    assert.deepEqual(log.hints, []);
  });

  it("the document is detached while waiting for a failed delivery", async () => {
    const { context, log } = setup({ send: async (message, body) => { body.isConnected = false; throw new Error("closed"); } });

    await context.pushVolumeNow(150);

    assert.deepEqual(log.hints, []);
  });
});

describe("the booster controls in the whole popup", () => {
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
  const open = async (stored) => {
    const popup = await runPopup({
      stored: { [K.VOLUME_BOOSTER_ENABLED]: true, ...stored },
      tabs: [{ id: 7, url: "https://example.com/" }],
    });
    await flush();
    const $ = (id) => popup.document.getElementById(id);
    const sent = () => popup.log.messages.filter((m) => m.action === G.Actions.VOLUME_BOOSTER_SET_GAIN).map((m) => m.data.gain);
    return { $, sent };
  };
  const limit = (button) => [button.disabled === true, button.getAttribute("aria-disabled")];

  it("an odd percent above 100 survives a sub toggle and the minus button", async () => {
    const env = await open({ [K.VOLUME_BOOSTER_LAST_GAIN]: 95 });

    env.$("volumeUpBtn").click();
    await flush();
    env.$("volumeNightModeToggle").checked = true;
    env.$("volumeNightModeToggle").dispatch("change");
    await flush();
    env.$("volumeDownBtn").click();
    await flush();

    assert.deepEqual(env.sent(), [105, 105, 95]);
  });

  it("the button at the limit stays focusable, only marked aria-disabled, and sends nothing", async () => {
    const env = await open({ [K.VOLUME_BOOSTER_LAST_GAIN]: G.VolumeBooster.MAX });

    env.$("volumeUpBtn").click();
    await flush();

    assert.deepEqual([limit(env.$("volumeUpBtn")), limit(env.$("volumeDownBtn")), env.sent()], [[false, "true"], [false, null], []]);
  });

  it("the buttons are really disabled while the booster is off", async () => {
    const env = await open({ [K.VOLUME_BOOSTER_ENABLED]: false, [K.VOLUME_BOOSTER_LAST_GAIN]: G.VolumeBooster.MAX });

    assert.deepEqual([limit(env.$("volumeUpBtn")), limit(env.$("volumeDownBtn"))], [[true, null], [true, null]]);
  });
});
