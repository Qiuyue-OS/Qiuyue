// Operator-only setup probes. They use just the pasted token and fixed official origins,
// never App code, saved credentials or an instance's configurable endpoints.
type Platform = 'discord' | 'telegram';
type Identity =
  | { auth: 'invalid' | 'unknown' }
  | { auth: 'valid'; accountId: string; username?: string; groupPrivacy?: 'on' | 'off' | 'unknown' };

const discord = 'https://discord.com/api/v10';
const telegram = 'https://api.telegram.org/bot';
const testText = 'Qiuyue OS · Connection test / 连接测试';

async function call(platform: Platform, token: string, path: string, body?: object) {
  const isDiscord = platform === 'discord';
  return fetch((isDiscord ? discord : telegram + token) + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(isDiscord ? { Authorization: 'Bot ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
}

function numericId(value: unknown) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return;
  if (/^[1-9]\d{0,20}$/.test(String(value))) return String(value);
}

async function identify(platform: Platform, token: string): Promise<Identity> {
  const isTelegram = platform === 'telegram';
  if (!token || /\s/.test(token) || (isTelegram && !/^\d+:[A-Za-z0-9_-]+$/.test(token))) return { auth: 'invalid' };
  try {
    const response = await call(platform, token, isTelegram ? '/getMe' : '/users/@me');
    if (response.status === 401) return { auth: 'invalid' };
    if (response.status !== 200) return { auth: 'unknown' };
    const data = await response.json();
    if (isTelegram && data?.ok === false && data.error_code === 401) return { auth: 'invalid' };
    const me = isTelegram ? (data?.ok === true ? data.result : null) : data;
    const accountId = numericId(me?.id);
    if (!accountId || me.bot === false || me.is_bot === false) return { auth: 'unknown' };
    const username = typeof me.username === 'string' && !me.username.includes(token) ? me.username : undefined;
    const privacy = me.can_read_all_group_messages;
    return {
      auth: 'valid', accountId, username,
      ...(isTelegram ? { groupPrivacy: privacy === true ? 'off' : privacy === false ? 'on' : 'unknown' } : {}),
    };
  } catch {
    // Telegram transport errors can contain the whole bot URL.
    return { auth: 'unknown' };
  }
}

async function messageContent(token: string) {
  try {
    const response = await call('discord', token, '/applications/@me');
    if (response.status !== 200) return 'unknown';
    const app = await response.json();
    // https://docs.discord.com/developers/resources/application#application-object-application-flags
    const flags = typeof app?.flags_new === 'string' && /^\d+$/.test(app.flags_new)
      ? BigInt(app.flags_new)
      : Number.isSafeInteger(app?.flags) && app.flags >= 0 ? BigInt(app.flags) : undefined;
    if (flags === undefined) return 'unknown';
    if (flags & (1n << 18n)) return 'granted';
    if (flags & (1n << 19n)) return 'limited';
    return 'off';
  } catch {
    return 'unknown';
  }
}

export async function diagnoseBot(platform: Platform, token: string, intents = 65025) {
  const identity = await identify(platform, token);
  if (platform === 'telegram') return { groupPrivacy: 'unknown', ...identity };
  return {
    ...identity,
    requested: Boolean(intents & (1 << 15)),
    messageContent: identity.auth === 'valid' ? await messageContent(token) : 'unknown',
  };
}

export async function sendBotTest(
  platform: Platform, token: string, accountId: string, targetId: string, paused: () => boolean,
) {
  const isTelegram = platform === 'telegram';
  const targetPattern = isTelegram ? /^-?[1-9]\d{0,19}$/ : /^[1-9]\d{0,20}$/;
  if (!targetPattern.test(targetId)) return { outcome: 'failed', code: 'invalid_target' };
  if (paused()) return { outcome: 'failed', code: 'paused' };
  const identity = await identify(platform, token);
  if (identity.auth !== 'valid') return { outcome: 'failed', code: 'auth_' + identity.auth };
  if (identity.accountId !== accountId) return { outcome: 'failed', code: 'account_mismatch' };
  if (paused()) return { outcome: 'failed', code: 'paused' };
  try {
    const response = isTelegram
      ? await call(platform, token, '/sendMessage', { chat_id: targetId, text: testText })
      : await call(platform, token, '/channels/' + targetId + '/messages', { content: testText });
    if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      return { outcome: 'failed', code: 'rejected' };
    }
    if (response.ok) {
      const data = await response.json();
      if (isTelegram && data?.ok === false && data.error_code >= 400 && data.error_code < 500 && data.error_code !== 408) {
        return { outcome: 'failed', code: 'rejected' };
      }
      const messageId = numericId(isTelegram ? (data?.ok === true && data.result?.message_id) : data?.id);
      if (messageId) return { outcome: 'success', messageId };
    }
  } catch { /* The message may already have arrived. Never replay an ambiguous send (ADR-0008). */ }
  return { outcome: 'unknown', code: 'unconfirmed' };
}
