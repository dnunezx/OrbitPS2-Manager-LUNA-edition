param(
    [string]$ImagePath,
    [ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256,
    [switch]$KeepWindowOpen,
    [switch]$Backup,
    [switch]$Apply,
    [string]$RollbackJournal,
    [string]$GuiRequestPath,
    [ValidatePattern('^[0-9a-f]{64}$')][string]$GuiRequestSha256
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Nexus-DiskGeometry.ps1')

function UpdateIdentity($disk) {
    [pscustomobject]@{ Number=[int]$disk.Number; Model=([string]$disk.FriendlyName).Trim()
        Serial=([string]$disk.SerialNumber).Trim(); UniqueId=([string]$disk.UniqueId).Trim(); Path=([string]$disk.Path).Trim(); Size=[long]$disk.Size }
}
function UpdateEligible($disk) {
    $id = UpdateIdentity $disk
    return (!(GetNexusCapacityReason $disk.Size) -and $disk.BusType -eq 'USB' -and $disk.LogicalSectorSize -eq 512 -and
        $disk.PartitionStyle -eq 'MBR' -and $disk.NumberOfPartitions -eq 3 -and !$disk.IsBoot -and !$disk.IsSystem -and
        !$disk.IsClustered -and !$disk.IsReadOnly -and $id.Serial.Length -gt 0 -and $id.UniqueId.Length -gt 0 -and $id.Path.Length -gt 0)
}
function ResolveUpdateTarget($identity) {
    $all = @(Get-Disk -ErrorAction Stop)
    $serial = @($all | Where-Object { ([string]$_.SerialNumber).Trim() -ieq $identity.Serial })
    $ids = @($all | Where-Object { ([string]$_.UniqueId).Trim() -ieq $identity.UniqueId })
    if ($serial.Count -ne 1 -or $ids.Count -ne 1 -or $serial[0].Number -ne $ids[0].Number) { throw 'Update target identity is missing or ambiguous.' }
    $disk = $ids[0]
    $actual = UpdateIdentity $disk
    if (!(UpdateEligible $disk) -or $actual.Model -cne $identity.Model -or $actual.Path -cne $identity.Path -or $actual.Size -ne $identity.Size) { throw 'The update target changed.' }
    return $disk
}

try {
    if($GuiRequestPath){
        . (Join-Path $PSScriptRoot 'Nexus-Gui-Bridge.ps1')
        $gui=ReadNexusGuiRequest $GuiRequestPath $GuiRequestSha256 'update'
        $ImagePath=$gui.imagePath;$ManifestSha256=$gui.manifestSha256
    }
    if ($Apply -and $RollbackJournal) { throw 'Choose update or rollback, one action at a time.' }
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator access is required to inspect the drive.' }
    $lock = [Threading.Mutex]::new($false, 'Local\NexusSpareDriveInstall')
    try { $locked = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Another Nexus disk operation is running.' }
    if ($ImagePath -cnotmatch '^[A-Za-z]:\\' -or $ImagePath.Substring(2).Contains(':')) { throw 'Choose a local package image.' }
    $image = Get-Item -LiteralPath $ImagePath -Force
    if ($image.PSIsContainer -or $image.Length -ne 7516192768 -or ($image.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid package image.' }
    $manifest = Join-Path $image.DirectoryName 'nexus-package.json'
    $item = Get-Item -LiteralPath $manifest -Force
    if ($item.Length -gt 65536 -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid manifest.' }
    $raw = [IO.File]::ReadAllBytes($manifest)
    $digest = [Security.Cryptography.SHA256]::Create()
    try { $pin = [BitConverter]::ToString($digest.ComputeHash($raw)).Replace('-','') } finally { $digest.Dispose() }
    if ($pin -ine $ManifestSha256) { throw 'Manifest changed after image selection.' }
    $package = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
    if ($package.format -cne 'nexus-hdd-package' -or $package.version -notin (1,2,3) -or $package.system.name -cne $image.Name -or
        $package.system.bytes -ne $image.Length -or $package.system.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'Unsupported Nexus package.' }
    Write-Host ('Verifying selected release ' + $package.release)
    if (!$gui -and (Get-FileHash -LiteralPath $image.FullName -Algorithm SHA256).Hash -ine $package.system.sha256) { throw 'Selected image checksum differs.' }
    if($gui){
        $selection=@(ResolveNexusGuiTarget $gui)
        if(!(UpdateEligible $selection[0])){throw 'Selected drive cannot use the Nexus update profile.'}
    }else{
    $targets = @(Get-Disk -ErrorAction Stop | Where-Object { UpdateEligible $_ })
    if (!$targets.Count) { throw 'Connect an installed Nexus drive through USB-to-SATA with a three-partition hybrid layout.' }
    $targets | ForEach-Object { UpdateIdentity $_ } | Select-Object Number,Model,Serial | Format-Table -AutoSize | Out-Host
    $number = 0
    $prompt = if ($Apply) { 'Select Nexus disk number to update, or Enter to cancel' } elseif ($RollbackJournal) { 'Select Nexus disk number to restore, or Enter to cancel' } else { 'Select installed Nexus disk number, or Enter to cancel' }
    if (![int]::TryParse((Read-Host $prompt), [ref]$number)) { return }
    $selection = @($targets | Where-Object { $_.Number -eq $number })
    if ($selection.Count -ne 1) { throw 'Choose a listed disk.' }
    }
    $identity = UpdateIdentity $selection[0]
    if ($RollbackJournal) {
        $saved = Get-Content -LiteralPath (Join-Path ([IO.Path]::GetDirectoryName($RollbackJournal)) 'target.json') -Raw | ConvertFrom-Json
        if ($saved.Serial -ine $identity.Serial -or $saved.UniqueId -ine $identity.UniqueId -or $saved.Model -cne $identity.Model -or
            ($saved.Size -and $saved.Size -ne $identity.Size)) { throw 'Rollback journal belongs to a different drive.' }
    }
    $disk = ResolveUpdateTarget $identity
    $wasOffline = [bool]$disk.IsOffline
    Write-Host 'Windows will temporarily take this drive offline. Games, saves, settings and library data are retained.'
    $folder = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) ('PSBBN-Nexus/updates/' + [Guid]::NewGuid().ToString('N'))
    if ($Backup -and [IO.DriveInfo]::new([IO.Path]::GetPathRoot($folder)).AvailableFreeSpace -lt 1GB) { throw 'At least 1 GiB host space is required for the optional compressed backup.' }
    $null = New-Item -ItemType Directory -Path $folder
    Write-Host ('Recovery records: '+$folder)
    $targetReceipt = [Text.Encoding]::UTF8.GetBytes(($identity | ConvertTo-Json))
    $targetFile = [IO.FileStream]::new((Join-Path $folder 'target.json'), [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $targetFile.Write($targetReceipt, 0, $targetReceipt.Length); $targetFile.Flush($true) } finally { $targetFile.Dispose() }
    $reader = Join-Path $PSScriptRoot 'ArchiveCapture.cs'
    if (!(Test-Path -LiteralPath $reader)) { $reader = Join-Path $PSScriptRoot '../ArchiveCapture.cs' }
    $compile = @($reader, (Join-Path $PSScriptRoot 'NexusDiskGeometry.cs'), (Join-Path $PSScriptRoot 'UpdateCapture.cs'),
        (Join-Path $PSScriptRoot 'Ext2Update.cs'))
    if ($Apply -or $RollbackJournal -or $package.version -eq 3) {
        $writer = Join-Path $PSScriptRoot 'HddImageWriter.cs'
        if (!(Test-Path -LiteralPath $writer)) { $writer = Join-Path $PSScriptRoot '../HddImageWriter.cs' }
        $compile += @($writer, (Join-Path $PSScriptRoot 'ExfatFormat.cs'), (Join-Path $PSScriptRoot 'BlankHddWriter.cs'), (Join-Path $PSScriptRoot 'NexusUpdateWriter.cs'))
    }
    Add-Type -Path $compile
    . (Join-Path $PSScriptRoot 'Nexus-PackageRequirements.ps1')
    $requirements = Get-NexusPackageRequirements $package $manifest $ManifestSha256 update
    if($gui){[NexusInstall.Progress]::Configure($gui.folder,$gui.id,'update');$progressReady=$true}
    $status = [ordered]@{ completed=$false; phase='inspection'; target=$identity; package_image=$image.FullName
        package_sha256=$package.system.sha256; manifest_sha256=$ManifestSha256; disk_data_changed=$false
        system_bytes=7516192768; backup_requested=[bool]$Backup; game_volume_included=$false; was_offline=$wasOffline; error=$null }
    $disk = ResolveUpdateTarget $identity
    if (!$disk.IsOffline) { Set-Disk -InputObject $disk -IsOffline $true -ErrorAction Stop; $restoreOnline=$true }
    $disk = ResolveUpdateTarget $identity
    if (!$disk.IsOffline) { throw 'Drive did not become offline.' }
    if ($RollbackJournal) {
        Write-Host 'Restoring the selected changed-block journal.'
    } elseif ($Backup) {
        Write-Host 'Creating the optional verified system backup.'
        $destination = Join-Path $folder 'current-system.img.gz'
        $status.source_sha256 = [NexusArchiveCapture.Reader]::CaptureUpdate([int]$disk.Number, $identity.Serial, $identity.Size, $destination)
        $status.capture = $destination
    } else {
        Write-Host 'Checking the installed APA and exFAT layout.'
        $status.survey = [NexusArchiveCapture.Reader]::InspectUpdate([int]$disk.Number, $identity.Serial, $identity.Size, (Join-Path $folder 'survey.txt'))
    }
    $disk = ResolveUpdateTarget $identity
    if (!$disk.IsOffline) { throw 'Target left the offline state during inspection.' }
    if (!$Apply -and !$RollbackJournal -and $package.version -eq 3) {
        $plan = [NexusInstall.Writer]::CheckInstalled([int]$disk.Number,$identity.Serial,$identity.Size,$image.FullName,$package.system.sha256,$requirements)
        $status.planned_bytes = $plan.ChangedBytes
        Write-Host 'Ready to update. Installed files and write scope verified.'
    }
    if ($Apply -or $RollbackJournal) {
        if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($folder)).AvailableFreeSpace -lt 512MB) { throw 'At least 512 MiB host space is required for changed-block recovery data.' }
        $status.phase = if ($RollbackJournal) { 'rollback' } else { 'applying' }
        $status | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $folder 'inspection.json') -Encoding utf8
        $result = [NexusInstall.Writer]::UpdateInstalled([int]$disk.Number, $identity.Serial, $identity.Size, $image.FullName, [string]$package.system.sha256, $folder, $RollbackJournal, $requirements)
        $status.disk_data_changed = $true
        if ($result) {
            $status.changed_bytes = $result.ChangedBytes
            $status.updated_files = $result.UpdatedFiles
            $status.removed_preview_files = $result.RemovedFiles
            $status.kernel_updated = $result.KernelUpdated
            $status.root_launcher_updated = $result.RootLauncherUpdated
            if ($requirements) { $status.required_components = $result.RequiredComponents }
            $status.runtime_offset = $result.RuntimeOffset
            $status.psxcore_offset = $result.PsxCoreOffset
            $status.ps1_catalog_marker = $result.Ps1CatalogMarker
            $status.ps1_catalog_marker_unavailable = $result.Ps1CatalogMarkerUnavailable
            $status.journal = Join-Path $folder 'changed-blocks.nxj'
        }
    }
    $status.completed = $true
    $status.phase = if ($Apply) { 'update-verified' } elseif ($RollbackJournal) { 'rollback-verified' } else { 'inspection-complete' }
    $message = if ($Apply) { 'Nexus update written, flushed and read back.' } elseif ($RollbackJournal) { 'Previous changed blocks restored and verified.' } else { 'Compatibility check completed.' }
    Write-Host ($message + ' Receipt ' + (Join-Path $folder 'inspection.json'))
} catch {
    $failure=$_.Exception.Message
    if ($status) {
        $status.error=$_.Exception.Message
        $status.write_started=[bool](Test-Path -LiteralPath (Join-Path $folder 'update-started.flag'))
        $status.rollback_verified=[bool](Test-Path -LiteralPath (Join-Path $folder 'rollback-verified.flag'))
        $status.disk_data_changed=$status.write_started -and !$status.rollback_verified
        $keepOffline=$status.disk_data_changed -or [bool]$RollbackJournal
    }
    Write-Host $_.Exception.Message -ForegroundColor Red
    if (!$KeepWindowOpen) { throw }
} finally {
    if($progressReady){[NexusInstall.Progress]::Report('finalizing',0,0,'Finishing the operation and saving its receipt…')}
    if (($restoreOnline -or ($gui -and $status.completed)) -and !$keepOffline) {
        try { $disk=ResolveUpdateTarget $identity; Set-Disk -InputObject $disk -IsOffline $false -ErrorAction Stop }
        catch { if ($status) { $status.restore_error=$_.Exception.Message }; Write-Host ('Drive stays offline. ' + $_.Exception.Message) -ForegroundColor Yellow }
    }
    if($gui -and $status){
        try{$status.disk_offline=[bool](ResolveUpdateTarget $identity).IsOffline}catch{$status.disk_offline=$null;$status.restore_error=$_.Exception.Message}
    }
    if ($status) { $status | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $folder 'inspection.json') -Encoding utf8 }
    if($gui){
        $receipt=if($folder){Join-Path $folder 'inspection.json'}else{''}
        WriteNexusGuiOutcome $gui $status $receipt $failure
    }
    if ($locked) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
    if ($KeepWindowOpen) { $null=Read-Host 'Press Enter to close' }
}
