import { db, uid, newNotebook, pagesOf, deletePages } from './db.js';
import { setupAppearance } from './appearance.js';
import { setupShortcuts } from './shortcuts.js';
import { setupInputMode } from './input-mode.js';
import { Board, FONTS } from './board.js';
import { Minimap } from './minimap.js';
import { cleanName } from './notebook-core.js';
import { setupNotebooks } from './notebook-ui.js';
import { setupAi, peekClipboard, readClipboard } from './ai-ui.js';
import { setupExport } from './export.js';
import { setupSearch } from './search.js';
import { setupMobile } from './mobile-ui.js';
import { htmlToMarkdown, htmlToText, fenceCode } from './markdown.js';
import { BUILD } from './build.js';
import { CLOUD } from './cloud-api.js';
import { mergeItems } from './tabs.js';

// index.html 跟 JS 不是同一版（瀏覽器快取了舊的 index.html，見 scripts/stamp.mjs）：
// 重新抓 index.html 再重新整理，每一版只試一次；在任何用到畫面元素的程式之前檢查
function staleHtml() {
  const html = document.querySelector('meta[name=build]')?.content;
  if (!html || html === BUILD) return false;
  try {
    if (sessionStorage.getItem('reloadFor') === BUILD) return false;
    sessionStorage.setItem('reloadFor', BUILD);
  } catch { return false; }
  fetch(location.href, { cache: 'reload' }).catch(() => {}).finally(() => location.reload());
  return true;
}
if (staleHtml()) throw new Error('index.html 是舊版，重新整理中');

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const isMobile = () => matchMedia('(max-width: 767px)').matches;

let notebookId = null;   // 每個分頁各自記住目前開著哪本
let notebooks = null;
let pages = [];          // 只有目前筆記本的頁面
let current = null;
let saveTimer = null;
let contentChanged = false;
let cloud = null;         // 雲端筆記本（js/cloud.js）；只有部署到 Cloudflare 的版本才有
let seeded = null;        // 這次載入才建立的教學筆記本（第一次打開這個網站）
let readOnly = false;     // 目前這本只能看（分享給我的唯讀筆記本，或雲端程式沒載入）
let ai = null;
let search = null;
let mobile = null;        // 手機版面（js/mobile-ui.js）
let contextReady = false; // Board 建構時就會通知，等工具列的元素都準備好再更新

const board = new Board($('#viewport'), {
  onChange: () => { contentChanged = true; cloud?.changed(); scheduleSave(); refreshNav(); search?.changed(); },
  onRemote: () => { refreshNav(); search?.changed(); },
  onLoad: () => search?.loaded(),
  onView: (v, silent) => {
    $('#zoom').textContent = Math.round(v.s * 100) + '%';
    refreshNav();
    search?.view(v);
    mobile?.view(v);
    if (!silent) scheduleSave();
  },
  onSelect: count => { $('#btn-del').disabled = !count; },
  onTool: t => setTool(t),
  onContext: () => { if (contextReady) refreshContext(); mobile?.update(); },
  onSelBox: () => mobile?.place(),
  onHold: at => mobile?.hold(at),
  onTwoFingerTap: () => { if ($('#btn-undo').disabled) return; board.undo(); toast('復原'); },
  onHistory: (canUndo, canRedo) => {
    $('#btn-undo').disabled = !canUndo;
    $('#btn-redo').disabled = !canRedo;
    mobile?.history(canUndo, canRedo);
  },
  // 最後一次調整的字級當新文字框的預設，記在這台裝置
  onTextSize: size => { try { localStorage.setItem('textSize', size); } catch { /* ignore */ } },
});
try {
  const size = Number(localStorage.getItem('textSize'));
  if (size > 0) board.style.text.size = size;
} catch { /* ignore */ }

// ---------- 儲存 ----------
function setSaveState(t) { $('#save-state').textContent = t; }

const SAVE_AFTER = 500, SAVE_EVERY = 1000, RETRY = 3000;
let dirtySince = 0;       // 最早一個還沒存的變更；一直打字不停也每 SAVE_EVERY 存一次
let saving = Promise.resolve();
let unfinished = 0;       // 還在排隊或寫到一半的內容。這時候離開網頁，寫到一半的會被瀏覽器丟掉，要重寫一次
let lastSave = 0, written = 0;  // 第幾次存檔、已經寫進去的是第幾次：排在後面的舊內容不能蓋掉新的
let failed = false;
// 這一頁上次跟資料庫一致時的內容。資料庫裡的 rev 不一樣＝別的分頁存過，要合併，不能直接蓋掉
let synced = { rev: undefined, items: [] };
let behind = false;       // 別的分頁存過，畫布還沒換上
const copyItems = items => items.map(item => ({ ...item }));

// 離開網頁的瞬間，IndexedDB 寫到一半的會被瀏覽器丟掉（iPhone 幾乎都來不及）。localStorage 是同步的，先留一份，
// 存好了就刪掉；沒存到的話下次打開時補進去。太大放不下就算了，還有原本的寫入
const STASH = 'snake-unsaved:', stashKey = STASH + uid();
let ownRevs = [];         // 這個分頁送出去的 rev：下次打開時分得出資料庫裡的是自己存的，還是別的分頁後來存的
function stash() {
  if (!current || readOnly || cloud?.active || !(contentChanged || unfinished)) return;
  try { localStorage.setItem(stashKey, JSON.stringify({ page: current, items: board.items, view: board.view, revs: [synced.rev ?? null, ...ownRevs] })); } catch { /* 放不下 */ }
}
async function restoreStash() {
  for (const key of Object.keys(localStorage).filter(name => name.startsWith(STASH))) {
    try {
      const left = JSON.parse(localStorage.getItem(key));
      if (await db.get('pages', left.page)) await db.update('docs', left.page, doc => {
        if (doc && JSON.stringify(doc.items) === JSON.stringify(left.items)) return undefined;
        const own = !doc || left.revs.includes(doc.rev ?? null);
        return { pageId: left.page, view: left.view, rev: uid(), pending: true, items: own ? left.items : mergeItems([], left.items, doc.items, uid).items };
      });
      localStorage.removeItem(key);
    } catch (error) { console.error(error); }
  }
}

function scheduleSave() {
  if (!current) return;
  setSaveState('編輯中…');
  dirtySince ||= performance.now();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(autoSave, Math.max(0, Math.min(SAVE_AFTER, dirtySince + SAVE_EVERY - performance.now())));
}

const autoSave = () => saveNow().catch(() => {});  // 失敗的提示在 saveFailed

// leaving：正在離開網頁，來不及先讀再寫，直接寫
function saveNow({ leaving = false } = {}) {
  clearTimeout(saveTimer);
  saveTimer = null;
  dirtySince = 0;
  if (!current) return saving;
  const job = { page: current, items: copyItems(board.items), view: { ...board.view }, changed: contentChanged || (leaving && unfinished > 0), order: ++lastSave };
  contentChanged = false;
  const result = leaving && !behind && !cloud?.active ? writePage(job, true) : saving.then(() => writePage(job));
  if (job.changed) { unfinished++; result.catch(() => {}).then(() => { unfinished--; }); }
  saving = result.catch(() => {});
  return result;
}

async function writePage({ page, items, view, changed, order }, leaving = false) {
  const rev = uid();
  if (changed) ownRevs = [...ownRevs, rev].slice(-20);
  if (leaving) written = order;
  else if (changed && order < written) return;
  try {
    if (cloud?.active) await db.put('docs', { pageId: page, items, view });
    // 只移動畫面：不碰內容，這個分頁的內容可能是舊的
    else if (!changed) await db.update('docs', page, doc => doc ? { ...doc, view } : { pageId: page, items, view });
    // pending：筆記本還沒記成有變更，下次打開這一頁時補記（見 openPage）
    else if (leaving) {
      await db.put('docs', { pageId: page, items, view, rev, pending: true });
      if (page === current) synced = { rev, items };
    } else {
      let merged = null;
      await db.update('docs', page, doc => {
        merged = doc && page === current && doc.rev !== synced.rev ? mergeItems(synced.items, items, doc.items, uid) : null;
        return { pageId: page, items: merged?.items ?? items, view, rev };
      });
      if (page === current) {
        behind = !!merged && JSON.stringify(merged.items) !== JSON.stringify(items);
        synced = { rev: behind ? null : rev, items };
        if (behind) catchUp();
        if (merged?.copies) toast('這個文字框在別的分頁也改過，兩份都留著');
      }
    }
  } catch (error) {
    if (page === current) { contentChanged ||= changed; saveFailed(error); }
    throw error;
  }
  if (changed && order === lastSave && !contentChanged) try { localStorage.removeItem(stashKey); } catch { /* ignore */ }
  if (failed) { failed = false; notebooks?.saveFailed(false); }
  setSaveState('已儲存');
  // 有改內容才標記「尚未存到 Drive」
  if (changed) await markChanged();
}

// 存不進去：講清楚，過一下再試；字還在畫面上
function saveFailed(error) {
  console.error(error);
  setSaveState('沒有存到');
  if (!failed) toast(`沒有存進這台裝置（${error?.name === 'QuotaExceededError' ? '空間不足' : error?.message || '未知的錯誤'}），請先複製文字`);
  failed = true;
  notebooks?.saveFailed(true);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(autoSave, RETRY);
}

// 別的分頁改了這本筆記本：等使用者停下來，再換上新的內容
const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('snake-note') : null;
let catchUpTimer = null;
function catchUp(delay = 150) {
  behind = true;
  clearTimeout(catchUpTimer);
  catchUpTimer = setTimeout(() => {
    if (!notebookId || cloud?.active) return;
    if (!idle()) { catchUp(1000); return; }
    refreshNotebook(notebookId).then(() => notebooks?.render()).catch(console.error);
  }, delay);
}
tabs?.addEventListener('message', event => { if (event.data?.notebook === notebookId && !cloud?.active) catchUp(); });
// 放在背景的分頁可能收不到通知：切回來時自己比對
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !current || cloud?.active) return;
  const page = current, doc = await db.get('docs', page);
  if (doc && page === current && doc.rev !== synced.rev) catchUp(0);
});

async function markChanged() {
  if (!notebookId) return;
  await db.update('notebooks', notebookId, nb => nb && { ...nb, changes: nb.changes + 1 });
  tabs?.postMessage({ notebook: notebookId });
  await cloud?.treeChanged();
  notebooks?.changed();
}

async function flush(options) {
  board.commitText();
  if (options?.leaving || document.hidden) stash();
  await persist(options);
}

// 存進 IndexedDB 但不結束正在編輯的文字框（背景自動同步用）
async function persist(options) {
  await (saveTimer || (options?.leaving && unfinished) ? saveNow(options) : saving);
}

document.addEventListener('visibilitychange', () => { if (document.hidden) flush().catch(() => {}); });
window.addEventListener('pagehide', () => { flush({ leaving: true }).catch(() => {}); });

// ---------- 頁面資料 ----------
const byId = id => pages.find(p => p.id === id);
const kids = pid => pages.filter(p => (p.parentId ?? null) === pid).sort((a, b) => a.order - b.order);
const savePage = p => db.put('pages', p);

// 整本的頁面，照側欄樹的順序
function treeOrder() {
  const out = [];
  const walk = pid => kids(pid).forEach(p => { out.push(p); walk(p.id); });
  walk(null);
  return out;
}

function descendants(id) {
  const out = [];
  const walk = pid => kids(pid).forEach(c => { out.push(c.id); walk(c.id); });
  walk(id);
  return out;
}

function ancestors(id) {
  const out = [];
  let p = byId(id);
  while (p?.parentId) {
    p = byId(p.parentId);
    if (p) out.unshift(p);
  }
  return out;
}

async function createPage(parentId, title = '') {
  const sibs = kids(parentId);
  const p = {
    id: uid(), notebookId, parentId, title,
    order: sibs.length ? sibs[sibs.length - 1].order + 1 : 0,
    open: true, created: Date.now(),
  };
  pages.push(p);
  await savePage(p);
  const parent = byId(parentId);
  if (parent && !parent.open) {
    parent.open = true;
    await savePage(parent);
  }
  return p;
}

async function seed() {
  const welcome = await createPage(null, '歡迎使用');
  const note = (x, y, fill, text, w = 168) => ({ id: uid(), type: 'text', card: true, x, y, w, size: 16, fill, text });
  const items = [
    note(0, 0, '#fff3b0', '# 歡迎使用\n這是一張便條', 352),
    note(0, 96, '#d6e8ff', '**待辦**\n- [x] 打開筆記\n- [ ] 新增便條'),
    note(184, 96, '#ffffff', '點兩下編輯\n按住拖曳\n兩指縮放'),
  ];
  await db.put('docs', { pageId: welcome.id, items, view: { x: 19, y: 16, s: 1 } });
  const work = await createPage(null, '工作');
  await createPage(work.id, '會議記錄');
  const study = await createPage(null, '學習');
  await createPage(study.id, '課堂筆記');
  return welcome;
}

async function openPage(id) {
  await flush();
  if (!byId(id)) return;
  await cloud?.leavePage();
  current = id;
  $('#page-title').readOnly = readOnly;
  const doc = await db.get('docs', id);
  board.load(doc);
  synced = { rev: doc?.rev, items: copyItems(board.items) };
  behind = false;
  setSaveState('');
  if (doc?.pending) {
    await markChanged();
    await db.update('docs', id, latest => { if (!latest) return undefined; const { pending, ...rest } = latest; return rest; });
  }
  await cloud?.openPage(id);
  if (readOnly) board.setReadOnly(true);
  db.update('notebooks', notebookId, nb => nb && { ...nb, lastPage: id });
  for (const a of ancestors(id)) {
    if (!a.open) {
      a.open = true;
      savePage(a);
    }
  }
  renderTree();
  renderHeader();
}

async function addPage(parentId) {
  if (readOnly) return;
  if (!byId(parentId)) parentId = null;
  const p = await createPage(parentId, '');
  markChanged();
  await openPage(p.id);
  closeSidebar();
  $('#page-title').focus();
}

async function renamePage(id) {
  const p = byId(id);
  if (!p) return;
  const t = prompt('頁面名稱', p.title);
  if (t === null) return;
  p.title = t.trim();
  await savePage(p);
  markChanged();
  renderTree();
  renderHeader();
}

// 選單打開之後，別人可能剛好刪掉或改了這一頁：動作當下用 ID 重新找
async function swapOrder(idA, idB) {
  const a = byId(idA), b = byId(idB);
  if (!a || !b) return;
  [a.order, b.order] = [b.order, a.order];
  await Promise.all([savePage(a), savePage(b)]);
  markChanged();
  renderTree();
}

async function movePage(id, parentId) {
  const p = byId(id);
  if (!p || (parentId !== null && !byId(parentId))) return;
  const sibs = kids(parentId).filter(x => x !== p);
  p.parentId = parentId;
  p.order = sibs.length ? sibs[sibs.length - 1].order + 1 : 0;
  await savePage(p);
  const parent = byId(parentId);
  if (parent && !parent.open) {
    parent.open = true;
    await savePage(parent);
  }
  markChanged();
  renderTree();
  renderHeader();
}

async function deletePage(id) {
  const p = byId(id);
  if (!p) return;
  const ids = [id, ...descendants(id)];
  const extra = ids.length > 1 ? `及底下 ${ids.length - 1} 個子頁面` : '';
  if (!confirm(`確定刪除「${p.title || '未命名'}」${extra}？`)) return;

  if (ids.includes(current)) {
    clearTimeout(saveTimer);
    saveTimer = null;
    current = null;
  }
  await deletePages(ids);
  pages = pages.filter(x => !ids.includes(x.id));
  const next = current ? null : kids(null)[0] ?? await createPage(null, '');
  await markChanged();

  if (next) {
    await openPage(next.id);
  } else {
    renderTree();
  }
}

// ---------- 側欄樹 ----------
function renderTree() {
  const tree = $('#tree');
  tree.replaceChildren();
  const walk = (pid, depth) => {
    for (const p of kids(pid)) {
      const n = kids(p.id).length;
      const row = document.createElement('div');
      row.className = 'row' + (p.id === current ? ' active' : '');
      row.dataset.id = p.id;
      row.style.paddingLeft = 4 + depth * 16 + 'px';
      row.innerHTML = `
        <button class="caret${n ? '' : ' empty'}${p.open ? ' open' : ''}" data-act="toggle">▶</button>
        <span class="pg-icon"><svg class="i" viewBox="0 0 24 24"><path d="M7 3h7l5 5v12a1 1 0 01-1 1H7a1 1 0 01-1-1V4a1 1 0 011-1z"/><path d="M14 3v5h5"/></svg></span>
        <span class="pg-title"></span>
        <button class="row-btn" data-act="add" title="新增子頁面">＋</button>
        <button class="row-btn" data-act="more" title="更多">⋯</button>`;
      row.querySelector('.pg-title').textContent = p.title || '未命名';
      // 其他人正在看哪一頁
      for (const person of notebooks?.peopleOn(p.id) ?? []) {
        const dot = Object.assign(document.createElement('span'), { className: 'pg-peer', title: person.name });
        dot.style.setProperty('--peer', person.color);
        row.querySelector('.pg-title').after(dot);
      }
      tree.append(row);
      if (n && p.open) walk(p.id, depth + 1);
    }
  };
  walk(null, 0);
  search?.pagesChanged();
}

function renderHeader() {
  const p = byId(current);
  if (!p) return;
  const input = $('#page-title');
  if (document.activeElement !== input) input.value = p.title;
  $('#crumbs').textContent = ancestors(current).map(a => a.title || '未命名').join(' / ');
  document.title = (p.title || '未命名') + ' - 筆記';
}

$('#tree').addEventListener('click', async e => {
  const row = e.target.closest('.row');
  if (!row) return;
  const id = row.dataset.id;
  if (!byId(id)) return;  // 剛被別人刪掉，畫面還沒更新
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'toggle') {
    const p = byId(id);
    p.open = !p.open;
    savePage(p);
    renderTree();
  } else if (act === 'add') {
    await addPage(id);
  } else if (act === 'more') {
    pageMenu(e.target.getBoundingClientRect(), id);
  } else {
    if (id !== current) await openPage(id);
    closeSidebar();
  }
});

$('#add-root').addEventListener('click', () => addPage(null));

$('#page-title').addEventListener('input', e => {
  const p = byId(current);
  if (!p) return;
  p.title = e.target.value;
  savePage(p);
  markChanged();
  renderTree();
  document.title = (p.title || '未命名') + ' - 筆記';
});
$('#page-title').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });

// ---------- 選單 ----------
function showMenu(rect, entries) {
  const m = $('#menu');
  m.replaceChildren();
  for (const en of entries) {
    if (en.head) {
      const d = document.createElement('div');
      d.className = 'menu-head';
      d.textContent = en.head;
      m.append(d);
      continue;
    }
    if (en.sep) {
      m.append(Object.assign(document.createElement('hr'), { className: 'menu-sep' }));
      continue;
    }
    const b = document.createElement('button');
    b.textContent = en.label;
    // hint：靠右的小字（例如筆記本的儲存狀態圖示）
    if (en.hint) b.append(Object.assign(document.createElement('span'), { className: 'menu-hint', textContent: en.hint }));
    b.disabled = !!en.disabled;
    if (en.danger) b.className = 'danger';
    b.addEventListener('click', () => { hideMenu(); en.run(); });
    m.append(b);
  }
  m.hidden = false;
  const left = Math.max(8, Math.min(rect.left, innerWidth - m.offsetWidth - 8));
  let top = rect.bottom + 4;
  if (top + m.offsetHeight > innerHeight - 8) top = Math.max(8, rect.top - m.offsetHeight - 4);
  m.style.left = left + 'px';
  m.style.top = top + 'px';
}

function hideMenu() { $('#menu').hidden = true; }

document.addEventListener('pointerdown', e => {
  if (!$('#menu').hidden && !e.target.closest('#menu')) hideMenu();
}, true);

function pageMenu(rect, id) {
  const p = byId(id);
  if (!p || readOnly) return;
  const sibs = kids(p.parentId ?? null);
  const i = sibs.indexOf(p);
  showMenu(rect, [
    { label: '新增子頁面', run: () => addPage(id) },
    { label: '重新命名', run: () => renamePage(id) },
    { label: '上移', disabled: i === 0, run: () => swapOrder(id, sibs[i - 1].id) },
    { label: '下移', disabled: i === sibs.length - 1, run: () => swapOrder(id, sibs[i + 1].id) },
    { label: '移動到…', run: () => moveMenu(rect, id) },
    { label: '刪除', danger: true, run: () => deletePage(id) },
  ]);
}

function moveMenu(rect, id) {
  if (!byId(id)) return;
  const banned = new Set([id, ...descendants(id)]);
  const entries = [
    { head: '移動到…' },
    { label: '（最上層）', disabled: !byId(id).parentId, run: () => movePage(id, null) },
  ];
  const walk = (pid, depth) => {
    for (const p of kids(pid)) {
      if (banned.has(p.id)) continue;
      entries.push({
        label: ' '.repeat(depth * 4) + (p.title || '未命名'),
        disabled: p.id === byId(id).parentId,
        run: () => movePage(id, p.id),
      });
      walk(p.id, depth + 1);
    }
  };
  walk(null, 0);
  showMenu(rect, entries);
}

// ---------- 側欄開關、分頁 ----------
function closeSidebar() { document.body.classList.remove('sb-open'); }

// 側欄兩層：上層是所有筆記本與共用頁面（js/library.js），點頂部的「筆記本名稱 ›」進去、點清單上的筆記本或 ‹ 回來；
// 下層是目前這本筆記本，分頁有頁面（頁面樹）／搜尋（整本筆記本）
function setLevel(library) {
  $('#sidebar').dataset.level = library ? 'library' : 'notebook';
  $('#library-pane').hidden = !library;
  $('#nb-button').setAttribute('aria-expanded', String(library));
  if (library) notebooks?.showLibrary();
}
// 換到目前這本筆記本的 name 分頁（也會離開上層）
function setTab(name) {
  setLevel(false);
  for (const key of ['pages', 'search']) {
    $(`#${key}-pane`).hidden = key !== name;
    $(`#tab-${key}`).setAttribute('aria-selected', String(key === name));
  }
  search?.tab(name);
}
$('#tab-pages').addEventListener('click', () => setTab('pages'));
$('#tab-search').addEventListener('click', () => { setTab('search'); $('#sp-input').focus(); });
$('#nb-button').addEventListener('click', () => setLevel(true));
$('#lib-back').addEventListener('click', () => setLevel(false));

$('#sb-toggle').addEventListener('click', () => {
  if (isMobile()) document.body.classList.toggle('sb-open');
  else document.body.classList.toggle('sb-collapsed');
});
$('#sb-close').addEventListener('click', closeSidebar);
$('#scrim').addEventListener('click', closeSidebar);

// ---------- 工具列 ----------
function setTool(t) {
  closeBrushPalettes();
  $('#brush-preview').hidden = true;
  board.setTool(t);
  $('#toolbar').dataset.tool = t;
  $$('.tool').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  mobile?.update();
}

$$('.tool').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));

// 工具列第一組按鈕依序對應 Esc、Q、W、E、R、T、Y…（隱藏的不算），提示文字與快捷鍵面板跟著更新
const TOOL_KEYS = ['Esc', 'Q', 'W', 'E', 'R', 'T', 'Y', 'U'];
function updateToolKeys() {
  const rows = [];
  $$('#toolbar .tb-group:first-child .tbtn').forEach(b => {
    const key = b.hidden ? null : TOOL_KEYS[rows.length / 2];
    b.dataset.key = key?.toLowerCase() ?? '';
    b.title = key ? `${b.dataset.name} (${key})` : b.dataset.name;
    if (!key) return;
    const dt = document.createElement('dt'), kbd = document.createElement('kbd'), dd = document.createElement('dd');
    kbd.textContent = key;
    dt.append(kbd);
    dd.textContent = b.dataset.name;
    rows.push(dt, dd);
  });
  $('#tool-keys').replaceChildren(...rows);
}

// 滑鼠模式不需要套索：選取工具在空白處拖曳就是框選
function onInputMode(mode) {
  $('.tool[data-tool=lasso]').hidden = mode === 'mouse';
  if (mode === 'mouse' && board.tool === 'lasso') setTool('select');
  updateToolKeys();
}

function closeBrushPalettes(restoreFocus = false) {
  for (const panel of $$('.brush-palette')) {
    if (panel.hidden) continue;
    panel.hidden = true;
    const toggle = $(`[aria-controls="${panel.id}"]`);
    toggle.setAttribute('aria-expanded', 'false');
    if (restoreFocus) toggle.focus();
  }
}

// 選取工具下選中筆跡時，筆／螢光筆的設定改的是那些筆跡，工具還是選取；不然改的是畫筆
const brushValue = group => board.strokeFormat(group.dataset.for) ?? board.style[group.dataset.for];

function setBrush(group, key, value, live = false) {
  const tool = group.dataset.for;
  if (board.strokeTargets(tool).length) board.setStrokeStyle(tool, key, value, live);
  else { board.style[tool][key] = value; syncBrush(group); }
}

function syncBrush(group) {
  const { color, width } = brushValue(group);
  group.querySelector('input[type=color]').value = color;
  group.querySelector('.palette-toggle').style.setProperty('--brush-color', color);
  group.querySelectorAll('.swatch').forEach(button => {
    const active = button.dataset.color === color;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  group.querySelector('input[type=range]').value = width;
  const box = group.querySelector('.width-input');
  if (document.activeElement !== box) box.value = width;  // 正在輸入時不要蓋掉
}

// 筆寬：滑桿和輸入框都是 0.5–100，取到小數第二位
const MIN_WIDTH = 0.5, MAX_WIDTH = 100;
const roundWidth = value => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, value)) * 100) / 100;

document.addEventListener('pointerdown', event => {
  if (!event.target.closest('.brush-palette, .palette-toggle')) closeBrushPalettes();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeBrushPalettes(true);
});
$('#toolbar').addEventListener('scroll', () => closeBrushPalettes());
window.addEventListener('resize', () => closeBrushPalettes());

function togglePalette(toggle) {
  $('#brush-preview').hidden = true;
  const panel = $('#' + toggle.getAttribute('aria-controls'));
  const opening = panel.hidden;
  closeBrushPalettes();
  if (!opening) return;
  const rect = toggle.getBoundingClientRect();
  panel.style.left = Math.max(8, Math.min(innerWidth - 248, rect.left)) + 'px';
  panel.style.top = Math.min(innerHeight - 168, rect.bottom + 8) + 'px';
  panel.hidden = false;
  toggle.setAttribute('aria-expanded', 'true');
}

$$('.opts').forEach(group => {
  const style = board.style[group.dataset.for];
  group.addEventListener('click', e => {
    const toggle = e.target.closest('.palette-toggle');
    const sw = e.target.closest('.swatch');
    const wb = e.target.closest('.wbtn');
    const md = e.target.closest('[data-mode]');
    if (toggle) {
      togglePalette(toggle);
    } else if (md) {
      style.mode = md.dataset.mode;
      group.querySelectorAll('[data-mode]').forEach(x => x.classList.toggle('on', x === md));
    } else if (sw) {
      setBrush(group, 'color', sw.dataset.color);
      closeBrushPalettes(true);
    } else if (wb) {
      // Eraser still uses size presets; drawing brushes use their sole slider.
      style.width = +wb.dataset.width;
      group.querySelectorAll('.wbtn').forEach(x => x.classList.toggle('active', x === wb));
    }
  });
});

for (const group of $$('.opts[data-for=pen], .opts[data-for=hl]')) {
  const color = group.querySelector('input[type=color]');
  const slider = group.querySelector('input[type=range]');
  const preview = $('#brush-preview');
  const showPreview = () => {
    closeBrushPalettes();
    const rect = slider.getBoundingClientRect();
    preview.style.left = Math.max(8, Math.min(innerWidth - 140, rect.left + rect.width / 2 - 66)) + 'px';
    preview.style.top = Math.min(innerHeight - 148, rect.bottom + 10) + 'px';
    const dot = preview.querySelector('.brush-dot'), style = brushValue(group);
    // 筆寬是畫布上的大小，預覽畫成目前縮放下實際看到的粗細
    dot.style.width = dot.style.height = style.width * board.view.s + 'px';
    // 預覽底色＝畫布底色，筆點顏色跟畫在畫布上一樣
    dot.style.backgroundColor = board.inkColor({ tool: group.dataset.for, color: style.color });
    dot.style.opacity = group.dataset.for === 'hl' ? '.5' : '1';
    preview.querySelector('.brush-caption').textContent = style.width + ' px';
    preview.hidden = false;
  };
  // 拖色盤、滑桿時 input 一直觸發；改選中筆跡時放開（change）才存成一步
  color.addEventListener('input', () => setBrush(group, 'color', color.value, true));
  color.addEventListener('change', () => setBrush(group, 'color', color.value));
  const box = group.querySelector('.width-input');
  const width = () => roundWidth(Number(slider.value));
  slider.addEventListener('input', () => {
    setBrush(group, 'width', width(), true);
    box.value = width();
    showPreview();
  });
  slider.addEventListener('change', () => setBrush(group, 'width', width()));
  slider.addEventListener('pointerdown', showPreview);
  slider.addEventListener('focus', showPreview);
  slider.addEventListener('blur', () => { preview.hidden = true; });
  slider.addEventListener('pointerup', () => { preview.hidden = true; });
  slider.addEventListener('pointercancel', () => { preview.hidden = true; });
  // 直接輸入大小（例如 2.71），Enter 或離開就套用；不是數字就還原
  box.addEventListener('focus', () => box.select());
  box.addEventListener('change', () => {
    const value = Number(box.value.trim());
    if (box.value.trim() && Number.isFinite(value)) setBrush(group, 'width', roundWidth(value));
    box.value = brushValue(group).width;
    slider.value = box.value;
  });
  box.addEventListener('keydown', e => {
    if (e.key === 'Enter') box.blur();
    else if (e.key === 'Escape') { box.value = brushValue(group).width; box.blur(); }
  });
}

$('#btn-image').addEventListener('click', () => $('#file').click());
// 便條：新增一張
$('#btn-note').addEventListener('click', () => { setTool('select'); board.addNote({ fill: board.items.findLast(it => it.card)?.fill }); });
$('#file').addEventListener('change', async e => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  setTool('select');
  for (const f of files) {
    try { await board.addImage(f); } catch (err) { toast(err.message); }
  }
});

// ---------- 文字格式、圖片：跟著選取的物件出現 ----------
const textGroup = $('.ctx[data-ctx=text]');
const imageGroup = $('.ctx[data-ctx=image]');
const sizeInput = textGroup.querySelector('.size-input');
for (const b of $$('.font-opt')) b.style.fontFamily = FONTS[b.dataset.font] ?? '';
contextReady = true;
refreshContext();

function refreshContext() {
  const format = board.textFormat();
  const types = board.selectedTypes();
  const images = !board.readOnly && (board.tool === 'select' || board.tool === 'lasso') && types.size === 1 && types.has('image');
  const strokes = ['pen', 'hl'].filter(t => board.strokeTargets(t).length);
  const align = !board.readOnly && board.sel.size >= 2;
  $('#toolbar').dataset.ctx = [format && 'text', images && 'image', align && 'align', ...strokes].filter(Boolean).join(' ');
  const { units, whole } = board.groupState();
  $('#btn-group').hidden = units < 2 || !!whole;
  $('#btn-ungroup').hidden = !whole;
  if (align) {
    const texts = [...board.sel].filter(id => board._item(id)?.type === 'text').length;
    $('#align-menu [data-align=hdist]').disabled = $('#align-menu [data-align=vdist]').disabled = board.sel.size < 3;
    $('#align-menu [data-align=samew]').disabled = texts < 2;
  } else if (!$('#align-menu').hidden) closeBrushPalettes();
  if (!format && !images && !strokes.length) closeBrushPalettes();
  for (const group of $$('.opts[data-for=pen], .opts[data-for=hl]')) syncBrush(group);
  if (format) {
    const press = (el, on) => el.setAttribute('aria-pressed', String(on));
    press(textGroup.querySelector('[data-fmt=bold]'), format.bold);
    press(textGroup.querySelector('[data-fmt=italic]'), format.italic);
    textGroup.querySelector('[aria-controls=text-palette]').style.setProperty('--brush-color', format.color ?? 'var(--text)');
    const size = Math.round(format.size * 10) / 10;
    for (const b of $$('.size-opt')) press(b, +b.dataset.size === size);
    sizeInput.value = size;
    for (const sw of $$('#text-palette .swatch')) press(sw, sw.dataset.color === (format.color ?? ''));
    if (format.color) $('#text-palette input[type=color]').value = format.color;
    // 框線與底色只給已經有的文字框（不記成新文字框的格式）
    const boxToggle = textGroup.querySelector('.box-toggle');
    boxToggle.hidden = !format.box;
    if (!format.box && !$('#box-menu').hidden) closeBrushPalettes();
    Object.assign(boxToggle.querySelector('.box-preview').style, {
      background: format.fill ?? 'transparent',
      border: format.border ? `2px ${format.borderStyle || 'solid'} ${format.border}` : '1.5px solid var(--muted)',
    });
    for (const key of ['border', 'fill']) {
      for (const sw of $$(`#box-menu [data-box=${key}] .swatch`)) press(sw, sw.dataset.color === (format[key] ?? ''));
      if (format[key]) $(`#box-menu input[data-box=${key}]`).value = format[key];
    }
    for (const b of $$('#box-menu [data-bw]')) press(b, !!format.border && +b.dataset.bw === format.borderW);
    for (const b of $$('#box-menu [data-bs]')) press(b, !!format.border && b.dataset.bs === format.borderStyle);
    for (const b of $$('.font-opt')) press(b, b.dataset.font === (format.font ?? ''));
    const font = $(`.font-opt[data-font="${format.font ?? ''}"]`) ?? $('.font-opt[data-font=""]');
    textGroup.querySelector('.font-name').textContent = font.textContent.split(' ')[0];
  }
  const crop = imageGroup.querySelector('[data-img=crop]');
  crop.disabled = board.sel.size !== 1;
  crop.setAttribute('aria-pressed', String(!!board.cropping));
  crop.classList.toggle('active', !!board.cropping);
}

// 按格式按鈕時不要把焦點從編輯中的文字框搶走（自訂顏色除外，見 Board._focusOut）
textGroup.addEventListener('pointerdown', e => { if (e.target.closest('button')) e.preventDefault(); });
textGroup.addEventListener('click', e => {
  const fmt = e.target.closest('[data-fmt]');
  const toggle = e.target.closest('.palette-toggle');
  const sw = e.target.closest('.swatch');
  const font = e.target.closest('.font-opt');
  const size = e.target.closest('.size-opt');
  const line = e.target.closest('.line-opt');
  const box = sw?.closest('[data-box]')?.dataset.box;
  if (toggle) togglePalette(toggle);
  else if (size) { board.setTextSize(+size.dataset.size); closeBrushPalettes(); }
  else if (fmt?.dataset.fmt === 'bigger' || fmt?.dataset.fmt === 'smaller') board.stepTextSize(fmt.dataset.fmt === 'bigger' ? 1 : -1);
  else if (fmt?.dataset.fmt === 'autow') board.setTextAutoWidth();
  else if (fmt) board.toggleMark(fmt.dataset.fmt);
  else if (box) board.setTextBox(box, sw.dataset.color); // 框線、底色常常一起改，色盤不關
  else if (sw) { board.setTextStyle('color', sw.dataset.color); closeBrushPalettes(); }
  else if (line) line.dataset.bw ? board.setTextBox('borderW', +line.dataset.bw) : board.setTextBox('borderStyle', line.dataset.bs);
  else if (font) { board.setTextStyle('font', font.dataset.font); closeBrushPalettes(); }
});
// 拖色盤時 input 會一直觸發，選定（change）才存，復原才不會一格一格
$('#text-palette input[type=color]').addEventListener('change', e => board.setTextStyle('color', e.target.value));
for (const input of $$('#box-menu input[type=color]')) input.addEventListener('change', () => board.setTextBox(input.dataset.box, input.value));
// 字級框：點了打開預設字級清單，也可以直接輸入數字按 Enter
sizeInput.addEventListener('focus', () => sizeInput.select());
sizeInput.addEventListener('click', () => {
  if (!$('#size-menu').hidden) return;
  togglePalette(sizeInput);
  sizeInput.select();
});
sizeInput.addEventListener('change', () => {
  const size = Number(sizeInput.value);
  if (size > 0) board.setTextSize(size);
  else refreshContext();
  closeBrushPalettes();
});

imageGroup.addEventListener('click', e => {
  const b = e.target.closest('[data-img]');
  if (b?.dataset.img === 'rotate') board.rotateImages(90);
  else if (b?.dataset.img === 'crop') board.cropping ? board.endCrop() : board.startCrop();
});

$('#btn-undo').addEventListener('click', () => board.undo());
$('#btn-redo').addEventListener('click', () => board.redo());
$('#btn-del').addEventListener('click', () => board.deleteSelected());

// ---------- 導覽：縮放、顯示全部、小地圖、回到內容 ----------
const minimap = new Minimap(board, $('#minimap canvas'));
let navFrame = 0;

// 視角或內容變了：下一個 frame 重畫小地圖，並判斷要不要提示「回到內容」
function refreshNav() {
  if (navFrame) return;
  navFrame = requestAnimationFrame(() => {
    navFrame = 0;
    minimap.draw();
    const lost = $('#back-to-content');
    lost.hidden = !board.items.length || board.hasVisibleContent();
    if (!lost.hidden) lost.style.top = $('#viewport').offsetTop + 12 + 'px';
  });
}

function setMinimap(open) {
  $('#minimap').hidden = !open;
  $('#btn-map').setAttribute('aria-pressed', String(open));
  try { localStorage.setItem('minimap', open ? '1' : '0'); } catch { /* ignore */ }
  refreshNav();
}

$('#zoom').addEventListener('click', () => board.zoomTo(1));
$('#zoom-in').addEventListener('click', () => board.zoomStep(1));
$('#zoom-out').addEventListener('click', () => board.zoomStep(-1));
$('#btn-fit').addEventListener('click', () => board.fitContent());
$('#back-to-content').addEventListener('click', () => board.fitContent());
// 拖曳物件、調整文字框寬度時吸附到其他物件
const snapButton = $('#btn-snap');
board.snap = localStorage.getItem('snake-snap') !== '0';
snapButton.setAttribute('aria-pressed', String(board.snap));
snapButton.addEventListener('click', () => {
  board.snap = !board.snap;
  localStorage.setItem('snake-snap', board.snap ? '1' : '0');
  snapButton.setAttribute('aria-pressed', String(board.snap));
  toast(board.snap ? '對齊吸附：開' : '對齊吸附：關');
});

// 對齊選單
$('.align-toggle').addEventListener('click', e => togglePalette(e.currentTarget));
$('#btn-group').addEventListener('click', () => board.groupSelected());
$('#btn-ungroup').addEventListener('click', () => board.ungroup());
$('#align-menu').addEventListener('click', e => {
  const b = e.target.closest('[data-align]');
  if (!b || b.disabled) return;
  board.alignSelected(b.dataset.align);
  closeBrushPalettes();
});

$('#btn-map').addEventListener('click', () => setMinimap($('#minimap').hidden));
// 停在導覽列上按 Ctrl+滾輪不要縮放整個網頁
$('#nav').addEventListener('wheel', e => e.preventDefault(), { passive: false });
// 圖片載入完成後小地圖才畫得出縮圖（load 不會冒泡，用 capture）
$('#viewport').addEventListener('load', refreshNav, true);
window.addEventListener('resize', refreshNav);

// ---------- 鍵盤 / 貼上 ----------
const shortcuts = setupShortcuts({ button: $('#btn-shortcuts'), panel: $('#shortcuts-panel') });
const typing = el => el && (el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');

// Esc 回到選取工具（編輯文字框時也算）。有色盤、面板或對話框開著時只關掉它們，交給各自的處理。
// 用 window capture 搶在那些處理之前，才看得到它們關掉前的狀態。
window.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || $('dialog[open], .brush-palette:not([hidden]), .popover:not([hidden])')) return;
  const a = document.activeElement;
  if (typing(a) && !a.classList.contains('text-body')) return;
  setTool('select');
}, true);

document.addEventListener('keydown', e => {
  if (typing(document.activeElement) || $('dialog[open]')) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? board.redo() : board.undo(); return; }
  if (mod && k === 'y') { e.preventDefault(); board.redo(); return; }
  if (mod && (k === 'b' || k === 'i') && board.textFormat()) { e.preventDefault(); board.toggleMark(k === 'b' ? 'bold' : 'italic'); return; }
  if (mod && k === 'g') { e.preventDefault(); e.shiftKey ? board.ungroup() : board.groupSelected(); return; }
  if (mod && k === 'v') plainPaste = e.shiftKey;  // 接著的 paste 事件看這個：Ctrl+Shift+V＝純文字貼上
  if (mod) return;
  if (e.key === 'Enter' && board.cropping) { e.preventDefault(); board.endCrop(); return; }
  if (e.shiftKey && e.code === 'Digit1') { board.fitContent(); return; }
  if (e.shiftKey && e.code === 'Digit0') { board.zoomTo(1); return; }
  if (k === 'm') { setMinimap($('#minimap').hidden); return; }
  // 手機排版沒有「?」按鈕，面板也就不開
  if (e.key === '?' && $('#btn-shortcuts').offsetParent) { shortcuts.toggle(); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') { board.deleteSelected(); return; }
  if (e.key === ' ') { e.preventDefault(); setSpacePan(true); return; }
  if (e.shiftKey || e.altKey) return;
  $$('#toolbar .tbtn[data-key]').find(b => b.dataset.key === k)?.click();
});

// 按住空白鍵時，左鍵拖曳＝移動畫布
function setSpacePan(on) {
  board.spacePan = on;
  $('#viewport').classList.toggle('space-pan', on);
}
document.addEventListener('keyup', e => {
  if (e.key !== ' ' || !board.spacePan) return;
  e.preventDefault(); // 不讓焦點所在的按鈕被空白鍵按下
  setSpacePan(false);
});
window.addEventListener('blur', () => setSpacePan(false));

let plainPaste = false;
document.addEventListener('paste', async e => {
  const plain = plainPaste;
  plainPaste = false;
  if (typing(document.activeElement) || board.readOnly || $('dialog[open]')) return;
  const clipboard = e.clipboardData;
  if (!clipboard) return;
  const files = [...clipboard.files].filter(file => file.type.startsWith('image/'));
  const text = clipboard.getData('text/plain');
  if (!files.length && !text) return;
  e.preventDefault();
  const position = board.pastePosition();
  // Ctrl+Shift+V 的 paste 事件只給純文字（可能是 markdown）；允許讀剪貼簿的話改讀完整內容，才能從 HTML 取文字
  if (plain) pasteContent((await peekClipboard()) ?? { files, text }, position, 'plain');
  else pasteContent({ files, text: editorCode(text, clipboard.getData('vscode-editor-data')) }, position, 'auto');
});

// 從 VS Code 複製的程式碼：剪貼簿裡有 vscode-editor-data（裡面有語言），包成 ``` 程式碼區塊
const EDITOR_LANG = { shellscript: 'sh', plaintext: '', markdown: null };
function editorCode(text, data) {
  let mode;
  try { mode = JSON.parse(data).mode; } catch { return text; }
  if (typeof mode !== 'string' || !text.trim()) return text;
  const lang = mode in EDITOR_LANG ? EDITOR_LANG[mode] : mode;
  return lang === null ? text : fenceCode(text, lang);
}

// 貼上剪貼簿的內容（Ctrl+V 和右鍵選單共用）。mode：
// auto＝貼上：圖片、複製的物件或 AI 回覆、文字，看剪貼簿裡有什麼；
// plain＝純文字貼上：一律變成一個沒有格式的文字框，複製的物件取文字框的文字，有 HTML 就從 HTML 取看得到的文字；
// format＝原始格式貼上：複製的物件照原樣，網頁、文件的粗體、標題、清單轉成 markdown；inplace＝原位貼上：複製的物件放回原本的位置
async function pasteContent({ files = [], text = '', html = '' }, position, mode = 'auto') {
  if (board.readOnly) return;
  setTool('select');
  if (mode === 'inplace') {
    if (!ai?.paste(text, position, { inPlace: true })) toast('剪貼簿裡沒有從筆記複製的物件');
    return;
  }
  if (mode === 'plain') {
    // 複製的物件只取文字框的文字，不是一整段 JSON
    const objects = ai?.objectText(text);
    const plain = objects ?? ((html && htmlToText(html)) || text);
    if (plain) board.addText(plain, position); else toast(objects === '' ? '複製的物件裡沒有文字' : '剪貼簿裡沒有文字');
    return;
  }
  // 原始格式：複製的物件照原樣（字級、顏色、框線都留著）；網頁、文件的格式轉成 markdown
  if (mode === 'format') {
    if (ai?.paste(text, position)) return;
    const formatted = html && htmlToMarkdown(html);
    if (formatted) { board.addText(formatted, position); return; }
  }
  if (files.length) {
    for (let i = 0; i < files.length; i++) {
      try { await board.addImage(files[i], { x: position.x + i * 24, y: position.y + i * 24 }); }
      catch (error) { toast(error.message); }
    }
  } else if (!text) toast('剪貼簿是空的');
  else if (!ai?.paste(text, position)) board.addText(text, position);
}

// 手機鍵盤彈出時 visualViewport 會變小：讓整個 app 貼齊可見範圍，再把游標捲進畫面
const vv = window.visualViewport;
if (vv) {
  const fit = () => {
    const root = document.documentElement.style;
    root.setProperty('--app-h', vv.height + 'px');
    root.setProperty('--app-top', vv.offsetTop + 'px');
    const keyboard = innerHeight - vv.height > 120;
    document.documentElement.toggleAttribute('data-keyboard', keyboard);  // 鍵盤開著：底部不用再避開 iPhone 的橫條
    board.rect = $('#viewport').getBoundingClientRect();
    if (!keyboard) board.fullHeight = board.rect.height;
    board.revealCaret();
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}

// iOS Safari 的整頁縮放手勢
document.addEventListener('gesturestart', e => e.preventDefault());

// ---------- 新版本提示 ----------
// 開著的分頁不會自己知道有新版：回到分頁、每 10 分鐘看一次 index.html 的 build 編號，不一樣就問要不要更新。
// 不自動重新整理，免得打字到一半被打斷；按更新會先存檔
const updateBar = $('#update-bar');
let updateDismissed = '';
async function checkUpdate() {
  if (document.hidden || !updateBar.hidden) return;
  try {
    const res = await fetch(location.pathname + '?check=' + Date.now(), { cache: 'no-store' });
    const latest = /<meta name="build" content="(\w+)"/.exec(await res.text())?.[1];
    if (latest && latest !== BUILD && latest !== updateDismissed) { updateBar.dataset.build = latest; updateBar.hidden = false; }
  } catch { /* 離線就算了 */ }
}
$('#update-later').addEventListener('click', () => { updateDismissed = updateBar.dataset.build; updateBar.hidden = true; });
$('#update-go').addEventListener('click', async () => {
  await flush();
  await fetch(location.pathname, { cache: 'reload' }).catch(() => {});
  location.reload();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(); });
setInterval(checkUpdate, 10 * 60 * 1000);
setTimeout(checkUpdate, 20000);

// ---------- toast ----------
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  // 每次重新 showPopover 才會疊在最新開啟的 <dialog> 上面
  if (t.showPopover) { if (t.matches(':popover-open')) t.hidePopover(); t.showPopover(); }
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
}

// ---------- 筆記本 ----------
async function createNotebook(name) {
  const id = uid();
  await db.put('notebooks', newNotebook(id, cleanName(name)), id);
  return id;
}

async function switchNotebook(id) {
  await flush();
  const nb = await db.get('notebooks', id);
  if (!nb) throw new Error('找不到這本筆記本');
  await cloud?.open(nb);
  setReadOnly(!!nb.cloud && (!cloud || nb.cloud.role !== 'editor'));
  notebookId = id;
  try { sessionStorage.setItem('notebook', id); } catch { /* ignore */ }
  db.put('meta', id, 'lastNotebook');
  current = null;
  pages = await pagesOf(id);
  if (!pages.length) { await createPage(null, ''); if (nb.cloud) await cloud?.treeChanged(); }
  await openPage(byId(nb.lastPage) ? nb.lastPage : kids(null)[0].id);
  notebooks?.render();
}

function setReadOnly(value) {
  readOnly = value;
  document.body.classList.toggle('nb-readonly', value);
  mobile?.update();
  $('#page-title').readOnly = value;
}

// 同步換掉內容後重新載入：畫布上的舊內容已被取代，丟掉，不能再存回去
async function reloadNotebook(id) {
  current = null;
  clearTimeout(saveTimer);
  saveTimer = null;
  board.commitText();
  contentChanged = false;
  await switchNotebook(id);
}

// 使用者沒在畫、沒在打字、也沒有還沒存進 IndexedDB 的變更：同步可以換掉內容
const idle = () => !saveTimer && !board.editing && !board.action && !board.pointers.size;

// 同步把別台裝置的變更合併進來之後：更新頁面樹；目前這頁有變就換上新內容，不動畫面位置與正在進行的手勢
async function refreshNotebook(id) {
  if (id !== notebookId) return;
  pages = await pagesOf(id);
  if (!current) { renderTree(); return; }
  if (!byId(current)) { await reloadNotebook(id); return; }
  // 雲端筆記本的內容由 js/cloud.js 直接換到畫布上，這裡只管檔案同步帶來的
  if (!cloud?.active) {
    const page = current, doc = await db.get('docs', page), items = doc?.items ?? [];
    if (page !== current) return;
    if (!idle()) { catchUp(1000); return; }  // 讀的時候又開始畫或打字
    // 舊的復原紀錄會把別處加的內容拿掉，一起清掉
    if (JSON.stringify(items) !== JSON.stringify(board.items)) { board.applyRemote(items); board.clearHistory(); }
    synced = { rev: doc?.rev, items: copyItems(items) };
    behind = false;
  }
  renderTree();
  renderHeader();
}

// 這個分頁上次開的 → 任何分頁最後開的 → 最早建立的；全新安裝則建立含教學的「我的筆記」
async function initialNotebook() {
  const list = await db.getAll('notebooks');
  let saved = null;
  try { saved = sessionStorage.getItem('notebook'); } catch { /* ignore */ }
  const last = await db.get('meta', 'lastNotebook');
  const found = [saved, last].find(id => list.some(nb => nb.id === id)) ?? list.sort((a, b) => a.created - b.created)[0]?.id;
  if (found) return found;
  seeded = notebookId = await createNotebook('我的筆記');
  await seed();
  return notebookId;
}

// ---------- init ----------
// 附加功能壞掉不能擋住筆記載入。例如剛更新時，瀏覽器快取（GitHub Pages 10 分鐘）可能給新舊混在一起的檔案
function optional(name, setup) {
  try {
    return setup();
  } catch (err) {
    console.error(err);
    toast(`${name}功能載入失敗，筆記不受影響；請重新整理頁面（${err.message}）`);
    return null;
  }
}

// 手機網路偶爾會漏抓一個檔案。失敗過的網址瀏覽器不一定會重抓，所以每次換一個網址
async function loadCloud() {
  for (let i = 0; ; i++) {
    try { return await import(new URL(`cloud-assets/cloud.js?v=${BUILD}${i ? '&retry=' + i : ''}`, document.baseURI)); }
    catch (error) {
      if (i === 2 || !navigator.onLine) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
    }
  }
}
const reloadSite = () => flush().then(() => location.reload(), () => {});  // 存不進去就不重新載入，提示在 saveFailed

async function init() {
  // 小地圖預設：桌機打開、手機收合；之後記住使用者的選擇
  let map = null;
  try { map = localStorage.getItem('minimap'); } catch { /* ignore */ }
  setMinimap(map ? map === '1' : !isMobile());
  optional('外觀設定', () => setupAppearance({ board, button: $('#btn-appearance'), panel: $('#appearance-panel'), onCanvas: refreshNav }));
  optional('輸入模式', () => setupInputMode({ board, panel: $('#appearance-panel'), onChange: onInputMode }));
  let share = null;
  ai = optional('AI', () => setupAi({ board, title: () => $('#page-title').value, toast, showMenu, pasteContent, share: ids => share?.open(ids) }));
  share = optional('分享', () => setupExport({ board, title: () => $('#page-title').value, toast, ai }));
  search = optional('搜尋', () => setupSearch({
    board, minimap, refreshNav, hideSidebar: closeSidebar, showTab: setTab, top: () => $('#viewport').offsetTop,
    showSidebar: () => isMobile() ? document.body.classList.add('sb-open') : document.body.classList.remove('sb-collapsed'),
    pages: () => treeOrder().map(p => ({
      id: p.id, title: p.title || '未命名', crumbs: ancestors(p.id).map(a => a.title || '未命名').join(' / '),
    })),
    currentPage: () => current,
    loadItems: async id => (await db.get('docs', id))?.items ?? [],
    openPage: id => { if (byId(id)) return openPage(id); },
  }));
  $('#find-button').addEventListener('click', () => search?.open());
  const opts = tool => $(`.opts[data-for=${tool}]`);
  mobile = optional('手機版面', () => setupMobile({ board, actions: {
    tool: setTool, toast, minimap: () => setMinimap($('#minimap').hidden),
    brush: tool => tool === 'eraser' ? board.style.eraser : brushValue(opts(tool)), setBrush: (tool, key, value, live) => setBrush(opts(tool), key, value, live),
    image: () => $('#btn-image').click(), find: () => search?.open(), exportPage: () => $('#export-button').click(), settings: () => $('#btn-appearance').click(),
    share: () => $('#share-button').hidden ? null : () => $('#share-button').click(),
    paste: async () => { try { await pasteContent(await readClipboard(), board.pastePosition(), 'format'); } catch { toast('瀏覽器不允許讀取剪貼簿'); } },
    noteColor: () => board.items.findLast(it => it.card)?.fill,
  } }));
  setTool('select');
  notebooks = optional('筆記本選單', () => setupNotebooks({
    current: () => notebookId, switchTo: switchNotebook, create: createNotebook, flush, persist, idle, refresh: refreshNotebook, reload: reloadNotebook, reloadSite, showMenu, toast,
    showTab: setTab, openPage: id => { if (byId(id)) return openPage(id); }, currentPage: () => current,
  }));
  if (CLOUD) {
    try {
      const { setupCloud } = await loadCloud();
      cloud = await setupCloud({
        board, onStatus: cloudStatus, onPeople: () => { notebooks?.renderPeople(); renderTree(); },
        onTree: id => refreshNotebook(id), onName: (id, name) => notebooks?.renamed(id, name),
      });
      notebooks?.cloudReady(cloud);
    } catch (error) {
      console.error(error);
      toast('雲端功能載入失敗，雲端筆記本先只能看：' + error.message);
      notebooks?.cloudFailed(error.message);
      // 回到這個 App、網路恢復時自己重新載入，不用人去關掉重開
      const again = () => { if (!document.hidden && idle()) reloadSite(); };
      window.addEventListener('online', again);
      document.addEventListener('visibilitychange', again);
    }
  }
  await restoreStash().catch(console.error);
  await switchNotebook(await initialNotebook());
  if (cloud) await notebooks?.startCloud(seeded);
  if (CLOUD) {
    // 離線也打得開；請瀏覽器不要在空間不足時清掉這個網站的資料
    navigator.serviceWorker?.register('sw.js').catch(error => console.warn('離線外殼沒有裝好', error));
    navigator.storage?.persist?.().catch(() => {});
  }
}

// 雲端筆記本的權限變了（改成唯讀、不再分享給我）：畫面跟著鎖住或打開
function cloudStatus() {
  const engine = cloud?.active;
  if (engine && readOnly === engine.editable) {
    setReadOnly(!engine.editable);
    board.setReadOnly(readOnly);
  }
  notebooks?.render();
}

init().catch(err => {
  console.error(err);
  toast('初始化失敗，筆記還存在這台裝置上，請重新整理頁面：' + err.message);
});
