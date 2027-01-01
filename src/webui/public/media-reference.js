// Static names only. A reference never supplies a URL or a relative path.
export const imageToken = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpe?g|webp|gif)$/i;
const itemId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Pre-contribution packets have no routing metadata.
export const legacyMediaRules = { route: 'local-chat', upload: ['local-upload'], audio: ['voice'], artwork: ['drawing'] };

export function chatMediaUrl(instanceId, file, rules = legacyMediaRules) {
  const route = rules.route === 'composer' ? 'composer' : 'local-chat';
  return '/api/apps/' + encodeURIComponent(instanceId) + '/' + route + '/media/' + encodeURIComponent(file);
}

export function chatMediaReference(ref, instanceId, rules = legacyMediaRules) {
  if (typeof ref !== 'string' || ref.length > 200) return;
  const [prefix, value, token, ...tail] = ref.split(':');
  if (tail.length || !/^[a-z][a-z0-9_-]{0,63}$/.test(prefix)) return;
  if (token !== undefined) {
    if (value !== instanceId || !rules.upload.includes(prefix) || !imageToken.test(token)) return;
    return { kind: 'upload', prefix, token, url: chatMediaUrl(instanceId, token, rules) };
  }
  if (!itemId.test(value)) return;
  if (rules.artwork.includes(prefix)) {
    return { kind: 'artwork', prefix, token: value, url: '/api/gallery/' + encodeURIComponent(ref) + '/image' };
  }
  const kind = prefix === 'resource' ? 'resource' : rules.audio.includes(prefix) ? 'audio' : undefined;
  if (kind) return { kind, prefix, token: value, url: chatMediaUrl(instanceId, ref, rules) };
}
