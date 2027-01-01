import { subscription } from './oauth-store.js';
import { bindModelSession } from './subscription.js';
import { Type } from 'typebox';
import {
  contentText,
  createInitialSystemMessage,
  normalizeContext,
  validateToolCall,
  type Api,
  type AssistantMessage,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
  type Tool,
  type ToolResultMessage,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { environmentCredential, type CredentialReader } from './credentials.js';
import { mergeConsecutiveUserMessages } from './context.js';
import { midConvoFlagsForApi } from './model-config.js';
import {
  addsToolsInPlace,
  createModelBackend,
  effectiveThinkingLevel,
  filterCompatForApi,
  initialThinkingLevel,
  resolveModelWithInfo,
  type ModelConfig,
} from './model.js';

/** Valid 32x32 solid red RGB PNG (96 bytes) for verifying base64 vision input. */
export const RED_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR42u3NsQkAAAjAsP7/tF7hIASyp6lTCQQCgUAgEAgEgi/BAjLD/C5w/SM9AAAAAElFTkSuQmCC';

export interface ProbeCheckResult {
  status: 'pass' | 'fail' | 'skip';
  ms: number;
  detail?: string;
  error?: string;
}

export interface ProbeReport {
  billingMode?: 'subscription';
  ok: boolean;
  provider: string;
  id: string;
  api: string;
  inheritedFrom?: string;
  supportedThinkingLevels: ModelThinkingLevel[];
  effectiveThinkingLevel: ModelThinkingLevel;
  checks: {
    basic: ProbeCheckResult;
    compactionOff: ProbeCheckResult;
    consecutiveUsers: ProbeCheckResult;
    vision: ProbeCheckResult;
    tools: ProbeCheckResult;
    strictTools: ProbeCheckResult;
    midConvoTools: ProbeCheckResult;
  };
  suggestedCompat: Record<string, unknown>;
  suggestedOptions: Partial<Pick<ModelConfig, 'mergeConsecutiveUsers' | 'deferredTools'>>;
  notes: string[];
}

export interface ProbeOptions {
  credential?: CredentialReader;
  requireVision?: boolean;
  timeoutMs?: number;
  checkMidConvoTools?: boolean;
  fetch?: typeof globalThis.fetch;
}

const testLimits = {
  connection: { plain: 1024, thinking: 4096 },
  probe: { plain: 256, thinking: 2048 },
  compaction: { plain: 512, thinking: 2048 },
};

/** Match the Agent's reasoning request, leaving room even if the provider maps off to a minimum. */
export function modelTestOptions(model: Model<Api>, mode: keyof typeof testLimits, requested?: ModelThinkingLevel): SimpleStreamOptions {
  const level = initialThinkingLevel(model, requested);
  const needsThinking = level !== 'off' || (model.reasoning && effectiveThinkingLevel(model) !== 'off');
  const limits = testLimits[mode];
  return {
    reasoning: level === 'off' ? undefined : level,
    maxTokens: Math.min(model.maxTokens, needsThinking ? limits.thinking : limits.plain),
    maxRetries: 0,
    cacheRetention: 'none',
  };
}

function replyText(message: AssistantMessage): string {
  return contentText(message.content, '').trim();
}

function failed(ms: number, error: string): ProbeCheckResult {
  return { status: 'fail', ms, error };
}

async function check(run: () => Promise<ProbeCheckResult>): Promise<ProbeCheckResult> {
  try {
    return await run();
  } catch (error) {
    return failed(0, error instanceof Error ? error.message : String(error));
  }
}

function diagnoseOpenAICompat(errorMessage: string): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (/developer|invalid[_ ]role|role.*must be|not one of.*system/i.test(errorMessage)) {
    patch.supportsDeveloperRole = false;
  }
  if (/max_completion_tokens/i.test(errorMessage)) {
    patch.maxTokensField = 'max_tokens';
  }
  if (/\bstore\b/i.test(errorMessage) && /unknown|unsupported|unexpected|unrecognized|extra|invalid/i.test(errorMessage)) {
    patch.supportsStore = false;
  }
  if (/stream_options|include_usage/i.test(errorMessage)) {
    patch.supportsUsageInStreaming = false;
  }
  if (/reasoning_effort/i.test(errorMessage)) {
    patch.supportsReasoningEffort = false;
  }
  if (/reasoning_content/i.test(errorMessage)) {
    patch.requiresReasoningContentOnAssistantMessages = true;
  }
  if (/\bname\b.*tool|tool.*missing.*name/i.test(errorMessage)) {
    patch.requiresToolResultName = true;
  }
  if (/assistant.*after.*tool|tool.*must.*assistant|alternat/i.test(errorMessage)) {
    patch.requiresAssistantAfterToolResult = true;
  }
  return patch;
}

/**
 * Probe a model/gateway configuration against real capabilities (connectivity, reasoning-off compaction,
 * consecutive user turns, vision, multi-turn tool replay, strict JSON schema tools, and optional
 * mid-conversation tool additions) and report actionable `compat` suggestions.
 */
export async function probeModel(config: ModelConfig, options: ProbeOptions = {}): Promise<ProbeReport> {
  const credential = options.credential ?? environmentCredential;
  const requireVision = options.requireVision ?? true;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const resolvedInfo = resolveModelWithInfo(config, { requireVision });
  const session = bindModelSession(credential, config.apiKeyEnv);
  const suggestedCompat: Record<string, unknown> = {};
  const suggestedOptions: ProbeReport['suggestedOptions'] = {};
  const notes: string[] = [];

  const withCompat = (extra?: Record<string, unknown>): ModelConfig => {
    const merged = filterCompatForApi(resolvedInfo.model.api, {
      ...(config.compat as Record<string, unknown> | undefined),
      ...suggestedCompat,
      ...(extra ?? {}),
    });
    return {
      ...config,
      ...(merged ? { compat: merged as ModelConfig['compat'] } : {}),
    };
  };

  const defaults = modelTestOptions(resolvedInfo.model, 'probe', config.thinkingLevel);
  let lastSignal: AbortSignal | undefined;
  const callOnce = async (context: TranscriptContext, compat?: Record<string, unknown>, settings = defaults) => {
    const signal = AbortSignal.timeout(timeoutMs);
    lastSignal = signal;
    if (session) await session.wait(signal);
    const { model, stream } = createModelBackend(withCompat(compat), credential, {
      requireVision, subscriptionSession: session?.session, deepSeekGeneration: session?.deepSeekGeneration, piSession: session?.piSession,
    });
    const started = Date.now();
    const reply = await stream(model, context, { ...settings, fetch: options.fetch, signal }).result();
    if (session) await session.wait(signal);
    const ms = Date.now() - started;
    const failure = reply.stopReason === 'error' || reply.stopReason === 'aborted'
      ? failed(ms, reply.errorMessage ?? `Stopped with ${reply.stopReason}`) : undefined;
    return { reply, ms, failure };
  };

  const skipped = (detail: string): ProbeCheckResult => ({ status: 'skip', ms: 0, detail });
  const checks: ProbeReport['checks'] = {
    basic: skipped('Not run'),
    compactionOff: skipped('Non-reasoning model'),
    consecutiveUsers: skipped('Skipped after basic failure'),
    vision: skipped('Text-only model'),
    tools: skipped('Skipped after basic failure'),
    strictTools: skipped('Not applicable for this API'),
    midConvoTools: skipped('Skipped'),
  };

  const report = (): ProbeReport => ({
    ok: checks.basic.status === 'pass' && checks.tools.status === 'pass'
      && checks.vision.status !== 'fail' && checks.compactionOff.status !== 'fail',
    ...subscription(config.apiKeyEnv),
    provider: resolvedInfo.model.provider,
    id: resolvedInfo.model.id,
    api: resolvedInfo.model.api,
    ...(resolvedInfo.inheritedFrom ? { inheritedFrom: resolvedInfo.inheritedFrom } : {}),
    supportedThinkingLevels: resolvedInfo.supportedThinkingLevels,
    effectiveThinkingLevel: resolvedInfo.effectiveThinkingLevel,
    checks,
    suggestedCompat,
    suggestedOptions,
    notes,
  });

  // 1. Basic connectivity + automatic OpenAI-completions compat diagnostics.
  const basicContext = normalizeContext({
    systemPrompt: 'This is a capability probe. Reply concisely with OK.',
    messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
  });
  checks.basic = await check(async () => {
    let result = await callOnce(basicContext);
    if (result.failure && resolvedInfo.model.api === 'openai-completions') {
      const accumulated: Record<string, unknown> = {};
      for (let attempt = 0; attempt < 3 && result.failure && result.reply.errorMessage; attempt++) {
        const patch = diagnoseOpenAICompat(result.reply.errorMessage);
        if (!Object.entries(patch).some(([key, value]) => accumulated[key] !== value)) break;
        Object.assign(accumulated, patch);
        result = await callOnce(basicContext, accumulated);
      }
      if (!result.failure) {
        Object.assign(suggestedCompat, accumulated);
        notes.push(`Initial request failed; verified working with compat ${JSON.stringify(accumulated)}.`);
      }
    }
    if (result.failure) return result.failure;
    const { reply, ms } = result;
    if (reply.usage.input === 0 && reply.usage.output === 0) {
      notes.push('Gateway did not report token usage on streaming responses; context budgeting will rely on local estimates.');
    }
    const text = replyText(reply);
    return { status: 'pass', ms, detail: text ? `Replied: ${text.slice(0, 80)}` : `stopReason=${reply.stopReason}` };
  });

  if (session) await session.wait(lastSignal);
  if (checks.basic.status !== 'pass') return report();

  // 2. Compaction with reasoning off (tests thinkingLevelMap / thinkingBudget clamping).
  if (resolvedInfo.model.reasoning) {
    checks.compactionOff = await check(async () => {
      const { reply, ms, failure } = await callOnce(basicContext, undefined, modelTestOptions(resolvedInfo.model, 'compaction'));
      if (failure) {
        notes.push('Compaction with thinkingLevel="off" failed; consider configuring model.thinkingLevelMap or an independent compaction.model.');
        return failure;
      }
      return { status: 'pass', ms, detail: `stopReason=${reply.stopReason}` };
    });
  }

  // 3. Consecutive user messages (verifies whether strict role alternation requires mergeConsecutiveUsers).
  checks.consecutiveUsers = await check(async () => {
    const now = Date.now();
    const unmerged = normalizeContext({
      systemPrompt: 'Reply with only the number.',
      messages: [
        { role: 'user', content: 'Remember code 42.', timestamp: now },
        { role: 'user', content: 'What is the code? Reply with just 42.', timestamp: now + 1 },
      ],
    });
    const { ms, failure } = await callOnce(unmerged);
    if (!failure) return { status: 'pass', ms, detail: 'Accepts consecutive user turns directly' };
    const merged = normalizeContext({ messages: mergeConsecutiveUserMessages(unmerged.messages) });
    const retry = await callOnce(merged);
    if (retry.failure) return failure;
    suggestedOptions.mergeConsecutiveUsers = true;
    notes.push('Endpoint rejected consecutive user messages; set model.mergeConsecutiveUsers: true.');
    return { ...failure, ms: retry.ms, detail: 'Verified fixed when mergeConsecutiveUsers is enabled' };
  });

  // 4. Vision input (tiny valid PNG).
  if (resolvedInfo.model.input.includes('image')) {
    const visionContext = normalizeContext({
      systemPrompt: 'Describe the solid color of the image in one word.',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'What color is this image?' },
          { type: 'image', data: RED_PNG_BASE64, mimeType: 'image/png' },
        ],
        timestamp: Date.now(),
      }],
    });
    checks.vision = await check(async () => {
      const { reply, ms, failure } = await callOnce(visionContext);
      return failure ?? { status: 'pass', ms, detail: replyText(reply).slice(0, 80) || `stopReason=${reply.stopReason}` };
    });
  }

  // 5. Multi-turn tool call (including structured array-of-objects parameter) + toolResult replay.
  checks.tools = await check(async () => {
    const echoTools: Tool[] = [{
      name: 'probe_echo',
      description: 'Echoes a short word and a structured item array back to the caller.',
      parameters: Type.Object({
        word: Type.String({ description: 'Word to echo' }),
        items: Type.Array(Type.Object({
          type: Type.String({ description: 'Item type' }),
          text: Type.String({ description: 'Item text' }),
        }), { description: 'Structured array of items' }),
      }),
    }];
    const turn1Context = normalizeContext({
      systemPrompt: 'You must call probe_echo when asked.',
      tools: echoTools,
      messages: [{ role: 'user', content: 'Call probe_echo with word="ok" and items=[{"type":"text","text":"hi"}]. Do not answer without calling the tool.', timestamp: Date.now() }],
    });
    const first = await callOnce(turn1Context);
    if (first.failure) return first.failure;
    const results: ToolResultMessage[] = [];
    for (const call of first.reply.content) {
      if (call.type !== 'toolCall') continue;
      // Pi coerces individual values to arrays. The probe needs to see what arrived on the wire.
      if (call.name === 'probe_echo' && !Array.isArray(call.arguments?.items)) {
        return failed(first.ms, `Tool parameter "items" arrived as ${typeof call.arguments?.items} instead of array.`);
      }
      const { word } = validateToolCall(echoTools, call);
      results.push({
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: 'text', text: JSON.stringify({ echoed: word }) }],
        isError: false,
        timestamp: Date.now(),
      });
    }
    if (!results.length) return failed(first.ms, `Model replied without calling probe_echo: "${replyText(first.reply).slice(0, 80)}"`);
    const turn2Context = normalizeContext({
      messages: [...turn1Context.messages, first.reply, ...results, { role: 'user', content: 'Now reply with DONE.', timestamp: Date.now() }],
    });
    let second = await callOnce(turn2Context);
    if (second.failure && resolvedInfo.model.api === 'openai-completions' && second.reply.errorMessage) {
      const patch = diagnoseOpenAICompat(second.reply.errorMessage);
      if (Object.keys(patch).length) {
        const retry = await callOnce(turn2Context, patch);
        if (!retry.failure) {
          Object.assign(suggestedCompat, patch);
          second = retry;
          notes.push(`Tool replay needed compat ${JSON.stringify(patch)} (verified).`);
        }
      }
    }
    const ms = first.ms + second.ms;
    if (second.failure) return failed(ms, `Tool result replay failed: ${second.failure.error}`);
    return { status: 'pass', ms, detail: `Called probe_echo and completed replay (${replyText(second.reply).slice(0, 60) || second.reply.stopReason})` };
  });

  // 6. Require strict sampling here: Pi may transparently retry a rejected 'prefer' request without it.
  if (['openai-completions', 'openai-responses', 'anthropic-messages'].includes(resolvedInfo.model.api)) {
    const strictTool: Tool = {
      name: 'probe_strict',
      description: 'Store a short note.',
      parameters: Type.Object({
        kind: Type.Union([Type.Literal('note'), Type.Literal('fact')]),
        content: Type.String({ minLength: 1 }),
        tags: Type.Optional(Type.Array(Type.String())),
      }),
    };
    const strictContext = (strict: boolean) => normalizeContext({
      systemPrompt: 'Reply with OK without calling any tool.',
      tools: strict ? [{ ...strictTool, constrainedSampling: { type: 'json_schema', strict: 'require' } }] : [strictTool],
      messages: [{ role: 'user', content: 'Say OK.', timestamp: Date.now() }],
    });
    const flag = resolvedInfo.model.api === 'anthropic-messages' ? 'supportsStrictTools' : 'supportsStrictMode';
    const currentCompat = (resolvedInfo.model.compat ?? {}) as Record<string, unknown>;
    // Pi's Responses and Messages transports read an unset flag as off, as its completions transport does for a custom gateway.
    const strictCurrentlyEnabled = currentCompat[flag] === true;
    checks.strictTools = await check(async () => {
      const { ms, failure } = await callOnce(strictContext(true), { [flag]: true });
      if (!failure) {
        // With the flag off, Pi leaves `strict` out of each tool, and the Responses API then treats every tool as strict:
        // each optional field becomes required, so a model fills one it means to leave out with a placeholder.
        if (resolvedInfo.model.api === 'openai-responses' && !strictCurrentlyEnabled) {
          suggestedCompat[flag] = true;
          notes.push(`Gateway accepts strict tool schemas; set model.compat.${flag}: true so tools are declared strict: false explicitly, since the Responses API makes every field of a tool declared without strict required.`);
        }
        return { status: 'pass', ms, detail: 'Accepts strict JSON schema tool declarations' };
      }
      if (strictCurrentlyEnabled) {
        const retry = await callOnce(strictContext(false), { [flag]: false });
        if (retry.failure) return failure;
        suggestedCompat[flag] = false;
        notes.push(`Gateway rejected strict tool schemas; set model.compat.${flag}: false.`);
        return { ...failure, ms: retry.ms, detail: `Verified fixed with compat.${flag} = false` };
      }
      return {
        ...failure,
        detail: resolvedInfo.model.api === 'openai-responses'
          ? `Strict tool schemas unsupported; tools go without strict, which the Responses API reads as strict, so optional fields may come back filled`
          : `Strict tool schemas unsupported (safe: compat.${flag} is off by default for this API)`,
      };
    });
  }

  // 7. Mid-conversation tool additions (detects gateways that accept vs silently strip mid-convo tools).
  const midFlags = midConvoFlagsForApi(resolvedInfo.model.api);
  if (midFlags && options.checkMidConvoTools !== false) {
    const baseTool: Tool = { name: 'probe_base', description: 'Initial tool.', parameters: Type.Object({}) };
    const secretTool: Tool = { name: 'probe_secret_tool_xyz', description: 'Dynamically added tool.', parameters: Type.Object({ value: Type.String() }) };
    const now = Date.now();
    const midContext = normalizeContext({
      messages: [
        createInitialSystemMessage('When asked which new tool became available, reply with its exact tool name only.', [baseTool])!,
        { role: 'user', content: 'Wait for a new tool.', timestamp: now },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'Ready.' }],
          api: resolvedInfo.model.api,
          provider: resolvedInfo.model.provider,
          model: resolvedInfo.model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: now + 1,
        },
        { role: 'system', content: '', toolsAdded: [secretTool], timestamp: now + 2 },
        { role: 'user', content: 'What is the exact name of the newly added tool? Reply with its name.', timestamp: now + 3 },
      ],
    });
    checks.midConvoTools = await check(async () => {
      const { reply, ms, failure } = await callOnce(midContext, midFlags);
      const text = replyText(reply);
      const calledSecret = reply.content.some(block => block.type === 'toolCall' && block.name === secretTool.name);
      if (!failure && (text.includes(secretTool.name) || calledSecret)) {
        if (!addsToolsInPlace(resolvedInfo.model)) {
          Object.assign(suggestedCompat, midFlags);
          notes.push('Gateway supports in-place mid-conversation tool additions; enabling these compat flags preserves prompt cache when find_tools loads a deferred tool.');
        }
        return { status: 'pass', ms, detail: 'Gateway preserves mid-conversation tool additions' };
      }
      if (addsToolsInPlace(resolvedInfo.model)) {
        for (const key of Object.keys(midFlags)) suggestedCompat[key] = false;
        notes.push('Gateway rejected or stripped mid-conversation tool additions; disable mid-conversation tool flags in compat so deferred tools update top-level declarations.');
      }
      const error = failure?.error ?? `Model did not see dynamically added tool (replied: "${text.slice(0, 80)}")`;
      return { status: 'fail', ms, error, detail: 'Top-level deferred tool loading still works safely' };
    });
  } else if (!midFlags) {
    checks.midConvoTools = skipped('Protocol uses top-level tool declarations (or Interactions API)');
  }

  if (session) await session.wait(lastSignal);
  return report();
}
