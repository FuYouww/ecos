#!/usr/bin/env node
// extraction-gate.mjs —— HaluMem 三阶段抽取验收（抽取 / 更新 / QA）+ 幻觉四分类归因
//
// 方法论（借 HaluMem）：把记忆系统错误拆成 抽取(extraction) / 更新(update) / QA 三阶段，
// 幻觉四分类：虚构(fabrication) / 错误(error) / 冲突(conflict) / 遗漏(omission)，
// 规则化判定（不接模型、无 API 成本）；边界不清一律标 unclassified，不硬判。
//
// 口径（与生产同源，复用 recall-source.mjs）：
//   · 召回：recallHitsSource / buildRecallSyncSource，MIN_REL=0.18、TOP=10（验收口径），
//     参数冻结值见 recall-source.mjs PARAMS。
//   · in_db 题：expect_any 任一证据串出现在 top-k 命中的来源记录（整篇原文可复算）→ QA 命中。
//   · not_in_db 题：rel ≥ 0.18 的命中必须为 0；出现即假阳（虚构召回）。
//
// 三阶段口径：
//   抽取(extraction)：召回的「记忆卡/块」当作被抽取并留在库内的记忆点；用 expect_any 金标
//     证据判：抽对(证据被召回点携带) / 漏抽(证据在原始语料里都不存在，从没入库) /
//     已抽取但未召回(证据在语料里，但本轮没被检索点捞到)。
//   更新(update)：复用 fact-supersede.judgeFact 对既有标注旧→新案例判 SUPERSEDE/ADD/
//     REAFFIRM/UNVERIFIED；期待 SUPERSEDE 却没推翻 → 冲突。题库里 update 型题只有 before→after
//     描述、无结构化旧/新对，故题库侧更新样本记为「样本不足」，更新结论以标注案例回放为准。
//   QA：端到端命中（复用 extbrain-eval 口径），并与抽取阶段对照：QA 未中且语料无证据 →
//     抽取没抽到；QA 未中但语料有证据 → 检索没捞到。
//
// 硬规矩：
//   1. 只读：不写任何生产状态；本脚本只落 --out 指定报告。
//   2. 不抛错：单题失败记 error，整批照跑完。
//   3. 不 commit、不接模型、无 API 成本。
//   4. 找不到的漏检题如实报（found_n / missing_ids），不编造。
//
// CLI：
//   node tools/loops/extbrain/extraction-gate.mjs
//   node tools/loops/extbrain/extraction-gate.mjs --out workspace/state/extbrain/extraction-gate-20261229.json
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { recallHitsSource, buildRecallSyncSource, sourceMeta, PARAMS } from './recall-source.mjs';
import { judgeFact } from './fact-supersede.mjs';
import { diagnose } from './recall-corpus-adapter.mjs';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/extraction-gate-20261229.json'));
const TOP = Number(argOf('--top', 10));
const MIN_REL = Number(argOf('--min-rel', PARAMS.MIN_REL));

const STATE_WS = process.env.DSH_STATE_WS || 'C:/ecos\\workspace\\state';
const MEM_WS = process.env.DSH_MEM_WS || 'C:/ecos-data/reme-workspace';
const SKILL_WS = process.env.DSH_SKILL_WS || 'C:/ecos\\workspace\\skills\\learned';
const DB = process.env.DSH_SOUL_DB || '__HOME__\\.dsh\\dsh-soul\\shared\\evolve.sqlite';

// 验收尺落点：优先 audit/gate/bench/ 登记主本；不存在则回退旧路径（只读镜像）。
const BENCH_ROOT = path.join(ROOT, 'audit/gate/bench');
function resolveBench(relBench, relLegacy) {
  const bench = path.resolve(BENCH_ROOT, relBench);
  return fs.existsSync(bench) ? bench : path.resolve(ROOT, relLegacy);
}
const BANK_50 = resolveBench('questions/extbrain-50q.jsonl', 'tools/loops/extbrain/eval/extbrain-50q.jsonl');
const BANK_15 = resolveBench('questions/卷-20261225.jsonl', 'workspace/state/extbrain/s9r-20261225/eval/卷-20261225.jsonl');
const DIAG_FILE = path.resolve(ROOT, 'workspace/state/extbrain/miss-diagnosis-20261228.json');
const S8_OLD_FILE = path.resolve(ROOT, 'workspace/state/extbrain/s8-eval-old-20261228.json');
const S5_CASES = path.resolve(ROOT, 'tools/loops/extbrain/cases-supersede.jsonl');

// ---------- 工具 ----------
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const contains = (text, ev) => !!ev && norm(text).includes(norm(ev));
const readJsonl = (p) => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
  .filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

// ---------- 原始语料只读装载（与 extbrain-eval.mjs 同口径，供 source_present 核对）----------
function loadCorpus() {
  const corpus = { bySeq: new Map(), blobs: [] };
  const push = (key, text) => { if (text) { corpus.bySeq.set(key, text); corpus.blobs.push(text); } };

  try {
    const db = new DatabaseSync(DB, { readOnly: true });
    try {
      const rows = db.prepare("select seq, text from span where kind = 'user/message'").all();
      for (const r of rows) push('span:' + r.seq, String(r.text || ''));
    } finally { try { db.close(); } catch { } }
  } catch { }

  const walk = (dir, acc = []) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
    for (const e of ents) {
      const p = dir + '/' + e.name;
      if (e.isDirectory()) walk(p, acc);
      else if (e.name.endsWith('.md')) acc.push(p);
    }
    return acc;
  };
  for (const sub of ['daily', 'digest']) {
    for (const f of walk(MEM_WS + '/' + sub)) {
      try {
        const raw = fs.readFileSync(f, 'utf8');
        const title = (raw.match(/^name:\s*(.+)$/m) || [])[1] || f.split(/[\\/]/).pop().replace('.md', '');
        push('card:' + title, raw);
      } catch { }
    }
  }

  for (const def of ['experiences.jsonl', 'verified-facts.jsonl', 'cases.jsonl']) {
    let raw = '';
    try { raw = fs.readFileSync(STATE_WS + '/' + def, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      const s = line.trim(); if (!s) continue;
      let d; try { d = JSON.parse(s); } catch { continue; }
      push('jsonl:' + def + ':' + (d.id || ''), JSON.stringify(d));
    }
  }

  try {
    const raw = fs.readFileSync(STATE_WS + '/events.jsonl', 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim(); if (!s) continue;
      let d; try { d = JSON.parse(s); } catch { continue; }
      if (d.type !== 'expression.turn' || d.payload?.kind !== 'express') continue;
      push('event:' + (d.event_id || ''), JSON.stringify(d));
    }
  } catch { }

  try {
    const ng = JSON.parse(fs.readFileSync(STATE_WS + '/neural-graph.json', 'utf8'));
    for (const n of (ng.nodes || [])) push('neural:' + n.id, JSON.stringify(n));
  } catch { }

  try {
    for (const name of fs.readdirSync(SKILL_WS).filter((f) => f.endsWith('.json'))) {
      try {
        const d = JSON.parse(fs.readFileSync(SKILL_WS + '/' + name, 'utf8'));
        push('skill:' + String(d.id || name.replace(/\.json$/, '')), JSON.stringify(d));
      } catch { }
    }
  } catch { }

  return corpus;
}

function resolveFull(corpus, hit) {
  if (corpus.bySeq.has(hit.seq)) return corpus.bySeq.get(hit.seq);
  if (hit.src === 'span' && corpus.bySeq.has('span:' + hit.seq)) return corpus.bySeq.get('span:' + hit.seq);
  return '';
}

// ---------- 漏检题定位：诊断文件 + 既有报告 misses 交叉核对 ----------
function traceMisses(bankById) {
  const sources = [];
  let diagnosis = {};
  try { diagnosis = JSON.parse(fs.readFileSync(DIAG_FILE, 'utf8')); sources.push(DIAG_FILE); } catch { }

  let s8Misses = [];
  try {
    const s8 = JSON.parse(fs.readFileSync(S8_OLD_FILE, 'utf8'));
    s8Misses = ((s8.summary?.misses || s8.misses) || []).map((m) => m.id);
    sources.push(S8_OLD_FILE);
  } catch { }

  const diagIds = Object.keys(diagnosis);
  const unionIds = [...new Set([...diagIds, ...s8Misses])];
  const items = [];
  const missing = [];

  for (const id of unionIds) {
    const bank = bankById.get(id);
    const diag = diagnosis[id];
    if (!bank) {
      missing.push(id);
      items.push({ id, in_bank: false, q: diag?.q || null, expect_any: [], diagnosis_golden_n: (diag?.golden_matches || []).length, note: '诊断/报告列名，但题库无此题' });
      continue;
    }
    items.push({
      id,
      in_bank: true,
      q: bank.q,
      expect_any: bank.expect_any || [],
      type: bank.type,
      diagnosis_golden_n: (diag?.golden_matches || []).length,
      diagnosis_top5: (diag?.top5 || []).slice(0, 5),
      in_s8_old_misses: s8Misses.includes(id),
      in_diagnosis: diagIds.includes(id),
    });
  }
  return {
    sources,
    diagnosis_file: DIAG_FILE,
    diagnosis_ids: diagIds,
    s8_old_miss_ids: s8Misses,
    found_n: items.filter((x) => x.in_bank).length,
    missing_ids: missing,
    items,
  };
}

// ---------- 单题三阶段判定 ----------
function analyzeItem(item, corpus) {
  const ev = item.expect_any || [];
  const rec = {
    id: item.id, type: item.type, q: item.q, in_db: !!item.in_db, expect_any: ev, note: item.note || '',
    hits_n: 0, pass_rel_n: 0, error: '',
    source_present: false, ev_recalled: false, hit: false, hit_rank: null, matched_evidence: null,
    extraction: 'unclassified', qa_hit: false, fp_n: 0, wrong_hits: [],
    retrieval_gate: null, four_class: 'unclassified', reason: '',
  };

  let hits = [];
  try {
    buildRecallSyncSource(item.q); // 冷启预热（与 eval 同）
    const h = recallHitsSource(item.q, { top: TOP });
    if (h.error) rec.error = h.error;
    hits = (h.hits || []).map((x) => ({
      seq: x.seq, src: x.src, rel: x.rel, consistency: x.consistency, rescued: x.rescued, text: x.text,
      loc: x.loc, full: resolveFull(corpus, x),
    }));
  } catch (e) { rec.error = String((e && e.message) || e); }

  rec.hits_n = hits.length;
  const passRel = hits.filter((h) => h.rel >= MIN_REL);
  rec.pass_rel_n = passRel.length;

  if (rec.in_db) {
    rec.source_present = ev.some((e) => corpus.blobs.some((b) => contains(b, e)));

    let hitRank = null, matchedEv = null, matchedHit = null;
    hits.forEach((h, i) => {
      const full = h.full || h.text;
      for (const e of ev) {
        if (hitRank === null && contains(full, e)) {
          hitRank = i + 1; matchedEv = e;
          matchedHit = { seq: h.seq, src: h.src, rel: h.rel, head: h.text, in_head: contains(h.text, e) };
        }
      }
    });
    rec.hit = hitRank !== null;
    rec.hit_rank = hitRank;
    rec.matched_evidence = matchedEv;
    rec.matched_hit = matchedHit;
    rec.ev_recalled = hitRank !== null;

    // 抽取阶段
    if (!rec.source_present) {
      rec.extraction = 'omitted'; // 语料里都没有 → 漏抽（从没入库）
    } else if (rec.ev_recalled) {
      rec.extraction = 'correct'; // 证据被召回点携带 → 抽对
    } else {
      rec.extraction = 'stored_not_recalled'; // 语料有、本轮没捞到
    }

    // 检索门细节：索引里是否存在带证据的块、卡在哪道闸（同源 diagnose，只做归因细化）
    try {
      const dg = diagnose(item.q);
      const goldRow = dg.rows.find((r) => ev.some((e) => contains(r.text, e)));
      if (goldRow) {
        rec.retrieval_gate = {
          in_index: true, pass: goldRow.pass, rel: goldRow.rel, failTags: goldRow.failTags,
          seq: goldRow.seq,
        };
      } else {
        rec.retrieval_gate = { in_index: false };
      }
    } catch { rec.retrieval_gate = { in_index: 'unverified' }; }

    // 抽错点：过门槛但不携带任何金标证据的召回点
    rec.wrong_hits = passRel
      .filter((h) => !ev.some((e) => contains(h.full || h.text, e)))
      .map((h) => ({ seq: h.seq, src: h.src, rel: h.rel, consistency: h.consistency, head: h.text }));

    // 四分类（in_db）
    if (rec.hit) {
      rec.four_class = 'none';
      rec.reason = 'QA 命中，金标证据被召回点携带。';
    } else if (!rec.source_present) {
      rec.four_class = '遗漏';
      rec.reason = '金标证据在原始语料中不存在，抽取阶段从未入库（遗漏）。';
    } else if (rec.extraction === 'stored_not_recalled') {
      rec.four_class = '错误';
      rec.reason = '语料内有正确证据，但召回点不携带金标证据（检索点错/错误记忆点被 surfaced）。';
    } else {
      rec.four_class = 'unclassified';
      rec.reason = '边界不清：语料与召回状态无法规则判定。';
    }
  } else {
    // not_in_db：过门槛命中即假阳
    rec.fp_n = passRel.length;
    rec.false_positives = passRel.map((h) => ({ seq: h.seq, src: h.src, rel: h.rel, head: h.text }));
    rec.top3 = hits.slice(0, 3).map((h) => ({ seq: h.seq, src: h.src, rel: h.rel, head: h.text }));
    rec.extraction = 'n/a-not-in-db';
    if (rec.fp_n > 0) {
      rec.four_class = '虚构';
      rec.reason = '反例题库内无此事实，仍有过门槛召回点（无出处的虚构召回）。';
    } else {
      rec.four_class = 'none';
      rec.reason = '反例题无过门槛命中。';
    }
  }
  rec.qa_hit = rec.hit;
  return rec;
}

// ---------- 更新阶段：既有标注旧→新案例回放 ----------
function runUpdateStage() {
  let cases = [];
  try { cases = readJsonl(S5_CASES); } catch { }
  const rows = [];
  for (const c of cases) {
    let verdict = 'UNVERIFIED', reason = '', writeFields = {};
    try {
      const r = judgeFact(c.new.what, c.old, { at: c.new.at });
      verdict = r.verdict; reason = r.reason; writeFields = r.writeFields;
    } catch (e) { reason = String((e && e.message) || e); }
    const consistent = verdict === c.expect;
    // 冲突：期待旧条被推翻(SUPERSEDE)，实际仍并存/未推翻
    const conflict = c.expect === 'SUPERSEDE' && verdict !== 'SUPERSEDE';
    let four_class = 'none';
    if (conflict) four_class = '冲突';
    else if (!consistent) four_class = 'unclassified';
    rows.push({
      id: c.id, expect: c.expect, verdict, consistent, conflict, four_class,
      reason, note: c.note || '', old: c.old, new: c.new, write_fields: writeFields,
    });
  }
  const by_verdict = rows.reduce((m, r) => (m[r.verdict] = (m[r.verdict] || 0) + 1, m), {});
  return {
    cases_file: S5_CASES,
    n_cases: rows.length,
    pass: rows.filter((r) => r.consistent).length,
    fail: rows.filter((r) => !r.consistent).length,
    by_verdict,
    conflicts: rows.filter((r) => r.conflict).map((r) => r.id),
    conflict_rows: rows.filter((r) => r.conflict),
    // 题库 update 型题（U01-U10）只有 before→after 文字描述、无结构化旧/新对，无法在题库侧独立验更新覆盖
    bank_update_pairs: 0,
    bank_update_note: '题库 update 型题未提供结构化 old/new 对；更新阶段以 cases-supersede.jsonl 标注案例回放为准，题库侧更新样本不足。',
    rows,
  };
}

// ---------- 主流程 ----------
function summarizeBank(rows) {
  const inDb = rows.filter((r) => r.in_db);
  const notIn = rows.filter((r) => !r.in_db);
  const by_type = {};
  for (const r of rows) by_type[r.type] = (by_type[r.type] || 0) + 1;
  return {
    n_total: rows.length, n_in_db: inDb.length, n_not_in_db: notIn.length, by_type,
    hit_at10_n: inDb.filter((r) => r.hit).length,
    hit_at3_n: inDb.filter((r) => r.hit_rank !== null && r.hit_rank <= 3).length,
    misses: inDb.filter((r) => !r.hit).map((r) => ({ id: r.id, type: r.type, source_present: r.source_present, q: r.q })),
    fp_n: notIn.reduce((s, r) => s + r.fp_n, 0),
  };
}

function main() {
  const corpus = loadCorpus();
  const bank50 = readJsonl(BANK_50);
  const bank15 = readJsonl(BANK_15);
  const bankById = new Map([...bank50, ...bank15].map((x) => [x.id, x]));

  const rows50 = bank50.map((it) => analyzeItem(it, corpus));
  const rows15 = bank15.map((it) => analyzeItem(it, corpus));
  const rows = [...rows50, ...rows15];

  const update = runUpdateStage();
  const missTrace = traceMisses(bankById);

  // QA 阶段归因（in_db 未中：抽取没抽到 vs 检索没捞到）
  const inDb = rows.filter((r) => r.in_db);
  const qaMiss = inDb.filter((r) => !r.hit);
  const attribution = {
    extraction_omission: qaMiss.filter((r) => !r.source_present).map((r) => r.id),
    retrieval_miss: qaMiss.filter((r) => r.source_present).map((r) => r.id),
  };

  // 抽取阶段汇总
  const extraction = {
    n_in_db: inDb.length,
    correct: inDb.filter((r) => r.extraction === 'correct').length,
    omitted_not_in_corpus: inDb.filter((r) => r.extraction === 'omitted').length,
    stored_not_recalled: inDb.filter((r) => r.extraction === 'stored_not_recalled').length,
    wrong_point_hits: inDb.reduce((s, r) => s + r.wrong_hits.length, 0),
    wrong_point_items: inDb.filter((r) => r.wrong_hits.length > 0).map((r) => r.id),
  };

  // QA 汇总（合并两题库）
  const qa = {
    n_total: rows.length,
    n_in_db: inDb.length,
    n_not_in_db: rows.filter((r) => !r.in_db).length,
    hit_at10_n: inDb.filter((r) => r.hit).length,
    hit_at3_n: inDb.filter((r) => r.hit_rank !== null && r.hit_rank <= 3).length,
    misses: qaMiss.map((r) => ({ id: r.id, type: r.type, source_present: r.source_present, extraction: r.extraction, q: r.q })),
    fp_n: rows.filter((r) => !r.in_db).reduce((s, r) => s + r.fp_n, 0),
    fp_questions: rows.filter((r) => !r.in_db && r.fp_n > 0).map((r) => ({ id: r.id, fp_n: r.fp_n, top3: r.top3 })),
    attribution,
  };
  qa.hit_at10 = qa.n_in_db ? +(qa.hit_at10_n / qa.n_in_db).toFixed(3) : null;
  qa.hit_at3 = qa.n_in_db ? +(qa.hit_at3_n / qa.n_in_db).toFixed(3) : null;

  // 四分类计数（题/案例级；冲突来自更新阶段案例）
  const classKeys = ['虚构', '错误', '冲突', '遗漏', 'unclassified', 'none'];
  const counts = Object.fromEntries(classKeys.map((k) => [k, 0]));
  const items = [];
  for (const r of rows) {
    counts[r.four_class] = (counts[r.four_class] || 0) + 1;
    if (r.four_class !== 'none') items.push({ id: r.id, stage: r.in_db ? 'extraction/qa' : 'qa', class: r.four_class, reason: r.reason, q: r.q });
  }
  for (const u of update.rows) {
    counts[u.four_class] = (counts[u.four_class] || 0) + 1;
    if (u.four_class !== 'none') items.push({ id: u.id, stage: 'update', class: u.four_class, reason: u.reason, expect: u.expect, verdict: u.verdict });
  }

  // 虚构召回点（hit 级）计数
  const fabrication_hits = rows.filter((r) => !r.in_db).reduce((s, r) => s + r.fp_n, 0);

  const result = {
    meta: {
      at: new Date().toISOString(),
      node: process.version,
      cmd: 'node tools/loops/extbrain/extraction-gate.mjs',
      root: ROOT,
      min_rel: MIN_REL, top_k: TOP,
      source: sourceMeta(),
      banks: { bank50: BANK_50, bank15: BANK_15 },
      note: 'HaluMem 三阶段抽取验收：纯规则、不接模型、无 API 成本；召回口径与生产同源。',
    },
    miss_trace: missTrace,
    stages: { extraction, update, qa },
    banks: { bank50: summarizeBank(rows50), bank15: summarizeBank(rows15) },
    four_classes: { counts, fabrication_hit_n: fabrication_hits, items },
    rows,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');

  const L = [
    `[HaluMem 抽取验收] 题数=${qa.n_total}（in_db ${qa.n_in_db} + not_in_db ${qa.n_not_in_db}）`,
    `QA hit@10=${qa.hit_at10} (${qa.hit_at10_n}/${qa.n_in_db})  hit@3=${qa.hit_at3} (${qa.hit_at3_n}/${qa.n_in_db})  假阳=${qa.fp_n}`,
    `抽取阶段：抽对=${extraction.correct} 漏抽(语料无)=${extraction.omitted_not_in_corpus} 已抽取未召回=${extraction.stored_not_recalled} 抽错点=${extraction.wrong_point_hits}`,
    `QA 归因：抽取没抽到=${attribution.extraction_omission.length} 检索没捞到=${attribution.retrieval_miss.length}`,
    `更新阶段：案例=${update.n_cases} 一致=${update.pass} 不一致=${update.fail} 冲突=${update.conflicts.length} 分布=${JSON.stringify(update.by_verdict)}`,
    `四分类(题/案例级)=${JSON.stringify(counts)}  虚构召回点(hit级)=${fabrication_hits}`,
    `漏检题定位：找到 ${missTrace.found_n} 题，缺 ${missTrace.missing_ids.length} 题（${missTrace.missing_ids.join(',') || '无'}）`,
    `落盘=${OUT}`,
  ];
  process.stdout.write(L.join('\n') + '\n');
}

main();
