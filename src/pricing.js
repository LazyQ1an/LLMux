import { upstreamProblem } from './channels.js';

const DAY = 86400000;
const price = n => Number.isFinite(n) && n >= 0;
const native = ['openai', 'anthropic', 'google', 'deepseek', 'xai', 'mistral', 'groq', 'cohere', 'alibaba', 'moonshotai', 'zai'];

function rates(c) {
  if (!price(c?.input) || !price(c?.output)) return null;
  return { input: c.input, output: c.output, ...(price(c.cache_read) && { cache_read: c.cache_read }) };
}

// Exact model IDs, with a preference for the original publisher. If resellers
// disagree on the price, leave it unpriced.
export function catalog(data) {
  const items = new Map();
  for (const [provider, entry] of Object.entries(data)) {
    for (const m of Object.values(entry?.models ?? {})) {
      const base = rates(m?.cost);
      if (!base || typeof m.id !== 'string') continue;
      const tiers = (Array.isArray(m.cost.tiers) ? m.cost.tiers : []).flatMap(t =>
        t?.tier?.type === 'context' && price(t.tier.size) && rates(t)
          ? [{ ...rates(t), above: t.tier.size }] : []);
      if (!tiers.length && rates(m.cost.context_over_200k)) {
        tiers.push({ ...rates(m.cost.context_over_200k), above: 200000 });
      }
      base.tiers = tiers.sort((a, b) => b.above - a.above);
      const id = m.id.toLowerCase();
      const score = native.includes(provider) ? 2 : 1;
      const old = items.get(id);
      if (!old || old.score < score) items.set(id, { score, value: { ...base, source: provider }, base });
      else if (old.score === score && JSON.stringify(old.base) !== JSON.stringify(base)) old.value = null;
    }
  }
  return Object.fromEntries([...items].filter(([, v]) => v.value).map(([k, v]) => [k, v.value]));
}

export function normalizeUsage(usage) {
  const toInt = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.trunc(Number(v))) : 0);
  if (!usage || typeof usage !== 'object') return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const prompt = toInt(usage.prompt_tokens ?? usage.input_tokens);
  const completion = toInt(usage.completion_tokens ?? usage.output_tokens);
  let total = toInt(usage.total_tokens);
  total = Math.max(total, prompt + completion);
  const cached_tokens = toInt(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total, cached_tokens };
}

export function estimate(rate, usage) {
  if (!rate || !usage || usage.prompt_tokens + usage.completion_tokens <= 0 ||
      usage.total_tokens > usage.prompt_tokens + usage.completion_tokens) return null;
  const { prompt_tokens: input, completion_tokens: output } = usage;
  const tier = rate.tiers?.find(t => input > t.above) ?? rate;
  const cached = Math.min(input, usage.cached_tokens ?? 0);
  return ((input - cached) * tier.input + cached * (tier.cache_read ?? tier.input) + output * tier.output) / 1e6;
}

async function json(url) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(35000) });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error('HTTP ' + r.status);
  }
  const chunks = [];
  let size = 0;
  for await (const part of r.body) {
    size += part.length;
    if (size > 48 * 1024 ** 2) throw new Error('Upstream metadata too large');
    chunks.push(part);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export class Pricing {
  constructor(store) {
    this.store = store;
    this.models = JSON.parse(store.getMeta('pricing:models') ?? '{}');
    this.fx = JSON.parse(store.getMeta('pricing:fx') ?? '{}');
  }

  rate(model) {
    const id = model?.toLowerCase();
    return Object.hasOwn(this.models.rates ?? {}, id) ? this.models.rates[id] : null;
  }

  info() {
    return { updated_at: this.models.updated_at, count: Object.keys(this.models.rates ?? {}).length,
      error: this.models.error, cny: this.fx.cny, fx_updated_at: this.fx.updated_at, fx_error: this.fx.error };
  }

  async refresh(config, load = json, now = Date.now()) {
    if (!config.pricing || this.busy) return;
    this.busy = true;
    const refresh = async (name, get) => {
      const previous = this[name];
      if (previous.next_at > now) return;
      try {
        this[name] = { ...await get(), updated_at: now, next_at: now + DAY };
      } catch (e) {
        this[name] = { ...previous, error: upstreamProblem(e), next_at: now + 3600000 };
      }
      this.store.setMeta('pricing:' + name, JSON.stringify(this[name]));
    };
    try {
      await Promise.all([
        refresh('models', async () => {
          const rates = catalog(await load('https://models.dev/api.json'));
          if (!Object.keys(rates).length) throw new SyntaxError();
          return { rates };
        }),
        config.exchange_key && refresh('fx', async () => {
          const data = await load('https://v6.exchangerate-api.com/v6/' + encodeURIComponent(config.exchange_key) + '/latest/USD');
          const cny = data?.conversion_rates?.CNY;
          if (data?.result !== 'success' || data.base_code !== 'USD' || !price(cny) || !cny) throw new SyntaxError();
          return { cny };
        }),
      ]);
    } finally { this.busy = false; }
  }
}
