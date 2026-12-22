import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { publish, project, LOCAL } from '../js/cloud-model.js';

const stroke = id => ({ id, type: 'stroke', tool: 'pen', color: '#123456', width: 3, pts: [[1, 2], [3, 4]] });

test('concurrent strokes and offline edits merge without deleting unseen objects', () => {
  const a = new Y.Doc(), b = new Y.Doc();
  publish(a, [], [stroke('alice')]);
  publish(b, [], [stroke('bob')]);
  const au = Y.encodeStateAsUpdate(a), bu = Y.encodeStateAsUpdate(b);
  Y.applyUpdate(a, bu); Y.applyUpdate(b, au);
  assert.deepEqual(project(a), project(b));
  assert.equal(project(a).length, 2);
  // Alice's board still displayed only her stroke while Bob's arrived.
  publish(a, [stroke('alice')], [{ ...stroke('alice'), width: 7 }]);
  assert.equal(project(a).find(i => i.id === 'bob').width, 3);
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  assert.deepEqual(project(a), project(b));
  a.destroy(); b.destroy();
});

test('local Yjs undo keeps another user’s stroke', () => {
  const a = new Y.Doc(), b = new Y.Doc();
  const undo = new Y.UndoManager(a.getMap('items'), { trackedOrigins: new Set([LOCAL]) });
  publish(a, [], [stroke('alice')]);
  publish(b, [], [stroke('bob')]);
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b), 'remote');
  undo.undo();
  assert.deepEqual(project(a).map(item => item.id), ['bob']);
  undo.redo();
  assert.equal(project(a).length, 2);
  undo.destroy(); a.destroy(); b.destroy();
});

test('two devices edit the page tree while apart and end up with the same tree', async () => {
  const { publishTree, projectTree } = await import('../js/cloud-model.js');
  const a = new Y.Doc(), b = new Y.Doc();
  const page = (id, parentId = null, order = 0, title = id) => ({ id, parentId, order, title, created: 1 });
  const start = [page('p1'), page('p2', null, 1), page('p3', null, 2)];
  publishTree(a, [], start); Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  // A 把 p1 移進 p2、改名 p3；B 把 p2 移進 p1、刪掉 p3 的上層以外的東西、新增 p4
  publishTree(a, start, [page('p1', 'p2'), page('p2', null, 1), page('p3', null, 2, '新名字')]);
  publishTree(b, start, [page('p1'), page('p2', 'p1', 1), page('p3', null, 2), page('p4', 'p3')]);
  const [ua, ub] = [Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b)];
  Y.applyUpdate(a, ub); Y.applyUpdate(b, ua);
  const tree = projectTree(a);
  assert.deepEqual(tree, projectTree(b));
  assert.equal(tree.length, 4);
  assert.equal(tree.find(p => p.id === 'p3').title, '新名字');
  // 互相移進對方：打斷循環，兩頁都還走得到最上層
  const byId = new Map(tree.map(p => [p.id, p]));
  for (const p of tree) { let at = p, steps = 0; while (at.parentId !== null) { at = byId.get(at.parentId); assert.ok(++steps < 5); } }
});

test('pages whose parent was deleted elsewhere move to the top level', async () => {
  const { publishTree, projectTree } = await import('../js/cloud-model.js');
  const a = new Y.Doc(), b = new Y.Doc();
  const start = [{ id: 'p1', parentId: null, order: 0, title: '', created: 1 }];
  publishTree(a, [], start); Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  publishTree(a, start, []);
  publishTree(b, start, [...start, { id: 'p2', parentId: 'p1', order: 0, title: '', created: 1 }]);
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  assert.deepEqual(projectTree(a).map(p => [p.id, p.parentId]), [['p2', null]]);
});
