// 手機版面（寬度 767px 以下）：常用的動作放在拇指按得到的底部，一次只出現現在用得到的那幾個。
//   平常：圖片、文字或便條（點一下＝再加一個上次的，往上撥＝換另一種）、手寫
//   選到東西：那個東西能做的事（編輯、顏色、寬度、複製、刪除…）
//   手寫：筆、螢光筆、橡皮擦、套索、顏色與粗細
//   打字：待辦、項目、標題、粗體、文字、顏色，貼在鍵盤上面
// 復原、重做固定在最上面，不放底部：打字的「完成」跟平常的最右邊是同一個位置，放在那裡會誤按、整段字不見。
// 電腦版的 #toolbar 在手機上藏起來；這裡只負責畫面，動作都交給 board 與 main.js（actions）。
import { NOTE, NOTE_COLORS } from './board.js';

const PHONE = matchMedia('(max-width: 767px)');
const $ = selector => document.querySelector(selector);
const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
const ICONS = {
  pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>',
  hl: '<path d="M9 11l-6 6v3h9l3-3"/><path d="M22 12l-4.6 4.6a2 2 0 01-2.8 0l-5.2-5.2a2 2 0 010-2.8L14 4"/>',
  eraser: '<path d="M7 21l-4.3-4.3a1 1 0 010-1.4l10-10a1 1 0 011.4 0l5.6 5.6a1 1 0 010 1.4L11 21"/><path d="M22 21H7"/><path d="M5 11l9 9"/>',
  lasso: '<path d="M7 22a5 5 0 01-2-4"/><path d="M3.3 14A6.8 6.8 0 012 10c0-4.4 4.5-8 10-8s10 3.6 10 8-4.5 8-10 8a12 12 0 01-5-1"/><circle cx="5" cy="16" r="2"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="M21 15l-3.1-3.1a2 2 0 00-2.8 0L6 21"/>',
  note: '<path d="M5 4h14a1 1 0 011 1v9l-6 6H5a1 1 0 01-1-1V5a1 1 0 011-1z"/><path d="M20 14h-5a1 1 0 00-1 1v5"/>',
  group: '<path d="M4 8V5a1 1 0 011-1h3M16 4h3a1 1 0 011 1v3M20 16v3a1 1 0 01-1 1h-3M8 20H5a1 1 0 01-1-1v-3"/><rect x="8" y="8" width="8" height="8" rx="1.5"/>',
  ungroup: '<rect x="3.5" y="3.5" width="8.5" height="8.5" rx="1.5"/><rect x="12" y="12" width="8.5" height="8.5" rx="1.5" stroke-dasharray="2.6 2.4"/>',
  leave: '<path d="M13 4H6a1 1 0 00-1 1v14a1 1 0 001 1h7"/><path d="M10 12h10M16.5 8.5L20 12l-3.5 3.5"/>',
  undo: '<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 000 11H13"/>',
  edit: '<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>',
  half: '<rect x="3" y="4" width="8" height="16" rx="2"/><path d="M15 4h4a2 2 0 012 2v12a2 2 0 01-2 2h-4" stroke-dasharray="2.5 3"/>',
  full: '<rect x="3" y="4" width="18" height="16" rx="2"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/>',
  trash: '<path d="M3 6h18M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/>',
  done: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  check: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M8 12.2l2.8 2.8L16 9.5"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r=".8"/><circle cx="4.5" cy="12" r=".8"/><circle cx="4.5" cy="18" r=".8"/>',
  heading: '<path d="M6 4v16M18 4v16M6 12h12"/>',
  text: '<path d="M2.5 18L7 6l4.5 12M4 14h6"/><circle cx="17.5" cy="14.5" r="3.5"/><path d="M21 11v7"/>',
  bold: '<path d="M7 5h6a3.5 3.5 0 010 7H7zM7 12h7a3.5 3.5 0 010 7H7z"/>',
  rotate: '<path d="M21 12a9 9 0 11-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  crop: '<path d="M6 2v14a2 2 0 002 2h14"/><path d="M18 22V8a2 2 0 00-2-2H2"/>',
  align: '<path d="M4 3v18"/><rect x="8" y="6" width="12" height="4" rx="1"/><rect x="8" y="14" width="7" height="4" rx="1"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  share: '<path d="M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>',
  export: '<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5"/><path d="M4 14v4a2 2 0 002 2h12a2 2 0 002-2v-4"/>',
  paste: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4a3 3 0 016 0"/>',
  fit: '<path d="M4 9V5a1 1 0 011-1h4M15 4h4a1 1 0 011 1v4M20 15v4a1 1 0 01-1 1h-4M9 20H5a1 1 0 01-1-1v-4"/>',
  map: '<path d="M9 4L3 6.5v13L9 17l6 2.5 6-2.5v-13L15 6.5 9 4z"/><path d="M9 4v13M15 6.5v13"/>',
  snap: '<path d="M4 4v7a8 8 0 0016 0V4h-5v7a3 3 0 01-6 0V4z"/><path d="M4 8h5M15 8h5"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
};
const LABELED = ['home', 'pick'];  // 這兩排的圖示下面有小字
const icon = name => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

// actions：{ tool(name), brush(tool), setBrush(tool, key, value, live), image(), paste(), minimap(), find(), exportPage(), share()（沒有就不顯示）, settings(), toast(msg) }
export function setupMobile({ board, actions }) {
  const dock = el('div'), sheet = el('div'), zoom = el('button', 'm-zoom');
  dock.id = 'dock'; sheet.id = 'sheet';
  dock.setAttribute('role', 'toolbar'); dock.setAttribute('aria-label', '工具');
  zoom.hidden = true; zoom.setAttribute('aria-label', '回到 100%');
  zoom.addEventListener('click', () => board.zoomTo(1));
  const scrim = el('div'); scrim.id = 'sheet-scrim'; scrim.hidden = true; sheet.hidden = true;
  $('#main').append(zoom, dock);
  document.body.append(scrim, sheet);
  const more = el('button', 'icon-btn m-more');
  more.innerHTML = icon('more'); more.setAttribute('aria-label', '更多');
  more.addEventListener('click', openMore);
  // 打字中不能按：一次復原會把這次打的字整段拿掉
  const [undo, redo] = [['undo', '復原', () => board.undo()], ['redo', '重做', () => board.redo()]].map(([name, label, run]) => {
    const button = el('button', 'icon-btn m-step');
    button.innerHTML = icon(name); button.setAttribute('aria-label', label); button.title = label;
    button.addEventListener('click', run);
    return button;
  });
  const find = el('button', 'icon-btn m-step m-find');
  find.innerHTML = icon('search'); find.setAttribute('aria-label', '搜尋'); find.title = '搜尋';
  find.addEventListener('click', () => actions.find());
  $('#topbar').append(find, undo, redo, more);

  // ---------- 新增 ----------
  // 底部三顆一樣寬：圖片、文字或便條、手寫。中間那顆點一下＝再加一個上次的；
  // 往上撥＝換另一種並新增，往左上、右上可以指定；按住不動＝打開選單慢慢點
  const KINDS = {
    text: ['文字', 'edit', () => board.addTextBox()],
    note: ['便條', 'note', () => board.addNote({ fill: actions.noteColor() })],
  };
  // HOLD：一般人點一下也可能按到 350 毫秒，更久才算按住。PULL：開始往上撥；PICK：撥到這裡放開就新增，不用拖到選項上
  const HOLD = 500, PULL = 12, PICK = 26, ASIDE = 14;
  let kind = 'note';
  try { const old = localStorage.getItem('snake-add'); if (Object.hasOwn(KINDS, old ?? '')) kind = old; } catch { /* ignore */ }
  const menu = el('div'), menuScrim = el('div');
  menu.id = 'add-menu'; menuScrim.id = 'add-scrim'; menu.hidden = menuScrim.hidden = true;
  menu.setAttribute('role', 'menu'); menu.setAttribute('aria-label', '新增');
  const options = Object.entries(KINDS).map(([name, [label, glyph]]) => {
    const button = el('button', 'dock-btn');
    button.dataset.kind = name; button.innerHTML = icon(glyph); button.append(el('span', 'dock-label', label));
    button.setAttribute('role', 'menuitemradio');
    button.addEventListener('click', () => choose(name));
    return button;
  });
  menu.append(...options);
  // 按住開選單、放開時，瀏覽器會補一個 click 給遮罩：不是從遮罩按下去的不算
  let armed = false;
  menuScrim.addEventListener('pointerdown', () => { armed = true; });
  menuScrim.addEventListener('click', () => { if (armed) closeMenu(); armed = false; });
  $('#main').append(menuScrim, menu);
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !menu.hidden) closeMenu(); });

  const hover = target => {
    for (const button of options) {
      if (button === target && !button.classList.contains('over')) navigator.vibrate?.(6);
      button.classList.toggle('over', button === target);
    }
  };
  function openMenu() {
    for (const button of options) button.setAttribute('aria-checked', String(button.dataset.kind === kind));
    hover(null);
    menu.hidden = menuScrim.hidden = false;
    const main = $('#main').getBoundingClientRect(), add = dock.querySelector('.dock-add'), at = add.getBoundingClientRect();
    menu.style.left = at.left + at.width / 2 - main.left + 'px';
    menu.style.bottom = main.bottom - dock.getBoundingClientRect().top + 8 + 'px';
    add.setAttribute('aria-expanded', 'true');
    navigator.vibrate?.(10);
  }
  function closeMenu() { menu.hidden = menuScrim.hidden = true; dock.querySelector('.dock-add')?.setAttribute('aria-expanded', 'false'); }
  function choose(name) {
    kind = name;
    try { localStorage.setItem('snake-add', name); } catch { /* ignore */ }
    closeMenu(); drawn = ''; update();
    KINDS[name][2]();
  }

  function addButton() {
    const [label, glyph] = KINDS[kind], add = el('button', 'dock-btn main dock-add');
    add.innerHTML = '<i class="add-more"></i>' + icon(glyph); add.append(el('span', 'dock-label', label));
    add.setAttribute('aria-label', '新增' + label); add.title = '新增' + label;
    add.setAttribute('aria-haspopup', 'menu'); add.setAttribute('aria-expanded', 'false');
    let start = null, timer = 0, opened = false, target = null;
    const open = () => { clearTimeout(timer); opened = true; openMenu(); };
    // 手指指到哪一個：直接往上＝另一種（要現在這種的話點一下就好了），偏左、偏右＝那一邊
    const aim = event => {
      if (start.y - event.clientY < PICK) return null;
      const aside = event.clientX - start.x;
      return Math.abs(aside) > ASIDE ? options[aside < 0 ? 0 : 1] : options.find(button => button.dataset.kind !== kind);
    };
    add.addEventListener('pointerdown', event => {
      if (event.button) return;
      start = { x: event.clientX, y: event.clientY }; opened = false; target = null;
      try { add.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      timer = setTimeout(open, HOLD);
    });
    add.addEventListener('pointermove', event => {
      if (!start) return;
      if (!opened && start.y - event.clientY > PULL) open();
      if (opened) hover(aim(event));
    });
    const end = event => {
      clearTimeout(timer);
      if (!start) return;
      target = opened && event.type === 'pointerup' ? aim(event) : null;  // 沒往上撥：選單留著，可以再點
      start = null;
      setTimeout(() => { opened = false; }, 400);  // 放開後緊接著的 click 不算
      if (target && event.pointerType !== 'touch') choose(target.dataset.kind);
    };
    add.addEventListener('pointerup', end); add.addEventListener('pointercancel', end);
    add.addEventListener('touchend', () => { const picked = target; target = null; if (picked) choose(picked.dataset.kind); });
    add.addEventListener('contextmenu', event => event.preventDefault());
    add.addEventListener('keydown', event => { if (event.key === 'ArrowUp') { event.preventDefault(); openMenu(); options[0].focus(); } });
    add.addEventListener('click', () => { if (!opened && menu.hidden) KINDS[kind][2](); });
    return add;
  }

  let history = [false, false], drawn = '', lastBrush = 'pen';

  // ---------- 底部面板 ----------
  function openSheet(title, ...nodes) {
    const head = el('div', 'sheet-head'), handle = el('div', 'sheet-handle');
    head.append(el('h2', '', title));
    sheet.replaceChildren(handle, head, ...nodes);
    sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-label', title);
    sheet.style.transform = '';
    sheet.hidden = scrim.hidden = false;
  }
  function closeSheet() {
    sheet.hidden = scrim.hidden = true; sheet.replaceChildren();
    const back = paused; paused = null;
    if (back) board._focusText(back.id, back.at);
  }
  // 打字中開面板：先收起鍵盤，不然面板會被蓋住；關掉面板再回到剛才的地方繼續打
  let paused = null;
  const pauseTyping = open => () => { paused = board.pauseText(); open(); };
  scrim.addEventListener('click', closeSheet);
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && !sheet.hidden) closeSheet(); });
  // 往下拉關掉
  let drag = null;
  sheet.addEventListener('pointerdown', event => { if (event.target.closest('.sheet-head, .sheet-handle')) { drag = event.clientY; sheet.setPointerCapture(event.pointerId); } });
  sheet.addEventListener('pointermove', event => { if (drag !== null) sheet.style.transform = `translateY(${Math.max(0, event.clientY - drag)}px)`; });
  const drop = event => { if (drag === null) return; const far = event.clientY - drag > 60; drag = null; if (far) closeSheet(); else sheet.style.transform = ''; };
  sheet.addEventListener('pointerup', drop); sheet.addEventListener('pointercancel', drop);
  // 打字中按工具列，鍵盤不要收起來。iPhone 手指按久一點（0.35 秒）時 click 不可靠：文字框先失焦、工具列換掉，或根本沒有 click。
  // 所以工具列的按鈕都在手指放開的當下執行，不等 click
  dock.addEventListener('pointerdown', event => { if (board.editing) event.preventDefault(); });
  let pressed = null;
  dock.addEventListener('touchstart', event => { pressed = event.touches.length === 1 ? { button: event.target.closest('button') } : null; }, { passive: true });
  dock.addEventListener('touchcancel', () => { pressed = null; });
  dock.addEventListener('touchend', event => {
    if (!pressed) return;
    const { button } = pressed, { clientX, clientY } = event.changedTouches[0];
    pressed = null;
    event.preventDefault();
    if (button && !button.disabled && document.elementFromPoint(clientX, clientY)?.closest('button') === button) button.click();
  });

  function rows(items) {
    const box = el('div', 'sheet-rows');
    for (const { name, label, run, on, hint, danger } of items) {
      const button = el('button', 'sheet-row' + (danger ? ' danger' : ''));
      button.innerHTML = icon(name);
      button.append(el('span', '', label));
      if (on !== undefined) { button.setAttribute('role', 'switch'); button.setAttribute('aria-checked', String(on)); button.append(el('i', 'switch')); } else if (hint) button.append(el('small', '', hint));
      button.addEventListener('click', () => { closeSheet(); run(); });
      box.append(button);
    }
    return box;
  }
  const heading = text => el('div', 'sheet-label', text);
  function swatches(colors, current, pick, custom) {
    const box = el('div', 'sheet-swatches');
    for (const color of colors) {
      const button = el('button', 'm-swatch' + (color === null ? ' none' : ''));
      button.style.setProperty('--c', color ?? 'transparent');
      button.setAttribute('aria-label', color ?? '沒有'); button.setAttribute('aria-pressed', String(color === current));
      button.addEventListener('click', () => { pick(color); for (const other of box.children) other.setAttribute('aria-pressed', String(other === button)); });
      box.append(button);
    }
    if (custom) {
      const label = el('label', 'm-swatch custom'), input = el('input');
      input.type = 'color'; input.value = /^#[0-9a-f]{6}$/i.test(current ?? '') ? current : '#1f2937'; input.setAttribute('aria-label', '自訂顏色');
      input.addEventListener('change', () => pick(input.value));
      label.append(input); box.append(label);
    }
    return box;
  }
  function segments(options, current, pick) {
    const box = el('div', 'segments');
    for (const [value, label] of options) {
      const button = el('button', '', label);
      button.setAttribute('aria-pressed', String(value === current));
      button.addEventListener('click', () => { pick(value); for (const other of box.children) other.setAttribute('aria-pressed', String(other === button)); });
      box.append(button);
    }
    return box;
  }

  const INK = ['#1f2937', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#2563eb', '#9333ea'];
  const MARKER = ['#fde047', '#86efac', '#93c5fd', '#f9a8d4', '#fdba74', '#c4b5fd'];

  function openBrush(tool) {
    const style = actions.brush(tool);
    if (tool === 'eraser') {
      openSheet('橡皮擦', segments([['partial', '擦局部'], ['stroke', '擦整條']], board.style.eraser.mode, value => { board.style.eraser.mode = value; }),
        heading('大小'), segments([[6, '小'], [12, '中'], [24, '大']], board.style.eraser.width, value => { board.style.eraser.width = value; }));
      return;
    }
    const slider = el('input', 'm-range'), dot = el('i', 'm-dot');
    const [min, max] = tool === 'hl' ? [6, 60] : [1, 24];
    Object.assign(slider, { type: 'range', min, max, step: 1, value: style.width });
    slider.setAttribute('aria-label', '粗細');
    const show = () => { dot.style.setProperty('--d', Math.min(44, slider.value * board.view.s) + 'px'); dot.style.background = actions.brush(tool).color; };
    slider.addEventListener('input', () => { actions.setBrush(tool, 'width', Number(slider.value), true); show(); });
    slider.addEventListener('change', () => actions.setBrush(tool, 'width', Number(slider.value)));
    const line = el('div', 'm-width'); line.append(slider, dot);
    openSheet(tool === 'hl' ? '螢光筆' : '筆', swatches(tool === 'hl' ? MARKER : INK, style.color, color => { actions.setBrush(tool, 'color', color); show(); update(); }, true), heading('粗細'), line);
    show();
  }

  function openNoteColor() {
    const format = board.textFormat();
    const fill = [heading('底色'), swatches(format?.card ? NOTE_COLORS : [null, ...NOTE_COLORS], format?.fill ?? null, color => { board.setTextBox('fill', color); update(); })];
    const text = [heading('文字'), swatches([null, ...INK], format?.color ?? null, color => { board.setTextStyle('color', color); update(); })];
    openSheet('顏色', ...(format?.card ? [...fill, ...text] : [...text, ...fill]));
  }
  // 字級：− 滑桿 ＋，拖的時候直接看到結果，放開才算一步復原
  function textSize(size) {
    const line = el('div', 'm-size'), slider = el('input', 'm-range'), value = el('output', 'm-value');
    Object.assign(slider, { type: 'range', min: 8, max: 96, step: 1 });
    slider.setAttribute('aria-label', '文字大小');
    const show = now => { slider.value = now; value.textContent = Math.round(now * 10) / 10; };
    const step = (label, sign, dir) => {
      const button = el('button', 'm-stepper', sign);
      button.setAttribute('aria-label', label);
      button.addEventListener('click', () => { board.stepTextSize(dir); show(board.textFormat()?.size ?? size); });
      return button;
    };
    slider.addEventListener('input', () => { board.setTextSize(Number(slider.value), true); show(slider.value); });
    slider.addEventListener('change', () => board.setTextSize(Number(slider.value)));
    line.append(step('縮小文字', '−', -1), slider, step('放大文字', '+', 1), value);
    show(size);
    return line;
  }
  function openTextStyle() {
    const format = board.textFormat();
    if (!format) return;
    openSheet('文字', heading('大小'), textSize(format.size),
      heading('字體'), segments([['', '黑體'], ['serif', '明體'], ['kai', '楷體'], ['mono', '等寬']], format.font ?? '', font => board.setTextStyle('font', font)),
      heading('樣式'), segments([[false, '一般'], [true, '粗體']], format.bold, bold => board.setTextStyle('bold', bold)));
  }
  function openAlign() {
    const run = kind => () => board.alignSelected(kind);
    openSheet('對齊', rows([
      { name: 'align', label: '靠左', run: run('left') }, { name: 'align', label: '水平置中', run: run('hcenter') }, { name: 'align', label: '靠上', run: run('top') },
      ...(board.groupState().units >= 3 ? [{ name: 'align', label: '垂直等距', run: run('vdist') }, { name: 'align', label: '水平等距', run: run('hdist') }] : []),
    ]));
  }
  function openMore() {
    board.commitText();
    openSheet($('#page-title').value || '未命名', rows([
      ...(find.offsetParent ? [] : [{ name: 'search', label: '搜尋', run: actions.find }]),  // 平常在最上面，窄手機要顯示警告時才收進來
      ...(actions.share() ? [{ name: 'share', label: '分享', run: actions.share() }] : []),
      { name: 'export', label: '匯出', run: actions.exportPage },
      ...(board.readOnly ? [] : [{ name: 'paste', label: '貼上', run: actions.paste }]),
    ]), rows([
      { name: 'fit', label: '顯示全部', run: () => board.fitContent() },
      { name: 'map', label: '小地圖', on: !$('#minimap').hidden, run: actions.minimap },
      { name: 'snap', label: '對齊吸附', on: board.snap, run: () => $('#btn-snap').click() },
      { name: 'settings', label: '設定', run: actions.settings },
    ]));
  }

  // ---------- 底部工具列 ----------
  // 顏色鈕：便條是底色，沒有底色的文字框是字的顏色
  const swatch = format => format?.fill ?? (format?.card ? '#ffffff' : format?.color ?? getComputedStyle(board.vp).color);
  // [圖示, 名稱, 動作, { on, disabled, color, main }]
  function layout() {
    if (board.readOnly) return ['none', []];
    if (board.editing) {
      const format = board.textFormat();
      return ['type', [
        ['check', '待辦', () => board.togglePrefix('- [ ] ')], ['list', '項目', () => board.togglePrefix('- ')], ['heading', '標題', () => board.togglePrefix('# ')],
        ['bold', '粗體', () => board.toggleMark('bold')], ['text', '文字', pauseTyping(openTextStyle)], ['', '顏色', pauseTyping(openNoteColor), { color: swatch(format) }],
        ['done', '完成', () => { board.quietUntil = performance.now() + 600; board.commitText(); board.setSelection([]); }, { main: true }],
      ]];
    }
    const drawing = ['pen', 'hl', 'eraser', 'lasso'].includes(board.tool);
    if (board.sel.size && (board.tool === 'select' || board.tool === 'lasso')) {
      const { units, whole, inside } = board.groupState(), types = board.selectedTypes(), one = units === 1, only = board.sel.size === 1 && board._item([...board.sel][0]), format = board.textFormat();
      const leave = inside ? [['leave', '移出', () => board.leaveGroup()]] : [], join = units > 1 ? [['group', '群組', () => board.groupSelected()]] : [];
      const copy = ['copy', '複製', () => board.duplicateSelected()], trash = ['trash', '刪除', () => board.deleteSelected(), { danger: true }];
      const close = ['done', '完成', () => { board.setSelection([]); if (board.tool === 'lasso') actions.tool('select'); }, { main: true }];
      if (whole) return ['pick', [['align', '對齊', openAlign], ['ungroup', '解散', () => board.ungroup()], copy, ['trash', '刪除整組', () => board.deleteSelected(), { danger: true }], close]];
      if (only && only.type === 'text') return ['pick', [
        ['edit', '編輯', () => board._focusText(only.id)], ['', '顏色', openNoteColor, { color: swatch(format) }],
        ...(only.card ? [[only.w > (NOTE.half + NOTE.full) / 2 ? 'half' : 'full', only.w > (NOTE.half + NOTE.full) / 2 ? '半寬' : '全寬', () => { board.setNoteWidth(only.w > (NOTE.half + NOTE.full) / 2 ? NOTE.half : NOTE.full); update(); }]]
          : [['full', '變便條', () => { board.toNote(NOTE_COLORS[0]); update(); }]]),
        ['text', '文字', openTextStyle], ...leave, copy, trash, close,
      ]];
      if (types.size === 1 && types.has('image')) return ['pick', [['rotate', '旋轉', () => board.rotateImages(90)], ...(one ? [['crop', '裁切', () => board.cropping ? board.endCrop() : board.startCrop(), { on: !!board.cropping }]] : join), ...leave, copy, trash, close]];
      if (types.size === 1 && types.has('stroke')) {
        const tool = board.strokeTargets('pen').length ? 'pen' : 'hl';
        return ['pick', [['', '顏色', () => openBrush(tool), { color: actions.brush(tool).color }], ...(one ? leave : [['align', '對齊', openAlign], ...join]), copy, trash, close]];
      }
      return ['pick', [['align', '對齊', openAlign], ...join, ...(types.has('text') ? [['', '顏色', openNoteColor, { color: swatch(format) }]] : []), copy, trash, close]];
    }
    if (drawing) {
      lastBrush = board.tool === 'hl' ? 'hl' : board.tool === 'pen' ? 'pen' : lastBrush;
      const tool = name => ({ on: board.tool === name });
      const options = board.tool === 'eraser' ? ['settings', '大小', () => openBrush('eraser')] : ['', '顏色與粗細', () => openBrush(lastBrush), { color: actions.brush(lastBrush).color, disabled: board.tool === 'lasso' }];
      return ['draw', [
        ['pen', '筆', () => board.tool === 'pen' ? openBrush('pen') : actions.tool('pen'), tool('pen')], ['hl', '螢光筆', () => board.tool === 'hl' ? openBrush('hl') : actions.tool('hl'), tool('hl')],
        ['eraser', '橡皮擦', () => board.tool === 'eraser' ? openBrush('eraser') : actions.tool('eraser'), tool('eraser')], ['lasso', '套索', () => actions.tool('lasso'), tool('lasso')],
        options, ['done', '完成', () => actions.tool('select'), { main: true }],
      ]];
    }
    return ['home', [['image', '圖片', actions.image], ['add', kind], ['pen', '手寫', () => actions.tool(lastBrush)]]];
  }

  function update() {
    if (!PHONE.matches) return;
    undo.hidden = redo.hidden = board.readOnly;
    undo.disabled = !!board.editing || !history[0];
    redo.disabled = !!board.editing || !history[1];
    const [mode, items] = layout();
    // 內容一樣就不重畫，正要按下的按鈕才不會被換掉
    const key = mode + JSON.stringify(items.map(([name, label, , options]) => [name, label, options]));
    if (key === drawn) return;
    drawn = key;
    if (mode !== 'home') closeMenu();
    dock.dataset.mode = mode;
    document.body.dataset.dock = mode;
    dock.replaceChildren(...items.flatMap(([name, label, run, { on, disabled, color, main, danger } = {}]) => {
      if (name === 'add') return addButton();
      const button = el('button', 'dock-btn' + (main ? ' main' : '') + (danger ? ' danger' : ''));
      button.innerHTML = name ? icon(name) : '<i class="dock-color"></i>';
      if (color) button.firstElementChild.style.background = color;
      if (LABELED.includes(mode)) button.append(el('span', 'dock-label', label));
      button.setAttribute('aria-label', label); button.title = label;
      if (on !== undefined) button.setAttribute('aria-pressed', String(on));
      button.disabled = !!disabled;
      button.addEventListener('click', run);
      return button;
    }));
  }

  // 鍵盤多高：量過就記著，沒量過先估計。電腦上（縮窄的視窗、開發者工具）沒有螢幕鍵盤
  const { platform = '', maxTouchPoints } = navigator, computer = /^(Win|Linux x86)/.test(platform) || (/^Mac/.test(platform) && maxTouchPoints <= 1);
  let saved = null;
  try { saved = localStorage.getItem('keyboardH'); } catch { /* ignore */ }
  board.keyboardH = saved !== null ? Number(saved) : computer ? 0 : Math.round(innerHeight * .4);
  window.visualViewport?.addEventListener('resize', () => {
    const height = Math.round(innerHeight - visualViewport.height);
    if (!PHONE.matches || !board.editing || height < 120 || visualViewport.scale > 1.01) return;
    board.keyboardH = height;
    try { localStorage.setItem('keyboardH', height); } catch { /* ignore */ }
  });

  function view({ s }) {
    zoom.textContent = Math.round(s * 100) + '%';
    zoom.hidden = Math.abs(s - 1) < .01;
  }
  function phone() {
    board.touchEdit = PHONE.matches;
    if (!PHONE.matches) { closeSheet(); delete document.body.dataset.dock; }
    drawn = ''; update();
  }
  PHONE.addEventListener('change', phone);
  phone();
  return { update, view, history: (...value) => { history = value; update(); }, get phone() { return PHONE.matches; } };
}
