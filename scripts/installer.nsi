; icolink 的按用户安装包（NSIS 3.x / MUI2）。
;
; 设计取舍：
; - 装到 %LOCALAPPDATA%\Programs\icolink，不需要管理员权限；
; - 交互与静默安装都创建桌面 / 开始菜单快捷方式；演练用 /DSHORTCUT_ROOT=<目录>
;   把快捷方式引到临时目录，不污染演练机的真实桌面；
; - 卸载默认保留 ~/.icolink 与 icolink-backups，询问后才删；
; - 未签名，SmartScreen 可能提示，这是发布前还要补的一项。
;
; 覆盖安装（升级）要处理三件事，缺任何一件都会「装完看起来成功、其实坏了」：
; 1. 应用正在运行时 icolink.exe 被占用，File 写不进去 —— 先关掉（交互式询问，
;    静默式先软后硬），关不掉就中止，不留下半套文件；
; 2. 新版本删掉的文件不会因为 File /r 消失 —— 旧 asar / dll / locale 残留会让
;    启动行为取决于「哪份先被加载」。目标目录确认是 icolink 的安装时整目录重建；
; 3. 目标目录不是空的、又不是 icolink 的目录时，绝不先删：只提示后追加内容。

Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "StrFunc.nsh"

${Using:StrFunc} StrLoc

!ifndef APP_VERSION
  !define APP_VERSION "0.0.0"
!endif
!ifndef STAGING
  !error "缺少 /DSTAGING=<成品目录>"
!endif
!ifndef OUTFILE
  !define OUTFILE "icolink-setup.exe"
!endif
!ifndef EXE_NAME
  !define EXE_NAME "icolink.exe"
!endif
; 注册表位置允许 /D 覆盖：演练（test/installer-upgrade.test.js）用独立的键，
; 不去碰用户真实安装留下的 InstallDir / DisplayVersion。
!ifndef REG_ROOT
  !define REG_ROOT "Software\icolink"
!endif
!ifndef UNINST_KEY
  !define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink"
!endif
; 快捷方式根目录；留空 = 真实桌面与开始菜单。演练传入临时目录，
; 安装与卸载都只读写那棵树，测试不会在宿主桌面留下指向临时目录的 .lnk。
!ifndef SHORTCUT_ROOT
  !define SHORTCUT_ROOT ""
!endif

Name "icolink ${APP_VERSION}"
Caption "icolink ${APP_VERSION} 安装"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\icolink"
InstallDirRegKey HKCU "${REG_ROOT}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID zlib
ShowInstDetails show
ShowUninstDetails show
BrandingText "icolink"

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE_NAME}"
!define MUI_FINISHPAGE_RUN_TEXT "启动 icolink"
!define MUI_DIRECTORYPAGE_TEXT_TOP "选择 icolink 的安装位置。默认在用户目录，不需要管理员权限；要装到 D 盘等位置，点「浏览」选择你有写权限的目录。用户数据始终保存在 %USERPROFILE%\.icolink，不会随安装目录变化。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Var ExistingVersion
Var Running
; 快捷方式落点。不能把 ${SHORTCUT_ROOT} 直接拼进 CreateDirectory：默认为空时
; 会展开成 "\Desktop" 这种相对路径，makensis 直接拒编。统一先落到变量里。
Var ShortcutDesktop
Var ShortcutPrograms
Var ShortcutIcon

Function .onInit
  ReadRegStr $ExistingVersion HKCU "${UNINST_KEY}" "DisplayVersion"
FunctionEnd

; 进程是否在跑。用系统自带的 tasklist，不引入 NSIS 插件：插件要额外的 dll，
; 发布链路里多一个「忘了带」就会静默失效。
Function DetectRunning
  StrCpy $Running ""
  nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq ${EXE_NAME}" /FO CSV /NH'
  Pop $0
  Pop $1
  ${StrLoc} $2 $1 "${EXE_NAME}" ">"
  StrCmp $2 "" +2
    StrCpy $Running "1"
FunctionEnd

; 保证安装前没有实例占着文件。交互式：先问，再软关（taskkill 不带 /F 发 WM_CLOSE）；
; 静默式（/S，脚本与演练用）：先软关，关不掉再强杀，并且等文件句柄真的释放。
Function EnsureClosed
  ${Do}
    Call DetectRunning
    ${If} $Running == ""
      ${ExitDo}
    ${EndIf}
    ${If} ${Silent}
      DetailPrint "icolink 正在运行，先关闭它 …"
      nsExec::Exec '"$SYSDIR\taskkill.exe" /IM ${EXE_NAME}'
      Sleep 1500
      Call DetectRunning
      ${If} $Running != ""
        nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM ${EXE_NAME}'
        Sleep 1500
        Call DetectRunning
      ${EndIf}
      ; 静默安装没有界面可以提示：关不掉就中止，退出码非 0。
      ; 放过去只会得到「旧 exe + 新资源 + 新版本号」的混合安装。
      ${If} $Running != ""
        Abort "安装中止：icolink 仍在运行，文件被占用。请先退出应用再重试。"
      ${EndIf}
      ${ExitDo}
    ${Else}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
        "icolink 正在运行。继续安装需要先关闭它：未保存的对话与正在执行的任务会中断。$\r$\n$\r$\n请关闭 icolink（托盘图标 → 退出）后点「重试」。" \
        IDRETRY closeNow
      Abort "安装已取消：请先退出 icolink 再安装。"
      closeNow:
        nsExec::Exec '"$SYSDIR\taskkill.exe" /IM ${EXE_NAME}'
        Sleep 1500
    ${EndIf}
  ${Loop}
FunctionEnd

Section "icolink" SecMain
  SetShellVarContext current
  Call EnsureClosed

  ; 目标目录属于谁：ours = 旧版 icolink（可以整目录重建）。
  ;
  ; 判据必须同时有 exe 与**应用目录**（`resources\app\package.json`，或老打包方式的
  ; `resources\app.asar`）——只看 uninstall.exe 是危险的：那是 Windows 上最常见的
  ; 文件名之一（便携软件、别的安装器都会留一份），一旦据此整目录删除，用户手滑
  ; 选错文件夹就会丢数据。判定不了就按 foreign 处理，只追加不删除。
  ${If} ${FileExists} "$INSTDIR\${EXE_NAME}"
    ${If} ${FileExists} "$INSTDIR\resources\app\package.json"
      StrCpy $3 "ours"
    ${ElseIf} ${FileExists} "$INSTDIR\resources\app.asar"
      StrCpy $3 "ours"
    ${Else}
      StrCpy $3 "foreign"
    ${EndIf}
  ${Else}
    StrCpy $3 ""
    FindFirst $0 $1 "$INSTDIR\*.*"
    ${If} $1 != ""
      StrCpy $3 "foreign"
    ${EndIf}
    FindClose $0
  ${EndIf}

  ${If} $3 == "foreign"
    ${IfNot} ${Silent}
      MessageBox MB_OKCANCEL|MB_ICONQUESTION \
        "目标目录不是空的，而且看起来不是 icolink 的安装位置：$\r$\n$INSTDIR$\r$\n$\r$\n继续会把文件装进去，但不会删除目录里已有的内容。" \
        IDOK +2
      Abort "安装已取消：请换一个空目录，或选择原来的安装位置。"
    ${EndIf}
  ${EndIf}

  ${If} $3 == "ours"
    DetailPrint "检测到已有安装，清理旧版本文件 …"
    RMDir /r "$INSTDIR"
  ${EndIf}
  CreateDirectory "$INSTDIR"

  ${If} $ExistingVersion != ""
    ${If} $ExistingVersion == "${APP_VERSION}"
      DetailPrint "已安装同一版本 ${APP_VERSION}，重新写入文件"
    ${Else}
      DetailPrint "升级：$ExistingVersion → ${APP_VERSION}"
    ${EndIf}
  ${EndIf}

  SetOutPath "$INSTDIR"
  File /r "${STAGING}\*.*"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; 交互式与静默安装（/S）都要建快捷方式：静默装完桌面空空如也是缺陷。
  ; 一律先删同名再建（覆盖式）：重复安装 / 升级只保留一份，不会出现重名副本。
  ; 演练用 SHORTCUT_ROOT 把落点换到临时目录，不去碰真实的桌面与开始菜单。
  ${If} "${SHORTCUT_ROOT}" == ""
    SetShellVarContext current
    StrCpy $ShortcutDesktop "$DESKTOP"
    StrCpy $ShortcutPrograms "$SMPROGRAMS"
  ${Else}
    StrCpy $ShortcutDesktop "${SHORTCUT_ROOT}\Desktop"
    StrCpy $ShortcutPrograms "${SHORTCUT_ROOT}\Programs"
  ${EndIf}
  Delete "$ShortcutDesktop\icolink.lnk"
  Delete "$ShortcutPrograms\icolink\icolink.lnk"
  ; 旧版会在开始菜单放一个「卸载 icolink」快捷方式；卸载入口已经在系统的
  ; 「应用和功能」（注册表 Uninstall 项）里，升级时顺手把旧的清掉。
  Delete "$ShortcutPrograms\icolink\卸载 icolink.lnk"
  CreateDirectory "$ShortcutDesktop"
  CreateDirectory "$ShortcutPrograms\icolink"
  ; exe 是重命名的 electron.exe，内嵌的是 Electron 默认图标；有随包 .ico 就用它。
  ${If} ${FileExists} "$INSTDIR\resources\app\public\icolink.ico"
    StrCpy $ShortcutIcon "$INSTDIR\resources\app\public\icolink.ico"
  ${Else}
    StrCpy $ShortcutIcon "$INSTDIR\${EXE_NAME}"
  ${EndIf}
  CreateShortcut "$ShortcutPrograms\icolink\icolink.lnk" "$INSTDIR\${EXE_NAME}" "" "$ShortcutIcon" 0
  CreateShortcut "$ShortcutDesktop\icolink.lnk" "$INSTDIR\${EXE_NAME}" "" "$ShortcutIcon" 0
  ; P2-1：开始菜单「icolink 命令行」入口。静态测试与卸载清理走同一个
  ; ShortcutPrograms\icolink 目录（卸载时整组 RMDir /r），不直接改用户 PATH。
  Delete "$ShortcutPrograms\icolink\icolink 命令行.lnk"
  CreateShortcut "$ShortcutPrograms\icolink\icolink 命令行.lnk" "$SYSDIR\cmd.exe" \
    '/K call "$INSTDIR\icolink.cmd"' "$ShortcutIcon" 0

  WriteRegStr HKCU "${REG_ROOT}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "icolink"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "icolink"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${EXE_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
  WriteRegStr HKCU "${UNINST_KEY}" "URLInfoAbout" "https://github.com/Octangulus-1130/icolink"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ; 卸载时也先让实例退出：RMDir /r 对占用的文件只会静默跳过，留下半个目录。
  ; 这里用 /F：托盘里的 Electron 应用没有窗口可关，软关对它无效。
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM ${EXE_NAME}'
  Sleep 2000
  ; 快捷方式落点与安装时一致（演练时会落在 SHORTCUT_ROOT 下）。
  ${If} "${SHORTCUT_ROOT}" == ""
    StrCpy $ShortcutDesktop "$DESKTOP"
    StrCpy $ShortcutPrograms "$SMPROGRAMS"
  ${Else}
    StrCpy $ShortcutDesktop "${SHORTCUT_ROOT}\Desktop"
    StrCpy $ShortcutPrograms "${SHORTCUT_ROOT}\Programs"
  ${EndIf}
  Delete "$ShortcutDesktop\icolink.lnk"
  RMDir /r "$ShortcutPrograms\icolink"

  ; 静默卸载不弹窗，默认保留数据；交互式卸载才询问。
  IfSilent keepData
  MessageBox MB_YESNO|MB_ICONQUESTION \
    "是否同时删除用户数据？$\r$\n$\r$\n包含：$PROFILE\.icolink（配置、运行记录、工作流、触发器）与 $PROFILE\icolink-backups（备份）。$\r$\n选择「否」会保留，方便以后重装继续用。" \
    IDNO keepData
    RMDir /r "$PROFILE\.icolink"
    RMDir /r "$PROFILE\icolink-backups"
  keepData:

  RMDir /r "$INSTDIR"

  ; 先删文件、再删登记：文件删不干净（仍被占用）时保留卸载项，用户关掉应用
  ; 还能再卸一次；反过来会得到「卸载项没了、目录还在」的孤儿安装。
  IfFileExists "$INSTDIR\${EXE_NAME}" filesLocked
    DeleteRegKey HKCU "${UNINST_KEY}"
    DeleteRegKey HKCU "${REG_ROOT}"
    Goto uninstallDone
  filesLocked:
    IfSilent uninstallDone
      MessageBox MB_ICONEXCLAMATION \
        "部分文件没能删除，可能仍被占用：$\r$\n$INSTDIR$\r$\n$\r$\n卸载项已保留；关闭 icolink 后可以再运行一次卸载。"
  uninstallDone:
SectionEnd
