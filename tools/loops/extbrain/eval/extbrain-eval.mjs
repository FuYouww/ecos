#!/usr/bin/env node
// extbrain-eval.mjs —— 外脑融合 S8「评测台」：检索级、可复算跑分（不接任何模型判分）
//
// 【口径治理 + D1 双轨并行 · 2026-12-29】改动要点：
//   · 必须显式声明臂：--source old|new，或 --both 双臂并排；缺省不再静默默认（交 recall-source 抛错）。
//   · 结果 JSON 顶层必写 source:"old"|"new" 臂标签 + 脚本/时间/节点/库/块数 meta。
//   · old 侧补可复算指纹：chunks / by_src / hit_at10_n / miss_ids / fp_n + 键集 sha256
//     （union / ordered_per_q / rels，口径见 ../fingerprint.mjs），让 old 也能锁成稳定锚点。
//   · --both：一次跑 old/new 两条臂并排输出，各带臂标签，另落一份 compare 对照 JSON。
//
// 判据口径（2027-01-02 起评测默认跟随生产 recall.mjs 门槛 MIN_REL=0.20；--min-rel 可显式覆盖）：
//   · in_db 题：expect_any 里任一证据串是否出现在 top-k 命中的可见文本里 → hit / miss，记首个命中 rank；
//     另记证据在原始语料里是否真的存在（source_present），用来区分「库里根本没有」与「召回没捞到」。
//   · not_in_db 题：rel ≥ 0.20 的命中必须为 0；出现即假阳（fp_eval 题侧轴），逐条留 top3 与 rel，供反例门判定。
//   · 每题记：注入字符数（buildRecallSync 输出长度）、检索耗时 ms；汇总 p50/p95、hit@10、hit@3、假阳数。
//
// 硬规矩（继承 recall.mjs 与用户规矩）：
//   1. 只读：除 recall.mjs 自己写的注入台账外，不写任何生产状态；本脚本只落 --out 指定的报告文件。
//   2. 不抛错：单题失败记 error 字段，整批照跑完。
//   3. 可复算：命令、node 版本、库路径、索引块数、门槛口径全部写进 meta。
//   4. 不改动 recall.mjs：只 import recallHits / buildRecallSync；源码解析在本文件内独立实现。
//
// CLI：
//   node eval/extbrain-eval.mjs --source old [--bank ...] [--top 10] [--out ...] [--pick N01,N02] [--json]
//   node eval/extbrain-eval.mjs --both [--out ...] [--pick ...]
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recallHitsSource, buildRecallSyncSource, sourceMeta, SOURCES } from '../recall-source.mjs';
import { computeArmFingerprint } from '../fingerprint.mjs';
// 2027-01-03 可移植：ROOT/HOME 走 tools/loops/_root.mjs 自推导（DSH_ROOT / DSH_HOME 可覆盖；原写死 'C:/ecos'）。
import { ROOT, HOME } from '../../_root.mjs';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

// 验收尺落点：优先 audit/gate/bench/ 登记主本；不存在则回退旧路径（只读镜像，见 audit/gate/bench/README.md）。
const BENCH_ROOT = path.join(ROOT, 'audit/gate/bench');
function resolveBenchPath(relBench, relLegacy) {
  const bench = path.resolve(BENCH_ROOT, relBench);
  if (fs.existsSync(bench)) return { file: bench, source: 'bench' };
  return { file: path.resolve(ROOT, relLegacy), source: 'legacy' };
}
const BANK_PICK = resolveBenchPath('questions/extbrain-50q.jsonl', 'tools/loops/extbrain/eval/extbrain-50q.jsonl');
const BANK = path.resolve(ROOT, argOf('--bank', BANK_PICK.file));
const BANK_SOURCE = BANK === BANK_PICK.file ? BANK_PICK.source : 'cli';
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/s8-eval-' + new Date().toISOString().slice(0, 10) + '.json'));
const TOP = Number(argOf('--top', 10));
const MIN_REL = Number(argOf('--min-rel', 0.20));
const AS_JSON = argv.includes('--json');
const BOTH = argv.includes('--both');
const PICK = (argOf('--pick', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
const CLI_SOURCE = (argOf('--source', '') || '').toLowerCase();

// 2027-01-03 可移植：默认值从 ROOT/HOME 推导（env 覆盖优先级不变；原写死 C:/ecos / __HOME__）。
const STATE_WS = process.env.DSH_STATE_WS || path.join(ROOT, 'workspace', 'state');
const MEM_WS = process.env.DSH_MEM_WS || path.join(path.dirname(ROOT), 'deepseek-memory', 'reme-workspace');
const SKILL_WS = process.env.DSH_SKILL_WS || path.join(ROOT, 'workspace', 'skills', 'learned');
const DB = process.env.DSH_SOUL_DB || path.join(HOME, '.dsh', 'dsh-soul', 'shared', 'evolve.sqlite');

// ---------- 工具 ----------
const q = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
};
const sum = (a) => a.reduce((x, y) => x + y, 0);
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const contains = (text, ev) => {
  if (!ev) return false;
  return norm(text).includes(norm(ev));
};

// ---------- RAGAS 检索级口径（node 自实现，不引入 Python RAGAS 框架）----------
const FAITHFULNESS_UNVERIFIED = {
  status: 'unverified',
  reason: '题库仅含 q/expect_any，无模型生成 answer 文本；主张-上下文支撑（Faithfulness）在本题库无法计算，未编造 answer。',
};

function ragasFromHits(hits, ev) {
  const fulls = hits.map(h => h.full || h.text || '');
  const rel = fulls.map(f => ev.some(e => contains(f, e)));
  const supported = ev.filter(e => fulls.some(f => contains(f, e)));
  const contextRecall = ev.length ? supported.length / ev.length : null;
  const nRel = rel.filter(Boolean).length;
  let contextPrecision = 0;
  if (nRel > 0) {
    let cum = 0, num = 0;
    rel.forEach((r, i) => { if (r) { cum++; num += cum / (i + 1); } });
    contextPrecision = num / nRel;
  }
  return {
    context_recall: contextRecall,
    context_precision: +contextPrecision.toFixed(4),
    n_rel: nRel,
    matched_evidence: supported,
    faithfulness: FAITHFULNESS_UNVERIFIED,
  };
}

// ---------- 原始语料只读装载（供 full-context 基线与 source_present 核对）----------
function loadCorpus() {
  const corpus = { bySeq: new Map(), blobs: [] };
  try {
    const db = new DatabaseSync(DB, { readOnly: true });
    try {
      const rows = db.prepare("select seq, text from span where kind = 'user/message'").all();
      for (const r of rows) {
        const text = String(r.text || '');
        corpus.bySeq.set('span:' + r.seq, text);
        corpus.blobs.push(text);
      }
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
        corpus.bySeq.set('card:' + title, raw);
        corpus.blobs.push(raw);
      } catch { }
    }
  }

  const jsonlDefs = [
    { file: 'experiences.jsonl', label: '经历' },
    { file: 'verified-facts.jsonl', label: '事实' },
    { file: 'cases.jsonl', label: '案例' },
  ];
  for (const def of jsonlDefs) {
    let raw = '';
    try { raw = fs.readFileSync(STATE_WS + '/' + def.file, 'utf8'); } catch { continue; }
    let ln = 0;
    for (const line of raw.split('\n')) {
      ln++;
      const s = line.trim();
      if (!s) continue;
      let d; try { d = JSON.parse(s); } catch { continue; }
      const id = d.id || (def.file + ':' + ln);
      const text = JSON.stringify(d);
      corpus.bySeq.set('jsonl:' + def.label + ':' + id, text);
      corpus.blobs.push(text);
    }
  }

  try {
    const raw = fs.readFileSync(STATE_WS + '/events.jsonl', 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim(); if (!s) continue;
      let d; try { d = JSON.parse(s); } catch { continue; }
      if (d.type !== 'expression.turn' || d.payload?.kind !== 'express') continue;
      const text = JSON.stringify(d);
      corpus.bySeq.set('event:' + (d.event_id || ''), text);
      corpus.blobs.push(text);
    }
  } catch { }

  try {
    const ng = JSON.parse(fs.readFileSync(STATE_WS + '/neural-graph.json', 'utf8'));
    for (const n of (ng.nodes || [])) {
      corpus.bySeq.set('neural:' + n.id, JSON.stringify(n));
      corpus.blobs.push(JSON.stringify(n));
    }
  } catch { }

  try {
    for (const name of fs.readdirSync(SKILL_WS).filter(f => f.endsWith('.json'))) {
      try {
        const d = JSON.parse(fs.readFileSync(SKILL_WS + '/' + name, 'utf8'));
        const id = String(d.id || name.replace(/\.json$/, ''));
        corpus.bySeq.set('skill:' + id, JSON.stringify(d));
        corpus.blobs.push(JSON.stringify(d));
      } catch { }
    }
  } catch { }

  return corpus;
}

function resolveFull(corpus, hit) {
  const key = hit.seq;
  if (corpus.bySeq.has(key)) return corpus.bySeq.get(key);
  if (hit.src === 'span' && corpus.bySeq.has('span:' + key)) return corpus.bySeq.get('span:' + key);
  return '';
}

function loadBank(pathStr) {
  const raw = fs.readFileSync(pathStr, 'utf8').replace(/^\uFEFF/, '');
  const rows = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let d; try { d = JSON.parse(s); } catch { continue; }
    rows.push(d);
  }
  return rows;
}

function scoreArm(mode, bank, corpus) {
  const rows = [];
  let indexStats = null;

  // 冷启一次（真实冷启：进程内第一次调用会现建索引）
  let cold = null;
  try {
    const t0 = process.hrtime.bigint();
    const warm = buildRecallSyncSource('索引预热：这一条只为把快照建好，不参与评分', { source: mode });
    cold = { ms: +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1), chars: warm.length };
  } catch (e) { cold = { error: String((e && e.message) || e) }; }

  for (const item of bank) {
    const t0 = process.hrtime.bigint();
    let text = '', hits = [], error = '';
    try {
      text = buildRecallSyncSource(item.q, { source: mode });
      const h = recallHitsSource(item.q, { source: mode, top: TOP });
      if (h.error) error = h.error;
      hits = (h.hits || []).map(x => ({
        seq: x.seq, src: x.src, rel: x.rel, w: x.w, decay: x.decay, eff: x.eff, text: x.text,
        loc: x.loc, full: '',
      }));
      for (const hh of hits) hh.full = resolveFull(corpus, hh) || hh.text;
      if (!indexStats && h.stats) indexStats = h.stats;
    } catch (e) { error = String((e && e.message) || e); }
    const ms = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);

    const passRel = hits.filter(h => h.rel >= MIN_REL);
    const rec = {
      id: item.id, type: item.type, q: item.q, in_db: !!item.in_db,
      expect_any: item.expect_any || [], note: item.note || '',
      ms, inject_chars: text.length,
      hits_n: hits.length, hits_pass_rel: passRel.length,
      max_rel: hits.length ? Math.max(...hits.map(h => h.rel)) : 0,
      hits: hits.map(h => ({ ...h, full: resolveFull(corpus, h) || h.text })),
      error,
    };

    if (item.in_db) {
      const ev = item.expect_any || [];
      rec.source_present = ev.some(e => corpus.blobs.some(b => contains(b, e)));
      let hitRank = null, matchedEv = null, matchedHit = null, headOnly = false;
      hits.forEach((h, i) => {
        const full = h.full || '';
        for (const e of ev) {
          if (hitRank === null && contains(full, e)) {
            hitRank = i + 1; matchedEv = e;
            matchedHit = { seq: h.seq, src: h.src, rel: h.rel, head: h.text, in_head: contains(h.text, e) };
            headOnly = contains(h.text, e);
          }
        }
      });
      rec.hit = hitRank !== null;
      rec.hit_rank = hitRank;
      rec.matched_evidence = matchedEv;
      rec.matched_hit = matchedHit;
      rec.evidence_in_head = headOnly;
      rec.hit_at3 = hitRank !== null && hitRank <= 3;
      rec.hit_at10 = hitRank !== null && hitRank <= TOP;
      rec.ragas = ragasFromHits(hits, ev);
    } else {
      rec.false_positives = passRel.map(h => ({ seq: h.seq, src: h.src, rel: h.rel, head: h.text }));
      rec.fp_n = passRel.length;
      rec.top3 = hits.slice(0, 3).map(h => ({ seq: h.seq, src: h.src, rel: h.rel, head: h.text }));
      rec.ragas = { context_recall: null, context_precision: null, n_rel: 0, matched_evidence: [], faithfulness: FAITHFULNESS_UNVERIFIED };
    }
    rows.push(rec);
  }

  const inDb = rows.filter(r => r.in_db);
  const notIn = rows.filter(r => !r.in_db);
  const byType = {};
  for (const r of rows) byType[r.type] = (byType[r.type] || 0) + 1;

  const chunkChars = sum(rows.map(r => sum(r.hits.map(h => String(h.text || '').length))));
  const fullChars = sum(rows.map(r => sum(r.hits.map(h => (h.full || '').length))));
  const fullByPass = sum(rows.map(r => sum(r.hits.filter(h => h.rel >= MIN_REL).map(h => (h.full || '').length))));

  // fp 口径：主口径 = fp_eval（题侧轴：not_in_db 过门块计数）；false_positive_n 为旧字段名 alias。
  // gate 块侧轴 gate_fp_n 在 recall-gate.mjs 单独统计，属 diagnostic，不与本题侧轴合并。
  const fpEval = sum(notIn.map(r => r.fp_n));

  // loc 三态（口径见 audit/gate/口径统一对照表-20270101.md §2）：located / file-level / unlocatable / missing。
  const locC = { located: 0, 'file-level': 0, unlocatable: 0, missing: 0 };
  for (const row of rows) for (const h of row.hits) {
    const loc = h.loc;
    if (!loc) { locC.missing++; continue; }
    if (loc.status === 'located') locC.located++;
    else if (loc.status === 'file-level') locC['file-level']++;
    else locC.unlocatable++;
  }
  const locChunksN = rows.reduce((a, r) => a + r.hits.length, 0);
  const locSummary = {
    chunks_n: locChunksN,
    states: { ...locC },
    located_ratio: locChunksN ? +(locC.located / locChunksN).toFixed(3) : null,
    file_or_line_ratio: locChunksN ? +((locC.located + locC['file-level']) / locChunksN).toFixed(3) : null,
    meta: {
      dataset: path.basename(BANK),
      arm: mode,
      round: 'offline-eval',
      constructed: mode === 'new',
      min_rel: MIN_REL,
      states_note: 'located=文件+行号；file-level=仅文件、行号未映射；unlocatable=sqlite 行等不可定位；missing=loc 字段缺失单列，不混入三态。',
    },
  };

  const summary = {
    n_total: rows.length,
    n_in_db: inDb.length,
    n_not_in_db: notIn.length,
    by_type: byType,
    hit_at10: inDb.length ? +(inDb.filter(r => r.hit_at10).length / inDb.length).toFixed(3) : null,
    hit_at3: inDb.length ? +(inDb.filter(r => r.hit_at3).length / inDb.length).toFixed(3) : null,
    hit_at10_n: inDb.filter(r => r.hit_at10).length,
    hit_at3_n: inDb.filter(r => r.hit_at3).length,
    misses: inDb.filter(r => !r.hit_at10).map(r => ({ id: r.id, type: r.type, source_present: r.source_present, q: r.q })),
    miss_ids: inDb.filter(r => !r.hit_at10).map(r => r.id),
    fp_eval: fpEval,
    false_positive_n: fpEval, // alias（旧字段名），= fp_eval；勿与 gate 块侧轴合并
    false_positive_questions: notIn.filter(r => r.fp_n > 0).map(r => ({ id: r.id, fp_n: r.fp_n, top3: r.top3 })),
    fp_gate: {
      status: 'diagnostic',
      note: '块侧轴 gate_fp_n（fabrication+error）由 recall-gate.mjs 单独统计；分类轴待与题侧轴对齐后并表，本轮不合并。',
    },
    loc: locSummary,
    ragas: {
      context_recall: inDb.length ? +(sum(inDb.map(r => r.ragas.context_recall ?? 0)) / inDb.length).toFixed(4) : null,
      context_precision: inDb.length ? +(sum(inDb.map(r => r.ragas.context_precision)) / inDb.length).toFixed(4) : null,
      faithfulness: FAITHFULNESS_UNVERIFIED,
      n_unverified: inDb.length,
      note: 'Context Recall/Precision 为检索级 node 自实现；Faithfulness 题库无 answer 文本，标 unverified，未引入 Python RAGAS 框架。',
    },
    inject_chars_total: sum(rows.map(r => r.inject_chars)),
    inject_chars_p50: q(rows.map(r => r.inject_chars), 0.5),
    ms_p50: q(rows.map(r => r.ms), 0.5),
    ms_p95: q(rows.map(r => r.ms), 0.95),
    chunk_returned_chars: chunkChars,
    full_context_chars: fullChars,
    full_context_chars_pass_rel: fullByPass,
    full_context_ratio: chunkChars ? +(fullChars / chunkChars).toFixed(2) : null,
    full_context_ratio_pass_rel: chunkChars ? +(fullByPass / chunkChars).toFixed(2) : null,
  };

  // 可复算指纹（old/new 同口径；口径见 fingerprint.mjs）
  const fingerprint = computeArmFingerprint(rows);
  fingerprint.index_chunks = indexStats?.chunks ?? null;

  const meta = {
    step: 'S8',
    source: mode,
    script: 'tools/loops/extbrain/eval/extbrain-eval.mjs',
    at: new Date().toISOString(),
    node: process.version,
    cmd: 'node tools/loops/extbrain/eval/extbrain-eval.mjs --source ' + mode,
    bank: BANK, bank_source: BANK_SOURCE, out: OUT, top_k: TOP, min_rel: MIN_REL,
    db: DB,
    source_meta: sourceMeta({ source: mode }),
    index_stats: indexStats,
    cold,
    note: '检索级判分：不接模型判分；in_db 判证据串是否进 top-k，not_in_db 判过门槛命中数。fp 主口径=fp_eval 题侧轴；loc 三态见 summary.loc。source 臂标签见 meta.source。',
  };

  return { meta, summary, fingerprint, rows };
}

function main() {
  let arms;
  if (BOTH) {
    arms = [...SOURCES];
  } else {
    if (!CLI_SOURCE) {
      console.error('[S8] 未显式声明臂：请加 --source old|new，或 --both 双臂并排。');
      process.exit(2);
    }
    if (!SOURCES.includes(CLI_SOURCE)) {
      console.error(`[S8] 未知 source="${CLI_SOURCE}"；合法值：${SOURCES.join('|')}`);
      process.exit(2);
    }
    arms = [CLI_SOURCE];
  }

  const allBank = loadBank(BANK);
  const bank = PICK.length ? allBank.filter((r) => PICK.includes(r.id)) : allBank;
  if (!bank.length) { console.error('[S8] 题库为空（--pick 未命中任何 id）'); process.exit(2); }
  const corpus = loadCorpus();

  const results = {};
  for (const mode of arms) {
    results[mode] = scoreArm(mode, bank, corpus);
  }

  // 落盘：单臂写 --out；双臂写 <out>.old.json / <out>.new.json + compare.json
  const writeOne = (mode, res) => {
    const file = arms.length === 1 ? OUT : OUT.replace(/\.json$/, '') + '.' + mode + '.json';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(res, null, 2), 'utf8');
    return file;
  };

  const files = {};
  for (const mode of arms) files[mode] = writeOne(mode, results[mode]);

  let compare = null;
  if (arms.length > 1) {
    const pick = (r) => ({
      hit_at10: r.summary.hit_at10, hit_at10_n: r.summary.hit_at10_n, miss_ids: r.summary.miss_ids,
      hit_at3: r.summary.hit_at3, false_positive_n: r.summary.false_positive_n,
      ragas: r.summary.ragas,
      index_chunks: r.fingerprint.index_chunks, hit_chunks: r.fingerprint.hit_chunks,
      by_src: r.fingerprint.by_src,
      keys: r.fingerprint.keys,
    });
    compare = {
      meta: { step: 'S8-D1', at: new Date().toISOString(), bank: BANK, top_k: TOP, min_rel: MIN_REL, pick: PICK },
      arms: Object.fromEntries(arms.map((m) => [m, pick(results[m])])),
      files,
    };
    const cmpFile = OUT.replace(/\.json$/, '') + '.compare.json';
    fs.mkdirSync(path.dirname(cmpFile), { recursive: true });
    fs.writeFileSync(cmpFile, JSON.stringify(compare, null, 2), 'utf8');
    files.compare = cmpFile;
  }

  for (const mode of arms) {
    const s = results[mode].summary;
    const fp = results[mode].fingerprint;
    process.stdout.write([
      `[S8 ${mode}] 题数=${s.n_total}（in_db ${s.n_in_db} + not_in_db ${s.n_not_in_db}）`,
      `索引块数=${fp.index_chunks ?? '?'} 命中块=${fp.hit_chunks}`,
      `hit@10=${s.hit_at10} (${s.hit_at10_n}/${s.n_in_db})  miss=${(s.miss_ids || []).join(',') || '无'}`,
      `假阳数=${s.false_positive_n}`,
      `loc located_ratio=${s.loc.located_ratio} file_or_line_ratio=${s.loc.file_or_line_ratio} states=${JSON.stringify(s.loc.states)}`,
      `RAGAS context_recall=${s.ragas.context_recall} context_precision=${s.ragas.context_precision}`,
      `指纹 keys.union=${fp.keys.union.slice(0, 12)}… ordered_per_q=${fp.keys.ordered_per_q.slice(0, 12)}… rels=${fp.keys.rels.slice(0, 12)}…`,
      `落盘=${files[mode]}`,
    ].join('\n') + '\n');
  }
  if (compare) process.stdout.write(`双臂对照落盘=${files.compare}\n`);
  if (AS_JSON && arms.length === 1) process.stdout.write(JSON.stringify(results[arms[0]].summary, null, 2) + '\n');
}

main();
