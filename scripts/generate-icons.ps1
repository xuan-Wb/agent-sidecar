# Generate simple placeholder icons (no brand assets included).
# Requires Windows PowerShell 5.1 (System.Drawing).
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$repo = Split-Path -Parent $PSScriptRoot
$assets = Join-Path $repo 'desktop\assets'
New-Item -ItemType Directory -Force -Path $assets | Out-Null

function New-Mark {
  param(
    [int]$Size,
    [System.Drawing.Color]$Background,
    [System.Drawing.Color]$Foreground,
    [string]$Path
  )
  $bmp = New-Object System.Drawing.Bitmap($Size, $Size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $bgBrush = New-Object System.Drawing.SolidBrush($Background)
  $g.FillEllipse($bgBrush, 1, 1, $Size - 2, $Size - 2)
  $fontSize = [float]($Size * 0.46)
  $font = New-Object System.Drawing.Font('Segoe UI', $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
  $fgBrush = New-Object System.Drawing.SolidBrush($Foreground)
  $fmt = New-Object System.Drawing.StringFormat
  $fmt.Alignment = [System.Drawing.StringAlignment]::Center
  $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
  $rect = New-Object System.Drawing.RectangleF(0, 0, $Size, $Size)
  $g.DrawString('A', $font, $fgBrush, $rect, $fmt)
  $g.Dispose()

  if ($Path.EndsWith('.ico')) {
    $handle = $bmp.GetHicon()
    $icon = [System.Drawing.Icon]::FromHandle($handle)
    $stream = [System.IO.File]::Create($Path)
    $icon.Save($stream)
    $stream.Close()
    $icon.Dispose()
  } else {
    $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  }
  $bmp.Dispose()
}

$dark = [System.Drawing.Color]::FromArgb(15, 23, 42)
$white = [System.Drawing.Color]::White
$green = [System.Drawing.Color]::FromArgb(16, 185, 129)
$gray = [System.Drawing.Color]::FromArgb(100, 116, 139)

New-Mark -Size 256 -Background $dark -Foreground $white -Path (Join-Path $assets 'icon.png')
New-Mark -Size 256 -Background $dark -Foreground $white -Path (Join-Path $assets 'icon.ico')
New-Mark -Size 32 -Background $green -Foreground $white -Path (Join-Path $assets 'tray-online.ico')
New-Mark -Size 32 -Background $gray -Foreground $white -Path (Join-Path $assets 'tray-offline.ico')

Write-Host "Icons written to $assets"
