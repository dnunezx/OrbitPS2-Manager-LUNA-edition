# SPDX-License-Identifier: MIT
function Get-NexusPackageRequirements($Package, [string]$ManifestPath, [string]$ExpectedSha256, [string]$Mode) {
    if ($Package.version -eq 3) {
        if ($Mode -cnotin @('fresh','update') -or !$ManifestPath -or !$ExpectedSha256) { throw 'Signed Nexus package selection is required.' }
        $item = Get-Item -LiteralPath $ManifestPath -Force
        $sig = Get-Item -LiteralPath ([IO.Path]::ChangeExtension($item.FullName,'sig')) -Force -ErrorAction Stop
        if ($item.Length -gt 65536 -or $sig.Length -ne 384 -or
            (($sig.Attributes -bor $item.Attributes) -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid signed Nexus manifest.' }
        $raw = [IO.File]::ReadAllBytes($item.FullName)
        $sha = [Security.Cryptography.SHA256]::Create()
        $rsa = [Security.Cryptography.RSACryptoServiceProvider]::new()
        $rsa.PersistKeyInCsp = $false
        try {
            if ([BitConverter]::ToString($sha.ComputeHash($raw)).Replace('-','') -ine $ExpectedSha256) { throw 'Manifest changed. Reselect the image.' }
            $rsa.FromXmlString([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'nexus-release-public.xml')))
            if (!$rsa.VerifyData($raw,'SHA256',[IO.File]::ReadAllBytes($sig.FullName))) { throw 'Nexus release signature verification failed.' }
        } finally { $rsa.Dispose(); $sha.Dispose() }
        $Package = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
        if ($Package.version -ne 3 -or $Package.format -cne 'nexus-hdd-package') { throw 'Invalid signed Nexus manifest.' }
        $caps = $Package.operations.$Mode
        $capability = if ($Mode -ceq 'fresh') { 'hybrid-fresh-v1' } else { 'ext2-files-v1' }
        if ($null -eq $caps) { throw "This release does not provide $Mode." }
        if ($caps -isnot [array] -or $caps.Count -eq 0) { throw "Missing $Mode capabilities." }
        $runtimeCapability = 'apa-runtimes-v1'
        foreach ($cap in $caps) {
            if ($cap -cne $capability -and !($Mode -ceq 'update' -and $cap -ceq $runtimeCapability)) {
                throw "A newer Nexus Manager is required for $Mode capability '$cap'."
            }
        }
        if ($caps -cnotcontains $capability -or @($caps | Select-Object -Unique).Count -ne $caps.Count) {
            throw "Invalid $Mode capabilities."
        }
        $runtimes = $null
        if ($Package.required.PSObject.Properties['nativeRuntimes']) {
            if ($Package.required.nativeRuntimes -isnot [array] -or $Package.required.nativeRuntimes.Count -ne 2) {
                throw 'Invalid signed Nexus runtime list.'
            }
            $runtimes = [NexusUpdate.RequiredRuntime[]]@(foreach ($runtime in $Package.required.nativeRuntimes) {
                if ($runtime.name -isnot [string] -or $runtime.sha256 -isnot [string] -or
                    $runtime.previousSha256 -isnot [array] -or $runtime.allowMissing -isnot [bool]) {
                    throw 'Invalid signed Nexus runtime declaration.'
                }
                [NexusUpdate.RequiredRuntime]::new($runtime.name,$runtime.sha256,[string[]]$runtime.previousSha256,$runtime.allowMissing)
            })
        }
        if ($Mode -ceq 'update' -and (($caps -ccontains $runtimeCapability) -ne ($null -ne $runtimes))) {
            throw 'Signed Nexus runtime declarations and update capabilities must agree.'
        }
        if ($Package.required.components -isnot [array]) { throw 'Missing Nexus component declarations.' }
        $components = [NexusUpdate.RequiredComponent[]]@(foreach ($c in $Package.required.components) {
            if ($c.path -isnot [string] -or $c.sha256 -isnot [string] -or $c.action -isnot [string] -or
                ($c.permissions -isnot [int] -and $c.permissions -isnot [long]) -or
                ($null -ne $c.previousSha256 -and $c.previousSha256 -isnot [array])) { throw 'Invalid signed component declaration.' }
            [NexusUpdate.RequiredComponent]::new($c.path,$c.sha256,[string[]]$c.previousSha256,$c.action,[int]$c.permissions)
        })
        if ($Package.required.legacyDashboards -isnot [array]) { throw 'Missing legacy dashboard policy.' }
        return [NexusUpdate.PackageRequirements]::new($Package.required.profile,$components,3,[string[]]$Package.required.legacyDashboards,$runtimes)
    }
    if ($Package.version -eq 1) {
        if ($null -ne $Package.required) { throw 'Required fixes need a version 2 Nexus package.' }
        return $null
    }
    if ($Package.version -ne 2 -or $Package.required.profile -cnotin @('sony-hdd', 'third-party-hdd') -or
        $Package.required.components -isnot [array]) { throw 'Unsupported Nexus required-fix manifest.' }
    $components = [NexusUpdate.RequiredComponent[]]@(foreach ($item in $Package.required.components) {
        if ($item.path -isnot [string] -or $item.sha256 -isnot [string] -or
            ($null -ne $item.previousSha256 -and $item.previousSha256 -isnot [array])) {
            throw 'Invalid Nexus required component.'
        }
        [NexusUpdate.RequiredComponent]::new($item.path, $item.sha256, [string[]]$item.previousSha256)
    })
    return [NexusUpdate.PackageRequirements]::new($Package.required.profile, $components)
}
