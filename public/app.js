const $ = selector => document.querySelector(selector);
const $$ = selector => document.querySelectorAll(selector);
const state = { tab: 'stats', logPage: 1, days: 7, key: '', revision: 0, filter: null, page: 1, groupPage: 1, route: 'models', detail: null };
const storageKey = 'llmux_admin_key';

const paths = {
  logs: 'M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 8h8M8 12h8M8 16h4',
  chart: 'M4 4v16h16M9 15v-4m5 4V5m5 10V8',
  key: 'M15.5 8.5h.01M21 8.5a5.5 5.5 0 0 1-7 5.3L11 17H8v3H3v-5l7.2-7.1A5.5 5.5 0 0 1 21 8.5Z',
  route: 'M6 16V8m0 8c0-6 12-2 12-8M3 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0m12 0a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  logout: 'M9 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4m6-13 5 5-5 5m5-5H8',
  sun: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  moon: 'M20.5 14.5A9 9 0 0 1 9.5 3.4a9 9 0 1 0 11 11Z',
  eye: 'M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  hide: 'M3 3l18 18M10 5a11 11 0 0 1 12 7l-3 4M6 6l-4 6q6 10 15 6M10 10a3 3 0 0 0 4 4',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 5 2l-2 2v1m0 3h.01',
  arrow: 'M4 12h16m-6-6 6 6-6 6', next: 'm9 6 6 6-6 6',
  plus: 'M5 12h14M12 5v14',
  refresh: 'M20 9A8.5 8.5 0 0 0 4 8m16-5v6h-6M4 15a8.5 8.5 0 0 0 16 1M4 21v-6h6',
  reload: 'M5 3h10l4 4v4m-4-8v5h4M5 3v18h5m11-4a4 4 0 1 1-2-3.4L21 15m0-3v3h-3',
  terminal: 'm4 5 7 7-7 7m9 0h7',
  copy: 'M9 9h12v12H9zM5 15H3V3h12v2',
  activity: 'M2 12h5l3-9 4 18 3-9h5',
  success: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 12l3 3 5-6',
  layers: 'm2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0',
};

function svg(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function icon(name) {
  const node = svg('svg', { viewBox: '0 0 24 24', class: 'icon', 'aria-hidden': true });
  node.append(svg('path', { d: paths[name] }));
  return node;
}

function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children.flat());
  return node;
}

function action(label, fn, cls = '') {
  const btn = el('button', cls, label);
  btn.type = 'button';
  btn.onclick = fn;
  return btn;
}

function drawWaves() {
  if ($('#waves path')) return;
  for (let i = 0; i < 42; i++) {
    const t = i / 41;
    $('#waves').append(svg('path', {
      d: `M-40 ${240 + t * 295} C250 ${180 + t * 560} 365 ${685 - t * 400} 710 390 S1120 ${80 + t * 470} 1540 ${415 - t * 245}`,
      stroke: 'url(#ribbon)', fill: 'none', 'stroke-width': 1.1,
    }));
  }
}

const fmt = n => Number(n ?? 0).toLocaleString('en-US');
const ms = n => n >= 1000 ? (n / 1000).toFixed(2) + ' 秒' : fmt(n) + ' ms';
const time = ts => ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—';
const usd = n => n == null ? '未计价' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const cost = r => r.unpriced && r.unpriced === r.successes && !r.cost_usd ? '未计价' : usd(r.cost_usd);
const badge = (label, type) => el('span', 'badge ' + type, label);
function confirmAction(title, message, submit = '确认', selection = null) {
  const box = $('#confirm-box');
  if (box.open) return Promise.resolve(false);
  $('#confirm-title').textContent = title;
  $('#confirm-desc').textContent = message;
  $('#confirm-accept').textContent = submit;
  $('#confirm-accept').disabled = false;
  $('#confirm-selection').hidden = !selection;
  const list = $('#confirm-list');
  list.replaceChildren();
  if (selection) {
    const { keys, chosen, perChannel } = selection;
    const all = $('#confirm-all');
    const update = () => {
      const n = chosen.size;
      all.checked = n === keys.length;
      all.indeterminate = n > 0 && n < keys.length;
      $('#confirm-total').textContent = '已选 ' + n + ' / ' + keys.length + ' 条 · 最多 ' + (n * perChannel) + ' 次请求';
      $('#confirm-accept').disabled = !n;
    };
    const rows = keys.map(key => {
      const input = el('input');
      input.type = 'checkbox';
      input.checked = chosen.has(key);
      input.onchange = () => {
        if (input.checked) chosen.add(key);
        else chosen.delete(key);
        update();
      };
      return el('label', '', input, el('span', '', key));
    });
    list.append(...rows);
    all.onchange = () => {
      chosen.clear();
      for (const [i, key] of keys.entries()) {
        rows[i].firstChild.checked = all.checked;
        if (all.checked) chosen.add(key);
      }
      update();
    };
    update();
  }
  return new Promise(resolve => {
    box.returnValue = '';
    $('#confirm-cancel').onclick = () => box.close('cancel');
    $('#confirm-accept').onclick = () => box.close('accept');
    box.onclose = () => resolve(box.returnValue === 'accept');
    box.showModal();
  });
}

let toastTimer;
function toast(message) {
  const node = $('#toast');
  node.replaceChildren(icon('activity'), el('span', '', message), action('关闭', () => { node.hidden = true; }, 'toast-dismiss'));
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.hidden = true, 4800);
}

async function copy(node, button) {
  try {
    await navigator.clipboard.writeText(node.textContent);
    if (button) button.textContent = '已复制';
    else toast('API 地址已复制');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    if (button) $('#modal-error').textContent = '已选中密钥，请手动复制。';
    else toast('已选中地址，请手动复制');
  }
}

function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const btn = $('#theme');
  btn.replaceChildren(icon(dark ? 'sun' : 'moon'));
  btn.title = dark ? '切换到浅色' : '切换到深色';
  btn.setAttribute('aria-label', btn.title);
}

async function health() {
  const label = $('#health');
  try {
    const h = await (await fetch('/health')).json();
    if (!h.ok) throw new Error();
    $('#ver').textContent = 'v' + h.version;
    label.className = 'online';
    label.textContent = '网关在线';
    label.title = `已运行 ${Math.floor(h.uptime_s / 60)} 分钟 · ${h.models} 个模型别名`;
  } catch {
    label.className = 'offline';
    label.textContent = '连接失败';
    label.title = '';
  }
}

async function api(path, method = 'GET', payload) {
  const key = state.key;
  const headers = { authorization: 'Bearer ' + key };
  if (payload) headers['content-type'] = 'application/json';
  let res;
  try { res = await fetch(path, { method, headers, body: JSON.stringify(payload) }); }
  catch { throw new Error('无法连接管理服务，请检查网络后刷新页面。'); }
  const data = await res.json().catch(() => {
    throw new Error('管理服务未返回有效数据（HTTP ' + res.status + '），请刷新确认操作结果。');
  });
  if (key !== state.key) throw new Error('登录状态已更改');
  if (res.status === 401) {
    showLogin('管理密钥无效或已失效，请重新输入。');
    throw new Error('管理密钥无效或已失效，请重新输入。');
  }
  if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
  return data;
}

function showLogin(message = '') {
  stopAlertPoll();
  state.key = '';
  state.revision++;
  state.tab = 'stats';
  state.filter = state.routes = null;
  state.page = state.groupPage = 1;
  $('#route-type').value = 'chat';
  $('#route-filter').value = 'all';
  state.detail = null;
  state.route = 'models';
  $('#base-url').textContent = location.origin + '/v1';
  $('#cost-info').replaceChildren();
  $('#key-filter').hidden = true;
  $('#filter-name').textContent = $('#filter-prefix').textContent = '';
  $('#query').value = '';
  localStorage.removeItem(storageKey);
  sessionStorage.removeItem(storageKey);
  $('#log-search').value = $('#provider-filter').value = '';
  $('#log-filter').value = 'all';
  state.logKey = null;
  $('#alert-form').reset();
  $('#trace-modal').close();
  $('#mapping').close();
  state.logPage = 1;
  $('#modal').close();
  $('#compact-modal').close();
  $('#provider-modal').close();
  $('#tools-modal').close();
  $('#tool-groups').replaceChildren();
  $('#confirm-box').close('cancel');
  $('#batch-status').replaceChildren();
  $('#batch-first').hidden = $('#batch-start').hidden = $('#toast').hidden = true;
  $('#login-form').reset();
  $('#login-key').type = 'password';
  $('#reveal').replaceChildren(icon('eye'));
  $('#reveal').setAttribute('aria-label', '显示密钥');
  $('#login-error').textContent = message;
  $('#login').hidden = false;
  $('#app').hidden = $('#tabs').hidden = $('#logout').hidden = true;
  for (const id of ['stat-cards', 'chart', 'by-model', 'by-key', 'view-keys', 'upstreams', 'groups', 'requests', 'log-list', 'trace-body', 'route-summary', 'alert-list', 'alert-state', 'alert-delivery']) {
    $('#' + id).replaceChildren();
  }
  drawWaves();
}

async function login(key, remember) {
  const submit = $('#login-form button[type=submit]');
  submit.disabled = true;
  state.key = key;
  try {
    const routing = await api('/admin/models?kind=responses_stream');
    if (routing.require_coding) $('#route-type').value = 'responses_stream';
    if (routing.api_base) $('#base-url').textContent = routing.api_base;
    updateSetup(routing.require_coding ? routing : await api('/admin/models'));
    (remember ? localStorage : sessionStorage).setItem(storageKey, key);
    (remember ? sessionStorage : localStorage).removeItem(storageKey);
    $('#login-key').value = '';
    $('#login').hidden = true;
    $('#app').hidden = $('#tabs').hidden = $('#logout').hidden = false;
    const [tab, route] = location.hash.slice(1).split('/');
    if (['providers', 'models', 'tools', 'checks'].includes(route)) state.route = route;
    switchTab(['keys', 'routes', 'logs', 'alerts'].includes(tab) ? tab : 'stats');
    startAlertPoll();
  } catch (e) {
    showLogin(e.message);
  } finally {
    submit.disabled = false;
  }
}

function table(headings, rows, empty = '暂无用量记录') {
  const header = el('tr', '', headings.map(text => el('th', '', text)));
  const body = el('tbody', '', rows.map(row => el('tr', '', row.map((value, i) => {
    const cell = el('td', '', value);
    cell.dataset.label = headings[i];
    return cell;
  }))));
  if (!rows.length) {
    const cell = el('td', 'empty', empty);
    cell.colSpan = headings.length;
    body.append(el('tr', '', cell));
  }
  return el('div', 'scroll', el('table', '', el('thead', '', header), body));
}

function panel(title, subtitle, content) {
  return el('section', 'card', el('div', 'card-head', el('h2', '', title), el('span', 'muted', subtitle)), content);
}

function metric(symbol, name, value, note) {
  return el('div', 'card metric',
    el('div', 'metric-title', el('span', 'mark ' + symbol, icon(symbol)), name),
    el('strong', '', value), el('small', '', note));
}

function renderChart({ range, by_day, by_hour, totals }) {
  const chart = $('#chart');
  $('.legend').classList.toggle('partial', totals.total_tokens > totals.prompt_tokens + totals.completion_tokens);
  if (!totals.total_tokens) {
    const message = totals.requests ? '上游未返回 Token 用量' : '本时段暂无请求';
    chart.replaceChildren(el('div', 'empty-chart', icon('chart'), message));
    return;
  }
  const labels = by_hour ? Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0')) : range.dates;
  const map = new Map((by_hour ?? by_day).map(row => [row.hour ?? row.day, row]));
  const peak = Math.max(...[...map.values()].map(row => row.total_tokens), 1);
  const step = Math.max(1, 10 ** Math.floor(Math.log10(peak / 4)));
  const max = Math.ceil(peak / 4 / step) * step * 4;
  const grid = el('div', 'grid-lines');
  const bars = el('div', 'bars');
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
  for (let i = 4; i >= 0; i--) grid.append(el('div', '', compact.format(max * i / 4)));
  labels.forEach((key, i) => {
    const row = map.get(key);
    const label = by_hour ? key + ':00' : key.slice(5).replace('-', '/');
    const value = row?.total_tokens ?? 0;
    const input = row?.prompt_tokens ?? 0;
    const output = row?.completion_tokens ?? 0;
    const lower = el('div', 'input');
    const upper = el('div', 'output');
    const total = Math.max(input + output, value, 1);
    lower.style.height = 100 * input / total + '%';
    upper.style.height = 100 * output / total + '%';
    const bar = el('div', 'bar', upper, lower);
    bar.style.height = 100 * value / max + '%';
    const tip = el('div', 'tip', el('b', '', label + ' · ' + fmt(row?.requests) + ' 次请求'),
      el('span', '', '输入 ' + fmt(input)), el('span', '', '输出 ' + fmt(output)), el('span', '', '合计 ' + fmt(value)));
    if (i < labels.length * .25) tip.classList.add('start');
    if (i >= labels.length * .75) tip.classList.add('end');
    const col = el('div', 'column', bar, tip);
    col.tabIndex = 0;
    col.setAttribute('aria-label', tip.textContent);
    if (i % (by_hour ? 4 : labels.length === 7 ? 1 : 5) === 0 || (!by_hour && i === labels.length - 1)) {
      col.append(el('small', '', label));
    }
    bars.append(col);
  });
  chart.replaceChildren(grid, bars);
}

function renderStats(data) {
  const t = data.totals;
  const rate = t.requests ? (t.successes / t.requests * 100).toFixed(1) + '%' : '—';
  $('#stat-cards').replaceChildren(
    metric('activity', '请求总数', fmt(t.requests), `转发 ${fmt(t.requests - t.local)} · 本地处理 ${fmt(t.local)}`),
    metric('success', '成功率', rate, `成功 ${fmt(t.successes)} · 失败 ${fmt(t.errors)}`),
    metric('layers', '总 Token', fmt(t.total_tokens), `输入 ${fmt(t.prompt_tokens)} · 输出 ${fmt(t.completion_tokens)}`),
    metric('clock', '平均等待', t.avg_wait_ms != null ? ms(t.avg_wait_ms) : '—',
      t.measured ? fmt(t.measured) + ' 次成功输出 · 含回退等待' : '等待首次成功输出'),
  );
  const prices = data.pricing ?? {};
  const fx = prices.cny;
  $('#cost-info').hidden = !prices.count && !prices.error && !t.cost_usd && !t.unpriced;
  $('#cost-info').replaceChildren(icon('layers'), el('span', 'muted', '估算费用'), el('b', '', cost(t)),
    fx && cost(t) !== '未计价' ? el('span', '', '≈ ¥' + (t.cost_usd * fx).toFixed(4)) : '',
    el('span', 'muted', '缓存读取 ' + fmt(t.cached_tokens) + ' Token'),
    el('span', 'muted', [t.unpriced ? fmt(t.unpriced) + ' 条未计价' : '', prices.count ? 'Models.dev' : '价格未同步',
      prices.error || '', fx ? '1 USD ≈ ' + fmt(fx) + ' CNY' : '', prices.fx_error ? '汇率更新失败' : ''].filter(Boolean).join(' · ')));
  renderChart(data);
  $('#by-model').replaceChildren(table(['模型', '请求', '估算费用', 'Token', '平均等待'],
    data.by_model.map(m => [el('code', '', m.model), fmt(m.requests), cost(m), fmt(m.total_tokens),
      m.avg_wait_ms == null ? '—' : ms(m.avg_wait_ms)])));
  const selected = state.filter;
  $('#key-filter').hidden = !selected;
  $('#requests').hidden = !selected;
  $('#usage-heading').textContent = selected ? '最终渠道用量' : '密钥用量';
  if (selected) {
    $('#filter-name').textContent = selected.name;
    $('#filter-prefix').textContent = selected.prefix ? selected.prefix + '…' : selected.id;
    $('#by-key').replaceChildren(table(['渠道 / 模型', '请求', '估算费用', 'Token'],
      data.by_provider.map(p => [p.provider ? p.provider + ' / ' + p.upstream_model : '未转发',
        fmt(p.requests), cost(p), fmt(p.total_tokens)])));
    const { page, pages, rows } = data.recent;
    const list = table(['时间', '模型 / 接口', '实际上游', '结果', '尝试', '输入 / 输出', '费用 / Token', '延迟'],
      rows.map(r => [
        time(r.ts), stack(r.model, (r.endpoint ?? '—') + (r.stream ? ' · 流式' : '')),
        r.provider ? stack(r.provider, r.upstream_model) : '—',
        stack(badge((r.ok ? '成功 ' : '失败 ') + (r.status ?? ''), r.ok ? 'ok' : 'warn'), r.error ?? ''),
        r.attempts ?? '—', fmt(r.prompt_tokens) + ' / ' + fmt(r.completion_tokens), stack(usd(r.cost_usd), fmt(r.total_tokens) + ' Token'),
        r.wait_ms != null ? stack('等待 ' + ms(r.wait_ms), '总计 ' + ms(r.latency_ms)) : '总计 ' + ms(r.latency_ms),
      ]));
    $('#requests').replaceChildren(panel('请求明细', fmt(t.requests) + ' 条记录', list));
    if (pages > 1) $('#requests').append(paging(page, pages, n => { state.page = n; refresh(); }));
  } else {
    $('#requests').replaceChildren();
    $('#by-key').replaceChildren(table(['密钥名称', '请求', '估算费用', 'Token'],
      data.by_key.map(k => [
        k.key_id ? action(stack(k.key_name, k.prefix ? k.prefix + '…' : k.key_id),
          () => filterKey({ id: k.key_id, name: k.key_name, prefix: k.prefix }), 'link drill') : k.key_name,
        fmt(k.requests), cost(k), fmt(k.total_tokens),
      ])));
  }
}

function stack(title, note) {
  const node = el('div', 'stack', title);
  if (note) node.append(el('small', '', note));
  return node;
}

function paging(page, pages, move) {
  const prev = action('上一页', () => move(page - 1));
  const next = action('下一页', () => move(page + 1));
  prev.disabled = page <= 1;
  next.disabled = page >= pages;
  return el('div', 'pager', prev, el('span', 'muted', page + ' / ' + pages), next);
}

function filterKey(key) {
  state.filter = key;
  state.page = 1;
  switchTab('stats');
}

function showKeyLogs(key) {
  state.logKey = key;
  state.logPage = 1;
  $('#log-search').value = '';
  $('#log-filter').value = 'all';
  switchTab('logs');
}
$('#log-clear-key').onclick = () => showKeyLogs(null);

function renderKeys({ keys }) {
  const rows = keys.map(k => [
    action(stack(k.name, k.prefix + '…'), () => filterKey(k), 'link drill'),
    k.disabled ? badge('已禁用', 'off') : badge('已启用', 'ok'),
    stack(fmt(k.today?.requests) + (k.limits?.requests ? ' / ' + fmt(k.limits.requests) : '') + ' 次',
      fmt(k.today?.tokens) + (k.limits?.tokens ? ' / ' + fmt(k.limits.tokens) : '') + ' Token'),
    stack((k.today?.unpriced && !k.today?.usd ? '未计价' : usd(k.today?.usd ?? 0)) + (k.limits?.usd ? ' / ' + usd(k.limits.usd) : ''),
      k.today?.unpriced ? k.today.unpriced + ' 条未计价' : k.limits?.usd ? '每日预算' : '不限额'),
    stack((k.active ?? 0) + ' / ' + (k.limits?.concurrent || '不限') + ' 并发',
      (k.limits?.rpm || '不限') + ' 次 / 分钟'),
    time(k.last_used_at),
    stack(badge(k.capture ? '记录中' : '未开启', k.capture ? 'ok' : 'off'),
      action('查看请求', () => showKeyLogs(k), 'link')),
    el('div', 'actions', action('查看用量', () => filterKey(k)), action('编辑设置', () => editKey('rename', k)),
      action('清空对话', async () => {
        if (!await confirmAction('清空对话记录', '永久删除「' + k.name + '」已保存的对话摘录。用量和请求轨迹会保留。', '清空')) return;
        try { await api('/admin/keys/' + k.id + '/content', 'DELETE'); toast('已清空对话记录'); }
        catch (err) { toast(err.message); }
      }),
      action(k.disabled ? '启用' : '禁用', async e => {
        const button = e.currentTarget;
        if (!k.disabled && !await confirmAction('禁用密钥', '禁用「' + k.name + '」后，使用它的客户端将无法继续请求。可随时重新启用。', '禁用')) return;
        button.disabled = true;
        try {
          await api('/admin/keys/' + k.id, 'PATCH', { disabled: !k.disabled });
          toast(k.disabled ? '密钥已启用' : '密钥已禁用');
          await refresh();
        } catch (err) { toast(err.message); }
        finally { button.disabled = false; }
      }), action('删除', () => editKey('delete', k), 'danger')),
  ]);
  $('#view-keys').replaceChildren(panel('访问密钥', `${keys.filter(k => !k.disabled).length} / ${keys.length} 已启用`,
    table(['名称 / 前缀', '状态', '今日用量 / 上限', '今日估算 / 预算', '速率限制', '最近使用', '对话回看', '操作'], rows, '还没有 API 密钥，点击“创建密钥”开始接入。')));
}

const types = { language: '对话', embeddings: '向量嵌入', images: '图片生成', speech: '语音合成',
  transcriptions: '音频转写', rerank: '文本重排', realtime: '实时音频' };
const isChat = () => /^(chat|responses)/.test($('#route-type').value);
const nativeCheck = t => t.coding && (t.protocol === 'auto' || $('#route-type').value.startsWith(t.protocol));
const bridgeLabel = t => t.bridge_family === 'chat' ? 'Chat' : 'Responses';

function copyId(id) {
  const button = action(icon('copy'), async () => {
    try { await navigator.clipboard.writeText(id); toast('已复制 ' + id); }
    catch { toast('无法访问剪贴板，请手动复制'); }
  }, 'icon-btn copy-id');
  button.title = '复制 ID';
  button.setAttribute('aria-label', '复制 ' + id);
  return button;
}

function compactTrace(info) {
  if (!info) return '';
  const label = { turns: '轮数触发', tokens: 'Token 触发', manual: '客户端触发' }[info.reason];
  const mode = { ai: 'AI 摘要', cache: '复用 AI 摘要', fallback: '回退本地摘录' }[info.method] ?? '本地摘录';
  return el('small', 'compact-trace', mode + ' · ' + label + ' · ' + fmt(info.turns) + ' → ' + fmt(info.retained) +
    ' 轮 · 估算 ' + fmt(info.before) + ' → ' + fmt(info.after) + ' Token · 缩短约 ' + fmt(info.saved) +
    (info.fallback ? ' · ' + info.fallback : ''));
}

function viewTrace(r) {
  const detail = $('#trace-body');
  const attempts = r.trace ?? [];
  const stamp = r.request_id ? el('div', 'row-id', el('code', '', r.request_id), copyId(r.request_id)) : '旧记录未分配请求 ID';
  const contents = el('div', 'record-content');
  if (r.request_id) contents.append(action('读取对话摘录', async e => {
    const button = e.currentTarget;
    button.disabled = true;
    try {
      const { input, answer, reasoning } = await api('/admin/request-content/' + encodeURIComponent(r.request_id));
      contents.replaceChildren(el('h3', '', '已保留的对话摘录'),
        ...[['近期用户文字', input], ['回答', answer], ['上游提供的推理或摘要', reasoning]].map(([label, value]) =>
          el('section', '', el('h4', '', label), el('pre', '', value || '无记录'))));
    } catch (error) {
      if (button.isConnected) contents.replaceChildren(el('p', 'muted', error.message));
    } finally { button.disabled = false; }
  }));
  detail.replaceChildren(stamp, el('div', 'trace-info',
    stack('请求模型', r.model), stack('调用密钥', r.key_name ?? '—'), stack('入口接口', r.endpoint),
    stack('等待 / 总时长', (r.wait_ms == null ? '—' : ms(r.wait_ms)) + ' / ' + ms(r.latency_ms)),
    stack('输入 / 输出', fmt(r.prompt_tokens) + ' / ' + fmt(r.completion_tokens)),
    stack('缓存读取 / 费用', fmt(r.cached_tokens) + ' / ' + usd(r.cost_usd))),
    r.usage_incomplete ? el('small', 'muted', '上游未完整报告用量，合计只含已知 Token，费用无法核算。') : '',
    el('h3', '', '转发记录'), el('p', 'muted', time(r.ts) + ' · ' + (r.error || '请求完成')),
    !attempts.length ? el('p', 'muted', r.attempts === 0 ? '由 LLMux 本地拦截，未请求上游。' : '此版本未保存逐次记录。') :
      el('ol', 'trace-list', attempts.map((a, i) => el('li', '', el('div', '',
        el('b', '', (a.summary ? 'AI 摘要 · ' : '') + (a.provider || 'LLMux 本地') + ' / ' + a.model), badge(a.status ? 'HTTP ' + a.status : a.local_rejection ? '本地跳过' : '连接失败', a.reason ? 'warn' : 'ok')),
        el('small', '', '/' + a.api + ' · ' + ms(a.ms) + (a.local_tool ? ' · 本地工具调用' : '') +
          (a.summary ? a.usage?.total_tokens ? ' · ' + fmt(a.usage.prompt_tokens) + ' 输入 / ' +
            fmt(a.usage.completion_tokens) + ' 输出 · ' + usd(a.cost_usd) : ' · 未返回用量' : '') +
          (a.text_tools ? ' · 文本工具兼容' : '') +
          (a.reason ? ' · ' + a.reason : i < attempts.length - 1 ? ' · 继续请求' : '')), compactTrace(a.compact)))),
    el('small', 'muted', '合计包含摘要用量，费用按每次生成分别估算。'), contents);
  $('#trace-modal').showModal();
}
$('#trace-close').onclick = () => $('#trace-modal').close();
$('#trace-modal').addEventListener('close', () => $('#trace-body').replaceChildren());

function renderLogs({ recent }) {
  $('#log-key-scope').hidden = !state.logKey;
  $('#log-key-name').textContent = state.logKey ? '当前密钥 · ' + state.logKey.name : '';
  const { rows, count, pages, page } = recent;
  const list = rows.map(r => [
    stack(time(r.ts), r.key_name ?? '—'), stack(r.model, (r.endpoint ?? '—') + (r.stream ? ' · 流式' : '')),
    stack(r.provider ?? (r.ok && r.attempts === 0 ? 'LLMux 本地' : '未转发'),
      (r.attempts != null ? r.attempts + ' 次尝试' : '') + (r.trace?.some(a => a.compact) ? ' · 已压缩' : '')),
    stack(badge((r.ok ? '成功 ' : r.attempts === 0 ? '拦截 ' : '失败 ') + (r.status ?? ''), r.ok ? 'ok' : 'warn'), r.error ?? ''),
    stack(r.wait_ms != null ? ms(r.wait_ms) : '—', '总计 ' + ms(r.latency_ms)),
    stack(fmt(r.total_tokens), usd(r.cost_usd)), action('详情', () => viewTrace(r)),
  ]);
  const content = [panel('调用记录', fmt(count) + ' 条记录', table(['时间 / 密钥', '模型 / 入口', '最终网关', '结果',
    '等待输出', 'Token / 费用', '轨迹'], list, '所选时间范围内没有匹配的请求'))];
  if (pages > 1) content.push(paging(page, pages, n => { state.logPage = n; refresh(); }));
  $('#log-list').replaceChildren(...content);
}

let searchTimer;
function logFilter() {
  state.logPage = 1;
  clearTimeout(searchTimer);
  if (state.tab === 'logs') refresh();
}
$('#log-filter').onchange = logFilter;
$('#log-search').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(logFilter, 320); };

function editMapping(t) {
  const modal = $('#mapping');
  const type = $('#map-type');
  const protocol = $('#map-protocol');
  const save = $('#map-save');
  $('#map-name').textContent = t.provider + ' / ' + t.upstream_model;
  $('#map-group').disabled = !t.discovered;
  $('#map-group').value = t.group;
  $('#map-hint').textContent = t.discovered ? '仅将同一模型的不同名称放入同组，转发时保留上游原名。' : '此分组由配置文件管理。';
  type.options[0].textContent = '自动识别';
  type.value = t.type;
  protocol.value = t.protocol;
  type.onchange = () => { protocol.disabled = !['auto', 'language'].includes(type.value); };
  type.onchange();
  $('#map-priority').value = t.priority;
  $('#map-error').textContent = '';
  $('#map-close').onclick = () => modal.close();
  modal.oncancel = e => { if (save.disabled) e.preventDefault(); };
  $('#map-form').onsubmit = async e => {
    e.preventDefault();
    if (save.disabled) return;
    if (!$('#map-priority').validity.valid) {
      $('#map-error').textContent = '优先级应为 0 至 100 的整数';
      return;
    }
    const group = $('#map-group').value.trim();
    save.disabled = $('#map-close').disabled = true;
    try {
      await api('/admin/channel', 'POST', { key: t.key, action: 'configure', group, type: type.value,
        protocol: protocol.disabled ? 'auto' : protocol.value, priority: Number($('#map-priority').value) });
      modal.close();
      toast('已更新渠道设置');
      if (group !== t.group) state.detail = null;
      if (type.value !== 'auto') $('#route-type').value = type.value === 'language' ? 'responses_stream' : type.value;
      await refresh();
    } catch (error) { $('#map-error').textContent = error.message; }
    finally { save.disabled = $('#map-close').disabled = false; }
  };
  modal.showModal();
}

async function syncOne(button, provider) {
  button.disabled = true;
  button.textContent = '同步中…';
  try {
    const data = await api('/admin/discover', 'POST', { provider });
    const p = data.providers[provider];
    toast(p.error ? provider + ' · ' + explain(p.error) : provider + ' 已同步 ' + p.count + ' 个模型');
    await refresh();
  } catch (e) { toast(e.message); }
  finally { button.textContent = '同步'; button.disabled = false; }
}

const routable = t => t.eligible || t.via_responses || t.via_chat;
function updateSetup({ models, require_verified, require_coding, kind }) {
  const targets = models.flatMap(m => m.targets);
  const configured = targets.some(t => t.has_api_key);
  const available = targets.some(routable);
  $('#setup').hidden = available;
  $('#setup-text').textContent = !configured ? '请在模型路由填写上游密钥并同步模型。' : require_verified || require_coding
    ? '当前' + (kind?.startsWith('responses') ? ' Responses' : '对话') + '视图尚无可用渠道，请检查对应接口的质检和启用状态。'
    : '请检查渠道状态。';
}

async function channelAction(button, target, op) {
  const kind = $('#route-type').value;
  const label = kind.startsWith('responses') ? 'Responses' : '对话';
  const name = target.key + ' · ' + label;
  const daily = '每日 08:00（' + state.routes.check_timezone + '）启动编程质检，每天最多一轮。';
  const auto = state.routes.monitor_verified ? '通过后默认开启每日巡检和故障复测，可能持续产生费用。' : '';
  if (op === 'coding' && !await confirmAction('编程首测', name + '。原生工具正常时最多 2 次请求。缺少原生工具时，自动补测文本兼容，整轮最多 3 次。可能收费，首测当天不再质检。' + auto, '开始首测')) return;
  if (op === 'availability' && !await confirmAction('检测可用性', name + '。发送 1 次简短请求，可能收费。失败会暂停已开启巡检的合格渠道。检测成功可恢复连接故障，不能替代编程质检。', '立即检测')) return;
  if (op === 'book' && !await confirmAction('预约一次编程复检', name + '。' + daily + '首测当天跳过。最多 2 次合成代码请求，可能收费。' + auto, '预约复检')) return;
  if (op === 'sample_on' && !await confirmAction('开启定时巡检', name + '。' + daily + '每轮最多 2 次请求。业务故障立即检查可用性，失败后每 5 小时再发 1 次短请求。可能持续产生费用，可随时关闭。')) return;
  if (op === 'check' && !await confirmAction('开始基础质检', `对 ${target.key} 发送最多 3 次独立的简短对话测试，可能产生上游费用。任一题不符会暂停该渠道，可重新质检。测试无法证明模型身份。继续吗？`)) return;
  if (op === 'reset' && !await confirmAction('重置隔离', `已核实 ${target.key} 的模型映射并修正异常？清除隔离会将它设为未质检，向量请求及非严格模式的请求将可再次使用此渠道。`)) return;
  if (op === 'disable' && !await confirmAction('停用渠道', target.key + ' 将退出所有接口的路由和自动巡检。', '停用')) return;
  button.disabled = true;
  try {
    const result = await api('/admin/channel', 'POST', { key: target.key, action: op, kind, auto_tools: op === 'coding' });
    toast(op === 'coding' ? '已开始编程首测' : op === 'availability' ? '已开始检测可用性' :
      op === 'book' ? '已预约复检 · ' + checkTime(result.next_quality_at) : op === 'unbook' ? '已取消预约' :
      op.startsWith('sample_') ? result.sampling ? '已开启定时巡检' : '已关闭定时巡检' :
      op === 'check' ? result.reason : op === 'reset' ? '已重置为未质检' :
      result.disabled ? '已停用渠道' : result.status === 'blocked' ? '渠道仍处于隔离状态' : '已恢复渠道');
    if (state.tab === 'routes') await refresh();
  } catch (err) { toast(err.message); }
  finally { button.disabled = false; }
}

const checkTime = ts => ts ? new Date(ts).toLocaleString('zh-CN', {
  timeZone: state.routes.check_timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}) : '—';

function probeResult(c) {
  const a = c.availability;
  if (c.probing) return stack('正在检测…');
  if (!a) return stack('尚未单独检测', c.next_probe_at ? '复测 ' + checkTime(c.next_probe_at) : '');
  const stale = a.checked_at < (c.checked_at ?? 0);
  const label = a.error ? explain(a.error) : '可用 · ' + ms(a.latency_ms);
  const pending = c.next_probe_at && c.awaiting_catalog ? ' · 同步恢复后补测' : '';
  return stack((stale ? '上次短测 · ' : '') + label, checkTime(a.checked_at) + pending +
    (c.next_probe_at ? (pending ? ' · 定时复测 ' : ' · 复测 ') + checkTime(c.next_probe_at) : ''));
}

function speedInfo(t, detail = false) {
  const { business: b, short, active, waiting_ms } = t.latency ?? {};
  if (b?.source === 'live') return stack(ms(b.wait_ms), '正在输出');
  if (active) return stack(waiting_ms == null ? '等待输出' : '已等待 ' + ms(waiting_ms), active + ' 个请求进行中');
  if (b?.source === 'history') return stack(ms(b.total_ms), '历史总耗时 · ' + checkTime(b.at));
  if (b) {
    const note = [b.first_ms != null ? '首个输出' : '完整响应', checkTime(b.at)];
    if (detail) note.push('总计 ' + ms(b.total_ms), fmt(b.count) + ' 次采样');
    return stack(ms(b.wait_ms), note.join(' · '));
  }
  return '暂无业务';
}

function targetRow(t) {
  const q = t.quality;
  const c = t.coding ?? {};
  const blocked = q.status === 'blocked' || c.status === 'blocked';
  const status = !t.has_api_key ? '缺少密钥' : q.disabled ? '已停用' : t.bridge_family ? bridgeLabel(t) + (t.bridge_coding?.paused ? ' 暂停' : ' 转接') :
    t.category === 'realtime' ? '暂不支持' : !t.coding && !t.eligible ? '未开放' : !nativeCheck(t) && t.coding ? '协议受限' : c.paused ? '已暂停' : blocked ? '已隔离' :
    !t.eligible ? '待验证' : !t.ready ? '冷却中' : t.rank === 1 ? '首选' : '备用';
  const speed = speedInfo(t, true);
  const actions = el('div', 'actions');
  const skipCheck = !nativeCheck(t);
  if (!t.key.startsWith('@tools:')) actions.append(action('渠道设置', () => editMapping(t)));
  if (t.bridge_family) actions.append(action('查看 ' + bridgeLabel(t), () => {
    $('#route-type').value = t.bridge_family + '_stream';
    refresh();
  }));
  if (q.inherited) {
    actions.append(el('small', 'muted', '请先恢复原模型渠道'));
  } else if (q.status === 'blocked' && (skipCheck || state.routes.require_coding || t.key.startsWith('@tools:'))) {
    actions.append(action('重置', e => channelAction(e.currentTarget, t, 'reset')));
  } else if (t.has_api_key && !skipCheck && !q.disabled) {
    if (!state.routes.require_coding && !t.key.startsWith('@tools:') && t.protocol !== 'responses') actions.append(action('基础', e => channelAction(e.currentTarget, t, 'check')));
    const test = (title, op) => {
      const button = action(title, e => channelAction(e.currentTarget, t, op));
      button.disabled = Boolean(c.checking || c.queued || state.routes.batch?.running);
      actions.append(button);
    };
    test(c.queued ? '已排队' : c.probing ? '正在检测…' : t.bridge_family ? '测原生接口' : '测可用性', 'availability');
    if (c.first_check) test('编程首测', 'coding');
    else if (!c.sampling) test(c.booked ? '取消预约' : '预约复检', c.booked ? 'unbook' : 'book');
    if (c.status === 'passed' || c.sampling || c.paused) {
      actions.append(action(c.sampling ? '停巡检' : '开巡检', e => channelAction(e.currentTarget, t, c.sampling ? 'sample_off' : 'sample_on')));
    }
  }
  if (!q.inherited) actions.append(action(q.disabled ? '恢复' : '停用', e => channelAction(e.currentTarget, t, q.disabled ? 'enable' : 'disable')));
  const stage = c.request_count >= 2 ? '工具质检' : c.request_count === 1 ? '工具调用' : '质检';
  const reason = q.status === 'blocked' ? q.reason : !t.coding ? t.category === 'realtime' ? '暂不支持实时音频连接' :
    t.category === 'language' ? '请切换至对话接口查看' : types[t.category] + (t.eligible ? ' · 无需编程质检' :
      t.type === 'auto' && t.category !== 'embeddings' ? ' · 在渠道设置中选择类型即可开放' : ' · 请切换至对应接口查看') :
    !nativeCheck(t) ? '已指定 ' + t.protocol + ' 接口' : c.checking && !c.probing ? '编程质检中…' :
    c.error ? '上次' + stage + '未完成 · ' + explain(c.error) : c.reason ?? (state.routes.require_coding ? null : q.reason) ?? (skipCheck ? '无需对话质检' : '尚未验证此接口');
  const checked = c.attempted_at ?? c.checked_at ?? (state.routes.require_coding ? null : q.checked_at);
  const detail = [c.next_quality_at ? (c.booked ? '已预约 ' : '下次质检 ') + checkTime(c.next_quality_at) : '',
    c.status === 'passed' && c.tool_mode === 'text' || t.bridge_coding?.status === 'passed' && t.bridge_coding.tool_mode === 'text' ? '已通过文本工具兼容' : '',
    !c.checking && !c.paused && c.error && c.status ? (c.status === 'passed' ? '保留上次通过' : '保留上次隔离') : '',
    !c.checking && c.request_count ? c.request_count + ' 次请求' : '',
    !c.checking && checked ? '上次 ' + checkTime(checked) : ''].filter(Boolean).join(' · ');
  return [
    stack(t.provider, t.upstream_model + ' · 优先级 ' + t.priority), badge(status, status === '首选' ? 'warn' : routable(t) ? 'ok' : 'off'),
    speed, stack(reason, detail),
    stack(t.failures ? t.failures + ' 次失败' : time(t.last_ok_at), c.incident ?? t.last_error ?? ''), actions,
  ];
}

function explain(error) {
  const labels = {
    'HTTP 401': '401 · 密钥失效或未获授权', 'HTTP 402': '402 · 需要充值或检查额度',
    'HTTP 403': '403 · 上游拒绝访问，请检查模型权限或来源限制',
    'HTTP 404': '404 · 未找到模型或接口', 'HTTP 429': '429 · 限流或余额不足',
    'HTTP 400': '400 · 上游不接受请求参数', 'HTTP 502': '502 · 代理返回错误',
    'HTTP 503': '503 · 服务暂不可用', 'HTTP 504': '504 · 上游网关超时',
    '请求失败或响应不完整': '旧记录未保留错误类型，请复检',
  };
  return labels[error] ?? error;
}

function issue(t) {
  const c = t.coding ?? {};
  return t.bridge_coding?.paused || c.paused || c.status === 'blocked' || t.quality.status === 'blocked' || t.last_error ||
    (c.error && c.status !== 'passed') || (c.availability?.error && c.availability.checked_at >= (c.checked_at ?? 0));
}
const ordered = m => [...m.targets].sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
function showGroup(name) {
  state.detail = name;
  renderGroups();
}

function updateBatchButton(items, inspect) {
  const kind = $('#route-type').value;
  if (state.tab !== 'routes' || state.route === 'providers' || !isChat()) {
    $('#batch-first').hidden = $('#batch-start').hidden = true;
    return;
  }
  const unique = new Map();
  for (const t of items) {
    if (nativeCheck(t) && t.has_api_key && !t.quality.disabled && t.quality.status !== 'blocked' && (!inspect || t.coding?.sampling)) {
      unique.set(t.key, t);
    }
  }
  const keys = [...unique.keys()];
  const first = keys.filter(k => unique.get(k).coding?.first_check);
  const busy = Boolean(state.routes.batch?.running || state.routes.daily_running ||
    state.routes.models.some(m => m.targets.some(t => t.coding?.checking)));
  $('#batch-first').hidden = inspect || !first.length;
  $('#batch-start').hidden = false;
  bindBatch($('#batch-start'), inspect ? '一键巡检' : '一键测可用性', keys, 'availability');
  if (!inspect && first.length) bindBatch($('#batch-first'), '批量首测', first, 'coding');

  function bindBatch(button, label, keys, mode) {
    button.disabled = busy || !keys.length;
    button.replaceChildren(icon(mode === 'coding' ? 'terminal' : 'activity'), label + ' · ' + keys.length);
    button.onclick = () => start(button, label, keys, mode);
  }
  async function start(button, label, keys, mode) {
    if (!keys.length) return toast(inspect ? '当前筛选下没有启用巡检的渠道' : '当前筛选下没有可测试的渠道');
    if (keys.length > 1000) return toast('请缩小筛选范围，每批最多 1000 条渠道');
    const family = kind.startsWith('responses') ? 'Responses' : 'Chat Completions';
    const scope = state.detail ? '该模型' : inspect ? '符合筛选的巡检渠道' : '所有符合筛选的模型（含其他分页）';
    const nonChat = /(?:^|[\/._-])(?:embeddings?|embed|rerank|tts|whisper|dall-e|image|video|moderation)(?:$|[\/._-])/i;
    const chosen = new Set(keys.filter(k => inspect || unique.get(k).coding?.status === 'passed' || !nonChat.test(unique.get(k).upstream_model)));
    const coding = mode === 'coding';
    const description = scope + ' · ' + family + '。' + (coding
      ? '只测新渠道。原生工具正常时最多 2 次，缺少工具时自动补测文本兼容，每条最多 3 次。当天不重复质检。' +
        (state.routes.monitor_verified ? '通过后默认每天 08:00 质检并开启故障复测。' : '')
      : '仅检查可用性，每条 1 次短请求。失败会暂停已开启巡检的合格渠道，成功不能替代编程质检。') + '可能产生上游费用。' +
      '关闭页面后任务继续。' + (chosen.size < keys.length ? '疑似非对话模型默认未选。' : '');
    if (!await confirmAction(label, description, coding ? '开始首测' : '检测可用性', { keys, chosen, perChannel: coding ? 3 : 1 })) return;
    button.disabled = true;
    try {
      const job = await api('/admin/batch', 'POST', { kind, mode, auto_tools: coding, keys: keys.filter(k => chosen.has(k)) });
      state.dismissed = null;
      toast('已提交 ' + job.total + ' 条渠道');
      if (state.tab === 'routes') await refresh();
    } catch (e) { toast(e.message); button.disabled = false; }
  }
}

function batchStatus(job) {
  const box = $('#batch-status');
  box.hidden = !job || state.dismissed === job.id;
  if (box.hidden) return;
  const end = !job.running;
  const title = end ? job.stopping ? '已停止' : '检测完成' : job.stopping ? '等待在途请求结束' : '正在检测';
  const summary = '通过 ' + job.passed + ' · 未通过或未完成 ' + job.failed + ' · 跳过 ' + job.skipped + ' · 已尝试 ' + job.requests + ' 次请求';
  const stop = action(end ? '收起' : '停止后续', async () => {
    if (end) { state.dismissed = job.id; box.hidden = true; return; }
    if (!await confirmAction('停止本次检测', '将跳过排队中的渠道。正在检测的渠道会完成本轮请求，仍可能计费。', '停止后续')) return;
    try { await api('/admin/batch', 'POST', { stop: job.id }); refresh(); } catch (e) { toast(e.message); }
  });
  stop.disabled = job.stopping && !end;
  const bar = el('progress');
  bar.max = job.total;
  bar.value = job.completed + job.skipped;
  bar.setAttribute('aria-label', '检测进度');
  const family = (job.mode === 'availability' ? '可用性 · ' : '编程首测 · ') + (job.family === 'responses' ? 'Responses' : 'Chat Completions');
  const expanded = box.dataset.job === job.id && box.querySelector('details')?.open;
  box.dataset.job = job.id;
  box.replaceChildren(el('div', 'batch-head', stack(title + ' · ' + family + ' · ' + bar.value + ' / ' + job.total, summary), stop), bar);
  if (end && job.errors.length) {
    const details = el('details', '', el('summary', '', '查看异常原因'), job.errors.map(r => el('p', '', r.key + ' · ' + explain(r.reason))));
    details.open = Boolean(expanded);
    box.append(details);
  }
}

function renderGroups() {
  if (!state.routes || ['providers', 'tools'].includes(state.route)) return;
  const checks = state.route === 'checks';
  const selected = state.routes.models.find(m => m.model === state.detail);
  $('#provider-filter').hidden = $('#query').hidden = Boolean(selected);
  $('#route-summary').hidden = checks || Boolean(selected);
  $('#route-filter').hidden = Boolean(selected) || checks;
  $('#route-back').hidden = !selected;
  if (selected) {
    // Keep channel cards in place while ranks change in the background.
    const targets = selected.targets;
    updateBatchButton(targets, false);
    const rows = targets.map(t => {
      const [name, status, speed, quality, last, buttons] = targetRow(t);
      const rate = t.price;
      const details = el('div', 'channel-grid', stack('业务延迟', speed),
        stack(t.bridge_family ? '原生接口质检' : '质量检查', quality),
        stack(t.bridge_family ? bridgeLabel(t) + ' 转接 · 质检已通过' : '可用性',
          t.coding ? probeResult(t.bridge_coding || t.coding) : '无需对话检测'), stack('最近成功 / 异常', last));
      return el('section', 'card channel', el('div', 'card-head', name, status), details,
        el('div', 'channel-foot', el('small', 'muted', rate
          ? '每百万 Token · 输入 ' + usd(rate.input) + ' / 输出 ' + usd(rate.output) +
            (rate.cache_read != null ? ' / 缓存读取 ' + usd(rate.cache_read) : '') + ' · ' + rate.source
          : '暂无匹配的参考价格'), buttons));
    });
    $('#groups').replaceChildren(el('div', 'group-title', el('h2', '', selected.model), copyId(selected.model),
      el('span', 'muted', targets.filter(routable).length + ' / ' + targets.length + ' 可路由')), ...rows);
    return;
  }
  const query = $('#query').value.trim().toLowerCase();
  const mode = $('#route-filter').value;
  const provider = $('#provider-filter').value;
  const matching = m => m.targets.filter(t => (!provider || provider === t.provider) &&
    (isChat() ? ['language', 'realtime'].includes(t.category) : t.category === state.routes.kind) &&
    (m.model.toLowerCase().includes(query) || t.key.toLowerCase().includes(query)));
  const matches = state.routes.models.map(m => ({ ...m, targets: matching(m) })).filter(m => m.targets.length);
  const items = checks ? matches.flatMap(m => matching(m)
    .filter(t => nativeCheck(t) && (t.coding?.sampling || t.coding?.checking || t.coding?.booked || t.coding?.availability || issue(t) || t.coding?.attempted_at))
    .map(t => ({ m, t }))).sort((a, b) => Boolean(issue(b.t)) - Boolean(issue(a.t)))
    : matches.filter(m => {
      const valid = m.targets.some(routable);
      if (mode === 'ready') return valid;
      if (mode === 'issues') return m.targets.some(issue);
      if (mode === 'unverified') return !valid && m.targets.some(t => nativeCheck(t) && !t.coding?.status && !t.quality.disabled && !issue(t));
      return true;
    }).sort((a, b) => Number(b.targets.some(routable)) - Number(a.targets.some(routable)));
  updateBatchButton(checks ? items.map(i => i.t) : items.flatMap(matching)
    .filter(t => mode === 'all' || (mode === 'ready' && routable(t)) || (mode === 'issues' && issue(t)) ||
      (mode === 'unverified' && !t.eligible && !t.coding?.status && !issue(t))), checks);
  const pages = Math.max(1, Math.ceil(items.length / 10));
  const page = state.groupPage = Math.min(state.groupPage, pages);
  const slice = items.slice((page - 1) * 10, page * 10);
  const open = name => action('详情', () => showGroup(name));
  const rows = checks ? slice.map(({ m, t }) => {
    const c = t.coding ?? {};
    const label = t.quality.disabled ? '已停用' : t.quality.status === 'blocked' || c.status === 'blocked' ? '已隔离' :
      c.checking ? '检测中' : c.queued ? '已排队' : t.paused_responses ? 'Responses 暂停' :
      c.paused ? '暂停中' : t.eligible ? '可路由' : '待验证';
    const verdict = t.quality.status === 'blocked' ? t.quality.reason : c.error ? '未完成 · ' + explain(c.error) :
      c.status === 'passed' ? '通过' : c.reason ?? '尚未首测';
    return [stack(m.model, t.provider), badge(label, t.eligible ? 'ok' : 'off'),
      stack(verdict, checkTime(c.attempted_at)), probeResult(t.paused_responses || c),
      c.next_quality_at ? stack(checkTime(c.next_quality_at), c.booked ? '单次预约' : '每天') : '未安排', open(m.model)];
  }) : slice.map(m => {
    const eligible = ordered(m).filter(routable);
    const best = eligible[0];
    const count = m.targets.filter(issue).length;
    const category = m.targets[0].category;
    return [el('div', 'row-id', action(m.model, () => showGroup(m.model), 'link model-link'), copyId(m.model)),
      badge(eligible.length + ' / ' + m.targets.length + ' 可用', best ? 'ok' : 'off'),
      best ? best.provider : '—',
      best ? speedInfo(best) : '—',
      best?.bridge_family ? '经 ' + bridgeLabel(best) :
        category !== 'language' ? types[category] + (category === 'realtime' ? ' · 暂不支持' : '') : count ? count + ' 条需检查' : best ? (eligible.length === 1 ? '单一渠道' : m.strategy === 'fastest' ? '速度优先' : '指定顺序') : '待验证',
      open(m.model)];
  });
  const headers = checks ? ['模型 / 网关', '状态', '编程质检', '可用性', '下次质检', '管理']
    : ['模型名称', '渠道', '当前首选', '业务延迟', '路由状态', '管理'];
  const empty = checks ? '当前接口还没有巡检记录。打开模型详情可发起质检。' : '没有匹配的模型，请调整筛选或在上游网关同步模型。';
  const content = [panel(checks ? '巡检记录' : '模型目录', items.length + (checks ? ' 条渠道' : ' 个模型组'), table(headers, rows, empty))];
  if (pages > 1) content.push(paging(page, pages, n => { state.groupPage = n; renderGroups(); }));
  $('#groups').replaceChildren(...content);
}

function compactControl(name, rule) {
  const enabled = rule && rule.scope !== 'off';
  const label = enabled ? rule.scope === 'gpt' ? '仅 GPT' : '全部对话' : '设置压缩';
  const limits = enabled && [rule.turns && fmt(rule.turns) + ' 轮', rule.tokens && fmt(rule.tokens) + ' Token'].filter(Boolean).join(' 或 ');
  const button = action(label, () => editCompact(name, rule), 'link');
  button.setAttribute('aria-label', name + ' · 上下文压缩 · ' + label);
  return stack(button, enabled ? (rule.mode === 'hybrid' ? '混合 · ' : '本地 · ') + limits : '');
}

function editCompact(name, rule) {
  const modal = $('#compact-modal');
  const scope = $('#compact-scope');
  const error = $('#compact-error');
  const form = $('#compact-form');
  const cancel = $('#compact-close');
  const submit = form.querySelector('[type=submit]');
  $('#compact-provider').textContent = name;
  error.textContent = '';
  scope.value = rule.scope;
  const mode = $('#compact-mode');
  mode.value = rule.mode ?? 'local';
  const fields = ['turns', 'tokens', 'keep'];
  for (const key of fields) $('#compact-' + key).value = rule[key];
  scope.onchange = mode.onchange = () => {
    const off = scope.value === 'off';
    const hybrid = !off && mode.value === 'hybrid';
    $('#compact-limits').hidden = off;
    $('#compact-note-title').textContent = hybrid ? '可能消耗上游额度' : '本地摘录 · 无额外模型费用';
    $('#compact-note-copy').textContent = hybrid
      ? '自动和主动压缩均可将旧对话摘录交给当前渠道。每次最多增加 1 次生成，相同前文可复用 15 分钟。失败或超时自动改用本地摘录。'
      : off ? '普通请求保留原始历史，客户端仍可主动要求本地压缩。'
        : '仅摘录早期对话的部分原文，可能遗漏细节。需要客户端发送完整历史。';
    error.textContent = '';
  };
  scope.onchange();
  cancel.onclick = () => modal.close();
  modal.oncancel = e => { if (submit.disabled) e.preventDefault(); };
  form.onsubmit = async e => {
    e.preventDefault();
    const compact = { ...rule, scope: scope.value, mode: scope.value === 'off' ? 'local' : mode.value };
    if (scope.value !== 'off') for (const key of fields) compact[key] = $('#compact-' + key).valueAsNumber;
    submit.disabled = cancel.disabled = true;
    try {
      await api('/admin/compaction', 'POST', { provider: name, compact });
      modal.close();
      toast(name + (compact.scope === 'off' ? ' 已关闭自动压缩' : ' 已保存压缩设置'));
      refresh();
    } catch (e) { error.textContent = e.message; }
    finally { submit.disabled = cancel.disabled = false; }
  };
  modal.showModal();
}

function editProvider(name = '', info = {}) {
  const dialog = $('#provider-modal');
  const fields = $('#provider-fields');
  const managed = !name || info.panel_managed;
  fields.hidden = !managed;
  $('#provider-name').value = name;
  $('#provider-name').disabled = !!name;
  $('#provider-address').value = info.base_url ?? '';
  const input = $('#provider-secret');
  const remove = $('#provider-remove');
  const buttons = [...dialog.querySelectorAll('button')];
  $('#provider-title').textContent = !name ? '添加上游网关' : managed ? '编辑上游网关' : name + ' · 上游密钥';
  $('#provider-url').textContent = !name ? '保存后自动同步模型。请使用可信的 HTTPS 地址，包含上游要求的版本路径。' :
    managed ? '更新地址或凭据时需要重新输入密钥。新凭据需重新验证。' : info.base_url;
  $('#provider-error').textContent = '';
  remove.hidden = !info.panel_managed && !info.has_api_key;
  remove.textContent = info.panel_managed ? '删除网关' : '清除';
  $('#provider-close').onclick = () => dialog.close();
  dialog.onclose = () => { input.value = ''; };
  dialog.oncancel = event => { if (remove.disabled) event.preventDefault(); };
  const save = async key => {
    for (const btn of buttons) btn.disabled = true;
    const submit = dialog.querySelector('[type=submit]');
    submit.textContent = key ? '保存并同步中…' : '移除中…';
    try {
      const result = managed ? await api('/admin/providers', 'POST', {
        name: name || $('#provider-name').value.trim(), base_url: $('#provider-address').value.trim(),
        key, action: !key ? 'delete' : name ? 'update' : 'create',
      }) : await api('/admin/provider-key', 'POST', { provider: name, key });
      dialog.close();
      toast(!key ? managed ? '已删除网关' : '已清除密钥' : result.provider?.error ? '已保存，同步失败 · ' + explain(result.provider.error)
        : managed ? '已保存网关 · 同步 ' + (result.provider?.count ?? 0) + ' 个模型' : '上游密钥已保存');
      refresh();
      health();
    } catch (error) { $('#provider-error').textContent = error.message; }
    finally {
      submit.textContent = '保存';
      for (const btn of buttons) btn.disabled = false;
    }
  };
  remove.onclick = async () => {
    if (await confirmAction(managed ? '删除网关' : '清除上游密钥', managed
      ? '移除 ' + name + ' 及其密钥，所有关联渠道会退出路由。历史用量保留。' : '清除 ' + name + ' 的密钥并暂停该网关？')) save('');
  };
  $('#provider-form').onsubmit = e => {
    e.preventDefault();
    if (managed && !name && !$('#provider-name').value.trim()) { $('#provider-error').textContent = '请输入网关名称'; return; }
    if (managed && !$('#provider-address').value.trim()) { $('#provider-error').textContent = '请输入上游 Base URL'; return; }
    if (!input.value.trim()) { $('#provider-error').textContent = '请输入上游密钥'; return; }
    if (!remove.disabled) save(input.value.trim());
  };
  dialog.showModal();
  (name ? input : $('#provider-name')).focus();
}

const toolLabels = { llmux_time: '当前时间', llmux_calculate: '基础计算', llmux_json: 'JSON 取值', llmux_find: '文本查找' };

function editTools(group) {
  const modal = $('#tools-modal');
  const form = $('#tools-form');
  const name = $('#tools-name');
  const base = $('#tools-base');
  const extra = $('#tools-client');
  const error = $('#tools-error');
  const submit = $('#tools-submit');
  $('#tools-title').textContent = group ? '编辑工具组' : '新建工具组';
  name.value = group?.name ?? 'tools/';
  name.disabled = !!group;
  const models = state.routes.models.filter(m => !m.tools && m.targets.some(t => t.category === 'language')).map(m => m.model).sort();
  base.replaceChildren(new Option('选择基础模型', ''), ...models.map(id => new Option(id, id)));
  base.value = group?.base ?? '';
  $('#tools-prompt').value = group?.prompt ?? '';
  $('#tools-force').checked = group?.force ?? false;
  extra.value = group?.client.length ? JSON.stringify(group.client, null, 2) : '';
  $('#tools-extra').open = !!extra.value;
  $('#tools-local').replaceChildren(...state.routes.local_tools.map(id => {
    const box = el('input');
    box.type = 'checkbox';
    box.value = id;
    box.checked = group?.server.includes(id) ?? false;
    const label = el('label', 'inline-choice', box, toolLabels[id] ?? id);
    label.title = id;
    return label;
  }));
  error.textContent = '';
  $('#tools-close').onclick = () => modal.close();
  modal.onclose = () => form.reset();
  form.onsubmit = async e => {
    e.preventDefault();
    let client;
    try { client = JSON.parse(extra.value.trim() || '[]'); }
    catch { error.textContent = '补充工具定义应为有效的 JSON 数组'; return; }
    const data = { action: 'save', name: name.value.trim(), base: base.value, prompt: $('#tools-prompt').value,
      force: $('#tools-force').checked, client,
      server: [...$$('#tools-local input:checked')].map(box => box.value) };
    if (group && !await confirmAction('保存工具组', '更改提示词、模型或工具后，旧质检结果将失效，需要重新质检才能路由。', '保存')) return;
    submit.disabled = true;
    try {
      await api('/admin/tool-groups', 'POST', data);
      modal.close();
      toast('工具组已保存，可在渠道详情中进行编程质检');
      await refresh();
    } catch (e) { error.textContent = e.message; }
    finally { submit.disabled = false; }
  };
  modal.showModal();
  (group ? base : name).focus();
}

function renderTools(data) {
  const head = el('div', 'section-title', stack('工具兼容', '为纯文本上游单独创建模型 ID，自动接收客户端提供的函数。'),
    action('新建工具组', () => editTools(), 'primary'));
  const cards = data.tool_groups.map(group => {
    const targets = data.models.find(m => m.model === group.name)?.targets ?? [];
    const view = action('查看渠道', () => {
      state.route = 'models';
      state.detail = group.name;
      state.groupPage = 1;
      history.replaceState(null, '', '#routes');
      if (!isChat()) {
        $('#route-type').value = 'chat';
        refresh();
      } else renderRoutes(data);
    });
    const remove = action('删除', async () => {
      if (!await confirmAction('删除工具组', '移除 ' + group.name + '，基础模型组仍保留。', '删除')) return;
      try {
        await api('/admin/tool-groups', 'POST', { action: 'delete', name: group.name });
        toast('工具组已删除');
        await refresh();
      } catch (e) { toast(e.message); }
    });
    const mode = data.kind.startsWith('chat') ? 'Chat' : 'Responses';
    const status = !targets.length ? '基础模型暂不可用' : !isChat() ? '仅支持对话' :
      mode + ' · ' + targets.filter(routable).length + ' / ' + targets.length + ' 可路由';
    return el('section', 'card', el('div', 'section-title',
      stack(el('code', 'tool-name', group.name), group.base + ' · ' + status),
      el('div', 'actions', view, action('编辑', () => editTools(group)), remove)),
    el('div', 'tool-summary', [group.force ? '首轮强制调用' : '自动选择', '客户端工具 · 自动读取',
      ...group.client.map(t => t.name), ...group.server.map(id => toolLabels[id] ?? id)].map(label => el('span', '', label))));
  });
  $('#tool-groups').replaceChildren(head, ...(cards.length ? cards : [
    el('section', 'card tool-empty', el('h2', '', '还没有工具组'),
      el('p', '', '选择基础模型，配置提示词和工具。保存后在「查看渠道」中完成编程首测。')),
  ]));
}

let checkTimer;
function renderRoutes(data) {
  if (isChat()) updateSetup(data);
  state.routes = data;
  batchStatus(data.batch);
  $('#batch-first').hidden = $('#batch-start').hidden = true;
  if (data.api_base) $('#base-url').textContent = data.api_base;
  const { models, providers } = data;
  const gateways = state.route === 'providers';
  const selector = $('#provider-filter');
  const current = selector.value;
  if (JSON.stringify(Object.keys(providers)) !== selector.dataset.values) {
    selector.dataset.values = JSON.stringify(Object.keys(providers));
    selector.replaceChildren(new Option('全部网关', ''), ...Object.keys(providers).map(n => new Option(n, n)));
    selector.value = Object.hasOwn(providers, current) ? current : '';
  }
  const available = models.filter(m => m.targets.some(routable));
  const native = available.filter(m => m.targets.some(t => t.eligible));
  const targets = models.flatMap(m => m.targets);
  const scope = isChat() ? models.filter(m => m.targets.some(t => t.category === 'language')) :
    models.filter(m => m.targets.some(t => t.category === data.kind));
  const number = (label, value, note) => el('div', 'summary-stat', el('span', '', label),
    el('div', '', el('strong', '', fmt(value)), el('small', '', note)));
  $('#route-summary').replaceChildren(
    number('可路由模型', available.length, '/ ' + scope.length + ' 个同类模型'),
    number('原生可用', native.length, '个模型'),
    number('仅转接可用', available.length - native.length, '个模型'),
    number('可用渠道', targets.filter(routable).length, '/ ' + targets.filter(t => isChat() ? t.coding : t.category === data.kind).length + ' 条'));
  $('#route-summary').hidden = state.route !== 'models' || Boolean(state.detail);
  for (const option of $('#route-type').options) {
    option.dataset.label ??= option.textContent;
    const count = data.available?.[option.value.replace('_stream', '')];
    const total = models.filter(m => m.targets.some(t => t.category === option.value)).length;
    if (count != null) option.textContent = option.dataset.label + ' · ' + count + (total ? '/' + total : '');
  }
  const checks = state.route === 'checks';
  const tools = state.route === 'tools';
  for (const b of $$('[data-route]')) b.setAttribute('aria-pressed', String(b.dataset.route === state.route));
  $('#discover').hidden = $('#reload-config').hidden = !gateways;
  $('#upstreams').hidden = !gateways;
  $('#tool-groups').hidden = !tools;
  if (tools) renderTools(data);
  $('#groups').hidden = $('#route-controls').hidden = gateways || tools;
  const rows = Object.entries(providers).map(([name, p]) => [
    stack(name, p.base_url), p.discover ? p.count ?? '未同步' : '手动配置',
    p.probe_ms == null ? '—' : stack(ms(p.probe_ms), p.error ? '上次成功' : p.tries > 1 ? '第 ' + p.tries + ' 次成功' : ''),
    stack(p.error ? explain(p.error) : p.synced_at ? '已同步' : '等待同步', time(p.synced_at) + (p.next_sync ? ' · 下次 ' + checkTime(p.next_sync) : '')),
    compactControl(name, p.compact),
    el('div', 'actions', p.discover && p.has_api_key ? action('同步', e => syncOne(e.currentTarget, name)) : '',
      p.key_managed ? action(p.panel_managed ? '编辑网关' : p.has_api_key ? '更换密钥' : '填写密钥', () => editProvider(name, p))
      : p.has_api_key ? badge('已配置', 'ok') : badge('缺少密钥', 'off')),
  ]);
  $('#upstreams').replaceChildren(el('div', 'section-title',
    stack('网关接入', '添加地址和密钥后自动同步，编程质检需单独发起。'), action('添加网关', () => editProvider(), 'primary')),
    panel('上游网关', rows.length + ' 个网关 · ' + models.length + ' 个模型组',
      table(['网关 / Base URL', '模型数', '直连耗时', '同步状态 / 最近成功', '上下文压缩', '管理'], rows, '点击「添加网关」接入第一个上游。')));
  const note = gateways ? (data.probe_minutes ? '约每 ' + data.probe_minutes + ' 分钟' : '同步时') +
    '从部署服务器直连上游读取模型列表。此处耗时不代表模型生成速度。同步失败会保留最近一次列表。'
    : checks ? '每天 08:00（' + data.check_timezone + '）启动编程质检。一键巡检只测可用性。业务故障立即复核，失败后每 5 小时复测。检测可能收费。'
      : data.require_coding ? (data.kind.startsWith('chat')
        ? '优先原生 Chat。标有「经 Responses」的渠道可自动转换对话和工具调用。此页检测针对原生 Chat。'
        : '优先原生 Responses。经 Chat 转接时需发送完整历史，收到完整回复后再返回。') +
        (data.monitor_verified ? '通过后默认每天 08:00（' + data.check_timezone + '）质检，首测当天跳过。' : '')
        : data.require_verified ? '仅使用质检通过的对话渠道。' : '未质检渠道也可参与路由。';
  $('#route-note').textContent = tools ? '工具组会将工具定义和对话历史转为文本发给上游。客户端执行项目操作，LLMux 仅执行已勾选的内置工具。' :
    !gateways && !checks && !isChat() ? '非对话接口不适用编程质检。图片、语音、转写和重排需在渠道设置中明确选择类型后开放。' :
    note + (!gateways && !checks ? ' 业务延迟从收到请求算到首次输出，含回退等待。无流量时不额外发请求。' : '');
  renderGroups();
  clearTimeout(checkTimer);
  const pending = data.batch?.running || data.daily_running || models.some(m => m.targets.some(t => t.coding?.checking));
  checkTimer = setTimeout(function poll() {
    if (state.tab !== 'routes' || !state.key) return;
    if (document.querySelector('dialog[open]') || document.hidden) { checkTimer = setTimeout(poll, 5000); return; }
    refresh();
  }, pending || state.detail ? 5000 : 30000);
}

const dialog = $('#modal');
function editKey(mode, key) {
  const deleting = mode === 'delete';
  const title = { create: '创建 API 密钥', rename: '编辑密钥与限额', delete: '删除密钥' }[mode];
  $('#modal-title').textContent = title;
  $('#modal-desc').textContent = deleting
    ? `确定删除「${key.name}」(${key.prefix}…)？使用该密钥的客户端将失去访问权限。此操作无法撤销。`
    : mode === 'create' ? '给密钥起一个便于识别的名称，用于区分客户端的调用量。' : key.prefix + '…';
  $('#modal-error').textContent = '';
  $('#name-field').hidden = deleting;
  $('#key-limits').hidden = $('#key-limits').disabled = deleting;
  $('#key-capture-field').hidden = deleting;
  $('#key-capture').checked = Boolean(key?.capture);
  for (const input of $$('[data-limit]')) input.value = key?.limits?.[input.dataset.limit] || '';
  $('#key-reveal').hidden = true;
  const input = $('#key-name');
  input.required = !deleting;
  input.value = key?.name ?? '';
  const submit = $('#submit-key');
  submit.hidden = false;
  submit.classList.toggle('destructive', deleting);
  submit.textContent = deleting ? '确认删除' : key ? '保存' : '创建';
  const close = $('#modal-close');
  close.textContent = '取消';
  dialog.showModal();
  if (!deleting) input.select();

  $('#key-form').onsubmit = async e => {
    e.preventDefault();
    if (submit.disabled || submit.hidden) return;
    const name = input.value.trim();
    const fields = [...$$('[data-limit]')];
    const limits = Object.fromEntries(fields.map(n => [n.dataset.limit, Number(n.value)]));
    const capture = $('#key-capture').checked;
    if (!deleting && !name) {
      $('#modal-error').textContent = '请输入密钥名称';
      return;
    }
    if (!deleting && fields.some(n => !n.validity.valid || Number(n.value) > Number.MAX_SAFE_INTEGER)) {
      $('#modal-error').textContent = '次数和 Token 请填非负整数，预算请填非负金额。';
      return;
    }
    submit.disabled = close.disabled = true;
    $('#modal-error').textContent = '';
    try {
      if (!key) {
        const created = await api('/admin/keys', 'POST', { name, limits, capture });
        $('#modal-title').textContent = '密钥已创建';
        $('#modal-desc').textContent = '完整密钥只显示一次，请立即复制并妥善保存。';
        $('#key-limits').hidden = $('#name-field').hidden = submit.hidden = true;
        $('#key-capture-field').hidden = true;
        $('#key-reveal').hidden = false;
        $('#modal-key').textContent = created.key;
        $('#modal-copy').replaceChildren(icon('copy'), '复制');
        $('#modal-copy').focus();
        close.textContent = '完成';
      } else {
        await api('/admin/keys/' + key.id, deleting ? 'DELETE' : 'PATCH', deleting ? undefined : { name, limits, capture });
        dialog.close();
        toast(deleting ? '密钥已删除' : '密钥与限额已保存');
      }
      refresh();
    } catch (err) { $('#modal-error').textContent = err.message; }
    finally { submit.disabled = close.disabled = false; }
  };
}

const alertPhases = { stream: '流中断', recovered: '已回退', failure: '请求失败' };
let alertTimer, alertEpoch = 0, lastAlert = null, alertRows;
function renderAlerts(data) {
  $('#alert-state').replaceChildren(badge(data.configured ? '已配置' : '未配置', data.configured ? 'ok' : 'off'));
  $('#alert-webhook').disabled = $('#alert-save').disabled = data.managed;
  $('#alert-webhook').placeholder = data.managed ? '由服务器环境变量配置' : '粘贴饭碗警告规则中的触发链接';
  $('#alert-test').disabled = !data.configured;
  $('#alert-remove').disabled = !data.configured || data.managed;
  $('#alert-delivery').textContent = data.delivered ? time(data.delivered.ts) +
    (data.delivered.ok ? ' · 饭碗警告已接受请求' : ' · 未能送达' + (data.delivered.status ? ' · HTTP ' + data.delivered.status : '')) : '';
  const signature = (data.recent[0]?.id ?? 0) + '/' + data.recent.length;
  if (signature === alertRows) return;
  alertRows = signature;
  const rows = data.recent.map(a => [time(a.ts), badge(alertPhases[a.phase] ?? '网关异常', a.phase === 'recovered' ? 'ok' : 'warn'),
    stack('HTTP ' + a.status, a.reason || '—'),
    el('div', 'row-id', el('code', '', a.requestId), copyId(a.requestId))]);
  $('#alert-list').replaceChildren(panel('最近告警', '最多 50 条 · 当前运行期间', table(['时间', '事件', '状态 / 原因', '请求 ID'], rows, '当前没有告警')));
}

function stopAlertPoll() {
  alertEpoch++;
  clearTimeout(alertTimer);
  lastAlert = null;
  alertRows = undefined;
}

function startAlertPoll() {
  stopAlertPoll();
  const epoch = alertEpoch;
  async function poll() {
    if (epoch !== alertEpoch || !state.key) return;
    if (!document.hidden) {
      try {
        const data = await api('/admin/alerts');
        if (epoch !== alertEpoch) return;
        const latest = data.recent[0];
        if (lastAlert && latest && latest.id > lastAlert) toast('网关告警 · ' + (alertPhases[latest.phase] ?? '请求异常') + ' · HTTP ' + latest.status);
        lastAlert = latest?.id ?? 1;
        if (state.tab === 'alerts') renderAlerts(data);
      } catch { /* The current view remains usable during a connection interruption. */ }
    }
    if (epoch === alertEpoch) alertTimer = setTimeout(poll, 5000);
  }
  void poll();
}

$('#alert-form').onsubmit = async e => {
  e.preventDefault();
  const field = $('#alert-webhook');
  if (!field.value.trim()) return toast('请先填写饭碗警告触发链接');
  try {
    renderAlerts(await api('/admin/alerts', 'PATCH', { webhook: field.value.trim() }));
    field.value = '';
    toast('触发链接已保存');
  } catch (error) { toast(error.message); }
};
$('#alert-remove').onclick = async () => {
  if (!await confirmAction('清除饭碗警告链接', '清除后停止向饭碗警告发送通知，面板告警继续记录。', '清除链接')) return;
  try { renderAlerts(await api('/admin/alerts', 'PATCH', { webhook: '' })); toast('触发链接已清除'); }
  catch (error) { toast(error.message); }
};
$('#alert-test').onclick = async e => {
  const button = e.currentTarget;
  if (!await confirmAction('发送测试告警', '会触发饭碗警告中配置的通知方式，可能产生通知费用。', '发送测试')) return;
  button.disabled = true;
  try { renderAlerts(await api('/admin/alerts', 'POST')); toast('饭碗警告已接受测试请求'); }
  catch (error) { toast(error.message); }
  finally { if (state.key && state.tab === 'alerts') refresh(); }
};

async function refresh() {
  const revision = ++state.revision;
  const filter = state.filter ? '&key_id=' + encodeURIComponent(state.filter.id) + '&page=' + state.page : '';
  const [path, render] = {
    stats: [`/admin/stats?days=${state.days}&calendar=1${filter}`, renderStats],
    keys: ['/admin/keys', renderKeys],
    logs: ['/admin/stats?logs=1&calendar=1&days=' + state.days + '&page=' + state.logPage + (state.logKey ? '&key_id=' + state.logKey.id : '') +
      '&result=' + $('#log-filter').value + '&q=' + encodeURIComponent($('#log-search').value.trim()), renderLogs],
    routes: ['/admin/models?kind=' + $('#route-type').value, renderRoutes],
    alerts: ['/admin/alerts', renderAlerts],
  }[state.tab];
  const view = $('#view-' + state.tab);
  // Reserve the layout without showing results for a different key or interval.
  view.setAttribute('aria-busy', 'true');
  $('#refresh').disabled = true;
  $('#load-error').textContent = '';
  try {
    const data = await api(path);
    if (revision === state.revision) {
      render(data);
      view.dataset.loaded = path;
      view.removeAttribute('aria-busy');
    }
  } catch (e) {
    if (revision === state.revision) {
      view.removeAttribute('aria-busy');
      $('#load-error').textContent = '加载失败，仍显示上次结果。' + e.message;
      if (state.tab === 'routes') {
        clearTimeout(checkTimer);
        checkTimer = setTimeout(() => { if (state.tab === 'routes' && state.key) refresh(); }, 10000);
      }
    }
  } finally {
    if (revision === state.revision) $('#refresh').disabled = false;
  }
}

function switchTab(tab) {
  state.tab = tab;
  $('#batch-first').hidden = $('#batch-start').hidden = true;
  for (const btn of $$('#tabs button')) {
    const selected = btn.dataset.tab === tab;
    btn.setAttribute('aria-current', selected ? 'page' : 'false');
    if (selected) $('#heading').textContent = btn.textContent;
    $('#view-' + btn.dataset.tab).hidden = !selected;
  }
  $('#range-seg').hidden = !['stats', 'logs'].includes(tab);
  $('#create').hidden = tab !== 'keys';
  $('#discover').hidden = $('#reload-config').hidden = tab !== 'routes' || state.route !== 'providers';
  history.replaceState(null, '', '#' + tab + (tab === 'routes' && state.route !== 'models' ? '/' + state.route : ''));
  refresh();
}

for (const node of $$('[data-icon]')) node.replaceWith(icon(node.dataset.icon));
for (const btn of $$('[data-tab]')) btn.onclick = () => {
  if (btn.dataset.tab === 'stats') state.filter = null;
  if (btn.dataset.tab === 'logs') state.logKey = null;
  switchTab(btn.dataset.tab);
};
for (const btn of $$('[data-days]')) btn.onclick = () => {
  state.days = Number(btn.dataset.days);
  state.logPage = 1;
  state.page = 1;
  for (const item of $$('[data-days]')) item.setAttribute('aria-pressed', String(item === btn));
  refresh();
};

$('#route-back').onclick = () => showGroup(null);
$('#clear-filter').onclick = () => filterKey(null);
for (const button of $$('[data-route]')) button.onclick = () => {
  state.route = button.dataset.route;
  history.replaceState(null, '', '#routes' + (state.route === 'models' ? '' : '/' + state.route));
  if (state.route === 'checks' && !isChat()) {
    $('#route-type').value = 'responses_stream';
    refresh();
  }
  state.detail = null;
  state.groupPage = 1;
  $('#query').value = '';
  $('#route-filter').value = 'all';
  if (state.routes) renderRoutes(state.routes);
};
$('#route-type').onchange = () => { state.groupPage = 1; refresh(); };
$('#provider-filter').onchange = $('#route-filter').onchange = () => { state.groupPage = 1; renderGroups(); };
$('#query').oninput = () => { state.groupPage = 1; renderGroups(); };
$('#discover').onclick = async () => {
  if (!await confirmAction('同步模型列表', '从已配置的网关读取模型列表并开放同步到的模型组？手动配置的同名分组会保留。')) return;
  $('#discover').disabled = true;
  try {
    const result = await api('/admin/discover', 'POST');
    const failures = Object.values(result.providers).filter(p => p.error).length;
    toast(failures ? `${failures} 个网关同步失败，已保留原列表` : `同步完成，共 ${result.models} 个模型组`);
    refresh();
    health();
  } catch (e) { toast(e.message); }
  finally { $('#discover').disabled = false; }
};

$('#login-form').onsubmit = e => {
  e.preventDefault();
  const key = $('#login-key').value.trim();
  if (key) login(key, $('#remember').checked);
  else $('#login-error').textContent = '请输入管理密钥';
};
$('#reveal').onclick = () => {
  const hide = $('#login-key').type === 'text';
  $('#login-key').type = hide ? 'password' : 'text';
  $('#reveal').replaceChildren(icon(hide ? 'eye' : 'hide'));
  $('#reveal').setAttribute('aria-label', hide ? '显示密钥' : '隐藏密钥');
};
$('#help').onclick = () => {
  $('#key-help').hidden = !$('#key-help').hidden;
  $('#help').setAttribute('aria-expanded', String(!$('#key-help').hidden));
};
$('#logout').onclick = () => showLogin();
$('#refresh').onclick = () => { refresh(); health(); };
$('#create').onclick = () => editKey('create');
$('#modal-close').onclick = () => dialog.close();
$('#modal-copy').onclick = () => copy($('#modal-key'), $('#modal-copy'));
dialog.oncancel = e => { if ($('#submit-key').disabled) e.preventDefault(); };
dialog.onclose = () => {
  $('#modal-key').textContent = '';
  $('#key-form').reset();
};
$('#reload-config').onclick = async () => {
  if (!await confirmAction('重载配置', '重新读取服务器配置并同步模型，保留相同网关和密钥的业务延迟。', '重载')) return;
  $('#reload-config').disabled = true;
  try {
    const data = await api('/admin/reload', 'POST');
    toast(`已重载配置，共 ${data.models} 个模型`);
    refresh();
    health();
  } catch (e) { toast(e.message); }
  finally { $('#reload-config').disabled = false; }
};
$('#base-url').textContent = location.origin + '/v1';
$('#endpoint').onclick = () => copy($('#base-url'));
$('#theme').onclick = () => {
  setTheme(document.documentElement.dataset.theme !== 'dark');
  localStorage.setItem('llmux_theme', document.documentElement.dataset.theme);
};
setTheme((localStorage.getItem('llmux_theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark');
health();
const saved = localStorage.getItem(storageKey);
const key = saved || sessionStorage.getItem(storageKey);
if (key) login(key, Boolean(saved));
else showLogin();
