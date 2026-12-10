# SPDX-License-Identifier: MIT
function ReadNexusGuiRequest([string]$Path,[string]$Sha256,[string]$Mode) {
    $item=Get-Item -LiteralPath $Path -Force
    if($item.PSIsContainer -or $item.Length -gt 65536 -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Invalid operation request.'}
    if((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $Sha256){throw 'Operation request changed after GUI confirmation.'}
    $request=Get-Content -LiteralPath $Path -Raw -Encoding UTF8|ConvertFrom-Json
    if($request.version -ne 1 -or $request.id -notmatch '^[0-9a-f-]{36}$' -or $request.id -cne $item.Directory.Name -or $request.mode -cne $Mode){throw 'Invalid operation identity.'}
    if(!$request.target.Serial -or !$request.target.UniqueId -or !$request.target.Path -or !$request.target.Model){throw 'Missing selected-drive identity.'}
    $request|Add-Member -NotePropertyName folder -NotePropertyValue $item.Directory.FullName
    return $request
}
function ResolveNexusGuiTarget($Request) {
    $expected=$Request.target
    $disks=@(Get-Disk -ErrorAction Stop)
    $serial=@($disks|Where-Object{([string]$_.SerialNumber).Trim() -ieq $expected.Serial})
    $ids=@($disks|Where-Object{([string]$_.UniqueId).Trim() -ieq $expected.UniqueId})
    if($serial.Count -ne 1 -or $ids.Count -ne 1 -or $serial[0].Number -ne $ids[0].Number){throw 'Selected-drive identity is missing or ambiguous. Refresh drives.'}
    $disk=$ids[0]
    if(([string]$disk.Path).Trim() -cne $expected.Path -or ([string]$disk.FriendlyName).Trim() -cne $expected.Model -or
        $disk.Size -ne $expected.Size -or $disk.LogicalSectorSize -ne $expected.LogicalSectorSize -or
        [string]$disk.PartitionStyle -cne $expected.PartitionStyle -or $disk.NumberOfPartitions -ne $expected.Partitions -or
        $disk.IsBoot -or $disk.IsSystem -or $disk.IsReadOnly -or $disk.IsClustered -or $disk.BusType -ne 'USB') {throw 'Selected drive or layout changed. Refresh drives.'}
    return $disk
}
function WriteNexusGuiJson([string]$Path,$Value) {
    $temp=$Path+'.tmp'
    [IO.File]::WriteAllText($temp,($Value|ConvertTo-Json -Depth 8 -Compress),[Text.UTF8Encoding]::new($false))
    if([IO.File]::Exists($Path)){[IO.File]::Replace($temp,$Path,[NullString]::Value)}else{[IO.File]::Move($temp,$Path)}
}
function WriteNexusGuiOutcome($Request,$Status,[string]$Receipt,[string]$ErrorText) {
    if(!$Request){return}
    WriteNexusGuiJson (Join-Path $Request.folder 'outcome.json') ([ordered]@{id=$Request.id;ok=[bool]($Status -and $Status.completed)
        error=$ErrorText;receipt=$Receipt;diskOffline=if($Status){$Status.disk_offline}else{$null}
        warning=if($Status){$Status.restore_error}else{$null};rollbackVerified=[bool]($Status -and $Status.rollback_verified)})
}
function RestoreNexusFreshOnline($Expected) {
    # A fresh MBR has a new Windows disk signature/UniqueId. Rebind using the
    # original serial, device path, model and geometry after verified writing.
    $matches=@(Get-Disk -ErrorAction Stop|Where-Object{([string]$_.SerialNumber).Trim() -ieq $Expected.Serial})
    if($matches.Count -ne 1){throw 'Freshly written drive identity is missing or ambiguous.'}
    $disk=$matches[0]
    if(([string]$disk.Path).Trim() -cne $Expected.Path -or ([string]$disk.FriendlyName).Trim() -cne $Expected.Model -or
        $disk.Size -ne $Expected.Size -or $disk.LogicalSectorSize -ne 512 -or $disk.BusType -ne 'USB' -or
        $disk.IsBoot -or $disk.IsSystem -or $disk.IsReadOnly -or $disk.IsClustered){throw 'Freshly written drive identity changed.'}
    if($disk.IsOffline){Set-Disk -InputObject $disk -IsOffline $false -ErrorAction Stop}
    Update-Disk -Number $disk.Number -ErrorAction Stop
    $again=@(Get-Disk -ErrorAction Stop|Where-Object{([string]$_.SerialNumber).Trim() -ieq $Expected.Serial})
    if($again.Count -ne 1 -or ([string]$again[0].Path).Trim() -cne $Expected.Path -or $again[0].IsOffline){throw 'Windows did not bring the verified drive online.'}
}
function GetNexusGuiOfflineState($Expected) {
    try{
        $matches=@(Get-Disk -ErrorAction Stop|Where-Object{([string]$_.SerialNumber).Trim() -ieq $Expected.Serial -and ([string]$_.Path).Trim() -ceq $Expected.Path})
        if($matches.Count -eq 1){return [bool]$matches[0].IsOffline}
    }catch{}
    return $null
}
