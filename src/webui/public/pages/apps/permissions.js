import { Choice } from '../../choice.js';
import { Icon } from '../../icons.js';
import { api, Badge, html, Loading, Modal, t, toast, useAsync, useMemo, useOperation, useState } from '../../lib.js';

/** Universal multi-platform Tool Permissions modal (works for any App with `hasCatalog === true`). */
export function PermissionsModal({ instance, configHash: initialHash, onClose, onSaved }) {
  const [configHash] = useState(initialHash);
  const catalog = useAsync(signal => api(`/api/apps/${encodeURIComponent(instance.appId)}/catalog`, { signal }), [instance.appId]);
  const [tools, setTools] = useState(() => structuredClone(instance.tools ?? { allow: '*', deny: [] }));
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [accessFilter, setAccessFilter] = useState('all');
  const [operation, perform] = useOperation();
  const saving = Boolean(operation);
  const [error, setError] = useState('');

  const actions = catalog.data?.actions ?? [];
  const frequentSet = useMemo(() => new Set(catalog.data?.frequent ?? []), [catalog.data]);
  const defaultDeny = useMemo(() => new Set(catalog.data?.defaultDeny), [catalog.data]);
  const categories = useMemo(() => {
    const counts = new Map();
    for (const action of actions) {
      const cat = action.category || 'general';
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return [...counts.entries()];
  }, [actions]);

  const isAllowed = name => !tools.deny.includes(name)
    && (tools.allow === '*' ? !defaultDeny.has(name) : tools.allow.includes(name));
  const allowedCount = actions.filter(action => isAllowed(action.name)).length;
  const readOnlyCount = actions.filter(action => action.readOnly).length;
  const dirty = JSON.stringify(tools) !== JSON.stringify(instance.tools ?? { allow: '*', deny: [] });

  const labels = instance.management?.operations ?? {};
  const caption = name => Object.hasOwn(labels, name) ? t(labels[name].en, labels[name].zh) : '';
  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => actions.filter(action => {
    const actionCat = action.category || 'general';
    if (category && actionCat !== category) return false;
    if (needle && !caption(action.name).toLowerCase().includes(needle) && !action.name.toLowerCase().includes(needle) && !(action.summary ?? '').toLowerCase().includes(needle) && !actionCat.toLowerCase().includes(needle)) return false;
    if (accessFilter === 'readonly') return action.readOnly;
    if (accessFilter === 'write') return !action.readOnly;
    if (accessFilter === 'allowed') return isAllowed(action.name);
    if (accessFilter === 'denied') return !isAllowed(action.name);
    return true;
  }), [actions, category, needle, accessFilter, tools, defaultDeny, labels]);

  const toggleOne = (name, allowOn) => {
    setTools(prev => {
      if (prev.allow === '*') {
        const deny = allowOn ? prev.deny.filter(item => item !== name) : [...new Set([...prev.deny, name])].sort();
        return { allow: '*', deny };
      }
      const allow = allowOn ? [...new Set([...prev.allow, name])].sort() : prev.allow.filter(item => item !== name);
      const deny = allowOn ? prev.deny.filter(item => item !== name) : prev.deny;
      return { allow, deny };
    });
  };

  const applyBulk = (targetActions, allowOn) => {
    const names = new Set(targetActions.map(a => a.name).filter(name => !allowOn || !defaultDeny.has(name)));
    setTools(prev => {
      if (prev.allow === '*') {
        const deny = allowOn
          ? prev.deny.filter(name => !names.has(name))
          : [...new Set([...prev.deny, ...names])].sort();
        return { allow: '*', deny };
      }
      const allow = allowOn
        ? [...new Set([...prev.allow, ...names])].sort()
        : prev.allow.filter(name => !names.has(name));
      const deny = allowOn ? prev.deny.filter(name => !names.has(name)) : prev.deny;
      return { allow, deny };
    });
  };

  const setAllowAll = () => setTools({ allow: '*', deny: [] });
  const setReadOnlyOnly = () => {
    const readOnlyNames = actions.filter(a => a.readOnly && (!defaultDeny.has(a.name) || isAllowed(a.name))).map(a => a.name).sort();
    setTools({ allow: readOnlyNames, deny: [] });
  };
  const setDenyAll = () => setTools({ allow: [], deny: [] });

  const switchMode = mode => {
    if (mode === 'all') {
      const denied = actions.filter(a => !defaultDeny.has(a.name) && !isAllowed(a.name)).map(a => a.name).sort();
      setTools({ allow: '*', deny: denied });
    } else {
      const allowed = actions.filter(a => isAllowed(a.name)).map(a => a.name).sort();
      setTools({ allow: allowed, deny: [] });
    }
  };

  const save = () => perform('save', async () => {
    setError('');
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'PUT', timeout: 30_000,
        body: { tools, hash: configHash },
      });
      toast(
        result.restartRequired
          ? t(`Saved permissions for ${instance.instanceId}. Restart the daemon to apply.`, `已保存 ${instance.instanceId} 的接口权限，重启常驻进程后生效。`)
          : t(`Saved permissions for ${instance.instanceId}. Hot-reload to apply now.`, `已保存 ${instance.instanceId} 的接口权限，可点击热重载立即生效。`),
        'ok',
      );
      await onSaved(result.hash, tools);
      onClose();
    } catch (err) {
      setError(err.message);
    }
  });

  const source = catalog.data?.source;
  const shownAllowed = shown.filter(a => isAllowed(a.name)).length;

  return html`<${Modal} wide busy=${saving} suspendParent
    title=${`${instance.name} (${instance.instanceId}) · ${t('Tool Permissions', '接口权限')}`}
    onClose=${onClose}
    footer=${html`
      <span class="muted small spacer">
        ${dirty ? t('Unsaved permission changes', '有未保存的权限改动') : t('No unsaved changes', '暂无未保存改动')}
      </span>
      ${dirty ? html`<button class="ghost" disabled=${saving} onClick=${() => setTools(structuredClone(instance.tools ?? { allow: '*', deny: [] }))}>${t('Reset', '还原')}</button>` : null}
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || !catalog.data || !dirty} onClick=${save}>${saving ? t('Saving…', '保存中…') : t('Save permissions', '保存权限')}</button>
    `}>
    ${!catalog.data ? html`<${Loading} state=${catalog} />` : html`
      <div class="row between wrap">
        <div class="row wrap small muted">
          ${source ? html`<${Badge} kind="info">${source.name}${source.version ? ` · ${source.version}` : ''}${source.license ? ` (${source.license})` : ''}<//>` : null}
          <span>${t(`${allowedCount} of ${actions.length} allowed`, `已允许 ${allowedCount} / ${actions.length}`)}</span>
          <span>· ${t(`${readOnlyCount} read-only`, `${readOnlyCount} 个只读`)}</span>
        </div>
        <div class="segmented" role="group" aria-label=${t('Permission mode', '权限模式')}>
          <button type="button" class=${tools.allow === '*' ? 'active' : ''} onClick=${() => switchMode('all')}>${defaultDeny.size ? t('Wildcard (*)', '通配符 (*)') : t('Allow all (*)', '全部允许 (*)')}</button>
          <button type="button" class=${tools.allow !== '*' ? 'active' : ''} onClick=${() => switchMode('allowlist')}>${t('Allowlist only', '仅允许白名单')}</button>
        </div>
      </div>

      ${defaultDeny.size > 0 && html`<p class="note small">${t(
        'To enable an operation marked “Off by default”, select it individually in Allowlist only mode. Wildcard mode turns it off.',
        '标有「默认禁用」的接口需在「仅允许白名单」模式下逐项勾选。切换到通配符模式会禁用这些接口。',
      )}</p>`}
      ${error ? html`<p class="note error">${error}</p>` : null}

      <div class="row wrap perm-bulk-bar">
        <button type="button" class="ghost tiny" onClick=${setAllowAll}>${defaultDeny.size ? t('Allow defaults', '允许默认接口') : t('Allow all', '全部允许')}</button>
        <button type="button" class="ghost tiny" onClick=${setReadOnlyOnly}>${t('Allow only reads', '仅允许只读接口')}</button>
        <button type="button" class="ghost tiny danger" onClick=${setDenyAll}>${t('Deny all', '全部拒绝')}</button>
        <span class="spacer"></span>
        ${(category || needle || accessFilter !== 'all') ? html`
          <button type="button" class="ghost tiny" onClick=${() => applyBulk(shown, true)}>${t(`Allow shown (${shown.length})`, `允许当前筛选 (${shown.length})`)}</button>
          <button type="button" class="ghost tiny danger" onClick=${() => applyBulk(shown, false)}>${t(`Deny shown (${shown.length})`, `拒绝当前筛选 (${shown.length})`)}</button>
        ` : null}
      </div>

      ${categories.length > 1 ? html`<div class="kind-pills" role="group" aria-label=${t('Operation categories', '接口分类')}>
        <button type="button" class=${`kind-pill ${category === '' ? 'active' : ''}`} onClick=${() => setCategory('')}>
          ${t('All categories', '全部分类')} <span>${actions.length}</span>
        </button>
        ${categories.map(([cat, count]) => html`
          <button key=${cat} type="button" class=${`kind-pill ${category === cat ? 'active' : ''}`} onClick=${() => setCategory(cat)}>
            ${cat} <span>${count}</span>
          </button>
        `)}
      </div>` : null}

      <div class="row wrap filters">
        <div class="search-field app-permission-search">
          <${Icon} name="search" />
          <input type="search" placeholder=${t('Search operation name or summary…', '搜索接口名称或说明…')} value=${query} onInput=${event => setQuery(event.currentTarget.value)} />
        </div>
        <${Choice} mode="list" value=${accessFilter} onChange=${event => setAccessFilter(event.currentTarget.value)} aria-label=${t('Access filter', '读写与权限筛选')}>
          <option value="all">${t('All operations', '全部接口')}</option>
          <option value="readonly">${t('Read-only', '只读接口')}</option>
          <option value="write">${t('Write / actions only', '仅写操作')}</option>
          <option value="allowed">${t('Allowed', '已允许')}</option>
          <option value="denied">${t('Denied', '已拒绝')}</option>
        <//>
        ${category ? html`
          <button type="button" class="ghost tiny" onClick=${() => applyBulk(actions.filter(a => (a.category || 'general') === category), true)}>
            ${t(`Allow "${category}"`, `允许分类「${category}」`)}
          </button>
          <button type="button" class="ghost tiny danger" onClick=${() => applyBulk(actions.filter(a => (a.category || 'general') === category), false)}>
            ${t(`Deny "${category}"`, `拒绝分类「${category}」`)}
          </button>
        ` : null}
      </div>

      <div class="small muted">${t(`Showing ${shown.length} operations (${shownAllowed} allowed).`, `当前显示 ${shown.length} 个接口（已允许 ${shownAllowed} 个）。`)}</div>

      <div class="table-wrap perm-table-wrap">
        <table class="table small perm-table">
          <thead>
            <tr>
              <th aria-label=${t('Allow', '允许')}></th>
              <th>${t('Operation', '接口名')}</th>
              <th>${t('Access', '类型')}</th>
              <th>${t('Category', '分类')}</th>
              <th>${t('Summary', '说明')}</th>
            </tr>
          </thead>
          <tbody>
            ${shown.length ? shown.map(action => {
              const checked = isAllowed(action.name);
              const qualified = instance.traits?.multiInstance ? `${instance.instanceId}__${action.name}` : action.name;
              return html`<tr key=${action.name} class=${checked ? '' : 'perm-row-denied'}>
                <td class="perm-check-cell"><input type="checkbox" aria-label=${action.name} checked=${checked} disabled=${tools.allow === '*' && defaultDeny.has(action.name)} onChange=${event => toggleOne(action.name, event.currentTarget.checked)} /></td>
                <td class="mono nowrap">
                  <div class="perm-op-name"><strong>${action.name}</strong>${frequentSet.has(action.name) ? html`<${Badge} kind="accent">${t('frequent', '高频')}<//>` : null}</div>
                  ${defaultDeny.has(action.name) ? html`<div class="perm-op-meta"><${Badge} kind="warn">${t('Off by default', '默认禁用')}<//></div>` : null}
                  ${instance.traits?.multiInstance ? html`<div class="muted perm-op-qualified">${qualified}</div>` : null}
                </td>
                <td class="nowrap">
                  ${action.readOnly
                    ? html`<${Badge} kind="ok">${t('read-only', '只读')}<//>`
                    : html`<${Badge} kind="warn">${t('write', '写操作')}<//>`}
                </td>
                <td class="nowrap"><span class="muted">${action.category || 'general'}</span></td>
                <td>${caption(action.name) && html`<strong>${caption(action.name)}</strong> `}${action.summary || '—'}</td>
              </tr>`;
            }) : html`<tr><td colspan="5" class="muted app-permissions-empty">${t('No operations match the current filter.', '当前筛选条件下没有匹配的接口。')}</td></tr>`}
          </tbody>
        </table>
      </div>
    `}
  <//>`;
}
