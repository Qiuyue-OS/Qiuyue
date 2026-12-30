import assert from 'node:assert/strict';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { Drawings } from '../src/apps/drawing/index.js';
import { ChatRecord } from '../src/record.js';
import { Store } from '../src/store.js';
import { event, fixture } from './helpers.js';

export const caption = 'NativeMediaH7';
export async function drawForDelivery(store: Store, dir: string) {
  const root = event(store, 'draw a lamp');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAFUlEQVQYlWP4/eMzQcQwqohhEAYBAAyyoXAZ6dyqAAAAAElFTkSuQmCC', 'base64');
  const painter = new Drawings(store, { model: 'fixture', paint: async () => bytes }, dir);
  const id = painter.start('lamp', [root.id]).drawingId;
  await painter.idle();
  await painter.stop();
  const receipt = String(store.db.prepare('SELECT id FROM events WHERE source_key=?').get(id)!.id);
  return { root, id, receipt, bytes };
}

export async function checkReopenedDelivery(file: string, ids: string[], chat: string) {
  const store = new Store(file);
  try {
    for (const id of ids) {
      const action = store.actionById(id)!;
      assert.deepEqual(action.args, {});
      assert.deepEqual(action.result, { redacted: true });
      assert.deepEqual(action.sources, []);
    }
    const history = new ChatRecord(store, chat, {}, { limit: 1000 }).page(0, 50);
    assert.ok(!history.text.includes(caption));
    const brain = fixture(undefined, store);
    event(store, 'after restart');
    let checked = false;
    brain.faux.setResponses([context => {
      assert.ok(!JSON.stringify(context.messages).includes(caption));
      checked = true;
      return fauxAssistantMessage('Quiet');
    }]);
    await brain.brain.run(store.claim(50)!);
    assert.ok(checked);
  } finally { store.close(); }
}
