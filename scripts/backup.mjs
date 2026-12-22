// 把雲端筆記本備份到這台電腦：每本一個 zip（跟「下載 zip」同樣格式，可以直接匯入）。只讀，由這台主動去抓。
// 用法：node scripts/backup.mjs <資料夾>
// 環境變數：SNAKE_URL（預設 https://note.g6n4f.com）、CF_ACCESS_CLIENT_ID、CF_ACCESS_CLIENT_SECRET（Access 的 service token）、KEEP（每本留幾份，預設 30）
// 內容沒變就不另存新檔。任何一本失敗都會以錯誤碼結束。
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.argv[2];
const { SNAKE_URL = 'https://note.g6n4f.com', CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret, KEEP = '30' } = process.env;
if (!root || !id || !secret) { console.error('用法：CF_ACCESS_CLIENT_ID=… CF_ACCESS_CLIENT_SECRET=… node scripts/backup.mjs <資料夾>'); process.exit(2); }
// notebook-core 會載入瀏覽器用的 db.js，但打包 zip 用不到 IndexedDB
const { packNotebook } = await import('../js/notebook-core.js');

async function api(path) {
  const response = await fetch(new URL('/api/backup' + path, SNAKE_URL), { redirect: 'manual', signal: AbortSignal.timeout(300000), headers: { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret, ...(process.env.SNAKE_TEST_COOKIE ? { Cookie: process.env.SNAKE_TEST_COOKIE } : {}) } });
  if (!response.ok) throw new Error(`${path || '/'} ${response.status}`);
  return response;
}
const safe = name => name.replace(/[\\/:*?"<>|\0-\x1f]/g, '_').slice(0, 60);
const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);

let failed = 0;
await mkdir(root, { recursive: true, mode: 0o700 });
for (const book of await (await api('')).json()) {
  try {
    const data = await (await api('/' + book.id)).json();
    const folder = join(root, book.id), last = join(folder, 'last.json');
    const before = JSON.parse(await readFile(last, 'utf8').catch(() => '{}'));
    if (before.seq === data.seq && before.name === book.name) continue;
    if (!data.pages.length) continue;
    const have = new Set(data.blobs.map(blob => blob.key)), blobs = new Map();
    for (const doc of data.docs) {
      // 還沒上傳完的圖片：其他內容照樣備份，下次有新變更再補
      doc.items = doc.items.filter(item => item.type !== 'image' || have.has(item.blobId));
      for (const { blobId } of doc.items.filter(item => item.type === 'image')) {
        if (!blobs.has(blobId)) blobs.set(blobId, await (await api(`/${book.id}/blobs/${blobId}`)).blob());
      }
    }
    const zip = await packNotebook({ name: book.name, pages: data.pages, docs: data.docs, blobs });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, `${stamp} ${safe(book.name)}.zip`);
    await writeFile(file + '.part', new Uint8Array(await zip.arrayBuffer()), { mode: 0o600 });
    await rename(file + '.part', file);
    await writeFile(last, JSON.stringify({ seq: data.seq, name: book.name }), { mode: 0o600 });
    const old = (await readdir(folder)).filter(name => /^\d{8}T\d{4} .*\.zip$/.test(name)).sort().slice(0, -Math.max(1, Number(KEEP) || 30));
    for (const name of old) await rm(join(folder, name));
    console.log('saved', file);
  } catch (error) { failed++; console.error('failed', book.name, error.message); }
}
process.exit(failed ? 1 : 0);
