import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pricing, catalog, estimate } from '../src/pricing.js';
import { Store } from '../src/db.js';

const sample = { models: { model: { id: 'Model', cost: { input: 1, output: 2, cache_read: 0.2,
  tiers: [{ tier: { type: 'context', size: 300000 }, input: 2, output: 3 }] } } } };

test('pricing favors native exact IDs, applies context tiers, and skips ambiguous or incomplete prices', () => {
  const other = { models: { model: { id: 'model', cost: { input: 7, output: 9 } } } };
  assert.equal(catalog({ reseller: sample, another: other }).model, undefined);
  const rates = catalog({ openai: sample, another: other });
  assert.equal(rates.model.source, 'openai');
  assert.equal(estimate(rates.model, { prompt_tokens: 500000, completion_tokens: 100000 }), 1.3);
  assert.equal(estimate(rates.model, { prompt_tokens: 100000, cached_tokens: 100000, completion_tokens: 0 }), 0.02);
  assert.equal(estimate(rates.model, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 1 }), null);
  assert.equal(estimate(null, {}), null);
});

test('price and exchange caches survive restarts and redact failed fetches', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const pricing = new Pricing(store);
  const options = { pricing: true, exchange_key: 'private' };
  const load = async url => url.includes('models.dev') ? { openai: sample } :
    { result: 'success', base_code: 'USD', conversion_rates: { CNY: 7.1 } };
  await pricing.refresh(options, load, 1);
  const copy = new Pricing(store);
  assert.equal(copy.rate('Model').input, 1);
  assert.equal(copy.info().cny, 7.1);
  let count = 0;
  const fail = async url => { count++; throw new Error(url); };
  await copy.refresh(options, fail, 2000);
  assert.equal(count, 0);
  await copy.refresh(options, fail, 86400002);
  assert.equal(count, 2);
  assert.equal(copy.info().cny, 7.1);
  assert.doesNotMatch(JSON.stringify(copy.info()), /private/);
});
