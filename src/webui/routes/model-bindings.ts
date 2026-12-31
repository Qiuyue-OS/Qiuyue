import { DEEPSEEK, DeepSeekError } from '../../deepseek-store.js';
import { CHATGPT } from '../../oauth-store.js';
import { CredentialConflictError, type Credentials } from '../../credentials.js';
import { LOCAL_NO_AUTH } from '../../model-config.js';
import { ConflictError } from '../files.js';
import type { ModelTarget } from '../providers.js';
import type { Services } from './context.js';

export const bindingConflict = 'Saved model endpoint or credential binding changed. Reload or enter the API key for this endpoint.';
export const accountSource = (name: string) => name === DEEPSEEK || name === CHATGPT;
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
