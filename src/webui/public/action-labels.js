import { bundled, legacySends, localId } from '#app-management';
import { t } from './lib.js';

// Tool names record intent. Receipts and the outcome of the thought are separate.
const core = {
  remember: ['Save memory', '写入记忆'], recall: ['Search memories', '主动检索记忆'],
  retire_memory: ['Retire memory', '停用记忆'], inspect_actions: ['Check action outcomes', '核查行动结果'],
  read_context: ['Read earlier context', '查看早先上下文'], read_event: ['Read event', '查看事件'],
  read_chat_record: ['Read chat history', '查看聊天记录'], find_tools: ['Find tools', '查找工具'],
  view_event_image: ['View image', '查看事件图片'], view_event_media: ['View media', '查看事件媒体'],
  set_activity: ['Update activity', '更新当前活动'], schedule_activity: ['Schedule activity', '安排活动'],
  finish_activity: ['End activity', '结束活动'], update_pursuit: ['Update pursuit', '更新追求'],
  finish_pursuit: ['End pursuit', '结束追求'], resume_rest: ['Go back to rest', '继续休息'],
};

function resolveInstance(id, instances) {
  if (!Array.isArray(instances)) return;
  const matches = instances.filter(instance => instance?.instanceId === id);
  if (matches.length !== 1) return;
  const { appId: app, management } = matches[0];
  const text = management ?? (Object.hasOwn(bundled, app) ? bundled[app] : null);
  if (!text) return;
  const multiple = instances.some(instance => instance?.appId === app && instance.instanceId !== id);
  const label = text.label ? t(text.label.en, text.label.zh) : app;
  const position = instances.filter(row => row?.appId === app).indexOf(matches[0]) + 1;
  return { app, multiple, operations: text.operations ?? {}, label: multiple ? `${label} · ${t('Account', '账号')} ${position}` : label };
}

export const instanceLabel = (id, instances) => resolveInstance(id, instances)?.label ?? id;

function appOperation(name, instances) {
  // The first separator belongs to the host. A registered operation may
  // itself start with '_' or have a shortened, hashed name on the wire.
  const match = typeof name === 'string' && name.length <= 64 && /^([a-z][a-z0-9_]{0,23}?)__([A-Za-z0-9_-]+)$/.exec(name);
  if (!match) return;
  const instance = resolveInstance(match[1], instances);
  if (!instance || !Object.hasOwn(instance.operations, match[2])) return;
  return { ...instance, operation: match[2], words: instance.operations[match[2]] };
}

const localized = label => typeof label?.en === 'string' && typeof label.zh === 'string' ? t(label.en, label.zh) : undefined;

export function actionLabel(name, instances, record) {
  // A retained action can outlive its App, or the instance ID can be reused.
  const app = record?.appId;
  const specific = localized(record?.activity?.title);
  const fallback = localized(record?.operationTitle) || record?.operationLabel || t('App action', '应用操作');
  if (!app && Object.hasOwn(core, name)) return t(...core[name]);
  if (typeof name === 'string' && !name.includes('__') && Array.isArray(instances)) {
    const owners = instances.filter(meta => meta?.singleton && (!app || meta.appId === app) && Object.hasOwn(meta.management?.operations ?? {}, name));
    if (owners.length === 1) {
      const words = owners[0].management.operations[name];
      return specific || t(words.en, words.zh);
    }
  }
  const op = appOperation(name, instances);
  if (!op || (app && op.app !== app)) return specific || fallback;
  const action = specific || t(op.words.en, op.words.zh);
  return op.app === localId && !op.multiple ? action : `${action} · ${op.label}`;
}

export function sendsText(name, instances) {
  const op = appOperation(name, instances);
  return !!op && Object.hasOwn(legacySends, op.app) && legacySends[op.app].includes(op.operation);
}
