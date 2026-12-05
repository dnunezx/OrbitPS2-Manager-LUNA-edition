param([Parameter(Mandatory=$true)][string]$RequestPath,[Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{64}$')][string]$RequestSha256)
$ErrorActionPreference='Stop'
if($RequestPath.Contains('"')){throw 'Invalid request path.'}
$runner=Join-Path $PSScriptRoot 'Invoke-Nexus-PackageJob.ps1'
$arguments='-NoProfile -ExecutionPolicy Bypass -File "'+$runner+'" -RequestPath "'+$RequestPath+'" -RequestSha256 '+$RequestSha256
$child=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -Verb RunAs -WindowStyle Hidden -ArgumentList $arguments -Wait -PassThru
if($child.ExitCode -ne 0){throw ('Nexus disk helper exited with code '+$child.ExitCode)}
