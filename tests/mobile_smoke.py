"""The phone layout: dock, sheets, sticky notes and text boxes that find their own place, press-and-hold to drag, two-finger tap to undo.
Real touch events go through the DevTools protocol, so this one runs in Chromium. Serve the repository root and set NOTE_TEST_ORIGIN."""
import os, sys
from playwright.sync_api import sync_playwright, expect
BASE = os.environ.get('NOTE_TEST_ORIGIN', 'http://127.0.0.1:8040')
ITEMS = """async()=>{await new Promise(r=>setTimeout(r,650));const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));return (await db.get('docs',n.lastPage))?.items??[]}"""

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path='/usr/bin/chromium', args=['--no-sandbox'])
    context = browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, device_scale_factor=2)
    page = context.new_page(); page.set_default_timeout(8000); errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
    cdp = context.new_cdp_session(page)
    def touch(kind, *points): cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': x, 'y': y, 'id': i} for i, (x, y) in enumerate(points)]})
    # 選到東西：常用的在浮動列，其他在「更多」
    MENU = {'編輯': '編輯文字', '全寬': '改成全寬', '半寬': '改成半寬', '變便條': '變成便條', '移出': '移出這一組', '解散': '解散這一組'}
    BAR = {'顏色': '樣式', '文字': '樣式', '刪除': '刪除', '複製': '複製', '刪除整組': '刪除整組'}
    def dock(label):
        if PICK().is_visible() and label == '完成': page.wait_for_timeout(350); clear(); return
        if PICK().is_visible() and label in MENU: page.locator('#pick-bar [aria-label="更多"]').tap(); page.locator('#pick-menu button', has_text=MENU[label]).tap(); return
        if PICK().is_visible() and label in BAR: page.locator(f'#pick-bar [aria-label="{BAR[label]}"]').tap(); return
        page.locator(f'#dock [aria-label="{"樣式" if label in ("顏色", "文字") else label}"]').tap()
    PICK = lambda: page.locator('#pick-bar')
    def spot(): return page.evaluate("()=>{const v=document.querySelector('#viewport').getBoundingClientRect();for(let y=v.top+12;y<v.bottom-130;y+=10)for(let x=8;x<v.right-6;x+=10){const e=document.elementFromPoint(x,y),b=document.querySelector('.sel-box:not([hidden])')?.getBoundingClientRect();if(e?.closest('#viewport')&&!e.closest('.item,button,#nav')&&!(b&&x>b.left-4&&x<b.right+4&&y>b.top-4&&y<b.bottom+4))return [x,y]}}")
    def clear(): page.touchscreen.tap(*spot()); expect(PICK()).to_be_hidden()
    def mode(name):
        if name == 'pick': expect(PICK()).to_be_visible(); return
        expect(page.locator('#dock')).to_have_attribute('data-mode', name); expect(PICK()).to_be_hidden()
    def add(label):
        if label in ('手寫', '圖片'): dock(label); return
        main = page.locator('.dock-add')
        if main.get_attribute('aria-label') == '新增' + label: main.tap()
        else: box = main.bounding_box(); touch('touchStart', (box['x'] + 30, box['y'] + 25)); page.wait_for_timeout(700); touch('touchEnd'); page.locator('#add-menu button', has_text=label).tap()
    # 結束正在加東西的那一組：之後的東西不會自動跟前面的成一組
    def loose():
        page.wait_for_timeout(650); at = page.evaluate("()=>{const v=document.querySelector('#viewport').getBoundingClientRect();for(let y=v.top+12;y<v.bottom-110;y+=12)for(let x=10;x<v.right-8;x+=12){const e=document.elementFromPoint(x,y);if(e?.closest('#viewport')&&!e.closest('.item,button,.nav-btn,#nav'))return [x,y]}}")
        page.touchscreen.tap(*at); expect(page.locator('.group-box')).to_be_hidden()
    def items(): return page.evaluate(ITEMS)
    def cards(): return [i for i in items() if i.get('card')]
    def close_sheet(): page.locator('#sheet-scrim').tap(position={'x': 200, 'y': 40}); expect(page.locator('#sheet')).to_be_hidden()
    def note(text): add('便條'); mode('type'); page.keyboard.type(text); dock('完成'); mode('home'); loose()
    def center(i): b = page.locator('.text-item.card').nth(i).bounding_box(); return b['x'] + b['width'] / 2, b['y'] + b['height'] / 2

    page.goto(BASE); expect(page.locator('#page-title')).to_have_value('歡迎使用'); mode('home')
    page.locator('#sb-toggle').tap(); page.wait_for_timeout(250); page.locator('#add-root').tap(); page.locator('#page-title').press('Enter'); expect(page.locator('.text-item')).to_have_count(0); page.wait_for_timeout(350)

    # 1. 版面：電腦版工具列不見了，底部每顆按鈕都夠大、都在畫面裡、沒有橫向捲動
    expect(page.locator('#toolbar')).to_be_hidden(); expect(page.locator('#export-button')).to_be_hidden()
    def fits():
        for b in page.locator('#dock button').all():
            r = b.bounding_box(); assert r['width'] >= 44 and r['height'] >= 38 and r['x'] >= 0 and r['x'] + r['width'] <= 390, (b.get_attribute('aria-label'), r)
    fits()
    # 浮著的時候是霧面玻璃，打字時貼著鍵盤要是實心
    glass = lambda: 'blur' in page.evaluate("getComputedStyle(document.querySelector('#dock')).backdropFilter")
    assert glass(); add('便條'); mode('type'); assert not glass(); dock('完成'); mode('home')
    print('PASS: the dock replaces the desktop toolbar and every button is within reach')

    # 2. 新便條直接出現在畫面中央，畫布一點都不動；中央有東西就放旁邊的空位，不會疊在一起；沒打字就離開不留空便條
    world = "document.querySelector('.world').style.transform"
    watch = "()=>{window.__moves=[];new MutationObserver(()=>__moves.push(document.querySelector('.world').style.transform)).observe(document.querySelector('.world'),{attributes:true,attributeFilter:['style']})}"; page.evaluate(watch)
    start = page.evaluate(world)
    def still(): moves = page.evaluate("__moves"); assert page.evaluate(world) == start and all(m == start for m in moves), (start, moves)
    add('便條'); page.wait_for_timeout(500); b = page.locator('.text-item.card').first.bounding_box(); area = page.locator('#viewport').bounding_box()
    assert abs(b['x'] + b['width'] / 2 - 195) < 6 and abs(b['y'] + 26 - (area['y'] + (area['height'] - 90) / 2)) < 12, (b, area); still(); page.keyboard.type('一\n二\n三'); dock('完成'); loose()
    for text in ('短的', '再一張', '第四張'): note(text)
    add('便條'); mode('type'); dock('完成'); mode('home'); still()
    def apart(least=15):
        B = [n.bounding_box() for n in page.locator('.text-item').all()]
        bad = [(p, q) for i, p in enumerate(B) for q in B[i + 1:] if p['x'] < q['x'] + q['width'] and q['x'] < p['x'] + p['width'] and p['y'] < q['y'] + q['height'] + least and q['y'] < p['y'] + p['height'] + least]
        assert not bad, bad; assert all(b['x'] >= 0 and b['x'] + b['width'] <= 390 for b in B), B
    assert len(cards()) == 4; apart(); assert all(c['x'] % 8 == 0 and c['y'] % 8 == 0 and c['w'] == 168 for c in cards()), cards()
    print('PASS: new notes appear in the middle without moving the canvas')
    # 接下來的測試用固定的排法
    page.evaluate("""async()=>{const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook')),d=await db.get('docs',n.lastPage),at=[[0,0],[184,0],[184,72],[0,112]];
      await db.put('docs',{...d,view:{x:19,y:16,s:1},items:d.items.filter(i=>i.card).map((i,k)=>({...i,x:at[k][0],y:at[k][1]}))})}"""); page.reload(); page.wait_for_selector('.text-item.card'); mode('home'); got = cards()

    # 3. 按住不放就能拖；放開對齊格子。輕輕滑是移動畫布，不會動到便條
    x, y = center(3); before = cards()[3]
    touch('touchStart', (x, y)); page.wait_for_timeout(350)
    for k in range(1, 9): touch('touchMove', (x + 3 * k, y + 21 * k)); page.wait_for_timeout(12)
    touch('touchEnd'); mode('pick'); fits(); after = cards()[3]
    assert after['y'] > before['y'] + 100, (before, after)
    B = [n.bounding_box() for n in page.locator('.text-item.card').all()]; me, rest = B[3], B[:3]
    def lined(at, size): return after[at] % 8 == 0 or any(min(abs(me[at] - o[at]), abs(me[at] + me[size] - o[at] - o[size]), abs(me[at] + me[size] / 2 - o[at] - o[size] / 2), abs(me[at] - o[at] - o[size] - 16), abs(me[at] + me[size] + 16 - o[at])) < .6 for o in rest)
    assert lined('x', 'width') and lined('y', 'height'), (B, after)
    dock('完成'); mode('home')
    x, y = center(0); view = page.evaluate("document.querySelector('.world').style.transform"); touch('touchStart', (x, y))
    for k in range(1, 6): touch('touchMove', (x, y + 12 * k)); page.wait_for_timeout(8)
    touch('touchEnd'); assert cards()[0]['y'] == got[0]['y'] and page.evaluate("document.querySelector('.world').style.transform") != view; mode('home')
    print('PASS: hold to pick a note up, swipe to move the canvas')

    # 4. 兩指點一下＝復原；兩指縮放不會誤觸
    touch('touchStart', (120, 600), (260, 600)); page.wait_for_timeout(60); touch('touchEnd'); expect(page.locator('#toast')).to_contain_text('復原')
    assert cards()[3]['y'] == before['y']
    touch('touchStart', (150, 600), (250, 600)); [touch('touchMove', (150 - 8 * k, 600), (250 + 8 * k, 600)) for k in range(1, 7)]; touch('touchEnd')
    expect(page.locator('.m-zoom')).to_be_visible(); page.locator('.m-zoom').tap(); expect(page.locator('.m-zoom')).to_be_hidden(); assert len(cards()) == 4
    print('PASS: two-finger tap undoes, pinching only zooms')

    # 5. 點一下選取、再點一下編輯；改顏色、全寬
    page.evaluate("document.querySelector('#btn-fit').click()"); page.wait_for_timeout(450); page.evaluate("document.querySelector('#zoom').click()"); page.wait_for_timeout(100)
    page.locator('.text-item.card').nth(1).tap(); mode('pick'); dock('顏色'); page.locator('#sheet .sheet-swatches').first.locator('button').nth(4).tap(); close_sheet()
    dock('全寬'); c = cards()[1]; assert c['fill'] == '#d6e8ff' and c['w'] == 352, c
    def overlap():
        B = [n.bounding_box() for n in page.locator('.text-item.card').all()]
        return [(p, q) for i, p in enumerate(B) for q in B[i + 1:] if p['x'] < q['x'] + q['width'] and q['x'] < p['x'] + p['width'] and p['y'] < q['y'] + q['height'] + 8 and q['y'] < p['y'] + p['height'] + 8]
    box = page.locator('.text-item.card').nth(1).bounding_box(); assert box['x'] >= 0 and box['x'] + box['width'] <= 390 and not overlap(), (box, overlap())
    page.locator('.text-item.card').nth(1).tap(); mode('type'); page.keyboard.press('End'); page.keyboard.type('加字'); dock('待辦')
    page.wait_for_timeout(100); page.keyboard.type('X'); dock('完成'); assert cards()[1]['text'] == '- [ ] 短的加字X', cards()[1]
    at = {'x': 150, 'y': 26}; page.locator('.text-item.card').nth(1).tap(position=at); page.locator('.text-item.card').nth(1).tap(position=at); mode('type'); dock('待辦'); dock('完成'); assert cards()[1]['text'] == '短的加字X', cards()[1]
    # 打字變長：下面的便條往下讓，復原時一起回來
    placed = cards(); page.locator('.text-item.card').nth(1).tap(position=at); page.locator('.text-item.card').nth(1).tap(position=at); mode('type'); page.keyboard.press('End'); page.keyboard.type('\n二\n三\n四\n五\n六'); dock('完成'); page.wait_for_timeout(100)
    assert not overlap(), overlap(); assert cards() != placed; page.locator('#topbar [aria-label="復原"]').tap(); assert cards() == placed
    print('PASS: tap to select, tap again to edit; colour, width and to-do from the dock')

    # 6. 沒有底色的文字框：自己找空位、不超出畫面；選到可以改字色、變便條；沒打字不留空的
    page.locator('#sb-toggle').tap(); page.wait_for_timeout(250); page.locator('#add-root').tap(); page.locator('#page-title').press('Enter'); expect(page.locator('.text-item')).to_have_count(0); page.wait_for_timeout(350)
    page.wait_for_timeout(100); start = page.evaluate(world); page.evaluate(watch)
    add('文字'); mode('type'); page.keyboard.type('一行很長很長的文字，長到一定會超過手機的寬度，所以要自己換行才看得到後面'); dock('完成'); mode('home'); loose(); note('便條')
    add('文字'); dock('完成'); mode('home'); got = items(); assert len(got) == 2 and not got[0].get('card') and not got[0].get('fill') and got[1]['card'], got
    T, N = page.locator('.text-item').nth(0).bounding_box(), page.locator('.text-item').nth(1).bounding_box()
    assert T['x'] >= 0 and T['x'] + T['width'] <= 390 and T['height'] > 45 and abs(T['x'] + T['width'] / 2 - 195) < 6, (T, N); apart(8); still()
    page.locator('.text-item').nth(0).tap(); mode('pick'); fits(); dock('樣式') if PICK().is_hidden() else dock('顏色'); expect(page.locator('#sheet .panel-label')).to_have_text(['底色', '文字', '大小', '字體']); page.locator('#sheet .panel-row').nth(1).locator('.m-swatch').nth(2).tap(); close_sheet(); assert items()[0]['color'] == '#dc2626'
    dock('編輯'); page.keyboard.press('End'); page.keyboard.type('\n再一行\n再一行\n再一行'); dock('完成'); page.wait_for_timeout(100)
    apart(8)
    # 打字中調文字大小、顏色：面板打開時不在打字（鍵盤收起，不會蓋住面板），關掉後回到原本的游標位置；還沒打字的新便條不會不見
    page.locator('.text-item').nth(0).tap(); dock('編輯'); was = items()[0]['text']; page.keyboard.press('End'); page.keyboard.press('Enter'); page.keyboard.type('甲乙丙'); page.keyboard.press('ArrowLeft')
    dock('文字'); expect(page.locator('#sheet .m-range')).to_be_visible(); assert page.evaluate("!document.activeElement.classList.contains('text-body')")
    page.locator('#sheet [aria-label="放大文字"]').tap(); close_sheet(); mode('type'); page.keyboard.type('X'); page.wait_for_timeout(100); assert '甲乙X丙' in items()[0]['text'], items()[0]['text']
    dock('顏色'); page.locator('#sheet .m-swatch').nth(1).tap(); close_sheet(); mode('type'); page.keyboard.type('Y'); assert '甲乙XY丙' in items()[0]['text'], items()[0]['text']; fits(); dock('完成'); mode('home')
    for _ in range(9):
        if items()[0]['text'] == was and items()[0]['size'] == got[0]['size']: break
        page.locator('#topbar [aria-label="復原"]').tap()
    count = len(items()); add('便條'); dock('顏色'); page.locator('#sheet .m-swatch').nth(3).tap(); close_sheet(); mode('type'); page.keyboard.type('先選色'); dock('完成'); assert len(items()) == count + 1 and items()[-1]['text'] == '先選色', items()[-1]
    page.locator('.text-item').last.tap(); dock('刪除'); assert len(items()) == count
    # iPhone：手指放開時按鈕就要動作，而且不讓瀏覽器做預設動作（會讓文字框失焦）；只執行一次
    add('便條'); page.keyboard.type('待辦測試')
    assert page.evaluate("""()=>{const b=document.querySelector('#dock [aria-label="待辦"]'),r=b.getBoundingClientRect(),t=new Touch({identifier:1,target:b,clientX:r.x+r.width/2,clientY:r.y+r.height/2});
      b.dispatchEvent(new TouchEvent('touchstart',{touches:[t],changedTouches:[t],bubbles:true,cancelable:true}));return !b.dispatchEvent(new TouchEvent('touchend',{touches:[],changedTouches:[t],bubbles:true,cancelable:true}))}""")
    dock('完成'); assert items()[-1]['text'] == '- [ ] 待辦測試', items()[-1]; page.locator('.text-item').last.tap(); dock('刪除'); mode('home')

    # 拉角落只改寬度；字級用 − 滑桿 ＋ 自由調，拖一次算一步復原
    page.locator('.text-item').nth(0).tap(); mode('pick'); t = items()[0]; h = page.locator('.sel-handle[data-transform=se]').bounding_box(); x, y = h['x'] + h['width'] / 2, h['y'] + h['height'] / 2
    touch('touchStart', (x, y)); [touch('touchMove', (x - 10 * k, y + 6 * k)) for k in range(1, 9)]; touch('touchEnd'); n = items()[0]; assert n['size'] == t['size'] and n['w'] < t['w'] - 60, (t, n)
    dock('文字'); size = page.locator('#sheet .m-range'); r = size.bounding_box(); page.locator('#sheet [aria-label="放大文字"]').tap(); assert items()[0]['size'] == t['size'] + 1
    touch('touchStart', (r['x'] + 20, r['y'] + 22)); [touch('touchMove', (r['x'] + 20 + 7 * k, r['y'] + 22)) for k in range(1, 11)]; touch('touchEnd'); big = items()[0]; assert big['size'] > 30 and big['w'] == n['w'], big
    expect(page.locator('#sheet .m-value')).to_have_text(str(big['size'])); page.locator('#sheet [aria-label="縮小文字"]').tap(); assert items()[0]['size'] == big['size'] - 1; close_sheet()
    undo = page.locator('#topbar [aria-label="復原"]'); undo.tap(); undo.tap(); assert items()[0]['size'] == t['size'] + 1, items()[0]; undo.tap(); undo.tap(); assert items()[0] == t; clear() if PICK().is_visible() else None
    page.locator('.text-item').nth(0).tap(); dock('變便條'); assert items()[0]['card'] and items()[0]['w'] == 352; dock('完成'); mode('home'); fits()
    page.set_viewport_size({'width': 320, 'height': 640}); page.wait_for_timeout(100); r = page.locator('#dock').bounding_box(); assert r['x'] >= 0 and r['x'] + r['width'] <= 320, r; page.set_viewport_size({'width': 390, 'height': 844})
    print('PASS: plain text boxes line up like notes, and can become one')

    # 7. 手寫、更多、設定、選單都從下面出來
    add('手寫'); mode('draw'); fits(); touch('touchStart', (60, 560)); [touch('touchMove', (60 + 12 * k, 560 + 4 * k)) for k in range(1, 9)]; touch('touchEnd'); assert sum(i['type'] == 'stroke' for i in items()) == 1
    dock('筆'); expect(page.locator('#sheet')).to_contain_text('粗細'); page.locator('#sheet .m-swatch').nth(1).tap(); close_sheet(); dock('完成'); mode('home')
    page.locator('#topbar [aria-label="搜尋"]').tap(); expect(page.locator('#find-input')).to_be_focused(); page.keyboard.press('Escape')
    page.locator('.m-more').tap(); expect(page.locator('#sheet')).not_to_contain_text('搜尋'); expect(page.locator('#sheet')).not_to_contain_text('分享'); page.locator('#sheet .sheet-row', has_text='設定').tap()
    page.wait_for_timeout(350); panel = page.locator('#appearance-panel').bounding_box(); assert panel['x'] == 0 and panel['width'] == 390 and abs(panel['y'] + panel['height'] - 844) < 2, panel
    page.locator('#page-title').tap(position={'x': 5, 'y': 5}, force=True); page.wait_for_timeout(100)
    print('PASS: drawing, the more menu and settings work from the bottom')

    # 8. 複製成電腦版看得懂的格式；寬螢幕回到電腦版工具列
    page.evaluate("document.querySelector('#appearance-panel').hidden=true"); page.set_viewport_size({'width': 1100, 'height': 800}); expect(page.locator('#toolbar')).to_be_visible(); expect(page.locator('#dock')).to_be_hidden()
    count = len(cards()); page.locator('#btn-note').click(); page.keyboard.type('電腦加的'); page.mouse.click(700, 700); assert len(cards()) == count + 1
    print('PASS: the desktop layout is still there and can add notes too')
    assert not errors, errors
    browser.close()
print('mobile smoke ok')
