// 雲端筆記本的資料模型，前端（js/cloud.js）與 Worker（worker/notebook.js）共用。
// 一本筆記本＝一個頁面樹文件（TREE）＋每頁一個文件，都是 Y.Doc。不同物件、不同欄位各自合併；
// 同一個欄位（例如同一個文字框）同時改，以 Yjs 決定的其中一個為準。
import * as Y from 'yjs';

export const LOCAL = 'local-edit';
export const TREE = '$tree';
const PAGE_KEYS = ['title', 'parentId', 'order', 'created'];
const KEY = /^[a-zA-Z0-9_-]{1,100}$/;
const RESERVED = ['__proto__', 'constructor', 'prototype'];
const COLOR = /^#[0-9a-f]{6}$/i;
const finite = n => Number.isFinite(n) && Math.abs(n) <= 1e7;

export const validId = id => typeof id === 'string' && KEY.test(id) && !RESERVED.includes(id);
export const encode = bytes => {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let value = '';
  for (let i = 0; i < bytes.length; i += 0x8000) value += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(value);
};
export const decode = value => typeof Buffer !== 'undefined'
  ? new Uint8Array(Buffer.from(value, 'base64'))
  : Uint8Array.from(atob(value), char => char.charCodeAt(0));

// ---------- 一頁的物件 ----------
export function project(doc) {
  return [...doc.getMap('items').values()].map(value => value.toJSON())
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
    .map(({ order, ...item }) => item);
}

// 跟「畫布上次顯示的內容」比，不是跟最新的遠端內容比：手勢進行中還沒看到的遠端物件不會被這次提交刪掉
export function publish(doc, before, after) {
  const old = new Map(before.map(item => [item.id, item]));
  const next = new Map(after.map(item => [item.id, item]));
  const items = doc.getMap('items');
  let order = Math.max(0, ...[...items.values()].map(item => item.get('order') ?? 0)) + 1;
  doc.transact(() => {
    for (const id of old.keys()) if (!next.has(id)) items.delete(id);
    for (const [id, item] of next) {
      const previous = old.get(id);
      let shared = items.get(id);
      if (!shared) {
        // 對方刪掉的物件，這邊原本看得到又改了它：以刪除為準
        if (previous) continue;
        shared = new Y.Map();
        items.set(id, shared);
        shared.set('order', order++);
      }
      for (const [key, value] of Object.entries(item)) {
        if (!previous || JSON.stringify(previous[key]) !== JSON.stringify(value)) shared.set(key, structuredClone(value));
      }
      if (previous) for (const key of Object.keys(previous)) if (!(key in item)) shared.delete(key);
    }
  }, LOCAL);
}

export function validItem(item) {
  if (!item || !validId(item.id) || !['stroke', 'text', 'image'].includes(item.type)) return false;
  for (const key of ['x', 'y', 'w', 'h', 'size', 'width', 'rot']) if (item[key] !== undefined && !finite(item[key])) return false;
  if (item.type === 'stroke') {
    return Array.isArray(item.pts) && item.pts.length > 0 && item.pts.length <= 100000
      && item.pts.every(p => Array.isArray(p) && p.length === 2 && p.every(finite)) && COLOR.test(item.color);
  }
  if (!finite(item.x) || !finite(item.y)) return false;
  if (item.type === 'text') return typeof item.text === 'string' && item.text.length <= 100000;
  return validId(item.blobId);
}

// ---------- 頁面樹 ----------
const pageOf = p => ({ id: p.id, title: p.title ?? '', parentId: p.parentId ?? null, order: p.order, created: Number.isFinite(p.created) ? p.created : 0 });

// 上層被別人刪掉的頁面移到最上層；兩邊各把 A 移進 B、B 移進 A 造成的循環在 ID 最小的那頁打斷。每台裝置算出來都一樣
export function projectTree(doc) {
  const pages = [...doc.getMap('pages').entries()].map(([id, value]) => pageOf({ ...value.toJSON(), id }))
    .sort((a, b) => a.id < b.id ? -1 : 1);
  const byId = new Map(pages.map(p => [p.id, p]));
  for (const page of pages) if (page.parentId !== null && !byId.has(page.parentId)) page.parentId = null;
  for (const page of pages) {
    const seen = new Set([page.id]);
    for (let parent = page.parentId; parent !== null; parent = byId.get(parent).parentId) {
      if (parent === page.id) { page.parentId = null; break; }
      if (seen.has(parent)) break;
      seen.add(parent);
    }
  }
  return pages;
}

export function publishTree(doc, before, after) {
  const old = new Map(before.map(p => [p.id, pageOf(p)])), next = new Map(after.map(p => [p.id, pageOf(p)]));
  const pages = doc.getMap('pages');
  doc.transact(() => {
    for (const id of old.keys()) if (!next.has(id)) pages.delete(id);
    for (const [id, page] of next) {
      const previous = old.get(id);
      let shared = pages.get(id);
      if (!shared) {
        if (previous) continue;
        shared = new Y.Map(); pages.set(id, shared);
      }
      for (const key of PAGE_KEYS) if (!previous || previous[key] !== page[key]) shared.set(key, page[key]);
    }
  }, LOCAL);
}

export function validPage(id, value) {
  return validId(id) && typeof value.title === 'string' && value.title.length <= 10000 && Number.isFinite(value.order)
    && (value.parentId === null || validId(value.parentId)) && (value.created === undefined || Number.isFinite(value.created));
}
