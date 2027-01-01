import type { Action, EnvironmentEvent } from './domain.js';
import { parseConversationRef } from './identity.js';
import {
  displayImageUrl,
  displayTextParts,
  sanitizeDisplayMessage,
  type ActionActivity,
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
  type ActionActivity,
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

/** The hook may describe an operation, never supply a status or a receipt. */
export function projectActivity(value: ActionActivity | undefined, imageUrl: DisplayImageUrlResolver): ActionActivity | undefined {
  if (!value) return;
  const activity: ActionActivity = {};
  const { title, target, summary, media } = value;
  if (typeof title?.en === 'string' && typeof title.zh === 'string' && title.en.trim() && title.zh.trim()) {
    activity.title = { en: title.en.slice(0, 120), zh: title.zh.slice(0, 120) };
  }
  if (typeof target === 'string' && target.trim()) activity.target = target.slice(0, 256);
  if (typeof summary === 'string' && summary.trim()) activity.summary = summary.slice(0, 1000);
  if (Array.isArray(media) && media.length) {
    const parts = media.filter(part => part && ['image', 'face', 'record', 'video', 'file', 'card', 'attachment'].includes(part.kind)).slice(0, 8);
    if (parts.length) activity.media = sanitizeDisplayMessage({ direction: 'outgoing', parts }, imageUrl)?.parts;
  }
  return Object.keys(activity).length ? activity : undefined;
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
    // A broken projector cannot prevent a committed outcome from appearing.
    try {
      const projected = projector.projectAction?.(action, resolve);
      if (!projected) continue;
      const activity = projectActivity(projected.activity, sanitize);
      return {
        source: typeof projected.source === 'string' ? projected.source : action.conversation,
        ...(activity && { activity }),
        ...(projected.message ? { message: sanitizeDisplayMessage(projected.message, sanitize) } : {}),
      };
    } catch { continue; }
  }
  return { ...(action.conversation ? { source: action.conversation } : {}) };
}
