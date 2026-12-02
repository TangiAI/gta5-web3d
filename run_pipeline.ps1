param(
    [string]$GtavDir = $env:GTAV_DIR,
    [string]$Bbox = "",
    [switch]$All = $true,
    [switch]$SkipExtract,
    [switch]$ForceExtract,
    [switch]$SkipEnv,
    [switch]$Resume = $true,
    [int]$Workers = 4,
    [int]$MaxTex = 512,
    [double]$ChunkSize = 150.0,
    [int]$InstancedThreshold = 4
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$PyScript = Join-Path $Root "run_pipeline.py"

$pyArgs = @(
    "-u", $PyScript,
    "--workers", $Workers,
    "--max-tex", $MaxTex,
    "--chunk-size", $ChunkSize,
    "--instanced-threshold", $InstancedThreshold
)

if (-not [string]::IsNullOrWhiteSpace($GtavDir)) {
    $pyArgs += @("--gtav", $GtavDir)
}

if (-not [string]::IsNullOrWhiteSpace($Bbox)) {
    $pyArgs += @("--bbox", $Bbox)
} else {
    $pyArgs += "--all"
}

if ($SkipExtract) { $pyArgs += "--skip-extract" }
if ($ForceExtract) { $pyArgs += "--force-extract" }
if ($SkipEnv) { $pyArgs += "--skip-env" }
if ($Resume) { $pyArgs += "--resume" } else { $pyArgs += "--no-resume" }

python @pyArgs
exit $LASTEXITCODE
