import { db, uid, newNotebook, readNotebook, addNotebook, replaceNotebook, deleteNotebook, pagesOf } from './db.js';
import { packNotebook, unpackNotebook, readZip, toFile, fromFile, snapshot, sameSnapshot, fingerprint, remember, mergeNotebook, cleanName, fileName, nameFromFile } from './notebook-core.js';
import { CLOUD, get, send } from './cloud-api.js';
import { setupShare } from './share-ui.js';
import { setupLibrary } from './library.js';
import { DriveClient, GOOGLE_DRIVE_CLIENT_ID, loadGoogleIdentity } from './drive.js';
import { setupDriveSave, driveDirty } from './drive-save.js';
import { localSupported, createLocalSync, localDirty, handleOf, setHandle, dropHandle, pickSave, pickOpen, allowWrite } from './local-file.js';

const $ = selector => document.querySelector(selector);
const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
const byCreated = (a, b) => a.created - b.created;
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const clock = time => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const TROUBLE = ['paused', 'conflict', 'missing', 'error'];
const LIST_STALE = 15000;
const LIST_EVERY = 30000;

// 筆記本：側欄上層的清單（js/library.js）、頂列的同步狀態與「儲存位置」面板、新增、分享（js/share-ui.js）、匯入。
// 同一份程式有兩種版本：Cloudflare 的雲端版（CLOUD）有雲端筆記本（nb.cloud，見 js/cloud.js）；GitHub Pages 的公開版沒有後端，
// 可以存到使用者自己的 Google Drive（nb.drive，見 js/drive-save.js）。兩種都可以同步到電腦上的 zip 檔（nb.local，見 js/local-file.js）。
// persist：把畫布存進 IndexedDB 但不結束文字編輯（背景自動同步用）；flush：連編輯中的文字框一起存（使用者按下動作時用）
// idle：使用者現在沒在畫、沒在打字，可以換掉畫布內容；refresh：筆記本內容被同步換掉後，重新載入頁面樹與目前這頁
export function setupNotebooks({ current, switchTo, create, flush, persist, idle, refresh, reload, reloadSite, showMenu, toast, showTab, openPage, currentPage }) {
  const panel = $('#sync-dialog');
  const button = $('#sync-button');
  let busy = false;
  let shown = null;    // 上次畫出來的目前筆記本；點擊當下要同步判斷（檔案權限要在點擊當下問）
  let checked = null;  // 已經檢查過本機檔案的筆記本 id
  let lastCheck = 0;
  let cloud = null;    // js/cloud.js 的介面
  let me = null;       // { email, member }
  let items = null, listed = 0, listMessage = '';
  let share = null;
  let cloudError = '';  // js/cloud.js 沒載入的原因
  let failed = false;  // 存不進這台裝置（main.js 的 saveFailed）

  const local = createLocalSync({ current, flush: persist, pack: packFile, load: loadLocal, onState: () => render() });
  const drive = CLOUD ? null : setupDriveSave({
    current, flush, run, busy: () => busy, switchTo: async id => { await switchTo(id); showTab('pages'); }, reload, render: () => render(), toast,
    written: nb => { if (nb.local) local.schedule(0); }, dialog: $('#drive-dialog'), body: $('#drive-body'),
  });
  const unsaved = nb => localDirty(nb) || (!!drive && driveDirty(nb));
  const trouble = nb => !!nb.local && TROUBLE.includes(local.status(nb.id).state);
  const engineOf = nb => cloud?.active?.id === nb.id ? cloud.active : null;
  const library = setupLibrary({
    showMenu, showPages: () => showTab('pages'),
    notebooks: {
      list: async () => (await db.getAll('notebooks')).sort(byCreated),
      current, describe, open: id => id === current() ? Promise.resolve() : run(() => switchTo(id)).then(done => { cloud?.drain(); return done; }),
      openCloud: item => run(() => openCloud(item)),
      more: notebookMenu, openLocal, openDrive: drive ? drive.open : importDrive, driveLabel: drive ? '開啟 Google Drive…' : '從 Google Drive 匯入…',
      localLabel: localSupported ? '開啟本機檔案…' : '匯入 zip…',
    },
    cloud: { me: () => me, list: () => items, message: () => listMessage, trash: () => share.trash(), shares: () => share.all() },
  });

  async function render() {
    const id = current();
    const nb = id && await db.get('notebooks', id);
    if (!nb) return;
    shown = nb;
    $('#nb-name').textContent = nb.name;
    $('#nb-button').title = `${nb.name}：點一下看所有筆記本`;
    $('#lib-back').title = `回到「${nb.name}」`;
    $('#share-button').hidden = !nb.cloud || !share;
    renderPill(nb);
    if (panel.matches(':popover-open')) renderSync(nb);
    library.render();
    if (nb.id !== checked) {
      checked = nb.id;
      renderPeople();
      if (nb.local) local.check(nb.id);
    }
  }

  // 雲端筆記本的狀態：[說明, 頂列的字, 樣式]
  function cloudState(nb) {
    const engine = engineOf(nb);
    if (!engine) return [`雲端功能沒有載入，先只能看${cloudError ? `（${cloudError}）` : ''}`, '唯讀', 'warn'];
    const waiting = engine.dirty ? '，有變更還沒送出' : '';
    return {
      ready: engine.dirty ? ['同步中', '', 'busy'] : ['已同步', '', 'ok'],
      connecting: ['連線中' + waiting, '', 'busy'],
      offline: ['離線' + waiting, '離線', 'local'],
      signin: ['登入已過期' + waiting, '重新登入', 'warn'],
      missing: ['沒有權限，或已經刪除', '無法存取', 'warn'],
      error: [engine.message, '需要處理', 'warn'],
    }[engine.state];
  }

  // 頂列唯一的同步狀態：平常只有一朵雲；只在這台、離線、要處理時才有字
  function renderPill(nb) {
    const [label, text, tone] = failed ? ['沒有存進這台裝置', '沒存到', 'warn']
      : nb.cloud ? cloudState(nb)
      : trouble(nb) ? ['本機檔案需要處理', '需要處理', 'warn']
      : drive && nb.drive ? (driveDirty(nb) ? ['有變更還沒存到 Drive', '未儲存', 'local'] : ['已存到 Drive', '', 'ok'])
      : !nb.local ? ['只在這台', '只在這台', 'local']
      : local.status(nb.id).state === 'saving' || localDirty(nb) ? [`寫入「${nb.local.fileName}」中`, '', 'busy']
      : [`已存到「${nb.local.fileName}」`, '', 'ok'];
    button.setAttribute('aria-label', label);
    button.title = label;
    $('#sync-text').textContent = text;
    button.dataset.tone = tone;
    button.disabled = busy;
  }

  // 側欄清單上這本筆記本的狀態
  function describe(nb) {
    if (nb.cloud) {
      const item = items?.find(other => other.id === nb.cloud.id);
      if (engineOf(nb)) {
        const [text, , tone] = cloudState(nb);
        if (tone !== 'ok') return { text, warn: tone === 'warn' };
      } else if (items && !item && !nb.cloud.create) return { text: '沒有權限，或已經刪除', warn: true };
      const role = nb.cloud.role === 'editor' ? '' : '唯讀';
      return { text: [role, item?.guests ? `分享給 ${item.guests} 人` : ''].filter(Boolean).join('，') || '已同步', warn: false };
    }
    if (trouble(nb)) return { text: '本機檔案需要處理', warn: true };
    const places = [drive && nb.drive && 'Drive', nb.local?.fileName].filter(Boolean).join('、');
    return places ? { text: places + (unsaved(nb) ? '，有變更還沒存' : ''), warn: false } : { text: '沒有備份', warn: true };
  }

  async function run(task) {
    if (busy) { toast('上一個動作還在進行中'); return false; }
    busy = true; render();
    try { await task(); return true; } catch (error) { console.error(error); toast(error.message || '操作失敗，這台的筆記仍保留'); return false; }
    finally { busy = false; render(); }
  }

  // ---------- 雲端 ----------
  function cloudReady(handle) {
    cloud = handle;
    share = setupShare({ qr: cloud.qr, me: () => me ?? {}, toast, onChanged: () => readList(true) });
    $('#share-button').addEventListener('click', () => { if (shown?.cloud) share.open(shown, currentPage()); });
  }

  // 載入後：我是誰、雲端清單、網址指定的筆記本、補送別本沒送完的變更
  // seeded：這台第一次打開，剛建立的教學筆記本；還沒動過的話，雲端已經有筆記本就換成雲端的，沒有就把它放上雲端
  async function startCloud(seeded) {
    me = await db.get('meta', 'cloudMe') ?? null;
    render();
    const query = new URLSearchParams(location.search), wanted = query.get('n'), page = query.get('p');
    if (wanted) history.replaceState(null, '', location.pathname);
    await readList(true);
    if (wanted) {
      const mine = (await db.getAll('notebooks')).find(nb => nb.cloud?.id === wanted), item = items?.find(other => other.id === wanted);
      if (mine || item) await run(async () => { if (mine) await switchTo(mine.id); else await openCloud(item); if (page) await openPage(page); });
      else toast(items ? '沒有這本筆記本的權限' : listMessage);
    }
    const untouched = async () => { const nb = seeded && await db.get('notebooks', seeded); return !!nb && !nb.cloud && nb.changes === 0; };
    if (items && await untouched()) {
      if (current() === seeded && items.length) await run(() => openCloud(items[0]));
      if (current() !== seeded) { if (await untouched()) await deleteNotebook(seeded); library.render(); }
      else if (!items.length && me.member) await run(() => toCloud(seeded));
    }
    cloud.drain();
  }

  async function readList(force = false) {
    if (!cloud || (!force && Date.now() - listed < LIST_STALE)) return;
    listed = Date.now();
    try {
      [me, items] = await Promise.all([get('me'), get('notebooks')]);
      listMessage = '';
      db.put('meta', me, 'cloudMe');
      // 別人改過名稱或權限的，沒打開也跟著更新
      for (const nb of await db.getAll('notebooks')) {
        const item = nb.cloud && items.find(other => other.id === nb.cloud.id);
        if (item && (item.name !== nb.name || item.role !== nb.cloud.role) && !engineOf(nb)) await db.update('notebooks', nb.id, old => old && { ...old, name: item.name, cloud: { ...old.cloud, role: item.role } });
      }
    } catch (error) { listMessage = { offline: '離線', signin: '登入已過期' }[error.code] ?? error.message; }
    render();
  }

  async function openCloud(item) {
    const existing = (await db.getAll('notebooks')).find(nb => nb.cloud?.id === item.id);
    if (!existing) toast(`正在下載「${item.name}」`);
    await switchTo(existing?.id ?? await cloud.download(item));
    cloud.drain();  // 剛離開的那本可能還有沒送完的
  }

  const toCloud = async id => {
    await flush();
    if (id === current()) await cloud.close();
    await dropHandle(id);
    try { await cloud.upload(id); } finally { if (id === current()) await switchTo(id); }
    setTimeout(() => readList(true), 1500);
  };
  const upload = () => run(async () => {
    await toCloud(current());
    toast('已放上雲端');
  });

  // 名稱被別人改了
  async function renamed(id, name) {
    if (!name) return;
    const nb = await db.get('notebooks', id);
    if (!nb || nb.name === name) return;
    await db.update('notebooks', id, latest => latest && { ...latest, name });
    render();
  }

  // 登入過期：重新整理網頁，Access 會帶去登入再回來。內容都在這台，回來後自動補送
  const signIn = async () => { await flush(); await cloud.save(); location.reload(); };

  // 頂列：其他正開著這本的人
  const others = () => (cloud?.active?.people ?? []).filter(person => person.email !== me?.email);
  function renderPeople() {
    const box = $('#collab-presence'), people = others();
    box.hidden = !people.length;
    box.replaceChildren(...people.map(person => {
      const dot = el('span', [...person.name][0].toUpperCase(), 'presence-dot');
      dot.style.setProperty('--peer', person.color); dot.title = person.name;
      return dot;
    }), el('span', `${people.length} 人`, 'presence-count'));
  }
  const peopleOn = page => others().filter(person => Object.values(person.peers).includes(page));
  $('#collab-presence').addEventListener('click', async event => {
    const rect = event.currentTarget.getBoundingClientRect(), titles = new Map((await pagesOf(current())).map(p => [p.id, p.title || '未命名']));
    showMenu(rect, others().map(person => {
      const page = Object.values(person.peers).find(id => titles.has(id));
      return { label: person.name, hint: titles.get(page) ?? '', disabled: !page, run: () => openPage(page) };
    }));
  });

  // ---------- 本機內容 ↔ 檔案內容（檔案 ID，見 notebook-core 的 toFile／fromFile）----------
  async function readFile(id) {
    await persist();
    const nb = await db.get('notebooks', id);
    return { nb, content: toFile({ name: nb.name, ...await readNotebook(id) }, nb.fileIds), changes: nb.changes };
  }

  async function packFile(id) {
    const { content } = await readFile(id);
    return { blob: await packNotebook(content), base: snapshot(content) };
  }

  // 這台裝置上其他筆記本用掉的頁面與圖片 ID
  async function usedIds(mine = { pages: [], blobs: new Map() }) {
    const used = new Set([...await db.keys('pages'), ...await db.keys('blobs')]);
    for (const page of mine.pages) used.delete(page.id);
    for (const id of mine.blobs.keys()) used.delete(id);
    return used;
  }

  // 用檔案內容取代這台的筆記本。使用者正在畫或打字、或期間有新的編輯就放棄，回傳 null（稍後再試）
  async function adopt(nb, content) {
    if (!idle()) return null;
    const mine = await readNotebook(nb.id);
    const { content: next, ids } = fromFile(content, nb.fileIds, await usedIds(mine));
    // 展開狀態與畫面位置是各台裝置自己的
    const open = new Map(mine.pages.map(p => [p.id, p.open])), views = new Map(mine.docs.map(d => [d.pageId, d.view]));
    next.pages = next.pages.map(p => open.has(p.id) ? { ...p, open: open.get(p.id) } : p);
    next.docs = next.docs.map(d => views.has(d.pageId) ? { ...d, view: views.get(d.pageId) } : d);
    const record = { ...nb, name: content.name, fileIds: ids, changes: nb.changes + 1, lastPage: next.pages.some(p => p.id === nb.lastPage) ? nb.lastPage : null };
    if (!idle() || !await replaceNotebook(record, next, nb.changes)) return null;
    await refresh(nb.id);
    return record;
  }

  // 把本機檔案的內容合併進這台：這台沒有變更就直接用檔案的；兩邊都改過就以頁為單位合併，
  // 要有上次同步的快照 base，沒有就回傳 'conflict' 讓使用者選。
  // 回傳 { content（合併結果，檔案 ID）, changes, applied（這台的內容有沒有換）, conflicts }，或 'busy'、'conflict'
  async function mergeFile(id, theirs, base, takeTheirs) {
    const { nb, content: mine, changes } = await readFile(id);
    let content = theirs, conflicts = 0;
    if (!takeTheirs && localDirty(nb)) {
      if (!base) return 'conflict';
      ({ content, conflicts } = mergeNotebook(base, mine, theirs));
    }
    if (sameSnapshot(snapshot(content), snapshot(mine))) return { content, changes, applied: false, conflicts };
    const record = await adopt(nb, content);
    return record ? { content, changes: record.changes, applied: true, conflicts } : 'busy';
  }

  // 檔案內容 → 一本新的筆記本（保留檔案 ID，撞到這台其他筆記本的才換）
  async function addFromFile(theirs, link = {}) {
    const id = uid();
    const { content, ids } = fromFile(theirs, {}, await usedIds());
    await addNotebook(newNotebook(id, theirs.name, { fileIds: ids, ...link }), content);
    return id;
  }

  // 另存一份新筆記本：一本獨立的副本（新的頁面 ID），雲端筆記本的副本也放上雲端
  const duplicate = () => run(async () => {
    const nb = await db.get('notebooks', current());
    const name = prompt('副本名稱', `${nb.name} 副本 ${today()}`);
    if (name === null) return;
    const { content } = await readFile(nb.id);
    const id = await addFromFile({ ...content, name: cleanName(name) });
    if (nb.cloud && me?.member) { await toCloud(id); cloud.drain(); }
    toast(`已建立「${cleanName(name)}」`);
  });

  // ---------- 本機檔案 ----------
  // 同一個檔案只能對應一本筆記本
  async function linkedTo(handle, except = null) {
    for (const nb of await db.getAll('notebooks')) {
      if (!nb.local || nb.id === except) continue;
      const other = await handleOf(nb.id);
      if (other && await other.isSameEntry(handle)) return nb;
    }
    return null;
  }

  // 選擇（或重新選擇）要同步的檔案，馬上寫一次
  const linkLocal = () => {
    const nb = shown;
    run(async () => {
      const handle = await pickSave(fileName(nb.name));
      if (!handle) return;
      const other = await linkedTo(handle, nb.id);
      if (other) throw new Error(`「${other.name}」已經同步到這個檔案，請換一個檔名`);
      await setHandle(nb.id, handle);
      await db.update('notebooks', nb.id, latest => latest && { ...latest, local: { fileName: handle.name, lastModified: null, savedChanges: null, at: null } });
      await local.sync(nb.id, { force: true });
      if (local.status(nb.id).state === 'idle') toast(`已同步到「${handle.name}」，之後的變更會自動存進去`);
    });
  };

  const unlinkLocal = () => run(async () => {
    const id = current();
    await dropHandle(id);
    await db.update('notebooks', id, latest => latest && { ...latest, local: null });
    toast('已停止同步到本機檔案，檔案本身保留');
  });

  // 開啟本機的 zip：支援的瀏覽器會一直同步回這個檔案；不支援的只能匯入一份複本
  function openLocal() {
    if (!localSupported) { $('#nb-import').click(); return; }
    run(async () => {
      const handle = await pickOpen();
      if (!handle) return;
      const other = await linkedTo(handle);
      if (other) { await switchTo(other.id); return; }
      const file = await handle.getFile();
      const theirs = { ...await readZip(file), name: nameFromFile(file.name) };
      const id = await addFromFile(theirs, { local: { fileName: file.name, lastModified: file.lastModified, savedChanges: 0, at: Date.now(), base: snapshot(theirs) } });
      await setHandle(id, handle);
      await allowWrite(handle);
      await switchTo(id);
      toast(`已開啟「${nameFromFile(file.name)}」，之後的變更會自動存回這個檔案`);
    }).then(() => showTab('pages'));
  }

  // 本機檔案在別處被改過（例如雲端硬碟從另一台電腦同步過來）：合併進這台。
  // 回傳 'loaded'（檔案就是合併結果）、'write'（合併結果要寫回檔案）、'busy' 或 'conflict'
  async function loadLocal(nb, file, takeTheirs = false) {
    const theirs = await readZip(file);
    const base = snapshot(theirs), print = fingerprint(base), past = nb.local.past ?? [];
    // 檔案變回以前存過的舊版（例如雲端硬碟放回舊檔）：不自動蓋掉這台的新內容，讓使用者選
    if (!takeTheirs && past.includes(print) && nb.local.base && print !== fingerprint(nb.local.base)) return 'conflict';
    const mark = { lastModified: file.lastModified, base, at: Date.now(), past: remember(past, base) };
    const result = await mergeFile(nb.id, theirs, nb.local.base, takeTheirs);
    if (typeof result === 'string') return result;
    const clean = sameSnapshot(snapshot(result.content), base);
    await db.update('notebooks', nb.id, latest => latest?.local && { ...latest, local: { ...latest.local, ...mark, savedChanges: clean ? result.changes : latest.local.savedChanges } });
    if (result.conflicts) toast(`有 ${result.conflicts} 頁在兩邊都改過，檔案裡的版本存成「（衝突副本）」頁面`);
    else if (result.applied) toast(`已載入「${file.name}」的最新內容`);
    return clean ? 'loaded' : 'write';
  }

  const takeLocal = () => run(async () => {
    const nb = await db.get('notebooks', current());
    if (!confirm(`會用「${nb.local.fileName}」的內容取代這台裝置上的「${nb.name}」，這台還沒存進檔案的變更會消失。\n\n確定要載入嗎？`)) return;
    const handle = await handleOf(nb.id);
    if (await loadLocal(nb, await handle.getFile(), true) === 'busy') toast('正在編輯，請稍後再試');
    local.check(nb.id);
  });

  const exportZip = (id = current()) => run(async () => {
    await flush();
    const nb = await db.get('notebooks', id);
    const url = URL.createObjectURL(await packNotebook({ name: nb.name, ...await readNotebook(id) }));
    const link = el('a');
    link.href = url; link.download = fileName(nb.name).replace(/[\\/:*?"<>|]/g, '_');
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });

  $('#nb-import').addEventListener('change', event => {
    const [file] = event.target.files;
    event.target.value = '';
    if (!file) return;
    run(async () => {
      const content = await unpackNotebook(file);
      const id = uid();
      await addNotebook(newNotebook(id, nameFromFile(file.name)), content);
      await switchTo(id);
      toast(`已匯入「${nameFromFile(file.name)}」`);
    }).then(() => showTab('pages'));
  });

  // ---------- 從 Google Drive 匯入（雲端版：舊版網站存的筆記本，只讀）----------
  const driveDialog = $('#drive-dialog'), driveBody = $('#drive-body');
  $('#drive-close').addEventListener('click', () => driveDialog.close());
  async function importDrive() {
    const client = new DriveClient(GOOGLE_DRIVE_CLIENT_ID), connect = el('button', '連線 Google', 'collab-primary');
    connect.disabled = true;
    driveBody.replaceChildren(connect);
    driveDialog.showModal();
    // 先載入 Google 的程式，點擊時才能馬上開登入視窗
    try { await loadGoogleIdentity(); connect.disabled = false; } catch (error) { driveBody.replaceChildren(el('p', error.message, 'drive-muted')); }
    connect.addEventListener('click', async () => {
      try {
        await client.connect();
        driveBody.replaceChildren(el('p', '讀取中…', 'drive-muted'));
        listDrive(client, await client.list({ everything: true }));
      } catch (error) { toast(error.message); }
    });
  }
  function listDrive(client, files) {
    if (!files.length) { driveBody.replaceChildren(el('p', '沒有筆記本', 'drive-muted')); return; }
    driveBody.replaceChildren(...files.map(file => {
      const line = el('div', undefined, 'share-person'), who = el('div'), take = el('button', '匯入', 'chip');
      who.append(el('strong', nameFromFile(file.name)), el('small', [new Date(file.modifiedTime).toLocaleString(), file.appProperties?.kind === 'page' && '共用過的單頁'].filter(Boolean).join('，')));
      take.addEventListener('click', () => run(async () => {
        take.disabled = true;
        try {
          const theirs = { ...await readZip((await client.download(file.id)).data), name: nameFromFile(file.name) };
          const id = await addFromFile(theirs);
          if (cloud && me?.member) { await toCloud(id); cloud.drain(); }
          take.textContent = '已匯入';
        } catch (error) { take.disabled = false; throw error; }
      }));
      line.append(who, take);
      return line;
    }));
  }

  // ---------- 儲存位置面板（頂列的同步狀態打開，popover）----------
  function place(section, title, status, actions) {
    const row = el('div', undefined, 'sync-actions');
    for (const a of actions) {
      const b = el('button', a.label, a.primary ? 'collab-primary' : 'chip');
      b.addEventListener('click', a.run);
      row.append(b);
    }
    section.replaceChildren(el('h3', title), el('p', status, 'sync-status'), row);
  }

  function renderSync(nb) {
    $('#sync-name').textContent = nb.name;
    const main = $('#sync-cloud');
    main.hidden = !CLOUD;
    if (nb.cloud) {
      const [status] = cloudState(nb), state = engineOf(nb)?.state;
      place(main, '雲端', status, !state ? [{ label: '重新載入', primary: true, run: reloadSite }] : state === 'signin' ? [{ label: '重新登入', primary: true, run: signIn }] : state === 'offline' ? [{ label: '重新連線', run: () => cloud.wake() }] : []);
    } else place(main, '雲端', '沒有放上雲端', cloud && me?.member ? [{ label: '放上雲端', primary: true, run: upload }] : []);

    // 公開版：使用者自己的 Google Drive
    $('#sync-drive').hidden = !drive;
    if (drive) place($('#sync-drive'), 'Google Drive', !nb.drive ? '沒有存到 Drive' : `${nb.drive.email}，${driveDirty(nb) ? '有變更還沒存' : '已存'}`, !nb.drive
      ? [{ label: '存到 Drive', primary: true, run: drive.save }]
      : [{ label: '儲存', primary: driveDirty(nb), run: drive.save }, { label: '從 Drive 同步', run: drive.pull }]);

    // 本機檔案：雲端筆記本不用
    $('#sync-local').hidden = !localSupported || !!nb.cloud;
    if (localSupported && !nb.cloud) {
      if (!nb.local) place($('#sync-local'), '本機檔案', '沒有同步到檔案', [{ label: '選擇檔案…', run: linkLocal }]);
      else {
        const { state, message } = local.status(nb.id), name = nb.local.fileName;
        const stop = { label: '停止同步', run: unlinkLocal };
        const [status, actions] = {
          saving: [`${name}，寫入中`, []],
          paused: [`${name}，沒有存取檔案的權限`, [{ label: '允許存取', primary: true, run: () => local.check(nb.id, { ask: true }) }]],
          conflict: [`${name}，檔案在別處被改過，這台也有變更`, [{ label: '用這台覆蓋', primary: true, run: () => local.sync(nb.id, { force: true, ask: true }) }, { label: '載入檔案內容', run: takeLocal }]],
          missing: [`${name}，找不到檔案`, [{ label: '重新選擇…', primary: true, run: linkLocal }]],
          error: [`${name}，${message}`, [{ label: '重試', primary: true, run: () => local.sync(nb.id, { force: true, ask: true }) }]],
        }[state] ?? [`${name}，${localDirty(nb) ? '等待寫入' : nb.local.at ? `${clock(nb.local.at)} 已存` : '已存'}`, []];
        place($('#sync-local'), '本機檔案', status, [...actions, stop]);
      }
    }

    const links = [['另存一份新筆記本', duplicate], ['下載 zip', () => exportZip()]];
    if (drive) links.push(['另存副本到 Drive', drive.saveCopy], ['隱私權政策', () => window.open('privacy.html', '_blank', 'noopener')]);
    if (drive?.account()) links.push([`中斷 Google 連線（${drive.account()}）`, drive.disconnect]);
    $('#sync-links').replaceChildren(...links.map(([label, action]) => { const b = el('button', label, 'link-btn'); b.addEventListener('click', action); return b; }));
  }

  // 頂列按鈕用 popovertarget 開關；打開前先畫好，打開後貼在按鈕下面
  panel.addEventListener('beforetoggle', event => { if (event.newState === 'open' && shown) renderSync(shown); });
  panel.addEventListener('toggle', event => {
    if (event.newState !== 'open') return;
    const rect = button.getBoundingClientRect(), width = panel.offsetWidth;
    panel.style.left = Math.max(8, Math.min(rect.right - width, innerWidth - width - 8)) + 'px';
    panel.style.top = rect.bottom + 6 + 'px';
  });
  button.setAttribute('popovertarget', 'sync-dialog');
  // 公開版：有變更還沒存到 Drive 時，點一下直接存（Google 登入視窗也要在點擊的當下開）
  button.addEventListener('click', event => { if (drive && shown?.drive && driveDirty(shown) && !trouble(shown)) { event.preventDefault(); saveAll(); } });
  const openSync = () => { if (shown && !panel.matches(':popover-open')) panel.showPopover(); };

  // Ctrl+S：雲端的馬上存好並確認連線；本機檔案馬上寫；哪裡都沒存或有狀況就打開面板
  async function saveAll() {
    const nb = shown;
    if (!nb) return;
    if (drive && nb.drive && !trouble(nb)) { if (nb.local) local.sync(nb.id, { ask: true }); drive.save(); return; }
    await flush();
    if (nb.cloud && engineOf(nb)?.state !== 'signin' && engineOf(nb)?.state !== 'missing') { cloud?.wake(); return; }
    if (nb.local && !trouble(nb)) { local.sync(nb.id, { ask: true }); return; }
    openSync();
  }

  // ---------- 新增筆記本 ----------
  const newDialog = $('#new-dialog'), newForm = $('#new-form'), newName = $('#new-name');
  $('#lib-new').addEventListener('click', () => {
    const can = !!cloud && !!me?.member;
    newName.value = '未命名筆記本';
    $('#new-where').hidden = !can;
    newForm.elements.where.value = can ? 'cloud' : 'local';
    newDialog.showModal();
    newName.select();
  });
  newForm.addEventListener('submit', event => {
    event.preventDefault();
    const name = cleanName(newName.value), online = newForm.elements.where.value === 'cloud';
    newDialog.close();
    run(async () => {
      const id = await create(name);
      await switchTo(id);
      if (online) await toCloud(id);
      cloud?.drain();
      showTab('pages');
    });
  });
  for (const id of ['#new-close', '#new-cancel']) $(id).addEventListener('click', () => newDialog.close());

  // ---------- 側欄清單上每本筆記本的動作 ----------
  const rename = id => run(async () => {
    const nb = await db.get('notebooks', id);
    const name = prompt('筆記本名稱', nb.name);
    if (name === null || cleanName(name) === nb.name) return;
    if (nb.cloud) await send('PATCH', `notebooks/${nb.cloud.id}`, { name: cleanName(name) });
    await db.update('notebooks', id, latest => latest && { ...latest, name: cleanName(name), changes: latest.changes + 1 });
    if (id === current() && nb.local) local.schedule();
    if (nb.cloud) readList(true);
  });

  async function leave(id) {
    if (id !== current()) return;
    const next = (await db.getAll('notebooks')).filter(other => other.id !== id).sort(byCreated)[0];
    await switchTo(next?.id ?? await create('未命名筆記本'));
  }

  // 從這台移除：先把還沒存出去的變更存出去；只在這台的就是刪除，要講清楚
  const remove = id => run(async () => {
    await flush();
    let nb = await db.get('notebooks', id);
    if (nb.cloud) {
      if (engineOf(nb)) await leave(id);
      if (await cloud.pending(nb) && !confirm(`「${nb.name}」有變更還沒送到雲端，從這台移除後這些變更會消失。\n\n確定要移除嗎？`)) return;
      await leave(id);
      await cloud.forget(nb);
      toast(`已從這台移除「${nb.name}」`);
      return;
    }
    if (localDirty(nb)) { await local.sync(id); nb = await db.get('notebooks', id); }
    const count = (await pagesOf(id)).length;
    const online = drive && nb.drive, places = [online && 'Drive', nb.local && '本機檔案'].filter(Boolean).join('、');
    const warning = !places ? `「${nb.name}」（${count} 頁）只在這台，刪除後就找不回來了。\n\n確定要刪除嗎？`
      : unsaved(nb) ? `「${nb.name}」有變更還沒存到${places}，移除後這些變更會消失。\n\n確定要移除嗎？` : null;
    if (warning && !confirm(warning)) return;
    await leave(id);
    await deleteNotebook(id);
    await dropHandle(id);
    const kept = [online && 'Drive 上的檔案', nb.local && `本機檔案「${nb.local.fileName}」`].filter(Boolean).join('、');
    toast(kept ? `已從這台移除「${nb.name}」，${kept}保留` : `已刪除「${nb.name}」`);
  });

  const removeCloud = id => run(async () => {
    const nb = await db.get('notebooks', id);
    if (!confirm(`刪除「${nb.name}」？所有人都會打不開。\n\n30 天內可以從垃圾桶還原。`)) return;
    await send('DELETE', `notebooks/${nb.cloud.id}`);
    await leave(id);
    await cloud.forget(nb);
    toast(`「${nb.name}」已移到垃圾桶`);
    await readList(true);
  });

  async function notebookMenu(rect, id) {
    const nb = await db.get('notebooks', id);
    if (!nb) return;
    const online = !!nb.cloud, here = () => id === current() ? Promise.resolve() : run(() => switchTo(id));
    showMenu(rect, [
      { head: nb.name },
      ...(!online || nb.cloud.role === 'editor' ? [{ label: '重新命名', run: () => rename(id) }] : []),
      ...(online && share ? [{ label: '分享…', run: () => share.open(nb) }] : []),
      ...(!online ? [{ label: '儲存位置…', run: () => here().then(render).then(openSync) }] : []),
      { label: '下載 zip', run: () => exportZip(id) },
      { sep: true },
      { label: online || nb.local || (drive && nb.drive) ? '從這台移除' : '刪除筆記本', danger: true, run: () => remove(id) },
      ...(online && me?.member ? [{ label: '從雲端刪除', danger: true, run: () => removeCloud(id) }] : []),
    ]);
  }

  $('#sync-close').addEventListener('click', () => panel.hidePopover());
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); saveAll(); }
  });
  // 回到分頁（切回來或視窗拿到焦點）時看看別處有沒有改過；離開時把變更寫進檔案
  function back() {
    if (!shown || busy || document.hidden || Date.now() - lastCheck < 5000) return;
    lastCheck = Date.now();
    if (shown.local) local.check(shown.id);
    readList();
  }
  document.addEventListener('visibilitychange', () => {
    if (!shown || busy) return;
    if (!document.hidden) back(); else if (shown.local) local.sync(shown.id);
  });
  window.addEventListener('focus', back);
  // 清單開著時跟著更新（別人新增、改名、分享給我）
  setInterval(() => { if (!document.hidden && !$('#library-pane').hidden) readList(); }, LIST_EVERY);
  window.addEventListener('online', () => { readList(true); cloud?.drain(); });

  // 內容有變更（main.js 的 markChanged 之後）
  async function changed() {
    await render();
    if (shown?.local) local.schedule();
  }

  return { render, changed, saveFailed: value => { failed = value; render(); }, cloudFailed: message => { cloudError = message; render(); }, cloudReady, startCloud, renderPeople, peopleOn, renamed, showLibrary: () => { library.render(); readList(); } };
}
