param(
  [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$Package,
  [Parameter(Mandatory = $true)][ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$ExpectedSha256,
  [string]$UnsignedManifest,
  [string]$BucketName = 'sthang-studio-updates'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'ota-staging-common.ps1')

$Staging = @{
  Root = Split-Path -Parent $PSScriptRoot
  Platform = 'macos-arm64'
  Package = $Package
  ExpectedSha256 = $ExpectedSha256
  UnsignedManifest = $UnsignedManifest
  BucketName = $BucketName
  ValidationCommands = @('test:public', 'check:public', 'test:updater', 'test:macos', 'test:startup', 'typecheck', 'build')
}
Invoke-OtaStaging @Staging

Write-Host 'Authorize signing with the exact release issue comment: /studio-ota-sign-macos' -ForegroundColor DarkGray
Write-Host 'After public recovery/source evidence is accepted, promote with: /studio-ota-promote-macos' -ForegroundColor DarkGray
Write-Host 'No release was signed, published, or promoted by this staging command.' -ForegroundColor Yellow
