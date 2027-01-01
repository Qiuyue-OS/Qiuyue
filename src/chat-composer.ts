import type { AppComposerContribution, AppManifest } from './app-sdk.js';

export const DEFAULT_LOCAL_CHAT_APP_ID = 'local-chat';

// Retained installs and paired clients predate contributes.composer. No other
// App receives social input by virtue of its platform or account name.
const localChat: AppComposerContribution = {
  protocol: 'social-chat-v1', view: 'messages', groups: true, imageUploads: true, xray: true,
  bindings: { room: 'defaultRoom', senderId: 'defaultSenderId', senderName: 'defaultSenderName' },
};

export function chatComposer(appId: string, manifest?: AppManifest) {
  return manifest?.contributes?.composer ?? (appId === DEFAULT_LOCAL_CHAT_APP_ID ? localChat : undefined);
}

export function composerSettings(composer: AppComposerContribution, manifest?: AppManifest, settings?: Record<string, unknown>) {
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
  return composerSettings(manifest?.contributes?.composer ?? localChat, manifest, settings);
}
