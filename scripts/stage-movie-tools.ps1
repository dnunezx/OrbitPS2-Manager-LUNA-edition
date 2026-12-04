# Build the Windows helper used by Import Media. Optionally stage the pinned FFmpeg executables.
param([string]$FfmpegDirectory = $env:ORBIT_FFMPEG_DIR)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$source = Join-Path $root 'native/movie-tools'
$out = Join-Path $root 'resources/movie-tools'
$vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio/Installer/vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw 'Visual C++ Build Tools are required to build the Movie Channel helper.' }
$null = New-Item -ItemType Directory -Path $out -Force
Push-Location $out
try {
    & cmd.exe /d /c ('call "{0}\VC\Auxiliary\Build\vcvars64.bat" && cl /nologo /utf-8 /O2 /MT /W4 /D_CRT_SECURE_NO_WARNINGS /I"{1}" "{1}\movie-file.c" "{1}\movie_probe.c" /Fe:movie-file.exe' -f $vs,$source)
    if ($LASTEXITCODE) { throw 'Movie Channel helper build failed.' }
    Remove-Item -LiteralPath 'movie-file.obj','movie_probe.obj'
} finally { Pop-Location }
Copy-Item -LiteralPath (Join-Path $source 'LICENSE') -Destination (Join-Path $out 'Movie-Tools-LICENSE')

if ($FfmpegDirectory) {
    $ffmpeg = Join-Path $FfmpegDirectory 'bin/ffmpeg.exe'
    $ffprobe = Join-Path $FfmpegDirectory 'bin/ffprobe.exe'
    if ((Get-FileHash -LiteralPath $ffmpeg).Hash -ne 'AD8F211BC894755E0061C55AB280AE00E8D3D4F15A8CC4372B24CFA247B5942E' -or
        (Get-FileHash -LiteralPath $ffprobe).Hash -ne '9DF3B0B5275E830961DF6D94E1F7A71121A7ABD5FF708E9FEC8A0B6084A55015') {
        throw 'Expected the pinned Windows FFmpeg 8.1.2 full build.'
    }
    Copy-Item -LiteralPath $ffmpeg,$ffprobe -Destination $out
    Copy-Item -LiteralPath (Join-Path $FfmpegDirectory 'LICENSE') -Destination (Join-Path $out 'FFmpeg-LICENSE')
}
