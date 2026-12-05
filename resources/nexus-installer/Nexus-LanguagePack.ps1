# SPDX-License-Identifier: MIT
function ReadNexusLanguageEntry($Zip, [string]$Name, [long]$Limit) {
    $entry = $Zip.GetEntry($Name)
    if (!$entry -or $entry.Length -gt $Limit) { throw ('Invalid language pack entry: ' + $Name) }
    $stream = $entry.Open()
    try {
        $bytes = [byte[]]::new([int]$entry.Length)
        $offset = 0
        while ($offset -lt $bytes.Length) {
            $read = $stream.Read($bytes, $offset, $bytes.Length - $offset)
            if (!$read) { throw ('Truncated language pack entry: ' + $Name) }
            $offset += $read
        }
        if ($stream.ReadByte() -ne -1) { throw ('Oversized language pack entry: ' + $Name) }
        return ,$bytes
    } finally { $stream.Dispose() }
}

function ExpandNexusLanguagePack($Selection, $Base, [string]$Destination, [string]$TrustKey) {
    if ($Selection.file -isnot [string] -or $Selection.file -cnotmatch '^[A-Za-z]:\\[^:]+$' -or
        [IO.Path]::GetExtension($Selection.file) -ine '.nexus-lang' -or $Selection.sha256 -cnotmatch '^[0-9a-f]{64}$') {
        throw 'Invalid local language pack selection.'
    }
    Add-Type -AssemblyName System.IO.Compression
    $file = [IO.File]::Open($Selection.file, 'Open', 'Read', 'Read')
    try {
        if ($file.Length -lt 1 -or $file.Length -gt 32MB -or (GetNexusEngineHash $file) -cne $Selection.sha256) {
            throw 'Language pack changed after selection.'
        }
        $zip = [IO.Compression.ZipArchive]::new($file, 'Read', $true)
        try {
            $limits = [ordered]@{'nexus-package.json'=65536; 'nexus-package.sig'=384;
                'changed-blocks.nxj'=24MB; 'changed-blocks.nxj.sha256'=128}
            $allowed = @('language.json','language.sig') + @($limits.Keys)
            if ($zip.Entries.Count -ne $allowed.Length -or
                @($allowed | Where-Object { $name = $_; @($zip.Entries | Where-Object FullName -CEQ $name).Count -ne 1 }).Count) {
                throw 'Invalid language pack file list.'
            }
            $raw = ReadNexusLanguageEntry $zip 'language.json' 8192
            $signature = ReadNexusLanguageEntry $zip 'language.sig' 384
            $rsa = [Security.Cryptography.RSACryptoServiceProvider]::new()
            $rsa.PersistKeyInCsp = $false
            try {
                $rsa.FromXmlString([IO.File]::ReadAllText($TrustKey))
                if ($signature.Length -ne 384 -or !$rsa.VerifyData($raw,'SHA256',$signature)) { throw 'Language pack signature verification failed.' }
            } finally { $rsa.Dispose() }
            $doc = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
            if ($doc.format -cne 'nexus-language-pack' -or $doc.version -ne 1 -or
                $doc.profile -cne $Base.required.profile -or $doc.baseImageSha256 -cne $Base.system.sha256 -or
                $doc.files -isnot [array] -or $doc.files.Count -ne $limits.Count) {
                throw 'This language pack does not match the selected Nexus image and adapter.'
            }
            $null = New-Item -ItemType Directory -Path $Destination
            foreach ($name in $limits.Keys) {
                $pin = @($doc.files | Where-Object name -CEQ $name)
                $data = ReadNexusLanguageEntry $zip $name $limits[$name]
                $stream = [IO.MemoryStream]::new($data, $false)
                try {
                    if ($pin.Count -ne 1 -or $pin[0].bytes -ne $data.Length -or $pin[0].sha256 -cne (GetNexusEngineHash $stream)) {
                        throw ('Language payload checksum differs: ' + $name)
                    }
                } finally { $stream.Dispose() }
                [IO.File]::WriteAllBytes((Join-Path $Destination $name), $data)
            }
        } finally { $zip.Dispose() }
    } finally { $file.Dispose() }
}
