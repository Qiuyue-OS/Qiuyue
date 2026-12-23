import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import * as sdk from '@qiuyue-os/app-sdk';
import * as hostManifest from '../src/app-manifest.js';
import * as hostSdk from '../src/app-sdk.js';

const sdkRoot = resolve(process.cwd(), 'sdk/app-sdk');

test('@qiuyue-os/app-sdk package manifest is publishable with zero external runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(sdkRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(pkg.name, '@qiuyue-os/app-sdk');
  assert.equal(pkg.license, 'MIT');
  assert.equal((pkg.publishConfig as Record<string, unknown>)?.access, 'public');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.dependencies, undefined);
  assert.equal((pkg.scripts as Record<string, unknown>)?.prepack, 'npm run build');
  assert.ok(existsSync(join(sdkRoot, 'LICENSE')));
  assert.ok(existsSync(join(sdkRoot, 'README.md')));
  assert.ok(existsSync(join(sdkRoot, 'dist/index.js')));
  assert.ok(existsSync(join(sdkRoot, 'dist/index.d.ts')));
});

test('@qiuyue-os/app-sdk sources import only relative modules and node:* built-ins', () => {
  const srcDir = join(sdkRoot, 'src');
  const files = readdirSync(srcDir).filter(name => name.endsWith('.ts'));
  assert.ok(files.length >= 8);
  const importPattern = /\b(?:import|export)\b[^'"]*?\bfrom\s+['"]([^'"]+)['"]/g;
  for (const file of files) {
    const content = readFileSync(join(srcDir, file), 'utf8');
    for (const match of content.matchAll(importPattern)) {
      const spec = match[1]!;
      assert.ok(
        spec.startsWith('./') || spec.startsWith('node:'),
        `sdk/app-sdk/src/${file} must not import external or repo-internal specifier "${spec}"`,
      );
    }
  }
});

test('src/app-sdk.ts re-exports the exact @qiuyue-os/app-sdk runtime surface', () => {
  assert.equal(hostSdk.defineApp, sdk.defineApp);
  assert.equal(hostSdk.ActionNotDispatchedError, sdk.ActionNotDispatchedError);
  assert.equal(hostSdk.NativeApiError, sdk.NativeApiError);
  assert.equal(hostSdk.conversationRef, sdk.conversationRef);
  assert.equal(hostSdk.personRef, sdk.personRef);
  assert.equal(hostSdk.validateAppManifest, sdk.validateAppManifest);
  assert.equal(hostManifest.validateAppManifest, sdk.validateAppManifest);
  assert.equal(sdk.validateAppManifest({ id: 'sample-app', apiVersion: 3 }).id, 'sample-app');
  assert.throws(() => sdk.validateAppManifest({ id: 'Bad_ID', apiVersion: 3 }), /must match/);
  assert.equal(hostSdk.formatAppToolName, sdk.formatAppToolName);
  assert.equal(hostSdk.permitsOperation, sdk.permitsOperation);
  assert.equal(hostSdk.validateAppCatalog, sdk.validateAppCatalog);
  assert.equal(hostSdk.sanitizeToolSchema, sdk.sanitizeToolSchema);
  assert.equal(hostSdk.recordClock, sdk.recordClock);
  assert.equal(hostSdk.displayImageUrl, sdk.displayImageUrl);
  assert.equal(hostSdk.closestLine, sdk.closestLine);
});
