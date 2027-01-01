#!/usr/bin/env node
// route-trace.mjs —— 按 run_id / task_id 汇总路由决策时序表（只读账本，不改写）
//
// 读 route-ledger.jsonl，分组、按 ts 排序，回答「候选集 → 选中 → 为什么 → 参数 → 结果」。
// 另给 `--top-misselect`：最常被误选前三名的口径。样本不足时明说「样本不足，不出榜」，不编排名。
//
// 误选口径（v1，暂定，未接 ground truth）：
//   · 误选记录 = decision 记录中 result.ok === false（被选中通道真实执行失败）的条目；
//   · 误选对象 = 该记录的 chosen.id；按被选中次数降序，取前三名；
//   · result.fallback=true（路由回退到兜底通道）单列统计，不计入误选频次；
//   · observation 记录（未执行）不计入任何成败统计。
// 出榜条件（统计意义下限，防止小样本编榜）：
//   · 样本总数 ≥ 10 且 失败记录 ≥ 3，才出前三名榜；
//   · 不满足时分两类说明：样本 <10 报「样本不足」；样本达标但失败 <3 报「失败不足」；
//     均附样本数 / 失败数 / 阈值，判定逻辑不变。
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/route-trace.mjs [--run-id <id>] [--task-id <id>] [--format md|json] [--out <file>]
//   node tools/loops/extbrain/route-trace.mjs --top-misselect [--format md|json]

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STATE_WS } from './recall-corpus-build.mjs';

const LEDGER_DEFAULT = process.env.DSH_ROUTE_LEDGER
  || path.join(STATE_WS, 'extbrain', 'route-ledger.jsonl');

// 出榜门槛（写死口径，集中在一处；防小样本编榜）：
//   decision 样本 ≥ MIN_SAMPLES 且 失败记录 ≥ MIN_FAILURES，才出前三名误选榜；否则只报「样本不足，不出榜」。
const MIN_SAMPLES = 10;
const MIN_FAILURES = 3;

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

export function filterRows(rows, { runId, taskId } = {}) {
  return rows
    .filter((r) => (!runId || r.run_id === runId))
    .filter((r) => (!taskId || r.task_id === taskId))
    .slice()
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
}

// 误选榜：返回 { eligible, sample_size, fail_count, fallback_count, observation_count, correction_count, ranking, note }
// 只统计 kind=decision 的记录；observation（未执行）、correction（更正注解）均不计入样本/失败/回退。
export function misselectRanking(rows) {
  const decisions = rows.filter((r) => r.kind === 'decision');
  const observations = rows.filter((r) => r.kind === 'observation').length;
  const corrections = rows.filter((r) => r.kind === 'correction').length;
  const fails = decisions.filter((r) => r.result && r.result.ok === false);
  const fallback = decisions.filter((r) => r.result && r.result.fallback === true);
  const counts = new Map();
  for (const f of fails) {
    const id = f.chosen && f.chosen.id;
    if (!id) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const ranking = [...counts.entries()]
    .map(([id, n]) => ({ chosen: id, fail_count: n }))
    .sort((a, b) => b.fail_count - a.fail_count || a.chosen.localeCompare(b.chosen))
    .slice(0, 3);

  const sampleSize = decisions.length;
  const eligible = sampleSize >= MIN_SAMPLES && fails.length >= MIN_FAILURES;
  const sampleLow = sampleSize < MIN_SAMPLES;
  const failLow = fails.length < MIN_FAILURES;
  const note = eligible
    ? `样本 ${sampleSize}、失败 ${fails.length}，达到出榜门槛（≥${MIN_SAMPLES} 样本且 ≥${MIN_FAILURES} 失败）`
    : (sampleLow && failLow
      ? `样本不足，不出榜（decision 样本 ${sampleSize} < ${MIN_SAMPLES}；失败 ${fails.length} < ${MIN_FAILURES}）`
      : sampleLow
        ? `样本不足，不出榜（decision 样本 ${sampleSize} < ${MIN_SAMPLES}；失败 ${fails.length} ≥ ${MIN_FAILURES}）`
        : `样本达标但失败不足，不出榜（decision 样本 ${sampleSize} ≥ ${MIN_SAMPLES}；失败 ${fails.length} < ${MIN_FAILURES}）`);
  return {
    eligible, sample_size: sampleSize, fail_count: fails.length,
    fallback_count: fallback.length, observation_count: observations, correction_count: corrections,
    ranking: eligible ? ranking : [], note,
    threshold: { min_samples: MIN_SAMPLES, min_failures: MIN_FAILURES },
  };
}

export function traceSteps(rows) {
  let prevMs = null;
  return rows.map((r, i) => {
    const ms = Date.parse(r.ts);
    const gapMs = prevMs == null ? null : Number((ms - prevMs).toFixed(1));
    prevMs = ms;
    const cand = (r.candidates || []).map((c) =>
      `${c.id}${c.score != null ? '(' + c.score + ',' + c.source + ')' : '(' + c.source + ')'}`).join(' ');
    const res = r.result || {};
    const corr = r.correction || null;
    const isCorr = r.kind === 'correction';
    return {
      seq: i + 1,
      ts: r.ts,
      gap_ms: gapMs,
      run_id: r.run_id,
      task_id: r.task_id,
      target_run_id: r.target_run_id ?? null,
      question: r.question,
      candidates: cand,
      chosen: isCorr ? `更正注解 → ${r.target_run_id || r.run_id}` : (r.chosen ? `${r.chosen.id}（${r.chosen.source}）` : '—'),
      why: isCorr
        ? `[更正 ${corr?.field || '?'}] ${corr?.note || ''}`
        : (r.why ? `${r.why.rule || ''}${r.why.evidence ? '；' + r.why.evidence : ''}；${r.why.text || ''}` : '—'),
      params: r.params,
      result: {
        ok: res.ok == null ? '未执行' : res.ok,
        outcome: res.outcome || null,
        fallback: !!res.fallback,
        elapsed_ms: res.elapsed_ms ?? null,
        note: res.note || null,
      },
      correction: corr,
      kind: r.kind || 'decision',
      note: r.note || null,
    };
  });
}

function toMarkdown(steps, mis, filters) {
  const head = `# 路由决策时序表${filters.runId ? ' · run_id=' + filters.runId : ''}${filters.taskId ? ' · task_id=' + filters.taskId : ''}\n\n共 ${steps.length} 条记录。\n`;
  const cols = ['#', '时刻', 'run_id', 'task_id', '问题', '候选(分,源)', '选中', '依据', '结果', '耗时ms'];
  const lines = [head, '| ' + cols.join(' | ') + ' |', '|' + cols.map(() => '---').join('|') + '|'];
  for (const t of steps) {
    const res = `${t.result.ok}${t.result.fallback ? ' / 回退' : ''}${t.result.outcome ? '；' + t.result.outcome : ''}`;
    const cell = (v) => String(v == null ? '—' : v).replace(/\|/g, '/').slice(0, 120);
    lines.push('| ' + [
      t.seq, t.ts, cell(t.run_id), cell(t.task_id), cell(t.question), cell(t.candidates),
      cell(t.chosen), cell(t.why), cell(res), t.result.elapsed_ms == null ? '—' : t.result.elapsed_ms,
    ].join(' | ') + ' |');
  }
  if (mis) {
    lines.push('', `## 最常被误选前三名（v1 口径）`, '', `- ${mis.note}`);
    if (mis.eligible) {
      lines.push('', '| 排名 | 选中工具 | 失败次数 |', '|---|---|---|');
      mis.ranking.forEach((r, i) => lines.push(`| ${i + 1} | ${r.chosen} | ${r.fail_count} |`));
    }
    lines.push('', `- 回退记录 ${mis.fallback_count} 条；未执行观察记录 ${mis.observation_count} 条；更正注解 ${mis.correction_count} 条（均不计入误选频次）。`);
  }
  return lines.join('\n') + '\n';
}

function main() {
  const argv = process.argv.slice(2);
  const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const ledger = argOf('--ledger', LEDGER_DEFAULT);
  const runId = argOf('--run-id', null);
  const taskId = argOf('--task-id', null);
  const format = argOf('--format', 'md');
  const out = argOf('--out', null);
  const wantMis = argv.includes('--top-misselect');

  const rows = readLedger(ledger);
  const filtered = filterRows(rows, { runId, taskId });
  const steps = traceSteps(filtered);
  const mis = wantMis ? misselectRanking(filtered) : null;

  let payload;
  if (format === 'json') {
    payload = JSON.stringify({ ledger, filters: { runId, taskId }, total: steps.length, steps, misselect: mis }, null, 2);
  } else {
    payload = toMarkdown(steps, mis, { runId, taskId });
  }

  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(ROOT, out)), { recursive: true });
    fs.writeFileSync(path.resolve(ROOT, out), payload, 'utf8');
    process.stdout.write(`[route-trace] 记录=${steps.length} 落盘=${out}\n`);
  } else {
    console.log(payload);
  }
}

if (process.argv[1] && process.argv[1].endsWith('route-trace.mjs')) main();
