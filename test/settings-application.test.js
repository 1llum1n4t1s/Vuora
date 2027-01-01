"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const acorn = require("acorn");
const G = require("./_load-actions");
const { loadPopupFunctions } = require("./_popup-source");
const K = G.StorageKeys;
const read = (name) => fs.readFileSync(path.join(__dirname, "../src", name), "utf8");
const compiled = new Map();
const compile = (name) => {
  if (!compiled.has(name)) compiled.set(name, new vm.Script(read(name)));
  return compiled.get(name);
};
const copy = (value) => JSON.parse(JSON.stringify(value));
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };

const youtubeSender = { id: "test-extension", url: "https://www.youtube.com/watch?v=test", tab: { id: 1 }, frameId: 0 };

const host = async (initial = {}, firefox = false) => {
  const data = copy(initial);
  const listeners = [];
  let onMessage;
  const writes = [];
  const event = { addListener() {} };
  let beforeRead = async () => {};
  const context = vm.createContext({
    ...Object.fromEntries(["SettingsSchema", "StorageKeys", "Actions", "Offscreen", "SenderCheck",
      "SearchFixer", "InstagramCleaner", "TikTokCleaner", "XCleaner", "VolumeBooster", "VideoGamma",
      "VideoFill", "Loupe", "NotebookLm", "ExtensionPaths"].map((key) => [key, G[key]])),
    console, URL, TextEncoder, setTimeout: () => 1, clearTimeout() {}, crypto: { randomUUID: () => "test-device" },
    chrome: {
      ...(!firefox ? { offscreen: {}, tabCapture: {} } : {}),
      runtime: { id: "test-extension", getURL: (p) => `chrome-extension://test-extension/${p}`,
        onInstalled: event, onMessage: { addListener: (fn) => { onMessage = fn; } } },
      tabs: { onRemoved: event, onActivated: event },
      storage: {
        local: {
          async get(keys) {
            if (typeof keys === "string") keys = [keys];
            const snapshot = Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, copy(data[key])]));
            await beforeRead(keys);
            return snapshot;
          },
          async set(record) { writes.push(copy(record)); Object.assign(data, copy(record)); },
          async remove() {},
        },
        onChanged: { addListener: (fn) => listeners.push(fn) },
      },
    },
  });
  compile("shared/ui-localizer.js").runInContext(context);
  for (const file of ["actions-core.js", "actions-video.js", "actions-loupe.js", "actions-volume.js", "actions.js"]) {
    compile(`lib/${file}`).runInContext(context);
  }
  compile("lib/settings-backup.js").runInContext(context);
  compile("background/settings-sync.js").runInContext(context);
  compile("background/background.js").runInContext(context);
  vm.runInContext("notifyContentScripts = async () => {};", context);
  await settle();
  writes.length = 0;
  return { context, data, writes,
    message: (request, sender = { id: "test-extension", url: "chrome-extension://test-extension/src/popup/popup.html" }) =>
      new Promise((resolve) => onMessage(request, sender, resolve)),
    run: (code) => vm.runInContext(code, context),
    readHook: (fn) => { beforeRead = fn; },
    emit: (changes, area = "local") => listeners.forEach((fn) => fn(changes, area)),
  };
};

describe("handleApplySettings", () => {
  describe("the sync generation check", () => {
    it("a save made against the current generation writes only its patch", async () => {
      const h = await host({ [K.SETTINGS_SYNC_APPLIED]: "remote", searchFixerEnabled: true });

      await h.run('handleApplySettings({amazonDeliveryTotalEnabled:true}, "remote")');

      assert.deepStrictEqual(h.writes, [{ amazonDeliveryTotalEnabled: true }]);
    });

    it("the queue keeps working after a rejected save", async () => {
      const h = await host({ [K.SETTINGS_SYNC_APPLIED]: "remote" });
      await assert.rejects(h.run("handleApplySettings({searchFixerEnabled:false}, null)"), /stale-settings/);

      await h.run('handleApplySettings({amazonDeliveryTotalEnabled:true}, "remote")');

      assert.equal(h.data.amazonDeliveryTotalEnabled, true);
    });

    const queued = async () => {
      const h = await host({ searchFixerEnabled: false });
      let release;
      let entered;
      const started = new Promise((resolve) => { entered = resolve; });
      h.readHook(async () => { entered(); await new Promise((resolve) => { release = resolve; }); });
      const apply = h.run("handleApplySettings({searchFixerEnabled:true}, null)");
      await started;

      const remote = h.run(`globalThis.enqueueSettingsWrite(() => chrome.storage.local.set({
        searchFixerEnabled:false, [StorageKeys.SETTINGS_SYNC_APPLIED]:"new"}))`);
      const writesBefore = h.writes.length;
      release();
      await Promise.all([apply, remote]);
      return { h, writesBefore };
    };

    it("a sync write queued during the generation check waits for the save and is applied last", async () => {
      const { h, writesBefore } = await queued();

      assert.deepStrictEqual(
        { writesBefore, enabled: h.data.searchFixerEnabled, generation: h.data[K.SETTINGS_SYNC_APPLIED] },
        { writesBefore: 0, enabled: false, generation: "new" },
      );
    });
  });

  describe("partial merges", () => {
    for (const [name, spec, key] of [["SearchFixer", G.SearchFixer, K.SEARCH_FIXER_FEATURES],
      ["InstagramCleaner", G.InstagramCleaner, K.INSTAGRAM_CLEANER_FEATURES],
      ["TikTokCleaner", G.TikTokCleaner, K.TIKTOK_CLEANER_FEATURES], ["XCleaner", G.XCleaner, K.X_CLEANER_FEATURES]]) {
      it(`${name}: a single sub-feature is merged and nothing else is written`, async () => {
        const [a, b] = Object.keys(spec.DEFAULT_FEATURES);
        const h = await host({ [key]: { [a]: false, [b]: true }, videoGammaValue: 1.7 });

        await h.run(`handleApplySettings(${JSON.stringify({ [key]: { [a]: true } })}, null)`);

        assert.deepStrictEqual({ merged: [h.data[key][a], h.data[key][b]], gamma: h.data.videoGammaValue, written: Object.keys(h.writes[0]) },
          { merged: [true, true], gamma: 1.7, written: [key] });
      });
    }

    describe("Wikipedia", () => {
      const stored = { wikipediaEnabled: false, wikipediaFeatures: { imageViewer: false, linkPreview: true },
        wikipediaAppearance: { theme: "dark", font: "serif", fontSize: 20, contentWidth: 1000 } };

      it("a partial appearance keeps the other appearance fields", async () => {
        const h = await host(stored);

        await h.run("handleApplySettings({wikipediaAppearance:{fontSize:22,lineHeight:1.55}}, null)");

        assert.deepEqual(h.data.wikipediaAppearance,
          { ...G.WikipediaReader.DEFAULT_APPEARANCE, theme: "dark", font: "serif", fontSize: 22, contentWidth: 1000, lineHeight: 1.55 });
      });

      it("a partial appearance writes only the appearance key", async () => {
        const h = await host(stored);

        await h.run("handleApplySettings({wikipediaAppearance:{fontSize:22}}, null)");

        assert.deepStrictEqual(h.writes, [{ wikipediaAppearance: h.data.wikipediaAppearance }]);
      });

      it("a partial appearance keeps the master toggle", async () => {
        const h = await host(stored);

        await h.run("handleApplySettings({wikipediaAppearance:{fontSize:22}}, null)");

        assert.equal(h.data.wikipediaEnabled, false);
      });

      it("a partial feature change keeps the other features", async () => {
        const h = await host(stored);

        await h.run("handleApplySettings({wikipediaFeatures:{linkPreview:false}}, null)");

        assert.deepStrictEqual({ imageViewer: h.data.wikipediaFeatures.imageViewer, linkPreview: h.data.wikipediaFeatures.linkPreview },
          { imageViewer: false, linkPreview: false });
      });

      describe("the newer appearance fields", () => {
        const appearance = { ...G.WikipediaReader.DEFAULT_APPEARANCE, font: "line-seed-jp", fontSize: 19, contentWidth: 973 };
        const apply = async () => {
          const h = await host({ wikipediaAppearance: appearance });
          await h.run('handleApplySettings({wikipediaAppearance:{headingFont:"serif",linkStyle:"underline",coverImage:"show",borderRadius:"square",articleStyle:"pictures"}}, null)');
          return h;
        };

        it("keep the body font and dimensions", async () => {
          assert.deepStrictEqual((await apply()).data.wikipediaAppearance, { ...appearance, headingFont: "serif", linkStyle: "underline",
            coverImage: "show", borderRadius: "square", articleStyle: "pictures" });
        });

        it("write only the appearance key", async () => {
          assert.deepStrictEqual(Object.keys((await apply()).writes[0]), ["wikipediaAppearance"]);
        });
      });
    });
  });
});

describe("handleApplySettings when a dependency fails or is called twice", () => {
  const countNotifications = (h) => h.run("globalThis.notified = 0; notifyContentScripts = async () => { notified++; };");
  const failWrites = (h) => { h.context.chrome.storage.local.set = async () => { throw new Error("quota exceeded"); }; };

  it("the storage write fails and no content script is notified", async () => {
    const h = await host();
    countNotifications(h);
    failWrites(h);

    await assert.rejects(h.run("handleApplySettings({searchFixerEnabled:true}, null)"), /quota exceeded/);

    assert.equal(h.context.notified, 0);
  });

  it("the notification fails after the value was stored", async () => {
    const h = await host();
    h.run("notifyContentScripts = async () => { throw new Error('no tab'); };");

    await assert.rejects(h.run("handleApplySettings({searchFixerEnabled:true}, null)"), /no tab/);

    assert.equal(h.data.searchFixerEnabled, true);
  });

  it("the queue keeps working after a failed notification", async () => {
    const h = await host();
    h.run("notifyContentScripts = async () => { throw new Error('no tab'); };");
    await assert.rejects(h.run("handleApplySettings({searchFixerEnabled:true}, null)"), /no tab/);
    countNotifications(h);

    await h.run("handleApplySettings({amazonDeliveryTotalEnabled:true}, null)");

    assert.equal(h.context.notified, 1);
  });

  it("the same save sent twice writes the same value twice", async () => {
    const h = await host();

    await Promise.all([h.run("handleApplySettings({searchFixerEnabled:true}, null)"),
      h.run("handleApplySettings({searchFixerEnabled:true}, null)")]);

    assert.deepStrictEqual(h.writes, [{ searchFixerEnabled: true }, { searchFixerEnabled: true }]);
  });

  it("a save without a payload writes nothing but still notifies", async () => {
    const h = await host();
    countNotifications(h);

    await h.run("handleApplySettings(undefined, null)");

    assert.deepStrictEqual(h.writes, [{}]);
    assert.equal(h.context.notified, 1);
  });

  it("a field that is not in the settings schema is ignored", async () => {
    const h = await host({ searchFixerEnabled: false });

    await h.run("handleApplySettings({unknownSetting:true}, null)");

    assert.deepStrictEqual(h.writes, [{}]);
    assert.equal(h.data.unknownSetting, undefined);
  });
});

describe("volume settings changes", () => {
  const boosting = async (firefox = false) => {
    const h = await host({ [K.VOLUME_BOOSTER_ENABLED]: true, [K.VOLUME_BOOSTER_LAST_GAIN]: 160,
      [K.VOLUME_BOOSTER_MUTED_ENABLED]: true, [K.VOLUME_BOOSTER_EQ_ENABLED]: true,
      [K.VOLUME_BOOSTER_EQ_GAINS]: Array(10).fill(3), [K.VOLUME_BOOSTER_EQ_PREAMP]: -2 }, firefox);
    h.run("globalThis.calls = []; setVolumeBoosterGain = async (...args) => calls.push(args); boostedTabIds.add(10); boostedTabIds.add(20);");
    return h;
  };

  it("a change in the sync area is ignored", async () => {
    const h = await boosting();

    h.emit({ [K.VOLUME_BOOSTER_MUTED_ENABLED]: { newValue: true } }, "sync"); await settle();

    assert.equal(h.context.calls.length, 0);
  });

  for (const key of [K.VOLUME_BOOSTER_LAST_GAIN, K.VOLUME_BOOSTER_MUTED_ENABLED, K.VOLUME_BOOSTER_EQ_GAINS]) {
    it(`${key} reapplies the settings to every boosted tab`, async () => {
      const h = await boosting();

      h.emit({ [key]: { newValue: h.data[key] }, [K.SETTINGS_SYNC_APPLIED]: { newValue: "remote" } }); await settle();

      assert.deepEqual(copy(h.context.calls),
        [10, 20].map((id) => [id, 160, false, false, false, true, true, Array(10).fill(3), -2, true]));
    });
  }

  it("an unrelated key neither reapplies nor releases", async () => {
    const h = await boosting();
    h.run("releaseAllVolumeBoosterTabs = () => calls.push('release');");

    h.emit({ loupeEnabled: { newValue: true } }); await settle();

    assert.equal(h.context.calls.length, 0);
  });

  it("turning the master on reapplies the settings to every boosted tab", async () => {
    const h = await boosting();

    h.emit({ [K.VOLUME_BOOSTER_ENABLED]: { newValue: true } }); await settle();

    assert.deepEqual(copy(h.context.calls).map(([tabId]) => tabId), [10, 20]);
  });

  it("a reapply that fails for one tab does not stop the others", async () => {
    const h = await boosting();
    h.run("globalThis.tried = []; autoApplyVolumeBooster = async (tabId) => { tried.push(tabId); throw new Error('tab gone'); };");

    h.emit({ [K.VOLUME_BOOSTER_LAST_GAIN]: { newValue: 160 } }); await settle();

    assert.deepEqual(copy(h.context.tried), [10, 20]);
  });

  it("a volume key change drops the cached settings and advances the cache sequence", async () => {
    const h = await boosting();
    h.run("boostedTabIds.clear(); cachedVolumeSettings = { stale: true };");
    const before = h.run("cacheSeqId");

    h.emit({ [K.VOLUME_BOOSTER_LAST_GAIN]: { newValue: 160 } }); await settle();

    assert.equal(h.run("cachedVolumeSettings"), null);
    assert.equal(h.run("cacheSeqId"), before + 1);
  });

  it("an unrelated key keeps the cached settings", async () => {
    const h = await boosting();
    h.run("cachedVolumeSettings = { fresh: true };");

    h.emit({ loupeEnabled: { newValue: true } }); await settle();

    assert.deepEqual(copy(h.run("cachedVolumeSettings")), { fresh: true });
  });

  it("a volume key change on Firefox keeps the cached settings and reapplies nothing", async () => {
    const h = await boosting(true);
    h.run("cachedVolumeSettings = { fresh: true };");

    h.emit({ [K.VOLUME_BOOSTER_LAST_GAIN]: { newValue: 200 } }); await settle();

    assert.deepEqual(copy(h.run("cachedVolumeSettings")), { fresh: true });
    assert.equal(h.context.calls.length, 0);
  });

  it("turning the master off releases every tab on Chrome", async () => {
    const h = await host({});
    h.run("globalThis.calls = []; setVolumeBoosterGain = async () => calls.push('set'); releaseAllVolumeBoosterTabs = () => calls.push('release'); boostedTabIds.add(10);");

    h.emit({ [K.VOLUME_BOOSTER_ENABLED]: { newValue: false } }); await settle();

    assert.deepEqual(copy(h.context.calls), ["release"]);
  });

  it("turning the master off does not call the background volume code on Firefox", async () => {
    const h = await host({}, true);
    h.run("globalThis.calls = []; setVolumeBoosterGain = async () => calls.push('set'); releaseAllVolumeBoosterTabs = () => calls.push('release'); boostedTabIds.add(10);");

    h.emit({ [K.VOLUME_BOOSTER_ENABLED]: { newValue: false } }); await settle();

    assert.deepEqual(copy(h.context.calls), []);
  });

  it("an automatic reapply never requests a new capture when the stream is gone", async () => {
    const h = await host();
    h.run("ensureOffscreenDocument = async () => true; getVolumeBoosterGainDirect = async () => null;");
    h.context.chrome.tabCapture.getMediaStreamId = () => assert.fail("新規キャプチャは禁止");

    const res = await h.run("setVolumeBoosterGainImpl(10, 160, false, false, false, false, false, [], 0, 0, true)");

    assert.equal(res.error, "volume-stream-ended");
  });
});

describe("YouTube watch-page messages", () => {
  const player = (h, data) => h.message({ action: "APPLY_YOUTUBE_PLAYER_SETTINGS", data, syncGeneration: null }, youtubeSender);

  for (const [browser, firefox] of [["Chrome", false], ["Firefox", true]]) {
    describe(browser, () => {
      const open = () => host({ searchFixerEnabled: true, searchFixerFeatures: { hideComments: true, homeGrid: true } }, firefox);
      const feature = (h, key, value) => h.message({ action: "APPLY_YOUTUBE_WATCH_FEATURE", key, value, syncGeneration: null }, youtubeSender);

      const concurrent = async () => {
        const h = await open();
        const results = await Promise.all([feature(h, "playbackRate", true), feature(h, "playerVolume", true), feature(h, "hideComments", false)]);
        return { h, results };
      };

      it("concurrent feature buttons all succeed", async () => {
        assert.deepStrictEqual((await concurrent()).results.map((result) => result.ok), [true, true, true]);
      });

      it("concurrent feature buttons each keep their own value", async () => {
        const { playbackRate, playerVolume, hideComments } = (await concurrent()).h.data.searchFixerFeatures;

        assert.deepStrictEqual({ playbackRate, playerVolume, hideComments }, { playbackRate: true, playerVolume: true, hideComments: false });
      });

      it("a feature button leaves the other features alone", async () => {
        const h = await open();

        await feature(h, "playbackRate", true);

        assert.equal(h.data.searchFixerFeatures.homeGrid, true);
      });

      const twoSaves = async () => {
        const h = await open();
        const first = await player(h, { rate: { values: { 0: 1.35 }, enabled: { 0: true } } });
        const second = await player(h, { rate: { enabled: { 0: false } }, volume: { hideSlider: true } });
        return { h, results: [first.ok, second.ok] };
      };

      it("two player saves both succeed", async () => {
        assert.deepStrictEqual((await twoSaves()).results, [true, true]);
      });

      it("two player saves merge their partial data", async () => {
        const { rate, volume } = (await twoSaves()).h.data.youtubePlayerSettings;

        assert.deepStrictEqual({ value: rate.values[0], enabled: rate.enabled[0], hideSlider: volume.hideSlider },
          { value: 1.35, enabled: false, hideSlider: true });
      });
    });
  }

  describe("validation", () => {
    const open = () => host({ searchFixerEnabled: true, [K.SETTINGS_SYNC_APPLIED]: "current" });
    const request = { action: "APPLY_YOUTUBE_WATCH_FEATURE", key: "hideComments", value: true, syncGeneration: "current" };

    for (const [name, sender] of [["a missing sender", {}], ["another extension", { ...youtubeSender, id: "other" }],
      ["a page outside YouTube", { ...youtubeSender, url: "https://example.com/watch" }]]) {
      it(`a feature request from ${name}`, async () => {
        const h = await open();

        assert.equal((await h.message(request, sender)).error, "sender-rejected");
      });

      it(`a player settings request from ${name}`, async () => {
        const h = await open();

        assert.equal((await h.message({ action: "APPLY_YOUTUBE_PLAYER_SETTINGS", data: {}, syncGeneration: "current" }, sender)).error, "sender-rejected");
      });
    }

    for (const [name, patch] of [["a feature outside the watch page set", { key: "homeGrid" }], ["an unknown feature", { key: "unknown" }],
      ["a string instead of a boolean", { value: "true" }]]) {
      it(name, async () => {
        const h = await open();

        assert.equal((await h.message({ ...request, ...patch }, youtubeSender)).error, "invalid-feature");
      });
    }

    it("an older sync generation", async () => {
      const h = await open();

      assert.equal((await h.message({ ...request, syncGeneration: null }, youtubeSender)).error, "stale-settings");
    });

    it("an older sync generation writes nothing", async () => {
      const h = await open();

      await h.message({ ...request, syncGeneration: null }, youtubeSender);

      assert.equal(h.writes.length, 0);
    });

    it("a feature request while the YouTube master is off", async () => {
      const h = await open();
      h.data.searchFixerEnabled = false;

      assert.equal((await h.message(request, youtubeSender)).error, "feature-disabled");
    });

    it("a feature request while the YouTube master is off writes nothing", async () => {
      const h = await open();
      h.data.searchFixerEnabled = false;

      await h.message(request, youtubeSender);

      assert.equal(h.writes.length, 0);
    });

    describe("a player settings request while the YouTube master is off", () => {
      const send = async () => {
        const h = await open();
        h.data.searchFixerEnabled = false;
        const result = await h.message({ action: "APPLY_YOUTUBE_PLAYER_SETTINGS", data: { volume: { hideSlider: true } }, syncGeneration: "current" }, youtubeSender);
        return { h, result };
      };

      it("is refused", async () => {
        assert.equal((await send()).result.error, "feature-disabled");
      });

      it("writes nothing", async () => {
        assert.equal((await send()).h.writes.length, 0);
      });
    });
  });
});

describe("importing a settings file", () => {
  const file = (settings) => JSON.stringify({ format: "vuora-settings", version: 1, settings });
  const valid = file({ searchFixerEnabled: true, volumeBoosterLastGain: 150 });

  for (const [browser, firefox] of [["Chrome", false], ["Firefox", true]]) {
    describe(browser, () => {
      const open = () => host({ settingsSyncEnabled: true, notebookLmAccountIndex: 2, searchFixerEnabled: false }, firefox);
      const importing = (h, data, sender) => (sender === undefined
        ? h.message({ action: G.Actions.IMPORT_SETTINGS, data })
        : h.message({ action: G.Actions.IMPORT_SETTINGS, data }, sender));

      const negative = file({ searchFixerEnabled: true, colorPickerHistory: [{ hex: "#123456", ts: -1 }] });

      for (const [name, data, sender] of [
        ["a request from an unauthorized sender", valid, {}],
        ["a value outside its range (re-validated in the background)", valid.replace("150", "999"), undefined],
        ["a history timestamp that is negative", negative, undefined],
      ]) {
        it(`${name} is refused`, async () => {
          const h = await open();

          assert.equal((await importing(h, data, sender)).ok, false);
        });

        it(`${name} writes nothing`, async () => {
          const h = await open();

          await importing(h, data, sender);

          assert.equal(h.writes.length, 0);
        });
      }

      it("a valid file is accepted", async () => {
        const h = await open();

        assert.equal((await importing(h, valid)).ok, true);
      });

      it("a valid file is saved in one write", async () => {
        const h = await open();

        await importing(h, valid);

        assert.equal(h.writes.length, 1);
      });

      it("a valid file's values are stored", async () => {
        const h = await open();

        await importing(h, valid);

        assert.deepStrictEqual({ searchFixerEnabled: h.data.searchFixerEnabled, volumeBoosterLastGain: h.data.volumeBoosterLastGain },
          { searchFixerEnabled: true, volumeBoosterLastGain: 150 });
      });

      it("the sync flag and the account index are kept", async () => {
        const h = await open();

        await importing(h, valid);

        assert.deepStrictEqual({ settingsSyncEnabled: h.data.settingsSyncEnabled, notebookLmAccountIndex: h.data.notebookLmAccountIndex },
          { settingsSyncEnabled: true, notebookLmAccountIndex: 2 });
      });

      it("an open popup's saves are rejected after the import", async () => {
        const h = await open();
        await importing(h, valid);

        await assert.rejects(h.run("handleApplySettings({searchFixerEnabled:false}, null)"), /stale-settings/);
      });
    });
  }

  const addColor = async () => {
    const h = await host({ colorPickerHistory: [{ hex: "#123456", ts: 8640000000000001 }] });
    const result = await h.message({ action: "UPDATE_COLOR_HISTORY", operation: "add", hex: "#abcdef", ts: 1234 });
    return { h, result };
  };

  it("adding a color to a legacy history succeeds", async () => {
    assert.equal((await addColor()).result.ok, true);
  });

  it("a legacy history timestamp out of the Date range round-trips after adding a color", async () => {
    const { h } = await addColor();

    const roundTrip = copy(h.run("SettingsBackup.parse(SettingsBackup.stringify(" + JSON.stringify(h.data) + ', "test"))'));
    assert.deepEqual(roundTrip.colorPickerHistory, [{ hex: "#abcdef", ts: 1234 }, { hex: "#123456", ts: 8640000000000001 }]);
  });
});

describe("popup controls", () => {
  const popupStatements = (() => {
    const source = read("popup/popup.js");
    const found = { listeners: [], binds: [], featureMaps: [] };
    const controlNames = () => new Set(MASTERS.map(([name]) => name));
    const walk = (node, masters) => {
      if (!node || typeof node.type !== "string") return;
      const call = node.type === "ExpressionStatement" && node.expression.type === "CallExpression" ? node.expression : null;
      if (call?.callee.type === "MemberExpression" && call.callee.property.name === "addEventListener" && masters.has(call.callee.object.name)) {
        found.listeners.push(source.slice(node.start, node.end));
      } else if (call?.callee.name === "bindFeatureInputs") {
        found.binds.push(source.slice(node.start, node.end));
      } else if (node.type === "VariableDeclarator" && /[Ff]eatureInputs$/.test(node.id.name) && node.init?.callee?.name === "Map") {
        found.featureMaps.push(node.id.name);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach((child) => walk(child, masters));
        else if (value && typeof value === "object") walk(value, masters);
      }
    };
    let parsed = false;
    return () => {
      if (!parsed) walk(acorn.parse(source, { ecmaVersion: "latest", sourceType: "script" }), controlNames());
      parsed = true;
      return found;
    };
  })();
  const FEATURE_MAP_FIELDS = {
    featureInputs: "searchFixerFeatures", igFeatureInputs: "instagramCleanerFeatures",
    ttFeatureInputs: "tiktokCleanerFeatures", xFeatureInputs: "xCleanerFeatures",
  };
  const MASTERS = [
    ["$searchFixerToggle", "searchFixerEnabled"], ["$amazonDeliveryToggle", "amazonDeliveryTotalEnabled"],
    ["$amazonRankingJumpToggle", "amazonRankingJumpEnabled"], ["$amazonMerchantInfoToggle", "amazonMerchantInfoEnabled"],
    ["$googlePhotosCleanupToggle", "googlePhotosCleanupEnabled"],
    ["$instagramCleanerToggle", "instagramCleanerEnabled"], ["$tiktokCleanerToggle", "tiktokCleanerEnabled"],
    ["$xCleanerToggle", "xCleanerEnabled"], ["$videoGammaToggle", "videoGammaEnabled"],
    ["$videoFillToggle", "videoFillEnabled"], ["$videoCropToggle", "videoCropEnabled"], ["$videoToolsToggle", "videoToolsEnabled"], ["$videoRotateToggle", "videoRotateEnabled"],
    ["$imageGammaToggle", "imageGammaEnabled"], ["$imageRotateToggle", "imageRotateEnabled"], ["$loupeToggle", "loupeEnabled"],
    ["$videoFillTargetSelect", "videoFillTarget"],
    ["$gridItemsSelect", "searchFixerGridItems"],
  ];

  const bind = async () => {
    const controls = new Map();
    const control = (name) => {
      if (!controls.has(name)) controls.set(name, { checked: true, value: "1.2", handlers: {},
        addEventListener(event, fn) { this.handlers[event] = fn; } });
      return controls.get(name);
    };
    const sent = [];
    const context = loadPopupFunctions(["apply", "bindFeatureInputs"], {
      StorageKeys: K, Actions: G.Actions, SearchFixer: G.SearchFixer,
      VideoFill: G.VideoFill,
      stored: { [K.SETTINGS_SYNC_APPLIED]: "opened-at" }, applySeq: 0, applyErrorSeq: 0,
      settingOperations: new Map(), settingNotifications: new Map(), pendingSettingsOperations: new Set(),
      chrome: { runtime: { async sendMessage(message) { sent.push(copy(message)); return { ok: true }; } } },
      videoFillMode: "stretch",
      setTimeout() {}, buildOkMessage() {}, showStatus() {},
    });
    const { listeners, binds, featureMaps } = popupStatements();
    const bindings = [...listeners, ...binds].join("\n");
    for (const name of new Set(bindings.match(/\$\w+/g))) context[name] = control(name);
    for (const name of new Set(bindings.match(/update\w+/g))) context[name] = () => {};
    context.guideToFeatures = () => {};
    for (const name of featureMaps) {
      context[name] = new Map([["one", control(name + "1")], ["two", control(name + "2")]]);
    }
    vm.runInContext(bindings, context);
    return { control, sent, context, featureMaps };
  };

  it("every feature input map is covered by this test", async () => {
    const { featureMaps } = await bind();

    assert.deepEqual([...featureMaps].sort(), Object.keys(FEATURE_MAP_FIELDS).sort());
  });

  for (const [name, field] of MASTERS) {
    it(`${name} saves only ${field} with the generation read at open time`, async () => {
      const { control, sent } = await bind();

      await control(name).handlers.change();

      assert.deepStrictEqual({ keys: Object.keys(sent.at(-1).data), syncGeneration: sent.at(-1).syncGeneration },
        { keys: [field], syncGeneration: "opened-at" });
    });
  }

  for (const [map, field] of Object.entries(FEATURE_MAP_FIELDS)) {
    for (const [key, checked] of [["one", true], ["two", false]]) {
      it(`${map} sub-feature ${key} saves one flag in ${field}`, async () => {
        const { sent, context } = await bind();
        const input = context[map].get(key);
        input.checked = checked;

        await input.handlers.change();

        assert.deepStrictEqual(sent.map(({ data, syncGeneration }) => ({ data, syncGeneration })),
          [{ data: { [field]: { [key]: checked } }, syncGeneration: "opened-at" }]);
      });
    }
  }
});
