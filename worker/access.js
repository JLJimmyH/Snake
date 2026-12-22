// 誰在連線：驗證 Cloudflare Access 簽的 JWT。Access 擋在網站前面，這裡再驗一次，
// 後台設定漏了或有人繞過網域時，API 一樣拒絕。
// 設定（都放 Cloudflare 後台的 secrets，不進 repo）：
//   ACCESS_TEAM  https://<team>.cloudflareaccess.com
//   ACCESS_AUD   這個 Access 應用程式的 Application Audience (AUD) Tag
//   MEMBERS      自己人的 email，逗號分隔；可以寫成 email=顯示名稱
//   BACKUP_ID    備份用 service token 的 Client ID（沒設就沒有備份 API）
// 讓「分享」視窗自動更新登入名單（沒設的話，客人的 email 要自己加進 Access）：
//   GUEST_POLICY  <account id>/<policy id>：專門放客人的 Access policy，整份由 library.js 改寫，不要手動加人
//   GUEST_TOKEN   能修改 Access policy 的 API token
const KEYS_TTL = 60 * 60 * 1000;
const RETRY = 60 * 1000;
let cache = { team: null, keys: new Map(), at: 0 };

export const resetKeys = () => { cache = { team: null, keys: new Map(), at: 0 }; };

const unbase64 = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const parse = text => JSON.parse(new TextDecoder().decode(unbase64(text)));

// 只有本機測試可以用 http
function teamUrl(env) {
  let url;
  try { url = new URL(env.ACCESS_TEAM); } catch { return null; }
  return url.protocol === 'https:' || url.hostname === '127.0.0.1' ? url.origin : null;
}
export const configured = env => !!(teamUrl(env) && env.ACCESS_AUD && members(env).size);

export function members(env) {
  const out = new Map();
  for (const entry of String(env.MEMBERS ?? '').split(',')) {
    const [email, ...name] = entry.split('=');
    if (email.includes('@')) out.set(email.trim().toLowerCase(), name.join('=').trim());
  }
  return out;
}

async function publicKey(team, kid) {
  const age = Date.now() - cache.at;
  const stale = cache.team !== team || age > KEYS_TTL || (!cache.keys.has(kid) && age > RETRY);
  if (stale) {
    const response = await fetch(team + '/cdn-cgi/access/certs');
    if (!response.ok) throw new Error('Access certs ' + response.status);
    const { keys = [] } = await response.json();
    const imported = new Map();
    for (const jwk of keys) {
      if (jwk.kty !== 'RSA') continue;
      imported.set(jwk.kid, await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    cache = { team, keys: imported, at: Date.now() };
  }
  return cache.keys.get(kid) ?? null;
}

// 瀏覽器的 WebSocket 不能自訂 header；cookie 跟 header 是同一張 JWT，一樣要驗簽章
function token(request) {
  const header = request.headers.get('Cf-Access-Jwt-Assertion');
  if (header) return header;
  return /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(request.headers.get('Cookie') ?? '')?.[1] ?? null;
}

// 回傳 { email, name, member, until } 或 { service, until }；沒有、過期、簽章或對象不對都是 null
export async function identify(request, env) {
  const team = teamUrl(env), jwt = token(request);
  if (!team || !jwt) return null;
  let header, claims, data, signature;
  try {
    const [h, p, s, extra] = jwt.split('.');
    if (extra !== undefined) return null;
    header = parse(h); claims = parse(p); signature = unbase64(s); data = new TextEncoder().encode(h + '.' + p);
  } catch { return null; }
  if (header.alg !== 'RS256') return null;
  const key = await publicKey(team, header.kid);
  if (!key || !await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, data)) return null;
  const now = Date.now() / 1000;
  if (claims.iss !== team || ![claims.aud].flat().includes(env.ACCESS_AUD)) return null;
  if (!(claims.exp > now) || claims.nbf > now + 60) return null;
  const until = claims.exp * 1000;
  if (typeof claims.email === 'string' && claims.email.includes('@')) {
    const email = claims.email.toLowerCase(), own = members(env);
    return { email, name: own.get(email) || email.split('@')[0], member: own.has(email), until };
  }
  return typeof claims.common_name === 'string' && claims.common_name ? { service: claims.common_name, until } : null;
}
