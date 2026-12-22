// 雲端筆記本的清單與分享（Durable Object，整個網站一個）。筆記內容在 notebook.js，這裡只有名稱、誰建的、分享給誰。
import { DurableObject } from 'cloudflare:workers';

const TRASH_DAYS = 30;
const DAY = 24 * 3600 * 1000;

export class Library extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS notebooks (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, created INTEGER NOT NULL, deleted INTEGER);
      CREATE TABLE IF NOT EXISTS shares (notebook TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (notebook, email));`);
  }

  async fetch(request) {
    const action = ACTIONS[new URL(request.url).pathname.slice(1)];
    if (!action) return new Response('not found', { status: 404 });
    return Response.json(await action.call(this, await request.json()) ?? {});
  }

  one(query, ...values) { return [...this.sql.exec(query, ...values)][0] ?? null; }

  // 垃圾桶裡超過 30 天的，連內容一起清掉
  async alarm() {
    for (const { id } of [...this.sql.exec('SELECT id FROM notebooks WHERE deleted IS NOT NULL AND deleted < ?', Date.now() - TRASH_DAYS * DAY)]) {
      const response = await this.env.NOTEBOOKS.get(this.env.NOTEBOOKS.idFromName(id)).fetch(new Request('https://notebook/destroy', { method: 'POST' }));
      if (!response.ok) continue;
      this.sql.exec('DELETE FROM shares WHERE notebook = ?', id);
      this.sql.exec('DELETE FROM notebooks WHERE id = ?', id);
    }
    if (this.one('SELECT 1 AS x FROM notebooks WHERE deleted IS NOT NULL LIMIT 1')) await this.ctx.storage.setAlarm(Date.now() + DAY);
  }
}

const ACTIONS = {
  list({ email, member, deleted = false }) {
    const rows = [...this.sql.exec(`SELECT n.id, n.name, n.owner, n.created, n.deleted, s.role, (SELECT COUNT(*) FROM shares WHERE notebook = n.id) AS guests
      FROM notebooks n LEFT JOIN shares s ON s.notebook = n.id AND s.email = ? ORDER BY n.created`, email)];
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
    const row = this.one('SELECT n.name, n.deleted, s.role FROM notebooks n LEFT JOIN shares s ON s.notebook = n.id AND s.email = ? WHERE n.id = ?', email, id);
    return row ? { role: member ? 'editor' : row.role, name: row.name, deleted: !!row.deleted } : { role: null };
  },
  rename({ id, name }) { this.sql.exec('UPDATE notebooks SET name = ? WHERE id = ?', name, id); },
  async remove({ id }) {
    this.sql.exec('UPDATE notebooks SET deleted = ? WHERE id = ?', Date.now(), id);
    if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + DAY);
  },
  restore({ id }) { this.sql.exec('UPDATE notebooks SET deleted = NULL WHERE id = ?', id); return { ok: true }; },
  guests({ id }) { return [...this.sql.exec('SELECT email, role FROM shares WHERE notebook = ? ORDER BY created', id)]; },
  share({ id, email, role }) {
    this.sql.exec('INSERT INTO shares (notebook, email, role, created) VALUES (?, ?, ?, ?) ON CONFLICT (notebook, email) DO UPDATE SET role = excluded.role', id, email, role, Date.now());
  },
  unshare({ id, email }) { this.sql.exec('DELETE FROM shares WHERE notebook = ? AND email = ?', id, email); },
  shares() {
    return [...this.sql.exec('SELECT s.notebook, n.name, s.email, s.role FROM shares s JOIN notebooks n ON n.id = s.notebook WHERE n.deleted IS NULL ORDER BY s.email, n.name')];
  },
};
