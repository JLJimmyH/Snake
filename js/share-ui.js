// 分享一本雲端筆記本：給誰（email、可編輯／唯讀、到什麼時候）、連結與 QR code。還有「所有分享」與「垃圾桶」。
// 加進來的 email 由 worker/library.js 自動放進 Cloudflare Access 的登入名單，移除或到期就拿掉。
import { get, send } from './cloud-api.js';

const $ = selector => document.querySelector(selector);
const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
const ROLE = { editor: '可編輯', viewer: '唯讀' };
const DAYS = { 1: '1 天', 7: '7 天', 30: '30 天', '': '不限時間' };
const until = expires => expires ? new Date(expires).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) + ' 到期' : '不限時間';
export const linkTo = (id, page) => { const url = new URL(document.baseURI); url.hash = ''; url.search = new URLSearchParams({ n: id, ...(page ? { p: page } : {}) }); return url.href; };

export function setupShare({ qr, me, toast, onChanged, openCloud }) {
  const dialog = $('#share-dialog'), bodyBox = $('#share-body');
  const run = task => task().catch(error => toast(error.message));
  const show = (title, ...nodes) => {
    $('#share-heading').textContent = title;
    bodyBox.replaceChildren(...nodes);
    if (!dialog.open) dialog.showModal();
  };
  $('#share-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });

  function pick(options, value, label) {
    const select = el('select');
    for (const [key, text] of options) select.append(new Option(text, key, false, key === value));
    select.setAttribute('aria-label', label);
    return select;
  }
  const roleSelect = value => pick(Object.entries(ROLE), value, '權限');
  function person(email, note, role, onRole, onRemove) {
    const line = el('div', undefined, 'share-person'), who = el('div'), tools = el('span', undefined, 'share-tools');
    who.append(el('strong', email));
    if (note) who.append(el('small', note));
    if (onRole) { const select = roleSelect(role); select.addEventListener('change', () => run(() => onRole(select.value))); tools.append(select); }
    if (onRemove) { const button = el('button', '移除', 'chip'); button.addEventListener('click', () => run(onRemove)); tools.append(button); }
    line.append(who, tools);
    return line;
  }

  async function open(nb, page) {
    const { id } = nb.cloud, link = linkTo(id, page);
    const people = el('div', undefined, 'share-people'), form = el('form', undefined, 'share-invite');
    const code = el('div', undefined, 'share-qr'), copy = el('button', '複製連結', 'collab-primary');
    code.innerHTML = qr(link);
    code.setAttribute('role', 'img'); code.setAttribute('aria-label', '連結的 QR code');
    copy.addEventListener('click', () => run(async () => { await navigator.clipboard.writeText(link); toast('已複製連結'); }));
    const side = el('div', undefined, 'share-link');
    side.append(el('p', link, 'share-url'), copy);
    const linkBox = el('section', undefined, 'share-links');
    linkBox.append(code, side);
    const note = el('p', undefined, 'drive-muted');
    const draw = ({ guests, list }) => {
      note.textContent = !list.auto ? '新的 email 也要加進 Cloudflare Access 名單才能登入' : list.ok ? '' : '登入名單還沒更新成功，5 分鐘後會再試';
      people.replaceChildren(...guests.map(({ email, role, expires }) => person(email, until(expires), role,
        next => change('PUT', { email, role: next }), () => change('DELETE', { email }))));
      if (!guests.length) people.append(el('p', '沒有分享給其他人', 'drive-muted'));
    };
    const change = async (method, data) => { draw(await send(method, `notebooks/${id}/guests`, data)); onChanged(); };
    if (me().member) {
      const email = el('input'), role = roleSelect('editor'), days = pick([['1', DAYS[1]], ['7', DAYS[7]], ['30', DAYS[30]], ['', DAYS['']]], '7', '期限'), button = el('button', '加入', 'collab-primary');
      email.type = 'email'; email.required = true; email.placeholder = 'email'; email.autocomplete = 'email'; email.setAttribute('aria-label', 'email');
      form.append(email, role, days, button);
      form.addEventListener('submit', event => {
        event.preventDefault();
        run(async () => { button.disabled = true;
          try { await change('PUT', { email: email.value, role: role.value, days: days.value ? Number(days.value) : null }); toast(`已分享給 ${email.value}，把連結傳給對方就可以登入`); email.value = ''; }
          finally { button.disabled = false; } });
      });
      people.append(el('p', '讀取中…', 'drive-muted'));
      show(`分享「${nb.name}」`, form, people, note, linkBox);
      await run(async () => draw(await get(`notebooks/${id}/guests`)));
    } else show(`分享「${nb.name}」`, linkBox);
  }

  // 所有分享：每個人看得到哪幾本
  const all = () => run(async () => {
    const draw = rows => {
      const groups = Map.groupBy(rows, row => row.email), nodes = [];
      for (const [email, books] of groups) {
        nodes.push(el('h3', email));
        for (const { notebook, name, role, expires } of books) nodes.push(person(name, until(expires), role,
          async next => { await send('PUT', `notebooks/${notebook}/guests`, { email, role: next }); onChanged(); },
          async () => { await send('DELETE', `notebooks/${notebook}/guests`, { email }); onChanged(); draw(await get('shares')); }));
      }
      show('所有分享', ...(nodes.length ? nodes : [el('p', '沒有分享給其他人', 'drive-muted')]));
    };
    draw(await get('shares'));
  });

  const trash = () => run(async () => {
    const draw = rows => show('垃圾桶', ...(rows.length ? rows.map(item => {
      const line = person(item.name, `${new Date(item.deleted + 30 * 86400000).toLocaleDateString()} 清除`), button = el('button', '還原', 'chip');
      button.addEventListener('click', () => run(async () => { await send('POST', `notebooks/${item.id}/restore`); onChanged(); draw(await get('notebooks?deleted=1')); }));
      line.querySelector('.share-tools').append(button);
      return line;
    }) : [el('p', '沒有筆記本', 'drive-muted')]));
    draw(await get('notebooks?deleted=1'));
  });

  return { open, all, trash };
}
