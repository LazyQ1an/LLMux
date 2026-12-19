const $ = selector => document.querySelector(selector);
const $$ = selector => document.querySelectorAll(selector);
const state = { tab: 'stats', days: 7, key: '', revision: 0, filter: null, page: 1, groupPage: 1, route: 'models', detail: null };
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
  $('#modal').close();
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
    const routing = await api('/admin/models?kind=responses_stream');
    if (routing.require_coding) $('#route-type').value = 'responses_stream';
    if (routing.api_base) $('#base-url').textContent = routing.api_base;
    updateSetup(routing.require_coding ? routing : await api('/admin/models'));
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
    metric('clock', '平均等待', t.avg_wait_ms != null ? ms(t.avg_wait_ms) : '—',
      t.measured ? fmt(t.measured) + ' 次成功输出 · 含回退等待' : '等待首次成功输出'),
  );
  const prices = data.pricing ?? {};
  const fx = prices.cny;
  $('#cost-info').hidden = !prices.count && !prices.error && !t.cost_usd && !t.unpriced;
  $('#cost-info').replaceChildren(icon('layers'), el('span', 'muted', '估算费用'), el('b', '', cost(t)),
    fx && cost(t) !== '未计价' ? el('span', '', '≈ ¥' + (t.cost_usd * fx).toFixed(4)) : '',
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

function renderKeys({ keys }) {
  const rows = keys.map(k => [
    action(stack(k.name, k.prefix + '…'), () => filterKey(k), 'link drill'),
    k.disabled ? badge('已禁用', 'off') : badge('已启用', 'ok'),
    stack(fmt(k.today?.requests) + (k.limits?.requests ? ' / ' + fmt(k.limits.requests) : '') + ' 次',
      fmt(k.today?.tokens) + (k.limits?.tokens ? ' / ' + fmt(k.limits.tokens) : '') + ' Token'),
    stack((k.today?.unpriced && !k.today?.usd ? '未计价' : usd(k.today?.usd ?? 0)) + (k.limits?.usd ? ' / ' + usd(k.limits.usd) : ''),
      k.today?.unpriced ? k.today.unpriced + ' 条未计价' : k.limits?.usd ? '每日预算' : '不限额'),
    time(k.last_used_at),
    el('div', 'actions', action('查看用量', () => filterKey(k)), action('编辑限额', () => editKey('rename', k)),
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
    table(['名称 / 前缀', '状态', '今日用量 / 上限', '今日估算 / 预算', '最近使用', '操作'], rows, '还没有 API 密钥，点击“创建密钥”开始接入。')));
}

const routable = t => t.eligible || t.via_responses;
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
  if (op === 'coding' && !await confirmAction('编程首测', name + '。最多 2 次请求，每次含约 3 万字符的合成代码，可能收费。首测当天不再质检。' + auto, '开始首测')) return;
  if (op === 'availability' && !await confirmAction('检测可用性', name + '。发送 1 次简短请求，可能收费。失败会暂停已开启巡检的合格渠道。检测成功可恢复连接故障，不能替代编程质检。', '立即检测')) return;
  if (op === 'book' && !await confirmAction('预约一次编程复检', name + '。' + daily + '首测当天跳过。最多 2 次合成代码请求，可能收费。' + auto, '预约复检')) return;
  if (op === 'sample_on' && !await confirmAction('开启定时巡检', name + '。' + daily + '每轮最多 2 次请求。业务故障立即检查可用性，失败后每 5 小时再发 1 次短请求。可能持续产生费用，可随时关闭。')) return;
  if (op === 'check' && !await confirmAction('开始基础质检', `对 ${target.key} 发送最多 3 次独立的简短对话测试，可能产生上游费用。任一题不符会暂停该渠道，可重新质检。测试无法证明模型身份。继续吗？`)) return;
  if (op === 'reset' && !await confirmAction('重置隔离', `已核实 ${target.key} 的模型映射并修正异常？清除隔离会将它设为未质检，向量请求及非严格模式的请求将可再次使用此渠道。`)) return;
  if (op === 'disable' && !await confirmAction('停用渠道', target.key + ' 将退出所有接口的路由和自动巡检。', '停用')) return;
  button.disabled = true;
  try {
    const result = await api('/admin/channel', 'POST', { key: target.key, action: op, kind });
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
  const status = !t.has_api_key ? '缺少密钥' : q.disabled ? '已停用' : t.via_responses ? '经 Responses' :
    t.paused_responses ? 'Responses 暂停' : c.paused ? '已暂停' : blocked ? '已隔离' :
    !t.eligible ? '待验证' : !t.ready ? '冷却中' : t.rank === 1 ? '首选' : '备用';
  const speed = speedInfo(t, true);
  const actions = el('div', 'actions');
  const embedding = $('#route-type').value === 'embeddings';
  if (q.inherited) {
    actions.append(el('small', 'muted', '请先恢复原模型渠道'));
  } else if (q.status === 'blocked' && (embedding || state.routes.require_coding || t.key.startsWith('@tools:'))) {
    actions.append(action('重置', e => channelAction(e.currentTarget, t, 'reset')));
  } else if (t.has_api_key && !embedding && !q.disabled) {
    if (!state.routes.require_coding && !t.key.startsWith('@tools:')) actions.append(action('基础', e => channelAction(e.currentTarget, t, 'check')));
    const test = (title, op) => {
      const button = action(title, e => channelAction(e.currentTarget, t, op));
      button.disabled = Boolean(c.checking || c.queued || state.routes.batch?.running);
      actions.append(button);
    };
    if (t.via_responses || t.paused_responses) actions.append(action('查看 Responses', () => {
      $('#route-type').value = 'responses_stream';
      refresh();
    }));
    test(c.queued ? '已排队' : c.probing ? '正在检测…' : t.via_responses || t.paused_responses ? '测原生 Chat' : '测可用性', 'availability');
    if (c.first_check) test('编程首测', 'coding');
    else if (!c.sampling) test(c.booked ? '取消预约' : '预约复检', c.booked ? 'unbook' : 'book');
    if (c.status === 'passed' || c.sampling || c.paused) {
      actions.append(action(c.sampling ? '停巡检' : '开巡检', e => channelAction(e.currentTarget, t, c.sampling ? 'sample_off' : 'sample_on')));
    }
  }
  if (!q.inherited) actions.append(action(q.disabled ? '恢复' : '停用', e => channelAction(e.currentTarget, t, q.disabled ? 'enable' : 'disable')));
  const stage = c.request_count === 2 ? '工具回传' : c.request_count === 1 ? '工具调用' : '质检';
  const reason = q.status === 'blocked' ? q.reason : c.checking && !c.probing ? '编程质检中…' :
    c.error ? '上次' + stage + '未完成 · ' + explain(c.error) : c.reason ?? q.reason ?? (embedding ? '无需对话质检' : '尚未验证此接口');
  const checked = c.attempted_at ?? c.checked_at ?? q.checked_at;
  const detail = [c.next_quality_at ? (c.booked ? '已预约 ' : '下次质检 ') + checkTime(c.next_quality_at) : '',
    !c.checking && !c.paused && c.error && c.status ? (c.status === 'passed' ? '保留上次通过' : '保留上次隔离') : '',
    !c.checking && c.request_count ? c.request_count + ' 次请求' : '',
    !c.checking && checked ? '上次 ' + checkTime(checked) : ''].filter(Boolean).join(' · ');
  return [
    stack(t.provider, t.upstream_model), badge(status, status === '首选' ? 'warn' : routable(t) ? 'ok' : 'off'),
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
  return t.paused_responses || c.paused || c.status === 'blocked' || t.quality.status === 'blocked' || t.last_error ||
    (c.error && c.status !== 'passed') || (c.availability?.error && c.availability.checked_at >= (c.checked_at ?? 0));
}
const ordered = m => [...m.targets].sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
function showGroup(name) {
  state.detail = name;
  renderGroups();
}

function updateBatchButton(items, inspect) {
  const kind = $('#route-type').value;
  if (state.tab !== 'routes' || state.route === 'providers' || kind === 'embeddings') {
    $('#batch-first').hidden = $('#batch-start').hidden = true;
    return;
  }
  const unique = new Map();
  for (const t of items) {
    if (t.has_api_key && !t.quality.disabled && t.quality.status !== 'blocked' && (!inspect || t.coding?.sampling)) {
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
    button.disabled = busy;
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
      ? '只测新渠道，每条最多 2 次请求，每次含约 3 万字符的合成代码。当天不重复质检。' +
        (state.routes.monitor_verified ? '通过后默认每天 08:00 质检并开启故障复测。' : '')
      : '仅检查可用性，每条 1 次短请求。失败会暂停已开启巡检的合格渠道，成功不能替代编程质检。') + '可能产生上游费用。' +
      '关闭页面后任务继续。' + (chosen.size < keys.length ? '疑似非对话模型默认未选。' : '');
    if (!await confirmAction(label, description, coding ? '开始首测' : '检测可用性', { keys, chosen, perChannel: coding ? 2 : 1 })) return;
    button.disabled = true;
    try {
      const job = await api('/admin/batch', 'POST', { kind, mode, keys: keys.filter(k => chosen.has(k)) });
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
  $('#query').hidden = Boolean(selected);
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
        stack(t.via_responses || t.paused_responses ? '原生 Chat 质检' : '质量检查', quality),
        stack(t.paused_responses ? 'Responses 可用性' : t.via_responses ? '原生 Chat 可用性' : '可用性',
          t.coding ? probeResult(t.paused_responses || t.coding) : '无需对话检测'), stack('最近成功 / 异常', last));
      return el('section', 'card channel', el('div', 'card-head', name, status), details,
        el('div', 'channel-foot', el('small', 'muted', rate
          ? '每百万 Token · 输入 ' + usd(rate.input) + ' / 输出 ' + usd(rate.output) +
            (rate.cache_read != null ? ' / 缓存读取 ' + usd(rate.cache_read) : '') + ' · ' + rate.source
          : '暂无匹配的参考价格'), buttons));
    });
    $('#groups').replaceChildren(el('div', 'group-title', el('h2', '', selected.model),
      el('span', 'muted', targets.filter(routable).length + ' / ' + targets.length + ' 可路由')), ...rows);
    return;
  }
  const query = $('#query').value.trim().toLowerCase();
  const mode = $('#route-filter').value;
  const matching = m => m.model.toLowerCase().includes(query) ? m.targets :
    m.targets.filter(t => t.key.toLowerCase().includes(query));
  const matches = state.routes.models.filter(m => matching(m).length);
  const items = checks ? matches.flatMap(m => matching(m)
    .filter(t => t.coding?.sampling || t.coding?.checking || t.coding?.booked || t.coding?.availability || issue(t) || t.coding?.attempted_at)
    .map(t => ({ m, t }))).sort((a, b) => Boolean(issue(b.t)) - Boolean(issue(a.t)))
    : matches.filter(m => {
      const valid = m.targets.some(routable);
      if (mode === 'ready') return valid;
      if (mode === 'issues') return m.targets.some(issue);
      if (mode === 'unverified') return !valid && m.targets.some(t => !t.coding?.status && !t.quality.disabled && !issue(t));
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
    return [action(m.model, () => showGroup(m.model), 'link model-link'),
      badge(eligible.length + ' / ' + m.targets.length + ' 可用', best ? 'ok' : 'off'),
      best ? best.provider : '—',
      best ? speedInfo(best) : '—',
      best?.via_responses ? '经 Responses' : count ? count + ' 条需检查' : best ? (eligible.length === 1 ? '单一渠道' : m.strategy === 'fastest' ? '速度优先' : '指定顺序') : '待验证',
      open(m.model)];
  });
  const headers = checks ? ['模型 / 网关', '状态', '编程质检', '可用性', '下次质检', '管理']
    : ['模型名称', '渠道', '当前首选', '业务延迟', '路由状态', '管理'];
  const empty = checks ? '当前接口还没有巡检记录。打开模型详情可发起质检。' : '没有匹配的模型，请调整筛选或在上游网关同步模型。';
  const content = [panel(checks ? '巡检记录' : '模型目录', items.length + (checks ? ' 条渠道' : ' 个模型组'), table(headers, rows, empty))];
  if (pages > 1) content.push(paging(page, pages, n => { state.groupPage = n; renderGroups(); }));
  $('#groups').replaceChildren(...content);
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
  const models = state.routes.models.filter(m => !m.tools).map(m => m.model).sort();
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
      if ($('#route-type').value === 'embeddings') {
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
    const status = !targets.length ? '基础模型暂不可用' : data.kind === 'embeddings' ? '仅支持对话' :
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
  updateSetup(data);
  state.routes = data;
  batchStatus(data.batch);
  $('#batch-first').hidden = $('#batch-start').hidden = true;
  if (data.api_base) $('#base-url').textContent = data.api_base;
  const { models, providers } = data;
  const gateways = state.route === 'providers';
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
    stack(p.error ? explain(p.error) : p.synced_at ? '已同步' : '等待同步', time(p.synced_at)),
    p.key_managed ? action(p.panel_managed ? '编辑网关' : p.has_api_key ? '更换密钥' : '填写密钥', () => editProvider(name, p))
      : p.has_api_key ? badge('已配置', 'ok') : badge('缺少密钥', 'off'),
  ]);
  $('#upstreams').replaceChildren(el('div', 'section-title',
    stack('网关接入', '添加地址和密钥后自动同步，编程质检需单独发起。'), action('添加网关', () => editProvider(), 'primary')),
    panel('上游网关', rows.length + ' 个网关 · ' + models.length + ' 个模型组',
      table(['网关 / Base URL', '模型数', '直连耗时', '同步状态 / 最近成功', '管理'], rows, '点击「添加网关」接入第一个上游。')));
  const note = gateways ? (data.probe_minutes ? '约每 ' + data.probe_minutes + ' 分钟' : '同步时') +
    '从部署服务器直连上游读取模型列表。此处耗时不代表模型生成速度。同步失败会保留最近一次列表。'
    : checks ? '每天 08:00（' + data.check_timezone + '）启动编程质检。一键巡检只测可用性。业务故障立即复核，失败后每 5 小时复测。检测可能收费。'
      : data.require_coding ? (data.kind.startsWith('chat')
        ? '优先原生 Chat。标有「经 Responses」的渠道可自动转换对话和工具调用。此页检测针对原生 Chat。'
        : '对话与 Responses 分开验证。上游接口通过编程质检后才可路由。') +
        (data.monitor_verified ? '通过后默认每天 08:00（' + data.check_timezone + '）质检，首测当天跳过。' : '')
        : data.require_verified ? '仅使用质检通过的对话渠道。' : '未质检渠道也可参与路由。';
  $('#route-note').textContent = tools ? '工具组会将工具定义和对话历史转为文本发给上游。客户端执行项目操作，LLMux 仅执行已勾选的内置工具。' :
    note + (!gateways && !checks ? ' 业务延迟从收到请求算到首次输出，含回退等待。无流量时不额外发请求。' : '');
  renderGroups();
  clearTimeout(checkTimer);
  const pending = data.batch?.running || data.daily_running || models.some(m => m.targets.some(t => t.coding?.checking));
  checkTimer = setTimeout(() => {
    if (state.tab === 'routes' && state.key) refresh();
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
        const created = await api('/admin/keys', 'POST', { name, limits });
        $('#modal-title').textContent = '密钥已创建';
        $('#modal-desc').textContent = '完整密钥只显示一次，请立即复制并妥善保存。';
        $('#key-limits').hidden = $('#name-field').hidden = submit.hidden = true;
        $('#key-reveal').hidden = false;
        $('#modal-key').textContent = created.key;
        $('#modal-copy').replaceChildren(icon('copy'), '复制');
        $('#modal-copy').focus();
        close.textContent = '完成';
      } else {
        await api('/admin/keys/' + key.id, deleting ? 'DELETE' : 'PATCH', deleting ? undefined : { name, limits });
        dialog.close();
        toast(deleting ? '密钥已删除' : '密钥与限额已保存');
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
  $('#batch-first').hidden = $('#batch-start').hidden = true;
  for (const btn of $$('#tabs button')) {
    const selected = btn.dataset.tab === tab;
    btn.setAttribute('aria-current', selected ? 'page' : 'false');
    if (selected) $('#heading').textContent = btn.textContent;
    $('#view-' + btn.dataset.tab).hidden = !selected;
  }
  $('#range-seg').hidden = tab !== 'stats';
  $('#create').hidden = tab !== 'keys';
  $('#discover').hidden = $('#reload-config').hidden = tab !== 'routes' || state.route !== 'providers';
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

$('#route-back').onclick = () => showGroup(null);
$('#clear-filter').onclick = () => filterKey(null);
for (const button of $$('[data-route]')) button.onclick = () => {
  state.route = button.dataset.route;
  state.detail = null;
  state.groupPage = 1;
  $('#query').value = '';
  $('#route-filter').value = 'all';
  if (state.routes) renderRoutes(state.routes);
};
$('#route-type').onchange = () => { state.groupPage = 1; refresh(); };
$('#route-filter').onchange = () => { state.groupPage = 1; renderGroups(); };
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
