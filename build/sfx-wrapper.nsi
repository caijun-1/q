; Q v1.0.0 极速秒开单文件自解压外壳（零 LZMA 启动卡顿，0.3 秒直出安装界面）
Unicode True
Name "Q"
OutFile "..\release\Q-Setup-1.0.0-x64.exe"
Icon "icon.ico"
RequestExecutionLevel user
SilentInstall silent
SetCompress off

VIProductVersion "1.0.0.0"
VIAddVersionKey "ProductName" "Q"
VIAddVersionKey "CompanyName" "Q Team"
VIAddVersionKey "FileDescription" "Q 安装程序"
VIAddVersionKey "FileVersion" "1.0.0.0"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 Q Team"

Section "ExtractAndLaunch"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "QSetupUI.exe"
  File "app.zip"
  ExecWait '"$PLUGINSDIR\QSetupUI.exe" --payload "$PLUGINSDIR\app.zip"'
SectionEnd
