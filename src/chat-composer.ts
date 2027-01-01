import type { AppComposerContribution, AppManifest } from './app-sdk.js';

export const DEFAULT_LOCAL_CHAT_APP_ID = 'local-chat';

// The setup wizard and previews summarize Local Chat instances before its manifest is read.
const localChatBindings = { room: 'defaultRoom', senderId: 'defaultSenderId', senderName: 'defaultSenderName' };

export function composerSettings(composer: Pick<AppComposerContribution, 'bindings'>, manifest?: AppManifest, settings?: Record<string, unknown>) {
  const value = (key: string, fallback: string) => {
    const current = settings?.[key];
    const base = manifest?.defaults?.[key];
    return typeof current === 'string' && current.trim() ? current.trim()
      : typeof base === 'string' && base.trim() ? base.trim() : fallback;
  };
  return {
    defaultRoom: value(composer.bindings.room, 'main'),
    defaultSenderId: value(composer.bindings.senderId, 'owner'),
    defaultSenderName: value(composer.bindings.senderName, ''),
  };
}

export function localChatSettings(manifest?: AppManifest, settings?: Record<string, unknown>) {
  return composerSettings(manifest?.contributes?.composer ?? { bindings: localChatBindings }, manifest, settings);
}
