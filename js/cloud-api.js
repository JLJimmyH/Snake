// 雲端筆記本的 API（worker/index.js）。只有部署到 Cloudflare 的版本才有：scripts/site.mjs 會在 index.html 放 <meta name="snake-cloud">。
export const CLOUD = !!document.querySelector('meta[name="snake-cloud"]');
export const apiUrl = path => new URL('api/' + path, document.baseURI);

// code：offline（連不上）、signin（登入過期，要重新整理網頁）、missing（沒有這本，或沒分享給我）、denied（沒有權限）、refused（內容不收）、error
export const failure = (message, code) => Object.assign(new Error(message), { code });

export async function request(path, { method = 'GET', body, type, timeout = 20000, signal } = {}) {
  let response;
  try {
    // manual：登入過期時 Access 會轉去登入頁，跟著轉會變成看不懂的網路錯誤
    response = await fetch(apiUrl(path), { method, body, redirect: 'manual', cache: 'no-store', signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      headers: { 'X-Requested-With': 'snake-note', ...(type ? { 'Content-Type': type } : {}) } });
  } catch { throw failure('連不上雲端', 'offline'); }
  if (response.ok) return response;
  if (response.type === 'opaqueredirect' || response.status === 401) throw failure('登入已過期', 'signin');
  const message = await response.json().then(data => data.error, () => '');
  if (response.status === 404) throw failure('找不到這本筆記本', 'missing');
  if (response.status === 403) throw failure('沒有權限', 'denied');
  if (response.status === 422) throw failure(message, 'refused');
  if (response.status === 503) throw failure('雲端還沒設定好', 'error');
  throw failure(`雲端錯誤 (${response.status})`, 'error');
}

export const get = path => request(path).then(response => response.json());
export const send = (method, path, data) => request(path, { method, body: JSON.stringify(data ?? {}), type: 'application/json' }).then(response => response.json());
