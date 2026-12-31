import { readHealth } from '../../attention-health.js';
import type { Config } from '../../config.js';
import type { EmbodimentPhase } from '../../monitor.js';
import type { LivePacket } from '../daemon.js';
import { DEFAULT_LOCAL_CHAT_APP_ID, summarizeLocalChatInstances } from '../../init.js';

/** Private chat opens the same primary instance as the workbench shortcut.
 * Config has already merged the installed manifest defaults. Browser-supplied
 * room IDs and simulated speakers have no place in this conversation. */
export function primaryChat(config?: Config) {
  const first = summarizeLocalChatInstances(config?.apps).find(entry => entry.enabled);
  if (!config || !first?.accountId) return;
  const app = config.apps[first.instanceId];
  if (app?.app !== DEFAULT_LOCAL_CHAT_APP_ID) return;
  const sender = app.settings.defaultSenderId;
  return {
    instanceId: first.instanceId,
    accountId: first.accountId,
    roomId: first.defaultRoom,
    senderId: typeof sender === 'string' && sender.trim() ? sender.trim() : 'owner',
  };
}

// A monitor item may include private text from another conversation. Only
// publish its coarse state, never the activity, raw tool arguments or feed.
export function lifePhase(packet: LivePacket): EmbodimentPhase | 'offline' | 'unavailable' {
  if (packet.type !== 'snapshot' || !packet.connected) return 'offline';
  if (packet.status?.paused) return 'paused';
  const state = packet.items.find(item => item.id === 'embodiment:state')?.embodiment;
  switch (state?.phase) {
    case 'paused': case 'resting': case 'thinking': case 'acting': return state.phase;
  }
  // Health gates the next thought. The current one may still be running
  // even when the bounded mirror no longer has its embodiment item.
  if (packet.status?.busy) return packet.status.busy.stage === 'tool' ? 'acting' : 'thinking';
  if (readHealth(packet.status?.health).state !== 'ok') return 'unavailable';
  return state?.phase === 'reviewing' ? 'reviewing' : 'idle';
}

/** Coarse, verified signals only. No room names, URLs, prompts or free text. */
export function lifeActivity(packet: LivePacket, drawing: boolean) {
  if (packet.type !== 'snapshot' || ['offline', 'paused', 'resting', 'unavailable'].includes(lifePhase(packet))) return;
  if (drawing) return 'drawing';
  const busy = packet.status?.busy;
  if (busy?.stage !== 'tool') return;
  if (busy.tool === 'read_webpage') return 'reading';
  if (busy.tool === 'search_web') return 'searching';
}
