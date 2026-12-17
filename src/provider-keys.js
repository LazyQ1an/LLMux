import fs from 'node:fs';
import path from 'node:path';
import { hashToken } from './db.js';

// The administrator can only set credentials for URLs in the operator's config.
function vault(config) {
  const file = path.join(path.dirname(config.db), 'upstream-keys.json');
  const keys = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  return { file, keys };
}

const ref = (name, provider) => hashToken(JSON.stringify([name, provider.base_url]));

export function withProviderKeys(config) {
  const { keys } = vault(config);
  for (const [name, provider] of Object.entries(config.providers)) {
    provider.key_managed = !provider.api_key;
    if (provider.key_managed) provider.api_key = keys[ref(name, provider)] ?? '';
  }
  return config;
}

export function saveProviderKey(config, name, key) {
  const provider = config.providers[name];
  if (!provider?.key_managed || typeof key !== 'string' || !/^[\x21-\x7e]{0,4096}$/.test(key)) {
    throw new Error('invalid provider credential');
  }
  const { file, keys } = vault(config);
  if (key) keys[ref(name, provider)] = key;
  else delete keys[ref(name, provider)];
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(keys), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
