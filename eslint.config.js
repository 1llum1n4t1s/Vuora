/**
 * ESLint Flat Config (v9+ 形式)
 *
 * 旧 `.eslintrc.json` から移行 (/opop Phase 1 で MN-4 適用、2026-05-19)。
 * v9 で flat config が標準化されたため、`.eslintrc.*` 系は廃止。
 *
 * 設計方針:
 * - `src/` の IIFE + globalThis 公開定数を明示列挙 (no-implicit-globals 違反を防ぎつつ、
 *   用途別の actions*.js が公開する定数を読み取り専用 global として承認する)
 * - `scripts/` は Node ESM/CJS 環境（`webstore/vitrina/` はキット正本の逐語コピーのため対象外）
 * - `test/` は Node 標準 test runner 環境
 */

const globals = require("globals");

const ACTIONS_GLOBALS = {
  SettingsSchema: "readonly",
  Actions: "readonly",
  ExtensionPaths: "readonly",
  SenderCheck: "readonly",
  Offscreen: "readonly",
  StorageKeys: "readonly",
  Localizer: "readonly",
  YouTubeShorts: "readonly",
  SearchFixer: "readonly",
  AmazonDeliveryTotal: "readonly",
  AmazonRankingJump: "readonly",
  AmazonProductBar: "readonly",
  AmazonMerchantInfo: "readonly",
  InstagramCleaner: "readonly",
  TikTokCleaner: "readonly",
  ImageDownloader: "readonly",
  VolumeBooster: "readonly",
  VideoGamma: "readonly",
  VideoFill: "readonly",
  VideoRotate: "readonly",
  Loupe: "readonly",
  BroadcastClock: "readonly",
  NotebookLm: "readonly",
  XCleaner: "readonly",
  WikipediaReader: "readonly",
  ColorPicker: "readonly",
  PopupTabs: "readonly",
  MemoCrypto: "readonly",
  ScanRunner: "readonly",
  AudioPipeline: "readonly",
  CleanerCore: "readonly",
  SettingsBackup: "readonly",
};

const COMMON_RULES = {
  "no-implicit-globals": "warn",
  "no-undef": "error",
  "no-unused-vars": [
    "warn",
    { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
  ],
};

module.exports = [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "webstore/images/**",
      "webstore/vitrina/**",
      "firefox-build/**",
      "web-ext-artifacts/**",
      "temp/**",
      "temp-build/**",
      "cxcx-out/**",
      "**/*.min.js",
    ],
  },
  {
    files: ["src/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        chrome: "readonly",
        browser: "readonly",
        importScripts: "readonly",
        EyeDropper: "readonly",
        __cpaEarlyFramework: "readonly",
        ...ACTIONS_GLOBALS,
      },
    },
    rules: COMMON_RULES,
  },
  {
    files: ["test/**/*.js"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "script",
      globals: {
        ...globals.node,
        ...ACTIONS_GLOBALS,
      },
    },
    rules: COMMON_RULES,
  },
  {
    files: [
      "scripts/**/*.mjs",
      "scripts/**/*.js",
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.bunBuiltin,
      },
    },
    rules: COMMON_RULES,
  },
  {
    files: ["scripts/**/*.cjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "commonjs",
      globals: {
        ...globals.node,
        ...globals.bunBuiltin,
      },
    },
    rules: COMMON_RULES,
  },
];
