import { createDecipheriv, randomBytes, randomFillSync } from 'node:crypto';
import type { AppSetupScan } from '@qiuyue-os/app-sdk';

// Independent Node implementation of Tencent's Onboard wire protocol.
// Reference: tencent-connect/qqbot-agent-sdk (MIT, Copyright (c) 2025 walli)
// https://github.com/tencent-connect/qqbot-agent-sdk/blob/6163b5dc979a2f12379b1916805009075008c3c3/src/qqbot_agent_sdk/onboard.py
const host = 'https://q.qq.com';

function openSecret(value: unknown, key: Buffer) {
  if (typeof value !== 'string') throw new Error('Invalid credential');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length <= 28 || bytes.toString('base64') !== value) throw new Error('Invalid credential');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(-16));
  const plain = decipher.update(bytes.subarray(12, -16));
  try {
    decipher.final(); // AES-GCM emits no trailing plaintext. Authenticate before reading any of it.
    const secret = new TextDecoder('utf-8', { fatal: true }).decode(plain);
    if (!secret.trim() || /[\0\r\n]/.test(secret)) throw new Error('Invalid credential');
    return secret;
  } finally {
    plain.fill(0);
  }
}

export const scan: AppSetupScan = {
  id: 'qq-bot',
  origin: host,
  lifetimeMs: 300_000,
  instancePrefix: 'qqbot',
  settings: accountId => ({ tokenEnv: 'QQ_BOT_SECRET_' + accountId, settings: { authMode: 'oauth2', receive: 'websocket' } }),
  create(request, signal) {
    const key = randomBytes(32);
    let task: string | undefined;
    async function exchange(method: 'create_bind_task' | 'poll_bind_result', body: object) {
      let response: Response;
      try {
        response = await request('/lite/' + method, { body, signal });
      } catch {
        // Only polls may ride out a transient network interruption.
        if (method === 'poll_bind_result' && !signal.aborted) return { status: 1 };
        throw new Error('QR request failed');
      }
      if (response.status !== 200) throw new Error('QR request failed');
      const result = await response.json();
      if (result?.retcode !== 0 || !result.data || typeof result.data !== 'object') throw new Error('Invalid QR response');
      return result.data;
    }
    return {
      async begin() {
        if (task) randomFillSync(key);
        const { task_id: id } = await exchange('create_bind_task', { key: key.toString('base64') });
        signal.throwIfAborted();
        if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid QR task');
        task = id;
        return host + '/qqbot/openclaw/connect.html?task_id=' + encodeURIComponent(id) + '&source=&_wv=2';
      },
      async poll() {
        const data = await exchange('poll_bind_result', { task_id: task });
        signal.throwIfAborted();
        switch (data.status) {
          case 0:
          case 1: return { state: 'waiting', delayMs: 2000 };
          case 3: return { state: 'refresh' };
          case 2: {
            const id = data.bot_appid;
            if (!(typeof id === 'string' || Number.isSafeInteger(id)) || !/^\d{5,20}$/.test(String(id))) {
              throw new Error('Invalid account');
            }
            return { state: 'ready', accountId: String(id), secret: openSecret(data.bot_encrypt_secret, key) };
          }
          default: throw new Error('Invalid QR status');
        }
      },
      dispose() { key.fill(0); },
    };
  },
};
