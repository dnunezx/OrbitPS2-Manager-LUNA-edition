# SPDX-License-Identifier: MIT
param([Parameter(Mandatory=$true)][string]$ImagePath,
    [Parameter(Mandatory=$true)][string]$VariantFolder,
    [Parameter(Mandatory=$true)][string]$OutputFolder)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath
$compile = @('ArchiveCapture.cs','NexusDiskGeometry.cs','UpdateCapture.cs','Ext2Update.cs',
    'HddImageWriter.cs','ExfatFormat.cs','BlankHddWriter.cs','NexusUpdateWriter.cs','NexusLanguageVariant.cs')
Add-Type -Path @($compile | ForEach-Object { Join-Path $PSScriptRoot $_ })
. (Join-Path $PSScriptRoot 'Nexus-PackageRequirements.ps1')
$manifestPath = Join-Path $VariantFolder 'nexus-package.json'
$manifest = Get-Content -Raw -LiteralPath $manifestPath -Encoding UTF8 | ConvertFrom-Json
$manifestHash = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
$required = Get-NexusPackageRequirements $manifest $manifestPath $manifestHash update
$source = [IO.File]::OpenRead($ImagePath)
$output = $null
try {
    $needed = $source.Length + 536870912L
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($OutputFolder)).AvailableFreeSpace -lt $needed) { throw 'At least 7.5 GiB of host space is required to prepare this language.' }
    $null = New-Item -ItemType Directory -Path $OutputFolder
    $image = Join-Path $OutputFolder $manifest.system.name
    $output = [IO.File]::Open($image,'CreateNew','ReadWrite','None')
    $source.CopyTo($output,4194304)
    $output.Flush($true)
    $plan = [NexusUpdate.LanguageVariant]::ReadPlan((Join-Path $VariantFolder 'changed-blocks.nxj'),$required)
    [NexusUpdate.Engine]::Apply($output,$plan,(Join-Path $OutputFolder 'language-journal'))
    $required.Verify($output)
    $hashes = [NexusUpdate.LanguageVariant]::ImageHashes($output,[NexusUpdate.Plan]@{Changes=[Collections.Generic.List[NexusUpdate.Change]]::new()})
    if ($hashes[0] -cne $manifest.system.sha256 -or $hashes[1] -cne $manifest.system.bodySha256) { throw 'Prepared language image differs from its signed manifest.' }
    $output.Dispose(); $output = $null
    Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $OutputFolder 'nexus-package.json')
    Copy-Item -LiteralPath (Join-Path $VariantFolder 'nexus-package.sig') -Destination (Join-Path $OutputFolder 'nexus-package.sig')
    $null = New-Item -ItemType HardLink -Path (Join-Path $OutputFolder $manifest.fresh.name) -Target (Join-Path ([IO.Path]::GetDirectoryName($ImagePath)) $manifest.fresh.name)
    [pscustomobject]@{image=$image;manifestSha256=$manifestHash} | ConvertTo-Json -Compress
} finally { if ($output) { $output.Dispose() }; $source.Dispose() }
