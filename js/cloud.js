// 雲端筆記本：這台的 IndexedDB ↔ worker/notebook.js。整本（頁面樹＋每一頁）都會同步到這台，沒網路時照常看、照常寫，連上再補送。
// scripts/site.mjs 用 esbuild 打包成 cloud-assets/cloud.js（含 Yjs 與 QR code）。
//
// IndexedDB 的 meta：
//   ydoc:<雲端 ID>:<文件>   { update（這台有的全部內容）, pending: { 哪個 Engine: 還沒送到雲端的變更 } }，文件是頁面 ID 或 $tree
//   cloud:<雲端 ID>         { since（收到第幾號變更）, uploaded（已經在雲端的圖片）}
//   cloudPending:<雲端 ID>  有還沒送出去的文件名稱
// pages／docs／blobs 照舊存畫面要用的內容，由這裡從 Yjs 文件寫出來。
import * as Y from 'yjs';
import qrcode from 'qrcode-generator';
import { db, uid, pagesOf, newNotebook, readNotebook, addNotebook, replaceNotebook, deleteNotebook, deletePages } from './db.js';
import { renumber, cleanName } from './notebook-core.js';
import { apiUrl, request, get, send, failure } from './cloud-api.js';
import { LOCAL, TREE, encode, decode, project, publish, projectTree, publishTree } from './cloud-model.js';

const SEND_DELAY = 80;
const SAVE_DELAY = 250;
const CURSOR_EVERY = 80;
const BIG = 500 * 1024;          // 超過就改走 HTTP
const PING_EVERY = 30000;
const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
const merge = parts => parts.length === 1 ? parts[0] : Y.mergeUpdates(parts);
const imagesOf = items => items.filter(item => item.type === 'image').map(item => item.blobId);

const docKey = (cid, name) => `ydoc:${cid}:${name}`;
const stateKey = cid => 'cloud:' + cid;
const pendingKey = cid => 'cloudPending:' + cid;

// 一本筆記本的同步。on：{ status(), tree()（頁面樹變了）, render(items)（目前這頁換上新內容）, images()（有圖片下載好了）, people(), peer(id, value), preview(id, item), name(name) }
class Engine {
  constructor({ id, cloud }, on = {}) {
    this.id = id; this.cid = cloud.id; this.role = cloud.role; this.create = cloud.create ?? null; this.on = on;
    this.instance = crypto.randomUUID(); this.abort = new AbortController();
    this.entries = new Map();   // 文件 → { name, doc, pending, inflight, inherited, changed, refused }
    this.state = 'connecting'; this.message = '';
    this.since = 0; this.live = 0; this.caught = false; this.closed = false;
    this.uploaded = new Set(); this.missing = new Set(); this.people = [];
    this.inbox = Promise.resolve(); this.saving = Promise.resolve(); this.treeQueue = Promise.resolve();
    this.page = null; this.baseline = []; this.undo = null; this.sent = 0;
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.ready.catch(() => {});
  }

  get dirty() { return [...this.entries.values()].some(e => e.pending || e.inflight) || !!this.create; }
  get editable() { return this.role === 'editor' && this.state !== 'missing'; }
  setState(state, message = '') { this.state = state; this.message = message; this.on.status?.(); }

  async start() {
    const saved = await db.get('meta', stateKey(this.cid));
    this.since = saved?.since ?? 0;
    this.uploaded = new Set(saved?.uploaded ?? []);
    await this.entry(TREE);
    this.treeBase = projectTree(this.entries.get(TREE).doc);
    for (const name of await db.get('meta', pendingKey(this.cid)) ?? []) await this.entry(name);
    this.pinger = setInterval(() => this.ping(), PING_EVERY);
    this.connect();
  }

  // ---------- 文件 ----------
  entry(name) {
    const loaded = this.entries.get(name);
    if (loaded) return loaded.loading ?? Promise.resolve(loaded);
    const entry = { name, doc: new Y.Doc(), pending: null, inflight: null, inherited: {}, changed: false, refused: false };
    this.entries.set(name, entry);
    entry.loading = (async () => {
      const saved = await db.get('meta', docKey(this.cid, name));
      if (saved) {
        Y.applyUpdate(entry.doc, saved.update, 'cache');
        // 上次沒送完的（或同一台裝置別的分頁還沒送的）一起送；重複送不會有副作用
        entry.inherited = saved.pending ?? {};
        const left = Object.values(entry.inherited);
        if (left.length) entry.pending = merge(left);
      }
      entry.doc.on('update', (update, origin) => {
        entry.changed = true;
        if (origin === LOCAL || origin === this.undo) {
          entry.pending = entry.pending ? merge([entry.pending, update]) : update;
          this.scheduleSend();
        }
        this.scheduleSave();
      });
      entry.loading = null;
      return entry;
    })();
    return entry.loading;
  }

  // 拿到文件後馬上（中間沒有 await）做 fn：等待的時候可能剛好被 release 放掉，那就重拿
  async use(name, fn) {
    for (;;) {
      const e = await this.entry(name);
      if (this.entries.get(name) === e) return fn(e);
    }
  }

  // 用不到的頁面從記憶體放掉
  release() {
    for (const [name, e] of this.entries) {
      if (name === TREE || name === this.page || e.loading || e.pending || e.inflight || e.changed) continue;
      e.doc.destroy(); this.entries.delete(name);
    }
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.save().catch(error => this.setState('error', '這台存不進去：' + error.message)), SAVE_DELAY);
  }

  // 先存內容，再存「收到第幾號」：中途被關掉只會重複下載，不會漏
  save() {
    clearTimeout(this.saveTimer); this.saveTimer = null;
    this.saving = this.saving.catch(() => {}).then(async () => {
      const since = this.since;
      for (const e of [...this.entries.values()]) if (e.changed && !e.loading) {
        try { await this.saveEntry(e); } catch (error) { e.changed = true; throw error; }
      }
      await db.update('meta', stateKey(this.cid), old => ({ since: Math.max(old?.since ?? 0, since), uploaded: [...new Set([...(old?.uploaded ?? []), ...this.uploaded])] }));
      this.release();
    });
    return this.saving;
  }

  async saveEntry(e) {
    e.changed = false;
    const update = Y.encodeStateAsUpdate(e.doc), waiting = [e.inflight?.update, e.pending].filter(Boolean);
    const mine = waiting.length ? merge(waiting) : null, inherited = e.inherited;
    let left = false;
    await db.update('meta', docKey(this.cid, e.name), old => {
      const pending = { ...(old?.pending ?? {}) };
      if (mine) pending[this.instance] = mine;
      else {
        delete pending[this.instance];
        // 只清掉載入時接手、現在已經送完的；別的分頁之後又改的留著
        for (const [key, value] of Object.entries(inherited)) if (pending[key] && same(pending[key], value)) delete pending[key];
      }
      left = Object.keys(pending).length > 0;
      return { update: old ? merge([old.update, update]) : update, pending };
    });
    if (!mine && e.inherited === inherited) e.inherited = {};
    await db.update('meta', pendingKey(this.cid), old => {
      const names = new Set(old ?? []);
      if (left) names.add(e.name); else names.delete(e.name);
      return [...names];
    });
    // 沒開著的頁面：把內容寫成畫面用的格式（搜尋、匯出、離線打開都靠它）
    if (e.name !== TREE && e.name !== this.page) {
      const items = project(e.doc);
      const old = await db.get('docs', e.name);
      await db.put('docs', { pageId: e.name, items, view: old?.view ?? { x: 40, y: 40, s: 1 } });
      this.want(items);
    }
  }

  // ---------- 連線 ----------
  async connect() {
    clearTimeout(this.retryTimer);
    if (this.closed || this.ws) return;
    this.setState('connecting');
    try {
      if (this.create) {
        await send('POST', 'notebooks', { id: this.cid, name: this.create });
        this.create = null;
        await db.update('notebooks', this.id, nb => nb && { ...nb, cloud: { ...nb.cloud, create: undefined } });
      }
    } catch (error) { this.failed(error); return; }
    if (this.closed || this.ws) return;
    const url = apiUrl(`notebooks/${this.cid}/ws`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = this.ws = new WebSocket(url);
    let greeted = false;
    ws.onmessage = event => {
      if (event.data === 'pong') { clearTimeout(this.pongTimer); return; }
      greeted = true;
      const message = JSON.parse(event.data);
      this.inbox = this.inbox.then(() => this.receive(ws, message)).catch(error => { console.error(error); ws.close(); });
    };
    ws.onclose = event => {
      if (this.ws !== ws) return;
      this.ws = null; this.caught = false; this.peer = null;
      clearTimeout(this.pongTimer); clearTimeout(this.ackTimer);
      for (const e of this.entries.values()) this.unsend(e);
      this.setPeople([]);
      if (this.closed) return;
      if (event.code === 4001 && greeted) { this.retryTimer = setTimeout(() => this.connect(), 200); return; }
      // 連不上的原因（沒網路、登入過期、沒分享給我了）WebSocket 看不到，用一般請求問一次
      if (greeted) { this.setState('offline'); this.retry(); return; }
      get(`notebooks/${this.cid}/sync?since=${Number.MAX_SAFE_INTEGER}`).then(() => { this.setState('offline'); this.retry(); }, error => this.failed(error));
    };
  }

  failed(error) {
    if (this.closed) return;
    const state = { signin: 'signin', missing: 'missing', denied: 'missing', offline: 'offline' }[error.code] ?? 'error';
    this.setState(state, error.message);
    this.rejectReady(error);
    if (state !== 'missing') this.retry();
  }

  // 連不上時越等越久再試（2 秒起，最多 30 秒）
  retry() {
    if (this.closed) return;
    this.delay = Math.min(30000, (this.delay ?? 1000) * 2);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), this.delay);
  }
  wake() { if (!this.closed && !this.ws) { this.delay = null; this.connect(); } else this.ping(); }

  // 手機睡醒後連線常常已經斷了但瀏覽器不知道：沒有回應就重連
  ping() {
    if (document.hidden || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send('ping');
    clearTimeout(this.pongTimer);
    const ws = this.ws;
    this.pongTimer = setTimeout(() => this.drop(ws), 8000);
  }
  // 斷掉的連線 close() 可能很久才觸發 onclose，直接當作已經關了
  drop(ws) { if (this.ws !== ws) return; const closed = ws.onclose; ws.onclose = null; ws.close(); closed({ code: 1006 }); }

  async receive(ws, message) {
    if (this.closed || this.ws !== ws) return;
    const { type } = message;
    if (type === 'hello') {
      this.peer = message.peer; this.delay = null;
      if (message.role !== this.role) {
        this.role = message.role;
        await db.update('notebooks', this.id, nb => nb && { ...nb, cloud: { ...nb.cloud, role: this.role } });
      }
      this.on.name?.(message.name);
      // 雲端比這台記得的還舊（資料被還原過）：從頭對一次，這台有的全部送上去
      if (message.seq < this.since) { this.since = 0; await this.resendAll(); }
      this.send({ type: 'page', page: this.page });
      this.lastFocus = null;
      await this.pull();
    } else if (type === 'update') {
      await this.apply(message.doc, decode(message.update));
      this.advance(message.seq);
    } else if (type === 'pull') await this.pull();
    else if (type === 'ack') { this.acked(message.id); this.advance(message.seq); }
    else if (type === 'reject') this.rejected(message.id, message.message);
    else if (type === 'presence') this.setPeople(message.people);
    else if (type === 'name') this.on.name?.(message.name);
    else if (type === 'cursor') this.on.peer?.(message.peer, { x: message.x, y: message.y });
    else if (type === 'focus') this.on.peer?.(message.peer, { sel: message.sel, editing: message.editing });
    else if (type === 'preview') this.on.preview?.(message.peer, message.item);
  }

  async pull() {
    this.caught = false;
    const ws = this.ws;
    for (let more = true; more;) {
      let batch;
      try { batch = await this.request(`sync?since=${this.since}`).then(response => response.json()); }
      catch (error) {
        if (this.ws === ws) { this.ws = null; ws.onclose = null; ws.close(); this.setPeople([]); this.failed(error); }
        return;
      }
      for (const { doc, update } of batch.updates) await this.apply(doc, decode(update));
      if (this.ws !== ws || this.closed) return;
      this.since = Math.max(this.since, batch.seq);
      more = batch.more;
      if (batch.updates.length) await this.save();
    }
    this.caught = true;
    this.since = Math.max(this.since, this.live);
    this.setState('ready');
    this.resolveReady();
    this.scheduleSend(0);
    this.scanImages();
  }
  // 對帳完之前收到的即時變更先記著號碼，不能跳過中間還沒下載的
  advance(seq) {
    this.live = Math.max(this.live, seq);
    if (this.caught) { this.since = Math.max(this.since, seq); this.scheduleSave(); }
  }

  async apply(name, update) {
    await this.use(name, e => Y.applyUpdate(e.doc, update, 'remote'));
    if (name === TREE) await this.applyTree();
    else if (name === this.page) this.stale = true;
  }

  async resendAll() {
    const prefix = docKey(this.cid, '');
    for (const key of await db.keys('meta')) if (typeof key === 'string' && key.startsWith(prefix)) {
      await this.use(key.slice(prefix.length), e => { e.pending = Y.encodeStateAsUpdate(e.doc); e.changed = true; });
    }
    this.uploaded.clear();
    await db.update('meta', stateKey(this.cid), () => ({ since: 0, uploaded: [] }));
    await this.save();
  }

  request(path, options) { return request(`notebooks/${this.cid}/${path}`, { timeout: 300000, signal: this.abort.signal, ...options }); }

  // ---------- 送出 ----------
  send(value) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(value)); }

  scheduleSend(delay = SEND_DELAY) {
    this.on.status?.();
    clearTimeout(this.sendTimer);
    this.sendTimer = setTimeout(() => this.flush().catch(error => this.failedSend(error)), delay);
  }

  async flush() {
    if (!this.caught || !this.editable || this.flushing) { this.again = this.flushing; return; }
    this.flushing = true;
    try {
      for (const e of [...this.entries.values()]) {
        if (!e.pending || e.inflight || e.refused || e.loading) continue;
        // 圖片先上傳，別人收到這一頁時才拿得到
        if (e.name !== TREE) await this.upload(imagesOf(project(e.doc)));
        if (!this.caught) return;
        if (!e.pending || e.inflight) continue;
        const id = ++this.sent, update = e.pending;
        e.inflight = { id, update }; e.pending = null;
        if (update.length > BIG) {
          const query = new URLSearchParams({ doc: e.name, peer: this.peer ?? '' });
          try {
            await this.request('updates?' + query, { method: 'POST', body: update, type: 'application/octet-stream' });
            this.acked(id);
          } catch (error) {
            if (error.code !== 'refused') { this.unsend(e); throw error; }
            this.rejected(id, error.message);
          }
        } else {
          this.send({ type: 'update', id, doc: e.name, update: encode(update) });
          clearTimeout(this.ackTimer);
          const ws = this.ws;
          this.ackTimer = setTimeout(() => this.drop(ws), 20000);
        }
      }
    } finally {
      this.flushing = false;
      if (this.again) { this.again = false; this.scheduleSend(); }
    }
  }
  failedSend(error) {
    if (error.code === 'refused') { this.setState('error', error.message); return; }
    if (this.ws) this.drop(this.ws);
  }

  // 沒收到確認就斷線：放回去，連上再送一次
  unsend(e) {
    if (!e.inflight) return;
    e.pending = e.pending ? merge([e.inflight.update, e.pending]) : e.inflight.update;
    e.inflight = null; e.changed = true;
  }
  acked(id) {
    const e = [...this.entries.values()].find(entry => entry.inflight?.id === id);
    if (!e) return;
    e.inflight = null; e.changed = true;
    if (![...this.entries.values()].some(entry => entry.inflight)) clearTimeout(this.ackTimer);
    this.scheduleSave();
    if (e.pending) this.scheduleSend(0); else this.on.status?.();
    if (!this.dirty) this.resolveIdle?.();
  }
  rejected(id, message) {
    const e = [...this.entries.values()].find(entry => entry.inflight?.id === id);
    clearTimeout(this.ackTimer);
    if (e) { this.unsend(e); e.refused = true; this.scheduleSave(); }
    this.setState('error', '雲端不收這一頁：' + message);
  }
  // 全部送完（或確定送不出去）
  async idle(timeout = 60000) {
    await this.ready;
    if (this.dirty) await Promise.race([new Promise(resolve => { this.resolveIdle = resolve; }), new Promise(resolve => setTimeout(resolve, timeout))]);
  }

  // ---------- 圖片 ----------
  async upload(ids) {
    for (const id of new Set(ids)) {
      if (this.uploaded.has(id)) continue;
      const blob = await db.get('blobs', id);
      if (!blob) continue;  // 這台還沒下載到的，一定是雲端本來就有的
      await this.request('blobs/' + id, { method: 'PUT', body: blob, type: blob.type || 'image/png' });
      this.uploaded.add(id);
    }
  }
  // 排進下載：這台沒有的圖片
  want(items) { for (const id of imagesOf(items)) this.missing.add(id); if (this.missing.size && this.caught) this.download(); }
  async scanImages() {
    const have = new Set(await db.keys('blobs'));
    for (const { id } of await pagesOf(this.id)) for (const blob of imagesOf((await db.get('docs', id))?.items ?? [])) {
      if (have.has(blob)) this.missing.delete(blob); else this.missing.add(blob);
    }
    if (this.missing.size) this.download();
  }
  async download() {
    if (this.downloading) return;
    this.downloading = true;
    let got = false;
    try {
      while (this.missing.size && this.caught && !this.closed) {
        const [id] = this.missing;
        this.missing.delete(id);
        if (await db.get('blobs', id)) continue;
        try {
          const blob = await this.request('blobs/' + id).then(response => response.blob());
          await db.put('blobs', blob, id);
          this.uploaded.add(id); got = true;
          this.on.images?.();
        } catch (error) { if (error.code !== 'missing') break; }  // 其他原因等下次連上再掃一次
      }
    } finally { this.downloading = false; if (got) this.scheduleSave(); }
  }

  // ---------- 頁面樹 ----------
  // 這台改了頁面樹（已經寫進 pages）：跟上次的樣子比，把差別送出去。
  // 跟 applyTree 排隊做，而且從 IndexedDB 讀：不會把剛收到、畫面還沒更新到的頁面當成被刪掉
  treeChanged() {
    return this.treeQueue = this.treeQueue.then(async () => {
      if (!this.editable || this.closed) return;
      const pages = await pagesOf(this.id), { doc } = await this.entry(TREE);
      publishTree(doc, this.treeBase, pages);
      this.treeBase = projectTree(doc);
    });
  }
  applyTree() {
    return this.treeQueue = this.treeQueue.then(async () => {
      const { doc } = await this.entry(TREE), next = projectTree(doc);
      if (JSON.stringify(next) === JSON.stringify(this.treeBase) && await this.treeWritten(next)) return;
      const old = new Map((await pagesOf(this.id)).map(p => [p.id, p])), keep = new Set(next.map(p => p.id));
      for (const page of next) await db.put('pages', { open: true, ...old.get(page.id), ...page, notebookId: this.id });
      const gone = [...old.keys()].filter(id => !keep.has(id));
      if (gone.length) await deletePages(gone);
      this.treeBase = next;
      this.on.tree?.();
    });
  }
  async treeWritten(pages) {
    const have = new Set((await pagesOf(this.id)).map(p => p.id));
    return have.size === pages.length && pages.every(p => have.has(p.id));
  }

  // ---------- 目前開著的這一頁 ----------
  async attach(page) {
    const e = await this.use(page, entry => { this.page = page; return entry; });
    this.stale = false;
    this.baseline = project(e.doc);
    this.undo = new Y.UndoManager(e.doc.getMap('items'), { trackedOrigins: new Set([LOCAL]), captureTimeout: 300 });
    this.undo.on('stack-item-added', () => this.on.history?.());
    this.undo.on('stack-item-popped', () => this.on.history?.());
    this.send({ type: 'page', page }); this.lastFocus = null;
    this.want(this.baseline);
    return this.baseline;
  }
  detach() {
    this.undo?.destroy(); this.undo = null;
    const e = this.entries.get(this.page);
    if (e) { e.changed = true; this.scheduleSave(); }
    this.page = null; this.baseline = [];
    this.send({ type: 'page', page: null });
  }
  changed(items) {
    if (!this.page || !this.editable) return;
    publish(this.entries.get(this.page).doc, this.baseline, items);
    this.baseline = structuredClone(items);
  }
  // 有還沒畫出來的遠端變更就回傳新內容
  fresh() {
    if (!this.stale || !this.page) return null;
    this.stale = false;
    const items = project(this.entries.get(this.page).doc);
    if (JSON.stringify(items) === JSON.stringify(this.baseline)) return null;
    this.baseline = structuredClone(items);
    this.want(items);
    return items;
  }

  // ---------- 其他人 ----------
  setPeople(people) { this.people = people; this.on.people?.(); }
  // 有沒有別的分頁開著同一頁：沒有就不送游標、選取與預覽
  get watched() {
    return this.caught && !!this.page && this.people.some(person => Object.entries(person.peers).some(([peer, page]) => peer !== this.peer && page === this.page));
  }
  sendCursor(point) {
    clearTimeout(this.cursorTimer);
    if (!this.watched) return;
    const go = () => { this.lastCursor = Date.now(); this.send({ type: 'cursor', x: point?.x ?? null, y: point?.y ?? null }); };
    if (!point || Date.now() - (this.lastCursor ?? 0) >= CURSOR_EVERY) go(); else this.cursorTimer = setTimeout(go, CURSOR_EVERY);
  }
  sendFocus(value) {
    const text = JSON.stringify(value);
    if (!this.watched || text === this.lastFocus) return;
    this.lastFocus = text; this.send({ type: 'focus', ...value });
  }
  sendPreview(item) {
    if (!this.watched || (!item && !this.previewing)) return;
    this.previewing = !!item; this.send({ type: 'preview', item });
  }

  async stop() {
    if (this.page) this.detach();
    for (const name of ['sendTimer', 'retryTimer', 'ackTimer', 'cursorTimer', 'pongTimer']) clearTimeout(this[name]);
    clearInterval(this.pinger);
    // 不等網路：還沒送完的已經存在這台，之後由 drain 補送
    await this.treeQueue;
    this.closed = true;
    this.abort.abort();
    await this.inbox;
    const ws = this.ws; this.ws = null; ws?.close();
    for (const e of this.entries.values()) this.unsend(e);
    await this.save();
    for (const e of this.entries.values()) e.doc.destroy();
  }
}

// ---------- 給 main.js、notebook-ui.js 用的介面 ----------
// onStatus()、onTree(id)、onPeople()、onName(id, name)、onSaved()：畫面要更新的時候
export async function setupCloud({ board, onStatus, onTree, onPeople, onName }) {
  let engine = null, drawTimer = null, draining = null;

  const on = {
    status: onStatus, people: () => { drawPeople(); onPeople(); },
    tree: () => onTree(engine?.id),
    name: name => onName(engine?.id, name),
    history: () => board._history(),
    images: () => { if (engine?.page) board.refreshImages(); },
    peer: (id, value) => { const person = personOf(id); board.setPeer(id, { name: person?.name ?? '', color: person?.color, ...value }); },
    preview: (id, item) => board.preview(id, item),
  };
  const personOf = peer => engine?.people.find(person => peer in person.peers);
  // 離開這一頁的人，游標跟著消失
  function drawPeople() {
    for (const id of [...(board.peers?.keys() ?? [])]) if (personOf(id)?.peers[id] !== engine?.page) board.setPeer(id, null);
    for (const id of [...(board.previews?.keys() ?? [])]) if (personOf(id)?.peers[id] !== engine?.page) board.preview(id, null);
  }

  // 收到的變更：手勢或打字進行中先不換畫面
  function draw() {
    if (!engine?.page) return;
    if (!board.action && !board.editing) {
      const items = engine.fresh();
      if (items) {
        board.applyRemote(items);
        db.put('docs', { pageId: engine.page, items: board.items, view: board.view });
      }
    }
    engine.sendFocus({ sel: [...board.sel].slice(0, 500), editing: board.editing?.id ?? null });
    const action = board.action;
    if (action?.kind !== 'draw') { engine.sendPreview(null); return; }
    // 只是預覽：很長的筆跡抽樣送出，放開後的完整筆跡才是正式內容
    const step = Math.max(1, Math.ceil(action.item.pts.length / 1500));
    engine.sendPreview({ ...action.item, pts: action.item.pts.filter((_, i) => i % step === 0) });
  }
  const pointer = event => engine?.sendCursor(event.type === 'pointerleave' ? null : board.toWorld(event.clientX, event.clientY));
  board.vp.addEventListener('pointermove', pointer);
  board.vp.addEventListener('pointerleave', pointer);

  async function drainAll() {
    for (const nb of await db.getAll('notebooks')) {
      if (!nb.cloud || nb.id === engine?.id) continue;
      if (!nb.cloud.create && !(await db.get('meta', pendingKey(nb.cloud.id)))?.length) continue;
      const temp = new Engine(nb);
      try { await temp.start(); await temp.idle(); } catch { /* 下次再試 */ } finally { await temp.stop(); }
    }
  }

  const cloud = {
    get active() { return engine; },
    get me() { return engine?.peer ?? null; },
    qr(text) {
      const code = qrcode(0, 'M');
      code.addData(text); code.make();
      return code.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
    },

    // 換到另一本筆記本：雲端的開始同步，其他的就只是停掉
    async open(nb) {
      await cloud.close();
      if (!nb?.cloud) { onStatus(); return; }
      engine = new Engine(nb, on);
      await engine.start();
    },
    async close() {
      const old = engine;
      if (!old) return;
      await cloud.leavePage();
      engine = null;
      await old.stop();
    },
    // 開一頁：畫布換成雲端文件的內容，復原只復原自己的
    async openPage(id) {
      if (!engine) return;
      const items = await engine.attach(id);
      if (JSON.stringify(items) !== JSON.stringify(board.items)) board.applyRemote(items);
      const { undo } = engine;
      const step = redo => { board.commitText(); if (redo) undo.redo(); else undo.undo(); engine.stale = true; draw(); };
      board.historyDelegate = { undo: () => step(false), redo: () => step(true), state: () => [undo.undoStack.length > 0, undo.redoStack.length > 0] };
      board.setReadOnly(!engine.editable);
      board._history();
      drawTimer = setInterval(draw, 60);
    },
    async leavePage() {
      clearInterval(drawTimer);
      if (engine?.page) engine.detach();
      board.historyDelegate = null; board.clearPreviews(); board.setReadOnly(false);
    },
    changed() { engine?.changed(board.items); },
    treeChanged: () => engine?.treeChanged(),
    save: () => engine?.save(),
    wake: () => engine?.wake(),

    // 第一次打開別台裝置建立的雲端筆記本：整本下載完才算數，不會留下半本
    async download({ id: cid, name, role }) {
      const nb = newNotebook(cid, cleanName(name), { cloud: { id: cid, role } });
      await addNotebook(nb, { pages: [], docs: [], blobs: new Map() });
      const temp = new Engine(nb);
      try {
        await temp.start(); await temp.ready; await temp.stop();
        if (!(await pagesOf(nb.id)).length && role !== 'editor') throw failure('這本筆記本還沒有內容', 'error');
      } catch (error) { await temp.stop(); await cloud.forget(nb); throw error; }
      return nb.id;
    },

    // 這台的筆記本 → 雲端筆記本。頁面與圖片換上新的 ID：同一本如果別台裝置有舊副本，之後打開雲端這本才不會蓋掉它
    async upload(id) {
      const nb = await db.get('notebooks', id), cid = uid();
      const content = renumber(await withDocs(await readNotebook(id)));
      const put = (name, doc) => { const update = Y.encodeStateAsUpdate(doc); doc.destroy(); return db.put('meta', { update, pending: { upload: update } }, docKey(cid, name)); };
      const tree = new Y.Doc();
      publishTree(tree, [], content.pages);
      await put(TREE, tree);
      for (const { pageId, items } of content.docs) { const doc = new Y.Doc(); publish(doc, [], items); await put(pageId, doc); }
      await db.put('meta', [TREE, ...content.pages.map(p => p.id)], pendingKey(cid));
      const index = (await pagesOf(id)).findIndex(p => p.id === nb.lastPage);
      const { drive, savedChanges, fileIds, ...rest } = nb;
      const record = { ...rest, local: null, lastPage: content.pages[index]?.id ?? null, cloud: { id: cid, role: 'editor', create: nb.name } };
      if (!await replaceNotebook(record, content, nb.changes)) { await cloud.forget({ cloud: record.cloud }); throw new Error('內容剛剛又有變更，請再試一次'); }
    },

    // 沒開著的筆記本有還沒送出去的變更：趁連得上補送
    drain() { return draining ??= drainAll().finally(() => { draining = null; }); },
    pending: async nb => !!nb.cloud.create || !!(await db.get('meta', pendingKey(nb.cloud.id)))?.length,

    // 從這台移除（雲端不受影響）
    async forget(nb) {
      const prefix = docKey(nb.cloud.id, '');
      for (const key of await db.keys('meta')) if (typeof key === 'string' && (key.startsWith(prefix) || key === stateKey(nb.cloud.id) || key === pendingKey(nb.cloud.id))) await db.del('meta', key);
      if (nb.id) await deleteNotebook(nb.id);
    },
  };

  window.addEventListener('online', () => cloud.wake());
  document.addEventListener('visibilitychange', () => { if (document.hidden) cloud.save(); else cloud.wake(); });
  window.addEventListener('pagehide', () => cloud.save());
  return cloud;
}

// 還沒編輯過的頁面沒有 doc，補上空白內容
async function withDocs({ pages, docs, blobs }) {
  const byPage = new Map(docs.map(d => [d.pageId, d]));
  return { pages, blobs, docs: pages.map(p => ({ pageId: p.id, items: byPage.get(p.id)?.items ?? [], view: byPage.get(p.id)?.view ?? { x: 40, y: 40, s: 1 } })) };
}
