// App activity summaries are display candidates only. Each view still has to
// check the source graph and apply its own audience and redaction rules.
export function readingTitle(payload: Record<string, any>): string | undefined {
  const result = payload.result;
  if (payload.lifeOnly !== true || payload.origin === 'chat' || payload.messageRefs?.length
    || result?.ok === false || result?.error || result?.summaryOnly === true
    || ['failed', 'pending', 'unknown'].includes(result?.outcome ?? result?.status)
    || (typeof result?.offset === 'number' && result.offset > 0)) return;
  const summary = payload.activity;
  if (summary?.kind === 'reading' && summary.firstPage === true
    && typeof summary.title === 'string' && summary.title.trim()) return summary.title;
}

/** Locate nested links and titles in App result formats. */
export function legacyActivityItem(data: Record<string, any>) {
  return data.item ?? data.track ?? data.video ?? data.note ?? data;
}
