#!/usr/bin/env node
// leak-scan.mjs —— 对照题面泄漏体检（防复发）CLI
//
// 背景：评测/审计报告若把对照题（X01–X05）题面原文或锚点词抄进 build 语料真源，
// 会在召回侧造出假阳 gatePass（题库与自家记录互相命中）。本脚本复用 build 的
// SOURCES / 排除目录 / 扩展名 / 备份件 / 评测件排除逻辑，扫描真源里是否出现对照题
// 题面原文；命中即列文件 + 行号并 exit 1；当前干净 exit 0。
// 检测口径实现在纯模块 leak-check.mjs（与 build 前置闸共用，无循环 import）。
//
// 约定（写入交付报告）：审计/评测报告不抄题面原文、不抄锚点词，用题号 / block_id 指代。
//
// 用法（cwd C:/ecos）：
//   node tools/loops/extbrain/leak-scan.mjs
//   node tools/loops/extbrain/leak-scan.mjs --bank <卷.jsonl> [--json]
//
// 只读侧：不写索引、不改 build 源清单与切块规则、不跑模型。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, SOURCES, walkSource, existingSourceFiles } from './recall-corpus-build.mjs';
import { loadNeedles, scanLeak } from './leak-check.mjs';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
// 验收尺落点：优先 bench 主本，缺失回退旧路径。
const _benchRoll = path.join(ROOT, 'audit/gate/bench/questions/卷-20261225.jsonl');
const _defRoll = fs.existsSync(_benchRoll) ? _benchRoll : path.resolve(ROOT, 'workspace/state/extbrain/s9r-20261225/eval/卷-20261225.jsonl');
const BANK = path.resolve(ROOT, argOf('--bank', _defRoll));
const asJson = argv.includes('--json');

// 收集 build 真源文件清单（与 build 同源，不另立排除规则）。
function sourceFiles() {
  const files = [];
  for (const src of SOURCES) files.push(...walkSource(src).files);
  for (const f of existingSourceFiles()) files.push(f.abs);
  return [...new Set(files)];
}

let needles;
try {
  needles = loadNeedles(BANK);
} catch (e) {
  console.error(`[leak-scan] ${e.message}`);
  process.exit(2);
}
if (!needles.length) { console.error('[leak-scan] 未取到对照题（X01–X05）'); process.exit(2); }

const files = sourceFiles();
const hits = scanLeak(files, needles);

if (hits.length) {
  console.error(`[leak-scan] 发现 ${hits.length} 处对照题面泄漏：`);
  for (const h of hits) console.error(`  · ${h.id} ${h.file}:${h.line} 「${h.question}」`);
  if (asJson) console.log(JSON.stringify({ leak: true, hits }, null, 2));
  process.exit(1);
}

console.log(`[leak-scan] 干净：扫描 ${files.length} 个真源文件，${needles.length} 道对照题题面原文 0 命中。`);
if (asJson) console.log(JSON.stringify({ leak: false, files: files.length, questions: needles.map((n) => n.id) }, null, 2));
process.exit(0);
