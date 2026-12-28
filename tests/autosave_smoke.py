"""Typing on a phone is never lost: no button needed, never-pausing typing is saved every second, leaving at once keeps the last words,
undo sits at the top and cannot be hit while typing, two tabs merge instead of overwriting, failures are shown. Set NOTE_TEST_ORIGIN."""
import os
from playwright.sync_api import sync_playwright, expect
BASE = os.environ.get('NOTE_TEST_ORIGIN', 'http://127.0.0.1:8040')
INIT = """{const open=IDBFactory.prototype.open;IDBFactory.prototype.open=function(...a){const r=open.apply(this,a);r.addEventListener('success',()=>{window.__conn=r.result});return r}}
{const put=IDBObjectStore.prototype.put;IDBObjectStore.prototype.put=function(...a){if(window.__full)throw new DOMException('full','QuotaExceededError');return put.apply(this,a)}}"""
SEED = """async()=>{const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));
  await db.put('docs',{pageId:n.lastPage,view:{x:20,y:40,s:1},items:[{id:'a',type:'text',x:10,y:120,size:16,w:260,text:'原本的字'},{id:'b',type:'text',x:10,y:260,size:16,w:200,text:'另一個'}]})}"""
TEXTS = "async()=>{const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));return (await db.get('docs',n.lastPage)).items.map(i=>i.text)}"

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path='/usr/bin/chromium', args=['--no-sandbox'])
    errors = []
    def ready(page): page.wait_for_selector('.row.active', state='attached'); page.wait_for_timeout(250)
    def tab(context):
        page = context.new_page(); page.set_default_timeout(8000); page.on('pageerror', lambda e: errors.append(str(e))); page.goto(BASE); ready(page); return page
    def start():
        context = browser.new_context(viewport={'width': 360, 'height': 660}, is_mobile=True, has_touch=True); context.add_init_script(INIT)
        page = tab(context); page.evaluate(SEED); page.reload(); ready(page); return context, page
    def dock(page, label): page.locator(f'#dock [aria-label="{label}"]').tap()
    def edit(page):
        if page.locator('#pick-bar').is_hidden(): page.locator('.text-item[data-id=a]').tap()
        page.locator('#pick-bar [aria-label="更多"]').tap(); page.locator('#pick-menu button', has_text='編輯文字').tap(); page.keyboard.press('End')
    def top(page, label): return page.locator(f'#topbar [aria-label="{label}"]')
    def fingers(context, page, *points):
        cdp = context.new_cdp_session(page); cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': x, 'y': y, 'id': i} for i, (x, y) in enumerate(points)]}); page.wait_for_timeout(50); cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
    has = lambda page, text: any(text in t for t in page.evaluate(TEXTS))

    # 1. 不停頓地打字，每秒也會存；一打完馬上重新整理或離開，最後幾個字也在
    context, page = start(); edit(page); page.keyboard.type('x' * 14, delay=150); assert any(t.count('x') >= 6 for t in page.evaluate(TEXTS)), page.evaluate(TEXTS)
    page.keyboard.type('馬上重新整理'); page.reload(); ready(page); assert has(page, '馬上重新整理'), page.evaluate(TEXTS)
    edit(page); page.keyboard.type('馬上離開'); page.goto(BASE + '/privacy.html'); page.goto(BASE); ready(page); assert has(page, '馬上離開'), page.evaluate(TEXTS)
    # 正在存檔的途中離開：留在 localStorage 的那一份下次打開會補回去；別的分頁後來存的不會被蓋掉
    for wait in (0, 60, 440, 480, 500, 520, 900, 990, 1010): edit(page); page.keyboard.type(f'w{wait}'); page.wait_for_timeout(wait); page.keyboard.type('Z'); page.reload(); ready(page); assert has(page, f'w{wait}Z'), (wait, page.evaluate(TEXTS))
    page.evaluate("""async()=>{const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));const d=await db.get('docs',n.lastPage);await db.put('docs',{...d,rev:'other',items:[...d.items,{id:'c',type:'text',x:10,y:400,size:16,text:'別的分頁加的'}]});
      localStorage.setItem('snake-unsaved:x',JSON.stringify({page:n.lastPage,items:[...d.items,{id:'m',type:'text',x:10,y:460,size:16,text:'沒存到的'}],view:d.view,revs:['old']}))}"""); page.reload(); ready(page)
    assert has(page, '別的分頁加的') and has(page, '沒存到的') and page.evaluate("Object.keys(localStorage).filter(k=>k.startsWith('snake-unsaved:')).length") == 0, page.evaluate(TEXTS)
    print('PASS: typing is saved without pressing anything, even when leaving at once')

    # 2. 結束編輯後一直按打勾的位置，不會復原；復原、重做在最上面，打字中不能按
    expect(top(page, '復原')).to_be_disabled(); edit(page); page.keyboard.type('先前'); dock(page, '完成'); expect(top(page, '復原')).to_be_enabled()
    edit(page); page.keyboard.type('剛打的'); expect(top(page, '復原')).to_be_disabled(); expect(top(page, '重做')).to_be_disabled()
    box = page.locator('#dock [aria-label="完成"]').bounding_box()
    for _ in range(4): page.touchscreen.tap(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2); page.wait_for_timeout(120)
    page.wait_for_timeout(700); assert has(page, '剛打的'); expect(page.locator('#dock [aria-label="復原"]')).to_have_count(0)
    if page.locator('#find-input').is_visible(): page.keyboard.press('Escape')
    top(page, '復原').tap(); page.wait_for_timeout(700); assert not has(page, '剛打的') and has(page, '先前'); top(page, '重做').tap(); page.wait_for_timeout(700); assert has(page, '剛打的')
    print('PASS: undo and redo sit at the top, nothing at the bottom undoes')

    # 3. 打字中兩指輕點不復原，第一指碰到別的文字框也一樣；沒在打字時照樣可以
    for points in (((80, 480), (250, 500)), ((60, 312), (250, 480))):
        edit(page); page.keyboard.type('兩指'); page.wait_for_timeout(700); fingers(context, page, *points); page.wait_for_timeout(700); assert has(page, '兩指'), points
        if page.locator('#dock').get_attribute('data-mode') == 'type': dock(page, '完成')
    page.wait_for_timeout(300); fingers(context, page, (80, 480), (250, 500)); expect(page.locator('#toast')).to_contain_text('復原'); context.close()
    print('PASS: a two-finger tap never undoes what is being typed')

    # 4. 同一頁開兩個分頁：舊分頁滑動不會蓋掉、會自己換上新內容；兩邊輪流打字都留著；同一個文字框兩邊都改，兩份都在
    context, one = start(); two = tab(context)
    edit(two); two.keyboard.type('第二頁打的'); dock(two, '完成'); expect(one.locator('.text-item[data-id=a]')).to_contain_text('第二頁打的'); expect(top(one, '復原')).to_be_disabled()
    one.evaluate("document.querySelector('#btn-fit').click()"); one.wait_for_timeout(1000); assert has(one, '第二頁打的')
    edit(one); one.keyboard.type('一'); one.wait_for_timeout(700); two.locator('.dock-add').tap(); two.keyboard.type('新便條'); two.wait_for_timeout(700); one.keyboard.type('繼續打'); one.wait_for_timeout(1300)
    assert has(one, '一繼續打') and has(one, '新便條'), one.evaluate(TEXTS); dock(one, '完成'); expect(one.locator('.text-item', has_text='新便條')).to_have_count(1)
    dock(two, '完成'); two.wait_for_timeout(1500); edit(one); edit(two); one.keyboard.type('甲'); two.keyboard.type('乙'); one.wait_for_timeout(1500); dock(one, '完成'); dock(two, '完成'); one.wait_for_timeout(1800)
    texts = one.evaluate(TEXTS); assert sum('甲' in t for t in texts) == 1 and sum('乙' in t for t in texts) == 1, texts
    assert sorted(one.locator('.text-item').all_inner_texts()) == sorted(two.locator('.text-item').all_inner_texts()); context.close()
    print('PASS: two tabs on the same page merge instead of overwriting each other')

    # 5. 資料庫斷線會重連；空間不足會講，之後自己補存
    context, page = start(); edit(page); page.evaluate("window.__conn.close()"); page.keyboard.type('斷線後'); page.wait_for_timeout(900); assert has(page, '斷線後')
    page.evaluate("window.__full=true"); page.keyboard.type('存不下'); expect(page.locator('#toast')).to_contain_text('空間不足'); expect(page.locator('#sync-text')).to_have_text('沒存到')
    page.evaluate("window.__full=false"); expect(page.locator('#sync-text')).not_to_have_text('沒存到', timeout=5000); assert has(page, '存不下'); context.close()
    print('PASS: a lost connection reconnects, a full disk is reported and retried')
    assert not errors, errors
    browser.close()
print('autosave smoke ok')
