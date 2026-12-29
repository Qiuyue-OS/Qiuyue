import { createAssistantMessageEventStream, type AssistantMessageEventStream, type Model, type Api, type ModelsSimpleStreamOptions } from '@earendil-works/pi-ai';
import type { CredentialReader } from './credentials.js';
import { bindDeepSeek, deepSeekStore, watchDeepSeek } from './deepseek-store.js';
import { deepSeekFetch } from './deepseek-http.js';

/** Pi parses Messages. Publish only live events, never SDK error bodies or partial tool calls after revocation. */
export function streamDeepSeek(
  credential: CredentialReader, model: Model<Api>, generation: string | undefined, options: ModelsSimpleStreamOptions,
  start: (options: ModelsSimpleStreamOptions) => AssistantMessageEventStream, onDispatch?: () => void,
) {
  const binding = bindDeepSeek(credential, generation);
  const guard = watchDeepSeek(binding.check, options.signal);
  const output = createAssistantMessageEventStream();
  const send = deepSeekFetch(credential, binding.generation, options.fetch, onDispatch);
  void guard.run(async () => {
    const token = deepSeekStore(credential).grant!.token!;
    const source = start({
      ...options, maxRetries: 0, signal: guard.signal,
      // The SDK may detach its timeout controller after headers, while the SSE body is still live.
      fetch: (input, init) => send(input, { ...init,
        signal: init?.signal ? AbortSignal.any([guard.signal, init.signal]) : guard.signal,
      }),
      onProviderStreamEvent: async (event, target) => {
        guard.signal.throwIfAborted();
        binding.check();
        if (JSON.stringify(event).includes(token)) throw new Error('Unsafe provider event.');
        await options.onProviderStreamEvent?.(event, target);
      },
    });
    for await (const event of source) {
      guard.signal.throwIfAborted();
      if (event.type === 'error') throw new Error('DeepSeek stream failed.');
      if (event.type === 'done') {
        binding.check();
        if (JSON.stringify(event.message).includes(token)) throw new Error('Unsafe provider result.');
        output.push(event);
        return;
      }
      output.push(event);
    }
    throw new Error('DeepSeek stream ended prematurely.');
  }).catch(() => {
    const reason = options.signal?.aborted ? 'aborted' : 'error';
    output.push({ type: 'error', reason, error: {
      role: 'assistant', provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(), content: [],
      stopReason: reason, errorMessage: 'DeepSeek request failed. Check the account and balance.',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } });
  }).finally(() => output.end());
  return output;
}
