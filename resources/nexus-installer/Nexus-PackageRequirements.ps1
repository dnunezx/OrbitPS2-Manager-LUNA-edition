# SPDX-License-Identifier: MIT
function Get-NexusPackageRequirements($Package) {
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
