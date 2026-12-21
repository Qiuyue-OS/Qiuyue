/** These outcomes describe evidence about dispatch, not whether the caller should retry. */
export class ActionNotDispatchedError extends Error {
  readonly dispatched = false as const;
  constructor(message?: string) {
    super(message);
    this.name = 'ActionNotDispatchedError';
  }
}

export class NativeApiError extends Error {
  constructor(
    readonly response: unknown,
    message: string,
    private outcome: 'failed' | 'unknown' = 'unknown',
  ) {
    super(message);
    this.name = 'NativeApiError';
  }
  definitelyFailed(_action?: string): boolean {
    return this.outcome === 'failed';
  }
}

/** Recognize both same-realm and bundled external-plugin instances of ActionNotDispatchedError. */
export function isActionNotDispatched(error: unknown): error is ActionNotDispatchedError {
  if (error instanceof ActionNotDispatchedError) return true;
  if (!(error instanceof Error)) return false;
  return (error as { dispatched?: unknown }).dispatched === false;
}

/** Recognize both same-realm and bundled external-plugin instances of NativeApiError. */
export function isNativeApiError(error: unknown): error is NativeApiError {
  if (error instanceof NativeApiError) return true;
  if (!(error instanceof Error)) return false;
  const candidate = error as { response?: unknown; definitelyFailed?: unknown };
  return 'response' in candidate && typeof candidate.definitelyFailed === 'function';
}

export const definitelyFailed = (error: unknown, action?: string): boolean => {
  if (isActionNotDispatched(error)) return true;
  if (isNativeApiError(error)) {
    try {
      return error.definitelyFailed(action) === true;
    } catch {
      return false;
    }
  }
  return false;
};

export const nativeErrorResult = (error: unknown): unknown =>
  isNativeApiError(error)
    ? error.response
    : { message: error instanceof Error ? error.message : String(error) };
