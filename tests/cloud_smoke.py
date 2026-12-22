"""Cloud notebooks, end to end: the real Worker and Durable Objects run in `wrangler dev` behind a fake Cloudflare Access
(tests/fake-access.mjs signs the same kind of JWT). Amy and Ben are members, Gus is a guest.
Run from the repository root: python tests/cloud_smoke.py   (SNAKE_BROWSER=webkit for Safari's engine, SNAKE_PORT to move the ports)"""
import base64, glob, json, os, re, shutil, struct, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request, zlib
from playwright.sync_api import sync_playwright, expect
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(os.environ.get('SNAKE_PORT', '8790')); ACCESS = PORT + 1; INSPECT = PORT + 2
BASE = f'http://127.0.0.1:{PORT}'; TEAM = f'http://127.0.0.1:{ACCESS}'
BROWSER = os.environ.get('SNAKE_BROWSER', 'chromium')
TMP = tempfile.mkdtemp(prefix='snake-cloud-')
AMY, BEN, GUS = 'amy@example.test', 'ben@example.test', 'gus@example.test'
STROKE = '.ink path:not(.remote-preview)'
expect.set_options(timeout=15000)

def token(**query): return urllib.request.urlopen(f'{TEAM}/token?' + urllib.parse.urlencode(query)).read().decode()
def api(path, email=AMY, method='GET', data=None, jwt=None):
    request = urllib.request.Request(BASE + '/api/' + path, method=method, data=None if data is None else json.dumps(data).encode(),
        headers={'Cookie': 'CF_Authorization=' + (jwt or token(email=email)), 'X-Requested-With': 'snake-note', 'Origin': BASE, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request) as r: return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e: return e.code, None

def allowed():
    """Emails the Worker last wrote to the guests' Access policy."""
    policy = json.loads(urllib.request.urlopen(TEAM + '/policy').read()); return policy and [i['email']['email'] for i in policy['include']]
def start():
    # 在副本裡打包與執行，同時跑好幾份測試不會互相蓋掉 dist/
    site = os.path.join(TMP, 'site')
    shutil.copytree(ROOT, site, ignore=shutil.ignore_patterns('node_modules', '.git', 'dist', '.wrangler', 'docs'))
    os.symlink(os.path.join(ROOT, 'node_modules'), os.path.join(site, 'node_modules'))
    log = open(os.path.join(TMP, 'wrangler.log'), 'w')
    procs = [subprocess.Popen(['node', 'tests/fake-access.mjs', str(ACCESS), 'test-aud'], cwd=ROOT)]
    values = {'ACCESS_TEAM': TEAM, 'ACCESS_AUD': 'test-aud', 'MEMBERS': f'{AMY}=Amy,{BEN}=Ben', 'BACKUP_ID': 'backup.access', 'GUEST_POLICY': 'acc/guests', 'GUEST_TOKEN': 'guest-token', 'GUEST_API': TEAM}
    procs.append(subprocess.Popen(['node', 'node_modules/wrangler/bin/wrangler.js', 'dev', '--port', str(PORT), '--ip', '127.0.0.1', '--inspector-port', str(INSPECT), '--local-upstream', f'127.0.0.1:{PORT}',
        '--persist-to', os.path.join(TMP, 'state'), '--show-interactive-dev-session=false', *[x for k, v in values.items() for x in ('--var', f'{k}:{v}')]], cwd=site, stdout=log, stderr=subprocess.STDOUT))
    for _ in range(120):
        try:
            if api('me')[0] == 200: return procs
        except Exception: pass
        time.sleep(0.25)
    stop(procs); raise RuntimeError('wrangler dev did not start: ' + open(log.name).read()[-2000:])
def stop(procs):
    for p in reversed(procs):
        p.terminate()
        try: p.wait(10)
        except subprocess.TimeoutExpired: p.kill()

errors, contexts = [], []
def person(browser, email, **options):
    # 每個人一個自己的使用者資料夾：WebKit 的無痕模式不能把圖片存進 IndexedDB
    ctx = browser.launch_persistent_context(tempfile.mkdtemp(dir=TMP), viewport={'width': 1300, 'height': 900}, **options); contexts.append(ctx)
    signin(ctx, email)
    ctx.add_init_script("{const N=window.WebSocket;window.__sockets=[];window.WebSocket=class extends N{constructor(...a){super(...a);window.__sockets.push(this)}}}")
    page = ctx.new_page(); watch(page, email); return page
def watch(page, who): page.on('pageerror', lambda e: errors.append(f'{who}: {e}'))
def signin(ctx, email, ttl=3600):
    ctx.add_cookies([{'name': 'CF_Authorization', 'value': token(email=email, ttl=ttl), 'url': BASE}])

def synced(page): expect(page.locator('#sync-button')).to_have_attribute('aria-label', '已同步')
def state(page, text): expect(page.locator('#sync-button')).to_have_attribute('aria-label', re.compile(text))
def toast(page, text): expect(page.locator('#toast')).to_contain_text(text)
def draw(page, x=300, y=300):
    page.locator('.tool[data-tool=pen]').click()
    box = page.locator('#viewport').bounding_box(); x0, y0 = box['x'] + x, box['y'] + y
    page.mouse.move(x0, y0); page.mouse.down(); page.mouse.move(x0 + 80, y0 + 40, steps=6); page.mouse.up()
def strokes(page, n): expect(page.locator(STROKE)).to_have_count(n)
def library(page):
    if page.locator('#library-pane').is_hidden(): page.locator('#nb-button').click()
def book(page, name): library(page); return page.locator('#library .lib-row', has=page.locator('.lib-name', has_text=re.compile('^' + re.escape(name) + '$')))
def menu(page, row, label): row.hover(); row.locator('[data-act=more]').click(); page.locator('#menu button', has_text=label).first.click()
def row(page, title): return page.locator('#tree .row', has=page.locator('.pg-title', has_text=re.compile('^' + re.escape(title) + '$')))
def add_page(page, title):
    page.locator('#add-root').click(); expect(page.locator('#page-title')).to_have_value('')
    page.locator('#page-title').fill(title); page.locator('#page-title').press('Enter')
def offline(page):
    page.context.set_offline(True); page.evaluate("window.__sockets.forEach(s => s.close())"); state(page, '離線')
def online(page): page.context.set_offline(False); page.evaluate("window.dispatchEvent(new Event('online'))")
def until(page, script, timeout=15):
    """Poll an async expression. wait_for_function() would accept the pending promise itself as true."""
    end = time.time() + timeout
    while time.time() < end:
        if page.evaluate(script): return
        page.wait_for_timeout(100)
    raise AssertionError('timed out: ' + script[:120])
def close_dialog(page): page.locator('#share-close').click()
def ok(text): print(f'PASS: {text}', flush=True)

def png(n=40):
    chunk = lambda kind, data: struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', n, n, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress((b'\0' + b'\x33\x66\xcc' * n) * n)) + chunk(b'IEND', b'')

def main(pw):
    browser = getattr(pw, BROWSER)

    # 1. 沒登入拿不到任何東西；Amy 第一次打開，教學筆記本直接放上雲端
    assert api('notebooks', jwt='x.y.z')[0] == 401
    a = person(browser, AMY); a.goto(BASE); expect(a.locator('#page-title')).to_have_value('歡迎使用')
    synced(a); expect(a.locator('#account')).to_contain_text(AMY)
    expect(a.locator('.text-item').first).to_contain_text('歡迎'); expect(a.locator('#tree .row')).to_have_count(5)
    ok('the first notebook goes to the cloud with its pages and content')

    # 2. Ben 不用邀請就看得到，打開後內容一樣
    b = person(browser, BEN); b.goto(BASE); synced(b)
    expect(b.locator('#page-title')).to_have_value('歡迎使用'); expect(b.locator('.text-item').first).to_contain_text('歡迎')
    expect(b.locator('#tree .row')).to_have_count(5); library(b); expect(b.locator('#library .lib-row')).to_have_count(1); b.locator('#lib-back').click()
    ok('the other member sees and opens it without an invitation')

    # 3. 同時畫、游標、在線名單、只復原自己的
    draw(a, 300, 500); strokes(b, 1); draw(b, 500, 500); strokes(a, 2); strokes(b, 2)
    box = b.locator('#viewport').bounding_box()
    b.mouse.move(box['x'] + 700, box['y'] + 300); b.mouse.move(box['x'] + 720, box['y'] + 320, steps=3)
    expect(a.locator('.peer-cursor')).to_contain_text('Ben'); expect(b.locator('.peer-cursor', has_text='Ben')).to_have_count(0)
    expect(a.locator('#collab-presence .presence-dot')).to_have_count(1); expect(a.locator('#tree .row.active .pg-peer')).to_have_count(1)
    a.locator('#btn-undo').click(); strokes(a, 1); strokes(b, 1)
    a.locator('#btn-redo').click(); strokes(b, 2)
    ok('strokes, cursors and presence are live; undo only touches your own')

    # 4. 頁面樹：新增、改名、移動、刪除都會到另一邊；換頁後游標不會留在原來那頁
    add_page(a, '採購'); expect(row(b, '採購')).to_have_count(1); draw(a, 300, 300); synced(a)
    expect(a.locator('.peer-cursor')).to_have_count(0)
    expect(row(b, '採購').locator('.pg-peer')).to_have_count(1)
    b.locator('#page-title').fill('歡迎'); expect(row(a, '歡迎')).to_have_count(1)
    b.once('dialog', lambda d: d.accept()); menu(b, row(b, '會議記錄'), '刪除'); expect(row(a, '會議記錄')).to_have_count(0)
    ok('the page tree stays the same on both sides')

    # 5. 圖片，以及沒打開過的頁面也已經在這台
    a.locator('#file-image, input[type=file][accept*=image]').first.set_input_files({'name': 'a.png', 'mimeType': 'image/png', 'buffer': png()})
    expect(a.locator('#viewport .img-item')).to_have_count(1); synced(a)
    until(b, """async()=>{const {db}=await import('./js/db.js');for(const d of await db.getAll('docs')){const i=d.items.find(i=>i.type==='image');if(i)return !!(await db.get('blobs',i.blobId))}return false}""")
    ok('images and pages you have not opened are downloaded too')

    # 6. 斷線：看得到、畫得了、能加頁；重新整理也打得開（離線外殼）；同時 Amy 也在改，連回來兩邊都在
    synced(b)
    if BROWSER == 'chromium':  # Playwright 的 WebKit 離線時不會走 service worker
        until(b, "async()=>{const r=await navigator.serviceWorker.getRegistration();return r?.active?.state==='activated'&&(await caches.keys()).length>0}")
        b.context.set_offline(True); b.reload(); expect(b.locator('#page-title')).to_have_value('歡迎'); state(b, '離線')
    else: offline(b)
    row(b, '採購').click(); strokes(b, 1); expect(b.locator('#viewport img')).to_have_count(1)
    assert b.locator('#viewport img').evaluate("async i => { await i.decode().catch(() => {}); return i.naturalWidth }") > 0
    draw(b, 500, 400); strokes(b, 2); add_page(b, '離線加的'); draw(b, 200, 200); state(b, '離線，有變更還沒送出')
    draw(a, 300, 600); strokes(a, 2); add_page(a, 'Amy 加的'); synced(a); row(a, '採購').click()
    if BROWSER == 'chromium':
        b.reload(); expect(row(b, '離線加的')).to_have_count(1); state(b, '離線，有變更還沒送出')
    online(b); synced(b)
    expect(row(a, '離線加的')).to_have_count(1); expect(row(b, 'Amy 加的')).to_have_count(1); strokes(a, 3)
    row(b, '採購').click(); strokes(b, 3); row(a, '離線加的').click(); strokes(a, 1)
    ok('offline edits survive a reload and merge with what others did meanwhile')

    # 7. 離線改完就換到別本筆記本：連上後照樣補送
    offline(b); draw(b, 600, 300); strokes(b, 4)
    b.locator('#nb-button').click(); b.locator('#lib-new').click(); b.locator('#new-name').fill('只在 Ben'); b.locator('#new-where input[value=local]').check()
    b.locator('#new-dialog button[type=submit]').click(); expect(b.locator('#nb-name')).to_have_text('只在 Ben')
    row(a, '採購').click(); online(b); strokes(a, 4)
    ok('changes left in a notebook you switched away from are still sent')

    # 8. 分享：客人只看得到分享給他的那本，唯讀不能改；改成可編輯、停止分享馬上生效
    library(a); a.locator('#lib-new').click(); a.locator('#new-name').fill('秘密'); a.locator('#new-dialog button[type=submit]').click()
    expect(a.locator('#nb-name')).to_have_text('秘密'); synced(a)
    g = person(browser, GUS); g.goto(BASE); library(g); expect(g.locator('#library')).to_contain_text('沒有筆記本')
    book(a, '我的筆記').click(); expect(a.locator('#nb-name')).to_have_text('我的筆記'); synced(a); row(a, '採購').click()
    a.locator('#share-button').click(); dialog = a.locator('#share-dialog'); expect(dialog).to_contain_text('沒有分享給其他人')
    dialog.locator('input[type=email]').fill(GUS); dialog.locator('.share-invite select').first.select_option('viewer'); dialog.locator('.share-invite button').click()
    expect(dialog.locator('.share-person')).to_contain_text(GUS); expect(dialog.locator('.share-person')).to_contain_text('到期'); assert allowed() == [GUS], allowed(); expect(dialog.locator('.share-qr svg')).to_have_count(1)
    link = dialog.locator('.share-url').inner_text(); a.screenshot(path=os.path.join(TMP, 'share.png'))
    g.goto(link); expect(g.locator('#nb-name')).to_have_text('我的筆記'); expect(g.locator('#page-title')).to_have_value('採購'); strokes(g, 4)
    assert g.url == BASE + '/', g.url
    expect(g.locator('#add-root')).to_be_hidden(); expect(g.locator('#page-title')).to_have_attribute('readonly', '')
    draw(g, 200, 600); g.wait_for_timeout(500); strokes(g, 4); strokes(a, 4)
    library(g); expect(g.locator('#library')).not_to_contain_text('秘密')
    secret = next(n['id'] for n in api('notebooks')[1] if n['name'] == '秘密'); shared = next(n['id'] for n in api('notebooks')[1] if n['name'] == '我的筆記')
    assert api(f'notebooks/{secret}/sync', GUS)[0] == 404 and api(f'notebooks/{shared}/sync', GUS)[0] == 200
    assert [n['name'] for n in api('notebooks', GUS)[1]] == ['我的筆記']
    dialog.locator('.share-person select').select_option('editor'); expect(g.locator('#page-title')).not_to_have_attribute('readonly', '')
    g.locator('#lib-back').click(); draw(g, 200, 600); strokes(a, 5)
    dialog.locator('.share-person button', has_text='移除').click(); expect(dialog).to_contain_text('沒有分享給其他人'); state(g, '沒有權限')
    draw(a, 700, 600) if not dialog.is_visible() else (close_dialog(a), draw(a, 700, 600)); strokes(a, 6); g.wait_for_timeout(800); strokes(g, 5)
    assert api(f'notebooks/{shared}/sync', GUS)[0] == 404 and allowed() == ['nobody@example.com'], allowed()
    # 期限到了自動失效：連著的人馬上斷、登入名單拿掉；登入名單更新失敗時看得到
    assert api(f'notebooks/{shared}/guests', method='PUT', data={'email': GUS, 'role': 'editor', 'days': 6 / 86400})[0] == 200 and allowed() == [GUS]
    g.goto(link); synced(g); state(g, '沒有權限'); assert api(f'notebooks/{shared}/sync', GUS)[0] == 404
    until(g, "async()=>true"); end = time.time() + 10
    while allowed() == [GUS] and time.time() < end: time.sleep(0.2)
    assert allowed() == ['nobody@example.com'], allowed(); assert api(f'notebooks/{shared}/guests')[1]['guests'] == []
    urllib.request.urlopen(TEAM + '/break?on=1'); status, data = api(f'notebooks/{shared}/guests', method='PUT', data={'email': GUS, 'role': 'viewer', 'days': 1}); assert data['list'] == {'auto': True, 'ok': False}, data
    urllib.request.urlopen(TEAM + '/break?on=0'); status, data = api(f'notebooks/{shared}/guests', method='DELETE', data={'email': GUS}); assert data['list']['ok'] and allowed() == ['nobody@example.com']
    ok('guests only see what is shared with them, and changes to a share apply at once')

    # 9. 改名、刪除與還原
    a.once('dialog', lambda d: d.accept('家裡')); menu(a, book(a, '我的筆記'), '重新命名'); expect(a.locator('#nb-name')).to_have_text('家裡')
    b.evaluate("window.dispatchEvent(new Event('online'))")  # 清單平常每 30 秒更新，這裡不等
    expect(book(b, '家裡')).to_have_count(1); book(b, '家裡').click(); synced(b); row(b, '採購').click(); strokes(b, 6)
    a.once('dialog', lambda d: d.accept()); menu(a, book(a, '秘密'), '從雲端刪除'); toast(a, '已移到垃圾桶'); expect(book(a, '秘密')).to_have_count(0)
    assert api(f'notebooks/{secret}/sync')[0] == 404
    a.locator('#account .acct-btn').click(); a.locator('#menu button', has_text='垃圾桶').click(); a.locator('#share-dialog button', has_text='還原').click()
    expect(a.locator('#share-dialog')).to_contain_text('沒有筆記本'); close_dialog(a); expect(book(a, '秘密')).to_have_count(1)
    ok('renaming, deleting and restoring')

    # 10. 登入過期：照樣能寫，按「重新登入」回來後補送
    b.context.clear_cookies(); b.evaluate("window.__sockets.forEach(s => s.close())"); state(b, '登入已過期')
    draw(b, 200, 700); strokes(b, 7); a.wait_for_timeout(500); book(a, '家裡').click(); row(a, '採購').click(); strokes(a, 6)
    signin(b.context, BEN); b.locator('#sync-button').click(); b.locator('#sync-cloud button', has_text='重新登入').click()
    synced(b); strokes(b, 7); strokes(a, 7)
    ok('an expired sign-in keeps your edits and sends them after signing in again')

    # 11. 很大的一頁（走 HTTP）與很多頁：重新下載到新裝置，內容一致
    big = a.evaluate("""async()=>{const {db}=await import('./js/db.js');const {packNotebook}=await import('./js/notebook-core.js');const pages=[],docs=[];
      for(let p=0;p<60;p++){pages.push({id:'pg'+p,parentId:p?'pg0':null,title:'第'+p+'頁',order:p,created:1});
        const n=p?3:400;docs.push({pageId:'pg'+p,view:{x:0,y:0,s:1},items:Array.from({length:n},(_,i)=>({id:'s'+i,type:'stroke',tool:'pen',color:'#112233',width:2,pts:Array.from({length:200},(_,k)=>[k*1.37+i,Math.round(Math.sin(k/9+i)*5000)/100])}))})}
      const z=await packNotebook({name:'大本',pages,docs,blobs:new Map()});return btoa(Array.from(new Uint8Array(await z.arrayBuffer()),c=>String.fromCharCode(c)).join(''))}""")
    a.locator('#nb-import').set_input_files({'name': '大本.zip', 'mimeType': 'application/zip', 'buffer': base64.b64decode(big)})
    expect(a.locator('#nb-name')).to_have_text('大本'); expect(a.locator('#sync-text')).to_have_text('只在這台'); a.locator('#sync-button').click(); a.locator('#sync-cloud button', has_text='放上雲端').click()
    expect(a.locator('#sync-button')).to_have_attribute('aria-label', '已同步', timeout=60000)
    c = person(browser, BEN); c.goto(BASE); synced(c); library(c); c.locator('#library .lib-row[data-cloud]', has_text='大本').click()
    expect(c.locator('#nb-name')).to_have_text('大本', timeout=60000); strokes(c, 400); expect(c.locator('#tree .row')).to_have_count(60)
    draw(c, 300, 300); strokes(a, 401)
    ok('a large notebook uploads, downloads to a new device and stays live')

    # 11b. 圖片從一本貼到另一本後，把原本那本放上雲端：另一本的圖還在
    kept = a.evaluate("""async()=>{const {db,newNotebook,addNotebook}=await import('./js/db.js');const blob=new Blob([new Uint8Array(9)],{type:'image/png'});
      for(const n of ['x1','x2'])await addNotebook(newNotebook(n,n),{pages:[{id:n+'p',parentId:null,title:'',order:0,open:true,created:1}],docs:[{pageId:n+'p',view:{x:0,y:0,s:1},items:[{id:'i',type:'image',blobId:'both',x:0,y:0,w:9,h:9}]}],blobs:new Map([['both',blob]])});return 1}""")
    book(a, 'x1').click(); expect(a.locator('#nb-name')).to_have_text('x1'); a.locator('#sync-button').click(); a.locator('#sync-cloud button', has_text='放上雲端').click(); synced(a)
    assert a.evaluate("async()=>{const {db}=await import('./js/db.js');return !!(await db.get('blobs','both'))}"), 'an image another notebook still uses must stay'
    api('notebooks/' + next(n['id'] for n in api('notebooks')[1] if n['name'] == 'x1'), method='DELETE')
    ok('moving a notebook to the cloud keeps images other notebooks share')

    # 12. 備份：只有備份用的 token 讀得到；存出來的 zip 可以匯入
    env = {**os.environ, 'SNAKE_URL': BASE, 'CF_ACCESS_CLIENT_ID': 'x', 'CF_ACCESS_CLIENT_SECRET': 'y', 'SNAKE_TEST_COOKIE': 'CF_Authorization=' + token(service='backup.access')}
    folder = os.path.join(TMP, 'backup')
    run = subprocess.run(['node', 'scripts/backup.mjs', folder], cwd=ROOT, env=env, capture_output=True, text=True); assert run.returncode == 0, run.stderr
    zips = glob.glob(folder + '/*/*.zip'); assert len(zips) == 3, zips
    again = subprocess.run(['node', 'scripts/backup.mjs', folder], cwd=ROOT, env=env, capture_output=True, text=True); assert again.returncode == 0 and not again.stdout, again.stdout
    refused = subprocess.run(['node', 'scripts/backup.mjs', folder], cwd=ROOT, env={**env, 'SNAKE_TEST_COOKIE': 'CF_Authorization=' + token(email=AMY)}, capture_output=True, text=True); assert refused.returncode
    c.locator('#nb-import').set_input_files(next(z for z in zips if '家裡' in z))
    expect(c.locator('#sync-text')).to_have_text('只在這台'); row(c, '採購').click(); strokes(c, 7); expect(c.locator('#viewport img')).to_have_count(1)
    ok('backups are complete, incremental and can be imported')

    # 12b. 雲端版從 Google Drive 匯入舊筆記：只讀，匯入後直接在雲端；畫面上沒有「存到 Drive」
    # 在網頁裡直接換掉 Google 的程式與 fetch：WebKit 有 service worker 時，Playwright 的 route 攔不到
    old = base64.b64encode(open(next(z for z in zips if '家裡' in z), 'rb').read()).decode()
    c.evaluate("""old => { window.__calls = []; const real = window.fetch;
      window.google = { accounts: { oauth2: { initTokenClient: o => ({ requestAccessToken() { o.callback({ access_token: 't', expires_in: 3600, scope: o.scope }); } }) } } };
      const file = { id: 'f1', name: 'Drive 上的.zip', modifiedTime: '2026-10-13T00:00:00Z', size: '100', appProperties: { app: 'snake-note-notebook-v1', kind: 'page' } };
      window.fetch = (url, options) => { if (!String(url).startsWith('https://www.googleapis.com/')) return real(url, options);
        window.__calls.push(options?.method ?? 'GET'); url = String(url);
        if (url.includes('alt=media')) return Promise.resolve(new Response(Uint8Array.from(atob(old), x => x.charCodeAt(0))));
        return Promise.resolve(Response.json(url.includes('/about') ? { user: { permissionId: 'p', emailAddress: 'old@example.test' } } : url.includes('/files?') ? { files: [file] } : file)); }; }""", old)
    library(c); c.locator('#library .lib-drive').click(); c.locator('#drive-body button', has_text='連線 Google').click()
    line = c.locator('#drive-body .share-person'); expect(line).to_contain_text('共用過的單頁'); line.locator('button').click(); expect(line.locator('button')).to_have_text('已匯入')
    c.locator('#drive-close').click(); book(c, 'Drive 上的').click(); synced(c); expect(c.locator('#sync-drive')).to_be_hidden()
    calls = c.evaluate('window.__calls'); assert calls and set(calls) == {'GET'}, calls
    ok('old notebooks can be imported from Google Drive without touching it')

    # 13. 手機寬度截圖
    m = person(browser, BEN, is_mobile=True, has_touch=True) if BROWSER == 'chromium' else person(browser, BEN)
    m.set_viewport_size({'width': 390, 'height': 800}); m.goto(link); expect(m.locator('#nb-name')).to_have_text('家裡'); synced(m)
    m.screenshot(path=os.path.join(TMP, 'phone.png')); m.locator('#sb-toggle').click(); m.locator('#nb-button').click(); m.wait_for_timeout(400); m.screenshot(path=os.path.join(TMP, 'phone-list.png'))
    library(a); a.wait_for_timeout(300); a.screenshot(path=os.path.join(TMP, 'desktop.png'))
    assert not errors, errors
    for ctx in contexts: ctx.close()

if __name__ == '__main__':
    procs = start()
    try:
        with sync_playwright() as pw: main(pw)
        log = open(os.path.join(TMP, 'wrangler.log')).read()
        assert 'Uncaught' not in log and 'Error:' not in log, log[-3000:]
        print('cloud smoke ok', TMP)
    except BaseException:
        print('page errors:', errors, '\nartifacts:', TMP); raise
    finally: stop(procs)
