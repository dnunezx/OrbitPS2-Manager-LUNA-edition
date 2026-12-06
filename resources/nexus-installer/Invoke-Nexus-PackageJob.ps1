# SPDX-License-Identifier: MIT
param([Parameter(Mandatory=$true)][string]$RequestPath,
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{64}$')][string]$RequestSha256,
    [switch]$FileBackedTest)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath
. (Join-Path $PSScriptRoot 'Nexus-Gui-Bridge.ps1')
. (Join-Path $PSScriptRoot 'Nexus-EngineEnvelope.ps1')
. (Join-Path $PSScriptRoot 'Install-NexusPs1Support.ps1')
$request = $null; $engine = $null; $lock = $null; $locked = $false; $requestLock = $null
try {
    $requestLock = [IO.File]::Open($RequestPath, 'Open', 'Read', 'Read')
    if ($requestLock.Length -gt 65536 -or (GetNexusEngineHash $requestLock) -cne $RequestSha256) { throw 'Operation request changed.' }
    $mode = ([Text.Encoding]::UTF8.GetString((ReadNexusEngineBytes $requestLock)) | ConvertFrom-Json).mode
    if ($mode -cnotin 'fresh','update') { throw 'Invalid Nexus operation.' }
    $request = ReadNexusGuiRequest $RequestPath $RequestSha256 $mode
    if (!$request.engineEnvelope) {
        if ($FileBackedTest) { throw 'File-backed preview requires a signed package engine.' }
        & (Join-Path $PSScriptRoot 'Run-Nexus-Gui-Job.ps1') -RequestPath $RequestPath -RequestSha256 $RequestSha256
        Complete-NexusPs1Support $request $request.imagePath
        return
    }
    if ($FileBackedTest) {
        if ($request.target.kind -cne 'file-model') { throw 'An ordinary-file model is required.' }
        $stage = Join-Path ([IO.Path]::GetTempPath()) ('Orbit-Engine-' + $request.id)
        $null = New-Item -ItemType Directory -Path $stage
    } else {
        $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator access is required.' }
        $null = ResolveNexusGuiTarget $request
        if ($mode -ceq 'fresh' -and $request.confirmation.Trim().ToUpperInvariant() -cne ('FORMAT ' + $request.target.Serial).ToUpperInvariant()) { throw 'Fresh Install confirmation differs.' }
        $stage = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) ('Orbit-Nexus-Engine-' + $request.id)
        if (Test-Path -LiteralPath $stage) { throw 'The retained engine job already exists. Recover the existing job.' }
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetAccessRuleProtection($true,$false)
        foreach ($sid in 'S-1-5-18','S-1-5-32-544') {
            $identity = [Security.Principal.SecurityIdentifier]::new($sid)
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
        }
        $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
        $null = [IO.Directory]::CreateDirectory($stage,$acl)
        $stagedItem = Get-Item -LiteralPath $stage -Force
        $actualAcl = Get-Acl -LiteralPath $stage
        if (($stagedItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !$actualAcl.AreAccessRulesProtected -or
            $actualAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne 'S-1-5-32-544') { throw 'Engine staging ownership differs.' }
        foreach ($rule in $actualAcl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -cnotin 'S-1-5-18','S-1-5-32-544') { throw 'Engine staging has unexpected access.' }
        }
    }
    # The legacy engine acquires its own disk mutex. This lock serializes package-engine launches.
    $lock = [Threading.Mutex]::new($false, 'Local\OrbitNexusPackageEngine')
    try { $locked = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Another package engine is running.' }
    WriteNexusGuiJson (Join-Path $request.folder 'progress.json') @{id=$request.id;phase='checking';message='Verifying the signed package engine…';percent=$null}
    $engine = StageNexusEngine $request $stage (Join-Path $PSScriptRoot 'nexus-release-public.xml')
    WriteNexusGuiJson (Join-Path $request.folder 'engine-receipt.json') @{id=$request.id;engineVersion=$engine.version;envelopeSha256=$request.engineEnvelopeSha256;stage=$stage}
    $childFolder = Join-Path $stage ('jobs/' + $request.id)
    $null = New-Item -ItemType Directory -Path $childFolder
    $childRequest = [Text.Encoding]::UTF8.GetString((ReadNexusEngineBytes $requestLock)) | ConvertFrom-Json
    $childRequest.imagePath = $engine.image
    $childPath = Join-Path $childFolder 'request.json'
    WriteNexusGuiJson $childPath $childRequest
    $childHash = (Get-FileHash -LiteralPath $childPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $childLock = [IO.File]::Open($childPath,'Open','Read','Read')
    try {
        WriteNexusGuiJson (Join-Path $request.folder 'progress.json') @{id=$request.id;phase='planning';message='Running the verified package engine…';percent=$null}
        $engineExit = InvokeNexusEngineProcess $engine.entry $childPath $childHash $request.folder
        foreach ($name in 'result.json','progress.json','outcome.json') {
            $receipt = Join-Path $childFolder $name
            if (Test-Path -LiteralPath $receipt) {
                $value = Get-Content -Raw -LiteralPath $receipt -Encoding UTF8 | ConvertFrom-Json
                if ($value.id -cne $request.id) { throw 'Package engine returned a different job identity.' }
                WriteNexusGuiJson (Join-Path $request.folder $name) $value
            }
        }
        if ($engineExit -ne 0) {
            $resultFile = Join-Path $request.folder 'result.json'
            if (!(Test-Path -LiteralPath $resultFile)) { throw 'Package engine stopped before reporting a verified result. Inspect the operation log.' }
            $reported = Get-Content -Raw -LiteralPath $resultFile -Encoding UTF8 | ConvertFrom-Json
            throw ('Package engine failed: ' + $reported.error)
        }
        if (!(Test-Path -LiteralPath (Join-Path $request.folder 'result.json'))) { throw 'Package engine did not report a verified result.' }
    } finally { $childLock.Dispose() }
    if (!$FileBackedTest) { Complete-NexusPs1Support $request $engine.image }
} catch {
    if ($request) { WriteNexusGuiJson (Join-Path $request.folder 'result.json') @{id=$request.id;ok=$false;error=$_.Exception.Message} }
    throw
} finally {
    if ($engine) { foreach ($handle in $engine.handles) { $handle.Dispose() } }
    if ($locked) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
    if ($requestLock) { $requestLock.Dispose() }
}
