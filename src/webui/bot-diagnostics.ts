import type { AppSetupIdentity, AppSetupProbe, AppSetupRequest } from '../app-sdk.js';

const testText = 'Qiuyue OS · Connection test / 连接测试';

/** A draft can supply only values consumed by the reviewed protocol. Neither
 * the browser nor installed App metadata can select the destination. */
export function setupRequest(origin: string): AppSetupRequest {
  return async (path, { authorization, body, signal } = {}) => {
    const url = new URL(path, origin);
    if (url.origin !== origin || url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid setup origin');
    const deadline = AbortSignal.timeout(10_000);
    return fetch(url.href, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(authorization ? { Authorization: authorization } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      redirect: 'error',
    });
  };
}

async function identify(probe: AppSetupProbe, token: string): Promise<AppSetupIdentity> {
  try {
    return await probe.identify(token, setupRequest(probe.origin));
  } catch {
    // Transport errors can contain a whole URL including the token.
    return { auth: 'unknown' };
  }
}

export async function diagnoseBot(probe: AppSetupProbe, token: string, options: Record<string, unknown>) {
  const identity = await identify(probe, token);
  try {
    const status = await probe.diagnostics?.(identity, token, options, setupRequest(probe.origin));
    return { ...status, ...identity };
  } catch { return identity; }
}

export async function sendBotTest(
  probe: AppSetupProbe, token: string, accountId: string, targetId: string, paused: () => boolean,
) {
  if (!probe.target.test(targetId)) return { outcome: 'failed', code: 'invalid_target' };
  if (paused()) return { outcome: 'failed', code: 'paused' };
  const identity = await identify(probe, token);
  if (identity.auth !== 'valid') return { outcome: 'failed', code: 'auth_' + identity.auth };
  if (identity.accountId !== accountId) return { outcome: 'failed', code: 'account_mismatch' };
  if (paused()) return { outcome: 'failed', code: 'paused' };
  try {
    return await probe.testMessage(token, targetId, testText, setupRequest(probe.origin));
  } catch { return { outcome: 'unknown', code: 'unconfirmed' }; }
}
