#!/bin/bash

set -euo pipefail
cd "$(dirname "$0")"

TARGET="${1:-both}"
WORK_ROOT="${VUORA_PACKAGE_WORK_ROOT:-$PWD}"
OUTPUT_ROOT="${VUORA_PACKAGE_OUTPUT_ROOT:-$PWD}"
KEEP_WORK="${VUORA_PACKAGE_KEEP_WORK:-0}"
for root in "$WORK_ROOT" "$OUTPUT_ROOT"; do
  case "$root" in /*) ;; *) echo "Package roots must be absolute directories"; exit 2 ;; esac
  [ -d "$root" ] || { echo "Package root does not exist: $root"; exit 2; }
  ancestor="$root"
  while [ "$ancestor" != / ]; do
    [ ! -L "$ancestor" ] || { echo "Package root contains a symlink"; exit 2; }
    ancestor="$(dirname "$ancestor")"
  done
done
WORK_ROOT="$(cd "$WORK_ROOT" && pwd -P)"
OUTPUT_ROOT="$(cd "$OUTPUT_ROOT" && pwd -P)"
case "$TARGET" in
  chrome|firefox|both) ;;
  *) echo "Usage: $0 [chrome|firefox|both]"; exit 2 ;;
esac

echo "拡張機能パッケージを生成中... (Target: $TARGET)"

if ! command -v zip &> /dev/null; then
  echo "zip をインストールしてください"
  exit 1
fi

echo "依存パッケージを lockfile どおりにインストール中..."
if ! bun run deps --silent; then
  echo "bun run deps に失敗しました"
  exit 1
fi
echo "問い合わせ部品を同期中..."
if ! bun --bun run sync:support; then
  echo "問い合わせ部品の同期に失敗しました"
  exit 1
fi
echo "アイコンを生成中..."
if ! bun scripts/generate-icons.js; then
  echo "アイコン生成に失敗しました"
  exit 1
fi

build_pkg() (
  local variant="$1"           # chrome | firefox
  local output="$2"            # web-viewing-assist-chrome.zip | web-viewing-assist-firefox.xpi

  echo ""
  echo "==== $variant 版をビルド中 ===="
  output="$OUTPUT_ROOT/$output"

  local work
  work="$(mktemp -d "$WORK_ROOT/package-$variant-XXXXXXXXXX")"
  local tmp="$work/content"
  local staged=""
  trap 'if [ "$KEEP_WORK" != 1 ]; then if [ -n "$staged" ]; then rm -f -- "$staged"; fi; rm -rf -- "$work"; fi' EXIT
  mkdir "$tmp"

  bun scripts/copy-package-files.js "$variant" "$tmp"

  if [ "$variant" = "firefox" ]; then
    bun scripts/strip-firefox-background.js "$tmp/src/background/background.js"
    echo "Firefox build: background.js の chrome.offscreen / chrome.tabCapture 呼び出しを strip 済み"
  fi

  (cd "$tmp" && zip -r "$work/package.zip" . -x "*.DS_Store" "*.swp" "*~") >/dev/null
  staged="$(mktemp "$OUTPUT_ROOT/.package-XXXXXXXXXX")"
  cp "$work/package.zip" "$staged"
  chmod "$(printf '%03o' "$((0666 & ~$(umask)))")" "$staged"
  mv -f -- "$staged" "$output"
  staged=""

  if [ -f "$output" ]; then
    echo "$variant 版 作成成功: $output ($(ls -lh "$output" | awk '{print $5}'))"
  else
    echo "$variant 版 作成失敗"
    exit 1
  fi
)

if [ "$TARGET" = "chrome" ] || [ "$TARGET" = "both" ]; then
  build_pkg "chrome" "web-viewing-assist-chrome.zip"
fi
if [ "$TARGET" = "firefox" ] || [ "$TARGET" = "both" ]; then
  build_pkg "firefox" "web-viewing-assist-firefox.xpi"
fi

echo ""
echo "✨ パッケージング完了"
echo "   Chrome Web Store: https://chrome.google.com/webstore/devconsole"
echo "   Firefox AMO:      https://addons.mozilla.org/developers/"
