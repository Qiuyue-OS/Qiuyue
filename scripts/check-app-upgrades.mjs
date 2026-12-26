/**
 * Compare two clean build:apps outputs, including code pulled in from shared modules.
 * Run after npm run build. No App code, installed user directories or credentials are needed.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { computeAppIntegrity, installAppPackage, listInstalledPackages, upgradeAppPackages } from '../dist/app-pkg.js';
import { compareSemver, isSemver } from '../dist/webui/desktop.js';
import { APPS } from '../packages/build.mjs';

const [previous, current = 'output/apps'] = process.argv.slice(2);
if (!previous) throw new Error('Usage: node scripts/check-app-upgrades.mjs PREVIOUS_OUTPUT_APPS [CURRENT_OUTPUT_APPS]');

const appsDir = mkdtempSync(join(tmpdir(), 'qiuyue-check-upgrades-'));
const options = { appsDir, allowSourceBuild: false, runCommand: () => assert.fail('Expected self-contained official packages') };
const blocked = [];
const targets = [];
try {
  for (const id of APPS) {
    const old = await installAppPackage(id, { ...options, bundledAppsDir: resolve(previous) });
    const next = resolve(current, id);
    const manifest = JSON.parse(readFileSync(join(next, 'app.json'), 'utf8'));
    assert.equal(manifest.id, id);
    assert.ok(isSemver(old.manifest.version) && isSemver(manifest.version), id);
    const changed = computeAppIntegrity(next) !== computeAppIntegrity(old.targetDir);
    const canUpgrade = compareSemver(manifest.version, old.manifest.version) > 0;
    console.log(id, old.manifest.version, '->', manifest.version, !changed ? 'unchanged' : canUpgrade ? 'upgrade' : 'needs version bump');
    if (changed && !canUpgrade) blocked.push(id);
    if (changed && canUpgrade) targets.push(id);
  }
  if (targets.length) {
    const result = await upgradeAppPackages(targets, { ...options, bundledAppsDir: resolve(current) });
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.upgraded.length, targets.length);
  }
  const installed = listInstalledPackages(appsDir);
  assert.equal(installed.length, APPS.length);
  for (const pkg of installed) {
    assert.equal(pkg.integrityOk, true, pkg.id);
    assert.equal(pkg.lock.source.kind, 'builtin-package');
    assert.equal(pkg.lock.source.ref, pkg.id);
    assert.equal(pkg.lock.version, pkg.manifest.version);
    if (!blocked.includes(pkg.id)) assert.equal(pkg.currentIntegrity, computeAppIntegrity(resolve(current, pkg.id)), pkg.id);
  }
  assert.deepEqual(blocked, [], 'Changed official bundles must have a higher version than the previous installation.');
} finally {
  rmSync(appsDir, { recursive: true, force: true });
}
