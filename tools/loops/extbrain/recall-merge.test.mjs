// recall-merge.test.mjs —— S3 RRF 融合器的审计门单测（node:test，无外部依赖）
// 用法：node --test tools/loops/extbrain/recall-merge.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { rrfFuse, fuseLexicalSemantic, RRF_K_DEFAULT } from './recall-merge.mjs';

const ids = (arr) => arr.map(r => r.key);

test('k 默认是 60（与业界记忆层/RRF 通行值一致）', () => {
  assert.equal(RRF_K_DEFAULT, 60);
});

test('两路都命中的项排在只命中一路的前面', () => {
  const A = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const B = [{ id: 'c' }, { id: 'd' }, { id: 'a' }];
  const out = rrfFuse([A, B]);
  const pos = Object.fromEntries(ids(out).map((k, i) => [k, i]));
  assert.ok(pos.a < pos.b && pos.a < pos.d, 'a 两路都在，应压过只在一路的 b/d');
  assert.ok(pos.c < pos.b && pos.c < pos.d, 'c 两路都在，应压过只在一路的 b/d');
  assert.equal(out.length, 4, '4 个不同 key');
});

test('RRF 分数按 1/(k+rank) 累加，且可复算', () => {
  const A = [{ id: 'x' }, { id: 'y' }];
  const B = [{ id: 'y' }, { id: 'x' }];
  const out = rrfFuse([A, B], { k: 60 });
  const x = out.find(r => r.key === 'x');
  const expected = 1 / (60 + 1) + 1 / (60 + 2);
  assert.ok(Math.abs(x.score - expected) < 1e-9, `x=${x.score} 期望 ${expected}`);
  assert.deepEqual(x.ranks.sort((a, b) => a - b), [1, 2]);
});

test('同一路里重复的 key 只算第一次（不重复计分、不占名次）', () => {
  const A = [{ id: 'a' }, { id: 'a' }, { id: 'b' }];
  const out = rrfFuse([A]);
  const a = out.find(r => r.key === 'a');
  assert.deepEqual(a.ranks, [1], 'a 只应有一个名次');
  assert.ok(Math.abs(a.score - 1 / 61) < 1e-9);
  // b 的真实名次是 3（重复项没有把 b 挤到第 3 之后，也没有被吞掉）
  const b = out.find(r => r.key === 'b');
  assert.deepEqual(b.ranks, [3]);
});

test('一路为空：输出顺序必须与另一路完全一致（反例门）', () => {
  const A = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const out = rrfFuse([A, []]);
  assert.deepEqual(ids(out), ['a', 'b', 'c', 'd']);
  const out2 = rrfFuse([[], A]);
  assert.deepEqual(ids(out2), ['a', 'b', 'c', 'd']);
});

test('双路为空：返回空数组，不抛错', () => {
  assert.deepEqual(rrfFuse([[], []]), []);
  assert.deepEqual(rrfFuse([]), []);
  assert.deepEqual(fuseLexicalSemantic([], []), []);
});

test('并列名次：同分时按最小名次、再按 key 字典序，且两次运行完全一致（可复算）', () => {
  const A = [{ id: 'b' }];
  const B = [{ id: 'a' }];
  const o1 = rrfFuse([A, B]);
  const o2 = rrfFuse([A, B]);
  assert.deepEqual(ids(o1), ids(o2), '同输入必须同输出');
  assert.deepEqual(ids(o1), ['a', 'b'], '同分同最小名次 → 按 key 字典序');
});

test('key 缺失的项被跳过，不污染结果', () => {
  const A = [{ id: 'a' }, {}, null, { id: '' }];
  const out = rrfFuse([A]);
  assert.deepEqual(ids(out), ['a']);
});

test('k 越小，头部名次的分差越大（参数确实生效）', () => {
  const A = [{ id: 'a' }, { id: 'b' }];
  const small = rrfFuse([A], { k: 1 });
  const big = rrfFuse([A], { k: 1000 });
  const gap = (arr) => arr[0].score - arr[1].score;
  assert.ok(gap(small) > gap(big));
  // 但顺序不因 k 改变（k 只改分差，不该改排序）
  assert.deepEqual(ids(small), ['a', 'b']);
  assert.deepEqual(ids(big), ['a', 'b']);
});

test('权重：某路权重为 0 等同于该路不参与', () => {
  const A = [{ id: 'a' }, { id: 'b' }];
  const B = [{ id: 'b' }, { id: 'c' }];
  const out = rrfFuse([A, B], { weights: [1, 0] });
  assert.deepEqual(ids(out), ['a', 'b', 'c'], 'B 权重 0 后 b 仍因 A 的第 2 名排在自己前面');
  const onlyB = rrfFuse([A, B], { weights: [0, 1] });
  assert.equal(onlyB[0].key, 'b');
});

test('单路封装不重排：与输入逐项同序（反例门·封装的版本）', () => {
  const lex = [{ seq: 9 }, { seq: 3 }, { seq: 7 }];
  const out = fuseLexicalSemantic(lex, []);
  assert.deepEqual(out.map(r => r.key), ['9', '3', '7']);
});
