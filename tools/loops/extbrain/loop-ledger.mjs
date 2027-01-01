#!/usr/bin/env node
// loop-ledger.mjs —— 外脑闭环留痕台账（只追加，不重写）
//
// 一条知识从产生到被用上的每一步写成机器可读的一行，schema 字段名固定：
//   {ts, run_id, stage, index_sha, question, block_id, rel, source_file,
//    start_line, end_line, citation_ok, note}
//
// 字段口径：
//   · stage       produce | ingest | recall | answer | trace
//   · index_sha   索引文件 sha256；recall/answer 阶段必填（回答必须能指出哪版索引）
//   · block_id / rel / source_file / start_line / end_line
//                 命中块定位；未命中时 block_id=null，出处字段=null
//   · citation_ok  true = 块定位到文件 + 行区间；false = 有块但落不到出处；null = 未涉及块
//   · note        自由文本（分支判别、欠账、补登说明等）
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/loop-ledger.mjs --row '<json>'
//   node tools/loops/extbrain/loop-ledger.mjs --from-audit <audit.json> --run-id <id>
//   node tools/loops/extbrain/loop-ledger.mjs --ledger <path> --row '<json>'
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, STATE_WS } from './recall-corpus-build.mjs';

export const LEDGER_PATH = process.env.DSH_LOOP_LEDGER
  || path.join(STATE_WS, 'extbrain', 'loop-ledger.jsonl');

export const STAGES = ['produce', 'ingest', 'recall', 'answer', 'trace'];

// 统一时间戳口径：瞬时值不变，墙钟固定渲染为 +08:00（不再写 UTC `Z`，避免台账 Z / +08:00 混排）。
export function isoLocal(d = new Date()) {
  const offMs = 8 * 3600 * 1000;
  const t = new Date(new Date(d).getTime() + offMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`
    + `T${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}.`
    + `${String(t.getUTCMilliseconds()).padStart(3, '0')}+08:00`;
}

const INDEX_FILE = process.env.DSH_CORPUS_INDEX
  || path.resolve(ROOT, 'workspace/state/extbrain/recall-corpus-index.jsonl');

export function indexSha256() {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(INDEX_FILE)).digest('hex');
  } catch {
    return 'unverified';
  }
}

export function normalizeRow(input = {}) {
  const row = {
    ts: input.ts || isoLocal(),
    run_id: input.run_id ?? null,
    stage: input.stage ?? null,
    index_sha: input.index_sha ?? null,
    question: input.question ?? null,
    block_id: input.block_id ?? null,
    rel: input.rel ?? null,
    source_file: input.source_file ?? null,
    start_line: input.start_line ?? null,
    end_line: input.end_line ?? null,
    citation_ok: input.citation_ok ?? null,
    note: input.note ?? null,
  };
  return row;
}

export function validateRow(row) {
  const errs = [];
  if (!STAGES.includes(row.stage)) errs.push(`stage 非法: ${String(row.stage)}（允许 ${STAGES.join('/')}）`);
  if (!row.run_id) errs.push('run_id 必填');
  if ((row.stage === 'recall' || row.stage === 'answer') && !row.index_sha) {
    errs.push(`stage=${row.stage} 时 index_sha 必填（哪版索引必须可复算）`);
  }
  if (row.block_id) {
    if (!row.source_file || row.start_line == null || row.end_line == null) {
      errs.push('有 block_id 时 source_file / start_line / end_line 必填（出处不许只写题号）');
    }
  }
  if (row.citation_ok == null && row.block_id) {
    row.citation_ok = !!(row.source_file && row.start_line != null && row.end_line != null);
  }
  return errs;
}

// 追加一行或多行；返回落盘路径与写入行数。不重写既有内容。
export function appendLedger(rows, opts = {}) {
  const target = opts.ledger || LEDGER_PATH;
  const norm = (Array.isArray(rows) ? rows : [rows]).map(normalizeRow);
  for (const row of norm) {
    const errs = validateRow(row);
    if (errs.length) throw new Error('ledger 行校验失败: ' + errs.join('；'));
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const body = norm.map((r) => JSON.stringify(r)).join('\n') + (norm.length ? '\n' : '');
  fs.appendFileSync(target, body, 'utf8');
  return { ledger: target, appended: norm.length };
}

// 从 recall-audit 报告生成 recall 阶段留痕：每题一行；命中块逐块一行（rel 落块）。
export function rowsFromAudit(auditReport, run_id, opts = {}) {
  const index_sha = auditReport.meta?.index_sha256 || indexSha256();
  const rows = [];
  for (const item of auditReport.rows || []) {
    const a = item.audit || item;
    const q = a.q || item.q;
    const hits = a.recall?.hits || [];
    if (hits.length === 0) {
      rows.push(normalizeRow({
        run_id, stage: 'recall', index_sha, question: q,
        block_id: null, rel: null, source_file: null, start_line: null, end_line: null,
        citation_ok: false,
        note: `分类=${a.classification}；${a.reason || ''}`,
      }));
      continue;
    }
    for (const h of hits) {
      rows.push(normalizeRow({
        run_id, stage: 'recall', index_sha, question: q,
        block_id: h.block_id, rel: h.rel,
        source_file: h.source_file, start_line: h.start_line, end_line: h.end_line,
        citation_ok: true,
        note: `分类=${a.classification}；consistency=${h.consistency || ''}；实义bigram=${(h.content_grams || []).join('|')}`,
      }));
    }
  }
  return rows;
}

function main() {
  const argv = process.argv.slice(2);
  const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const ledger = argOf('--ledger', LEDGER_PATH);

  if (argv.includes('--row')) {
    const row = JSON.parse(argOf('--row', '{}'));
    const out = appendLedger(row, { ledger });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (argv.includes('--from-audit')) {
    const report = JSON.parse(fs.readFileSync(path.resolve(ROOT, argOf('--from-audit', '')), 'utf8'));
    const run_id = argOf('--run-id', '');
    if (!run_id) throw new Error('--run-id 必填');
    const rows = rowsFromAudit(report, run_id);
    const out = appendLedger(rows, { ledger });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.log(JSON.stringify({
    ledger: LEDGER_PATH,
    stages: STAGES,
    usage: 'node loop-ledger.mjs --row \'<json>\' | --from-audit <audit.json> --run-id <id>',
  }, null, 2));
}

if (process.argv[1] && process.argv[1].endsWith('loop-ledger.mjs')) main();
