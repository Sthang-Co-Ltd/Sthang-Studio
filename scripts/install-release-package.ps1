param(
  [Parameter(Mandatory = $true)]
  [string]$SourceRoot
)

$ErrorActionPreference = 'Stop'
$ExitCode = 1
$Started = $false
$CleanupRoot = $null
$Lock = $null
$PriorBroker = $null
$RetainBackup = $false
$Controls = @('transaction.json', 'pending-install.json', 'rollback.json', 'last-failure.json', 'active.json')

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
$RecoveryEntries = $SourceDirectories + $SourceFiles + 'node_modules'

# Never interpret paths from a previous run. Inspect only fixed entries and
# their parents, without walking npm's junctions inside node_modules.
function Test-Entry([string]$Path) {
  try { $attributes = [IO.File]::GetAttributes($Path) }
  catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return $false }
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "Studio cannot safely recover through a linked path. Leave it in place and contact support: $Path"
  }
  return $true
}

function Assert-InstallPaths([string]$Root) {
  foreach ($name in @('docs', '.sthang', 'updates', 'apps', 'apps\server', 'apps\server\.env',
    'scripts', 'scripts\update-runtime.mjs')) {
    [void](Test-Entry (Join-Path $Root $name))
  }
}

function Move-Entry([string]$From, [string]$To) {
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($To)) | Out-Null
  if ([IO.Directory]::Exists($From)) { [IO.Directory]::Move($From, $To) }
  else { [IO.File]::Move($From, $To) }
}

function Restore-ServerEnv {
  if (-not $HadServerEnv) { return }
  try {
    Assert-InstallPaths $InstallRoot
    [void](Test-Entry $ServerEnvBackup)
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($ServerEnv)) | Out-Null
    [IO.File]::Copy($ServerEnvBackup, $ServerEnv, $true)
  } catch {
    $script:RetainBackup = $true
    throw 'Studio could not restore the advanced settings file.'
  }
}

function Test-SameSettings([string]$Reference) {
  if (-not (Test-Entry $Reference)) { return $false }
  return [Collections.StructuralComparisons]::StructuralEqualityComparer.Equals(
    [IO.File]::ReadAllBytes($ServerEnv), [IO.File]::ReadAllBytes($Reference))
}

function Restore-ManualInstall {
  # A same-volume rename is its own journal entry. After a second interruption,
  # only entries still in previous-v1 need restoring. Never overwrite a file.
  if (-not (Test-Entry $Previous) -or -not [IO.Directory]::Exists($Previous)) {
    throw "Unrecognized installation backup. Keep this folder and contact support: $BackupRoot"
  }
  foreach ($root in @($Previous, $Discard, $Absent)) {
    if (Test-Entry $root) { Assert-InstallPaths $root }
  }
  # A launcher or user may have created a new .env between attempts. Only a
  # restored copy or the untouched setup template is safe to set aside.
  if (-not $Started) {
    $savedApps = Test-Entry (Join-Path $Previous 'apps')
    $original = if ($savedApps) { Join-Path $Previous 'apps\server\.env' } else { $ServerEnv }
    if ((Test-Entry $ServerEnvBackup) -and -not [IO.File]::Exists($original)) {
      throw "Studio cannot locate the original settings. Keep this backup and contact support: $BackupRoot"
    }
    if (($savedApps -or (Test-Entry (Join-Path $Absent 'apps'))) -and (Test-Entry $ServerEnv) -and
        -not ($savedApps -and (Test-SameSettings $original)) -and
        -not (Test-SameSettings (Join-Path $InstallRoot '.env.example'))) {
      throw "Studio settings changed after setup stopped. Keep both the app and this backup and contact support: $BackupRoot"
    }
  }
  foreach ($name in $Controls) {
    if ((Test-Entry (Join-Path $Previous "updates\$name")) -and (Test-Entry (Join-Path $UpdateRoot $name))) {
      throw "Studio update settings changed after setup stopped. Keep this backup and contact support: $BackupRoot"
    }
  }
  foreach ($name in $Controls) {
    $saved = Join-Path $Previous "updates\$name"
    if (Test-Entry $saved) { Move-Entry $saved (Join-Path $UpdateRoot $name) }
  }
  foreach ($name in $RecoveryEntries) {
    $saved = Join-Path $Previous $name
    $present = Test-Entry $saved
    if (-not $present -and -not (Test-Entry (Join-Path $Absent $name))) { continue }
    $installed = Join-Path $InstallRoot $name
    if (Test-Entry $installed) { Move-Entry $installed (Join-Path $Discard $name) }
    if ($present) { Move-Entry $saved $installed }
  }
  # Restore the pre-lock broker only after all other repairs have completed.
  if (Test-Entry $SavedBroker) { Move-Entry $SavedBroker $brokerPath }
}

function Complete-ManualInstall {
  # Commit by renaming the whole journal out of the recovery slot. An exit
  # during cleanup must never roll back an already successful installation.
  $retired = Join-Path $StudioRoot ('.manual-finished-' + [Guid]::NewGuid().ToString('N'))
  [IO.Directory]::Move($BackupRoot, $retired)
  return $retired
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
  [void](Test-Entry $StudioRoot)
  [void](Test-Entry (Join-Path $StudioRoot '.manual-install.lock'))
  # No read/write/delete sharing. The setup command inherits the exclusive
  # handle when Windows creates it, so killing just this PowerShell process
  # cannot admit a retry while setup is still writing. No PID or stale flag.
  try {
    $Lock = [IO.File]::Open((Join-Path $StudioRoot '.manual-install.lock'), 'OpenOrCreate', 'ReadWrite', [IO.FileShare]::Inheritable)
  } catch [IO.IOException] {
    if (($_.Exception.GetBaseException().HResult -band 0xffff) -eq 32) {
      throw 'Another Studio installation or update is running. Try again when it finishes.'
    }
    throw
  }
  [IO.Directory]::CreateDirectory($InstallRoot) | Out-Null
  [void](Test-Entry $InstallRoot)
  Assert-InstallPaths $InstallRoot
  # Older Windows brokers never took the installation lock. Deny new reads
  # of their entry point before looking for an apply already running from it.
  # Share deletion so the normal backup/restore renames can proceed.
  $brokerPath = Join-Path $InstallRoot 'scripts\update-runtime.mjs'
  function Protect-InstalledBroker {
    if ([IO.File]::Exists($brokerPath)) {
      $script:PriorBroker = [IO.File]::Open($brokerPath, 'Open', 'Read', 'Delete')
    } elseif (-not [IO.Directory]::Exists((Join-Path $InstallRoot 'versions')) -and
              -not [IO.Directory]::Exists((Join-Path $InstallRoot 'scripts'))) {
      return
    }
    function Resolve-LongPath([string]$Value) {
      if (-not $Value -or -not [IO.Path]::IsPathRooted($Value)) { return $null }
      try {
        $full = [IO.Path]::GetFullPath($Value)
        if ($full.Length -gt 3) { $full = $full.TrimEnd('\') }
        $tail = New-Object 'System.Collections.Generic.List[string]'
        $cursor = $full
        while ($cursor -and -not (Test-Path -LiteralPath $cursor)) {
          $parent = [IO.Path]::GetDirectoryName($cursor)
          if (-not $parent -or $parent -eq $cursor) { return $full }
          $tail.Add([IO.Path]::GetFileName($cursor))
          $cursor = $parent
        }
        if (-not $cursor) { return $full }
        $resolved = (Get-Item -LiteralPath $cursor -Force).FullName
        if ($resolved.Length -gt 3) { $resolved = $resolved.TrimEnd('\') }
        for ($i = $tail.Count - 1; $i -ge 0; $i--) { $resolved = Join-Path $resolved $tail[$i] }
        return $resolved
      } catch { return $null }
    }
    # v0.91.0 can still write pending-install.json from an already open
    # session. Match only the launcher's exact two-argument Node command for
    # this baseline or one of its version folders, never a port or bare PID.
    $installed = Resolve-LongPath $InstallRoot
    if (-not $installed) { throw 'Studio could not check whether the previous version is still running.' }
    $part = '(?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*)'
    $version = '(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-' + $part + '(?:\.' + $part + ')*)?'
    $entry = '^' + [Regex]::Escape($installed) + '\\(?:versions\\' + $version + '\\)?scripts\\dev\.mjs$'
    $session = Get-CimInstance Win32_Process -Filter "Name = 'node.exe' AND CommandLine LIKE '%scripts%dev.mjs%'" |
      Where-Object {
        if ($_.CommandLine -notmatch '^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))\s*$') { return $false }
        $scriptPath = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
        if ($scriptPath -notmatch '^[A-Za-z]:[\\/].*[\\/]scripts[\\/]dev\.mjs$') { return $false }
        return (Resolve-LongPath $scriptPath) -imatch $entry
      } | Select-Object -First 1
    if ($session) {
      throw 'Studio is still running. Save your work, press Ctrl+C in the Sthang Studio command window and wait for it to stop before retrying setup.'
    }
    if (-not $PriorBroker) { return }
    $expectedBroker = Resolve-LongPath $brokerPath
    $expectedPending = Resolve-LongPath (Join-Path $InstallRoot 'updates\pending-install.json')
    $running = Get-CimInstance Win32_Process -Filter "Name = 'node.exe' AND CommandLine LIKE '%update-runtime.mjs%apply%'" |
      Where-Object {
        if ($_.CommandLine -notmatch '^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))\s+apply\s+(?:"([^"]+)"|(\S+))\s*$') { return $false }
        $argBroker = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
        $argPending = if ($Matches[3]) { $Matches[3] } else { $Matches[4] }
        return ($expectedBroker -and $expectedPending -and (Resolve-LongPath $argBroker) -ieq $expectedBroker -and (Resolve-LongPath $argPending) -ieq $expectedPending)
      } | Select-Object -First 1
    if ($running) { throw 'Another Studio installation or update is running. Try again when it finishes.' }
  }
  Protect-InstalledBroker
  $BackupRoot = Join-Path $StudioRoot '.manual-install-pending'
  $Previous = Join-Path $BackupRoot 'previous-v1'
  $Absent = Join-Path $BackupRoot 'absent'
  $Discard = Join-Path $BackupRoot 'incomplete'
  $SavedBroker = Join-Path $BackupRoot 'prior-update-runtime.mjs'
  $UpdateRoot = Join-Path $InstallRoot 'updates'
  $ServerEnv = Join-Path $InstallRoot 'apps\server\.env'
  $ServerEnvBackup = Join-Path $BackupRoot 'server.env.backup'
  # Older installers had no commit marker. Do not guess which version won.
  foreach ($legacy in [IO.Directory]::GetDirectories($StudioRoot, '.manual-install-*')) {
    if ([IO.Path]::GetFileName($legacy) -match '^\.manual-install-[0-9a-f]{32}$') {
      throw "An earlier setup left an unverified backup. Keep it and contact support before reinstalling: $legacy"
    }
  }
  if (Test-Entry $BackupRoot) {
    Write-Host 'Recovering the previous installation after interrupted setup...' -ForegroundColor Cyan
    # A replacement broker has the same installation lock. Release our file
    # handle for the directory rename and fence the restored broker again.
    if ($PriorBroker) { $PriorBroker.Dispose(); $PriorBroker = $null }
    Restore-ManualInstall
    $recovered = Complete-ManualInstall
    Write-Host "Previous installation restored. Files from interrupted setup were kept at $recovered"
    Protect-InstalledBroker
  }
  $stage = Join-Path $StudioRoot ('.manual-stage-' + [Guid]::NewGuid().ToString('N'))
  [IO.Directory]::CreateDirectory((Join-Path $stage 'previous-v1')) | Out-Null
  [IO.Directory]::Move($stage, $BackupRoot)
  $Started = $true
  $HadServerEnv = [IO.File]::Exists($ServerEnv)
  if ($HadServerEnv) { [IO.File]::Copy($ServerEnv, $ServerEnvBackup) }
  if ($PriorBroker) {
    # NTFS allows renaming the share-delete file, but cannot rename its parent
    # directory while that file is open. Preserve it separately for rollback.
    [IO.File]::Move($brokerPath, $SavedBroker)
    $PriorBroker.Dispose()
    $PriorBroker = $null
  }

  Write-Host 'Installing Sthang Studio into your Windows user profile...' -ForegroundColor Cyan
  # Same-volume renames retain the actual working dependencies, including npm
  # workspace junctions. Record each acquired entry before touching the next.
  foreach ($name in ($SourceDirectories + $SourceFiles + 'node_modules')) {
    $installed = Join-Path $InstallRoot $name
    if (Test-Entry $installed) {
      Move-Entry $installed (Join-Path $Previous $name)
    } else {
      [IO.Directory]::CreateDirectory((Join-Path $Absent $name)) | Out-Null
    }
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
  foreach ($name in $Controls) {
    $control = Join-Path $UpdateRoot $name
    if (Test-Entry $control) {
      Move-Entry $control (Join-Path $Previous "updates\$name")
    }
  }
  $CleanupRoot = Complete-ManualInstall
  $Started = $false
  Write-Host 'Sthang Studio is installed. You can delete the downloaded setup folder now.' -ForegroundColor Green
  $ExitCode = 0
} catch {
  Write-Host 'Sthang Studio installation could not finish.' -ForegroundColor Red
  Write-Host $_.Exception.Message -ForegroundColor Yellow
  try {
    if ($Started) {
      Restore-ManualInstall
      $CleanupRoot = Complete-ManualInstall
      if ($RetainBackup) { Write-Host "Your .env backup is at $CleanupRoot\server.env.backup" -ForegroundColor Yellow }
    }
  } catch {
    $RetainBackup = $true
    Write-Warning "Could not completely restore the previous installation. Recovery files are at $BackupRoot"
  }
} finally {
  try {
    if ($PriorBroker) { $PriorBroker.Dispose() }
    if ($CleanupRoot -and -not $RetainBackup) {
      # Directory.Delete unlinks directory junctions without walking into them.
      [IO.Directory]::Delete($CleanupRoot, $true)
    }
  } catch {
    Write-Warning "Studio could not clean up the installation backup at $CleanupRoot"
  } finally {
    if ($Lock) { $Lock.Dispose() }
  }
}
exit $ExitCode
