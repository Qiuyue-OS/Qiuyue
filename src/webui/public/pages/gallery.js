import { followPrivateChat } from '../chat/client.js';
import { LifeStories } from '../chat/stories.js';
import { Choice } from '../choice.js';
import { actionLabel } from '../action-labels.js';
import { distinctNames } from '../feed-model.js';
import { TechnicalDetails, numberedFields } from '../technical-details.js';
import { useForgetRevision } from './chronicle.js';
import { api, Badge, confirmAction, EmptyState, html, Loading, Modal, PageHeader, t, toast, useAsync, useEffect, useOperation, useRef, useState } from '../lib.js';
import { Icon } from '../icons.js';
import { useUnsavedChanges } from '../navigation.js';

const imageUrl = (id, suffix = '') => `/api/gallery/${encodeURIComponent(id)}/image${suffix}`;
const date = value => value ? new Date(value).toLocaleString() : '—';
const size = value => value < 1024 * 1024 ? `${Math.round(value / 1024)} KB` : `${(value / 1024 / 1024).toFixed(1)} MB`;
const name = item => item.title || t('Untitled image', '未命名作品');
const outcomes = () => ({ success: t('Confirmed', '已成功'), failed: t('Failed', '失败'), unknown: t('Unconfirmed', '结果不确定'), pending: t('In progress', '进行中') });

export function DrawingDetails({ instanceMeta, id, onClose, onChange, onSelect, canEdit, preview = false }) {
  const [item, setItem] = useState();
  const [draft, setDraft] = useState();
  const [error, setError] = useState();
  const [saved, setSaved] = useState();
  const [operation, perform] = useOperation();
  const busy = Boolean(operation);
  const lastField = useRef(null);
  const alert = useRef(null);
  useEffect(() => {
    if (error) alert.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);
  const dirty = Boolean(saved && Object.keys(saved).some(key => draft[key] !== saved[key]));
  useUnsavedChanges(dirty);
  const leave = async action => {
    if (busy) return;
    if (dirty && !await confirmAction(t('Discard unsaved changes to this work?', '放弃这件作品未保存的修改？'), t('Discard', '放弃'), true, { focusCancel: true })) {
      lastField.current?.focus();
      return;
    }
    action();
  };
  const load = () => api(`/api/gallery/${encodeURIComponent(id)}`).then(next => {
    const fields = { title: next.title ?? '', description: next.description ?? '', note: next.note ?? '', tags: next.tags.join(', '),
      favorite: Boolean(next.favorite), archived: Boolean(next.archived) };
    setItem(next); setDraft(fields); setSaved(fields); setError(undefined);
    return true;
  }, err => { setError(err); return false; });
  useEffect(() => { load(); }, [id]);
  const field = (key, value) => setDraft(previous => ({ ...previous, [key]: value }));
  const save = event => {
    event.preventDefault();
    if (canEdit) perform('save', update);
  };
  const update = async () => {
    setError(undefined);
    const changes = { ...draft, tags: draft.tags.split(/[,，\n]/).map(tag => tag.trim()).filter(Boolean) };
    if (!changes.title.trim()) delete changes.title;
    try {
      await api(`/api/gallery/${encodeURIComponent(id)}`, { method: 'PUT', body: { revision: item.revision, changes } });
      setSaved(draft);
      onChange();
      if (!await load()) return;
      toast(t('Work updated', '作品已更新'));
    } catch (error) { setError(error); }
  };
  const remove = async () => {
    if (busy || !canEdit || !await confirmAction(
      t('Permanently deletes this artwork. Archive it instead to keep a copy.', '将永久删除原图且无法恢复；若想保留请改用「归档」。'),
      t('Confirm deletion', '确认删除'), true, { focusCancel: true },
    )) return;
    perform('delete', async () => {
      setError(undefined);
      try { await api(`/api/gallery/${encodeURIComponent(id)}`, { method: 'DELETE', body: { revision: item.revision } }); onChange(); onClose(); toast(t('Work deleted', '作品已删除')); }
      catch (error) { setError(error); }
    });
  };
  const chat = distinctNames([...(item?.sources ?? []).map(src => [src.conversation]), ...(item?.uses ?? []).map(use => [use.target])]);
  const person = distinctNames((item?.sources ?? []).map(src => [src.person, src.name]));
  return html`<${Modal} wide class="gallery-modal" busy=${busy} title=${item ? name(item) : t('Work details', '作品详情')} onClose=${() => leave(onClose)} footer=${!preview && item && !item.deletedAt ? html`
    <button class="danger" disabled=${busy || !canEdit} onClick=${remove}>${t('Delete', '删除作品')}</button>
    <span class="spacer"></span>
    <button disabled=${busy || !canEdit} type="submit" form="gallery-edit">${busy ? t('Working…', '处理中…') : t('Save changes', '保存修改')}</button>` : null}>
    ${error ? html`<div class="note error" role="alert" ref=${alert}>${error.message} <button class="ghost" disabled=${busy} onClick=${() => leave(() => perform('reload', load))}>${t('Reload details', '重新载入')}</button></div>` : null}
    ${!item ? error ? null : html`<p class="muted">${t('Loading…', '正在载入…')}</p>` : html`
      <div class="gallery-detail">
        <div class="gallery-preview">
          ${item.available ? html`<img src=${imageUrl(id)} alt=${item.description || name(item)} /><a class="button ghost" href=${imageUrl(id, '?download=true')} download>${t('Download original', '下载原图')}</a>` : html`<div class="empty-state">${item.deletedAt ? t('This work has been deleted.', '作品已删除') : t('The original file is missing.', '原图文件缺失')}</div>`}
          <p class="muted small">${item.width && item.height ? `${item.width} × ${item.height} · ` : ''}${size(item.bytes)} · ${date(item.createdAt)}</p>
          ${item.timeSource === 'file' ? html`<p class="muted small">${t('Date recovered from the file; creation details are unknown.', '日期来自历史文件，原始创作信息未知。')}</p>` : null}
        </div>
        <form id="gallery-edit" onSubmit=${save} class="gallery-form">
          ${preview ? html`<p class="gallery-prose" dir="auto">${item.description}</p>`
            : html`<fieldset disabled=${busy || !canEdit || Boolean(item.deletedAt)} onFocusIn=${event => { lastField.current = event.target; }}>
            <label>${t('Title', '作品名称')}<input value=${draft.title} maxLength="160" placeholder=${t('Untitled image', '未命名作品')} onInput=${event => field('title', event.currentTarget.value)} /></label>
            <label>${t('What the image shows', '实际画面描述')}<textarea rows="4" maxLength="2000" value=${draft.description} placeholder=${t('Describe the actual image, separately from the generation prompt.', '根据实际图片填写，与创作提示词分开。')} onInput=${event => field('description', event.currentTarget.value)} /></label>
            <label>${t('Tags', '标签')}<input value=${draft.tags} placeholder=${t('Separate tags with commas', '用逗号分隔，例如：雨夜，街景，水彩')} onInput=${event => field('tags', event.currentTarget.value)} /></label>
            <label>${t('Personal note', '作品备注')}<textarea rows="2" maxLength="2000" value=${draft.note} onInput=${event => field('note', event.currentTarget.value)} /></label>
            <div class="row wrap"><label class="check"><input type="checkbox" checked=${draft.favorite} onChange=${event => field('favorite', event.currentTarget.checked)} />${t('Favorite', '收藏')}</label><label class="check"><input type="checkbox" checked=${draft.archived} onChange=${event => field('archived', event.currentTarget.checked)} />${t('Archived', '归档')}</label></div>
          </fieldset>`}
          ${!preview && !canEdit ? html`<p class="muted small">${t('Start the service to organize works.', '启动服务后可整理作品。')}</p>` : null}
          <details open><summary>${t('Creation prompt', '创作提示词')}</summary><p class="gallery-prose">${item.prompt || t('Unknown', '未知')}</p><p class="muted small">${t('Image model', '绘画模型')}：${item.model || t('Unknown', '未知')}${item.transparentBackground ? html` · <${Badge}>${t('Transparent background', '透明背景')}<//>` : null}</p>
            ${item.references?.length ? html`<div class="gallery-refs"><div class="muted small">${t('Reference images', '参考图片')}</div><ul>${item.references.map((ref, idx) => html`<li key=${idx} class="small"><span>${t(`Image ${idx + 1}`, `图 ${idx + 1}`)}：</span>${ref.drawingId ? html`<button type="button" class="link" onClick=${() => leave(() => onSelect?.(ref.drawingId))}>${t('View referenced work', '查看参考作品')}</button>` : ref.url ? t('Image from a link', '链接图片') : t(`Event image #${ref.index ?? 0}`, `事件图片 #${ref.index ?? 0}`)}</li>`)}</ul></div>` : null}
          </details>
        </form>
      </div>
      <div class="gallery-history"><h3>${t('Creation context', '创作来源')}</h3>${item.sources.length ? item.sources.map(source => html`<div class="gallery-source"><div class="muted small">${[chat(source.conversation), person(source.person, source.name), source.at && date(source.at)].filter(Boolean).join(' · ')}</div><p>${source.text || t('Original record is unavailable.', '原始记录不可用。')}</p></div>`) : html`<p class="muted">${t('No recorded social context.', '没有已记录的聊天来源。')}</p>`}
        <h3>${t('Usage history', '使用记录')}</h3>${item.uses.length ? html`<div class="compact-list">${item.uses.map(use => html`
          <div key=${use.id} class="compact-list-item">
            <div class="row between wrap small">
              <strong>${actionLabel(use.kind, instanceMeta)}</strong>
              <${Badge} kind=${use.status === 'success' ? 'ok' : use.status === 'failed' ? 'bad' : 'warn'}>${outcomes()[use.status] || use.status}<//>
            </div>
            <div class="muted small">${[use.target !== use.kind && chat(use.target), date(use.at)].filter(Boolean).join(' · ')}</div>
            ${use.status === 'unknown' ? html`<a class="small" href="#/workbench/health/receipts">${t('Check receipts', '核查回执')}</a>` : null}
          </div>`)}</div>` : html`<p class="muted">${t('No recorded use yet.', '还没有使用记录。')}</p>`}
      </div>
      <${TechnicalDetails} fields=${[
        [t('Artwork ID', '作品编号'), id],
        ...(item.references ?? []).flatMap((ref, i) => [
          [t(`Reference ${i + 1}`, `参考图 ${i + 1}`), ref.drawingId ?? ref.eventId],
          [t(`Image URL ${i + 1}`, `图片链接 ${i + 1}`), ref.url],
        ]),
        ...item.sources.flatMap((src, i) => [
          [t(`Source ${i + 1}`, `来源 ${i + 1}`), src.id],
          [t(`Conversation ${i + 1}`, `会话 ${i + 1}`), src.conversation],
          [t(`Speaker ${i + 1}`, `发言人 ${i + 1}`), src.person],
        ]),
        ...item.uses.flatMap((use, i) => [
          [t(`Action ID ${i + 1}`, `行动编号 ${i + 1}`), use.id],
          [t(`Action ${i + 1}`, `行动名 ${i + 1}`), use.kind],
          [t(`Destination ${i + 1}`, `去向 ${i + 1}`), use.target !== use.kind && use.target],
        ]),
      ]} />`}
  <//>`;
}

function SharedWorks() {
  const [data, setData] = useState();
  const [failed, setFailed] = useState(false);
  const [storyId, openStory] = useState();
  const [entryId, inspect] = useState();
  const subscription = useRef();
  useEffect(() => {
    const conceal = () => { setData(undefined); inspect(); };
    const live = subscription.current = followPrivateChat(next => {
      setData(next);
      setFailed(false);
    }, { conceal, unavailable: () => { conceal(); setFailed(true); } });
    return live.stop;
  }, []);
  // A drawing can cite only one of several images in a message. Resolve the
  // selected fragment from this story again whenever its visibility changes.
  const story = data?.stories.find(item => item.id === storyId);
  const entry = story?.entries.find(item => item.id === entryId);
  return html`<div class="shared-works">
    <a class="button ghost" href="#/gallery"><${Icon} name="previous" />${t('Gallery', '作品')}</a>
    ${data ? html`<${LifeStories} name=${data.name} stories=${data.stories} storyId=${storyId}
      openStory=${openStory} inspect=${inspect} />`
      : failed ? html`<button type="button" onClick=${() => subscription.current.refresh()}>${t('Retry', '重试')}</button>`
        : html`<p role="status">${t('Loading…', '载入中…')}</p>`}
    ${entry && html`<${Modal} wide title=${story.title || t('Shared work', '共同作品')} onClose=${() => inspect()}>
      <div class="muted">${entry.from === 'me' ? t('You', '你') : data.name} · ${date(entry.at)}</div>
      ${entry.text && html`<p class="gallery-prose" dir="auto">${entry.text}</p>`}
      ${entry.media.map(media => media.kind === 'voice'
        ? html`<audio controls preload="none" src=${media.url}></audio>`
        : html`<img class="shared-source" src=${media.url} alt=${media.title || t('Reference image', '参考图片')} />`)}
    <//>`}
  </div>`;
}

const collectionKey = item => item.instanceId + ':' + item.id;
const collectionName = item => t(item.title.en, item.title.zh);

function CollectionBrowser({ collection, sections }) {
  const [input, edit] = useState('');
  const [filter, search] = useState({ query: '', offset: 0 });
  const [selected, select] = useState(null);
  const base = '/api/collections/' + encodeURIComponent(collection.instanceId) + '/' + encodeURIComponent(collection.id);
  const state = useAsync(signal => api(base + '?' + new URLSearchParams(filter), { signal }), [base, filter]);
  const page = state.data;
  const media = item => base + '/' + encodeURIComponent(item.id) + '/media';
  const current = page?.items.find(item => item.id === selected);
  return html`
    <${PageHeader} title=${t('Gallery', '作品')}>
      <button class="ghost" disabled=${state.loading} onClick=${state.reload}>${t('Refresh', '刷新')}</button><//>
    ${sections}
    <form class="gallery-filters row wrap" onSubmit=${event => {
      event.preventDefault();
      search({ query: input.trim(), offset: 0 });
    }}>
      <input class="gallery-search" type="search" aria-label=${t('Search works', '搜索作品')} maxLength="200"
        value=${input} onInput=${event => edit(event.currentTarget.value)} placeholder=${t('Title or description', '标题或描述')} />
      <button type="submit">${t('Search', '搜索')}</button>
      ${page && html`<span class="muted small gallery-total">${page.total} ${t('works', '件作品')}</span>`}
    </form>
    ${!page ? html`<${Loading} state=${state} />` : html`
      ${page.items.length ? html`<div class="gallery-grid">${page.items.map(item => html`
        <button key=${item.id} class="gallery-card" type="button" onClick=${() => select(item.id)}>
          ${item.preview === 'image' && html`<div class="gallery-card-image"><img loading="lazy" alt="" src=${media(item)} /></div>`}
          <div class="gallery-card-copy">
            <strong>${item.preview === 'audio' && html`<${Icon} name="play" /> `}${item.title}</strong>
            ${item.description && html`<p>${item.description}</p>`}
            <div class="muted small">${date(item.createdAt)}</div>
          </div>
        </button>`)}</div>` : html`<${EmptyState} title=${filter.query ? t('No matching works', '没有匹配的作品') : t('No works yet', '还没有作品')} />`}
      ${(filter.offset > 0 || page.nextOffset != null) && html`<div class="row between gallery-pagination">
        <button class="ghost" disabled=${!filter.offset || state.loading} onClick=${() => search({ ...filter, offset: Math.max(0, filter.offset - 24) })}>${t('Previous', '上一页')}</button>
        <button class="ghost" disabled=${page.nextOffset == null || state.loading} onClick=${() => search({ ...filter, offset: page.nextOffset })}>${t('Next', '下一页')}</button>
      </div>`}
    `}
    ${current && html`<${Modal} wide title=${current.title} onClose=${() => select(null)}>
      <div class="gallery-preview">
        ${current.preview === 'image' && html`<img src=${media(current)} alt=${current.title} />`}
        ${current.preview === 'audio' && html`<audio controls preload="none" src=${media(current)}></audio>`}
      </div>
      <div class="muted small">${collectionName(collection)} · ${date(current.createdAt)}</div>
      ${current.description && html`<p class="gallery-prose">${current.description}</p>`}
      ${current.uses.length > 0 && html`<section class="gallery-history"><h3>${t('Recent uses', '最近使用')}</h3>
        ${current.uses.map(use => html`<div key=${use.actionId} class="row wrap small">
          <${Badge} kind=${use.status === 'success' ? 'ok' : use.status === 'failed' ? 'bad' : 'warn'}>${outcomes()[use.status] || use.status}<//>
          ${date(use.at)}
        </div>`)}
      </section>`}
      <${TechnicalDetails} fields=${[
        [t('Resource ID', '资源编号'), current.id],
        ...numberedFields(t('Source ID', '来源编号'), current.origins),
        ...numberedFields(t('Action ID', '行动编号'), current.uses.map(use => use.actionId)),
      ]} />
    <//>`}
  `;
}

export function GalleryPage({ overview, live, sections, subtab, detail, accessLost }) {
  const revision = useForgetRevision(overview, live);
  if (accessLost) return null;
  if (subtab === 'shared') return html`<${SharedWorks} key=${JSON.stringify([revision, overview.config?.hash])} />`;
  const links = overview.appCollections ?? [];
  const collections = links.filter(link => !link.gallery);
  const drawings = links.find(link => link.gallery);
  const chosen = subtab === 'collection' && collections.find(link => collectionKey(link) === detail);
  const navigation = collections.length ? html`${sections}
    <nav class="row wrap" aria-label=${t('Collections', '作品集')}>
      <a class=${chosen ? 'button ghost' : 'button'} href="#/gallery" aria-current=${!chosen && 'page'}>${drawings ? collectionName(drawings) : t('Drawings', '画作')}</a>
      ${collections.map(link => html`<a key=${collectionKey(link)} class=${link === chosen ? 'button' : 'button ghost'}
        href=${'#/gallery/collection/' + collectionKey(link)} aria-current=${link === chosen && 'page'}>
        ${collectionName(link)} · ${link.instanceId}</a>`)}
    </nav>` : sections;
  if (chosen) return html`<${CollectionBrowser} key=${JSON.stringify([revision, overview.config?.hash, chosen])}
    collection=${chosen} sections=${navigation} />`;
  return html`<${GalleryView} key=${revision} overview=${overview} sections=${navigation} />`;
}

const pageSizes = [12, 24, 48, 96];
const pageSizeKey = 'qiuyue.gallery.pageSize';

function readPageSize() {
  try {
    const saved = Number(localStorage.getItem(pageSizeKey));
    if (pageSizes.includes(saved)) return saved;
  } catch { /* Storage may be unavailable in private browsing. */ }
  return 24;
}

function GalleryView({ overview, sections }) {
  const [form, setForm] = useState({ query: '', tag: '', person: '', conversation: '', from: '', to: '', view: 'active' });
  const [filter, setFilter] = useState(form);
  const [pageSize, setPageSize] = useState(readPageSize);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState();
  const state = useAsync(signal => {
    const params = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
    for (const key of ['query', 'tag', 'person', 'conversation']) if (filter[key].trim()) params.set(key, filter[key].trim());
    if (filter.from) params.set('from', new Date(`${filter.from}T00:00:00`).toISOString());
    if (filter.to) params.set('to', new Date(`${filter.to}T23:59:59.999`).toISOString());
    if (filter.view === 'archived') params.set('archived', 'true');
    if (filter.view === 'all') params.set('includeArchived', 'true');
    if (filter.view === 'favorite') params.set('favorite', 'true');
    if (filter.view === 'undescribed') params.set('needsDescription', 'true');
    return api(`/api/gallery?${params}`, { signal });
  }, [filter, pageSize, offset]);
  const refresh = state.reload;
  const set = (key, value) => setForm(previous => ({ ...previous, [key]: value }));
  const search = event => { event.preventDefault(); setOffset(0); setFilter({ ...form }); };
  const changePageSize = event => {
    const next = Number(event.currentTarget.value);
    setPageSize(next);
    setOffset(0);
    try { localStorage.setItem(pageSizeKey, String(next)); } catch { /* Keep the current selection in memory. */ }
  };
  const stats = state.data?.stats;
  const model = overview.appModelLinks?.find(item => item.capability === 'image-generation');
  return html`
    <${PageHeader} title=${t('Gallery', '作品')}>
      ${overview.onboarding?.hasEnabledLocalChat && html`<a class="button ghost" href="#/gallery/shared">${t('Shared works', '共同作品')}</a>`}
      <button class="ghost" disabled=${state.loading} onClick=${refresh}>${t('Refresh', '刷新')}</button><//>
    ${sections}
    ${stats?.missing > 0 ? html`<div class="note warn small">
      ${t(`${stats.missing} missing original file(s)`, `${stats.missing} 件作品缺失原图`)}
    </div>` : null}
    <form class="gallery-filters" onSubmit=${search}>
      <div class="row wrap"><input class="gallery-search" type="search" aria-label=${t('Search works', '搜索作品')} placeholder=${t('Search subjects, titles, prompts…', '搜索主体、作品名、提示词…')} value=${form.query} onInput=${event => set('query', event.currentTarget.value)} />
        <${Choice} mode="segments" aria-label=${t('Collection', '作品范围')} value=${form.view} onChange=${event => { const next = { ...form, view: event.currentTarget.value }; setForm(next); setFilter(next); setOffset(0); }}><option value="active">${t('Current works', '未归档')}</option><option value="favorite">${t('Favorites', '收藏')}</option><option value="archived">${t('Archived', '已归档')}</option><option value="undescribed">${t('Without description', '无描述')}</option><option value="all">${t('All works', '全部作品')}</option><//>
        <button type="submit">${t('Search', '搜索')}</button>
        ${stats ? html`<span class="muted small gallery-total">${stats.total} ${t('works', '件')} · ${size(stats.bytes)}</span>` : null}
      </div>
      <details><summary>${t('Filter by date, tag or origin', '按日期、标签或来源筛选')}</summary><div class="gallery-filter-grid">
        <label>${t('Tag', '标签')}<input value=${form.tag} onInput=${event => set('tag', event.currentTarget.value)} /></label>
        <label>${t('Person', '人物')}<input placeholder=${t('Person ID', '人物账号')} value=${form.person} onInput=${event => set('person', event.currentTarget.value)} /></label>
        <label>${t('Conversation', '来源会话')}<input placeholder=${t('Conversation ID', '会话 ID')} value=${form.conversation} onInput=${event => set('conversation', event.currentTarget.value)} /></label>
        <label>${t('From', '开始日期')}<input type="date" value=${form.from} onInput=${event => set('from', event.currentTarget.value)} /></label>
        <label>${t('Through', '结束日期')}<input type="date" value=${form.to} onInput=${event => set('to', event.currentTarget.value)} /></label>
      </div></details>
    </form>
    ${!state.data ? html`<${Loading} state=${state} />` : html`
      ${state.data.total > 0 ? html`<div class="row between wrap gallery-result-count">
        <span class="muted small">${state.data.total} ${t('results', '件作品')}${state.loading ? t(' · Loading…', ' · 载入中…') : ''}</span>
        <${Choice} mode="list" aria-label=${t('Works per page', '每页作品数')} value=${pageSize} onChange=${changePageSize}>
          ${pageSizes.map(n => html`<option key=${n} value=${n}>${t(`${n} per page`, `每页 ${n} 件`)}</option>`)}
        <//>
      </div>` : null}
      ${state.data.items.length ? html`<div class="gallery-grid">${state.data.items.map(item => html`<button key=${item.id} class="gallery-card" onClick=${() => setSelected(item.id)}>
        <div class="gallery-card-image">${item.available ? html`<img loading="lazy" src=${imageUrl(item.id, '?thumbnail=true')} alt=${item.description || name(item)} />` : html`<span>${t('Original missing', '原图缺失')}</span>`}${item.favorite ? html`<span class="gallery-star" aria-label=${t('Favorite', '已收藏')}>★</span>` : null}</div>
        <div class="gallery-card-copy"><div class="row between"><strong>${name(item)}</strong>${item.archived ? html`<${Badge}>${t('Archived', '归档')}<//>` : null}</div><p>${item.description || item.prompt || t('Creation details unknown', '创作信息未知')}</p><div class="gallery-tags">${item.tags.slice(0, 4).map(tag => html`<span>${tag}</span>`)}</div><div class="muted small">${date(item.createdAt)}</div></div>
      </button>`)}</div>` : html`<div class="card"><${EmptyState} icon=${html`<${Icon} name="gallery" />`} title=${stats?.total ? t('No matching works', '没有找到匹配的作品') : t('No works yet', '还没有作品')} description=${stats?.total ? t('Try another subject or widen the filters.', '换个关键词，或扩大筛选范围。') : t('Images created with the drawing app will appear here.', '使用画图应用生成的作品会自动保存在这里。')}
        action=${stats?.total ? html`<button onClick=${() => { const clean = { query: '', tag: '', person: '', conversation: '', from: '', to: '', view: 'all' }; setForm(clean); setFilter(clean); setOffset(0); }}>${t('Clear filters', '清除筛选')}</button>`
          : html`<a class="button" href=${model ? `#/models/${model.role}` : '#/models'}>${t('Drawing settings', '设置画图模型')}</a>`} /></div>`}
      ${offset || state.data.total > pageSize ? html`<div class="row between gallery-pagination">
        <button class="ghost" disabled=${offset === 0 || state.loading} onClick=${() => setOffset(value => Math.max(0, value - pageSize))}>${t('Previous', '上一页')}</button>
        <span class="muted small">${Math.floor(offset / pageSize) + 1} / ${Math.max(1, Math.ceil(state.data.total / pageSize))}</span>
        <button class="ghost" disabled=${state.data.nextOffset === null || state.loading} onClick=${() => setOffset(state.data.nextOffset)}>${t('Next', '下一页')}</button>
      </div>` : null}
    `}
    ${selected ? html`<${DrawingDetails} instanceMeta=${overview.instanceMeta} key=${selected} id=${selected} onClose=${() => setSelected(undefined)} onChange=${refresh} onSelect=${setSelected} canEdit=${overview.daemon.running} />` : null}
  `;
}
