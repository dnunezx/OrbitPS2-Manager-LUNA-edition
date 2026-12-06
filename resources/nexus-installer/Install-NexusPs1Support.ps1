# SPDX-License-Identifier: MIT

function New-NexusPs1VolumeMarker([string]$SavedIdentity) {
    $marker = [byte[]]::new(64)
    [Array]::Copy([byte[]](0x4e,0x50,0x58,0x56,1,0,0,0),$marker,8)
    if ($SavedIdentity) {
        if ($SavedIdentity -cnotmatch '^[0-9a-f]{32}$' -or $SavedIdentity -ceq ('0' * 32)) { throw 'Invalid saved PS1 volume identity.' }
        for ($i=0; $i -lt 16; $i++) { $marker[8+$i] = [Convert]::ToByte($SavedIdentity.Substring(2*$i,2),16) }
    } else {
        [Array]::Copy([Guid]::NewGuid().ToByteArray(),0,$marker,8,16)
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [Array]::Copy($sha.ComputeHash($marker,0,24),0,$marker,24,32) }
    finally { $sha.Dispose() }
    return ,$marker
}

function Add-NexusPs1File([string]$Path, [byte[]]$Bytes) {
    if ([IO.File]::Exists($Path)) { return $false }
    $temp = $Path + '.orbit-' + [Guid]::NewGuid().ToString('N') + '.tmp'
    $parent = [IO.Path]::GetDirectoryName($Path)
    $null = [IO.Directory]::CreateDirectory($parent)
    try {
        $stream = [IO.FileStream]::new($temp,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try { $stream.Write($Bytes,0,$Bytes.Length); $stream.Flush($true) }
        finally { $stream.Dispose() }
        try { [IO.File]::Move($temp,$Path) }
        catch [IO.IOException] {
            if ([IO.File]::Exists($Path)) { return $false }
            throw
        }
        return $true
    } finally {
        [IO.File]::Delete($temp)
    }
}

function New-NexusBlankPs1Card {
    # Match the PSXCore formatter's 128-byte frames in a raw 128 KiB card.
    $card = [byte[]]::new(128KB)
    foreach ($frame in 0,63) {
        $offset = $frame * 128
        $card[$offset] = 0x4d
        $card[$offset+1] = 0x43
        $card[$offset+127] = 0x0e
    }
    for ($frame=1; $frame -le 15; $frame++) {
        $offset = $frame * 128
        $card[$offset] = $card[$offset+127] = 0xa0
        $card[$offset+8] = $card[$offset+9] = 0xff
    }
    for ($frame=16; $frame -le 35; $frame++) {
        $offset = $frame * 128
        foreach ($field in 0,1,2,3,8,9) { $card[$offset+$field] = 0xff }
    }
    return ,$card
}

function Install-NexusPs1Support([string]$VolumeRoot,[string]$SavedIdentity) {
    $added = 0
    $markerPath = [IO.Path]::Combine($VolumeRoot,'POPS\PSXCORE.VOLUME')
    if (![IO.File]::Exists($markerPath) -and (Add-NexusPs1File $markerPath (New-NexusPs1VolumeMarker $SavedIdentity))) { $added++ }
    $blankCard = New-NexusBlankPs1Card
    foreach ($relative in 'POPS\CARDS\NX_SHARED\card0.vmc','POPS\CARDS\NX_SHARED\card1.vmc') {
        if (Add-NexusPs1File ([IO.Path]::Combine($VolumeRoot,$relative)) $blankCard) { $added++ }
    }
    return $added
}

function Get-NexusPs1GameVolume($Expected,[string]$Mode) {
    # Fresh Install can change Windows' disk ID. Rebind to the selected USB HDD by its physical identity.
    $matches = @(Get-Disk -ErrorAction Stop | Where-Object { ([string]$_.SerialNumber).Trim() -ieq $Expected.Serial })
    if ($matches.Count -ne 1) { throw 'The selected Nexus drive could not be identified for PS1 setup.' }
    $disk = $matches[0]
    if (([string]$disk.Path).Trim() -cne $Expected.Path -or ([string]$disk.FriendlyName).Trim() -cne $Expected.Model -or
        $disk.Size -ne $Expected.Size -or $disk.LogicalSectorSize -ne 512 -or $disk.BusType -ne 'USB' -or $disk.PartitionStyle -ne 'MBR' -or
        ($Mode -ceq 'update' -and ([string]$disk.UniqueId).Trim() -ine $Expected.UniqueId) -or
        $disk.IsBoot -or $disk.IsSystem -or $disk.IsReadOnly -or $disk.IsClustered -or $disk.IsOffline) {
        throw 'The selected Nexus drive changed or is unavailable for PS1 setup.'
    }
    $gameOffset = 8623489024L
    $volumePathPattern = '^' + [regex]::Escape('\\?\Volume{') + '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}' + [regex]::Escape('}\') + '$'
    # Windows can take a moment to mount the exFAT partition after a fresh write.
    for ($attempt=0; $attempt -lt 12; $attempt++) {
        $partitions = @(Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue | Where-Object {
            $_.Offset -eq $gameOffset -and $_.Size -ge 64MB -and $_.Size -le $disk.Size-$gameOffset
        })
        if ($partitions.Count -eq 1) {
            $volumes = @(Get-Volume -Partition $partitions[0] -ErrorAction SilentlyContinue | Where-Object {
                $_.FileSystem -eq 'exFAT' -and $_.Path -match $volumePathPattern
            })
            if ($volumes.Count -eq 1 -and [IO.Directory]::Exists($volumes[0].Path)) { return $volumes[0].Path }
        }
        Start-Sleep -Milliseconds 350
    }
    throw 'Windows did not mount the Nexus exFAT games partition for PS1 setup.'
}

function Complete-NexusPs1Support($Request,[string]$SystemImage) {
    $resultPath = Join-Path $Request.folder 'result.json'
    if (!(Test-Path -LiteralPath $resultPath)) { return }
    $result = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (!$result.ok -or $result.id -cne $Request.id) { return }

    try {
        $manifestPath = Join-Path ([IO.Path]::GetDirectoryName($SystemImage)) 'nexus-package.json'
        if ((Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash -ine $Request.manifestSha256) {
            throw 'The Nexus manifest changed after installation.'
        }
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($manifest.version -ne 3 -or 'PP.NEXUS.PSX' -cnotin $manifest.required.nativeRuntimes.name) { return }
        WriteNexusGuiJson (Join-Path $Request.folder 'progress.json') @{id=$Request.id;phase='finalizing';message='Setting up PS1 support...';percent=$null}
        $volume = Get-NexusPs1GameVolume $Request.target $Request.mode
        $savedIdentity = ''
        if ($Request.mode -ceq 'update' -and ![IO.File]::Exists([IO.Path]::Combine($volume,'POPS\PSXCORE.VOLUME'))) {
            $inspection = Get-Content -LiteralPath $result.receipt -Raw -Encoding UTF8 | ConvertFrom-Json
            if (!$inspection.PSObject.Properties['ps1_catalog_marker'] -or $inspection.ps1_catalog_marker_unavailable) {
                throw 'The saved PS1 volume identity could not be checked.'
            }
            $savedIdentity = $inspection.ps1_catalog_marker
        }
        $added = Install-NexusPs1Support $volume $savedIdentity
        if ($added) { $result.message += ' PS1 folders and save support are ready.' }
        $missing = @('POPS.ELF','IOPRP252.IMG' | Where-Object { ![IO.File]::Exists([IO.Path]::Combine($volume,'POPS',$_)) })
        if ($missing.Count) {
            $result.message += ' To enable PS1 games, copy your own ' + ($missing -join ' and ') + ' into the POPS folder on the exFAT games partition.'
        }
    } catch {
        $warning = (@($result.warning, ('PS1 setup did not finish: ' + $_.Exception.Message)) | Where-Object { $_ }) -join ' '
        $result | Add-Member -NotePropertyName warning -NotePropertyValue $warning -Force
    }
    WriteNexusGuiJson $resultPath $result
}
