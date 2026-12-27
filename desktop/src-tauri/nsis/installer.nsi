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
Var FailedDataDir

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

; Resolve the current user's known folders even when the directory hasn't been
; created yet (CSIDL_FLAG_DONT_VERIFY). Never fall back to the public desktop.
; The config has no startMenuFolder. MUI's skipped Start Menu page would still
; substitute $(^Name) and check Programs\Qiuyue OS instead of Programs.
Var ShortcutDir
Var ShortcutPath
Var ShortcutTemp
Var ShortcutState
Var ShortcutFailures
Var InspectOnly
Var RemovalPath
!define QY_CSIDL_Programs 0x4002
!define QY_CSIDL_LegacyPrograms 0x4002
!define QY_CSIDL_Desktop 0x4010

!macro ResolveShortcut location
  StrCpy $ShortcutState "unknown"
  StrCpy $0 ""
  System::Call 'shell32::SHGetFolderPathW(p 0, i ${QY_CSIDL_${location}}, p 0, i 0, w .r0) i .r1'
  StrCpy $ShortcutDir ""
  ${If} $1 == 0
  ${AndIf} $0 != ""
    StrCpy $ShortcutDir "$0"
    !if "${location}" == "LegacyPrograms"
      ; Older templates also searched the skipped MUI page's default folder.
      ; Only consider existing links there, and never traverse a junction.
      StrCpy $ShortcutDir "$0\${PRODUCTNAME}"
      StrCpy $0 $ShortcutDir
      System::Call 'kernel32::GetFileAttributesW(w r0) i .r1 ?e'
      Pop $2
      ${If} $1 = -1
      ${AndIf} $2 <> 2
      ${AndIf} $2 <> 3
        StrCpy $ShortcutDir ""
      ${ElseIf} $1 <> -1
        IntOp $1 $1 & 0x410
        ${If} $1 <> 0x10
          StrCpy $ShortcutState "foreign"
          StrCpy $ShortcutDir ""
        ${EndIf}
      ${EndIf}
    !else if "${location}" == "Programs"
      !if "${STARTMENUFOLDER}" != ""
        StrCpy $ShortcutDir "$0\${STARTMENUFOLDER}"
      !endif
    !endif
  ${EndIf}
  StrCpy $ShortcutPath "$ShortcutDir\${PRODUCTNAME}.lnk"
!macroend

; Read the stored path without resolving a broken link or launching anything.
; Keep state in named variables across shell.nsh calls, which clobber $0-$5.
!macro ReadShortcutFunction prefix
Function ${prefix}ReadShortcut
  StrCpy $ShortcutState "unknown"
  StrCpy $9 $ShortcutPath
  System::Call 'kernel32::GetFileAttributesW(w r9) i .r0 ?e'
  Pop $1
  ${If} $0 = -1
    ${If} $1 = 2 ; ERROR_FILE_NOT_FOUND
    ${OrIf} $1 = 3 ; ERROR_PATH_NOT_FOUND
      StrCpy $ShortcutState "missing"
    ${EndIf}
    Return
  ${EndIf}
  IntOp $0 $0 & 0x410 ; directory or reparse point
  ${If} $0 <> 0
    StrCpy $ShortcutState "foreign"
    Return
  ${EndIf}
  !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
  ${If} $0 P<> 0
    ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
    ${If} $1 P<> 0
      ${IPersistFile::Load} $1 '(r9, ${STGM_READ}).r2'
      ${If} $2 = 0
        ${IShellLink::GetPath} $0 '(.r3, ${NSIS_MAX_STRLEN}, 0, 0).r2'
        ${IShellLink::GetArguments} $0 '(.r4, ${NSIS_MAX_STRLEN}).r5'
        ${If} $2 = 0
        ${AndIf} $5 = 0
          StrCpy $ShortcutState "foreign"
          ${If} $4 == ""
          ${AndIf} $3 == "$INSTDIR\${MAINBINARYNAME}.exe"
            StrCpy $ShortcutState "owned"
            ${IShellLink::GetWorkingDirectory} $0 '(.r4, ${NSIS_MAX_STRLEN}).r2'
            ${If} $2 = 0
            ${AndIf} $4 == $INSTDIR
              ; A blank icon selects the executable's default icon (older links).
              ${IShellLink::GetIconLocation} $0 '(.r4, ${NSIS_MAX_STRLEN}, .r5).r2'
              ${If} $2 = 0
              ${AndIf} $5 = 0
                ${If} $4 == ""
                ${OrIf} $4 == "$INSTDIR\${MAINBINARYNAME}.exe"
                  StrCpy $ShortcutState "ready"
                ${EndIf}
              ${EndIf}
            ${EndIf}
          ${ElseIf} $4 == ""
          ${AndIf} $3 == "$INSTDIR\${PRODUCTNAME}.exe"
          ${AndIf} $OldMainBinaryName == "${PRODUCTNAME}.exe"
            StrCpy $ShortcutState "legacy"
          ${ElseIf} $4 == ""
            ; A lossy Shell round trip can replace Chinese characters
            ; with '?'. Never treat that as either a match or a wildcard.
            ${GetFileName} "$3" $6
            ${If} $6 == "${MAINBINARYNAME}.exe"
            ${OrIf} $6 == "${PRODUCTNAME}.exe"
              StrCpy $7 $3 4
              ${If} $7 == "\\?\"
                StrCpy $7 $3 "" 4
              ${Else}
                StrCpy $7 $3
              ${EndIf}
              System::Call 'shlwapi::StrChrW(w r7, i 63) p.r6'
              ${If} $6 P<> 0
                StrCpy $ShortcutState "unknown"
              ${EndIf}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      ${IUnknown::Release} $1 ""
    ${EndIf}
    ${IUnknown::Release} $0 ""
  ${EndIf}

  ; COM can fail both for a locked link and for an ordinary file named
  ; *.lnk. Only a successful read disproving the MS-SHLLINK header rules
  ; out a shortcut. A valid header alone never authorizes deletion.
  ${If} $ShortcutState == "unknown"
    StrCpy $9 $ShortcutPath
    System::Call 'kernel32::CreateFileW(w r9, i 0x80000000, i 7, p 0, i 3, i 0x00200000, p 0) p.r0'
    ${If} $0 P<> -1
      System::Alloc 76
      Pop $1
      System::Call 'kernel32::ReadFile(p r0, p r1, i 76, *i .r2, p 0) i.r3'
      ${If} $3 = 1
        System::Call '*$1(i.r4,g.r5)'
        ${If} $2 <> 76
        ${OrIf} $4 <> 0x4c
        ${OrIf} $5 != "${CLSID_ShellLink}"
          StrCpy $ShortcutState "foreign"
        ${EndIf}
      ${EndIf}
      System::Free $1
      System::Call 'kernel32::CloseHandle(p r0)'
    ${EndIf}
  ${EndIf}
FunctionEnd
!macroend
!insertmacro ReadShortcutFunction ""
!insertmacro ReadShortcutFunction "un."

Function WriteShortcut
  StrCpy $ShortcutState "failed"
  ; In skip modes and the historical subfolder, only migrate proven old
  ; targets. A failed move must not be reported as an intentional skip.
  ${If} $NoShortcutMode = 1
  ${OrIf} $UpdateMode = 1
  ${OrIf} $ShortcutTemp == "LegacyPrograms"
    StrCmp $OldMainBinaryName "${PRODUCTNAME}.exe" 0 skipped
    StrCmp $ShortcutDir "" done
    Call ReadShortcut
    StrCmp $ShortcutState "legacy" stage
    StrCmp $ShortcutState "unknown" failed skipped
  ${EndIf}
  StrCmp $ShortcutDir "" done
  ClearErrors
  CreateDirectory "$ShortcutDir"
  IfErrors done
  Call ReadShortcut
  StrCmp $ShortcutState "ready" done
  StrCmp $ShortcutState "foreign" done
  StrCmp $ShortcutState "unknown" done

  stage:
  ; Stage separately. Only replace a verified link to this installation.
  ClearErrors
  SetOutPath "$INSTDIR"
  InitPluginsDir
  IfErrors failed
  CreateShortcut "$PLUGINSDIR\$ShortcutTemp.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
  IfErrors failed
  !insertmacro SetLnkAppUserModelId "$PLUGINSDIR\$ShortcutTemp.lnk"
  ; Metadata writes can take time. Recheck before allowing replacement.
  ${If} $ShortcutState != "missing"
    Call ReadShortcut
    ${If} $ShortcutState != "owned"
    ${AndIf} $ShortcutState != "legacy"
      Goto failed
    ${EndIf}
  ${EndIf}
  StrCpy $0 "$PLUGINSDIR\$ShortcutTemp.lnk"
  StrCpy $1 $ShortcutPath
  StrCpy $2 2 ; MOVEFILE_COPY_ALLOWED for redirected folders
  ${If} $ShortcutState == "owned"
  ${OrIf} $ShortcutState == "legacy"
    StrCpy $2 3 ; also MOVEFILE_REPLACE_EXISTING
  ${EndIf}
  System::Call 'kernel32::MoveFileExW(w r0, w r1, i r2) i .r3'
  StrCmp $3 0 failed
  Call ReadShortcut
  Return
  skipped:
    StrCpy $ShortcutState "skipped"
    Return
  failed:
    StrCpy $ShortcutState "failed"
  done:
FunctionEnd

!macro InstallShortcut location
  !insertmacro ResolveShortcut ${location}
  StrCpy $ShortcutTemp "${location}"
  Call WriteShortcut
  ${If} $ShortcutState != "ready"
  ${AndIf} $ShortcutState != "skipped"
    StrCpy $ShortcutFailures "$ShortcutFailures$\r$\n$(Qy${location}) $ShortcutDir"
  ${EndIf}
  ClearErrors
!macroend

!macro RemoveShortcut location
  !insertmacro ResolveShortcut ${location}
  ${If} $ShortcutDir != ""
    Call un.ReadShortcut
  ${Else}
    StrCpy $ShortcutPath "$(Qy${location})"
  ${EndIf}
  ${If} $ShortcutState == "unknown"
    StrCpy $ShortcutFailures "$ShortcutFailures$\r$\n$ShortcutPath"
  ${ElseIf} $ShortcutState == "owned"
  ${OrIf} $ShortcutState == "ready"
  ${OrIf} $ShortcutState == "legacy"
    ${If} $InspectOnly = 1
      StrCpy $RemovalPath $ShortcutPath
      Call un.CheckDeleteAccess
      ${If} ${Errors}
        StrCpy $ShortcutFailures "$ShortcutFailures$\r$\n$ShortcutPath"
      ${EndIf}
    ${Else}
      !insertmacro UnpinShortcut "$ShortcutPath"
      ClearErrors
      Delete "$ShortcutPath"
      ${If} ${Errors}
      ${OrIf} ${FileExists} "$ShortcutPath"
        StrCpy $ShortcutFailures "$ShortcutFailures$\r$\n$ShortcutPath"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; Release any lingering bundled Node.js runtime process (`runtime\node\node.exe`)
; from the same `$INSTDIR` after `CheckIfAppIsRunning` closes the main binary,
; so upgrading or uninstalling never hits a Windows file-lock error on `node.exe`.
; Checks both Restart Manager permission flags and `RmShutdown` return code so
; failures report a localized runtime error instead of a generic file-copy abort.
!macro StopBundledRuntimeIfRunning executablePath
  ${If} ${FileExists} "${executablePath}"
    !insertmacro RestartManager_StartSession $RestartManagerSession
    StrCmp $RestartManagerSession "" runtime_check_failed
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
      ${EndIf}
    ${EndIf}
    ; Registration, enumeration and shutdown all return zero on success.
    ; Capture the result before EndSession clobbers the scratch registers.
    ${If} $0 <> 0
      !insertmacro RestartManager_EndSession $RestartManagerSession
      runtime_check_failed:
      StrCpy $AbortReason "$(QyRuntimeKillFailed)"
      ${If} ${Silent}
        !insertmacro WriteErrorToConsole "$(QyRuntimeKillFailed)$\n"
      ${EndIf}
      Abort "$(QyRuntimeKillFailed)"
    ${EndIf}
    !insertmacro RestartManager_EndSession $RestartManagerSession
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
LangString QyRuntimeKillFailed ${LANG_SIMPCHINESE} "无法确认秋月 OS 后台服务已退出。请从托盘退出，必要时重启电脑后重试。"
LangString QyRuntimeKillFailed ${LANG_ENGLISH} "Could not confirm the Qiuyue OS runtime has stopped. Quit from the tray or restart Windows and try again."
LangString QyPrograms ${LANG_SIMPCHINESE} "开始菜单"
LangString QyPrograms ${LANG_ENGLISH} "Start menu"
LangString QyLegacyPrograms ${LANG_SIMPCHINESE} "旧开始菜单"
LangString QyLegacyPrograms ${LANG_ENGLISH} "Previous Start menu folder"
LangString QyUnlink ${LANG_SIMPCHINESE} "以下快捷方式无法核实或移除。请关闭占用程序、检查权限或移开冲突的同名文件，再重试卸载。$ShortcutFailures"
LangString QyUnlink ${LANG_ENGLISH} "Could not verify or remove these shortcuts. Close any app using them, check permissions and retry uninstalling.$ShortcutFailures"
LangString QyDesktop ${LANG_SIMPCHINESE} "桌面"
LangString QyDesktop ${LANG_ENGLISH} "Desktop"
LangString QyShortcut ${LANG_SIMPCHINESE} "以下位置的快捷方式未能创建或验证。请检查同名文件及权限，关闭占用程序后重新安装。$ShortcutFailures$\r$\n可直接运行："
LangString QyShortcut ${LANG_ENGLISH} "Could not create or verify these shortcuts. Check file names and permissions, close apps using the links and rerun setup.$ShortcutFailures$\r$\nStart the app here:"
LangString QyLaunchError ${LANG_SIMPCHINESE} "秋月 OS 已安装，但未能自动打开。请手动运行："
LangString QyLaunchError ${LANG_ENGLISH} "Qiuyue OS was installed but could not open automatically. Start it here:"
LangString QyUninstallConfirm ${LANG_SIMPCHINESE} "确定要卸载秋月 OS 吗？"
LangString QyUninstallConfirm ${LANG_ENGLISH} "Uninstall Qiuyue OS?"
LangString QyUninstallDeleteData ${LANG_SIMPCHINESE} "同时永久删除以下目录及其中的人设、长期记忆、配置和凭据吗？$\r$\n$\r$\n${QIUYUE_USER_DATA_DIR}$\r$\n$LOCALAPPDATA\${BUNDLEID}$\r$\n$\r$\n选择“否”可保留数据，重装后继续使用。"
LangString QyUninstallDeleteData ${LANG_ENGLISH} "Also permanently delete these folders and their contents, including your persona, long-term memories, settings, and credentials?$\r$\n$\r$\n${QIUYUE_USER_DATA_DIR}$\r$\n$LOCALAPPDATA\${BUNDLEID}$\r$\n$\r$\nChoose No to keep your data for reinstallation."

LangString QyInvalidInstall ${LANG_SIMPCHINESE} "安装登记或文件不匹配，已停止卸载。请用原账户在原目录重新安装后重试。$\r$\n$INSTDIR"
LangString QyInvalidInstall ${LANG_ENGLISH} "Installation records or files do not match. Reinstall in the original folder with the same account, then retry uninstalling.$\r$\n$INSTDIR"
LangString QyUninstallFileFailed ${LANG_SIMPCHINESE} "卸载未完成。请关闭占用程序并检查权限，必要时在原目录重新安装后重试。$\r$\n$RemovalPath"
LangString QyUninstallFileFailed ${LANG_ENGLISH} "Uninstall incomplete. Close apps using this file and check permissions. Reinstall in place if needed, then retry.$\r$\n$RemovalPath"
LangString QyRegistrationFailed ${LANG_SIMPCHINESE} "无法移除安装登记。请检查权限，用原账户在原目录重新安装后重试。$\r$\n$INSTDIR"
LangString QyRegistrationFailed ${LANG_ENGLISH} "Could not remove the installation record. Check permissions and reinstall in place with the same account, then retry.$\r$\n$INSTDIR"
LangString QyCleanupFailed ${LANG_SIMPCHINESE} "无法确认以下数据已清理。请从托盘退出秋月 OS，核对文件夹归属、权限和链接后重试卸载。$\r$\n$FailedDataDir"
LangString QyCleanupFailed ${LANG_ENGLISH} "Could not verify data removal. Quit Qiuyue OS from the tray, check folder ownership, permissions and links, then retry uninstalling.$\r$\n$FailedDataDir"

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

!macro AcquireSetupMutex
  ; The current-user registration and payload must have a single writer.
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${BUNDLEID}.Setup") p.r0 ?e'
  Pop $1
  ; The OS closes the returned mutex handle with the installer process.
  ${If} $1 = 183
  ${OrIf} $0 P= 0
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
      !insertmacro WriteErrorToConsole "$(QyBusy)$\n"
    ${Else}
      MessageBox MB_ICONINFORMATION|MB_OK "$(QyBusy)"
    ${EndIf}
    SetErrorLevel 1618
    Abort
  ${EndIf}
!macroend

Function .onInit
  StrCpy $ExistingVersionKind ""
  StrCpy $AbortReason ""
  StrCpy $AbortHint ""
  StrCpy $StageOwned 0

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

  !insertmacro AcquireSetupMutex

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
  ; Preserve the old name until all proven old links have been migrated.
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ${If} $CmdLineInstallDir != ""
    ; /D can select another folder. An old name from a different install
    ; cannot authorize replacing a link or deleting an executable here.
    ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
    ${If} $0 != "$\"$INSTDIR\uninstall.exe$\""
      StrCpy $OldMainBinaryName ""
    ${EndIf}
  ${EndIf}
  ClearErrors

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
  StrCpy $ShortcutFailures ""
  !insertmacro InstallShortcut Programs
  !insertmacro InstallShortcut Desktop
  !insertmacro InstallShortcut LegacyPrograms
  ${If} $ShortcutFailures == ""
  ${OrIf} $OldMainBinaryName != "${PRODUCTNAME}.exe"
    ClearErrors
    ${If} $OldMainBinaryName == "${PRODUCTNAME}.exe"
    ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
      Delete "$INSTDIR\${PRODUCTNAME}.exe"
      IfErrors incomplete
    ${EndIf}
    WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${MAINBINARYNAME}.exe"
    IfErrors incomplete
  ${Else}
    ; A later install can retry the move after the sharing violation ends.
    SetErrorLevel 2
  ${EndIf}

  SetDetailsPrint textonly
  !ifmacrodef NSIS_HOOK_POSTINSTALL
    !insertmacro NSIS_HOOK_POSTINSTALL
  !endif

  SetAutoClose true
  ${If} $ShortcutFailures != ""
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
      !insertmacro WriteErrorToConsole "$(QyShortcut)$\r$\n$INSTDIR\${MAINBINARYNAME}.exe$\n"
    ${Else}
      MessageBox MB_ICONEXCLAMATION|MB_OK "$(QyShortcut)$\r$\n$INSTDIR\${MAINBINARYNAME}.exe"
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

!macro CheckForData path
  StrCpy $0 "${path}"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r1 ?e'
  Pop $2
  IntCmp $1 -1 0 un_ask_delete un_ask_delete
  ${If} $2 <> 2 ; ERROR_FILE_NOT_FOUND
  ${AndIf} $2 <> 3 ; ERROR_PATH_NOT_FOUND
    Goto un_ask_delete
  ${EndIf}
!macroend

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

  !if "${DISPLAYLANGUAGESELECTOR}" == "true"
    !insertmacro MUI_UNGETLANGUAGE
  !endif

  ; FileFunc GetOptions accepts prefixes (e.g. /DELETEAPPDATA=false).
  ; Compare complete arguments, ignoring the launch payload after /ARGS.
  System::Call 'kernel32::GetCommandLineW() p.r0'
  System::Call 'shell32::CommandLineToArgvW(p r0, *i .r1) p.r2'
  ${If} $2 P= 0
    SetErrorLevel 2
    Abort
  ${EndIf}
  StrCpy $3 $2
  ${While} $1 > 1
    IntPtrOp $3 $3 + ${NSIS_PTR_SIZE}
    IntOp $1 $1 - 1
    System::Call '*$3(w .r4)'
    ${If} $4 == "/ARGS"
      ${Break}
    ${ElseIf} $4 == "/P"
      StrCpy $PassiveMode 1
    ${ElseIf} $4 == "/UPDATE"
    ${OrIf} $4 == "/REPAIR"
      StrCpy $UpdateMode 1
    ${ElseIf} $4 == "/DELETEAPPDATA"
      StrCpy $DeleteAppDataCheckboxState 1
    ${EndIf}
  ${EndWhile}
  System::Call 'kernel32::LocalFree(p r2)'
  !insertmacro AcquireSetupMutex

  ; Only an affirmative response authorizes deletion. A failed MessageBox
  ; must be treated like No. The legacy cache may be the only remaining data.
  ${IfNot} ${Silent}
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $UpdateMode <> 1
    MessageBox MB_YESNO|MB_ICONQUESTION "$(QyUninstallConfirm)" IDYES un_confirm_ok
      Abort
    un_confirm_ok:
    ${If} $DeleteAppDataCheckboxState <> 1
      ; Only skip the second question if both roots are positively absent.
      !insertmacro CheckForData "${QIUYUE_USER_DATA_DIR}"
      !insertmacro CheckForData "$LOCALAPPDATA\${BUNDLEID}"
      Goto un_keep_data
      un_ask_delete:
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(QyUninstallDeleteData)" IDYES un_delete_data
        Goto un_keep_data
      un_delete_data:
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

!macro UninstallFailed reason
  StrCpy $AbortReason "${reason}"
  StrCpy $AbortHint ""
  ${If} ${Silent}
    !insertmacro WriteErrorToConsole "$AbortReason$\n"
  ${EndIf}
  SetErrorLevel 2
  Abort "$AbortReason"
!macroend

; Accept missing optional resources on a retry, but never treat access
; errors as absence or traverse a junction in the installed payload.
!define /math QY_PATH_LIMIT ${NSIS_MAX_STRLEN} - 1
Function un.Attributes
  ; Never delete the truncated prefix of a long path.
  StrLen $0 $RemovalPath
  ${If} $0 >= ${QY_PATH_LIMIT}
    !insertmacro UninstallFailed "$(QyUninstallFileFailed)"
  ${EndIf}
  StrCpy $0 $RemovalPath
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r1 ?e'
  Pop $2
  ${If} $1 = -1
  ${AndIf} $2 <> 2
  ${AndIf} $2 <> 3
    !insertmacro UninstallFailed "$(QyUninstallFileFailed)"
  ${EndIf}
FunctionEnd

Function un.RequireFile
  Call un.Attributes
  IntOp $1 $1 & 0x410 ; directory or reparse point (also catches -1)
  ${If} $1 <> 0
    !insertmacro UninstallFailed "$(QyInvalidInstall)"
  ${EndIf}
FunctionEnd

Function un.Directory
  Call un.Attributes
  ${If} $1 <> -1
    IntOp $1 $1 & 0x410
    ${If} $1 <> 0x10
      !insertmacro UninstallFailed "$(QyInvalidInstall)"
    ${EndIf}
  ${EndIf}
FunctionEnd

; The self-copy in TEMP runs with the original directory in $INSTDIR.
; Never replace that directory from the registry, or trust MainBinaryName
; from a registration belonging to a different installation.
Function un.VerifyInstall
  StrCmp $INSTDIR "" invalid
  ClearErrors
  GetFullPathName $0 "$INSTDIR"
  IfErrors invalid
  StrCmp $0 $INSTDIR 0 invalid
  ${GetRoot} "$INSTDIR" $3
  StrCmp $3 "" invalid
  StrCmp "$3\" $INSTDIR invalid
  StrCmp $3 $INSTDIR invalid
  ReadRegStr $0 HKCU "${UNINSTKEY}" "UninstallString"
  StrCmp $0 "$\"$INSTDIR\uninstall.exe$\"" 0 invalid
  ; Some older installations have no auxiliary values.
  ReadRegStr $0 HKCU "${UNINSTKEY}" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} $0 != $INSTDIR
  ${AndIf} $0 != "$\"$INSTDIR$\""
    Goto invalid
  ${EndIf}
  ReadRegStr $OldMainBinaryName HKCU "${UNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName != ""
  ${AndIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
  ${AndIf} $OldMainBinaryName != "${PRODUCTNAME}.exe"
    Goto invalid
  ${EndIf}

  StrCpy $RemovalPath "$INSTDIR\runtime\node"
  ${While} $RemovalPath != $3
    StrCmp $RemovalPath "" invalid
    Call un.Directory
    ${GetParent} "$RemovalPath" $RemovalPath
  ${EndWhile}
  StrCpy $RemovalPath "$INSTDIR\uninstall.exe"
  Call un.RequireFile
  StrCpy $RemovalPath "$INSTDIR\${MAINBINARYNAME}.exe"
  Call un.RequireFile
  StrCpy $RemovalPath "$INSTDIR\runtime\runtime-manifest.json"
  Call un.RequireFile
  StrCpy $RemovalPath "$INSTDIR\runtime\node\node.exe"
  Call un.Attributes
  ${If} $1 <> -1
    Call un.RequireFile
  ${EndIf}
  StrCpy $RemovalPath "$INSTDIR\portable.flag"
  Call un.Attributes
  IntCmp $1 -1 0 invalid invalid
  StrCpy $RemovalPath "$INSTDIR\.portable"
  Call un.Attributes
  IntCmp $1 -1 0 invalid invalid
  ClearErrors
  Return
  invalid:
    !insertmacro UninstallFailed "$(QyInvalidInstall)"
FunctionEnd

; Probe DELETE access without setting a disposition. A readable .lnk or
; executable can still be held without FILE_SHARE_DELETE.
Function un.CheckDeleteAccess
  StrCpy $0 $RemovalPath
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r1'
  IntOp $1 $1 & 0x411
  IntCmp $1 0 0 blocked blocked
  System::Call 'kernel32::CreateFileW(w r0, i 0x10000, i 7, p 0, i 3, i 0x00200000, p 0) p.r1'
  ${If} $1 P<> -1
    System::Call 'kernel32::CloseHandle(p r1) i.r0'
    StrCmp $0 0 blocked
    ClearErrors
    Return
  ${EndIf}
  blocked:
    SetErrors
FunctionEnd

Function un.Shortcuts
  ${If} $UpdateMode <> 1
    StrCpy $ShortcutFailures ""
    !insertmacro RemoveShortcut Programs
    !insertmacro RemoveShortcut Desktop
    !insertmacro RemoveShortcut LegacyPrograms
    ${If} $ShortcutFailures != ""
      !insertmacro UninstallFailed "$(QyUnlink)"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.ProcessFile
  Call un.Attributes
  IntCmp $1 -1 done
  ${If} $InspectOnly = 1
    Call un.CheckDeleteAccess
    IfErrors failed
  ${Else}
    IntOp $1 $1 & 0x410
    IntCmp $1 0 0 failed failed
    ClearErrors
    Delete "$RemovalPath"
    IfErrors failed
    Call un.Attributes
    IntCmp $1 -1 done failed failed
  ${EndIf}
  done:
    Return
  failed:
    !insertmacro UninstallFailed "$(QyUninstallFileFailed)"
FunctionEnd

; Use the exact bundle list for both the access probe and deletion. Leave
; the manifest in place until the other resources have been processed.
Function un.Payload
  {{#each resources_ancestors}}
    StrCpy $RemovalPath "$INSTDIR\\{{this}}"
    Call un.Directory
  {{/each}}
  {{#each resources}}
    StrCpy $RemovalPath "$INSTDIR\\{{this.[1]}}"
    Call un.Resource
  {{/each}}
  {{#each binaries}}
    StrCpy $RemovalPath "$INSTDIR\\{{this}}"
    Call un.ProcessFile
  {{/each}}
  ${If} $UpdateMode <> 1
  ${AndIf} $OldMainBinaryName == "${PRODUCTNAME}.exe"
    StrCpy $RemovalPath "$INSTDIR\${PRODUCTNAME}.exe"
    Call un.ProcessFile
  ${EndIf}
  StrCpy $RemovalPath "$INSTDIR\runtime\runtime-manifest.json"
  Call un.ProcessFile
FunctionEnd

Function un.Resource
  StrCmp $RemovalPath "$INSTDIR\runtime\runtime-manifest.json" done
  Call un.ProcessFile
  done:
FunctionEnd

Function un.RemoveEmptyDirectory
  StrCpy $0 $RemovalPath
  System::Call 'kernel32::RemoveDirectoryW(w r0) i.r1 ?e'
  Pop $2
  ; Missing or still containing unrelated files is expected.
  ${If} $1 = 0
  ${AndIf} $2 <> 2
  ${AndIf} $2 <> 3
  ${AndIf} $2 <> 145
    !insertmacro UninstallFailed "$(QyUninstallFileFailed)"
  ${EndIf}
FunctionEnd

Function un.Preflight
  StrCpy $InspectOnly 1
  Call un.Shortcuts
  StrCpy $RemovalPath "$INSTDIR\${MAINBINARYNAME}.exe"
  Call un.ProcessFile
  StrCpy $RemovalPath "$INSTDIR\uninstall.exe"
  Call un.ProcessFile
  Call un.Payload
  ; The current-user x64 registration must be removable before data is touched.
  System::Call 'advapi32::RegOpenKeyExW(p 0x80000001, w "${UNINSTKEY}", i 0, i 0x10101, *p .r1) i.r0'
  ${If} $0 <> 0
    !insertmacro UninstallFailed "$(QyRegistrationFailed)"
  ${EndIf}
  System::Call 'advapi32::RegCloseKey(p r1)'
  StrCpy $InspectOnly 0
FunctionEnd

; The helper consumes the empty request on claim. If it never starts or
; rejects the context, invalidate only the object we created in PLUGINSDIR.
; $1 is an exclusive handle, $RequestIdentity is empty on any uncertainty.
Var IssuedRequest
Var RequestIdentity
Function un.RequestIdentity
  StrCpy $RequestIdentity ""
  System::Alloc 52 ; BY_HANDLE_FILE_INFORMATION
  Pop $0
  StrCmp $0 0 done
  System::Call 'kernel32::GetFileInformationByHandle(p r1, p r0) i.r2'
  ${If} $2 = 1
    System::Call '*$0(i.r2,i.r3,i.r4,i,i,i,i,i.r5,i.r6,i.r7,i.r8,i.r9,i.R0)'
    IntOp $2 $2 & 0x410
    ${If} $2 = 0
    ${AndIf} $6 = 0
    ${AndIf} $7 = 0
    ${AndIf} $8 = 1
      ; Creation time, volume serial number and file index.
      StrCpy $RequestIdentity "$3-$4-$5-$9-$R0"
    ${EndIf}
  ${EndIf}
  System::Free $0
  done:
FunctionEnd

Function un.InvalidateRequest
  ; A non-empty file is never an authorization. Keep the private temp
  ; directory responsible for removing it when NSIS exits.
  System::Call 'kernel32::WriteFile(p r1, *i 1, i 1, *i .r2, p 0) i.r0'
  System::Call 'kernel32::CloseHandle(p r1)'
  ${If} $0 = 0
  ${OrIf} $2 <> 1
    StrCpy $FailedDataDir "$FailedDataDir$\r$\n$PLUGINSDIR"
  ${EndIf}
FunctionEnd

Function un.RevokeRequest
  StrCmp $IssuedRequest "" done
  StrCpy $0 "$PLUGINSDIR\.qiuyue-delete-confirmed"
  System::Call 'kernel32::CreateFileW(w r0, i 0x40000080, i 0, p 0, i 3, i 0x00200000, p 0) p.r1 ?e'
  Pop $2
  ${If} $1 P= -1
    ${If} $2 <> 2
    ${AndIf} $2 <> 3
      StrCpy $FailedDataDir "$FailedDataDir$\r$\n$PLUGINSDIR"
    ${EndIf}
  ${Else}
    Call un.RequestIdentity
    ${If} $RequestIdentity == $IssuedRequest
      Call un.InvalidateRequest
    ${Else}
      System::Call 'kernel32::CloseHandle(p r1)'
    ${EndIf}
  ${EndIf}
  done:
FunctionEnd

!macro RequireAbsent path failed
  StrCpy $0 "${path}"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r1 ?e'
  Pop $2
  IntCmp $1 -1 0 ${failed} ${failed}
  ${If} $2 <> 2
  ${AndIf} $2 <> 3
    Goto ${failed}
  ${EndIf}
!macroend

Section Uninstall
  StrCpy $AbortReason ""
  StrCpy $AbortHint "$(QyUninstallRetry)"
  SetDetailsPrint textonly
  DetailPrint "$(QyUninstallStatus)"

  Call un.VerifyInstall
  !ifmacrodef NSIS_HOOK_PREUNINSTALL
    !insertmacro NSIS_HOOK_PREUNINSTALL
  !endif

  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  !insertmacro StopBundledRuntimeIfRunning "$INSTDIR\runtime\node\node.exe"

  SetDetailsPrint none

  ; Shutdown can wait for user input. Check ownership again afterwards.
  Call un.VerifyInstall
  Call un.Preflight
  ; Leave the install and profile directories before removing anything.
  ; Run the installed binary's non-UI operation while retry is still possible.
  ClearErrors
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    StrCpy $FailedDataDir "${QIUYUE_USER_DATA_DIR}$\r$\n$LOCALAPPDATA\${BUNDLEID}"
    InitPluginsDir
    StrCmp $PLUGINSDIR "" cleanup_failed
    SetOutPath "$PLUGINSDIR"
    IfErrors cleanup_failed
    StrCmp $APPDATA "" cleanup_failed
    StrCmp $LOCALAPPDATA "" cleanup_failed
    Call un.VerifyInstall
    ; A plain desktop launch (including /ARGS) has no private request in
    ; its working directory. Never persist consent in the install or profile.
    ClearErrors
    !insertmacro RequireAbsent "$PLUGINSDIR\.qiuyue-delete-complete" cleanup_failed
    ; CREATE_NEW rejects a pre-existing request, including a link.
    StrCpy $0 "$PLUGINSDIR\.qiuyue-delete-confirmed"
    System::Call 'kernel32::CreateFileW(w r0, i 0x40000080, i 0, p 0, i 1, i 0x80, p 0) p .r1'
    ${If} $1 P= -1
    ${OrIf} $1 P= 0
      Goto cleanup_failed
    ${EndIf}
    Call un.RequestIdentity
    StrCpy $IssuedRequest $RequestIdentity
    ${If} $IssuedRequest == ""
      Call un.InvalidateRequest
      Goto cleanup_failed
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r1) i .r0'
    ${If} $0 = 0
      Call un.RequestIdentity
      ${If} $RequestIdentity == $IssuedRequest
        Call un.InvalidateRequest
      ${EndIf}
      Goto cleanup_failed
    ${EndIf}
    ClearErrors
    ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-delete-app-data "${QIUYUE_USER_DATA_DIR}" "$LOCALAPPDATA\${BUNDLEID}"' $0
    IfErrors cleanup_failed
    StrCmp $0 "10" profile_failed
    StrCmp $0 "11" cache_failed
    StrCmp $0 "0" 0 cleanup_failed
    ; An older shell might ignore this switch and exit zero. Require a
    ; positive receipt from the cleanup operation in this private directory.
    !insertmacro RequireAbsent "$PLUGINSDIR\.qiuyue-delete-confirmed" cleanup_failed
    IfFileExists "$PLUGINSDIR\.qiuyue-delete-complete" 0 cleanup_failed
    !insertmacro RequireAbsent "${QIUYUE_USER_DATA_DIR}" profile_failed
    !insertmacro RequireAbsent "$LOCALAPPDATA\${BUNDLEID}" cache_failed
    Goto cleanup_done
    profile_failed:
      StrCpy $FailedDataDir "${QIUYUE_USER_DATA_DIR}"
      Goto cleanup_failed
    cache_failed:
      StrCpy $FailedDataDir "$LOCALAPPDATA\${BUNDLEID}"
    cleanup_failed:
      Call un.RevokeRequest
      SetOutPath "$TEMP"
      StrCpy $AbortReason "$(QyCleanupFailed)"
      StrCpy $AbortHint ""
      ${If} ${Silent}
        !insertmacro WriteErrorToConsole "$AbortReason$\n"
      ${EndIf}
      SetErrorLevel 2
      Abort "$AbortReason"
    cleanup_done:
  ${EndIf}
  SetOutPath "$TEMP"

  ; Recheck after the helper, then remove only verified targets.
  Call un.VerifyInstall
  Call un.Shortcuts
  Call un.Payload

  ; Delete main executable
  StrCpy $RemovalPath "$INSTDIR\${MAINBINARYNAME}.exe"
  ClearErrors
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"
  IfErrors file_failed
  Call un.Attributes
  IntCmp $1 -1 0 file_failed file_failed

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

  ; Optional values may never have been created. Leave login items for
  ; other installations or profiles alone.
  ${If} $UpdateMode <> 1
    !insertmacro DeleteAppUserModelId
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
    ${If} $0 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
    ${OrIf} $0 == "$INSTDIR\${MAINBINARYNAME}.exe"
      ClearErrors
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
      IfErrors registration_failed
    ${EndIf}
    ${If} $DeleteAppDataCheckboxState = 1
      ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" ""
      ${If} $0 == $INSTDIR
        ClearErrors
        DeleteRegValue HKCU "${MANUPRODUCTKEY}" ""
        IfErrors registration_failed
        ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" "Installer Language"
        ${IfNot} ${Errors}
          DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
          IfErrors registration_failed
        ${EndIf}
        DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
        DeleteRegKey /ifempty HKCU "${MANUKEY}"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; Reinstall in place if a late failure occurs after removing payload files.
  ReadRegStr $0 HKCU "${UNINSTKEY}" "UninstallString"
  StrCmp $0 "$\"$INSTDIR\uninstall.exe$\"" 0 registration_failed
  StrCpy $RemovalPath "$INSTDIR\uninstall.exe"
  ClearErrors
  Delete "$INSTDIR\uninstall.exe"
  IfErrors file_failed
  Call un.Attributes
  IntCmp $1 -1 0 file_failed file_failed
  ClearErrors
  DeleteRegKey HKCU "${UNINSTKEY}"
  IfErrors registration_failed

  ; Only empty directories may go. No delayed deletion across a reinstall.
  {{#each resources_ancestors}}
    StrCpy $RemovalPath "$INSTDIR\\{{this}}"
    Call un.RemoveEmptyDirectory
  {{/each}}
  StrCpy $RemovalPath "$INSTDIR"
  Call un.RemoveEmptyDirectory
  ClearErrors
  Goto removed
  file_failed:
    !insertmacro UninstallFailed "$(QyUninstallFileFailed)"
  registration_failed:
    !insertmacro UninstallFailed "$(QyRegistrationFailed)"
  removed:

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
