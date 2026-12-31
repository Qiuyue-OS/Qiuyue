import { welcomeState } from '../life/cards.js';
import type { Config } from '../../config.js';
import { appInstanceBinding } from '../../app-manager.js';
import { ui } from '../../ui-language.js';
import type { LifeReader } from '../reader.js';
import { lifeActivity, lifePhase, primaryChat } from '../life/preview.js';
import { DEFAULT_TIME_ZONE } from '../../record-format.js';
import { type LifeAccess, lifeCookie, limitedHistory, type LifeSession } from '../life/access.js';
import type { Routes } from './registry.js';
import { HttpError, send, isPlainObject } from './http.js';
import { type Services, identityName } from './context.js';
import type { LocalChat } from './local-chat.js';
import type { PersonaHelpers } from './persona.js';

type LifeContext = Pick<Services, 'reader' | 'current' | 'mirror' | 'assertBoundProfile'> & {
  lifeAccess: LifeAccess;
  lifeView(includeHistory: boolean, session?: LifeSession): {
    target: ReturnType<typeof primaryChat>; revision: string; viewKey: string;
    config?: Config; raw: Record<string, any>; scope?: string; drawing: boolean;
    history: ReturnType<LifeReader['lifeSnapshot']>['history'];
  };
  visibleMedia(session: LifeSession, path: string): string;
  persona: PersonaHelpers;
  chat: LocalChat;
};

export function registerLife(routes: Routes, ctx: LifeContext) {
  const { privateValues, avatarUrl } = ctx.persona;
  const { sendLocalChat } = ctx.chat;
  routes.lifeMedia('/api/life/media/:id', /^\/api\/life\/media\/[0-9a-f]{64}$/, ctx.visibleMedia);
  routes.direct('POST', '/api/life/logout', ({ session, response }) => {
    if (!session) throw new HttpError(404, 'Unknown API.');
    ctx.lifeAccess.revoke(session.id);
    return send(response, 200, '{"ok":true}', 'application/json', {
      'Set-Cookie': `${lifeCookie}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    });
  }, 'life');

  routes.on('GET', '/api/life-access', () => ctx.lifeAccess.status(ctx.lifeView(false).scope));
  routes.on('POST', '/api/life-access/issue', ({ body }) => {
    const { scope } = ctx.lifeView(false);
    if (!scope) throw new HttpError(409, ui('Set up local chat first.', '请先启用本地对话。'));
    if (typeof body?.label !== 'string' || !body.label.trim() || body.label.length > 60) {
      throw new HttpError(400, ui('Enter a device name.', '请填写设备名称。'));
    }
    return ctx.lifeAccess.issue(scope, body.label.trim());
  });
  routes.on('POST', '/api/life-access/revoke', ({ body }) => {
    if (typeof body?.id !== 'string') throw new HttpError(400, 'Missing device.');
    ctx.lifeAccess.revoke(body.id);
    return { ok: true };
  });
  // Check the grant after reading the request body. A pairing may have
  // been revoked or the active conversation replaced during an upload.
  const requireChat = (body: unknown, session?: LifeSession) => {
    const { target, revision, config } = ctx.lifeView(false, session);
    if (!config || !target || !isPlainObject(body) || body.revision !== revision) {
      throw new HttpError(409, 'The conversation changed. Refresh before sending. / 对话已变化，请刷新后再发送。');
    }
    return { ...target, binding: appInstanceBinding(config, target.instanceId) };
  };
  routes.on('GET', '/api/life', ({ session, url }) => {
    const { target, revision, viewKey, config, raw, history, drawing } = ctx.lifeView(true, session);
    if (!session && url.searchParams.get('alerts') === '1') {
      // The workbench only needs a baseline and new message IDs for notifications.
      return { viewKey, configured: Boolean(target), operator: true,
        messages: history.messages.map(({ id, at, from }) => ({ id, at, from })) };
    }
    const snapshot = ctx.mirror().snapshot();
    return {
      revision, viewKey, name: identityName(config, raw),
      lang: config?.uiLanguage ?? (raw.uiLanguage === 'zh' ? 'zh' : 'en'),
      phase: lifePhase(snapshot),
      activity: lifeActivity(snapshot, drawing),
      configured: Boolean(target),
      operator: !session,
      ...(session ? limitedHistory(history) : history),
    };
  }, { access: 'life', startup: true });
  routes.on('GET', '/api/life/welcome', () => {
    ctx.assertBoundProfile();
    const current = ctx.current();
    const { config, raw } = current;
    const target = primaryChat(config);
    const now = Date.now();
    const firstEncounter = Boolean(target && ctx.reader().firstEncounter(target, now));
    return {
      ...welcomeState(now, config?.timeZone ?? DEFAULT_TIME_ZONE, identityName(config, raw),
        firstEncounter ? config?.persona ?? '' : '', privateValues(current)),
      configured: !!target, firstEncounter, avatarUrl: avatarUrl(), phase: lifePhase(ctx.mirror().snapshot()),
    };
  });
  routes.on('GET', '/api/life/away-summary', ({ url }) => {
    ctx.assertBoundProfile();
    const value = url.searchParams.get('since');
    if (value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new HttpError(400, 'Expected since in Unix milliseconds.');
    }
    const current = ctx.current();
    return ctx.reader().lifeCard({ kind: 'away', target: primaryChat(current.config),
      since: value === null ? undefined : Number(value) }, privateValues(current));
  });
  routes.on('GET', '/api/life/share-card', ({ url }) => {
    ctx.assertBoundProfile();
    const kind = url.searchParams.get('kind');
    if (kind === 'week') return ctx.reader().lifeCard({ kind }, privateValues());
    const id = url.searchParams.get('id');
    if (kind !== 'diary' || !id) throw new HttpError(400, 'Expected kind=week or kind=diary with an id.');
    const card = ctx.reader().lifeCard({ kind, id }, privateValues());
    if (!card) throw new HttpError(404, 'Diary unavailable for sharing.');
    return card;
  });
  routes.on('POST', '/api/life/uploads', ({ body, session }) => {
    const { instanceId } = requireChat(body, session);
    if (session && session.uploads.size >= 16) throw new HttpError(429, 'Too many pending images.');
    const staged = ctx.chat.stage(instanceId, body);
    session?.uploads.set(staged.token, { revision: body.revision, expires: Date.now() + 600_000 });
    return staged;
  }, { access: 'life' });
  routes.on('POST', '/api/life/messages', async ({ body, url, session }) => {
    const { instanceId, roomId, senderId, binding } = requireChat(body, session);
    if (Object.keys(body).some(key => !['text', 'revision', 'uploadTokens'].includes(key))) {
      throw new HttpError(400, 'Unexpected private message field.');
    }
    if (session && body.uploadTokens !== undefined) {
      if (!Array.isArray(body.uploadTokens) || body.uploadTokens.some((token: string) =>
        session.uploads.get(token)?.revision !== body.revision)) throw new HttpError(403, 'Invalid image claim.');
      for (const token of body.uploadTokens) session.uploads.delete(token);
    }
    const result = await sendLocalChat({
      url, params: [instanceId],
      body: { text: body.text, uploadTokens: body.uploadTokens, roomId, senderId, roomType: 'private' },
    }, binding);
    if (!isPlainObject(result) || result.ok !== true || typeof result.messageId !== 'string') {
      throw new HttpError(502, 'Message delivery unconfirmed. / 暂时无法确认消息是否送达。');
    }
    return { messageId: result.messageId };
  }, { access: 'life' });
}
