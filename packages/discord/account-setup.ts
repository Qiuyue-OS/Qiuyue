import type { AppSetupProbe } from '@qiuyue-os/app-sdk';

/** Bundled separately from the runtime entry point. No saved configuration. */
export const probe: AppSetupProbe = {
  id: 'discord',
  origin: 'https://discord.com',
  target: /^[1-9]\d{0,20}$/,
  validOptions: ({ intents }) => intents === undefined || (typeof intents === 'number' && Number.isInteger(intents) && intents >= 0 && intents <= 131071),
  async identify(token, request) {
    if (!token || /\s/.test(token)) return { auth: 'invalid' };
    const response = await request('/api/v10/users/@me', { authorization: 'Bot ' + token });
    if (response.status === 401) return { auth: 'invalid' };
    if (response.status !== 200) return { auth: 'unknown' };
    const me = await response.json();
    const accountId = snowflake(me?.id);
    if (!accountId || me?.bot === false) return { auth: 'unknown' };
    const username = typeof me.username === 'string' && !me.username.includes(token) ? me.username : undefined;
    return { auth: 'valid', accountId, username };
  },
  async diagnostics(identity, token, options, request) {
    const requested = Boolean((Number(options.intents ?? 65025) & (1 << 15)));
    let messageContent = 'unknown';
    if (identity.auth === 'valid') {
      const response = await request('/api/v10/applications/@me', { authorization: 'Bot ' + token }).catch(() => undefined);
      if (response?.status === 200) {
        // https://docs.discord.com/developers/resources/application#application-object-application-flags
        const app = await response.json().catch(() => undefined);
        const flags = typeof app?.flags_new === 'string' && /^\d+$/.test(app.flags_new)
          ? BigInt(app.flags_new)
          : Number.isSafeInteger(app?.flags) && app.flags >= 0 ? BigInt(app.flags) : undefined;
        if (flags !== undefined) {
          messageContent = flags & (1n << 18n) ? 'granted' : flags & (1n << 19n) ? 'limited' : 'off';
        }
      }
    }
    return { requested, messageContent };
  },
  async testMessage(token, target, text, request) {
    const response = await request('/api/v10/channels/' + target + '/messages', { authorization: 'Bot ' + token, body: { content: text } });
    if (response.status >= 400 && response.status < 500 && response.status !== 408) return { outcome: 'failed', code: 'rejected' };
    if (response.ok) {
      const messageId = snowflake((await response.json())?.id);
      if (messageId) return { outcome: 'success', messageId };
    }
    return { outcome: 'unknown', code: 'unconfirmed' };
  },
};

function snowflake(id: unknown) {
  if ((typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d{0,20}$/.test(String(id))) return String(id);
}
