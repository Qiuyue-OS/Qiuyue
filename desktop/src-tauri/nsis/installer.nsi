; Qiuyue OS Windows One-Click Compact NSIS Installer Template
; Based directly on Tauri v2 (tauri-bundler 2.11.1 / tauri-v2.13.1) `installer.nsi`.
;
; Behavior:
; - Current-user install (`%LOCALAPPDATA%\Qiuyue OS`) with zero UAC elevation prompt.
; - Zero language-selector popup (`displayLanguageSelector: false`, auto-detects OS language).
; - Zero wizard pages (skips Welcome / License / Reinstall / Directory / Start Menu / Finish):
;   double-clicking opens a compact icon + single-line status + green progress bar window
;   (`ChangeUI` from `compact-ui.rc` -> `compact-ui.dll`), writes shortcuts and uninstaller
;   metadata, auto-closes, and launches Qiuyue OS via `RunAsUser`.
; - Non-silent error reporting: because the details log box is removed, every abort path
;   (WebView2 install failure, running app / bundled Node close failure, extraction or panel
;   validation failure) surfaces a localized `MessageBox MB_ICONSTOP` interactively (or
;   writes to console in `/S` and `/P` modes) and exits cleanly with exit code 2.
; - Safe in-place upgrades: restores previous install directory (unless `/D=` is passed),
;   closes running Qiuyue OS + bundled Node runtime via Restart Manager (checking return
;   codes), stages and validates the replacement beside a marked runtime before swapping,
;   and preserves user data in `%APPDATA%\QiuyueOS`.
; - Aligned uninstaller: interactive uninstall asks confirmation and defaults to preserving
;   `%APPDATA%\QiuyueOS` (explicit warning before deletion); `/DELETEAPPDATA` deletes it
;   non-interactively.
; - Full CLI / `tauri-plugin-updater` compatibility: `/S` (silent, no auto-launch unless `/R`),
;   `/P` (passive, no auto-launch unless `/R`), `/UPDATE`, `/NS` (no shortcuts), `/NOAUTORUN`
;   (skip interactive auto-launch), `/R`, `/ARGS`, `/D=<path>`, and `/DELETEAPPDATA`.

Target {{installer_target}}
Unicode {{unicode}}
ManifestDPIAware true
; Add in `dpiAwareness` `PerMonitorV2` to manifest for Windows 10 1607+ (note this should not affect lower versions since they should be able to ignore this and pick up `dpiAware` `true` set by `ManifestDPIAware true`)
; Currently undocumented on NSIS's website but is in the Docs folder of source tree, see
; https://github.com/kichik/nsis/blob/5fc0b87b819a9eec006df4967d08e522ddd651c9/Docs/src/attributes.but#L286-L300
; https://github.com/tauri-apps/tauri/pull/10106
ManifestDPIAwareness PerMonitorV2

!if "{{compression}}" == "none"
  SetCompress off
!else
  ; Set the compression algorithm. We default to LZMA.
  SetCompressor /SOLID "{{compression}}"
!endif

; Keep above !include to stay ahead of any plugin command
; see https://github.com/tauri-apps/tauri/pull/15422#discussion_r3289239624
{{#if signed_plugins_path}}
!addplugindir "{{signed_plugins_path}}"
{{else}}
{{#each additional_plugins_paths}}
!addplugindir "{{this}}"
{{/each}}
{{/if}}

!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include WordFunc.nsh
!include "FileAssociation.nsh"
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "Win\RestartManager.nsh"

!define /ifndef WM_COMMAND 0x0111
!define /ifndef IDCANCEL 2

; The tauri directory, i.e. the one holding `tauri.conf.json`. Defined here
; rather than with the other defines below because the installer hooks are
; included on the next line and a hook can only use what is already defined,
; and pointing at a file kept next to the config is what a hook needs it for:
;   !define MUI_UNICON "${TAURIDIR}\nsis\uninstall.ico"
{{#if tauri_dir}}
!define TAURIDIR "{{tauri_dir}}"
{{/if}}

{{#if installer_hooks}}
!include "{{installer_hooks}}"
{{/if}}

!define MANUFACTURER "{{manufacturer}}"
!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define VERSIONWITHBUILD "{{version_with_build}}"
!define HOMEPAGE "{{homepage}}"
!define INSTALLMODE "{{install_mode}}"
!define LICENSE "{{license}}"
!define INSTALLERICON "{{installer_icon}}"
!define SIDEBARIMAGE "{{sidebar_image}}"
!define HEADERIMAGE "{{header_image}}"
!define UNINSTALLERICON "{{uninstaller_icon}}"
!define UNINSTALLERHEADERIMAGE "{{uninstaller_header_image}}"
!define MAINBINARYNAME "{{main_binary_name}}"
!define MAINBINARYSRCPATH "{{main_binary_path}}"
!define BUNDLEID "{{bundle_id}}"
!define COPYRIGHT "{{copyright}}"
!define OUTFILE "{{out_file}}"
!define ARCH "{{arch}}"
!define ALLOWDOWNGRADES "{{allow_downgrades}}"
!define DISPLAYLANGUAGESELECTOR "{{display_language_selector}}"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!define WINDOWSUNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define UNINSTKEY "${WINDOWSUNINSTKEY}\${PRODUCTNAME}"
!define MANUKEY "Software\${MANUFACTURER}"
!define MANUPRODUCTKEY "${MANUKEY}\${PRODUCTNAME}"
!define UNINSTALLERSIGNCOMMAND "{{uninstaller_sign_cmd}}"
!define ESTIMATEDSIZE "{{estimated_size}}"
!define STARTMENUFOLDER "{{start_menu_folder}}"
; Matches `default_os_data_dir()` in `desktop/src-tauri/src/paths.rs` (`%APPDATA%\QiuyueOS`).
!define QIUYUE_USER_DATA_DIR "$APPDATA\QiuyueOS"

; Command line arguments without the executable path
Var InstallerArgs

; Command line flags, set to 1 when the flag was passed to the installer
Var PassiveMode    ; /P
Var UpdateMode     ; /UPDATE
Var NoShortcutMode ; /NS
Var NoAutorunMode  ; /NOAUTORUN
Var LaunchOnFinish
Var WindowTitle
Var InstallStatus
Var AbortReason
Var AbortHint
Var AbortDialogText
Var PayloadDir
Var StageOwned
Var DeleteAppDataCheckboxState

; Start menu folder used by shortcuts.nsh and the uninstaller
Var AppStartMenuFolder

; Kept for Tauri's `shortcuts.nsh` (empty when not migrating from WiX)
Var WixUninstallKey

; Kept for Tauri's built-in language files (`olderOrUnknownVersionInstalled`)
Var ExistingVersionKind

; Install directory of a previous installation, read from the registry
Var PreviousInstallDir

; Main binary name of a previous installation, read from the registry.
; We used to use the product name as main binary name,
; so this is not necessarily `${MAINBINARYNAME}.exe`
Var OldMainBinaryName

; Install directory passed with `/D=`, empty if there is none.
; Kept because `MULTIUSER_INIT` overwrites $INSTDIR when install mode is `both`
Var CmdLineInstallDir

!if "${ALLOWDOWNGRADES}" == "false"
  ; Version of a previous installation, empty if there is none
  Var ExistingVersion

  ; How ${VERSION} compares to the version of a previous installation,
  ; 0 if equal, 1 if we are upgrading and -1 if we are downgrading
  Var VersionCompareResult
!endif

; Macros and variables only, with no instructions and no dependency on installer
; state, so that they stay safe to include from anywhere in a template
!include "console.nsh"
!include "context.nsh"
!include "dpi.nsh"
!include "process.nsh"
!include "shell.nsh"

; Functions built on top of the macros above
!include "shortcuts.nsh"

; Release any lingering bundled Node.js runtime process (`runtime\node\node.exe`)
; from the same `$INSTDIR` after `CheckIfAppIsRunning` closes the main binary,
; so upgrading or uninstalling never hits a Windows file-lock error on `node.exe`.
; Checks both Restart Manager permission flags and `RmShutdown` return code so
; failures report a localized runtime error instead of a generic file-copy abort.
!macro StopBundledRuntimeIfRunning executablePath
  ${If} ${FileExists} "${executablePath}"
    !insertmacro RestartManager_StartSession $RestartManagerSession
    ${If} $RestartManagerSession != ""
      !insertmacro RestartManager_RegisterFile $RestartManagerSession "${executablePath}"
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmGetList(p $RestartManagerSession, *i .r1, *i .r2, p 0, *i .r3) i .r0'
        ${If} $0 = ${ERROR_MORE_DATA}
          IntOp $0 $3 & ${RmRebootReasonPermissionDenied}
          ${If} $0 <> 0
            !insertmacro RestartManager_EndSession $RestartManagerSession
            StrCpy $AbortReason "$(QyRuntimePermError)"
            ${If} ${Silent}
              !insertmacro WriteErrorToConsole "$(QyRuntimePermError)$\n"
            ${EndIf}
            Abort "$(QyRuntimePermError)"
          ${EndIf}
          System::Call 'RSTRTMGR::RmShutdown(p $RestartManagerSession, i ${RmForceShutdown}, p 0) i .r0'
          ${If} $0 <> 0
            !insertmacro RestartManager_EndSession $RestartManagerSession
            StrCpy $AbortReason "$(QyRuntimeKillFailed)"
            ${If} ${Silent}
              !insertmacro WriteErrorToConsole "$(QyRuntimeKillFailed)$\n"
            ${EndIf}
            Abort "$(QyRuntimeKillFailed)"
          ${EndIf}
        ${EndIf}
      ${EndIf}
      !insertmacro RestartManager_EndSession $RestartManagerSession
    ${EndIf}
  ${EndIf}
!macroend

; Surface any abort reason cleanly when the compact dialog has no details log box,
; then trigger `IDCANCEL` so NSIS runs `.onInstFailed` and exits with code 2.
!macro ReportCompactAbortAndClose
  ShowWindow $mui.InstFilesPage.ProgressBar ${SW_HIDE}
  ${If} $AbortReason == ""
    System::Call 'user32::GetWindowTextW(p $mui.InstFilesPage.Text, t.r0, i 1024)'
    StrCpy $AbortReason $0
  ${EndIf}
  ${If} $AbortReason != ""
  ${AndIf} $AbortHint != ""
    StrCpy $AbortDialogText "$AbortReason$\r$\n$\r$\n$AbortHint"
  ${ElseIf} $AbortReason != ""
    StrCpy $AbortDialogText "$AbortReason"
  ${ElseIf} $AbortHint != ""
    StrCpy $AbortDialogText "$(QyInterrupted)$\r$\n$\r$\n$AbortHint"
  ${Else}
    StrCpy $AbortDialogText "$(QyInterrupted)$\r$\n$\r$\n$(QyRetry)"
  ${EndIf}
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    !insertmacro WriteErrorToConsole "$AbortDialogText$\n"
  ${Else}
    MessageBox MB_ICONSTOP|MB_OK "$AbortDialogText"
  ${EndIf}
  System::Call 'user32::PostMessageW(p $HWNDPARENT, i ${WM_COMMAND}, p ${IDCANCEL}, p 0)'
!macroend

Name "${PRODUCTNAME}"
BrandingText " "
ShowInstDetails nevershow
ShowUninstDetails nevershow
OutFile "${OUTFILE}"
AutoCloseWindow true

; We don't actually use this value as default install path,
; it's just for nsis to append the product name folder in the directory selector
; https://nsis.sourceforge.io/Reference/InstallDir
!define PLACEHOLDER_INSTALL_DIR "placeholder\${PRODUCTNAME}"
InstallDir "${PLACEHOLDER_INSTALL_DIR}"

VIProductVersion "${VERSIONWITHBUILD}"
VIAddVersionKey "ProductName" "${PRODUCTNAME}"
VIAddVersionKey "FileDescription" "${PRODUCTNAME}"
VIAddVersionKey "LegalCopyright" "${COPYRIGHT}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"

; Uninstaller signing command
!if "${UNINSTALLERSIGNCOMMAND}" != ""
  !uninstfinalize '${UNINSTALLERSIGNCOMMAND}'
!endif

; Handle install mode, `currentUser`, `perMachine` or `both`
!if "${INSTALLMODE}" == "perMachine"
  RequestExecutionLevel admin
!endif

!if "${INSTALLMODE}" == "currentUser"
  RequestExecutionLevel user
!endif

!if "${INSTALLMODE}" == "both"
  !define MULTIUSER_MUI
  !define MULTIUSER_INSTALLMODE_INSTDIR "${PRODUCTNAME}"
  !define MULTIUSER_INSTALLMODE_COMMANDLINE
  !if "${ARCH}" == "x64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !else if "${ARCH}" == "arm64"
    !define MULTIUSER_USE_PROGRAMFILES64
  !endif
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_KEY "${UNINSTKEY}"
  !define MULTIUSER_INSTALLMODE_DEFAULT_REGISTRY_VALUENAME "CurrentUser"
  !define MULTIUSER_INSTALLMODEPAGE_SHOWUSERNAME
  !define MULTIUSER_INSTALLMODE_FUNCTION SetMultiUserInstallLocation
  !define MULTIUSER_EXECUTIONLEVEL Highest
  !include MultiUser.nsh
!endif

; Installer icon, unless an installer hook already defined one
!if "${INSTALLERICON}" != ""
  !ifndef MUI_ICON
    !define MUI_ICON "${INSTALLERICON}"
  !endif
!endif

; Uninstaller icon, unless an installer hook already defined one
!if "${UNINSTALLERICON}" != ""
  !ifndef MUI_UNICON
    !define MUI_UNICON "${UNINSTALLERICON}"
  !endif
!endif

; Define registry key to store installer language
!define MUI_LANGDLL_REGISTRY_ROOT "HKCU"
!define MUI_LANGDLL_REGISTRY_KEY "${MANUPRODUCTKEY}"
!define MUI_LANGDLL_REGISTRY_VALUENAME "Installer Language"

; One-click zero-wizard installer pages:
; Skip Welcome, License, InstallMode, Reinstall, Directory, Start Menu, and Finish pages.
; Keep MUI_PAGE_STARTMENU registered (always skipped) so MUI_STARTMENU_WRITE_* /
; MUI_STARTMENU_GETFOLDER macros remain valid for shortcuts.nsh and Section Uninstall.
!if "${STARTMENUFOLDER}" != ""
  !define MUI_STARTMENUPAGE_DEFAULTFOLDER "${STARTMENUFOLDER}"
!endif
!define MUI_PAGE_CUSTOMFUNCTION_PRE Skip
!insertmacro MUI_PAGE_STARTMENU Application $AppStartMenuFolder

; Compact single progress bar install page (`compact-ui.dll`).
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowInstallProgress
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE FinishInstallProgress
!insertmacro MUI_PAGE_INSTFILES

; Compact single progress bar uninstall page (interactive confirmation runs in `un.onInit`).
!define MUI_PAGE_CUSTOMFUNCTION_SHOW un.ShowUninstallProgress
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE un.FinishUninstallProgress
!insertmacro MUI_UNPAGE_INSTFILES

; Override only `IDD_INST` (105) and `IDD_INSTFILES` (106) AFTER `MUI_INTERFACE` has run
; `ChangeUI all modern.exe`, keeping `IDD_VERIFY` and other NSIS defaults intact.
!ifdef TAURIDIR
  ChangeUI IDD_INST "${TAURIDIR}\nsis\compact-ui.dll"
  ChangeUI IDD_INSTFILES "${TAURIDIR}\nsis\compact-ui.dll"
!else
  ChangeUI IDD_INST "compact-ui.dll"
  ChangeUI IDD_INSTFILES "compact-ui.dll"
!endif

; Languages
{{#each languages}}
!insertmacro MUI_LANGUAGE "{{this}}"
LangString choowHowToInstall 0 ""
{{/each}}
!insertmacro MUI_RESERVEFILE_LANGDLL
{{#each language_files}}
  !include "{{this}}"
{{/each}}

LangString QySetupTitle ${LANG_SIMPCHINESE} "秋月 OS 安装"
LangString QySetupTitle ${LANG_ENGLISH} "Qiuyue OS Setup"
LangString QyUpgradeTitle ${LANG_SIMPCHINESE} "秋月 OS 更新"
LangString QyUpgradeTitle ${LANG_ENGLISH} "Qiuyue OS Update"
LangString QyUninstallTitle ${LANG_SIMPCHINESE} "秋月 OS 卸载"
LangString QyUninstallTitle ${LANG_ENGLISH} "Qiuyue OS Uninstall"
LangString QyInstallStatus ${LANG_SIMPCHINESE} "正在安装…"
LangString QyInstallStatus ${LANG_ENGLISH} "Installing…"
LangString QyUpgradeStatus ${LANG_SIMPCHINESE} "正在更新…"
LangString QyUpgradeStatus ${LANG_ENGLISH} "Updating…"
LangString QyUninstallStatus ${LANG_SIMPCHINESE} "正在卸载…"
LangString QyUninstallStatus ${LANG_ENGLISH} "Uninstalling…"
LangString QyBusy ${LANG_SIMPCHINESE} "另一个秋月 OS 安装程序正在运行，请先完成那次安装。"
LangString QyBusy ${LANG_ENGLISH} "Another Qiuyue OS installer is running. Finish that installation first."
LangString QyInterrupted ${LANG_SIMPCHINESE} "安装未完成。"
LangString QyInterrupted ${LANG_ENGLISH} "Installation could not be completed."
LangString QyWebViewRetry ${LANG_SIMPCHINESE} "请检查网络连接，或先安装 Microsoft Edge WebView2 运行时后重试。"
LangString QyWebViewRetry ${LANG_ENGLISH} "Check your connection or install Microsoft Edge WebView2 Runtime, then retry."
LangString QyRetry ${LANG_SIMPCHINESE} "请关闭秋月 OS 后重新运行安装程序。"
LangString QyRetry ${LANG_ENGLISH} "Close Qiuyue OS and run the installer again."
LangString QyUninstallRetry ${LANG_SIMPCHINESE} "请关闭秋月 OS 后重新尝试卸载。"
LangString QyUninstallRetry ${LANG_ENGLISH} "Close Qiuyue OS and run the uninstaller again."
LangString QyIncomplete ${LANG_SIMPCHINESE} "文件未能完整写入。请检查安装包、文件夹权限和磁盘可用空间。"
LangString QyIncomplete ${LANG_ENGLISH} "Files could not be written completely. Check your download, folder permissions, and free disk space."
LangString QyPanelMissing ${LANG_SIMPCHINESE} "控制面板文件缺失，已保留原有版本。请重新下载安装包后再试。"
LangString QyPanelMissing ${LANG_ENGLISH} "Control panel files are missing; your previous installation was kept. Download the installer again and retry."
LangString QyRuntimePermError ${LANG_SIMPCHINESE} "权限不足，无法关闭秋月 OS 后台服务进程（node.exe）。请手动关闭后重试。"
LangString QyRuntimePermError ${LANG_ENGLISH} "Insufficient permissions to close the Qiuyue OS background runtime (node.exe). Close it manually and retry."
LangString QyRuntimeKillFailed ${LANG_SIMPCHINESE} "未能关闭秋月 OS 后台服务进程（node.exe）。请退出托盘程序或在任务管理器结束相关 node.exe 后重试。"
LangString QyRuntimeKillFailed ${LANG_ENGLISH} "Could not close the Qiuyue OS background runtime (node.exe). Quit from the system tray or end the lingering node.exe process and retry."
LangString QyShortcut ${LANG_SIMPCHINESE} "部分快捷方式未能创建，可直接从安装目录运行 ${MAINBINARYNAME}.exe："
LangString QyShortcut ${LANG_ENGLISH} "A shortcut could not be created. Start ${MAINBINARYNAME}.exe directly from:"
LangString QyLaunchError ${LANG_SIMPCHINESE} "秋月 OS 已安装，但未能自动打开。请手动运行："
LangString QyLaunchError ${LANG_ENGLISH} "Qiuyue OS was installed but could not open automatically. Start it here:"
LangString QyUninstallConfirm ${LANG_SIMPCHINESE} "确定要卸载秋月 OS 吗？"
LangString QyUninstallConfirm ${LANG_ENGLISH} "Uninstall Qiuyue OS?"
LangString QyUninstallDeleteData ${LANG_SIMPCHINESE} "同时永久删除以下目录及其中的人设、长期记忆、配置和凭据吗？$\r$\n$\r$\n${QIUYUE_USER_DATA_DIR}$\r$\n$LOCALAPPDATA\${BUNDLEID}$\r$\n$\r$\n选择“否”可保留数据，重装后继续使用。"
LangString QyUninstallDeleteData ${LANG_ENGLISH} "Also permanently delete these folders and their contents, including your persona, long-term memories, settings, and credentials?$\r$\n$\r$\n${QIUYUE_USER_DATA_DIR}$\r$\n$LOCALAPPDATA\${BUNDLEID}$\r$\n$\r$\nChoose No to keep your data for reinstallation."

Caption "$(QySetupTitle)"
UninstallCaption "$(QyUninstallTitle)"

Function ShowInstallProgress
  ; Keep all hidden wizard buttons off-screen even if NSIS sets PF_BACK_SHOW.
  ShowWindow $mui.Button.Back ${SW_HIDE}
  ShowWindow $mui.Button.Next ${SW_HIDE}
  ShowWindow $mui.Button.Cancel ${SW_HIDE}
  System::Call 'user32::SetWindowTextW(p $HWNDPARENT, w "$WindowTitle")'
FunctionEnd

Function FinishInstallProgress
  IfAbort 0 done
  !insertmacro ReportCompactAbortAndClose
  done:
FunctionEnd

Function un.ShowUninstallProgress
  ShowWindow $mui.Button.Back ${SW_HIDE}
  ShowWindow $mui.Button.Next ${SW_HIDE}
  ShowWindow $mui.Button.Cancel ${SW_HIDE}
  System::Call 'user32::SetWindowTextW(p $HWNDPARENT, w "$(QyUninstallTitle)")'
FunctionEnd

Function un.FinishUninstallProgress
  IfAbort 0 done
  !insertmacro ReportCompactAbortAndClose
  done:
FunctionEnd

Function .onInit
  StrCpy $WixUninstallKey ""
  StrCpy $ExistingVersionKind ""
  StrCpy $AbortReason ""
  StrCpy $AbortHint ""
  StrCpy $StageOwned 0
  !if "${STARTMENUFOLDER}" != ""
    StrCpy $AppStartMenuFolder "${STARTMENUFOLDER}"
  !endif

  ${GetParameters} $InstallerArgs
  ${GetOptions} $InstallerArgs "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/NS" $NoShortcutMode
  ${IfNot} ${Errors}
    StrCpy $NoShortcutMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/NOAUTORUN" $NoAutorunMode
  ${IfNot} ${Errors}
    StrCpy $NoAutorunMode 1
  ${EndIf}

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    !insertmacro MUI_LANGDLL_DISPLAY
  !endif

  !insertmacro SetContext

  ${If} $INSTDIR != "${PLACEHOLDER_INSTALL_DIR}"
    ; Remember the install dir passed with `/D=`,
    ; `MULTIUSER_INIT` overwrites $INSTDIR when install mode is `both`
    StrCpy $CmdLineInstallDir $INSTDIR
  ${Else}
    ; Set default install location
    !if "${INSTALLMODE}" == "perMachine"
      ${If} ${RunningX64}
        !if "${ARCH}" == "x64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else if "${ARCH}" == "arm64"
          StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
        !else
          StrCpy $INSTDIR "$PROGRAMFILES32\${PRODUCTNAME}"
        !endif
      ${Else}
        StrCpy $INSTDIR "$PROGRAMFILES\${PRODUCTNAME}"
      ${EndIf}
    !else if "${INSTALLMODE}" == "currentUser"
      StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
    !endif

    Call RestorePreviousInstallLocation
  ${EndIf}

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_INIT
  !endif

  ; The current-user registration and payload must have a single writer.
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${BUNDLEID}.Setup") p.r0 ?e'
  Pop $1
  ; The OS closes the returned mutex handle with the installer process.
  ${If} $1 = 183
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
      !insertmacro WriteErrorToConsole "$(QyBusy)$\n"
    ${Else}
      MessageBox MB_ICONINFORMATION|MB_OK "$(QyBusy)"
    ${EndIf}
    SetErrorLevel 1618
    Abort
  ${EndIf}

  StrCpy $LaunchOnFinish 0
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    ${GetOptions} $InstallerArgs "/R" $0
    ${IfNot} ${Errors}
      StrCpy $LaunchOnFinish 1
    ${EndIf}
  ${ElseIf} $NoAutorunMode <> 1
    StrCpy $LaunchOnFinish 1
  ${EndIf}

  StrCpy $WindowTitle "$(QySetupTitle)"
  StrCpy $InstallStatus "$(QyInstallStatus)"
  ${If} ${FileExists} "$INSTDIR\runtime\runtime-manifest.json"
    StrCpy $WindowTitle "$(QyUpgradeTitle)"
    StrCpy $InstallStatus "$(QyUpgradeStatus)"
  ${EndIf}

  ; Abort downgrades if they are disabled
  !if "${ALLOWDOWNGRADES}" == "false"
    ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${If} $ExistingVersion != ""
      nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
      Pop $VersionCompareResult
      ${If} $VersionCompareResult = -1
        ${If} ${Silent}
        ${OrIf} $PassiveMode = 1
          !insertmacro WriteErrorToConsole "$(silentDowngrades)"
        ${Else}
          MessageBox MB_ICONSTOP "$(silentDowngrades)"
        ${EndIf}
        Abort
      ${EndIf}
    ${EndIf}
  !endif
FunctionEnd

Section -Prepare
  StrCpy $AbortReason ""
  StrCpy $AbortHint "$(QyWebViewRetry)"
  ; Keep textonly active through `webview2.nsh` so its status/abort text updates `IDC_INTROTEXT`.
  SetDetailsPrint textonly
  DetailPrint "$InstallStatus"
SectionEnd

; Sections run in the order they are declared,
; so this has to stay above `Section Install`
!include "webview2.nsh"

; Size of the installation in KB and the amount of files and directories
; it contains, only the size is used but `${GetSize}` needs all three
Var InstalledSize
Var InstalledFileCount
Var InstalledDirCount

Section Install
  StrCpy $AbortReason ""
  StrCpy $AbortHint "$(QyRetry)"
  ; Keep textonly active through process checks so upstream `process.nsh` `Abort` text
  ; updates `IDC_INTROTEXT` and is captured by `ReportCompactAbortAndClose`.
  SetDetailsPrint textonly
  DetailPrint "$InstallStatus"
  ClearErrors
  SetOutPath $INSTDIR
  IfErrors incomplete

  !ifmacrodef NSIS_HOOK_PREINSTALL
    !insertmacro NSIS_HOOK_PREINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro StopBundledRuntimeIfRunning "$INSTDIR\runtime\node\node.exe"

  ; Stage an upgrade next to the installed payload. If extracting the new
  ; files is interrupted, the working runtime has not yet been touched.
  SetDetailsPrint none
  StrCpy $PayloadDir $INSTDIR
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\runtime\runtime-manifest.json"
    GetTempFileName $PayloadDir "$INSTDIR"
    IfErrors incomplete
    Delete "$PayloadDir"
    SetOutPath "$PayloadDir"
    IfErrors incomplete
    StrCpy $StageOwned 1
  ${EndIf}

  ; Copy the main executable and runtime into the same payload directory.
  File "${MAINBINARYSRCPATH}"

  ; Copy resources
  {{#each resources_dirs}}
    CreateDirectory "$PayloadDir\\{{this}}"
  {{/each}}
  {{#each resources}}
    File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
  {{/each}}

  IfErrors incomplete
  IfFileExists "$PayloadDir\${MAINBINARYNAME}.exe" 0 incomplete
  IfFileExists "$PayloadDir\runtime\dist\cli.js" 0 incomplete
  IfFileExists "$PayloadDir\runtime\runtime-manifest.json" 0 incomplete
  ; The service can start with a broken login or panel. Check both entry
  ; points before replacing a working installation.
  IfFileExists "$PayloadDir\runtime\dist\webui\public\index.html" 0 missing_panel
  IfFileExists "$PayloadDir\runtime\dist\webui\public\login.js" 0 missing_panel
  IfFileExists "$PayloadDir\runtime\dist\webui\public\main.js" 0 missing_panel
  IfFileExists "$PayloadDir\runtime\dist\webui\public\style.css" 0 missing_panel
  ${If} $PayloadDir != $INSTDIR
    ; Tauri's sole resource root is runtime/. Never touch AppData or userdata.
    SetOutPath "$INSTDIR"
    ClearErrors
    Rename "$INSTDIR\runtime" "$PayloadDir\old-runtime"
    IfErrors incomplete
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      Rename "$INSTDIR\${MAINBINARYNAME}.exe" "$PayloadDir\old.exe"
      IfErrors restore_runtime
    ${EndIf}
    Rename "$PayloadDir\runtime" "$INSTDIR\runtime"
    IfErrors restore_main
    Rename "$PayloadDir\${MAINBINARYNAME}.exe" "$INSTDIR\${MAINBINARYNAME}.exe"
    IfErrors restore_payload
    RMDir /r "$PayloadDir"
    StrCpy $StageOwned 0
  ${EndIf}
  ClearErrors

  ; Copy external binaries
  {{#each binaries}}
    File /a "/oname={{this}}" "{{no-escape @key}}"
  {{/each}}

  IfErrors incomplete

  ; Create file associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      {{#with (association-description association.description ext) as |description| ~}}
         !insertmacro APP_ASSOCIATE "{{ext}}" "{{or association.name ext}}" "{{description}}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0" "Open with ${PRODUCTNAME}" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      {{/with}}
    {{/each}}
  {{/each}}

  ; Register deep links
  {{#each deep_link_protocols as |protocol| ~}}
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "URL Protocol" ""
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}" "" "URL:${BUNDLEID} protocol"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
    WriteRegStr SHCTX "Software\Classes\\{{protocol}}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  {{/each}}

  ; Create uninstaller
  ClearErrors
  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; Save $INSTDIR in registry for future installations
  WriteRegStr SHCTX "${MANUPRODUCTKEY}" "" $INSTDIR

  !if "${INSTALLMODE}" == "both"
    ; Save install mode to be selected by default for the next installation such as updating
    ; or when uninstalling
    WriteRegStr SHCTX "${UNINSTKEY}" $MultiUser.InstallMode 1
  !endif

  IfErrors incomplete
  ; Remove old main binary if it doesn't match new main binary name
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
    Delete "$INSTDIR\$OldMainBinaryName"
  ${EndIf}

  ; A missing previous name is normal on a first install.
  ClearErrors
  ; Save current MAINBINARYNAME for future updates
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"

  ; Registry information for add/remove programs
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "${MANUFACTURER}"
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" "$\"$INSTDIR$\""
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" "1"
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" "1"

  IfErrors incomplete
  ${GetSize} "$INSTDIR" "/M=uninstall.exe /S=0K /G=0" $InstalledSize $InstalledFileCount $InstalledDirCount
  IntOp $InstalledSize $InstalledSize + ${ESTIMATEDSIZE}
  IntFmt $InstalledSize "0x%08X" $InstalledSize
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" "$InstalledSize"

  !if "${HOMEPAGE}" != ""
    WriteRegStr SHCTX "${UNINSTKEY}" "URLInfoAbout" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "URLUpdateInfo" "${HOMEPAGE}"
    WriteRegStr SHCTX "${UNINSTKEY}" "HelpLink" "${HOMEPAGE}"
  !endif

  IfErrors incomplete
  ; Create Start Menu shortcut (respects `/NS` and `/UPDATE`)
  !insertmacro MUI_STARTMENU_WRITE_BEGIN Application
    Call CreateOrUpdateStartMenuShortcut
  !insertmacro MUI_STARTMENU_WRITE_END

  ; Create Desktop shortcut (respects `/NS` and `/UPDATE`)
  Call CreateOrUpdateDesktopShortcut

  SetDetailsPrint textonly
  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  SetAutoClose true
  ; /NS and /UPDATE deliberately leave missing shortcuts alone.
  ${If} $NoShortcutMode <> 1
  ${AndIf} $UpdateMode <> 1
    ${IfNot} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
    ${OrIfNot} ${FileExists} "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        !insertmacro WriteErrorToConsole "$(QyShortcut) $INSTDIR\${MAINBINARYNAME}.exe$\n"
      ${Else}
        MessageBox MB_ICONEXCLAMATION|MB_OK "$(QyShortcut)$\r$\n$INSTDIR\${MAINBINARYNAME}.exe"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Goto complete

  missing_panel:
    StrCpy $AbortReason "$(QyPanelMissing)"
    StrCpy $AbortHint ""
    Goto incomplete

  ; A locked file must not leave a half-swapped pair. Preserve the staging
  ; directory on failure so even an unsuccessful rollback is recoverable.
  restore_payload:
    Rename "$INSTDIR\runtime" "$PayloadDir\runtime"
  restore_main:
    Rename "$PayloadDir\old.exe" "$INSTDIR\${MAINBINARYNAME}.exe"
  restore_runtime:
    Rename "$PayloadDir\old-runtime" "$INSTDIR\runtime"
  incomplete:
    SetDetailsPrint textonly
    ${If} $AbortReason == ""
      StrCpy $AbortReason "$(QyIncomplete)"
    ${EndIf}
    ${If} ${Silent}
      !insertmacro WriteErrorToConsole "$AbortReason$\n"
    ${EndIf}
    Abort "$AbortReason"
  complete:
SectionEnd

Function .onInstFailed
  ; Only remove a directory created by this attempt, never the original
  ; payload or a backup whose rename could not be undone.
  ${If} $StageOwned = 1
  ${AndIfNot} ${FileExists} "$PayloadDir\old-runtime\runtime-manifest.json"
  ${AndIfNot} ${FileExists} "$PayloadDir\old.exe"
    SetOutPath "$INSTDIR"
    RMDir /r "$PayloadDir"
  ${EndIf}
FunctionEnd

Var LaunchArgs

Function .onInstSuccess
  ${If} $LaunchOnFinish = 1
    ${GetOptions} $InstallerArgs "/ARGS" $LaunchArgs
    ${If} ${Errors}
      StrCpy $LaunchArgs ""
    ${EndIf}
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" "$LaunchArgs"
    Pop $0
    ${If} $0 != 0
      ; Do not fall back to starting the app with installer privileges.
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        !insertmacro WriteErrorToConsole "$(QyLaunchError) $INSTDIR\${MAINBINARYNAME}.exe$\n"
      ${Else}
        MessageBox MB_ICONEXCLAMATION|MB_OK "$(QyLaunchError)$\r$\n$INSTDIR\${MAINBINARYNAME}.exe"
      ${EndIf}
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.onInit
  StrCpy $PassiveMode 0
  StrCpy $UpdateMode 0
  StrCpy $DeleteAppDataCheckboxState 0
  StrCpy $AbortReason ""
  StrCpy $AbortHint ""

  !insertmacro SetContext

  !if "${INSTALLMODE}" == "both"
    !insertmacro MULTIUSER_UNINIT
  !endif

  !insertmacro MUI_UNGETLANGUAGE

  ${un.GetParameters} $InstallerArgs
  ${GetOptions} $InstallerArgs "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}

  ${GetOptions} $InstallerArgs "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}

  ; Delete app data without user interaction (e.g. in silent or passive mode)
  ${GetOptions} $InstallerArgs "/DELETEAPPDATA" $DeleteAppDataCheckboxState
  ${IfNot} ${Errors}
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}

  ; Interactive uninstall confirms before opening the compact progress window,
  ; and defaults to keeping `%APPDATA%\QiuyueOS` (MB_DEFBUTTON2) to protect memories.
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
    MessageBox MB_YESNO|MB_ICONQUESTION "$(QyUninstallConfirm)" IDYES un_confirm_ok
      Abort
    un_confirm_ok:
    ${If} $DeleteAppDataCheckboxState <> 1
    ${AndIf} ${FileExists} "${QIUYUE_USER_DATA_DIR}\*.*"
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(QyUninstallDeleteData)" IDNO un_keep_data
        StrCpy $DeleteAppDataCheckboxState 1
      un_keep_data:
    ${EndIf}
  ${EndIf}
FunctionEnd

{{#if deep_link_protocols}}
; Command a deep link protocol is registered to open,
; used to check whether the protocol belongs to this app
Var DeepLinkCommand
{{/if}}

Section Uninstall
  StrCpy $AbortReason ""
  StrCpy $AbortHint "$(QyUninstallRetry)"
  SetDetailsPrint textonly
  DetailPrint "$(QyUninstallStatus)"

  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro StopBundledRuntimeIfRunning "$INSTDIR\runtime\node\node.exe"

  SetDetailsPrint none

  ; Delete main executable
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"

  ; Delete resources
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}

  ; Delete external binaries
  {{#each binaries}}
    Delete "$INSTDIR\\{{this}}"
  {{/each}}

  ; Delete app associations
  {{#each file_associations as |association| ~}}
    {{#each association.ext as |ext| ~}}
      !insertmacro APP_UNASSOCIATE "{{ext}}" "{{or association.name ext}}"
    {{/each}}
  {{/each}}

  ; Delete deep links
  {{#each deep_link_protocols as |protocol| ~}}
    ReadRegStr $DeepLinkCommand SHCTX "Software\Classes\\{{protocol}}\shell\open\command" ""
    ${If} $DeepLinkCommand == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
      DeleteRegKey SHCTX "Software\Classes\\{{protocol}}"
    ${EndIf}
  {{/each}}

  ; Delete uninstaller
  Delete "$INSTDIR\uninstall.exe"

  {{#each resources_ancestors}}
  RMDir /REBOOTOK "$INSTDIR\\{{this}}"
  {{/each}}
  RMDir "$INSTDIR"

  ; Remove shortcuts if not updating
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId

    ; Remove start menu shortcut
    !insertmacro MUI_STARTMENU_GETFOLDER Application $AppStartMenuFolder
    !insertmacro IsShortcutTarget "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
      RMDir "$SMPROGRAMS\$AppStartMenuFolder"
    ${EndIf}
    !insertmacro IsShortcutTarget "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      Delete "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}

    ; Remove desktop shortcuts
    !insertmacro IsShortcutTarget "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro UnpinShortcut "$DESKTOP\${PRODUCTNAME}.lnk"
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove registry information for add/remove programs
  !if "${INSTALLMODE}" == "both"
    DeleteRegKey SHCTX "${UNINSTKEY}"
  !else if "${INSTALLMODE}" == "perMachine"
    DeleteRegKey HKLM "${UNINSTKEY}"
  !else
    DeleteRegKey HKCU "${UNINSTKEY}"
  !endif

  ; Removes the Autostart entry for ${PRODUCTNAME} from the HKCU Run key if it exists.
  ; This ensures the program does not launch automatically after uninstallation if it exists.
  ; If it doesn't exist, it does nothing.
  ; We do this when not updating (to preserve the registry value on updates)
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  ${EndIf}

  ; Delete app data if confirmed by the user or `/DELETEAPPDATA`, and not updating.
  ; Aligns with `default_os_data_dir()` (`%APPDATA%\QiuyueOS`).
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ; Clear the install location $INSTDIR from registry
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"

    ; Clear the install language from registry
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    RmDir /r "$APPDATA\QiuyueOS"
    RmDir /r "$LOCALAPPDATA\${BUNDLEID}"
  ${EndIf}

  SetDetailsPrint textonly
  !ifmacrodef NSIS_HOOK_POSTUNINSTALL
    !insertmacro NSIS_HOOK_POSTUNINSTALL
  !endif

  SetAutoClose true
SectionEnd

!if "${INSTALLMODE}" == "both"
Function SetMultiUserInstallLocation
  ; MultiUser defaults to the installer's Program Files folder. Use the app's
  ; architecture when a native x64 installer contains a 32-bit application.
  !if "${ARCH}" == "x86"
    ${If} $MultiUser.InstallMode == "AllUsers"
      StrCpy $INSTDIR "$PROGRAMFILES32\${PRODUCTNAME}"
    ${EndIf}
  !endif

  Call RestorePreviousInstallLocation
FunctionEnd
!endif

Function RestorePreviousInstallLocation
  ; Install dir passed with `/D=` takes precedence
  ${If} $CmdLineInstallDir != ""
    StrCpy $INSTDIR $CmdLineInstallDir
    Return
  ${EndIf}

  Call GetPreviousInstallLocation
  StrCmp $PreviousInstallDir "" +2 0
    StrCpy $INSTDIR $PreviousInstallDir
FunctionEnd

Function GetPreviousInstallLocation
  ; The registered uninstaller path does not depend on the publisher, which may
  ; have changed since the previous installation. Strip its surrounding quotes.
  ReadRegStr $PreviousInstallDir SHCTX "${UNINSTKEY}" "UninstallString"
  StrCpy $PreviousInstallDir $PreviousInstallDir -1 1
  ${GetParent} $PreviousInstallDir $PreviousInstallDir
FunctionEnd

Function Skip
  Abort
FunctionEnd
