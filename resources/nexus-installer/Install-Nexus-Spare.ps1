param(
    [switch]$Install,
    [switch]$KeepWindowOpen,
    [string]$ImagePath,
    [ValidatePattern('^[0-9a-f]{64}$')][string]$ManifestSha256,
    [string]$GuiRequestPath,
    [ValidatePattern('^[0-9a-f]{64}$')][string]$GuiRequestSha256
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Nexus-DiskGeometry.ps1')

function Identity($disk) {
    [pscustomobject]@{
        Number = [int]$disk.Number
        Model = ([string]$disk.FriendlyName).Trim()
        Serial = ([string]$disk.SerialNumber).Trim()
        UniqueId = ([string]$disk.UniqueId).Trim()
        Path = ([string]$disk.Path).Trim()
        PartitionStyle = [string]$disk.PartitionStyle
        Partitions = [int]$disk.NumberOfPartitions
        Size = [long]$disk.Size
    }
}

function TargetReasons($disk) {
    $id = Identity $disk
    if ($disk.IsBoot -or $disk.IsSystem) { 'Windows boot/system disk' }
    if ($disk.BusType -ne 'USB') { 'Connect through USB-to-SATA for this install profile' }
    GetNexusCapacityReason $disk.Size
    if ($disk.LogicalSectorSize -ne 512) { 'Requires 512-byte logical sectors' }
    if ($disk.IsReadOnly) { 'Disk is read-only' }
    if ($disk.IsClustered) { 'Disk belongs to a Windows cluster' }
    if (!$id.Serial.Length -or !$id.UniqueId.Length -or !$id.Path.Length) { 'Disk identity is incomplete' }
}

function Eligible($disk) {
    return @(TargetReasons $disk).Count -eq 0
}

function ShowTargets($disks) {
    $disks | ForEach-Object {
        $reasons = @(TargetReasons $_)
        [pscustomobject]@{
            Disk = $_.Number
            Model = $_.FriendlyName
            GB = [Math]::Round($_.Size / 1000000000, 1)
            Layout = [string]$_.PartitionStyle + ' (' + $_.NumberOfPartitions + ' partitions)'
            Sectors = [string]$_.LogicalSectorSize + ' logical / ' + $_.PhysicalSectorSize + ' physical'
            Status = if ($reasons.Count) { $reasons -join '. ' } else { 'Ready for fresh install' }
        }
    } | Format-List | Out-Host
}

function ResolveTarget($expected) {
    $all = @(Get-Disk -ErrorAction Stop)
    $bySerial = @($all | Where-Object { ([string]$_.SerialNumber).Trim() -ieq $expected.Serial })
    $byId = @($all | Where-Object { ([string]$_.UniqueId).Trim() -ieq $expected.UniqueId })
    if ($bySerial.Count -ne 1 -or $byId.Count -ne 1 -or $bySerial[0].Number -ne $byId[0].Number) {
        throw 'The selected disk identity is missing or ambiguous.'
    }
    $target = $byId[0]
    $actual = Identity $target
    if ($actual.Model -cne $expected.Model -or $actual.Path -cne $expected.Path -or
        $actual.PartitionStyle -cne $expected.PartitionStyle -or $actual.Partitions -ne $expected.Partitions -or $actual.Size -ne $expected.Size -or !(Eligible $target)) {
        throw 'The selected disk or its layout changed.'
    }
    return $target
}

function LocalFile([string]$file, [long]$bytes) {
    if ($file -cnotmatch '^[A-Za-z]:\\' -or $file.Substring(2).Contains(':')) { throw 'Use local package files.' }
    $item = Get-Item -LiteralPath $file -Force
    if (!$item.PSIsContainer -and $item.Length -eq $bytes -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        return $item.FullName
    }
    throw "Invalid package file: $file"
}

try {
    if($GuiRequestPath){
        . (Join-Path $PSScriptRoot 'Nexus-Gui-Bridge.ps1')
        $gui=ReadNexusGuiRequest $GuiRequestPath $GuiRequestSha256 'fresh'
        $ImagePath=$gui.imagePath;$ManifestSha256=$gui.manifestSha256
        if(([string]$gui.confirmation).Trim() -ine ('FORMAT '+$gui.target.Serial)){throw 'Fresh-format confirmation does not match the selected drive.'}
    }
    if (!$Install) {
        $disks = @(Get-Disk -ErrorAction Stop)
        ShowTargets $disks
        Write-Host ("Ready for fresh install: " + @($disks | Where-Object { Eligible $_ }).Count)
        return
    }
    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run Install to spare HDD from Orbit and accept the Windows administrator prompt.'
    }
    $lock = [Threading.Mutex]::new($false, 'Local\NexusSpareDriveInstall')
    try { $locked = $lock.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Another Nexus spare-drive installation is running.' }
    if (!$ImagePath -or !$ManifestSha256) { throw 'Choose and verify a Nexus image first.' }
    $system = LocalFile $ImagePath 7516192768
    $folder = Split-Path -Parent $system
    $packagePath = Join-Path $folder 'nexus-package.json'
    $manifestBytes = (Get-Item -LiteralPath $packagePath -Force).Length
    if ($manifestBytes -gt 65536 -or $manifestBytes -lt 2) { throw 'Invalid Nexus package manifest.' }
    $packagePath = LocalFile $packagePath $manifestBytes
    $raw = [IO.File]::ReadAllBytes($packagePath)
    $digest = [Security.Cryptography.SHA256]::Create()
    try { $manifestHash = [BitConverter]::ToString($digest.ComputeHash($raw)).Replace('-', '').ToLowerInvariant() }
    finally { $digest.Dispose() }
    if ($manifestHash -cne $ManifestSha256) { throw 'The manifest changed after Orbit verified it.' }
    $package = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
    $metaPin = 'ab9139d54a12f7fee41cdf7b87f7e2a9222d7de36cc4396f9c07f3622882bded'
    if ($package.format -cne 'nexus-hdd-package' -or $package.version -notin (1,2,3) -or
        $package.release -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._ -]{0,79}$' -or
        $package.system.name -cne [IO.Path]::GetFileName($system) -or $package.system.bytes -ne 7516192768 -or
        $package.system.sha256 -cnotmatch '^[0-9a-f]{64}$' -or
        $package.fresh.name -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._ -]{0,95}\.bin$' -or
        $package.fresh.name -match '^(con|prn|aux|nul|com[1-9]|lpt[1-9])\.' -or
        $package.fresh.bytes -ne 20578304 -or $package.fresh.sha256 -cne $metaPin) {
        throw 'The selected Nexus package or disk profile is unsupported.'
    }
    $metadata = LocalFile (Join-Path $folder $package.fresh.name) 20578304
    $journal = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) ('PSBBN-Nexus/installs/' + [Guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $journal
    Write-Host ('Operation records: '+$journal)
    $baseWriter = Join-Path $PSScriptRoot 'HddImageWriter.cs'
    if (!(Test-Path -LiteralPath $baseWriter -PathType Leaf)) { $baseWriter = Join-Path $PSScriptRoot '../HddImageWriter.cs' }
    Add-Type -Path @($baseWriter, (Join-Path $PSScriptRoot 'NexusDiskGeometry.cs'), (Join-Path $PSScriptRoot 'ExfatFormat.cs'),
        (Join-Path $PSScriptRoot 'BlankHddWriter.cs'), (Join-Path $PSScriptRoot 'Ext2Update.cs'))
    . (Join-Path $PSScriptRoot 'Nexus-PackageRequirements.ps1')
    $requirements = Get-NexusPackageRequirements $package $packagePath $ManifestSha256 fresh
    $verifyRequired = if ($requirements) { $requirements.Verifier } else { $null }
    if($gui){[NexusInstall.Progress]::Configure($gui.folder,$gui.id,'fresh')}
    Write-Host ('Verifying ' + $system)
    if(!$gui){[NexusInstall.Writer]::VerifyBlankPackage($system, [string]$package.system.sha256, $metadata, $metaPin, $journal)}

    if($gui){
        $selected=@(ResolveNexusGuiTarget $gui)
        $reasons=@(TargetReasons $selected[0]);if($reasons.Count){throw ($reasons -join '. ')}
        $identity=Identity $selected[0]
    }else{
    $disks = @(Get-Disk -ErrorAction Stop)
    ShowTargets $disks
    $number = 0
    if (![int]::TryParse((Read-Host 'Enter the disk number to install, or Enter to cancel'), [ref]$number)) { return }
    $selected = @($disks | Where-Object { $_.Number -eq $number })
    if ($selected.Count -ne 1) { throw 'Choose one of the displayed disks.' }
    $reasons = @(TargetReasons $selected[0])
    if ($reasons.Count) { throw ('Disk ' + $number + ' cannot use fresh install. ' + ($reasons -join '. ')) }
    $identity = Identity $selected[0]
    $null = ResolveTarget $identity
    Write-Host $package.release
    Write-Host $system
    Write-Host ("Disk {0}  {1}  serial {2}  {3} bytes" -f $identity.Number, $identity.Model, $identity.Serial, $identity.Size)
    Write-Host 'FORMAT AND START FRESH. This removes the selected drive layout, games, saves and settings.'
    $confirmation = 'FORMAT ' + $identity.Serial
    if ((Read-Host "Type $confirmation to write this drive").Trim() -ine $confirmation) {
        Write-Host 'Installation cancelled.'
        return
    }
    }

    $disk = ResolveTarget $identity
    if (!$disk.IsOffline) { Set-Disk -InputObject $disk -IsOffline $true -ErrorAction Stop;$restoreFreshOnline=$true }
    $disk = ResolveTarget $identity
    if (!$disk.IsOffline) { throw 'Windows did not take the selected disk offline.' }
    $identity | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $journal 'target.json') -Encoding utf8
    Write-Host 'Writing and verifying. Keep the drive connected.'
    $result = [NexusInstall.Writer]::InstallFreshHybrid([int]$disk.Number, $identity.Serial, $identity.Size, $system,
        [string]$package.system.sha256, $metadata, $metaPin, $journal, $verifyRequired)
    $status = [ordered]@{ completed = $true; mode='format-and-install-fresh'; target = $identity; package_sha256 = $package.system.sha256; result = $result }
    if ($requirements) { $status.required_components = $requirements.Paths }
    $status | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $journal 'status.json') -Encoding utf8
    if($gui){Write-Host "Writes verified. Finishing the operation. Receipt $journal\status.json"}
    else{Write-Host "Install verified. The disk is offline. Receipt $journal\status.json"}
} catch {
    $failure=$_.Exception.Message
    $status=[ordered]@{completed=$false;error=$failure;disk_offline=$null}
    if ($journal) {
        [ordered]@{ completed = $false; error = $_.Exception.Message } | ConvertTo-Json |
            Set-Content -LiteralPath (Join-Path $journal 'status.json') -Encoding utf8
    }
    Write-Host $_.Exception.Message -ForegroundColor Red
    if (!$KeepWindowOpen) { throw }
} finally {
    if($gui){
        if($status.completed){
            try{[NexusInstall.Progress]::Report('finalizing',0,0,'Bringing the verified drive online…');RestoreNexusFreshOnline $identity;$status.disk_offline=$false}
            catch{$status.disk_offline=GetNexusGuiOfflineState $identity;$status.restore_error=$_.Exception.Message}
        }elseif($restoreFreshOnline -and !(Test-Path -LiteralPath (Join-Path $journal 'image-write-started.flag'))){
            try{RestoreNexusFreshOnline $identity;$status.disk_offline=$false}catch{$status.disk_offline=GetNexusGuiOfflineState $identity;$status.restore_error=$_.Exception.Message}
        }elseif($restoreFreshOnline -or $gui.target.IsOffline){$status.disk_offline=$true}
        if($journal -and $status){$status|ConvertTo-Json -Depth 5|Set-Content -LiteralPath (Join-Path $journal 'status.json') -Encoding utf8}
        $receipt=if($journal){Join-Path $journal 'status.json'}else{''}
        WriteNexusGuiOutcome $gui $status $receipt $failure
    }
    if ($locked) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
    if ($KeepWindowOpen) { $null = Read-Host 'Press Enter to close' }
}
