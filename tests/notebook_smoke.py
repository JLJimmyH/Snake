"""Notebooks that only live in this browser: create, rename, switch, delete, zip export/import, and opening what older versions of the site left behind.
Serve the repository root and set NOTE_TEST_ORIGIN. Google Drive is in drive_smoke.py, cloud notebooks in cloud_smoke.py."""
import json, os, re
from playwright.sync_api import sync_playwright, expect
BASE = os.environ.get('NOTE_TEST_ORIGIN', 'http://127.0.0.1:8040')
STROKE = '.ink path'

def lib(page):
    if page.locator('#library-pane').is_hidden(): page.locator('#nb-button').click()
def book(page, name):
    lib(page); return page.locator('#library .lib-row[data-notebook]').filter(has=page.locator('.lib-name', has_text=re.compile('^' + re.escape(name) + '$')))
def menu(page, name, label):
    row = book(page, name); row.hover(); row.locator('[data-act=more]').click(); page.locator('#menu button', has_text=label).first.click()
def toast(page, text): expect(page.locator('#toast')).to_contain_text(text)
def draw(page, dy=0):
    page.locator('.tool[data-tool=pen]').click()
    box = page.locator('#viewport').bounding_box(); x, y = box['x'] + 300, box['y'] + 500 + dy
    page.mouse.move(x, y); page.mouse.down(); page.mouse.move(x + 80, y + 40, steps=5); page.mouse.up()
    expect(page.locator('#save-state')).to_have_text('已儲存')

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path='/usr/bin/chromium', args=['--no-sandbox'])
    context = browser.new_context(viewport={'width': 1400, 'height': 1000}, accept_downloads=True)
    context.add_init_script('delete window.showSaveFilePicker;delete window.showOpenFilePicker')  # 沒有檔案存取功能的瀏覽器（手機、Safari）
    page = context.new_page(); errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE + '/'); expect(page.locator('#page-title')).to_have_value('歡迎使用')

    # 1. 純靜態網站：沒有雲端的選項
    expect(page.locator('#sync-text')).to_have_text('只在這台'); expect(page.locator('#share-button')).to_be_hidden(); expect(page.locator('#account')).to_be_hidden()
    lib(page); page.locator('#lib-new').click(); expect(page.locator('#new-where')).to_be_hidden()
    page.locator('#new-name').fill('第二本'); page.locator('#new-dialog button[type=submit]').click(); expect(page.locator('#nb-name')).to_have_text('第二本')
    draw(page); page.once('dialog', lambda d: d.accept('改過名')); menu(page, '第二本', '重新命名'); expect(page.locator('#nb-name')).to_have_text('改過名')
    book(page, '我的筆記').click(); expect(page.locator('#page-title')).to_have_value('歡迎使用')
    page.reload(); expect(page.locator('#nb-name')).to_have_text('我的筆記'); book(page, '改過名').click(); expect(page.locator(STROKE)).to_have_count(1)
    print('PASS: create, rename and switch notebooks')

    # 2. 下載 zip 再匯入：內容一樣、是獨立的一本；刪除要確認
    with page.expect_download() as got: menu(page, '改過名', '下載 zip')
    path = got.value.path(); assert got.value.suggested_filename == '改過名.zip'
    page.locator('#nb-import').set_input_files({'name': '備份.zip', 'mimeType': 'application/zip', 'buffer': open(path, 'rb').read()})
    toast(page, '已匯入「備份」'); expect(page.locator('#nb-name')).to_have_text('備份'); expect(page.locator(STROKE)).to_have_count(1)
    draw(page, 80); expect(page.locator(STROKE)).to_have_count(2); book(page, '改過名').click(); expect(page.locator(STROKE)).to_have_count(1)
    asked = []; page.once('dialog', lambda d: (asked.append(d.message), d.dismiss())); menu(page, '備份', '刪除筆記本'); page.wait_for_timeout(300)
    assert '找不回來' in asked[0]; expect(book(page, '備份')).to_have_count(1)
    page.once('dialog', lambda d: d.accept()); menu(page, '備份', '刪除筆記本'); toast(page, '已刪除「備份」'); expect(book(page, '備份')).to_have_count(0)
    page.locator('#nb-import').set_input_files({'name': 'x.zip', 'mimeType': 'application/zip', 'buffer': b'nope'}); toast(page, '不是有效的 zip')
    print('PASS: zip export and import; deleting asks first')

    # 3. 舊版網站留下的筆記本（連著 Drive、有共用頁）：打得開、內容都在
    page.evaluate("""async()=>{const {db,addNotebook}=await import('./js/db.js');
      const nb={id:'old',name:'舊版的',created:1,lastPage:'op2',changes:7,savedChanges:5,fileIds:{op1:'zz'},drive:{accountId:'a',email:'a@b.c',fileId:'f9',revision:'r',base:{name:'x',pages:{}},at:1}};
      await addNotebook(nb,{pages:[{id:'op1',parentId:null,title:'一',order:0,open:true,created:1},{id:'op2',parentId:'op1',title:'共用過的',order:0,open:true,created:1,shared:'DRIVEFILE'}],
        docs:[{pageId:'op2',view:{x:40,y:40,s:1},items:[{id:'t',type:'text',x:0,y:0,size:20,text:'舊內容'}]}],blobs:new Map()});
      await db.put('meta',{update:'AAA=',dirty:true},'live:DRIVEFILE')}""")
    page.reload(); book(page, '舊版的').click(); expect(page.locator('#page-title')).to_have_value('共用過的'); expect(page.locator('.text-item')).to_contain_text('舊內容')
    expect(page.locator('#sync-text')).to_have_text('未儲存')
    with page.expect_download() as got: menu(page, '舊版的', '下載 zip')
    assert os.path.getsize(got.value.path()) > 200
    print('PASS: notebooks from older versions open with everything in them')
    assert not errors, errors
    browser.close()
print('notebook smoke ok')
