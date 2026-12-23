"""The phone layout: dock, sheets, sticky notes that line up by themselves, tidy, press-and-hold to drag, two-finger tap to undo.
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
    def dock(label): page.locator(f'#dock [aria-label="{label}"]').tap()
    def mode(name): expect(page.locator('#dock')).to_have_attribute('data-mode', name)
    def items(): return page.evaluate(ITEMS)
    def cards(): return [i for i in items() if i.get('card')]
    def close_sheet(): page.locator('#sheet-scrim').tap(position={'x': 200, 'y': 40}); expect(page.locator('#sheet')).to_be_hidden()
    def note(text): dock('新增便條'); mode('type'); page.keyboard.type(text); dock('完成'); mode('home')
    def center(i): b = page.locator('.text-item.card').nth(i).bounding_box(); return b['x'] + b['width'] / 2, b['y'] + b['height'] / 2

    page.goto(BASE); expect(page.locator('#page-title')).to_have_value('歡迎使用'); mode('home')
    page.locator('#sb-toggle').tap(); page.wait_for_timeout(250); page.locator('#add-root').tap(); page.locator('#page-title').press('Enter'); expect(page.locator('.text-item')).to_have_count(0); page.wait_for_timeout(350)

    # 1. 版面：電腦版工具列不見了，底部每顆按鈕都夠大、都在畫面裡、沒有橫向捲動
    expect(page.locator('#toolbar')).to_be_hidden(); expect(page.locator('#export-button')).to_be_hidden()
    def fits():
        for b in page.locator('#dock button').all():
            r = b.bounding_box(); assert r['width'] >= 44 and r['height'] >= 38 and r['x'] >= 0 and r['x'] + r['width'] <= 390, (b.get_attribute('aria-label'), r)
    fits()
    print('PASS: the dock replaces the desktop toolbar and every button is within reach')

    # 2. 新便條直接出現在畫面中央，畫布一點都不動；中央有東西就放旁邊的空位，不會疊在一起；沒打字就離開不留空便條
    world = "document.querySelector('.world').style.transform"
    watch = "()=>{window.__moves=[];new MutationObserver(()=>__moves.push(document.querySelector('.world').style.transform)).observe(document.querySelector('.world'),{attributes:true,attributeFilter:['style']})}"; page.evaluate(watch)
    start = page.evaluate(world)
    def still(): moves = page.evaluate("__moves"); assert page.evaluate(world) == start and all(m == start for m in moves), (start, moves)
    dock('新增便條'); page.wait_for_timeout(500); b = page.locator('.text-item.card').first.bounding_box(); area = page.locator('#viewport').bounding_box()
    assert abs(b['x'] + b['width'] / 2 - 195) < 6 and abs(b['y'] + 26 - (area['y'] + (area['height'] - 90) / 2)) < 12, (b, area); still(); page.keyboard.type('一\n二\n三'); dock('完成')
    for text in ('短的', '再一張', '第四張'): note(text)
    dock('新增便條'); mode('type'); dock('完成'); mode('home'); still()
    def apart(least=15):
        B = [n.bounding_box() for n in page.locator('.text-item').all()]
        bad = [(p, q) for i, p in enumerate(B) for q in B[i + 1:] if p['x'] < q['x'] + q['width'] and q['x'] < p['x'] + p['width'] and p['y'] < q['y'] + q['height'] + least and q['y'] < p['y'] + p['height'] + least]
        assert not bad, bad; assert all(b['x'] >= 0 and b['x'] + b['width'] <= 390 for b in B), B
    assert len(cards()) == 4; apart(); dock('整理'); still(); apart()
    got = cards(); xs = sorted({c['x'] for c in got}); assert {c['w'] for c in got} == {168} and len(xs) == 2 and xs[1] - xs[0] == 184 and all(c['x'] % 8 == 0 and c['y'] % 8 == 0 for c in got), got
    print('PASS: new notes appear in the middle without moving the canvas; tidy makes two even columns')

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
    assert not overlap(), overlap(); assert cards() != placed; dock('復原'); assert cards() == placed
    print('PASS: tap to select, tap again to edit; colour, width and to-do from the dock')

    # 6. 整理：弄亂之後排回兩欄；畫在便條上的筆跡跟著走，別的東西不動也不會被蓋住；一次復原
    page.evaluate("""async()=>{const {db}=await import('./js/db.js');const n=await db.get('notebooks',sessionStorage.getItem('notebook'));const T=(id,x,y,w,o={})=>({id,type:'text',card:true,x,y,w,size:16,fill:'#fff3b0',text:id,...o});
      const S=(id,x,y)=>({id,type:'stroke',tool:'pen',color:'#dc2626',width:3,pts:[[x,y],[x+20,y+6]]});
      await db.put('docs',{pageId:n.lastPage,view:{x:20,y:20,s:1},items:[T('a',3,5,171),T('b',201,31,150),T('c',37,97,90),T('d',190,140,168),T('e',11,215,340),S('on-b',240,45),S('free',10,330),{id:'plain',type:'text',x:200,y:300,size:16,text:'一般文字'}]})}""")
    page.reload(); page.wait_for_selector('.text-item.card'); mode('home'); before = {i['id']: i for i in items()}
    dock('整理'); expect(page.locator('#toast')).to_contain_text('整理了 5 張便條'); after = {i['id']: i for i in items()}
    notes = [after[k] for k in 'abcde']; assert {n['w'] for n in notes} == {168, 352} and after['e']['w'] == 352 and all(n['x'] % 8 == 0 and n['y'] % 8 == 0 for n in notes), notes
    assert after['a']['y'] == after['b']['y'] and after['b']['x'] - after['a']['x'] == 184, notes
    assert after['on-b']['pts'][0][0] - before['on-b']['pts'][0][0] == after['b']['x'] - before['b']['x'], 'ink on a note moves with it'
    assert after['free'] == before['free'] and after['plain'] == before['plain']
    B = {k: page.locator(f'[data-id="{k}"]').bounding_box() for k in ('a', 'b', 'c', 'd', 'e', 'plain', 'free')}
    hit = [(p, q) for p in B for q in B if p < q and B[p]['x'] < B[q]['x'] + B[q]['width'] and B[q]['x'] < B[p]['x'] + B[p]['width'] and B[p]['y'] < B[q]['y'] + B[q]['height'] and B[q]['y'] < B[p]['y'] + B[p]['height']]
    assert not hit, (hit, B)
    dock('整理'); expect(page.locator('#toast')).to_contain_text('已經很整齊'); dock('復原'); assert {i['id']: i for i in items()} == before
    print('PASS: tidy lines notes up around everything else, and one undo puts them back')

    # 6b. 沒有底色的文字框：自己找空位、不超出畫面；選到可以改字色、變便條；沒打字不留空的
    page.locator('#sb-toggle').tap(); page.wait_for_timeout(250); page.locator('#add-root').tap(); page.locator('#page-title').press('Enter'); expect(page.locator('.text-item')).to_have_count(0); page.wait_for_timeout(350)
    page.wait_for_timeout(100); start = page.evaluate(world); page.evaluate(watch)
    dock('新增文字'); mode('type'); page.keyboard.type('一行很長很長的文字，長到一定會超過手機的寬度，所以要自己換行才看得到後面'); dock('完成'); mode('home'); note('便條')
    dock('新增文字'); dock('完成'); mode('home'); got = items(); assert len(got) == 2 and not got[0].get('card') and not got[0].get('fill') and got[1]['card'], got
    T, N = page.locator('.text-item').nth(0).bounding_box(), page.locator('.text-item').nth(1).bounding_box()
    assert T['x'] >= 0 and T['x'] + T['width'] <= 390 and T['height'] > 45 and abs(T['x'] + T['width'] / 2 - 195) < 6, (T, N); apart(8); still()
    page.locator('.text-item').nth(0).tap(); mode('pick'); fits(); dock('顏色'); expect(page.locator('#sheet .sheet-label').first).to_have_text('文字'); page.locator('#sheet .m-swatch').nth(2).tap(); close_sheet(); assert items()[0]['color'] == '#dc2626'
    dock('編輯'); page.keyboard.press('End'); page.keyboard.type('\n再一行\n再一行\n再一行'); dock('完成'); page.wait_for_timeout(100)
    apart(8)
    page.locator('.text-item').nth(0).tap(); dock('變便條'); assert items()[0]['card'] and items()[0]['w'] == 352; dock('完成'); mode('home'); fits()
    page.set_viewport_size({'width': 320, 'height': 640}); page.wait_for_timeout(100); r = page.locator('#dock').bounding_box(); assert r['x'] >= 0 and r['x'] + r['width'] <= 320, r; page.set_viewport_size({'width': 390, 'height': 844})
    print('PASS: plain text boxes line up like notes, and can become one')

    # 7. 手寫、更多、設定、選單都從下面出來
    dock('手寫'); mode('draw'); fits(); touch('touchStart', (60, 560)); [touch('touchMove', (60 + 12 * k, 560 + 4 * k)) for k in range(1, 9)]; touch('touchEnd'); assert sum(i['type'] == 'stroke' for i in items()) == 1
    dock('筆'); expect(page.locator('#sheet')).to_contain_text('粗細'); page.locator('#sheet .m-swatch').nth(1).tap(); close_sheet(); dock('完成'); mode('home')
    page.locator('.m-more').tap(); expect(page.locator('#sheet')).to_contain_text('搜尋'); expect(page.locator('#sheet')).not_to_contain_text('分享'); page.locator('#sheet .sheet-row', has_text='設定').tap()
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
