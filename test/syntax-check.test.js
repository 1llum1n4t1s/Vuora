"use strict";

/**
 * syntax-check.test.js — `src/` 配下全 JS ファイルの構文 check を自動列挙する（契約テスト）。
 *
 * `src/**\/*.js` を再帰列挙し、classic script は `vm.Script`、HTML で module と宣言された
 * ファイルは `vm.SourceTextModule` で構文だけを検査する（実行はしない）。
 * `chrome` グローバルの未定義等は検知しない。実行時エラーは各 content script のテストが見る。
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SRC_ROOT = path.join(__dirname, "..", "src");
const MIN_FILES = 20;

const moduleFiles = new Set();
for (const entry of fs.readdirSync(SRC_ROOT, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".html")) continue;
  const htmlPath = path.join(entry.parentPath || entry.path, entry.name);
  for (const [tag] of fs.readFileSync(htmlPath, "utf8").matchAll(/<script\b[^>]*>/gi)) {
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
    if (src) moduleFiles.add(path.resolve(path.dirname(htmlPath), src));
  }
}

const checkSyntax = (code, filename, isModule = false) => {
  if (!isModule) return new vm.Script(code, { filename });
  return new vm.SourceTextModule(code, { identifier: filename });
};

const srcJsFiles = fs.readdirSync(SRC_ROOT, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
  .map((entry) => path.join(entry.parentPath || entry.path, entry.name))
  .sort();

describe("checkSyntax", () => {
  for (const code of ["return;", "new.target;"]) {
    it(`a script rejects top-level ${code}`, () => {
      assert.throws(() => checkSyntax(code, "classic.js"), SyntaxError);
    });
  }

  it("a script is checked without being run", () => {
    assert.doesNotThrow(() => checkSyntax('throw new Error("実行禁止");', "classic.js"));
  });

  it("a module with an unresolved import and top-level await is checked without being run", () => {
    const code = 'import "./missing.js"; export const value = await Promise.resolve(1); throw new Error("実行禁止");';
    assert.doesNotThrow(() => checkSyntax(code, "module.js", true));
  });

  for (const code of ["export const = ;", "return 5;", "export const a=010;"]) {
    it(`a module rejects ${code}`, () => {
      assert.throws(() => checkSyntax(code, "module.js", true), SyntaxError);
    });
  }
});

describe("src/**/*.js", () => {
  it(`has at least ${MIN_FILES} files`, () => {
    assert.ok(srcJsFiles.length >= MIN_FILES, `src/ 配下の JS ファイル数が想定より少ない: ${srcJsFiles.length} 件`);
  });

  for (const file of srcJsFiles) {
    it(`parses ${path.relative(SRC_ROOT, file)}`, () => {
      assert.doesNotThrow(() => checkSyntax(fs.readFileSync(file, "utf8"), file, moduleFiles.has(file)));
    });
  }
});
