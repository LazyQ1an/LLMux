// Loaded only on the isolated loopback preview origin.
const page = location.hash.slice(1);
window.addEventListener('hashchange', () => location.reload());
if (localStorage.getItem('llmux_admin_key') === 'preview') localStorage.removeItem('llmux_admin_key');
if (page !== 'login') sessionStorage.setItem('llmux_admin_key', 'preview');
else sessionStorage.removeItem('llmux_admin_key');

const changes = new EventSource('/events');
changes.onmessage = event => {
  if (event.data === 'style.css') {
    document.querySelector('link[rel=stylesheet]').href = '/ui/style.css?t=' + Date.now();
  } else location.reload();
};

document.addEventListener('DOMContentLoaded', () => {
  const banner = document.createElement('button');
  banner.textContent = '演示数据';
  banner.title = '切换登录页和概览';
  banner.style.cssText = 'min-height:26px;padding:0 7px;font:500 12px sans-serif;color:var(--accent);background:var(--tint);border:none';
  banner.onclick = () => {
    location.hash = document.querySelector('#login').hidden ? 'login' : 'stats';
  };
  document.querySelector('.brand').append(banner);
  document.addEventListener('click', e => {
    const tab = e.target.closest('[data-tab]')?.dataset.tab;
    if (tab) history.replaceState(null, '', '#' + tab);
    if (e.target.closest('#logout')) location.hash = 'login';
  });
  if (page === 'login') {
    document.querySelector('#login-key').placeholder = '仅输入演示值 preview';
  }
});
