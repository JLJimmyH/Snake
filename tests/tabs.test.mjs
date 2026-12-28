import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeItems } from '../js/tabs.js';

const box = (id, text, more = {}) => ({ id, type: 'text', x: 0, y: 0, size: 16, text, ...more });
const ids = () => { let n = 0; return () => 'new' + ++n; };
const merge = (base, mine, theirs) => mergeItems(base, mine, theirs, ids());

test('each side keeps what only it changed', () => {
  const { items, copies } = merge([box('a', 'A'), box('b', 'B')], [box('a', 'A1'), box('b', 'B')], [box('a', 'A'), box('b', 'B2'), box('c', 'C')]);
  assert.deepEqual(items.map(i => i.text), ['A1', 'B2', 'C']);
  assert.equal(copies, 0);
});

test('an old tab that changed nothing takes everything from the other one', () => {
  const base = [box('a', 'A')], theirs = [box('a', 'A long'), box('b', 'B')];
  assert.deepEqual(merge(base, base, theirs).items, theirs);
});

test('deleting wins only over an untouched object', () => {
  assert.deepEqual(merge([box('a', 'A')], [], [box('a', 'A')]).items, []);
  assert.deepEqual(merge([box('a', 'A')], [box('a', 'A')], []).items, []);
  assert.deepEqual(merge([box('a', 'A')], [], [box('a', 'A2')]).items.map(i => i.text), ['A2']);
  assert.deepEqual(merge([box('a', 'A')], [box('a', 'A2')], []).items.map(i => i.text), ['A2']);
});

test('the same text box changed on both sides keeps both texts', () => {
  const { items, copies } = merge([box('a', 'A')], [box('a', 'mine\nline')], [box('a', 'theirs')]);
  assert.deepEqual(items.map(i => [i.id, i.text]), [['a', 'mine\nline'], ['new1', 'theirs']]);
  assert.ok(items[1].y > items[0].y + 2 * 16);
  assert.equal(copies, 1);
  // 只搬動位置、文字一樣就不用另存
  assert.equal(merge([box('a', 'A')], [box('a', 'A', { x: 5 })], [box('a', 'A', { x: 9 })]).copies, 0);
});

test('saving again before the canvas caught up does not drop or duplicate anything', () => {
  const base = [box('a', 'A')], mine = [box('a', 'mine')];
  const stored = merge(base, mine, [box('a', 'theirs'), box('b', 'B')]).items;
  const again = merge(mine, [box('a', 'mine and more')], stored);
  assert.deepEqual(again.items.map(i => i.text), ['mine and more', 'theirs', 'B']);
  assert.equal(again.copies, 0);
});
