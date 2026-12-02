param(
  [Parameter(Mandatory = $true)]
  [string]$SourceRoot
)

$ErrorActionPreference = 'Stop'
$ExitCode = 1
$BackupRoot = $null
$Lock = $null
$RetainBackup = $false
$PreviousEntries = New-Object 'System.Collections.Generic.List[string]'
$ResetControls = New-Object 'System.Collections.Generic.List[string]'

# This is the runtime projection in package-windows-release.ps1. Only these
# entries and setup's node_modules may be replaced. State shares the same root.
$SourceDirectories = @('apps', 'packages', 'local-timing', 'scripts', 'config')
$SourceFiles = @(
  'docs\OTA-UPDATES.md', '.sthang\product-manifest.json', '.sthang\macos-release-build.json', '.env.example',
  'package.json', 'package-lock.json', 'INSTALL-NEW-PC.bat', 'setup-windows.bat',
  'setup-local-timing-windows.bat', 'run-windows.bat', 'STOP-STHANG-STUDIO.bat',
  'STOP-KHMER-CAPTION-STUDIO.bat', 'README.md', 'LICENSE', 'PRIVACY.md',
  'SECURITY.md', 'SUPPORT.md', 'THIRD_PARTY_NOTICES.md', 'TRADEMARKS.md'
)

function Move-Entry([string]$From, [string]$To) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($To)) | Out-Null
  if ([IO.Directory]::Exists($From)) { [IO.Directory]::Move($From, $To) }
  else { [IO.File]::Move($From, $To) }
}

function Restore-ServerEnv {
  if (-not $HadServerEnv) { return }
  try {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($ServerEnv)) | Out-Null
    [IO.File]::Copy($ServerEnvBackup, $ServerEnv, $true)
  } catch {
    $script:RetainBackup = $true
    throw "Studio could not restore the advanced settings file. Your .env backup is at $ServerEnvBackup"
  }
}

try {
  $SourceRoot = (Resolve-Path -LiteralPath $SourceRoot).Path
  if (-not $env:LOCALAPPDATA) { throw 'Windows local app storage could not be located for this user.' }
  $StudioRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Sthang Studio'))
  $InstallRoot = Join-Path $StudioRoot 'app'
  if (($SourceRoot.TrimEnd('\') + '\').StartsWith(($InstallRoot + '\'), [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Run this installer from the extracted release package outside the installed app folder.'
  }
  foreach ($name in $SourceDirectories) {
    if (-not (Test-Path -LiteralPath (Join-Path $SourceRoot $name) -PathType Container)) {
      throw "The packaged Sthang Studio directory is missing: $name"
    }
  }
  foreach ($name in @('INSTALL-NEW-PC.bat', 'scripts\install-new-pc.ps1', 'setup-windows.bat',
    'setup-local-timing-windows.bat', 'run-windows.bat', 'package.json', 'package-lock.json', '.env.example')) {
    if (-not (Test-Path -LiteralPath (Join-Path $SourceRoot $name) -PathType Leaf)) {
      throw "The packaged Sthang Studio file is missing: $name"
    }
  }
  $SourceFiles = @($SourceFiles | Where-Object { Test-Path -LiteralPath (Join-Path $SourceRoot $_) -PathType Leaf })

  [IO.Directory]::CreateDirectory($StudioRoot) | Out-Null
  $Lock = [IO.FileStream]::new((Join-Path $StudioRoot '.manual-install.lock'), [IO.FileMode]::OpenOrCreate,
    [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
  [IO.Directory]::CreateDirectory($InstallRoot) | Out-Null
  $BackupRoot = Join-Path $StudioRoot ('.manual-install-' + [Guid]::NewGuid().ToString('N'))
  $Previous = Join-Path $BackupRoot 'previous'
  $Discard = Join-Path $BackupRoot 'incomplete'
  [IO.Directory]::CreateDirectory($Previous) | Out-Null
  $ServerEnv = Join-Path $InstallRoot 'apps\server\.env'
  $HadServerEnv = [IO.File]::Exists($ServerEnv)
  $ServerEnvBackup = Join-Path $BackupRoot 'server.env.backup'
  if ($HadServerEnv) { [IO.File]::Copy($ServerEnv, $ServerEnvBackup) }

  Write-Host 'Installing Sthang Studio into your Windows user profile...' -ForegroundColor Cyan
  # Same-volume renames retain the actual working dependencies, including npm
  # workspace junctions. Record each acquired entry before touching the next.
  foreach ($name in ($SourceDirectories + $SourceFiles + 'node_modules')) {
    $installed = Join-Path $InstallRoot $name
    if (Test-Path -LiteralPath $installed) {
      Move-Entry $installed (Join-Path $Previous $name)
    }
    $PreviousEntries.Add($name)
  }
  foreach ($name in ($SourceDirectories + $SourceFiles)) {
    $installed = Join-Path $InstallRoot $name
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($installed)) | Out-Null
    Copy-Item -LiteralPath (Join-Path $SourceRoot $name) -Destination $installed -Recurse -Force
  }

  Restore-ServerEnv
  Write-Host 'Application files are ready. Starting Windows setup...' -ForegroundColor Cyan
  Push-Location -LiteralPath $InstallRoot
  try {
    & $env:ComSpec /d /c '.\INSTALL-NEW-PC.bat'
    if ($LASTEXITCODE -ne 0) { throw "Sthang Studio setup stopped with exit code $LASTEXITCODE." }
  } finally {
    Pop-Location
    Restore-ServerEnv
  }

  # Return launch authority to the manual baseline only after setup succeeds.
  $UpdateRoot = Join-Path $InstallRoot 'updates'
  foreach ($name in @('transaction.json', 'pending-install.json', 'rollback.json', 'last-failure.json', 'active.json')) {
    $control = Join-Path $UpdateRoot $name
    if (Test-Path -LiteralPath $control) {
      Move-Entry $control (Join-Path $Previous "updates\$name")
      $ResetControls.Add($name)
    }
  }
  Write-Host 'Sthang Studio is installed. You can delete the downloaded setup folder now.' -ForegroundColor Green
  $ExitCode = 0
} catch {
  Write-Host 'Sthang Studio installation could not finish.' -ForegroundColor Red
  Write-Host $_.Exception.Message -ForegroundColor Yellow
  try {
    foreach ($name in $PreviousEntries) {
      $installed = Join-Path $InstallRoot $name
      if (Test-Path -LiteralPath $installed) { Move-Entry $installed (Join-Path $Discard $name) }
      $saved = Join-Path $Previous $name
      if (Test-Path -LiteralPath $saved) { Move-Entry $saved $installed }
    }
    foreach ($name in $ResetControls) {
      Move-Entry (Join-Path $Previous "updates\$name") (Join-Path $UpdateRoot $name)
    }
  } catch {
    $RetainBackup = $true
    Write-Warning "Could not completely restore the previous installation. Recovery files are at $BackupRoot"
  }
} finally {
  try {
    if ($BackupRoot -and -not $RetainBackup -and [IO.Directory]::Exists($BackupRoot)) {
      # Directory.Delete unlinks directory junctions without walking into them.
      [IO.Directory]::Delete($BackupRoot, $true)
    }
  } catch {
    Write-Warning "Studio could not clean up the installation backup at $BackupRoot"
  } finally {
    if ($Lock) { $Lock.Dispose() }
  }
}
exit $ExitCode
