function webhookUrl(value) {
  const url = typeof value === 'string' && value.length <= 2048 ? URL.parse(value.trim()) : null;
  return url?.origin === 'https://fwalert.com' && url.pathname.length > 1 &&
    !url.username && !url.password && !url.hash ? url : null;
}

export function createAlerts(store, { webhook = process.env.LLMUX_FWALERT_WEBHOOK, fetcher = fetch } = {}) {
  const fromEnv = webhookUrl(webhook);
  let url = fromEnv ?? webhookUrl(store.getMeta('fwalert_webhook'));
  let delivered, sending = false, previousSend = 0, sequence = Date.now() * 1000;
  const recent = [];
  const cooldown = 300000;

  async function send(message) {
    if (!url || sending) return false;
    sending = true;
    const target = new URL(url);
    target.searchParams.set('message', message);
    try {
      const response = await fetcher(target, { redirect: 'error', signal: AbortSignal.timeout(6000), cache: 'no-store' });
      await response.body?.cancel();
      delivered = { ts: Date.now(), ok: response.ok, status: response.status };
    } catch {
      delivered = { ts: Date.now(), ok: false };
    } finally { sending = false; }
    return delivered.ok;
  }

  return {
    view() { return { recent: recent.slice(), configured: Boolean(url), managed: Boolean(fromEnv), delivered }; },
    configure(value) {
      if (fromEnv || typeof value !== 'string') return false;
      const next = value.trim() ? webhookUrl(value) : null;
      if (value.trim() && !next) return false;
      store.setMeta('fwalert_webhook', next?.href ?? null);
      url = next;
      delivered = undefined;
      return true;
    },
    test() { return send('LLMux 告警测试'); },
    report(requestId, status, reason, phase) {
      const event = { id: ++sequence, ts: Date.now(), requestId, status, reason, phase };
      recent.unshift(event);
      if (recent.length > 50) recent.pop();
      if (url && !sending && event.ts - previousSend >= cooldown) {
        previousSend = event.ts;
        const label = phase === 'stream' ? '流式请求中断' : phase === 'recovered' ? '上游异常，已回退' : '请求失败';
        void send('LLMux · ' + label + ' · HTTP ' + status + ' · 请求 ' + requestId);
      }
    },
  };
}
