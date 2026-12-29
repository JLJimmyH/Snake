// 無限畫布：手寫(SVG) / 文字框 / 圖片，雙指縮放平移，復原重做
// 座標系：item 都存「世界座標」，畫面用 translate(x,y) scale(s) 呈現
import { db, uid } from './db.js';
import { isDark, readableInk } from './color.js';
import { renderMarkdown, sourceOffset, toggleTask, blockSource } from './markdown.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const MENU_HOLD = 550;  // 手機按住多久出現選單（毫秒）
const MIN_S = 0.1, MAX_S = 8, GRID = 24, HISTORY = 100;
const SNAP_PX = 8;      // 吸附距離（螢幕像素）
const PALM_GRACE = 300; // 觸控筆離開後這段時間（毫秒）內的觸控仍當成手掌
// 觸控板捏合的 deltaY 很小，照原比例縮放才跟手；滑鼠滾輪一格約 100，限制成一格約 10%
const WHEEL_ZOOM_MAX = 10;
// 一次至少 WHEEL_NOTCH px 的滾動視為「一格一格」的滾輪，用時間常數 WHEEL_GLIDE 毫秒的動畫滑過去；
// 拇指滾輪 WHEEL_BOTH 毫秒內也在滾（兩個滾輪一起用）時改用 WHEEL_GLIDE_BOTH，讓相鄰兩格接得起來
const WHEEL_NOTCH = 50, WHEEL_GLIDE = 40, WHEEL_GLIDE_BOTH = 100, WHEEL_BOTH = 200;
// Chrome 改判的那一格，會在拇指滾輪事件之後 WHEEL_SWAPPED 毫秒內出現。這個改判只有 Windows 版 Chromium 有
const WHEEL_SWAPPED = 32;
const MAC = /Mac/.test(navigator.platform ?? '');
const WIN_CHROMIUM = /Windows/.test(navigator.userAgent) && /Chrome\//.test(navigator.userAgent);
const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];
const DIRS = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const FULL = { x: 0, y: 0, w: 1, h: 1 }; // 圖片沒裁切
// 文字框可選的字體；沒設定＝跟介面一樣的字體
export const FONTS = {
  serif: '"Noto Serif TC", "PMingLiU", "新細明體", "Songti TC", serif',
  kai: '"BiauKai", "DFKai-SB", "標楷體", "Kaiti TC", "KaiTi", serif',
  mono: 'ui-monospace, Consolas, "Courier New", monospace',
};
const PAPER = '#ffffff'; // 列印／匯出 PDF 的紙色
const BORDER = '#1f2937', BORDER_W = 2; // 只選粗細或樣式、還沒有框線時的顏色；沒存粗細時的粗細
const INDENT = '    ';  // Tab 插入的空白
// 便條（card: true 的文字框）：兩種標準寬度，兩張半寬加一個間距＝一張全寬，手機一個畫面剛好放得下；位置對齊 UNIT 的格子
export const NOTE = { half: 168, full: 352, gap: 16, size: 16 };
export const NOTE_COLORS = ['#fff3b0', '#ffdfc8', '#ffd9e3', '#e7dcff', '#d6e8ff', '#d9f2e1', '#ffffff', '#eceef1'];
const UNIT = 8, CARD_RADIUS = 14;
const grid = n => Math.round(n / UNIT) * UNIT;
// 一整行（不是畫面上折行後的一行）的頭尾；Firefox 的 Selection.modify 不認得 paragraphboundary
const LINE = /Firefox\//.test(navigator.userAgent) ? 'lineboundary' : 'paragraphboundary';

// 文字框的框線、底色、字色。框線畫在框外（outline），不影響文字框大小和換行；
// 有底色時字色對底色挑，沒指定字色就看底色深淺用深字或淺字。canvas＝框線外面的底色
function textLook(it, canvas) {
  const under = it.fill ?? canvas;
  return {
    color: it.color ? readableInk(it.color, under) : it.fill ? (isDark(it.fill) ? '#f3f4f6' : '#1f2937') : '',
    backgroundColor: it.fill ?? '',
    outline: it.border ? `${it.borderW ?? BORDER_W}px ${it.borderStyle ?? 'solid'} ${readableInk(it.border, canvas)}` : '',
  };
}

const r1 = n => Math.round(n * 10) / 10;
const r2 = n => Math.round(n * 100) / 100;
const RAD = Math.PI / 180;
// 角度換到 -180～180
const normDeg = d => r1(((d + 180) % 360 + 360) % 360 - 180);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function h(tag, cls) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

// 以中點二次曲線平滑筆跡
function pathData(pts) {
  const [x0, y0] = pts[0];
  if (pts.length === 1) return `M${x0} ${y0}l0.01 0`;
  let d = `M${x0} ${y0}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x, y] = pts[i], [nx, ny] = pts[i + 1];
    d += `Q${x} ${y} ${r1((x + nx) / 2)} ${r1((y + ny) / 2)}`;
  }
  const [lx, ly] = pts[pts.length - 1];
  return d + `L${lx} ${ly}`;
}

// 依寬度逐字換行（中文沒有空白可以斷）
function wrapText(ctx, text, width) {
  const out = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const ch of para) {
      if (line && width > 0 && ctx.measureText(line + ch).width > width) { out.push(line); line = ''; }
      line += ch;
    }
    out.push(line);
  }
  return out;
}

// .text-body → renderMarkdown 回傳的位置對照（編輯中的文字框沒有）
const sources = new WeakMap();

const boxes = new WeakMap();
function bbox(it) {
  let b = boxes.get(it);
  if (!b) {
    b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of it.pts) {
      b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y);
      b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
    }
    boxes.set(it, b);
  }
  return b;
}

function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 ? clamp(((p.x - a[0]) * dx + (p.y - a[1]) * dy) / l2, 0, 1) : 0;
  return Math.hypot(p.x - (a[0] + t * dx), p.y - (a[1] + t * dy));
}

function strokeHit(it, p, r) {
  const rr = r + it.width / 2;
  const b = bbox(it);
  if (p.x < b[0] - rr || p.x > b[2] + rr || p.y < b[1] - rr || p.y > b[3] + rr) return false;
  const pts = it.pts;
  if (pts.length === 1) return Math.hypot(p.x - pts[0][0], p.y - pts[0][1]) <= rr;
  for (let i = 1; i < pts.length; i++) if (segDist(p, pts[i - 1], pts[i]) <= rr) return true;
  return false;
}

// 世界座標 → 圖片自己的座標（以中心為原點、沒旋轉）
function imageLocal(it, p) {
  const r = -(it.rot ?? 0) * RAD, dx = p.x - (it.x + it.w / 2), dy = p.y - (it.y + it.h / 2);
  return { x: dx * Math.cos(r) - dy * Math.sin(r), y: dx * Math.sin(r) + dy * Math.cos(r) };
}

function inPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// 從折線挖掉圓 (c, R) 覆蓋的部分，回傳剩下的片段；完全沒碰到回傳 null
function cutStroke(pts, c, R) {
  const R2 = R * R;
  const inside = p => (p[0] - c.x) ** 2 + (p[1] - c.y) ** 2 <= R2;
  if (pts.length === 1) return inside(pts[0]) ? [] : null;
  const out = [];
  let cur = inside(pts[0]) ? null : [pts[0]];
  let touched = !cur;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const dx = b[0] - a[0], dy = b[1] - a[1], fx = a[0] - c.x, fy = a[1] - c.y;
    const A = dx * dx + dy * dy, B = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - R2;
    const disc = B * B - 4 * A * C;
    let lo = 1, hi = 0;
    if (A > 0 && disc > 0) {
      const s = Math.sqrt(disc);
      lo = Math.max(0, (-B - s) / (2 * A));
      hi = Math.min(1, (-B + s) / (2 * A));
    } else if (A === 0 && C <= 0) {
      lo = 0; hi = 1;
    }
    if (lo >= hi) {
      (cur ??= [a]).push(b);
      continue;
    }
    touched = true;
    const at = t => [r1(a[0] + dx * t), r1(a[1] + dy * t)];
    if (lo > 0) (cur ??= [a]).push(at(lo));
    if (cur && cur.length >= 2) out.push(cur);
    cur = hi < 1 ? [at(hi), b] : null;
  }
  if (cur && cur.length >= 2) out.push(cur);
  return touched ? out : null;
}

// 手機照片動輒 4000px / 5MB，先縮到 2000px 內再存
async function prepareImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('無法讀取圖片'));
      i.src = url;
    });
    const w = img.naturalWidth, ht = img.naturalHeight;
    const k = Math.min(1, 2000 / Math.max(w, ht));
    if (k === 1 && file.size < 1.5e6) return { blob: file, w, h: ht };
    const c = document.createElement('canvas');
    c.width = Math.round(w * k);
    c.height = Math.round(ht * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    const blob = await new Promise(resolve => c.toBlob(resolve, type, 0.85));
    return { blob: blob || file, w: c.width, h: c.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export class Board {
  constructor(vp, cb = {}) {
    this.vp = vp;
    this.cb = cb;
    this.world = h('div', 'world');
    this.imgLayer = h('div', 'layer');
    this.svg = document.createElementNS(SVGNS, 'svg');
    this.svg.setAttribute('class', 'ink');
    this.textLayer = h('div', 'layer');
    this.uiLayer = h('div', 'layer');
    this.selBox = h('div', 'sel-box');
    this.selBox.hidden = true;
    for (const direction of [...DIRS, 'rotate']) {
      const handle = h('button', 'sel-handle');
      handle.dataset.transform = direction;
      handle.title = direction === 'rotate' ? '拖曳旋轉' : '拖曳縮放';
      handle.setAttribute('aria-label', direction === 'rotate' ? '旋轉' : '縮放 ' + direction);
      this.selBox.append(handle);
    }
    this.groupBox = h('div', 'group-box');  // 淡淡的外框：接下來新增的東西會加進這一組，或選到的東西屬於這一組
    this.groupBox.hidden = true;
    this.uiLayer.append(this.groupBox, this.selBox);
    this.peerLayer = h('div', 'layer peer-layer');  // 即時協作：其他人的游標與選取
    this.world.append(this.imgLayer, this.svg, this.textLayer, this.uiLayer, this.peerLayer);
    this.cursor = h('div', 'eraser-cursor');
    this.cursor.hidden = true;
    vp.append(this.world, this.cursor);

    this.items = [];          // 視為不可變：要改某個 item 先 _own() 複製
    this.els = new Map();     // item.id -> DOM
    this.urls = new Map();    // blobId -> objectURL
    this.view = { x: 0, y: 0, s: 1 };
    this.anim = 0;            // animateView 的 requestAnimationFrame id
    this.style = {
      pen: { color: '#1f2937', width: 3 },
      hl: { color: '#fde047', width: 20 },
      eraser: { mode: 'partial', width: 12 }, // width = 螢幕上的半徑
      text: { size: 18 },                      // 新文字框的字級與格式（bold、italic、color、font）
    };
    this.cropping = null;     // 裁切中的圖片：{ id, crop }，crop 是還沒套用的裁切範圍
    this.canvas = '#ffffff';  // 畫布底色，由 setCanvas 設定
    this.darkCanvas = false;
    this.mouseMode = false;   // 滑鼠模式：點到物件直接選取並拖動，空白處拖曳＝框選
    this.spacePan = false;    // 按住空白鍵：左鍵拖曳＝移動畫布
    this.penNear = false;     // 觸控筆在感應範圍內（懸停或接觸）：這時候的觸控都是手掌，見 _penIn
    this.penLeftAt = -Infinity;
    this.penEraser = false;   // 這次靠近用的是筆尾，記到筆離開範圍，見 _down
    this.lastBrush = 'pen';   // 最後用過的畫筆：選取工具下筆尖用它寫
    this.downType = null;     // 最近一次按下的指標種類
    this.glide = { x: 0, y: 0, frame: 0, tau: WHEEL_GLIDE }; // 滾輪還沒滑完的距離，見 _glide
    this.thumbAt = -Infinity; // 最近一次高解析度橫向滾動（拇指滾輪）的時間
    this.thumbTicks = 0;      // 那一次滾了幾格（拇指滾輪只有零點幾格）
    this.lineY = 0;           // 直向滾輪一格幾 px，從真正的直向格學來
    this.pointers = new Map();
    this.action = null;
    this.editing = null;
    this.userMoved = false;   // 打字中手動移動過畫布：暫時不要把游標拉回畫面（見 revealCaret）
    this.snap = true;         // 拖曳、調整寬度時吸附到其他物件的邊與中線；便條再對齊格子
    this.keyboardH = 0;       // 手機鍵盤的高度（js/mobile-ui.js 量到的，或估計值）
    this.touchEdit = false;   // 手機版：點已經選取的文字框＝編輯；按住物件不放＝拿起來拖
    this.guides = null;
    this.openGroup = null;    // 手機版：剛新增的那一組，外框還在就繼續加進去；點空白處結束（見 _tapSelect）
    this.inkId = null;        // 這一次手寫（開始畫到按完成）的筆跡共用的 ink
    this.quietUntil = 0;      // 剛按完成：這之前點到空白處不算結束一組
    this.sel = new Set();
    this.selBounds = null;
    this.undoStack = [];
    this.redoStack = [];
    this.rect = vp.getBoundingClientRect();
    this.setTool('select');
    this._bind();
  }

  // ---------- public ----------
  load(doc) {
    this._stopAnim();
    this.action = null;
    this.pointers.clear();
    this.editing = null;
    this.cropping = null;
    this.openGroup = this.inkId = this.typingFrom = this.autoView = null;
    this._dragHandle(null);
    this.sel = new Set();
    this.items = doc?.items ?? [];
    this.undoStack = [];
    this.redoStack = [];
    this._renderAll();
    const v = doc?.view ?? { x: 40, y: 40, s: 1 };
    this.setView(v.x, v.y, v.s, true);
    this._history();
    this.cb.onLoad?.();
  }

  setReadOnly(value) {
    this.readOnly = value;
    this.vp.dataset.readonly = String(value);
    for (const body of this.textLayer.querySelectorAll('.text-body')) body.contentEditable = String(!value);
    if (value) this._cancelCrop();
    this._updateSelBox();
    this.cb.onContext?.();
  }

  // Apply committed remote objects without resetting view, history or a gesture.
  applyRemote(items) {
    this._cancelCrop();
    const next = new Map(items.map(item => [item.id, item]));
    for (const item of this.items) if (!next.has(item.id)) this._unmount(item.id);
    for (const item of items) {
      const old = this._item(item.id);
      if (!old || JSON.stringify(old) !== JSON.stringify(item)) {
        this._unmount(item.id); this._mount(item);
      }
    }
    this.items = structuredClone(items);
    this.setSelection([...this.sel].filter(id => next.has(id)));
    this._renderPeers();
    this.cb.onRemote?.();
  }

  refreshImages() {
    for (const item of this.items) if (item.type === 'image') {
      const el = this.els.get(item.id);
      this._url(item.blobId).then(url => { if (url && el?.isConnected) el.querySelector('img').src = url; });
    }
  }

  preview(peerId, item) {
    this.previews ??= new Map();
    const old = this.previews.get(peerId);
    old?.remove(); this.previews.delete(peerId);
    if (!item || this.els.has(item.id)) return;
    const path = document.createElementNS(SVGNS, 'path');
    path.setAttribute('class', 'remote-preview');
    path.setAttribute('d', pathData(item.pts));
    path.setAttribute('stroke', this.inkColor(item));
    path.setAttribute('stroke-width', item.width);
    path.dataset.previewId = item.id;
    this.svg.append(path); this.previews.set(peerId, path);
  }

  clearPreviews() {
    for (const path of this.previews?.values() ?? []) path.remove();
    this.previews?.clear();
    for (const peer of this.peers?.values() ?? []) peer.el.remove();
    this.peers?.clear();
  }

  // 其他人的游標與選取（即時協作）。value 是要更新的欄位：{ name, color, x, y, sel, editing }；null 表示對方離開
  setPeer(id, value) {
    this.peers ??= new Map();
    if (value === null) { this.peers.get(id)?.el.remove(); this.peers.delete(id); return; }
    let peer = this.peers.get(id);
    if (!peer) {
      peer = { el: h('div', 'peer'), x: null, y: null, sel: [], editing: null };
      this.peerLayer.append(peer.el); this.peers.set(id, peer);
    }
    Object.assign(peer, value);
    this._renderPeer(peer);
  }

  _renderPeers() { for (const peer of this.peers?.values() ?? []) this._renderPeer(peer); }

  // 游標：箭頭＋名字；選取或正在編輯的物件：用對方的顏色框起來。都放在 world 裡跟著平移縮放，大小乘 --inv 保持固定
  _renderPeer(peer) {
    const el = peer.el;
    el.style.setProperty('--peer', peer.color ?? '#61afef');
    el.replaceChildren();
    const label = text => { const tag = h('span', 'peer-name'); tag.textContent = text; return tag; };
    let named = false;  // 名字只標在第一個框上
    for (const id of new Set([...(peer.editing ? [peer.editing] : []), ...(peer.sel ?? [])])) {
      const b = this.contentBounds(new Set([id]));
      if (!b) continue;
      const box = h('div', 'peer-box');
      Object.assign(box.style, { left: b.x0 + 'px', top: b.y0 + 'px', width: b.x1 - b.x0 + 'px', height: b.y1 - b.y0 + 'px' });
      if (id === peer.editing) box.classList.add('editing');
      if (!named) { box.append(label(id === peer.editing ? `${peer.name ?? ''} 編輯中` : peer.name ?? '')); named = true; }
      el.append(box);
    }
    if (Number.isFinite(peer.x) && Number.isFinite(peer.y)) {
      const cursor = h('div', 'peer-cursor');
      cursor.style.left = peer.x + 'px'; cursor.style.top = peer.y + 'px';
      cursor.innerHTML = '<svg viewBox="0 0 16 20" aria-hidden="true"><path d="M1 1 L1 16 L5 12 L8 19 L11 18 L8 11 L14 11 Z"/></svg>';
      cursor.append(label(peer.name ?? ''));
      el.append(cursor);
    }
  }

  // 換畫布底色：跟底色太接近的筆跡改用看得清楚的顏色重畫（只改顯示，不改資料）
  setCanvas(color) {
    const wasDark = this.darkCanvas;
    this.canvas = color;
    this.darkCanvas = isDark(color);
    this.vp.classList.toggle('dark-canvas', this.darkCanvas);
    for (const it of this.items) {
      if (it.type === 'stroke') this.els.get(it.id)?.setAttribute('stroke', this.inkColor(it));
      else if (it.type === 'text' && (it.color || it.border)) this._place(it);
      // 流程圖換成深色／淺色主題重畫（編輯中的是原始文字，結束編輯時就會用新的主題）
      if (it.type === 'text' && wasDark !== this.darkCanvas && this.editing?.id !== it.id && this.els.get(it.id)?.querySelector('.md-mermaid')) this._renderText(it.id);
    }
  }

  // 螢光筆是半透明的，什麼底色都看得到，保持原色
  inkColor(item) {
    return item.tool === 'hl' ? item.color : readableInk(item.color, this.canvas);
  }

  setTool(t) {
    this._flushLive();
    this.commitText();
    this.endCrop();
    // 選到東西再按手寫：畫的加到那一組
    if ((t === 'pen' || t === 'hl') && this.touchEdit && this.tool === 'select' && this.sel.size) { this._adopt(); this.cb.onChange?.(); }
    this.tool = t;
    if (t === 'pen' || t === 'hl') this.lastBrush = t;
    if (t === 'select' || t === 'text') this.inkId = null;
    this.vp.dataset.tool = t;
    this.cursor.hidden = true;
    if (t !== 'select' && t !== 'lasso') this.setSelection([]);
    this.cb.onContext?.();
  }

  // 'touch'：先點選物件才能拖動，空白處拖曳＝移動畫布，比較不會誤觸
  // 'mouse'：點到物件直接選取並拖動，空白處拖曳＝框選
  setInputMode(mode) {
    this.mouseMode = mode === 'mouse';
    this.vp.dataset.input = mode;
  }

  setView(x, y, s, silent = false) {
    this.view = { x, y, s };
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
    this.world.style.setProperty('--inv', 1 / s);
    const g = GRID * s;
    this.vp.style.backgroundSize = `${g}px ${g}px`;
    this.vp.style.backgroundPosition = `${x}px ${y}px`;
    this.vp.classList.toggle('no-grid', s < 0.35);
    this.cb.onView?.(this.view, silent);
  }

  zoomAt(px, py, f) {
    const { x, y, s } = this.view;
    const ns = clamp(s * f, MIN_S, MAX_S);
    this.setView(px - (px - x) * ns / s, py - (py - y) * ns / s, ns);
  }

  zoomTo(s) {
    const r = this.vp.getBoundingClientRect();
    this.zoomAt(r.width / 2, r.height / 2, s / this.view.s);
  }

  // 縮放按鈕：跳到下一個整數百分比
  zoomStep(dir) {
    const s = this.view.s;
    const next = dir > 0 ? ZOOM_STEPS.find(z => z > s * 1.01) : ZOOM_STEPS.findLast(z => z < s * 0.99);
    if (next) this.zoomTo(next);
  }

  centerOn(wx, wy) {
    this._stopAnim();
    const s = this.view.s;
    this.setView(this.vp.clientWidth / 2 - wx * s, this.vp.clientHeight / 2 - wy * s, s);
  }

  // 縮放到看得見全部內容，最多放大到 100%；空白頁回到原點
  fitContent() {
    const b = this.contentBounds();
    if (!b) return this.animateView(40, 40, 1);
    this.fitBounds(b);
  }

  // 縮放到看得見 b（世界座標 {x0, y0, x1, y1}），最多放大到 maxS
  fitBounds(b, maxS = 1) {
    const w = this.vp.clientWidth, ht = this.vp.clientHeight, pad = 48;
    const s = clamp(Math.min((w - pad * 2) / (b.x1 - b.x0 || 1), (ht - pad * 2) / (b.y1 - b.y0 || 1)), MIN_S, maxS);
    this.animateView(w / 2 - (b.x0 + b.x1) / 2 * s, ht / 2 - (b.y0 + b.y1) / 2 * s, s);
  }

  // 平滑移到指定視角：中心點線性移動、縮放以對數內插，大幅跳轉時才看得出從哪裡到哪裡
  animateView(x, y, s) {
    this._stopAnim();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return this.setView(x, y, s);
    const w = this.vp.clientWidth / 2, ht = this.vp.clientHeight / 2, from = { ...this.view };
    const c0 = { x: (w - from.x) / from.s, y: (ht - from.y) / from.s };
    const c1 = { x: (w - x) / s, y: (ht - y) / s };
    const t0 = performance.now();
    const step = now => {
      const t = Math.min(1, (now - t0) / 300), e = 1 - (1 - t) ** 3;
      const ns = from.s * (s / from.s) ** e;
      this.setView(w - (c0.x + (c1.x - c0.x) * e) * ns, ht - (c0.y + (c1.y - c0.y) * e) * ns, ns);
      this.anim = t < 1 ? requestAnimationFrame(step) : 0;
    };
    this.anim = requestAnimationFrame(step);
  }

  _stopAnim() {
    cancelAnimationFrame(this.anim);
    this.anim = 0;
    cancelAnimationFrame(this.glide.frame);
    this.glide = { x: 0, y: 0, frame: 0, tau: WHEEL_GLIDE };
  }

  // 全部物件（或 ids 指定的物件）的外框（世界座標），空白頁回傳 null
  contentBounds(ids = null) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const it of this.items) {
      if (ids && !ids.has(it.id)) continue;
      const b = this._box(it);
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    }
    return x0 === Infinity ? null : { x0, y0, x1, y1 };
  }

  // 目前畫面看得到的範圍（世界座標）
  viewBounds() {
    const { x, y, s } = this.view;
    return { x0: -x / s, y0: -y / s, x1: (this.vp.clientWidth - x) / s, y1: (this.vp.clientHeight - y) / s };
  }

  // 畫面裡是否有任何物件；沒有代表使用者可能迷路了
  hasVisibleContent() {
    const v = this.viewBounds();
    return this.items.some(it => {
      const b = this._box(it);
      return b.x < v.x1 && b.x + b.w > v.x0 && b.y < v.y1 && b.y + b.h > v.y0;
    });
  }

  toWorld(cx, cy) {
    const r = this.rect;
    return { x: (cx - r.left - this.view.x) / this.view.s, y: (cy - r.top - this.view.y) / this.view.s };
  }

  setSelection(ids) {
    this._flushLive();
    if (this.cropping && !(ids.length === 1 && ids[0] === this.cropping.id)) this.endCrop();
    for (const id of this.sel) this.els.get(id)?.classList.remove('selected', 'picked');
    this.sel = new Set(ids);
    if (this.sel.size === 1) this.els.get(ids[0])?.classList.add('selected');
    // 選了好幾個、又不是整組：各自加框，不然大框裡沒選到的東西看起來也像選到了
    const { units, whole } = this.groupState();
    if (units > 1 && !whole) for (const id of this.sel) this.els.get(id)?.classList.add('picked');
    this._updateSelBox();
    this.cb.onSelect?.(this.sel.size);
    this.cb.onContext?.();
  }

  // 選取中的物件類型
  selectedTypes() {
    return new Set([...this.sel].map(id => this._item(id)?.type).filter(Boolean));
  }

  // ---------- 筆跡格式 ----------
  // 選取工具下選中的筆跡，tool 是 'pen' 或 'hl'
  strokeTargets(tool) {
    if (this.readOnly || (this.tool !== 'select' && this.tool !== 'lasso')) return [];
    return [...this.sel].filter(id => { const it = this._item(id); return it?.type === 'stroke' && it.tool === tool; });
  }

  // 第一條選中筆跡的顏色與粗細；沒有回傳 null
  strokeFormat(tool) {
    const id = this.strokeTargets(tool)[0], it = id && this._item(id);
    return it ? { color: it.color, width: it.width } : null;
  }

  // 改選中筆跡的顏色或粗細。拖滑桿、色盤時 live 只改畫面，放開才存成一步（復原才不會一格一格）
  setStrokeStyle(tool, key, value, live = false) {
    const ids = this.strokeTargets(tool);
    if (!ids.length) return;
    const before = this.liveEdit ?? this._snap();
    for (const id of ids) {
      const item = this._own(id), el = this.els.get(id);
      item[key] = value;
      el?.setAttribute('stroke', this.inkColor(item));
      el?.setAttribute('stroke-width', item.width);
    }
    this.liveEdit = live ? before : null;
    if (!live) this._commit(before);
    this._updateSelBox();
    this.cb.onContext?.();
  }

  // 還沒放開的調整（筆跡粗細、字級的滑桿）先存起來（選取改變時）
  _flushLive() {
    const before = this.liveEdit;
    if (!before) return;
    this.liveEdit = null;
    this._commit(before);
  }

  // ---------- 文字格式 ----------
  // 要套用格式的文字框：正在編輯的那個，不然是選取中的文字框
  textTargets() {
    if (this.editing) return [this.editing.id];
    return [...this.sel].filter(id => this._item(id)?.type === 'text');
  }

  // 第一個目標文字框的格式；文字工具下沒有目標時是新文字框的預設格式；都沒有回傳 null
  textFormat() {
    if (this.readOnly) return null;
    const id = this.textTargets()[0];
    const it = id ? this._item(id) : this.tool === 'text' ? this.style.text : null;
    return it && {
      bold: !!it.bold, italic: !!it.italic, color: it.color ?? null, font: it.font ?? null, size: it.size,
      box: !!id, card: !!it.card, w: it.w ?? null, border: it.border ?? null, borderW: it.borderW ?? BORDER_W, borderStyle: it.borderStyle ?? '', fill: it.fill ?? null,
    };
  }

  // 一般文字框變成便條
  toNote(fill) {
    this._styleText(it => {
      const w = it.w ?? this.els.get(it.id)?.offsetWidth ?? 0;
      Object.assign(it, { card: true, fill: it.fill ?? fill, w: w > (NOTE.half + NOTE.full) / 2 ? NOTE.full : NOTE.half, x: grid(it.x), y: grid(it.y) });
    });
  }

  // 便條變回一般文字：拿掉底色，寬度不變
  toText() {
    this._styleText(it => { delete it.card; delete it.fill; });
  }

  setTextStyle(key, value) {
    this._styleText(it => { if (value) it[key] = value; else delete it[key]; });
  }

  // 框線（border、borderW、borderStyle）和底色（fill）：只改現有的文字框，不記成新文字框的格式
  setTextBox(key, value) {
    if (!this.textTargets().length) return;
    this._styleText(it => {
      if (value) it[key] = value; else delete it[key];
      if (key === 'border' && !value) { delete it.borderW; delete it.borderStyle; }
      if ((key === 'borderW' || key === 'borderStyle') && !it.border) it.border = BORDER;
    });
  }

  // 字級加減 1（小數先取整）。字級和寬度分開：改字級不動寬度，拉寬度不動字級
  stepTextSize(dir) {
    this._styleText(it => {
      it.size = clamp(dir > 0 ? Math.floor(it.size) + 1 : Math.ceil(it.size) - 1, 1, 2000);
    });
    this._rememberSize();
  }

  // 直接設定字級。live：滑桿拖到一半，放開才算一步
  setTextSize(size, live = false) {
    size = clamp(r2(size), 1, 2000);
    this._styleText(it => { it.size = size; }, live);
    if (!live) this._rememberSize();
  }

  // 新文字框用最後一次調整過的字級（A−／A+、字級選單、滑桿）
  _rememberSize() {
    const id = this.textTargets()[0];
    if (id && this._item(id)?.card) return;
    const size = id ? this._item(id)?.size : this.tool === 'text' ? this.style.text.size : null;
    if (!size || this.readOnly) return;
    this.style.text.size = size;
    this.cb.onTextSize?.(size);
  }

  // 粗體／斜體：編輯中有反白文字就用 Markdown 包起來（已經包著就拿掉），不然整個文字框切換
  toggleMark(key) {
    const body = document.activeElement, sel = getSelection();
    if (this.editing && body?.classList?.contains('text-body') && sel.rangeCount && !sel.isCollapsed && body.contains(sel.anchorNode)) {
      const mark = key === 'bold' ? '**' : '*', s = sel.toString();
      const wrapped = s.length > mark.length * 2 && s.startsWith(mark) && s.endsWith(mark);
      document.execCommand('insertText', false, wrapped ? s.slice(mark.length, -mark.length) : mark + s + mark);
      return;
    }
    this.setTextStyle(key, !this.textFormat()?.[key]);
  }

  // 編輯中按 Tab：插入四個空白；選了好幾行就整行縮排，Shift+Tab 整行取消縮排。
  // 一律走 execCommand('insertText')，瀏覽器的 Ctrl+Z 才復原得了。
  // 整行的範圍用 Selection.modify 找：編輯中的內容是 Chrome 換行產生的 <div>、<br>，自己算位置不可靠
  _indent(out) {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const multi = sel.toString().includes('\n');
    if (!out && !multi) { document.execCommand('insertText', false, INDENT); return; }
    const r = sel.getRangeAt(0).cloneRange(), caret = sel.isCollapsed;
    const point = (node, offset, dir) => {
      sel.collapse(node, offset);
      sel.modify('move', dir, LINE);
      return [sel.focusNode, sel.focusOffset];
    };
    const start = point(r.startContainer, r.startOffset, 'backward');
    const col = caret ? (() => { const c = document.createRange(); c.setStart(...start); c.setEnd(r.startContainer, r.startOffset); return c.toString().length; })() : 0;
    const end = point(r.endContainer, r.endOffset, 'forward');
    sel.setBaseAndExtent(...start, ...end);
    const text = sel.toString();
    let removed = 0;
    const next = text.split('\n').map((line, i) => {
      if (!out) return line && INDENT + line;
      const n = line.startsWith('\t') ? 1 : /^ {0,4}/.exec(line)[0].length;
      if (!i) removed = n;
      return line.slice(n);
    }).join('\n');
    if (next === text) { sel.removeAllRanges(); sel.addRange(r); return; }
    document.execCommand('insertText', false, next);
    if (caret) {
      // 游標留在原本的字前面
      for (let k = next.length - Math.max(0, col - removed); k > 0; k--) sel.modify('move', 'backward', 'character');
    } else {
      // 縮排過的行保持選取，可以連按
      for (const [i] of next.split('\n').entries()) {
        if (i) sel.modify('extend', 'backward', 'character');
        sel.modify('extend', 'backward', LINE);
      }
    }
  }

  _styleText(fn, live = false) {
    if (this.readOnly) return;
    const ids = this.textTargets();
    if (!ids.length) {
      if (this.tool === 'text') fn(this.style.text);
      this.cb.onContext?.();
      return;
    }
    const ed = this.editing, before = this.liveEdit ?? this._snap();
    for (const id of ids) {
      const item = ed ? ed.item : this._own(id);
      fn(item);
      this._place(item);
    }
    // 編輯中的文字框等編輯結束時連同文字一起存成一步
    if (ed) { ed.styled = true; this.cb.onChange?.(); }
    else if (live) { this.liveEdit = before; this.cb.onChange?.(); }
    else { this.liveEdit = null; this._commit(before); }
    this._updateSelBox();
    this.cb.onContext?.();
  }

  // ---------- 一組 ----------
  // item.group：值一樣的是同一組，點一下選整組，再點一下選其中一個。
  // item.ink：同一次手寫的筆跡，當成一個東西，不會只選到其中一筆。
  _unitKey(it) { return it.ink ?? it.id; }
  _unitIds(it) { return it.ink ? this.items.filter(o => o.ink === it.ink && o.group === it.group).map(o => o.id) : [it.id]; }
  _groupItems(gid) { return gid ? this.items.filter(it => it.group === gid) : []; }

  // 目前選取的是：units 幾個東西；whole＝剛好是整組；inside＝某一組裡面的一部分（都是那一組的 ID，不是就 null）
  groupState() {
    const items = this.sel.size ? this.items.filter(it => this.sel.has(it.id)) : [], gid = items[0]?.group;
    const units = new Set(items.map(it => this._unitKey(it))).size, none = { units, whole: null, inside: null };
    if (!gid || items.some(it => it.group !== gid)) return none;
    const all = this._groupItems(gid);
    if (new Set(all.map(it => this._unitKey(it))).size < 2) return none;
    return all.length === items.length ? { units, whole: gid, inside: null } : { units, whole: null, inside: gid };
  }

  // 點到這個物件要選哪些：先選整組；已經選了那一組或組裡的東西，就只選它
  pick(it) {
    const { whole, inside } = this.groupState();
    return !it.group || it.group === whole || it.group === inside ? this._unitIds(it) : this._groupItems(it.group).map(o => o.id);
  }

  // 接下來新增的會跟誰同一組：選到的東西（一個，或同一組的），沒選就是剛才那一組；沒有就是空的。
  // 剛才那一組已經滑出畫面就不算，不會加到看不見的地方
  joinItems() {
    if (!this.touchEdit || this.readOnly) return [];
    if (this.sel.size) {
      const { units, whole, inside } = this.groupState();
      return units === 1 || whole || inside ? this.items.filter(it => this.sel.has(it.id)) : [];
    }
    const open = this._groupItems(this.openGroup), b = this._union(open.map(it => it.id)), v = this.viewBounds();
    return b && b.x <= v.x1 && b.x + b.w >= v.x0 && b.y <= v.y1 && b.y + b.h >= v.y0 ? open : [];
  }

  // 要新增東西了：接在選到的東西後面。還沒有組的就先給它一個組。回傳選到的東西（給新東西找旁邊的位置用）
  _adopt() {
    const host = this.joinItems(), picked = this.sel.size > 0;
    this.openGroup = host[0]?.group ?? null;
    if (picked && host.length && !this.openGroup) {
      this.openGroup = uid();
      for (const it of host) this._own(it.id).group = this.openGroup;
    }
    return picked && host.length ? this._union(host.map(it => it.id)) : null;
  }

  _join(item) {
    if (!this.touchEdit) return item;
    if (!this.joinItems().length && !this.sel.size && this._groupItems(this.openGroup).length) this.openGroup = null;
    item.group = this.openGroup ??= uid();
    if (item.type === 'stroke') item.ink = this.inkId ??= uid();
    return item;
  }

  // 複製出來的自成一組，不會跟原本的黏在一起。keep：在這一組裡面複製，留在同一組
  _regroup(items, keep = null) {
    const ids = new Map(), fresh = old => ids.get(old) ?? ids.set(old, uid()).get(old);
    for (const it of items) {
      if (it.ink) it.ink = fresh(it.ink);
      if (it.group && it.group !== keep) it.group = fresh(it.group);
    }
  }

  _setGroup(ids, gid) {
    const before = this._snap();
    for (const id of ids) { const own = this._own(id); if (gid) own.group = gid; else delete own.group; }
    this._commit(before);
  }

  groupSelected() {
    if (this.readOnly || this.groupState().units < 2) return;
    const ids = [...new Set(this.items.filter(it => this.sel.has(it.id)).flatMap(it => this._unitIds(it)))];
    this._setGroup(ids, uid());
    this.setSelection(ids);
  }

  ungroup() {
    const { whole, inside } = this.groupState(), gid = whole ?? inside;
    if (this.readOnly || !gid) return;
    if (this.openGroup === gid) this.openGroup = null;
    this._setGroup(this._groupItems(gid).map(it => it.id), null);
    this.setSelection([]);
  }

  // 選到的東西離開這一組，其他的還是一組
  leaveGroup() {
    if (this.readOnly || !this.groupState().inside) return;
    this._setGroup([...this.sel], null);
    this.setSelection([...this.sel]);
  }

  _updateGroupBox() {
    const { whole, inside } = this.groupState(), items = this._groupItems(inside ?? (whole ? null : this.openGroup));
    // 選取框已經圈著全部，或只有正在畫的這幾筆時，不用再圈一次
    const b = !this.readOnly && !items.every(it => this.sel.has(it.id)) && !(this.inkId && items.every(it => it.ink === this.inkId))
      ? this._union(items.map(it => it.id)) : null;
    this.groupBox.hidden = !b;
    if (!b) return;
    const pad = 9 / this.view.s;
    Object.assign(this.groupBox.style, { left: b.x - pad + 'px', top: b.y - pad + 'px', width: b.w + pad * 2 + 'px', height: b.h + pad * 2 + 'px' });
  }

  // ---------- 對齊與吸附 ----------
  // 這些物件合起來的外框（世界座標）
  _union(ids) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of ids) {
      const it = this._item(id);
      if (!it) continue;
      const b = this._box(it);
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    }
    return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // 吸附的對象：畫面裡看得到、沒被選取的文字框和圖片（筆跡太雜，不當對象）
  _snapTargets(exclude) {
    const v = this.viewBounds();
    return this.items
      .filter(it => it.type !== 'stroke' && !exclude.has(it.id) && this.els.has(it.id))
      .map(it => this._box(it))
      .filter(b => b.x <= v.x1 && b.x + b.w >= v.x0 && b.y <= v.y1 && b.y + b.h >= v.y0);
  }

  // 某一軸上，mb 的左／中／右（或上／中／下）跟對象最近的距離；沒進門檻就是 0
  // gap：跟旁邊的物件隔一個標準間距也算對齊（便條用）
  // same：只對齊同一邊（上對上、中對中、下對下），便條用；不會把上緣貼到別人的下緣
  _snapAxis(axis, mb, targets, gap = 0, same = false) {
    const X = axis === 'x';
    const [p, len, q, qlen] = X ? ['x', 'w', 'y', 'h'] : ['y', 'h', 'x', 'w'];
    if (gap) {
      const r = this._snapAxis(axis, mb, targets, 0, true);
      let best = null;
      for (const t of targets) {
        if (mb[q] >= t[q] + t[qlen] || mb[q] + mb[qlen] <= t[q]) continue;  // 不在同一排
        for (const [edge, to] of [[mb[p], t[p] + t[len] + gap], [mb[p] + mb[len], t[p] - gap]]) {
          if (Math.abs(to - edge) <= SNAP_PX / this.view.s && Math.abs(to - edge) < Math.abs(best?.d ?? Infinity)) best = { d: to - edge, pos: to, t };
        }
      }
      if (!best || (r.lines.length && Math.abs(r.d) <= Math.abs(best.d))) return r;
      return { d: best.d, lines: [{ axis, pos: best.pos, a: Math.min(mb[q], best.t[q]), b: Math.max(mb[q] + mb[qlen], best.t[q] + best.t[qlen]) }] };
    }
    const mv = [mb[p], mb[p] + mb[len] / 2, mb[p] + mb[len]];
    const lines3 = t => [t[p], t[p] + t[len] / 2, t[p] + t[len]];
    let best = Infinity;
    const pairs = t => lines3(t).flatMap((tv, i) => mv.filter((_, j) => !same || i === j).map(m => [tv, m]));
    for (const t of targets) for (const [tv, m] of pairs(t)) if (Math.abs(tv - m) < Math.abs(best)) best = tv - m;
    if (Math.abs(best) > SNAP_PX / this.view.s) return { d: 0, lines: [] };
    const lines = [], eps = 0.5 / this.view.s;
    for (const t of targets) for (const [tv, m] of pairs(t)) {
      if (Math.abs(tv - (m + best)) < eps) lines.push({ axis, pos: tv, a: Math.min(mb[q], t[q]), b: Math.max(mb[q] + mb[qlen], t[q] + t[qlen]) });
    }
    return { d: best, lines };
  }

  _snapMove(a, dx, dy, e) {
    // 便條，以及手機上的文字框：跟旁邊隔標準間距、對齊格子
    const cards = this._onlyCards() || (this.touchEdit && [...this.sel].every(id => this._item(id)?.type === 'text'));
    if (!this.snap || e?.altKey || !a.mb || (!a.targets.length && !cards)) { this._drawGuides([]); return [dx, dy]; }
    const mb = { ...a.mb, x: a.mb.x + dx, y: a.mb.y + dy };
    const sx = this._snapAxis('x', mb, a.targets, cards ? NOTE.gap : 0);
    const sy = this._snapAxis('y', mb, a.targets, cards ? NOTE.gap : 0);
    this._drawGuides([...sx.lines, ...sy.lines], a);
    // 旁邊沒有東西可以對齊時，便條對齊格子
    if (cards && !sx.lines.length) sx.d = grid(mb.x) - mb.x;
    if (cards && !sy.lines.length) sy.d = grid(mb.y) - mb.y;
    return [dx + sx.d, dy + sy.d];
  }

  // 拖左右把手改文字框寬度時，被拉的那一邊也吸附
  _snapWidth(a, item, d) {
    const el = this.els.get(item.id);
    const edge = d === 'e' ? item.x + item.w : item.x;
    const r = this._snapAxis('x', { x: edge, y: item.y, w: 0, h: el?.offsetHeight ?? 0 }, a.targets);
    if (r.d) {
      if (d === 'e') item.w = r1(item.w + r.d);
      else { item.x = r1(item.x + r.d); item.w = r1(item.w - r.d); }
    }
    // 便條的寬度：靠近標準寬度就用標準寬度，不然對齊格子
    if (item.card && !r.lines.length) {
      const near = [NOTE.half, NOTE.full].find(w => Math.abs(w - item.w) <= 12) ?? Math.max(NOTE.half / 2, grid(item.w));
      if (d === 'w') item.x = r1(item.x + item.w - near);
      item.w = near;
    }
    this._drawGuides(r.lines, a);
  }

  _onlyCards() {
    return this.sel.size > 0 && [...this.sel].every(id => this._item(id)?.card);
  }

  _drawGuides(lines, a) {
    if (!lines.length) {
      this.guides?.remove();
      this.guides = null;
      if (a) a.snapKey = '';
      return;
    }
    if (!this.guides) {
      this.guides = document.createElementNS(SVGNS, 'path');
      this.guides.setAttribute('class', 'guide');
      this.svg.append(this.guides);
    }
    const m = 12 / this.view.s;
    this.guides.setAttribute('stroke-width', 1 / this.view.s);
    this.guides.setAttribute('d', lines.map(l => l.axis === 'x'
      ? `M${r1(l.pos)} ${r1(l.a - m)}V${r1(l.b + m)}`
      : `M${r1(l.a - m)} ${r1(l.pos)}H${r1(l.b + m)}`).join(''));
    // 剛吸上去時震一下（iOS 網頁不支援震動，看參考線就好）
    const key = lines.map(l => l.axis + l.pos).join();
    if (a && key !== a.snapKey) navigator.vibrate?.(6);
    if (a) a.snapKey = key;
  }

  _unsnap() {
    this._drawGuides([]);
  }

  // ---------- 便條 ----------
  // 新東西放哪裡：畫面中央（或 near），那裡有東西就放最近的空位，優先對齊旁邊的物件。只決定位置，不移動畫布。
  // 手機要扣掉底部工具列，打字時還有鍵盤：先找鍵盤上面看得到的範圍，跳出鍵盤時畫布才不用跟著捲；
  // 那裡滿了就用整個畫面，再滿就排到最下面，接連新增才不會一張蓋一張
  // host：加到選到的東西那一組，優先放在它下面
  _freeSpot(w, h, near = null, host = null) {
    const want = host && { x: host.x, y: host.y + host.h + NOTE.gap };
    if (this.touchEdit && !near) return this._spot(w, h, null, Math.max(90, this.keyboardH + 60), false, want) ?? this._spot(w, h, null, 90, false, want) ?? this._spot(w, h, null, 90, true, want);
    return this._spot(w, h, near, this.touchEdit ? 90 : 0, true);
  }

  // below：底部不能用的高度（螢幕 px）。last：真的沒有空位也要給一個位置
  _spot(w, h, near, below, last = false, hint = null) {
    const { x, y, s } = this.view, margin = 8;
    const width = this.vp.clientWidth, height = Math.max(h * s + margin * 2, this.vp.clientHeight - below);
    const x0 = (margin - x) / s, y0 = (margin - y) / s, x1 = Math.max(x0, (width - margin - x) / s - w), y1 = Math.max(y0, (height - margin - y) / s - h);
    const want = near ?? hint ?? { x: (width / 2 - x) / s - w / 2, y: (height / 2 - y) / s - h / 2 };
    // 對齊格子後可能剛好超出畫面幾 px（例如 360 寬手機上的全寬文字框），拉回來，不然每個空位都會被當成放不下
    const center = { x: clamp(grid(want.x), x0, x1), y: grid(want.y) }, gap = NOTE.gap - 1;
    const v = this.viewBounds(), around = [], ink = [];
    for (const it of this.items) {
      const b = this._box(it);
      if (b.x > v.x1 || b.x + b.w < v.x0 || b.y > v.y1 || b.y + b.h < v.y0) continue;
      if (it.type === 'stroke') ink.push(it); else around.push(b);
    }
    const free = (px, py) => !around.some(b => b.x < px + w + gap && b.x + b.w + gap > px && b.y < py + h + gap && b.y + b.h + gap > py)
      && !ink.some(it => it.pts.some(([a, c]) => a > px - 4 && a < px + w + 4 && c > py - 4 && c < py + h + 4));
    const xs = new Set([center.x]), ys = new Set([center.y]);
    for (const b of around.slice(-40)) {
      for (const n of [b.x, b.x + b.w + NOTE.gap, b.x - NOTE.gap - w]) xs.add(r1(n));
      for (const n of [b.y, grid(b.y + b.h + NOTE.gap + UNIT / 2 - 1), grid(b.y - NOTE.gap - h - UNIT / 2 + 1)]) ys.add(r1(n));
    }
    let best = null;
    for (const px of xs) for (const py of ys) {
      if ((px < x0 || px > x1 || py < y0 || py > y1) && !(px === center.x && py === center.y)) continue;
      const d = Math.hypot(px - want.x, (py - want.y) * (py < want.y ? 1.6 : 1));  // 差不多近的話往下排
      if ((!best || d < best.d) && free(px, py)) best = { x: px, y: py, d };
    }
    if (best) return { x: best.x, y: best.y };
    if (!last) return null;
    // 看得到的地方都滿了：手機排在最下面（打字時畫布會捲過去），其他的疊在中央，每張錯開一點
    if (this.touchEdit && !near && around.length) return { x: center.x, y: grid(Math.max(...around.map(b => b.y + b.h)) + NOTE.gap + UNIT / 2 - 1) };
    while (around.some(b => Math.abs(b.x - center.x) < 6 && Math.abs(b.y - center.y) < 6)) { center.x += UNIT * 2; center.y += UNIT * 2; }
    return center;
  }

  // 新增沒有底色的文字框（手機版）：跟便條一樣自己找空位、馬上可以打字，寬度是全寬，不會打出手機畫面
  addTextBox() {
    const { size, ...look } = this.style.text;
    // 全寬，畫面放不下就跟著畫面寬
    const w = Math.min(NOTE.full, Math.floor((this.vp.clientWidth - 16) / this.view.s / UNIT) * UNIT);
    return this.addNote({ card: false, w, look: { ...look, size } });
  }

  // 新增一張便條並馬上可以打字；沒打字就離開的話不留下空便條（見 _focusOut）
  addNote({ fill = NOTE_COLORS[0], w = NOTE.half, text = '', card = true, look = { size: NOTE.size } } = {}) {
    if (this.readOnly) return;
    this.commitText();
    this._stopAnim();
    const before = this._snap(), host = this.touchEdit ? this._adopt() : null, at = this._freeSpot(w, card ? 52 : 32, null, host);
    const item = this._join({ id: uid(), type: 'text', ...at, w, ...look, ...(card ? { card, fill } : {}), text });
    this.items.push(item);
    this._mount(item);
    this.setSelection([]);
    this.editing = { id: item.id, item, before, orig: '', created: true };
    this._focusText(item.id);
    this.setSelection([item.id]);
    this.cb.onContext?.();
    return item.id;
  }

  // 編輯中：游標所在這一行的開頭加上（或拿掉）- [ ]、-、#
  togglePrefix(prefix) {
    const body = document.activeElement, sel = getSelection();
    if (!this.editing || !body?.classList?.contains('text-body') || !sel.rangeCount) return;
    sel.collapseToEnd();
    const { focusNode, focusOffset } = sel;
    sel.modify('move', 'backward', LINE);
    const start = [sel.focusNode, sel.focusOffset], range = document.createRange();
    range.setStart(...start); range.setEnd(focusNode, focusOffset);
    const before = range.toString().length;
    sel.modify('extend', 'forward', LINE);
    const line = sel.toString(), old = /^(- \[[ x]\] |- |#{1,3} )?/.exec(line)[0];
    const next = old === prefix ? '' : prefix;
    sel.collapse(...start);
    for (let i = 0; i < old.length; i++) sel.modify('extend', 'forward', 'character');
    if (next) document.execCommand('insertText', false, next); else if (old) document.execCommand('delete');
    for (let i = Math.max(0, before - old.length); i > 0; i--) sel.modify('move', 'forward', 'character');
  }

  // 複製一份選取的物件，放在旁邊並選取
  duplicateSelected() {
    if (this.readOnly || !this.sel.size) return;
    this.commitText();
    const u = this._union(this.sel), before = this._snap(), ids = [];
    const at = this._freeSpot(u.w, u.h, { x: u.x, y: u.y });  // 原本那個的旁邊
    const copies = [...this.sel].map(id => ({ ...structuredClone(this._item(id)), id: uid() }));
    this._regroup(copies, this.groupState().inside);
    for (const copy of copies) {
      const dx = at.x - u.x, dy = at.y - u.y;
      if (copy.type === 'stroke') copy.pts = copy.pts.map(([x, y]) => [r1(x + dx), r1(y + dy)]);
      else { copy.x = r1(copy.x + dx); copy.y = r1(copy.y + dy); }
      this.items.push(copy); this._mount(copy); ids.push(copy.id);
    }
    this._commit(before);
    this.setSelection(ids);
  }

  // 貼在這些便條上的東西（中心點落在便條裡的筆跡、圖片、文字）：便條 ID → 物件 ID。便條自動移動時要跟著走
  _attached(notes, boxes) {
    const on = new Map(notes.map(it => [it.id, []])), ids = new Set(on.keys());
    for (const it of this.items) {
      if (it.card || ids.has(it.id)) continue;
      const b = this._box(it), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      const host = notes.find(n => { const c = boxes.get(n.id); return cx >= c.x && cx <= c.x + c.w && cy >= c.y && cy <= c.y + c.h; });
      if (host) on.get(host.id).push(it.id);
    }
    return on;
  }

  _shift(id, dx, dy) {
    const item = this._own(id);
    if (item.type === 'stroke') { item.pts = item.pts.map(([x, y]) => [r1(x + dx), r1(y + dy)]); this.els.get(id)?.setAttribute('d', pathData(item.pts)); }
    else { item.x = r1(item.x + dx); item.y = r1(item.y + dy); this._place(item); }
  }

  // 便條變高或變寬之後，被蓋到的便條往下讓，一張推一張；本來就在它上面的不動
  _makeRoom(id, old) {
    const root = this._item(id), notes = this.items.filter(it => it.card), boxes = new Map(notes.map(it => [it.id, this._box(it)]));
    const on = this._attached(notes.filter(it => it.id !== id), boxes), placed = [this._box(root)];
    for (const note of notes.filter(it => it !== root).sort((a, b) => a.y - b.y)) {
      const b = boxes.get(note.id);
      if (b.y < old.y - 1 || (b.y < old.y + old.h - 1 && b.x < old.x + old.w && b.x + b.w > old.x)) continue;
      const push = Math.max(b.y, ...placed.filter(p => p.x < b.x + b.w && p.x + p.w > b.x && p.y + p.h + NOTE.gap > b.y + 1 && p.y <= b.y + b.h).map(p => grid(p.y + p.h + NOTE.gap + UNIT / 2 - 1)));
      if (push <= b.y) continue;
      const dy = push - b.y;
      for (const one of [note.id, ...on.get(note.id)]) if (one !== id) this._shift(one, 0, dy);
      placed.push({ ...b, y: push });
    }
  }

  // 手機上寬 w 的東西從 x 開始會超出畫面的話，改成置中（移動便條，不移動畫布）
  _fitX(x, w) {
    const v = this.viewBounds();
    return this.touchEdit && (x + w > v.x1 || x < v.x0) && w <= v.x1 - v.x0 ? grid((v.x0 + v.x1 - w) / 2) : x;
  }

  // 半寬／全寬。變全寬時從這一排的左邊開始，不會超出手機畫面
  setNoteWidth(w) {
    const id = [...this.sel][0], it = this._item(id);
    if (this.readOnly || !it?.card || it.w === w) return;
    const before = this._snap(), old = this._box(it), own = this._own(id);
    if (w > it.w) {
      const row = this.items.filter(other => other.card).map(other => other.x).filter(x => x <= it.x && it.x - x < NOTE.full);
      own.x = this._fitX(Math.min(it.x, ...row), w);
    }
    own.w = w;
    this._place(own);
    const now = this._box(own);
    // 同一排旁邊那張也要讓開：把它當成在下面
    this._makeRoom(id, { ...old, h: Math.min(old.h, 1), x: now.x, w: 0 });
    this._commit(before);
    this._updateSelBox();
    this.cb.onContext?.();
  }

  // 選了兩個以上：靠左／水平置中／靠右、靠上／垂直置中／靠下、水平／垂直等距（三個以上）、文字框同寬
  alignSelected(kind) {
    if (this.readOnly) return;
    this.commitText();
    const units = new Map();
    for (const it of this.items) if (this.sel.has(it.id)) units.set(this._unitKey(it), [...units.get(this._unitKey(it)) ?? [], it]);
    if (units.size < 2) return;
    const rows = [...units.values()].map(its => ({ its, it: its[0], b: this._union(its.map(it => it.id)) }));  // 一次手寫的筆跡一起動
    const u = this._union(this.sel);
    const move = new Map(rows.map(r => [r.it.id, [0, 0]]));
    const widths = new Map();
    const cx = u.x + u.w / 2, cy = u.y + u.h / 2;
    for (const { it, b } of rows) {
      const m = move.get(it.id);
      if (kind === 'left') m[0] = u.x - b.x;
      else if (kind === 'hcenter') m[0] = cx - (b.x + b.w / 2);
      else if (kind === 'right') m[0] = u.x + u.w - (b.x + b.w);
      else if (kind === 'top') m[1] = u.y - b.y;
      else if (kind === 'vcenter') m[1] = cy - (b.y + b.h / 2);
      else if (kind === 'bottom') m[1] = u.y + u.h - (b.y + b.h);
    }
    if ((kind === 'hdist' || kind === 'vdist') && rows.length >= 3) {
      const X = kind === 'hdist', [p, len] = X ? ['x', 'w'] : ['y', 'h'];
      const sorted = [...rows].sort((m, n) => m.b[p] - n.b[p]);
      const gap = (u[len] - sorted.reduce((sum, r) => sum + r.b[len], 0)) / (sorted.length - 1);
      let pos = u[p === 'x' ? 'x' : 'y'];
      for (const r of sorted) {
        move.get(r.it.id)[X ? 0 : 1] = pos - r.b[p];
        pos += r.b[len] + gap;
      }
    }
    if (kind === 'samew') {
      const texts = rows.filter(r => r.it.type === 'text');
      if (texts.length < 2) return;
      const w = Math.max(...texts.map(r => r.b.w));
      for (const r of texts) widths.set(r.it.id, r1(w));
    }
    const changed = rows.filter(r => move.get(r.it.id).some(v => Math.abs(v) > 0.05) || widths.has(r.it.id) && widths.get(r.it.id) !== r.it.w);
    if (!changed.length) return;
    const before = this._snap();
    for (const { its, it } of changed) {
      const [dx, dy] = move.get(it.id);
      for (const one of its) this._shift(one.id, dx, dy);
      if (widths.has(it.id)) { const own = this._own(it.id); own.w = widths.get(it.id); this._place(own); }
    }
    this._commit(before);
    this._updateSelBox();
  }

  // 固定寬度的文字框改回自動寬度
  setTextAutoWidth() {
    this._styleText(it => { delete it.w; });
  }

  // ---------- 圖片 ----------
  rotateImages(deg) {
    if (this.readOnly) return;
    this.endCrop();
    const ids = [...this.sel].filter(id => this._item(id)?.type === 'image');
    if (!ids.length) return;
    const before = this._snap();
    for (const id of ids) {
      const item = this._own(id);
      item.rot = normDeg((item.rot ?? 0) + deg);
      if (!item.rot) delete item.rot;
      this._place(item);
    }
    this._commit(before);
    this._updateSelBox();
  }

  // 裁切：顯示整張原圖，拖曳框或八個把手調整範圍；endCrop 才套用
  startCrop() {
    if (this.readOnly || this.cropping || this.sel.size !== 1) return;
    const id = [...this.sel][0], it = this._item(id);
    if (it?.type !== 'image') return;
    this.commitText();
    const el = this.els.get(id);
    const area = h('div', 'crop-area'), frame = h('div', 'crop-frame');
    area.append(h('div', 'crop-shade'));
    frame.dataset.crop = 'move';
    for (const d of DIRS) {
      const k = h('div', 'crop-handle');
      k.dataset.crop = d;
      frame.append(k);
    }
    el.append(area, frame);
    el.classList.add('cropping');
    this.cropping = { id, crop: { ...(it.crop ?? FULL) } };
    this._placeCrop();
    this._updateSelBox();
    this.cb.onContext?.();
  }

  endCrop() {
    const cr = this.cropping;
    if (!cr) return;
    this._cancelCrop();
    const it = this._item(cr.id);
    const c = it?.crop ?? FULL, n = cr.crop;
    if (it && ['x', 'y', 'w', 'h'].some(k => Math.abs(n[k] - c[k]) > 1e-4)) {
      const before = this._snap(), item = this._own(cr.id);
      const fw = it.w / c.w, fh = it.h / c.h; // 整張原圖在世界座標的大小
      // 新範圍中心相對舊範圍中心（圖片自己的座標），轉回世界座標
      const lx = (n.x + n.w / 2 - c.x - c.w / 2) * fw, ly = (n.y + n.h / 2 - c.y - c.h / 2) * fh;
      const r = (it.rot ?? 0) * RAD;
      const cx = it.x + it.w / 2 + lx * Math.cos(r) - ly * Math.sin(r);
      const cy = it.y + it.h / 2 + lx * Math.sin(r) + ly * Math.cos(r);
      item.w = r1(n.w * fw);
      item.h = r1(n.h * fh);
      item.x = r1(cx - item.w / 2);
      item.y = r1(cy - item.h / 2);
      const round = v => Math.round(v * 1e4) / 1e4;
      if (n.w > .9999 && n.h > .9999) delete item.crop;
      else item.crop = { x: round(n.x), y: round(n.y), w: round(n.w), h: round(n.h) };
      this._place(item);
      this._commit(before);
    }
    this._updateSelBox();
    this.cb.onContext?.();
  }

  // 收掉裁切畫面，不套用
  _cancelCrop() {
    const cr = this.cropping;
    if (!cr) return;
    this.cropping = null;
    if (this.action?.kind === 'crop') this.action = null;
    const el = this.els.get(cr.id);
    el?.classList.remove('cropping');
    el?.querySelectorAll('.crop-area, .crop-frame').forEach(x => x.remove());
  }

  _placeCrop() {
    const { id, crop: n } = this.cropping, it = this._item(id), c = it.crop ?? FULL, el = this.els.get(id);
    const fw = it.w / c.w, fh = it.h / c.h, fx = -c.x * fw, fy = -c.y * fh;
    const px = v => v + 'px';
    const box = { left: px(n.x * fw), top: px(n.y * fh), width: px(n.w * fw), height: px(n.h * fh) };
    Object.assign(el.querySelector('.crop-area').style, { left: px(fx), top: px(fy), width: px(fw), height: px(fh) });
    Object.assign(el.querySelector('.crop-shade').style, box);
    Object.assign(el.querySelector('.crop-frame').style, { ...box, left: px(fx + n.x * fw), top: px(fy + n.y * fh) });
  }

  _startCropDrag(base, w, dir) {
    const it = this._item(this.cropping.id);
    this.action = { ...base, kind: 'crop', dir, start: this._cropFrac(it, w), crop0: { ...this.cropping.crop } };
  }

  // 世界座標 → 在整張原圖上的比例位置（0～1）
  _cropFrac(it, p) {
    const c = it.crop ?? FULL, l = imageLocal(it, p);
    return { x: c.x + c.w / 2 + l.x / it.w * c.w, y: c.y + c.h / 2 + l.y / it.h * c.h };
  }

  _cropDrag(a, w) {
    const it = this._item(this.cropping.id), p = this._cropFrac(it, w), o = a.crop0, d = a.dir;
    const c = it.crop ?? FULL, dx = p.x - a.start.x, dy = p.y - a.start.y;
    // 裁切範圍在螢幕上至少 16px
    const mw = Math.min(o.w, 16 / this.view.s / (it.w / c.w)), mh = Math.min(o.h, 16 / this.view.s / (it.h / c.h));
    let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
    if (d === 'move') {
      const mx = clamp(dx, -x0, 1 - x1), my = clamp(dy, -y0, 1 - y1);
      x0 += mx; x1 += mx; y0 += my; y1 += my;
    } else {
      if (d.includes('w')) x0 = clamp(x0 + dx, 0, x1 - mw);
      if (d.includes('e')) x1 = clamp(x1 + dx, x0 + mw, 1);
      if (d.includes('n')) y0 = clamp(y0 + dy, 0, y1 - mh);
      if (d.includes('s')) y1 = clamp(y1 + dy, y0 + mh, 1);
    }
    this.cropping.crop = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    this._placeCrop();
  }

  // 圖片畫到 canvas，旋轉、裁切跟畫面一樣；圖還沒載好回傳 false
  drawImageItem(ctx, it) {
    const img = this.els.get(it.id)?.querySelector('img');
    if (!img?.complete || !img.naturalWidth) return false;
    const c = it.crop ?? FULL, nw = img.naturalWidth, nh = img.naturalHeight;
    ctx.save();
    ctx.translate(it.x + it.w / 2, it.y + it.h / 2);
    if (it.rot) ctx.rotate(it.rot * RAD);
    ctx.drawImage(img, c.x * nw, c.y * nh, c.w * nw, c.h * nh, -it.w / 2, -it.h / 2, it.w, it.h);
    ctx.restore();
    return true;
  }

  deleteSelected() {
    if (this.readOnly) return;
    if (!this.sel.size) return;
    this.commitText();
    const ids = this.sel;
    this.setSelection([]);
    const n = this.items.length;
    const before = this._snap();
    this.items = this.items.filter(x => !ids.has(x.id));
    if (this.items.length === n) return;
    ids.forEach(id => this._unmount(id));
    this._commit(before);
  }

  undo() {
    if (this.readOnly) return;
    this.endCrop();
    if (this.historyDelegate) return this.historyDelegate.undo();
    this.commitText();
    if (!this.undoStack.length) return;
    this.redoStack.push(this.items);
    this.items = this.undoStack.pop();
    this._renderAll();
    this._history();
    this.cb.onChange?.();
  }

  redo() {
    if (this.readOnly) return;
    this.endCrop();
    if (this.historyDelegate) return this.historyDelegate.redo();
    this.commitText();
    if (!this.redoStack.length) return;
    this.undoStack.push(this.items);
    this.items = this.redoStack.pop();
    this._renderAll();
    this._history();
    this.cb.onChange?.();
  }

  pastePosition() {
    const rect = this.vp.getBoundingClientRect();
    const position = this.lastPointer;
    if (position && position.x >= rect.left && position.x <= rect.right && position.y >= rect.top && position.y <= rect.bottom) return this.toWorld(position.x, position.y);
    return this.toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  addText(text, position = this.pastePosition()) {
    if (this.readOnly || !text) return;
    this.commitText();
    const before = this._snap();
    const item = { id: uid(), type: 'text', x: r1(position.x), y: r1(position.y), size: this.style.text.size, text };
    this._join(item);
    this.items.push(item); this._mount(item); this._commit(before); this.setSelection([item.id]);
  }

  async addImage(file, position = null) {
    if (this.readOnly) return;
    if (this.touchEdit && this.sel.size) this._adopt();
    const { blob, w, h: ih } = await prepareImage(file);
    const blobId = uid();
    await db.put('blobs', blob, blobId);
    this.urls.set(blobId, URL.createObjectURL(blob));

    this.rect = this.vp.getBoundingClientRect();
    const r = this.rect, s = this.view.s;
    const k = Math.min(1 / s, (r.width * 0.8 / s) / w, (r.height * 0.8 / s) / ih);
    const iw = w * k, ihh = ih * k;
    const c = position ?? this.toWorld(r.left + r.width / 2, r.top + r.height / 2);
    const item = this._join({ id: uid(), type: 'image', blobId, x: r1(c.x - iw / 2), y: r1(c.y - ihh / 2), w: r1(iw), h: r1(ihh) });

    const before = this._snap();
    this.items.push(item);
    this._mount(item);
    this._commit(before);
    this.setSelection([item.id]);
  }

  // 插入一組新物件（AI 回傳的元件，已經是世界座標），一次復原就能還原，插入後選取方便拖動對照
  insertItems(items) {
    if (this.readOnly || !items.length) return;
    this.commitText();
    const before = this._snap();
    this._regroup(items);
    for (const item of items) { this.items.push(item); this._mount(item); }
    this._commit(before);
    this.setSelection(items.map(it => it.id));
  }

  // 圖檔載得到嗎（貼上從別處複製來的圖片時檢查）
  async hasBlob(blobId) {
    try { return !!(await this._url(blobId)); } catch { return false; }
  }

  // 螢幕座標上最上層的物件，沒有就 null
  itemAt(cx, cy) {
    return this._hitsAt(this.toWorld(cx, cy))[0] ?? null;
  }

  // 正在打字的文字框裡（右鍵留給瀏覽器的剪下／貼上選單）；文字框平常也是 contenteditable，沒 focus 就不算
  typingIn(target) {
    const a = document.activeElement;
    return !!a?.isContentEditable && a.contains(target);
  }

  selectionHas(cx, cy) {
    return this.sel.size > 0 && this._inSelBox(this.toWorld(cx, cy));
  }

  // 截圖／匯出範圍：指定物件（沒給就全部）的外框外加一點留白；沒有內容回傳 null
  exportArea(ids = null, pad = 24) {
    const b = this.contentBounds(ids);
    return b && { x: b.x0 - pad, y: b.y0 - pad, w: b.x1 - b.x0 + pad * 2, h: b.y1 - b.y0 + pad * 2 };
  }

  // 把 area 範圍畫成 PNG（給 AI 看手寫），ids 有給就只畫那些物件。顏色跟畫面一樣；文字只畫原始文字，不排 Markdown
  async toPNG(area, { ids = null, maxSide = 2400 } = {}) {
    const k = Math.min(2, maxSide / Math.max(area.w, area.h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(area.w * k));
    c.height = Math.max(1, Math.round(area.h * k));
    const ctx = c.getContext('2d');
    ctx.fillStyle = this.canvas;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.setTransform(k, 0, 0, k, -area.x * k, -area.y * k);
    ctx.lineCap = ctx.lineJoin = 'round';
    const css = getComputedStyle(this.vp);
    for (const it of this.items) {
      if (ids && !ids.has(it.id)) continue;
      ctx.globalAlpha = 1;
      if (it.type === 'stroke') {
        ctx.globalAlpha = it.tool === 'hl' ? .5 : 1;
        ctx.strokeStyle = this.inkColor(it);
        ctx.lineWidth = it.width;
        ctx.stroke(new Path2D(pathData(it.pts)));
      } else if (it.type === 'image') {
        this.drawImageItem(ctx, it);
      } else if (it.type === 'text') {
        // 畫顯示出來的文字（沒有 Markdown 符號），超出文字框的部分裁掉，避免疊到下一個框
        const el = this.els.get(it.id), lh = it.size * 1.45;
        if (!el) continue;
        const body = el.querySelector('.text-body'), w = el.offsetWidth, ht = el.offsetHeight;
        const pad = getComputedStyle(body), px = parseFloat(pad.paddingLeft), py = parseFloat(pad.paddingTop);
        ctx.save();
        if (it.fill) {
          ctx.fillStyle = it.fill;
          ctx.beginPath();
          ctx.roundRect(it.x, it.y, w, ht, it.card ? CARD_RADIUS : 4);
          ctx.fill();
        }
        if (it.border) {
          // 跟 outline 一樣畫在框外
          const bw = it.borderW ?? BORDER_W;
          ctx.strokeStyle = readableInk(it.border, this.canvas);
          ctx.lineWidth = bw;
          ctx.lineCap = it.borderStyle === 'dotted' ? 'round' : 'butt';
          ctx.setLineDash(it.borderStyle === 'dashed' ? [bw * 3, bw * 2] : it.borderStyle === 'dotted' ? [0, bw * 2] : []);
          ctx.beginPath();
          ctx.roundRect(it.x - bw / 2, it.y - bw / 2, w + bw, ht + bw, 4 + bw / 2);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.rect(it.x, it.y, w, ht);
        ctx.clip();
        if (el.classList.contains('has-block')) { this._drawBlocks(ctx, it, el, body); ctx.restore(); continue; }
        ctx.font = `${it.italic ? 'italic ' : ''}${it.bold ? 'bold ' : ''}${it.size}px ${FONTS[it.font] ?? css.fontFamily}`;
        ctx.fillStyle = textLook(it, this.canvas).color || css.color;
        ctx.textBaseline = 'middle';
        let y = it.y + py + lh / 2;
        // offsetWidth 是取整過的，padding 用 em 時會比實際窄一點點，多給 1px 才不會提早換行
        for (const line of wrapText(ctx, body.innerText, w - px * 2 + 1)) { ctx.fillText(line, it.x + px, y); y += lh; }
        ctx.restore();
      }
    }
    return new Promise((resolve, reject) => c.toBlob(b => b ? resolve(b) : reject(new Error('無法產生截圖')), 'image/png'));
  }

  // 有程式碼區塊、流程圖的文字框畫進截圖：照畫面上每個字的位置畫，區塊有自己的底色、字型、顏色。
  // 流程圖的 SVG 有 foreignObject 的話畫進去 canvas 就不能輸出，只好略過
  _drawBlocks(ctx, it, el, body) {
    const s = this.view.s, base = el.getBoundingClientRect();
    const world = r => ({ x: it.x + (r.left - base.left) / s, y: it.y + (r.top - base.top) / s, w: r.width / s, h: r.height / s });
    for (const pre of body.querySelectorAll('.md-pre')) {
      const b = world(pre.getBoundingClientRect()), css = getComputedStyle(pre);
      ctx.fillStyle = css.backgroundColor;
      ctx.beginPath();
      ctx.roundRect(b.x, b.y, b.w, b.h, parseFloat(css.borderTopLeftRadius) || 0);
      ctx.fill();
    }
    for (const img of body.querySelectorAll('img.md-diagram')) {
      const b = world(img.getBoundingClientRect());
      if (img.complete && img.naturalWidth && !('taints' in img.dataset)) ctx.drawImage(img, b.x, b.y, b.w, b.h);
    }
    ctx.textBaseline = 'middle';
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), range = document.createRange();
    for (let t; (t = walker.nextNode());) {
      const css = getComputedStyle(t.parentElement);
      ctx.font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
      ctx.fillStyle = css.color;
      // 同一行連續的字一起畫；換行、Tab 斷開，下一段從畫面上的位置重新開始
      let run = '', start = null;
      const flush = () => { if (run.trim()) ctx.fillText(run, start.x, start.y + start.h / 2); run = ''; start = null; };
      for (let i = 0; i < t.length;) {
        const n = t.data.codePointAt(i) > 0xffff ? 2 : 1, ch = t.data.slice(i, i + n);
        range.setStart(t, i);
        range.setEnd(t, i += n);
        if (ch === '\n' || ch === '\t') { flush(); continue; }
        const b = world(range.getBoundingClientRect());
        if (start && Math.abs(b.y - start.y) > 1) flush();
        start ??= b;
        run += ch;
      }
      flush();
    }
  }

  // 把 area 範圍複製成一塊 DOM（給列印／匯出 PDF），ids 有給就只放那些物件。
  // 直接複製畫面上的元素，Markdown、字型、圖片都跟畫面一樣；印在白紙上，顏色照白底重算
  printSheet(area, ids = null) {
    const sheet = h('div', 'print-sheet');
    sheet.style.width = area.w + 'px';
    sheet.style.height = area.h + 'px';
    const world = h('div', 'world');
    world.style.transform = `translate(${-area.x}px, ${-area.y}px)`;
    const svg = document.createElementNS(SVGNS, 'svg');
    svg.setAttribute('class', 'ink');
    const layers = [[this.imgLayer, h('div', 'layer')], [this.svg, svg], [this.textLayer, h('div', 'layer')]];
    const byId = new Map(this.items.map(it => [it.id, it]));
    // 照 DOM 順序（＝畫面上的疊放順序）複製；套索、遠端預覽這些不是物件的元素略過
    for (const [from, to] of layers) for (const el of from.children) {
      const it = byId.get(el.dataset.id);
      if (!it || this.els.get(it.id) !== el || (ids && !ids.has(it.id))) continue;
      const copy = el.cloneNode(true);
      copy.classList.remove('selected', 'picked', 'cropping');
      if (it.type === 'stroke') copy.setAttribute('stroke', it.tool === 'hl' ? it.color : readableInk(it.color, PAPER));
      if (it.type === 'text') {
        copy.querySelector('.text-body').removeAttribute('contenteditable');
        Object.assign(copy.style, textLook(it, PAPER));
      }
      to.append(copy);
    }
    world.append(...layers.map(([, to]) => to));
    sheet.append(world);
    return sheet;
  }

  // 結束目前的文字編輯（會觸發 focusout 存檔）
  commitText() {
    const a = document.activeElement;
    if (a?.classList?.contains('text-body')) a.blur();
  }

  // 讓正在輸入的游標留在可見範圍（手機鍵盤彈出時）
  revealCaret() {
    const body = document.activeElement;
    if (!body?.classList?.contains('text-body') || this.userMoved) return;
    const vr = this.vp.getBoundingClientRect();
    let r = null;
    const sel = getSelection();
    if (sel.rangeCount) {
      const rects = sel.getRangeAt(0).getClientRects();
      if (rects.length) r = rects[rects.length - 1];
    }
    // 空的文字框沒有游標位置可量：游標就在左上角，不能拿整個框當游標，不然全寬的框會被橫向捲走
    if (!r || (!r.width && !r.height)) {
      const b = body.getBoundingClientRect(), empty = !body.textContent;
      r = empty ? { left: b.left, right: b.left + 2, top: b.top, bottom: b.bottom } : b;
    }
    // 手機的文字框幾乎跟畫面一樣寬，左右不用留邊，免得打到行尾時畫布一直抖
    const m = 24, side = this.touchEdit ? 2 : m;
    let dx = 0, dy = 0;
    const low = vr.bottom - m - (this.touchEdit ? 48 : 0);
    if (r.bottom > low) dy = low - r.bottom;
    else if (r.top < vr.top + m) dy = vr.top + m - r.top;
    if (r.right > vr.right - side) dx = vr.right - side - r.right;
    else if (r.left < vr.left + side) dx = vr.left + side - r.left;
    if (!dx && !dy) return;
    // 記住自己移到哪裡：打完字沒被手動移動過的話，會回到原本的位置（見 _returnView）
    this.autoView = { x: this.view.x + dx, y: this.view.y + dy, s: this.view.s };
    if (this.touchEdit && Math.hypot(dx, dy) > 30) this.animateView(this.autoView.x, this.autoView.y, this.autoView.s);  // 移得多就滑過去，才看得出往哪裡動
    else this.setView(this.autoView.x, this.autoView.y, this.autoView.s);
  }

  // 為了讓出鍵盤而移動的畫布，打完字移回去，不會在無限畫布上迷路。
  // 使用者自己移動過、或移回去會看不到剛才打字的東西（新增在畫面外的），就留在原地
  _returnView(id) {
    const from = this.typingFrom, auto = this.autoView;
    this.typingFrom = this.autoView = null;
    if (!this.touchEdit || !from || !auto || this.view.s !== from.s || (!this.anim && ['x', 'y'].some(k => Math.abs(this.view[k] - auto[k]) > 1))) return;
    const item = this._item(id), b = item && this._box(item);
    if (b && ((b.y + b.h) * from.s + from.y < 24 || b.y * from.s + from.y > (this.fullHeight ?? this.vp.clientHeight) - 120)) return;
    if (document.hidden) this.setView(from.x, from.y, from.s);  // 正要離開：直接歸位，下次打開才在原本的地方
    else this.animateView(from.x, from.y, from.s);
  }

  // ---------- events ----------
  _bind() {
    const vp = this.vp;
    vp.addEventListener('pointerdown', e => this._down(e));
    // 手機長按：iPhone 會自己去選旁邊的字，或跑到最近的文字框開始打字。畫布的手勢都由 pointer 事件處理，
    // 所以擋掉系統的；正在打字的文字框要能長按移動游標、選字，按鈕（複製程式碼）要能點，留給系統
    vp.addEventListener('touchstart', e => {
      if (this.touchEdit && e.cancelable && !e.target.closest('button:not(.sel-handle)') && !this.typingIn(e.target)) e.preventDefault();
    }, { passive: false });
    vp.addEventListener('pointermove', e => this._move(e));
    vp.addEventListener('pointerup', e => this._up(e));
    vp.addEventListener('pointercancel', e => this._up(e));
    vp.addEventListener('pointerleave', e => { if (!this.action) this.cursor.hidden = true; });
    vp.addEventListener('dblclick', e => this._dblEdit(e));
    vp.addEventListener('wheel', e => this._wheel(e), { passive: false });
    vp.addEventListener('contextmenu', e => { if (!this.typingIn(e.target)) e.preventDefault(); });
    // focus 到文字框時瀏覽器可能偷偷捲動 overflow:hidden 的容器，強制歸零
    vp.addEventListener('scroll', () => { vp.scrollTop = 0; vp.scrollLeft = 0; });
    this.textLayer.addEventListener('focusin', e => this._focusIn(e));
    this.textLayer.addEventListener('focusout', e => this._focusOut(e));
    this.textLayer.addEventListener('input', () => this._input());
    // Ctrl+B／Ctrl+I：瀏覽器預設會插入 <b>／<i>，改成 Markdown 或整個文字框的格式
    this.textLayer.addEventListener('keydown', e => {
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && this.editing) {
        e.preventDefault();
        this._indent(e.shiftKey);
        return;
      }
      const k = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase();
      if (k !== 'b' && k !== 'i') return;
      e.preventDefault();
      this.toggleMark(k === 'b' ? 'bold' : 'italic');
    });
    this.textLayer.addEventListener('paste', e => {
      e.preventDefault();
      e.stopPropagation();
      document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
    });
    window.addEventListener('resize', () => { this.rect = vp.getBoundingClientRect(); });
    // 觸控筆懸停時瀏覽器會送 pointermove；離開感應範圍送 relatedTarget 為 null 的 pointerout
    document.addEventListener('pointermove', e => { if (e.pointerType === 'pen') this._penIn(); }, true);
    document.addEventListener('pointerout', e => { if (e.pointerType === 'pen' && !e.relatedTarget) this._penOut(); }, true);
  }

  // 筆靠近之前就壓著的觸控是握筆的手掌：中止它的動作，之後也不再理它
  _penIn() {
    if (this.penNear) return;
    this.penNear = true;
    for (const [id, p] of this.pointers) if (p.type === 'touch') this.pointers.delete(id);
    if (this.action && this.action.ptype !== 'pen' && this.action.ptype !== 'mouse') this._abort();
  }

  _penOut() {
    this.penNear = false;
    this.penEraser = false;
    this.penLeftAt = performance.now();
    if (!this.action) this.cursor.hidden = true;
  }

  // 手機版面：手指，或電腦瀏覽器縮窄後的滑鼠。觸控筆另外處理
  _finger(type) { return this.touchEdit && type !== 'pen'; }

  _touches() {
    return [...this.pointers.values()].filter(p => p.type === 'touch');
  }

  _down(e) {
    this._stopAnim();
    this.rect = this.vp.getBoundingClientRect();
    this.lastPointer = { x: e.clientX, y: e.clientY };
    this.downAt = performance.now();
    this.downStamp = e.timeStamp;
    this.downType = e.pointerType;
    this.noFocusUntil = 0;
    if (!this.pointers.size) this.downEditing = !!this.editing;
    if (e.pointerType === 'mouse' && e.button !== 0) {
      if (e.button === 1 && !this.action) {
        e.preventDefault();
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: 'mouse' });
        this._startPan(e, null);
      }
      // 右鍵不要 focus 到文字框（文字框平常就是 contenteditable），選單才是畫布的選單
      if (e.button === 2 && !this.typingIn(e.target)) e.preventDefault();
      return;
    }
    if (this.spacePan && e.pointerType === 'mouse' && !this.action) {
      e.preventDefault();
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: 'mouse' });
      this._startPan(e, null);
      try { this.vp.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }

    const isPen = e.pointerType === 'pen';
    const isTouch = e.pointerType === 'touch';
    if (isPen) this._penIn();
    else if (isTouch && (this.penNear || performance.now() - this.penLeftAt < PALM_GRACE)) return;

    // 程式碼區塊的「複製」：唯讀也可以按；畫筆、橡皮擦照樣畫，不會誤按到看不見的按鈕
    const copy = e.target.closest('.md-copy');
    if (copy && !copy.closest('.text-item').contains(document.activeElement) && (this.readOnly || ['select', 'lasso', 'text'].includes(this.tool))) {
      e.preventDefault();
      this._copyBlock(copy);
      return;
    }
    if (this.readOnly) {
      e.preventDefault();
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
      this._startPan(e, null);
      try { this.vp.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      return;
    }

    if (isTouch && e.isPrimary) {
      // 新的觸控序列開始：清掉可能殘留的舊觸控點
      for (const [id, p] of this.pointers) if (p.type === 'touch') this.pointers.delete(id);
      if (this.action && this.action.ptype !== 'pen') this.action = null;
    }
    if (isPen) {
      if (this.action && this.action.ptype !== 'pen') this._abort();
    } else if (isTouch && this.action?.ptype === 'pen') {
      return; // 觸控筆書寫中，忽略手掌
    }

    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });

    if (isTouch) {
      const t = this._touches();
      if (t.length >= 2) {
        if (this.action?.kind !== 'gesture') {
          this._abort();
          this._startGesture(t);
        }
        return;
      }
    }
    if (this.action) return;

    const itemEl = e.target.closest('.item');
    const textEl = e.target.closest('.text-item');
    const editingText = textEl?.contains(document.activeElement);
    const check = e.target.closest('.md-check');
    if (check && textEl && !editingText && ['select', 'lasso', 'text'].includes(this.tool)) {
      e.preventDefault();
      this._toggleTask(textEl.dataset.id, Number(check.dataset.at));
      return;
    }
    // 文字工具，或點在正在編輯的文字框裡：交給瀏覽器放游標。
    // 不能先 blur 再讓瀏覽器 focus 回來，手機鍵盤會收起又跳出。
    if (textEl && (this.tool === 'text' || editingText)) return;

    e.preventDefault();
    // 打字中在空白處按下：先不收鍵盤，拖動＝移動畫布，點一下才結束編輯（見 _up）；
    // 文字框兩側的寬度把手也不收
    const onHandle = !!e.target.closest('[data-transform]');
    const keepEdit = !!this.editing && document.activeElement?.classList?.contains('text-body') && !isPen
      && (onHandle || (!this.mouseMode && !itemEl && ['text', 'select'].includes(this.tool) && !this._inSelBox(this.toWorld(e.clientX, e.clientY))));
    if (!keepEdit) this.commitText();
    if (document.activeElement?.matches('input, select, textarea')) document.activeElement.blur();
    try { this.vp.setPointerCapture(e.pointerId); } catch { /* ignore */ }

    const w = this.toWorld(e.clientX, e.clientY);
    const base = { id: e.pointerId, ptype: e.pointerType };
    // 裁切中：拖曳裁切框或把手調整範圍；其他地方拖曳＝移動畫布，點一下＝完成裁切
    if (this.cropping) {
      const crop = e.target.closest('[data-crop]');
      if (crop) return this._startCropDrag(base, w, crop.dataset.crop);
      return this._startPan(e, w);
    }
    // 觸控筆的橡皮擦端＝這一筆用橡皮擦。有的瀏覽器只給 button 5、沒給 buttons 32，兩個都看。
    // Chrome 懸停時看不出筆尾，輕碰也可能還沒標成橡皮擦；翻轉筆一定會離開感應範圍，
    // 所以擦過一次就記著，到筆離開前的每一筆都是橡皮擦
    if (isPen && (e.buttons & 32 || e.button === 5)) this.penEraser = true;
    let t = isPen && this.penEraser ? 'eraser' : this.tool;
    // 按住筆的側鍵（回報成 buttons 2）拖曳＝套索選取，什麼工具都一樣
    if (isPen && t !== 'eraser' && (e.buttons & 2 || e.button === 2)) return this._startLasso({ ...base, barrel: true }, w);
    const transform = e.target.closest('[data-transform]');
    if (transform && (t === 'select' || t === 'lasso' || keepEdit)) return this._startTransform(base, w, transform.dataset.transform);
    // 選取工具下筆尖照樣用最後用過的畫筆寫，選取交給手指和滑鼠（把手、裁切在上面已經處理）
    if (isPen && t === 'select') t = this.lastBrush;

    if (t === 'pen' || t === 'hl' || t === 'eraser') {
      if (t === 'eraser') {
        this.action = { ...base, kind: 'erase', before: this._snap(), hit: false, last: w };
        this._showCursor(e);
        this._eraseAt(w);
      } else {
        this._startStroke(base, w, t);
      }
      return;
    }

    if (t === 'select' || t === 'lasso') {
      if (this._extend(e)) { const hit = this._hitsAt(w)[0]; if (hit) return this._toggleSel(hit); }
      if (this.mouseMode) return this._mouseDown(e, base, w);
      // 拖曳已選取的物件（選取框內）＝移動物件；未選取的物件或空白處＝移動畫布。
      // 選取只在放開時（點一下）發生，不在按下時。
      if (this._inSelBox(w)) {
        this._startMove(base, w);
        // 已選取的文字框裡點連結＝開啟連結（拖曳仍是移動）
        this.action.link = e.target.closest('a.md-link')?.href;
        return;
      }
      if (t === 'lasso' && !itemEl) return this._startLasso(base, w);
    }

    this._startPan(e, w);
    if (keepEdit) this.action.defer = true;
    else if (this._finger(e.pointerType) && t === 'select') this._hold(this.action, base, w);
  }

  // 按住物件不放：選取它並直接拖著走，不用先點一下
  _hold(pan, base, w) {
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => {
      if (this.action !== pan || pan.moved) return;
      const hit = this._hitsAt(w)[0];
      if (!hit) return;
      if (hit.group !== this.openGroup) this.openGroup = null;
      this.setSelection(this.pick(hit));
      this._startMove(base, w);
      this.action.picked = true;
      navigator.vibrate?.(12);
    }, 260);
  }

  _startPan(e, w) {
    this.action = {
      id: e.pointerId, ptype: e.pointerType, kind: 'pan',
      sx: e.clientX, sy: e.clientY, vx: this.view.x, vy: this.view.y, moved: false, at: w,
    };
  }

  _move(e) {
    this.lastPointer = { x: e.clientX, y: e.clientY };
    const erasing = this.action?.kind === 'erase' && this.action.id === e.pointerId;
    const isPen = e.pointerType === 'pen';
    const eraserNear = isPen && (e.buttons & 32 || this.penEraser);
    if (erasing || (!this.action && (eraserNear || (this.tool === 'eraser' && e.pointerType !== 'touch')))) this._showCursor(e);
    // 筆尾輕碰時先被當成筆尖在畫，壓下去才標成橡皮擦（可能換了 pointerId）：整筆改成擦除
    if (this.action?.kind === 'draw' && this.action.ptype === 'pen' && isPen && e.buttons & 32) this._drawToErase(this.action, e);
    const p = this.pointers.get(e.pointerId);
    if (!p) return;
    p.x = e.clientX;
    p.y = e.clientY;
    const a = this.action;
    if (!a) return;
    if (a.kind === 'gesture') return this._gesture();
    if (a.id !== e.pointerId) return;

    if (a.kind === 'draw') {
      const evs = e.getCoalescedEvents?.();
      for (const ev of evs?.length ? evs : [e]) this._addPoint(a, this.toWorld(ev.clientX, ev.clientY));
      a.path.setAttribute('d', pathData(a.item.pts));
    } else if (a.kind === 'erase') {
      this._eraseAt(this.toWorld(e.clientX, e.clientY));
    } else if (a.kind === 'lasso') {
      const w = this.toWorld(e.clientX, e.clientY);
      const last = a.pts[a.pts.length - 1];
      if (Math.hypot(w.x - last[0], w.y - last[1]) * this.view.s < 3) return;
      a.pts.push([r1(w.x), r1(w.y)]);
      a.path.setAttribute('d', 'M' + a.pts.map(q => q.join(' ')).join('L') + 'Z');
    } else if (a.kind === 'marquee') {
      const w = this.toWorld(e.clientX, e.clientY);
      a.end = w;
      a.path.setAttribute('d', `M${a.at.x} ${a.at.y}H${w.x}V${w.y}H${a.at.x}Z`);
    } else if (a.kind === 'pan') {
      const dx = e.clientX - a.sx, dy = e.clientY - a.sy;
      if (!a.moved && Math.hypot(dx, dy) < 6) return;
      a.moved = true;
      if (this.editing) this.userMoved = true;
      this.setView(a.vx + dx, a.vy + dy, this.view.s);
    } else if (a.kind === 'move') {
      const w = this.toWorld(e.clientX, e.clientY);
      let dx = w.x - a.start.x, dy = w.y - a.start.y;
      if (!a.moved && Math.hypot(dx, dy) * this.view.s < 6) return;
      if (!a.moved) {
        if (a.menuFrom) { this.setSelection(a.menuFrom); this.cb.onHold?.(null); }
        this._beginMove(a);
      }
      [dx, dy] = this._snapMove(a, dx, dy, e);
      this._applyMove(a, dx, dy);
    } else if (a.kind === 'transform') {
      this._transform(a, this.toWorld(e.clientX, e.clientY));
    } else if (a.kind === 'crop') {
      this._cropDrag(a, this.toWorld(e.clientX, e.clientY));
    }
  }

  _up(e) {
    if (!this.pointers.delete(e.pointerId)) return;
    const a = this.action;
    if (!a) return;
    if (a.kind === 'gesture') {
      if (this._touches().length < 2) {
        // 兩指點一下（沒有移動、很快放開）。按下時正在打字的不算：一次復原會把這次打的字整段拿掉
        if (this.touchEdit && !this.downEditing && performance.now() - a.t0 < 260 && Math.abs(this.view.s / a.v0.s - 1) < .02 && Math.hypot(this.view.x - a.v0.x, this.view.y - a.v0.y) < 10) {
          this.setView(a.v0.x, a.v0.y, a.v0.s);
          this.cb.onTwoFingerTap?.();
        }
        this.action = this.pointers.size ? { kind: 'idle' } : null;
      }
      return;
    }
    if (a.kind === 'idle') {
      if (!this.pointers.size) this.action = null;
      return;
    }
    if (a.id !== e.pointerId) return;
    this.action = null;

    switch (a.kind) {
      case 'draw':
        this.items.push(this._join(a.item));
        this._commit(a.before);
        break;
      case 'erase':
        if (a.hit) this._commit(a.before);
        if (a.ptype !== 'mouse') this.cursor.hidden = true;
        break;
      case 'lasso':
        this._endLasso(a);
        // 拿著畫筆用側鍵圈選：換到選取工具，手指才能拖動選到的東西（筆尖照樣能寫）
        if (a.barrel && this.sel.size && this.tool !== 'select' && this.tool !== 'lasso') this.cb.onTool?.('select');
        break;
      case 'marquee':
        this._endMarquee(a);
        break;
      case 'move':
        if (a.moved) this._finishMove(a);
        else if (a.menuFrom) break;  // 長按選單已經開了
        else if (a.link) this._openLink(a.link);
        else if (!a.picked) {
          const only = this.sel.size === 1 && this._item([...this.sel][0]);
          if (this._doubleTap(e, a.start)) break;
          if (this._finger(a.ptype) && only?.type === 'text') this._focusText(only.id);
          else this._tapSelect(a.start);
        }
        break;
      case 'transform':
        this._dragHandle(null);
        if (a.changed) {
          this._unsnap();
          // 編輯中的文字框，寬度跟文字一起存成一步
          if (this.editing) { this.editing.styled = true; this.cb.onChange?.(); }
          else this._commit(a.before);
        }
        this._updateSelBox();
        break;
      case 'pan':
        if (a.defer && !a.moved) this.commitText();
        if (a.moved || !a.at) break;
        if (this.cropping) this.endCrop();
        else if (this.tool === 'text') this._newText(a.at);
        else if ((this.tool === 'select' || this.tool === 'lasso') && !this._doubleTap(e, a.at)) this._tapSelect(a.at, a.defer);
        break;
    }
  }

  // 手機：快速點兩下文字＝直接打字、圖片＝裁切，不管它在不在一組裡。第一下照常選取。
  // 間隔從第一下放開算到第二下按下，第二下按久一點沒關係。不用瀏覽器的 dblclick（見 _dblEdit）：它 0.5 秒內都算，平常速度點兩下想選其中一個，會變成打字
  _doubleTap(e, w) {
    const last = this.lastTap;
    this.lastTap = { x: e.clientX, y: e.clientY, t: e.timeStamp };
    if (!this._finger(e.pointerType) || !last || this.downStamp - last.t > 320 || Math.hypot(last.x - e.clientX, last.y - e.clientY) > 24) return false;
    const hit = this._hitsAt(w)[0];
    if (!hit || hit.type === 'stroke' || !this.sel.has(hit.id)) return false;
    this.lastTap = null;
    this.setSelection([hit.id]);
    if (hit.type === 'image') this.startCrop(); else this._focusText(hit.id);
    return true;
  }

  // 被雙指手勢或觸控筆打斷的動作
  _abort() {
    const a = this.action;
    this.action = null;
    if (!a) return;
    if (a.kind === 'transform') { this._dragHandle(null); this._unsnap(); }
    if (a.kind === 'draw' || a.kind === 'lasso' || a.kind === 'marquee') a.path.remove();
    else if (a.kind === 'move' && a.moved) this._finishMove(a);
    else if ((a.kind === 'transform' && a.changed) || (a.kind === 'erase' && a.hit)) this._commit(a.before);
    this.cursor.hidden = true;
  }

  _startGesture([a, b]) {
    if (this.editing) this.userMoved = true;
    this.action = { kind: 'gesture', a, b, d0: Math.max(dist(a, b), 1), m0: mid(a, b), v0: { ...this.view }, t0: performance.now() };
  }

  _gesture() {
    const g = this.action, r = this.rect;
    const m = mid(g.a, g.b);
    const s = clamp(g.v0.s * dist(g.a, g.b) / g.d0, MIN_S, MAX_S);
    const wx = (g.m0.x - r.left - g.v0.x) / g.v0.s;
    const wy = (g.m0.y - r.top - g.v0.y) / g.v0.s;
    this.setView(m.x - r.left - wx * s, m.y - r.top - wy * s, s);
  }

  _wheel(e) {
    e.preventDefault();
    // 只停 animateView；滾輪自己的滑行要接著累加
    cancelAnimationFrame(this.anim);
    this.anim = 0;
    this.rect = this.vp.getBoundingClientRect();
    const k = e.deltaMode === 1 ? 16 : 1;
    if (e.ctrlKey || e.metaKey) {
      const d = clamp(e.deltaY * k, -WHEEL_ZOOM_MAX, WHEEL_ZOOM_MAX);
      this.zoomAt(e.clientX - this.rect.left, e.clientY - this.rect.top, Math.exp(-d * 0.01));
      return;
    }
    let dx = e.deltaX * k, dy = e.deltaY * k;
    if (WIN_CHROMIUM && e.deltaMode === 0 && !e.shiftKey) [dx, dy] = this._unswap(e, dx, dy);
    // 只有直向滾輪的滑鼠：Shift+滾輪＝橫向（有些瀏覽器已經自己轉好）
    if (e.shiftKey && !dx) [dx, dy] = [dy, 0];
    // 一格一格的滾輪每格跳約 100px，補成短動畫，跟瀏覽器原生捲動一樣順；
    // 高解析度滾輪、觸控板本來就是連續的小數值，直接套用才跟手
    if (e.deltaMode === 1 || Math.max(Math.abs(dx), Math.abs(dy)) >= WHEEL_NOTCH) {
      this.glide.tau = e.timeStamp - this.thumbAt < WHEEL_BOTH ? WHEEL_GLIDE_BOTH : WHEEL_GLIDE;
      this._glide(dx, dy);
    } else this.setView(this.view.x - dx, this.view.y - dy, this.view.s);
  }

  // Windows 版 Chrome 為了舊的 Logitech 驅動，會把「跟前一則橫向滾動同一個時間刻度」的直向滾動
  // 當成橫向（ui/views/win/hwnd_message_handler.cc）。拇指滾輪和直向滾輪一起滾時，
  // 往下那一格就會變成往左一格（deltaX -100），畫面往反方向跳。認出這種整格的橫向事件，還原成直向。
  // wheelDelta 是「格數 × 120 ÷ devicePixelRatio」：整數格＝滾輪的一格，拇指滾輪只有零點幾格。
  // 觸控板（精確式觸控板、Mac）的 wheelDelta 跟 delta 一比一（取整數），不是滾輪，整段都不處理。
  _unswap(e, dx, dy) {
    const wx = e.wheelDeltaX ?? 0, wy = e.wheelDeltaY ?? 0;
    if ((dx && Math.abs(wx) === Math.trunc(Math.abs(e.deltaX))) || (dy && Math.abs(wy) === Math.trunc(Math.abs(e.deltaY)))) return [dx, dy];
    const dpr = devicePixelRatio || 1;
    const ticksX = wx * dpr / 120, ticksY = wy * dpr / 120;
    const whole = t => Math.abs(t) >= .95 && Math.abs(t - Math.round(t)) < .05;
    if (!dx && dy && whole(ticksY)) this.lineY = Math.abs(dy / Math.round(ticksY));
    if (dy || !dx) return [dx, dy];
    if (!whole(ticksX)) {
      this.thumbAt = e.timeStamp;
      this.thumbTicks = Math.abs(ticksX);
      return [dx, dy];
    }
    // 被改判的那一格前面是很小的拇指滾輪事件；拇指滾輪本身用力撥到接近一格時不算
    if (e.timeStamp - this.thumbAt > WHEEL_SWAPPED || this.thumbTicks >= .5) return [dx, dy];
    // 往下一格：wheelDeltaY -120 → 改判後 wheelDeltaX +120、deltaX -100；還原成 deltaY +100
    const ticks = Math.round(ticksX);
    return [0, ticks * (this.lineY || Math.abs(dx / ticks))];
  }

  // 把滾動距離累加起來，每個畫格走剩下距離的一部分（指數減速），連續滾動時會一直接續
  _glide(dx, dy) {
    const g = this.glide;
    g.x += dx;
    g.y += dy;
    if (g.frame) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.setView(this.view.x - g.x, this.view.y - g.y, this.view.s);
      g.x = g.y = 0;
      return;
    }
    let last = performance.now();
    const step = now => {
      const f = 1 - Math.exp(-(now - last) / g.tau);
      last = now;
      let sx = g.x * f, sy = g.y * f;
      if (Math.abs(g.x - sx) < .5 && Math.abs(g.y - sy) < .5) [sx, sy] = [g.x, g.y];
      g.x -= sx;
      g.y -= sy;
      this.setView(this.view.x - sx, this.view.y - sy, this.view.s);
      g.frame = g.x || g.y ? requestAnimationFrame(step) : 0;
    };
    g.frame = requestAnimationFrame(step);
  }

  // ---------- ink ----------
  _startStroke(base, w, tool) {
    const st = this.style[tool];
    const item = {
      id: uid(), type: 'stroke', tool, color: st.color,
      width: st.width, // 粗細固定，不隨畫面縮放改變
      pts: [[r1(w.x), r1(w.y)]],
    };
    const path = this._mount(item);
    this.action = { ...base, kind: 'draw', item, path, before: this._snap() };
  }

  _drawToErase(a, e) {
    a.path.remove();
    this.penEraser = true;
    this.pointers.delete(a.id);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: 'pen' });
    const [x, y] = a.item.pts[0];
    this.action = { id: e.pointerId, ptype: 'pen', kind: 'erase', before: a.before, hit: false, last: { x, y } };
    for (const [px, py] of a.item.pts) this._eraseAt({ x: px, y: py });
  }

  _addPoint(a, w) {
    const last = a.item.pts[a.item.pts.length - 1];
    if (Math.hypot(w.x - last[0], w.y - last[1]) * this.view.s < 1.5) return;
    a.item.pts.push([r1(w.x), r1(w.y)]);
  }

  _showCursor(e) {
    const d = this.style.eraser.width * 2;
    const r = this.vp.getBoundingClientRect();
    Object.assign(this.cursor.style, {
      width: d + 'px', height: d + 'px',
      left: e.clientX - r.left - d / 2 + 'px',
      top: e.clientY - r.top - d / 2 + 'px',
    });
    this.cursor.hidden = false;
  }

  _eraseAt(w) {
    const a = this.action;
    const r = this.style.eraser.width / this.view.s;
    const steps = Math.max(1, Math.ceil(dist(a.last, w) / (r / 2)));
    const samples = [];
    for (let i = 1; i <= steps; i++) {
      samples.push({ x: a.last.x + (w.x - a.last.x) * i / steps, y: a.last.y + (w.y - a.last.y) * i / steps });
    }
    a.last = w;

    const partial = this.style.eraser.mode === 'partial';
    let changed = false;
    const next = [];
    for (const it of this.items) {
      if (it.type !== 'stroke' || !samples.some(p => strokeHit(it, p, r))) {
        next.push(it);
        continue;
      }
      changed = true;
      if (partial) {
        // 局部擦除：把筆跡切成剩下的片段，原位置插回去以保持上下順序
        let pieces = [it.pts];
        for (const p of samples) {
          pieces = pieces.flatMap(pc => cutStroke(pc, p, r + it.width / 2) ?? [pc]);
        }
        const oldEl = this.els.get(it.id);
        for (const pts of pieces) {
          const piece = { ...it, id: uid(), pts };
          next.push(piece);
          this._mount(piece, oldEl);
        }
      }
      this._unmount(it.id);
    }
    if (changed) {
      this.items = next;
      a.hit = true;
    }
  }

  // ---------- selection ----------
  _item(id) {
    return this.items.find(x => x.id === id);
  }

  _box(it) {
    if (it.type === 'stroke') {
      const b = bbox(it), p = it.width / 2;
      return { x: b[0] - p, y: b[1] - p, w: b[2] - b[0] + 2 * p, h: b[3] - b[1] + 2 * p };
    }
    if (it.type === 'image') {
      if (!it.rot) return { x: it.x, y: it.y, w: it.w, h: it.h };
      // 旋轉後的外框
      const c = Math.abs(Math.cos(it.rot * RAD)), s = Math.abs(Math.sin(it.rot * RAD));
      const w = it.w * c + it.h * s, ht = it.w * s + it.h * c;
      return { x: it.x + (it.w - w) / 2, y: it.y + (it.h - ht) / 2, w, h: ht };
    }
    const el = this.els.get(it.id);
    return { x: it.x, y: it.y, w: el?.offsetWidth ?? 0, h: el?.offsetHeight ?? 0 };
  }

  _updateSelBox() {
    // 文字框不能旋轉，選取裡有文字就不給旋轉把手
    const types = this.selectedTypes(), text = types.has('text'), onlyText = text && types.size === 1;
    // 編輯文字時只留左右兩個寬度把手，免得打字時誤拉到縮放
    const typing = !!this.editing, cards = this._onlyCards(), { units, whole } = this.groupState();
    for (const handle of this.selBox.children) {
      const d = handle.dataset.transform;
      handle.hidden = this.readOnly || !!whole || (text && d === 'rotate') || ((typing || cards) && d !== 'e' && d !== 'w')
        || (onlyText && (d === 'n' || d === 's'));  // 文字框的高度跟著內容，上下拉沒有意義
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of this.sel) {
      const it = this._item(id);
      if (!it) continue;
      const b = this._box(it);
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    }
    this._updateGroupBox();
    if (x0 === Infinity) {
      this.selBounds = null;
      this.selBox.hidden = true;
      this.cb.onSelBox?.();
      return;
    }
    // 選取框在螢幕上至少 44px，細筆跡的把手才不會擠在一起、手指點框內不會誤觸把手
    const pad = 6 / this.view.s, min = 44 / this.view.s;
    const px = Math.max(pad, (min - (x1 - x0)) / 2), py = Math.max(pad, (min - (y1 - y0)) / 2);
    this.selBounds = { x0: x0 - px, y0: y0 - py, x1: x1 + px, y1: y1 + py };
    // 框在螢幕上太窄／太矮時，那個方向的邊中把手會跟角落擠在一起，CSS 把它藏掉
    this.selBox.toggleAttribute('data-narrow', (x1 - x0 + 2 * px) * this.view.s < 100);
    this.selBox.toggleAttribute('data-short', (y1 - y0 + 2 * py) * this.view.s < 100);
    this.selBox.toggleAttribute('data-cards', cards && units < 2);
    this.selBox.toggleAttribute('data-group', !!whole);
    this._placeSelBox(0, 0);
    this.selBox.hidden = !!this.cropping;
    this.cb.onSelBox?.();
  }

  _placeSelBox(dx, dy) {
    const b = this.selBounds;
    Object.assign(this.selBox.style, {
      left: b.x0 + dx + 'px', top: b.y0 + dy + 'px',
      width: b.x1 - b.x0 + 'px', height: b.y1 - b.y0 + 'px',
    });
  }

  _inSelBox(w) {
    const b = this.selBounds;
    return !!b && w.x >= b.x0 && w.x <= b.x1 && w.y >= b.y0 && w.y <= b.y1;
  }

  // 該點命中的所有物件，依畫面上的疊放順序由上到下。
  // 畫面是分層畫的（圖片層 < 筆跡層 < 文字層），同層內 DOM 越後面越上層，
  // 跟 items 順序不一定相同，所以用 DOM 順序排，點選才會跟看到的一致。
  _hitsAt(w) {
    const r = 10 / this.view.s;
    const hits = this.items.filter(it => {
      if (!this.els.has(it.id)) return false;
      if (it.type === 'stroke') return strokeHit(it, w, r);
      if (it.type === 'image') {
        const l = imageLocal(it, w);
        return Math.abs(l.x) <= it.w / 2 && Math.abs(l.y) <= it.h / 2;
      }
      const b = this._box(it);
      return w.x >= b.x && w.x <= b.x + b.w && w.y >= b.y && w.y <= b.y + b.h;
    });
    return hits.sort((a, b) =>
      this.els.get(a.id).compareDocumentPosition(this.els.get(b.id)) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1);
  }

  // 點一下選最上層那個東西的整組，再點一下只選它；已經只選它時再點一下改選下一層（到底後回到最上層）。
  // 點空白處：先結束打字（typing）或取消選取，都沒有的話才結束正在加東西的那一組
  _tapSelect(w, typing = false) {
    const seen = new Set(), hits = this._hitsAt(w).filter(it => !seen.has(this._unitKey(it)) && seen.add(this._unitKey(it)));
    const { units, whole } = this.groupState();
    const cur = units === 1 && !whole ? hits.findIndex(it => this.sel.has(it.id)) : -1;
    const hit = hits[(cur + 1) % hits.length], stay = typing || this.sel.size > 0 || performance.now() < this.quietUntil;
    if (hit ? hit.group !== this.openGroup : !stay) this.openGroup = null;
    this.setSelection(hit ? this.pick(hit) : []);
    this._updateGroupBox();
  }

  // 選取工具雙擊文字框＝進入編輯（就算已經選取），雙擊圖片＝裁切。
  // pointerdown 有 setPointerCapture，dblclick 的 target 不可靠，改用座標找文字框。
  _dblEdit(e) {
    if (this.readOnly || this.action || !(this.tool === 'select' || this.tool === 'lasso')) return;
    if (this._finger(this.downType)) return; // 手機自己判斷，見 _doubleTap
    if (this.downType === 'pen') return; // 筆尖在選取工具下是寫字，連點兩下不是要編輯文字
    if (document.activeElement?.closest?.('.text-item') || e.target.closest?.('.md-check')) return;
    this.rect = this.vp.getBoundingClientRect();
    const hits = this._hitsAt(this.toWorld(e.clientX, e.clientY));
    const hit = hits.find(it => it.type === 'text') ?? (hits[0]?.type === 'image' ? hits[0] : null);
    if (!hit) return;
    e.preventDefault();
    if (this.cropping?.id === hit.id) return this.endCrop();
    this.setSelection([hit.id]);
    if (hit.type === 'image') return this.startCrop();
    this.els.get(hit.id)?.querySelector('.text-body')?.focus({ preventScroll: true });
  }

  // 套索與框選共用的虛線
  _selPath() {
    const path = document.createElementNS(SVGNS, 'path');
    path.setAttribute('class', 'lasso');
    path.setAttribute('stroke-width', 1.5 / this.view.s);
    path.setAttribute('stroke-dasharray', `${6 / this.view.s} ${4 / this.view.s}`);
    this.svg.append(path);
    return path;
  }

  _startLasso(base, w) {
    this.action = { ...base, kind: 'lasso', path: this._selPath(), at: w, pts: [[r1(w.x), r1(w.y)]] };
  }

  // 滑鼠模式按下：點到未選取的物件＝選它並可直接拖動；選取範圍內＝拖動；空白處＝框選。
  // Shift+點物件＝加選／取消，Shift+框選＝加選。
  // 重疊時點下去先看已選取的：循環切到下層後要能直接拖它，不能又被最上層搶走。
  _mouseDown(e, base, w) {
    const hits = this._hitsAt(w);
    const hit = hits[0];
    const onSel = hits.some(it => this.sel.has(it.id));
    if (hit && !onSel) {
      this.setSelection(this.pick(hit));
      this._startMove(base, w);
      this.action.picked = true;
      return;
    }
    if (onSel || this._inSelBox(w)) {
      this._startMove(base, w);
      this.action.link = e.target.closest('a.md-link')?.href;
      return;
    }
    this.action = { ...base, kind: 'marquee', path: this._selPath(), at: w, end: w, add: this._extend(e) };
  }

  // 滑鼠按著 Ctrl（Mac 是 ⌘，Ctrl＋點是右鍵）或 Shift：加選
  _extend(e) { return e.pointerType === 'mouse' && (e.shiftKey || e.metaKey || (e.ctrlKey && !MAC)); }

  // 加選或取消；同一組的一起
  _toggleSel(hit) {
    const ids = new Set(this.sel), add = !ids.has(hit.id);
    for (const id of hit.group ? this._groupItems(hit.group).map(it => it.id) : this._unitIds(hit)) add ? ids.add(id) : ids.delete(id);
    this.setSelection([...ids]);
  }

  _endMarquee(a) {
    a.path.remove();
    const x0 = Math.min(a.at.x, a.end.x), x1 = Math.max(a.at.x, a.end.x);
    const y0 = Math.min(a.at.y, a.end.y), y1 = Math.max(a.at.y, a.end.y);
    if (Math.max(x1 - x0, y1 - y0) * this.view.s < 4) {
      if (!a.add) this.setSelection([]);
      return;
    }
    // 筆跡有任一點在框內就算；文字、圖片只要跟框重疊就算
    const ids = this.items.filter(it => {
      if (!this.els.has(it.id)) return false;
      if (it.type === 'stroke') return it.pts.some(([x, y]) => x >= x0 && x <= x1 && y >= y0 && y <= y1);
      const b = this._box(it);
      return b.x <= x1 && b.x + b.w >= x0 && b.y <= y1 && b.y + b.h >= y0;
    }).map(it => it.id);
    this.setSelection(a.add ? [...new Set([...this.sel, ...ids])] : ids);
  }

  _endLasso(a) {
    a.path.remove();
    const xs = a.pts.map(p => p[0]), ys = a.pts.map(p => p[1]);
    const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * this.view.s;
    if (a.pts.length < 3 || size < 10) return this._tapSelect(a.at);
    const poly = a.pts;
    const ids = this.items.filter(it => {
      if (it.type === 'stroke') {
        const n = it.pts.filter(([x, y]) => inPoly(x, y, poly)).length;
        return n / it.pts.length >= 0.5;
      }
      const b = this._box(it);
      return inPoly(b.x + b.w / 2, b.y + b.h / 2, poly);
    }).map(it => it.id);
    this.setSelection(ids);
  }

  _startMove(base, w) {
    const a = this.action = { ...base, kind: 'move', before: this._snap(), start: w, moved: false, dx: 0, dy: 0 };
    if (!this._finger(base.ptype)) return;
    clearTimeout(this.menuTimer);
    this.menuTimer = setTimeout(() => this._holdMenu(a), MENU_HOLD - (performance.now() - this.downAt));
  }

  // 手機：按住不動＝手指下那個東西的選單；接著移動手指就收起選單，照原本選的（整組）搬移
  _holdMenu(a) {
    if (this.action !== a || a.moved) return;
    const hit = this._hitsAt(a.start)[0];
    if (!hit) return;
    a.menuFrom = [...this.sel];
    this.setSelection(this._unitIds(hit));
    this.cb.onHold?.(this.lastPointer);
  }

  _beginMove(a) {
    a.moved = true;
    this.cb.onSelBox?.();
    this.groupBox.hidden = true;  // 放開再重新圈
    a.targets = this._snapTargets(this.sel);
    a.mb = this._union(this.sel);
    a.orig = new Map();
    for (const id of this.sel) {
      const it = this._item(id);
      if (!it) continue;
      if (it.type === 'stroke') {
        a.orig.set(id, null);
      } else {
        const own = this._own(id);
        a.orig.set(id, { item: own, x: own.x, y: own.y });
      }
    }
  }

  _applyMove(a, dx, dy) {
    a.dx = dx;
    a.dy = dy;
    for (const [id, o] of a.orig) {
      if (o) {
        o.item.x = r1(o.x + dx);
        o.item.y = r1(o.y + dy);
        this._place(o.item);
      } else {
        // 筆跡拖曳中先用 transform，放開時再把位移寫進座標
        this.els.get(id)?.setAttribute('transform', `translate(${dx} ${dy})`);
      }
    }
    if (this.selBounds) this._placeSelBox(dx, dy);
  }

  _finishMove(a) {
    this._unsnap();
    for (const [id, o] of a.orig) {
      if (o) continue;
      const own = this._own(id);
      own.pts = own.pts.map(([x, y]) => [r1(x + a.dx), r1(y + a.dy)]);
      const el = this.els.get(id);
      el.removeAttribute('transform');
      el.setAttribute('d', pathData(own.pts));
    }
    this._commit(a.before);
    this._updateSelBox();
  }

  _startTransform(base, w, direction) {
    if (this.readOnly || !this.selBounds) return;
    const originals = [...this.sel].map(id => this._item(id)).filter(Boolean).map(it => structuredClone(it));
    const handle = direction;
    // 只有文字框時，角落跟左右一樣只改換行寬度，字不會變大變小
    if (direction.length === 2 && originals.every(it => it.type === 'text')) direction = direction.includes('w') ? 'w' : 'e';
    if (direction === 'rotate' && originals.some(it => it.type === 'text')) return;
    // 自動寬度的文字框，拖左右把手時從目前的寬度開始改
    const widths = new Map(originals.filter(it => it.type === 'text').map(it => [it.id, it.w ?? this.els.get(it.id)?.offsetWidth ?? 0]));
    this.action = { ...base, kind: 'transform', direction, start: w, bounds: { ...this.selBounds }, before: this._snap(), changed: false,
      targets: this._snapTargets(this.sel), originals, widths, keepRatio: originals.some(it => it.type !== 'stroke') };
    this._dragHandle(handle);
  }

  // 拖曳把手時只顯示正在拉的那一個；null＝恢復
  _dragHandle(direction) {
    this.selBox.toggleAttribute('data-dragging', !!direction);
    for (const handle of this.selBox.children) handle.classList.toggle('dragging', handle.dataset.transform === direction);
  }

  _transform(a, point) {
    const b = a.bounds, cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, d = a.direction;
    let sx = 1, sy = 1, angle = 0, ox = cx, oy = cy;
    if (d === 'rotate') {
      angle = Math.atan2(point.y - cy, point.x - cx) - Math.atan2(a.start.y - cy, a.start.x - cx);
      // 單張圖片轉到接近水平、垂直時吸過去
      const only = a.originals.length === 1 && a.originals[0];
      if (only?.type === 'image') {
        const deg = (only.rot ?? 0) + angle / RAD, snap = Math.round(deg / 90) * 90;
        if (Math.abs(deg - snap) < 4) angle += (snap - deg) * RAD;
      }
    } else {
      ox = d.includes('w') ? b.x1 : b.x0;
      oy = d.includes('n') ? b.y1 : b.y0;
      // 有圖片或文字時不翻面
      const safeScale = value => a.keepRatio ? Math.max(.05, Math.min(100, value))
        : Math.sign(value || 1) * Math.max(.05, Math.min(100, Math.abs(value)));
      if (d.includes('w') || d.includes('e')) sx = safeScale(1 + (point.x - a.start.x) / (d.includes('w') ? b.x0 - b.x1 : b.x1 - b.x0));
      if (d.includes('n') || d.includes('s')) sy = safeScale(1 + (point.y - a.start.y) / (d.includes('n') ? b.y0 - b.y1 : b.y1 - b.y0));
      // 有圖片或文字時拖角落固定比例，以拉動比較多的那一軸為準；只有筆跡時兩軸各自縮放
      if (a.keepRatio && d.length === 2) sx = sy = Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy;
    }
    if (!a.changed && Math.hypot(point.x - a.start.x, point.y - a.start.y) * this.view.s < 2) return;
    a.changed = true;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const map = d === 'rotate'
      ? (x, y) => [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos]
      : (x, y) => [ox + (x - ox) * sx, oy + (y - oy) * sy];
    for (const o of a.originals) {
      const item = this._own(o.id);
      if (o.type === 'stroke') {
        item.pts = o.pts.map(([x, y]) => map(x, y).map(r1));
        item.width = Math.max(.1, r2(o.width * Math.sqrt(Math.abs(sx * sy))));
        const path = this.els.get(item.id);
        path.setAttribute('d', pathData(item.pts)); path.setAttribute('stroke-width', item.width);
        continue;
      }
      if (o.type === 'image') {
        const [ncx, ncy] = map(o.x + o.w / 2, o.y + o.h / 2);
        let w = o.w, ht = o.h;
        if (d === 'rotate') {
          item.rot = normDeg((o.rot ?? 0) + angle / RAD);
          if (!item.rot) delete item.rot;
        } else {
          // 旋轉過的圖片：沿著圖片自己的兩個邊各自縮放，保持長方形
          const r = (o.rot ?? 0) * RAD;
          w = o.w * Math.hypot(sx * Math.cos(r), sy * Math.sin(r));
          ht = o.h * Math.hypot(sx * Math.sin(r), sy * Math.cos(r));
        }
        item.w = r1(w); item.h = r1(ht);
        item.x = r1(ncx - w / 2); item.y = r1(ncy - ht / 2);
      } else {
        // 文字：只改換行寬度，字級不變；跟圖片、筆跡一起縮放時位置跟著走
        [item.x, item.y] = map(o.x, o.y).map(r1);
        if (d === 'e' || d === 'w') {
          item.w = r1(Math.max(o.size * 2, a.widths.get(o.id) * sx));
          if (this.snap && a.originals.length === 1) this._snapWidth(a, item, d);
        } else if (o.w && d.length === 2) item.w = r1(Math.max(o.size * 2, o.w * sx));
      }
      this._place(item);
    }
    this._updateSelBox();
  }

  // ---------- text ----------
  _newText(w) {
    // 字級固定，不隨畫面縮放改變；格式用文字工具目前的設定
    const { size, ...look } = this.style.text;
    const item = { id: uid(), type: 'text', x: r1(w.x), y: r1(w.y - size * 0.8), size, ...look, text: '' };
    const before = this._snap();
    this.items.push(item);
    this._mount(item);
    this.editing = { id: item.id, item, before, orig: '', created: true };
    this._focusText(item.id);
    this.cb.onContext?.();
  }

  // at：游標放在原始文字第幾個字元；null = 最後面
  _focusText(id, at = null) {
    const body = this.els.get(id)?.querySelector('.text-body');
    if (!body) return;
    this.caretAt = at;
    body.focus({ preventScroll: true });
    this.caretAt = null;
    this._setCaret(body, at);
  }

  // 暫停打字去調格式：收起鍵盤，文字框保持選取（還沒打字的也留著）。回傳 { id, at }，之後用 _focusText 接著打
  pauseText() {
    const ed = this.editing;
    if (!ed) return null;
    const at = this._caretOffset();
    this.keepEmpty = ed.id;
    this.commitText();
    this.keepEmpty = null;
    this.setSelection([ed.id]);
    return { id: ed.id, at };
  }

  // 游標在原始文字的第幾個字元。換行是 <br>，或 Chrome 按 Enter 產生的 <div>
  _caretOffset() {
    const body = document.activeElement, sel = getSelection();
    if (!body?.classList?.contains('text-body') || !sel.rangeCount || !body.contains(sel.focusNode)) return null;
    const range = document.createRange();
    range.selectNodeContents(body);
    range.setEnd(sel.focusNode, sel.focusOffset);
    let text = '';
    const walk = node => {
      if (node.nodeType === Node.TEXT_NODE) text += node.data;
      else if (node.nodeName === 'BR') text += '\n';
      else {
        // 空的 <div><br></div> 只算一個換行
        if (node.nodeName === 'DIV' && node.previousSibling && !(node.previousSibling.nodeName === 'BR')) text += '\n';
        const children = [...node.childNodes];
        if (!(node.nodeName === 'DIV' && children.length === 1 && children[0].nodeName === 'BR')) children.forEach(walk);
      }
    };
    [...range.cloneContents().childNodes].forEach(walk);
    return Math.min(text.length, this.editing?.item.text.length ?? 0);
  }

  // 游標放在原始文字第 at 個字元；null = 最後面。編輯中的內容是 innerText 產生的文字節點與 <br>
  _setCaret(body, at) {
    const range = document.createRange();
    range.selectNodeContents(body);
    range.collapse(false);
    if (at != null) {
      for (const n of body.childNodes) {
        if (n.nodeType === Node.TEXT_NODE) {
          if (at <= n.length) { range.setStart(n, at); range.collapse(true); break; }
          at -= n.length;
        } else {
          if (at === 0) { range.setStartBefore(n); range.collapse(true); break; }
          at -= 1;
        }
      }
    }
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // 剛剛點在 markdown 顯示畫面的哪個位置，換算成原始文字的位置
  _tapOffset(body) {
    const map = sources.get(body), p = this.lastPointer;
    if (!map || !p || performance.now() - (this.downAt ?? 0) > 1000) return null;
    let pos = document.caretPositionFromPoint?.(p.x, p.y);
    if (!pos && document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(p.x, p.y);
      pos = r && { offsetNode: r.startContainer, offset: r.startOffset };
    }
    if (!pos || !body.contains(pos.offsetNode)) return null;
    return sourceOffset(body, map, pos.offsetNode, pos.offset);
  }

  _renderText(id) {
    const el = this.els.get(id), item = this._item(id);
    if (!el || !item) return;
    this._markdown(el, item);
    if (this.sel.has(id)) this._updateSelBox();
  }

  // 文字框的 markdown 顯示。有程式碼區塊、流程圖（.has-block）時文字框可以比 32 個字寬，寬度跟著區塊
  _markdown(el, item) {
    const body = el.querySelector('.text-body');
    const onResize = () => { if (this.sel.has(item.id)) this._updateSelBox(); };
    sources.set(body, renderMarkdown(body, item.text, { dark: this.darkCanvas, onResize }));
    el.classList.toggle('has-block', !!body.querySelector('.md-pre, .md-mermaid'));
    if (!item.w) el.style.width = '';  // 編輯時暫時固定的寬度（見 _focusIn）
  }

  // 程式碼區塊、流程圖右上角的「複製」：複製原始碼
  _copyBlock(button) {
    const it = this._item(button.closest('.text-item')?.dataset.id);
    if (!it) return;
    navigator.clipboard.writeText(blockSource(it.text, button.parentElement)).then(() => {
      button.dataset.done = '';
      setTimeout(() => delete button.dataset.done, 1200);
    }, () => {});
    this.noFocusUntil = performance.now() + 800;
  }

  _toggleTask(id, at) {
    const before = this._snap();
    const item = this._own(id);
    item.text = toggleTask(item.text, at);
    this._renderText(id);
    this._commit(before);
    // 手機點一下，瀏覽器之後還可能 focus 文字框；擋到下一次按下為止
    this.noFocusUntil = performance.now() + 800;
  }

  _openLink(href) {
    window.open(href, '_blank', 'noopener');
    this.noFocusUntil = performance.now() + 800;
  }

  _focusIn(e) {
    const el = e.target.closest?.('.text-item');
    if (!el) return;
    if (performance.now() < (this.noFocusUntil ?? 0)) { e.target.blur(); return; }
    setTimeout(() => this.revealCaret(), 350); // 等手機鍵盤動畫
    const id = el.dataset.id;
    this.typingFrom ??= { ...this.view };
    if (this.editing?.id === id) return;
    const before = this._snap();
    const item = this._own(id);
    this.editing = { id, item, before, orig: item.text, created: false, box: this._box(item) };
    this.cb.onContext?.();
    // 換成原始 markdown 編輯，游標放回點到的字；瀏覽器之後可能再依新版面放一次，所以下一輪再放一次
    const body = e.target;
    const at = this.caretAt ?? this._tapOffset(body);
    // 有區塊的文字框寬度跟著區塊；編輯原始文字時先固定成目前的寬度，不會一下變窄
    if (el.classList.contains('has-block') && !item.w) el.style.width = el.offsetWidth + 'px';
    sources.delete(body);
    body.innerText = item.text;
    this._setCaret(body, at);
    setTimeout(() => {
      if (document.activeElement === body && this.editing?.item === item && item.text === this.editing.orig) this._setCaret(body, at);
    }, 0);
    this.userMoved = false;
    this.vp.dataset.editing = '';
    // 文字工具下編輯也要選取，才有寬度把手
    if (!this.sel.has(id)) { this.editSel = id; this.setSelection([id]); } else this._updateSelBox();
  }

  _input() {
    const ed = this.editing;
    if (!ed) return;
    this.userMoved = false;
    ed.item.text = this.els.get(ed.id).querySelector('.text-body').innerText;
    if (this.sel.has(ed.id)) this._updateSelBox();
    requestAnimationFrame(() => this.revealCaret());
    this.cb.onChange?.();
  }

  _focusOut(e) {
    const ed = this.editing;
    if (!ed || e.target.closest?.('.text-item')?.dataset.id !== ed.id) return;
    this.editing = null;
    delete this.vp.dataset.editing;
    if (this.keepEmpty !== ed.id) this._returnView(ed.id);  // 打開樣式面板只是暫停，等真的打完再移回去
    const added = this.editSel === ed.id;
    this.editSel = null;
    const text = e.target.innerText.replace(/\n+$/, '');
    ed.item.text = text;
    if (!text.trim() && this.keepEmpty !== ed.id) {
      this.items = this.items.filter(x => x.id !== ed.id);
      this._unmount(ed.id);
      if (this.sel.has(ed.id)) this.setSelection([...this.sel].filter(x => x !== ed.id));
      if (ed.created) this.cb.onChange?.();
      else this._commit(ed.before);
    } else {
      this._renderText(ed.id);
      if ((ed.item.card || (this.touchEdit && ed.item.w)) && text !== ed.orig) this._makeRoom(ed.id, ed.box ?? { ...this._box(ed.item), h: 1 });
      if (ed.created || ed.styled || text !== ed.orig) this._commit(ed.before);
      // 焦點移到文字格式的選項（例如自訂顏色）：選取這個文字框，格式才套得到它
      const keep = e.relatedTarget?.closest?.('[data-keep-text]');
      if (keep && !this.sel.has(ed.id)) this.setSelection([ed.id]);
      else if (added && !keep && this.tool !== 'select' && this.tool !== 'lasso') this.setSelection([...this.sel].filter(x => x !== ed.id));
      else this._updateSelBox();
    }
    this.cb.onContext?.();
  }

  // ---------- render ----------
  _mount(item, beforeEl = null) {
    let el;
    if (item.type === 'stroke') {
      for (const [peer, path] of this.previews ?? []) if (path.dataset.previewId === item.id) { path.remove(); this.previews.delete(peer); }
      el = document.createElementNS(SVGNS, 'path');
      el.setAttribute('d', pathData(item.pts));
      el.setAttribute('stroke', this.inkColor(item));
      el.setAttribute('stroke-width', item.width);
      if (item.tool === 'hl') el.setAttribute('class', 'hl');
      this.svg.insertBefore(el, beforeEl);
    } else if (item.type === 'text') {
      el = h('div', 'item text-item');
      const body = h('div', 'text-body');
      body.contentEditable = String(!this.readOnly);
      body.spellcheck = false;
      el.append(body);
      this._markdown(el, item);
      this.textLayer.append(el);
    } else if (item.type === 'image') {
      el = h('div', 'item img-item');
      const clip = h('div', 'img-clip'), img = new Image();
      img.alt = '';
      img.draggable = false;
      clip.append(img);
      el.append(clip);
      this._url(item.blobId).then(u => { if (u) img.src = u; });
      this.imgLayer.append(el);
    } else {
      return null;
    }
    el.dataset.id = item.id;
    this.els.set(item.id, el);
    this._place(item);
    return el;
  }

  _unmount(id) {
    this.els.get(id)?.remove();
    this.els.delete(id);
  }

  _place(item) {
    if (item.type === 'stroke') return;
    const el = this.els.get(item.id);
    el.style.left = item.x + 'px';
    el.style.top = item.y + 'px';
    if (item.type === 'image') {
      // x、y、w、h 是裁切後、旋轉前的範圍，繞中心旋轉；img 放整張原圖，超出範圍的裁掉
      const c = item.crop ?? FULL;
      el.style.width = item.w + 'px';
      el.style.height = item.h + 'px';
      el.style.transform = item.rot ? `rotate(${item.rot}deg)` : '';
      Object.assign(el.querySelector('img').style, {
        width: 100 / c.w + '%', height: 100 / c.h + '%', left: -c.x / c.w * 100 + '%', top: -c.y / c.h * 100 + '%',
      });
    } else {
      el.classList.toggle('fixed-w', !!item.w);
      el.classList.toggle('card', !!item.card);
      el.classList.toggle('boxed', !!(item.border || item.fill));
      el.style.setProperty('--bw', item.border ? (item.borderW ?? BORDER_W) + 'px' : '');
      Object.assign(el.style, {
        width: item.w ? item.w + 'px' : '',
        fontSize: item.size + 'px',
        fontWeight: item.bold ? '700' : '',
        fontStyle: item.italic ? 'italic' : '',
        fontFamily: FONTS[item.font] ?? '',
        ...textLook(item, this.canvas),
      });
    }
  }

  _renderAll() {
    this._cancelCrop();
    for (const layer of [this.svg, this.imgLayer, this.textLayer]) layer.replaceChildren();
    this.els.clear();
    for (const it of this.items) this._mount(it);
    this.setSelection([...this.sel].filter(id => this.els.has(id)));
  }

  async _url(blobId) {
    if (!this.urls.has(blobId)) {
      const blob = this.blobLoader ? await this.blobLoader(blobId) : await db.get('blobs', blobId);
      if (!blob) return null;
      this.urls.set(blobId, URL.createObjectURL(blob));
    }
    return this.urls.get(blobId);
  }

  // ---------- history ----------
  _snap() {
    return this.items.slice();
  }

  _own(id) {
    // 編輯中的文字框已經是自己的副本，再複製一份編輯結果會寫到舊的
    if (this.editing?.id === id) return this.editing.item;
    const i = this.items.findIndex(x => x.id === id);
    const copy = { ...this.items[i] };
    this.items[i] = copy;
    return copy;
  }

  _commit(before) {
    if (this.historyDelegate) {
      this._updateGroupBox(); this.cb.onChange?.(); this._history(); return;
    }
    this.undoStack.push(before);
    if (this.undoStack.length > HISTORY) this.undoStack.shift();
    this.redoStack.length = 0;
    this._history();
    this._updateGroupBox();
    this.cb.onChange?.();
  }

  clearHistory() {
    this.undoStack = [];
    this.redoStack = [];
    this._history();
  }

  _history() {
    if (this.historyDelegate) { this.cb.onHistory?.(...this.historyDelegate.state()); return; }
    this.cb.onHistory?.(this.undoStack.length > 0, this.redoStack.length > 0);
  }
}
