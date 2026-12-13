# Build the Windows x64 NSIS installer.
# Run from anywhere: powershell -ExecutionPolicy Bypass -File scripts\build-desktop.ps1
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

if (-not (Test-Path 'node_modules')) {
  npm install
}
if (-not (Test-Path 'desktop/node_modules')) {
  npm install --prefix desktop
}

# Optional mirrors for users in mainland China:
# $env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
# $env:ELECTRON_BUILDER_BINARIES_MIRROR = 'https://npmmirror.com/mirrors/electron-builder-binaries/'

npm --prefix desktop run dist
Write-Host ''
Write-Host "Installer: $repo\desktop\dist\Agent-Sidecar-Setup-<version>.exe"
