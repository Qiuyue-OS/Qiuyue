import type { AppComposerContribution, AppChatPresentation, ConversationType } from '../app-sdk.js';

export type ConversationKeyTuple = readonly [
  platform: string,
  instanceId: string,
  accountId: string,
  chatType: ConversationType,
  roomId: string,
];

export interface SafeMediaDescriptor {
  kind: 'image' | 'drawing' | 'voice' | 'audio' | 'video' | 'document' | 'file';
  url?: string;
  filename?: string | null;
  mimeType?: string | null;
  available: boolean;
  reason?: string;
}

export interface ConversationCapabilities {
  canSend: boolean;
  canUpload: boolean;
  canXray: boolean;
  canPreviewDrawings?: boolean;
}

export interface ConfiguredChatInstance {
  instanceId: string;
  appId: string;
  mediaRules?: import('./public/media-reference.js').ChatMediaRules;
  presentation?: AppChatPresentation;
  composer?: AppComposerContribution;
  platform: string;
  accountId: string;
  defaultRoom?: string;
  defaultSenderId?: string;
  readOnly: boolean;
  capabilities: ConversationCapabilities;
}
