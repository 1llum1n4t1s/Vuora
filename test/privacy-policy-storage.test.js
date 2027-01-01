"use strict";

/**
 * privacy-policy-storage.test.js — 保存キーの記載漏れ検知（契約テスト）。
 *
 * StorageKeys の全キーが、日英のプライバシーポリシーにバッククォート付きで載っていることを照合する。
 * キーを追加して記載を忘れると失敗する。内部用（接頭辞 "_"）のキーも保存内容なので除外しない。
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const G = require("./_load-actions.js");

const POLICIES = ["docs/privacy-policy.md", "docs/privacy-policy.en.md"];

describe("privacy-policy の保存キー", () => {
  for (const name of POLICIES) {
    it(`${name} が StorageKeys の全キーを記載している`, () => {
      const text = fs.readFileSync(path.join(__dirname, "..", name), "utf8");
      const missing = Object.values(G.StorageKeys).filter((key) => !text.includes(`\`${key}\``));
      assert.deepEqual(missing, []);
    });

    it(`${name} の EQ プリセットの行が実装の全 id を記載している`, () => {
      const text = fs.readFileSync(path.join(__dirname, "..", name), "utf8");
      const line = text.split("\n").find((l) => l.includes("`volumeBoosterEqPreset`")) ?? "";
      const missing = Object.keys(G.VolumeBooster.EQ_PRESETS).filter((id) => !line.includes(`\`${id}\``));
      assert.deepEqual(missing, []);
    });
  }
});
