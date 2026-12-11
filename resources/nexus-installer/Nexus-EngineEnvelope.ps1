# SPDX-License-Identifier: MIT
# Trusted bootstrap code. Package code is loaded only after signature and hash checks.
function OpenNexusEngineFile([string]$Folder, [string]$Name, [long]$Bytes = -1) {
    if ($Name.Length -gt 200 -or @($Name.Split('/') | Where-Object {
        $_ -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$' -or $_.EndsWith('.') -or
        $_ -match '^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)'
    }).Count) { throw 'Invalid engine package path.' }
    $file = $Folder
    foreach ($part in $Name.Split('/')) {
        $file = Join-Path $file $part
        $item = Get-Item -LiteralPath $file -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Engine package links are unsupported.' }
    }
    if ($item.PSIsContainer -or ($Bytes -ge 0 -and $item.Length -ne $Bytes)) { throw ('Invalid engine file size: ' + $Name) }
    return [IO.File]::Open($file, 'Open', 'Read', 'Read')
}
function GetNexusEngineHash([IO.Stream]$Stream) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $Stream.Position = 0; return [BitConverter]::ToString($sha.ComputeHash($Stream)).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose(); $Stream.Position = 0 }
}
function ReadNexusEngineBytes([IO.Stream]$Stream) {
    $copy = [IO.MemoryStream]::new()
    try { $Stream.Position = 0; $Stream.CopyTo($copy); return ,$copy.ToArray() }
    finally { $copy.Dispose(); $Stream.Position = 0 }
}
function StageNexusEngine($Request, [string]$Stage, [string]$TrustKey) {
    $handles = [Collections.Generic.List[IDisposable]]::new()
    try {
        $folder = [IO.Path]::GetDirectoryName($Request.imagePath)
        if ($Request.engineEnvelope -cne (Join-Path $folder 'nexus-engine.json')) { throw 'Engine envelope location differs.' }
        $envelope = OpenNexusEngineFile $folder 'nexus-engine.json'
        $handles.Add($envelope)
        if ($envelope.Length -gt 65536 -or (GetNexusEngineHash $envelope) -cne $Request.engineEnvelopeSha256) { throw 'Engine envelope changed after selection.' }
        $raw = ReadNexusEngineBytes $envelope
        $signature = OpenNexusEngineFile $folder 'nexus-engine.sig' 384
        $handles.Add($signature)
        $rsa = [Security.Cryptography.RSACryptoServiceProvider]::new()
        $rsa.PersistKeyInCsp = $false
        try {
            $rsa.FromXmlString([IO.File]::ReadAllText($TrustKey))
            if (!$rsa.VerifyData($raw,'SHA256',(ReadNexusEngineBytes $signature))) { throw 'Nexus engine signature verification failed.' }
        } finally { $rsa.Dispose() }
        $doc = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
        if ($doc.format -cne 'nexus-engine-package' -or $doc.version -ne 1 -or $doc.engine.interface -ne 1 -or
            $doc.engine.version -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' -or $doc.engine.platform -cne 'win32' -or
            $doc.engine.arch -cne 'x64' -or ![Environment]::Is64BitProcess -or $doc.profile -cnotmatch '^[a-z0-9][a-z0-9-]{0,63}$' -or
            $doc.modes.fresh -cne $true -or $doc.modes.update -cne $true -or $doc.packageManifest -cne 'nexus-package.json' -or
            $doc.engine.entry -cnotmatch '^engine/.+\.ps1$' -or $doc.files -isnot [array] -or $doc.files.Count -lt 1 -or $doc.files.Count -gt 128 -or
            $doc.system.name -cne [IO.Path]::GetFileName($Request.imagePath) -or $doc.system.name.Contains('/') -or
            $doc.fresh.name.Contains('/') -or $doc.release -isnot [string] -or !$doc.release -or $doc.release.Length -gt 120) {
            throw 'Unsupported Nexus engine envelope, platform or interface.'
        }
        $seen = @{}
        foreach ($row in $doc.files) {
            if ($row.name -isnot [string] -or $seen.ContainsKey($row.name) -or
                $row.name -in 'nexus-engine.json','nexus-engine.sig' -or $row.sha256 -cnotmatch '^[0-9a-f]{64}$' -or
                $row.bytes -isnot [ValueType] -or $row.bytes -lt 0 -or $row.bytes -gt 9007199254740991 -or [long]$row.bytes -ne $row.bytes) {
                throw 'Invalid engine file declaration.'
            }
            $source = OpenNexusEngineFile $folder $row.name $row.bytes
            $handles.Add($source)
            if ((GetNexusEngineHash $source) -cne $row.sha256) { throw ('Engine package checksum differs: ' + $row.name) }
            $seen[$row.name] = $row
                $destination = Join-Path $Stage $row.name
                $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
                if ($row.name -ceq $doc.system.name -and [IO.Path]::GetPathRoot($Stage) -ieq [IO.Path]::GetPathRoot($folder)) {
                    $null = New-Item -ItemType HardLink -Path $destination -Target (Join-Path $folder $row.name)
                } else {
                    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Stage))
                    if ($drive.AvailableFreeSpace -lt $row.bytes + 33554432L) { throw 'Insufficient space to stage the signed package.' }
                    $output = [IO.File]::Open($destination,'CreateNew','Write','None')
                    try { $source.CopyTo($output); $output.Flush($true) } finally { $output.Dispose(); $source.Position = 0 }
                }
                $locked = OpenNexusEngineFile $Stage $row.name $row.bytes
                $handles.Add($locked)
                if ((GetNexusEngineHash $locked) -cne $row.sha256) { throw 'Staged engine checksum differs.' }
        }
        if (!$seen.ContainsKey($doc.engine.entry) -or !$seen.ContainsKey('nexus-package.json') -or !$seen.ContainsKey('nexus-package.sig') -or
            !$seen.ContainsKey($doc.system.name) -or !$seen.ContainsKey($doc.fresh.name) -or
            $seen['nexus-package.json'].sha256 -cne $Request.manifestSha256 -or
            $seen[$doc.system.name].bytes -le 0 -or $doc.reservationBytes -lt $seen[$doc.system.name].bytes -or
            $doc.fresh.diskBytes -le $doc.reservationBytes -or $Request.target.Size -le $doc.reservationBytes) { throw 'Incomplete engine package or target geometry.' }
        [IO.File]::WriteAllBytes((Join-Path $Stage 'nexus-engine.json'), $raw)
        [IO.File]::WriteAllBytes((Join-Path $Stage 'nexus-engine.sig'), (ReadNexusEngineBytes $signature))
        return [pscustomobject]@{entry=(Join-Path $Stage $doc.engine.entry);handles=$handles;version=$doc.engine.version;image=(Join-Path $Stage $doc.system.name)}
    } catch { foreach ($handle in $handles) { $handle.Dispose() }; throw }
}

function InvokeNexusEngineProcess([string]$Entry,[string]$RequestPath,[string]$Sha256,[string]$ProgressFolder) {
    $folder = [IO.Path]::GetDirectoryName($RequestPath)
    if ($Entry.Contains('"') -or $RequestPath.Contains('"')) { throw 'Invalid engine command path.' }
    $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $Entry + '" -RequestPath "' + $RequestPath + '" -RequestSha256 ' + $Sha256
    $child = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -ArgumentList $arguments -PassThru `
        -RedirectStandardOutput (Join-Path $folder 'engine.stdout.log') -RedirectStandardError (Join-Path $folder 'engine.stderr.log')
    # Keep the process handle alive so Windows PowerShell retains its exit code.
    $null = $child.Handle
    try {
        $last = ''
        do {
            try {
                $raw = [IO.File]::ReadAllText((Join-Path $folder 'progress.json'))
                if ($raw -cne $last) {
                    $progress = $raw | ConvertFrom-Json
                    if ($progress.id -cne [IO.Path]::GetFileName($folder)) { throw 'Engine progress identity differs.' }
                    WriteNexusGuiJson (Join-Path $ProgressFolder 'progress.json') $progress
                    $last = $raw
                }
            } catch [IO.IOException] { }
        } until ($child.WaitForExit(250))
        $child.WaitForExit()
        $child.Refresh()
        if ($null -eq $child.ExitCode) { throw 'The package engine exit code is unavailable.' }
        if ($child.ExitCode -ne 0) {
            $errors = [IO.File]::ReadAllText((Join-Path $folder 'engine.stderr.log'))
            [IO.File]::AppendAllText((Join-Path $ProgressFolder 'operation.log'),$errors)
        }
        return $child.ExitCode
    } finally {
        if (!$child.HasExited) { $child.WaitForExit() }
        $child.Dispose()
    }
}
