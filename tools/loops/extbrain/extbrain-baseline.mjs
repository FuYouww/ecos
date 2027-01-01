#!/usr/bin/env node
// extbrain-baseline.mjs —— 外脑融合 S1「基线取证」量具（只读，不写生产状态）
//
// 为什么要有它：S2/S3/S7 的所有"变好"都是相对这一份基线说的；没有它，
// 后面任何"命中多了 50%"都是嘴上的话。本脚本只做一件事：
//   21 道题（20 记忆题 + 1 反例题）× 一次召回 → top10 + 耗时 + 注入字符，全落盘。
//
// 三条硬规矩（继承 recall.mjs 的教训）：
//   1. 只读：不写 recall 注入台账以外任何东西（台账是 recall 自己的行为，不由本脚本控制）
//   2. 不抛错：任一道题失败只记 error 字段，整批照跑完
//   3. 可复算：命令、node 版本、库路径、索引块数全部写进 meta
//
// 用法：
//   node tools/loops/extbrain/extbrain-baseline.mjs
//   node tools/loops/extbrain/extbrain-baseline.mjs --bank tools/loops/extbrain/questions-20.json --out workspace/state/extbrain/baseline-20261224.json
import fs from 'node:fs';
import path from 'node:path';
import { buildRecallSync, recallHits } from '../../../plugins/self-state/homeostasis/recall.mjs';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

const BENCH_ROOT = path.join(ROOT, 'audit/gate/bench');
function resolveBench(relBench, relLegacy) {
  const bench = path.resolve(BENCH_ROOT, relBench);
  return fs.existsSync(bench) ? bench : path.resolve(ROOT, relLegacy);
}
const BANK = path.resolve(ROOT, argOf('--bank', resolveBench('legacy/questions-20.json', 'tools/loops/extbrain/questions-20.json')));
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/baseline-20261224.json'));
const TOP = Number(argOf('--top', 10));
const MIN_REL = Number(argOf('--min-rel', 0.20));   // 2027-01-02 起默认跟随生产 recall.mjs 门槛 0.20；--min-rel 可覆盖

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const bank = JSON.parse(fs.readFileSync(BANK, 'utf8'));

// 冷启一次（真实冷启：进程内第一次调用会现建索引）
let cold = null;
try {
  const t0 = process.hrtime.bigint();
  const warmText = buildRecallSync('索引预热：这一条只为把快照建好，不参与评分');
  cold = { ms: +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1), chars: warmText.length };
} catch (e) { cold = { error: String(e && e.message || e) }; }

const rows = [];
let stats = null;
for (const item of bank.questions) {
  const t0 = process.hrtime.bigint();
  let text = '', hits = [], error = '';
  try {
    text = buildRecallSync(item.q);
    const h = recallHits(item.q, { top: TOP });
    if (h.error) error = h.error;
    hits = (h.hits || []).map(x => ({ seq: x.seq, src: x.src, rel: x.rel, decay: x.decay, eff: x.eff, head: x.text }));
    if (!stats && h.stats) stats = h.stats;
  } catch (e) { error = String(e && e.message || e); }
  const ms = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
  const passRel = hits.filter(h => h.rel >= MIN_REL);
  rows.push({
    id: item.id, tag: item.tag, expect: item.expect, q: item.q,
    ms, inject_chars: text.length,
    recall_lines: text.split('\n').filter(l => l.startsWith('· ')).length,
    hits_n: hits.length,
    hits_pass_rel: passRel.length,          // 过生产相关性门槛的条数（"真命中"）
    max_rel: hits.length ? Math.max(...hits.map(h => h.rel)) : 0,
    hits,
    error,
  });
}

const mem = rows.filter(r => r.expect === 'memory');
const ctrl = rows.filter(r => r.expect === 'none');
const sum = (a) => a.reduce((x, y) => x + y, 0);
const q = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]; };

const result = {
  meta: {
    step: 'S1',
    at: now(),
    node: process.version,
    cmd: 'node tools/loops/extbrain/extbrain-baseline.mjs',
    bank: BANK, out: OUT,
    db: process.env.DSH_SOUL_DB || '__HOME__\\.dsh\\dsh-soul\\shared\\evolve.sqlite',
    top_k: TOP, min_rel: MIN_REL,
    index_stats: stats,
    cold,
    coverage_snapshot: 'workspace/state/evoke-coverage.jsonl 末行（同批复核见 audit 报告）',
  },
  summary: {
    n_memory: mem.length, n_control: ctrl.length,
    memory_hits_pass_rel_total: sum(mem.map(r => r.hits_pass_rel)),
    memory_hits_pass_rel_p50: q(mem.map(r => r.hits_pass_rel), 0.5),
    memory_hits_pass_rel_min: mem.length ? Math.min(...mem.map(r => r.hits_pass_rel)) : 0,
    zero_hit_questions: mem.filter(r => r.hits_pass_rel === 0).map(r => r.id),
    inject_chars_total: sum(rows.map(r => r.inject_chars)),
    inject_chars_p50: q(rows.map(r => r.inject_chars), 0.5),
    ms_p50: q(rows.map(r => r.ms), 0.5),
    ms_p95: q(rows.map(r => r.ms), 0.95),
    control_max_rel: ctrl.length ? Math.max(...ctrl.map(r => r.max_rel)) : null,
    control_hits_pass_rel: sum(ctrl.map(r => r.hits_pass_rel)),
  },
  rows,
};

// 反例门：库里没有的题，过门槛命中必须为 0
const cexPass = ctrl.every(r => r.hits_pass_rel === 0);
result.summary.counterexample_verdict = cexPass ? 'PASS(假阳=0)' : 'FAIL(打分机制硬凑)';

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');

const s = result.summary;
process.stdout.write([
  `[S1] 题数=${rows.length}（记忆 ${s.n_memory} + 反例 ${s.n_control}）`,
  `索引块数=${stats?.chunks ?? '?'} 冷启=${cold?.ms ?? '?'}ms`,
  `过门槛命中合计=${s.memory_hits_pass_rel_total} p50=${s.memory_hits_pass_rel_p50} min=${s.memory_hits_pass_rel_min}`,
  `零命中题=${s.zero_hit_questions.join(',') || '无'}`,
  `注入字符合计=${s.inject_chars_total} p50=${s.inject_chars_p50}`,
  `耗时 p50=${s.ms_p50}ms p95=${s.ms_p95}ms`,
  `反例题 max_rel=${s.control_max_rel} → ${s.counterexample_verdict}`,
  `落盘=${OUT}`,
].join('\n') + '\n');
