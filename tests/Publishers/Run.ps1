#requires -Version 7.2
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$cwsSource = [IO.File]::ReadAllText((Join-Path $repo 'scripts/CwsPublisher.cs'))
$amoSource = [IO.File]::ReadAllText((Join-Path $repo 'scripts/Publish-Amo.cs'))
$id = [Guid]::NewGuid().ToString('N')
Add-Type -TypeDefinition $cwsSource.Replace('__SOURCE_HASH__', "T$id")
Add-Type -TypeDefinition $amoSource.Replace('Kagayoi.AmoSource', "Kagayoi.AmoTest_$id")
Add-Type -Path @((Join-Path $PSScriptRoot '../Common/CaseRunner.cs'), (Join-Path $PSScriptRoot 'PublisherPureTests.cs')) -ErrorAction Stop
$cws = "Kagayoi.Cws.T$id.Publisher" -as [type]
$amo = "Kagayoi.AmoTest_$id.Publisher" -as [type]
if (!$cws -or !$amo) { throw 'Publisher types were not compiled.' }
[Kagayoi.Publishers.Tests.PublisherPure]::Run($cws, $amo)
