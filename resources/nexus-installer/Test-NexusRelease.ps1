# Shared unprivileged preflight used by Orbit's image picker.
param([Parameter(Mandatory)][string]$ManifestPath, [Parameter(Mandatory)][string]$ExpectedSha256)
$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'Ext2Update.cs')
. (Join-Path $PSScriptRoot 'Nexus-PackageRequirements.ps1')
$manifest = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($ManifestPath)) | ConvertFrom-Json
if ($manifest.version -ne 3) { throw 'Expected a signed v3 release.' }
$result = [ordered]@{}
foreach ($mode in 'fresh','update') {
    try {
        $null = Get-NexusPackageRequirements $manifest $ManifestPath $ExpectedSha256 $mode
        $result[$mode] = $null
    } catch { $result[$mode] = $_.Exception.Message }
}
$result | ConvertTo-Json -Compress
