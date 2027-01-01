#!/usr/bin/env node
// s9-learn.mjs —— 盲评之后的"对比→学习"：把结果翻成能改的下一步，而不是一份好看的分表
//
// 用户 18:40 的要求：效率与结构的优化 + 记忆之外的其他功能，都要自己再对比看一下、学习一下。
// 所以这一步不是给结论收尾，而是产出三张卡（可直接进经验库/交接单）：
//   ① 差距卡：每维差多少、差在哪几对上（附模型给的原话）
//   ② 原因假设卡：可能的原因（**必须标 unverified**，除非有硬指标支撑）
//   ③ 下一步卡：一步一个可验动作 + 验收线 + 反例（能把自己判死的测试）
//
// 输入：--dir <S9目录>（读 S9-结项报告.json、judge-1-scores.jsonl、效率.json 若存在）
// 输出：<dir>/复盘-学习卡.md 与 复盘-学习卡.json（只写这里，不碰 knowledge/ 真源）
//
// 用法：node tools/loops/extbrain/s9-learn.mjs --dir workspace/state/extbrain/s9-20261224
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const DIR = path.resolve(ROOT, argOf('--dir', 'workspace/state/extbrain/s9'));

const DIM_CN = { memory: '记忆准确性', structure: '结构', function: '功能', efficiency: '效率' };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const readJsonl = (p) => { try { return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

const report = readJson(path.join(DIR, 'S9-结项报告.json'));
const scores = readJsonl(path.join(DIR, 'judge-1-scores.jsonl'));
const metrics = readJson(path.join(DIR, '效率.json'));
const sealed = readJson(path.join(DIR, 'sealed-map.json'));

if (!report) { console.error('缺 S9-结项报告.json：先跑 s9-report.mjs'); process.exit(2); }
const fusedAt = new Map((sealed?.map || []).map(m => [Number(m.no), m.fused_is]));

// 差距卡：逐维算融合版与另一版的分差，挑差最大的三对
const gaps = {};
for (const k of Object.keys(DIM_CN)) {
  const rows = scores.filter(s => s.dims?.[k] && Number.isFinite(s.dims[k]['1']) && Number.isFinite(s.dims[k]['2']));
  if (!rows.length) { gaps[k] = { n: 0, note: '没有本维判分' }; continue; }
  const meanA = rows.reduce((p, s) => p + s.dims[k]['1'], 0) / rows.length;
  const meanB = rows.reduce((p, s) => p + s.dims[k]['2'], 0) / rows.length;
  const per = rows.map(s => {
    const fusedIs = fusedAt.get(Number(s.no));
    const fusedScore = fusedIs === 1 ? s.dims[k]['1'] : s.dims[k]['2'];
    const otherScore = fusedIs === 1 ? s.dims[k]['2'] : s.dims[k]['1'];
    return { no: s.no, q: s.q, fused: fusedScore, other: otherScore, delta: fusedScore - otherScore, why_fused_lane: s.why?.[k] || '' };
  });
  per.sort((x, y) => x.delta - y.delta);
  gaps[k] = {
    n: rows.length,
    mean_1: +meanA.toFixed(2), mean_2: +meanB.toFixed(2),
    fused_mean: +((per.reduce((p, x) => p + x.fused, 0)) / per.length).toFixed(2),
    other_mean: +((per.reduce((p, x) => p + x.other, 0)) / per.length).toFixed(2),
    biggest_lose: per.slice(0, 2),
    biggest_win: per.slice(-2).reverse(),
  };
}

// 原因假设卡：只在有硬指标或可数证据时标 evidence，其余一律 unverified
const hypo = [];
for (const k of Object.keys(DIM_CN)) {
  const g = gaps[k];
  if (!g.n) continue;
  const diff = +(g.fused_mean - g.other_mean).toFixed(2);
  if (diff <= -0.5) hypo.push({ dim: k, claim: `融合版在「${DIM_CN[k]}」平均低 ${Math.abs(diff)} 分`, status: 'unverified', how: '先按最大差距对复看原文，再判断是提示词口径问题还是检索/注入问题' });
  else if (diff >= 0.5) hypo.push({ dim: k, claim: `融合版在「${DIM_CN[k]}」平均高 ${diff} 分`, status: 'unverified', how: '确认不是"写得更长"带来的错觉：对照效率卡字数' });
}
if (metrics?.deltas) {
  const d = metrics.deltas;
  hypo.push({ dim: 'efficiency', claim: `答案均长比 b/a = ${d.answer_chars_mean_ratio}，注入字符比 = ${d.inject_chars_sum_ratio}`, status: 'evidence', how: '见 效率.json paired 明细，可逐题复算' });
}

// 下一步卡：每维最多一条，必须带验收线 + 反例
const nextSteps = [];
for (const k of Object.keys(DIM_CN)) {
  const g = gaps[k];
  if (!g.n) continue;
  const diff = +(g.fused_mean - g.other_mean).toFixed(2);
  if (diff < 0) nextSteps.push({
    dim: k,
    action: `把「${DIM_CN[k]}」拉平：先复看 no=${g.biggest_lose.map(x => x.no).join('/')} 两对原文，定位是判据口径问题还是内容问题`,
    accept: `重跑同批 10 对，「${DIM_CN[k]}」平均差 ≥0 且最大单对不落后 2 分`,
    counterexample: '同一批里必须留 2 对"两版都该平"的题，若它们被判出胜负 → 判分口径噪声，退回',
  });
}
if (metrics?.deltas?.inject_chars_sum_ratio && metrics.deltas.inject_chars_sum_ratio > 1.2) {
  nextSteps.push({
    dim: 'efficiency',
    action: '压注入：b 臂注入字符明显偏多，先砍重复块与无关块（不是砍证据）',
    accept: '注入字符比 ≤1.2，且记忆准确性胜率不掉',
    counterexample: '砍完后如果 memory 胜率下降 >0.1 → 砍过头，回退并只保留重复块去重',
  });
}

const out = {
  at: new Date().toISOString(),
  dir: DIR,
  verdict: report.verdict,
  gaps,
  hypotheses: hypo,
  next_steps: nextSteps,
  rule: '原因假设除带 evidence 的一律标 unverified；下一步必须一步一动作、带验收线与反例。',
};
fs.writeFileSync(path.join(DIR, '复盘-学习卡.json'), JSON.stringify(out, null, 2), 'utf8');

const md = [
  `# 复盘与学习卡（${out.at.slice(0, 10)}）`, '',
  `**本批结论：${report.verdict}**（口径见 S9-结项报告.md）`, '',
  '## ① 差距卡（逐维）', '',
  '| 维度 | 判分数 | 融合版均分 | 另一版均分 | 差 | 最差两对 | 最好两对 |',
  '|---|---|---|---|---|---|---|',
  ...Object.keys(DIM_CN).filter(k => gaps[k]?.n).map(k => `| ${DIM_CN[k]} | ${gaps[k].n} | ${gaps[k].fused_mean} | ${gaps[k].other_mean} | ${(gaps[k].fused_mean - gaps[k].other_mean).toFixed(2)} | ${gaps[k].biggest_lose.map(x => `no${x.no}(${x.delta})`).join('、')} | ${gaps[k].biggest_win.map(x => `no${x.no}(+${x.delta})`).join('、')} |`),
  '',
  '## ② 原因假设卡（没证据的一律 unverified）', '',
  ...hypo.map(h => `- **[${h.status}]** ${h.claim} — 怎么查：${h.how}`), '',
  '## ③ 下一步卡（一步一动作，带验收线与反例）', '',
  ...nextSteps.map((s, i) => `${i + 1}. **${DIM_CN[s.dim] || s.dim}**：${s.action}\n   - 验收：${s.accept}\n   - 反例：${s.counterexample}`), '',
  '> 规矩：差距卡只引用可复算的判分；原因假设不标 evidence 就是没验证；下一步没反例不算下一步。',
].join('\n');
fs.writeFileSync(path.join(DIR, '复盘-学习卡.md'), '\ufeff' + md, 'utf8');

process.stdout.write([
  `[S9-learn] 结论=${report.verdict}`,
  `差距卡维度=${Object.keys(DIM_CN).filter(k => gaps[k]?.n).length} 假设=${hypo.filter(h => h.status === 'unverified').length} 条未验证 下一步=${nextSteps.length} 条`,
  `落盘：${path.join(DIR, '复盘-学习卡.md')}`,
].join('\n') + '\n');
