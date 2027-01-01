#!/usr/bin/env node
// roll-preflight.mjs —— 并源后卷 15 题 adapter 预跑（只检索，不接模型、不生成答案）
//
// 读 卷-20261225.jsonl；新语料走 recall-corpus-adapter.mjs（并源后索引）。
// 并源前块数从 ingest/old-vs-new.jsonl（并源前新索引产物）按 id join，算逐题差异。
// 输出：零命中题数、单题块数中位数、对照题(0.18 门槛)假阳块数。
import fs from 'node:fs';
import path from 'node:path';
import { recallNewHits, indexStats } from './recall-corpus-adapter.mjs';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const ROLL = path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/eval/卷-20261225.jsonl');
const PRE = path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/ingest/old-vs-new.jsonl');
const OUT = path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/ingest/roll-preflight.jsonl');
const MIN_REL = 0.18;

const roll = fs.readFileSync(ROLL, 'utf8').replace(/^\uFEFF/, '').trim().split('\n').filter(Boolean).map(JSON.parse);
const pre = new Map();
try {
  for (const line of fs.readFileSync(PRE, 'utf8').trim().split('\n').filter(Boolean)) {
    const r = JSON.parse(line);
    pre.set(r.id, r);
  }
} catch { /* 并源前对照件缺失则 pre 记 null */ }

const stats = indexStats();
const rows = [];
for (const item of roll) {
  let res, err = '';
  try { res = recallNewHits(item.q, { top: 4 }); }
  catch (e) { err = String(e && e.message || e); res = { hits: [] }; }
  const hits = res.hits;
  const preRow = pre.get(item.id);
  const preBlocks = preRow ? preRow.new_blocks : null;
  rows.push({
    id: item.id, in_db: !!item.in_db, q: item.q,
    pre_blocks: preBlocks,
    post_blocks: hits.length,
    delta: preBlocks == null ? null : hits.length - preBlocks,
    post_max_rel: hits.length ? Math.max(...hits.map((h) => h.rel)) : 0,
    post_sources: [...new Set(hits.map((h) => h.loc.file))],
    error: err,
  });
}

const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const mid = (s.length - 1) / 2;
  return mid % 1 === 0 ? s[mid] : (s[Math.floor(mid)] + s[Math.ceil(mid)]) / 2;
};

const main = rows.filter((r) => r.in_db);
const ctrl = rows.filter((r) => !r.in_db);
const zeroHit = rows.filter((r) => r.post_blocks === 0).map((r) => r.id);
const mainZero = main.filter((r) => r.post_blocks === 0).map((r) => r.id);
const summary = {
  index_blocks: stats.chunks,
  n_total: rows.length,
  n_main: main.length,
  n_control: ctrl.length,
  zero_hit_n: zeroHit.length,
  zero_hit_ids: zeroHit,
  main_zero_hit_ids: mainZero,
  median_post_blocks: median(rows.map((r) => r.post_blocks)),
  median_main_post_blocks: median(main.map((r) => r.post_blocks)),
  control_false_positive_blocks: ctrl.reduce((a, r) => a + r.post_blocks, 0),
  control: ctrl.map((r) => ({ id: r.id, blocks: r.post_blocks, sources: r.post_sources })),
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

// 渲染对照表片段（供预跑报告引用）
const shortSrc = (f) => f
  .replace(/^.*\/workspace\/state\//, 'state/')
  .replace(/^.*\/skills\/learned\//, 'learned/')
  .replace(/^.*\/reme-workspace\//, 'memory/')
  .replace(/^.*\/tools\//, 'tools/')
  .replace(/^.*\/docs\//, 'docs/')
  .replace(/^.*\/knowledge\//, 'knowledge/');
const tbl = [
  '| 题号 | 归属 | 并源前块 | 并源后块 | Δ | 并源后命中来源 |',
  '|---|---|---:|---:|---:|---|',
  ...rows.map((r) => {
    const src = [...new Set(r.post_sources.map(shortSrc))].join('<br>') || '—';
    return `| ${r.id} | ${r.in_db ? '主卷' : '对照'} | ${r.pre_blocks ?? '—'} | ${r.post_blocks} | ${r.delta ?? '—'} | ${src} |`;
  }),
];
fs.writeFileSync(path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/ingest/_roll-table.md'), tbl.join('\n') + '\n', 'utf8');

console.log(JSON.stringify(summary, null, 2));
console.log(`落盘=${OUT}`);
