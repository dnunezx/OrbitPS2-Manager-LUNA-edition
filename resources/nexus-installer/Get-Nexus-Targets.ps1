param([switch]$PackageEngine)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Nexus-DiskGeometry.ps1')
$gameOffset=8623489024L
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
function GetNexusTargets {
    $rows=@(Get-Disk -ErrorAction Stop | ForEach-Object {
        $disk=$_
        $reasons=@(
            if($disk.IsBoot -or $disk.IsSystem){'Windows boot/system disk'}
            if($disk.BusType -ne 'USB'){'Requires USB-to-SATA for this profile'}
            if (!$PackageEngine) { GetNexusCapacityReason $disk.Size }
            if(!$PackageEngine -and $disk.LogicalSectorSize -ne 512){'Requires 512-byte logical sectors'}
            if($disk.IsReadOnly){'Drive is read-only'}
            if($disk.IsClustered){'Drive belongs to a Windows cluster'}
            if(!([string]$disk.SerialNumber).Trim() -or !([string]$disk.UniqueId).Trim() -or !([string]$disk.Path).Trim()){'Drive identity is incomplete'}
        )
        $updateReasons=@($reasons)
        if(!$PackageEngine -and ($disk.PartitionStyle -ne 'MBR' -or $disk.NumberOfPartitions -ne 3)){$updateReasons+='Requires an existing Nexus hybrid layout'}
        $storage=$null
        if(!$disk.IsBoot -and !$disk.IsSystem -and $disk.PartitionStyle -eq 'MBR'){
            try {
                $games=@(Get-Partition -DiskNumber $disk.Number -ErrorAction Stop | Where-Object {$_.Offset -eq $gameOffset -and $_.Size -ge 64MB -and $_.Size -le $disk.Size-$gameOffset})
                if($games.Count -eq 1){
                    $storage=[ordered]@{reservationBytes=[long]$games[0].Offset;gamesBytes=[long]$games[0].Size;usedBytes=$null;freeBytes=$null}
                    $volume=@(Get-Volume -Partition $games[0] -ErrorAction Stop | Where-Object {$_.FileSystem -eq 'exFAT' -and $_.Size -gt 0})
                    if($volume.Count -eq 1 -and $volume[0].SizeRemaining -ge 0 -and $volume[0].SizeRemaining -le $volume[0].Size){
                        $storage.usedBytes=[long]($volume[0].Size-$volume[0].SizeRemaining)
                        $storage.freeBytes=[long]$volume[0].SizeRemaining
                    }
                }
            }catch{}
        }
        [ordered]@{Number=[int]$disk.Number;Model=([string]$disk.FriendlyName).Trim();Serial=([string]$disk.SerialNumber).Trim()
            UniqueId=([string]$disk.UniqueId).Trim();Path=([string]$disk.Path).Trim();Size=[long]$disk.Size
            PartitionStyle=[string]$disk.PartitionStyle;Partitions=[int]$disk.NumberOfPartitions;IsOffline=[bool]$disk.IsOffline
            LogicalSectorSize=[int]$disk.LogicalSectorSize;PhysicalSectorSize=[int]$disk.PhysicalSectorSize
            FreshEligible=($reasons.Count -eq 0);UpdateEligible=($updateReasons.Count -eq 0)
            FreshReasons=@($reasons);UpdateReasons=@($updateReasons);Storage=$storage}
    })
    ConvertTo-Json -InputObject @($rows) -Depth 5 -Compress
}
GetNexusTargets
