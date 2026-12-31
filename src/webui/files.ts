import { readHeader } from '../vault.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Credentials, credentialPaths } from '../credentials.js';
import { loadConfig, policyPath, resolveControlSocket, type Config } from '../config.js';
import { createCredentialGuard, readOperatorText } from '../credential-guard.js';
import { replaceFileAtomic } from '../platform-io.js';
import { MAX_CARD_BYTES, readPortraitPng } from '../persona-card-container.js';
import { readVerifiedRegularFile } from './fs-guards.js';
import {
  PROMPT_TEMPLATE_SPECS,
  builtinKernelProtocol,
  builtinPolicyPrompt,
  builtinSystemPrompt,
  effectiveSystemTemplate,
  checkSystemPrompt,
  loadPromptTemplate,
} from '../prompts.js';

export type HistoryKind = 'config' | 'persona' | 'prompt';
const kept: Record<HistoryKind, { count: number; ext: string }> = { config: { count: 50, ext: 'json' }, persona: { count: 200, ext: 'md' }, prompt: { count: 100, ext: 'md' } };
export const historyKinds = Object.keys(kept) as HistoryKind[];
export const hash = (text: string) => createHash('sha256').update(text).digest('hex');
/** A file changed on disk after the page read it, by hand or by another session. */
export class ConflictError extends Error {}

/** Replace a file whole, so a reader never sees half of it, and keep its permissions. */
export function writeAtomic(path: string, text: string | Buffer) {
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, text, { mode }); replaceFileAtomic(temp, path); }
  catch (error) { rmSync(temp, { force: true }); throw error; }
}
const readText = (path: string | undefined) => path && existsSync(path) ? readFileSync(path, 'utf8') : '';
const normalized = (text: string) => text.replace(/\r\n?/g, '\n');

/** The operator's files: configuration, persona, and system prompt, each saved whole with earlier versions kept beside the life database. */
export class OperatorFiles {
  readonly base: string;
  constructor(readonly configPath: string) {
    this.base = dirname(configPath);
  }
  // The management page has to open before validation so an operator can
  // repair malformed JSON, including a non-object root or invalid path type.
  runtimePaths() {
    let raw: Record<string, unknown> = {};
    try { raw = this.raw(); } catch { /* same defaults as a first installation */ }
    const path = (value: unknown) => typeof value === 'string' && value.trim() && !value.includes('\0') ? value : undefined;
    const database = resolve(this.base, path(raw.database) ?? 'data/life.sqlite');
    // Keep the configured address visible even when too long. check() reports it and allows repair.
    return { database, socket: resolveControlSocket(this.base, path(raw.socket)), log: resolve(dirname(database), 'runtime.log') };
  }
  get dataDir() { return resolve(dirname(this.runtimePaths().database), 'webui'); }
  configText() { return readFileSync(this.configPath, 'utf8'); }
  raw(text = this.configText()): Record<string, any> {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The configuration must be a JSON object.');
    return raw;
  }
  /** Load a configuration the way the daemon will, without touching the real file. */
  check(raw: Record<string, any>, overrides: { persona?: string; prompt?: string } = {}): Config {
    const next = credentialPaths(this.configPath, raw.credentialsFile).file;
    let old: string | undefined;
    try { old = credentialPaths(this.configPath, this.raw().credentialsFile).file; } catch { /* repair a broken config */ }
    if (old && next !== old && readHeader(old) && !readHeader(next)) {
      throw new Error('Enable a vault at the new credentialsFile before switching profiles.');
    }
    if (raw.systemPolicyFile !== undefined) policyPath(this.configPath, raw, old);
    const temp = (suffix: string) => join(this.base, `.webui-check-${randomUUID()}${suffix}`);
    const files: string[] = [];
    const candidate = { ...raw };
    try {
      for (const [key, text] of [['personaFile', overrides.persona], ['systemPromptFile', overrides.prompt]] as const) {
        if (text === undefined) continue;
        const path = temp('.md'); writeFileSync(path, text, { mode: 0o600 }); files.push(path);
        candidate[key] = path;
      }
      const path = temp('.json'); writeFileSync(path, JSON.stringify(candidate), { mode: 0o600 }); files.push(path);
      return loadConfig(path);
    } finally { for (const path of files) rmSync(path, { force: true }); }
  }
  private guard(path: string | undefined, baseHash?: string) {
    if (baseHash !== undefined && hash(readText(path)) !== baseHash) throw new ConflictError('This file changed on disk after the page loaded it. Reload to see the current version before saving.');
  }
  guardConfig(baseHash?: string) { this.guard(this.configPath, baseHash); }
  saveConfig(raw: Record<string, any>, baseHash?: string): Config {
    this.guardConfig(baseHash);
    const config = this.check(raw);
    this.replace('config', this.configPath, JSON.stringify(raw, null, 2) + '\n', baseHash);
    return config;
  }
  personaPath(raw = this.raw()) {
    // Without this a save would write a file named "undefined" beside the configuration.
    if (typeof raw.personaFile !== 'string' || !raw.personaFile.trim()) throw new Error('The personaFile configuration must be a non-empty file path.');
    return resolve(this.base, raw.personaFile);
  }
  private document(path: string) {
    const credentials = credentialPaths(this.configPath, this.raw().credentialsFile);
    return existsSync(path) ? readOperatorText(path, createCredentialGuard([credentials.file, this.configPath])) : '';
  }
  persona() { const path = this.personaPath(); const text = this.document(path); return { path, text, hash: hash(text) }; }
  private portraitPath() { return join(this.dataDir, 'portraits', hash(this.personaPath()) + '.png'); }
  portrait() {
    try {
      const bytes = readVerifiedRegularFile(this.portraitPath(), { maxBytes: MAX_CARD_BYTES, nonBlock: true });
      if (bytes) return readPortraitPng(bytes);
    } catch { /* Missing or invalid portraits have no public image. */ }
  }
  savePersona(text: string, baseHash?: string, portrait?: Buffer | null) {
    text = normalized(text);
    if (!text.trim()) throw new Error('The persona content in personaFile must not be empty.');
    const path = this.personaPath();
    if (!baseHash) throw new ConflictError('Reload the persona before saving.');
    this.guard(path, baseHash);
    this.check(this.raw(), { persona: text });
    if (portrait === undefined) this.replace('persona', path, text, baseHash);
    else {
      const image = this.portraitPath();
      const previous = this.portrait();
      const setImage = (data?: Buffer | null) => data ? writeAtomic(image, data) : rmSync(image, { force: true });
      setImage(portrait);
      try { this.replace('persona', path, text, baseHash); }
      catch (error) { setImage(previous); throw error; }
    }
    return hash(text);
  }
  promptPath(raw = this.raw()) { return typeof raw.systemPromptFile === 'string' && raw.systemPromptFile ? resolve(this.base, raw.systemPromptFile) : undefined; }
  get promptBasePath() { return join(this.dataDir, 'prompt-base.md'); }
  activePromptPath(raw = this.raw()) {
    return this.promptPath(raw) ?? (typeof raw.systemPolicyFile === 'string' && raw.systemPolicyFile
      ? resolve(this.base, raw.systemPolicyFile) : undefined);
  }
  prompt(clean: (text: string) => string = text => text) {
    const raw = this.raw(); const path = this.promptPath(raw);
    const override = path ? this.document(path) : undefined;
    const policy = path ? undefined : policyPath(this.configPath, raw);
    const policyText = policy ? this.document(policy) : undefined;
    const policyTemplate = policyText === undefined ? undefined : effectiveSystemTemplate({ systemPolicy: clean(policyText) });
    const base = existsSync(this.promptBasePath) ? this.document(this.promptBasePath) : undefined;
    const builtin = builtinSystemPrompt;
    const layers = {
      protocol: builtinKernelProtocol,
      defaultPolicy: builtinPolicyPrompt,
      templates: PROMPT_TEMPLATE_SPECS.map(spec => ({
        id: spec.id,
        layer: spec.layer,
        editableByOperator: spec.editableByOperator,
        chars: loadPromptTemplate(spec.id).length,
      })),
    };
    return { path, file: raw.systemPromptFile as string | undefined, builtin, override, policyTemplate, hasPolicy: Boolean(raw.systemPolicyFile), hash: hash(override ?? policyText ?? ''), base, builtinChanged: override !== undefined && base !== undefined && base !== builtin, layers };
  }
  /** Save the operator's template; the first save also points systemPromptFile at it. The built-in version it was written against is kept, to tell later when that changes. */
  savePrompt(text: string, baseHash?: string) {
    text = normalized(text);
    checkSystemPrompt(text);
    const config = this.configText();
    const raw = this.raw(config);
    const file = typeof raw.systemPromptFile === 'string' && raw.systemPromptFile ? raw.systemPromptFile : 'system-prompt.md';
    const path = resolve(this.base, file);
    // Reset removes the reference but leaves the old override on disk. The
    // editor must still match the active template before reattaching it.
    const policy = policyPath(this.configPath, raw);
    if (policy && createCredentialGuard([policy])(path)) throw new Error('Choose a separate systemPolicyFile before saving a full template.');
    this.guard(this.activePromptPath(raw), baseHash);
    const next = { ...raw, systemPromptFile: file };
    this.check(next, { prompt: text });
    this.replace('prompt', path, text, raw.systemPromptFile ? baseHash : undefined);
    if (!raw.systemPromptFile) this.replace('config', this.configPath, JSON.stringify(next, null, 2) + '\n', hash(config));
    writeAtomic(this.promptBasePath, builtinSystemPrompt);
  }
  /** Go back to the built-in prompt. The operator's file stays on disk and in history; only the reference goes. */
  resetPrompt(baseHash?: string) {
    const config = this.configText();
    const current = this.raw(config);
    this.guard(this.activePromptPath(current), baseHash);
    const { systemPromptFile: _dropped, ...raw } = current;
    this.check(raw);
    this.replace('config', this.configPath, JSON.stringify(raw, null, 2) + '\n', hash(config));
  }
  credentials() {
    let file: unknown;
    try { file = this.raw().credentialsFile; } catch { /* the page also repairs invalid configuration */ }
    return new Credentials(credentialPaths(this.configPath, file));
  }
  private historyDir(kind: HistoryKind) { return join(this.dataDir, 'history', kind); }
  history(kind: HistoryKind) {
    const dir = this.historyDir(kind);
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter(name => !name.endsWith('.tmp')).sort().reverse().map(name => ({ id: name, at: Number(name.split('-')[0]), size: statSync(join(dir, name)).size }));
  }
  version(kind: HistoryKind, id: string) {
    if (!/^\d+-[0-9a-f]{12}\.\w+$/.test(id)) throw new Error('Unknown version.');
    const path = join(this.historyDir(kind), id);
    if (!existsSync(path)) throw new Error('Unknown version.');
    return kind === 'config' ? readText(path) : this.document(path);
  }
  /** Keep the text a file held before and after a save, so edits made outside the page are kept too. */
  private snapshot(kind: HistoryKind, text: string) {
    const dir = this.historyDir(kind);
    const latest = this.history(kind)[0];
    if (latest && this.version(kind, latest.id) === text) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The before and after of one save can fall in the same millisecond; names must still sort in order.
    const at = Math.max(Date.now(), (latest?.at ?? 0) + 1);
    writeFileSync(join(dir, `${at}-${hash(text).slice(0, 12)}.${kept[kind].ext}`), text, { mode: 0o600 });
    for (const old of this.history(kind).slice(kept[kind].count)) rmSync(join(dir, old.id), { force: true });
  }
  private replace(kind: HistoryKind, path: string, text: string, baseHash?: string) {
    const previous = kind === 'config' ? readText(path) : this.document(path);
    if (previous === text) return;
    if (previous) this.snapshot(kind, previous);
    this.guard(path, baseHash);
    writeAtomic(path, text);
    this.snapshot(kind, text);
  }
}
