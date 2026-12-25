import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../desktop/src-tauri/', import.meta.url);
const config = JSON.parse(readFileSync(new URL('tauri.conf.json', root), 'utf8'));
const installer = readFileSync(new URL(config.bundle.windows.nsis.template, root), 'utf8');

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
  assert.match(uninstall, /RmDir\s+\/r\s+"\$APPDATA\\QiuyueOS"/i);
  assert.doesNotMatch(uninstall, /RmDir\s+\/r\s+"\$APPDATA\\\$\{BUNDLEID\}"/i);
});

test('Linux deb packaging lets Tauri auto-generate runtime dependencies instead of overriding with an empty list', () => {
  const debDepends = config.bundle?.linux?.deb?.depends;
  assert.equal(Array.isArray(debDepends) && debDepends.length === 0, false, 'bundle.linux.deb.depends must not be []');
});
