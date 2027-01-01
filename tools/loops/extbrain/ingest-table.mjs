#!/usr/bin/env node
// ingest-table.mjs —— 把 old-vs-new.jsonl 渲染成接线证明表 markdown（确定性，只读检索产物）
import fs from 'node:fs';
import path from 'node:path';
const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const SRC = path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/ingest/old-vs-new.jsonl');
const OUT = path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/ingest/_table.md');
const L = fs.readFileSync(SRC, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const lines = ['| 题号 | in_db | 旧 hits | 旧过门槛 | 新块 | 新过门槛 | 新命中来源(文件) |', '|---|---|---|---|---|---|---|'];
for (const r of L) {
  const src = [...new Set(r.new_sources.map((f) => f.split('/').pop()))].join('<br>') || '—';
  lines.push(`| ${r.id} | ${r.in_db ? '是' : '对照'} | ${r.old_hits_n} | ${r.old_pass_rel} | ${r.new_blocks} | ${r.new_pass_rel} | ${src} |`);
}
fs.writeFileSync(OUT, lines.join('\n') + '\n', 'utf8');
console.log(`rows=${L.length} -> ${OUT}`);
