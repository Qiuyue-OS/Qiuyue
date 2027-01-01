export interface ChatMediaRules {
  route: 'local-chat' | 'composer';
  upload: string[];
  audio: string[];
  artwork: string[];
}
export const imageToken: RegExp;
export const legacyMediaRules: ChatMediaRules;
export function chatMediaUrl(instanceId: string, file: string, rules?: ChatMediaRules): string;
export function chatMediaReference(ref: unknown, instanceId: string, rules?: ChatMediaRules): {
  kind: 'upload' | 'artwork' | 'audio' | 'resource'; prefix: string; token: string; url: string;
} | undefined;
