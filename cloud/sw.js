// 離線外殼：沒網路時也打得開。scripts/site.mjs 填入這一版的檔案清單；只有 Cloudflare 的版本會登記（見 js/main.js）。
// 筆記內容在 IndexedDB，不經過這裡；/api/ 與登入（/cdn-cgi/）一律直接走網路。
const BUILD = '__BUILD__';
const FILES = __FILES__;
const CACHE = 'snake-shell-' + BUILD;
const SLOW = 4000;

// 全部抓到才算裝好（登入過期時抓到的是轉址，會失敗，繼續用舊的）
self.addEventListener('install', event => event.waitUntil(
  caches.open(CACHE).then(cache => cache.addAll(FILES.map(url => new Request(url, { cache: 'no-cache', redirect: 'error' })))).then(() => self.skipWaiting()),
));
self.addEventListener('activate', event => event.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('snake-shell-') && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim()),
));

self.addEventListener('fetch', event => {
  const { request } = event, url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/cdn-cgi/')) return;
  if (request.mode === 'navigate') { if (url.pathname === '/') event.respondWith(page(request)); return; }
  if (url.searchParams.has('check')) return;  // 檢查新版本
  event.respondWith(file(request));
});

// 網頁：先問網路（登入過期時會被帶去登入頁），連不上或太慢才用存的
async function page(request) {
  const saved = () => caches.match('/', { cacheName: CACHE });
  const network = fetch(request);
  try {
    const response = await Promise.race([network, new Promise((_, reject) => setTimeout(reject, SLOW))]);
    if (response.status < 500) return response;
  } catch { /* 用存的 */ }
  return await saved() ?? network;
}
// 檔案網址帶內容雜湊，存過的就不會變
async function file(request) {
  const saved = await caches.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok && !response.redirected && new URL(request.url).pathname.startsWith('/js/vendor/')) (await caches.open(CACHE)).put(request, response.clone());
  return response;
}
