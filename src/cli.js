#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { loadConfig } from './config.js';
import { Store } from './db.js';
import { createApp, VERSION } from './server.js';
import { createServer as createSecureServer } from 'node:https';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' || a === '-c') args.config = argv[++i];
    else if (a === '--days') args.days = Number(argv[++i]);
    else if (a === '--help' || a === '-h') args.help = true;
    else args._.push(a);
  }
  return args;
}

function initConfig(file) {
  const initial = {
    admin_key: '${LLMUX_ADMIN_KEY}',
    auto_discover: true,
    require_verified: true,
    providers: { openai: { base_url: 'https://api.openai.com/v1', api_key: '${OPENAI_API_KEY}' } },
    models: { fast: 'openai/gpt-4o-mini' },
  };
  fs.writeFileSync(file, JSON.stringify(initial, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`Created ${path.resolve(file)}`);
}

function usage() {
  console.log(`LLMux v${VERSION}

Usage:
  llmux serve [-c config.json]              start the gateway
  llmux key create <name> [-c config.json]  create an API key
  llmux key list [-c config.json]           list API keys
  llmux key enable|disable|rm <id>          manage an API key
  llmux stats [--days N] [-c config.json]   print usage summary

Config path defaults to $LLMUX_CONFIG or ./llmux.config.json`);
}

const args = parseArgs(process.argv.slice(2));
if (args.help || !args._.length) {
  usage();
  process.exit(0);
}

const explicitPath = args.config ?? process.env.LLMUX_CONFIG;
const configPath = explicitPath ?? 'llmux.config.json';
const [cmd, sub, subArg] = args._;

try {
  if ('config' in args && !args.config) throw new Error('missing config path');
  if (cmd === 'serve') {
    if (explicitPath == null && !fs.existsSync(configPath)) initConfig(configPath);
    const config = loadConfig(configPath);
    const store = new Store(config.db);
    const app = createApp({ config, configPath, store });
    let direct;
    if (process.env.LLMUX_API_PORT) {
      const port = Number(process.env.LLMUX_API_PORT);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid LLMUX_API_PORT');
      const dir = process.env.CREDENTIALS_DIRECTORY;
      const cert = fs.readFileSync(process.env.LLMUX_TLS_CERT || dir + '/api.crt');
      const key = fs.readFileSync(process.env.LLMUX_TLS_KEY || dir + '/api.key');
      direct = createSecureServer({ key, cert, minVersion: 'TLSv1.2' }, app.apiHandler);
      direct.listen(port, '0.0.0.0');
    }
    app.server.listen(config.port, config.host, () => {
      const addr = app.server.address();
      const host = typeof addr === 'object' && addr ? addr.address : config.host;
      const port = typeof addr === 'object' && addr ? addr.port : config.port;
      console.log(`LLMux v${VERSION} listening on http://${host.includes(':') ? '[' + host + ']' : host}:${port}`);
      console.log(`  models:    ${Object.keys(config.models).join(', ') || '(none)'}${config.auto_discover ? ' + discovery' : ''}`);
      if (config.require_verified) console.log('  Verify chat targets in the routing panel before sending requests.');
      console.log(`  admin key: ${app.adminKey.file ?? 'admin_key in config'}`);
      if (!Object.values(config.providers).some(p => p.api_key)) {
        console.warn('  No upstream API key. Set the provider environment variable before starting or edit the config and reload.');
      }
      console.log(`  database:  ${config.db}`);
    });
    const shutdown = () => {
      Promise.all([app.server, direct].filter(Boolean).map(s => new Promise(done => s.close(done)))).then(() => {
        store.close();
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 2000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } else if (cmd === 'key') {
    const store = new Store(loadConfig(configPath).db);
    if (sub === 'create') {
      const name = args._.slice(2).join(' ').trim();
      if (!name || name.length > 100) throw new Error('usage: llmux key create <name> (1-100 characters)');
      const k = store.createKey(name);
      console.log(`id:  ${k.id}\nkey: ${k.key}`);
    } else if (sub === 'list') {
      const keys = store.listKeys();
      if (!keys.length) console.log('(no keys)');
      for (const k of keys) {
        const last = k.last_used_at ? new Date(k.last_used_at).toISOString() : 'never';
        console.log(`${k.id}  ${k.disabled ? 'disabled' : 'active  '}  ${k.prefix}…  ${k.name}  (last used: ${last})`);
      }
    } else if (sub === 'enable' || sub === 'disable') {
      if (!subArg) throw new Error(`usage: llmux key ${sub} <id>`);
      const k = store.updateKey(subArg, { disabled: sub === 'disable' });
      console.log(k ? `key ${k.id} ${k.disabled ? 'disabled' : 'enabled'}` : `key ${subArg} not found`);
      store.close();
      process.exit(k ? 0 : 1);
    } else if (sub === 'rm') {
      if (!subArg) throw new Error('usage: llmux key rm <id>');
      const ok = store.deleteKey(subArg);
      console.log(ok ? `key ${subArg} removed` : `key ${subArg} not found`);
      store.close();
      process.exit(ok ? 0 : 1);
    } else {
      throw new Error('usage: llmux key create|list|enable|disable|rm');
    }
    store.close();
  } else if (cmd === 'stats') {
    const store = new Store(loadConfig(configPath).db);
    const days = args.days ?? 7;
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('--days must be an integer in [1, 365]');
    const to = Date.now() + 1;
    const { totals, by_model, by_key, by_day } = store.stats({ from: to - days * 86400_000, to });
    console.log(`Last ${days} day(s): ${totals.requests} requests (${totals.errors} errors), ${totals.total_tokens} tokens, avg ${totals.avg_latency_ms}ms`);
    console.log('\nBy model:');
    for (const m of by_model) console.log(`  ${m.model.padEnd(24)} req=${m.requests} tokens=${m.total_tokens} avg=${m.avg_latency_ms}ms`);
    console.log('\nBy key:');
    for (const k of by_key) console.log(`  ${k.key_name.padEnd(24)} req=${k.requests} tokens=${k.total_tokens}`);
    console.log('\nBy day:');
    for (const d of by_day) console.log(`  ${d.day}  req=${d.requests} tokens=${d.total_tokens}`);
    store.close();
  } else {
    usage();
    process.exit(1);
  }
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(1);
}
