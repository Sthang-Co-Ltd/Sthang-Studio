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
  Platform = 'windows-x64'
  Package = $Package
  ExpectedSha256 = $ExpectedSha256
  UnsignedManifest = $UnsignedManifest
  BucketName = $BucketName
  ValidationCommands = @('test:public', 'check:public', 'test:updater', 'test:update-powershell', 'typecheck', 'build')
}
Invoke-OtaStaging @Staging

Write-Host 'The signer independently verifies the complete staged file set and bytes against accepted GitHub source before using the private key.' -ForegroundColor DarkGray
Write-Host 'No release was signed, published, or promoted.' -ForegroundColor Yellow
