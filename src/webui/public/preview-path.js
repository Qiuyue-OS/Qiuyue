// Shared with the action store. Only replay stable operator routes that check
// retained ownership at read time. No session grants, external URLs or queries.
const id = '[a-z][a-z0-9_-]{0,63}';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const separator = '(?::|%3[Aa])';
const artwork = new RegExp(`^/api/gallery/drawing${separator}${uuid}/image$`, 'i');
const collection = new RegExp(`^/api/collections/${id}/${id}/(resource|drawing)${separator}${uuid}/media$`);
const chat = `^/api/apps/${id}/(?:composer|local-chat)/media/`;
const upload = new RegExp(chat + uuid + '\\.(?:png|jpe?g|webp|gif)$');
const attachment = new RegExp(chat + `(${id})${separator}${uuid}$`);

export function retainedPreview(value, kind) {
  if (typeof value !== 'string' || value.length > 256) return;
  if (kind && kind !== 'image' && kind !== 'record') return;
  if (kind !== 'record' && (artwork.test(value) || upload.test(value))) return value;
  const work = collection.exec(value)?.[1];
  if (work) return work === 'drawing' && kind === 'record' ? undefined : value;
  const ref = attachment.exec(value)?.[1];
  if (ref && (kind !== 'image' || ref === 'resource')) return value;
}
