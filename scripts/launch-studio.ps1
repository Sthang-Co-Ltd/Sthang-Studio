param()
$ErrorActionPreference = 'Stop'
$InstallRoot = Split-Path -Parent $PSScriptRoot
$UpdateRoot = Join-Path $InstallRoot 'updates'
$ActiveFile = Join-Path $UpdateRoot 'active.json'
$PendingFile = Join-Path $UpdateRoot 'pending-install.json'
$BrokerVersion = '1.0.0'
$ActivationLaunch = $env:STHANG_STUDIO_UPDATE_ACTIVATION -eq '1'
. (Join-Path $PSScriptRoot 'windows-managed-runtime.ps1')
$Node = Get-StudioManagedNode -NoDownload
$env:Path = (Split-Path -Parent $Node) + ';' + $env:Path

if (-not $ActivationLaunch) {
  & $Node (Join-Path $InstallRoot 'scripts\update-runtime.mjs') recover $InstallRoot
  if ($LASTEXITCODE -eq 43) {
    Write-Host 'A Studio installation or update is in progress.'
    exit 42 # run-windows.bat closes the redundant launcher without pausing.
  }
  if ($LASTEXITCODE -eq 44) { exit 1 } # Broker already printed manual recovery instructions.
  if ($LASTEXITCODE -ne 0) {
    throw 'Studio could not complete update recovery. Close any installer and try again.'
  }
}

# Activation launches skip recover because their parent holds the lock. A
# pending manual installation can never be a valid OTA activation target.
if (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $InstallRoot) '.manual-install-pending')) {
  throw 'Wait for setup to finish. If it stopped, run Install Sthang Studio.bat again from the extracted Windows package.'
}

$SourceRoot = $InstallRoot
$ActiveVersion = ''
if (Test-Path -LiteralPath $ActiveFile) {
  try {
    $Active = Get-Content -LiteralPath $ActiveFile -Raw | ConvertFrom-Json
    $Version = [string]$Active.version
    if ($Version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*))*))?$') {
      throw 'The active version is invalid.'
    }
    $Digest = ([string]$Active.manifestDigest).ToLowerInvariant()
    if ($Digest -notmatch '^[0-9a-f]{64}$') { throw 'The active manifest identity is invalid.' }
    $Relative = ([string]$Active.relativePath).Replace('/', '\')
    if ($Relative -ne "versions\$Version") { throw 'The active version path is invalid.' }
    $Candidate = [IO.Path]::GetFullPath((Join-Path $InstallRoot $Relative))
    $VersionsRoot = [IO.Path]::GetFullPath((Join-Path $InstallRoot 'versions'))
    $Expected = [IO.Path]::GetFullPath((Join-Path $VersionsRoot $Version))
    if (-not [string]::Equals($Candidate, $Expected, [StringComparison]::OrdinalIgnoreCase)) {
      throw 'The active version path is outside the immutable version area.'
    }
    $MarkerPath = Join-Path $Candidate '.sthang-update-version.json'
    $Marker = Get-Content -LiteralPath $MarkerPath -Raw | ConvertFrom-Json
    if ($Marker.schemaVersion -ne 1 -or [string]$Marker.version -ne $Version -or [string]$Marker.manifestDigest -ne $Digest) {
      throw 'The active immutable version marker is invalid.'
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Candidate 'scripts\dev.mjs'))) {
      throw 'The active version is incomplete.'
    }
    $SourceRoot = $Candidate
    $ActiveVersion = $Version
  } catch {
    Write-Host 'The active update pointer was invalid. The legacy installed version will be used.' -ForegroundColor Yellow
    $SourceRoot = $InstallRoot
    $ActiveVersion = ''
  }
}

$TypeScript = Join-Path $SourceRoot 'node_modules\typescript\bin\tsc'
$Python = Join-Path $SourceRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $TypeScript)) {
  throw 'Sthang Studio dependencies are not ready for the selected version. Use the manual Windows installer to repair the installation.'
}
if (-not (Test-Path -LiteralPath $Python)) {
  throw 'Local caption timing is not ready for the selected version. Use the manual Windows installer to repair the installation.'
}

$EnvironmentFile = Join-Path $InstallRoot 'apps\server\.env'
if (-not (Test-Path -LiteralPath $EnvironmentFile)) {
  $Example = Join-Path $InstallRoot '.env.example'
  if (-not (Test-Path -LiteralPath $Example)) { throw 'The optional Studio settings template is missing.' }
  New-Item -ItemType Directory -Path (Split-Path -Parent $EnvironmentFile) -Force | Out-Null
  Copy-Item -LiteralPath $Example -Destination $EnvironmentFile -Force
}

$TrustRootFile = Join-Path $InstallRoot 'config\update-trust-root.json'
if (-not (Test-Path -LiteralPath $TrustRootFile)) {
  Write-Host 'Automatic updates are disabled because the update verification file is missing. Starting local Studio services.' -ForegroundColor Yellow
}

$env:STHANG_STUDIO_INSTALL_ROOT = $InstallRoot
$env:STHANG_STUDIO_STATE_ROOT = $InstallRoot
$env:STHANG_STUDIO_ENV_FILE = $EnvironmentFile
$env:STHANG_STUDIO_UPDATE_TRUST_ROOT_FILE = $TrustRootFile
$env:STHANG_STUDIO_ACTIVE_VERSION = $ActiveVersion
$env:STHANG_STUDIO_BROKER_VERSION = $BrokerVersion
Remove-Item Env:STHANG_STUDIO_UPDATE_ACTIVATION -ErrorAction SilentlyContinue

# Windows puts machine PATH ahead of user PATH. Keep the installer's per-user
# FFmpeg fallback ahead of an incompatible machine copy on subsequent launches.
$LocalBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { $env:USERPROFILE }
$ManagedFFmpegRoot = Join-Path $LocalBase 'Sthang Studio\tools\ffmpeg\'
$FallbackBin = $env:Path -split ';' | Where-Object {
  $_.StartsWith($ManagedFFmpegRoot, [StringComparison]::OrdinalIgnoreCase) -and
    (Test-Path -LiteralPath (Join-Path $_ 'ffmpeg.exe') -PathType Leaf)
} | Select-Object -Last 1
if ($FallbackBin) { $env:Path = "$FallbackBin;$env:Path" }

Set-Location $SourceRoot
& $Node (Join-Path $SourceRoot 'scripts\dev.mjs')
$ExitCode = $LASTEXITCODE

if ($ExitCode -eq 42) {
  if (-not (Test-Path -LiteralPath $PendingFile)) {
    Write-Host 'Studio requested an update restart, but no verified pending release was found.' -ForegroundColor Red
    exit 1
  }
  Set-Location $InstallRoot
  & $Node (Join-Path $InstallRoot 'scripts\update-runtime.mjs') apply $PendingFile
  if ($LASTEXITCODE -eq 0) { exit 42 }
  exit 1
}

exit $ExitCode
