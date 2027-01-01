#!/usr/bin/env node
// s9-blind-pack.mjs —— 外脑融合 S9：冻结盲评的封包机（只生成盲包，不做判分）
//
// 为什么把它做成脚本而不是手写：盲评的可信度全靠"分配随机 + 映射封存 + 判分人不知道哪版"。
// 手写这三件事必出错（会不自觉把新版排在前面/把映射记在脑子里）。
//
// 输入：两版答案（A=现状，B=融合），JSONL，每行 {id, q, answer}
// 输出：<out>/blind/<评委>.csv   （列：no,q,answer_1,answer_2 —— 顺序按 seed 交替）
//       <out>/sealed-map.json   （no → which_is_fused；**判分人不得看**）
//       <out>/score-sheet.csv   （空表，列：no,winner(1/2/tie),confidence,note）
//       <out>/manifest.json     （哈希、题数、生成时间；冻结用）
//
// 用法：
//   node tools/loops/extbrain/s9-blind-pack.mjs --a a.jsonl --b b.jsonl --out workspace/state/extbrain/s9 --seed 20261224 --judges 2
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

const A = path.resolve(ROOT, argOf('--a', ''));
const B = path.resolve(ROOT, argOf('--b', ''));
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/s9-blind'));
const SEED = String(argOf('--seed', '20261224'));
const JUDGES = Math.max(1, Number(argOf('--judges', 2)) || 2);
const PAIRS = Number(argOf('--pairs', 10));

if (!A || !fs.existsSync(A) || !B || !fs.existsSync(B)) {
  console.error('用法：node tools/loops/extbrain/s9-blind-pack.mjs --a <现状答案.jsonl> --b <融合答案.jsonl> --out <目录> [--seed 20261224] [--judges 2] [--pairs 10]');
  process.exit(2);
}

const readJ = (p) => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l.replace(/^\uFEFF/, '')));
const aRows = readJ(A), bRows = readJ(B);
const byId = new Map(bRows.map(r => [r.id, r]));
const pairs = aRows.filter(r => byId.has(r.id)).slice(0, PAIRS);
if (pairs.length < PAIRS) console.error(`warn: 只有 ${pairs.length} 对可配，少于 ${PAIRS}`);

// 确定性伪随机：由 seed + 题号决定是否交换，不用 Math.random（否则无法复算）
const h = (s) => createHash('sha256').update(String(s)).digest().readUInt32BE(0);
// 先按哈希排序，再前一半放融合版 → 既不可预测，又保证两列数量平衡（小样本也不会全挤一列）
const order = pairs.map((r, i) => ({ i, k: h(`${SEED}:${r.id}`) })).sort((a, b) => a.k - b.k).map(x => x.i);
const fusedSet = new Set(order.slice(0, Math.ceil(pairs.length / 2)));
const rows = pairs.map((r, i) => {
  const b = byId.get(r.id);
  const fusedFirst = fusedSet.has(i);                // 融合版是否放 1 号位
  return {
    no: i + 1, id: r.id, q: r.q,
    ans1: fusedFirst ? b.answer : r.answer,
    ans2: fusedFirst ? r.answer : b.answer,
    fused_is: fusedFirst ? 1 : 2,
  };
});

// 冻结前的"平衡"自检：1 的位置不该全在同一列
const fusedAt1 = rows.filter(r => r.fused_is === 1).length;
if (fusedAt1 === 0 || fusedAt1 === rows.length) {
  console.error(`FAIL 分配不平衡：融合版全在 ${fusedAt1 === 0 ? 2 : 1} 号位 —— 换 seed，不许放行`);
  process.exit(1);
}

fs.mkdirSync(path.join(OUT, 'blind'), { recursive: true });
const csvCell = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
for (let j = 1; j <= JUDGES; j++) {
  const lines = ['no,q,answer_1,answer_2'];
  for (const r of rows) lines.push([r.no, csvCell(r.q), csvCell(r.ans1), csvCell(r.ans2)].join(','));
  fs.writeFileSync(path.join(OUT, 'blind', `judge-${j}.csv`), '\ufeff' + lines.join('\r\n'), 'utf8');
}
fs.writeFileSync(path.join(OUT, 'score-sheet.csv'), '\ufeff' + ['no,winner(1/2/tie),confidence(1-5),note']
  .concat(rows.map(r => `${r.no},,,`)).join('\r\n'), 'utf8');
fs.writeFileSync(path.join(OUT, 'sealed-map.json'), JSON.stringify({
  warning: '判分人不得查看本文件；结项时才解封',
  seed: SEED, pairs: rows.length, fused_at_1: fusedAt1,
  map: rows.map(r => ({ no: r.no, id: r.id, fused_is: r.fused_is })),
}, null, 2), 'utf8');
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({
  at: new Date().toISOString(), a: A, b: B, seed: SEED, judges: JUDGES, pairs: rows.length,
  sha256: { a: createHash('sha256').update(fs.readFileSync(A)).digest('hex'), b: createHash('sha256').update(fs.readFileSync(B)).digest('hex'), blind: createHash('sha256').update(fs.readFileSync(path.join(OUT, 'blind', 'judge-1.csv'))).digest('hex') },
  note: '冻结后任何一方改答案，manifest 的 sha256 就对不上 → 该批复评作废',
}, null, 2), 'utf8');

process.stdout.write([
  `[S9] 盲包已生成：${rows.length} 对，融合版在 1 号位 ${fusedAt1} 次 / 2 号位 ${rows.length - fusedAt1} 次`,
  `判分人文件：${path.join(OUT, 'blind')}\\judge-1..${JUDGES}.csv`,
  `封存映射：${path.join(OUT, 'sealed-map.json')}（判分人不得看）`,
  `清单：${path.join(OUT, 'manifest.json')}`,
  '注意：本脚本只封包，不给结论；结论必须在两版答案都固定之后由人选出来。',
].join('\n') + '\n');

