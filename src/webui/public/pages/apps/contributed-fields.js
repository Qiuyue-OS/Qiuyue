import { html, Loading, t, useAsync, useRef } from '../../lib.js';

// Model extras and settings groups edit the same instance draft as the Apps page.
// The validated field names are keys, never paths into the operator's config.
export function ContributedFields(props) {
  if (!props.contribution.fields?.length) return null;
  return html`<${SchemaGroup} ...${props} />`;
}

function SchemaGroup({ form, instanceId, appId, manifest, contribution, kind = 'settings' }) {
  const attempt = useRef(0);
  const module = useAsync(() => {
    const retry = attempt.current++;
    return import('./schema.js' + (retry ? '?retry=' + retry : ''));
  });
  if (!module.data) return html`<${Loading} state=${module} />`;
  const apps = form.draft.apps ?? {};
  const raw = Object.hasOwn(apps, instanceId) ? apps[instanceId] : undefined;
  const entry = typeof raw === 'object' && raw ? raw
    : { app: appId, enabled: typeof raw === 'boolean' ? raw : manifest.defaultEnabled === true };
  const prefix = `app-${kind}:${instanceId}:${contribution.id}`;
  const schema = manifest.configSchema;
  const properties = Object.fromEntries(contribution.fields.map(field => [field, schema.properties[field]]));
  const validation = {
    has: id => Boolean(form.buffers[id]),
    report: (id, invalid) => form.buffer(id, invalid ? {
      error: t(`Fix the JSON in ${instanceId} before saving.`, `请先修正 ${instanceId} 的 JSON 格式。`),
    } : null),
  };
  return html`<${module.data.SchemaFields} key=${form.draftEpoch} prefix=${prefix}
    schema=${{ ...schema, properties }} fieldsZh=${manifest.management?.fieldsZh}
    validation=${validation} value=${entry.settings ?? {}} defaults=${manifest.defaults}
    onChange=${settings => form.set('apps', { ...apps, [instanceId]: { ...entry, settings } })} />`;
}
