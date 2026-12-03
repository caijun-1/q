# 一键编译 Q v1.0.0 高定无边框 WPF 安装/卸载 UI 并封装为单文件安装包 Q-Setup-1.0.0-x64.exe
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$buildDir = Join-Path $root "build"
$releaseDir = Join-Path $root "release"
$unpackedDir = Join-Path $releaseDir "win-unpacked"
$assetsDir = Join-Path $root "apps\desktop\renderer\assets"
$csFile = Join-Path $root "installer-ui\QSetupUI.cs"
$setupExe = Join-Path $buildDir "QSetupUI.exe"
$appZip = Join-Path $buildDir "app.zip"
$nsiFile = Join-Path $buildDir "sfx-wrapper.nsi"

New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
Copy-Item -Force (Join-Path $assetsDir "logo.ico") (Join-Path $buildDir "icon.ico")
Copy-Item -Force (Join-Path $assetsDir "logo-512.png") (Join-Path $buildDir "logo-512.png")

if (-not (Test-Path (Join-Path $unpackedDir "Q.exe"))) {
  throw "未找到 release\win-unpacked\Q.exe，请先执行 electron-builder --win dir --x64"
}

# 1. 编译高定无边框 WPF 安装/卸载 UI (QSetupUI.exe)
$fw = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319"
$csc = Join-Path $fw "csc.exe"
$wpf = Join-Path $fw "WPF"

Write-Output "[1/3] 正在编译高定无边框安装/卸载 UI (QSetupUI.exe)..."
$cscArgs = @(
  "/nologo",
  "/target:winexe",
  "/optimize+",
  "/utf8output",
  "/out:$setupExe",
  "/win32icon:$(Join-Path $buildDir 'icon.ico')",
  "/win32manifest:$(Join-Path $buildDir 'QSetupUI.manifest')",
  "/resource:$(Join-Path $buildDir 'logo-512.png'),logo-512.png",
  "/reference:$wpf\PresentationCore.dll",
  "/reference:$wpf\PresentationFramework.dll",
  "/reference:$wpf\WindowsBase.dll",
  "/reference:$fw\System.Xaml.dll",
  "/reference:$fw\System.IO.Compression.dll",
  "/reference:$fw\System.IO.Compression.FileSystem.dll",
  "/reference:$fw\Microsoft.CSharp.dll",
  $csFile
)
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw "QSetupUI.exe 编译失败 (exit $LASTEXITCODE)" }
Write-Output "OK: QSetupUI.exe 编译完成 ($([math]::Round((Get-Item $setupExe).Length / 1KB, 1)) KB)"

# 2. 打包 win-unpacked 为 app.zip（Fastest 压缩 + 外层 SetCompress off，实现双击 0.3 秒秒开安装界面）
Write-Output "[2/3] 正在生成应用载荷 app.zip..."
if (Test-Path $appZip) { Remove-Item -Force $appZip }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($unpackedDir, $appZip, [System.IO.Compression.CompressionLevel]::Fastest, $false)
Write-Output "OK: app.zip 已生成 ($([math]::Round((Get-Item $appZip).Length / 1MB, 1)) MB)"

# 3. 使用 makensis 封装静默单文件安装包
$nsisCache = Join-Path $env:LOCALAPPDATA "electron-builder\Cache"
$makensis = Get-ChildItem -Path $nsisCache -Filter "makensis.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
if (-not $makensis) {
  $makensis = (Get-Command makensis.exe -ErrorAction SilentlyContinue).Source
}
if (-not $makensis) {
  throw "未找到 makensis.exe，请先确保 electron-builder NSIS 缓存已就绪"
}

Write-Output "[3/3] 正在封装单文件安装包 release\Q-Setup-1.0.0-x64.exe..."
# 确保 nsi 为 UTF-8 BOM 编码避免中文版本信息乱码
$nsiText = [System.IO.File]::ReadAllText($nsiFile, [System.Text.Encoding]::UTF8)
[System.IO.File]::WriteAllText($nsiFile, $nsiText, (New-Object System.Text.UTF8Encoding($true)))

& $makensis $nsiFile
if ($LASTEXITCODE -ne 0) { throw "makensis 封装失败 (exit $LASTEXITCODE)" }

$finalExe = Join-Path $releaseDir "Q-Setup-1.0.0-x64.exe"
$sizeMb = [math]::Round((Get-Item $finalExe).Length / 1MB, 2)
Write-Output "OK: 高定安装包构建完成 -> $finalExe ($sizeMb MB)"
