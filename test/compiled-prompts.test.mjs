import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const source = fileURLToPath(new URL('../src/prompts/', import.meta.url));

// Run with plain Node after the build so no TypeScript loader can supply a missing JS module.
async function checkCompiledPrompts(root) {
  const prompts = await import(pathToFileURL(join(root, 'prompts.js')).href);
  const frames = await import(pathToFileURL(join(root, 'prompts', 'runtime-frames.js')).href);
  const templates = prompts.validatePromptRegistry();
  const expected = readdirSync(source, { recursive: true })
    .filter(path => path.endsWith('.md')).map(path => path.replaceAll('\\', '/')).sort();
  const files = readdirSync(join(root, 'prompts'), { recursive: true }).map(path => path.replaceAll('\\', '/'));
  assert.deepEqual(Object.keys(templates).sort(), expected);
  assert.deepEqual(files.filter(path => path.endsWith('.md')).sort(), expected);
  assert.deepEqual(files.filter(path => path.endsWith('.ts') && !path.endsWith('.d.ts')), []);
  for (const id of expected) {
    const text = readFileSync(join(source, id), 'utf8');
    assert.equal(readFileSync(join(root, 'prompts', id), 'utf8'), text, id);
    assert.equal(templates[id], text.replace(/\r\n?/g, '\n'), id);
  }

  const instructions = prompts.systemInstructions({ persona: 'Build fixture', life: { allowFiction: false } });
  assert.ok(instructions.includes('Build fixture'));
  assert.doesNotMatch(instructions, /\{\{(?:persona|policy)\}\}/);
  assert.ok(frames.renderReviewTaskPrompt('room-{{notedSection}}', 'one note').includes('room-{{notedSection}}'));
  assert.ok(frames.renderRevisitTaskPrompt('record-1').includes('record-1'));
  assert.match(frames.renderRevisitTaskPrompt('record-1'), /at most 16.*remainingIds.*nextOffset/);
  assert.ok(frames.renderLifeWakeSection('local-time', { localTime: '12:00', timeZone: 'UTC' }).includes('12:00'));
  assert.ok(frames.renderCompactionTaskPrompt({
    target: 100, outputLimit: 200, removedCount: 1, hasPinned: false, recentIds: ['ctx:example'],
  }).includes('ctx:example'));
}

test('the built entry point loads all source templates and renders the runtime prompts', async () => {
  await checkCompiledPrompts(dist);
});

test('a missing build or missing Markdown asset cannot pass the compiled prompt check', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compiled-prompts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await assert.rejects(checkCompiledPrompts(root), { code: 'ERR_MODULE_NOT_FOUND' });

  // Use a fresh module location so the real registry cache cannot hide the omission.
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  cpSync(join(dist, 'prompts.js'), join(root, 'prompts.js'));
  cpSync(join(dist, 'prompts'), join(root, 'prompts'), { recursive: true });
  rmSync(join(root, 'prompts', 'tasks', 'review.md'));
  await assert.rejects(checkCompiledPrompts(root), { code: 'ENOENT', message: /review\.md/ });
});
