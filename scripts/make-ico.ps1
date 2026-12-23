# Generate build/icon.ico from icon.png (PNG-embedded ICO, 256x256)
# ASCII-only file: PowerShell mis-parses ps1 with Chinese comments under ANSI codepage
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$src = Join-Path $root 'icon.png'
$dstDir = Join-Path $root 'build'
if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir | Out-Null }
$dst = Join-Path $dstDir 'icon.ico'

$png = [System.Drawing.Image]::FromFile($src)
$bmp = New-Object System.Drawing.Bitmap(256, 256)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.DrawImage($png, 0, 0, 256, 256)
$g.Dispose()
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $ms.ToArray()
$bmp.Dispose()
$png.Dispose()

$out = [System.IO.File]::Create($dst)
$bw = New-Object System.IO.BinaryWriter($out)
# ICONDIR: reserved=0, type=1(icon), count=1
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]1)
# ICONDIRENTRY: 256px encoded as 0, colors=0, reserved=0, planes=1, bpp=32, byte size, data offset=22
$bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0)
$bw.Write([uint16]1); $bw.Write([uint16]32)
$bw.Write([uint32]$pngBytes.Length); $bw.Write([uint32]22)
$bw.Write($pngBytes)
$bw.Close()
Write-Host ("OK " + $dst + " (" + $pngBytes.Length + " bytes png payload)")
