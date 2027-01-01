import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer } from '@earendil-works/pi-ai';
import {
  builtinKernelProtocol,
  builtinPolicyPrompt,
  builtinSystemPrompt,
  checkSystemPrompt,
  renderPromptTemplate,
  systemInstructions,
  validatePromptRegistry,
} from '../../src/prompts.js';
import { renderReviewTaskPrompt } from '../../src/prompts/runtime-frames.js';
import { AppHost } from '../../src/app-host.js';
import { defineApp } from '../../src/app-sdk.js';
import { Store } from '../../src/store.js';
import { createTools } from '../../src/tools.js';
import type { SemanticRecall } from '../../src/recall.js';
import { config, createPlugins, event, fixture, makeTestAppInstance } from '../helpers/runtime.js';

test('prompt placeholders expand once in the original template, independent of key order', () => {
  const literal = "{{next}} $& $$ $1 $` $' \\ \n{{field}}";
  const template = '{{field}} {{next}} {{field}}';
  for (const values of [{ field: literal, next: 'SECOND' }, { next: 'SECOND', field: literal }]) {
    assert.equal(renderPromptTemplate(template, values), `${literal} SECOND ${literal}`);
  }
  assert.equal(
    renderPromptTemplate('{{a.b+}}{{empty}}{{missing}} {{toString}}', { 'a.b+': 'ok', empty: '' }),
    'ok{{missing}} {{toString}}',
  );
});

test('the review template preserves placeholder-like chat text and includes notes exactly once', () => {
  const chats = 'room-{{notedSection}}-$&';
  const noted = 'one note with {{chatsSection}} and $$';
  const prompt = renderReviewTaskPrompt(chats, noted);
  assert.ok(prompt.includes(chats));
  assert.equal(prompt.split(noted).length - 1, 1);
  assert.ok(renderReviewTaskPrompt(chats, '').includes(chats));
});

test('participation and reflection leave social judgments to the resident', () => {
  assert.match(builtinPolicyPrompt, /your own interests, judgment, and life/);
  assert.match(builtinPolicyPrompt, /Silence is normal.*Respect the boundaries people express/);
  assert.doesNotMatch(builtinSystemPrompt, /side-eye|step inside the joke|Stay silent when|troubleshooting code|suppressed laughter/);
  for (const chats of ['', 'a private conversation']) {
    const review = renderReviewTaskPrompt(chats, '');
    assert.match(review, /What did you misunderstand.*promises/);
    assert.match(review, /You decide whether to change anything\./);
    assert.match(review, /Cite the records.*sources/);
    assert.doesNotMatch(review, /person=self|Quote a few|landed stiffly|deadpan|nothing to change|normal to find/i);
    assert.equal(review.includes('read_chat_record'), Boolean(chats));
  }
});

test('activity instructions are literal additions to built-in and custom templates', () => {
  const cfg = config();
  cfg.persona = 'A person called $& {{persona}}.';
  cfg.systemPrompt = '{{persona}}\n<!-- current-context -->\nRules.<!-- allow-fiction --> Fiction.<!-- /allow-fiction -->';
  cfg.life.allowFiction = false;
  const instructions = 'Keep $& {{persona}} and <!-- allow-fiction -->literal<!-- /allow-fiction -->.';
  const activities = [{ plugin: 'reading', activity: 'Read a book', tools: ['read_book'], instructions }];
  const text = systemInstructions(cfg, activities);
  assert.ok(text.startsWith('A person called $& {{persona}}.\nRules.'));
  assert.ok(!text.includes('Rules. Fiction.'));
  assert.ok(text.includes(instructions));
  assert.ok(text.includes('Read a book (reading)') && text.includes('Available tools: read_book'));
  assert.equal(systemInstructions(cfg), 'A person called $& {{persona}}.\nRules.');
});

test('ordinary thoughts receive activity guidance, life wakes add state without repeating it, and unavailable activities disappear', async () => {
  let available = true;
  const instructions = 'Reading-room instructions: follow whatever book catches your interest.';
  const readingRoom = defineApp({
    id: 'reading-room',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'read_book',
        description: 'Read a book',
        readOnly: true,
        parameters: { type: 'object', properties: {} },
        available: () => available,
        execute: () => ({}),
      });
      ctx.activity({ activity: 'Read a book', tools: ['read_book', 'missing_tool'], instructions });
    },
  });
  const f = fixture(undefined, undefined, undefined, () => [readingRoom]);
  try {
    assert.deepEqual(f.brain.activityPrompts().find(item => item.plugin === 'reading-room')?.tools, ['read_book']);
    f.faux.setResponses([context => {
      assert.ok(f.brain.agent.state.systemPrompt.includes(instructions));
      assert.equal(JSON.stringify(context.messages).split(instructions).length - 1, 1);
      return answer('Quiet');
    }]);
    event(f.store); await f.brain.run(f.store.claim(10)!);
    f.store.setSetting('lifeEnabled', true); f.store.schedule('Free time', 'life', Date.now()); f.store.enqueueDue();
    f.faux.setResponses([context => {
      const observation = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations')));
      assert.ok(observation.includes('Read a book') && observation.includes('lastDone'));
      assert.ok(!observation.includes(instructions));
      assert.ok(!observation.includes('never comes to you by itself'));
      return answer('Rest');
    }]);
    await f.brain.run(f.store.claim(10)!);
    available = false;
    assert.equal(f.brain.refreshTools(), true);
    assert.ok(!f.brain.agent.state.systemPrompt.includes(instructions));
    assert.ok(!f.plugins.activities([], new Set(f.tools.current().map(tool => tool.name))).some(item => item.activity === 'Read a book'));
    available = true; f.brain.refreshTools();
    await f.plugins.get('reading-room')!.stop();
    f.brain.refreshTools();
    assert.ok(!f.brain.agent.state.systemPrompt.includes(instructions));
  } finally { f.store.close(); }
});

test('activity guidance names the correct adapter account and filters its unavailable tools', () => {
  const store = new Store(':memory:');
  try {
    const readingApp = defineApp({
      id: 'reading',
      apiVersion: 3,
      traits: { multiInstance: true, account: { platform: 'books', required: true } },
      setup(ctx) {
        ctx.tool({ name: 'read_book', description: 'Read', readOnly: true, parameters: { type: 'object', properties: {} }, execute: () => ({}) });
        ctx.tool({ name: 'save_book', description: 'Save', parameters: { type: 'object', properties: {} }, execute: () => ({}) });
        ctx.activity({ activity: 'Read a book', tools: ['read_book', 'save_book'], instructions: `Use ${ctx.instanceId}__read_book when curious.` });
      },
    });
    const host = new AppHost();
    host.install([
      makeTestAppInstance(readingApp, { instanceId: 'first', account: { platform: 'books', accountId: '1' }, store, host }),
      makeTestAppInstance(readingApp, { instanceId: 'second', account: { platform: 'books', accountId: '2' }, store, host }),
    ]);
    const prompts = host.activityPrompts(new Set(['second__read_book']));
    assert.deepEqual(prompts, [{ plugin: 'second', activity: 'Read a book', tools: ['second__read_book'], instructions: 'Use second__read_book when curious.' }]);
  } finally { store.close(); }
});

test('built-in system prompt and example personas preserve prompt markers and render cleanly', () => {
  checkSystemPrompt(builtinSystemPrompt);
  for (const [file, heading] of [
    ['persona.example.md', '# Identity and World'],
    ['persona.example.zh.md', '# 身份与世界观'],
  ] as const) {
    const examplePersona = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    assert.ok(examplePersona.includes(heading), file);
    const baseCfg = { ...config(), persona: examplePersona, systemPrompt: undefined };
    const withoutFiction = systemInstructions({ ...baseCfg, life: { ...baseCfg.life, allowFiction: false } });
    const withFiction = systemInstructions({ ...baseCfg, life: { ...baseCfg.life, allowFiction: true } });

    for (const rendered of [withoutFiction, withFiction]) {
      assert.ok(rendered.includes(examplePersona));
      assert.ok(!rendered.includes('{{persona}}'));
      assert.ok(!rendered.includes('<!-- current-context -->'));
      assert.ok(!rendered.includes('<!-- allow-fiction -->'));
      assert.ok(!rendered.includes('<!-- /allow-fiction -->'));
    }
    assert.ok(!withoutFiction.includes('Mark fictional daily life with `fictional: true`'));
    assert.ok(withFiction.includes('Mark fictional daily life with `fictional: true`'));
  }
  // Platform-specific guidance must come from enabled adapters rather than being hardcoded in system.md.
  assert.ok(!builtinSystemPrompt.includes('SnowLuma'));
  assert.ok(!builtinSystemPrompt.includes('Telegram upload objects'));
  assert.ok(!builtinSystemPrompt.includes('view_face'));
  assert.ok(!builtinSystemPrompt.includes('14/452'));
  assert.ok(!builtinSystemPrompt.includes('微笑'));
  assert.ok(!builtinSystemPrompt.includes('Qzone'));
  assert.ok(!builtinSystemPrompt.includes('Qiuyue'));
  assert.ok(builtinSystemPrompt.includes('connected apps'));

  // Core tool descriptions stay platform-neutral (no Qzone or QQ-only wording).
  const store = new Store(':memory:');
  try {
    const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
    const tools = createTools(config(), store, () => thought, {} as SemanticRecall).current();
    const viewImage = tools.find(tool => tool.name === 'view_event_image')!;
    assert.match(viewImage.description, /feed post or webpage in a tool result/);
    assert.doesNotMatch(viewImage.description, /Qzone/);
    const recallTool = tools.find(tool => tool.name === 'recall')!;
    assert.match(recallTool.description, /names, handles, or account IDs/);
    assert.doesNotMatch(recallTool.description, /QQ numbers/);
  } finally {
    store.close();
  }
});

test('adapter platform notes are injected dynamically, deduplicated, and kept literal', async () => {
  const store = new Store(':memory:');
  try {
    const dcOnly = config();
    dcOnly.apps.qq_main!.enabled = false;
    dcOnly.apps.discord_main!.enabled = true;
    dcOnly.apps.discord_main!.accountId = '1234567890123456789';
    const dcHost = createPlugins(dcOnly, store, undefined, undefined, () => 'discord-test-token');
    assert.ok(dcHost.platformNotes().some(note => note.includes('Discord')));
    assert.ok(!dcHost.platformNotes().some(note => note.includes('Telegram')));

    const tgOnly = config();
    tgOnly.apps.qq_main!.enabled = false;
    tgOnly.apps.telegram_main!.enabled = true;
    tgOnly.apps.telegram_main!.accountId = '42';
    const tgHost = createPlugins(tgOnly, store, undefined, undefined, () => '42:test');
    assert.ok(tgHost.platformNotes().some(note => note.includes('Telegram')));
    assert.ok(!tgHost.platformNotes().some(note => note.includes('Discord')));

    // Deduplication and literal rendering (no {{persona}} expansion inside platform notes).
    const host = new AppHost();
    const noteApp = (id: string, notes: string[]) => defineApp({
      id,
      apiVersion: 3,
      setup(ctx) { for (const note of notes) ctx.promptNote(note); },
    });
    const instA = makeTestAppInstance(noteApp('a', ['Note for {{persona}}.', 'Shared note.']), { store, host });
    const instB = makeTestAppInstance(noteApp('b', ['Shared note.']), { store, host });
    const instC = makeTestAppInstance(noteApp('c', ['Disabled note.']), { store, host });
    await instC.stop();
    host.install([instA, instB, instC]);
    assert.deepEqual(host.platformNotes(), ['Note for {{persona}}.', 'Shared note.']);
    const rendered = systemInstructions(dcOnly, [], [], host.platformNotes());
    assert.ok(rendered.includes('## Platform Notes'));
    assert.ok(rendered.includes('- Note for {{persona}}.'));
    assert.ok(!rendered.includes('Disabled note.'));
  } finally {
    store.close();
  }
});

test('systemPolicy overrides only the behavioral policy layer while keeping the read-only kernel protocol intact', () => {
  const templates = validatePromptRegistry();
  assert.ok(Object.keys(templates).length >= 9);
  assert.ok(builtinKernelProtocol.includes('{{policy}}'));
  assert.ok(builtinPolicyPrompt.includes('Participation & Restraint'));
  const customPolicy = '## Custom Policy\nBe ultra concise and avoid emojis.';
  const cfg = { ...config(), persona: 'Test Resident', systemPrompt: undefined, systemPolicy: customPolicy };
  const rendered = systemInstructions(cfg);
  assert.ok(rendered.includes('Test Resident'));
  assert.ok(rendered.includes(customPolicy));
  assert.ok(!rendered.includes('## Participation & Restraint'));
  assert.ok(rendered.includes('## Messaging, Silence & Tools'));
  assert.ok(rendered.includes('runtime_data format=snapshot'));
  assert.ok(!rendered.includes('{{policy}}'));
});
