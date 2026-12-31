export type AppLabel = { en: string; zh: string };

/** Static, inert text used by the management shell even when an App is stopped. */
export interface AppManagement {
  nameZh?: string;
  descriptionZh?: string;
  /** Compact App name and tool names, in English and Chinese respectively. */
  label?: AppLabel;
  operations?: Readonly<Record<string, AppLabel>>;
  /** Addresses a settings field by its dotted path, omitting array indices. */
  fieldsZh?: Readonly<Record<string, { title: string; description?: string }>>;
  serviceHint?: AppLabel;
  account?: {
    placeholder: AppLabel;
    help: AppLabel;
    invalidError: AppLabel;
    secretPlaceholder?: AppLabel;
  };
}

/** A reviewed, pre-instance setup protocol. The host supplies HTTP with a
 * fixed HTTPS origin, deadline and redirects disabled. No saved credentials. */
export type AppSetupRequest = (path: string, options?: { authorization?: string; body?: object; signal?: AbortSignal }) => Promise<Response>;

export type AppSetupIdentity =
  | { auth: 'invalid' | 'unknown' }
  | { auth: 'valid'; accountId: string; username?: string; [key: string]: unknown };

export interface AppSetupProbe {
  readonly id: string;
  readonly origin: string;
  readonly target: RegExp;
  validOptions?(options: Record<string, unknown>): boolean;
  identify(token: string, request: AppSetupRequest): Promise<AppSetupIdentity>;
  diagnostics?(identity: AppSetupIdentity, token: string, options: Record<string, unknown>, request: AppSetupRequest):
    Promise<Record<string, string | boolean>>;
  testMessage(token: string, target: string, text: string, request: AppSetupRequest):
    Promise<{ outcome: 'success'; messageId: string } | { outcome: 'failed'; code: 'rejected' } | { outcome: 'unknown'; code: 'unconfirmed' }>;
}

export interface AppSetupScan {
  readonly id: string;
  readonly origin: string;
  readonly instancePrefix: string;
  readonly lifetimeMs: number;
  settings(accountId: string): { tokenEnv: string; settings: Record<string, unknown> };
  create(request: AppSetupRequest, signal: AbortSignal): {
    begin(): Promise<string>;
    poll(): Promise<{ state: 'waiting'; delayMs: number } | { state: 'refresh' } | { state: 'ready'; accountId: string; secret: string }>;
    dispose(): void;
  };
}

function validText(s: unknown, max = 200): boolean {
  return typeof s === 'string' && !!s.trim() && s.length <= max && !/[\0-\x1f\x7f]/.test(s);
}

export function isAppLabel(value: unknown, max?: number): value is AppLabel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const text = value as Record<string, unknown>;
  return Object.keys(text).every(key => key === 'en' || key === 'zh')
    && validText(text.en, max) && validText(text.zh, max);
}

export function validateManagement(value: unknown): AppManagement {
  const fail = (field: string): never => { throw new Error('Invalid management.' + field + ' in App manifest.'); };
  function fields(raw: unknown, field: string, allowed?: string[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(field);
    const keys = Object.keys(raw);
    if (keys.length > 512 || keys.some(key => allowed ? !allowed.includes(key)
      : !/^[A-Za-z0-9_.-]{1,128}$/.test(key) || key.split('.').some(k => ['__proto__', 'prototype', 'constructor'].includes(k)))) fail(field);
    return raw as Record<string, unknown>;
  }
  const pair = (v: unknown, key: string, max?: number) => {
    if (!isAppLabel(v, max)) fail(key);
  };
  const m = fields(value, 'fields', ['label', 'nameZh', 'descriptionZh', 'account', 'operations', 'fieldsZh', 'serviceHint']);
  if (m.nameZh !== undefined && !validText(m.nameZh)) fail('nameZh');
  if (m.descriptionZh !== undefined && !validText(m.descriptionZh, 2000)) fail('descriptionZh');
  if (m.label !== undefined) pair(m.label, 'label');
  if (m.serviceHint !== undefined) pair(m.serviceHint, 'serviceHint', 1000);
  if (m.account !== undefined) {
    const a = fields(m.account, 'account', ['placeholder', 'help', 'invalidError', 'secretPlaceholder']);
    for (const key of ['placeholder', 'help', 'invalidError']) pair(a[key], 'account.' + key, 1000);
    if (a.secretPlaceholder !== undefined) pair(a.secretPlaceholder, 'account.secretPlaceholder');
  }
  if (m.operations !== undefined) {
    for (const [key, words] of Object.entries(fields(m.operations, 'operations'))) pair(words, 'operations.' + key);
  }
  if (m.fieldsZh !== undefined) {
    for (const [key, words] of Object.entries(fields(m.fieldsZh, 'fieldsZh'))) {
      const entry = fields(words, 'fieldsZh.' + key, ['title', 'description']);
      if (!validText(entry.title) || (entry.description !== undefined && entry.description !== ''
        && !validText(entry.description, 2000))) fail('fieldsZh.' + key);
    }
  }
  return value as AppManagement;
}
