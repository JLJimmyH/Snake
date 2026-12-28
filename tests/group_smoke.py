"""Things added one after another on a phone form a group: tap selects the group, tap again selects one thing, double tap types.
The add button repeats the last kind; holding it or pulling up opens the menu. Set NOTE_TEST_ORIGIN."""
import os
from playwright.sync_api import sync_playwright, expect
BASE = os.environ.get('NOTE_TEST_ORIGIN', 'http://127.0.0.1:8040')
ITEMS = "async()=>{await new Promise(r=>setTimeout(r,650));const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));return (await db.get('docs',n.lastPage))?.items??[]}"
EMPTY = "async()=>{const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));await db.put('docs',{pageId:n.lastPage,view:{x:20,y:20,s:1},items:[]})}"

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path='/usr/bin/chromium', args=['--no-sandbox'])
    errors = []
    context = browser.new_context(viewport={'width': 360, 'height': 660}, is_mobile=True, has_touch=True)
    page = context.new_page(); page.set_default_timeout(8000); page.on('pageerror', lambda e: errors.append(str(e)))
    def ready(): page.wait_for_selector('.row.active', state='attached'); page.wait_for_timeout(250)
    page.goto(BASE); ready(); page.evaluate(EMPTY); page.reload(); ready()
    cdp = context.new_cdp_session(page)
    def touch(kind, *points): cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': x, 'y': y, 'id': i} for i, (x, y) in enumerate(points)]})
    def tap(x, y): touch('touchStart', (x, y)); page.wait_for_timeout(40); touch('touchEnd'); page.wait_for_timeout(360)
    def drag(x, y, dx, dy, hold=0):
        touch('touchStart', (x, y)); page.wait_for_timeout(hold)
        for k in range(1, 11): touch('touchMove', (x + dx * k / 10, y + dy * k / 10)); page.wait_for_timeout(8)
        touch('touchEnd'); page.wait_for_timeout(360)
    def dock(label): page.locator(f'#dock [aria-label="{label}"]').tap(); page.wait_for_timeout(100)
    def mode(name): expect(page.locator('#dock')).to_have_attribute('data-mode', name)
    def items(): return page.evaluate(ITEMS)
    def find(text): return next(i for i in items() if i.get('text') == text)
    def mid(selector): b = page.locator(selector).bounding_box(); return b['x'] + b['width'] / 2, b['y'] + b['height'] / 2
    def at(text): return mid(f'.text-item:has-text("{text}")')
    def pos(i): return (i['x'], i['y']) if 'x' in i else tuple(i['pts'][0])
    def moved(before, after): return {k: (round(pos(after[k])[0] - pos(before[k])[0]), round(pos(after[k])[1] - pos(before[k])[1])) for k in before if pos(after[k]) != pos(before[k])}
    def by_id(): return {i['id']: i for i in items()}
    ring, main, menu = page.locator('.group-box'), page.locator('.dock-add'), page.locator('#add-menu')
    def blank(): tap(340, 90)

    # 1. 新增按鈕：點一下＝上次的種類（一開始是便條）；按 0.35 秒還是點一下；按更久、往上拖、按箭頭才開選單
    expect(main).to_have_attribute('aria-label', '新增便條'); x, y = mid('.dock-add')
    touch('touchStart', (x, y)); page.wait_for_timeout(350); expect(menu).to_be_hidden(); touch('touchEnd'); mode('type'); page.keyboard.type('甲'); dock('完成'); mode('home'); expect(ring).to_be_visible()
    touch('touchStart', (x, y)); page.wait_for_timeout(700); expect(menu).to_be_visible(); touch('touchEnd'); page.wait_for_timeout(500); expect(menu).to_be_visible(); assert len(items()) == 1
    tap(20, 300); expect(menu).to_be_hidden(); expect(ring).to_be_visible()   # 點旁邊只關選單，不結束這一組
    # 往上撥一小段就好，不用拖到選項上：直接往上＝另一種，偏右＝右邊那個；只撥一點點放開，選單留著
    def flick(dx, dy, want):
        x, y = mid('.dock-add'); touch('touchStart', (x, y)); [touch('touchMove', (x + dx * k / 4, y - dy * k / 4)) for k in range(1, 5)]
        expect(menu).to_be_visible(); expect(page.locator('#add-menu .over')).to_have_text([want] if want else []); touch('touchEnd'); page.wait_for_timeout(150)
    flick(0, 18, None); expect(menu).to_be_visible(); tap(20, 300); expect(menu).to_be_hidden()
    flick(0, 32, '文字'); mode('type'); expect(menu).to_be_hidden(); page.keyboard.type('乙'); dock('完成'); expect(main).to_have_attribute('aria-label', '新增文字')
    n = len(items()); flick(24, 32, '便條'); mode('type'); dock('完成'); expect(main).to_have_attribute('aria-label', '新增便條'); flick(-24, 32, '文字'); mode('type'); dock('完成'); assert len(items()) == n  # 沒打字不留空的
    # 三顆一樣寬、整條不到螢幕的六成、中間那顆在正中央；搜尋在最上面
    order = [page.locator(f'#dock [aria-label="{l}"]').bounding_box() for l in ('圖片', '新增文字', '手寫')]; assert len({round(b['width']) for b in order}) == 1 and all(b['width'] >= 48 and b['height'] >= 48 for b in order) and all(p['x'] + p['width'] <= q['x'] for p, q in zip(order, order[1:])), order
    assert page.locator('#dock').bounding_box()['width'] < 360 * .6 and abs(order[1]['x'] + order[1]['width'] / 2 - 180) < 1, order; expect(page.locator('#topbar [aria-label="搜尋"]')).to_be_visible()
    with page.expect_file_chooser(): dock('圖片')
    dock('手寫'); mode('draw')
    for k in range(3): drag(60, 470 + 14 * k, 120, 6)
    dock('完成'); mode('home'); expect(main).to_have_attribute('aria-label', '新增文字')
    # 窄手機上全寬的文字框也會避開剛才的便條
    a, b = (page.locator(f'.text-item:has-text("{t}")').bounding_box() for t in '甲乙'); assert a['y'] + a['height'] <= b['y'] or b['y'] + b['height'] <= a['y'], (a, b); assert b['x'] >= 0 and b['x'] + b['width'] <= 360, b
    page.reload(); ready(); expect(main).to_have_attribute('aria-label', '新增文字')
    page.evaluate("localStorage.setItem('snake-add','draw')"); page.reload(); ready(); expect(main).to_have_attribute('aria-label', '新增便條')  # 舊版記的手寫：回到便條
    print('PASS: the add button repeats the last kind; a short flick up switches it, holding opens the menu')

    # 2. 接連新增的是一組，三筆算同一次手寫；重新整理後還是一組。點一下選整組，拖動一起走；再點一下只選一個，只有它動
    got = items(); assert len(got) == 5 and len({i['group'] for i in got}) == 1 and len({i['ink'] for i in got if i['type'] == 'stroke'}) == 1, got
    tap(*at('甲')); mode('pick'); expect(page.locator('#dock [aria-label="刪除整組"]')).to_be_visible(); expect(page.locator('.sel-handle:visible')).to_have_count(0)
    before = by_id(); drag(*at('甲'), 24, 40); d = moved(before, by_id()); assert len(d) == 5 and len(set(d.values())) == 1, d
    tap(*at('甲')); expect(page.locator('#dock [aria-label="移出"]')).to_be_visible(); expect(ring).to_be_visible()
    before = by_id(); drag(*at('甲'), 0, -60); d = moved(before, by_id()); assert list(d) == [find('甲')['id']], d
    s = next(i for i in items() if i['type'] == 'stroke'); v = page.evaluate("()=>{const m=new DOMMatrix(getComputedStyle(document.querySelector('.world')).transform),r=document.querySelector('#viewport').getBoundingClientRect();return [m.e+r.x,m.f+r.y,m.a]}")
    ink = (s['pts'][0][0] * v[2] + v[0] + 6, s['pts'][0][1] * v[2] + v[1]); tap(*ink); before = by_id(); drag(*ink, 10, 30); d = moved(before, by_id())
    assert len(d) == 3 and all(before[k]['type'] == 'stroke' for k in d), d   # 組裡面點別的，直接換成它；一次手寫一起動
    print('PASS: tap moves the group, tap again moves one thing, one drawing stays together')

    # 3. 快速點兩下直接打字；點空白：第一下結束打字，第二下取消選取的外框才結束這一組
    blank(); blank(); expect(ring).to_be_hidden(); mode('home'); tx, ty = at('乙')
    touch('touchStart', (tx, ty)); touch('touchEnd'); page.wait_for_timeout(120); touch('touchStart', (tx, ty)); touch('touchEnd'); mode('type'); page.keyboard.press('End'); page.keyboard.type('2'); blank(); mode('home'); assert find('乙2')
    # 平常速度點兩下（0.42 秒）是選整組再選單一，不是打字
    tx, ty = at('乙2'); [(touch('touchStart', (tx, ty)), touch('touchEnd'), page.wait_for_timeout(400)) for _ in range(2)]; mode('pick'); expect(page.locator('#dock [aria-label="移出"]')).to_be_visible(); page.wait_for_timeout(300); blank(); blank(); mode('home')
    old = got[0]['group']; flick(0, 32, '文字' if main.get_attribute('aria-label') == '新增便條' else '便條'); page.keyboard.type('丙'); dock('完成'); blank(); expect(ring).to_be_visible(); assert find('丙')['group'] != old  # 剛按完成緊接著點到空白，不算結束
    page.wait_for_timeout(650); main.tap(); page.keyboard.type('丁'); dock('完成'); assert find('丁')['group'] == find('丙')['group']
    page.wait_for_timeout(650); blank(); expect(ring).to_be_hidden(); main.tap(); page.keyboard.type('戊'); dock('完成'); assert find('戊')['group'] not in (old, find('丙')['group'])
    print('PASS: double tap types; tapping empty space ends the group')

    # 4. 移出、解散、群組、複製、刪除整組，都能一次復原
    tap(*at('丙')); tap(*at('丙')); dock('移出'); assert 'group' not in find('丙') and 'group' in find('丁'); page.locator('#topbar [aria-label="復原"]').tap(); assert find('丙')['group'] == find('丁')['group']
    dock('完成') if page.locator('#dock').get_attribute('data-mode') == 'pick' else None
    tap(*at('丙')); n = len(items()); dock('複製'); got = items(); twins = [i for i in got if i.get('text') in ('丙', '丁')]; assert len(got) == n + 2 and len({i['group'] for i in twins}) == 2, twins
    dock('刪除整組'); assert len(items()) == n; page.locator('#topbar [aria-label="復原"]').tap(); assert len(items()) == n + 2; page.locator('#topbar [aria-label="復原"]').tap(); assert len(items()) == n
    tap(*at('丙')); dock('解散'); assert all('group' not in find(t) for t in '丙丁'); mode('home'); tap(*at('丙')); expect(page.locator('#dock [aria-label="編輯"]')).to_be_visible(); dock('完成')
    print('PASS: leave, dissolve, duplicate and delete a group, each one undo step')

    # 5. 那一組滑出畫面後再新增＝新的一組；手寫一次在對齊時當成一個東西
    page.wait_for_timeout(650); blank(); main.tap(); page.keyboard.type('己'); dock('完成'); page.wait_for_timeout(650)
    for _ in range(3): drag(345, 90, 0, 480)
    main.tap(); page.keyboard.type('庚'); dock('完成'); assert find('己')['group'] != find('庚')['group']
    print('PASS: a group that is out of sight is not added to')
    context.close()

    # 接連新增很多張：鍵盤上方滿了、整個畫面都滿了也不會疊在一起
    context = browser.new_context(viewport={'width': 360, 'height': 660}, is_mobile=True, has_touch=True); page = context.new_page(); page.set_default_timeout(8000); page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE); ready(); page.evaluate(EMPTY); page.reload(); ready(); cdp = context.new_cdp_session(page)
    for k in range(9): page.locator('.dock-add').tap(); mode('type'); page.keyboard.type(f'第{k}張\\n兩行'); page.wait_for_timeout(450); r = page.locator('.sel-box').bounding_box(); top, low = page.locator('#viewport').bounding_box(), page.locator('#dock').bounding_box(); assert r['y'] + r['height'] > top['y'] and r['y'] < low['y'], (k, r); dock('完成'); mode('home')
    B = [n.bounding_box() for n in page.locator('.text-item').all()]; assert len(B) == 9 and not [(p, q) for i, p in enumerate(B) for q in B[i + 1:] if p['x'] < q['x'] + q['width'] and q['x'] < p['x'] + p['width'] and p['y'] < q['y'] + q['height'] and q['y'] < p['y'] + p['height']], B
    assert len({i['group'] for i in items()}) == 1; context.close()
    print('PASS: many things in a row never cover each other')

    # 6. 電腦版：點一下選整組並可拖動，再點一下只選一個；右鍵可以解散、群組；不會自動成一組
    page = browser.new_page(viewport={'width': 1200, 'height': 800}); page.on('pageerror', lambda e: errors.append(str(e))); page.set_default_timeout(8000); page.goto(BASE); ready()
    page.evaluate("""async()=>{const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));await db.put('docs',{pageId:n.lastPage,view:{x:0,y:0,s:1},items:['A','B','C'].map((text,i)=>({id:text,type:'text',x:200+i*160,y:300,size:18,text,...(i<2&&{group:'g1'})}))})}"""); page.reload(); ready()
    A, B, C = (page.locator(f'[data-id={k}]') for k in 'ABC'); selected = lambda: page.locator('.sel-box').bounding_box()['width']
    A.click(); assert selected() > 150; page.wait_for_timeout(500); A.click(); assert selected() < 80; page.wait_for_timeout(500); page.mouse.click(700, 600)
    A.click(button='right'); page.locator('#menu button', has_text='解散這一組').click(); assert all('group' not in i for i in items())
    A.click(); page.keyboard.down('Shift'); C.click(); page.keyboard.up('Shift')
    page.evaluate("()=>0"); C.click(button='right'); page.locator('#menu button', has_text='群組').click(); g = {i['id']: i.get('group') for i in items()}; assert g['A'] and g['A'] == g['C'] and not g['B'], g
    page.locator('.tool[data-tool=text]').click(); page.mouse.click(300, 600); page.keyboard.type('D'); page.locator('.tool[data-tool=select]').click(); assert 'group' not in next(i for i in items() if i.get('text') == 'D')
    print('PASS: groups work on the desktop too, and nothing groups by itself there')
    assert not errors, errors
    browser.close()
print('group smoke ok')
