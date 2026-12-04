function Invoke-OtaStagingNative([string]$Command, [string[]]$Arguments, [string]$Failure) {
  # Native stderr (including Git progress) is informational if the process succeeds.
  $ErrorActionPreference = 'Continue'
  $PSNativeCommandUseErrorActionPreference = $false
  $Output = & $Command @Arguments 2>&1
  if ($LASTEXITCODE -ne 0) { throw $Failure }
  return (($Output | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] }) -join "`n").Trim()
}

function Assert-OtaStagingWrangler {
  $ReviewedWranglerVersion = '4.143.0'
  $Wrangler = 'node_modules/wrangler/bin/wrangler.js'
  $WranglerPackage = 'node_modules/wrangler/package.json'
  if (-not (Test-Path -LiteralPath $Wrangler -PathType Leaf) -or -not (Test-Path -LiteralPath $WranglerPackage -PathType Leaf)) {
    throw 'Run npm ci before staging so the reviewed Wrangler CLI is available.'
  }
  $Failure = 'Could not read the declared, locked, or installed Wrangler version.'
  $DeclaredWranglerVersion = Invoke-OtaStagingNative node @('-p', "require('./package.json').devDependencies.wrangler") $Failure
  $LockedWranglerVersion = Invoke-OtaStagingNative node @('-p', "require('./package-lock.json').packages['node_modules/wrangler'].version") $Failure
  $InstalledWranglerVersion = Invoke-OtaStagingNative node @('-p', "require('./node_modules/wrangler/package.json').version") $Failure
  if ($DeclaredWranglerVersion -cne $ReviewedWranglerVersion -or
      $LockedWranglerVersion -cne $ReviewedWranglerVersion -or
      $InstalledWranglerVersion -cne $ReviewedWranglerVersion) {
    throw "The installed Wrangler CLI must exactly match the reviewed $ReviewedWranglerVersion dependency. Run npm ci and retry."
  }
}

function Get-OtaStagingSha256([string]$Path) {
  # Use .NET directly: staging must not depend on PowerShell module auto-loading.
  $Stream = [IO.File]::OpenRead($Path)
  try {
    $Hasher = [Security.Cryptography.SHA256]::Create()
    try {
      return [BitConverter]::ToString($Hasher.ComputeHash($Stream)).Replace('-', '').ToLowerInvariant()
    } finally {
      $Hasher.Dispose()
    }
  } finally {
    $Stream.Dispose()
  }
}

function Get-QualifiedOtaPackage([string]$Path, [string]$ExpectedSha256) {
  $File = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if ($File -isnot [IO.FileInfo] -or ($File.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The OTA package path must identify an existing regular file.'
  }
  if ($File.Length -le 0 -or $File.Length -gt 8MB) {
    throw 'The OTA package must be non-empty and at most 8 MiB (the production signer staging limit).'
  }
  $Sha256 = Get-OtaStagingSha256 $File.FullName
  if ($Sha256 -ne $ExpectedSha256) { throw 'OTA package SHA-256 does not match -ExpectedSha256 from native acceptance.' }
  return [pscustomobject]@{ Path = $File.FullName; Length = $File.Length; Sha256 = $Sha256 }
}

function Get-OtaStagingHead([string]$ExpectedHead) {
  Invoke-OtaStagingNative git @('fetch', '--no-tags', '-q', 'origin', 'main') 'Could not refresh accepted main.' | Out-Null
  $Head = Invoke-OtaStagingNative git @('rev-parse', 'HEAD') 'Could not resolve HEAD.'
  $Main = Invoke-OtaStagingNative git @('rev-parse', 'origin/main') 'Could not resolve origin/main.'
  if ($Head -cnotmatch '\A[0-9a-f]{40}\z' -or $Head -cne $Main -or ($ExpectedHead -and $Head -cne $ExpectedHead)) {
    throw 'Stage only the exact current accepted main commit. If main changed, qualify a package for the new commit.'
  }
  $Dirty = Invoke-OtaStagingNative git @('status', '--porcelain', '--untracked-files=no') 'Could not inspect tracked source.'
  if ($Dirty) { throw 'Tracked source must be clean before staging.' }
  return $Head
}

function Assert-OtaPackageIdentity($Candidate, [string]$UnsignedManifest, [string]$TrustPath, [string]$Platform, [string]$Version, [string]$Head, [string]$Python) {
  if (-not (Test-Path -LiteralPath $UnsignedManifest -PathType Leaf)) { throw 'The unsigned OTA manifest is required.' }
  $Verifier = @('scripts/update-release.mjs', 'verify-unsigned', '--trust-root', $TrustPath, '--manifest', $UnsignedManifest, '--package', $Candidate.Path)
  Invoke-OtaStagingNative node $Verifier 'The unsigned OTA manifest failed protocol or package verification.' | Out-Null
  $Manifest = Get-Content -LiteralPath $UnsignedManifest -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($Manifest.version -cne $Version) { throw 'The unsigned OTA manifest version does not match package.json.' }
  if ($Manifest.package.sha256 -cne $Candidate.Sha256 -or $Manifest.package.sizeBytes -ne $Candidate.Length) {
    throw 'The unsigned OTA manifest size or SHA-256 does not match the qualified package.'
  }
  if ($Platform -eq 'macos-arm64' -and $Manifest.source.commit -cne $Head) {
    throw 'The unsigned macOS OTA manifest source commit does not match HEAD.'
  }

  # ZIP comment from git archive on Windows, generated runtime evidence on macOS.
  # Use the same standard ZIP reader as native acceptance and never extract the ZIP.
  $ReadIdentity = @'
import json, sys, zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    def read_json(name):
        entries = [entry for entry in archive.infolist() if entry.filename == name]
        if len(entries) != 1 or entries[0].file_size > 1024 * 1024:
            raise ValueError('Invalid OTA package metadata entry')
        return json.loads(archive.read(entries[0]))

    version = read_json('package.json')['version']
    if sys.argv[2] == 'macos-arm64':
        commit = read_json('.sthang/macos-derived-runtime.json')['sourceCommit']
    else:
        commit = archive.comment.decode('ascii')
    print(json.dumps({'version': version, 'commit': commit}))
'@
  $Identity = Invoke-OtaStagingNative $Python @('-c', $ReadIdentity, $Candidate.Path, $Platform) 'Could not read the OTA package source identity.' | ConvertFrom-Json
  if ($Identity.version -cne $Version) { throw 'The OTA package version does not match package.json.' }
  if ($Identity.commit -cne $Head) { throw 'The OTA package source commit does not match HEAD.' }
}

function Invoke-OtaStaging {
  param(
    [string]$Root,
    [string]$Platform,
    [string]$Package,
    [string]$ExpectedSha256,
    [string]$UnsignedManifest,
    [string]$BucketName,
    [string[]]$ValidationCommands
  )

  if ($BucketName -notmatch '^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$') { throw 'BucketName is invalid.' }
  $Candidate = Get-QualifiedOtaPackage $Package $ExpectedSha256
  if ($UnsignedManifest) { $UnsignedManifest = (Resolve-Path -LiteralPath $UnsignedManifest).ProviderPath }
  $Npm = 'npm'
  $Python = 'python3'
  if ([Environment]::OSVersion.Platform -eq 'Win32NT') {
    $Npm = 'npm.cmd'
    $Python = 'python.exe'
  }
  foreach ($Command in @('git', 'node', $Npm, $Python)) {
    if (-not (Get-Command $Command -ErrorAction SilentlyContinue)) { throw "$Command is required." }
  }

  Push-Location -LiteralPath $Root
  try {
    Assert-OtaStagingWrangler
    $Head = Get-OtaStagingHead
    $MacOS = $Platform -eq 'macos-arm64'
    $TrustPath = if ($MacOS) { 'config/update-trust-root-macos.json' } else { 'config/update-trust-root.json' }
    $Trust = Get-Content -LiteralPath $TrustPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($Trust.provisioned -ne $true) { throw 'The accepted Studio public trust root is not provisioned yet.' }
    if ($MacOS -and ($Trust.platform -ne 'macos-arm64' -or $Trust.endpoint -ne 'https://updates.sthang.app/studio/macos-arm64/latest.json')) {
      throw 'The accepted macOS Studio public trust root is not provisioned correctly.'
    }
    $VersionFailure = 'package.json release version is invalid.'
    $Version = Invoke-OtaStagingNative node @('-p', "require('./package.json').version") $VersionFailure
    if ($Version -notmatch '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[A-Za-z-][0-9A-Za-z-]*))*))?$') {
      throw $VersionFailure
    }
    if (-not (Test-Path -LiteralPath "release-notes/v$Version.txt" -PathType Leaf)) { throw "Missing committed release-notes/v$Version.txt." }
    if ($MacOS -and -not (Test-Path -LiteralPath '.sthang/macos-release-build.json' -PathType Leaf)) {
      throw 'Missing committed macOS release build evidence.'
    }
    if (-not $UnsignedManifest) {
      $ManifestName = if ($MacOS) { "Sthang-Studio-OTA-macOS-Apple-Silicon-v$Version.release-unsigned.json" } else { "Sthang-Studio-OTA-v$Version.release.unsigned.json" }
      $UnsignedManifest = Join-Path (Split-Path -Parent $Candidate.Path) $ManifestName
    }
    Write-Host "Verifying the acceptance-qualified $Platform OTA package..." -ForegroundColor Cyan
    Assert-OtaPackageIdentity $Candidate $UnsignedManifest $TrustPath $Platform $Version $Head $Python

    Write-Host 'Running local release validation (no hosted runner)...' -ForegroundColor Cyan
    foreach ($Command in $ValidationCommands) {
      & $Npm run $Command
      if ($LASTEXITCODE -ne 0) { throw "$Command failed." }
    }

    Get-OtaStagingHead $Head | Out-Null
    $ObjectKey = if ($MacOS) { "staging/macos-arm64/$Head/package.zip" } else { "staging/$Head/package.zip" }
    $Wrangler = 'node_modules/wrangler/bin/wrangler.js'
    $Readback = [IO.Path]::GetTempFileName()
    try {
      Write-Host "Staging exact package to private R2 object $ObjectKey..." -ForegroundColor Cyan
      $FinalCandidate = Get-QualifiedOtaPackage $Candidate.Path $Candidate.Sha256
      Invoke-OtaStagingNative node @($Wrangler, 'r2', 'object', 'put', "$BucketName/$ObjectKey", '--file', $FinalCandidate.Path, '--remote') 'R2 staging upload failed.' | Out-Null
      Invoke-OtaStagingNative node @($Wrangler, 'r2', 'object', 'get', "$BucketName/$ObjectKey", '--remote', '--file', $Readback) 'R2 staging readback failed.' | Out-Null
      if ((Get-Item -LiteralPath $Readback).Length -ne $FinalCandidate.Length -or
          (Get-OtaStagingSha256 $Readback) -cne $FinalCandidate.Sha256) {
        throw 'R2 staging readback does not match the qualified OTA package.'
      }
    } finally {
      Remove-Item -LiteralPath $Readback -Force
    }

    Write-Host ''
    Write-Host "Studio $Platform OTA candidate staged and read back." -ForegroundColor Green
    Write-Host "Commit:  $Head"
    Write-Host "Version: $Version"
    Write-Host "R2 key:  $ObjectKey"
    Write-Host "Bytes:   $($FinalCandidate.Length)"
    Write-Host "SHA-256: $($FinalCandidate.Sha256)"
    Write-Host ''
  } finally {
    Pop-Location
  }
}
