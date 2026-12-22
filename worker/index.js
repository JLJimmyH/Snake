// Snake Note 的 Cloudflare Worker。整個網站在 Cloudflare Access 後面；這裡送出靜態檔案，並處理 /api/。
//   GET    /api/me                            我是誰、是不是自己人
//   GET    /api/notebooks                     看得到的雲端筆記本（自己人：全部；客人：分享給他的）；?deleted=1 垃圾桶
//   POST   /api/notebooks {id, name}          新增（自己人）
//   PATCH  /api/notebooks/:id {name}          改名（可編輯的人）
//   DELETE /api/notebooks/:id                 丟進垃圾桶（自己人），30 天後清掉
//   POST   /api/notebooks/:id/restore         從垃圾桶拿回來（自己人）
//   GET|PUT|DELETE /api/notebooks/:id/guests  分享給誰（自己人）；PUT {email, role, days}（days：幾天後失效，null＝不限，沒給＝不變）、DELETE {email}
//   GET    /api/shares                        所有分享（自己人）
//   GET    /api/notebooks/:id/ws              即時協作（WebSocket，見 notebook.js）
//   GET    /api/notebooks/:id/sync?since=     某個序號之後的變更
//   POST   /api/notebooks/:id/updates?doc=    太大不適合走 WebSocket 的變更
//   GET|PUT /api/notebooks/:id/blobs/:key     圖片
//   GET    /api/backup、/api/backup/:id、/api/backup/:id/blobs/:key  備份（只給 BACKUP_ID 那組 service token，唯讀）
// 登入與名單見 access.js；進入點是 main.js（這個檔案不載入 Cloudflare 專用模組，Node 的單元測試可以直接用）。
import { configured, identify, members } from './access.js';
import { validId } from '../js/cloud-model.js';

const SESSION = 30 * 60 * 1000;  // WebSocket 最久多久要重新確認一次身分
const ROLES = ['editor', 'viewer'];
const EMAIL = /^[^\s@,=]{1,64}@[^\s@,=]{1,190}\.[^\s@,=]{2,}$/;
const NOTEBOOK = /^\/api\/(notebooks|backup)\/([^/]+)(?:\/(restore|guests|ws|sync|updates|blobs)(?:\/([^/]+))?)?$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (!configured(env)) return json({ error: 'not configured' }, 503);
      const user = await identify(request, env);
      if (!user) return json({ error: 'signed out' }, 401);
      if (!['GET', 'HEAD'].includes(request.method) && !sameSite(request, url)) return json({ error: 'forbidden' }, 403);
      return await route(request, env, url, user);
    } catch (error) {
      console.error(error);
      return json({ error: 'server error' }, 500);
    }
  },
};

async function route(request, env, url, user) {
  const { method } = request, path = url.pathname;
  const match = NOTEBOOK.exec(path);
  if (path === '/api/backup' || match?.[1] === 'backup') return backup(request, env, user, match);
  if (user.service) return json({ error: 'forbidden' }, 403);

  if (path === '/api/me' && method === 'GET') return json({ email: user.email, name: user.name, member: user.member });
  if (path === '/api/notebooks' && method === 'GET') {
    const deleted = url.searchParams.has('deleted');
    if (deleted && !user.member) return json({ error: 'forbidden' }, 403);
    return json(await library(env, 'list', { email: user.email, member: user.member, deleted }));
  }
  if (path === '/api/notebooks' && method === 'POST') {
    if (!user.member) return json({ error: 'forbidden' }, 403);
    const { id, name } = await body(request);
    if (!validId(id)) return json({ error: 'bad id' }, 400);
    return json(await library(env, 'create', { id, name: cleanName(name), email: user.email }));
  }
  if (path === '/api/shares' && method === 'GET') {
    return user.member ? json(await library(env, 'shares', {})) : json({ error: 'forbidden' }, 403);
  }
  if (!match || !validId(match[2])) return json({ error: 'not found' }, 404);

  const [, , id, action, key] = match;
  const { role, name, deleted, expires } = await library(env, 'access', { id, email: user.email, member: user.member });
  // 沒分享給他的，跟不存在的回一樣的答案
  if (!role) return json({ error: 'not found' }, 404);

  if (action === 'restore' && method === 'POST') {
    return user.member ? json(await library(env, 'restore', { id })) : json({ error: 'forbidden' }, 403);
  }
  if (deleted) return json({ error: 'deleted' }, 404);

  if (!action && method === 'PATCH') {
    if (role !== 'editor') return json({ error: 'read only' }, 403);
    const next = cleanName((await body(request)).name);
    await library(env, 'rename', { id, name: next });
    await room(env, id, '/name', { method: 'POST', body: JSON.stringify({ name: next }) });
    return json({ name: next });
  }
  if (!action && method === 'DELETE') {
    if (!user.member) return json({ error: 'forbidden' }, 403);
    await library(env, 'remove', { id });
    await room(env, id, '/kick', { method: 'POST', body: '{}' });
    return json({ ok: true });
  }
  if (action === 'guests') return guests(request, env, user, id);
  if (action === 'ws' && method === 'GET') {
    if (request.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
    if (request.headers.get('Origin') !== url.origin) return json({ error: 'forbidden' }, 403);
    const who = { email: user.email, name: user.name, role, until: Math.min(user.until, Date.now() + SESSION, expires ?? Infinity), notebook: name };
    return room(env, id, '/ws', { headers: { Upgrade: 'websocket', 'X-Snake-User': encodeURIComponent(JSON.stringify(who)) } });
  }
  if (action === 'sync' && method === 'GET') return room(env, id, '/sync?since=' + (Number(url.searchParams.get('since')) || 0));
  if (action === 'updates' && method === 'POST') {
    if (role !== 'editor') return json({ error: 'read only' }, 403);
    const query = new URLSearchParams({ doc: url.searchParams.get('doc') ?? '', peer: url.searchParams.get('peer') ?? '' });
    return room(env, id, '/updates?' + query, { method: 'POST', body: request.body });
  }
  if (action === 'blobs' && validId(key)) {
    if (method === 'GET') return room(env, id, '/blob?key=' + key);
    if (method === 'PUT') {
      if (role !== 'editor') return json({ error: 'read only' }, 403);
      return room(env, id, '/blob?key=' + key, { method: 'PUT', headers: { 'Content-Type': request.headers.get('Content-Type') ?? '' }, body: request.body });
    }
  }
  return json({ error: 'not found' }, 404);
}

async function guests(request, env, user, id) {
  if (!user.member) return json({ error: 'forbidden' }, 403);
  if (request.method === 'GET') return json(await library(env, 'guests', { id }));
  const data = await body(request), email = String(data.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email)) return json({ error: 'bad email' }, 400);
  if (request.method === 'PUT') {
    if (!ROLES.includes(data.role)) return json({ error: 'bad role' }, 400);
    if (members(env).has(email)) return json({ error: '這個人本來就看得到全部' }, 422);
    const { days } = data;
    if (days !== undefined && days !== null && !(days > 0 && days <= 366)) return json({ error: 'bad days' }, 400);
    await library(env, 'share', { id, email, role: data.role, ...(days === undefined ? {} : { expires: days === null ? null : Math.round(Date.now() + days * 86400000) }) });
  } else if (request.method === 'DELETE') await library(env, 'unshare', { id, email });
  else return json({ error: 'method not allowed' }, 405);
  // 已經連著的人馬上照新的權限重新進來（或進不來）
  await room(env, id, '/kick', { method: 'POST', body: JSON.stringify({ email }) });
  return json(await library(env, 'guests', { id }));
}

async function backup(request, env, user, match) {
  if (!env.BACKUP_ID || user.service !== env.BACKUP_ID || request.method !== 'GET') return json({ error: 'forbidden' }, 403);
  if (!match) return json(await library(env, 'list', { member: true, email: '' }));
  const [, , id, action, key] = match;
  const found = validId(id) && await library(env, 'access', { id, email: '', member: true });
  if (!found?.role) return json({ error: 'not found' }, 404);
  if (!action) return room(env, id, '/export');
  if (action === 'blobs' && validId(key)) return room(env, id, '/blob?key=' + key);
  return json({ error: 'not found' }, 404);
}

// ---------- Durable Objects ----------
async function library(env, action, data) {
  const stub = env.LIBRARY.get(env.LIBRARY.idFromName('main'));
  const response = await stub.fetch(new Request('https://library/' + action, { method: 'POST', body: JSON.stringify(data) }));
  if (!response.ok) throw new Error(`library ${action} ${response.status}`);
  return response.json();
}
const room = (env, id, path, init) => env.NOTEBOOKS.get(env.NOTEBOOKS.idFromName(id)).fetch(new Request('https://notebook' + path, init));

const cleanName = name => String(name ?? '').trim().slice(0, 100) || '未命名筆記本';
const body = async request => { try { return (await request.json()) ?? {}; } catch { return {}; } };
// 自訂 header 跨網站送不出來（沒有 CORS 許可），再加上 Origin 檢查，擋掉別的網站代替使用者呼叫
const sameSite = (request, url) => request.headers.get('X-Requested-With') === 'snake-note' && request.headers.get('Origin') === url.origin;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
