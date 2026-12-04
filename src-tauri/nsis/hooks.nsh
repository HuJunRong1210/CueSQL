; CueSQL NSIS 安装与零残留卸载钩子（UTF-8 with BOM）
; 依赖 Tauri 2.0 内置 LogicLib.nsh 与 $UpdateMode 变量

!macro _CUESQL_GUARD_PROTECTED_DIR _PROTECTED_DIR
  ${If} "${_PROTECTED_DIR}" != ""
    StrLen $0 "${_PROTECTED_DIR}"
    StrCpy $1 "$INSTDIR" $0
    ${If} $1 == "${_PROTECTED_DIR}"
      StrCpy $2 "$INSTDIR" 1 $0
      ${If} $2 == ""
      ${OrIf} $2 == "\"
        MessageBox MB_OK|MB_ICONSTOP "安全警告：请勿将 CueSQL 安装在系统受保护目录 (${_PROTECTED_DIR}) 中！$\r$\n$\r$\nCueSQL 需要向安装目录下的 data 文件夹写入连接配置、历史记录与本地缓存，系统受保护目录缺少普通写入权限会导致启动失败。$\r$\n$\r$\n请重新选择当前用户目录或普通磁盘子目录（例如 D:\Tools\CueSQL）。" /SD IDOK
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; 1. 拦截磁盘根目录（例如 C:\、D:\、D:）
  StrLen $0 "$INSTDIR"
  ${If} $0 <= 3
    StrCpy $1 "$INSTDIR" 1 1
    ${If} $1 == ":"
      MessageBox MB_OK|MB_ICONSTOP "安全警告：请勿将 CueSQL 安装在磁盘根目录 ($INSTDIR) 下！$\r$\n$\r$\nCueSQL 会在安装目录下创建 data 文件夹存储配置与数据，安装在磁盘根目录存在权限受限与误操作风险，请重新选择具体子目录（例如 D:\Tools\CueSQL）。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ; 2. 拦截系统受保护目录（Program Files / Program Files (x86) / Windows）
  !insertmacro _CUESQL_GUARD_PROTECTED_DIR "$PROGRAMFILES64"
  !insertmacro _CUESQL_GUARD_PROTECTED_DIR "$PROGRAMFILES32"
  !insertmacro _CUESQL_GUARD_PROTECTED_DIR "$PROGRAMFILES"
  !insertmacro _CUESQL_GUARD_PROTECTED_DIR "$WINDIR"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 在线升级 / 覆盖安装时（$UpdateMode == 1）完整保留 $INSTDIR\data，避免丢失用户配置与历史记录
  ; 仅在用户主动卸载（$UpdateMode <> 1）时精准清理 data/，严禁递归删除 $INSTDIR
  ${If} $UpdateMode <> 1
    ${If} ${FileExists} "$INSTDIR\data\*.*"
      RMDir /r "$INSTDIR\data"
    ${EndIf}
    ; 安全非递归删除：仅当安装根目录已完全为空时才移除，绝不误删外部无关文件
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
