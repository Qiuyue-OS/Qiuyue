/**
 * Static `app.json` and `catalog.json` parsing, validation, tool naming,
 * settings JSON Schema validation, and permission checks.
 *
 * Strictly JSON-only: never imports or executes app code (ADR-0020).
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  APP_ID_PATTERN,
  CAPABILITY_ID_PATTERN,
  CREDENTIAL_ENV_PATTERN,
  MANAGE_COMMAND_PATTERN,
  MULTI_INSTANCE_ID_PATTERN,
  PLATFORM_ID_PATTERN,
  VALID_APP_CATEGORIES,
  VALID_CREDENTIAL_POLICIES,
  VALID_CREDENTIAL_PRECEDENCES,
  VALID_HISTORY_PERMISSIONS,
  VALID_RELOAD_MODES,
  VALID_VIEW_LAYOUTS,
  VIEW_ID_PATTERN,
  VIEW_MANAGE_COMMAND_PATTERN,
  formatAppToolName,
  isCredentialRequired,
  resolveAppCredential,
  permitsOperation,
  validAppId,
  validateAppCatalog,
  validateAppManifest,
  type AppAccountTrait,
  type AppCatalogFile,
  type AppCredentialTrait,
  type AppManifest,
  type AppPermissions,
  type AppReloadMode,
  type JsonSchema,
} from '@qiuyue-os/app-sdk';

export {
  APP_ID_PATTERN,
  CAPABILITY_ID_PATTERN,
  CREDENTIAL_ENV_PATTERN,
  MANAGE_COMMAND_PATTERN,
  MULTI_INSTANCE_ID_PATTERN,
  PLATFORM_ID_PATTERN,
  VALID_APP_CATEGORIES,
  VALID_CREDENTIAL_POLICIES,
  VALID_CREDENTIAL_PRECEDENCES,
  VALID_HISTORY_PERMISSIONS,
  VALID_RELOAD_MODES,
  VALID_VIEW_LAYOUTS,
  VIEW_ID_PATTERN,
  VIEW_MANAGE_COMMAND_PATTERN,
  formatAppToolName,
  isCredentialRequired,
  resolveAppCredential,
  permitsOperation,
  validAppId,
  validateAppCatalog,
  validateAppManifest,
};

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host === '::ffff:127.0.0.1' || host === '::ffff:7f00:1') return true;
  return isIP(host) === 4 && host.startsWith('127.');
}

/** Check whether a URL or hostname is allowed by a manifest's `permissions.network` allowlist. */
export function matchesNetworkPermission(urlOrHost: string | URL, patterns: readonly string[]): boolean {
  let rawHost: string;
  if (urlOrHost instanceof URL) {
    rawHost = urlOrHost.hostname;
  } else if (urlOrHost.includes('://')) {
    try {
      rawHost = new URL(urlOrHost).hostname;
    } catch {
      return false;
    }
  } else {
    rawHost = urlOrHost;
  }
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) return false;

  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, '');
    if (!pattern) continue;
    if (pattern === 'loopback') {
      if (isLoopbackHost(host)) return true;
      continue;
    }
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // e.g. ".domain.com"
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
      continue;
    }
    if (host === pattern) return true;
  }
  return false;
}

export interface ResolvedAppAccountTrait {
  readonly platform: string;
  readonly accountIdPattern?: string;
  readonly required: boolean;
  readonly defaultTokenEnv?: string;
  readonly tokenOptional?: boolean;
  readonly tokenFormat?: AppAccountTrait['tokenFormat'];
}

export interface ResolvedAppTraits {
  readonly multiInstance: boolean;
  readonly reload: AppReloadMode;
  readonly essential: boolean;
  readonly account?: ResolvedAppAccountTrait;
  readonly credential?: AppCredentialTrait;
}

export interface SettingsValidationResult {
  readonly valid: boolean;
  readonly errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate an App Instance key against its App ID and `multiInstance` trait:
 * - `multiInstance: true`: 1-24 chars `[a-z][a-z0-9_]*`, must NOT contain `__`, must NOT be `'all'`.
 * - `multiInstance: false`: must exactly equal `appId`.
 */
export function validInstanceId(instanceId: string, appId: string, multiInstance: boolean): boolean {
  if (typeof instanceId !== 'string' || !validAppId(appId)) return false;
  if (multiInstance) {
    return instanceId !== 'all' && MULTI_INSTANCE_ID_PATTERN.test(instanceId) && !instanceId.includes('__');
  }
  return instanceId === appId;
}

export function assertValidInstanceId(instanceId: string, appId: string, multiInstance: boolean): void {
  if (!validAppId(appId)) throw new Error(`Invalid app ID "${String(appId)}".`);
  if (!multiInstance) {
    if (instanceId !== appId) {
      throw new Error(`Singleton app "${appId}" must use instance key "${appId}", got "${String(instanceId)}".`);
    }
    return;
  }
  if (typeof instanceId !== 'string' || instanceId === 'all' || instanceId.includes('__') || !MULTI_INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new Error(
      `Invalid multi-instance key "${String(instanceId)}" for app "${appId}": must match /^[a-z][a-z0-9_]{0,23}$/, must not contain "__", and must not be "all".`,
    );
  }
}

/**
 * Compute resolved runtime traits with defaults:
 * - `multiInstance`: `false`
 * - `reload`: `'hot'`
 * - `essential`: defaults to `true` when `traits.account` is declared AND `reload === 'restart'`, otherwise `false`
 * - `account.required`: defaults to `true` when `traits.account` is declared
 */
export function resolveAppTraits(manifest: Pick<AppManifest, 'traits'>): ResolvedAppTraits {
  const traits = manifest.traits;
  const multiInstance = traits?.multiInstance ?? false;
  const reload: AppReloadMode = traits?.reload ?? 'hot';
  const account: ResolvedAppAccountTrait | undefined = traits?.account
    ? {
        platform: traits.account.platform,
        ...(traits.account.accountIdPattern !== undefined ? { accountIdPattern: traits.account.accountIdPattern } : {}),
        required: traits.account.required ?? true,
        ...(traits.account.defaultTokenEnv !== undefined ? { defaultTokenEnv: traits.account.defaultTokenEnv } : {}),
        ...(traits.account.tokenOptional !== undefined ? { tokenOptional: traits.account.tokenOptional } : {}),
        ...(traits.account.tokenFormat !== undefined ? { tokenFormat: traits.account.tokenFormat } : {}),
      }
    : undefined;
  const essential = traits?.essential ?? (account !== undefined && reload === 'restart');
  return {
    multiInstance,
    reload,
    essential,
    ...(account ? { account } : {}),
    ...(traits?.credential ? { credential: structuredClone(traits.credential) } : {}),
  };
}

function validateSafeRelativePath(filePath: string, label: string): string {
  if (!filePath.trim() || filePath.includes('\0') || filePath.includes('\\') || isAbsolute(filePath)) {
    throw new Error(`${label} must be a safe relative path without backslashes or leading "/".`);
  }
  const normalized = filePath.split('/');
  if (normalized.some(segment => segment === '.' || segment === '..' || segment === '')) {
    throw new Error(`${label} must be a canonical relative path without ".", "..", or empty segments.`);
  }
  return filePath;
}

/** Validate a string accountId against an App's declared `traits.account` specification. */
export function validateAccountId(accountId: unknown, trait: AppAccountTrait, label = 'accountId'): string {
  if (typeof accountId !== 'string' || !accountId.trim() || accountId.length > 256) {
    throw new Error(`${label} must be a non-empty string of at most 256 characters.`);
  }
  if (trait.accountIdPattern) {
    const pattern = new RegExp(trait.accountIdPattern);
    if (!pattern.test(accountId)) {
      throw new Error(`${label} "${accountId}" does not match platform "${trait.platform}" pattern /${trait.accountIdPattern}/.`);
    }
  }
  return accountId;
}

/** Validate a static `catalog.json` document (ADR-0020). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA);
    const keysB = Object.keys(objB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(key => Object.hasOwn(objB, key) && deepEqual(objA[key], objB[key]));
  }
  return false;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    default: return true;
  }
}

function validateAgainstSchema(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
  if (Object.hasOwn(schema, 'const') && !deepEqual(value, schema.const)) {
    errors.push(`${path} must equal ${JSON.stringify(schema.const)}.`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(candidate => deepEqual(value, candidate))) {
    errors.push(`${path} must be one of ${schema.enum.map(item => JSON.stringify(item)).join(', ')}.`);
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some(typeName => typeof typeName === 'string' && matchesJsonType(value, typeName))) {
      errors.push(`${path} must be of type ${allowedTypes.join(' | ')}.`);
      return;
    }
  }

  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      errors.push(`${path} must have length >= ${schema.minLength}.`);
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      errors.push(`${path} must have length <= ${schema.maxLength}.`);
    }
    if (typeof schema.pattern === 'string') {
      const regex = new RegExp(schema.pattern);
      if (!regex.test(value)) {
        errors.push(`${path} must match pattern /${schema.pattern}/.`);
      }
    }
    if (schema.format === 'ws-url' || schema.format === 'ws-url-with-query') {
      let parsed: URL | undefined;
      try {
        parsed = new URL(value);
      } catch {
        errors.push(`${path} must be a valid ws:// or wss:// URL.`);
      }
      const forbidQuery = schema.format === 'ws-url' && Boolean(parsed?.search);
      if (parsed && (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password || forbidQuery || parsed.hash)) {
        errors.push(
          schema.format === 'ws-url'
            ? `${path} must use ws:// or wss:// without embedded credentials, query parameters, or a fragment.`
            : `${path} must use ws:// or wss:// without embedded credentials or a fragment.`,
        );
      }
    }
    if (schema.format === 'http-url' || schema.format === 'http-url-with-query') {
      let parsed: URL | undefined;
      try {
        parsed = new URL(value);
      } catch {
        errors.push(`${path} must be a valid http:// or https:// URL.`);
      }
      if (parsed && (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
        || (schema.format === 'http-url' && parsed.search) || parsed.hash)) {
        errors.push(schema.format === 'http-url'
          ? `${path} must use http:// or https:// without credentials, query parameters, or a fragment.`
          : `${path} must use http:// or https:// without credentials or a fragment.`);
      }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path} must be >= ${schema.minimum}.`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path} must be <= ${schema.maximum}.`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push(`${path} must be > ${schema.exclusiveMinimum}.`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push(`${path} must be < ${schema.exclusiveMaximum}.`);
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        errors.push(`${path} must be a multiple of ${schema.multipleOf}.`);
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path} must contain at least ${schema.minItems} item(s).`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path} must contain at most ${schema.maxItems} item(s).`);
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) {
            errors.push(`${path} must not contain duplicate items (index ${i} and ${j}).`);
            break;
          }
        }
      }
    }
    if (Array.isArray(schema.items)) {
      for (let i = 0; i < schema.items.length && i < value.length; i++) {
        const itemSchema = schema.items[i];
        if (isPlainObject(itemSchema)) {
          validateAgainstSchema(itemSchema as JsonSchema, value[i], `${path}[${i}]`, errors);
        }
      }
    } else if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        validateAgainstSchema(schema.items as JsonSchema, value[i], `${path}[${i}]`, errors);
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      errors.push(`${path} must have at least ${schema.minProperties} properties.`);
    }
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) {
      errors.push(`${path} must have at most ${schema.maxProperties} properties.`);
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined)) {
          errors.push(`${path}.${reqKey} is required.`);
        }
      }
    }
    const properties = isPlainObject(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : undefined;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (properties && Object.hasOwn(properties, key)) {
        validateAgainstSchema(properties[key]!, item, `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key} is not an allowed property.`);
      } else if (isPlainObject(schema.additionalProperties)) {
        validateAgainstSchema(schema.additionalProperties as JsonSchema, item, `${path}.${key}`, errors);
      }
    }
  }

  if (isPlainObject(schema.if)) {
    const branch = validateSettings(schema.if, value, path).valid ? schema.then : schema.else;
    if (isPlainObject(branch)) validateAgainstSchema(branch, value, path, errors);
  }
  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (isPlainObject(branch)) validateAgainstSchema(branch as JsonSchema, value, path, errors);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some(branch => isPlainObject(branch) && validateSettings(branch as JsonSchema, value, path).valid);
    if (!matched) errors.push(`${path} did not match any allowed schema in anyOf.`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(branch => isPlainObject(branch) && validateSettings(branch as JsonSchema, value, path).valid).length;
    if (matches !== 1) errors.push(`${path} must match exactly one schema in oneOf (matched ${matches}).`);
  }
  if (isPlainObject(schema.not)) {
    if (validateSettings(schema.not as JsonSchema, value, path).valid) {
      errors.push(`${path} must not match disallowed schema.`);
    }
  }
}

/** Recursively merge plain-object `defaults` with user-supplied `raw` settings (arrays and primitives override directly). */
export function mergeSettingsDefaults(
  defaults?: Readonly<Record<string, unknown>>,
  raw?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = defaults ? structuredClone(defaults) : {};
  if (!raw) return merged;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const base = merged[key];
    merged[key] = isPlainObject(base) && isPlainObject(value)
      ? mergeSettingsDefaults(base, value)
      : structuredClone(value);
  }
  return merged;
}

/** Validate an App instance's `settings` object against `manifest.configSchema`. */
export function validateSettings(schema: JsonSchema, settings: unknown, path = 'settings'): SettingsValidationResult {
  const errors: string[] = [];
  validateAgainstSchema(schema, settings, path, errors);
  return { valid: errors.length === 0, errors };
}

export function assertValidSettings(schema: JsonSchema, settings: unknown, label = 'settings'): void {
  const result = validateSettings(schema, settings, label);
  if (!result.valid) {
    throw new Error(`Invalid ${label}: ${result.errors.join(' ')}`);
  }
}

/** Shared settings interpretation for offline validation and replacement instances. */
export function appSettings(
  manifest: AppManifest, raw: Record<string, unknown>, label: string, enabled: boolean, base?: string,
): Record<string, unknown> {
  const settings = mergeSettingsDefaults(manifest.defaults, raw);
  const schema = manifest.configSchema;
  if (!schema) return settings;
  const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
  if (enabled || Object.keys(raw).length) {
    const candidate = { ...settings };
    if (!enabled) {
      for (const [key, property] of Object.entries(properties)) {
        if (property.allowEmptyWhenDisabled === true && candidate[key] === '') candidate[key] = manifest.defaults?.[key];
      }
    }
    assertValidSettings(schema, candidate, label);
  }
  for (const field of manifestCredentialFields(manifest)) {
    const name = settings[field];
    if (name !== undefined && (typeof name !== 'string' || !CREDENTIAL_ENV_PATTERN.test(name))) {
      throw new Error(`${label}.${field} must be an environment variable name.`);
    }
  }
  if (base) {
    for (const [key, property] of Object.entries(properties)) {
      const value = settings[key];
      if (property.format === 'profile-directory' && typeof value === 'string' && value.trim()) {
        settings[key] = resolve(base, value.trim());
      }
    }
  }
  return settings;
}

/** Normalize optional `tools: { allow, deny }` configuration into a canonical object. */
export function normalizeToolPermissions(raw?: unknown): { allow: '*' | string[]; deny: string[] } {
  if (raw === undefined) return { allow: '*', deny: [] };
  if (!isPlainObject(raw)) throw new Error('tools permissions must be an object with allow and/or deny.');
  const rawAllow = raw.allow ?? '*';
  let allow: '*' | string[];
  if (rawAllow === '*') {
    allow = '*';
  } else if (Array.isArray(rawAllow) && rawAllow.every(item => typeof item === 'string' && item.trim().length > 0)) {
    allow = [...new Set(rawAllow as string[])];
  } else {
    throw new Error('tools.allow must be "*" or an array of non-empty operation names.');
  }
  const rawDeny = raw.deny ?? [];
  if (!Array.isArray(rawDeny) || rawDeny.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error('tools.deny must be an array of non-empty operation names.');
  }
  return { allow, deny: [...new Set(rawDeny as string[])] };
}

/** A catalog can require explicit opt-in even when the instance permits all operations by default. */
export function permitsCatalogOperation(permissions: AppPermissions, operation: string, defaultDeny?: ReadonlySet<string>): boolean {
  return permitsOperation(permissions, operation) && !(permissions.allow === '*' && defaultDeny?.has(operation));
}

/**
 * Validate `tools.allow` and `tools.deny` entries against a static catalog (when present)
 * and/or an explicit set of known operation names.
 */
export function validateToolPermissions(
  permissions: AppPermissions,
  catalog?: Pick<AppCatalogFile, 'actions'>,
  extraKnownOperations?: ReadonlySet<string>,
): void {
  const normalized = normalizeToolPermissions(permissions);
  if (!catalog && !extraKnownOperations) return;
  const known = new Set<string>(extraKnownOperations ?? []);
  if (catalog) {
    for (const action of catalog.actions) known.add(action.name);
  }
  const listed = [...(normalized.allow === '*' ? [] : normalized.allow), ...normalized.deny];
  const unknown = listed.filter(name => !known.has(name));
  if (unknown.length) {
    throw new Error(`Unknown operation(s) in tools permissions: ${[...new Set(unknown)].join(', ')}.`);
  }
}

/** Extract property names in `configSchema` annotated with `credential: true` (containing env var names, never values). */
export function manifestCredentialFields(manifest: Pick<AppManifest, 'configSchema'>): string[] {
  const properties = isPlainObject(manifest.configSchema?.properties)
    ? (manifest.configSchema!.properties as Record<string, JsonSchema>)
    : undefined;
  if (!properties) return [];
  return Object.entries(properties)
    .filter(([, field]) => isPlainObject(field) && field.type === 'string' && field.credential === true)
    .map(([key]) => key);
}

// These namespaces were already saved in operator data before Apps could declare media.
// A new installation must never reinterpret them, even if the original producer is absent.
export const legacyVoice = {
  appId: 'voice-tts', rule: { kind: 'audio', prefix: 'voice', view: 'library', offlineIndex: 'library' },
} as const;

/** Distribution policy for external packages, shared by static discovery and executable snapshots. */
export function validateInstalledAppManifest(raw: unknown, expectedId?: string): AppManifest {
  const manifest = validateAppManifest(raw, expectedId);
  for (const rule of manifest.contributes?.media ?? []) {
    if (rule.kind === 'artwork' || rule.prefix === 'drawing') {
      throw new Error(`App "${manifest.id}".contributes.media: artwork and the drawing prefix are reserved for the built-in Gallery.`);
    }
    if (rule.prefix === legacyVoice.rule.prefix && (manifest.id !== legacyVoice.appId || rule.kind !== 'audio')) {
      throw new Error(`App "${manifest.id}".contributes.media: the voice prefix is reserved for existing voice clips.`);
    }
  }
  return manifest;
}

/** Statically read and validate `app.json` from an App directory without executing any code (ADR-0020). */
export function loadAppManifestFromDir(dir: string, expectedId?: string): AppManifest {
  const filePath = join(dir, 'app.json');
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`App manifest must be a regular file: ${filePath}`);
  }
  const rawText = readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateInstalledAppManifest(parsed, expectedId);
}

/** Statically read and validate a `catalog.json` file without executing any code (ADR-0020). */
export function loadAppCatalogFromFile(filePath: string): AppCatalogFile {
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`App catalog must be a regular file: ${filePath}`);
  }
  const rawText = readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateAppCatalog(parsed, filePath);
}

/** Statically load an app directory's `catalog.json` (or explicit `manifest.catalogFile`) if present. */
export function loadAppCatalogFromDir(
  dir: string,
  manifest?: Pick<AppManifest, 'catalogFile'>,
): { catalog?: AppCatalogFile; catalogFile?: string } {
  const relFile = manifest?.catalogFile ?? 'catalog.json';
  validateSafeRelativePath(relFile, 'catalogFile');
  const resolvedDir = resolve(dir);
  const resolvedFile = resolve(resolvedDir, relFile);
  const relCheck = relative(resolvedDir, resolvedFile);
  if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw new Error(`Catalog path "${relFile}" escapes app directory "${dir}".`);
  }
  try {
    const segments = relFile.split('/');
    let cursor = resolvedDir;
    for (let i = 0; i < segments.length; i++) {
      cursor = join(cursor, segments[i]!);
      const stats = lstatSync(cursor);
      if (stats.isSymbolicLink()) {
        throw new Error(`Catalog path "${relFile}" must not traverse symbolic links.`);
      }
      if (i < segments.length - 1 && !stats.isDirectory()) {
        throw new Error(`Catalog path "${relFile}" has a non-directory parent segment.`);
      }
    }
    const realDir = realpathSync(resolvedDir);
    const realFile = realpathSync(resolvedFile);
    const realRel = relative(realDir, realFile);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error(`Catalog path "${relFile}" escapes app directory "${dir}".`);
    }
    return { catalog: loadAppCatalogFromFile(resolvedFile), catalogFile: resolvedFile };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !manifest?.catalogFile) {
      return {};
    }
    throw error;
  }
}
