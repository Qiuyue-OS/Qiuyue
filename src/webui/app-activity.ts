// App activity summaries are display candidates only. Each view still has to
// check the source graph and apply its own audience and redaction rules.
export function readingTitle(kind: string, payload: Record<string, any>): string | undefined {
  const result = payload.result;
  if (payload.lifeOnly !== true || payload.origin === 'chat' || payload.messageRefs?.length
    || result?.ok === false || result?.error || result?.summaryOnly === true
    || ['failed', 'pending', 'unknown'].includes(result?.outcome ?? result?.status)
    || (typeof result?.offset === 'number' && result.offset > 0)) return;
  if (payload.activity !== undefined) {
    const summary = payload.activity;
    if (summary?.kind === 'reading' && summary.firstPage === true
      && typeof summary.title === 'string' && summary.title.trim()) return summary.title;
    return;
  }
  // Pre-summary readers stored successful first pages with a character count.
  if ((kind.endsWith(':reading') || kind.endsWith(':read'))
    && result?.offset === 0 && Number.isFinite(result.totalChars) && result.totalChars > 0
    && typeof result.title === 'string' && result.title.trim()) return result.title;
}

/** Locate nested links and pre-summary titles from older App result formats. */
export function legacyActivityItem(data: Record<string, any>) {
  return data.item ?? data.track ?? data.video ?? data.note ?? data;
}
