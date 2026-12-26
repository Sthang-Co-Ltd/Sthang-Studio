$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$TempRoot = Join-Path ([IO.Path]::GetTempPath()) ('Sthang-Studio-Updater-Test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $TempRoot -Force | Out-Null

$Assertions = 0
function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw $Message }
  $script:Assertions++
}

function New-TestZip([string]$Path, [object[]]$Entries) {
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $Archive = [IO.Compression.ZipFile]::Open($Path, [IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($Pair in $Entries) {
      $Name = [string]$Pair[0]
      $Contents = [string]$Pair[1]
      $Entry = $Archive.CreateEntry($Name)
      $Stream = $Entry.Open()
      $Writer = New-Object IO.StreamWriter($Stream, (New-Object Text.UTF8Encoding($false)))
      try { $Writer.Write($Contents) } finally { $Writer.Dispose(); $Stream.Dispose() }
    }
  } finally { $Archive.Dispose() }
}

try {
  $ArchiveScripts = [ordered]@{
    'scripts\install-new-pc.ps1' = 1
    'scripts\package-macos-release.ps1' = 2
    'scripts\package-ota-release.ps1' = 1
    'scripts\package-windows-release.ps1' = 1
    'scripts\windows-managed-runtime.ps1' = 1
  }
  $Scripts = @(
    'scripts\launch-studio.ps1',
    'scripts\windows-archive.ps1',
    'scripts\setup-local-timing-windows.ps1',
    'scripts\setup-windows-reviewed-node.ps1',
    'scripts\prepare-studio-update.ps1',
    'scripts\install-release-package.ps1',
    'scripts\ota-staging-common.ps1',
    'scripts\stage-ota-candidate.ps1',
    'scripts\stage-macos-ota-candidate.ps1',
    'scripts\deploy-ota-signer.ps1'
  ) + @($ArchiveScripts.Keys)
  foreach ($Relative in $Scripts) {
    $Tokens = $null
    $Errors = $null
    $Ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Root $Relative), [ref]$Tokens, [ref]$Errors)
    if ($Errors.Count -gt 0) {
      throw "$Relative has PowerShell syntax errors: $($Errors[0].Message)"
    }
    if ($ArchiveScripts.Contains($Relative)) {
      $DirectExpand = $Ast.Find({
        param($Node)
        $Node -is [Management.Automation.Language.CommandAst] -and $Node.GetCommandName() -match '(^|\\)Expand-Archive$'
      }, $true)
      Assert-True ($null -eq $DirectExpand) "$Relative must use Expand-StudioArchive for ZIP extraction."
      $ExpandCalls = $Ast.FindAll({
        param($Node)
        $Node -is [Management.Automation.Language.CommandAst] -and $Node.GetCommandName() -eq 'Expand-StudioArchive'
      }, $true)
      $ExpectedCount = $ArchiveScripts[$Relative]
      Assert-True ($ExpandCalls.Count -eq $ExpectedCount) "$Relative must call Expand-StudioArchive exactly $ExpectedCount time(s)."
      Assert-True ($Ast.Extent.Text -match '(?m)^\s*\.\s+\(Join-Path \$PSScriptRoot ''windows-archive\.ps1''\)') "$Relative must dot-source windows-archive.ps1 beside itself."
    }
  }
  Write-Host 'Archive caller static checks passed.'

  $ShadowRoot = Join-Path $TempRoot 'shadow-modules'
  $ShadowFolder = Join-Path $ShadowRoot 'Microsoft.PowerShell.Archive\99.0.0'
  New-Item -ItemType Directory -Path $ShadowFolder -Force | Out-Null
  $ShadowManifest = Join-Path $ShadowFolder 'Microsoft.PowerShell.Archive.psd1'
  Set-Content -LiteralPath $ShadowManifest -Encoding ASCII -Value @'
@{
  RootModule = 'Microsoft.PowerShell.Archive.psm1'
  ModuleVersion = '99.0.0'
  FunctionsToExport = @('Expand-Archive')
}
'@
  Set-Content -LiteralPath (Join-Path $ShadowFolder 'Microsoft.PowerShell.Archive.psm1') -Encoding ASCII -Value @'
function Expand-Archive { throw 'shadow archive module used' }
'@

  $DependentFolder = Join-Path $ShadowRoot 'ArchiveFixtureDependent'
  New-Item -ItemType Directory -Path $DependentFolder -Force | Out-Null
  $DependentManifest = Join-Path $DependentFolder 'ArchiveFixtureDependent.psd1'
  Set-Content -LiteralPath $DependentManifest -Encoding ASCII -Value @'
@{
  ModuleVersion = '1.0.0'
  RequiredModules = @('Microsoft.PowerShell.Archive')
}
'@

  $ArchiveZip = Join-Path $TempRoot 'archive[fixture].zip'
  New-TestZip $ArchiveZip @(, @('file.txt', 'archive fixture'))
  $CollisionFixture = Join-Path $TempRoot 'archive-collision-fixture.ps1'
  Set-Content -LiteralPath $CollisionFixture -Encoding ASCII -Value @'
param([string]$Helper, [string]$Zip, [string]$Destination)
$ErrorActionPreference = 'Stop'
. $Helper
New-Item -ItemType Directory -Path $Destination | Out-Null
[IO.File]::WriteAllText((Join-Path $Destination 'file.txt'), 'existing content')
Expand-StudioArchive -LiteralPath $Zip -DestinationPath $Destination
Write-Output 'Archive extraction continued after the collision.'
'@

  $ArchiveFixture = Join-Path $TempRoot 'archive-fixture.ps1'
  Set-Content -LiteralPath $ArchiveFixture -Encoding ASCII -Value @'
param(
  [ValidateSet('ShadowControl', 'ShadowPath', 'ShadowLoaded', 'ShadowDependent', 'NoForceCollision', 'Core', 'CoreShadow')][string]$Mode,
  [string]$Helper,
  [string]$Zip,
  [string]$Destination,
  [string]$ShadowRoot,
  [string]$ShadowManifest,
  [string]$DependentManifest,
  [string]$CollisionFixture
)

if ($Mode -eq 'NoForceCollision') {
  # Use a separate script scope to keep Stop local to the caller.
  & $CollisionFixture -Helper $Helper -Zip $Zip -Destination $Destination
  if (-not $?) { exit 1 }
  return
}

$ErrorActionPreference = 'Stop'

if ($Mode -eq 'ShadowControl') {
  $ShadowUsed = $false
  try { Expand-Archive -LiteralPath $Zip -DestinationPath $Destination }
  catch { $ShadowUsed = $_.Exception.Message -eq 'shadow archive module used' }
  if (-not $ShadowUsed) { throw 'Bare Expand-Archive did not fail with the shadow module error.' }
  Write-Host 'Bare Expand-Archive reproduced the shadow module error.'
  return
}

if ($Mode -in @('ShadowLoaded', 'ShadowDependent')) {
  Import-Module -Name $ShadowManifest -ErrorAction Stop
}
if ($Mode -eq 'ShadowDependent') {
  $ShadowFolder = Split-Path -Parent $ShadowManifest
  $Dependent = Import-Module -Name $DependentManifest -PassThru -ErrorAction Stop
  if ($Dependent.RequiredModules.Count -ne 1 -or $Dependent.RequiredModules[0].ModuleBase -ne $ShadowFolder) {
    throw 'The dependent fixture module did not bind to the shadow Archive module.'
  }
}

. $Helper
if ($Mode -eq 'CoreShadow') {
  # Keep the shadow first if Core added its standard directories on startup.
  $env:PSModulePath = $ShadowRoot + [IO.Path]::PathSeparator + $env:PSModulePath
  $ShadowUsed = $false
  try { Expand-StudioArchive -LiteralPath $Zip -DestinationPath $Destination }
  catch { $ShadowUsed = $_.Exception.Message -eq 'shadow archive module used' }
  if (-not $ShadowUsed) { throw 'PowerShell Core did not resolve the shadow Archive module.' }
  Write-Host 'PowerShell Core Archive resolution reached the shadow module.'
  return
}

Expand-StudioArchive -LiteralPath $Zip -DestinationPath $Destination
$File = Join-Path $Destination 'file.txt'
if ((Get-Content -LiteralPath $File -Raw) -ne 'archive fixture') {
  throw 'Archive extraction did not preserve the fixture content.'
}
Set-Content -LiteralPath $File -Value 'overwritten content'
Expand-StudioArchive -LiteralPath $Zip -DestinationPath $Destination -Force
if ((Get-Content -LiteralPath $File -Raw) -ne 'archive fixture') {
  throw 'Archive extraction with -Force did not overwrite the fixture.'
}

$MissingRejected = $false
try { Expand-StudioArchive -LiteralPath (Join-Path (Split-Path -Parent $Zip) 'missing.zip') -DestinationPath $Destination }
catch { $MissingRejected = $_.FullyQualifiedErrorId -like 'ArchiveCmdletPathNotFound,*' }
if (-not $MissingRejected) { throw 'The missing ZIP did not raise the expected archive error.' }

if ($Mode -eq 'ShadowDependent') {
  $LoadedShadow = Get-Module -Name Microsoft.PowerShell.Archive | Where-Object {
    $_.ModuleBase -eq $ShadowFolder -and $_.Version -eq [version]'99.0.0'
  }
  if (-not $LoadedShadow -or -not (Get-Module -Name ArchiveFixtureDependent)) {
    throw 'Archive extraction did not preserve the loaded shadow and dependent modules.'
  }
  Write-Host 'Archive extraction preserved the loaded shadow and dependent modules.'
}
Write-Host "$Mode extraction, -Force overwrite and missing ZIP checks passed."
'@
  $ArchiveFixtureArgs = @(
    '-Helper', (Join-Path $Root 'scripts\windows-archive.ps1'),
    '-Zip', $ArchiveZip,
    '-ShadowRoot', $ShadowRoot,
    '-ShadowManifest', $ShadowManifest,
    '-DependentManifest', $DependentManifest,
    '-CollisionFixture', $CollisionFixture
  )
  $Pwsh = Get-Command -Name pwsh -CommandType Application -ErrorAction SilentlyContinue
  $OriginalModulePath = $env:PSModulePath
  try {
    $env:PSModulePath = $ShadowRoot + [IO.Path]::PathSeparator + $OriginalModulePath
    foreach ($Mode in @('ShadowControl', 'ShadowPath', 'ShadowLoaded', 'ShadowDependent')) {
      & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ArchiveFixture @ArchiveFixtureArgs -Mode $Mode -Destination (Join-Path $TempRoot $Mode)
      Assert-True ($LASTEXITCODE -eq 0) "Windows PowerShell archive fixture '$Mode' failed."
    }

    $CollisionDestination = Join-Path $TempRoot 'NoForceCollision'
    $CollisionOutput = & {
      $ErrorActionPreference = 'Continue'
      & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ArchiveFixture @ArchiveFixtureArgs -Mode NoForceCollision -Destination $CollisionDestination 2>&1
    }
    $CollisionExitCode = $LASTEXITCODE
    $CollisionText = $CollisionOutput | Out-String
    Assert-True ($CollisionText -match 'ExpandArchiveFileExists') 'Archive extraction without -Force did not report the expected file-collision error.'
    Assert-True ((Get-Content -LiteralPath (Join-Path $CollisionDestination 'file.txt') -Raw) -eq 'existing content') 'Archive extraction without -Force changed the existing file.'
    Assert-True ($CollisionText -notmatch 'Archive extraction continued after the collision\.') 'Archive extraction without -Force continued after the file-collision error.'
    Assert-True ($CollisionExitCode -eq 1) 'The collision fixture did not exit with an unhandled PowerShell error.'
    Write-Host 'Archive extraction without -Force terminated and preserved the existing file.'
    if ($Pwsh) {
      & $Pwsh.Source -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ArchiveFixture @ArchiveFixtureArgs -Mode CoreShadow -Destination (Join-Path $TempRoot 'CoreShadow')
      Assert-True ($LASTEXITCODE -eq 0) 'PowerShell Core shadow archive fixture failed.'
    }
  } finally {
    $env:PSModulePath = $OriginalModulePath
  }

  if ($Pwsh) {
    & $Pwsh.Source -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ArchiveFixture @ArchiveFixtureArgs -Mode Core -Destination (Join-Path $TempRoot 'Core')
    Assert-True ($LASTEXITCODE -eq 0) 'PowerShell Core archive fixture failed.'
  } else {
    Write-Host 'PowerShell Core archive fixture skipped because pwsh is not on PATH.'
  }

  . (Join-Path $Root 'scripts\prepare-studio-update.ps1') -LibraryOnly

  $HashFixture = Join-Path $TempRoot 'hash-fixture.bin'
  [IO.File]::WriteAllBytes($HashFixture, [Text.Encoding]::ASCII.GetBytes('abc'))
  Assert-True ((Get-Sha256 $HashFixture) -eq 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') 'The broker SHA-256 implementation returned the wrong digest.'
  $TimingZip = Join-Path $TempRoot 'timing-controls.zip'
  $TimingRoot = Join-Path $TempRoot 'timing-controls'
  $TimingEntries = @(
    @('local-timing/locks/manifest.json', '{"schemaVersion":1}'),
    @('scripts/check-timing-dependencies.py', '# reviewed dependency check'),
    @('scripts/check-windows-timing.py', '# reviewed functional check')
  )
  New-TestZip $TimingZip $TimingEntries
  foreach ($Entry in $TimingEntries) {
    $Path = Join-Path $TimingRoot $Entry[0]
    New-Item -ItemType Directory -Path (Split-Path -Parent $Path) -Force | Out-Null
    [IO.File]::WriteAllText($Path, $Entry[1], (New-Object Text.UTF8Encoding($false)))
  }
  Assert-PreparedTimingFiles $TimingZip $TimingRoot
  foreach ($Entry in $TimingEntries) {
    $Path = Join-Path $TimingRoot $Entry[0]
    [IO.File]::WriteAllText($Path, ('x' * $Entry[1].Length), (New-Object Text.UTF8Encoding($false)))
    $Rejected = $false
    try { Assert-PreparedTimingFiles $TimingZip $TimingRoot }
    catch { $Rejected = $_.Exception.Message -match 'does not match the signed package' }
    Assert-True $Rejected "A changed timing control file '$($Entry[0])' was accepted."
    [IO.File]::WriteAllText($Path, $Entry[1], (New-Object Text.UTF8Encoding($false)))
  }

  Write-Host 'Prepared timing control integrity fixtures passed.'
  $OtaPackager = Get-Content -LiteralPath (Join-Path $Root 'scripts\package-ota-release.ps1') -Raw
  Assert-True ($OtaPackager -notmatch '\bGet-FileHash\b') 'The OTA packager must not depend on PowerShell module auto-loading for SHA-256.'
  $OtaStagingCommon = Get-Content -LiteralPath (Join-Path $Root 'scripts\ota-staging-common.ps1') -Raw
  Assert-True ($OtaStagingCommon -notmatch '\bGet-FileHash\b') 'OTA staging must not depend on PowerShell module auto-loading for SHA-256.'

  $GoodZip = Join-Path $TempRoot 'good.zip'
  $GoodDest = Join-Path $TempRoot 'good'
  New-Item -ItemType Directory -Path $GoodDest -Force | Out-Null
  New-TestZip $GoodZip @(, @('source/file.txt', 'hello'))
  Expand-SafeZip $GoodZip $GoodDest 5
  Assert-True ((Get-Content -LiteralPath (Join-Path $GoodDest 'source\file.txt') -Raw) -eq 'hello') 'Safe ZIP extraction did not preserve the expected file.'

  foreach ($Case in @(
    @{ Name = 'traversal'; Entries = @(, @('../escape.txt', 'bad')); Pattern = 'unsafe path' },
    @{ Name = 'alternate-stream'; Entries = @(, @('source/file.txt:secret', 'bad')); Pattern = 'unsafe path' },
    @{ Name = 'reserved-name'; Entries = @(, @('source/CON.txt', 'bad')); Pattern = 'reserved Windows path' },
    @{ Name = 'case-conflict'; Entries = @(@('source/File.txt', 'a'), @('source/file.txt', 'b')); Pattern = 'duplicate or case-conflicting' }
  )) {
    $Zip = Join-Path $TempRoot ($Case.Name + '.zip')
    $Dest = Join-Path $TempRoot ($Case.Name + '-dest')
    New-Item -ItemType Directory -Path $Dest -Force | Out-Null
    New-TestZip $Zip $Case.Entries
    $Rejected = $false
    try { Expand-SafeZip $Zip $Dest ([long](($Case.Entries | ForEach-Object { [Text.Encoding]::UTF8.GetByteCount([string]$_[1]) } | Measure-Object -Sum).Sum)) }
    catch {
      $Rejected = $_.Exception.Message -match $Case.Pattern
    }
    Assert-True $Rejected "Unsafe ZIP case '$($Case.Name)' was not rejected correctly."
  }

  $JsonPath = Join-Path $TempRoot 'active.json'
  Write-JsonAtomic $JsonPath ([ordered]@{ schemaVersion = 1; version = '0.7.14' })
  Write-JsonAtomic $JsonPath ([ordered]@{ schemaVersion = 1; version = '0.8.0' })
  $Parsed = Get-Content -LiteralPath $JsonPath -Raw | ConvertFrom-Json
  Assert-True ($Parsed.version -eq '0.8.0') 'Atomic JSON replacement did not expose the new complete value.'

  $Launcher = Get-Content -LiteralPath (Join-Path $Root 'run-windows.bat') -Raw
  Assert-True ($Launcher -match 'scripts\\launch-studio\.ps1') 'The stable Windows launcher is not wired to the update broker.'
  $Installer = Join-Path $Root 'scripts\install-release-package.ps1'
  # Only the disposable fixture copy exits abruptly. Exercise the actual
  # on-disk transaction without adding a fault-injection flag to the installer.
  function Stop-ManualFixtureAfter([string]$Statement, [string]$Condition = '$true') {
    $fixture = Join-Path $TempRoot 'interrupt-install.ps1'
    $source = [IO.File]::ReadAllText($Installer)
    Assert-True ($source.Contains($Statement)) "Missing interruption point: $Statement"
    [IO.File]::WriteAllText($fixture, $source.Replace($Statement, "$Statement; if ($Condition) { [Environment]::Exit(74) }"))
    $null = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $fixture -SourceRoot $Package
    Assert-True ($LASTEXITCODE -eq 74) "Did not interrupt setup after $Statement"
  }
  function Wait-ManualFixture([string]$Path) {
    $deadline = [DateTime]::UtcNow.AddSeconds(25)
    while (-not [IO.File]::Exists($Path)) {
      if ([DateTime]::UtcNow -ge $deadline) { throw "Timed out waiting for fixture $Path" }
      Start-Sleep -Milliseconds 50
    }
  }
  function Test-SetupWriter {
    # The batch file starts a nested, bounded writer. Only our own outer
    # PowerShell process exits. The nested command must still exclude retries.
    $ready = Join-Path $env:LOCALAPPDATA 'writer.ready'
    $release = Join-Path $env:LOCALAPPDATA 'writer.release'
    $done = Join-Path $env:LOCALAPPDATA 'writer.done'
    [IO.File]::WriteAllText((Join-Path $Package 'scripts\writer.ps1'), @'
$ErrorActionPreference = 'Stop'
[IO.File]::WriteAllText((Join-Path $env:LOCALAPPDATA 'writer.ready'), 'ready')
$deadline = [DateTime]::UtcNow.AddSeconds(45)
while (-not [IO.File]::Exists((Join-Path $env:LOCALAPPDATA 'writer.release'))) {
  if ([DateTime]::UtcNow -ge $deadline) { exit 8 }
  Start-Sleep -Milliseconds 50
}
[IO.File]::WriteAllText((Join-Path (Get-Location).Path 'node_modules\child.txt'), 'child completed')
'@)
    [IO.File]::WriteAllLines($setup, @('@echo off', 'mkdir node_modules',
      'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ".\scripts\writer.ps1"',
      'if errorlevel 1 exit /b 8', 'echo done>"%LOCALAPPDATA%\writer.done"'))
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -SourceRoot "{1}"' -f $Installer, $Package
    $outer = Start-Process -FilePath powershell.exe -ArgumentList $arguments -WindowStyle Hidden -PassThru
    try {
      Wait-ManualFixture $ready
      Assert-True (-not $outer.HasExited) 'Setup did not wait for its writer.'
      $outer.Kill()
      Assert-True ($outer.WaitForExit(10000)) 'The disposable installer parent did not stop.'
      [IO.File]::WriteAllText($setup, '@exit /b 7')
      $retry = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Installer -SourceRoot $Package
      Assert-True ($LASTEXITCODE -eq 1 -and ($retry -join ' ') -match 'Another Studio installation or update is running') 'Setup raced a live writer.'
      Assert-True ([IO.File]::Exists((Join-Path $pending 'previous-v1\apps\old.txt'))) 'A retry moved the original app under a live writer.'
    } finally {
      [IO.File]::WriteAllText($release, 'finish')
      $outer.Dispose()
    }
    Wait-ManualFixture $done
    Assert-True ([IO.File]::Exists((Join-Path $installedRoot 'node_modules\child.txt'))) 'The writer never finished.'
    # The done signal immediately precedes cmd exit. Wait for its last handle.
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while ($true) {
      try {
        [IO.File]::Open((Join-Path $studioRoot '.manual-install.lock'), 'Open', 'ReadWrite', 'None').Dispose()
        break
      } catch [IO.IOException] {
        if ([DateTime]::UtcNow -ge $deadline) { throw }
        Start-Sleep -Milliseconds 50
      }
    }
  }
  function Test-InterruptedLaunch {
    $broker = Join-Path $installedRoot 'scripts\update-runtime.mjs'
    $nodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $pendingPath = Join-Path $updateRoot 'pending-install.json'
    $blocked = & $nodePath $broker recover $installedRoot
    Assert-True ($LASTEXITCODE -eq 44 -and ($blocked -join ' ') -match 'Install Sthang Studio\.bat') 'The broker did not report interrupted setup.'
    $blocked = & {
      $ErrorActionPreference = 'Continue'
      & $nodePath $broker apply $pendingPath 2>&1
    }
    Assert-True ($LASTEXITCODE -eq 1 -and ($blocked | Out-String) -match 'Install Sthang Studio\.bat') 'An OTA apply bypassed interrupted setup.'
    # The real desktop target and launcher run only fixture scripts for the
    # shortcut, managed Node lookup and app service. They never reach Desktop.
    Push-Location -LiteralPath $installedRoot
    try { $blocked = & $env:ComSpec /d /c 'call ".\run-windows.bat" <nul 2>&1' }
    finally { Pop-Location }
    Assert-True ($LASTEXITCODE -eq 1 -and ($blocked -join ' ') -match 'Install Sthang Studio\.bat') 'Shortcut did not request manual recovery.'
    Assert-True (-not [IO.File]::Exists((Join-Path $installedRoot 'service-started'))) 'A partially installed app was started.'
    foreach ($name in $controls) {
      Assert-True (-not [IO.File]::Exists((Join-Path $updateRoot $name))) "Launch or OTA wrote $name during interrupted setup."
      Assert-True ([IO.File]::ReadAllText((Join-Path $pending "previous-v1\updates\$name")) -eq 'original') "Launch or OTA disturbed saved $name."
    }
  }
  $OriginalLocalAppData = $env:LOCALAPPDATA
  try {
    $Package = Join-Path $TempRoot 'Sthang Studio Files'
    $entry = Join-Path $TempRoot 'Install Sthang Studio.bat'
    Copy-Item -LiteralPath (Join-Path $Root 'packaging\windows\Install Sthang Studio.bat') -Destination $entry
    foreach ($relative in @('apps\server', 'scripts', 'packages', 'local-timing', 'config', 'docs', '.sthang')) {
      [IO.Directory]::CreateDirectory((Join-Path $Package $relative)) | Out-Null
    }
    foreach ($file in Get-ChildItem -LiteralPath $Root -File -Force) {
      [IO.File]::WriteAllText((Join-Path $Package $file.Name), 'fixture')
    }
    foreach ($relative in @('scripts\install-new-pc.ps1', 'scripts\update-runtime.mjs', 'docs\OTA-UPDATES.md', '.sthang\product-manifest.json',
      '.sthang\macos-release-build.json', 'apps\new.txt')) {
      [IO.File]::WriteAllText((Join-Path $Package $relative), 'new')
    }
    foreach ($mode in @('MissingSetup', 'CopyFailure', 'SetupFailure', 'EnvRestoreFailure', 'OtaDuringSetup',
      'InterruptedCopy', 'InterruptedControls', 'InterruptedRecovery', 'ChangedSettings', 'RetrySuccess',
      'LegacyBackup', 'LinkedBackup', 'InterruptedWriter', 'Success', 'RetryAfterControls')) {
      $env:LOCALAPPDATA = Join-Path $TempRoot $mode
      $installedRoot = Join-Path $env:LOCALAPPDATA 'Sthang Studio\app'
      $updateRoot = Join-Path $installedRoot 'updates'
      $oldFiles = @('apps\old.txt', 'apps\server\.env', 'node_modules\working.txt', 'package.json', 'scripts\update-runtime.mjs',
        'data\project.txt', 'docs\personal.txt', 'updates\high-water.json')
      $controls = @('active.json', 'transaction.json', 'pending-install.json', 'last-failure.json', 'rollback.json')
      foreach ($relative in ($oldFiles + @($controls | ForEach-Object { "updates\$_" }))) {
        $dest = Join-Path $installedRoot $relative
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest)) | Out-Null
        [IO.File]::WriteAllText($dest, 'original')
      }
      # npm links workspaces back into the stable source tree. Discarding old
      # dependencies after success must leave the newly installed source intact.
      New-Item -ItemType Junction -Path (Join-Path $installedRoot 'node_modules\workspace') -Target (Join-Path $installedRoot 'apps') | Out-Null
      $setup = Join-Path $Package 'INSTALL-NEW-PC.bat'
      $batch = @('@echo off', 'mkdir node_modules', 'echo replacement>node_modules\new.txt')
      if ($mode -eq 'EnvRestoreFailure') {
        $batch += @('del apps\server\.env', 'mkdir apps\server\.env')
      }
      if ($mode -eq 'OtaDuringSetup') {
        # Run both broker entry points inside the real manual install's critical
        # section, after it has moved the installed source and dependencies.
        $node = (Get-Command node.exe -ErrorAction Stop).Source
        $runtime = Join-Path $Root 'scripts\update-runtime.mjs'
        $batch += @(
          ('"{0}" "{1}" recover "%CD%"' -f $node, $runtime),
          'if not "%ERRORLEVEL%"=="43" exit /b 81',
          ('"{0}" "{1}" apply "%CD%\updates\pending-install.json" >ota-result.txt 2>&1' -f $node, $runtime),
          'if not "%ERRORLEVEL%"=="1" exit /b 82',
          'findstr /C:"Another Studio installation or update is running" ota-result.txt >nul || exit /b 83',
          'exit /b 7'
        )
      }
      $batch += $(if ($mode -eq 'SetupFailure') { 'exit /b 7' } else { 'exit /b 0' })
      [IO.File]::WriteAllLines($setup, [string[]]$batch, [Text.Encoding]::ASCII)
      if ($mode -eq 'MissingSetup') { [IO.File]::Delete($setup) }
      $studioRoot = Split-Path -Parent $installedRoot
      $pending = Join-Path $studioRoot '.manual-install-pending'
      if ($mode -eq 'InterruptedWriter') {
        Test-SetupWriter
      } elseif ($mode -like 'Interrupted*' -or $mode -in @('ChangedSettings', 'RetrySuccess', 'RetryAfterControls')) {
        if ($mode -eq 'RetryAfterControls') {
          foreach ($relative in @('run-windows.bat', 'scripts\launch-studio.ps1', 'scripts\update-runtime.mjs',
            'scripts\update-protocol.mjs', 'scripts\web-runtime-identity.mjs')) {
            Copy-Item -LiteralPath (Join-Path $Root $relative) -Destination (Join-Path $Package $relative) -Force
          }
          [IO.File]::WriteAllText((Join-Path $Package 'scripts\ensure-shortcut.ps1'), 'exit 0')
          [IO.File]::WriteAllText((Join-Path $Package 'scripts\windows-managed-runtime.ps1'),
            'function Get-StudioManagedNode { return (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source }')
          [IO.File]::WriteAllText((Join-Path $Package 'scripts\dev.mjs'), "import fs from 'node:fs'; fs.writeFileSync('service-started', 'yes');")
          [IO.File]::WriteAllLines($setup, @('@echo off', 'mkdir node_modules\typescript\bin', 'if not exist .venv\Scripts mkdir .venv\Scripts',
            'echo fixture>node_modules\typescript\bin\tsc', 'echo fixture>.venv\Scripts\python.exe', 'echo replacement>node_modules\new.txt', 'exit /b 0'))
          Stop-ManualFixtureAfter 'Move-Entry $control (Join-Path $Previous "updates\$name")' '$name -eq "active.json"'
          Test-InterruptedLaunch
        } elseif ($mode -eq 'InterruptedControls') {
          Stop-ManualFixtureAfter 'Move-Entry $control (Join-Path $Previous "updates\$name")'
          Assert-True (-not [IO.File]::Exists((Join-Path $updateRoot 'transaction.json'))) 'Expected a partially reset control set.'
        } else {
          Stop-ManualFixtureAfter 'Copy-Item -LiteralPath (Join-Path $SourceRoot $name) -Destination $installed -Recurse -Force'
          Assert-True (-not [IO.File]::Exists((Join-Path $installedRoot 'apps\server\.env'))) 'Expected a missing active .env.'
          Assert-True ([IO.File]::Exists((Join-Path $pending 'prior-update-runtime.mjs'))) 'Expected the displaced broker.'
        }
        if ($mode -eq 'InterruptedRecovery') {
          Stop-ManualFixtureAfter 'Move-Entry $installed (Join-Path $Discard $name)'
          Assert-True ([IO.File]::Exists((Join-Path $pending 'incomplete\apps\new.txt'))) 'Did not interrupt rollback at the candidate rename.'
        }
        # Fail the next setup. Its rollback must restore the original working
        # installation, never the incomplete files left by a prior process.
        if ($mode -in @('RetrySuccess', 'RetryAfterControls')) {
          Copy-Item -LiteralPath $Installer -Destination (Join-Path $Package 'scripts\install-release-package.ps1')
        } elseif ($mode -eq 'ChangedSettings') {
          [IO.File]::WriteAllText((Join-Path $installedRoot 'apps\server\.env'), 'later edits')
        } else {
          [IO.File]::WriteAllText($setup, '@exit /b 7')
        }
      }
      if ($mode -eq 'LegacyBackup') {
        $legacy = Join-Path $studioRoot ('.manual-install-' + [Guid]::NewGuid().ToString('N'))
        [IO.Directory]::CreateDirectory($legacy) | Out-Null
        [IO.File]::WriteAllText((Join-Path $legacy 'server.env.backup'), 'older')
      }
      if ($mode -eq 'LinkedBackup') {
        $other = Join-Path $TempRoot 'unrelated'
        [IO.Directory]::CreateDirectory((Join-Path $other 'previous-v1')) | Out-Null
        [IO.File]::WriteAllText((Join-Path $other 'previous-v1\package.json'), 'unrelated')
        New-Item -ItemType Junction -Path $pending -Target $other | Out-Null
      }
      $lockedSource = $null
      try {
        if ($mode -eq 'CopyFailure') {
          $lockedSource = [IO.File]::Open((Join-Path $Package 'apps\new.txt'), 'Open', 'ReadWrite', 'None')
        }
        if ($mode -in @('RetrySuccess', 'RetryAfterControls')) {
          # Exercise the packaged double-click entry with the same dummy setup.
          Push-Location -LiteralPath $TempRoot
          try { $output = & $env:ComSpec /d /c 'call ".\Install Sthang Studio.bat" <nul' }
          finally { Pop-Location }
        } else {
          $output = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Installer -SourceRoot $Package
        }
        $result = $LASTEXITCODE
      } finally {
        if ($lockedSource) { $lockedSource.Dispose() }
        if ($mode -eq 'LinkedBackup' -and [IO.Directory]::Exists($pending)) { [IO.Directory]::Delete($pending) }
      }
      if ($mode -eq 'ChangedSettings') {
        Assert-True ($result -eq 1 -and ($output -join ' ') -match 'settings changed') 'Setup accepted a changed settings file.'
        Assert-True ([IO.File]::ReadAllText((Join-Path $installedRoot 'apps\server\.env')) -eq 'later edits') 'Setup displaced newer settings.'
        Assert-True ([IO.File]::ReadAllText((Join-Path $pending 'previous-v1\apps\server\.env')) -eq 'original') 'Setup lost prior settings.'
        Assert-True ([IO.File]::ReadAllText((Join-Path $pending 'prior-update-runtime.mjs')) -eq 'original') 'Setup lost the saved broker.'
        continue
      }
      if ($mode -in @('Success', 'RetrySuccess', 'RetryAfterControls')) {
        Assert-True ($result -eq 0) 'The manual recovery installation did not complete.'
        Assert-True (-not [IO.Directory]::Exists($pending)) 'Successful setup left a pending installation.'
        $expectedBroker = if ($mode -eq 'RetryAfterControls') { [IO.File]::ReadAllText((Join-Path $Root 'scripts\update-runtime.mjs')) } else { 'new' }
        Assert-True ([IO.File]::ReadAllText((Join-Path $installedRoot 'scripts\update-runtime.mjs')) -eq $expectedBroker) 'Setup failed to refresh the broker.'
        Assert-True ([IO.File]::Exists((Join-Path $installedRoot 'node_modules\new.txt'))) 'Setup did not install candidate dependencies.'
        Assert-True ([IO.File]::ReadAllText((Join-Path $installedRoot 'apps\new.txt')) -eq 'new') 'Cleaning up the old dependency junction damaged the new workspace.'
        Assert-True (-not [IO.File]::Exists((Join-Path $installedRoot 'apps\old.txt'))) 'Old source survived successful replacement.'
        foreach ($name in $controls) {
          Assert-True (-not (Test-Path -LiteralPath (Join-Path $updateRoot $name))) "Manual recovery kept $name after success."
        }
      } else {
        Assert-True ($result -eq 1) "The installer accepted $mode."
        foreach ($relative in ($oldFiles + @($controls | ForEach-Object { "updates\$_" }))) {
          Assert-True ([IO.File]::ReadAllText((Join-Path $installedRoot $relative)) -eq 'original') "$mode changed $relative."
        }
        Assert-True (-not [IO.File]::Exists((Join-Path $installedRoot 'node_modules\new.txt'))) "$mode retained incomplete dependencies."
        Assert-True ([IO.File]::ReadAllText((Join-Path $installedRoot 'node_modules\workspace\old.txt')) -eq 'original') "$mode did not restore the npm workspace link."
        if ($mode -eq 'MissingSetup') {
          Assert-True (($output -join ' ') -match 'packaged Sthang Studio file is missing: INSTALL-NEW-PC.bat') 'The incomplete package was not rejected at validation.'
        }
        if ($mode -eq 'CopyFailure') {
          Assert-True (($output -join ' ') -match 'new\.txt') 'The fixture did not reach the locked source file.'
        }
        if ($mode -in @('SetupFailure', 'OtaDuringSetup') -or $mode -like 'Interrupted*') {
          Assert-True (($output -join ' ') -match 'setup stopped with exit code 7') 'The fixture did not reach the destructive setup failure.'
        }
        if ($mode -like 'Interrupted*') {
          Assert-True (-not [IO.Directory]::Exists($pending)) 'Rollback left a pending manual recovery.'
          Assert-True (-not [IO.File]::Exists((Join-Path $installedRoot 'INSTALL-NEW-PC.bat'))) 'Rollback kept a previously absent launcher.'
        }
        if ($mode -eq 'LegacyBackup') {
          Assert-True (($output -join ' ').Contains($legacy)) 'Setup did not identify the unverified legacy backup.'
          Assert-True ([IO.File]::ReadAllText((Join-Path $legacy 'server.env.backup')) -eq 'older') 'Setup modified an unverified backup.'
        }
        if ($mode -eq 'LinkedBackup') {
          Assert-True (($output -join ' ') -match 'linked path') 'Setup did not reject the linked backup.'
          Assert-True ([IO.File]::ReadAllText((Join-Path $other 'previous-v1\package.json')) -eq 'unrelated') 'Setup followed a recovery junction.'
        }
        if ($mode -eq 'EnvRestoreFailure') {
          $backup = @(Get-ChildItem -LiteralPath (Split-Path -Parent $installedRoot) -Recurse -Filter 'server.env.backup')
          Assert-True ($backup.Count -eq 1) 'A settings restore failure deleted the backup.'
          Assert-True ([IO.File]::ReadAllText($backup[0].FullName) -eq 'original') 'The retained .env backup is incomplete.'
          Assert-True (($output -join ' ').Contains($backup[0].FullName)) 'The settings recovery message did not identify the retained backup.'
        }
      }
      foreach ($relative in @('apps\server\.env', 'data\project.txt', 'docs\personal.txt', 'updates\high-water.json')) {
        Assert-True ([IO.File]::ReadAllText((Join-Path $installedRoot $relative)) -eq 'original') "$mode lost preserved settings or state."
      }
    }
  } finally {
    $env:LOCALAPPDATA = $OriginalLocalAppData
  }

  # Invoke the production capability probe without running the installer.
  $setupAst = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Root 'scripts\install-new-pc.ps1'), [ref]$null, [ref]$null)
  $probe = $setupAst.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Test-FFmpeg' }, $true)
  . ([scriptblock]::Create($probe.Extent.Text))
  $bin = Join-Path $TempRoot 'ffmpeg-fixture'
  [IO.Directory]::CreateDirectory($bin) | Out-Null
  $originalPath = $env:Path
  try {
    $env:Path = $bin + ';' + $originalPath
    [IO.File]::WriteAllText((Join-Path $bin 'ffprobe.cmd'), "@exit /b 0")
    foreach ($case in @(
      @{ Help = 'Unknown filter ass'; Ready = $false },
      @{ Help = 'fontsdir shaping simple'; Ready = $false },
      @{ Help = 'fontsdir shaping simple complex'; Ready = $true }
    )) {
      [IO.File]::WriteAllLines((Join-Path $bin 'ffmpeg.cmd'), @('@echo off', 'if not "%*"=="-hide_banner -h filter=ass" exit /b 2', "echo $($case.Help)", 'exit /b 0'))
      Assert-True ((Test-FFmpeg) -eq $case.Ready) 'FFmpeg ASS capability detection returned the wrong readiness.'
    }
  } finally {
    $env:Path = $originalPath
  }

  foreach ($Relative in @(
    'scripts\ota-staging-common.ps1',
    'scripts\deploy-ota-signer.ps1'
  )) {
    $WranglerScript = Get-Content -LiteralPath (Join-Path $Root $Relative) -Raw
    Assert-True ($WranglerScript -match '\$ReviewedWranglerVersion\s*=\s*''4\.143\.0''') "$Relative must pin the reviewed Wrangler version before authenticated use."
    Assert-True ($WranglerScript -match "'node_modules/wrangler'" -and $WranglerScript -match 'LockedWranglerVersion') "$Relative must verify the lockfile Wrangler version."
    Assert-True ($WranglerScript -match 'InstalledWranglerVersion') "$Relative must verify the installed Wrangler version."
  }

  & {
    . (Join-Path $Root 'scripts\ota-staging-common.ps1')
    # Hosted runners can expose more than one node.exe on PATH; use the first, as PATH resolution does.
    $NodeExecutable = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    function node {
      if ($args[0] -notin @('-p', '-e')) { throw 'Unexpected Node command in staging guard test.' }
      & $NodeExecutable @args
    }
    function git { throw 'Git must not run for a rejected package.' }
    function npm.cmd { throw 'npm must not run for a rejected package.' }

    $Fixture = Join-Path $TempRoot 'staging guard fixture'
    $WranglerDirectory = Join-Path $Fixture 'node_modules\wrangler'
    [IO.Directory]::CreateDirectory((Join-Path $WranglerDirectory 'bin')) | Out-Null
    [IO.File]::WriteAllText((Join-Path $Fixture 'package.json'), '{"devDependencies":{"wrangler":"4.143.0"}}')
    [IO.File]::WriteAllText((Join-Path $Fixture 'package-lock.json'), '{"packages":{"":{},"node_modules/wrangler":{"version":"4.143.0"}}}')
    [IO.File]::WriteAllText((Join-Path $WranglerDirectory 'package.json'), '{"version":"4.143.0"}')
    [IO.File]::WriteAllText((Join-Path $WranglerDirectory 'bin\wrangler.js'), 'throw new Error("Unexpected Wrangler invocation");')
    Push-Location -LiteralPath $Fixture
    try {
      Assert-OtaStagingWrangler
      Assert-True $true 'The Wrangler guard must accept the npm lockfile with an empty root key.'
      [IO.File]::WriteAllText((Join-Path $Fixture 'package-lock.json'), '{"packages":{"":{},"node_modules/wrangler":{"version":"0.0.0"}}}')
      $Failure = $null
      try { Assert-OtaStagingWrangler } catch { $Failure = $_.Exception.Message }
      Assert-True ($Failure -match 'must exactly match') 'The Wrangler guard must reject a different locked version.'
      $NativeResult = Invoke-OtaStagingNative node @('-e', "console.error('native progress'); console.log('result')") 'Native progress must not fail a successful invocation.'
      Assert-True ($NativeResult -ceq 'result') 'Native stderr must not corrupt captured stdout.'
    } finally {
      Pop-Location
    }

    $Zip = Join-Path $Fixture 'qualified candidate.zip'
    New-TestZip $Zip @(, @('package.json', '{"version":"1.2.3"}'))
    $WrongHash = '0' * 64
    $KnownVector = Join-Path $Fixture 'sha256 known vector.bin'
    [IO.File]::WriteAllBytes($KnownVector, [Text.Encoding]::ASCII.GetBytes('abc'))
    Assert-True ((Get-OtaStagingSha256 $KnownVector) -ceq 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') 'OTA staging must compute standard lowercase SHA-256.'
    $CorrectHash = (Get-OtaStagingSha256 $Zip).ToUpperInvariant()
    Assert-True ((Get-QualifiedOtaPackage $Zip $CorrectHash).Sha256 -ceq $CorrectHash.ToLowerInvariant()) 'A matching uppercase OTA digest must be accepted.'
    $OversizeZip = Join-Path $Fixture 'oversize.zip'
    $Stream = [IO.File]::Create($OversizeZip)
    try { $Stream.SetLength(8MB + 1) } finally { $Stream.Dispose() }

    $CommonSource = Get-Content -LiteralPath (Join-Path $Root 'scripts\ota-staging-common.ps1') -Raw
    foreach ($Name in @('stage-ota-candidate.ps1', 'stage-macos-ota-candidate.ps1')) {
      $StageScript = Join-Path $Root "scripts\$Name"
      $Source = Get-Content -LiteralPath $StageScript -Raw
      Assert-True (($Source + $CommonSource) -notmatch 'package:(ota|macos)\b') "$Name must never rebuild a qualified OTA ZIP."
      foreach ($Case in @(
        @{ Zip = $Zip; Reason = 'SHA-256 does not match -ExpectedSha256' },
        @{ Zip = $OversizeZip; Reason = 'at most 8 MiB' }
      )) {
        $Failure = $null
        try { & $StageScript -Package $Case.Zip -ExpectedSha256 $WrongHash } catch { $Failure = $_.Exception.Message }
        Assert-True ($Failure -like "*$($Case.Reason)*") "$Name did not reject the package before validation or upload. Expected '$($Case.Reason)', got '$Failure'."
      }
    }
  }

  $Prepare = Get-Content -LiteralPath (Join-Path $Root 'scripts\prepare-studio-update.ps1') -Raw
  $NpmIndex = $Prepare.IndexOf('& $ReviewedNpm ci')
  $PythonIndex = $Prepare.IndexOf("& `$env:ComSpec /d /c '.\setup-local-timing-windows.bat'")
  $TypecheckIndex = $Prepare.IndexOf('& $ReviewedNpm run typecheck')
  $BuildIndex = $Prepare.IndexOf('& $ReviewedNpm run build')
  $MoveIndex = $Prepare.IndexOf('Move-Item -LiteralPath $ExtractRoot -Destination $Target')
  Assert-True ($NpmIndex -ge 0 -and $PythonIndex -gt $NpmIndex -and $TypecheckIndex -gt $PythonIndex -and $BuildIndex -gt $TypecheckIndex -and $MoveIndex -gt $BuildIndex) 'Dependency/setup/build validation must finish before the immutable version is moved into place.'
  Assert-True ($Prepare -notmatch 'active\.json') 'The dependency preparation script must never modify the active-version pointer.'

  Write-Host "Windows updater PowerShell tests passed ($Assertions assertions)." -ForegroundColor Green
} finally {
  Remove-Item -LiteralPath $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
}
