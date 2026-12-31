import type { ChatContent } from './chat-presentation.js';
import type { AppPublishEvent } from './types.js';

/** All references are to messages in the enclosing canonical conversation.
 * The host binds the account and instance. Paths are relative to this payload,
 * request or receipt, never to the event, ledger entry or another object. */
export interface MessageQuote {
  messageId: string;
  /** Set only when the quoted author is known to be this account. */
  own?: boolean;
  /** Whole copied subtrees to discard if their source is forgotten. */
  copies?: readonly (readonly (string | number)[])[];
}

export interface MessageAttachment {
  kind: 'image' | 'voice' | 'audio' | 'video' | 'document' | 'file';
  filename?: string;
  mimeType?: string;
}

/** messageId is the delivered, edited, copied or retracted message, respectively. */
export interface MessageContext {
  type: 'message' | 'edit' | 'snapshot' | 'retract' | 'notice';
  quotes?: readonly MessageQuote[];
  /** For a snapshot, the original author may differ from the actor who triggered the event. */
  snapshotOwn?: boolean;
  /** The message's own words for semantic search. Never include quote copies here or in event.text. */
  semanticText?: string;
  /** Descriptions only. Network fetches require separate, validated presentation rules. */
  attachments?: readonly MessageAttachment[];
}

export interface MessageReceipt {
  /** One per delivered or edited message, including every member of an album. This cannot confirm success. */
  ids?: readonly string[];
  quotes?: readonly MessageQuote[];
}

export interface MessageAction {
  /** Display content of a send, independent of outcome and receipt IDs. */
  content?: ChatContent;
  effect: 'send' | 'edit' | 'reaction' | 'retract' | 'other';
  /** Message changed by an edit, including edits that return only a boolean. */
  targetId?: string;
  /** Copies in the saved arguments. */
  quotes?: readonly MessageQuote[];
  /** Interpret the native response synchronously without modifying the response or dispatching a request. */
  receipt?(result: unknown): MessageReceipt;
}

/** Optional, instance-local normalization at the point where native data enters the host. */
export interface AppMessages {
  event?(event: AppPublishEvent): AppPublishEvent['message'];
  action?(operation: string, args: Record<string, unknown>): MessageAction | undefined;
}

export interface QuerySources {
  eventIds?: readonly string[];
  sent?: readonly { conversation: string; messageId: string }[];
}
