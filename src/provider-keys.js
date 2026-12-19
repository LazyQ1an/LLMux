import fs from 'node:fs';
import path from 'node:path';
import { hashToken } from './db.js';
import { randomUUID } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { normalizeConfig } from './config.js';

// Reject local addresses entered directly. Admins must still trust the DNS
// operator for named gateways. Private installations can use the config file.
const local = new BlockList();
for (const [net, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10],
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['224.0.0.0', 3], ['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  local.addSubnet(net, prefix, isIP(net) === 6 ? 'ipv6' : 'ipv4');
}
function localAddress(hostname) {
  const host = hostname.replace(/^\[|\]$|\.$/g, '');
  const version = isIP(host);
  return version ? local.check(host, version === 6 ? 'ipv6' : 'ipv4') :
    !host.includes('.') || /\.(localhost|local)$/.test(host);
}

function vault(config) {
  const file = path.join(path.dirname(config.db), 'upstream-keys.json');
  const keys = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  return { file, keys };
}

const ref = (name, provider) => hashToken(JSON.stringify([name, provider.base_url]));

function commit(file, keys) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(keys), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function withProviderKeys(config, keys = vault(config).keys) {
  config.providers = Object.assign(Object.create(null), config.providers);
  if (!config.auto_discover && Object.keys(keys.providers ?? {}).length) {
    for (const p of Object.values(config.providers)) p.manual_sync = true;
  }
  for (const [name, url] of Object.entries(keys.providers ?? {})) {
    if (Object.hasOwn(config.providers, name)) continue;
    const p = normalizeConfig({ providers: { [name]: { base_url: url } } }).providers[name];
    config.providers[name] = { ...p, panel_managed: true };
    config.auto_discover = true;
  }
  for (const [name, provider] of Object.entries(config.providers)) {
    provider.key_managed = !provider.api_key;
    if (provider.key_managed) provider.api_key = keys[ref(name, provider)] ?? '';
  }
  return config;
}

// Keep file-defined providers authoritative. A change of URL always requires
// a new secret. A credential is never transferred to a different destination.
export function changeProvider(config, input) {
  const { action, name, base_url, key } = input ?? {};
  const invalid = message => { throw Object.assign(new Error(message), { validation: true }); };
  if (!['create', 'update', 'delete'].includes(action) || typeof name !== 'string' ||
      !/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,62}$/u.test(name) || Object.hasOwn(Object.prototype, name)) {
    invalid('请填写 1 至 63 个字符的网关名称，可用中英文、数字、点、横线和下划线');
  }
  const { file, keys } = vault(config);
  keys.providers ??= {};
  const old = config.providers[name];
  if (action === 'create' ? old || Object.hasOwn(keys.providers, name) : !old?.panel_managed) {
    invalid(action === 'create' ? '网关名称已存在，请换一个名称' : '只能修改面板创建的网关');
  }
  if (old) {
    delete keys[ref(name, old)];
    delete keys.providers[name];
  }
  if (action !== 'delete') {
    const url = typeof base_url === 'string' && base_url.length <= 2048 && URL.parse(base_url);
    if (!url || url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(url.href) ||
        localAddress(url.hostname) ||
        /\/(models|chat\/completions|responses|embeddings)\/?$/i.test(url.pathname)) {
      invalid('请填写公网 HTTPS Base URL，去掉接口名、用户名和查询参数，例如 https://gateway.example/v1');
    }
    if (typeof key !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(key)) invalid('请填写有效的上游密钥');
    const address = url.href.replace(/\/+$/, '');
    keys.providers[name] = address;
    keys[ref(name, { base_url: address })] = key;
  }
  return { name, keys, commit: () => commit(file, keys) };
}

export function saveProviderKey(config, name, key) {
  const provider = config.providers[name];
  if (!provider?.key_managed || typeof key !== 'string' || !/^[\x21-\x7e]{0,4096}$/.test(key)) {
    throw new Error('invalid provider credential');
  }
  const { file, keys } = vault(config);
  if (key) keys[ref(name, provider)] = key;
  else delete keys[ref(name, provider)];
  return { name, keys, commit: () => commit(file, keys) };
}
