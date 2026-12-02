$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'windows-archive.ps1')
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$LocalBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { $env:USERPROFILE }
$ToolsRoot = Join-Path $LocalBase 'Sthang Studio\tools'
$TempRoot = Join-Path ([IO.Path]::GetTempPath()) 'Sthang-Studio-Install'
New-Item -ItemType Directory -Path $ToolsRoot -Force | Out-Null
New-Item -ItemType Directory -Path $TempRoot -Force | Out-Null

Write-Host ""
Write-Host "=== Sthang Studio - New PC Installer ===" -ForegroundColor Cyan
Write-Host "This checks Node.js, Python, FFmpeg and required Windows runtime support, then sets up the app and local caption timing." -ForegroundColor DarkGray
Write-Host "The first timing setup may download a Khmer alignment model (roughly a few hundred MB)." -ForegroundColor DarkGray

function Refresh-Path {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$machine;$user"
}

function Add-UserPath([string]$PathToAdd) {
  if (-not (Test-Path $PathToAdd)) { throw "Cannot add missing path: $PathToAdd" }

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = @()
  if ($userPath) {
    $entries = @($userPath -split ';' | Where-Object { $_ -and $_.Trim() })
  }
  $alreadyPresent = $false
  foreach ($entry in $entries) {
    if ([string]::Equals($entry.TrimEnd('\'), $PathToAdd.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
      $alreadyPresent = $true
      break
    }
  }
  if (-not $alreadyPresent) {
    $newUserPath = if ($userPath) { "$userPath;$PathToAdd" } else { $PathToAdd }
    [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
  }

  $env:Path = "$PathToAdd;$env:Path"
}

function Download-File([string]$Url, [string]$Destination, [string]$Label) {
  Write-Host "Downloading $Label..." -ForegroundColor Yellow
  if (Test-Path $Destination) { Remove-Item $Destination -Force -ErrorAction SilentlyContinue }

  try {
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curl) {
      Write-Host "Download progress:" -ForegroundColor DarkGray
      & $curl.Source --fail --location --retry 3 --retry-delay 2 --connect-timeout 20 --max-time 1800 --output $Destination $Url
      $curlExit = $LASTEXITCODE
      if ($curlExit -ne 0) { throw "download command exited with code $curlExit" }
    } else {
      Invoke-WebRequest -Uri $Url -OutFile $Destination -UseBasicParsing -TimeoutSec 1800
    }
  } catch {
    if (Test-Path $Destination) { Remove-Item $Destination -Force -ErrorAction SilentlyContinue }
    throw "Could not download $Label within 30 minutes. Check your internet connection and run INSTALL-NEW-PC.bat again. ($Url)"
  }

  if (-not (Test-Path $Destination) -or (Get-Item $Destination).Length -le 0) {
    throw "$Label download was empty or incomplete. Run INSTALL-NEW-PC.bat again."
  }

  $sizeMb = [math]::Round((Get-Item $Destination).Length / 1MB, 1)
  Write-Host "[OK] $Label downloaded ($sizeMb MB)." -ForegroundColor Green
}

function Test-Node {
  try {
    $node = Get-Command node -ErrorAction Stop
    & $node.Source -e "const [major,minor]=process.versions.node.split('.').map(Number); process.exit(major === 24 && minor >= 21 && process.arch === 'x64' ? 0 : 1)" *> $null
    return $LASTEXITCODE -eq 0
  } catch {
    return $false
  }
}

function Test-FFmpeg([string]$Encoder = 'ffmpeg', [string]$Probe = 'ffprobe') {
  try {
    $ffmpeg = Get-Command $Encoder -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $ffprobe = Get-Command $Probe -CommandType Application -ErrorAction Stop | Select-Object -First 1
    & $ffprobe.Source -version *> $null
    if ($LASTEXITCODE -ne 0) { return $false }
    $help = (& $ffmpeg.Source -hide_banner -h filter=ass 2>&1) -join "`n"
    return $LASTEXITCODE -eq 0 -and $help -match '\bfontsdir\b' -and $help -match '\bshaping\b' -and $help -match '\bcomplex\b'
  } catch { return $false }
}

function Test-VCRuntime {
  $registryPaths = @(
    'HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\VisualStudio\14.0\VC\Runtimes\x64'
  )

  foreach ($path in $registryPaths) {
    try {
      $runtime = Get-ItemProperty -Path $path -ErrorAction Stop
      if ($runtime.Installed -eq 1) { return $true }
    } catch { }
  }
  return $false
}

function Try-WingetPackage([string]$PackageId, [string]$Label, [scriptblock]$Verifier) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { return $false }

  Write-Host "Installing $Label with WinGet..." -ForegroundColor Yellow
  winget install --id $PackageId -e --accept-package-agreements --accept-source-agreements | Out-Host
  $wingetExit = $LASTEXITCODE
  if ($wingetExit -eq 0) {
    Refresh-Path
    if (& $Verifier) {
      Write-Host "[OK] $Label installed with WinGet." -ForegroundColor Green
      return $true
    }
  }

  Write-Host "WinGet could not finish $Label setup. Trying the direct fallback instead..." -ForegroundColor Yellow
  return $false
}

function Install-NodeFallback {
  . (Join-Path $PSScriptRoot 'windows-managed-runtime.ps1')
  $Node = Get-StudioManagedNode
  $env:Path = (Split-Path -Parent $Node) + ';' + $env:Path
  Write-Host "[OK] Reviewed app-private Node.js is ready." -ForegroundColor Green
}

function Install-PythonFallback {
  . (Join-Path $PSScriptRoot 'windows-managed-runtime.ps1')
  $env:STHANG_STUDIO_PYTHON = Get-StudioManagedPython
  Write-Host "[OK] Reviewed app-private Python is ready." -ForegroundColor Green
}

function Install-FFmpegFallback {
  $version = '9.0.1'
  $archiveName = "ffmpeg-$version-essentials_build.zip"
  $archive = Join-Path $TempRoot $archiveName
  $target = Join-Path $ToolsRoot 'ffmpeg'
  $expectedSha256 = 'fec81ae03971d9dd4be3ebe02e263bd2ec1d789483f931bdba5f5715e65da2e9'
  $bin = Join-Path $target "ffmpeg-$version-essentials_build\bin"
  $ffmpegExe = Join-Path $bin 'ffmpeg.exe'
  $ffprobeExe = Join-Path $bin 'ffprobe.exe'

  if (-not (Test-FFmpeg $ffmpegExe $ffprobeExe)) {
    Download-File "https://github.com/GyanD/codexffmpeg/releases/download/$version/$archiveName" $archive "FFmpeg $version essentials build"

    $actual = (Get-FileHash -Algorithm SHA256 $archive).Hash.ToLowerInvariant()
    if ($actual -ne $expectedSha256) { throw "FFmpeg download checksum did not match. Delete the installer download and try again." }

    New-Item -ItemType Directory -Path $target -Force | Out-Null
    Expand-StudioArchive -LiteralPath $archive -DestinationPath $target -Force
    if (-not (Test-FFmpeg $ffmpegExe $ffprobeExe)) { throw "The reviewed FFmpeg build failed its Khmer shaping check." }
  }

  Add-UserPath $bin
  if (-not (Test-FFmpeg)) {
    throw 'The selected FFmpeg and ffprobe do not provide the complex ASS shaping required for Khmer captions. Check the FFmpeg installation and PATH order, then run setup again.'
  }
  Write-Host "[OK] FFmpeg + ffprobe ready (direct per-user setup)." -ForegroundColor Green
}

function Install-VCRuntimeFallback {
  $installer = Join-Path $TempRoot 'vc_redist.x64.exe'
  Download-File 'https://aka.ms/vs/17/release/vc_redist.x64.exe' $installer 'Microsoft Visual C++ runtime'

  $signature = Get-AuthenticodeSignature -FilePath $installer
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Microsoft Corporation') {
    throw "Microsoft Visual C++ runtime download could not be verified."
  }

  Write-Host "Installing required Windows runtime support..." -ForegroundColor Yellow
  $runtimeProcess = Start-Process -FilePath $installer -ArgumentList '/install /quiet /norestart' -Wait -PassThru
  $runtimeExit = $runtimeProcess.ExitCode
  if ($runtimeExit -notin @(0, 1638, 3010)) {
    throw "Microsoft Visual C++ runtime setup failed with exit code $runtimeExit."
  }

  if (-not (Test-VCRuntime)) {
    throw "Microsoft Visual C++ runtime setup finished but the runtime was not detected. Restart Windows, then run INSTALL-NEW-PC.bat again."
  }
  Write-Host "[OK] Required Windows runtime support ready." -ForegroundColor Green
}

function Ensure-Node {
  Install-NodeFallback
}

function Ensure-Python {
  # Do not let an old system/launcher Python bypass the reviewed runtime.
  Install-PythonFallback
}

function Ensure-FFmpeg {
  if (Test-FFmpeg) {
    Write-Host "[OK] FFmpeg and ffprobe are ready for Khmer caption rendering." -ForegroundColor Green
    return
  }
  if (Get-Command ffmpeg -ErrorAction SilentlyContinue) {
    Write-Warning 'The current FFmpeg installation did not pass the ffprobe and complex ASS shaping checks. Looking for a compatible build.'
  }
  if (Try-WingetPackage 'Gyan.FFmpeg' 'FFmpeg' { Test-FFmpeg }) { return }
  Install-FFmpegFallback
}

function Ensure-VCRuntime {
  if (Test-VCRuntime) {
    Write-Host "[OK] Required Windows runtime support already available." -ForegroundColor Green
    return
  }
  if (Try-WingetPackage 'Microsoft.VCRedist.2015+.x64' 'Microsoft Visual C++ runtime' { Test-VCRuntime }) { return }
  Install-VCRuntimeFallback
}

try {
  if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
    throw "The current Sthang Studio Windows installer supports x64 Windows only. Detected architecture: $($env:PROCESSOR_ARCHITECTURE)."
  }

  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host "WinGet is not available. That's okay - using direct per-user downloads instead." -ForegroundColor Yellow
  }

  Ensure-VCRuntime
  Ensure-Node
  Ensure-Python
  Ensure-FFmpeg

  Write-Host ""
  Write-Host "Running Sthang Studio setup..." -ForegroundColor Cyan
  $env:KCS_NONINTERACTIVE = '1'
  cmd /c "`"$Root\setup-windows.bat`""
  if ($LASTEXITCODE -ne 0) { throw 'Sthang Studio setup did not finish.' }

  Write-Host ""
  Write-Host "AI setup happens inside the app: Settings > AI connection." -ForegroundColor Cyan

  try {
    & (Join-Path $Root 'scripts\ensure-shortcut.ps1')
    Write-Host "[OK] Desktop shortcut created/updated: Sthang Studio" -ForegroundColor Green
  } catch {
    Write-Host "Desktop shortcut could not be created, but the app is installed." -ForegroundColor Yellow
  }

  Write-Host ""
  Write-Host "Installation complete." -ForegroundColor Green
  Write-Host "Double-click Sthang Studio on the desktop or run run-windows.bat. Then open Settings > AI connection and paste your Gemini key."
  exit 0
} catch {
  Write-Host ""
  Write-Host "Sthang Studio installation could not finish." -ForegroundColor Red
  Write-Host $_.Exception.Message -ForegroundColor Yellow
  Write-Host "Fix the message above, then run INSTALL-NEW-PC.bat again. Your existing Sthang Studio files were not deleted." -ForegroundColor DarkGray
  exit 1
}
