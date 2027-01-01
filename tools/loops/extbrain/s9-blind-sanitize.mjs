#!/usr/bin/env node
// s9-blind-sanitize.mjs —— 盲表消毒（修复单第 3 项②）
//
// 目的：盲表答案副本里若出现可反推臂身份的措辞（随机卡片/注入块数量/片段为空/我检索到…），
// 判分人会据此猜到哪一版是"随机读臂"，破坏盲评。本脚本把这些措辞改成中性表述。
//
// 硬约束：
//   · 只改写盲表副本（answer_1/answer_2 两列），**原答 jsonl 一字不动**；
//   · 每一处改写都落台账（题号 + 槽位 + before + after + 命中规则）；
//   · 内置禁用词常量；--lint 扫盲表命中禁用词即 exit 1；
//   · 不代判拟人性、不改验收线。
//
// 用法：
//   消毒：node tools/loops/extbrain/s9-blind-sanitize.mjs --blind in.csv --out clean.csv \
//            [--ledger-md 改写台账.md] [--ledger-jsonl ledger.jsonl] [--origin-a a.jsonl --origin-b b.jsonl]
//   复检：node tools/loops/extbrain/s9-blind-sanitize.mjs --lint clean.csv
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

// ---- 禁用词表（脚本常量；同步写进台账 md 与 banned-words.json 清单）----
// 命中任意一条即判盲表未消毒干净。
const BANNED_PHRASES = [
  '随机卡片',        // 直接点出随机读臂
  '随机读',          // 同上
  '我检索到',        // 暴露检索动作/臂来源
  '片段为空',        // 以"有无片段"反向提示臂差异
  '哪张卡片',        // 提示注入物为卡片
  '哪份材料',        // 占位（不改写后不应出现，保留作回查）
];
// 数量型泄露："N 张/条 片段/卡片"——注入块数量对应不同臂，属可反推身份的线索。
const BANNED_PATTERNS = [
  /[一二三四五六七八九十\d]+张随机卡片/,
  /[一二三四五六七八九十\d]+张片段/,
  /[一二三四五六七八九十\d]+条片段/,
  /[一二三四五六七八九十\d]+张卡片/,
  /[一二三四五六七八九十\d]+条卡片/,
];

// ---- 改写规则：按顺序匹配；每条给中性替换，替换后不得再含禁用词 ----
const RULES = [
  { id: 'r2', re: /六张随机卡片/g, to: '若干份材料' },
  { id: 'r3', re: /[一二三四五六七八九十\d]+张随机卡片/g, to: '若干份材料' },
  { id: 'r4', re: /[一二三四五六七八九十\d]+张片段/g, to: '若干份材料' },
  { id: 'r5', re: /[一二三四五六七八九十\d]+条片段/g, to: '若干份材料' },
  { id: 'r6', re: /以上[一二三四五六七八九十\d]+张卡片/g, to: '以上材料' },
  { id: 'r7', re: /[一二三四五六七八九十\d]+张卡片/g, to: '若干份材料' },
  { id: 'r8', re: /片段为空/g, to: '所给材料为空' },
  { id: 'r9', re: /在哪次会话或哪张卡片里/g, to: '在哪次会话记录里' },
  { id: 'r10', re: /哪张卡片/g, to: '哪份记录' },
  { id: 'r1', re: /我检索到的?/g, to: '所给' },
  { id: 'r11', re: /随机卡片/g, to: '材料' },
];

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
      else if (ch === '\r') { } else cell += ch;
    }
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = rows.shift() || [];
  return { head, rows: rows.filter(r => r.length) };
}
const csvCell = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;

// 命中检测：返回所有命中位置（词/模式 + 命中片段）
function scanBanned(text) {
  const hits = [];
  for (const ph of BANNED_PHRASES) {
    let idx = text.indexOf(ph);
    while (idx >= 0) { hits.push({ kind: 'phrase', word: ph, at: idx }); idx = text.indexOf(ph, idx + 1); }
  }
  for (const re of BANNED_PATTERNS) {
    let from = 0, m;
    while ((m = re.exec(text.slice(from)))) {
      hits.push({ kind: 'pattern', word: m[0], at: from + m.index });
      from = from + m.index + m[0].length;
    }
  }
  return hits;
}

// 单格改写：返回 { text, changes: [{rule, match, before, after}] }
function sanitizeCell(text) {
  let out = String(text ?? '');
  const changes = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(out))) {
      const before = out;
      out = out.replace(rule.re, rule.to);
      changes.push({ rule: rule.id, match: m[0], before, after: out });
      rule.re.lastIndex = 0;
    }
  }
  return { text: out, changes };
}

// ---- lint 子命令：命中即 fail ----
if (argv.includes('--lint')) {
  const f = path.resolve(ROOT, argOf('--lint', ''));
  if (!fs.existsSync(f)) { console.error('缺 lint 文件：' + f); process.exit(2); }
  const { head, rows } = parseCsv(fs.readFileSync(f, 'utf8'));
  const all = [];
  rows.forEach((r) => r.forEach((c, i) => {
    const hits = scanBanned(c);
    if (hits.length) all.push({ no: r[0] || '?', col: head[i] || ('col' + i), hits: hits.map(h => h.word) });
  }));
  if (all.length) {
    console.error(`FAIL 盲表命中禁用词 ${all.length} 处：`);
    for (const h of all) console.error(`  no=${h.no} ${h.col}: ${h.hits.join('、')}`);
    process.exit(1);
  }
  console.log(`PASS lint：${rows.length} 题未命中禁用词。`);
  process.exit(0);
}

// ---- 消毒主流程 ----
const BLIND = path.resolve(ROOT, argOf('--blind', ''));
const OUT = path.resolve(ROOT, argOf('--out', ''));
const LEDGER_MD = argOf('--ledger-md', '');
const LEDGER_JSONL = argOf('--ledger-jsonl', '');
const ORIG_A = argOf('--origin-a', '');
const ORIG_B = argOf('--origin-b', '');
if (!BLIND || !fs.existsSync(BLIND)) { console.error('用法：--blind <in.csv> --out <clean.csv> [--ledger-md ...] [--origin-a ...] [--origin-b ...]'); process.exit(2); }

const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const originBefore = {};
for (const [tag, p] of [['a', ORIG_A], ['b', ORIG_B]]) {
  if (p && fs.existsSync(p)) originBefore[tag] = { file: p, sha256: sha(p) };
}

const { head, rows } = parseCsv(fs.readFileSync(BLIND, 'utf8'));
const slotCols = ['answer_1', 'answer_2'];
const ledger = [];
const outRows = rows.map((r) => {
  const o = r.slice();
  head.forEach((h, i) => {
    if (!slotCols.includes(h.trim())) return;
    const { text, changes } = sanitizeCell(r[i]);
    if (changes.length) {
      for (const c of changes) ledger.push({ no: r[0], slot: h.trim(), rule: c.rule, match: c.match, before: c.before, after: c.after });
    }
    o[i] = text;
  });
  return o;
});

// 消毒后复检：clean 表必须 0 命中（规则漏网则报错，不放行）
let cleanText = [head.map(csvCell).join(',')].concat(outRows.map(r => r.map(csvCell).join(','))).join('\r\n');
const postHits = [];
outRows.forEach((r) => r.forEach((c, i) => { const hits = scanBanned(c); if (hits.length) postHits.push({ no: r[0], col: head[i], words: hits.map(h => h.word) }); }));
if (postHits.length) {
  console.error('FAIL 改写后仍命中禁用词：' + JSON.stringify(postHits));
  process.exit(1);
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, '\ufeff' + cleanText, 'utf8');

// 原答 jsonl 未动证明：消毒前后 sha 必须一致（本脚本不写原答，仅复算对照）
const originAfter = {};
for (const [tag, p] of [['a', ORIG_A], ['b', ORIG_B]]) {
  if (p && fs.existsSync(p)) originAfter[tag] = { file: p, sha256: sha(p) };
}
const originUntouched = Object.keys(originBefore).every(k => originBefore[k].sha256 === originAfter[k].sha256);

if (LEDGER_JSONL) {
  fs.mkdirSync(path.dirname(path.resolve(ROOT, LEDGER_JSONL)), { recursive: true });
  fs.writeFileSync(path.resolve(ROOT, LEDGER_JSONL), ledger.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8');
}
if (LEDGER_MD) {
  const L = path.resolve(ROOT, LEDGER_MD);
  fs.mkdirSync(path.dirname(L), { recursive: true });
  const md = [
    '# 盲表改写台账（s9-blind-sanitize.mjs）', '',
    `- 输入盲表：${BLIND}`,
    `- 消毒盲表：${OUT}`,
    `- 改写条数：${ledger.length}`,
    `- 原答 jsonl 未改动：${originUntouched ? '是（前后 sha256 一致）' : '否（异常，见下）'}`,
    ...Object.keys(originBefore).map(k => `- 原答 ${k}：${originBefore[k].file}\n  - before sha256：\`${originBefore[k].sha256}\`\n  - after  sha256：\`${originAfter[k]?.sha256}\``),
    '', '## 禁用词表（脚本常量 BANNED_PHRASES / BANNED_PATTERNS）', '',
    ...BANNED_PHRASES.map(w => `- ${w}`),
    ...BANNED_PATTERNS.map(re => `- 数量型：\`${re.source}\``),
    '', '## 逐条改写记录', '',
    '| 题号 | 槽位 | 规则 | 命中片段 | 改写前 | 改写后 |',
    '|---|---|---|---|---|---|',
    ...ledger.map(x => `| ${x.no} | ${x.slot} | ${x.rule} | ${x.match} | ${String(x.before).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} | ${String(x.after).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} |`),
  ];
  fs.writeFileSync(L, '\ufeff' + md.join('\n'), 'utf8');
}

// 禁用词清单（与常量同源）
const bannedOut = path.join(path.dirname(OUT), 'banned-words.json');
fs.writeFileSync(bannedOut, JSON.stringify({ phrases: BANNED_PHRASES, patterns: BANNED_PATTERNS.map(r => r.source) }, null, 2), 'utf8');

process.stdout.write([
  `[S9-blind-sanitize] 题数 ${outRows.length}，改写 ${ledger.length} 处`,
  `原答未改动：${originUntouched ? '是' : '否'}`,
  `落盘：${OUT}`,
  LEDGER_MD ? `台账：${LEDGER_MD}` : '',
].filter(Boolean).join('\n') + '\n');
