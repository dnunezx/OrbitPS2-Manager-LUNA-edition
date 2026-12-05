# SPDX-License-Identifier: MIT
param([string]$RequestPath,[string]$RequestSha256)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Nexus-Gui-Bridge.ps1')
$request = $null; $source = $null; $metadata = $null; $target = $null; $expectedSystem = $null; $expectedMetadata = $null; $installed = $null
try {
    $mode = (Get-Content -Raw -LiteralPath $RequestPath | ConvertFrom-Json).mode
    $request = ReadNexusGuiRequest $RequestPath $RequestSha256 $mode
    if ($request.target.kind -cne 'file-model') { throw 'This signed fixture supports ordinary-file models only.' }
    $names = @('ArchiveCapture.cs','NexusDiskGeometry.cs','UpdateCapture.cs','Ext2Update.cs',
        'HddImageWriter.cs','ExfatFormat.cs','BlankHddWriter.cs','NexusUpdateWriter.cs','NexusUpdateModel.cs','BlankHddModel.cs')
    $extension = Join-Path $PSScriptRoot 'GuardedRetirement.cs'
    if (Test-Path -LiteralPath $extension) { $names += 'GuardedRetirement.cs' }
    Add-Type -Path @($names | ForEach-Object { Join-Path $PSScriptRoot $_ })
    $manifestPath = Join-Path ([IO.Path]::GetDirectoryName($request.imagePath)) 'nexus-package.json'
    $doc = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
    . (Join-Path $PSScriptRoot 'Nexus-PackageRequirements.ps1')
    $required = Get-NexusPackageRequirements $doc $manifestPath $request.manifestSha256 $mode
    $source = [IO.File]::OpenRead($request.imagePath)
    $metadata = [IO.File]::OpenRead((Join-Path ([IO.Path]::GetDirectoryName($request.imagePath)) $doc.fresh.name))
    $evidence = [ordered]@{physical_access=$false;mode=$mode;profile=$doc.required.profile;retired=$false}
    if ($mode -ceq 'fresh') {
        $factory = [System.Func[System.IO.Stream,long,uint32,byte[]]]{param($stream,$bytes,$serial) return ,([NexusInstall.ExfatFormat]::CreateMetadata($stream,$bytes,$serial))}
        $expectedSystem = [IO.File]::OpenRead($request.imagePath)
        $expectedMetadata = [IO.File]::OpenRead((Join-Path ([IO.Path]::GetDirectoryName($request.imagePath)) $doc.fresh.name))
        $target = [BlankHddModel]::new($expectedSystem,$expectedMetadata,[long]$doc.fresh.diskBytes,$factory)
        $target.Fresh = $true
        $flush = [System.Action]{$target.Flush()}
        $null = [IO.Directory]::CreateDirectory((Join-Path $request.folder 'fresh'))
        $result = [NexusInstall.Writer]::WriteFreshHybrid($source,$metadata,$target,$flush,$doc.fresh.diskBytes,
            $doc.system.sha256,$doc.fresh.sha256,(Join-Path $request.folder 'fresh'),$required.Verifier)
        $evidence.flushes = $target.Flushes
        $evidence.fresh_verified = $true
    } else {
        $installed = if ($request.target.baseline) { [IO.File]::OpenRead($request.target.baseline) } else { [IO.File]::OpenRead($request.imagePath) }
        $target = [NexusUpdateModel]::new($installed)
        # Seed a known obsolete program on the ordinary-file model.
        $overlay = [NexusUpdate.Overlay]::new($target)
        $volume = [NexusUpdate.Ext2]::new($overlay,[NexusUpdate.Engine]::Dashboard,[NexusUpdate.Engine]::DashboardBytes)
        $path = '/bn/nexus/programs/obsolete-engine-fixture'
        $donor = $volume.Find('/bn/nexus/programs/hardware-profile')
        if ($null -eq $donor) {
            $releaseVolume = [NexusUpdate.Ext2]::new([NexusUpdate.Overlay]::new($source),[NexusUpdate.Engine]::Dashboard,[NexusUpdate.Engine]::DashboardBytes)
            $volume.Directory('/bn/nexus/programs',$releaseVolume.Find('/bn/nexus/programs'))
            $donor = $releaseVolume.Find('/bn/nexus/programs/hardware-profile')
        }
        $bytes = [Text.Encoding]::UTF8.GetBytes('retired fixture program')
        $null = $volume.Install($path,$donor,$bytes)
        $volume.Finish()
        foreach ($change in $overlay.Changes()) { $target.Position = $change.Offset; $target.Write($change.After,0,4096) }
        $hash = [Security.Cryptography.SHA256]::Create()
        try { $expected = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() } finally { $hash.Dispose() }
        if ($doc.retireFixture) {
            if (!(Test-Path -LiteralPath $extension)) { throw 'This engine does not support guarded retirement.' }
            $plan = [NexusUpdate.GuardedRetirement]::Build($source,$target,$doc.system.sha256,$required,$path,$expected)
        } else { $plan = [NexusUpdate.Engine]::Build($source,$target,$doc.system.sha256,$required) }
        if (@($plan.Changes | Where-Object { $_.Offset -ge [NexusInstall.DiskGeometry]::GameOffset }).Count) { throw 'Update touches game storage.' }
        $journal = Join-Path $request.folder 'journal'
        [NexusUpdate.Engine]::Apply($target,$plan,$journal)
        $view = [NexusUpdate.Ext2]::new([NexusUpdate.Overlay]::new($target),[NexusUpdate.Engine]::Dashboard,[NexusUpdate.Engine]::DashboardBytes)
        $evidence.retired = $null -eq $view.Find($path)
        if ([bool]$doc.retireFixture -ne $evidence.retired) { throw 'Retirement postcondition differs.' }
        $repeat = if ($doc.retireFixture) {
            [NexusUpdate.GuardedRetirement]::Build($source,$target,$doc.system.sha256,$required,$path,$expected)
        } else { [NexusUpdate.Engine]::Build($source,$target,$doc.system.sha256,$required) }
        if ($repeat.Changes.Count) { throw 'Repeat application differs.' }
        [NexusUpdate.Engine]::Rollback($target,(Join-Path $journal 'changed-blocks.nxj'))
        $rolledBack = [NexusUpdate.Overlay]::new($target)
        foreach ($change in $plan.Changes) {
            if ([Convert]::ToBase64String($rolledBack.Read($change.Offset,4096)) -cne [Convert]::ToBase64String($change.Before)) { throw 'Rollback differs.' }
        }
        if ($plan.Changes.Count) {
            $target.FailWrite = $target.Writes + 1
            try {
                [NexusUpdate.Engine]::Apply($target,$plan,(Join-Path $request.folder 'interrupted'))
                throw 'Partial-write injection did not fail.'
            } catch { if (!$_.Exception.ToString().Contains('Injected partial write failure')) { throw } }
            foreach ($change in $plan.Changes) {
                if ([Convert]::ToBase64String($rolledBack.Read($change.Offset,4096)) -cne [Convert]::ToBase64String($change.Before)) { throw 'Interrupted-write recovery differs.' }
            }
            $evidence.interrupted_recovery = $true
        }
        $evidence.changed_bytes = $plan.ChangedBytes
        $evidence.repeat_blocks = 0
        $evidence.rollback_verified = $true
        $evidence.exfat_writes = 0
    }
    WriteNexusGuiJson (Join-Path $request.folder 'evidence.json') $evidence
    WriteNexusGuiJson (Join-Path $request.folder 'result.json') @{id=$request.id;ok=$true;message='File-backed engine checks passed.';receipt=(Join-Path $request.folder 'evidence.json')}
} catch {
    if ($request) { WriteNexusGuiJson (Join-Path $request.folder 'result.json') @{id=$request.id;ok=$false;error=$_.Exception.Message} }
    throw
} finally {
    if ($metadata) { $metadata.Dispose() }
    if ($source) { $source.Dispose() }
    if ($expectedSystem) { $expectedSystem.Dispose() }
    if ($expectedMetadata) { $expectedMetadata.Dispose() }
    if ($installed) { $installed.Dispose() }
}
