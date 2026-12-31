import { Choice } from '../choice.js';
import { distinctNames, getIdentityName } from '../feed-model.js';
import { Icon } from '../icons.js';
import {
  api, confirmAction, ContextNote, html, Loading, Modal, PageTitle, t,
  useAsync, useConfigDraft, useMemo, useOperation, useRef, useState,
} from '../lib.js';
import { useUnsavedChanges } from '../navigation.js';
import { useCurrentLive } from './chronicle.js';

// Match the SDK's conversationRef round trip. A whole '*' segment would
// turn an edit for one group into a rule for many groups.
export function isGroupRef(ref) {
  if (typeof ref !== 'string') return false;
  const match = /^([a-z][a-z0-9_-]*):([^:]+):(group|channel|thread):([^:]+)$/.exec(ref);
  if (!match) return false;
  try {
    return [match[2], match[4]].every(value => {
      const decoded = decodeURIComponent(value);
      return decoded !== '*' && decoded.length <= 256 && encodeURIComponent(decoded) === value;
    });
  } catch { return false; }
}

// ADR-0030, parallel to domain.ts conversationPolicyMode. Keep file order
// on ties and identify the winning entry so the operator can inspect it.
export function groupPolicy(rules, ref, inherit = false) {
  if (!isGroupRef(ref)) return null;
  const parts = ref.split(':');
  let key = rules[parts[2]] ? parts[2] : rules['*'] ? '*' : null;
  let score = -1;
  for (const pattern of Object.keys(rules)) {
    if (pattern === ref) {
      if (inherit) continue;
      key = ref;
      break;
    }
    const fields = pattern.split(':');
    if (fields.length !== 4 || fields.some((field, i) => field !== '*' && field !== parts[i])) continue;
    const literals = fields.filter(field => field !== '*').length;
    if (literals > score) { score = literals; key = pattern; }
  }
  const entry = key && rules[key];
  return { key, mode: entry?.mode ?? entry ?? 'normal' };
}

const modes = () => [
  ['observe-only', t('Observe only', '只看，不发言'),
    t('Messages won’t wake thoughts. Outgoing social actions here are blocked.', '消息不会唤醒思考，也不能在这里发言或互动。')],
  ['addressed-only', t('Wake when addressed', '被点名时才唤醒'),
    t('Only messages marked as addressed can wake thoughts. Speaking at other times is still allowed.', '只有被标记为点名的消息才唤醒思考，其他时候仍可主动发言。')],
  ['normal', t('Participate freely', '自由参与'),
    t('Ordinary conversation can wake thoughts. A reply is always optional.', '日常聊天也能唤醒思考，可以发言，也可以保持安静。')],
];
const labelFor = mode => modes().find(([id]) => id === mode)?.[1];

function changeRule(raw, ref, mode) {
  const conversations = { ...raw.policies?.conversations };
  if (mode === 'inherit') delete conversations[ref];
  else conversations[ref] = typeof conversations[ref] === 'object' ? { mode } : mode;
  return { ...raw, policies: { ...raw.policies, conversations } };
}

function groupList(events, items, rules, prefix) {
  const names = new Map();
  const add = (ref, name) => {
    if (!isGroupRef(ref) || !ref.startsWith(prefix)) return;
    if (!names.get(ref)) names.set(ref, name || '');
  };
  for (const event of events) add(event.conversation, event.conversationName);
  for (const item of [...items].reverse()) add(item.source, item.sourceName);
  for (const ref of Object.keys(rules)) add(ref);
  return names;
}

const disclosure = () => t(
  'In every mode, incoming messages are received and stored locally. Some content may be sent to your chosen model for processing.',
  '三种方式都会接收并在本机保存群消息。部分内容可能会发送给所选模型处理。',
);
const accessNote = () => t(
  'Saving changes only this conversation’s rule. It won’t connect an account, join a group or send a message.',
  '保存只会修改这个会话的策略，不会连接账号、加入群聊或发送消息。',
);

function SampleAvatar({ speaker, name }) {
  if (speaker === 'lin') return html`<svg viewBox="0 0 60 60" fill="none">
    <path fill="#ce804a" d="M8 24Q6 -4 23 14Q30 12 38 14Q55 -5 52 25C68 69 -8 69 8 24"/>
    <path fill="#fff3d6" d="M8 33Q18 42 30 27Q42 42 52 33C53 62 6 62 8 33"/>
    <path stroke="#623426" stroke-width="2" stroke-linecap="round" d="M15 26Q19 30 23 26M37 26Q41 30 45 26M30 34q-4 6 -7 1m7 -1q4 6 7 1"/>
    <path fill="#703d30" d="M26 31h8l-4 4z"/>
    <path stroke="#9e5435" stroke-width="2" d="M30 14v7m-6 -6 1 4m11 -4 -1 4"/>
  </svg>`;
  if (speaker === 'jo') return html`<svg viewBox="0 0 60 60">
    <circle cx="44" cy="16" r="7" fill="#fff6d7"/>
    <path fill="#7799a6" d="M0 40 15 27 19 30 31 14 60 45V60H0Z"/>
    <path fill="#f6faf9" d="M22 26 31 14 43 27 31 21 29 25 27 23Z"/>
    <path fill="#406778" d="M0 49 32 26 44 32 60 22V60H0Z"/>
    <path fill="#729c94" d="M0 31Q15 36 25 44 48 35 60 38V60H0Z"/>
    <path fill="#375d5f" d="M0 59Q20 43 60 44V60H0Z"/>
  </svg>`;
  const portrait = speaker === 'self' && /^(秋月|qiuyue)$/i.test(name);
  return portrait ? html`<img src="/app/life/portrait.webp" alt="" />` : Array.from(name)[0];
}

function SampleMessage({ speaker, name, children }) {
  return html`<div class=${'participation-message ' + speaker}>
    <span class="participation-avatar" aria-hidden="true">
      <${SampleAvatar} ...${{ speaker, name }} />
    </span>
    <div><strong>${name}</strong><p>${children}</p></div>
  </div>`;
}

function ConversationSample({ mode, name, heading, back }) {
  const lin = t('Lin', '阿岚');
  return html`<aside class="participation-sample" aria-labelledby="participation-sample-title">
    <h2 id="participation-sample-title" ref=${heading} tabIndex="-1"><${Icon} name="chat" />${t('A group conversation', '群聊示例')}</h2>
    <div class="participation-thread">
      <${SampleMessage} speaker="lin" name=${lin}>${t('What should we watch this week?', '这周看什么？')}<//>
      <${SampleMessage} speaker="jo" name=${t('Jo', '小舟')}>${t('I’m in the mood for a comedy.', '想看喜剧。')}<//>
      <div class="participation-outcome" aria-live="polite" aria-atomic="true">
        ${mode === 'normal' ? html`
          <${SampleMessage} speaker="self" name=${name}>${t('How about a silent comedy? We can do the voices.', '不如看默片？咱们自己配音。')}<//>
          <${SampleMessage} speaker="lin" name=${lin}>${t('You’re on popcorn duty, too!', '那爆米花也交给你啦！')}<//>
        ` : html`
          <p class="participation-caption">${t('This chatter doesn’t wake thoughts.', '这些闲聊不会唤醒思考。')}</p>
          <${SampleMessage} speaker="lin" name=${lin}><b>@${name}</b> ${t('What do you think?', '你呢？')}<//>
          ${mode === 'addressed-only'
            ? html`<${SampleMessage} speaker="self" name=${name}>${t('I vote for one that makes us laugh out loud.', '能笑出声的那种，我投一票。')}<//>`
            : html`<p class="participation-caption">${t('Even a mention won’t wake thoughts. Replies are blocked.', '即使被点名也不会唤醒思考，不能回复。')}</p>`}
        `}
      </div>
    </div>
    <p class="participation-caption">${t('Fictional example · Never sent to the group or a model', '虚构对话示例，不会发到群里或发送给模型')}</p>
    <button type="button" class="participation-link participation-jump" onClick=${back}>${t('Back to modes', '返回参与方式')}</button>
  </aside>`;
}

function PolicyStatus({ overview, hash, receipt, stale, target }) {
  const daemon = overview?.daemon;
  const saved = receipt?.hash === hash;
  const pending = daemon?.changed?.includes('config') || (saved && receipt.startedAt === daemon?.startedAt);
  let message;
  if (stale || !daemon) message = t('Runtime status unavailable.', '暂时无法确认运行状态。');
  else if (!daemon.running) message = t('Service stopped. Saved rules apply on startup.', '服务未运行，保存的策略将在启动后生效。');
  else if (pending) message = t('Restart to apply saved rules. The running service still uses its earlier settings.', '需重启才能应用已保存的策略，当前服务仍在使用之前的配置。');
  else if (!daemon.startedAt || overview.config?.hash !== hash || !overview.status?.ready)
    message = t('Saved rules shown. Runtime settings are unconfirmed.', '此处显示已保存的策略，运行中的设置尚未确认。');
  else message = t('Service started with this configuration.', '服务已使用这份配置启动。');
  return html`<p role="status" class="participation-status">
    ${saved && receipt.ref === target && html`<strong>${t('Saved. ', '已保存。')}</strong>`}
    ${message} ${!stale && daemon?.running && overview.status?.paused && t('Paused. Thinking and new actions are on hold. ', '已暂停思考和新的行动。')}
    ${(stale || !daemon?.running || pending || overview.status?.paused) && html`<a href="#/overview">${t('Overview', '运行总览')}</a>`}
  </p>`;
}

function GroupEditor({ form, overview, stale, refresh, groups, prefix, recentFailed }) {
  // Freeze the selection, even if the live feed changes while editing.
  const optionLabel = useMemo(() => distinctNames([...groups]), [groups]);
  const [picked, setPicked] = useState(() => groups.keys().next().value ?? '');
  const [typed, setTyped] = useState('');
  const [choice, setChoice] = useState(null);
  const [review, setReview] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const [error, setError] = useState('');
  const [mustReload, setMustReload] = useState(false);
  const [busy, run] = useOperation();
  const heading = useRef(null);
  const selectedMode = useRef(null);
  const refInput = useRef(null);
  const example = prefix ? prefix + (prefix.split(':').length === 3 ? '' : 'account:') + 'group:123' : 'telegram:123:group:-456';
  const rules = form.raw.policies?.conversations ?? {};
  const ref = picked || typed.trim();
  const saved = groupPolicy(rules, ref);
  const exact = saved?.key === ref;
  const inherited = exact ? groupPolicy(rules, ref, true) : saved;
  const mode = choice === 'inherit' ? inherited.mode : choice ?? saved?.mode ?? 'addressed-only';
  const dirty = Boolean(saved && (choice === 'inherit' || (choice && mode !== saved.mode)));
  const ignored = form.effective.policies?.ignoredActors ?? form.raw.policies?.ignoredActors ?? [];
  const canSave = saved && (!exact || dirty) && !busy && !mustReload && !review && !form.secrets.loading;
  const name = form.state.data.identityName || overview?.identityName || getIdentityName();
  useUnsavedChanges(dirty || Boolean(typed) || Boolean(review));

  const reset = () => { setChoice(null); setError(''); setReview(null); };
  const select = async next => {
    if ((dirty || typed) && !await confirmAction(t('Discard this draft and change conversations?', '放弃当前草稿并切换会话？'), t('Discard and switch', '放弃并切换'), true, { focusCancel: true })) return;
    reset();
    setPicked(next);
    setTyped('');
  };
  const check = () => run('check', async () => {
    if (!canSave) return;
    setError('');
    const raw = changeRule(form.raw, ref, choice ?? mode);
    try {
      const result = await api('/api/config/check', { method: 'POST', body: { raw }, timeout: 20_000 });
      if (!result?.valid) { setError(result?.error || t('Check the configuration.', '请检查配置。')); return; }
      setReview({ raw, hash: form.hash, secretRevision: form.credentialRevision, context: result.context });
    } catch (problem) {
      if (form.revisionReview.reject(problem)) setMustReload(true);
      setError(problem.message);
    }
  });
  const save = () => run('save', async () => {
    if (!review || mustReload) return;
    try {
      const result = await api('/api/config', { method: 'PUT', body: { raw: review.raw, hash: review.hash, secretRevision: review.secretRevision }, timeout: 30_000 });
      form.accept(review.raw, result);
      setReceipt({ hash: result.hash, startedAt: overview?.daemon?.startedAt, ref });
      setPicked(ref);
      setTyped('');
      reset();
      refresh?.();
    } catch (problem) {
      setReview(null);
      form.revisionReview.reject(problem);
      setMustReload(true);
      setError(problem.status === 409
        ? t('Configuration changed elsewhere. Load the latest rules and review your choice again.', '配置已在别处修改。请加载最新策略并重新确认。')
        : problem.message);
    }
  });
  const reload = () => run('reload', async () => {
    if (form.revisionReview.blocked) {
      form.revisionReview.acknowledge();
      if (form.revisionReview.state.config) { setMustReload(false); setError(''); }
      return;
    }
    if ((dirty || typed) && !await confirmAction(t('Discard this draft and load the latest rules?', '放弃草稿并加载最新策略？'), t('Discard and reload', '放弃并加载'), true, { focusCancel: true })) return;
    try {
      await form.reload();
      reset();
      setTyped('');
      setMustReload(false);
      refresh?.();
    } catch (problem) { setError(problem.message); }
  });

  return html`<section class="participation" aria-labelledby="participation-title">
    <div class="participation-form">
      <fieldset class="participation-target" disabled=${Boolean(busy || review)}>
        <legend><${Icon} name="people" />${t('Group, channel or thread', '群聊、频道或话题')}</legend>
        ${(groups.size > 0 || picked) && html`<${Choice} mode="search" value=${picked} aria-label=${t('Recent and configured conversations', '最近和已配置的会话')}
            onChange=${event => {
              const next = event.currentTarget.value;
              if (dirty || typed) {
                for (const option of event.currentTarget.options) option.selected = option.value === picked;
              }
              void select(next);
            }}>
          ${picked && !groups.has(picked) && html`<option value=${picked}>${picked}</option>`}
          ${[...groups].map(([key, label]) => html`<option key=${key} value=${key}>${optionLabel(key, label)}</option>`)}
          <option value="">${t('Enter a different conversation…', '手动输入其他会话…')}</option>
        <//>`}
        ${picked ? html`<code dir="ltr">${picked}</code>` : html`
          <input type="text" ref=${refInput} dir="ltr" autocomplete="off" autocapitalize="none" spellcheck="false"
            aria-label=${t('Exact conversation reference', '完整会话标识')} aria-describedby="participation-help"
            placeholder="platform:account:group:id"
            aria-invalid=${Boolean(typed && !saved)} value=${typed}
            onInput=${event => {
              if (choice === 'inherit') setChoice(null);
              setError('');
              setTyped(event.currentTarget.value);
            }} />
          <div id="participation-help">
            ${!saved && html`<span>${t('Before inviting, use the app’s account and conversation IDs. Use group, channel or thread without wildcards. Example', '邀请前可用应用提供的账号 ID 和会话 ID 设置参与方式。类型可用 group、channel 或 thread，不支持通配符。例如')} <code dir="ltr">${example}</code></span>`}
            ${!typed && prefix && html`<button type="button" class="participation-link" onClick=${() => {
              setTyped(prefix);
              refInput.current.focus();
            }}>${t('Start with ', '填入前缀 ')}${prefix}</button>`}
          </div>
        `}
        ${recentFailed && html`<small>${t('Recent conversations unavailable. You can still enter a reference.', '暂时无法读取最近会话，仍可手动输入。')}</small>`}
      </fieldset>
      ${saved && html`<div class="participation-rule">
        ${t('On file', '已配置')} · <strong>${labelFor(saved.mode)}</strong> · ${exact ? t('Exact rule', '本会话策略')
          : saved.key ? html`${t('From ', '继承自 ')}<code>${saved.key}</code>` : t('Default', '系统默认')}
      </div>`}
      <fieldset class="participation-modes" disabled=${Boolean(busy || review)}>
        <legend class="visually-hidden">${t('Participation mode', '参与方式')}</legend>
        ${modes().map(([value, title, hint]) => html`<label key=${value} class=${mode === value ? 'chosen' : ''}>
          <input type="radio" name="participation" ref=${mode === value ? selectedMode : null}
            value=${value} checked=${mode === value} onChange=${() => setChoice(value)} />
          <span><strong>${title}</strong><small>${hint}</small></span>
        </label>`)}
        ${exact && html`<button type="button" class="participation-link" aria-pressed=${choice === 'inherit'}
          onClick=${() => setChoice(choice === 'inherit' ? null : 'inherit')}>
          ${choice === 'inherit' ? t('Undo removal', '撤销移除') : t('Remove exact rule and inherit', '移除本会话策略，改为继承')} · ${labelFor(inherited.mode)}
        </button>`}
      </fieldset>
      <button type="button" class="participation-link participation-jump" onClick=${() => heading.current.focus()}>${t('See a group example', '查看群聊示例')}</button>
      <div class="participation-disclosure"><${Icon} name="shield" /><div>${disclosure()}
        ${ignored.length > 0 && html`<p>${t('Messages from ignored accounts still won’t wake thoughts, even when addressed.', '被忽略账号的消息即使点名也不会唤醒思考。')}</p>`}
        <a href="#/config/policies">${t(`All rules & ignored accounts (${ignored.length})`, `全部策略与忽略账号（${ignored.length}）`)}</a>
      </div></div>
      <div class="participation-actions">
        ${mustReload ? html`<button type="button" class="participation-submit" disabled=${Boolean(busy)} onClick=${reload}>${t('Load latest rules', '加载最新策略')}</button>`
          : html`<button type="button" class="participation-submit" disabled=${!canSave} onClick=${check}>
            ${busy === 'check' ? t('Checking…', '检查中…') : choice === 'inherit' ? t('Review removal', '检查移除操作') : t('Review rule', '检查策略')}<${Icon} name="arrow" />
          </button>`}
        ${(choice || typed) && html`<button type="button" class="participation-link" disabled=${Boolean(busy)} onClick=${() => { reset(); setTyped(''); }}>${t('Cancel', '取消')}</button>`}
      </div>
      ${error && html`<p class="participation-error" role="alert">${error}</p>`}
      <${PolicyStatus} ...${{ overview, hash: form.hash, stale, receipt, target: ref }} />
    </div>
    <${ConversationSample} ...${{ mode, name, heading }} back=${() => selectedMode.current.focus()} />
    ${review && html`<${Modal} class="participation-review" title=${choice === 'inherit' ? t('Remove exact rule?', '移除本会话策略？') : t('Save this exact rule?', '保存本会话策略？')}
      busy=${Boolean(busy)} onClose=${() => setReview(null)} footer=${html`
        <button data-autofocus="" class="ghost" disabled=${Boolean(busy)} onClick=${() => setReview(null)}>${t('Cancel', '取消')}</button>
        <button class="primary" disabled=${Boolean(busy)} onClick=${save}>${busy ? t('Saving…', '保存中…') : t('Confirm and save', '确认并保存')}</button>`}>
      <strong>${groups.get(ref)} <code dir="ltr">${ref}</code></strong>
      <p>${saved.mode !== mode && html`${labelFor(saved.mode)} → `}<strong>${labelFor(mode)}</strong>
        ${choice === 'inherit' ? html` · ${inherited.key ?? t('Default', '系统默认')}` : null}
      </p>
      ${!exact && html`<p>${t('This exact rule takes priority over broader settings.', '本会话策略将优先于范围更大的规则。')}</p>`}
      <p>${modes().find(([value]) => value === mode)[2]}</p>
      <p>${disclosure()}</p>
      <p>${accessNote()} ${t('Applies on the next service start or restart.', '下次启动或重启服务后生效。')}</p>
      <${ContextNote} context=${review.context} />
    <//>`}
  </section>`;
}

export function ParticipationPage({ sections, ...props }) {
  return html`<header class="row between wrap">
      <${PageTitle} id="participation-title">${t('Group participation', '在群里，怎么参与？')}<//>
      <a class="button ghost" href="#/apps">${t('Apps & accounts', '应用与账号')}</a>
    </header>
    ${sections}
    <${ParticipationSettings} ...${props} />`;
}

function ParticipationSettings({ overview, live: snapshot, stale, refresh, subtab, detail }) {
  const form = useConfigDraft();
  const { revision, live } = useCurrentLive(overview, snapshot);
  const recent = useAsync(async signal => {
    const { items } = await api('/api/events/recent?limit=150', { signal });
    // Retain only group identifiers and titles. No conversation content
    // or real participants are ever used to construct the sample.
    return { revision, groups: items.filter(item => isGroupRef(item.conversation))
      .map(({ conversation, conversationName }) => ({ conversation, conversationName })) };
  }, [revision]);
  const platform = /^[a-z][a-z0-9_-]*$/.test(subtab || '') ? subtab : '';
  const account = platform && form.effective.apps?.[detail]?.accountId;
  const prefix = platform ? platform + ':' + (account ? encodeURIComponent(account) + ':' : '') : '';
  const rules = form.raw?.policies?.conversations;
  const groups = useMemo(() => groupList(recent.data?.revision === revision ? recent.data.groups : [],
    live?.items ?? [], rules ?? {}, prefix), [recent.data, revision, live?.items, rules, prefix]);
  if (overview?.onboarding?.configExists === false) return html`<p class="note"><a href="#/overview">${t('Set up your configuration first', '请先在总览创建配置')}</a></p>`;
  if (!form.state.data) return html`<${Loading} state=${form.state} />`;
  if (!form.raw || form.error || !form.hash) return html`<p class="note error" role="alert">${form.error} <a href="#/config/raw">${t('Repair configuration', '修复配置')}</a></p>`;
  if (!recent.data && recent.loading) return html`<${Loading} state=${recent} />`;
  // The shell confirms an account change before updating the route. Do
  // not carry a reviewed edit or an old account selection across that change.
  return html`<${GroupEditor} key=${subtab + '/' + detail}
    ...${{ form, overview, stale, refresh, groups, prefix, recentFailed: recent.error }} />`;
}
