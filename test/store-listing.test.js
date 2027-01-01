"use strict";

/**
 * store-listing.test.js — ストア掲載文の形式の契約テスト（文言は固定しない）。
 *
 * CWS の説明文（8 言語）の文字数・行構造・機能数と、概要が manifest の説明と一致することを照合する。
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const G = require("./_load-actions.js");

const root = path.join(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8").replace(/\r\n/g, "\n");
const LOCALES = ["de", "en", "es", "fr", "ko", "pt_BR", "zh_CN", "zh_TW"];
const descriptions = new Map(LOCALES.map((locale) => [locale, read(`webstore/store-listing.description.${locale}.txt`)]));
const shape = (text) => text.split("\n").map((line) => line.trim() === "");

const FEATURE_TOTAL = 15;
const SWITCHABLE_TOTAL = 13;

describe("CWS の説明文", () => {
  it("8 言語のファイルがそろっている", () => {
    const files = fs.readdirSync(path.join(root, "webstore"))
      .map((name) => /^store-listing\.description\.(.+)\.txt$/.exec(name)?.[1])
      .filter(Boolean);
    assert.deepEqual(files.sort(), [...LOCALES].sort());
  });

  for (const [locale, text] of descriptions) {
    it(`${locale} は UTF-16 で 16,000 字以内`, () => {
      assert.ok(text.length <= 16000, `${text.length} 字`);
    });

    it(`${locale} の行数と空行の位置が英語版と一致する`, () => {
      assert.deepEqual(shape(text), shape(descriptions.get("en")));
    });

    it(`${locale} の該当行に機能数が出る`, () => {
      const english = descriptions.get("en").split("\n");
      const lines = text.split("\n");
      const expectAt = (marker, ...counts) => {
        const index = english.findIndex((line) => marker.test(line));
        assert.notEqual(index, -1, `英語版に ${marker} の行が無い`);
        for (const count of counts) {
          const pattern = count === SWITCHABLE_TOTAL ? `${count}|[Tt]hirteen` : count;
          assert.match(lines[index], new RegExp(`(?<!\\d)(?:${pattern})(?!\\d)`), `${index + 1} 行目`);
        }
      };
      expectAt(/everyday browsing aids/, FEATURE_TOTAL, SWITCHABLE_TOTAL);
      expectAt(/sub-features, each with its own switch/, G.SearchFixer.FEATURES.length);
      expectAt(/sub-features to calm down X/, G.XCleaner.FEATURES.length);
      expectAt(/sub-features to trim clutter/, G.InstagramCleaner.FEATURES.length);
      expectAt(/sub-features: hide comments/, G.TikTokCleaner.FEATURES.length);
    });
  }
});

describe("掲載情報の概要", () => {
  for (const [file, locale] of [["webstore/store-listing.txt", "ja"], ["webstore/store-listing.en.txt", "en"]]) {
    it(`${file} の概要が appDescription と一致し 132 字以内`, () => {
      const lines = read(file).split("\n");
      const heading = lines.findIndex((line) => /^■ (概要|Summary)/.test(line));
      assert.notEqual(heading, -1);
      const summary = lines[heading + 1];
      assert.equal(summary, JSON.parse(read(`_locales/${locale}/messages.json`)).appDescription.message);
      assert.ok(summary.length <= 132, `${summary.length} 字`);
    });
  }
});
