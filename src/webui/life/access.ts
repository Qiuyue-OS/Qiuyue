import { randomBytes, randomUUID } from 'node:crypto';
import type { LifeMessage, LifeStory } from './history.js';
import { hash } from '../files.js';
import { ui } from '../../ui-language.js';

export const lifeCookie = 'qiuyue_life';
export const lifetime = 24 * 60 * 60;
const invitationDuration = 5 * 60_000;

export interface LifeSession {
  id: string;
  scope: string;
  label: string;
  issued: number;
  expires: number;
  uploads: Map<string, { revision: string; expires: number }>;
}

// A temporary link to the same person's primary private conversation. Nothing
// here is persisted, exported, or accepted as a control-plane credential.
export class LifeAccess {
  private invitation?: { key: string; label: string; scope: string; expires: number };
  private sessions = new Map<string, LifeSession>();

  clear() {
    this.invitation = undefined;
    this.sessions.clear();
  }

  get hasGrants() { return Boolean(this.invitation || this.sessions.size); }

  // An old grant must not revive if the operator later switches back.
  bind(scope: string | undefined) {
    if (this.invitation?.scope !== scope) this.invitation = undefined;
    for (const [key, session] of this.sessions) {
      if (session.scope !== scope) this.sessions.delete(key);
    }
  }

  private prune(now: number) {
    if (this.invitation && this.invitation.expires <= now) this.invitation = undefined;
    for (const [key, session] of this.sessions) {
      if (session.expires <= now) this.sessions.delete(key);
      for (const [token, item] of session.uploads) if (item.expires <= now) session.uploads.delete(token);
    }
  }

  issue(scope: string, label: string, now = Date.now()) {
    this.prune(now);
    if (this.sessions.size >= 8) throw new Error(ui('Disconnect a device first.', '请先断开一台设备。'));
    const code = randomBytes(18).toString('base64url');
    const expires = now + invitationDuration;
    this.invitation = { key: hash(code), label, scope, expires };
    return { code, expires };
  }

  awaiting(code: string, now = Date.now()) {
    this.prune(now);
    return Boolean(this.invitation && this.invitation.key === hash(code));
  }

  redeem(code: string, scope: string, now = Date.now()) {
    this.prune(now);
    const pending = this.invitation;
    if (!pending || pending.scope !== scope || pending.key !== hash(code)) return;
    this.invitation = undefined;
    const value = randomBytes(32).toString('base64url');
    this.sessions.set(hash(value), {
      id: randomUUID(), label: pending.label, issued: now, expires: now + lifetime * 1000,
      scope, uploads: new Map(),
    });
    return value;
  }

  find(cookie: string | undefined, now = Date.now()) {
    this.prune(now);
    const pair = cookie?.split(';').map(entry => entry.trim()).find(entry => entry.startsWith(lifeCookie + '='));
    return pair && pair.length > lifeCookie.length + 1 ? this.sessions.get(hash(pair.slice(lifeCookie.length + 1))) : undefined;
  }

  active(session: LifeSession) {
    this.prune(Date.now());
    return [...this.sessions.values()].includes(session);
  }

  status(scope: string | undefined, now = Date.now()) {
    this.prune(now);
    return {
      available: Boolean(scope),
      pending: this.invitation && this.invitation.scope === scope ? this.invitation.expires : null,
      devices: [...this.sessions.values()].map(({ id, label, issued, expires, scope: grant }) =>
        ({ id, label, issued, expires, active: scope === grant })),
    };
  }

  revoke(id: string) {
    if (id === 'pending') this.invitation = undefined;
    for (const [key, session] of this.sessions) if (session.id === id) this.sessions.delete(key);
  }
}

export const sharedAssets: ReadonlySet<string> = new Set([
  '/chat', '/chat/', '/app/lib.js', '/app/navigation.js', '/app/desktop-bridge.js', '/app/icons.js',
  '/app/chat/main.js', '/app/chat/window.css', '/app/chat/chat.js', '/app/chat/chat.css',
  '/app/chat/stories.js', '/app/chat/stories.css', '/app/chat/client.js', '/app/chat/dialog.js',
  '/app/chat/companion.js', '/app/chat/companion.css', '/app/life/portrait.webp',
  '/vendor/preact/dist/preact.module.js', '/vendor/preact/hooks/dist/hooks.module.js',
  '/vendor/htm/dist/htm.module.js', '/vendor/htm/preact/index.module.js',
]);

export const lifeMediaPath = (url: string) => '/api/life/media/' + hash(url);

export function limitedHistory(history: { messages: LifeMessage[]; stories: LifeStory[] }) {
  const copy = (m: LifeMessage) => ({ ...m, media: m.media.map(item => ({ ...item, url: lifeMediaPath(item.url) })) });
  return {
    messages: history.messages.map(copy),
    stories: history.stories.map(story => ({ ...story, entries: story.entries.map(copy) })),
  };
}

export function connectPage(failed: boolean, language?: string) {
  const text = (en: string, zh: string) => language === 'zh' ? zh : language === 'en' ? en : ui(en, zh);
  return `<!doctype html>
<html lang="${text('en', 'zh-CN')}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${text('Connect to private chat', '连接私聊')} · Qiuyue OS</title>
<link rel="stylesheet" href="/app/tokens.css">
<link rel="stylesheet" href="/app/style.css">
<link rel="stylesheet" href="/app/login.css"><link rel="icon" href="/app/favicon.svg"></head>
<body class="login-page life-connect"><main class="login-main"><section class="login-panel">
<div class="brand"><span class="brand-moon" aria-hidden="true"></span> Qiuyue OS</div>
<h1>${text('Connect to private chat', '连接私聊')}</h1>
<p class="login-intro">${text('Get a one-time code from Apps → Apps & accounts → Local Chat → Link browser on your trusted device.', '在自己的管理工作台打开「应用 → 应用与账号 → 本地对话 → 浏览器配对」，获取一次性连接码。')}</p>
<form action="/chat/connect" method="post" class="login-form">
<label for="pair-code">${text('One-time code', '一次性连接码')}</label>
<input name="code" type="password" id="pair-code" required maxlength="64" autocomplete="one-time-code" spellcheck="false" autocapitalize="none">
${failed ? `<p class="login-error" role="alert">${text('Invalid or expired code. Generate a new code in the workbench.', '连接码无效或已过期，请在工作台重新生成。')}</p>` : ''}
<button class="primary login-submit">${text('Connect', '连接')} <span aria-hidden="true">→</span></button>
</form></section></main></body></html>`;
}
