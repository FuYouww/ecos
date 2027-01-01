#!/usr/bin/env node
// ingest-compare.mjs —— 接线生效证明：同一批题，旧语料（生产 recall.mjs）vs 新语料（派生索引适配器）块数对照
//
// 只做检索对照，不生成答案、不接模型。旧语料走生产 recallHits（plugins/ 未改一字节）；
// 新语料走 recall-corpus-adapter.mjs 读派生索引。门槛 MIN_REL=0.18、TOP=4 两边一致。
//
// 用法（C:/ecos 下）：
//   node tools/loops/extbrain/ingest-compare.mjs --bank tools/loops/extbrain/eval/extbrain-50q.jsonl \
//       --out workspace/state/extbrain/s9r-20261225/ingest/old-vs-new.jsonl
import fs from 'node:fs';
import path from 'node:path';
import { recallHits } from '../../../plugins/self-state/homeostasis/recall.mjs';
import { recallNewHits, indexStats } from './recall-corpus-adapter.mjs';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
// 验收尺落点：优先 bench 主本，缺失回退旧路径。
const _bench50 = path.join(ROOT, 'audit/gate/bench/questions/extbrain-50q.jsonl');
const _def50 = fs.existsSync(_bench50) ? _bench50 : path.resolve(ROOT, 'tools/loops/extbrain/eval/extbrain-50q.jsonl');
const BANK = path.resolve(ROOT, argOf('--bank', _def50));
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/s9r-20261225/ingest/old-vs-new.jsonl'));
const MIN_REL = 0.18;

const bank = fs.readFileSync(BANK, 'utf8').replace(/^\uFEFF/, '').trim().split('\n')
  .filter(Boolean).map((l) => JSON.parse(l));

const newStats = indexStats();
const rows = [];
for (const item of bank) {
  let oldHits = [], oldErr = '';
  try {
    const h = recallHits(item.q, { top: 4 });
    if (h.error) oldErr = h.error;
    oldHits = h.hits || [];
  } catch (e) { oldErr = String(e && e.message || e); }
  const oldPass = oldHits.filter((h) => h.rel >= MIN_REL);

  let newRes, newErr = '';
  try { newRes = recallNewHits(item.q, { top: 4 }); }
  catch (e) { newErr = String(e && e.message || e); newRes = { hits: [] }; }
  const newHits = newRes.hits;

  rows.push({
    id: item.id, type: item.type, in_db: !!item.in_db, q: item.q,
    old_hits_n: oldHits.length,
    old_pass_rel: oldPass.length,
    old_max_rel: oldHits.length ? Math.max(...oldHits.map((h) => h.rel)) : 0,
    old_error: oldErr,
    new_blocks: newHits.length,
    new_pass_rel: newHits.length,
    new_max_rel: newHits.length ? Math.max(...newHits.map((h) => h.rel)) : 0,
    new_error: newErr,
    new_sources: [...new Set(newHits.map((h) => h.loc.file))],
  });
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

const sum = (a) => a.reduce((x, y) => x + y, 0);
const inDb = rows.filter((r) => r.in_db);
const ctrl = rows.filter((r) => !r.in_db);
console.log(`[compare] 题数=${rows.length} 新语料块数=${newStats.chunks}`);
console.log(`[compare] in_db: 旧 hits=${sum(inDb.map(r => r.old_hits_n))} 旧过门槛=${sum(inDb.map(r => r.old_pass_rel))} | 新块=${sum(inDb.map(r => r.new_blocks))} 新过门槛=${sum(inDb.map(r => r.new_pass_rel))}`);
console.log(`[compare] 对照: 旧过门槛=${sum(ctrl.map(r => r.old_pass_rel))} 新过门槛=${sum(ctrl.map(r => r.new_pass_rel))}`);
for (const r of ctrl) console.log(`  ${r.id}: 旧=${r.old_pass_rel} 新=${r.new_pass_rel} ${r.new_sources.join(';') || ''}`);
console.log(`[compare] 落盘=${OUT}`);
