#!/usr/bin/env node
// s9-metrics.mjs —— S9 的**效率硬指标**（不靠判分，靠数数）
//
// 为什么单列：效率是"省了多少字/多少无关上下文/多少延迟"，交给模型判会变成印象分。
// 这里只算能从文件里复算的数：答案字数、注入字符、耗时、以及相对 full-context 的倍数。
//
// 输入（两版答案 jsonl，每行至少 {id,q,answer}；有余字段更好）：
//   --a a.jsonl   现状臂
//   --b b.jsonl   对照臂（融合版 / 全量读历史版，取决于用户怎么定）
// 可选字段：inject_chars（这次注入给模型的上下文字符数）、ms（端到端耗时）、tokens（若已统计）
//
// 用法：
//   node tools/loops/extbrain/s9-metrics.mjs --a a.jsonl --b b.jsonl --out workspace/state/extbrain/s9/效率.json
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

const AF = path.resolve(ROOT, argOf('--a', ''));
const BF = path.resolve(ROOT, argOf('--b', ''));
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/效率.json'));
const FULLCTX = Number(argOf('--full-context-chars', 2285824)); // 默认取 S8 实测全文上下文字符

if (!AF || !fs.existsSync(AF) || !BF || !fs.existsSync(BF)) {
  console.error('用法：node tools/loops/extbrain/s9-metrics.mjs --a <现状.jsonl> --b <对照.jsonl> --out <效率.json>');
  process.exit(2);
}

const readJ = (p) => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const a = readJ(AF), b = readJ(BF);
const byId = new Map(b.map(r => [r.id, r]));

const q = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]; };
const sum = (x) => x.reduce((p, c) => p + c, 0);
const estTok = (s) => Math.round(String(s || '').length / 1.6); // 中文粗估：1 token ≈ 1.6 字符

function armStats(rows, key) {
  const chars = rows.map(r => String(r.answer || '').length);
  const inject = rows.map(r => Number(r.inject_chars || 0));
  const ms = rows.map(r => Number(r.ms || 0));
  const toks = rows.map(r => Number(r.tokens || estTok(r.answer)));
  return {
    n: rows.length,
    answer_chars_sum: sum(chars), answer_chars_p50: q(chars, 0.5), answer_chars_mean: +(sum(chars) / (rows.length || 1)).toFixed(1),
    inject_chars_sum: sum(inject), inject_chars_p50: q(inject, 0.5),
    answer_tokens_est_sum: sum(toks),
    ms_p50: q(ms, 0.5), ms_p95: q(ms, 0.95),
    arm: key,
  };
}

const A = armStats(a, 'a'), B = armStats(b.filter(r => byId.has(r.id)), 'b');
const paired = a.filter(r => byId.has(r.id)).map(r => {
  const x = byId.get(r.id);
  return {
    id: r.id,
    a_chars: String(r.answer || '').length, b_chars: String(x.answer || '').length,
    a_inject: Number(r.inject_chars || 0), b_inject: Number(x.inject_chars || 0),
    a_ms: Number(r.ms || 0), b_ms: Number(x.ms || 0),
  };
});

const report = {
  at: new Date().toISOString(),
  files: { a: AF, b: BF },
  pairs: paired.length,
  stats: { a: A, b: B },
  deltas: {
    answer_chars_mean_ratio: A.answer_chars_mean ? +(B.answer_chars_mean / A.answer_chars_mean).toFixed(3) : null,
    inject_chars_sum_ratio: A.inject_chars_sum ? +(B.inject_chars_sum / A.inject_chars_sum).toFixed(3) : null,
    ms_p95_ratio: A.ms_p95 ? +(B.ms_p95 / A.ms_p95).toFixed(3) : null,
    vs_full_context: {
      full_context_chars: FULLCTX,
      a_ratio: A.inject_chars_sum ? +(FULLCTX / (A.inject_chars_sum / (A.n || 1))).toFixed(2) : null,
      b_ratio: B.inject_chars_sum ? +(FULLCTX / (B.inject_chars_sum / (B.n || 1))).toFixed(2) : null,
    },
  },
  paired,
  note: '效率只看可复算的数：字数/注入字符/耗时；ratio > 1 表示 b 臂更贵。',
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

process.stdout.write([
  `[S9-metrics] 配对 ${report.pairs} 条`,
  `答案均长：a ${A.answer_chars_mean} 字 / b ${B.answer_chars_mean} 字（b/a = ${report.deltas.answer_chars_mean_ratio}）`,
  `注入字符合计：a ${A.inject_chars_sum} / b ${B.inject_chars_sum}（b/a = ${report.deltas.inject_chars_sum_ratio}）`,
  `p95 耗时：a ${A.ms_p95}ms / b ${B.ms_p95}ms（b/a = ${report.deltas.ms_p95_ratio}）`,
  `相对全量上下文：a 省 ${report.deltas.vs_full_context.a_ratio}×，b 省 ${report.deltas.vs_full_context.b_ratio}×`,
  `落盘=${OUT}`,
].join('\n') + '\n');
