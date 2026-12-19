// Route by capability, never by vendor. Automatic grouping does not strip
// namespaces, dates, context sizes, reasoning levels or variant suffixes.
export const mediaPaths = new Map([
  ['/embeddings', 'embeddings'], ['/images/generations', 'images'], ['/audio/speech', 'speech'],
  ['/audio/transcriptions', 'transcriptions'], ['/rerank', 'rerank'],
]);
export const media = new Set(mediaPaths.values());
export function category(id) {
  const part = id.toLowerCase().split(/[\/._-]/);
  if (part.some(p => ['embed', 'embedding', 'embeddings'].includes(p))) return 'embeddings';
  if (part.some(p => ['rerank', 'reranker'].includes(p))) return 'rerank';
  if (part.includes('realtime')) return 'realtime';
  if (part.some(p => ['image', 'images', 'imagen'].includes(p)) || /dall-e/i.test(id)) return 'images';
  if (part.some(p => ['tts', 'speech'].includes(p))) return 'speech';
  if (part.some(p => ['whisper', 'asr', 'transcribe'].includes(p))) return 'transcriptions';
  return 'language';
}

export function modelSettings(router, target, input) {
  const { group = '', priority = 0, type = 'auto', protocol = 'auto' } = input;
  if (target.tools || !Number.isInteger(priority) || priority < 0 || priority > 100 ||
      !['auto', 'chat', 'responses'].includes(protocol) ||
      !['auto', 'language', ...media].includes(type)) throw new Error('请选择模型类型、接口和 0 到 100 的优先级');
  if (typeof group !== 'string' || group.length > 200 || /[\x00-\x1f]/.test(group) || /^tools\//i.test(group.trim()) ||
      group.trim() && (Object.keys(router.config.models).some(n => n.toLowerCase() === group.trim().toLowerCase()) || !target.discovered)) {
    throw new Error('只能映射自动发现的模型，不能覆盖手动分组或工具组');
  }
  return { group: group.trim(), priority, type, protocol };
}

export const familyKey = kind => (kind ?? 'chat').replace(/_stream$/, '');

export function supports(t, family) {
  return (t.category ?? category(t.model)) === 'language' &&
    (!t.protocol || t.protocol === 'auto' || t.protocol === family);
}

export function mapGroups(router) {
  const groups = new Map();
  const names = new Map();
  const redirects = new Map();
  for (const [name, group] of Object.entries(router.config.models)) {
    groups.set(name, group.map(t => ({ ...t, ...router.preferences(t) })));
    names.set(name.toLowerCase(), name);
  }
  const sorted = [...router.sources].sort(([a], [b]) => a.localeCompare(b));
  for (const [provider, { catalog }] of sorted) {
    const { aliases } = router.config.providers[provider];
    for (const model of catalog?.models ?? []) {
      const t = { provider, model, ...router.preferences({ provider, model }), discovered: true };
      const raw = t.group || (Object.hasOwn(aliases, model) ? aliases[model] : model);
      const group = names.get(raw.toLowerCase()) ?? raw;
      if (Object.hasOwn(router.config.models, group)) continue;
      if (!groups.has(group)) groups.set(group, []);
      names.set(raw.toLowerCase(), group);
      if (group !== model) {
        const alias = model.toLowerCase();
        redirects.set(alias, redirects.has(alias) && redirects.get(alias) !== group ? null : group);
      }
      groups.get(group).push(t);
    }
  }
  for (const [name, tools] of router.toolGroups) {
    const base = groups.get(tools.base) ?? groups.get(names.get(tools.base.toLowerCase())) ?? [];
    groups.set(name, base.filter(t => t.category === 'language' && !t.tools).map(t => ({ ...t, tools })));
  }
  router.redirects = redirects;
  router.names = names;
  return groups;
}
