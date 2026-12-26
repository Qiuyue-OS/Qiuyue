// Shared by the static WebUI API, both instance forms and the drawing model picker.
// Only these first-party fields alias the instance credential. Other credential
// fields may be independent and keep their own editor.
const aliases = new Map([
  ['drawing', 'apiKeyEnv'], ['web-search', 'searchKeyEnv'],
  ['bilibili', 'cookieEnv'], ['xiaohongshu', 'tokenEnv'],
  ['music', 'apiKeyEnv'], ['voice-tts', 'apiKeyEnv'],
  ['youtube', 'apiKeyEnv'], ['mcp-bridge', 'apiKeyEnv'],
]);
const name = value => typeof value === 'string' ? value.trim() : '';

export function credentialTarget(id, manifest, tokenEnv, settings, providerKeys) {
  const field = aliases.get(id);
  const defaults = manifest?.defaults;
  const provider = settings?.provider ?? defaults?.provider;
  const accountDefault = name(manifest?.traits?.account?.defaultTokenEnv);
  const override = name(tokenEnv);
  const setting = field ? name(settings?.[field]) || name(defaults?.[field]) : '';
  const fallback = setting || accountDefault || (id === 'drawing' ? 'MODEL_API_KEY'
    : id === 'web-search' ? name(providerKeys?.[provider]) : '');
  const legacyYoutube = id === 'youtube' && /^1\.0\.[01]$/.test(manifest?.version ?? '');
  // MCP reads its settings first. In online-reading an account default is
  // indistinguishable from an omitted tokenEnv and yields to a custom setting.
  const settingsFirst = id === 'mcp-bridge' || ((id === 'bilibili' || id === 'xiaohongshu') && override === accountDefault);
  const effective = legacyYoutube ? setting : (settingsFirst && setting) || override || fallback;
  return { field, fallback, effective, legacyYoutube, key: JSON.stringify([id, provider, override, fallback, effective]) };
}
