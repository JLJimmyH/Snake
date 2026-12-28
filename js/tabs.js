// 同一頁開在好幾個分頁：存檔時發現別的分頁存過，就以物件為單位合併，誰都不會蓋掉誰。
// base：這個分頁上次跟資料庫一致時的內容；mine：這個分頁現在的；theirs：資料庫裡的（別的分頁存的）
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);

// 粗估文字框多高，另存的那一份才不會疊在原本的上面
function below(item) {
  const perLine = item.w ? Math.max(1, Math.floor(item.w / item.size)) : Infinity;
  const lines = item.text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / perLine)), 0);
  return Math.round(item.y + lines * item.size * 1.6 + 24);
}

// 只有一邊改過就用那一邊；一邊刪除、另一邊有改就留下有改的；
// 兩邊都改了同一個物件，保留這個分頁的，文字不一樣時另一份放在下面。回傳 { items, copies }
export function mergeItems(base, mine, theirs, newId) {
  const B = new Map(base.map(i => [i.id, i])), M = new Map(mine.map(i => [i.id, i])), T = new Map(theirs.map(i => [i.id, i]));
  const items = [];
  let copies = 0;
  for (const id of new Set([...M.keys(), ...T.keys()])) {
    const b = B.get(id), m = M.get(id), t = T.get(id);
    if (same(m, t) || same(t, b)) { if (m) items.push(m); continue; }
    if (same(m, b)) { if (t) items.push(t); continue; }
    items.push(m ?? t);
    if (m?.type === 'text' && t?.type === 'text' && m.text !== t.text) { items.push({ ...t, id: newId(), x: m.x, y: below(m) }); copies++; }
  }
  return { items, copies };
}
