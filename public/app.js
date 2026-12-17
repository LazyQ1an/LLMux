const $ = selector => document.querySelector(selector);
const $$ = selector => document.querySelectorAll(selector);
const state = { tab: 'stats', days: 7, key: '', revision: 0, filter: null, page: 1, groupPage: 1 };
const storageKey = 'llmux_admin_key';

const paths = {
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
const time = ts => ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—';
const badge = (label, type) => el('span', 'badge ' + type, label);
let toastTimer;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.hidden = true, 2600);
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
  const res = await fetch(path, { method, headers, body: JSON.stringify(payload) });
  const data = await res.json();
  if (key !== state.key) throw new Error('登录状态已更改');
  if (res.status === 401) {
    showLogin('管理密钥无效或已失效，请重新输入。');
    throw new Error('管理密钥无效或已失效，请重新输入。');
  }
  if (!res.ok) throw new Error(data.error?.message ?? `HTTP ${res.status}`);
  return data;
}

function showLogin(message = '') {
  state.key = '';
  state.revision++;
  state.tab = 'stats';
  state.filter = state.routes = null;
  state.page = state.groupPage = 1;
  $('#route-type').value = 'chat';
  $('#key-filter').hidden = true;
  $('#filter-name').textContent = $('#filter-prefix').textContent = '';
  $('#query').value = '';
  localStorage.removeItem(storageKey);
  sessionStorage.removeItem(storageKey);
  $('#modal').close();
  $('#provider-modal').close();
  $('#login-form').reset();
  $('#login-key').type = 'password';
  $('#reveal').replaceChildren(icon('eye'));
  $('#reveal').setAttribute('aria-label', '显示密钥');
  $('#login-error').textContent = message;
  $('#login').hidden = false;
  $('#app').hidden = $('#tabs').hidden = $('#logout').hidden = true;
  for (const id of ['stat-cards', 'chart', 'by-model', 'by-key', 'view-keys', 'upstreams', 'groups', 'requests']) {
    $('#' + id).replaceChildren();
  }
  drawWaves();
}

async function login(key, remember) {
  const submit = $('#login-form button[type=submit]');
  submit.disabled = true;
  state.key = key;
  try {
    updateSetup(await api('/admin/models'));
    (remember ? localStorage : sessionStorage).setItem(storageKey, key);
    (remember ? sessionStorage : localStorage).removeItem(storageKey);
    $('#login-key').value = '';
    $('#login').hidden = true;
    $('#app').hidden = $('#tabs').hidden = $('#logout').hidden = false;
    const tab = location.hash.slice(1);
    switchTab(['keys', 'routes'].includes(tab) ? tab : 'stats');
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
    metric('activity', '请求总数', fmt(t.requests), `失败 ${fmt(t.errors)} 次`),
    metric('success', '成功率', rate, `成功 ${fmt(t.successes)} 次`),
    metric('layers', '总 Token', fmt(t.total_tokens), `输入 ${fmt(t.prompt_tokens)} · 输出 ${fmt(t.completion_tokens)}`),
    metric('clock', '平均延迟', t.requests ? fmt(t.avg_latency_ms) + ' ms' : '—', '含上游回退耗时'),
  );
  renderChart(data);
  $('#by-model').replaceChildren(table(['模型', '请求', '成功', 'Token', '平均延迟'],
    data.by_model.map(m => [el('code', '', m.model), fmt(m.requests), fmt(m.successes), fmt(m.total_tokens), fmt(m.avg_latency_ms) + ' ms'])));
  const selected = state.filter;
  $('#key-filter').hidden = !selected;
  $('#requests').hidden = !selected;
  $('#usage-heading').textContent = selected ? '最终渠道用量' : '密钥用量';
  if (selected) {
    $('#filter-name').textContent = selected.name;
    $('#filter-prefix').textContent = selected.prefix ? selected.prefix + '…' : selected.id;
    $('#by-key').replaceChildren(table(['渠道 / 模型', '请求', '成功', 'Token'],
      data.by_provider.map(p => [p.provider ? p.provider + ' / ' + p.upstream_model : '未转发',
        fmt(p.requests), fmt(p.successes), fmt(p.total_tokens)])));
    const { page, pages, rows } = data.recent;
    const list = table(['时间', '模型 / 接口', '实际上游', '结果', '尝试', '输入 / 输出', '总 Token', '延迟'],
      rows.map(r => [
        time(r.ts), stack(r.model, (r.endpoint ?? '—') + (r.stream ? ' · 流式' : '')),
        r.provider ? stack(r.provider, r.upstream_model) : '—',
        stack(badge((r.ok ? '成功 ' : '失败 ') + (r.status ?? ''), r.ok ? 'ok' : 'warn'), r.error ?? ''),
        r.attempts ?? '—', fmt(r.prompt_tokens) + ' / ' + fmt(r.completion_tokens), fmt(r.total_tokens), fmt(r.latency_ms) + ' ms',
      ]));
    $('#requests').replaceChildren(panel('请求明细', fmt(t.requests) + ' 条记录', list));
    if (pages > 1) $('#requests').append(paging(page, pages, n => { state.page = n; refresh(); }));
  } else {
    $('#requests').replaceChildren();
    $('#by-key').replaceChildren(table(['密钥名称', '请求', '成功', 'Token'],
      data.by_key.map(k => [
        k.key_id ? action(stack(k.key_name, k.prefix ? k.prefix + '…' : k.key_id),
          () => filterKey({ id: k.key_id, name: k.key_name, prefix: k.prefix }), 'link drill') : k.key_name,
        fmt(k.requests), fmt(k.successes), fmt(k.total_tokens),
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

function renderKeys({ keys }) {
  const rows = keys.map(k => [
    action(stack(k.name, k.prefix + '…'), () => filterKey(k), 'link drill'),
    k.disabled ? badge('已禁用', 'off') : badge('已启用', 'ok'),
    time(k.created_at), time(k.last_used_at),
    el('div', 'actions', action('查看用量', () => filterKey(k)), action('改名', () => editKey('rename', k)),
      action(k.disabled ? '启用' : '禁用', async e => {
        const button = e.currentTarget;
        button.disabled = true;
        try {
          await api('/admin/keys/' + k.id, 'PATCH', { disabled: !k.disabled });
          await refresh();
        } catch (err) { toast(err.message); }
        finally { button.disabled = false; }
      }), action('删除', () => editKey('delete', k), 'danger')),
  ]);
  $('#view-keys').replaceChildren(panel('访问密钥', `${keys.filter(k => !k.disabled).length} / ${keys.length} 已启用`,
    table(['名称 / 前缀', '状态', '创建时间', '最近使用', '操作'], rows, '还没有 API 密钥，点击“创建密钥”开始接入。')));
}

function updateSetup({ models, require_verified, require_coding, kind }) {
  const targets = models.flatMap(m => m.targets);
  const configured = targets.some(t => t.has_api_key);
  const available = targets.some(t => t.eligible);
  $('#setup').hidden = available;
  $('#setup-text').textContent = !configured ? '请在模型路由填写上游密钥并同步模型。' : require_verified || require_coding
    ? '当前' + (kind?.startsWith('responses') ? ' Responses' : '对话') + '视图尚无可用渠道，请检查对应接口的质检和启用状态。'
    : '请检查渠道状态。';
}

async function channelAction(button, target, op) {
  const kind = $('#route-type').value;
  const label = kind.startsWith('responses') ? 'Responses' : '对话';
  if (op === 'coding' && !confirm(`对 ${target.key} 的${label}接口做编程质检？最多 2 次请求，每次含约 3 万字符的合成代码，可能产生费用。不会发送你的对话。判定失败会隔离此接口。`)) return;
  if (op === 'sample_on' && !confirm(`为 ${target.key} 的${label}接口开启定时抽检？全站每 6 小时最多抽检一条渠道，每次最多 2 次长上下文请求，可能持续产生费用，可随时关闭。`)) return;
  if (op === 'check' && !confirm(`对 ${target.key} 发送最多 3 次独立的简短对话测试，可能产生上游费用。任一题不符会暂停该渠道，可重新质检。测试无法证明模型身份。继续吗？`)) return;
  if (op === 'reset' && !confirm(`已核实 ${target.key} 的模型映射并修正异常？清除隔离会将它设为未质检，向量请求及非严格模式的请求将可再次使用此渠道。`)) return;
  button.disabled = true;
  try {
    const result = await api('/admin/channel', 'POST', { key: target.key, action: op, kind });
    toast(op === 'coding' ? '已开始编程质检' : op.startsWith('sample_') ? result.sampling ? '已开启定时抽检' : '已关闭定时抽检' :
      op === 'check' ? result.reason : op === 'reset' ? '已重置为未质检' :
      result.disabled ? '已停用渠道' : result.status === 'blocked' ? '渠道仍处于隔离状态' : '已恢复渠道');
    if (state.tab === 'routes') await refresh();
  } catch (err) { toast(err.message); }
  finally { button.disabled = false; }
}

function targetRow(t) {
  const q = t.quality;
  const c = t.coding ?? {};
  const blocked = q.status === 'blocked' || c.status === 'blocked';
  const status = !t.has_api_key ? '缺少密钥' : q.disabled ? '已停用' : blocked ? '已隔离' :
    !t.eligible ? '待验证' : !t.ready ? '冷却中' : t.rank === 1 ? '首选' : '备用';
  const speed = t.latency_ms == null ? '待采样' : fmt(t.latency_ms) + ' ms';
  const actions = el('div', 'actions');
  const embedding = $('#route-type').value === 'embeddings';
  if (q.status === 'blocked' && (embedding || state.routes.require_coding)) {
    actions.append(action('重置', e => channelAction(e.currentTarget, t, 'reset')));
  } else if (t.has_api_key && !embedding) {
    if (!state.routes.require_coding) actions.append(action('基础', e => channelAction(e.currentTarget, t, 'check')));
    const test = action(c.checking ? '检查中' : c.status ? '复检' : '编程质检', e => channelAction(e.currentTarget, t, 'coding'));
    test.disabled = Boolean(c.checking);
    actions.append(test);
    if (c.status === 'passed' || c.sampling) {
      actions.append(action(c.sampling ? '停抽检' : '开抽检', e => channelAction(e.currentTarget, t, c.sampling ? 'sample_off' : 'sample_on')));
    }
  }
  actions.append(action(q.disabled ? '恢复' : '停用', e => channelAction(e.currentTarget, t, q.disabled ? 'enable' : 'disable')));
  const reason = q.status === 'blocked' ? q.reason : c.checking ? '编程质检中…' : c.reason ?? q.reason ??
    (embedding ? '无需对话质检' : '未质检');
  const checked = c.checked_at ?? q.checked_at;
  const detail = [c.sampling ? (blocked || q.disabled ? '抽检暂停' : '抽检已开') : '', checked ? time(checked) : '',
    c.error ? '最近检测未完成 · ' + c.error : ''].filter(Boolean).join(' · ');
  return [
    stack(t.provider, t.upstream_model), badge(status, status === '首选' ? 'warn' : t.eligible ? 'ok' : 'off'),
    speed, stack(reason, detail),
    stack(t.failures ? t.failures + ' 次失败' : time(t.last_ok_at), t.last_error ?? ''), actions,
  ];
}

function renderGroups() {
  if (!state.routes) return;
  const filter = $('#query').value.trim().toLowerCase();
  const matches = state.routes.models.filter(m =>
    m.model.toLowerCase().includes(filter) || m.targets.some(t => t.key.toLowerCase().includes(filter)));
  const pages = Math.max(1, Math.ceil(matches.length / 10));
  const page = state.groupPage = Math.min(state.groupPage, pages);
  const content = matches.slice((page - 1) * 10, page * 10).map(m => {
    const targets = [...m.targets].sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
    const method = targets.length === 1 ? '单一渠道' : m.strategy === 'fastest' ? '速度优先' : '按配置顺序';
    return panel(m.model, `${method} · ${targets.filter(t => t.eligible).length} / ${targets.length} 可选`,
      table(['网关 / 模型', '路由', '实测延迟', '质量检查', '最近成功 / 异常', '操作'], targets.map(targetRow)));
  });
  if (!content.length) content.push(el('div', 'empty card', filter ? '没有匹配的模型或网关' : '请同步上游模型，或在配置中添加模型分组。'));
  if (pages > 1) content.push(paging(page, pages, n => { state.groupPage = n; renderGroups(); }));
  $('#groups').replaceChildren(...content);
}

function editProvider(name, info) {
  const dialog = $('#provider-modal');
  const input = $('#provider-secret');
  const remove = $('#provider-remove');
  const buttons = [...dialog.querySelectorAll('button')];
  $('#provider-title').textContent = name + ' · 上游密钥';
  $('#provider-url').textContent = info.base_url;
  $('#provider-error').textContent = '';
  remove.hidden = !info.has_api_key;
  $('#provider-close').onclick = () => dialog.close();
  dialog.onclose = () => { input.value = ''; };
  dialog.oncancel = event => { if (remove.disabled) event.preventDefault(); };
  const save = async key => {
    for (const btn of buttons) btn.disabled = true;
    try {
      const result = await api('/admin/provider-key', 'POST', { provider: name, key });
      dialog.close();
      toast(!key ? '已清除密钥' : result.provider?.error ? '密钥已保存，模型同步失败，请核对配置' : '上游密钥已保存');
      refresh();
      health();
    } catch (error) { $('#provider-error').textContent = error.message; }
    finally { for (const btn of buttons) btn.disabled = false; }
  };
  remove.onclick = () => { if (confirm('清除 ' + name + ' 的密钥并暂停该网关？')) save(''); };
  $('#provider-form').onsubmit = e => {
    e.preventDefault();
    if (input.value.trim() && !remove.disabled) save(input.value.trim());
  };
  dialog.showModal();
  input.focus();
}

let checkTimer;
function renderRoutes(data) {
  updateSetup(data);
  state.routes = data;
  const { models, providers } = data;
  const rows = Object.entries(providers).map(([name, p]) => [
    el('code', '', name), el('code', '', p.base_url), p.key_managed
      ? action(p.has_api_key ? '更换密钥' : '填写密钥', () => editProvider(name, p))
      : p.has_api_key ? badge('已配置', 'ok') : badge('缺少密钥', 'off'),
    p.discover ? p.count ?? '未同步' : '手动配置', p.error ? p.error + ' · ' + time(p.synced_at) : time(p.synced_at),
  ]);
  $('#upstreams').replaceChildren(panel('上游网关', `${rows.length} 个网关 · ${models.length} 个模型组`,
    table(['网关', 'Base URL', 'API 密钥', '模型数', '最近同步'], rows, '请在配置文件的 providers 中添加上游服务。')));
  const note = data.require_coding ? '编程模式 · 对话和 Responses 分开验证。请先在右侧选择客户端使用的接口，再做编程质检。'
    : data.require_verified ? '仅使用质检通过的对话渠道。' : '未质检渠道也可参与路由。';
  $('#upstreams').append(el('p', 'muted route-note', note + '定时抽检默认关闭，隔离渠道不参与回退。'));
  renderGroups();
  clearTimeout(checkTimer);
  if (models.some(m => m.targets.some(t => t.coding?.checking))) {
    checkTimer = setTimeout(() => { if (state.tab === 'routes' && state.key) refresh(); }, 5000);
  }
}

const dialog = $('#modal');
function editKey(mode, key) {
  const deleting = mode === 'delete';
  const title = { create: '创建 API 密钥', rename: '重命名密钥', delete: '删除密钥' }[mode];
  $('#modal-title').textContent = title;
  $('#modal-desc').textContent = deleting
    ? `确定删除「${key.name}」(${key.prefix}…)？使用该密钥的客户端将失去访问权限。此操作无法撤销。`
    : mode === 'create' ? '给密钥起一个便于识别的名称，用于区分客户端的调用量。' : key.prefix + '…';
  $('#modal-error').textContent = '';
  $('#name-field').hidden = deleting;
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
    if (!deleting && !name) {
      $('#modal-error').textContent = '请输入密钥名称';
      return;
    }
    submit.disabled = close.disabled = true;
    $('#modal-error').textContent = '';
    try {
      if (!key) {
        const created = await api('/admin/keys', 'POST', { name });
        $('#modal-title').textContent = '密钥已创建';
        $('#modal-desc').textContent = '完整密钥只显示一次，请立即复制并妥善保存。';
        $('#name-field').hidden = submit.hidden = true;
        $('#key-reveal').hidden = false;
        $('#modal-key').textContent = created.key;
        $('#modal-copy').replaceChildren(icon('copy'), '复制');
        $('#modal-copy').focus();
        close.textContent = '完成';
      } else {
        await api('/admin/keys/' + key.id, deleting ? 'DELETE' : 'PATCH', deleting ? undefined : { name });
        dialog.close();
        toast(deleting ? '密钥已删除' : '名称已更新');
      }
      refresh();
    } catch (err) { $('#modal-error').textContent = err.message; }
    finally { submit.disabled = close.disabled = false; }
  };
}

async function refresh() {
  const revision = ++state.revision;
  const filter = state.filter ? '&key_id=' + encodeURIComponent(state.filter.id) + '&page=' + state.page : '';
  const [path, render] = {
    stats: [`/admin/stats?days=${state.days}&calendar=1${filter}`, renderStats],
    keys: ['/admin/keys', renderKeys],
    routes: ['/admin/models?kind=' + $('#route-type').value, renderRoutes],
  }[state.tab];
  const view = $('#view-' + state.tab);
  // Reserve the layout without showing results for a different key or interval.
  if (view.dataset.loaded !== path) view.style.visibility = 'hidden';
  $('#refresh').disabled = true;
  $('#load-error').textContent = '';
  try {
    const data = await api(path);
    if (revision === state.revision) {
      render(data);
      view.dataset.loaded = path;
      view.style.visibility = '';
    }
  } catch (e) {
    if (revision === state.revision) $('#load-error').textContent = '加载失败，请刷新重试。' + e.message;
  } finally {
    if (revision === state.revision) $('#refresh').disabled = false;
  }
}

function switchTab(tab) {
  state.tab = tab;
  for (const btn of $$('#tabs button')) {
    const selected = btn.dataset.tab === tab;
    btn.setAttribute('aria-current', selected ? 'page' : 'false');
    if (selected) $('#heading').textContent = btn.textContent;
    $('#view-' + btn.dataset.tab).hidden = !selected;
  }
  $('#range-seg').hidden = tab !== 'stats';
  $('#create').hidden = tab !== 'keys';
  $('#discover').hidden = $('#reload-config').hidden = tab !== 'routes';
  history.replaceState(null, '', '#' + tab);
  refresh();
}

for (const node of $$('[data-icon]')) node.replaceWith(icon(node.dataset.icon));
for (const btn of $$('[data-tab]')) btn.onclick = () => {
  if (btn.dataset.tab === 'stats') state.filter = null;
  switchTab(btn.dataset.tab);
};
for (const btn of $$('[data-days]')) btn.onclick = () => {
  state.days = Number(btn.dataset.days);
  state.page = 1;
  for (const item of $$('[data-days]')) item.setAttribute('aria-pressed', String(item === btn));
  refresh();
};

$('#clear-filter').onclick = () => filterKey(null);
$('#route-type').onchange = () => refresh();
$('#query').oninput = () => { state.groupPage = 1; renderGroups(); };
$('#discover').onclick = async () => {
  if (!confirm('从已配置的网关读取模型列表并开放同步到的模型组？手动配置的同名分组会保留。')) return;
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
