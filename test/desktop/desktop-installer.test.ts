import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCompactUiRc, verifyCompactUiPe } from '../../scripts/build-nsis-ui.mjs';
import { pruneStagedNodeModules } from '../../scripts/stage-desktop-runtime.mjs';

const repoRoot = new URL('../../', import.meta.url);
const tauriRoot = new URL('../../desktop/src-tauri/', import.meta.url);
const config = JSON.parse(readFileSync(new URL('tauri.conf.json', tauriRoot), 'utf8'));
const installer = readFileSync(new URL(config.bundle.windows.nsis.template, tauriRoot), 'utf8');
const compactRc = readFileSync(new URL('nsis/compact-ui.rc', tauriRoot), 'utf8');
const pathsRs = readFileSync(new URL('src/paths.rs', tauriRoot), 'utf8');
const releaseWorkflow = readFileSync(new URL('.github/workflows/desktop-release.yml', repoRoot), 'utf8');

function buildDlgTemplateEx(width: number, height: number, controlIds: number[]): Buffer {
  const chunks: Buffer[] = [];
  const header = Buffer.alloc(26);
  header.writeUInt16LE(1, 0); // dlgVer
  header.writeUInt16LE(0xffff, 2); // signature
  header.writeUInt32LE(0, 4); // helpID
  header.writeUInt32LE(0, 8); // exStyle
  header.writeUInt32LE(0x80c80848, 12); // style (includes DS_SETFONT 0x40)
  header.writeUInt16LE(controlIds.length, 16);
  header.writeInt16LE(0, 18); // x
  header.writeInt16LE(0, 20); // y
  header.writeInt16LE(width, 22);
  header.writeInt16LE(height, 24);
  chunks.push(header);
  // menu (0), class (0), title (0)
  chunks.push(Buffer.from([0, 0, 0, 0, 0, 0]));
  // DS_SETFONT: pointsize(8), weight(0), italic(0), charset(1), "MS Shell Dlg\0"
  const fontHdr = Buffer.alloc(6);
  fontHdr.writeUInt16LE(8, 0);
  fontHdr.writeUInt16LE(0, 2);
  fontHdr.writeUInt8(0, 4);
  fontHdr.writeUInt8(1, 5);
  chunks.push(fontHdr, Buffer.from('MS Shell Dlg\0', 'utf16le'));

  let totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  for (const id of controlIds) {
    const pad = (4 - (totalLen % 4)) % 4;
    if (pad) {
      chunks.push(Buffer.alloc(pad));
      totalLen += pad;
    }
    const item = Buffer.alloc(24);
    item.writeUInt32LE(0x50000000, 8); // style
    item.writeUInt32LE(id, 20);
    // class ordinal 0xFFFF 0x0082 (Static), empty title (0x0000), extraCount (0x0000)
    const tail = Buffer.from([0xff, 0xff, 0x82, 0x00, 0x00, 0x00, 0x00, 0x00]);
    chunks.push(item, tail);
    totalLen += item.length + tail.length;
  }
  return Buffer.concat(chunks);
}

function buildMinimalResourcePe(dialogs: Array<{ id: number; data: Buffer }>): Buffer {
  const peOffset = 0x80;
  const optHeaderSize = 0xe0;
  const rsrcRva = 0x1000;
  const rsrcRawPtr = 0x200;

  // Build 3-level RT_DIALOG (5) resource directory
  const typeDirSize = 16 + 8; // 1 entry (RT_DIALOG)
  const nameDirOff = typeDirSize;
  const nameDirSize = 16 + dialogs.length * 8;
  const langDirsOff = nameDirOff + nameDirSize;
  const langDirSize = 16 + 8;
  const dataEntriesOff = langDirsOff + dialogs.length * langDirSize;
  let dataCursor = (dataEntriesOff + dialogs.length * 16 + 3) & ~3;

  const dataOffsets: number[] = [];
  for (const d of dialogs) {
    dataOffsets.push(dataCursor);
    dataCursor = (dataCursor + d.data.length + 3) & ~3;
  }
  const rsrcBuf = Buffer.alloc(dataCursor);

  // Level 1: Type directory (RT_DIALOG = 5)
  rsrcBuf.writeUInt16LE(1, 14); // NumberOfIdEntries
  rsrcBuf.writeUInt32LE(5, 16); // RT_DIALOG
  rsrcBuf.writeUInt32LE((0x80000000 | nameDirOff) >>> 0, 20);

  // Level 2: Name directory (dialog IDs)
  rsrcBuf.writeUInt16LE(dialogs.length, nameDirOff + 14);
  dialogs.forEach((d, idx) => {
    const entryOff = nameDirOff + 16 + idx * 8;
    const langOff = langDirsOff + idx * langDirSize;
    const dataEntryOff = dataEntriesOff + idx * 16;
    rsrcBuf.writeUInt32LE(d.id, entryOff);
    rsrcBuf.writeUInt32LE((0x80000000 | langOff) >>> 0, entryOff + 4);

    // Level 3: Lang directory (0x0409)
    rsrcBuf.writeUInt16LE(1, langOff + 14);
    rsrcBuf.writeUInt32LE(0x0409, langOff + 16);
    rsrcBuf.writeUInt32LE(dataEntryOff, langOff + 20);

    // IMAGE_RESOURCE_DATA_ENTRY
    rsrcBuf.writeUInt32LE(rsrcRva + dataOffsets[idx]!, dataEntryOff);
    rsrcBuf.writeUInt32LE(d.data.length, dataEntryOff + 4);
    d.data.copy(rsrcBuf, dataOffsets[idx]!);
  });

  const rawSize = (rsrcBuf.length + 0x1ff) & ~0x1ff;
  const image = Buffer.alloc(rsrcRawPtr + rawSize);
  image.writeUInt16LE(0x5a4d, 0); // MZ
  image.writeUInt32LE(peOffset, 0x3c);
  image.writeUInt32LE(0x00004550, peOffset); // PE\0\0
  image.writeUInt16LE(0x014c, peOffset + 4); // IMAGE_FILE_MACHINE_I386
  image.writeUInt16LE(1, peOffset + 6); // NumberOfSections
  image.writeUInt16LE(optHeaderSize, peOffset + 20);
  const optOff = peOffset + 24;
  image.writeUInt16LE(0x010b, optOff); // PE32
  image.writeUInt32LE(16, optOff + 92); // NumberOfRvaAndSizes
  image.writeUInt32LE(rsrcRva, optOff + 96 + 16); // Resource Directory RVA
  image.writeUInt32LE(rsrcBuf.length, optOff + 96 + 20); // Resource Directory Size

  const secOff = optOff + optHeaderSize;
  image.write('.rsrc', secOff, 'ascii');
  image.writeUInt32LE(rsrcBuf.length, secOff + 8);
  image.writeUInt32LE(rsrcRva, secOff + 12);
  image.writeUInt32LE(rawSize, secOff + 16);
  image.writeUInt32LE(rsrcRawPtr, secOff + 20);
  rsrcBuf.copy(image, rsrcRawPtr);
  return image;
}

test('every desktop resource is inside the directory swapped during a Windows upgrade', () => {
  // If the bundle gains a second root, its files also need to be activated
  // before the staging directory is removed.
  const resources = Object.entries(config.bundle.resources);
  assert.ok(resources.length);
  for (const [source, destination] of resources) {
    assert.match(String(destination), /^runtime(?:[\\/]|$)/, source);
  }
  assert.equal(config.bundle.resources['resources/runtime'], 'runtime');
  assert.equal(config.bundle.windows.nsis.installMode, 'currentUser');
  assert.deepEqual(new Set(config.bundle.windows.nsis.languages), new Set(['English', 'SimpChinese']));
});

test('tauri.conf.json and CI configure embedded WebView2 bootstrapper and compact NSIS UI build', () => {
  assert.deepEqual(config.bundle.windows.webviewInstallMode, {
    type: 'embedBootstrapper',
    silent: true,
  });
  assert.equal(config.bundle.windows.nsis.displayLanguageSelector, false);
  assert.match(
    String(config.build.beforeBundleCommand),
    /node\s+\.\.\/scripts\/build-nsis-ui\.mjs\s+--windows-only/,
  );
  assert.match(
    releaseWorkflow,
    /if:\s*matrix\.platform == 'win32'[\s\S]*?node scripts\/build-nsis-ui\.mjs/,
  );
});

test('compact-ui.rc defines a compact icon-plus-progress window with all mandatory NSIS controls', () => {
  const { dialogs } = parseCompactUiRc(compactRc);
  const inst = dialogs.get(105);
  const instFiles = dialogs.get(106);
  assert.ok(inst && instFiles);

  // Compact outer window proportions (~380x125px @ 96 DPI in DLUs)
  assert.ok(inst.width >= 200 && inst.width <= 270, `unexpected IDD_INST width: ${inst.width}`);
  assert.ok(inst.height >= 48 && inst.height <= 70, `unexpected IDD_INST height: ${inst.height}`);

  // Left icon references IDI_ICON2 (103) on a non-1039 ID so MUI2 never paints a white header box over it.
  const icon = inst.controls.find((c: { kind: string }) => c.kind === 'ICON');
  assert.ok(icon, 'IDD_INST must display the app icon');
  assert.equal(icon.iconId, 103);
  assert.notEqual(icon.id, 1039);

  // Child rect fits cleanly beside the icon and matches IDD_INSTFILES dimensions.
  const childRect = inst.controls.find((c: { id: number }) => c.id === 1018);
  assert.ok(childRect);
  assert.ok(childRect.x > icon.x + icon.width);
  assert.equal(childRect.width, instFiles.width);
  assert.equal(childRect.height, instFiles.height);

  // Mandatory wizard buttons and branding label stay hidden in IDD_INST.
  for (const hiddenId of [1, 2, 3, 1028]) {
    const ctl = inst.controls.find((c: { id: number }) => c.id === hiddenId);
    assert.ok(ctl, `missing mandatory IDD_INST control ${hiddenId}`);
    assert.match(ctl.styleText, /\bNOT\s+WS_VISIBLE\b/);
  }

  // IDD_INSTFILES shows only single-line status text + smooth progress bar and hides details controls.
  const statusText = instFiles.controls.find((c: { id: number }) => c.id === 1006);
  const progressBar = instFiles.controls.find((c: { id: number }) => c.id === 1004);
  assert.ok(statusText && progressBar);
  assert.equal(progressBar.className, 'msctls_progress32');
  assert.doesNotMatch(statusText.styleText, /\bNOT\s+WS_VISIBLE\b/);
  assert.doesNotMatch(progressBar.styleText, /\bNOT\s+WS_VISIBLE\b/);
  for (const hiddenId of [1016, 1027]) {
    const ctl = instFiles.controls.find((c: { id: number }) => c.id === hiddenId);
    assert.ok(ctl, `missing mandatory IDD_INSTFILES control ${hiddenId}`);
    assert.match(ctl.styleText, /\bNOT\s+WS_VISIBLE\b/);
  }
});

test('verifyCompactUiPe validates compiled PE32 RT_DIALOG resources and rejects incomplete dialogs', () => {
  const validPe = buildMinimalResourcePe([
    { id: 105, data: buildDlgTemplateEx(252, 58, [1050, 1018, 3, 1, 2, 1028]) },
    { id: 106, data: buildDlgTemplateEx(194, 30, [1006, 1004, 1027, 1016]) },
  ]);
  const verified = verifyCompactUiPe(validPe);
  assert.equal(verified.inst.width, 252);
  assert.equal(verified.inst.height, 58);
  assert.equal(verified.instFiles.width, 194);
  assert.equal(verified.instFiles.height, 30);

  const missingShowDetails = buildMinimalResourcePe([
    { id: 105, data: buildDlgTemplateEx(252, 58, [1050, 1018, 3, 1, 2, 1028]) },
    { id: 106, data: buildDlgTemplateEx(194, 30, [1006, 1004, 1016]) },
  ]);
  assert.throws(() => verifyCompactUiPe(missingShowDetails), /1027/);

  const missingVerStr = buildMinimalResourcePe([
    { id: 105, data: buildDlgTemplateEx(252, 58, [1050, 1018, 3, 1, 2]) },
    { id: 106, data: buildDlgTemplateEx(194, 30, [1006, 1004, 1027, 1016]) },
  ]);
  assert.throws(() => verifyCompactUiPe(missingVerStr), /1028/);
});

test('create and verify each current-user shortcut at the same path, even with no Start Menu subfolder', () => {
  // With no startMenuFolder the Tauri helper writes Programs\\Qiuyue OS.lnk.
  // A skipped MUI Start Menu page still defaults its variable to $(^Name).
  assert.equal(config.bundle.windows.nsis.startMenuFolder, undefined);
  assert.doesNotMatch(installer, /!insertmacro MUI_STARTMENU_(?:WRITE_BEGIN|GETFOLDER)/);
  const install = installer.slice(installer.indexOf('Section Install'), installer.indexOf('Function .onInstFailed'));
  assert.match(install, /!insertmacro InstallShortcut Programs.*\r?\n\s*!insertmacro InstallShortcut Desktop/);
  const write = installer.slice(installer.indexOf('Function WriteShortcut'), installer.indexOf('FunctionEnd', installer.indexOf('Function WriteShortcut')));
  assert.match(write, /ClearErrors\s+CreateDirectory .*\s+IfErrors/);
  assert.match(write, /SetOutPath "\$INSTDIR"[\s\S]*CreateShortcut .*"\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe" "" "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe"/);
  assert.match(write, /Call ReadShortcut[\s\S]*CreateShortcut[\s\S]*Call ReadShortcut/);
  assert.match(installer, /IPersistFile::Load[\s\S]*IShellLink::GetPath[\s\S]*IShellLink::GetArguments/);
  assert.doesNotMatch(installer, /!include "shortcuts.nsh"|!insertmacro IsShortcutTarget/);
});

test('a sharing violation migrating an old link remains retryable under /NS and /UPDATE', () => {
  const section = installer.slice(installer.indexOf('Section Install'), installer.indexOf('Function .onInstFailed'));
  const lastLink = section.indexOf('!insertmacro InstallShortcut LegacyPrograms');
  const removeOld = section.indexOf('Delete "$INSTDIR\\${PRODUCTNAME}.exe"');
  const publishName = section.indexOf('"MainBinaryName" "${MAINBINARYNAME}.exe"');
  assert.ok(lastLink > section.indexOf('!insertmacro InstallShortcut Desktop'));
  assert.ok(lastLink < removeOld && removeOld < publishName);
  assert.match(section.slice(lastLink, removeOld), /\$ShortcutFailures == ""/);
  const result = installer.slice(installer.indexOf('!macro InstallShortcut'), installer.indexOf('!macro RemoveShortcut'));
  assert.match(result, /\$ShortcutState != "skipped"/);
  assert.doesNotMatch(result, /\$(NoShortcutMode|UpdateMode) <> 1/);
  const unlinkCalls = installer.slice(installer.indexOf('Function un.Shortcuts'), installer.indexOf('Function un.ProcessFile'));
  const uninstall = installer.slice(installer.indexOf('Section Uninstall'));
  for (const location of ['Programs', 'Desktop', 'LegacyPrograms']) {
    assert.ok(unlinkCalls.includes('!insertmacro RemoveShortcut ' + location));
  }
  const unlink = installer.slice(installer.indexOf('!macro RemoveShortcut'), installer.indexOf('!macro StopBundledRuntimeIfRunning'));
  assert.match(unlink, /ClearErrors\s+Delete "\$ShortcutPath"\s+\$\{If\} \$\{Errors\}/);
  assert.match(unlinkCalls, /!insertmacro RemoveShortcut LegacyPrograms[\s\S]*!insertmacro UninstallFailed "\$\(QyUnlink\)"/);
  assert.match(installer, /!macro UninstallFailed reason[\s\S]*SetErrorLevel 2\s+Abort "\$AbortReason"\s+!macroend/);
  assert.match(uninstall, /Call un\.Shortcuts[\s\S]*Delete "\$INSTDIR\\uninstall.exe"/);
});

test('uninstall checks the original install before touching processes, shortcuts, files or user data', () => {
  const verify = installer.slice(installer.indexOf('Function un.VerifyInstall'), installer.indexOf('FunctionEnd', installer.indexOf('Function un.VerifyInstall')));
  // NSIS runs a temporary copy. $INSTDIR remains the original path (including spaces).
  // Replay the actual writer and StrCmp operands against a moved copy.
  const written = /WriteRegStr SHCTX "\$\{UNINSTKEY\}" "UninstallString" "([^\r\n]*)"/.exec(installer);
  const compared = /ReadRegStr (\$\d) HKCU "\$\{UNINSTKEY\}" "UninstallString"\s+StrCmp \1 "([^\r\n]*)" 0 invalid/.exec(verify);
  assert.ok(written && compared);
  const expand = (value: string, dir: string) => value.replaceAll('$\\"', '"').replace('$INSTDIR', dir);
  const original = 'C:\\Users\\秋 月\\AppData\\Local\\Qiuyue OS';
  const registered = expand(written[1]!, original);
  assert.equal(registered, '"' + original + '\\uninstall.exe"');
  assert.equal(expand(compared[2]!, original), registered);
  assert.notEqual(expand(compared[2]!, 'D:\\B'), registered);
  assert.match(verify, /invalid:\s+!insertmacro UninstallFailed "\$\(QyInvalidInstall\)"/);
  assert.ok(verify.indexOf('UninstallString') < verify.indexOf('MainBinaryName'));
  assert.ok(verify.includes('$INSTDIR\\uninstall.exe'));
  assert.ok(verify.includes('$INSTDIR\\${MAINBINARYNAME}.exe'));
  assert.ok(verify.includes('$INSTDIR\\runtime\\runtime-manifest.json'));
  assert.doesNotMatch(verify, /\$EXE(?:PATH|DIR)/);
  const uninstall = installer.slice(installer.indexOf('Section Uninstall'));
  const check = uninstall.indexOf('Call un.VerifyInstall');
  assert.ok(check >= 0 && check < uninstall.indexOf('!insertmacro NSIS_HOOK_PREUNINSTALL'));
  assert.ok(check < uninstall.indexOf('!insertmacro CheckIfAppIsRunning'));
  assert.doesNotMatch(uninstall.slice(0, check), /\$(?:UpdateMode|PassiveMode|DeleteAppDataCheckboxState)|\$\{Silent\}/);
  assert.ok(uninstall.indexOf('Call un.Preflight') > check && uninstall.indexOf('Call un.Preflight') < uninstall.indexOf('ExecWait'));
});

test('blocked shortcuts prevent data cleanup while unrelated files and unrelated requests stay intact', () => {
  const un = installer.slice(installer.indexOf('Section Uninstall'));
  const links = installer.slice(installer.indexOf('!macro RemoveShortcut'), installer.indexOf('!macro StopBundledRuntimeIfRunning'));
  assert.match(links, /\$ShortcutState == "unknown"[\s\S]*\$ShortcutFailures/);
  assert.match(installer, /Function un\.Preflight[\s\S]*Call un\.Shortcuts[\s\S]*FunctionEnd/);
  assert.match(un, /CreateFileW[\s\S]*Call un\.RequestIdentity[\s\S]*ExecWait[\s\S]*cleanup_failed:\s+Call un\.RevokeRequest/);
  assert.match(links, /Call un\.CheckDeleteAccess\s+\$\{If\} \$\{Errors\}/);
  assert.match(installer, /Function un\.RevokeRequest\s+StrCmp \$IssuedRequest "" done[\s\S]*?\$RequestIdentity == \$IssuedRequest\s+Call un\.InvalidateRequest/);
  assert.match(installer, /Function un\.ProcessFile[\s\S]*?Delete "\$RemovalPath"\s+IfErrors failed\s+Call un\.Attributes\s+IntCmp \$1 -1 done failed failed/);
  assert.doesNotMatch(un, /Delete "\$PLUGINSDIR[^"]*"/);
  assert.match(un, /DeleteRegKey HKCU "\$\{UNINSTKEY\}"\s+IfErrors/);
});

test('explicit deletion verifies the result before removing any retry entry, even without a legacy cache', () => {
  const init = installer.slice(installer.indexOf('Function un.onInit'), installer.indexOf('Section Uninstall'));
  assert.match(init, /QyUninstallDeleteData\)" IDYES un_delete_data\s+Goto un_keep_data\s+un_delete_data:\s+StrCpy \$DeleteAppDataCheckboxState 1/);
  assert.doesNotMatch(init, /GetOptions\} .*"\/DELETEAPPDATA"/, 'GetOptions accepts prefixes such as /DELETEAPPDATA=false');
  const section = installer.slice(installer.indexOf('Section Uninstall'));
  const cleanup = section.indexOf('--uninstall-delete-app-data');
  const stopped = section.indexOf('!insertmacro StopBundledRuntimeIfRunning');
  const abort = section.indexOf('Abort "$AbortReason"', cleanup);
  assert.ok(stopped > 0 && stopped < cleanup && cleanup < abort);
  for (const action of ['Delete "$INSTDIR\\${MAINBINARYNAME}.exe"', 'Delete "$INSTDIR\\uninstall.exe"', 'DeleteRegKey HKCU "${UNINSTKEY}"']) {
    assert.ok(abort < section.indexOf(action), action);
  }
  assert.match(section.slice(stopped, cleanup), /\$DeleteAppDataCheckboxState = 1\s+\$\{AndIf\} \$UpdateMode <> 1/);
  assert.match(section.slice(cleanup, abort), /IfErrors [\s\S]*SetErrorLevel 2/);
  assert.match(section.slice(cleanup, abort), /IfFileExists "\$PLUGINSDIR\\\.qiuyue-delete-complete" 0 cleanup_failed/);
  const lib = readFileSync(new URL('src/lib.rs', tauriRoot), 'utf8');
  const handler = lib.indexOf('uninstall::handle_request()');
  assert.ok(handler > 0 && handler < lib.indexOf('tauri_plugin_single_instance::init'));
  assert.doesNotMatch(section, /RMDir\s+\/r\s+/i);
});

test('the one-click installer verifies the replacement before moving a marked runtime', () => {
  const extract = installer.indexOf('{{#each resources}}');
  const validate = installer.indexOf('IfFileExists "$PayloadDir\\runtime\\dist\\cli.js"');
  const swap = installer.indexOf('Rename "$INSTDIR\\runtime" "$PayloadDir\\old-runtime"');
  const activate = installer.indexOf('Rename "$PayloadDir\\runtime" "$INSTDIR\\runtime"');
  const restore = installer.indexOf('Rename "$PayloadDir\\old-runtime" "$INSTDIR\\runtime"');
  assert.ok(extract > 0 && extract < validate && validate < swap && swap < activate && activate < restore);
  for (const file of ['index.html', 'login.js', 'main.js', 'style.css']) {
    const entry = installer.indexOf('IfFileExists "$PayloadDir\\runtime\\dist\\webui\\public\\' + file + '" 0 missing_panel');
    assert.ok(extract < entry && entry < swap, 'check ' + file + ' before modifying the previous runtime');
  }
  const install = installer.slice(0, installer.indexOf('Function un.onInit'));
  assert.doesNotMatch(install, /RMDir\s+\/r\s+"\$(?:INSTDIR|APPDATA|LOCALAPPDATA)/i);
  assert.match(install, /RunAsUser[^\n]*\n\s+Pop \$0\s+\$\{If\} \$0 != 0/);
  assert.doesNotMatch(install, /^\s*Sleep\s+/m, 'progress must not depend on a timer');

  // Uninstaller optional "Delete app data" must remove %APPDATA%\QiuyueOS (matching paths.rs default_os_data_dir),
  // never the unused %APPDATA%\${BUNDLEID} folder.
  const uninstall = installer.slice(installer.indexOf('Section Uninstall'));
  assert.match(uninstall, /ExecWait .*--uninstall-delete-app-data "\$\{QIUYUE_USER_DATA_DIR\}" "\$LOCALAPPDATA\\\$\{BUNDLEID\}"/);
  assert.match(uninstall, /!insertmacro RequireAbsent "\$\{QIUYUE_USER_DATA_DIR\}" profile_failed\s+!insertmacro RequireAbsent "\$LOCALAPPDATA\\\$\{BUNDLEID\}" cache_failed/);
  assert.match(installer, /!macro RequireAbsent path failed[\s\S]*GetFileAttributesW[\s\S]*\$2 <> 2\s+\$\{AndIf\} \$2 <> 3\s+Goto \$\{failed\}/);
  assert.doesNotMatch(uninstall, /RmDir\s+\/r\s+"\$APPDATA\\\$\{BUNDLEID\}"/i);
});

test('Linux deb packaging lets Tauri auto-generate runtime dependencies instead of overriding with an empty list', () => {
  const debDepends = config.bundle?.linux?.deb?.depends;
  assert.equal(Array.isArray(debDepends) && debDepends.length === 0, false, 'bundle.linux.deb.depends must not be []');
});

test('both interactive uninstall prompts identify the two permanent deletion targets and the keep option', () => {
  const prompts = [...installer.matchAll(/^LangString QyUninstallDeleteData (\S+) "(.+)"$/gm)];
  assert.deepEqual(prompts.map(match => match[1]).sort(), ['${LANG_ENGLISH}', '${LANG_SIMPCHINESE}']);
  for (const [, language, prompt] of prompts) {
    assert.ok(prompt!.includes('${QIUYUE_USER_DATA_DIR}'));
    assert.ok(prompt!.includes('$LOCALAPPDATA\\${BUNDLEID}'));
    assert.match(prompt!, language === '${LANG_ENGLISH}' ? /permanently delete.*credentials.*No.*keep/ : /永久删除.*凭据.*否.*保留/);
  }
});

test('installer.nsi applies compact ChangeUI after MUI pages, never aborts silently, checks Node shutdown, and aligns uninstall data', () => {
  assert.match(installer, /^ShowInstDetails nevershow$/m);
  assert.match(installer, /^ShowUninstDetails nevershow$/m);
  assert.match(installer, /^AutoCloseWindow true$/m);

  // ChangeUI must run AFTER MUI_PAGE_* / MUI_UNPAGE_* so MUI_INTERFACE does not overwrite it with modern.exe.
  const instPageIdx = installer.indexOf('!insertmacro MUI_PAGE_INSTFILES');
  const uninstPageIdx = installer.indexOf('!insertmacro MUI_UNPAGE_INSTFILES');
  const changeInstIdx = installer.indexOf('ChangeUI IDD_INST "${TAURIDIR}\\nsis\\compact-ui.dll"');
  const changeInstFilesIdx = installer.indexOf('ChangeUI IDD_INSTFILES "${TAURIDIR}\\nsis\\compact-ui.dll"');
  assert.ok(instPageIdx > 0 && uninstPageIdx > instPageIdx);
  assert.ok(changeInstIdx > uninstPageIdx && changeInstFilesIdx > changeInstIdx);

  // Non-silent abort reporting on both install and uninstall compact pages.
  assert.match(installer, /!macro ReportCompactAbortAndClose[\s\S]*GetWindowTextW[\s\S]*MessageBox MB_ICONSTOP\|MB_OK "\$AbortDialogText"[\s\S]*PostMessageW\(p \$HWNDPARENT, i \$\{WM_COMMAND\}, p \$\{IDCANCEL\}, p 0\)/);
  assert.match(installer, /Function FinishInstallProgress[\s\S]*!insertmacro ReportCompactAbortAndClose/);
  assert.match(installer, /Function un\.FinishUninstallProgress[\s\S]*!insertmacro ReportCompactAbortAndClose/);

  // Keep textonly print mode before webview2.nsh and process checks so upstream `Abort` updates IDC_INTROTEXT.
  const prepareSec = installer.slice(installer.indexOf('Section -Prepare'), installer.indexOf('!include "webview2.nsh"'));
  assert.match(prepareSec, /SetDetailsPrint textonly/);
  const preProcessBlock = installer.slice(
    installer.indexOf('Section Install'),
    installer.indexOf('!insertmacro StopBundledRuntimeIfRunning'),
  );
  assert.match(preProcessBlock, /SetDetailsPrint textonly/);
  assert.doesNotMatch(preProcessBlock, /SetDetailsPrint none/);

  // StopBundledRuntimeIfRunning must verify permission flags and RmShutdown return code before continuing.
  const stopMacro = installer.slice(
    installer.indexOf('!macro StopBundledRuntimeIfRunning'),
    installer.indexOf('!macro ReportCompactAbortAndClose'),
  );
  assert.match(stopMacro, /RmRebootReasonPermissionDenied/);
  assert.match(stopMacro, /RSTRTMGR::RmShutdown[\s\S]*\$\{If\} \$0 <> 0[\s\S]*Abort "\$\(QyRuntimeKillFailed\)"/);

  // Uninstall data directory matches `desktop/src-tauri/src/paths.rs` (`%APPDATA%\QiuyueOS`) and defaults to Keep.
  assert.match(pathsRs, /let app_folder = "QiuyueOS";/);
  assert.match(installer, /!define QIUYUE_USER_DATA_DIR "\$APPDATA\\QiuyueOS"/);
  assert.match(installer, /MessageBox MB_YESNO\|MB_ICONEXCLAMATION\|MB_DEFBUTTON2 "\$\(QyUninstallDeleteData\)"/);
  const cleanup = readFileSync(new URL('src/uninstall.rs', tauriRoot), 'utf8');
  assert.match(cleanup, /dirs::data_dir\(\),\s*dirs::data_local_dir\(\)/);
  assert.match(cleanup, /roaming\.join\("QiuyueOS"\)/);
  assert.ok(cleanup.includes('local.join("' + config.identifier + '")'));

  // Preserve full CLI and `tauri-plugin-updater` flag compatibility.
  for (const flag of ['/P', '/NS', '/UPDATE', '/NOAUTORUN', '/R', '/ARGS', '/DELETEAPPDATA']) {
    assert.ok(installer.includes(`"${flag}"`), `installer.nsi must preserve CLI flag ${flag}`);
  }
  assert.match(installer, /StrCpy \$CmdLineInstallDir \$INSTDIR/);
});

test('pruneStagedNodeModules removes sourcemaps, declarations, and unreferenced test/.yarn dirs safely', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'qiuyue-prune-test-'));
  try {
    const nm = join(tmp, 'node_modules');

    // Own SDK must stay completely untouched.
    mkdirSync(join(nm, '@qiuyue-os', 'app-sdk', 'dist'), { recursive: true });
    writeFileSync(join(nm, '@qiuyue-os', 'app-sdk', 'dist', 'index.js'), 'export {};\n');
    writeFileSync(join(nm, '@qiuyue-os', 'app-sdk', 'dist', 'index.d.ts'), 'export {};\n');
    writeFileSync(join(nm, '@qiuyue-os', 'app-sdk', 'dist', 'index.js.map'), '{}');

    // Third-party package with sourcemaps, .d.ts, unreferenced test/ and .yarn/.
    mkdirSync(join(nm, '@mixmark-io', 'domino', 'lib'), { recursive: true });
    mkdirSync(join(nm, '@mixmark-io', 'domino', 'test'), { recursive: true });
    mkdirSync(join(nm, '@mixmark-io', 'domino', '.yarn', 'plugins'), { recursive: true });
    writeFileSync(join(nm, '@mixmark-io', 'domino', 'package.json'), JSON.stringify({ main: './lib' }));
    writeFileSync(join(nm, '@mixmark-io', 'domino', 'lib', 'index.js'), 'module.exports = {};\n');
    writeFileSync(join(nm, '@mixmark-io', 'domino', 'lib', 'index.js.map'), '{}');
    writeFileSync(join(nm, '@mixmark-io', 'domino', 'lib', 'index.d.ts'), 'export {};\n');
    writeFileSync(join(nm, '@mixmark-io', 'domino', 'test', 'html5lib-tests.json'), '[]');
    writeFileSync(join(nm, '@mixmark-io', 'domino', '.yarn', 'plugins', 'ver.cjs'), '//');

    // Package whose runtime entry points into `test/` must keep `test/`.
    mkdirSync(join(nm, 'weird-pkg', 'test'), { recursive: true });
    writeFileSync(join(nm, 'weird-pkg', 'package.json'), JSON.stringify({ main: './test/entry.js' }));
    writeFileSync(join(nm, 'weird-pkg', 'test', 'entry.js'), 'module.exports = 1;\n');
    writeFileSync(join(nm, 'weird-pkg', 'test', 'entry.d.mts'), 'export {};\n');

    // Native addon must stay intact.
    mkdirSync(join(nm, 'sharp', 'lib'), { recursive: true });
    writeFileSync(join(nm, 'sharp', 'package.json'), JSON.stringify({ main: './lib/index.js' }));
    writeFileSync(join(nm, 'sharp', 'lib', 'libvips-42.dll'), 'binary');

    const stats = pruneStagedNodeModules(nm);
    assert.equal(stats.removedFiles, 5);
    assert.ok(stats.removedBytes > 0);

    // Preserved files
    assert.ok(existsSync(join(nm, '@qiuyue-os', 'app-sdk', 'dist', 'index.d.ts')));
    assert.ok(existsSync(join(nm, '@qiuyue-os', 'app-sdk', 'dist', 'index.js.map')));
    assert.ok(existsSync(join(nm, '@mixmark-io', 'domino', 'lib', 'index.js')));
    assert.ok(existsSync(join(nm, 'weird-pkg', 'test', 'entry.js')));
    assert.ok(existsSync(join(nm, 'sharp', 'lib', 'libvips-42.dll')));

    // Pruned files & dirs
    assert.ok(!existsSync(join(nm, '@mixmark-io', 'domino', 'lib', 'index.js.map')));
    assert.ok(!existsSync(join(nm, '@mixmark-io', 'domino', 'lib', 'index.d.ts')));
    assert.ok(!existsSync(join(nm, '@mixmark-io', 'domino', 'test')));
    assert.ok(!existsSync(join(nm, '@mixmark-io', 'domino', '.yarn')));
    assert.ok(!existsSync(join(nm, 'weird-pkg', 'test', 'entry.d.mts')));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Exact MessageBox mode flags accepted by NSIS `makensis` (`Source/script.cpp` `TOK_MESSAGEBOX`).
// Win32 aliases such as `MB_ICONWARNING`, `MB_ICONERROR`, `MB_ICONHAND`, `MB_ICONASTERISK`, and `MB_HELP`
// are rejected by `makensis` with a `Usage: MessageBox ...` compile error.
const NSIS_MESSAGEBOX_MODE_FLAGS = new Set([
  'MB_OK',
  'MB_OKCANCEL',
  'MB_ABORTRETRYIGNORE',
  'MB_RETRYCANCEL',
  'MB_YESNO',
  'MB_YESNOCANCEL',
  'MB_ICONEXCLAMATION',
  'MB_ICONINFORMATION',
  'MB_ICONQUESTION',
  'MB_ICONSTOP',
  'MB_USERICON',
  'MB_DEFBUTTON1',
  'MB_DEFBUTTON2',
  'MB_DEFBUTTON3',
  'MB_DEFBUTTON4',
  'MB_TOPMOST',
  'MB_SETFOREGROUND',
  'MB_RIGHT',
  'MB_RTLREADING',
]);

const NSIS_MESSAGEBOX_RETURN_IDS = new Set([
  'IDABORT',
  'IDCANCEL',
  'IDIGNORE',
  'IDNO',
  'IDOK',
  'IDRETRY',
  'IDYES',
]);

interface NsisToken {
  raw: string;
  quoted: boolean;
}

function tokenizeNsisLine(line: string, context: string): NsisToken[] {
  const tokens: NsisToken[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i >= line.length) break;
    const ch = line[i]!;
    if (ch === ';' || ch === '#') break;
    if (ch === '"' || ch === '\'' || ch === '`') {
      const quote = ch;
      const start = i;
      i++;
      let closed = false;
      while (i < line.length) {
        if (line[i] === '$' && line[i + 1] === '\\' && i + 2 < line.length) {
          i += 3;
          continue;
        }
        if (line[i] === '$' && line[i + 1] === '$') {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error(`${context}: unterminated NSIS string starting with ${quote}`);
      }
      if (i < line.length && line[i] !== ' ' && line[i] !== '\t' && line[i] !== ';' && line[i] !== '#') {
        throw new Error(`${context}: unexpected trailing characters after quoted string: ${line.slice(start, i + 8)}`);
      }
      tokens.push({ raw: line.slice(start, i), quoted: true });
    } else {
      const start = i;
      while (i < line.length && line[i] !== ' ' && line[i] !== '\t' && line[i] !== ';' && line[i] !== '#') {
        i++;
      }
      tokens.push({ raw: line.slice(start, i), quoted: false });
    }
  }
  return tokens;
}

function collectLogicalNsisLines(scriptText: string): Array<{ lineNo: number; text: string }> {
  // Strip C-style /* ... */ block comments while preserving line counts.
  const withoutBlockComments = scriptText.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ''));
  const rawLines = withoutBlockComments.split(/\r?\n/);
  const logical: Array<{ lineNo: number; text: string }> = [];
  for (let i = 0; i < rawLines.length; i++) {
    const startLine = i + 1;
    let combined = rawLines[i]!;
    while (combined.endsWith('\\') && i + 1 < rawLines.length) {
      i++;
      combined = `${combined.slice(0, -1)} ${rawLines[i]!.trimStart()}`;
    }
    logical.push({ lineNo: startLine, text: combined });
  }
  return logical;
}

function validateNsisMessageBoxes(scriptText: string, fileLabel: string): number {
  const logicalLines = collectLogicalNsisLines(scriptText);
  const declaredLabels = new Set<string>();
  for (const { text } of logicalLines) {
    const labelMatch = /^\s*([A-Za-z_][A-Za-z0-9_.]*):(?:\s*(?:[;#].*)?)?$/.exec(text);
    if (labelMatch?.[1]) declaredLabels.add(labelMatch[1]);
  }

  let count = 0;
  for (const { lineNo, text } of logicalLines) {
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;
    const context = `${fileLabel}:${lineNo}`;
    const tokens = tokenizeNsisLine(trimmed, context);
    if (tokens.length === 0 || tokens[0]!.quoted || tokens[0]!.raw.toLowerCase() !== 'messagebox') continue;

    count++;
    if (tokens.length < 3) {
      throw new Error(`${context}: MessageBox requires mode and text arguments`);
    }

    const modeToken = tokens[1]!;
    if (modeToken.quoted || !modeToken.raw) {
      throw new Error(`${context}: MessageBox mode must be unquoted pipe-separated flags, got ${modeToken.raw}`);
    }
    const modeParts = modeToken.raw.split('|');
    for (const flag of modeParts) {
      if (!flag || !NSIS_MESSAGEBOX_MODE_FLAGS.has(flag)) {
        throw new Error(`${context}: invalid NSIS MessageBox mode flag "${flag}" in "${modeToken.raw}"`);
      }
    }

    const textToken = tokens[2]!;
    if (!textToken.quoted || textToken.raw.length < 2) {
      throw new Error(`${context}: MessageBox text must be a quoted string, got ${textToken.raw}`);
    }

    let cursor = 3;
    if (cursor < tokens.length && !tokens[cursor]!.quoted && tokens[cursor]!.raw.toUpperCase() === '/SD') {
      cursor++;
      const sdReturn = tokens[cursor];
      if (!sdReturn || sdReturn.quoted || !NSIS_MESSAGEBOX_RETURN_IDS.has(sdReturn.raw)) {
        throw new Error(`${context}: invalid /SD return value "${sdReturn?.raw ?? ''}"`);
      }
      cursor++;
    }

    let pairs = 0;
    while (cursor < tokens.length) {
      pairs++;
      if (pairs > 2) {
        throw new Error(`${context}: MessageBox supports at most 2 return_check/label pairs, found extra token "${tokens[cursor]!.raw}"`);
      }
      const retToken = tokens[cursor]!;
      const labelToken = tokens[cursor + 1];
      if (retToken.quoted || (retToken.raw !== '0' && !NSIS_MESSAGEBOX_RETURN_IDS.has(retToken.raw))) {
        throw new Error(`${context}: invalid MessageBox return_check "${retToken.raw}"`);
      }
      if (!labelToken || labelToken.quoted) {
        throw new Error(`${context}: missing or quoted jump label after "${retToken.raw}"`);
      }
      const isRelativeJump = labelToken.raw === '0' || /^[+-][1-9]\d*$/.test(labelToken.raw);
      if (!isRelativeJump) {
        if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(labelToken.raw)) {
          throw new Error(`${context}: invalid jump label "${labelToken.raw}"`);
        }
        if (!declaredLabels.has(labelToken.raw)) {
          throw new Error(`${context}: MessageBox jump label "${labelToken.raw}" is not declared in ${fileLabel}`);
        }
      }
      cursor += 2;
    }
  }
  return count;
}

test('all NSIS scripts under desktop/src-tauri/nsis use strictly valid makensis MessageBox syntax', () => {
  const nsisDir = fileURLToPath(new URL('nsis/', tauriRoot));
  const nsisFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:nsi|nsh)$/i.test(entry.name)) nsisFiles.push(full);
    }
  };
  walk(nsisDir);
  assert.ok(nsisFiles.length > 0, 'Expected at least one NSIS script under desktop/src-tauri/nsis/');

  let totalChecked = 0;
  for (const filePath of nsisFiles) {
    totalChecked += validateNsisMessageBoxes(readFileSync(filePath, 'utf8'), filePath);
  }
  assert.ok(totalChecked >= 7, `Expected at least 7 MessageBox instructions in installer.nsi, found ${totalChecked}`);

  // Positive self-check covering NSIS `$\"` / `$\r$\n` escapes and `/SD` return checks.
  assert.equal(
    validateNsisMessageBoxes(
      'MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "Delete $\\"QiuyueOS$\\"?$\\r$\\nKeep by default." /SD IDNO IDNO keep\nkeep:',
      'valid-escapes.nsi',
    ),
    1,
  );

  // Negative self-checks ensuring invalid Win32 aliases and malformed MessageBox calls are rejected.
  assert.throws(
    () => validateNsisMessageBoxes('MessageBox MB_YESNO|MB_ICONWARNING|MB_DEFBUTTON2 "Delete?" IDNO skip\nskip:', 'bad-alias.nsi'),
    /invalid NSIS MessageBox mode flag "MB_ICONWARNING"/,
  );
  assert.throws(
    () => validateNsisMessageBoxes('MessageBox MB_OK|MB_ICONERROR "Fail"', 'bad-error.nsi'),
    /invalid NSIS MessageBox mode flag "MB_ICONERROR"/,
  );
  assert.throws(
    () => validateNsisMessageBoxes('MessageBox MB_OK|MB_HELP "Help"', 'bad-help.nsi'),
    /invalid NSIS MessageBox mode flag "MB_HELP"/,
  );
  assert.throws(
    () => validateNsisMessageBoxes('MessageBox MB_OK unquoted text', 'unquoted.nsi'),
    /MessageBox text must be a quoted string/,
  );
  assert.throws(
    () => validateNsisMessageBoxes('MessageBox MB_YESNO|MB_ICONQUESTION "Sure?" /SD INVALID', 'bad-sd.nsi'),
    /invalid \/SD return value/,
  );
  assert.throws(
    () => validateNsisMessageBoxes('MessageBox MB_YESNO|MB_ICONQUESTION "Sure?" IDNO undeclared_target', 'missing-label.nsi'),
    /not declared/,
  );
  assert.throws(
    () => validateNsisMessageBoxes('MessageBox MB_YESNOCANCEL "Pick" IDYES a IDNO b IDCANCEL c\na:\nb:\nc:', 'too-many-pairs.nsi'),
    /at most 2 return_check\/label pairs/,
  );
});
