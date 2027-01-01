import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalHistoryStore, PricingStore, ReplayDraftStore } from '../../src/webui/workbench.js';

const broken = '{"version":1,';

function brokenFile(t: TestContext, name: string, content = broken) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-workbench-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

test('unreadable replay drafts are reported and never replaced', t => {
  const path = brokenFile(t, 'replay-drafts.json');
  const drafts = new ReplayDraftStore(path);
  assert.throws(() => drafts.list(), /replay-drafts\.json/);
  assert.throws(() => drafts.save({ triggers: ['evt_1'] }), /replay-drafts\.json/);
  assert.throws(() => drafts.remove('case-1'), /replay-drafts\.json/);
  assert.equal(readFileSync(path, 'utf8'), broken);
});

test('unreadable evaluation history is reported and never replaced', t => {
  const path = brokenFile(t, 'eval-history.json');
  const history = new EvalHistoryStore(path);
  assert.throws(() => history.list(), /eval-history\.json/);
  assert.throws(() => history.remove('eval-1'), /eval-history\.json/);
  assert.equal(readFileSync(path, 'utf8'), broken);
});

test('unreadable pricing still lets pages render with no rates, but saving does not replace it', t => {
  const path = brokenFile(t, 'pricing.json');
  const pricing = new PricingStore(path);
  assert.deepEqual(pricing.read().models, {});
  assert.throws(() => pricing.save({ currency: 'USD', models: {} }), /pricing\.json/);
  assert.equal(readFileSync(path, 'utf8'), broken);
});

test('a file that parses but holds something else is treated as unreadable too', t => {
  const rates = JSON.stringify({ currency: 'CNY', models: { 'a/keep': { input: 1, output: 2 }, 'a/typo': { input: '1,5' } } });
  const pricingPath = brokenFile(t, 'pricing.json', rates);
  const pricing = new PricingStore(pricingPath);
  assert.deepEqual(pricing.read().models, {});
  assert.throws(() => pricing.save({ currency: 'USD', models: {} }), /pricing\.json/);
  assert.equal(readFileSync(pricingPath, 'utf8'), rates);

  // The shape of an exported replay-cases.json, not of the store.
  const cases = JSON.stringify([{ id: 'case-1', triggers: ['evt_1'], gold: [] }]);
  const draftsPath = brokenFile(t, 'replay-drafts.json', cases);
  assert.throws(() => new ReplayDraftStore(draftsPath).save({ triggers: ['evt_2'] }), /replay-drafts\.json/);
  assert.equal(readFileSync(draftsPath, 'utf8'), cases);

  const historyPath = brokenFile(t, 'eval-history.json', '[]');
  assert.throws(() => new EvalHistoryStore(historyPath).list(), /webui\/eval-history\.json/);
});
