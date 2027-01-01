#!/usr/bin/env node
// recall-property.test.mjs —— ECOS 纯函数不变量守护（property-based，node:test）
//
// 守护对象（均为纯函数 / 可落盘到临时目录的状态机）：
//   · engine.mjs: mergeGoals（并集；同 key 冲突取 updatedAt 较新，并列调用方胜）+ saveStateMerged（读-并-写；seq=max+1）
//   · recall-merge.mjs: rrfFuse（score 降序、确定性、单路保序、同路重复只算第一次、k>0、分数可复算）
//   · recall.mjs: rankHits（rel∈[0,1]、rel 降序、minRel/不同词数门槛不可绕过、确定性、空查询→[]）
//   · recall.mjs: chunkText（纯函数、块非空、段落不丢）
//
// 依赖：fast-check 装在仓库外置 scratch 前缀 C:/ecos/tmp/pc-env（未提交、不进仓库 node_modules）；
// 若加载不到，自动回退到带固定种子的自写随机循环（并在报告里登记未跑 fc 的事实）。
//
// 用法：
//   node --test tools/loops/extbrain/recall-property.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

// ---- fast-check 加载（外置 scratch；失败回退种子循环）----
const FC_PATH = 'C:/ecos/tmp/pc-env/node_modules/fast-check';
let fc = null;
try { fc = createRequire(import.meta.url)(FC_PATH); } catch { fc = null; }
const RUN_MODE = fc ? 'fast-check@3.23.2 (scratch prefix: C:/ecos/tmp/pc-env)' : 'seeded fallback loop (fast-check 未加载到)';

import * as E from '../../../plugins/dsh-longgoal/lib/engine.mjs';
import { rrfFuse, RRF_K_DEFAULT } from './recall-merge.mjs';
import { rankHits, chunkText } from '../../../plugins/self-state/homeostasis/recall.mjs';

const RUNS = 50;
const SEED = 20261229;

// ============================================================================
// 随机工具（种子回退路径复用；fc 路径用 fc 自带 arb 生成）
// ============================================================================
function mulberry32(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
const ri = (rng, n) => Math.floor(rng() * n);
const pick = (rng, arr) => arr[ri(rng, arr.length)];

// 与 recall.mjs 内部 bigrams 同口径（rankHits 只吃 grams 集合，这里复刻以构造假索引）
function bigrams(s) {
  const t = String(s).replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  if (t.length === 1) out.add(t);
  return out;
}

// 回退：跑一个种子随机循环（fc 不可用时）
function fallbackLoop(gen, pred, runs = RUNS) {
  const rng = mulberry32(SEED);
  for (let i = 0; i < runs; i++) pred(gen(rng));
}

// ============================================================================
// A. engine.mjs：mergeGoals / saveStateMerged（落盘到 mkdtemp，不碰生产）
// ============================================================================
const GOAL_KEYS = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'];
const TIMES = ['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z'];

// 参考合并（与 engine.mjs mergeGoals 同语义：并集；vU>=dU 调用方胜）
function refMerge(diskGoals, callGoals) {
  const out = { ...(diskGoals || {}) };
  for (const [k, v] of Object.entries(callGoals || {})) {
    const d = out[k];
    if (!d) { out[k] = v; continue; }
    const dU = String(d.updatedAt || d.at || '');
    const vU = String(v.updatedAt || v.at || '');
    if (vU >= dU) out[k] = v;
  }
  return out;
}

function genGoalMap(rng) {
  const out = {};
  for (const k of GOAL_KEYS) {
    if (rng() < 0.6) out[k] = { id: k, updatedAt: pick(rng, TIMES), v: k + '@' + pick(rng, TIMES) };
  }
  return out;
}

const cleanGoals = (g) => Object.fromEntries(Object.entries(g || {}).filter(([, v]) => v != null));

function checkMergedState(diskGoals, callGoals, callSeq) {
  diskGoals = cleanGoals(diskGoals);
  callGoals = cleanGoals(callGoals);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-prop-'));
  try {
    // 先把盘上状态写好（独立覆盖写，保证起点确定）
    fs.mkdirSync(E.storePaths(root).root, { recursive: true });
    const start = { seq: 1, goals: diskGoals };
    fs.writeFileSync(E.storePaths(root).file, JSON.stringify({ ...start, version: 1, updatedAt: new Date().toISOString() }), 'utf8');

    const before = E.loadState(root);
    const next = E.saveStateMerged(root, { seq: callSeq, goals: callGoals });
    const after = E.loadState(root);

    const expectGoals = refMerge(before.goals, callGoals);
    // 不变量 1：并集（盘上独有的不丢，调用方新进来的在）
    assert.deepEqual(after.goals, expectGoals, 'goals 必须等于并集（冲突取较新）');
    // 不变量 2：seq = max(盘上 seq, 调用方 seq) + 1
    assert.equal(next.seq, Math.max(before.seq || 0, callSeq || 0) + 1, 'seq 必须 = max+1');
    assert.equal(after.seq, next.seq, '落盘 seq 与返回值一致');
    // 不变量 3：再写一轮，seq 在此基础上再 +1，不会回退
    const next2 = E.saveStateMerged(root, { seq: after.seq, goals: {} });
    assert.equal(next2.seq, after.seq + 1, '第二轮 seq 必须再 +1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('[engine] saveStateMerged：并集 + 冲突取 updatedAt 较新 + seq=max+1（property）', () => {
  if (fc) {
    const diskArb = fc.record(Object.fromEntries(GOAL_KEYS.map(k => [k, fc.option(fc.record({
      id: fc.constant(k), updatedAt: fc.constantFrom(...TIMES), v: fc.string(),
    }), { nil: undefined })])));
    const callArb = diskArb;
    fc.assert(fc.property(diskArb, callArb, fc.integer({ min: 0, max: 9 }), (diskGoals, callGoals, callSeq) => {
      checkMergedState(diskGoals || {}, callGoals || {}, callSeq);
    }), { numRuns: RUNS, seed: SEED });
  } else {
    fallbackLoop((rng) => ({ disk: genGoalMap(rng), call: genGoalMap(rng), seq: ri(rng, 10) }),
      ({ disk, call, seq }) => checkMergedState(disk, call, seq));
  }
});

test('[engine] 同 key 冲突：较新者胜；调用方更旧不得覆盖盘上较新（固定反例门）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lg-fixed-'));
  try {
    const old = { id: 'A', updatedAt: '2026-01-01T00:00:00.000Z', v: 'disk-old' };
    E.saveStateMerged(root, { seq: 1, goals: { A: old } });
    const newer = { id: 'A', updatedAt: '2026-01-03T00:00:00.000Z', v: 'call-newer' };
    E.saveStateMerged(root, { seq: 2, goals: { B: { id: 'B', updatedAt: '2026-01-02T00:00:00.000Z', v: 'B' }, A: newer } });
    let st = E.loadState(root);
    assert.ok(st.goals.A && st.goals.B, '并集：A、B 都在');
    assert.equal(st.goals.A.v, 'call-newer', '较新调用方胜出');
    // 调用方更旧 → 盘上较新保留
    E.saveStateMerged(root, { seq: 3, goals: { A: { ...old, v: 'call-older' } } });
    st = E.loadState(root);
    assert.equal(st.goals.A.v, 'call-newer', '更旧调用方不得覆盖盘上较新');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// B. recall-merge.mjs：rrfFuse
// ============================================================================
const RRF_KEYS = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'];
const itemArb = fc ? fc.record({ id: fc.constantFrom(...RRF_KEYS) }) : null;

function rrfCheck(lists) {
  const out = rrfFuse(lists);
  // 不变量 1：score 降序（容差处理浮点）
  for (let i = 1; i < out.length; i++) {
    assert.ok(out[i - 1].score >= out[i].score - 1e-10, 'score 必须非升序');
  }
  // 不变量 2：确定性 —— 同输入两次运行 key/score 完全一致
  const again = rrfFuse(lists);
  assert.deepEqual(out.map(r => r.key), again.map(r => r.key), '同输入 key 序列必须一致');
  assert.deepEqual(out.map(r => r.score), again.map(r => r.score), '同输入 score 必须一致');
  // 不变量 3：分数可复算 = Σ 1/(k+rank)（默认权重 1）
  const k = RRF_K_DEFAULT;
  for (const r of out) {
    let exp = 0;
    for (const rank of r.ranks) exp += 1 / (k + rank);
    assert.ok(Math.abs(r.score - exp) < 1e-9, `score=${r.score} 期望 ${exp}`);
  }
  return true;
}

function genRrfLists(rng) {
  const nLists = 1 + ri(rng, 4);
  const lists = [];
  for (let i = 0; i < nLists; i++) {
    const n = ri(rng, 7);
    const list = [];
    for (let j = 0; j < n; j++) list.push({ id: pick(rng, RRF_KEYS) });
    lists.push(list);
  }
  return lists;
}

test('[rrfFuse] score 降序 + 确定性 + 分数可复算（property，多路/多 key/含重复）', () => {
  if (fc) {
    const listsArb = fc.array(fc.array(itemArb, { minLength: 0, maxLength: 6 }), { minLength: 1, maxLength: 4 });
    fc.assert(fc.property(listsArb, rrfCheck), { numRuns: RUNS, seed: SEED });
  } else {
    fallbackLoop(genRrfLists, rrfCheck);
  }
});

test('[rrfFuse] 单路保序：输出顺序 = 输入首次出现顺序（去重后）', () => {
  const one = (list) => {
    const out = rrfFuse([list]);
    const expect = [...new Set(list.map(x => String(x.id)))];
    assert.deepEqual(out.map(r => r.key), expect, '单路必须保持原序，不偷偷重排');
  };
  if (fc) {
    fc.assert(fc.property(fc.array(itemArb, { minLength: 0, maxLength: 6 }), one), { numRuns: RUNS, seed: SEED });
  } else {
    fallbackLoop((rng) => { const n = ri(rng, 7); return Array.from({ length: n }, () => ({ id: pick(rng, RRF_KEYS) })); }, one);
  }
});

test('[rrfFuse] 同路重复 key 只算第一次：名次/分数不叠加（固定反例门）', () => {
  const out = rrfFuse([[{ id: 'a' }, { id: 'a' }, { id: 'b' }]]);
  const a = out.find(r => r.key === 'a');
  const b = out.find(r => r.key === 'b');
  assert.deepEqual(a.ranks, [1], 'a 只应有一个名次');
  assert.ok(Math.abs(a.score - 1 / 61) < 1e-9, 'a 分数 = 1/(k+1)');
  assert.deepEqual(b.ranks, [3], 'b 真实名次 3（重复项不挤占名次）');
});

test('[rrfFuse] k 必须 > 0；k<=0 抛错', () => {
  assert.throws(() => rrfFuse([[{ id: 'a' }]], { k: 0 }), /k 必须 > 0/);
  assert.throws(() => rrfFuse([[{ id: 'a' }]], { k: -5 }), /k 必须 > 0/);
});

test('[rrfFuse] 空输入返回空数组，不抛错', () => {
  assert.deepEqual(rrfFuse([[], []]), []);
  assert.deepEqual(rrfFuse([]), []);
});

// ============================================================================
// C. recall.mjs：rankHits（构造小型假索引，不读生产库）
// ============================================================================
const Q_TEXT = 'alpha bravo charlie delta echo';
const POOL = [...bigrams(Q_TEXT)];

function buildIndex(chunks, gramsByChunk, idfValue = 1) {
  const inv = new Map();
  chunks.forEach((_, i) => {
    for (const g of gramsByChunk[i] || []) {
      if (!inv.has(g)) inv.set(g, []);
      inv.get(g).push(i);
    }
  });
  const idf = new Map();
  for (const g of inv.keys()) idf.set(g, idfValue);
  return { chunks, inv, idf, usage: new Map() };
}

function genRankIndex(rng) {
  const n = 1 + ri(rng, 10);
  const chunks = [];
  const grams = [];
  for (let i = 0; i < n; i++) {
    chunks.push({ cid: 'c' + i, w: 1, decay: 1, text: 'chunk ' + i });
    const m = ri(rng, POOL.length) + 1;
    const gset = new Set();
    for (let j = 0; j < m; j++) gset.add(pick(rng, POOL));
    grams.push([...gset]);
  }
  return { idx: buildIndex(chunks, grams), q: Q_TEXT };
}

function rankCheck({ idx, q }) {
  const minRel = 0.18;
  const rows = rankHits(idx, q, undefined, minRel);
  const qb = bigrams(q);
  const need = Math.min(3, qb.size);
  // 不变量 1：rel ∈ [0,1]
  for (const r of rows) {
    assert.ok(r.rel >= -1e-12 && r.rel <= 1 + 1e-12, `rel=${r.rel} 必须 ∈ [0,1]`);
  }
  // 不变量 2：rel 降序（第一排序键），同 rel 时 effBase 降序
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    const ok = a.rel > b.rel + 1e-12 || (Math.abs(a.rel - b.rel) <= 1e-12 && a.effBase >= b.effBase - 1e-12);
    assert.ok(ok, '排序必须 rel 主导、effBase 平局兜底');
  }
  // 不变量 3：门槛不可绕过 —— d >= need 且 rel >= minRel
  for (const r of rows) {
    assert.ok(r.d >= need, `不同词数 d=${r.d} 必须 >= need=${need}`);
    assert.ok(r.rel >= minRel - 1e-12, `rel=${r.rel} 必须 >= minRel=${minRel}`);
  }
  // 不变量 4：确定性
  const again = rankHits(idx, q, undefined, minRel);
  assert.deepEqual(rows.map(r => r.i), again.map(r => r.i), '同输入位次必须一致');
  assert.deepEqual(rows.map(r => r.rel), again.map(r => r.rel), '同输入 rel 必须一致');
}

test('[rankHits] rel∈[0,1] + rel 降序 + 双门槛不可绕过 + 确定性（property 假索引）', () => {
  if (fc) {
    const specArb = fc.array(fc.array(fc.constantFrom(...POOL), { minLength: 1, maxLength: POOL.length }), { minLength: 1, maxLength: 10 });
    fc.assert(fc.property(specArb, (grams) => {
      const chunks = grams.map((_, i) => ({ cid: 'c' + i, w: 1, decay: 1, text: 'chunk ' + i }));
      rankCheck({ idx: buildIndex(chunks, grams), q: Q_TEXT });
    }), { numRuns: RUNS, seed: SEED });
  } else {
    fallbackLoop(genRankIndex, rankCheck);
  }
});

test('[rankHits] 固定反例：≥3 词且 rel 够高才进；仅 2 词被 need 挡；低 rel 被 minRel 挡；minRelOverride 生效', () => {
  const q = 'alpha bravo charlie';
  const qb = [...bigrams(q)];
  const N = qb.length;
  // c0 全命中 → 必进；c1 仅 2 词 → d<3 被挡；c2 3 词 → rel=3/N
  const grams = [qb, qb.slice(0, 2), qb.slice(0, 3)];
  const idx = buildIndex([
    { cid: 'c0', w: 1, decay: 1, text: 'all' },
    { cid: 'c1', w: 1, decay: 1, text: 'two' },
    { cid: 'c2', w: 1, decay: 1, text: 'three' },
  ], grams);

  const hi = rankHits(idx, q, undefined, 0.18);
  const ids = hi.map(r => r.i);
  assert.ok(ids.includes(0), '全命中块必须进');
  assert.ok(!ids.includes(1), '仅 2 个不同词必须被 need 挡掉');

  // c2 rel=3/N；minRel=0.9 时被 rel 挡，minRel=0.01 时放行（阈值随 N 自适应，不写死 3/7）
  const rel3 = 3 / N;
  const rel09 = rankHits(idx, q, undefined, 0.9);
  assert.ok(!rel09.map(r => r.i).includes(2), `低 rel=${rel3.toFixed(3)} 必须被 minRel=0.9 挡掉`);
  const rel01 = rankHits(idx, q, undefined, 0.01);
  assert.ok(rel01.map(r => r.i).includes(2), 'minRelOverride=0.01 时低 rel 块应放行');

  // 空查询 / 纯标点 → []
  assert.deepEqual(rankHits(idx, '', undefined, 0.18), []);
  assert.deepEqual(rankHits(idx, '！？。，', undefined, 0.18), []);
});

test('[rankHits] usage 覆盖：cid 命中 usage 表给 gain，且 gain∈[1,1.1]；缺省 gain=1，不抛错', () => {
  const q = 'alpha bravo charlie';
  const qb = [...bigrams(q)];
  const idx = buildIndex([{ cid: 'card1', w: 1, decay: 1, text: 'x' }], [qb]);
  idx.usage = new Map([['card1', 5]]);
  const rows = rankHits(idx, q, undefined, 0.18);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].gain >= 1 && rows[0].gain <= 1.1 + 1e-9, 'gain 必须 ∈ [1, 1.1]');
  // 无 usage 表 → gain=1
  const idx2 = buildIndex([{ cid: 'card2', w: 1, decay: 1, text: 'y' }], [qb]);
  const rows2 = rankHits(idx2, q, undefined, 0.18);
  assert.equal(rows2[0].gain, 1);
});

// ============================================================================
// D. recall.mjs：chunkText（纯函数 / 块非空 / 段落不丢）
// ============================================================================
function norm(s) { return String(s || '').replace(/\s+/g, ''); }

test('[chunkText] 纯函数：同输入两次切块完全一致；每个块非空', () => {
  const texts = [
    'alpha bravo charlie delta echo foxtrot golf hotel india juliette',
    '这是一段用于切块测试的中文长文本，包含多个句子。第一句讲结构，第二句讲顺序，第三句讲边界。',
    '混合 mixed 段落：one two three 四五六七八九十，继续填充内容直到超过一个块的长度。',
  ];
  for (const t of texts) {
    const a = chunkText(t);
    const b = chunkText(t);
    assert.deepEqual(a, b, '同输入切块必须一致');
    for (const c of a) assert.ok(c.trim().length > 0, '块不得为空/纯空白');
  }
});

test('[chunkText] 段落不丢：每个非平凡段落都能在拼接块里找到（无重叠丢句）', () => {
  const paras = [
    '第一段：项目里花钱贵的是上下文重发还是生成长度，需要分别统计。',
    '第二段：连续执行的三级权限分别是哪三级，记录在案。',
    '第三段：自写的真记忆卡应该写在 ReMe 工作区的哪个目录，避免重复存放。',
  ];
  const text = paras.join('\n\n');
  const chunks = chunkText(text);
  const joined = norm(chunks.join('\n'));
  for (const p of paras) {
    assert.ok(joined.includes(norm(p)), `段落未被丢失：${p.slice(0, 12)}…`);
  }
});

test('[chunkText] 空/纯空白输入返回空数组', () => {
  assert.deepEqual(chunkText(''), []);
  assert.deepEqual(chunkText('   \n\n  '), []);
});

// 运行模式留痕（报告核对用）
test('[meta] 运行模式登记', () => {
  console.log('run mode:', RUN_MODE, '| runs:', RUNS, '| seed:', SEED);
  assert.ok(typeof RUN_MODE === 'string' && RUN_MODE.length > 0);
});
