// 雲端筆記本的清單與分享（Durable Object，整個網站一個）。筆記內容在 notebook.js，這裡只有名稱、誰建的、分享給誰、到什麼時候。
// 客人的 email 同時寫進 Cloudflare Access 的「客人」policy，他們才登入得了（GUEST_POLICY、GUEST_TOKEN，見 access.js）。
import { DurableObject } from 'cloudflare:workers';

const TRASH_DAYS = 30;
const DAY = 24 * 3600 * 1000;
const RETRY = 5 * 60 * 1000;
// policy 至少要有一個條件；沒有客人時放一個不存在的信箱
const NOBODY = 'nobody@example.com';
const ACTIVE = '(s.expires IS NULL OR s.expires > ?)';

export class Library extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS notebooks (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, created INTEGER NOT NULL, deleted INTEGER);
      CREATE TABLE IF NOT EXISTS shares (notebook TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (notebook, email));`);
    if (![...this.sql.exec('PRAGMA table_info(shares)')].some(column => column.name === 'expires')) this.sql.exec('ALTER TABLE shares ADD COLUMN expires INTEGER');
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    const action = ACTIONS[new URL(request.url).pathname.slice(1)];
    if (!action) return new Response('not found', { status: 404 });
    return Response.json(await action.call(this, await request.json()) ?? {});
  }

  one(query, ...values) { return [...this.sql.exec(query, ...values)][0] ?? null; }

  // 目前應該登入得了的客人 → Access 的客人名單。整份改寫，漏掉哪一次都會在下一次補上；排隊做，最後寫的一定是最新的
  guestList() {
    const { GUEST_POLICY: target, GUEST_TOKEN: token, GUEST_API: base = 'https://api.cloudflare.com/client/v4' } = this.env;
    const [account, policy] = String(target ?? '').split('/');
    if (!account || !policy || !token) return Promise.resolve({ auto: false });
    return this.queue = this.queue.catch(() => {}).then(async () => {
      const emails = [...this.sql.exec(`SELECT DISTINCT s.email FROM shares s JOIN notebooks n ON n.id = s.notebook WHERE n.deleted IS NULL AND ${ACTIVE} ORDER BY s.email`, Date.now())].map(row => row.email);
      let ok = false;
      try {
        const response = await fetch(`${base}/accounts/${account}/access/policies/${policy}`, {
          method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ name: 'Snake Note 客人（自動）', decision: 'allow', session_duration: '168h', include: (emails.length ? emails : [NOBODY]).map(email => ({ email: { email } })) }),
        });
        ok = response.ok;
        if (!ok) console.error('guest policy', response.status, (await response.text()).slice(0, 300));
      } catch (error) { console.error('guest policy', error.message); }
      await this.ctx.storage.put('listStale', !ok);
      await this.schedule();
      return { auto: true, ok };
    });
  }

  // 下一次要做事的時間：最早到期的分享、每天看一次垃圾桶、登入名單沒更新成功就重試
  async schedule() {
    const times = [];
    const next = this.one('SELECT MIN(expires) AS at FROM shares').at;
    if (next) times.push(Math.max(next, Date.now()));
    if (this.one('SELECT 1 AS x FROM notebooks WHERE deleted IS NOT NULL LIMIT 1')) times.push(Date.now() + DAY);
    if (await this.ctx.storage.get('listStale')) times.push(Date.now() + RETRY);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times)); else await this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    // 到期的分享：拿掉，還連著的人關掉
    const expired = [...this.sql.exec('SELECT notebook, email FROM shares WHERE expires <= ?', Date.now())];
    for (const { notebook, email } of expired) {
      this.sql.exec('DELETE FROM shares WHERE notebook = ? AND email = ?', notebook, email);
      await this.env.NOTEBOOKS.get(this.env.NOTEBOOKS.idFromName(notebook)).fetch(new Request('https://notebook/kick', { method: 'POST', body: JSON.stringify({ email }) }));
    }
    // 垃圾桶裡超過 30 天的，連內容一起清掉
    for (const { id } of [...this.sql.exec('SELECT id FROM notebooks WHERE deleted IS NOT NULL AND deleted < ?', Date.now() - TRASH_DAYS * DAY)]) {
      const response = await this.env.NOTEBOOKS.get(this.env.NOTEBOOKS.idFromName(id)).fetch(new Request('https://notebook/destroy', { method: 'POST' }));
      if (!response.ok) continue;
      this.sql.exec('DELETE FROM shares WHERE notebook = ?', id);
      this.sql.exec('DELETE FROM notebooks WHERE id = ?', id);
    }
    if (expired.length || await this.ctx.storage.get('listStale')) await this.guestList(); else await this.schedule();
  }
}

const ACTIONS = {
  list({ email, member, deleted = false }) {
    const rows = [...this.sql.exec(`SELECT n.id, n.name, n.owner, n.created, n.deleted, s.role, (SELECT COUNT(*) FROM shares x WHERE x.notebook = n.id AND (x.expires IS NULL OR x.expires > ?)) AS guests
      FROM notebooks n LEFT JOIN shares s ON s.notebook = n.id AND s.email = ? AND ${ACTIVE} ORDER BY n.created`, Date.now(), email, Date.now())];
    return rows.filter(row => !!row.deleted === deleted && (member || row.role)).map(row => ({
      id: row.id, name: row.name, owner: row.owner, created: row.created, role: member ? 'editor' : row.role,
      ...(member ? { guests: row.guests } : {}), ...(row.deleted ? { deleted: row.deleted } : {}),
    }));
  },
  // 同一個 ID 再送一次（上次沒收到回應）不會出錯，也不會蓋掉名稱
  create({ id, name, email }) {
    this.sql.exec('INSERT OR IGNORE INTO notebooks (id, name, owner, created) VALUES (?, ?, ?, ?)', id, name, email, Date.now());
    return this.one('SELECT id, name, owner, created FROM notebooks WHERE id = ?', id);
  },
  access({ id, email, member }) {
    const row = this.one(`SELECT n.name, n.deleted, s.role, s.expires FROM notebooks n LEFT JOIN shares s ON s.notebook = n.id AND s.email = ? AND ${ACTIVE} WHERE n.id = ?`, email, Date.now(), id);
    return row ? { role: member ? 'editor' : row.role, name: row.name, deleted: !!row.deleted, expires: member ? null : row.expires } : { role: null };
  },
  rename({ id, name }) { this.sql.exec('UPDATE notebooks SET name = ? WHERE id = ?', name, id); },
  async remove({ id }) {
    this.sql.exec('UPDATE notebooks SET deleted = ? WHERE id = ?', Date.now(), id);
    await this.schedule();
    await this.guestList();
  },
  async restore({ id }) { this.sql.exec('UPDATE notebooks SET deleted = NULL WHERE id = ?', id); await this.guestList(); return { ok: true }; },
  // list：登入名單的狀態 { auto（會自動更新）, ok（上次有更新成功）}
  async guests({ id }) {
    const auto = !!(this.env.GUEST_POLICY && this.env.GUEST_TOKEN);
    return { guests: [...this.sql.exec(`SELECT s.email, s.role, s.expires FROM shares s WHERE s.notebook = ? AND ${ACTIVE} ORDER BY s.created`, id, Date.now())], list: { auto, ok: !await this.ctx.storage.get('listStale') } };
  },
  // expires：到期時間，null＝不限；undefined＝只改權限，期限照舊
  async share({ id, email, role, expires }) {
    const old = this.one('SELECT expires FROM shares WHERE notebook = ? AND email = ?', id, email);
    const until = expires === undefined ? old?.expires ?? null : expires;
    this.sql.exec('INSERT INTO shares (notebook, email, role, created, expires) VALUES (?, ?, ?, ?, ?) ON CONFLICT (notebook, email) DO UPDATE SET role = excluded.role, expires = excluded.expires', id, email, role, Date.now(), until);
    await this.schedule();
    await this.guestList();
  },
  async unshare({ id, email }) {
    this.sql.exec('DELETE FROM shares WHERE notebook = ? AND email = ?', id, email);
    await this.schedule();
    await this.guestList();
  },
  shares() {
    return [...this.sql.exec(`SELECT s.notebook, n.name, s.email, s.role, s.expires FROM shares s JOIN notebooks n ON n.id = s.notebook WHERE n.deleted IS NULL AND ${ACTIVE} ORDER BY s.email, n.name`, Date.now())];
  },
};
