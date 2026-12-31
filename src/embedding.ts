import { requireIndependentKey } from './subscription.js';
import type { CredentialReader } from './credentials.js';
import type { Config } from './config.js';
import {
  closestLine,
  unit,
  type Embedder,
  type Line,
  type SemanticSource,
} from '@qiuyue-os/app-sdk';

export { closestLine, unit, type Embedder, type Line, type SemanticSource };

const environmentCredential: CredentialReader = name => process.env[name];

/** Keep existing indexes valid by default. Explicit dimensions select a separate vector space. */
export function embeddingIndexKey({ model, dimensions }: Config['embedding']) {
  return dimensions === undefined ? model : JSON.stringify([model, dimensions]);
}

/** An OpenAI-compatible embeddings endpoint, such as https://api.openai.com/v1 or a local server the operator runs. */
export class EmbeddingClient implements Embedder {
  constructor(private config: Config['embedding'], private request: typeof fetch = fetch, private credential: CredentialReader = environmentCredential) {}
  get model() { return embeddingIndexKey(this.config); }
  async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    requireIndependentKey(this.config.apiKeyEnv, 'embeddings');
    const key = this.credential(this.config.apiKeyEnv);
    const response = await this.request(`${this.config.baseUrl.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model: this.config.model, input: texts, dimensions: this.config.dimensions }),
      signal: AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw Object.assign(new Error(`The embedding request failed: HTTP ${response.status}.`), { status: response.status });
    const body = await response.json() as { data?: { index?: unknown; embedding?: unknown }[] } | null;
    const items = Array.isArray(body?.data) ? [...body.data].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0)) : [];
    const vectors = items.map(item => Array.isArray(item.embedding) && item.embedding.every(value => typeof value === 'number' && Number.isFinite(value)) ? Float32Array.from(item.embedding as number[]) : undefined);
    if (vectors.length !== texts.length || vectors.some(vector => !vector?.length || vector.length !== vectors[0]!.length)) throw new Error('The embedding response has an invalid format.');
    if (this.config.dimensions !== undefined && vectors.length && vectors[0]!.length !== this.config.dimensions) {
      throw new Error(`Expected ${this.config.dimensions} embedding dimensions, received ${vectors[0]!.length}.`);
    }
    return vectors as Float32Array[];
  }
}
