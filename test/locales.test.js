"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const EXPECTED = ["de", "en", "es", "fr", "ja", "ko", "pt_BR", "zh_CN", "zh_TW"];
const TRANSLATED = EXPECTED.filter((locale) => locale !== "en");
const MANIFESTS = ["manifest.json", "manifest.firefox.json"];
const read = (locale) => JSON.parse(fs.readFileSync(path.join(root, "_locales", locale, "messages.json"), "utf8"));
const readPopupHtml = () => fs.readFileSync(path.join(root, "src/popup/popup.html"), "utf8");
const placeholders = (text) => (String(text).match(/\$[A-Za-z_0-9]+\$|\$\d/g) || []).sort().join();
const keysWhere = (data, predicate) => Object.keys(data).filter((key) => predicate(key, data[key]));
const en = read("en");

describe("locales", () => {
  describe("supported languages", () => {
    it("the _locales folders are the nine languages", () => {
      assert.deepStrictEqual(fs.readdirSync(path.join(root, "_locales")).sort(), EXPECTED);
    });

    for (const manifest of MANIFESTS) {
      it(`${manifest} defaults to en`, () => {
        assert.equal(JSON.parse(fs.readFileSync(path.join(root, manifest), "utf8")).default_locale, "en");
      });
    }
  });

  for (const locale of TRANSLATED) {
    describe(locale, () => {
      const data = read(locale);

      it("has the same keys in the same order as English", () => {
        assert.deepStrictEqual(Object.keys(data), Object.keys(en));
      });

      it("has no message that is not a string", () => {
        assert.deepStrictEqual(keysWhere(data, (_key, entry) => typeof entry.message !== "string"), []);
      });

      it("has no empty message", () => {
        assert.deepStrictEqual(keysWhere(data, (_key, entry) => String(entry.message).trim().length === 0), []);
      });

      it("uses the same substitution markers as English", () => {
        assert.deepStrictEqual(keysWhere(data, (key, entry) => placeholders(entry.message) !== placeholders(en[key].message)), []);
      });

      it("declares the same placeholders as English", () => {
        const differs = (key, entry) => JSON.stringify(entry.placeholders ?? null) !== JSON.stringify(en[key].placeholders ?? null);
        assert.deepStrictEqual(keysWhere(data, differs), []);
      });
    });
  }

  describe("store limits", () => {
    it("every appName fits in 45 characters", () => {
      assert.deepStrictEqual(EXPECTED.filter((locale) => [...read(locale).appName.message].length > 45), []);
    });

    it("every appDescription fits in 132 characters", () => {
      assert.deepStrictEqual(EXPECTED.filter((locale) => [...read(locale).appDescription.message].length > 132), []);
    });
  });

  describe("popup.html references", () => {
    const attrKeys = [...readPopupHtml().matchAll(/data-i18n-attr="([^"]+)"/g)]
      .flatMap((m) => m[1].split(";").map((pair) => pair.split(":")[1]?.trim()).filter(Boolean));
    const textKeys = [...readPopupHtml().matchAll(/data-i18n(?:-[\w-]+)?="([\w]+)"/g)].map((m) => m[1]);

    it("has data-i18n-attr keys to check", () => {
      assert.ok(attrKeys.length > 0);
    });

    it("every data-i18n-attr key exists in English", () => {
      assert.deepStrictEqual(attrKeys.filter((key) => !(key in en)), []);
    });

    it("has data-i18n keys to check", () => {
      assert.ok(textKeys.length > 20);
    });

    it("every data-i18n key exists in English", () => {
      assert.deepStrictEqual(textKeys.filter((key) => !(key in en)), []);
    });
  });
});
