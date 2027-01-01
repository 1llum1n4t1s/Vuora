param(
    [ValidateSet("chrome","firefox","both")]
    [string]$Target = "both",
    [string]$WorkRoot = $PSScriptRoot,
    [string]$OutputRoot = $PSScriptRoot,
    [switch]$KeepWork
)

function Remove-LocalWorkItem {
    param([string[]]$LiteralPath, [string]$AllowedRoot, [switch]$IgnoreMissing)
    if ([string]::IsNullOrWhiteSpace($AllowedRoot) -or -not [IO.Path]::IsPathRooted($AllowedRoot)) { throw 'Cleanup root must be absolute.' }
    $boundary = [IO.Path]::GetFullPath($AllowedRoot).TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar
    foreach ($target in $LiteralPath) {
        if ([string]::IsNullOrWhiteSpace($target) -or -not [IO.Path]::IsPathRooted($target)) { throw 'Cleanup target must be absolute.' }
        $resolved = [IO.Path]::GetFullPath($target)
        if (-not $resolved.StartsWith($boundary, [StringComparison]::OrdinalIgnoreCase)) { throw 'Cleanup target is outside the allowed root.' }
        $ancestor = $resolved
        while ($ancestor) {
            if (Test-Path -LiteralPath $ancestor) {
                $item = Get-Item -LiteralPath $ancestor -Force -ErrorAction Stop
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Cleanup path contains a reparse point.' }
            }
            $ancestor = Split-Path $ancestor -Parent
        }
        if (-not (Test-Path -LiteralPath $resolved)) { if ($IgnoreMissing) { continue }; throw "Cleanup target is missing: $resolved" }
        $item = Get-Item -LiteralPath $resolved -Force -ErrorAction Stop
        $leafLink = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
        if ($item.PSIsContainer -and -not $leafLink) {
            if (@(Get-ChildItem -LiteralPath $resolved -Recurse -Force -ErrorAction Stop | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }).Count) { throw 'Cleanup directory contains a reparse point.' }
        }
        Remove-Item -LiteralPath $resolved -Recurse:($item.PSIsContainer -and -not $leafLink) -Force -ErrorAction Stop
        if (Test-Path -LiteralPath $resolved) { throw "Cleanup target remains: $resolved" }
    }
}

$ErrorActionPreference = "Stop"

Write-Host "拡張機能パッケージを生成中... (Target: $Target)" -ForegroundColor Cyan
Write-Host ""

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ($scriptDir) { Set-Location $scriptDir }

foreach ($root in @($WorkRoot, $OutputRoot)) {
    if (-not [IO.Path]::IsPathRooted($root) -or -not (Test-Path -LiteralPath $root -PathType Container)) { throw 'Package roots must be existing absolute directories.' }
    $ancestor = [IO.Path]::GetFullPath($root)
    while ($ancestor) {
        if ((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Package root contains a reparse point.' }
        $ancestor = Split-Path $ancestor -Parent
    }
}
$WorkRoot = [IO.Path]::GetFullPath($WorkRoot)
$OutputRoot = [IO.Path]::GetFullPath($OutputRoot)
Write-Host "依存パッケージを lockfile どおりにインストール中..." -ForegroundColor Yellow
bun run deps --silent
if ($LASTEXITCODE -ne 0) {
    Write-Host "bun run deps に失敗しました (exit $LASTEXITCODE)" -ForegroundColor Red
    exit 1
}

Write-Host "問い合わせ部品を同期中..." -ForegroundColor Yellow
bun --bun run sync:support
if ($LASTEXITCODE -ne 0) { throw "Support synchronization failed." }

Write-Host "アイコンを生成中..." -ForegroundColor Yellow

bun scripts/generate-icons.js
if ($LASTEXITCODE -ne 0) {
    Write-Host "アイコン生成に失敗しました (exit $LASTEXITCODE)" -ForegroundColor Red
    exit 1
}

function Build-Package {
    param(
        [string]$Variant,
        [string]$ManifestSource,
        [string]$OutputName
    )

    Write-Host ""
    Write-Host "==== $Variant 版をビルド中 ====" -ForegroundColor Cyan

    $workDir = Join-Path $WorkRoot ("package-$Variant-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $workDir -ErrorAction Stop | Out-Null
    $tempDir = Join-Path $workDir 'content'
    New-Item -ItemType Directory -Path $tempDir -ErrorAction Stop | Out-Null
    $OutputName = Join-Path $OutputRoot $OutputName
    $stagedArchive = $null
    try {
    Write-Host "ファイルをコピー中 ($ManifestSource → manifest.json)..." -ForegroundColor Yellow
    bun scripts/copy-package-files.js $Variant $tempDir
    if ($LASTEXITCODE -ne 0) { throw "配布ファイルのコピーに失敗しました (exit $LASTEXITCODE)" }

    if ($Variant -eq "firefox") {
        $bgPath = "$tempDir/src/background/background.js"
        bun scripts/strip-firefox-background.js $bgPath
        if ($LASTEXITCODE -ne 0) { throw "Firefox 用コードの除外に失敗しました (exit $LASTEXITCODE)" }
        Write-Host "Firefox build: background.js の chrome.offscreen / chrome.tabCapture 呼び出しを strip 済み" -ForegroundColor DarkGray
    }

    Write-Host "アーカイブを作成中..." -ForegroundColor Cyan
    $tempZip = Join-Path $workDir 'package.zip'
    Compress-Archive -Path "$tempDir/*" -DestinationPath $tempZip
    $stagePath = Join-Path $OutputRoot ('.package-' + [guid]::NewGuid().ToString('N') + '.zip')
    $destination = [IO.File]::Open($stagePath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $stagedArchive = $stagePath
    try {
        $source = [IO.File]::OpenRead($tempZip)
        try { $source.CopyTo($destination) } finally { $source.Dispose() }
    } finally { $destination.Dispose() }
    [IO.File]::Move($stagedArchive, $OutputName, $true)
    $stagedArchive = $null
    } finally {
        if (-not $KeepWork) {
            if ($stagedArchive) { Remove-LocalWorkItem -LiteralPath $stagedArchive -AllowedRoot $OutputRoot }
            Remove-LocalWorkItem -LiteralPath $workDir -AllowedRoot $WorkRoot
        }
    }

    if (Test-Path $OutputName) {
        $size = (Get-Item $OutputName).Length
        $sizeKB = [math]::Round($size / 1KB, 2)
        Write-Host "$Variant 版 作成成功: $OutputName ($sizeKB KB)" -ForegroundColor Green
    } else {
        Write-Host "$Variant 版 作成に失敗しました" -ForegroundColor Red
        exit 1
    }
}

if ($Target -eq "chrome" -or $Target -eq "both") {
    Build-Package -Variant "chrome" -ManifestSource "manifest.json" -OutputName "web-viewing-assist-chrome.zip"
}
if ($Target -eq "firefox" -or $Target -eq "both") {
    Build-Package -Variant "firefox" -ManifestSource "manifest.firefox.json" -OutputName "web-viewing-assist-firefox.xpi"
}

Write-Host ""
Write-Host "✨ パッケージング完了" -ForegroundColor Green
Write-Host "   Chrome Web Store: https://chrome.google.com/webstore/devconsole" -ForegroundColor Blue
Write-Host "   Firefox AMO:      https://addons.mozilla.org/developers/" -ForegroundColor Blue
