// 側欄上層（點頂部的筆記本名稱進來）：所有筆記本，分雲端與只在這台；底部是登入的帳號。
// notebooks：{ list(), current(), describe(nb)（{ text, warn }）, open(id), openCloud(item), more(rect, id), openLocal(), localLabel, openDrive(), driveLabel }
// cloud：{ me()（{ email, member }，沒登入是 null）, list()（雲端清單，還沒讀到是 null）, message(), trash(), shares() }
const $ = selector => document.querySelector(selector);
const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };

export function setupLibrary({ notebooks, cloud, showPages, showMenu }) {
  const pane = $('#library-pane'), box = $('#library'), account = $('#account');

  function row({ name, status, warn, active, data, more }) {
    const node = el('div', undefined, 'lib-row' + (active ? ' active' : ''));
    node.tabIndex = 0;
    node.setAttribute('role', 'button');
    Object.assign(node.dataset, data);
    const text = el('span', undefined, 'lib-text');
    text.append(el('span', name, 'lib-name'), el('span', status, 'lib-status' + (warn ? ' warn' : '')));
    node.append(text);
    if (more) { const button = el('button', '⋯', 'row-btn'); button.dataset.act = 'more'; button.title = '更多'; button.setAttribute('aria-label', '更多動作'); node.append(button); }
    return node;
  }
  const head = text => el('div', text, 'lib-head');

  async function render() {
    renderAccount();
    if (pane.hidden) return;
    const list = await notebooks.list(), current = notebooks.current(), nodes = [];
    const mine = nb => { const { text, warn } = notebooks.describe(nb); return row({ name: nb.name, status: text, warn, active: nb.id === current, data: { notebook: nb.id }, more: true }); };
    const online = list.filter(nb => nb.cloud), local = list.filter(nb => !nb.cloud);
    const items = cloud.list(), opened = new Set(online.map(nb => nb.cloud.id));
    const others = (items ?? []).filter(item => !opened.has(item.id));
    if (cloud.me() || online.length) {
      nodes.push(head('雲端'), ...online.map(mine));
      for (const item of others) nodes.push(row({ name: item.name, status: '還沒下載到這台', data: { cloud: item.id } }));
      if (cloud.message()) nodes.push(el('p', cloud.message(), 'lib-muted'));
      else if (!online.length && !others.length) nodes.push(el('p', items ? '沒有筆記本' : '讀取中…', 'lib-muted'));
    }
    if (local.length) nodes.push(head('只在這台'), ...local.map(mine));
    nodes.push(el('button', notebooks.localLabel, 'lib-link lib-local'), el('button', notebooks.driveLabel, 'lib-link lib-drive'));
    // 同步狀態一直在變，清單常常重畫：內容一樣就不換，免得正要點的那一列被換掉
    const next = el('div');
    next.append(...nodes);
    if (next.innerHTML !== box.innerHTML) box.replaceChildren(...next.childNodes);
  }

  function renderAccount() {
    const me = cloud.me();
    account.hidden = !me;
    if (!me || account.dataset.email === me.email) return;
    account.dataset.email = me.email;
    const button = el('button', undefined, 'acct-btn'), text = el('span', undefined, 'acct-text');
    button.title = me.email;
    text.append(el('span', me.email, 'acct-email'));
    button.append(el('span', [...me.email][0].toUpperCase(), 'acct-avatar'), text);
    button.addEventListener('click', () => showMenu(button.getBoundingClientRect(), [
      { head: me.email },
      ...(me.member ? [{ label: '所有分享', run: cloud.shares }, { label: '垃圾桶', run: cloud.trash }] : []),
      { label: '隱私權政策', run: () => window.open('privacy.html', '_blank', 'noopener') },
      { sep: true },
      { label: '登出', run: () => location.assign('/cdn-cgi/access/logout') },
    ]));
    account.replaceChildren(button);
  }

  box.addEventListener('click', event => {
    const { target } = event;
    if (target.closest('.lib-local')) { notebooks.openLocal(); return; }
    if (target.closest('.lib-drive')) { notebooks.openDrive(); return; }
    const node = target.closest('.lib-row');
    if (!node) return;
    const { notebook, cloud: id } = node.dataset, more = target.closest('[data-act=more]')?.getBoundingClientRect();
    if (more) { notebooks.more(more, notebook); return; }
    (notebook ? notebooks.open(notebook) : notebooks.openCloud(cloud.list().find(item => item.id === id))).then(done => { if (done !== false) showPages(); });
  });
  box.addEventListener('keydown', event => {
    if ((event.key === 'Enter' || event.key === ' ') && event.target.classList.contains('lib-row')) { event.preventDefault(); event.target.click(); }
  });
  return { render };
}
