import { bundled, forms } from '#app-management';
import { Icon } from '../../icons.js';
import { confirmAction, fullDate, html, t, toast } from '../../lib.js';

export const CATEGORIES = ['all', 'chat', 'social', 'creative', 'utility', 'workspace', 'embodiment', 'sense', 'bridge'];

export function appViewHref(instanceId, viewId) {
  return `#/apps/library/${encodeURIComponent(instanceId)}:${encodeURIComponent(viewId)}`;
}

export function externalServiceHint(appId, category = '', management = bundled[appId]) {
  const hint = management?.serviceHint;
  if (hint) return t(hint.en, hint.zh);
  return category === 'bridge' ? t('Requires an external bridge service.', '依赖外部桥接服务。') : '';
}

export function accountIdGuidance(accountTrait, management = undefined) {
  const platform = accountTrait?.platform ?? '';
  const optional = accountTrait?.required === false;
  const account = management?.account;
  if (account) {
    return {
      placeholder: t(account.placeholder.en, account.placeholder.zh),
      help: t(account.help.en, account.help.zh),
      invalidError: t(account.invalidError.en, account.invalidError.zh),
    };
  }
  return {
    placeholder: optional ? t('Optional account identifier', '可选平台账号标识') : t('Platform account identifier', '平台账号标识'),
    help: optional
      ? t('Leave blank for anonymous mode when supported.', '支持匿名模式时可留空。')
      : t(`Unique identifier for this ${platform || 'platform'} account.`, `同一 ${platform || '平台'} 下唯一的账号标识。`),
    invalidError: t(`Check the account ID format for ${platform || 'this platform'}.`, `${platform || '该平台'} 账号 ID 格式不正确，请检查输入。`),
  };
}

export function generateShortObjectId(row = {}, existingIds = [], idProp = {}) {
  const taken = new Set(existingIds.filter(Boolean).map(id => String(id).toLowerCase()));
  const maxLen = typeof idProp?.maxLength === 'number' && idProp.maxLength >= 8 ? Math.min(idProp.maxLength, 48) : 48;
  const pattern = typeof idProp?.pattern === 'string' && idProp.pattern ? (() => {
    try { return new RegExp(idProp.pattern); } catch { return null; }
  })() : null;

  const slugify = raw => String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');

  let base = slugify(row.title ?? row.name ?? '');
  if (!base && typeof row.url === 'string' && row.url.trim()) {
    try {
      const parsed = new URL(row.url.trim());
      const host = parsed.hostname.replace(/^www\./i, '');
      const segs = parsed.pathname
        .split('/')
        .map(s => s.replace(/\.(xml|rss|atom|json|html?)$/i, ''))
        .filter(s => s && !/^(feed|rss|atom|index)$/i.test(s));
      base = slugify(segs.length ? `${host}_${segs[0]}` : host);
    } catch {
      base = slugify(row.url);
    }
  }
  const fallbackBase = base || (Object.hasOwn(row, 'url') ? 'feed' : 'item');
  const trimmedBase = fallbackBase.slice(0, Math.max(4, maxLen - 6)).replace(/[_-]+$/g, '') || 'item';

  const matches = candidate => candidate.length <= maxLen && (!pattern || pattern.test(candidate));

  if (base && !taken.has(trimmedBase.toLowerCase()) && matches(trimmedBase)) {
    return trimmedBase;
  }
  for (let i = base ? 2 : 1; i < 1000; i++) {
    const suffix = `_${i}`;
    const candidate = `${trimmedBase.slice(0, Math.max(1, maxLen - suffix.length))}${suffix}`;
    if (!taken.has(candidate.toLowerCase()) && matches(candidate)) {
      return candidate;
    }
  }
  return `item_${Date.now().toString(36).slice(-6)}`;
}

export const categoryLabel = cat => ({
  all: t('All', '全部'),
  chat: t('Chat', '聊天'),
  social: t('Social', '线上生活'),
  creative: t('Creative', '创作'),
  utility: t('Utility', '工具'),
  workspace: t('Workspace', '工作区'),
  embodiment: t('Embodiment', '具身'),
  sense: t('Sense', '感知'),
  bridge: t('Bridge', '桥接'),
})[cat] ?? cat;

export const categoryIcon = cat => ({
  chat: 'chat',
  social: 'social',
  creative: 'creative',
  utility: 'utility',
  workspace: 'diary',
  embodiment: 'persona',
  sense: 'pulse',
  bridge: 'connection',
})[cat] ?? 'apps';

export function localizeApp(appId, name, description, management = bundled[appId]) {
  return {
    name: management?.nameZh ? t(name ?? appId, management.nameZh) : name,
    description: management?.descriptionZh ? t(description ?? '', management.descriptionZh) : description,
  };
}

export function localizeManifest(appId, manifest) {
  if (!manifest) return manifest;
  const management = manifest.management ?? bundled[appId];
  return { ...manifest, management, ...localizeApp(appId, manifest.name, manifest.description, management) };
}

export function setupHint(id, value) {
  const known = forms[id]?.errorHints;
  const code = known && Object.keys(known).find(key => String(value).includes(key));
  return code ? t(...known[code]) : '';
}

export function ParticipationLink({ app, instanceId, beforeCreate = false }) {
  const platform = app.traits?.account?.platform;
  const path = platform ? '/' + platform + (instanceId ? '/' + instanceId : '') : '';
  const href = '#/participation' + path;
  const leaveWizard = async event => {
    event.preventDefault();
    if (await confirmAction(t(
      'Leave setup and discard this unsaved instance? Credentials already saved will stay on this device.',
      '离开设置并放弃尚未保存的实例？已保存的凭据仍会留在本机。',
    ), t('Discard and continue', '放弃并继续'), true, { focusCancel: true })) location.hash = href;
  };
  return html`<a class="button ghost tiny" href=${href} onClick=${beforeCreate ? leaveWizard : undefined}>
    <${Icon} name="people" />${t('Group participation', '群聊参与')}
  </a>`;
}

export function safeExternalUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const parsed = new URL(value);
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return parsed.href;
  } catch { /* ignore unsupported URLs */ }
  return '';
}

export function safeAudioUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/api/apps/')) {
    if (/[\\\s?#]/.test(trimmed) || /(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c/i.test(trimmed)) return '';
    // Same-origin audio comes only from the declarative view media route.
    if (/^\/api\/apps\/[A-Za-z0-9_-]{1,64}\/view\/[a-z][a-z0-9_-]{0,63}\/media\/[A-Za-z0-9._:%-]{1,128}$/.test(trimmed)) {
      return trimmed;
    }
    return '';
  }
  return safeExternalUrl(trimmed);
}

/** Resolve a declarative view audio URL from `item.mediaId` + `view.mediaCommand`, falling back to legacy `item.url`. */
export function appViewAudioUrl(instanceId, view, item) {
  const mediaId = typeof item?.mediaId === 'string' ? item.mediaId.trim() : '';
  if (mediaId && view?.id && view?.mediaCommand) {
    if (/[\\/\s?#]/.test(mediaId) || mediaId === '.' || mediaId === '..' || mediaId.includes('..')) return '';
    return safeAudioUrl(`/api/apps/${encodeURIComponent(instanceId)}/view/${encodeURIComponent(view.id)}/media/${encodeURIComponent(mediaId)}`);
  }
  return safeAudioUrl(item?.url);
}

export function formatViewTimestamp(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) return fullDate(value);
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? fullDate(parsed) : String(value);
}

export function notifyAppReload(result) {
  if (result.status === 'done') {
    const count = result.changed?.length ?? 0;
    toast(
      count > 0
        ? t(`Hot-reloaded ${count} instance(s): ${result.changed.join(', ')}.`, `已热重载 ${count} 个实例：${result.changed.join('、')}。`)
        : t('Hot-reload complete; all hot-reloadable apps are up to date.', '热重载完成，所有支持热重载的应用已是最新状态。'),
      'ok',
    );
  } else if (result.status === 'restart_required') {
    toast(result.reason ?? t('This instance requires a daemon restart.', '该实例需要重启常驻进程才能生效。'), 'info');
  } else {
    toast(result.error ?? t('Reload failed.', '热重载失败。'), 'error');
  }
}

/** Declarative App View modal (`GET /api/apps/:instanceId/view/:viewId`) + Local Chat composer. */
export function buildLocalChatInstance(onboarding, instanceId) {
  const primary = onboarding?.localChatInstalled
    ? (onboarding.localChatInstances?.find(inst => inst.enabled && (instanceId == null || inst.instanceId === instanceId)) ?? null)
    : null;
  if (!primary) return null;
  return {
    instanceId: primary.instanceId,
    composer: onboarding.composers?.find(c => c.appId === 'local-chat' && c.instanceId === primary.instanceId && c.accountId === primary.accountId),
    appId: 'local-chat',
    name: t('Local Chat', '本地对话'),
    category: 'chat',
    enabled: primary.enabled,
    accountId: primary.accountId,
    account: primary.accountId ? { platform: 'local', accountId: primary.accountId } : null,
    settings: {
      defaultRoom: primary.defaultRoom || 'main',
      defaultSenderName: primary.defaultSenderName || '',
    },
    views: onboarding?.localChatViews?.length
      ? onboarding.localChatViews
      : [{ id: 'messages', title: 'Messages', titleZh: '对话记录', layout: 'list' }],
  };
}

export function categoryCounts(items) {
  const counts = Object.fromEntries(CATEGORIES.map(cat => [cat, 0]));
  counts.all = items.length;
  for (const item of items) {
    if (counts[item.category] !== undefined) counts[item.category]++;
  }
  return counts;
}
