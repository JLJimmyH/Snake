// 一本雲端筆記本（Durable Object）：保存頁面樹與每一頁的 Yjs 變更、圖片，轉發即時更新、游標、選取、畫到一半的筆跡。
// 每筆變更有一個遞增的序號；客戶端記住收到第幾號，下次只拿後面的。進來的人由 index.js 驗過身分與權限。
//
// 客戶端 → 這裡：update {doc, update, id}、page {page}、preview {item}、cursor {x, y}、focus {sel, editing}
// 這裡 → 客戶端：hello {peer, role, name, seq}、update {doc, update, seq}、pull {seq}（太大，改用 GET /sync 拿）、ack {id, seq}、
//               reject {id, message}、name {name}、presence {people}、preview／cursor／focus（加上 peer，只給在同一頁的人）
import { DurableObject } from 'cloudflare:workers';
import * as Y from 'yjs';
import { TREE, encode, decode, validId, validItem, validPage, project, projectTree } from '../js/cloud-model.js';

const MAX_MESSAGE = 900 * 1024;          // 走 WebSocket 的上限；更大的走 HTTP
const MAX_UPDATE = 24 * 1024 * 1024;
const MAX_DOC = 20 * 1024 * 1024;        // 一頁
const MAX_ITEMS = 20000;
const MAX_PAGES = 2000;
const MAX_BLOBS = 500 * 1024 * 1024;     // 一本筆記本的圖片合計
const MAX_IMAGE = 20 * 1024 * 1024;
const CHUNK = 1024 * 1024;               // SQLite 一列最多 2 MB
const BATCH = 4 * 1024 * 1024;           // GET /sync 一次大約回這麼多
const COMPACT_AFTER = 100;
const KEEP_DOCS = 12;                    // 記憶體裡最多留幾頁
const RATE = 120;                        // 每連線每秒訊息數
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp', 'image/svg+xml'];
const PALETTE = ['#e06c75', '#61afef', '#98c379', '#e5c07b', '#c678dd', '#56b6c2', '#d19a66', '#be5046'];
const finite = n => Number.isFinite(n) && Math.abs(n) <= 1e7;

export class NotebookRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.schema();
    this.docs = new Map();    // doc → Y.Doc，最近用到的在後面
    this.rates = new Map();   // ws → { count, since }
    this.last = new Map();    // peer → { cursor, focus }，讓剛換到同一頁的人看得到
    // 客戶端用來確認連線還活著；自動回應不會把休眠中的房間叫醒
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  schema() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS updates (seq INTEGER NOT NULL, part INTEGER NOT NULL, doc TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (seq, part));
      CREATE INDEX IF NOT EXISTS updates_doc ON updates (doc, seq);
      CREATE TABLE IF NOT EXISTS blobs (key TEXT NOT NULL, part INTEGER NOT NULL, type TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY (key, part));`);
  }

  // ---------- 內容 ----------
  seq() { return this.sql.exec('SELECT COALESCE(MAX(seq), 0) AS n FROM updates').one().n; }

  load(name) {
    let doc = this.docs.get(name);
    if (doc) { this.docs.delete(name); this.docs.set(name, doc); return doc; }
    doc = new Y.Doc();
    for (const { data } of joined(this.sql.exec('SELECT seq, doc, data FROM updates WHERE doc = ? ORDER BY seq, part', name))) Y.applyUpdate(doc, data);
    this.docs.set(name, doc);
    for (const old of this.docs.keys()) {
      if (this.docs.size <= KEEP_DOCS) break;
      if (old !== TREE && old !== name) this.forget(old);
    }
    return doc;
  }
  forget(name) { this.docs.get(name)?.destroy(); this.docs.delete(name); }

  // 套用一筆變更並檢查它碰到的東西；不合格就丟掉記憶體裡的內容（下次從 SQLite 重新載入），丟出錯誤訊息
  accept(name, update) {
    if (name !== TREE && !validId(name)) throw new Refused('頁面不合法');
    if (update.length > MAX_UPDATE) throw new Refused('變更過大');
    const doc = this.load(name), map = doc.getMap(name === TREE ? 'pages' : 'items'), touched = new Set();
    const watch = events => {
      for (const event of events) {
        if (event.target === map) for (const key of event.keys.keys()) touched.add(key);
        else if (event.path.length) touched.add(event.path[0]);
      }
    };
    let ok = true;
    map.observeDeep(watch);
    try { Y.applyUpdate(doc, update, 'remote'); } catch { ok = false; }
    map.unobserveDeep(watch);
    ok &&= map.size <= (name === TREE ? MAX_PAGES : MAX_ITEMS) && [...touched].every(id => {
      const value = map.get(id);
      if (value === undefined) return true;
      if (!(value instanceof Y.Map)) return false;
      const plain = value.toJSON();
      return name === TREE ? validPage(id, plain) : plain.id === id && validItem(plain);
    });
    if (!ok) { this.forget(name); throw new Refused('內容不合法'); }
    const size = this.sql.exec('SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM updates WHERE doc = ?', name).one().n + update.length;
    // 累積的歷史太大時先壓縮再判斷，刪掉東西的變更不會因此送不進來
    if (size > MAX_DOC && Y.encodeStateAsUpdate(doc).length > MAX_DOC) { this.forget(name); throw new Refused('這一頁內容過大'); }
    const seq = this.seq() + 1;
    this.ctx.storage.transactionSync(() => this.write(seq, name, update));
    const rows = this.sql.exec('SELECT COUNT(DISTINCT seq) AS n FROM updates WHERE doc = ?', name).one().n;
    if (rows > COMPACT_AFTER || size > MAX_DOC) this.ctx.storage.transactionSync(() => {
      // 壓成一筆，沿用最後一筆的序號：收到過這個序號的人什麼都不缺，沒收到的人會拿到整份
      const state = Y.encodeStateAsUpdate(doc);
      this.sql.exec('DELETE FROM updates WHERE doc = ?', name);
      this.write(seq, name, state);
    });
    return seq;
  }
  write(seq, name, data) {
    chunks(data).forEach((part, i) => this.sql.exec('INSERT INTO updates (seq, part, doc, data) VALUES (?, ?, ?, ?)', seq, i, name, part));
  }

  // 序號 since 之後的變更，一次大約 BATCH；more：還有，從回傳的 seq 接著拿
  since(since) {
    const updates = [];
    let size = 0, seq = since;
    for (const row of joined(this.sql.exec('SELECT seq, doc, data FROM updates WHERE seq > ? ORDER BY seq, part', since))) {
      if (updates.length && size + row.data.length > BATCH) return { seq, updates, more: true };
      updates.push({ doc: row.doc, update: encode(row.data) });
      size += row.data.length; seq = row.seq;
    }
    return { seq, updates, more: false };
  }

  // ---------- 入口 ----------
  async fetch(request) {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case '/ws': return this.join(request);
        case '/sync': return Response.json(this.since(Number(url.searchParams.get('since')) || 0), { headers: { 'Cache-Control': 'no-store' } });
        case '/updates': {
          const doc = url.searchParams.get('doc'), update = new Uint8Array(await request.arrayBuffer());
          const seq = this.accept(doc, update);
          this.relay(doc, update, seq, url.searchParams.get('peer'));
          return Response.json({ seq });
        }
        case '/blob': return await this.blob(request, url.searchParams.get('key'));
        case '/export': return this.export();
        case '/name': this.broadcast({ type: 'name', name: (await request.json()).name }); return Response.json({});
        case '/kick': {
          const { email } = await request.json();
          for (const ws of this.ctx.getWebSockets()) if (!email || ws.deserializeAttachment()?.email === email) close(ws, 4001, 'check again');
          return Response.json({});
        }
        case '/destroy':
          for (const ws of this.ctx.getWebSockets()) close(ws, 4004, 'deleted');
          await this.ctx.storage.deleteAll();
          this.docs.clear(); this.last.clear(); this.schema();
          return Response.json({});
      }
    } catch (error) {
      if (error instanceof Refused) return Response.json({ error: error.message }, { status: 422 });
      throw error;
    }
    return new Response('not found', { status: 404 });
  }

  // 備份：頁面樹、每頁內容、圖片清單（圖片另外一張一張拿）
  export() {
    const pages = projectTree(this.load(TREE)), docs = [];
    for (const { id } of pages) docs.push({ pageId: id, items: project(this.load(id)) });
    const blobs = [...this.sql.exec('SELECT key, type FROM blobs WHERE part = 0')];
    return Response.json({ seq: this.seq(), pages, docs, blobs });
  }

  // ---------- 連線 ----------
  join(request) {
    const who = JSON.parse(decodeURIComponent(request.headers.get('X-Snake-User')));
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const peer = crypto.randomUUID(), { notebook, ...person } = who;
    server.serializeAttachment({ ...person, peer, color: colorOf(who.email), page: null });
    send(server, { type: 'hello', peer, role: who.role, name: notebook, seq: this.seq() });
    this.presence();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, raw) {
    const who = ws.deserializeAttachment();
    if (!who) return;
    if (Date.now() > who.until) { close(ws, 4001, 'check again'); return; }
    const rate = this.rates.get(ws) ?? { count: 0, since: Date.now() };
    if (Date.now() - rate.since > 1000) { rate.count = 0; rate.since = Date.now(); }
    this.rates.set(ws, rate);
    if (++rate.count > RATE) { close(ws, 1008, 'too many messages'); return; }
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE * 1.4) { close(ws, 1009, 'message too big'); return; }
    let message;
    try { message = JSON.parse(raw); } catch { close(ws, 1007, 'bad message'); return; }
    const editor = who.role === 'editor';
    if (message.type === 'update') {
      const { id, doc } = message;
      try {
        if (!editor) throw new Refused('唯讀');
        const update = decode(String(message.update)), seq = this.accept(doc, update);
        this.relay(doc, update, seq, who.peer);
        send(ws, { type: 'ack', id, seq });
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        send(ws, { type: 'reject', id, message: error.message });
      }
    } else if (message.type === 'page') {
      const page = validId(message.page) ? message.page : null;
      if (page === who.page) return;
      ws.serializeAttachment({ ...who, page });
      this.last.delete(who.peer);
      for (const other of this.ctx.getWebSockets()) {
        const them = other !== ws && other.deserializeAttachment();
        if (them && them.page === page) for (const value of Object.values(this.last.get(them.peer) ?? {})) send(ws, value);
      }
      this.presence();
    } else if (message.type === 'preview') {
      const item = message.item;
      if (!editor || (item !== null && !(item?.type === 'stroke' && item.pts?.length <= 5000 && validItem({ ...item, pts: item.pts?.length ? item.pts : [[0, 0]] })))) return;
      this.samePage(ws, who, { type: 'preview', peer: who.peer, item: item && { id: item.id, type: 'stroke', tool: item.tool, color: item.color, width: item.width, pts: item.pts } });
    } else if (message.type === 'cursor') {
      const at = finite(message.x) && finite(message.y) ? { x: message.x, y: message.y } : { x: null, y: null };
      this.remember(ws, who, { type: 'cursor', peer: who.peer, ...at });
    } else if (message.type === 'focus') {
      const sel = Array.isArray(message.sel) ? message.sel.filter(validId).slice(0, 500) : [];
      this.remember(ws, who, { type: 'focus', peer: who.peer, sel, editing: validId(message.editing) ? message.editing : null });
    }
  }
  webSocketClose(ws) { this.leave(ws); }
  webSocketError(ws) { this.leave(ws); }

  leave(ws) {
    const who = ws.deserializeAttachment();
    this.rates.delete(ws);
    if (who) this.last.delete(who.peer);
    close(ws, 1000, '');
    this.presence(ws);
  }

  remember(ws, who, value) {
    this.last.set(who.peer, { ...this.last.get(who.peer), [value.type]: value });
    this.samePage(ws, who, value);
  }
  samePage(ws, who, value) {
    if (who.page) this.broadcast(value, ws, them => them.page === who.page);
  }

  relay(doc, update, seq, peer) {
    const value = update.length > MAX_MESSAGE ? { type: 'pull', seq } : { type: 'update', doc, update: encode(update), seq };
    this.broadcast(value, null, them => them.peer !== peer);
  }

  // 身分過期的連線不再收到任何內容，關掉讓它重新確認
  broadcast(value, except = null, want = () => true) {
    const text = JSON.stringify(value);
    for (const ws of this.ctx.getWebSockets()) {
      const who = ws !== except && ws.deserializeAttachment();
      if (!who || !want(who)) continue;
      if (Date.now() > who.until) close(ws, 4001, 'check again'); else send(ws, text);
    }
  }

  // 在線名單：同一個人開好幾個分頁算一個人，各分頁在哪一頁分開記
  presence(leaving = null) {
    const people = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const who = ws !== leaving && ws.readyState === WebSocket.OPEN && ws.deserializeAttachment();
      if (!who) continue;
      if (!people.has(who.email)) people.set(who.email, { email: who.email, name: who.name, color: who.color, role: who.role, peers: {} });
      people.get(who.email).peers[who.peer] = who.page;
    }
    this.broadcast({ type: 'presence', people: [...people.values()] }, leaving);
  }

  // ---------- 圖片（分塊存在 SQLite）----------
  async blob(request, key) {
    if (!validId(key)) return Response.json({ error: 'bad key' }, { status: 400 });
    if (request.method === 'GET') {
      const rows = [...this.sql.exec('SELECT type, data FROM blobs WHERE key = ? ORDER BY part', key)];
      if (!rows.length) return Response.json({ error: 'not found' }, { status: 404 });
      return new Response(concat(rows.map(row => new Uint8Array(row.data))), { headers: {
        'Content-Type': rows[0].type, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
        // SVG 可以帶程式：直接打開這個網址時不能執行
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'Content-Disposition': 'attachment',
      } });
    }
    const type = request.headers.get('Content-Type')?.split(';')[0];
    if (!IMAGE_TYPES.includes(type)) return Response.json({ error: '不支援的圖片格式' }, { status: 422 });
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_IMAGE) return Response.json({ error: '單張圖片超過 20 MB' }, { status: 422 });
    if (this.sql.exec('SELECT COUNT(*) AS n FROM blobs WHERE key = ?', key).one().n) return Response.json({});
    const used = this.sql.exec('SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM blobs').one().n;
    if (used + bytes.length > MAX_BLOBS) return Response.json({ error: '這本筆記本的圖片已達 500 MB' }, { status: 422 });
    this.ctx.storage.transactionSync(() => {
      chunks(bytes).forEach((part, i) => this.sql.exec('INSERT INTO blobs (key, part, type, data) VALUES (?, ?, ?, ?)', key, i, type, part));
    });
    return Response.json({});
  }
}

class Refused extends Error {}
const send = (ws, value) => {
  try { if (ws.readyState === WebSocket.OPEN) ws.send(typeof value === 'string' ? value : JSON.stringify(value)); } catch { /* 正在關 */ }
};
const close = (ws, code, reason) => { try { ws.close(code, reason); } catch { /* 已經關了 */ } };
const chunks = bytes => { const out = []; for (let i = 0; i < bytes.length || !out.length; i += CHUNK) out.push(bytes.slice(i, i + CHUNK)); return out; };
const concat = parts => {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0; for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
// 分塊的列依 (seq, part) 排好，接回一筆一筆的變更
function* joined(rows) {
  let current = null;
  for (const row of rows) {
    if (current && current.seq !== row.seq) { yield { ...current, data: concat(current.parts) }; current = null; }
    current ??= { seq: row.seq, doc: row.doc, parts: [] };
    current.parts.push(new Uint8Array(row.data));
  }
  if (current) yield { ...current, data: concat(current.parts) };
}
function colorOf(text) {
  let h = 0; for (const c of String(text)) h = (h * 31 + c.charCodeAt(0)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}
