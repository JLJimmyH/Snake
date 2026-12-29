"""Desktop: Ctrl-click (or Shift) selects several things, Ctrl+G groups them. A narrow browser window on a computer works like the phone even when the
saved way of working is the mouse: dragging moves the canvas instead of drawing a selection box. Set NOTE_TEST_ORIGIN."""
import os, sys
from playwright.sync_api import sync_playwright, expect
BASE = os.environ.get('NOTE_TEST_ORIGIN', 'http://127.0.0.1:8040')
SEED = """async()=>{const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));
  await db.put('docs',{pageId:n.lastPage,view:{x:0,y:0,s:1},items:['A','B','C'].map((text,i)=>({id:text,type:'text',card:true,fill:'#fff3b0',x:40,y:80+i*110,w:168,size:16,text:text+' note'}))})}"""
ITEMS = "async()=>{await new Promise(r=>setTimeout(r,650));const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));return (await db.get('docs',n.lastPage)).items}"
MOD = 'Meta' if sys.platform == 'darwin' else 'Control'

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path='/usr/bin/chromium', args=['--no-sandbox']); errors = []
    def start(w, h):
        context = browser.new_context(viewport={'width': w, 'height': h}); page = context.new_page(); page.set_default_timeout(8000); page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(BASE); page.wait_for_selector('.row.active', state='attached'); page.evaluate("localStorage.setItem('inputMode','mouse')"); page.evaluate(SEED); page.reload(); page.wait_for_selector('[data-id=A]'); page.wait_for_timeout(300); return page
    page = start(1200, 800)
    def items(): return {i['id']: i for i in page.evaluate(ITEMS)}
    def mid(i): b = page.locator(f'[data-id={i}]').bounding_box(); return b['x'] + b['width'] / 2, b['y'] + b['height'] / 2
    def drag(a, b): page.mouse.move(*a); page.mouse.down(); page.mouse.move(*b, steps=8); page.mouse.up()
    def click(i, *mods): [page.keyboard.down(m) for m in mods]; page.mouse.click(*mid(i)); [page.keyboard.up(m) for m in mods]; page.wait_for_timeout(120)
    tall = lambda: round(page.locator('.sel-box').bounding_box()['height'])
    group, ungroup = page.locator('#btn-group'), page.locator('#btn-ungroup')

    # 1. Ctrl＋點多選、再點取消；Ctrl+G 群組；之後點一下選整組、拖動一起走
    click('A'); one = tall(); expect(group).to_be_hidden(); click('B', MOD); assert tall() > one + 80; click('B', MOD); assert tall() == one; click('B', 'Shift'); expect(group).to_be_visible(); expect(ungroup).to_be_hidden()
    click('B', 'Shift'); click('C', 'Shift'); assert page.evaluate("[...document.querySelectorAll('.picked')].map(e=>e.dataset.id)") == ['A', 'C']; click('C', 'Shift'); click('B', 'Shift')   # 中間的 B 沒選到，不能看起來像選到了
    page.keyboard.press(MOD + '+g'); got = items(); assert got['A']['group'] == got['B']['group'] and 'group' not in got['C']; expect(ungroup).to_be_visible(); expect(group).to_be_hidden(); expect(page.locator('.picked')).to_have_count(0)
    page.mouse.click(700, 600); page.wait_for_timeout(400); click('A'); assert tall() > one + 80; drag(mid('A'), (mid('A')[0] + 200, mid('A')[1] + 24)); now = items()
    assert now['A']['x'] > got['A']['x'] + 150 and now['A']['x'] - got['A']['x'] == now['B']['x'] - got['B']['x'] and now['C']['x'] == got['C']['x'], now
    page.wait_for_timeout(500); click('A'); assert tall() == one; expect(ungroup).to_be_hidden()   # 再點一下只選一個
    # 整組再加一個，按鈕群組成一大組；Ctrl+Shift+G 解散；都能復原
    page.mouse.click(700, 600); page.wait_for_timeout(400); click('A'); click('C', MOD); group.click(); now = items(); assert len({i['group'] for i in now.values()}) == 1
    page.keyboard.press(MOD + '+Shift+g'); assert not any('group' in i for i in items().values()); page.keyboard.press(MOD + '+z'); assert len({i.get('group') for i in items().values()}) == 1
    page.mouse.click(900, 700); page.wait_for_timeout(400); click('C'); ungroup.click(); assert not any('group' in i for i in items().values())
    # 按著 Ctrl 框選＝加選
    page.mouse.click(900, 700); click('A'); x, y = mid('C'); page.keyboard.down(MOD); drag((x - 110, y - 40), (x + 110, y + 40)); page.keyboard.up(MOD); expect(group).to_be_visible(); page.keyboard.press(MOD + '+g'); now = items(); assert now['A']['group'] == now['C']['group'] and 'group' not in now['B']
    page.context.close(); print('PASS: Ctrl-click selects several things, Ctrl+G groups them')

    # 2. 電腦瀏覽器縮到手機寬度、用滑鼠：跟手機一樣，拖曳是移動畫布，不是框選；點選、再點打字、按住選單、拖動
    page = start(420, 760); where = lambda: page.evaluate("document.querySelector('.world').style.transform"); home = where()
    page.mouse.move(330, 500); page.mouse.down(); page.mouse.move(300, 430, steps=6); expect(page.locator('.lasso')).to_have_count(0); page.mouse.up(); assert where() != home; bar, menu, dock = page.locator('#pick-bar'), page.locator('#pick-menu'), page.locator('#dock')
    page.mouse.click(*mid('B')); expect(bar).to_be_visible(); page.wait_for_timeout(500); before = items(); drag(mid('B'), (mid('B')[0] + 60, mid('B')[1])); assert items()['B']['x'] > before['B']['x'] + 30
    page.mouse.move(*mid('B')); page.mouse.down(); page.wait_for_timeout(750); expect(menu).to_be_visible(); page.mouse.up(); expect(menu).to_be_visible(); menu.locator('button', has_text='編輯文字').click(); expect(dock).to_have_attribute('data-mode', 'type'); page.keyboard.type(' 改過'); dock.locator('[aria-label="完成"]').click()
    assert '改過' in items()['B']['text']; page.wait_for_timeout(300); page.mouse.dblclick(*mid('A')); expect(dock).to_have_attribute('data-mode', 'type'); dock.locator('[aria-label="完成"]').click(); page.wait_for_timeout(700)
    page.mouse.click(*mid('A')); expect(bar).to_be_visible(); page.locator('.dock-add').click(); expect(dock).to_have_attribute('data-mode', 'type'); page.keyboard.type('用滑鼠加的'); dock.locator('[aria-label="完成"]').click(); now = items(); new = next(i for i in now.values() if i['text'] == '用滑鼠加的'); assert new['group'] == now['A']['group']
    # 拉寬就回到原本選的滑鼠操作
    page.set_viewport_size({'width': 1200, 'height': 760}); page.wait_for_timeout(300); page.mouse.move(800, 600); page.mouse.down(); page.mouse.move(900, 680, steps=5); expect(page.locator('.lasso')).to_have_count(1); page.mouse.up()
    print('PASS: a narrow window with a mouse works like the phone')
    assert not errors, errors
    browser.close()
print('multi select smoke ok')
