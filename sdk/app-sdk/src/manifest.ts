import { createHash } from 'node:crypto';
import type {
  AppCatalogAction,
  AppCatalogFile,
  AppCatalogSource,
  AppPermissions,
} from './types.js';

const APP_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const MULTI_INSTANCE_ID_PATTERN = /^[a-z][a-z0-9_]{0,23}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validAppId(id: string): boolean {
  return typeof id === 'string' && id !== 'all' && APP_ID_PATTERN.test(id);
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

  return structuredClone({
    ...(source !== undefined ? { source } : {}),
    ...(frequent !== undefined ? { frequent } : {}),
    actions,
  });
}
