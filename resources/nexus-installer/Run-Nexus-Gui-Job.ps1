param([Parameter(Mandatory=$true)][string]$RequestPath,[Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{64}$')][string]$RequestSha256)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'Nexus-Gui-Bridge.ps1')
$failure=$null;$request=$null
try{
    $mode=(Get-Content -LiteralPath $RequestPath -Raw -Encoding UTF8|ConvertFrom-Json).mode
    if($mode -notin 'fresh','update'){throw 'Invalid Nexus operation.'}
    $request=ReadNexusGuiRequest $RequestPath $RequestSha256 $mode
    Start-Transcript -LiteralPath (Join-Path $request.folder 'operation.log') -Force|Out-Null
    $transcript=$true
    Write-Host ('Nexus '+$mode+' — '+$request.target.Model+' — serial '+$request.target.Serial)
    WriteNexusGuiJson (Join-Path $request.folder 'progress.json') @{id=$request.id;phase='checking';message='Checking the selected package and drive…';percent=$null}
    $arguments=@{GuiRequestPath=$RequestPath;GuiRequestSha256=$RequestSha256}
    if($mode -eq 'fresh'){& (Join-Path $PSScriptRoot 'Install-Nexus-Spare.ps1') @arguments -Install}
    else{& (Join-Path $PSScriptRoot 'Prepare-Nexus-Update.ps1') @arguments -Apply}
}catch{$failure=$_.Exception.Message;Write-Host $failure}
finally{
    if($transcript){Stop-Transcript|Out-Null}
    if($request){
        $outcome=$null
        try{$outcome=Get-Content -LiteralPath (Join-Path $request.folder 'outcome.json') -Raw -Encoding UTF8|ConvertFrom-Json}catch{}
        $ok=[bool]($outcome -and $outcome.ok -and !$failure)
        $errorText=if($failure){$failure}elseif($outcome.error){$outcome.error}else{'Disk helper finished without a verified result.'}
        WriteNexusGuiJson (Join-Path $request.folder 'result.json') ([ordered]@{id=$request.id;ok=$ok;error=if($ok){$null}else{$errorText}
            message=if($ok){if($outcome.diskOffline -eq $true){'Disk changes verified. Windows could not bring the drive online.'}elseif($outcome.diskOffline -eq $false){'Disk changes verified. The drive is online.'}else{'Disk changes verified. Windows online state could not be confirmed.'}}else{$errorText}
            receipt=$outcome.receipt;diskOffline=$outcome.diskOffline;warning=$outcome.warning;rollbackVerified=[bool]$outcome.rollbackVerified})
    }
}
if($failure){exit 1}
