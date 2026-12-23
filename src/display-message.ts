import type { Action, EnvironmentEvent } from './domain.js';
import { parseConversationRef } from './identity.js';
import {
  displayImageUrl,
  displayTextParts,
  sanitizeDisplayMessage,
  type ActionDisplayProjection,
  type DisplayImageUrlResolver,
  type DisplayMessage,
  type DisplayMessagePart,
  type DisplayProjector,
  type EventDisplayProjection,
  type MediaPreviewResolver,
} from '@qiuyue-os/app-sdk';

export {
  displayImageUrl,
  displayTextParts,
  sanitizeDisplayMessage,
  type ActionDisplayProjection,
  type DisplayImageUrlResolver,
  type DisplayMessage,
  type DisplayMessagePart,
  type DisplayProjector,
  type EventDisplayProjection,
  type MediaPreviewResolver,
};

function createImageUrlResolver(preview?: MediaPreviewResolver): { resolve: DisplayImageUrlResolver; sanitize: DisplayImageUrlResolver } {
  const produced = new Set<string>();
  const resolve: DisplayImageUrlResolver = value => {
    const url = displayImageUrl(value, preview);
    if (url !== undefined) produced.add(url);
    return url;
  };
  const sanitize: DisplayImageUrlResolver = value =>
    typeof value === 'string' && produced.has(value) ? value : displayImageUrl(value, preview);
  return { resolve, sanitize };
}

export function projectEventDisplay(
  event: EnvironmentEvent,
  projectors: readonly DisplayProjector[],
  preview?: MediaPreviewResolver,
): EventDisplayProjection {
  const { resolve, sanitize } = createImageUrlResolver(preview);
  const platform = event.source?.platform;
  for (const projector of projectors) {
    if (projector.platform && platform && projector.platform !== platform) continue;
    const projected = projector.projectEvent?.(event, resolve);
    if (!projected) continue;
    return {
      sender: projected.sender ?? event.source?.actorName ?? event.source?.actor,
      sourceName: projected.sourceName ?? event.source?.conversationName,
      ...(projected.message ? { message: sanitizeDisplayMessage(projected.message, sanitize) } : {}),
    };
  }
  return {
    sender: event.source?.actorName ?? event.source?.actor,
    sourceName: event.source?.conversationName,
    ...(event.kind === 'message'
      ? { message: { direction: event.source?.own ? 'outgoing' : 'incoming', parts: displayTextParts(event.text) } }
      : {}),
  };
}

export function projectActionDisplay(
  action: Action,
  projectors: readonly DisplayProjector[],
  preview?: MediaPreviewResolver,
): ActionDisplayProjection {
  const { resolve, sanitize } = createImageUrlResolver(preview);
  const platform = action.conversation ? parseConversationRef(action.conversation)?.platform : undefined;
  for (const projector of projectors) {
    if (projector.platform && platform && projector.platform !== platform) continue;
    const projected = projector.projectAction?.(action, resolve);
    if (!projected) continue;
    return {
      source: projected.source ?? action.conversation,
      ...(projected.message ? { message: sanitizeDisplayMessage(projected.message, sanitize) } : {}),
    };
  }
  return { ...(action.conversation ? { source: action.conversation } : {}) };
}
