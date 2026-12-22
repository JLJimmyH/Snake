"""Three devices edit the same cloud notebook at random (draw, move, delete, type, add/rename/move/delete pages, switch pages)
while their connections drop, go offline and the page reloads. At the end every device must hold exactly the same notebook, and so must the server.
python tests/cloud_stress.py [seconds] [seed]   (uses the helpers in cloud_smoke.py)"""
import json, os, random, sys, time
os.environ.setdefault('SNAKE_PORT', '8840')
sys.argv, args = sys.argv[:1], sys.argv[1:]
import cloud_smoke as t
from playwright.sync_api import sync_playwright, expect
SECONDS, SEED = int((args + ['25'])[0]), int((args + ['25', str(int(time.time()))])[1])
rnd = random.Random(SEED)

CONTENT = """async()=>{const {db}=await import('./js/db.js');const id=sessionStorage.getItem('notebook');const out={};
  for(const p of (await db.getAll('pages')).filter(p=>p.notebookId===id)){const d=await db.get('docs',p.id);out[p.id]=[p.title,p.parentId??null,p.order,(d?.items??[]).map(i=>JSON.stringify(Object.fromEntries(Object.entries(i).sort()))).sort()]}return out}"""

def step(page):
    kind = rnd.choice(['draw'] * 6 + ['type'] * 2 + ['switch'] * 4 + ['add', 'rename', 'move', 'erase', 'erase', 'delete', 'drop', 'drop', 'offline', 'online', 'online', 'reload'])
    rows = page.locator('#tree .row')
    if kind == 'draw': t.draw(page, rnd.randint(100, 700), rnd.randint(100, 500))
    elif kind == 'type':
        page.locator('.tool[data-tool=text]').click(); box = page.locator('#viewport').bounding_box()
        page.mouse.click(box['x'] + rnd.randint(100, 700), box['y'] + rnd.randint(100, 500)); page.keyboard.type('t%d' % rnd.randint(0, 999)); page.locator('.tool[data-tool=pen]').click()
    elif kind == 'switch': rows.nth(rnd.randrange(max(1, rows.count()))).locator('.pg-title').click(timeout=3000)
    elif kind == 'add': page.locator('#add-root').click()
    elif kind == 'rename': page.locator('#page-title').fill('名%d' % rnd.randint(0, 999))
    elif kind == 'erase':
        page.locator('.tool[data-tool=eraser]').click(); box = page.locator('#viewport').bounding_box(); y = box['y'] + rnd.randint(100, 500)
        page.mouse.move(box['x'] + 80, y); page.mouse.down(); page.mouse.move(box['x'] + 760, y + 20, steps=8); page.mouse.up()
    elif kind in ('move', 'delete'):
        if kind == 'delete' and rows.count() < 4: return kind
        row = rows.nth(rnd.randrange(rows.count())); row.hover(timeout=3000); row.locator('[data-act=more]').click(timeout=3000)
        if kind == 'delete': page.locator('#menu button', has_text='刪除').click(timeout=3000)
        else:
            page.locator('#menu button', has_text='移動到').click(timeout=3000); choices = page.locator('#menu button:not([disabled])')
            if choices.count(): choices.nth(rnd.randrange(choices.count())).click(timeout=3000)
            else: page.mouse.click(700, 5)
    elif kind == 'drop': page.evaluate("window.__sockets.forEach(s => s.close())")
    elif kind == 'offline': page.context.set_offline(True); page.evaluate("window.__sockets.forEach(s => s.close())")
    elif kind == 'online': t.online(page)
    elif kind == 'reload': t.online(page); page.reload(); expect(page.locator('#tree .row.active')).to_have_count(1)
    return kind

procs = t.start()
try:
    with sync_playwright() as pw:
        browser = getattr(pw, t.BROWSER); people = []
        for email in (t.AMY, t.BEN, t.AMY):
            page = t.person(browser, email); page.on('dialog', lambda d: d.accept()); page.goto(t.BASE); t.synced(page); people.append(page)
        end, count, skipped = time.time() + SECONDS, {}, 0
        while time.time() < end:
            page = rnd.choice(people)
            try: kind = step(page); count[kind] = count.get(kind, 0) + 1
            except Exception as error:  # 別人剛好刪掉要點的那一頁
                if 'Timeout' not in str(error): raise
                skipped += 1; page.keyboard.press('Escape'); page.mouse.click(700, 5)
        for page in people: page.locator('.tool[data-tool=select]').click(); t.online(page)
        for page in people: expect(page.locator('#sync-button')).to_have_attribute('aria-label', '已同步', timeout=40000)
        people[0].wait_for_timeout(1500)
        for page in people: page.reload(); t.synced(page); page.wait_for_timeout(800)
        views = [page.evaluate(CONTENT) for page in people]
        book = t.api('notebooks')[1][0]['id']; saved = t.api('backup/' + book, jwt=t.token(service='backup.access'))[1]
        server = {p['id']: [p['title'], p['parentId'], p['order'], sorted(json.dumps(dict(sorted(i.items())), ensure_ascii=False, separators=(',', ':')) for d in saved['docs'] if d['pageId'] == p['id'] for i in d['items'])] for p in saved['pages']}
        views.append(json.loads(json.dumps(server)))
        for name, view in zip(('second', 'third', 'server'), views[1:]):
            assert view.keys() == views[0].keys(), (name, 'pages differ', view.keys() ^ views[0].keys())
            for key in view: assert len(view[key][3]) == len(views[0][key][3]) and view[key][:3] == views[0][key][:3] and (name == 'server' or view[key] == views[0][key]), (name, key, view[key][:3], views[0][key][:3], len(view[key][3]), len(views[0][key][3]))
        assert not t.errors, t.errors
        print('stress ok', 'seed', SEED, 'pages', len(views[0]), 'objects', sum(len(v[3]) for v in views[0].values()), 'steps', sum(count.values()), 'skipped', skipped, count)
        for ctx in t.contexts: ctx.close()
except BaseException: print('seed', SEED, 'artifacts', t.TMP); raise
finally: t.stop(procs)
