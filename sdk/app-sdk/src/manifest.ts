import { validateMediaReferences } from './media-references.js';
import { validateActivities } from './activities.js';
import { validateCollections } from './collections.js';
import { validateComposer } from './composer.js';
import { isAppLabel, validateManagement } from './management.js';
import { validateChatPresentation } from './chat-presentation.js';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import type {
  AppAccountTrait,
  AppCatalogAction,
  AppCatalogFile,
  AppCatalogSource,
  AppCategory,
  AppContributions,
  AppCredentialPolicy,
  AppCredentialPrecedence,
  AppCredentialTrait,
  AppDeclarativeView,
  AppDeclarativeViewLayout,
  AppHistoryPermission,
  AppManifest,
  AppManifestPermissions,
  AppPermissions,
  AppReloadMode,
  AppTraits,
  JsonSchema,
} from './types.js';

export const APP_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const MULTI_INSTANCE_ID_PATTERN = /^[a-z][a-z0-9_]{0,23}$/;
export const PLATFORM_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const CREDENTIAL_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const CAPABILITY_ID_PATTERN = /^[a-z][a-zA-Z0-9._-]{0,63}$/;
export const VIEW_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const MANAGE_COMMAND_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export const VIEW_MANAGE_COMMAND_PATTERN = /^(?:view|read)(?:[._-][a-z0-9][a-z0-9._-]{0,58})?$/;
export const VALID_APP_CATEGORIES: readonly AppCategory[] = [
  'chat',
  'social',
  'creative',
  'utility',
  'embodiment',
  'sense',
  'workspace',
  'bridge',
];
export const VALID_RELOAD_MODES: readonly AppReloadMode[] = ['hot', 'restart'];
export const VALID_HISTORY_PERMISSIONS: readonly AppHistoryPermission[] = ['none', 'self'];
export const VALID_VIEW_LAYOUTS: readonly AppDeclarativeViewLayout[] = ['list', 'grid', 'audio', 'cards'];
export const VALID_CREDENTIAL_PRECEDENCES: readonly AppCredentialPrecedence[] = [
  'token-first',
  'settings-first',
  'settings-over-default-token',
];
export const VALID_CREDENTIAL_POLICIES: readonly AppCredentialPolicy[] = ['optional', 'essential', 'required'];

const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const WILDCARD_DOMAIN_PATTERN = /^\*\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const ALLOWED_PERMISSION_KEYS = new Set(['network', 'history', 'peerCapabilities', 'credentials']);
const ALLOWED_CREDENTIAL_TRAIT_KEYS = new Set(['aliasField', 'defaultEnv', 'providerField', 'providerDefaultEnvs', 'precedence', 'policy', 'missingDiagnostic']);
const ALLOWED_VIEW_KEYS = new Set(['id', 'title', 'titleZh', 'description', 'descriptionZh', 'layout', 'manageCommand', 'mediaCommand', 'detail']);
const VALID_JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validAppId(id: string): boolean {
  return typeof id === 'string' && id !== 'all' && APP_ID_PATTERN.test(id);
}

function normalizeNetworkPattern(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`${label} entries must be host strings (exact host, "*.domain.com", or "loopback").`);
  }
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!trimmed || trimmed.length > 255 || /\s|[/\\?#]/.test(trimmed)) {
    throw new Error(`${label} contains invalid network host pattern "${raw}".`);
  }
  if (trimmed === 'loopback') return 'loopback';
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (isIP(unbracketed) !== 0) return unbracketed;
  if (WILDCARD_DOMAIN_PATTERN.test(trimmed) || HOSTNAME_PATTERN.test(trimmed)) {
    return trimmed;
  }
  throw new Error(`${label} contains invalid network host pattern "${raw}": use an exact host, "*.domain.com", or "loopback".`);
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

function validateSchemaStructure(schema: unknown, label: string): void {
  if (!isPlainObject(schema)) throw new Error(`${label} must be an object schema.`);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.length || types.some(t => typeof t !== 'string' || !VALID_JSON_TYPES.has(t))) {
      throw new Error(`${label}.type must be a valid JSON Schema type or array of types.`);
    }
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') throw new Error(`${label}.pattern must be a string.`);
    try { new RegExp(schema.pattern); } catch (error) {
      throw new Error(`${label}.pattern is not a valid RegExp: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (schema.format !== undefined && typeof schema.format !== 'string') {
    throw new Error(`${label}.format must be a string.`);
  }
  if (schema.enumLabels !== undefined) {
    const choices = schema.enum;
    if (!Array.isArray(choices) || !choices.every(choice => typeof choice === 'string')
      || !isPlainObject(schema.enumLabels) || Object.keys(schema.enumLabels).length > 512) {
      throw new Error(`${label}.enumLabels must be a map of up to 512 labels for a string enum.`);
    }
    for (const [choice, text] of Object.entries(schema.enumLabels)) {
      if (!choices.includes(choice) || !isAppLabel(text)) {
        throw new Error(`${label}.enumLabels[${JSON.stringify(choice)}] must label a declared option in English and Chinese.`);
      }
    }
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) throw new Error(`${label}.properties must be an object.`);
    for (const [key, prop] of Object.entries(schema.properties)) {
      validateSchemaStructure(prop, `${label}.properties.${key}`);
    }
  }
  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      schema.items.forEach((item, index) => validateSchemaStructure(item, `${label}.items[${index}]`));
    } else {
      validateSchemaStructure(schema.items, `${label}.items`);
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    validateSchemaStructure(schema.additionalProperties, `${label}.additionalProperties`);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (schema[key] !== undefined) {
      if (!Array.isArray(schema[key])) throw new Error(`${label}.${key} must be an array.`);
      (schema[key] as unknown[]).forEach((branch, index) => validateSchemaStructure(branch, `${label}.${key}[${index}]`));
    }
  }
  for (const key of ['not', 'if', 'then', 'else']) {
    if (schema[key] !== undefined) validateSchemaStructure(schema[key], `${label}.${key}`);
  }
}

/** Opt-in authoring check for settings that would fall back to a field key, English text or a raw enum value. */
export function missingAppFieldTranslations(manifest: AppManifest): string[] {
  const fields = manifest.management?.fieldsZh;
  const missing: string[] = [];
  function visit(schema: unknown, prefix = '') {
    if (!isPlainObject(schema) || !isPlainObject(schema.properties)) return;
    for (const [key, field] of Object.entries(schema.properties)) {
      if (!isPlainObject(field) || (field.deprecated === true && field.readOnly === true)) continue;
      const path = prefix + key;
      const zh = fields && Object.hasOwn(fields, path) ? fields[path] : undefined;
      const labels = field.enumLabels;
      const untranslatedOption = Array.isArray(field.enum) && field.enum.some(option =>
        typeof option === 'string' && (!isPlainObject(labels) || !Object.hasOwn(labels, option)));
      if (typeof field.title !== 'string' || !field.title.trim() || !zh?.title
        || (field.description && zh.description === undefined) || untranslatedOption) {
        missing.push(path);
      }
      if (field.type === 'object') visit(field, path + '.');
      if (field.type === 'array') visit(field.items, path + '.');
    }
  }
  visit(manifest.configSchema);
  return missing;
}

/** Validate and normalize a static `app.json` manifest (SDK `apiVersion: 3`). */
export function validateAppManifest(value: unknown, expectedId?: string): AppManifest {
  if (!isPlainObject(value)) {
    throw new Error(`App manifest${expectedId ? ` for "${expectedId}"` : ''} must be a JSON object.`);
  }
  const id = value.id;
  if (typeof id !== 'string' || !validAppId(id)) {
    throw new Error(`App manifest id "${String(id)}" must match /^[a-z][a-z0-9-]{0,63}$/ and not be "all".`);
  }
  if (expectedId !== undefined && id !== expectedId) {
    throw new Error(`App manifest id "${id}" does not match expected app directory "${expectedId}".`);
  }
  if (value.apiVersion !== 3) {
    throw new Error(`App "${id}" must declare apiVersion: 3 (got ${String(value.apiVersion)}).`);
  }

  for (const key of ['name', 'version', 'description', 'apiVersionLabel', 'contextVersion'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') {
      throw new Error(`App "${id}".${key} must be a string.`);
    }
  }
  if (value.category !== undefined) {
    if (typeof value.category !== 'string' || !(VALID_APP_CATEGORIES as readonly string[]).includes(value.category)) {
      throw new Error(`App "${id}".category must be one of ${VALID_APP_CATEGORIES.join(', ')}.`);
    }
  }
  if (value.catalogFile !== undefined) {
    if (typeof value.catalogFile !== 'string') throw new Error(`App "${id}".catalogFile must be a string.`);
    validateSafeRelativePath(value.catalogFile, `App "${id}".catalogFile`);
  }
  if (value.defaultInstancePrefix !== undefined) {
    if (
      typeof value.defaultInstancePrefix !== 'string'
      || value.defaultInstancePrefix.includes('__')
      || !/^[a-z][a-z0-9_]{0,15}$/.test(value.defaultInstancePrefix)
    ) {
      throw new Error(`App "${id}".defaultInstancePrefix must match /^[a-z][a-z0-9_]{0,15}$/ without "__".`);
    }
  }
  let extraOperations: string[] | undefined;
  if (value.extraOperations !== undefined) {
    if (
      !Array.isArray(value.extraOperations)
      || value.extraOperations.some(item => typeof item !== 'string' || !item.trim() || item.length > 512)
    ) {
      throw new Error(`App "${id}".extraOperations must be an array of non-empty operation names (<= 512 chars).`);
    }
    extraOperations = [...new Set(value.extraOperations as string[])];
  }
  if (value.defaultEnabled !== undefined && typeof value.defaultEnabled !== 'boolean') {
    throw new Error(`App "${id}".defaultEnabled must be a boolean.`);
  }

  let traits: AppTraits | undefined;
  if (value.traits !== undefined) {
    if (!isPlainObject(value.traits)) throw new Error(`App "${id}".traits must be an object.`);
    const rawTraits = value.traits;
    if (rawTraits.multiInstance !== undefined && typeof rawTraits.multiInstance !== 'boolean') {
      throw new Error(`App "${id}".traits.multiInstance must be a boolean.`);
    }
    if (rawTraits.reload !== undefined && (typeof rawTraits.reload !== 'string' || !(VALID_RELOAD_MODES as readonly string[]).includes(rawTraits.reload))) {
      throw new Error(`App "${id}".traits.reload must be "hot" or "restart".`);
    }
    if (rawTraits.essential !== undefined && typeof rawTraits.essential !== 'boolean') {
      throw new Error(`App "${id}".traits.essential must be a boolean.`);
    }
    let account: AppAccountTrait | undefined;
    if (rawTraits.account !== undefined) {
      if (!isPlainObject(rawTraits.account)) throw new Error(`App "${id}".traits.account must be an object.`);
      const rawAccount = rawTraits.account;
      if (typeof rawAccount.platform !== 'string' || !PLATFORM_ID_PATTERN.test(rawAccount.platform)) {
        throw new Error(`App "${id}".traits.account.platform must match /^[a-z][a-z0-9_-]{0,63}$/.`);
      }
      if (rawAccount.accountIdPattern !== undefined) {
        if (typeof rawAccount.accountIdPattern !== 'string' || !rawAccount.accountIdPattern.trim()) {
          throw new Error(`App "${id}".traits.account.accountIdPattern must be a non-empty RegExp string.`);
        }
        try {
          new RegExp(rawAccount.accountIdPattern);
        } catch (error) {
          throw new Error(`App "${id}".traits.account.accountIdPattern is not a valid RegExp: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (rawAccount.required !== undefined && typeof rawAccount.required !== 'boolean') {
        throw new Error(`App "${id}".traits.account.required must be a boolean.`);
      }
      if (rawAccount.defaultTokenEnv !== undefined) {
        if (typeof rawAccount.defaultTokenEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(rawAccount.defaultTokenEnv)) {
          throw new Error(`App "${id}".traits.account.defaultTokenEnv must use environment variable name syntax.`);
        }
      }
      if (rawAccount.tokenOptional !== undefined && typeof rawAccount.tokenOptional !== 'boolean') {
        throw new Error(`App "${id}".traits.account.tokenOptional must be a boolean.`);
      }
      if (rawAccount.tokenFormat !== undefined && rawAccount.tokenFormat !== 'non-empty' && rawAccount.tokenFormat !== 'id-token') {
        throw new Error(`App "${id}".traits.account.tokenFormat must be non-empty or id-token.`);
      }
      account = {
        platform: rawAccount.platform,
        ...(rawAccount.accountIdPattern !== undefined ? { accountIdPattern: rawAccount.accountIdPattern } : {}),
        ...(rawAccount.required !== undefined ? { required: rawAccount.required } : {}),
        ...(rawAccount.defaultTokenEnv !== undefined ? { defaultTokenEnv: rawAccount.defaultTokenEnv } : {}),
        ...(rawAccount.tokenOptional !== undefined ? { tokenOptional: rawAccount.tokenOptional } : {}),
        ...(rawAccount.tokenFormat !== undefined ? { tokenFormat: rawAccount.tokenFormat } : {}),
      };
    }
    let credential: AppCredentialTrait | undefined;
    if (rawTraits.credential !== undefined) {
      if (!isPlainObject(rawTraits.credential)) throw new Error(`App "${id}".traits.credential must be an object.`);
      const rawCred = rawTraits.credential;
      for (const key of Object.keys(rawCred)) {
        if (!ALLOWED_CREDENTIAL_TRAIT_KEYS.has(key)) {
          throw new Error(`App "${id}".traits.credential contains unknown field "${key}".`);
        }
      }
      if (rawCred.aliasField !== undefined && (typeof rawCred.aliasField !== 'string' || !rawCred.aliasField.trim())) {
        throw new Error(`App "${id}".traits.credential.aliasField must be a non-empty string.`);
      }
      if (rawCred.defaultEnv !== undefined && (typeof rawCred.defaultEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(rawCred.defaultEnv))) {
        throw new Error(`App "${id}".traits.credential.defaultEnv must use environment variable name syntax.`);
      }
      if (rawCred.providerField !== undefined && (typeof rawCred.providerField !== 'string' || !rawCred.providerField.trim())) {
        throw new Error(`App "${id}".traits.credential.providerField must be a non-empty string.`);
      }
      let providerDefaultEnvs: Record<string, string> | undefined;
      if (rawCred.providerDefaultEnvs !== undefined) {
        if (!isPlainObject(rawCred.providerDefaultEnvs)) {
          throw new Error(`App "${id}".traits.credential.providerDefaultEnvs must be an object.`);
        }
        if (typeof rawCred.providerField !== 'string' || !rawCred.providerField.trim()) {
          throw new Error(`App "${id}".traits.credential.providerDefaultEnvs requires traits.credential.providerField.`);
        }
        providerDefaultEnvs = {};
        for (const [providerKey, envName] of Object.entries(rawCred.providerDefaultEnvs)) {
          if (!providerKey.trim()) {
            throw new Error(`App "${id}".traits.credential.providerDefaultEnvs keys must be non-empty strings.`);
          }
          if (typeof envName !== 'string' || !CREDENTIAL_ENV_PATTERN.test(envName)) {
            throw new Error(`App "${id}".traits.credential.providerDefaultEnvs["${providerKey}"] must use environment variable name syntax.`);
          }
          providerDefaultEnvs[providerKey] = envName;
        }
      }
      if (
        rawCred.precedence !== undefined
        && (typeof rawCred.precedence !== 'string' || !(VALID_CREDENTIAL_PRECEDENCES as readonly string[]).includes(rawCred.precedence))
      ) {
        throw new Error(`App "${id}".traits.credential.precedence must be one of ${VALID_CREDENTIAL_PRECEDENCES.join(', ')}.`);
      }
      if (
        rawCred.policy !== undefined
        && (typeof rawCred.policy !== 'string' || !(VALID_CREDENTIAL_POLICIES as readonly string[]).includes(rawCred.policy))
      ) {
        throw new Error(`App "${id}".traits.credential.policy must be one of ${VALID_CREDENTIAL_POLICIES.join(', ')}.`);
      }
      const diagnostic = rawCred.missingDiagnostic;
      if (diagnostic !== undefined && diagnostic !== 'warning' && diagnostic !== 'error'
        && (!isPlainObject(diagnostic) || !rawCred.providerField
          || Object.values(diagnostic).some(value => value !== 'warning' && value !== 'error'))) {
        throw new Error(`App "${id}".traits.credential.missingDiagnostic must be warning, error, or a provider map.`);
      }
      credential = {
        ...(diagnostic !== undefined ? { missingDiagnostic: diagnostic as AppCredentialTrait['missingDiagnostic'] } : {}),
        ...(rawCred.aliasField !== undefined ? { aliasField: rawCred.aliasField.trim() } : {}),
        ...(rawCred.defaultEnv !== undefined ? { defaultEnv: rawCred.defaultEnv } : {}),
        ...(rawCred.providerField !== undefined ? { providerField: rawCred.providerField.trim() } : {}),
        ...(providerDefaultEnvs !== undefined ? { providerDefaultEnvs } : {}),
        ...(rawCred.precedence !== undefined ? { precedence: rawCred.precedence as AppCredentialPrecedence } : {}),
        ...(rawCred.policy !== undefined ? { policy: rawCred.policy as AppCredentialPolicy } : {}),
      };
    }
    traits = {
      ...(rawTraits.multiInstance !== undefined ? { multiInstance: rawTraits.multiInstance } : {}),
      ...(rawTraits.reload !== undefined ? { reload: rawTraits.reload as AppReloadMode } : {}),
      ...(rawTraits.essential !== undefined ? { essential: rawTraits.essential } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(credential !== undefined ? { credential } : {}),
    };
  }

  let provides: string[] | undefined;
  if (value.provides !== undefined) {
    if (
      !Array.isArray(value.provides)
      || value.provides.some(item => typeof item !== 'string' || !CAPABILITY_ID_PATTERN.test(item))
    ) {
      throw new Error(`App "${id}".provides must be an array of capability IDs matching /^[a-z][a-zA-Z0-9._-]{0,63}$/.`);
    }
    provides = [...new Set(value.provides as string[])];
  }

  let requires: string[] | undefined;
  if (value.requires !== undefined) {
    if (
      !Array.isArray(value.requires)
      || value.requires.some(item => typeof item !== 'string' || !CAPABILITY_ID_PATTERN.test(item))
    ) {
      throw new Error(`App "${id}".requires must be an array of capability IDs matching /^[a-z][a-zA-Z0-9._-]{0,63}$/.`);
    }
    requires = [...new Set(value.requires as string[])];
  }

  let manifestPermissions: AppManifestPermissions | undefined;
  if (value.permissions !== undefined) {
    if (!isPlainObject(value.permissions)) {
      throw new Error(`App "${id}".permissions must be an object.`);
    }
    const rawPerm = value.permissions;
    for (const key of Object.keys(rawPerm)) {
      if (!ALLOWED_PERMISSION_KEYS.has(key)) {
        throw new Error(`App "${id}".permissions contains unknown field "${key}".`);
      }
    }
    let network: string[] | undefined;
    if (rawPerm.network !== undefined) {
      if (!Array.isArray(rawPerm.network)) {
        throw new Error(`App "${id}".permissions.network must be an array of host patterns.`);
      }
      network = [...new Set(rawPerm.network.map(entry => normalizeNetworkPattern(entry, `App "${id}".permissions.network`)))];
    }
    let history: AppHistoryPermission | undefined;
    if (rawPerm.history !== undefined) {
      if (typeof rawPerm.history !== 'string' || !(VALID_HISTORY_PERMISSIONS as readonly string[]).includes(rawPerm.history)) {
        throw new Error(`App "${id}".permissions.history must be one of ${VALID_HISTORY_PERMISSIONS.join(', ')}.`);
      }
      history = rawPerm.history as AppHistoryPermission;
    }
    let peerCapabilities: string[] | undefined;
    if (rawPerm.peerCapabilities !== undefined) {
      if (
        !Array.isArray(rawPerm.peerCapabilities)
        || rawPerm.peerCapabilities.some(item => typeof item !== 'string' || !CAPABILITY_ID_PATTERN.test(item))
      ) {
        throw new Error(`App "${id}".permissions.peerCapabilities must be an array of capability IDs matching /^[a-z][a-zA-Z0-9._-]{0,63}$/.`);
      }
      peerCapabilities = [...new Set(rawPerm.peerCapabilities as string[])];
    }
    let credentials: string[] | undefined;
    if (rawPerm.credentials !== undefined) {
      if (
        !Array.isArray(rawPerm.credentials)
        || rawPerm.credentials.some(item => typeof item !== 'string' || !CREDENTIAL_ENV_PATTERN.test(item))
      ) {
        throw new Error(`App "${id}".permissions.credentials must be an array of environment variable names.`);
      }
      credentials = [...new Set(rawPerm.credentials as string[])];
    }
    manifestPermissions = {
      ...(network !== undefined ? { network } : {}),
      ...(history !== undefined ? { history } : {}),
      ...(peerCapabilities !== undefined ? { peerCapabilities } : {}),
      ...(credentials !== undefined ? { credentials } : {}),
    };
  }

  if (value.defaults !== undefined && !isPlainObject(value.defaults)) {
    throw new Error(`App "${id}".defaults must be an object.`);
  }
  if (value.configSchema !== undefined) {
    if (!isPlainObject(value.configSchema) || value.configSchema.type !== 'object') {
      throw new Error(`App "${id}".configSchema must be an object schema with type: "object".`);
    }
    validateSchemaStructure(value.configSchema, `App "${id}".configSchema`);
    if (traits?.credential) {
      const properties = isPlainObject(value.configSchema.properties)
        ? (value.configSchema.properties as Record<string, JsonSchema>)
        : undefined;
      if (traits.credential.aliasField) {
        const aliasProp = properties?.[traits.credential.aliasField];
        if (!isPlainObject(aliasProp) || aliasProp.type !== 'string' || aliasProp.credential !== true) {
          throw new Error(
            `App "${id}".traits.credential.aliasField "${traits.credential.aliasField}" must reference a top-level string configSchema property with credential: true.`,
          );
        }
      }
      if (traits.credential.providerField && (!properties || !Object.hasOwn(properties, traits.credential.providerField))) {
        throw new Error(
          `App "${id}".traits.credential.providerField "${traits.credential.providerField}" must reference a top-level configSchema property.`,
        );
      }
    }
  }

  if (value.chatPresentation !== undefined && (value.category !== 'chat' || !traits?.account)) {
    throw new Error(`App "${id}".chatPresentation requires a chat App with an account trait.`);
  }
  const manifest: AppManifest = {
    ...(value.management !== undefined ? { management: validateManagement(value.management) } : {}),
    ...(value.chatPresentation !== undefined ? { chatPresentation: validateChatPresentation(value.chatPresentation) } : {}),
    id,
    apiVersion: 3,
    ...(value.name !== undefined ? { name: value.name as string } : {}),
    ...(value.version !== undefined ? { version: value.version as string } : {}),
    ...(value.description !== undefined ? { description: value.description as string } : {}),
    ...(value.category !== undefined ? { category: value.category as AppCategory } : {}),
    ...(value.apiVersionLabel !== undefined ? { apiVersionLabel: value.apiVersionLabel as string } : {}),
    ...(value.contextVersion !== undefined ? { contextVersion: value.contextVersion as string } : {}),
    ...(value.catalogFile !== undefined ? { catalogFile: value.catalogFile as string } : {}),
    ...(value.defaultInstancePrefix !== undefined ? { defaultInstancePrefix: value.defaultInstancePrefix as string } : {}),
    ...(extraOperations !== undefined ? { extraOperations } : {}),
    ...(value.defaultEnabled !== undefined ? { defaultEnabled: value.defaultEnabled as boolean } : {}),
    ...(traits !== undefined ? { traits } : {}),
    ...(provides !== undefined ? { provides } : {}),
    ...(requires !== undefined ? { requires } : {}),
    ...(manifestPermissions !== undefined ? { permissions: manifestPermissions } : {}),
    ...(value.views !== undefined ? { views: validateViews(value.views, `App "${id}".views`) } : {}),
    ...(value.defaults !== undefined ? { defaults: value.defaults as Record<string, unknown> } : {}),
    ...(value.configSchema !== undefined ? { configSchema: value.configSchema as JsonSchema } : {}),
  };

  if (value.contributes !== undefined) validateContributions(value.contributes, manifest);
  return structuredClone(manifest);
}

function validateViews(raw: unknown, label: string): AppDeclarativeView[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${label} must be an array of view descriptors.`);
  }
  const seenViewIds = new Set<string>();
  return raw.map((rawView, index) => {
    const viewLabel = `${label}[${index}]`;
    if (!isPlainObject(rawView)) {
      throw new Error(`${viewLabel} must be an object.`);
    }
    for (const key of Object.keys(rawView)) {
      if (!ALLOWED_VIEW_KEYS.has(key)) {
        throw new Error(`${viewLabel} contains unknown field "${key}".`);
      }
    }
    if (typeof rawView.id !== 'string' || !VIEW_ID_PATTERN.test(rawView.id)) {
      throw new Error(`${viewLabel}.id must match /^[a-z][a-z0-9_-]{0,63}$/.`);
    }
    if (seenViewIds.has(rawView.id)) {
      throw new Error(`${label} contains duplicate view id "${rawView.id}".`);
    }
    seenViewIds.add(rawView.id);
    if (typeof rawView.title !== 'string' || !rawView.title.trim() || rawView.title.length > 120) {
      throw new Error(`${viewLabel}.title must be a non-empty string of at most 120 characters.`);
    }
    if (rawView.titleZh !== undefined && (typeof rawView.titleZh !== 'string' || !rawView.titleZh.trim() || rawView.titleZh.length > 120)) {
      throw new Error(`${viewLabel}.titleZh must be a non-empty string of at most 120 characters.`);
    }
    if (rawView.description !== undefined && (typeof rawView.description !== 'string' || rawView.description.length > 500)) {
      throw new Error(`${viewLabel}.description must be a string of at most 500 characters.`);
    }
    if (rawView.descriptionZh !== undefined && (typeof rawView.descriptionZh !== 'string' || rawView.descriptionZh.length > 500)) {
      throw new Error(`${viewLabel}.descriptionZh must be a string of at most 500 characters.`);
    }
    if (typeof rawView.layout !== 'string' || !(VALID_VIEW_LAYOUTS as readonly string[]).includes(rawView.layout)) {
      throw new Error(`${viewLabel}.layout must be one of ${VALID_VIEW_LAYOUTS.join(', ')}.`);
    }
    if (typeof rawView.manageCommand !== 'string' || !VIEW_MANAGE_COMMAND_PATTERN.test(rawView.manageCommand)) {
      throw new Error(`${viewLabel}.manageCommand must match ${VIEW_MANAGE_COMMAND_PATTERN} (only read-only "view" or "read" commands are allowed).`);
    }
    if (rawView.mediaCommand !== undefined && (typeof rawView.mediaCommand !== 'string' || !VIEW_MANAGE_COMMAND_PATTERN.test(rawView.mediaCommand))) {
      throw new Error(`${viewLabel}.mediaCommand must match ${VIEW_MANAGE_COMMAND_PATTERN} (only read-only "view" or "read" commands are allowed).`);
    }
    const detail = rawView.detail;
    if (detail !== undefined && (rawView.layout !== 'list' || !isPlainObject(detail)
      || detail.kind !== 'text' || detail.manageCommand !== 'read'
      || Object.keys(detail).some(key => key !== 'kind' && key !== 'manageCommand'))) {
      throw new Error(`${viewLabel}.detail requires a list with kind "text" and manageCommand "read".`);
    }
    return {
      id: rawView.id,
      ...(detail !== undefined ? { detail: { kind: 'text', manageCommand: 'read' } as const } : {}),
      title: rawView.title.trim(),
      ...(rawView.titleZh !== undefined ? { titleZh: rawView.titleZh.trim() } : {}),
      ...(rawView.description !== undefined ? { description: rawView.description } : {}),
      ...(rawView.descriptionZh !== undefined ? { descriptionZh: rawView.descriptionZh } : {}),
      layout: rawView.layout as AppDeclarativeViewLayout,
      manageCommand: rawView.manageCommand,
      ...(rawView.mediaCommand !== undefined ? { mediaCommand: rawView.mediaCommand } : {}),
    };
  });
}

/** Descriptors only. The host selects the controls, request protocol and instance namespace. */
function validateContributions(raw: unknown, manifest: AppManifest): void {
  const root = `App "${manifest.id}".contributes`;
  function object(value: unknown, label: string, allowed: string[]) {
    if (!isPlainObject(value)) throw new Error(`${label} must be an object.`);
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) throw new Error(`${label} contains unknown field "${key}".`);
    }
    return value;
  }
  const source = object(raw, root, ['models', 'settings', 'views', 'navigation', 'widgets', 'actions',
    'operations', 'composer', 'collections', 'activities', 'media']);
  const result: AppContributions = {};
  for (const [kind, items] of Object.entries(source)) {
    if (kind === 'composer') continue;
    const limit = kind === 'operations' ? 512 : 32;
    if (!Array.isArray(items) || items.length > limit) {
      throw new Error(`${root}.${kind} must be an array of at most ${limit} entries.`);
    }
  }

  // Existing view consumers read manifest.views. Accept an identical projection on revalidation.
  const views = new Map(manifest.views?.map(view => [view.id, view]));
  if (source.views !== undefined) {
    result.views = validateViews(source.views, root + '.views');
    for (const view of result.views) {
      const prior = views.get(view.id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(view)) {
        throw new Error(`${root}.views conflicts with view "${view.id}".`);
      }
      views.set(view.id, view);
    }
    manifest.views = [...views.values()];
  }

  if (source.media !== undefined) result.media = validateMediaReferences(source.media, manifest);
  if (source.composer !== undefined) result.composer = validateComposer(source.composer, manifest, result.media);
  if (source.collections !== undefined) result.collections = validateCollections(source.collections, manifest);
  if (source.activities !== undefined) result.activities = validateActivities(source.activities, manifest);

  function entries<K extends 'models' | 'settings' | 'navigation' | 'widgets' | 'actions' | 'operations'>(kind: K, keys: string[],
    parse: (item: Record<string, unknown>, label: string) => Omit<NonNullable<AppContributions[K]>[number], 'id' | 'title'>,
  ) {
    const items = source[kind];
    if (!Array.isArray(items)) return;
    const ids = new Set<string>();
    result[kind] = items.map((entry, i) => {
      const label = `${root}.${kind}[${i}]`;
      const item = object(entry, label, ['id', 'title', ...keys]);
      const pattern = kind === 'operations' ? /^[A-Za-z0-9_.-]{1,128}$/ : VIEW_ID_PATTERN;
      if (typeof item.id !== 'string' || !pattern.test(item.id) || ids.has(item.id)) {
        throw new Error(`${label}.id must be unique and match ${pattern}.`);
      }
      ids.add(item.id);
      if (!isAppLabel(item.title, 120)) throw new Error(`${label}.title needs English and Chinese labels.`);
      return { id: item.id, title: item.title, ...parse(item, label) };
    }) as AppContributions[K];
  }

  const properties = manifest.configSchema?.properties;
  function field(name: unknown, label: string, stringOnly = false) {
    const property = typeof name === 'string' && isPlainObject(properties) && Object.hasOwn(properties, name)
      ? properties[name] : undefined;
    if (typeof name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(name)
      || name === 'constructor' || name === 'prototype' || !isPlainObject(property)
      || property.credential === true || property.readOnly === true || (stringOnly && property.type !== 'string')) {
      throw new Error(`${label} must reference a writable, non-credential ${stringOnly ? 'string ' : ''}field in configSchema.properties.`);
    }
    return name;
  }
  function fields(value: unknown, label: string, bound: string[] = []) {
    if (!Array.isArray(value) || (!bound.length && !value.length) || value.length > 64) {
      throw new Error(`${label}.fields must list up to 64 settings.`);
    }
    const seen = new Set(bound);
    return value.map((key, i) => {
      const name = field(key, `${label}.fields[${i}]`);
      if (seen.has(name)) throw new Error(`${label}.fields repeats "${name}".`);
      seen.add(name);
      return name;
    });
  }
  entries('operations', [], () => ({}));
  if (result.operations?.length) {
    // One canonical label map for the daemon, offline WebUI and permission editor.
    const operations = new Map(Object.entries(manifest.management?.operations ?? {}));
    for (const { id, title } of result.operations) {
      const previous = operations.get(id);
      if (previous && (previous.en !== title.en || previous.zh !== title.zh)) {
        throw new Error(`${root}.operations conflicts with management.operations.${id}.`);
      }
      operations.set(id, title);
    }
    manifest.management = validateManagement({ ...manifest.management, operations: Object.fromEntries(operations) });
  }
  entries('settings', ['fields'], (item, label) => ({ fields: fields(item.fields, label) }));
  entries('models', ['capability', 'protocol', 'bindings', 'fields'], (item, label) => {
    const { credential, account } = manifest.traits ?? {};
    if (account || !credential || (credential.precedence ?? 'token-first') !== 'token-first') {
      throw new Error(`${label} requires token-first traits.credential and no account trait.`);
    }
    if (typeof item.capability !== 'string' || !CAPABILITY_ID_PATTERN.test(item.capability)) {
      throw new Error(`${label}.capability must match ${CAPABILITY_ID_PATTERN}.`);
    }
    if (item.protocol !== 'openai-compatible' && item.protocol !== 'manual') {
      throw new Error(`${label}.protocol must be openai-compatible or manual.`);
    }
    const bindings = object(item.bindings, label + '.bindings', ['model', 'baseUrl', 'credential']);
    if (bindings.credential !== 'tokenEnv') throw new Error(`${label}.bindings.credential must be tokenEnv.`);
    function binding(key: string) {
      const path = bindings[key];
      const name = typeof path === 'string' && path.startsWith('settings.') ? path.slice('settings.'.length) : undefined;
      return field(name, `${label}.bindings.${key}`, true);
    }
    const model = binding('model'), baseUrl = binding('baseUrl');
    if (model === baseUrl) throw new Error(`${label}.bindings must use distinct settings for model and baseUrl.`);
    return {
      capability: item.capability,
      protocol: item.protocol,
      bindings: { model: `settings.${model}`, baseUrl: `settings.${baseUrl}`, credential: 'tokenEnv' },
      ...(item.fields !== undefined ? { fields: fields(item.fields, label, [model, baseUrl]) } : {}),
    } as const;
  });
  for (const kind of ['navigation', 'widgets'] as const) {
    entries(kind, ['view'], (item, label) => {
      if (typeof item.view !== 'string' || !views.has(item.view)) {
        throw new Error(`${label}.view must reference a declared view.`);
      }
      return { view: item.view };
    });
  }
  entries('actions', ['command', 'confirm'], (item, label) => {
    if (typeof item.command !== 'string' || !/^action_[a-z][a-z0-9_]{0,55}$/.test(item.command)) {
      throw new Error(`${label}.command must be an action_ management command.`);
    }
    if (!isAppLabel(item.confirm, 500)) throw new Error(`${label}.confirm needs English and Chinese labels.`);
    return { command: item.command as `action_${string}`, confirm: item.confirm };
  });
  manifest.contributes = result;
}

/**
 * Format a model-facing tool name for an App Instance operation:
 * - `multiInstance: true`: ALWAYS `<instanceId>__<op>` (no single-instance unprefixed exceptions).
 * - `multiInstance: false`: unprefixed `<op>`.
 */
export function formatAppToolName(instanceId: string, op: string, multiInstance: boolean): string {
  if (typeof op !== 'string' || !op || op.length > 512) {
    throw new Error('Operation identifiers must be non-empty strings of at most 512 characters.');
  }
  if (multiInstance) {
    if (
      typeof instanceId !== 'string'
      || instanceId === 'all'
      || instanceId.includes('__')
      || !MULTI_INSTANCE_ID_PATTERN.test(instanceId)
    ) {
      throw new Error(
        `Invalid multi-instance ID "${String(instanceId)}": must use 1-24 lowercase letters, digits, or single underscores (not "all").`,
      );
    }
    const readable = `${instanceId}__${op.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    return readable.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(op)
      ? readable
      : `${readable.slice(0, 51)}_${createHash('sha256').update(op).digest('hex').slice(0, 12)}`;
  }
  if (!validAppId(instanceId)) {
    throw new Error(`Invalid singleton instance ID "${String(instanceId)}".`);
  }
  if (op.length <= 64 && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(op)) {
    return op;
  }
  const sanitized = op.replace(/[^a-zA-Z0-9_-]/g, '_');
  const prefixed = /^[a-zA-Z]/.test(sanitized) ? sanitized : `op_${sanitized}`;
  return `${prefixed.slice(0, 51)}_${createHash('sha256').update(op).digest('hex').slice(0, 12)}`;
}

export function permitsOperation(permissions: AppPermissions, operation: string): boolean {
  return !permissions.deny.includes(operation) && (permissions.allow === '*' || permissions.allow.includes(operation));
}

export function validateAppCatalog(value: unknown, label = 'catalog.json'): AppCatalogFile {
  if (!isPlainObject(value)) throw new Error(`${label} must be a JSON object.`);

  let source: AppCatalogSource | undefined;
  if (value.source !== undefined) {
    if (!isPlainObject(value.source)) throw new Error(`${label}.source must be an object.`);
    if (typeof value.source.name !== 'string' || !value.source.name.trim()) {
      throw new Error(`${label}.source.name must be a non-empty string.`);
    }
    if (typeof value.source.version !== 'string' || !value.source.version.trim()) {
      throw new Error(`${label}.source.version must be a non-empty string.`);
    }
    if (value.source.license !== undefined && typeof value.source.license !== 'string') {
      throw new Error(`${label}.source.license must be a string.`);
    }
    if (value.source.url !== undefined && typeof value.source.url !== 'string') {
      throw new Error(`${label}.source.url must be a string.`);
    }
    source = value.source as AppCatalogSource;
  }

  if (!Array.isArray(value.actions)) {
    throw new Error(`${label}.actions must be an array.`);
  }
  const seen = new Set<string>();
  const actions: AppCatalogAction[] = [];
  for (let i = 0; i < value.actions.length; i++) {
    const raw = value.actions[i];
    if (!isPlainObject(raw)) throw new Error(`${label}.actions[${i}] must be an object.`);
    if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 512) {
      throw new Error(`${label}.actions[${i}].name must be a non-empty string of at most 512 characters.`);
    }
    if (seen.has(raw.name)) {
      throw new Error(`${label} contains duplicate action "${raw.name}".`);
    }
    seen.add(raw.name);
    if (typeof raw.readOnly !== 'boolean') {
      throw new Error(`${label}.actions["${raw.name}"].readOnly must be a boolean.`);
    }
    if (!isPlainObject(raw.inputSchema) || raw.inputSchema.type !== 'object') {
      throw new Error(`${label}.actions["${raw.name}"].inputSchema must be an object schema with type: "object".`);
    }
    for (const key of ['category', 'summary', 'returns'] as const) {
      if (raw[key] !== undefined && typeof raw[key] !== 'string') {
        throw new Error(`${label}.actions["${raw.name}"].${key} must be a string.`);
      }
    }
    if (raw.recordResult !== undefined && typeof raw.recordResult !== 'boolean') {
      throw new Error(`${label}.actions["${raw.name}"].recordResult must be a boolean.`);
    }
    if (raw.stream !== undefined && typeof raw.stream !== 'boolean') {
      throw new Error(`${label}.actions["${raw.name}"].stream must be a boolean.`);
    }
    if (raw.invariants !== undefined && (!Array.isArray(raw.invariants) || raw.invariants.some(item => typeof item !== 'string'))) {
      throw new Error(`${label}.actions["${raw.name}"].invariants must be an array of strings.`);
    }
    if (raw.returnsSchema !== undefined && !isPlainObject(raw.returnsSchema)) {
      throw new Error(`${label}.actions["${raw.name}"].returnsSchema must be an object.`);
    }
    if (raw.examples !== undefined) {
      if (
        !Array.isArray(raw.examples)
        || raw.examples.some(
          ex =>
            !isPlainObject(ex)
            || typeof ex.summary !== 'string'
            || !isPlainObject(ex.params)
            || (ex.notes !== undefined && typeof ex.notes !== 'string'),
        )
      ) {
        throw new Error(`${label}.actions["${raw.name}"].examples must be an array of { summary, params, notes? }.`);
      }
    }
    actions.push(raw as unknown as AppCatalogAction);
  }

  let frequent: string[] | undefined;
  if (value.frequent !== undefined) {
    if (!Array.isArray(value.frequent) || value.frequent.some(item => typeof item !== 'string')) {
      throw new Error(`${label}.frequent must be an array of action names.`);
    }
    for (const name of value.frequent as string[]) {
      if (!seen.has(name)) {
        throw new Error(`${label}.frequent references unknown action "${name}".`);
      }
    }
    frequent = value.frequent as string[];
  }

  let defaultDeny: string[] | undefined;
  if (value.defaultDeny !== undefined) {
    if (!Array.isArray(value.defaultDeny) || value.defaultDeny.some(item => typeof item !== 'string')) {
      throw new Error(`${label}.defaultDeny must be an array of action names.`);
    }
    for (const name of value.defaultDeny as string[]) {
      if (!seen.has(name)) {
        throw new Error(`${label}.defaultDeny references unknown action "${name}".`);
      }
    }
    defaultDeny = value.defaultDeny as string[];
  }

  return structuredClone({
    ...(source !== undefined ? { source } : {}),
    ...(frequent !== undefined ? { frequent } : {}),
    ...(defaultDeny !== undefined ? { defaultDeny } : {}),
    actions,
  });
}

/** Build a `ctx.tool(...)` definition fragment straight from static `catalog.json` (single source of truth). */
export function catalogOperation(catalog: { readonly actions: readonly (Pick<AppCatalogAction, 'name' | 'summary' | 'readOnly' | 'inputSchema'> & { review?: boolean })[] }, name: string) {
  const action = catalog.actions.find(item => item.name === name);
  if (!action) throw new Error(`Catalog is missing operation "${name}".`);
  return {
    name,
    description: action.summary ?? name,
    parameters: action.inputSchema,
    readOnly: action.readOnly,
    ...(action.review ? { review: true } : {}),
  };
}
