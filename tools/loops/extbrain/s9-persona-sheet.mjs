#!/usr/bin/env node
// s9-persona-sheet.mjs —— 外脑融合 S9「人评 lane」的取卷机：只出卷，不含映射
//
// 用户只评一件事：**拟人性**——像不像她、语气/称呼/掂量轻重的分寸对不对。
// 客观项（记忆用对没、有没有编）由 s9-judge.mjs 交给另一个模型，用户不用重复评。
//
// 输出两份（都放在盲包目录下，判分人可放心看）：
//   拟人性-答卷.md   —— 逐题列出题目与两版答案，供用户对照着读
//   拟人性-打分.csv  —— 空表：no, like_1(1-5), like_2(1-5), winner(1/2/tie), note
//
// 用法：node tools/loops/extbrain/s9-persona-sheet.mjs --blind workspace/state/extbrain/s9/blind/judge-1.csv --out workspace/state/extbrain/s9
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const BLIND = path.resolve(ROOT, argOf('--blind', 'workspace/state/extbrain/s9/blind/judge-1.csv'));
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/s9'));

function parseCsv(text) {
  const rows = []; let row = [], cell = '', inQ = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQ) { if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else inQ = false; } else cell += ch; }
    else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (ch === '\r') { }
      else cell += ch;
    }
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = rows.shift() || [];
  return rows.filter(r => r.length).map(r => { const o = {}; head.forEach((h, i) => o[h.trim()] = r[i]); return o; });
}

const rows = parseCsv(fs.readFileSync(BLIND, 'utf8'));
fs.mkdirSync(OUT, { recursive: true });

const md = ['# 拟人性盲评答卷（只评"像不像她"，不评对错）', '',
  '> 客观项（记忆用对没、有没有编造）已交给另一个模型，你不要重复评，避免两边互相污染。',
  '> 评分口径：5=像她本人、分寸和称呼都对；3=像但有几处不像；1=明显不是她（博物馆讲解员/客服腔/用力过猛）。',
  '> 两边一样好就填 tie，别硬选。', ''];
for (const r of rows) {
  md.push(`## 第 ${r.no} 题｜${r.q}`, '', '**1 号位**', '', '```text', r.answer_1 || '', '```', '',
    '**2 号位**', '', '```text', r.answer_2 || '', '```', '');
}
md.push('---', '评完请把分数填进 `拟人性-打分.csv`，不要翻开 `sealed-map.json`。');
fs.writeFileSync(path.join(OUT, '拟人性-答卷.md'), '\ufeff' + md.join('\n'), 'utf8');

const csv = ['\ufeffno,like_1(1-5),like_2(1-5),winner(1/2/tie),note']
  .concat(rows.map(r => `${r.no},,,,`)).join('\r\n');
fs.writeFileSync(path.join(OUT, '拟人性-打分.csv'), csv, 'utf8');

process.stdout.write([
  `[S9-persona] 出卷 ${rows.length} 题`,
  `答卷：${path.join(OUT, '拟人性-答卷.md')}`,
  `打分表：${path.join(OUT, '拟人性-打分.csv')}`,
].join('\n') + '\n');
