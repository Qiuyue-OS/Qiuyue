/**
 * Unified native catalog binder & deferred tool support (ADR-0023 + ADR-0008 + `src/schema.ts`).
 *
 * Binds `AppNativeCatalog` operations into model-facing tools using strict naming:
 * - `multiInstance: true` => ALWAYS `<instanceId>__<op>`
 * - `multiInstance: false` => unprefixed `<op>`
 */
import { validateToolArguments, type ToolCall } from '@earendil-works/pi-ai';
import type { TSchema } from 'typebox';
import type {
  AppAccount,
  AppNativeCatalog,
  AppPermissions,
} from './app-sdk.js';
import {
  formatAppToolName,
  normalizeToolPermissions,
  permitsOperation,
  validateToolPermissions,
} from './app-manifest.js';
import { conversationPolicyMode, type PoliciesConfig } from './domain.js';
import { conversationRef } from './identity.js';
import {
  ActionNotDispatchedError,
  type NativeActionDefinition,
} from './platform.js';
import type { PluginTool } from './tool-runtime.js';
import { sanitizeToolSchema } from './schema.js';
import type { ToolRuntime } from './tool-runtime.js';

/** Omit repeated prose from model tool declarations without removing any parameter or constraint. */
export function compactCatalogSchema(value: unknown, inPropertyMap = false): any {
  if (Array.isArray(value)) return value.map(item => compactCatalogSchema(item, false));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => inPropertyMap || !['description', 'title'].includes(key))
      .map(([key, item]) => [
        key,
        !inPropertyMap && ['enum', 'const', 'default', 'examples'].includes(key)
          ? item
          : compactCatalogSchema(
              item,
              !inPropertyMap && ['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas'].includes(key),
            ),
      ]),
  );
}

/**
 * Validate and coerce native operation arguments via Pi's `validateToolArguments`.
 * Any failure occurs strictly before dispatch and throws `ActionNotDispatchedError` (ADR-0008).
 */
export function validateNativeCatalogArgs(name: string, schema: TSchema, args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new ActionNotDispatchedError(`Invalid native parameters for ${name}: expected an object.`);
  }
  try {
    return validateToolArguments(
      { name, description: '', parameters: schema },
      { type: 'toolCall', id: 'native', name, arguments: args as ToolCall['arguments'] },
    ) as Record<string, unknown>;
  } catch (error) {
    throw new ActionNotDispatchedError(error instanceof Error ? error.message : `Invalid native parameters for ${name}.`);
  }
}

export interface BoundNativeOperation {
  readonly toolName: string;
  readonly operation: string;
  readonly definition: NativeActionDefinition;
  readonly schema: TSchema;
  readonly deferred: boolean;
  readonly stale: boolean;
  readonly endsThought: boolean;
}

export interface BindNativeCatalogOptions {
  readonly instanceId: string;
  readonly appId: string;
  readonly multiInstance: boolean;
  readonly account?: AppAccount;
  readonly catalog: AppNativeCatalog;
  readonly permissions?: AppPermissions;
  readonly isActive: () => boolean;
  readonly lifetimeSignal: AbortSignal;
  readonly isForgotten?: (conversation: string, messageId: string) => boolean;
  /**
   * When true (default), validate every entry in `permissions` against `catalog.actions`.
   * Set to false when the caller validates permissions across the combined set of catalog + custom tools.
   */
  readonly validatePermissions?: boolean;
}

export interface BoundNativeCatalog {
  readonly instanceId: string;
  readonly appId: string;
  readonly multiInstance: boolean;
  readonly version: string;
  readonly account?: AppAccount;
  readonly permissions: Readonly<{ allow: '*' | readonly string[]; deny: readonly string[] }>;
  readonly promptNotes: readonly string[];
  readonly operations: ReadonlyMap<string, BoundNativeOperation>;
  readonly byOperation: ReadonlyMap<string, BoundNativeOperation>;
  readonly reviewTools: readonly string[];
  readonly chatActions: readonly string[];
  readonly staleActions: readonly string[];
  toolNameFor(operation: string): string | undefined;
  definition(toolName: string): NativeActionDefinition | undefined;
  definitionByOp(operation: string): NativeActionDefinition | undefined;
  allowed(toolName: string): boolean;
  allowedOperation(operation: string): boolean;
  chatTarget(toolName: string, args: Record<string, unknown>, policies?: PoliciesConfig): string | undefined;
  endsThought(toolName: string, details: unknown): boolean;
  execute(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  executeOperation(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  buildTools(runtime: ToolRuntime): PluginTool[];
}

export function bindNativeCatalog(options: BindNativeCatalogOptions): BoundNativeCatalog {
  const { instanceId, appId, multiInstance, account, catalog, isActive, lifetimeSignal } = options;
  if (!catalog || !Array.isArray(catalog.actions) || !catalog.actions.length) {
    throw new Error(`App instance "${instanceId}" catalog must provide a non-empty actions array.`);
  }
  if (typeof catalog.version !== 'string' || !catalog.version.trim()) {
    throw new Error(`App instance "${instanceId}" catalog must declare a non-empty version string.`);
  }
  if (typeof catalog.execute !== 'function') {
    throw new Error(`App instance "${instanceId}" catalog must provide an execute(operation, args, signal) function.`);
  }
  if (account) {
    // Validates platform/accountId shape against canonical identity rules.
    conversationRef(account, 'private', 'validation');
  }

  const permissions = normalizeToolPermissions(options.permissions);
  const operations = new Map<string, BoundNativeOperation>();
  const byOperation = new Map<string, BoundNativeOperation>();

  // Validate operation lists up front against actual action names.
  const actionNames = new Set<string>();
  for (const action of catalog.actions) {
    if (!action || typeof action.name !== 'string' || !action.name.trim()) {
      throw new Error(`App instance "${instanceId}" contains an operation with an invalid name.`);
    }
    if (actionNames.has(action.name)) {
      throw new Error(`App instance "${instanceId}" contains duplicate catalog operation "${action.name}".`);
    }
    if (!action.inputSchema || typeof action.inputSchema !== 'object' || action.inputSchema.type !== 'object') {
      throw new Error(`Catalog operation "${action.name}" in "${instanceId}" must declare an object inputSchema.`);
    }
    if (typeof action.readOnly !== 'boolean') {
      throw new Error(`Catalog operation "${action.name}" in "${instanceId}" must declare boolean readOnly.`);
    }
    if (action.recordResult !== undefined && typeof action.recordResult !== 'boolean') {
      throw new Error(`Catalog operation "${action.name}" in "${instanceId}" must declare boolean recordResult when provided.`);
    }
    actionNames.add(action.name);
  }

  if (options.validatePermissions !== false) {
    validateToolPermissions(permissions, { actions: catalog.actions });
  }

  const operationSet = (field: string, list: string[] | undefined): ReadonlySet<string> | undefined => {
    if (list === undefined) return undefined;
    if (!Array.isArray(list) || list.some(name => typeof name !== 'string' || !actionNames.has(name))) {
      throw new Error(`${field} in "${instanceId}" must list operations belonging to this catalog.`);
    }
    return new Set(list);
  };

  const frequent = operationSet('frequent', catalog.frequent);
  const defaultDeny = operationSet('defaultDeny', catalog.defaultDeny);
  const staleSet = operationSet('staleActions', catalog.staleActions);
  const endsThoughtSet = operationSet('endsThoughtActions', catalog.endsThoughtActions);

  for (const action of catalog.actions) {
    const toolName = formatAppToolName(instanceId, action.name, multiInstance);
    if (operations.has(toolName)) {
      throw new Error(`Duplicate formatted tool name "${toolName}" in app instance "${instanceId}".`);
    }
    const definition: NativeActionDefinition = {
      name: action.name,
      ...(action.summary !== undefined ? { summary: action.summary } : {}),
      ...(action.category !== undefined ? { category: action.category } : {}),
      inputSchema: action.inputSchema as TSchema,
      readOnly: action.readOnly,
      ...(action.recordResult !== undefined ? { recordResult: action.recordResult } : {}),
      ...(action.stream !== undefined ? { stream: action.stream } : {}),
      invariants: action.invariants ? [...action.invariants] : [],
      ...(action.returns !== undefined ? { returns: action.returns } : {}),
      ...(action.returnsSchema !== undefined ? { returnsSchema: action.returnsSchema } : {}),
      ...(action.examples !== undefined ? { examples: action.examples } : {}),
    };
    const schema = sanitizeToolSchema(compactCatalogSchema(action.inputSchema) as TSchema);
    const bound: BoundNativeOperation = {
      toolName,
      operation: action.name,
      definition,
      schema,
      deferred: frequent !== undefined && !frequent.has(action.name),
      stale: staleSet?.has(action.name) ?? false,
      endsThought: endsThoughtSet?.has(action.name) ?? false,
    };
    operations.set(toolName, bound);
    byOperation.set(action.name, bound);
  }

  const promptNotes = (catalog.promptNotes ?? [])
    .filter((note): note is string => typeof note === 'string' && note.trim().length > 0)
    .map(note => note.trim());

  const allowedOperation = (operation: string): boolean => {
    if (!byOperation.has(operation) || !permitsOperation(permissions, operation)) return false;
    if (defaultDeny?.has(operation) && permissions.allow === '*') return false;
    return true;
  };

  const allowed = (toolName: string): boolean => {
    const entry = operations.get(toolName);
    return entry !== undefined && allowedOperation(entry.operation);
  };

  const chatTarget = (toolName: string, args: Record<string, unknown>, policies?: PoliciesConfig): string | undefined => {
    if (!account || !catalog.conversation) return undefined;
    const entry = operations.get(toolName);
    if (!entry) return undefined;
    const chat = catalog.conversation(entry.operation, args);
    if (!chat) return undefined;
    if (!('possibleTypes' in chat)) return conversationRef(account, chat.type, chat.id);
    // An unknown alias might name any chat of this account. A numeric ID narrows
    // the check to the effective policy for each candidate type (ADR-0030).
    const blocked = chat.possibleTypes.some(type => {
      if (chat.id !== undefined) return conversationPolicyMode(policies, conversationRef(account, type, chat.id)) === 'observe-only';
      return Object.entries(policies?.conversations ?? {}).some(([pattern, rule]) => {
        if (rule.mode !== 'observe-only') return false;
        if (pattern === '*' || pattern === type) return true;
        const parts = pattern.split(':');
        return parts.length === 4 && [account.platform, encodeURIComponent(account.accountId), type]
          .every((part, i) => parts[i] === '*' || parts[i] === part);
      });
    });
    if (blocked) throw new ActionNotDispatchedError('Unresolved conversation may be observe-only. Resolve the chat before sending.');
    return undefined;
  };

  const endsThought = (toolName: string, details: unknown): boolean => {
    const entry = operations.get(toolName);
    if (!entry || !entry.endsThought) return false;
    const status = (details as { outcome?: string } | undefined)?.outcome;
    return status === undefined || status === 'success';
  };

  const references = (operation: string, args: Record<string, unknown>, item: unknown) =>
    account && catalog.messageReferences
      ? catalog.messageReferences(operation, args, item).map(ref => ({
          conversation: conversationRef(account, ref.type, ref.id), messageId: ref.messageId,
        }))
      : [];

  const executeEntry = async (entry: BoundNativeOperation, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    if (!isActive() || !allowedOperation(entry.operation)) {
      throw new ActionNotDispatchedError(`App instance "${instanceId}" is inactive or operation "${entry.operation}" is disabled.`);
    }
    const validated = validateNativeCatalogArgs(entry.toolName, entry.schema, args);
    const combined = AbortSignal.any([lifetimeSignal, ...(signal ? [signal] : [])]);
    const result = await catalog.execute(entry.operation, validated, combined);
    const { isForgotten } = options;
    if (!entry.definition.readOnly || !catalog.messageReferences || !isForgotten) return result;
    // Filter before returning even to another App. A remote history API can still return deleted local evidence.
    const keep = (item: unknown) => !references(entry.operation, validated, item)
      .some(ref => isForgotten(ref.conversation, ref.messageId));
    return Array.isArray(result) ? result.filter(keep) : keep(result) ? result : null;
  };

  const execute = async (toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    const entry = operations.get(toolName);
    if (!entry) {
      throw new ActionNotDispatchedError(`Unknown native operation "${toolName}" on app instance "${instanceId}".`);
    }
    return executeEntry(entry, args, signal);
  };

  const executeOperation = async (operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    const entry = byOperation.get(operation);
    if (!entry) {
      throw new ActionNotDispatchedError(`Unknown native operation "${operation}" on app instance "${instanceId}".`);
    }
    return executeEntry(entry, args, signal);
  };

  const contextTag = account
    ? `[${account.platform} account ${account.accountId}; ${instanceId}; API ${catalog.version}]`
    : `[${appId}; ${instanceId}; API ${catalog.version}]`;

  const buildTools = (runtime: ToolRuntime): PluginTool[] =>
    [...operations.values()].map(entry => {
      const summaryLine = (entry.definition.summary ?? entry.operation).split('\n')[0];
      const invariantsText = entry.definition.invariants.length ? ` ${entry.definition.invariants.join(' ')}` : '';
      const description = `${contextTag} ${summaryLine}\nNative operation: ${entry.operation}.${invariantsText} Parameters and results follow the native API; find_tools returns the full parameter documentation.`;
      return {
        ...runtime.tool(entry.toolName, description, entry.schema, async (args, signal) => {
          const validated = validateNativeCatalogArgs(entry.toolName, entry.schema, args);
          if (entry.definition.readOnly) {
            const queried = await runtime.query(entry.toolName, validated, signal);
            if (entry.definition.recordResult === false) {
              runtime.citeEventIds(instanceId, account, queried);
              const serialized = JSON.stringify({ result: queried });
              if (serialized.length > 12_000) {
                const preview = (JSON.stringify(queried) ?? 'null').slice(0, 12_000);
                return {
                  content: [{
                    type: 'text',
                    text: JSON.stringify({
                      truncated: true,
                      preview,
                      note: 'Result truncated to 12000 characters. Request a smaller limit or narrower filter to read more.',
                    }),
                  }],
                  details: {},
                };
              }
              return { content: [{ type: 'text', text: serialized }], details: {} };
            }
            const refs = catalog.messageReferences
              ? (Array.isArray(queried) ? queried : [queried]).flatMap(item => references(entry.operation, validated, item))
              : undefined;
            const recorded = runtime.record(`app:${instanceId}:${entry.operation}`, queried, undefined, refs);
            const serialized = JSON.stringify(recorded);
            if (serialized.length > 12_000) {
              const preview = (JSON.stringify(queried) ?? 'null').slice(0, 12_000);
              return {
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    sourceId: recorded.sourceId,
                    truncated: true,
                    preview,
                    note: `Result truncated to 12000 characters. Use read_event with id "${recorded.sourceId}" and offset to read more.`,
                  }),
                }],
                details: {},
              };
            }
            return { content: [{ type: 'text', text: serialized }], details: {} };
          }
          const { policies } = runtime.config;
          if (Object.values(policies?.conversations ?? {}).some(rule => rule.mode === 'observe-only')) {
            const target = chatTarget(entry.toolName, validated, policies);
            if (conversationPolicyMode(policies, target) === 'observe-only') {
              throw new ActionNotDispatchedError(`Blocked by operator conversation policy: ${target} is observe-only.`);
            }
          }
          const result = await runtime.action(
            entry.toolName,
            validated,
            dispatch => dispatch(entry.toolName, runtime.resolveMedia(validated, entry.toolName) as Record<string, unknown>),
            signal,
          );
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: { outcome: result.outcome.status } };
        }),
        available: () => allowed(entry.toolName),
        ...(entry.deferred ? { defer: true } : {}),
        documentation: () => entry.definition,
      };
    });

  return {
    instanceId,
    appId,
    multiInstance,
    version: catalog.version,
    ...(account ? { account } : {}),
    permissions,
    promptNotes,
    operations,
    byOperation,
    reviewTools: [...operations.values()].filter(op => op.definition.readOnly).map(op => op.toolName),
    chatActions: [...operations.values()].filter(op => !op.definition.readOnly).map(op => op.toolName),
    staleActions: [...operations.values()].filter(op => op.stale).map(op => op.toolName),
    toolNameFor: operation => byOperation.get(operation)?.toolName,
    definition: toolName => operations.get(toolName)?.definition,
    definitionByOp: operation => byOperation.get(operation)?.definition,
    allowed,
    allowedOperation,
    chatTarget,
    endsThought,
    execute,
    executeOperation,
    buildTools,
  };
}
