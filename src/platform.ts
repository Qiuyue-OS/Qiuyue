import type { TSchema } from 'typebox';
export {
  ActionNotDispatchedError,
  NativeApiError,
  definitelyFailed,
  isActionNotDispatched,
  isNativeApiError,
  nativeErrorResult,
} from '@qiuyue-os/app-sdk';

/** A native API operation. The host never narrows its parameters to a shared chat API. */
export interface NativeActionDefinition {
  name: string;
  summary?: string;
  category?: string;
  inputSchema: TSchema;
  readOnly: boolean;
  recordResult?: boolean;
  stream?: boolean;
  invariants: string[];
  returns?: string;
  returnsSchema?: Record<string, unknown>;
  examples?: { summary: string; params: Record<string, unknown>; notes?: string }[];
}
export interface ToolPermissions { allow: '*' | string[]; deny: string[] }
export const permits = (permissions: ToolPermissions, name: string): boolean =>
  !permissions.deny.includes(name) && (permissions.allow === '*' || permissions.allow.includes(name));

export interface SocialAdapter {
  execute(action: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  definition?(action: string): NativeActionDefinition;
  allowed?(action: string): boolean;
}
