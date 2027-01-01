#!/usr/bin/env node
// route-record.mjs —— 路由记账的包装记录点（观察 / 真实执行落账 / 直接补登）
//
// 定位（2026-12-25 主线4 靶子3）：只做记录层，不接智能路由。
//   · 候选集 / 分数 / 排序全部来自既有 route()（读能力矩阵）与 sift()（关键词预筛），
//     本脚本不新增规则、权重、阈值、top、min-rel；
//   · `observe` 只出决策包（候选→选中→依据），不写账本；
//   · `run` 才真的执行被选中通道对应的命令，回填真实参数 / 结果 / 耗时 / 是否回退，落一条 decision 记录；
//   · `record` 直接补登一行（供外部已完成的选择回填）。
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/route-record.mjs observe --question "问题文本" [--run-id id] [--task-id id] [--ledger <path>]
//   node tools/loops/extbrain/route-record.mjs run --question "问题文本" --run-id id --task-id id --exec node probe.mjs [--ledger <path>]
//   node tools/loops/extbrain/route-record.mjs record --row '<json>' [--ledger <path>]

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { route } from '../capability-router.mjs';
import { sift } from '../tool-sift.mjs';
import { appendLedger, LEDGER_PATH, normalizeRow, recordObservation } from './route-ledger.mjs';
import { ROOT } from './recall-corpus-build.mjs';

function tail(s, n = 300) {
  const t = String(s == null ? '' : s).trim();
  return t.length > n ? '…' + t.slice(-n) : t;
}

// 既有规则下出决策包：候选（sift 分数 + router 未否决）、选中 top1、依据。不执行工具。
export function observe(question) {
  const q = String(question || '');
  const res = route(q);
  const siftRes = sift(q, undefined, 3);
  const siftNames = (siftRes.detail || []).map((d) => d.name);
  const candidates = [
    ...(siftRes.detail || []).map((d) => ({
      id: d.name, source: 'sift', score: d.score,
      reason: '关键词命中: ' + (d.hits || []).join(','),
    })),
    ...res.candidates.filter((c) => !siftNames.includes(c)).map((c) => ({
      id: c, source: 'router', score: null, reason: '矩阵未否决；sift 关键词无命中',
    })),
  ];
  const topSift = siftNames.find((n) => res.candidates.includes(n));
  const chosen = topSift
    ? { id: topSift, source: 'sift' }
    : { id: res.candidates[0], source: 'router' };
  const firedText = res.fired.map((f) => f.tool + '(' + f.effect + ')').join(',') || '无';
  const why = {
    rule: '既有矩阵否决 + sift 关键词排序（记录层未改规则）',
    evidence: `fired: ${firedText}; blocked: ${res.blocked.join(',')}; skipped: ${res.skipped.length}; fallback: ${res.fallback}`,
    text: chosen.source === 'sift'
      ? `${chosen.id} 在候选集内，按既有 sift 关键词排序取 top1；router 本身不执行工具`
      : `sift 关键词无命中，${chosen.id} 为矩阵未否决候选首位；router 本身不执行工具`,
  };
  return { res, siftRes, candidates, chosen, why };
}

// 真执行被选中通道对应的命令，回填结果后落一条 decision 记录。
export function run(question, execArgv, opts = {}) {
  const obs = observe(question);
  if (!execArgv || !execArgv.length) throw new Error('run 需要 --exec <命令及参数>');

  const started = Date.now();
  const spawnRes = spawnSync(execArgv[0], execArgv.slice(1), {
    cwd: ROOT, encoding: 'utf8', shell: false,
  });
  const elapsedMs = Date.now() - started;
  const ok = spawnRes.status === 0;
  const outTail = tail(spawnRes.stdout, 300);
  const errTail = tail(spawnRes.stderr, 300);

  const row = normalizeRow({
    run_id: opts.run_id || null,
    task_id: opts.task_id || null,
    question,
    candidates: obs.candidates,
    chosen: obs.chosen,
    why: obs.why,
    params: { exec: execArgv, cwd: ROOT, invoked_argv: process.argv.slice(2) },
    result: {
      ok,
      outcome: ok ? `exit 0；${outTail.slice(0, 160)}` : `exit ${spawnRes.status}；${(errTail || outTail).slice(0, 160)}`,
      fallback: !!obs.res.fallback,
      note: errTail ? 'stderr: ' + errTail : null,
      elapsed_ms: elapsedMs,
    },
    note: opts.note || null,
  });
  appendLedger(row, { ledger: opts.ledger || LEDGER_PATH });
  return row;
}

function parseArgv(argv) {
  const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  return { argOf };
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const rest = argv.slice(1);
  const { argOf } = parseArgv(rest);
  const ledger = argOf('--ledger', LEDGER_PATH);
  const question = argOf('--question', '');
  const runId = argOf('--run-id', null);
  const taskId = argOf('--task-id', null);
  const note = argOf('--note', null);

  if (cmd === 'observe') {
    const obs = observe(question);
    const packet = { question, candidates: obs.candidates, chosen: obs.chosen, why: obs.why };
    if (rest.includes('--ledger')) {
      recordObservation({
        run_id: runId || ('obs_' + Date.now()), task_id: taskId, question,
        candidates: obs.candidates, chosen: obs.chosen, why: obs.why,
        params: { question, invoked_argv: rest },
        result: { ok: null, outcome: 'observe 未执行工具，结果未回填', fallback: !!obs.res.fallback, note: 'observation' },
      }, { ledger });
    }
    console.log(JSON.stringify(packet, null, 2));
    return;
  }

  if (cmd === 'run') {
    const ei = rest.indexOf('--exec');
    if (ei < 0) throw new Error('run 需要 --exec <命令及参数>');
    const execArgv = rest.slice(ei + 1);
    const row = run(question, execArgv, { run_id: runId, task_id: taskId, note, ledger });
    console.log(JSON.stringify(row, null, 2));
    return;
  }

  if (cmd === 'record') {
    const row = JSON.parse(argOf('--row', '{}'));
    const out = appendLedger(row, { ledger });
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  console.log(JSON.stringify({
    ledger: LEDGER_PATH,
    usage: 'observe --question q | run --question q --run-id id --exec a b | record --row \'<json>\'',
  }, null, 2));
}

if (process.argv[1] && process.argv[1].endsWith('route-record.mjs')) main();
