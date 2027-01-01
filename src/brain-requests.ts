import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import type { Config } from './config.js';
import type { CredentialReader } from './credentials.js';
import { modelUse, type ModelOwner } from './model-config.js';
import { subscription } from './oauth-store.js';
import type { Store } from './store.js';
import { bindModelSession, type BoundModelSession } from './subscription.js';

export interface ModelRequest {
  billingMode?: 'subscription';
  callId: string;
  runId: string;
  owner: ModelOwner;
  purpose: 'thought' | 'review' | 'compaction';
  provider: string;
  model: string;
  api: string;
  startedAt: number;
  attempt?: number;
}

/** A thought or review shares its call allowance with its foreground summaries. */
export class RunRequests {
  private activeRequest?: ModelRequest;
  lastCallId?: string;
  session?: BoundModelSession;
  turns = 0;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly owner: ModelOwner,
    readonly runId: string,
    private readonly signal: AbortSignal,
  ) {}

  bind(credential: CredentialReader) {
    this.session = bindModelSession(credential, modelUse(this.config, this.owner).thinking.apiKeyEnv);
    return this.session;
  }

  get remaining() {
    return Math.max(0, (this.config.limits.maxTurnsPerRun ?? Infinity) - this.turns);
  }

  private chargeCall() {
    if (!this.remaining) throw new Error('The turn limit for this reasoning run has been reached.');
    this.turns++;
    return this.store.chargeCall(this.runId, this.config.limits.modelCallsPerDay, this.config.timeZone);
  }

  start(model: Model<any>, purpose: ModelRequest['purpose'], attempt?: number): ModelRequest {
    const use = modelUse(this.config, this.owner);
    if (purpose !== 'compaction') this.session?.ready();
    const billing = subscription((purpose === 'compaction' ? use.compaction : use.thinking).apiKeyEnv);
    this.activeRequest = { ...billing, callId: this.chargeCall(), runId: this.runId, owner: this.owner, purpose, provider: model.provider, model: model.id, api: model.api, startedAt: Date.now(), ...(attempt === undefined ? {} : { attempt }) };
    this.store.log('model_request_started', this.activeRequest);
    return this.activeRequest;
  }

  finish(response?: AssistantMessage, aborted = this.signal.aborted) {
    const request = this.activeRequest;
    if (!request) return;
    this.activeRequest = undefined; this.lastCallId = request.callId;
    const status = response ? response.stopReason === 'aborted' ? 'aborted' : response.stopReason === 'error' ? 'error' : 'success' : aborted ? 'aborted' : 'error';
    const usage = response?.usage;
    const known = usage && (status === 'success' || usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0);
    this.store.log('model_request_finished', { ...request, finishedAt: Date.now(), status, stopReason: response?.stopReason, usage: known ? usage : null });
  }
}
