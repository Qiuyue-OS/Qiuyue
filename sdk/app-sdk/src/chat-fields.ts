import type { AppChatPresentation } from './chat-presentation.js';

export const field = (s: string) => s.length <= 128 && /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+){0,7}$/.test(s)
  && !s.split('.').some(key => ['__proto__', 'constructor', 'prototype'].includes(key));
export const token = (s: string) => !!s.trim() && s.length <= 120;
export const host = (s: string) => s.length <= 253 && /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(s)
  && URL.parse('https://' + s)?.hostname === s;

export const fail = (key: string): never => { throw new Error(`Invalid chatPresentation field "${key}".`); };
export function object(raw: unknown, key: string, allowed: string[]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(key);
  for (const name of Object.keys(raw)) if (!allowed.includes(name)) fail(key + '.' + name);
  return raw as Record<string, unknown>;
}
export function string(raw: unknown, key: string, valid = token) {
  if (typeof raw !== 'string' || !valid(raw)) fail(key);
}
export function array(raw: unknown, key: string, valid = field) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 16) return fail(key);
  for (const item of raw) string(item, key, valid);
}
export const command = (name: string) => /^read[._-][a-z0-9][a-z0-9._-]{0,57}$/.test(name);

export function get(data: unknown, path: string) {
  for (const key of path.split('.')) {
    if (!data || typeof data !== 'object' || !Object.hasOwn(data, key)) return;
    data = (data as Record<string, unknown>)[key];
  }
  return data;
}

export function text(data: unknown, path: string) {
  const value = get(data, path);
  return typeof value === 'string' ? value : undefined;
}

export function target(p: AppChatPresentation, value?: string, allowBareHost = false) {
  if (!value || value.length > 8192) return;
  const url = URL.parse(allowBareHost && /^[a-zA-Z0-9.-]+\//.test(value) ? 'https://' + value : value);
  if (!url || !p.imageHosts?.includes(url.hostname) || url.port || url.username || url.password || !/^https?:$/.test(url.protocol)) return;
  url.protocol = 'https:';
  return url.href;
}
