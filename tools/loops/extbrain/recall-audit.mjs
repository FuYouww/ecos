#!/usr/bin/env node
// recall-audit.mjs —— 外脑端到端闭环 · 召回判别（只读，不改索引/源/插件）
//
// 给定一个问题，把召回结果分成四类，不许混成一句「没召回」：
//   1) no_source               —— 源目录里根本没有这条内容的原文（库外）；
//   2) in_source_not_indexed   —— 源里有原文，但索引里没有对应块（入库漏了）；
//   3) indexed_not_recalled     —— 索引里有含该实义词的块，但按 MIN_REL=0.18 /
//                                  TOP=4 / MIN_DISTINCT=3 没被召回（门槛/排序/假阳过滤）；
//   4) recalled                 —— 召回命中，给出 block_id / rel / source_file / 行区间 / 命中实义 bigram。
//
// 复用口径（不另立一份）：
//   · 源清单与排除规则：recall-corpus-build.mjs 的 SOURCES / EXCLUDE_DIR_NAMES /
//     ALLOW_EXT / BACKUP_FILE_RE / EVAL_BANK_RE / existingSourceFiles()；
//   · 实义词归类与假阳一致性：recall-corpus-adapter.mjs 的 fpGramClass / fpConsistency /
//     diagnose / recallNewHits（打分与过闸全走 adapter，旁路不另写打分）。
//
// 索引漂移防护（法控硬要求）：
//   · 运行首尾各读一次索引 sha256；两次一致结论才有效，台账 trace 行 note=sha_stable；
//   · 不一致 → 本次结果整体作废，只落一条 stage=trace 的 sha_drift_void 行（开始/结束
//     sha、是否检测到 .tmp-* / lock 文件），标 VOID，自动重跑（最多 --max-retries 次）；
//   · --require-sha <sha256>：当前索引不等于给定值直接拒绝运行，退出码 4。
//
// 用法（在 C:/ecos 下）：
//   node tools/loops/extbrain/recall-audit.mjs --q "连续执行的三级授权分别是哪三级"
//   node tools/loops/extbrain/recall-audit.mjs --bank <卷.jsonl> --out <report.json> --run-id <id>
//   node tools/loops/extbrain/recall-audit.mjs --probe "<只存在于源、未入库的串>"
//   node tools/loops/extbrain/recall-audit.mjs --require-sha <sha256> --bank <卷.jsonl>
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  ROOT, SOURCES, existingSourceFiles, walkSource,
} from './recall-corpus-build.mjs';
import { bigrams, fpGramClass, diagnose, recallNewHits, indexStats } from './recall-corpus-adapter.mjs';
import { appendLedger, LEDGER_PATH, isoLocal } from './loop-ledger.mjs';

const INDEX_FILE = process.env.DSH_CORPUS_INDEX
  || path.resolve(ROOT, 'workspace/state/extbrain/recall-corpus-index.jsonl');

// 冻结参数（与生产 / adapter / gate 对齐；本脚本不抬高、不放宽）。
export const PARAMS = Object.freeze({ MIN_REL: 0.18, TOP: 4, MIN_DISTINCT: 3 });

// 固化的四类示范案例（题面；no_source 与 in_source_not_indexed 不在卷内，仅作判别力实证）。
const DEMO_NO_SOURCE_Q = '2026 年澳网男单冠军是谁';
const DEMO_PROBE_TEXT = '没跑过的不许编'; // 仅存在于 tools/loops/chaos-examples.json，索引 0 块

function readIndexMeta() {
  let sha = 'unverified';
  let blocks = 0;
  try { sha = crypto.createHash('sha256').update(fs.readFileSync(INDEX_FILE)).digest('hex'); } catch { /* 留 unverified */ }
  try { blocks = fs.readFileSync(INDEX_FILE, 'utf8').split('\n').filter((l) => l.trim()).length; } catch { /* 留 0 */ }
  const dir = path.dirname(INDEX_FILE);
  let tmpLockFiles = [];
  try {
    tmpLockFiles = fs.readdirSync(dir)
      .filter((n) => /\.tmp-/i.test(n) || /\.(lock|lck)$/i.test(n))
      .map((n) => path.join(dir, n).replace(/\\/g, '/'));
  } catch { /* 目录不可读按无锁处理 */ }
  return { sha, blocks, tmp_lock_detected: tmpLockFiles.length > 0, tmp_lock_files: tmpLockFiles };
}

// 只保留实义（C 类）bigram；停用/数字/拉丁/通用疑问词一律不算「这条内容存在」的判据。
export function contentBigrams(question) {
  return [...bigrams(question)].filter((g) => fpGramClass(g) === 'C');
}

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split('\n'); }
  catch { return null; }
}

// ---- 源扫描：与 build 同清单、同排除规则；只判「哪份源文件/哪一行含实义 bigram」----
export function scanSource(question) {
  const grams = contentBigrams(question);
  const gramSet = new Set(grams);
  const matches = [];
  const scannedRoots = [];
  let scannedFiles = 0;

  const inspectFile = (abs, root, label) => {
    const lines = readLines(abs);
    if (lines === null) return;
    scannedFiles++;
    const lineHits = [];
    const fileGrams = new Set();
    lines.forEach((raw, i) => {
      const line = raw.replace(/\r$/, '');
      if (!line.trim()) return;
      const hit = [...bigrams(line)].filter((g) => gramSet.has(g));
      if (hit.length) {
        hit.forEach((g) => fileGrams.add(g));
        lineHits.push({ line: i + 1, text: line.trim(), grams: hit });
      }
    });
    if (lineHits.length) {
      matches.push({
        file: abs.replace(/\\/g, '/'), root, label: label || path.basename(abs),
        matched_grams: [...fileGrams], line_hits: lineHits,
      });
    }
  };

  for (const src of SOURCES) {
    scannedRoots.push({ root: src.root, abs: src.abs.replace(/\\/g, '/') });
    for (const f of walkSource(src).files) {
      inspectFile(f, src.root, path.relative(src.abs, f).replace(/\\/g, '/'));
    }
  }

  for (const ex of existingSourceFiles()) {
    scannedRoots.push({ root: ex.root, abs: ex.abs.replace(/\\/g, '/') });
    inspectFile(ex.abs, ex.root, ex.label);
  }

  return {
    scanned_roots: scannedRoots,
    scanned_files: scannedFiles,
    matched_files: matches.length,
    matches,
  };
}

// ---- 单题判别 ----
export function auditOne(question, opts = {}) {
  const q = String(question || '').trim();
  const index_sha = opts.indexSha || readIndexMeta().sha;
  const grams = contentBigrams(q);

  if (!grams.length) {
    return {
      q, classification: 'undetermined',
      reason: 'generic-only',
      params: PARAMS, index_sha, index_blocks: indexStats().chunks,
      content_grams: [],
      source_scan: scanSource(q),
      recall: { hits: [] },
      indexed_candidates: [],
    };
  }

  const sourceScan = scanSource(q);
  const diag = diagnose(q);
  // 索引候选：必须命中 ≥1 个实义（C 类）bigram；纯通用词刷出的块不算。
  const candidates = diag.rows
    .filter((r) => r.contentGrams.length > 0)
    .map((r) => ({
      block_id: r.seq,
      rel: r.rel,
      d: r.d, need: r.need,
      pass: r.pass,
      fail_tags: r.failTags,
      consistency: r.consistency,
      content_grams: r.contentGrams,
      source_file: r.loc.file,
      start_line: r.loc.line,
      end_line: r.loc.end_line,
    }));

  const recalled = recallNewHits(q, { top: PARAMS.TOP }).hits.map((h) => ({
    block_id: h.seq,
    rel: h.rel,
    consistency: h.consistency,
    content_grams: (candidates.find((c) => c.block_id === h.seq) || {}).content_grams || [],
    source_file: h.loc.file,
    start_line: h.loc.line,
    end_line: h.loc.end_line,
  }));

  let classification;
  let reason;
  if (sourceScan.matched_files === 0) {
    classification = 'no_source';
    reason = '源扫描在复用的 SOURCES 与既有源物理文件中，未找到任何含实义 bigram 的文件/行（库外）';
  } else if (candidates.length === 0) {
    classification = 'in_source_not_indexed';
    reason = '源里有含实义 bigram 的文件/行，但索引块中没有任何块命中这些实义 bigram（入库漏了）';
  } else if (recalled.length > 0) {
    classification = 'recalled';
    reason = '索引候选过闸后被 adapter 召回（MIN_REL/TOP/MIN_DISTINCT 口径未变）';
  } else {
    classification = 'indexed_not_recalled';
    reason = '索引有含实义 bigram 的块，但全部未过闸（rel 门槛/不同词数/假阳一致性），TOP 内无命中';
  }

  return {
    q, classification, reason,
    params: PARAMS, index_sha, index_blocks: diag.stats.chunks,
    content_grams: grams,
    source_scan: sourceScan,
    indexed_candidates: candidates,
    recall: { hits: recalled },
  };
}

// ---- 只读探针：证明「源里有、索引里没有」这一支 ----
// 用法：--probe "<串>"。返回该串在源文件中的命中（文件/行）与在索引中的命中块数；
// 不写索引、不写源目录、不留脏文件。
export function probeUngrounded(text) {
  const sourceHits = [];
  let scannedFiles = 0;
  const inspectFile = (abs, root, label) => {
    const lines = readLines(abs);
    if (lines === null) return;
    scannedFiles++;
    const lineHits = [];
    lines.forEach((raw, i) => {
      const line = raw.replace(/\r$/, '');
      if (!line.trim()) return;
      if (line.includes(text)) lineHits.push({ line: i + 1, text: line.trim() });
    });
    if (lineHits.length) sourceHits.push({ file: abs.replace(/\\/g, '/'), root, label: label || path.basename(abs), line_hits: lineHits });
  };
  for (const src of SOURCES) {
    for (const f of walkSource(src).files) inspectFile(f, src.root, path.relative(src.abs, f).replace(/\\/g, '/'));
  }
  for (const ex of existingSourceFiles()) inspectFile(ex.abs, ex.root, ex.label);

  let indexHits = 0;
  const raw = fs.readFileSync(INDEX_FILE, 'utf8');
  for (const line of raw.split('\n')) {
    const s = line.trim(); if (!s) continue;
    let r; try { r = JSON.parse(s); } catch { continue; }
    if (String(r.text || '').includes(text)) indexHits++;
  }
  return {
    probe_text: text,
    source_scanned_files: scannedFiles,
    source_hits: sourceHits,
    source_hit_files: sourceHits.length,
    index_hit_blocks: indexHits,
    verdict: sourceHits.length > 0 && indexHits === 0 ? 'in_source_not_indexed' : 'not-proven',
  };
}

function loadBank(arg) {
  const abs = path.resolve(ROOT, arg);
  const out = [];
  for (const line of fs.readFileSync(abs, 'utf8').split('\n')) {
    const s = line.trim(); if (!s) continue;
    let d; try { d = JSON.parse(s); } catch { continue; }
    out.push(d);
  }
  return out;
}

function buildBody(bankArg, qArg, probeText) {
  let rows = [];
  if (bankArg) {
    const bank = loadBank(bankArg);
    rows = bank.map((item) => ({
      id: item.id, type: item.type, in_db: item.in_db,
      q: item.q, expect_any: item.expect_any, note: item.note,
      audit: auditOne(item.q),
    }));
  } else if (qArg) {
    rows = [{ id: null, q: qArg, audit: auditOne(qArg) }];
  }

  // 四类固化案例：recalled / indexed_not_recalled 从卷内取，no_source / ISI 为只读实证。
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  const cases = {};
  if (byId.N02) cases.recalled = { id: 'N02', source: '主卷', audit: byId.N02.audit };
  cases.no_source = { id: 'NS01', source: '卷外库外题', audit: auditOne(DEMO_NO_SOURCE_Q) };
  const x03 = byId.X03;
  if (x03) cases.indexed_not_recalled = { id: 'X03', source: '对照组', audit: x03.audit };
  cases.in_source_not_indexed = { id: 'ISI01', source: '只读探针', probe: probeUngrounded(DEMO_PROBE_TEXT), audit: null };

  return {
    summary: rows.reduce((a, r) => { a[r.audit.classification] = (a[r.audit.classification] || 0) + 1; return a; }, {}),
    rows,
    cases,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const outPath = argOf('--out', null);
  const ledger = argOf('--ledger', LEDGER_PATH);
  const runId = argOf('--run-id', 'audit-' + Date.now());
  const requireSha = argOf('--require-sha', null);
  const maxRetries = Number(argOf('--max-retries', '2'));
  const probeText = argv.includes('--probe') ? argOf('--probe', '') : null;

  if (probeText !== null && !argv.includes('--bank') && !argv.includes('--q')) {
    // 纯探针模式：同样过漂移防护。
    const start = readIndexMeta();
    if (requireSha && start.sha !== requireSha) { console.error(`require-sha 不匹配: 当前 ${start.sha} / 要求 ${requireSha}`); process.exit(4); }
    const body = probeUngrounded(probeText);
    const end = readIndexMeta();
    const stable = start.sha === end.sha;
    if (!stable) {
      appendLedger({ run_id: runId, stage: 'trace', index_sha: start.sha, note: `sha_drift_void start=${start.sha} end=${end.sha} tmp_lock=${start.tmp_lock_detected}` }, { ledger });
    }
    console.log(JSON.stringify({ meta: { start, end, sha_stable: stable, probe: true }, ...body }, null, 2));
    return;
  }

  let body = null;
  let start = readIndexMeta();
  let end = start;
  let attempts = 0;
  let voided = false;

  for (attempts = 1; attempts <= maxRetries + 1; attempts++) {
    start = readIndexMeta();
    if (requireSha && start.sha !== requireSha) {
      console.error(`require-sha 不匹配: 当前 ${start.sha} / 要求 ${requireSha}`);
      process.exit(4);
    }
    body = buildBody(argv.includes('--bank') ? argOf('--bank', '') : null, argOf('--q', null), probeText);
    end = readIndexMeta();
    if (start.sha === end.sha) break;
    // 漂移：作废本次结果，只落 void 行，重试。
    appendLedger({
      run_id: runId, stage: 'trace', index_sha: start.sha, question: null,
      block_id: null, rel: null, source_file: null, start_line: null, end_line: null,
      citation_ok: null,
      note: `sha_drift_void start=${start.sha} end=${end.sha} tmp_lock=${start.tmp_lock_detected} attempt=${attempts}`,
    }, { ledger });
    if (attempts <= maxRetries) body = null;
  }

  voided = start.sha !== end.sha;

  const report = {
    meta: {
      tool: 'recall-audit.mjs',
      params: PARAMS,
      index: INDEX_FILE.replace(/\\/g, '/'),
      index_sha256: start.sha,
      start_sha: start.sha,
      end_sha: end.sha,
      blocks_start: start.blocks,
      blocks_end: end.blocks,
      sha_stable: !voided,
      drift_detected: voided,
      tmp_lock_detected: start.tmp_lock_detected,
      tmp_lock_files: start.tmp_lock_files,
      attempts,
      voided,
      require_sha: requireSha,
      generated_at: isoLocal(),
      note: voided
        ? 'VOID：首尾索引 sha 不一致，本次结论作废；重试仍漂，未凑数。'
        : '四分类只读判别；未改索引/源/插件，未抬 top，未调 min-rel/MIN_DISTINCT。',
    },
    ...body,
  };

  if (!voided) {
    appendLedger({
      run_id: runId, stage: 'trace', index_sha: start.sha, question: null,
      block_id: null, rel: null, source_file: null, start_line: null, end_line: null,
      citation_ok: null,
      note: `sha_stable blocks=${start.blocks} sha12=${start.sha.slice(0, 12)}`,
    }, { ledger });
  }

  const json = JSON.stringify(report, null, 2);
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(ROOT, outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(ROOT, outPath), json, 'utf8');
    process.stdout.write(`[audit] 题数=${body.rows.length} 分类=${JSON.stringify(report.summary)} stable=${!voided} sha12=${start.sha.slice(0, 12)} 落盘=${outPath}\n`);
  } else {
    console.log(json);
  }
}

if (process.argv[1] && process.argv[1].endsWith('recall-audit.mjs')) main();
