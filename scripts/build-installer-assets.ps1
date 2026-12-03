# 生成 Q v1.0.0 专属安装与卸载向导 24-bit BMP 视觉资产（深炭黑石纹 + 蓝图网格 + 暖陶土光晕 + 高清 Logo）
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$buildDir = Join-Path $root "build"
$assetsDir = Join-Path $root "apps\desktop\renderer\assets"
$logoPng = Join-Path $assetsDir "logo-512.png"
$logoIco = Join-Path $assetsDir "logo.ico"

New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
Copy-Item -Force $logoIco (Join-Path $buildDir "icon.ico")
Copy-Item -Force $logoIco (Join-Path $buildDir "uninstallerIcon.ico")

function Save-Bmp24([System.Drawing.Bitmap]$bmp, [string]$outPath) {
  $bmp24 = New-Object System.Drawing.Bitmap($bmp.Width, $bmp.Height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g2 = [System.Drawing.Graphics]::FromImage($bmp24)
  $g2.DrawImage($bmp, 0, 0, $bmp.Width, $bmp.Height)
  $g2.Dispose()
  $bmp24.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Bmp)
  $bmp24.Dispose()
}

function New-SidebarBmp([string]$outPath, [bool]$isUninstall) {
  $w = 164
  $h = 314
  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit

  # 1. 深炭黑石纹渐变背景
  $cTop = if ($isUninstall) { [System.Drawing.Color]::FromArgb(255, 24, 23, 22) } else { [System.Drawing.Color]::FromArgb(255, 28, 27, 25) }
  $cBot = if ($isUninstall) { [System.Drawing.Color]::FromArgb(255, 38, 36, 34) } else { [System.Drawing.Color]::FromArgb(255, 44, 41, 38) }
  $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    (New-Object System.Drawing.Point(0, 0)),
    (New-Object System.Drawing.Point($w, $h)),
    $cTop, $cBot
  )
  $g.FillRectangle($bgBrush, 0, 0, $w, $h)
  $bgBrush.Dispose()

  # 2. 极淡蓝图微网格
  $gridPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(14, 250, 249, 245), 1)
  for ($x = 16; $x -lt $w; $x += 18) { $g.DrawLine($gridPen, $x, 0, $x, $h) }
  for ($y = 16; $y -lt $h; $y += 18) { $g.DrawLine($gridPen, 0, $y, $w, $y) }
  $gridPen.Dispose()

  # 3. 暖陶土径向光晕（居中偏上，衬托 Logo）
  $glowRect = New-Object System.Drawing.Rectangle(-18, 26, 200, 170)
  $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
  $glowPath.AddEllipse($glowRect)
  $pgb = New-Object System.Drawing.Drawing2D.PathGradientBrush($glowPath)
  $pgb.CenterColor = if ($isUninstall) {
    [System.Drawing.Color]::FromArgb(42, 180, 130, 110)
  } else {
    [System.Drawing.Color]::FromArgb(72, 217, 119, 87)
  }
  $pgb.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 217, 119, 87))
  $g.FillEllipse($pgb, $glowRect)
  $pgb.Dispose()
  $glowPath.Dispose()

  # 4. 右侧极细品牌分割光带
  $edgeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(190, 217, 119, 87))
  $g.FillRectangle($edgeBrush, $w - 2, 0, 2, $h)
  $edgeBrush.Dispose()

  # 5. 绘制高清 Q Logo
  if (Test-Path $logoPng) {
    $logo = [System.Drawing.Image]::FromFile($logoPng)
    $logoSize = 74
    $lx = [int](($w - $logoSize) / 2)
    $ly = 62
    $g.DrawImage($logo, $lx, $ly, $logoSize, $logoSize)
    $logo.Dispose()
  }

  # 6. 标题与副标题（使用系统通用无衬线微软雅黑 / Segoe UI）
  $sfCenter = New-Object System.Drawing.StringFormat
  $sfCenter.Alignment = [System.Drawing.StringAlignment]::Center

  $titleFont = New-Object System.Drawing.Font("Segoe UI", 18, [System.Drawing.FontStyle]::Bold)
  $titleBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 250, 249, 245))
  $g.DrawString("Q", $titleFont, $titleBrush, (New-Object System.Drawing.RectangleF(0, 148, $w, 30)), $sfCenter)
  $titleFont.Dispose()
  $titleBrush.Dispose()

  $subFont = New-Object System.Drawing.Font("Microsoft YaHei UI", 8.5, [System.Drawing.FontStyle]::Regular)
  $subBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(210, 200, 196, 188))
  $subText = if ($isUninstall) { "卸载与数据保护向导" } else { "本地优先桌面智能体" }
  $subW = [float]($w - 16)
  $g.DrawString($subText, $subFont, $subBrush, (New-Object System.Drawing.RectangleF(8, 180, $subW, 22)), $sfCenter)
  $subFont.Dispose()
  $subBrush.Dispose()

  # 7. 暖陶土装饰微线
  $accentPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(170, 217, 119, 87), 2)
  $g.DrawLine($accentPen, 62, 212, ($w - 62), 212)
  $accentPen.Dispose()

  # 8. 底部版本与特性印记
  $footFont = New-Object System.Drawing.Font("Segoe UI", 7.5, [System.Drawing.FontStyle]::Regular)
  $footBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(145, 165, 161, 152))
  $g.DrawString("v1.0.0 · Desktop", $footFont, $footBrush, (New-Object System.Drawing.RectangleF(8, 276, $subW, 18)), $sfCenter)
  $footFont.Dispose()
  $footBrush.Dispose()
  $sfCenter.Dispose()

  $g.Dispose()
  Save-Bmp24 $bmp $outPath
  $bmp.Dispose()
}

function New-HeaderBmp([string]$outPath) {
  $w = 150
  $h = 57
  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

  # 与深色/浅色向导顶部协调的柔和暖白底 + 底部细暖陶土边线
  $bg = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 250, 249, 245))
  $g.FillRectangle($bg, 0, 0, $w, $h)
  $bg.Dispose()

  $accent = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(220, 217, 119, 87))
  $g.FillRectangle($accent, 0, $h - 2, $w, 2)
  $accent.Dispose()

  if (Test-Path $logoPng) {
    $logo = [System.Drawing.Image]::FromFile($logoPng)
    $g.DrawImage($logo, 98, 10, 36, 36)
    $logo.Dispose()
  }

  $g.Dispose()
  Save-Bmp24 $bmp $outPath
  $bmp.Dispose()
}

New-SidebarBmp (Join-Path $buildDir "installerSidebar.bmp") $false
New-SidebarBmp (Join-Path $buildDir "uninstallerSidebar.bmp") $true
New-HeaderBmp (Join-Path $buildDir "installerHeader.bmp")

Write-Output "OK: Q 专属安装/卸载视觉资产已生成至 build\"
