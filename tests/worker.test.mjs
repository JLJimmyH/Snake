import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';
import { resetKeys } from '../worker/access.js';

const ORIGIN = 'https://snake.example', TEAM = 'https://team.cloudflareaccess.com', AUD = 'aud-tag';
const RSA = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
const pair = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
const other = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
const jwk = { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid: 'k1' };
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

async function jwt(claims = {}, { key = pair.privateKey, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const text = b64({ alg: 'RS256', kid: 'k1', ...header }) + '.' + b64({ iss: TEAM, aud: [AUD], iat: now, nbf: now, exp: now + 3600, ...claims });
  return text + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(text))).toString('base64url');
}
let certs = 0;
globalThis.fetch = async url => { assert.equal(String(url), TEAM + '/cdn-cgi/access/certs'); certs++; return Response.json({ keys: [jwk] }); };

// 假的 Durable Object：access 照 roles 回答，其他動作只記下來
function setup({ roles = {}, settings = {} } = {}) {
  const calls = [];
  const env = {
    ACCESS_TEAM: TEAM, ACCESS_AUD: AUD, MEMBERS: 'Me@Example.test=小明, partner@example.test', BACKUP_ID: 'backup.access', ...settings,
    ASSETS: { fetch: request => new Response('asset ' + new URL(request.url).pathname) },
    LIBRARY: { idFromName: name => name, get: () => ({ fetch: async request => {
      const action = new URL(request.url).pathname.slice(1), data = await request.json();
      calls.push(['library', action, data]);
      if (action === 'access') return Response.json({ role: data.id === 'none' ? null : data.member ? 'editor' : roles[data.email] ?? null, name: '筆記', deleted: data.id === 'gone' });
      return Response.json(['list', 'guests', 'shares'].includes(action) ? [] : {});
    } }) },
    NOTEBOOKS: { idFromName: name => name, get: id => ({ fetch: async request => {
      const url = new URL(request.url);
      calls.push(['room', id, request.method, url.pathname + url.search, request.headers.get('X-Snake-User')]);
      return Response.json({ ok: true });
    } }) },
  };
  const call = async (path, { as = 'me@example.test', token, method = 'GET', body, headers = {}, cookie } = {}) => {
    token ??= as && await jwt({ email: as });
    return worker.fetch(new Request(ORIGIN + path, { method, body: body && JSON.stringify(body), headers: { ...(token && !cookie ? { 'Cf-Access-Jwt-Assertion': token } : {}), ...(cookie ? { Cookie: 'a=b; CF_Authorization=' + token } : {}),
      ...(method === 'GET' ? {} : { 'X-Requested-With': 'snake-note', Origin: ORIGIN }), ...headers } }), env);
  };
  return { calls, call, env };
}
const rooms = calls => calls.filter(call => call[0] === 'room');

test('static files are served as they are; Access guards them in front of the Worker', async () => {
  const { call } = setup();
  assert.equal(await (await call('/index.html', { as: null })).text(), 'asset /index.html');
});

test('the API refuses everything until Access and the member list are configured', async () => {
  for (const missing of ['ACCESS_TEAM', 'ACCESS_AUD', 'MEMBERS']) {
    const { call, calls } = setup({ settings: { [missing]: undefined } });
    assert.equal((await call('/api/me')).status, 503, missing);
    assert.equal(calls.length, 0);
  }
  assert.equal((await setup({ settings: { ACCESS_TEAM: 'http://evil.example' } }).call('/api/me')).status, 503);
});

test('only a valid Access token gets in', async () => {
  const { call, calls } = setup();
  const past = Math.floor(Date.now() / 1000) - 10, good = await jwt({ email: 'me@example.test' });
  const [h, p, s] = good.split('.');
  const bad = {
    none: null, garbage: 'x', empty: '..', 'wrong audience': await jwt({ email: 'me@example.test', aud: ['other'] }),
    'other team': await jwt({ email: 'me@example.test', iss: 'https://evil.cloudflareaccess.com' }), expired: await jwt({ email: 'me@example.test', exp: past }),
    'no expiry': await jwt({ email: 'me@example.test', exp: undefined }), 'not yet valid': await jwt({ email: 'me@example.test', nbf: past + 4000 }),
    'signed by someone else': await jwt({ email: 'me@example.test' }, { key: other.privateKey }), 'unknown key': await jwt({ email: 'me@example.test' }, { header: { kid: 'k9' } }),
    'alg none': b64({ alg: 'none', kid: 'k1' }) + '.' + p + '.', 'payload swapped': [h, b64({ iss: TEAM, aud: [AUD], exp: past + 9999, email: 'partner@example.test' }), s].join('.'),
    'no identity': await jwt({}),
  };
  for (const [name, token] of Object.entries(bad)) assert.equal((await call('/api/notebooks', { as: null, token })).status, 401, name);
  assert.equal(calls.length, 0);
  assert.equal((await call('/api/me', { token: good })).status, 200);
  assert.equal((await call('/api/me', { token: good, cookie: true })).status, 200);
});

test('signing keys are cached, and unknown key ids do not hammer Access', async () => {
  resetKeys(); certs = 0;
  const { call } = setup();
  for (let i = 0; i < 5; i++) await call('/api/me');
  for (let i = 0; i < 5; i++) await call('/api/me', { token: await jwt({ email: 'me@example.test' }, { header: { kid: 'nope' } }) });
  assert.equal(certs, 1);
});

test('members and guests are told apart by email, whatever the case', async () => {
  const { call } = setup();
  assert.deepEqual(await (await call('/api/me', { as: 'ME@example.test' })).json(), { email: 'me@example.test', name: '小明', member: true });
  assert.deepEqual(await (await call('/api/me', { as: 'guest@example.test' })).json(), { email: 'guest@example.test', name: 'guest', member: false });
});

test('guests cannot create, delete, share or look at the overview', async () => {
  const { call, calls } = setup({ roles: { 'guest@example.test': 'editor' } }), as = 'guest@example.test';
  for (const [method, path] of [['POST', '/api/notebooks'], ['DELETE', '/api/notebooks/n1'], ['POST', '/api/notebooks/n1/restore'], ['GET', '/api/notebooks/n1/guests'], ['PUT', '/api/notebooks/n1/guests'], ['GET', '/api/shares'], ['GET', '/api/notebooks?deleted=1'], ['GET', '/api/backup'], ['GET', '/api/backup/n1']]) {
    assert.equal((await call(path, { as, method, body: method === 'GET' ? undefined : { id: 'n2', email: 'x@example.test', role: 'editor' } })).status, 403, method + ' ' + path);
  }
  assert.ok(calls.every(call => call[1] === 'access'), JSON.stringify(calls));
});

test('a notebook that is not shared with you looks like it does not exist', async () => {
  const { call, calls } = setup();
  for (const path of ['/sync', '/blobs/b1', '/ws', '/guests', '']) {
    const theirs = await call('/api/notebooks/n1' + path, { as: 'guest@example.test' }), none = await call('/api/notebooks/none' + path);
    assert.equal(theirs.status, 404); assert.equal(await theirs.text(), await none.text());
  }
  assert.equal((await call('/api/notebooks/gone/sync')).status, 404);
  assert.equal(rooms(calls).length, 0);
});

test('viewers can read but not write', async () => {
  const { call, calls } = setup({ roles: { 'guest@example.test': 'viewer' } }), as = 'guest@example.test';
  assert.equal((await call('/api/notebooks/n1/sync?since=5', { as })).status, 200);
  assert.equal((await call('/api/notebooks/n1/blobs/b1', { as })).status, 200);
  for (const [method, path] of [['POST', '/updates?doc=p1'], ['PUT', '/blobs/b1'], ['PATCH', '']]) assert.equal((await call('/api/notebooks/n1' + path, { as, method, body: { name: 'x' } })).status, 403);
  assert.deepEqual(rooms(calls).map(call => call[3]), ['/sync?since=5', '/blob?key=b1']);
});

test('requests from other sites are refused', async () => {
  const { call, calls } = setup(), body = { id: 'n2', name: 'x' };
  assert.equal((await call('/api/notebooks', { method: 'POST', body, headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call('/api/notebooks', { method: 'POST', body, headers: { 'X-Requested-With': '' } })).status, 403);
  const ws = headers => call('/api/notebooks/n1/ws', { headers: { Upgrade: 'websocket', ...headers } });
  assert.equal((await ws({ Origin: 'https://evil.example' })).status, 403);
  assert.equal((await ws({})).status, 403);
  assert.equal(rooms(calls).length, 0);
  assert.equal((await ws({ Origin: ORIGIN })).status, 200);
  const who = JSON.parse(decodeURIComponent(rooms(calls)[0][4]));
  assert.equal(who.email, 'me@example.test'); assert.equal(who.name, '小明'); assert.equal(who.role, 'editor');
  assert.ok(who.until <= Date.now() + 30 * 60 * 1000);
});

test('changing or ending a share makes that person check in again', async () => {
  const { call, calls } = setup();
  assert.equal((await call('/api/notebooks/n1/guests', { method: 'PUT', body: { email: ' Guest@Example.test ', role: 'viewer' } })).status, 200);
  assert.equal((await call('/api/notebooks/n1/guests', { method: 'DELETE', body: { email: 'guest@example.test' } })).status, 200);
  assert.deepEqual(calls.filter(call => ['share', 'unshare'].includes(call[1])).map(call => call[2]), [{ id: 'n1', email: 'guest@example.test', role: 'viewer' }, { id: 'n1', email: 'guest@example.test' }]);
  // 期限：天數 → 到期時間；null＝不限
  const now = Date.now();
  assert.equal((await call('/api/notebooks/n1/guests', { method: 'PUT', body: { email: 'g@example.test', role: 'editor', days: 7 } })).status, 200);
  await call('/api/notebooks/n1/guests', { method: 'PUT', body: { email: 'g@example.test', role: 'editor', days: null } });
  const [seven, never] = calls.filter(call => call[1] === 'share').slice(-2).map(call => call[2].expires);
  assert.ok(Math.abs(seven - now - 7 * 86400000) < 5000); assert.equal(never, null);
  assert.equal((await call('/api/notebooks/n1/guests', { method: 'PUT', body: { email: 'partner@example.test', role: 'viewer' } })).status, 422, 'members already see everything');
  assert.ok(rooms(calls).filter(call => call[3] === '/kick').length >= 2);
  for (const body of [{ email: 'nope', role: 'editor' }, { email: 'a@b.co', role: 'owner' }, { email: 'a@b.co', role: 'viewer', days: 0 }, { email: 'a@b.co', role: 'viewer', days: 'x' }, {}]) assert.equal((await call('/api/notebooks/n1/guests', { method: 'PUT', body })).status, 400);
});

test('the backup token reads backups and nothing else', async () => {
  const { call, calls } = setup(), token = await jwt({ common_name: 'backup.access' }), stranger = await jwt({ common_name: 'other.access' });
  for (const path of ['/api/backup', '/api/backup/n1', '/api/backup/n1/blobs/b1']) {
    assert.equal((await call(path, { token })).status, 200, path);
    assert.equal((await call(path, { token: stranger })).status, 403, path);
    assert.equal((await call(path)).status, 403, path);
  }
  for (const path of ['/api/me', '/api/notebooks', '/api/notebooks/n1/sync']) assert.equal((await call(path, { token })).status, 403, path);
  assert.equal((await call('/api/backup/n1', { token, method: 'DELETE' })).status, 403);
  assert.deepEqual(rooms(calls).map(call => call[3]), ['/export', '/blob?key=b1']);
  assert.equal((await setup({ settings: { BACKUP_ID: undefined } }).call('/api/backup', { token })).status, 403);
});

test('odd ids never reach a room', async () => {
  const { call, calls } = setup();
  for (const path of ['/api/notebooks/a%2Fb/sync', '/api/notebooks/__proto__/sync', '/api/notebooks/n1/blobs/..%2Fx', '/api/nope', '/api/notebooks/n1/nope']) assert.equal((await call(path)).status, 404, path);
  assert.equal(rooms(calls).length, 0);
});
