# SPDX-License-Identifier: MIT
param([Parameter(Mandatory=$true)][string]$Installer, [Parameter(Mandatory=$true)][string]$FixtureRoot)
$ErrorActionPreference = 'Stop'
. (Join-Path $Installer 'Nexus-Gui-Bridge.ps1')
. (Join-Path $Installer 'Install-NexusPs1Support.ps1')

function Assert-True($Condition,[string]$Message) { if (!$Condition) { throw $Message } }
function Get-NexusPs1GameVolume($Expected,[string]$Mode) {
    Assert-True ($Expected.kind -ceq 'file-model') 'Test only accepts ordinary-file fixtures.'
    return $Expected.path
}
function Hash-File([string]$Path) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }

$root = Join-Path $FixtureRoot ([Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$image = Join-Path $root 'system.img'
$manifest = Join-Path $root 'nexus-package.json'
[IO.File]::WriteAllText($manifest,'{"version":3,"required":{"nativeRuntimes":[{"name":"PP.NEXUS.PSX"}]}}')
$resultPath = Join-Path $root 'result.json'
$receipt = Join-Path $root 'inspection.json'
$request = @{folder=$root;id='fixture';mode='fresh';manifestSha256=(Hash-File $manifest);target=@{kind='file-model';path=(Join-Path $root 'fresh')}}
$null = New-Item -ItemType Directory -Path $request.target.path

WriteNexusGuiJson $resultPath @{id='fixture';ok=$false;message='Failed';receipt=$receipt}
Complete-NexusPs1Support $request $image
Assert-True (!(Test-Path -LiteralPath (Join-Path $request.target.path 'POPS'))) 'A failed installation created PS1 files.'

WriteNexusGuiJson $resultPath @{id='fixture';ok=$true;message='Disk verified';receipt=$receipt}
Complete-NexusPs1Support $request $image
$fresh = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
Assert-True ($fresh.ok -and !$fresh.warning -and $fresh.message -like '*copy your own POPS.ELF and IOPRP252.IMG*') 'Fresh setup did not tell the user which files to supply.'
$pops = Join-Path $request.target.path 'POPS'
$markerPath = Join-Path $pops 'PSXCORE.VOLUME'
$card0 = Join-Path $pops 'CARDS/NX_SHARED/card0.vmc'
$card1 = Join-Path $pops 'CARDS/NX_SHARED/card1.vmc'
$game = Join-Path $pops 'existing.VCD'
$popsElf = Join-Path $pops 'POPS.ELF'
$iop = Join-Path $pops 'IOPRP252.IMG'
foreach ($file in $popsElf,$iop) { Assert-True (!(Test-Path -LiteralPath $file)) "Unexpected user-supplied file $file" }
foreach ($file in $card0,$card1) {
    Assert-True ((Hash-File $file) -ieq 'ac0dbcb89e54bcddf7c698fb6fe52cb0ca71977dba2d28e521d6ed556c7a11b5') "Card format differs for $file"
}
$marker = [IO.File]::ReadAllBytes($markerPath)
$sha = [Security.Cryptography.SHA256]::Create()
try {
    Assert-True ($marker.Length -eq 64 -and [Text.Encoding]::ASCII.GetString($marker,0,4) -ceq 'NPXV' -and $marker[4] -eq 1) 'Invalid marker header.'
    Assert-True ([Convert]::ToBase64String($sha.ComputeHash($marker,0,24)) -ceq [Convert]::ToBase64String($marker[24..55])) 'Invalid marker checksum.'
} finally { $sha.Dispose() }
Assert-True ((Install-NexusPs1Support $request.target.path) -eq 0) 'Repeat provisioning wrote files.'

# Model an RC8 upgrade with one missing card and one missing user-supplied file.
$request.mode='update'
[IO.File]::WriteAllText($card0,'Existing memory card bytes')
[IO.File]::WriteAllText($game,'Existing PS1 game bytes')
[IO.File]::WriteAllText($popsElf,'User-provided POPS.ELF fixture')
$before = @{}
foreach ($file in $card0,$game,$popsElf,$markerPath) { $before[$file] = Hash-File $file }
[IO.File]::Delete($card1)
WriteNexusGuiJson $resultPath @{id='fixture';ok=$true;message='Disk verified';receipt=$receipt}
Complete-NexusPs1Support $request $image
$update = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
Assert-True ($update.ok -and !$update.warning -and (Test-Path -LiteralPath $card1) -and !(Test-Path -LiteralPath $iop)) 'Update did not add only the missing card.'
Assert-True ($update.message -like '*copy your own IOPRP252.IMG*' -and $update.message -notlike '*copy your own POPS.ELF*') 'Update did not report only the missing user-supplied file.'
foreach ($file in $before.Keys) { Assert-True ((Hash-File $file) -ceq $before[$file]) "Changed existing bytes in $file" }
[IO.File]::WriteAllText($iop,'User-provided IOPRP252.IMG fixture')
$before[$iop] = Hash-File $iop
WriteNexusGuiJson $resultPath @{id='fixture';ok=$true;message='Disk verified';receipt=$receipt}
Complete-NexusPs1Support $request $image
$complete = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
Assert-True ($complete.message -ceq 'Disk verified' -and (Hash-File $iop) -ceq $before[$iop]) 'Complete user-supplied files were not left alone.'

# A lost marker is restored with the identity carried in the verified update receipt.
$identity = 'd2b9cc8d05df4bff9e9ac6abb45d14c2'
[IO.File]::Delete($markerPath)
WriteNexusGuiJson $receipt @{ps1_catalog_marker=$identity;ps1_catalog_marker_unavailable=$false}
Complete-NexusPs1Support $request $image
$restored = [BitConverter]::ToString([IO.File]::ReadAllBytes($markerPath),8,16).Replace('-','').ToLowerInvariant()
Assert-True ($restored -ceq $identity) 'The saved catalog identity was not retained.'

[IO.File]::Delete($markerPath)
WriteNexusGuiJson $receipt @{ps1_catalog_marker=$null;ps1_catalog_marker_unavailable=$true}
Complete-NexusPs1Support $request $image
$blocked = Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json
Assert-True ($blocked.warning -like '*saved PS1 volume identity*' -and !(Test-Path -LiteralPath $markerPath)) 'An unreadable saved identity was replaced.'
Assert-True (!(Get-ChildItem -LiteralPath $request.target.path -Recurse -File -Filter '*.orbit-*.tmp')) 'A temporary support file escaped cleanup.'

[ordered]@{freshProvisioned=$true;updateAddedMissingOnly=$true;repeatWrites=0;preservedGameAndCards=$true;userRequiredFilesPreserved=$true;
    restoredSavedVolumeIdentity=$true;unreadableIdentityPreserved=$true;failedInstallWroteNothing=$true;physicalAccess=$false} | ConvertTo-Json
