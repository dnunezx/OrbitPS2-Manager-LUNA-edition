# SPDX-License-Identifier: MIT
param([string]$RequestPath,[string]$RequestSha256)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Nexus-Gui-Bridge.ps1')
. (Join-Path $PSScriptRoot 'Nexus-EngineEnvelope.ps1')
$mode = (Get-Content -Raw -LiteralPath $RequestPath | ConvertFrom-Json).mode
$request = ReadNexusGuiRequest $RequestPath $RequestSha256 $mode
$folder = [IO.Path]::GetDirectoryName($request.imagePath)
$powershell = Join-Path $PSHOME 'powershell.exe'
$runner = if ($request.target.kind -ceq 'file-model' -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'Run-FileEngine.ps1'))) { 'Run-FileEngine.ps1' } else { 'Run-Nexus-Gui-Job.ps1' }
if ($request.languagePack) {
    . (Join-Path $PSScriptRoot 'Nexus-LanguagePack.ps1')
    $base = Get-Content -Raw -LiteralPath (Join-Path $folder 'nexus-package.json') -Encoding UTF8 | ConvertFrom-Json
    $variantFolder = Join-Path $folder 'selected-language'
    ExpandNexusLanguagePack $request.languagePack $base $variantFolder (Join-Path $PSScriptRoot 'nexus-release-public.xml')
} elseif ($request.language) {
    $index = Get-Content -Raw -LiteralPath (Join-Path $folder 'languages/index.json') -Encoding UTF8 | ConvertFrom-Json
    $language = $request.language
    if ($language -isnot [string] -or @($index.languages | Where-Object { $_.code -ceq $language }).Count -ne 1) { throw 'Select a language supplied by this signed package.' }
    $variantFolder = Join-Path $folder ('languages/' + $language)
} else {
    & $powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot $runner) -RequestPath $RequestPath -RequestSha256 $RequestSha256
    exit $LASTEXITCODE
}
$localized = Join-Path $folder 'localized'
$powershell = Join-Path $PSHOME 'powershell.exe'
$raw = & $powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Prepare-Nexus-Language.ps1') -ImagePath $request.imagePath -VariantFolder $variantFolder -OutputFolder $localized
if ($LASTEXITCODE -ne 0) { throw 'Language image preparation failed. Inspect the retained job log.' }
$prepared = @($raw)[-1] | ConvertFrom-Json
$child = Get-Content -Raw -LiteralPath $RequestPath -Encoding UTF8 | ConvertFrom-Json
$child.imagePath = $prepared.image
$child.manifestSha256 = $prepared.manifestSha256
$jobFolder = Join-Path $localized ('jobs/' + $request.id)
$null = New-Item -ItemType Directory -Path $jobFolder
$childPath = Join-Path $jobFolder 'request.json'
WriteNexusGuiJson $childPath $child
$childHash = (Get-FileHash -LiteralPath $childPath -Algorithm SHA256).Hash.ToLowerInvariant()
$runner = if ($request.target.kind -ceq 'file-model' -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'Run-FileEngine.ps1'))) { 'Run-FileEngine.ps1' } else { 'Run-Nexus-Gui-Job.ps1' }
$exitCode = InvokeNexusEngineProcess (Join-Path $PSScriptRoot $runner) $childPath $childHash $request.folder
$resultPath = Join-Path $jobFolder 'result.json'
if (!(Test-Path -LiteralPath $resultPath)) { throw 'Language engine finished without a verified result.' }
$result = Get-Content -Raw -LiteralPath $resultPath -Encoding UTF8 | ConvertFrom-Json
if ($result.id -cne $request.id) { throw 'Language job identity differs.' }
WriteNexusGuiJson (Join-Path $request.folder 'result.json') $result
if (!$result.ok) { throw $result.error }
# Preserve exact code and recovery journals. The prepared image can be rebuilt from signed inputs.
try { [IO.File]::Delete($prepared.image) } catch {
    $result | Add-Member -NotePropertyName warning -NotePropertyValue 'Installation verified. The prepared language image remains in the retained job folder.' -Force
    WriteNexusGuiJson (Join-Path $request.folder 'result.json') $result
}
