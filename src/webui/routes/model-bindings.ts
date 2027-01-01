import { DEEPSEEK, DeepSeekError } from '../../deepseek-store.js';
import { CHATGPT, oauthFile } from '../../oauth-store.js';
import { piAccount } from '../../pi-accounts.js';
import { piStatus } from '../../pi-login.js';
import { CredentialConflictError, type Credentials } from '../../credentials.js';
import { LOCAL_NO_AUTH, type ModelConfig } from '../../model-config.js';
import { ConflictError } from '../files.js';
import type { ModelTarget } from '../providers.js';
import type { Services } from './context.js';

export const bindingConflict = 'Saved model endpoint or credential binding changed. Reload or enter the API key for this endpoint.';
export const accountSource = (name: string) => name === DEEPSEEK || name === CHATGPT || !!piAccount(name);

export function requirePiModel(credentials: Credentials, model: ModelConfig) {
  const account = piAccount(model.apiKeyEnv);
  if (!account) return;
  const { provider, label } = account;
  const state = piStatus(oauthFile(credentials.paths.file), provider);
  if (state.status !== 'signed_in') throw new Error(`Sign in with ${label} first. / 请先登录 ${label}。`);
  if (model.provider !== provider || !state.models.some(item => item.id === model.id)) {
    throw new Error(`Choose a model available to your ${label} account. / 请选择该 ${label} 账号可用的模型。`);
  }
}
export class ModelRevisionConflict extends CredentialConflictError {
  constructor(readonly revision: string) { super('Credentials changed since this page loaded. Reload before continuing.'); }
}
export function requireRevision(credentials: Credentials, revision: unknown) {
  if (revision !== credentials.revision) throw new ModelRevisionConflict(credentials.revision);
}
export function modelConflictCode(error: unknown) {
  if (error instanceof CredentialConflictError) return 'secret_revision_mismatch';
  if (error instanceof DeepSeekError) return 'session_changed';
  if (error instanceof ConflictError && error.message === bindingConflict) return 'credential_binding_mismatch';
  return 'config_changed';
}

export function requireModelSource(ctx: Pick<Services, 'files' | 'providers'>, credentials: Credentials, target: ModelTarget, revision: unknown, listingId?: string, setupEnvironment = false) {
  if (target.apiKeyEnv === LOCAL_NO_AUTH) return;
  if (accountSource(target.apiKeyEnv) || credentials.get(target.apiKeyEnv)) requireRevision(credentials, revision);
  if (accountSource(target.apiKeyEnv)) return;
  const raw = ctx.files.raw();
  if (setupEnvironment && !ctx.providers().hasSavedKey(raw, target.apiKeyEnv)) return;
  if (!ctx.providers().hasBinding(raw, target, { listingId })) throw new ConflictError(bindingConflict);
}
