import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { webuiSettings } from '../config.js';
import { credentialPaths } from '../credentials.js';
import { checkKeyFileLocation, readHeader, verifyVaultKeyFile } from '../vault.js';
import { vaultKeyFile } from '../vault-key-file.js';
import { oauthFile, readOAuth } from '../oauth-store.js';
import { checkVaultDatabase, enableVault, UnopenableDatabaseError, unlockVault, vaultState } from '../vault-management.js';
import type { OperatorFiles } from './files.js';
import { HttpError, isPlainObject } from './routes/http.js';

export const vaultEndpoint = '/api/desktop/vault';

/** Keep management login and shutdown independent of the credential vault.
 * A failed unlock never changes the provider or falls through to plain writes. */
export class DesktopVault {
  private opened = false;
  private working = false;
  private failure?: 'system' | 'file' | 'password' | 'running' | 'database';
  private message?: UnopenableDatabaseError['text'];
  private starting?: Promise<void>;

  constructor(
    private files: OperatorFiles,
    private portable: boolean,
    private requireStopped: () => Promise<void>,
    private onOpen: () => void,
    private autoStartDaemon: () => boolean,
  ) {}

  get locked() { return !this.opened; }

  /** Report the next launch requirement without prompting the OS keyring.
   * A cached session can still work after a file key is moved or replaced.
   * Recheck it on explicit settings requests, never on each overview poll. */
  startup(verifyFile = false) {
    try {
      const path = this.files.configPath;
      const { file } = credentialPaths(path, existsSync(path) ? this.files.raw().credentialsFile : undefined);
      const header = readHeader(file);
      if (!header || header.pending) return 'unavailable';
      if (verifyFile && header.provider === 'file') {
        try {
          const keyFile = checkKeyFileLocation(dirname(path), header.id);
          verifyVaultKeyFile(file, header, keyFile);
        } catch { return 'file-unavailable'; }
      }
      return header.provider;
    } catch { return 'unavailable'; }
  }

  private inspect() {
    const path = this.files.configPath;
    try {
      const { provider, pending, legacy, repairing } = vaultState(path, true);
      // Only an existing default vault can be unlocked during JSON repair.
      // Wait for a valid credential path before creating or migrating anything.
      if (repairing && (!provider || pending)) return;
      const raw = !repairing && existsSync(path) ? this.files.raw() : {};
      // Direct damaged legacy files to the repair editor.
      if (legacy) readOAuth(oauthFile(this.files.credentials().paths.file));
      // The desktop can repair an invalid listener configuration before
      // provisioning a new store, without selecting a fallback profile.
      if (!provider && !legacy) webuiSettings(raw);
      const preferred = provider ?? (vaultKeyFile() !== undefined ? 'file' : this.portable ? 'password' : 'system');
      return {
        provider: preferred, creating: !provider, pending, legacy, repairing, failure: this.failure,
        message: this.failure === 'database' ? this.message : undefined,
        waitingToStart: (!repairing && existsSync(path) && this.autoStartDaemon()) || undefined,
        lang: raw.uiLanguage === 'zh' || raw.uiLanguage === 'en' ? raw.uiLanguage : undefined,
      };
    } catch { return; } // Offer only the existing raw configuration repair editor.
  }

  start() {
    const state = this.inspect();
    if (!state || state.pending || state.legacy || state.provider === 'password') return;
    this.starting = this.open(state.provider, state.creating, false);
  }

  /** Return only presentation metadata, after management authentication. */
  async block(method: string | undefined, path: string) {
    if (this.opened || (method === 'POST' && (path === '/api/desktop/shutdown' || path === vaultEndpoint))) return;
    if (this.starting) await this.starting;
    if (this.opened) return;
    const state = this.inspect();
    if (!state) {
      if ((path === '/api/config' && (method === 'GET' || method === 'PUT')) || (path === '/api/config/check' && method === 'POST')) return;
      return { status: 400, body: { error: 'Check config.json and the credential file. / 请检查 config.json 和凭据文件。' } };
    }
    return { status: 423, body: {
      error: 'Credential vault locked.',
      ...(method === 'GET' && path === '/api/overview' ? { desktopVault: state } : {}),
    } };
  }

  async submit(body: unknown) {
    if (this.working || this.opened) throw new HttpError(409, 'Reload the panel.');
    const state = this.inspect();
    if (!state || !isPlainObject(body) || body.creating !== state.creating || body.pending !== state.pending
      || body.legacy !== state.legacy || body.repairing !== state.repairing) throw new HttpError(409, 'Review the current vault settings.');
    const { provider, password } = body;
    const alternate = state.creating && state.provider === 'system' && provider === 'password';
    if (provider !== state.provider && !alternate) throw new HttpError(400, 'Invalid vault provider.');
    if (provider === 'password'
      ? typeof password !== 'string' || !password || Buffer.byteLength(password) > 1024 || (state.creating && [...password].length < 12)
      : password !== undefined) throw new HttpError(400, 'Invalid vault password.');
    await this.open(alternate ? 'password' : state.provider, state.creating || state.pending, state.legacy || state.pending,
      typeof password === 'string' ? password : undefined);
    if (!this.opened) throw new HttpError(423, 'Credential vault unavailable.');
    return { unlocked: true };
  }

  private async open(provider: 'system' | 'password' | 'file', enable: boolean, migrating: boolean, password?: string) {
    this.working = true;
    try {
      // Checked first: the stop check reads the database too, and would report a running daemon.
      if (enable) checkVaultDatabase(this.files.configPath);
      if (migrating) {
        try { await this.requireStopped(); }
        catch { this.failure = 'running'; return; }
      }
      if (enable) await enableVault(this.files.configPath, provider, password);
      else unlockVault(this.files.configPath, password, true);
      this.opened = true;
    } catch (error) {
      if (error instanceof UnopenableDatabaseError) {
        this.failure = 'database';
        this.message = error.text;
      } else this.failure = provider;
    }
    finally { this.working = false; }
    if (this.opened) this.onOpen();
  }
}
