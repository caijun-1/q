; Q v1.0.0 专属安装与卸载向导 UI 定制脚本（NSIS MUI2 + nsDialogs）
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

; ── 1. 专属品牌文案与视觉配色 ──
!define MUI_BGCOLOR "FAF9F5"
!define MUI_TEXTCOLOR "141413"

!define MUI_WELCOMEPAGE_TITLE "欢迎安装 Q 桌面智能体"
!define MUI_WELCOMEPAGE_TITLE_3LINES
!define MUI_WELCOMEPAGE_TEXT "Q 融合了优雅的对话体验与本地工程内核：$\r$\n$\r$\n  • 本地优先架构：SQLite 混合知识库与离线隐私锁$\r$\n  • 多模型自由配置：同屏对比、推理滑块与 Token 贪吃蛇热力图$\r$\n  • 细粒度工具审批：写入前 Diff 预览与检查点时光倒流$\r$\n$\r$\n点击「下一步」选择安装位置并开始安装。"

!define MUI_FINISHPAGE_TITLE "Q 已准备就绪"
!define MUI_FINISHPAGE_TITLE_3LINES
!define MUI_FINISHPAGE_TEXT "Q 已成功安装到你的电脑。$\r$\n$\r$\n你可以立即启动 Q，连接任意主流模型或本地 Ollama / LM Studio 开始创作与开发。"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 Q"

!define MUI_UNWELCOMEPAGE_TITLE "卸载 Q 桌面智能体"
!define MUI_UNWELCOMEPAGE_TITLE_3LINES
!define MUI_UNWELCOMEPAGE_TEXT "此向导将从本机移除 Q 程序文件。$\r$\n$\r$\n在下一步中，你可以自由决定是否保留本地对话记录、Token 消耗统计与模型配置。"

!define MUI_UNFINISHPAGE_TITLE "Q 已从本机移除"
!define MUI_UNFINISHPAGE_TEXT "感谢你使用 Q。$\r$\n$\r$\n若你选择了保留个人数据，所有本地会话与配置仍安全存放在 %APPDATA%\Q 目录，日后重新安装即可无缝恢复。"

; ── 2. 自定义卸载选项页（保护用户数据） ──
!macro customUnWelcomePage
  !insertmacro MUI_UNPAGE_WELCOME
  UninstPage custom un.QDataOptionsPage un.QDataOptionsLeave
!macroend

!macro customUnInit
  ; 卸载前静默关闭正在运行的 Q
  nsExec::ExecToLog 'taskkill /F /IM "Q.exe" /T'
!macroend

!macro customInit
  ; 安装前静默尝试关闭可能仍在运行的旧版 Q
  nsExec::ExecToLog 'taskkill /F /IM "Q.exe" /T'
!macroend

!macro customUnInstall
  ; 若用户在专属卸载页勾选了彻底清除数据，则删除 %APPDATA%\Q
  ${If} $Q_PurgeUserDataState == ${BST_CHECKED}
    RMDir /r "$APPDATA\Q"
  ${EndIf}
!macroend

!ifdef BUILD_UNINSTALLER
  Var /GLOBAL Q_UnDialog
  Var /GLOBAL Q_ChkPurgeData
  Var /GLOBAL Q_PurgeUserDataState

  Function un.QDataOptionsPage
    !ifdef MUI_HEADER_TEXT
      !insertmacro MUI_HEADER_TEXT "卸载选项与数据保护" "选择在卸载 Q 时如何处理你的本地数据"
    !endif
    nsDialogs::Create 1018
    Pop $Q_UnDialog
    ${If} $Q_UnDialog == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 8u 100% 28u "默认情况下，卸载仅移除 Q 应用程序本身，不会删除你的对话历史、长期记忆、Token 热力图统计与模型密钥配置。"
    Pop $0

    ${NSD_CreateCheckbox} 0 44u 100% 14u "同时彻底清除本地用户数据（%APPDATA%\Q，包含对话与配置，不可恢复）"
    Pop $Q_ChkPurgeData
    ${NSD_SetState} $Q_ChkPurgeData ${BST_UNCHECKED}
    StrCpy $Q_PurgeUserDataState "0"

    ${NSD_CreateLabel} 12u 64u 92% 24u "提示：保持不勾选可在日后重新安装 Q 时无缝保留全部记录。"
    Pop $0

    nsDialogs::Show
  FunctionEnd

  Function un.QDataOptionsLeave
    ${NSD_GetState} $Q_ChkPurgeData $Q_PurgeUserDataState
  FunctionEnd
!endif
