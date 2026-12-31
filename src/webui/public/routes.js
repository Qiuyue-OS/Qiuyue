import { t } from './lib.js';
import { NowPage } from './pages/now.js';
import { Overview } from './pages/overview.js';
import { ConversationsPage } from './pages/conversations.js';
import { ChroniclePage } from './pages/chronicle.js';
import { GalleryPage } from './pages/gallery.js';
import { MemoriesPage } from './pages/memories.js';
import { AppsPage } from './pages/apps.js';
import { ParticipationPage } from './pages/participation.js';
import { ModelsPage } from './pages/models.js';
import { PersonaPage } from './pages/persona.js';
import { ConfigPage } from './pages/config.js';
import { ChatDevicesPage } from './pages/chat-devices.js';
import { AnalyticsPage } from './pages/analytics.js';
import { BackupsPage } from './pages/backups.js';
import { WorkbenchPage } from './pages/workbench.js';

const pages = [
  { id: 'now', group: 'daily', label: () => t('Now', '此刻'), icon: 'moon', Page: NowPage },
  { id: 'conversations', group: 'daily', label: () => t('Conversations', '对话'), compact: () => t('Chats', '对话'), icon: 'chat', Page: ConversationsPage },
  { id: 'chronicle', group: 'daily', label: () => t('Life chronicle', '生活记录'), compact: () => t('Chronicle', '记录'), icon: 'chronicle', Page: ChroniclePage },
  { id: 'gallery', group: 'daily', label: () => t('Gallery', '作品'), icon: 'gallery', Page: GalleryPage },
  { id: 'memories', group: 'daily', label: () => t('Memories', '记忆'), icon: 'memories', Page: MemoriesPage },
  { id: 'apps', group: 'daily', utilityHref: '#/apps/library', label: () => t('Apps', '应用'), icon: 'apps', Page: AppsPage, alias: 'plugins' },
  { id: 'overview', group: 'system', label: () => t('Overview', '运行总览'), compact: () => t('Overview', '总览'), icon: 'overview', Page: Overview },
  { id: 'models', group: 'manage', label: () => t('Models & keys', '模型与凭据'), compact: () => t('Models', '模型'), icon: 'models', Page: ModelsPage },
  { id: 'persona', group: 'manage', label: () => t('Persona & prompt', '人格与提示词'), compact: () => t('Persona', '人格'), icon: 'persona', Page: PersonaPage, alias: 'prompt', aliasTab: 'prompt' },
  { id: 'config', group: 'manage', label: () => t('Configuration', '运行配置'), compact: () => t('Settings', '配置'), icon: 'config', Page: ConfigPage },
  { id: 'devices', group: 'daily', parent: 'apps', standalone: true, label: () => t('Linked browsers', '浏览器配对'), icon: 'access', Page: ChatDevicesPage },
  { id: 'participation', group: 'daily', parent: 'apps', standalone: true, label: () => t('Group participation', '群聊参与'), icon: 'participation', Page: ParticipationPage },
  { id: 'analytics', group: 'maintenance', label: () => t('Usage & cost', '用量与费用'), compact: () => t('Usage', '用量'), icon: 'analytics', Page: AnalyticsPage },
  { id: 'workbench', group: 'maintenance', label: () => t('Health & evaluation', '诊断与评测'), compact: () => t('Health', '诊断'), icon: 'workbench', Page: WorkbenchPage },
  { id: 'backups', group: 'maintenance', label: () => t('Backup & restore', '备份与恢复'), compact: () => t('Backups', '备份'), icon: 'database', Page: BackupsPage },
];

// Resolve labels at render time so a language change also updates the open menu.
export const groups = [
  { id: 'daily', label: () => t('Daily life', '日常') },
  { id: 'system', label: () => t('System', '系统') },
  { id: 'manage', label: () => t('Manage', '管理') },
  { id: 'maintenance', label: () => t('Maintenance', '维护') },
].map(group => ({ ...group, items: pages.filter(page => page.group === group.id && !page.parent) }));

export function parseRoute(hash) {
  const path = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const moved = path[0] === 'overview' && path[1] === 'timeline' ? ['now', 'timeline']
    : path[0] === 'library' ? ['apps', 'library']
    : path[0] === 'persona' && path[1] === 'development' ? ['memories', 'habits'] : null;
  const [head = 'overview', ...rest] = moved ?? path;
  const page = pages.find(item => item.id === head || item.alias === head) ?? pages.find(item => item.id === 'overview');
  const entryId = page.parent ?? page.id;
  // Standalone editors highlight their parent in the top bar without joining its section links.
  const sections = page.standalone ? [] : pages.filter(item => item.id === entryId || (item.parent === entryId && !item.standalone));
  // Keep #/prompt as written, and preserve the suffix when canonicalizing #/plugins.
  const alias = page.alias === head;
  const [subtab = '', detail = ''] = alias && page.aliasTab ? [page.aliasTab] : rest;
  const replace = moved || (alias && !page.aliasTab) ? '#/' + [page.id, ...rest].join('/') : undefined;
  return { page, entryId, sections, subtab, detail, replace };
}
