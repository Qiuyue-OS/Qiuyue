import { Choice } from '../../choice.js';
import { Icon } from '../../icons.js';
import { Badge, FieldLabel, html, jsonError, Toggle, t, useRef, useState } from '../../lib.js';
import { generateShortObjectId } from './shared.js';

const { InlineSecretControl } = await import('./account-fields.js' + new URL(import.meta.url).search);

function formatMsHint(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `= ${ms / 3_600_000}${t('h', ' 小时')}`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `= ${ms / 60_000}${t('m', ' 分钟')}`;
  if (ms >= 1000) return `= ${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}${t('s', ' 秒')}`;
  return '';
}

// The enclosing save/create action must know when a visible draft cannot be
// represented by the last valid settings object, including in nested fields.
export function useJsonValidation() {
  const [errors, setErrors] = useState(new Set());
  const report = (field, invalid) => setErrors(previous => {
    if (previous.has(field) === invalid) return previous;
    const next = new Set(previous);
    if (invalid) next.add(field);
    else next.delete(field);
    return next;
  });
  return {
    invalid: errors.size > 0,
    has: field => errors.has(field),
    report,
    clear: () => setErrors(new Set()),
  };
}

function objectArray(text) {
  try {
    const rows = JSON.parse(text);
    if (Array.isArray(rows) && rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) return rows;
  } catch { /* Keep the verbatim input until the operator fixes it. */ }
}

/** Visual row editor for `type: "array"` with `items: { type: "object", properties: ... }` (e.g. RSS feeds, YouTube channels). */
function ObjectArrayField({ validation, fieldsZh, fieldId, fieldKey, prop, value, unset, fallback, onChange, resetTick = 0 }) {
  const [jsonMode, setJsonMode] = useState(false);
  // Key local JSON drafts by resetTick so clicking "Reset to default" synchronously drops stale/invalid text.
  const [jsonDraftState, setJsonDraftState] = useState(null);
  const jsonDraft = jsonDraftState && jsonDraftState.tick === resetTick ? jsonDraftState.text : undefined;
  const setJsonDraft = text => setJsonDraftState(text === undefined ? null : { tick: resetTick, text });
  const autoIdsRef = useRef(new Map());
  const lastResetTickRef = useRef(resetTick);
  if (lastResetTickRef.current !== resetTick) {
    lastResetTickRef.current = resetTick;
    autoIdsRef.current = new Map();
  }

  const itemProps = prop.items?.properties ?? {};
  const itemRequired = new Set(Array.isArray(prop.items?.required) ? prop.items.required : []);
  const idProp = itemProps.id;
  const autoIdSupported = Boolean(
    idProp && idProp.type === 'string' && !Array.isArray(idProp.enum) && (() => {
      if (!idProp.pattern) return true;
      try { return new RegExp(idProp.pattern).test('feed_1'); } catch { return false; }
    })(),
  );

  // Order fields naturally: for auto-ID schemas (like RSS feeds), put title & url before auto-generated id.
  const propKeys = Object.keys(itemProps);
  const orderedKeys = autoIdSupported
    ? [...propKeys.filter(k => k !== 'id'), ...(propKeys.includes('id') ? ['id'] : [])]
    : propKeys;

  const shown = unset ? fallback : value;
  const rows = Array.isArray(shown) ? shown.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
  const maxItems = typeof prop.maxItems === 'number' ? prop.maxItems : null;

  const commitRows = nextRows => onChange(nextRows);

  const addRow = () => {
    if (maxItems !== null && rows.length >= maxItems) return;
    commitRows([...rows, {}]);
  };

  const removeRow = index => {
    const nextMap = new Map();
    for (const [k, v] of autoIdsRef.current.entries()) {
      if (k < index) nextMap.set(k, v);
      else if (k > index) nextMap.set(k - 1, v);
    }
    autoIdsRef.current = nextMap;
    commitRows(rows.filter((_, i) => i !== index));
  };

  const updateRowField = (index, subKey, rawInput, subProp) => {
    const nextRows = rows.map((row, i) => (i === index ? { ...row } : row));
    const row = nextRows[index];
    const subType = Array.isArray(subProp.type) ? subProp.type[0] : subProp.type;

    if (subType === 'boolean') {
      row[subKey] = Boolean(rawInput);
    } else if (subType === 'integer' || subType === 'number') {
      const str = String(rawInput ?? '').trim();
      if (!str) delete row[subKey];
      else {
        const parsed = subType === 'number' ? Number(str) : Number.parseInt(str, 10);
        if (Number.isFinite(parsed)) row[subKey] = parsed;
      }
    } else {
      const str = String(rawInput ?? '');
      if (subKey === 'id') {
        const trimmed = str.trim();
        if (!trimmed) delete row.id;
        else row.id = trimmed;
        autoIdsRef.current.delete(index);
      } else if (!str.trim() && !itemRequired.has(subKey)) {
        delete row[subKey];
      } else {
        row[subKey] = subKey === 'url' ? str.trim() : str;
      }
    }

    if (autoIdSupported && subKey !== 'id') {
      const prevAuto = autoIdsRef.current.get(index);
      const currentId = typeof row.id === 'string' ? row.id.trim() : '';
      if ((!currentId || (prevAuto && currentId === prevAuto)) && (row.title || row.name || row.url)) {
        const otherIds = nextRows.map((r, i) => (i === index ? '' : r?.id)).filter(Boolean);
        const generated = generateShortObjectId(row, otherIds, idProp);
        row.id = generated;
        autoIdsRef.current.set(index, generated);
      }
    }

    commitRows(nextRows);
  };

  const ensureAutoIdOnBlur = index => {
    if (!autoIdSupported) return;
    const row = rows[index];
    if (!row || (typeof row.id === 'string' && row.id.trim())) return;
    if (!row.title && !row.name && !row.url) return;
    const nextRows = rows.map((r, i) => (i === index ? { ...r } : r));
    const otherIds = nextRows.map((r, i) => (i === index ? '' : r?.id)).filter(Boolean);
    const generated = generateShortObjectId(nextRows[index], otherIds, idProp);
    nextRows[index].id = generated;
    autoIdsRef.current.set(index, generated);
    commitRows(nextRows);
  };

  const jsonInvalid = jsonDraft !== undefined && !objectArray(jsonDraft);
  const toggleJsonMode = () => {
    if (jsonInvalid) return;
    setJsonDraft(undefined);
    setJsonMode(!jsonMode);
  };

  return html`<div class="schema-array-editor" data-array-field=${fieldKey}>
    <div class="row between wrap schema-array-head">
      <span class="small muted">
        ${t(`${rows.length} item${rows.length === 1 ? '' : 's'}`, `共 ${rows.length} 项`)}${maxItems ? ` / ${maxItems}` : ''}
      </span>
      <button type="button" class="ghost tiny" onClick=${event => { event.stopPropagation(); toggleJsonMode(); }}>
        ${jsonMode ? t('Visual editor', '切换可视化表单') : t('Advanced JSON', '切换高级 JSON 编辑')}
      </button>
    </div>

    ${jsonMode ? html`
      <textarea id=${fieldId} rows="6" class=${`mono ${jsonInvalid ? 'invalid' : ''}`}
        value=${jsonDraft ?? JSON.stringify(rows, null, 2)}
        aria-invalid=${jsonInvalid}
        onInput=${event => {
          const txt = event.currentTarget.value;
          setJsonDraft(txt);
          const parsed = objectArray(txt);
          validation.report(fieldId, !parsed);
          if (parsed) commitRows(parsed);
        }}
        onBlur=${() => {
          if (!jsonInvalid) setJsonDraft(undefined);
        }}></textarea>
      ${jsonInvalid ? html`<div class="field-help warn">${t('Enter a JSON array of objects. Use [] to clear the list.', '请输入合法的 JSON 对象数组，清空列表请输入 []。')}</div>` : null}
    ` : html`
      <div class="schema-array-rows">
        ${rows.length ? rows.map((row, index) => html`
          <div key=${index} class="schema-array-row">
            <div class="row between schema-array-row-head">
              <span class="mono small muted">#${index + 1}${row.id ? ` · ${row.id}` : ''}</span>
              <button type="button" class="ghost tiny danger"
                aria-label=${t(`Remove item #${index + 1}`, `删除第 ${index + 1} 项`)}
                onClick=${event => { event.stopPropagation(); removeRow(index); }}>
                <${Icon} name="trash" />${t('Remove', '删除')}
              </button>
            </div>
            <div class="schema-array-grid">
              ${orderedKeys.map(subKey => {
                const subProp = itemProps[subKey];
                const subMeta = localizedSchemaMeta(fieldsZh, subKey, subProp, fieldKey);
                const subType = Array.isArray(subProp.type) ? subProp.type[0] : subProp.type;
                const subId = `${fieldId}-${index}-${subKey}`;
                const subReq = itemRequired.has(subKey);
                const subVal = row[subKey];
                let subInvalid = false;
                if (subType === 'string' && typeof subVal === 'string' && subVal.trim() && subProp.pattern) {
                  try { subInvalid = !new RegExp(subProp.pattern).test(subVal.trim()); } catch { /* ignore */ }
                }

                const placeholder = subKey === 'id' && autoIdSupported
                  ? t('Auto-generated from title or URL', '留空将按名称/链接自动生成')
                  : subKey === 'url' ? 'https://example.com/feed.xml' : subMeta.description || '';

                return html`<div key=${subKey} class=${`schema-array-cell ${subKey === 'url' ? 'is-wide' : ''}`}>
                  <${FieldLabel} class="small" id=${subId} toggle=${subType === 'boolean'}>
                    ${subMeta.title}${subReq && !(subKey === 'id' && autoIdSupported) ? html` <span class="error">*</span>` : null}
                    ${subKey === 'id' && autoIdSupported ? html` <span class="muted">(${t('auto', '自动')})</span>` : null}
                  <//>
                  ${subType === 'boolean'
                    ? html`<${Toggle} id=${subId} value=${Boolean(subVal)} onChange=${next => updateRowField(index, subKey, next, subProp)} />`
                    : Array.isArray(subProp.enum)
                      ? html`<${Choice} id=${subId} value=${subVal ?? ''} onChange=${e => updateRowField(index, subKey, e.currentTarget.value, subProp)}>
                          ${enumOptions(subProp)}
                        <//>`
                      : subType === 'integer' || subType === 'number'
                        ? html`<input id=${subId} type="number" class="num" value=${subVal ?? ''}
                            min=${subProp.minimum} max=${subProp.maximum} step=${subType === 'number' ? 'any' : 1}
                            onInput=${e => updateRowField(index, subKey, e.currentTarget.value, subProp)} />`
                        : html`<input id=${subId} type="text" spellcheck="false"
                            class=${`${subKey === 'id' || subKey === 'url' ? 'mono' : ''} ${subInvalid ? 'invalid' : ''}`.trim()}
                            value=${subVal ?? ''}
                            placeholder=${placeholder}
                            onInput=${e => updateRowField(index, subKey, e.currentTarget.value, subProp)}
                            onBlur=${subKey === 'id' ? () => ensureAutoIdOnBlur(index) : undefined} />`}
                </div>`;
              })}
            </div>
          </div>
        `) : html`<div class="small muted schema-array-empty">${t('No items yet.', '暂无条目。')}</div>`}
      </div>
      <div class="row wrap app-array-actions">
        <button type="button" class="ghost tiny" disabled=${maxItems !== null && rows.length >= maxItems} onClick=${event => { event.stopPropagation(); addRow(); }}>
          <${Icon} name="plus" />${t('Add item', '添加一项')}
        </button>
      </div>
    `}
  </div>`;
}

function enumOptions(prop) {
  return prop.enum.map(option => {
    const value = String(option);
    const label = prop.enumLabels && Object.hasOwn(prop.enumLabels, value) ? prop.enumLabels[value] : undefined;
    return html`<option key=${value} value=${value}>${label ? t(label.en, label.zh) : value}</option>`;
  });
}

function localizedSchemaMeta(fields, key, prop, parentKey) {
  const path = parentKey ? parentKey + '.' + key : key;
  const zh = fields && Object.hasOwn(fields, path) ? fields[path] : undefined;
  const title = prop?.title ?? key;
  const description = prop?.description ?? '';
  return {
    title: zh?.title ? t(title, zh.title) : title,
    description: zh?.description !== undefined ? t(description, zh.description) : description,
  };
}

/** Recursively renders JSON Schema properties (`configSchema` + `defaults`) as native controls. */
export function SchemaFields({ validation, primaryCredential, fieldsZh, schema, defaults, value, onChange, secretCtx, prefix = 'schema', parentKey = '' }) {
  const [draftTexts, setDraftTexts] = useState({});
  const [resetTicks, setResetTicks] = useState({});
  if (!schema || typeof schema !== 'object' || !schema.properties) return null;
  // Accept retired settings in saved profiles without offering an ineffective control.
  const entries = Object.entries(schema.properties).filter(([, prop]) => !(prop?.deprecated === true && prop.readOnly === true));
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const currentObj = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const defaultObj = defaults && typeof defaults === 'object' && !Array.isArray(defaults) ? defaults : {};

  const setKey = (key, nextVal) => {
    const next = { ...currentObj };
    if (nextVal === undefined) delete next[key];
    else next[key] = nextVal;
    onChange(next);
  };

  const resetField = (key, fieldId) => {
    setDraftTexts(prev => {
      if (!Object.hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setResetTicks(prev => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }));
    validation.report(fieldId, false);
    setKey(key, undefined);
  };

  const scalarEntries = entries.filter(([, prop]) => !(prop?.type === 'object' && prop?.properties));
  const nestedEntries = entries.filter(([, prop]) => prop?.type === 'object' && prop?.properties);

  return html`<div class="stack-sm">
    ${scalarEntries.length ? html`<div class="fields">
      ${scalarEntries.map(([key, prop]) => {
        const fieldId = `${prefix}-${key}`;
        const meta = localizedSchemaMeta(fieldsZh, key, prop, parentKey);
        const rawVal = currentObj[key];
        const fallback = defaultObj[key];
        const unset = rawVal === undefined;
        const shown = unset ? fallback : rawVal;
        const isReq = requiredSet.has(key);
        const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;

        let control;
        let extraHelp = null;

        if (type === 'boolean') {
          control = html`<${Toggle} id=${fieldId} value=${Boolean(shown)} onChange=${next => setKey(key, next)} />`;
        } else if (Array.isArray(prop.enum)) {
          control = html`<${Choice} id=${fieldId} value=${shown ?? ''} onChange=${event => setKey(key, event.currentTarget.value)}>
            ${enumOptions(prop)}
          <//>`;
        } else if (type === 'integer' || type === 'number') {
          const isFloat = type === 'number';
          const numHint = key.endsWith('Ms') ? formatMsHint(typeof shown === 'number' ? shown : fallback) : '';
          control = html`<div class="row">
            <input id=${fieldId} type="number" class="num"
              value=${rawVal === undefined ? '' : rawVal}
              placeholder=${fallback === undefined ? '' : String(fallback)}
              min=${prop.minimum} max=${prop.maximum} step=${isFloat ? 'any' : 1}
              onInput=${event => {
                const str = event.currentTarget.value.trim();
                if (str === '') setKey(key, undefined);
                else {
                  const parsed = isFloat ? Number(str) : Number.parseInt(str, 10);
                  if (Number.isFinite(parsed)) setKey(key, parsed);
                }
              }} />
            ${numHint ? html`<span class="muted small nowrap">${numHint}</span>` : null}
          </div>`;
        } else if (type === 'array' && prop.items?.type === 'object' && prop.items?.properties) {
          control = html`<${ObjectArrayField} validation=${validation}
            fieldsZh=${fieldsZh}
            fieldId=${fieldId}
            fieldKey=${parentKey ? parentKey + '.' + key : key}
            prop=${prop}
            value=${rawVal}
            unset=${unset}
            fallback=${fallback}
            resetTick=${resetTicks[key] ?? 0}
            onChange=${nextArr => setKey(key, nextArr)} />`;
        } else if (type === 'array' && (prop.items?.type === 'integer' || prop.items?.type === 'number' || prop.items?.type === 'string')) {
          const isNumericItem = prop.items?.type === 'integer' || prop.items?.type === 'number';
          const isIntegerItem = prop.items?.type === 'integer';
          const currentStr = Array.isArray(shown) ? shown.join('\n') : '';
          const draft = draftTexts[key];
          const parseItems = txt => {
            const items = txt.split(/[\n,]+/).map(item => item.trim()).filter(Boolean);
            return isNumericItem
              ? items.map(item => (isIntegerItem && /^-?\d+$/.test(item) ? Number.parseInt(item, 10) : Number.isFinite(Number(item)) ? Number(item) : item))
              : items;
          };
          control = html`<textarea id=${fieldId} rows=${Math.min(6, Math.max(2, (draft ?? currentStr).split('\n').length + 1))}
            class="mono"
            placeholder=${isNumericItem ? t('One numeric ID per line', '每行一个数字 ID') : t('One item per line', '每行一项')}
            value=${draft ?? (unset ? '' : currentStr)}
            onInput=${event => {
              const txt = event.currentTarget.value;
              setDraftTexts(prev => ({ ...prev, [key]: txt }));
              setKey(key, parseItems(txt));
            }}
            onBlur=${() => {
              setDraftTexts(prev => { const next = { ...prev }; delete next[key]; return next; });
            }}></textarea>`;
        } else if (type === 'string' && prop.credential === true) {
          const envName = typeof shown === 'string' ? shown : '';
          control = html`<input id=${fieldId} type="text" class="mono" list="apps-secret-names" spellcheck="false"
            value=${rawVal ?? ''} placeholder=${fallback === undefined ? '' : String(fallback)}
            onInput=${event => setKey(key, event.currentTarget.value.trim() || undefined)} />`;
          // Aliases use the single editor beside tokenEnv. Independent schema keys stay editable.
          extraHelp = envName && key !== primaryCredential ? html`<${InlineSecretControl} key=${envName}
            envName=${envName}
            secretCtx=${secretCtx}
            idPrefix=${fieldId} />` : null;
        } else if (type === 'string') {
          control = html`<input id=${fieldId} type="text" spellcheck="false"
            value=${rawVal ?? ''} placeholder=${fallback === undefined ? '' : String(fallback)}
            onInput=${event => {
              const v = event.currentTarget.value;
              setKey(key, v === '' && fallback !== '' ? undefined : v);
            }} />`;
        } else {
          const currentJson = shown === undefined ? '' : JSON.stringify(shown, null, 2);
          const draft = draftTexts[key];
          let invalid = false;
          if (draft !== undefined && draft.trim()) {
            try { JSON.parse(draft); } catch (error) {
              invalid = true;
              extraHelp = html`<div role="alert" class="field-help warn">${jsonError(error)}</div>`;
            }
          }
          control = html`<textarea id=${fieldId} rows="4" aria-invalid=${invalid} class=${`mono ${invalid ? 'invalid' : ''}`}
            value=${draft ?? currentJson}
            onInput=${event => {
              const txt = event.currentTarget.value;
              setDraftTexts(prev => ({ ...prev, [key]: txt }));
              try {
                const parsed = txt.trim() ? JSON.parse(txt) : undefined;
                validation.report(fieldId, false);
                setKey(key, parsed);
              } catch { validation.report(fieldId, true); }
            }}
            onBlur=${() => {
              const txt = draftTexts[key];
              if (txt === undefined) return;
              try {
                setKey(key, txt.trim() ? JSON.parse(txt) : undefined);
                setDraftTexts(prev => { const next = { ...prev }; delete next[key]; return next; });
              } catch { /* leave invalid JSON for user to fix */ }
            }}></textarea>`;
        }

        const hasFieldDraft = Object.hasOwn(draftTexts, key) || Boolean(validation.has?.(fieldId));
        return html`<div key=${key} class=${`field ${type === 'boolean' ? 'field-bool' : ''} ${type === 'array' || type === 'object' ? 'wide' : ''}`.trim()}>
          <div class="field-label">
            <${FieldLabel} id=${fieldId} toggle=${type === 'boolean'}>${meta.title}${isReq ? html` <span class="error">*</span>` : null}<//>
            ${unset && !hasFieldDraft && fallback !== undefined ? html`<${Badge}>${t('default', '默认')}<//>` : null}
            ${(!unset || hasFieldDraft) && fallback !== undefined ? html`<button type="button" class="ghost tiny" title=${t('Reset to default', '恢复默认')} onClick=${() => resetField(key, fieldId)}>↺</button>` : null}
          </div>
          <div class="field-control">${control}</div>
          ${extraHelp}
          ${meta.description ? html`<div class="field-help">${meta.description}</div>` : null}
        </div>`;
      })}
    </div>` : null}

    ${nestedEntries.map(([key, prop]) => {
      const meta = localizedSchemaMeta(fieldsZh, key, prop, parentKey);
      return html`<fieldset key=${key} class="app-schema-group">
        <legend>${meta.title}</legend>
        ${meta.description ? html`<p class="muted small app-schema-description">${meta.description}</p>` : null}
        <${SchemaFields} validation=${validation}
          fieldsZh=${fieldsZh}
          schema=${prop}
          defaults=${defaultObj[key] ?? {}}
          value=${currentObj[key] ?? {}}
          onChange=${nextChild => setKey(key, nextChild)}
          secretCtx=${secretCtx}
          prefix=${`${prefix}-${key}`}
          parentKey=${parentKey ? parentKey + '.' + key : key} />
      </fieldset>`;
    })}
  </div>`;
}
