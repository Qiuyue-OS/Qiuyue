import assert from 'node:assert/strict';
import test from 'node:test';
import { bundled } from '../../src/webui/bundled-management.mjs';
import { packageApp } from '../../packages/build.mjs';
import { createDiscordDisplayProjector } from '../../packages/discord/display.js';
import { createQqBotDisplayProjector } from '../../packages/qq-bot/display.js';
import { createTelegramDisplayProjector } from '../../packages/telegram/display.js';
import { validateAppCatalog, validateAppManifest, type AppDisplayProjector } from '../../src/app-sdk.js';

test('each native bot operation has a bilingual log label in the built App', async () => {
  for (const app of ['discord', 'qq-bot', 'telegram']) {
    const files = await packageApp(app) as Record<string, string>;
    const manifest = validateAppManifest(JSON.parse(files['app.json']!), app);
    const catalog = validateAppCatalog(JSON.parse(files['catalog.json']!), app);
    const labels = manifest.management?.operations ?? {};
    // Overview omits the instance labels when the browser has the same static map.
    assert.equal(JSON.stringify(bundled[app]?.operations), JSON.stringify(labels), app);
    const names = [...catalog.actions.map(op => op.name), ...(manifest.extraOperations ?? [])];
    assert.ok(names.length);
    assert.deepEqual(Object.keys(labels).sort(), names.sort(), app);
    for (const name of names) {
      const { en, zh } = labels[name]!;
      assert.match(en, /[a-z]/i, app + '.' + name);
      assert.match(zh, /\p{Script=Han}/u, app + '.' + name);
    }
  }
});

test('reactions and pins project the target without turning them into sent messages', () => {
  const project = (app: AppDisplayProjector, operation: string, args: Record<string, unknown>, instance = 'main') =>
    app.projectAction!({
      id: 'example', key: 'action', kind: instance + '__' + operation, fingerprint: '', status: 'unknown', sources: [], createdAt: 0,
      args: { message_id: '123', ...args, reason: 'private' }, result: { error: 'private' },
    }, () => undefined);
  const discord = createDiscordDisplayProjector('main');
  const qq = createQqBotDisplayProjector('main');
  const telegram = createTelegramDisplayProjector('main');
  for (const [app, operation, args, summary] of [
    [discord, 'createReaction', { emoji: '🔥' }, '🔥'],
    [discord, 'deleteOwnReaction', { emoji: 'party:456' }, ':party:'],
    [qq, 'createReaction', { type: '2', id: '128077' }, '👍'],
    [telegram, 'setMessageReaction', { chat_id: -100, message_id: 123, reaction: [{ type: 'emoji', emoji: '👏' }] }, '👏'],
  ] as const) {
    const view = project(app, operation, args);
    assert.equal(view?.message, undefined);
    assert.deepEqual(view?.activity, { target: '#123', summary });
    assert.equal(project(app, operation, args, 'other'), undefined);
  }
  assert.deepEqual(project(telegram, 'setMessageReaction', { chat_id: 123, reaction: [] })?.activity?.title,
    { en: 'Remove reaction', zh: '移除表情回应' });
  for (const [app, name] of [[telegram, 'pinChatMessage'], [discord, 'pinMessage'], [qq, 'pinMessage']] as const) {
    assert.deepEqual(project(app, name, { chat_id: 123 })?.activity, { target: '#123' });
  }
  assert.equal(project(discord, 'createReaction', { emoji: 'not an emoji' })?.activity?.summary, undefined);
  assert.equal(project(telegram, 'setMessageReaction', { chat_id: 12, reaction: [{ type: 'emoji', emoji: 'text' }] })?.activity?.summary, undefined);
});
