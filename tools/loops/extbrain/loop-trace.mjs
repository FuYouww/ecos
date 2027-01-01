#!/usr/bin/env node
// loop-trace.mjs —— 按 run_id 汇总闭环时序表（只读台账，不改写）
//
// 读 loop-ledger.jsonl，按 run_id 分组、按 ts 排序，回答「谁入库、哪版索引、
// 召回的 seq/rel、出处」：步骤、时刻、与上一步间隔、index_sha、命中块、出处、结论。
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/loop-trace.mjs --run-id <id> --format md
//   node tools/loops/extbrain/loop-trace.mjs --ledger <path> --run-id <id> --out <file>
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STATE_WS } from './recall-corpus-build.mjs';
import { isoLocal } from './loop-ledger.mjs';

const LEDGER_DEFAULT = process.env.DSH_LOOP_LEDGER
  || path.join(STATE_WS, 'extbrain', 'loop-ledger.jsonl');

export function readLedger(ledger = LEDGER_DEFAULT) {
  const rows = [];
  try {
    for (const line of fs.readFileSync(ledger, 'utf8').split('\n')) {
      const s = line.trim(); if (!s) continue;
      let d; try { d = JSON.parse(s); } catch { continue; }
      rows.push(d);
    }
  } catch { return []; }
  return rows;
}

export function traceRun(rows, runId) {
  const mine = rows
    .map((r, idx) => ({ r, idx }))
    .filter((x) => (!runId || x.r.run_id === runId))
    .sort((x, y) => (Date.parse(x.r.ts) - Date.parse(y.r.ts)) || (x.idx - y.idx))
    .map((x) => x.r);
  let prevMs = null;
  return mine.map((r, i) => {
    const ms = Date.parse(r.ts);
    const gapMs = prevMs == null ? null : Number((ms - prevMs).toFixed(1));
    prevMs = ms;
    return {
      seq: i + 1,
      stage: r.stage,
      ts: isoLocal(ms),
      gap_ms: gapMs,
      index_sha: r.index_sha,
      block_id: r.block_id,
      rel: r.rel,
      source_file: r.source_file,
      start_line: r.start_line,
      end_line: r.end_line,
      citation_ok: r.citation_ok,
      question: r.question,
      note: r.note,
    };
  });
}

function toMarkdown(trace, runId) {
  const head = `# 闭环时序表${runId ? ' · run_id=' + runId : ''}\n\n共 ${trace.length} 步。\n`;
  const cols = ['#', '阶段', '时刻', '间隔ms', '索引sha(前12)', '块id', 'rel', '出处文件:行', 'citation', '问题/备注'];
  const lines = [head, '| ' + cols.join(' | ') + ' |', '|' + cols.map(() => '---').join('|') + '|'];
  for (const t of trace) {
    const loc = t.source_file ? `${t.source_file}:${t.start_line}-${t.end_line}` : '—';
    const sha = t.index_sha ? String(t.index_sha).slice(0, 12) : '—';
    const note = [t.question || '', t.note || ''].filter(Boolean).join('；').replace(/\|/g, '/');
    lines.push('| ' + [
      t.seq, t.stage, t.ts, t.gap_ms == null ? '—' : t.gap_ms,
      sha, t.block_id || '—', t.rel == null ? '—' : t.rel, loc,
      t.citation_ok == null ? '—' : t.citation_ok, note.slice(0, 120),
    ].join(' | ') + ' |');
  }
  return lines.join('\n') + '\n';
}

function main() {
  const argv = process.argv.slice(2);
  const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const ledger = argOf('--ledger', LEDGER_DEFAULT);
  const runId = argOf('--run-id', null);
  const format = argOf('--format', 'md');
  const out = argOf('--out', null);

  const rows = readLedger(ledger);
  const trace = traceRun(rows, runId);
  const payload = format === 'json'
    ? JSON.stringify({ run_id: runId, ledger, steps: trace }, null, 2)
    : toMarkdown(trace, runId);

  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(ROOT, out)), { recursive: true });
    fs.writeFileSync(path.resolve(ROOT, out), payload, 'utf8');
    process.stdout.write(`[trace] 步数=${trace.length} 落盘=${out}\n`);
  } else {
    console.log(payload);
  }
}

if (process.argv[1] && process.argv[1].endsWith('loop-trace.mjs')) main();
