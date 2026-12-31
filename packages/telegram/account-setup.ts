import type { AppSetupProbe } from '@qiuyue-os/app-sdk';

export const probe: AppSetupProbe = {
  id: 'telegram',
  origin: 'https://api.telegram.org',
  target: /^-?[1-9]\d{0,19}$/,
  async identify(token, request) {
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) return { auth: 'invalid' };
    const response = await request('/bot' + token + '/getMe');
    if (response.status === 401) return { auth: 'invalid' };
    if (response.status !== 200) return { auth: 'unknown' };
    const data = await response.json();
    if (data?.ok === false && data.error_code === 401) return { auth: 'invalid' };
    const me = data?.ok === true ? data.result : null;
    const accountId = positiveId(me?.id);
    if (!accountId || me.is_bot === false) return { auth: 'unknown' };
    const username = typeof me.username === 'string' && !me.username.includes(token) ? me.username : undefined;
    const privacy = me.can_read_all_group_messages;
    return { auth: 'valid', accountId, username, groupPrivacy: privacy === true ? 'off' : privacy === false ? 'on' : 'unknown' };
  },
  async diagnostics() { return { groupPrivacy: 'unknown' }; },
  async testMessage(token, target, text, request) {
    const response = await request('/bot' + token + '/sendMessage', { body: { chat_id: target, text } });
    if (response.status >= 400 && response.status < 500 && response.status !== 408) return { outcome: 'failed', code: 'rejected' };
    if (response.ok) {
      const data = await response.json();
      if (data?.ok === false && data.error_code >= 400 && data.error_code < 500 && data.error_code !== 408) {
        return { outcome: 'failed', code: 'rejected' };
      }
      const messageId = positiveId(data?.ok === true && data.result?.message_id);
      if (messageId) return { outcome: 'success', messageId };
    }
    return { outcome: 'unknown', code: 'unconfirmed' };
  },
};

function positiveId(id: unknown) {
  if ((typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d{0,20}$/.test(String(id))) return String(id);
}
