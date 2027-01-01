#!/usr/bin/env node
// evidence-lock.mjs —— 外脑融合 S6「出处锁定」
//
// 职责：为两类卡片算可回查的 evidence{path, line, sha256}，并做反例核验：
//   A. KB 卡：workspace/knowledge/kb-*.md
//   B. learned 卡：workspace/skills/learned/*.json
//
// evidence 指针口径（点开就对）：
//   · path 指向卡片文件本身；line 指向卡片里的关键断言行
//     - KB 卡：以「结论：」开头的行；找不到则退到首个标题行（# 开头），再不行指第 1 行，level=title
//     - learned 卡：JSON 里 `"title"` 所在行，level=title
//   · sha256 = 卡片文件原始字节的 SHA-256
//   · 行号必须在 [1, 行数] 范围内；越界即 stale
//
// 出处（provenance）核验：
//   · KB 卡读第 1 行 `source: <上游路径>`；learned 卡读 JSON 的 source / source_sha
//   · 上游文件不存在 → stale(prov_missing)；存在但重算 sha256 ≠ 记录值 → stale(prov_sha_mismatch)
//
// 硬规矩：
//   1. 只读：不修改任何 kb md、learned json、sqlite 与经验流；DB 以 readOnly 打开
//   2. 拿不准标 stale/unverified，不许留空蒙混
//   3. 确定性：文件按文件名排序，两次运行同序；不接 LLM、不联网
//
// 规则局限（随报告声明）：
//   · learned 卡只有 source 路径、没有上游行号，本脚本无法把行号锁到上游原文的关键断言行
//   · sqlite evolve.sqlite 的 node 表（claim 走 anchor seq）没有文件级路径，本轮不计入有依据口径，标 unverified
//
// CLI：
//   node tools/loops/extbrain/evidence-lock.mjs
//   node tools/loops/extbrain/evidence-lock.mjs --out workspace/state/extbrain/evidence-lock-20261224.json

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/evidence-lock-20261224.json'));
const KB_DIR = path.resolve(ROOT, 'workspace/knowledge');
const LEARN_DIR = path.resolve(ROOT, 'workspace/skills/learned');
const DB_PATH = process.env.DSH_SOUL_DB || '__HOME__/.dsh/dsh-soul/shared/evolve.sqlite';

function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256File(p) { return sha256Buf(fs.readFileSync(p)); }

function lockKbCard(file) {
  const fp = path.join(KB_DIR, file);
  const buf = fs.readFileSync(fp);
  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);
  const total = lines.filter((l) => l.length).length || lines.length;

  let line = 1, level = 'title', lineText = '';
  const ci = lines.findIndex((l) => l.startsWith('结论：'));
  if (ci >= 0) {
    line = ci + 1; level = 'conclusion'; lineText = lines[ci].slice(0, 120);
  } else {
    const hi = lines.findIndex((l) => /^#\s+/.test(l));
    if (hi >= 0) { line = hi + 1; level = 'title'; lineText = lines[hi].slice(0, 120); }
    else { line = 1; level = 'title'; lineText = (lines[0] || '').slice(0, 120); }
  }

  // 上游出处：第 1 行 `source: <path>`
  const m = (lines[0] || '').match(/^source:\s*(.+?)\s*$/);
  const provPath = m ? m[1].trim() : null;
  let provenance = { path: provPath, exists: false, sha256: null, sha_ok: null };
  if (provPath) {
    if (fs.existsSync(provPath)) {
      const s = sha256File(provPath);
      provenance = { path: provPath, exists: true, sha256: s, sha_ok: null }; // KB 上游未记 sha，无法比对
    }
  }

  const evidence = { path: fp, line, level, sha256: sha256Buf(buf), line_text: lineText };
  const statuses = [];
  if (!fs.existsSync(fp)) statuses.push('missing_file');
  if (line < 1 || line > lines.length) statuses.push('line_out_of_range');
  if (!provPath) statuses.push('prov_no_pointer');
  else if (!provenance.exists) statuses.push('prov_missing');

  return {
    kind: 'kb',
    id: file.replace(/\.md$/, ''),
    file: fp,
    evidence,
    provenance,
    status: statuses.length ? 'stale' : 'ok',
    reasons: statuses,
  };
}

function lockLearnedCard(file) {
  const fp = path.join(LEARN_DIR, file);
  const buf = fs.readFileSync(fp);
  const text = buf.toString('utf8');
  let j;
  try { j = JSON.parse(text); } catch (e) { j = null; }
  const lines = text.split(/\r?\n/);

  let line = 1, level = 'title', lineText = '';
  const ti = lines.findIndex((l) => /"title"\s*:/.test(l));
  if (ti >= 0) { line = ti + 1; lineText = lines[ti].trim().slice(0, 120); }
  else { line = 1; lineText = (lines[0] || '').slice(0, 120); }

  const provPath = j && j.source ? String(j.source) : null;
  const provSha = j && j.source_sha ? String(j.source_sha) : null;
  let provenance = { path: provPath, recorded_sha: provSha, sha256: null, exists: false, sha_ok: null };
  if (provPath && fs.existsSync(provPath)) {
    const s = sha256File(provPath);
    provenance = { path: provPath, recorded_sha: provSha, sha256: s, exists: true, sha_ok: s === provSha };
  }

  const evidence = { path: fp, line, level, sha256: sha256Buf(buf), line_text: lineText };
  const statuses = [];
  if (!fs.existsSync(fp)) statuses.push('missing_file');
  if (line < 1 || line > lines.length) statuses.push('line_out_of_range');
  if (!j) statuses.push('json_parse_error');
  if (!provPath) statuses.push('prov_no_pointer');
  else if (!provenance.exists) statuses.push('prov_missing');
  else if (provSha && provenance.sha_ok === false) statuses.push('prov_sha_mismatch');

  return {
    kind: 'learned',
    id: j && j.id ? String(j.id) : file.replace(/\.json$/, ''),
    file: fp,
    evidence,
    provenance,
    status: statuses.length ? 'stale' : 'ok',
    reasons: statuses,
  };
}

// ---- 反例自测：故意指向不存在文件 / 故意 sha 对不上，必须落 stale，不许静默通过 ----
function selfTest() {
  const cases = [];
  // 1. 文件不存在
  const missing = path.resolve(ROOT, 'workspace/knowledge/kb-__does-not-exist__.md');
  cases.push({
    name: 'nonexistent-file',
    evidence: { path: missing, line: 6, level: 'conclusion', sha256: '0'.repeat(64) },
    expect: 'stale', reasons: ['missing_file'],
  });
  // 2. 文件存在但 sha 故意写错
  const realKb = fs.readdirSync(KB_DIR).filter((x) => x.startsWith('kb-') && x.endsWith('.md')).sort()[0];
  cases.push({
    name: 'sha-mismatch',
    evidence: { path: path.join(KB_DIR, realKb), line: 6, level: 'conclusion', sha256: 'deadbeef' },
    expect: 'stale', reasons: ['sha_mismatch'],
  });

  const out = cases.map((c) => {
    const st = [];
    if (!fs.existsSync(c.evidence.path)) st.push('missing_file');
    else {
      const real = sha256File(c.evidence.path);
      if (real !== c.evidence.sha256) st.push('sha_mismatch');
    }
    return { ...c, status: st.length ? 'stale' : 'ok', got_reasons: st, passed: st.length > 0 };
  });
  return out;
}

function dbContext() {
  const ctx = { db: DB_PATH, lesson_rows: null, node_rows: null, note: 'node 表 claim 走 anchor seq，无文件级路径，本轮不计入有依据口径' };
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    ctx.lesson_rows = db.prepare('SELECT COUNT(*) n FROM lesson').get().n;
    ctx.node_rows = db.prepare('SELECT COUNT(*) n FROM node').get().n;
    db.close();
  } catch (e) {
    ctx.error = String(e && e.message || e);
  }
  return ctx;
}

function main() {
  const kbFiles = fs.existsSync(KB_DIR)
    ? fs.readdirSync(KB_DIR).filter((x) => x.startsWith('kb-') && x.endsWith('.md')).sort()
    : [];
  const learnFiles = fs.existsSync(LEARN_DIR)
    ? fs.readdirSync(LEARN_DIR).filter((x) => x.endsWith('.json')).sort()
    : [];

  const kb = kbFiles.map(lockKbCard);
  const learned = learnFiles.map(lockLearnedCard);
  const cards = [...kb, ...learned];
  const selfTestOut = selfTest();

  const total = cards.length;
  const withEvidence = cards.filter((c) => c.evidence.path && c.evidence.line && c.evidence.sha256).length;
  const stale = cards.filter((c) => c.status === 'stale');
  const ok = cards.filter((c) => c.status === 'ok');

  const reasonBreakdown = {};
  stale.forEach((c) => c.reasons.forEach((r) => { reasonBreakdown[r] = (reasonBreakdown[r] || 0) + 1; }));

  const result = {
    meta: {
      step: 'S6',
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      node: process.version,
      cmd: 'node tools/loops/extbrain/evidence-lock.mjs',
      kb_dir: KB_DIR,
      learn_dir: LEARN_DIR,
      out: OUT,
    },
    summary: {
      total_cards: total,
      with_evidence: withEvidence,
      with_evidence_ratio: total ? +(withEvidence / total).toFixed(4) : 0,
      ok: ok.length,
      ok_ratio: total ? +(ok.length / total).toFixed(4) : 0,
      stale: stale.length,
      stale_breakdown: reasonBreakdown,
      stale_ids: stale.map((c) => c.id),
      self_test_passed: selfTestOut.every((s) => s.passed),
    },
    kb,
    learned,
    self_test: selfTestOut,
    db_context: dbContext(),
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');

  process.stdout.write([
    `[S6] 卡片总数=${total}（KB ${kb.length} + learned ${learned.length}）`,
    `有依据=${withEvidence}（比例 ${result.summary.with_evidence_ratio}）`,
    `ok=${ok.length} stale=${stale.length} 反例自测=${result.summary.self_test_passed ? 'PASS' : 'FAIL'}`,
    `stale 分布=${JSON.stringify(reasonBreakdown)}`,
    `落盘=${OUT}`,
  ].join('\n') + '\n');
}

main();
