import { DEEPSEEK, signIn } from '../../deepseek-store.js';
import { CHATGPT, credentialReady } from '../../oauth-store.js';
import { piAccount } from '../../pi-accounts.js';
import { CredentialConflictError } from '../../credentials.js';
import { existsSync } from 'node:fs';
import { LOCAL_NO_AUTH, localModelBaseUrl } from '../../model-config.js';
import { errorText } from '../../domain.js';
import type { AppReloadResult } from '../../app-manager.js';
import { ensureLocalChatSetup, initializeInstallation } from '../../init.js';
import { ConflictError, hash } from '../files.js';
import { allowsSetupEnvironment } from '../providers.js';
import type { Routes } from './registry.js';
import { HttpError, isPlainObject } from './http.js';
import type { Services } from './context.js';
import type { registerCredentials } from './credentials.js';
import { requireModelSource, requirePiModel } from './model-bindings.js';

type OnboardingContext = Pick<Services, 'files' | 'providers' | 'invalidate' | 'callDaemon' | 'probeDaemon'> & {
  secrets: ReturnType<typeof registerCredentials>['secrets'];
};

export function registerOnboarding(routes: Routes, ctx: OnboardingContext) {
  routes.on('POST', '/api/onboarding/model', async ({ body }) => {
    if (!existsSync(ctx.files.configPath)) {
      throw new HttpError(409, 'config.json does not exist yet. Initialize starter files first.');
    }
    if (!isPlainObject(body) || !isPlainObject(body.model)) {
      throw new HttpError(400, 'model configuration object is required.');
    }
    const baseHash = typeof body.hash === 'string' && body.hash.trim() ? body.hash.trim() : undefined;
    if (!baseHash) {
      throw new HttpError(400, 'Reload the configuration before saving.');
    }
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    const secretRevision = typeof body.secretRevision === 'string' && body.secretRevision.trim()
      ? body.secretRevision.trim()
      : undefined;
    if (!secretRevision) throw new CredentialConflictError('Reload the credential list before saving.');

    const environment = body.useEnvironment === true;
    if (environment && (apiKey || !await allowsSetupEnvironment(body.model))) {
      throw new ConflictError('Choose the matching built-in provider to use this environment key.');
    }
    // 1. Validate config version and full candidate config BEFORE touching either file.
    ctx.files.guardConfig(baseHash);
    const raw = ctx.files.raw();
    const model = body.model.apiKeyEnv === LOCAL_NO_AUTH && typeof body.model.baseUrl === 'string'
      ? { ...body.model, baseUrl: localModelBaseUrl(body.model.baseUrl) } : body.model;
    const nextRaw = { ...raw, model };
    const validated = ctx.files.check(nextRaw);

    // 2. Always load & validate credentials.json BEFORE writing config.json — even on the
    // blank-key reuse path — so corrupt credentials, stale revisions, disabled keys, or
    // mismatched custom-endpoint bindings fail cleanly without mutating config.json (R02/R05).
    const creds = ctx.files.credentials();
    const keyName = validated.model.apiKeyEnv;
    if (secretRevision !== creds.revision) {
      throw new CredentialConflictError('Credentials changed since this page loaded. Reload before saving.');
    }
    if (keyName === LOCAL_NO_AUTH) {
      if (apiKey) throw new HttpError(400, 'Leave the API key empty for a keyless endpoint.');
    } else if (keyName === DEEPSEEK) {
      if (body.apiKey !== undefined) throw new HttpError(400, 'Leave the API key out for DeepSeek login.');
      if (!credentialReady(keyName, creds.get)) throw signIn();
    } else if (piAccount(keyName)) {
      if (body.apiKey !== undefined) throw new HttpError(400, 'Omit the API key for account sign-in. / 账号登录时请勿提供 API 密钥。');
      requirePiModel(creds, validated.model);
    } else if (keyName === CHATGPT) {
      if (apiKey || !credentialReady(keyName, creds.get)) throw new HttpError(400, 'Sign in with ChatGPT and leave the API key empty.');
    } else if (apiKey) {
      const existingEntry = creds.list([keyName]).find(entry => entry.name === keyName);
      if (existingEntry?.source === 'environment') {
        throw new HttpError(400, `${keyName} is managed by the external environment; change it there and restart.`);
      }
      if (/[\r\n\0]/.test(apiKey)) {
        throw new HttpError(400, 'A credential must be a non-empty single line.');
      }
    } else {
      if (!creds.get(keyName)) {
        throw new HttpError(400, `${keyName} is not set. Enter an API key before saving.`);
      }
      requireModelSource(ctx, creds, validated.model, secretRevision, undefined, environment);
    }

    ctx.files.saveConfig(nextRaw, baseHash);
    if (apiKey) {
      const writtenHash = hash(ctx.files.configText());
      try {
        creds.set(keyName, apiKey, secretRevision);
      } catch (err) {
        // Only roll back config.json if no concurrent session modified it after our write.
        try { ctx.files.saveConfig(raw, writtenHash); } catch { /* preserve concurrent update */ }
        throw err;
      }
    }
    ctx.invalidate();
    const savedText = ctx.files.configText();
    return {
      config: {
        text: savedText,
        hash: hash(savedText),
        raw: nextRaw,
      },
      secrets: ctx.secrets(),
    };
  });
  routes.on('POST', '/api/onboarding/init', async ({ body }) => {
    if (existsSync(ctx.files.configPath)) {
      throw new HttpError(409, 'config.json already exists.');
    }
    const rawLang = isPlainObject(body) && body.lang !== undefined ? body.lang : 'en';
    if (rawLang !== 'en' && rawLang !== 'zh') {
      throw new HttpError(400, 'lang must be "en" or "zh".');
    }
    const rawName = isPlainObject(body) && typeof body.name === 'string' && body.name.trim()
      ? body.name.trim()
      : undefined;
    const installLocalChat = !(isPlainObject(body) && body.installLocalChat === false);
    const result = await initializeInstallation({
      configPath: ctx.files.configPath,
      lang: rawLang,
      ...(rawName !== undefined ? { name: rawName } : {}),
      installLocalChat,
    });
    ctx.invalidate();
    return result;
  });
  routes.on('POST', '/api/onboarding/local-chat', async ({ body }) => {
    if (!existsSync(ctx.files.configPath)) {
      throw new HttpError(409, 'config.json does not exist yet. Initialize starter files first.');
    }
    const baseHash = isPlainObject(body) && typeof body.hash === 'string' ? body.hash : undefined;
    const result = await ensureLocalChatSetup({
      configPath: ctx.files.configPath,
      ...(baseHash !== undefined ? { hash: baseHash } : {}),
    });
    ctx.invalidate();
    const { running: daemonRunning } = await ctx.probeDaemon();
    let reload: AppReloadResult | null = null;
    let reloadError: string | null = null;
    if (daemonRunning) {
      try {
        reload = await ctx.callDaemon({ args: ['apps', 'reload', result.instanceId] }) as AppReloadResult;
      } catch (err) {
        reloadError = errorText(err);
      }
    }
    return { ...result, daemonRunning, reload, reloadError };
  });
}
