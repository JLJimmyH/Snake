// 假的 Cloudflare Access（端對端測試用）：/cdn-cgi/access/certs 給公鑰，/token?email=…｜service=…&ttl=秒 發 JWT。只聽 127.0.0.1
// 也假裝是 Cloudflare API 的客人 policy：PUT /accounts/…/access/policies/… 記下來，GET /policy 看目前的名單；/break?on=1 讓它失敗
import http from 'node:http';
const port = Number(process.argv[2]), aud = process.argv[3], iss = `http://127.0.0.1:${port}`;
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid: 'test' };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
let policy = null, broken = false;
http.createServer(async (req, res) => {
  const url = new URL(req.url, iss);
  if (url.pathname === '/policy') return res.end(JSON.stringify(policy));
  if (url.pathname === '/break') { broken = url.searchParams.get('on') === '1'; return res.end('ok'); }
  if (url.pathname === '/accounts/acc/access/policies/guests') {
    let text = ''; for await (const chunk of req) text += chunk;
    if (broken || req.method !== 'PUT' || req.headers.authorization !== 'Bearer guest-token') { res.statusCode = 403; return res.end('{}'); }
    policy = JSON.parse(text); return res.end('{"success":true}');
  }
  if (url.pathname === '/cdn-cgi/access/certs') return res.end(JSON.stringify({ keys: [jwk] }));
  const now = Math.floor(Date.now() / 1000), email = url.searchParams.get('email'), service = url.searchParams.get('service');
  const text = b64({ alg: 'RS256', kid: 'test' }) + '.' + b64({ iss, aud: [aud], nbf: now, exp: now + Number(url.searchParams.get('ttl') ?? 3600), ...(email ? { email } : { common_name: service }) });
  res.end(text + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(text))).toString('base64url'));
}).listen(port, '127.0.0.1');
