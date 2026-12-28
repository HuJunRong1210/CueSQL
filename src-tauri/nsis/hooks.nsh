; CueSQL NSIS 安装、已有安装检测、跨盘数据迁移与零残留卸载钩子（UTF-8 with BOM）
; 依赖 Tauri 2.0 内置 LogicLib.nsh、process.nsh、${UNINSTKEY}、${MANUPRODUCTKEY}、${VERSION}、${MAINBINARYNAME} 与 $UpdateMode

!include "LogicLib.nsh"

; Windows 11 风格清新浅色安装向导视觉配色与中文引导文案
!define MUI_BGCOLOR "FFFFFF"
!define MUI_TEXTCOLOR "1B1F24"
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP_STRETCH AspectFitHeight
!define MUI_WELCOMEPAGE_TITLE_3LINES
!define MUI_WELCOMEPAGE_TITLE "欢迎使用 CueSQL 安装向导"
!define MUI_WELCOMEPAGE_TEXT "CueSQL 是一款轻巧顺手的桌面数据库工作台。$\r$\n$\r$\n• 配置、历史与本地背景集中存放在安装目录 data/ 下，方便随手备份迁移$\r$\n• 支持安全沙盒防误删、可视化表编辑与表关系视图$\r$\n• 卸载或升级不会污染系统盘与注册表残留$\r$\n$\r$\n点击「下一步」选择安装路径（建议选择用户目录或普通磁盘子目录）。"
!define MUI_DIRECTORYPAGE_TEXT_TOP "请选择 CueSQL 的安装文件夹。程序会把连接设置、查询历史与背景资源集中保存在该目录下的 data 文件夹内；为保证正常读写，请勿安装在磁盘根目录或 Program Files 中。"
!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "安装完成"
!define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "CueSQL 已准备就绪，配置与本地数据已安全保存于安装目录 data/ 下。"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "卸载程序将从您的计算机中移除 CueSQL。若为主动卸载，安装目录下的 data/ 数据文件夹与缓存也将一并清理（升级覆盖时会自动保留）。"
!define MUI_UNFINISHPAGE_TITLE "卸载完成"
!define MUI_UNFINISHPAGE_TEXT "CueSQL 已从您的计算机中安全移除，感谢您的使用。"

!macro NSIS_HOOK_PREFINISHPAGE
  !ifdef MUI_FINISHPAGE_RUN_TEXT
    !undef MUI_FINISHPAGE_RUN_TEXT
  !endif
  !define MUI_FINISHPAGE_TITLE "CueSQL 已准备就绪"
  !define MUI_FINISHPAGE_TEXT "CueSQL 已完成安装！$\r$\n$\r$\n现在就可以打开连接本地或远程数据库，也可以在设置中心切换外观主题、自定义背景与快捷栏布局。"
  !define MUI_FINISHPAGE_RUN_TEXT "立即启动 CueSQL"
!macroend

Var CueOldInstDir
Var CueOldVersion
Var CueNormOldDir
Var CueNormInstDir
Var CueMigratedData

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

; 规范化路径：去除首尾双引号与长度大于 3 时的末尾反斜杠，便于准确对比目录
!macro _CUESQL_NORMALIZE_DIR _OUT_VAR _RAW_VAL _UID
  StrCpy ${_OUT_VAR} "${_RAW_VAL}"
  ${If} ${_OUT_VAR} != ""
    StrCpy $0 ${_OUT_VAR} 1
    ${If} $0 == '"'
      StrCpy ${_OUT_VAR} ${_OUT_VAR} "" 1
    ${EndIf}
    StrCpy $0 ${_OUT_VAR} 1 -1
    ${If} $0 == '"'
      StrCpy ${_OUT_VAR} ${_OUT_VAR} -1
    ${EndIf}
    _cuesql_trim_slash_${_UID}:
      StrLen $1 ${_OUT_VAR}
      ${If} $1 > 3
        StrCpy $0 ${_OUT_VAR} 1 -1
        ${If} $0 == "\"
          StrCpy ${_OUT_VAR} ${_OUT_VAR} -1
          Goto _cuesql_trim_slash_${_UID}
        ${EndIf}
      ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !define _CUE_PRE_UID ${__LINE__}
  ; 1. 路径安全防呆：拦截磁盘根目录（例如 C:\、D:\、D:）
  StrLen $0 "$INSTDIR"
  ${If} $0 <= 3
    StrCpy $1 "$INSTDIR" 1 1
    ${If} $1 == ":"
      MessageBox MB_OK|MB_ICONSTOP "安全警告：请勿将 CueSQL 安装在磁盘根目录 ($INSTDIR) 下！$\r$\n$\r$\nCueSQL 会在安装目录下创建 data 文件夹存储配置与数据，安装在磁盘根目录存在权限受限与误操作风险，请重新选择具体子目录（例如 D:\Tools\CueSQL）。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ; 2. 路径安全防呆：拦截系统受保护目录（Program Files / Program Files (x86) / Windows）
  !insertmacro _CUESQL_GUARD_PROTECTED_DIR "$PROGRAMFILES64"
  !insertmacro _CUESQL_GUARD_PROTECTED_DIR "$PROGRAMFILES32"
  !insertmacro _CUESQL_GUARD_PROTECTED_DIR "$PROGRAMFILES"
  !insertmacro _CUESQL_GUARD_PROTECTED_DIR "$WINDIR"

  ; 3. 读取注册表中已记录的原安装路径 ($OldInstDir) 与版本号 ($OldVersion)
  StrCpy $CueOldInstDir ""
  StrCpy $CueOldVersion ""
  StrCpy $CueMigratedData "0"

  ReadRegStr $CueOldInstDir SHCTX "${MANUPRODUCTKEY}" ""
  ${If} $CueOldInstDir == ""
    ReadRegStr $CueOldInstDir SHCTX "${UNINSTKEY}" "InstallLocation"
  ${EndIf}
  ReadRegStr $CueOldVersion SHCTX "${UNINSTKEY}" "DisplayVersion"

  !insertmacro _CUESQL_NORMALIZE_DIR $CueNormOldDir "$CueOldInstDir" "old_${_CUE_PRE_UID}"
  !insertmacro _CUESQL_NORMALIZE_DIR $CueNormInstDir "$INSTDIR" "new_${_CUE_PRE_UID}"

  ; 4. 若检测到历史安装，执行原地更新/修复分流或跨盘改路径安全迁移 data/
  ${If} $CueNormOldDir != ""
    ${If} $CueNormOldDir == $CueNormInstDir
      ; 路径一致：原地更新或同版本修复（静默/自动更新模式下免弹窗直接继续）
      ${If} $UpdateMode <> 1
      ${AndIf} $PassiveMode <> 1
      ${AndIfNot} ${Silent}
        ${If} $CueOldVersion == "${VERSION}"
          MessageBox MB_OKCANCEL|MB_ICONQUESTION "检测到当前目录 ($CueNormInstDir) 已安装相同版本 CueSQL v${VERSION}。$\r$\n$\r$\n是否执行修复安装？将重新写入程序文件，并完整保留 data/ 中的连接配置、加密密钥、设置与 SQL 历史。" /SD IDOK IDOK _cuesql_same_ok_${_CUE_PRE_UID}
          Abort
        ${Else}
          MessageBox MB_OKCANCEL|MB_ICONINFORMATION "检测到当前目录 ($CueNormInstDir) 已安装 CueSQL ($CueOldVersion)。$\r$\n$\r$\n点击“确定”将覆盖更新至 v${VERSION}，原有 data/ 数据（连接配置、加密密钥、设置与 SQL 历史）将完整保留。" /SD IDOK IDOK _cuesql_same_ok_${_CUE_PRE_UID}
          Abort
        ${EndIf}
        _cuesql_same_ok_${_CUE_PRE_UID}:
      ${EndIf}

      ; 进程占用防护：兼容后台系统托盘驻留进程
      ${If} ${FileExists} "$CueNormInstDir\${MAINBINARYNAME}.exe"
        !insertmacro CheckIfAppIsRunning "$CueNormInstDir\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
      ${EndIf}
    ${Else}
      ; 路径变更：提示用户并安全跨盘迁移 data/
      ${If} $UpdateMode <> 1
      ${AndIf} $PassiveMode <> 1
      ${AndIfNot} ${Silent}
        MessageBox MB_OKCANCEL|MB_ICONQUESTION "检测到本机已安装在原位置：$\r$\n$CueNormOldDir$\r$\n$\r$\n建议装回原位置直接覆盖更新。若确认更改至新目录：$\r$\n$CueNormInstDir$\r$\n$\r$\n点击“确定”将继续安装并自动把原 data/ 数据完整迁移至新目录，同时清理旧目录中的 CueSQL 程序文件。" /SD IDOK IDOK _cuesql_mig_ok_${_CUE_PRE_UID}
        Abort
        _cuesql_mig_ok_${_CUE_PRE_UID}:
      ${EndIf}

      ; 迁移前检测旧目录与新目录的后台托盘进程占用
      ${If} ${FileExists} "$CueNormOldDir\${MAINBINARYNAME}.exe"
        !insertmacro CheckIfAppIsRunning "$CueNormOldDir\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
      ${EndIf}
      ${If} ${FileExists} "$CueNormInstDir\${MAINBINARYNAME}.exe"
        !insertmacro CheckIfAppIsRunning "$CueNormInstDir\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
      ${EndIf}

      ; 跨盘安全迁移 data/：Windows 的 Rename 仅支持同一盘符内移动，跨盘会直接失败并破坏迁移；
      ; 因此统一使用 CopyFiles /SILENT 完整复制并校验成功后再清理旧目录，一旦出错立即回滚保留原数据。
      CreateDirectory "$CueNormInstDir"
      ${If} ${FileExists} "$CueNormOldDir\data\*.*"
        ${IfNot} ${FileExists} "$CueNormInstDir\data\*.*"
          ClearErrors
          CopyFiles /SILENT "$CueNormOldDir\data" "$CueNormInstDir"
          ${If} ${Errors}
            MessageBox MB_OK|MB_ICONSTOP "迁移原数据目录 ($CueNormOldDir\data) 到新目录 ($CueNormInstDir) 失败！$\r$\n$\r$\n已立即中止安装并完整保留原目录 $CueNormOldDir\data 不动，请检查磁盘空间或权限后重试。" /SD IDOK
            Abort
          ${EndIf}
          ${IfNot} ${FileExists} "$CueNormInstDir\data\*.*"
            MessageBox MB_OK|MB_ICONSTOP "未能确认新目录 $CueNormInstDir\data 复制成功！$\r$\n$\r$\n已中止安装并完整保留原目录 $CueNormOldDir\data 不动。" /SD IDOK
            Abort
          ${EndIf}
          StrCpy $CueMigratedData "1"
        ${EndIf}
      ${EndIf}

      ; 仅在校验新目录 data/ 复制成功后，精准清理旧目录的 CueSQL 数据与程序文件
      ${If} $CueMigratedData == "1"
        RMDir /r "$CueNormOldDir\data"
      ${EndIf}
      Delete "$CueNormOldDir\${MAINBINARYNAME}.exe"
      Delete "$CueNormOldDir\CueSQL.exe"
      Delete "$CueNormOldDir\uninstall.exe"
      ; 仅在旧目录已空时非递归移除根目录，严禁使用 RMDir /r "$CueNormOldDir"
      RMDir "$CueNormOldDir"
    ${EndIf}
  ${EndIf}
  !undef _CUE_PRE_UID
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 更新注册表路径为最新安装目录，确保后续在线更新与安装检测准确对齐
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" "$INSTDIR"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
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
