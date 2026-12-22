// 公開版（GitHub Pages，沒有後端）：把筆記本存到使用者自己的 Google Drive。手動存、手動同步，access token 約一小時有效。
// 雲端版不用這個（見 js/cloud.js）。筆記本紀錄的 drive = { accountId, email, fileId, revision（上次開啟或儲存時 Drive 的版本）}，
// savedChanges 跟 changes 不一樣就是有變更還沒存。
import { db, uid, newNotebook, readNotebook, addNotebook, replaceNotebook } from './db.js';
import { packNotebook, unpackNotebook, cleanName, fileName, nameFromFile } from './notebook-core.js';
import { DriveClient, GOOGLE_DRIVE_CLIENT_ID, loadGoogleIdentity } from './drive.js';

const el = (tag, text, className) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const size = bytes => bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
export const driveDirty = nb => !!nb.drive && nb.changes !== nb.savedChanges;

// run(task)：一次只做一件事並顯示錯誤；busy()；reload(id)：內容換掉後重新載入；written(nb)：內容換成 Drive 的，本機檔案也要跟著更新
export function setupDriveSave({ current, flush, run, busy, switchTo, reload, written, render, toast, dialog, body }) {
  const drive = new DriveClient(GOOGLE_DRIVE_CLIENT_ID);
  loadGoogleIdentity().catch(error => toast(error.message));

  // Google 登入視窗必須在使用者點擊的當下開啟（在任何 await 之前）
  function withDrive(task) {
    if (busy()) { toast('上一個動作還在進行中'); return; }
    let connection = null;
    if (!drive.connected) {
      try { connection = drive.connect(); } catch (error) { toast(error.message); return; }
    }
    run(async () => { if (connection) await connection; await task(); });
  }

  async function pack(nb, name = nb.name) {
    await flush();
    return packNotebook({ name, ...await readNotebook(nb.id) });
  }

  // 這本筆記本在 Drive 上的檔案；帳號不符、已刪除或在垃圾桶都擋下
  async function remoteOf(nb) {
    if (nb.drive.accountId !== drive.account.id) throw new Error(`這本筆記本存在 ${nb.drive.email} 的 Drive；請先中斷 Google 連線，再用該帳號連線（目前是 ${drive.account.email}）`);
    let remote;
    try { remote = await drive.file(nb.drive.fileId); }
    catch (error) { throw error.status === 404 ? new Error('Drive 上的檔案已刪除或無法存取，請改用「另存副本到 Drive」') : error; }
    if (remote.trashed) throw new Error('Drive 上的檔案已移到垃圾桶，請先還原，或改用「另存副本到 Drive」');
    return remote;
  }

  const save = () => withDrive(async () => {
    await flush();
    const nb = await db.get('notebooks', current());
    if (nb.drive) {
      const remote = await remoteOf(nb);
      if (remote.headRevisionId !== nb.drive.revision && !confirm(`Drive 上的「${remote.name}」在這台裝置上次開啟或儲存後，已被其他裝置修改。\n\n覆蓋會以這台裝置的內容取代它（之後仍可在 Drive 的「管理版本」找回舊內容）。\n\n要覆蓋嗎？按「取消」後可用「從 Drive 同步」載入 Drive 上的內容，或「另存副本到 Drive」。`)) return;
    }
    const changes = nb.changes;
    toast('正在儲存到 Drive…');
    const file = await drive.upload({ id: nb.drive?.fileId, name: fileName(nb.name), blob: await pack(nb) });
    const account = drive.account;
    await db.update('notebooks', nb.id, latest => latest && { ...latest, savedChanges: changes, drive: { accountId: account.id, email: account.email, fileId: file.id, revision: file.headRevisionId } });
    toast(`已儲存到 ${account.email} 的 Drive`);
  });

  // Drive 上有其他裝置存的新內容，就下載下來取代這台裝置的內容
  const pull = () => withDrive(async () => {
    await flush();
    let nb = await db.get('notebooks', current());
    if (!nb.drive) throw new Error('這本筆記本還沒存到 Drive');
    const remote = await remoteOf(nb);
    if (remote.headRevisionId === nb.drive.revision) {
      toast(driveDirty(nb) ? '已是 Drive 上的最新內容（這台裝置有尚未儲存的變更）' : '已是最新內容');
      return;
    }
    toast('正在從 Drive 同步…');
    const { file: meta, data } = await drive.download(nb.drive.fileId);
    const content = await unpackNotebook(data);
    await flush();
    nb = await db.get('notebooks', nb.id);
    if (driveDirty(nb) && !confirm(`「${nb.name}」在這台裝置有尚未存到 Drive 的變更，同步會用 Drive 上的內容取代它們。\n\n確定要同步嗎？按「取消」可先「另存副本到 Drive」保留這些變更。`)) return;
    // 頁面 ID 每次開啟都會換新，用標題找回剛剛開著的那一頁
    const title = (await db.get('pages', nb.lastPage))?.title;
    const lastPage = content.pages.find(page => page.title === title)?.id ?? null;
    const changes = nb.changes + 1;
    await replaceNotebook({ ...nb, name: nameFromFile(meta.name), lastPage, changes, savedChanges: changes, drive: { ...nb.drive, revision: meta.headRevisionId } }, content);
    await reload(nb.id);
    written(nb);
    toast(`已同步 Drive 上最新的「${nameFromFile(meta.name)}」`);
  });

  // 另存副本：在 Drive 建立新檔當備份，目前的筆記本仍對應原本的檔案
  const saveCopy = () => withDrive(async () => {
    const nb = await db.get('notebooks', current());
    const name = prompt('副本名稱（會在 Drive 建立新檔案；目前的筆記本不受影響）', `${nb.name} 備份 ${today()}`);
    if (name === null) return;
    toast('正在上傳副本到 Drive…');
    await drive.upload({ name: fileName(name), blob: await pack(nb, name) });
    toast(`已在 ${drive.account.email} 的 Drive 建立「${cleanName(name)}」`);
  });

  const open = () => withDrive(async () => {
    const show = (...nodes) => body.replaceChildren(el('p', drive.account.email, 'drive-muted'), ...nodes);
    show(el('p', '讀取中…', 'drive-muted'));
    dialog.showModal();
    let files;
    try { files = await drive.list(); }
    catch (error) { show(el('p', error.message, 'drive-muted')); return; }
    const books = await db.getAll('notebooks');
    show(...(files.length ? files.map(file => {
      const opened = books.some(nb => nb.drive?.fileId === file.id && nb.drive.accountId === drive.account.id);
      const line = el('div', undefined, 'share-person'), who = el('div'), take = el('button', opened ? '切換' : '開啟', 'chip');
      who.append(el('strong', nameFromFile(file.name)), el('small', `${new Date(file.modifiedTime).toLocaleString()}，${size(Number(file.size ?? 0))}`));
      take.addEventListener('click', () => run(() => openFile(file)));
      line.append(who, take);
      return line;
    }) : [el('p', '沒有筆記本', 'drive-muted')]));
  });

  async function openFile(file) {
    const account = drive.account;
    const existing = (await db.getAll('notebooks')).find(nb => nb.drive?.fileId === file.id && nb.drive.accountId === account.id);
    if (existing) { dialog.close(); await switchTo(existing.id); return; }
    toast('正在從 Drive 下載…');
    const { file: meta, data } = await drive.download(file.id);
    const content = await unpackNotebook(data), id = uid();
    await addNotebook(newNotebook(id, nameFromFile(meta.name), { savedChanges: 0, drive: { accountId: account.id, email: account.email, fileId: meta.id, revision: meta.headRevisionId } }), content);
    dialog.close();
    await switchTo(id);
    toast(`已開啟「${nameFromFile(meta.name)}」`);
  }

  function disconnect() {
    drive.disconnect(); render();
    toast('已中斷 Google 連線，這台與 Drive 上的筆記本都會保留');
  }

  return { save, pull, saveCopy, open, disconnect, account: () => drive.connected ? drive.account.email : null };
}
