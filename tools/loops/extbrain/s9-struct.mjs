#!/usr/bin/env node
// s9-struct.mjs —— 结构维度的"可数化"：不交模型判，只数可复算的东西（修复单第 3 项④）
//
// 为什么这么做：S9 两批实测里"结构"维度 10 对全平 / 9 平，模型给不出区分，
// 但这不等于两版结构一样——只是模型在"结论先行/分点带依据"这种模糊标准上下不了手。
// 这里改成四个能数出来的量：
//   conclusion_first : 第一句（结论句）是否在前 40 字内、且带结论词
//   bullets          : 分点行数
//   grounded         : 带出处（片段/卡片/文件:行号/来源）的句子占比
//   irrelevant       : 与问题字面重合度低（<0.25 二元组重合）的句子占比 —— 越高越说明"堆了无关块"
//
// 2026-12-25 隔离修复：
//   · 每题落 verdict（a胜/b胜/平）+ 达标项数 + 达标阈值，写入 struct-verdicts.csv；
//   · JSON 保留聚合 aWin/bWin/tie，并附逐题 verdicts 与 thresholds，可逐题复算；
//   · 结构维只走硬指标，模型判降为报告里的"交叉检查"，不参与本脚本胜负。
//
// 用法：node tools/loops/extbrain/s9-struct.mjs --a a.jsonl --b b.jsonl --out 结构.json [--csv struct-verdicts.csv]
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const A = path.resolve(ROOT, argOf('--a', ''));
const B = path.resolve(ROOT, argOf('--b', ''));
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/结构.json'));
const CSV = argOf('--csv', '');
if (!fs.existsSync(A) || !fs.existsSync(B)) { console.error('用法：--a <臂A.jsonl> --b <臂B.jsonl> [--out 结构.json] [--csv struct-verdicts.csv]'); process.exit(2); }

const readJ = (p) => fs.readFileSync(p, 'utf8').replace(/\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l.replace(/\uFEFF/, '')));

const CONCL = ['结论', '是', '不是', '没有', '不能', '应该', '原因', '因为', '所以', '答案', '定为', '判定'];
const GROUND = ['片段', '卡片', '来源', '行号', '@', '原文', '记录', '依据'];
const bullets = (t) => (t.match(/^\s*(?:[-·•*]|\d+[.、)]|①|②|③|④|⑤)/gmu) || []).length;

// 达标阈值（与 passOf 同源，写进产物供复算）
const THRESHOLDS = {
  conclusion_first: true,   // 第一句在前 40 字内且带结论词
  bullets_min: 2,           // 分点行数 ≥2
  grounded_min: 0.3,        // 出处句占比 ≥0.3
  irrelevant_max: 0.4,       // 无关句占比 ≤0.4
};

// 中文二元组，够用且不引依赖
function bigrams(s) { const t = s.replace(/[\s，。、；：！？"'（）()《》【】\-—…·]/g, ''); const g = new Set(); for (let i = 0; i + 1 < t.length; i++) g.add(t.slice(i, i + 2)); return g; }
function overlap(qSet, sent) { const s = bigrams(sent); if (!s.size) return 0; let hit = 0; for (const g of s) if (qSet.has(g)) hit++; return hit / s.size; }

function feats(q, ans) {
  const text = String(ans || '').trim();
  const sents = text.split(/[。！？\n]/).map(s => s.trim()).filter(s => s.length >= 4);
  const qSet = bigrams(q);
  const first = sents[0] || '';
  const conclusion_first = first.length <= 40 && CONCL.some(k => first.includes(k));
  const grounded = sents.filter(s => GROUND.some(k => s.includes(k))).length / Math.max(1, sents.length);
  const irrelevant = sents.filter(s => overlap(qSet, s) < 0.25).length / Math.max(1, sents.length);
  return { chars: text.length, sents: sents.length, conclusion_first, bullets: bullets(text), grounded: +grounded.toFixed(3), irrelevant: +irrelevant.toFixed(3) };
}

// 达标项数：四项里过几项
const passOf = (f) => ({
  conclusion_first: f.conclusion_first === true,
  bullets: f.bullets >= THRESHOLDS.bullets_min,
  grounded: f.grounded >= THRESHOLDS.grounded_min,
  irrelevant: f.irrelevant <= THRESHOLDS.irrelevant_max,
});
const passCount = (p) => Object.values(p).filter(Boolean).length;

const a = readJ(A), b = readJ(B);
const bById = new Map(b.map(r => [r.id, r]));
const pairs = a.filter(r => bById.has(r.id));
const mean = (arr, k) => +(arr.reduce((p, x) => p + (typeof x[k] === 'boolean' ? (x[k] ? 1 : 0) : x[k]), 0) / Math.max(1, arr.length)).toFixed(3);

const rows = pairs.map(r => {
  const fa = feats(r.q, r.answer), fb = feats(bById.get(r.id).q, bById.get(r.id).answer);
  const pa = passOf(fa), pb = passOf(fb);
  const ca = passCount(pa), cb = passCount(pb);
  const verdict = ca > cb ? 'a_win' : cb > ca ? 'b_win' : 'tie';
  const verdict_cn = ca > cb ? 'a胜' : cb > ca ? 'b胜' : '平';
  return { id: r.id, q: r.q.slice(0, 20), a: fa, b: fb, a_pass: pa, b_pass: pb, a_pass_count: ca, b_pass_count: cb, verdict, verdict_cn };
});
const parseA = rows.map(x => x.a), parseB = rows.map(x => x.b);

const summary = {
  a: { conclusion_first: mean(parseA, 'conclusion_first'), bullets: mean(parseA, 'bullets'), grounded: mean(parseA, 'grounded'), irrelevant: mean(parseA, 'irrelevant'), chars: mean(parseA, 'chars') },
  b: { conclusion_first: mean(parseB, 'conclusion_first'), bullets: mean(parseB, 'bullets'), grounded: mean(parseB, 'grounded'), irrelevant: mean(parseB, 'irrelevant'), chars: mean(parseB, 'chars') },
};
let aWin = 0, bWin = 0, tie = 0;
for (const r of rows) {
  if (r.verdict === 'a_win') aWin++; else if (r.verdict === 'b_win') bWin++; else tie++;
}

const report = {
  at: new Date().toISOString(), a: A, b: B, pairs: rows.length,
  thresholds: THRESHOLDS,
  summary, aWin, bWin, tie,
  rows,
  note: '结构只看可数的四项：结论先行/分点/出处占比/无关句占比；达标项数多者为胜；阈值见 thresholds。模型判不进本脚本胜负。',
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

if (CSV) {
  const cp = path.resolve(ROOT, CSV);
  fs.mkdirSync(path.dirname(cp), { recursive: true });
  const head = ['id', 'q', 'a_pass_count', 'b_pass_count', 'a_conclusion_first', 'a_bullets', 'a_grounded', 'a_irrelevant', 'b_conclusion_first', 'b_bullets', 'b_grounded', 'b_irrelevant', 'verdict', 'verdict_cn'];
  const lines = [head.join(',')];
  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  for (const r of rows) {
    lines.push([r.id, esc(r.q), r.a_pass_count, r.b_pass_count,
      r.a.conclusion_first, r.a.bullets, r.a.grounded, r.a.irrelevant,
      r.b.conclusion_first, r.b.bullets, r.b.grounded, r.b.irrelevant,
      r.verdict, r.verdict_cn].map(esc).join(','));
  }
  fs.writeFileSync(cp, '\ufeff' + lines.join('\r\n'), 'utf8');
}

console.log(`[S9-struct] 配对 ${rows.length} 对`);
console.log(`  a臂: 结论先行 ${summary.a.conclusion_first} 分点 ${summary.a.bullets} 出处 ${summary.a.grounded} 无关句 ${summary.a.irrelevant} 字数 ${summary.a.chars}`);
console.log(`  b臂: 结论先行 ${summary.b.conclusion_first} 分点 ${summary.b.bullets} 出处 ${summary.b.grounded} 无关句 ${summary.b.irrelevant} 字数 ${summary.b.chars}`);
console.log(`  结构硬判 a胜 ${aWin} / b胜 ${bWin} / 平 ${tie}`);
console.log(`落盘=${OUT}` + (CSV ? `\nCSV=${path.resolve(ROOT, CSV)}` : ''));
