; icolink 的按用户安装包（NSIS 3.x / MUI2）。
;
; 设计取舍：
; - 装到 %LOCALAPPDATA%\Programs\icolink，不需要管理员权限；
; - 静默安装不建快捷方式，便于在临时目录做安装/卸载演练；
; - 卸载默认保留 ~/.icolink 与 icolink-backups，询问后才删；
; - 未签名，SmartScreen 可能提示，这是发布前还要补的一项。

Unicode true
!include "MUI2.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "0.0.0"
!endif
!ifndef STAGING
  !error "缺少 /DSTAGING=<成品目录>"
!endif
!ifndef OUTFILE
  !define OUTFILE "icolink-setup.exe"
!endif

Name "icolink ${APP_VERSION}"
Caption "icolink ${APP_VERSION} 安装"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\icolink"
InstallDirRegKey HKCU "Software\icolink" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID zlib
ShowInstDetails show
ShowUninstDetails show
BrandingText "icolink"

!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\icolink.exe"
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

Section "icolink" SecMain
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${STAGING}\*.*"
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; 静默安装（/S）不碰桌面与开始菜单：演练可以装到临时目录而不影响现有快捷方式。
  IfSilent noShortcuts
    CreateDirectory "$SMPROGRAMS\icolink"
    CreateShortcut "$SMPROGRAMS\icolink\icolink.lnk" "$INSTDIR\icolink.exe" "" "$INSTDIR\icolink.exe" 0
    CreateShortcut "$SMPROGRAMS\icolink\卸载 icolink.lnk" "$INSTDIR\uninstall.exe"
    CreateShortcut "$DESKTOP\icolink.lnk" "$INSTDIR\icolink.exe" "" "$INSTDIR\icolink.exe" 0
  noShortcuts:

  WriteRegStr HKCU "Software\icolink" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "DisplayName" "icolink"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "Publisher" "icolink"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "DisplayIcon" "$INSTDIR\icolink.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "NoRepair" 1
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink" "URLInfoAbout" "https://github.com/Octangulus-1130/icolink"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$DESKTOP\icolink.lnk"
  RMDir /r "$SMPROGRAMS\icolink"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\icolink"
  DeleteRegKey HKCU "Software\icolink"

  ; 静默卸载不弹窗，默认保留数据；交互式卸载才询问。
  IfSilent keepData
  MessageBox MB_YESNO|MB_ICONQUESTION \
    "是否同时删除用户数据？$\r$\n$\r$\n包含：$PROFILE\.icolink（配置、运行记录、工作流、触发器）与 $PROFILE\icolink-backups（备份）。$\r$\n选择「否」会保留，方便以后重装继续用。" \
    IDNO keepData
    RMDir /r "$PROFILE\.icolink"
    RMDir /r "$PROFILE\icolink-backups"
  keepData:

  RMDir /r "$INSTDIR"
SectionEnd
