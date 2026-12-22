// Worker 進入點：網站與 API 在 index.js；清單與分享在 library.js；每本筆記本的內容與即時協作在 notebook.js
import { DurableObject } from 'cloudflare:workers';
export { default } from './index.js';
export { Library } from './library.js';
export { NotebookRoom } from './notebook.js';

// 舊版「共用頁」的房間（2026-10）。已經沒有入口；類別留著，部署新版時裡面的資料才不會被刪掉。
// 確定不需要後，在 wrangler.jsonc 加 { "tag": "v3", "deleted_classes": ["PageRoom"] } 並拿掉這個類別。
export class PageRoom extends DurableObject {}
