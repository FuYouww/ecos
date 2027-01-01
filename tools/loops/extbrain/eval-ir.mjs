#!/usr/bin/env node
// eval-ir.mjs —— 外脑检索「纯 IR 基线」：无模型判分、纯 node 自实现
//
// 口径：
//   · 生产臂（prod）：复用生产召回入口 recall-source.mjs 的 recallHitsSource，与 S8 评测台同源；
//     门槛 MIN_REL=0.20（2027-01-02 起默认跟随生产；--min-rel 可显式覆盖）、TOP 可配（--top，默认 10）。判命中对齐 S8：证据串出现在命中对应的
//     整篇原文（full）里，full 解析不出再回退块文本。
//   · 对照臂（bm25）：同一份派生索引 recall-corpus-index.jsonl 上自实现 BM25（k1=1.5, b=0.75），
//     作为词法对照下限，不接任何模型/语义向量。BM25 臂只有索引块文本，按块文本判相关。
//
// 金标：题库 expect_any（OR 口径）。某记录/块相关 ⇔ 归一化（小写、去空白/标点）后包含任一 expect_any 串。
// 仅 in_db 题参与 Recall/MRR/nDCG/HitRate 统计；not_in_db 题只记过门槛假阳数（对齐反例门）。
//
// 指标（公式见报告 audit/research/工具落地-检索度量RAGAS-20261229.md）：
//   · Recall@K   = top-K 内相关块数 / 语料内相关记录总数（题均，块级）
//   · MRR        = 1 / 首个相关块排名（无命中=0，题均）
//   · nDCG@10    = DCG@10 / IDCG@10（二值相关，题均）
//   · HitRate@K  = top-K 内至少命中 1 个相关块的题占比
//
// CLI：
//   node tools/loops/extbrain/eval-ir.mjs                 # 跑 50q + 15卷
//   node tools/loops/extbrain/eval-ir.mjs --bank <jsonl> --out <json> --top 10
//
// 落盘：workspace/state/extbrain/eval-ir-20261229.json（默认）。只读，不写生产状态。

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROOT } from '../_root.mjs';
import { recallHitsSource, sourceMeta } from './recall-source.mjs';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const TOP = Number(argOf('--top', 10));
const MIN_REL = Number(argOf('--min-rel', 0.20));
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/eval-ir-20261229.json'));

// 验收尺落点：优先 audit/gate/bench/ 登记主本；不存在则回退旧路径（只读镜像）。
const BENCH_ROOT = path.join(ROOT, 'audit/gate/bench');
function resolveBench(relBench, relLegacy) {
  const bench = path.resolve(BENCH_ROOT, relBench);
  return fs.existsSync(bench) ? bench : path.resolve(ROOT, relLegacy);
}
const BANKS = [
  { label: '50q', file: resolveBench('questions/extbrain-50q.jsonl', 'tools/loops/extbrain/eval/extbrain-50q.jsonl') },
  { label: '15卷', file: resolveBench('questions/卷-20261225.jsonl', 'workspace/state/extbrain/s9r-20261225/eval/卷-20261225.jsonl') },
];
const KS = [1, 3, TOP];
const INDEX_FILE = path.join(ROOT, 'workspace/state/extbrain/recall-corpus-index.jsonl');

const STATE_WS = process.env.DSH_STATE_WS || 'C:/ecos\\workspace\\state';
const MEM_WS = process.env.DSH_MEM_WS || 'C:/ecos-data/reme-workspace';
const SKILL_WS = process.env.DSH_SKILL_WS || 'C:/ecos\\workspace\\skills\\learned';
const DB = process.env.DSH_SOUL_DB || '__HOME__\\.dsh\\dsh-soul\\shared\\evolve.sqlite';

// ---------- 文本归一 / 相关判定（与 extbrain-eval.mjs 同口径）----------
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/[^\p{Letter}\p{Number}¥%@._#/-]/gu, '');
const contains = (text, ev) => { if (!ev) return false; return norm(text).includes(norm(ev)); };
const hitText = (h) => h.text || h.full || '';

// ---------- 整篇原文库（复制 S8 loadCorpus，旧六源 + 源7，只读）----------
function loadCorpus() {
  const bySeq = new Map(); const blobs = [];
  const put = (key, text) => { bySeq.set(key, text); blobs.push(text); };

  try {
    const db = new DatabaseSync(DB, { readOnly: true });
    try {
      const rows = db.prepare("select seq, text from span where kind = 'user/message'").all();
      for (const r of rows) put('span:' + r.seq, String(r.text || ''));
    } finally { try { db.close(); } catch { } }
  } catch { }

  const walk = (dir, acc = []) => {
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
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
        put('card:' + title, raw);
      } catch { }
    }
  }
  for (const def of [{ file: 'experiences.jsonl', label: '经历' }, { file: 'verified-facts.jsonl', label: '事实' }, { file: 'cases.jsonl', label: '案例' }]) {
    let raw = ''; try { raw = fs.readFileSync(STATE_WS + '/' + def.file, 'utf8'); } catch { continue; }
    let ln = 0;
    for (const line of raw.split('\n')) {
      ln++; const s = line.trim(); if (!s) continue;
      let d; try { d = JSON.parse(s); } catch { continue; }
      const id = d.id || (def.file + ':' + ln);
      put('jsonl:' + def.label + ':' + id, JSON.stringify(d));
    }
  }
  try {
    const raw = fs.readFileSync(STATE_WS + '/events.jsonl', 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim(); if (!s) continue;
      let d; try { d = JSON.parse(s); } catch { continue; }
      if (d.type !== 'expression.turn' || d.payload?.kind !== 'express') continue;
      put('event:' + (d.event_id || ''), JSON.stringify(d));
    }
  } catch { }
  try {
    const ng = JSON.parse(fs.readFileSync(STATE_WS + '/neural-graph.json', 'utf8'));
    for (const n of (ng.nodes || [])) put('neural:' + n.id, JSON.stringify(n));
  } catch { }
  try {
    for (const name of fs.readdirSync(SKILL_WS).filter(f => f.endsWith('.json'))) {
      try {
        const d = JSON.parse(fs.readFileSync(SKILL_WS + '/' + name, 'utf8'));
        const id = String(d.id || name.replace(/\.json$/, ''));
        put('skill:' + id, JSON.stringify(d));
      } catch { }
    }
  } catch { }
  return { bySeq, blobs };
}
function resolveFull(corpus, hit) {
  if (corpus.bySeq.has(hit.seq)) return corpus.bySeq.get(hit.seq);
  if (hit.src === 'span' && corpus.bySeq.has('span:' + hit.seq)) return corpus.bySeq.get('span:' + hit.seq);
  return '';
}

// ---------- 索引装载（BM25 与 BM25 金标 GT 共用）----------
function loadIndex() {
  const raw = fs.readFileSync(INDEX_FILE, 'utf8').replace(/^\uFEFF/, '');
  const chunks = [];
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let r; try { r = JSON.parse(s); } catch { continue; }
    chunks.push({ block_id: r.block_id, source_file: r.source_file, text: r.text || '' });
  }
  return chunks;
}

// ---------- BM25 词法基线 ----------
function tokenize(text) {
  const out = [];
  const segs = String(text || '').toLowerCase().match(/[\u4e00-\u9fa5]+|[a-z0-9_./¥%-]+/g) || [];
  for (const seg of segs) {
    if (/^[a-z0-9_./¥%-]+$/.test(seg)) { out.push(seg); continue; }
    if (seg.length === 1) { out.push(seg); continue; }
    for (let i = 0; i < seg.length - 1; i++) out.push(seg.slice(i, i + 2));
  }
  return out;
}

function buildBm25(chunks) {
  const k1 = 1.5, b = 0.75;
  const N = chunks.length;
  const docTokens = chunks.map((c) => tokenize(c.text));
  const tf = docTokens.map((toks) => {
    const bag = new Map();
    for (const t of toks) bag.set(t, (bag.get(t) || 0) + 1);
    return bag;
  });
  const df = new Map();
  docTokens.forEach((toks) => { for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1); });
  const idf = new Map();
  for (const [t, n] of df) idf.set(t, Math.log(1 + (N - n + 0.5) / (n + 0.5)));
  const dl = docTokens.map((t) => t.length);
  const avgdl = dl.length ? dl.reduce((x, y) => x + y, 0) / dl.length : 1;

  const qTokensCache = new Map();
  const qTokensOf = (q) => {
    if (!qTokensCache.has(q)) qTokensCache.set(q, [...new Set(tokenize(q))]);
    return qTokensCache.get(q);
  };

  return {
    N, avgdl,
    // 单题打分：查询分词只算一次，返回 [{ i, s }] 降序
    rank(query, topK) {
      const qTokens = qTokensOf(query);
      const scored = [];
      for (let i = 0; i < chunks.length; i++) {
        const bag = tf[i];
        let s = 0;
        const len = dl[i] || 1;
        for (const t of qTokens) {
          if (!bag.has(t)) continue;
          const f = bag.get(t);
          s += (idf.get(t) || 0) * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * len / avgdl)));
        }
        if (s > 0) scored.push({ i, s });
      }
      scored.sort((a, b) => b.s - a.s);
      return scored.slice(0, topK);
    },
    score(query, i) {
      const bag = tf[i]; let s = 0; const len = dl[i] || 1;
      for (const t of qTokensOf(query)) {
        if (!bag.has(t)) continue;
        const f = bag.get(t);
        s += (idf.get(t) || 0) * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * len / avgdl)));
      }
      return s;
    },
  };
}

// ---------- 指标 ----------
function dcg(rel, k) {
  let s = 0;
  for (let i = 0; i < Math.min(k, rel.length); i++) if (rel[i]) s += 1 / Math.log2(i + 2);
  return s;
}
function idcg(g, k) {
  const m = Math.min(k, g);
  let s = 0;
  for (let j = 1; j <= m; j++) s += 1 / Math.log2(j + 1);
  return s;
}

// ranked: 布尔相关数组（按返回序）；gtN：语料内相关记录总数
function metricsFromRanked(ranked, gtN, ks) {
  const rel = ranked;
  const first = rel.findIndex(Boolean);
  const out = { mrr: first >= 0 ? 1 / (first + 1) : 0, first_rel_rank: first >= 0 ? first + 1 : null };
  for (const k of ks) {
    const topRel = rel.slice(0, k).filter(Boolean).length;
    out[`recall@${k}`] = gtN > 0 ? topRel / gtN : null;
    out[`hitrate@${k}`] = first >= 0 && first < k ? 1 : 0;
  }
  out[`ndcg@${TOP}`] = idcg(gtN, TOP) > 0 ? dcg(rel, TOP) / idcg(gtN, TOP) : null;
  return out;
}

const avg = (arr) => arr.length ? arr.reduce((x, y) => x + y, 0) / arr.length : null;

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

// ---------- 主流程 ----------
const corpus = loadCorpus();
const chunks = loadIndex();
const bm25 = buildBm25(chunks);

// 原始语料内相关记录数（full 口径 GT）
function gtCountFull(ev) {
  if (!ev.length) return 0;
  return corpus.blobs.filter((b) => ev.some((e) => contains(b, e))).length;
}
// 索引内相关块（BM25 口径 GT）
function gtSetIndex(ev) {
  const set = new Set();
  chunks.forEach((c, i) => { if (ev.some((e) => contains(c.text, e))) set.add(i); });
  return set;
}

const report = {
  meta: {
    step: 'IR-BASELINE',
    at: new Date().toISOString(),
    node: process.version,
    cmd: 'node tools/loops/extbrain/eval-ir.mjs',
    top_k: TOP, min_rel: MIN_REL,
    index_file: INDEX_FILE.replace(/\\/g, '/'),
    index_chunks: chunks.length,
    corpus_blobs: corpus.blobs.length,
    bm25: { k1: 1.5, b: 0.75, avgdl: +bm25.avgdl.toFixed(1) },
    source: sourceMeta(),
    note: '纯 IR 基线：不接模型判分；生产臂同源 recallHitsSource（full 口径，对齐 S8），BM25 为词法对照下限。',
  },
  banks: {},
};

for (const bank of BANKS) {
  const rows = loadBank(path.resolve(ROOT, bank.file));
  const perBank = { file: bank.file, n_total: rows.length, prod: {}, bm25: {}, rows: [] };
  const fp = { prod: 0, bm25: 0 };

  for (const item of rows) {
    const ev = item.expect_any || [];
    const row = { id: item.id, type: item.type, q: item.q, in_db: !!item.in_db, expect_any: ev };

    if (item.in_db) {
      const gtN = gtCountFull(ev);
      row.gt_n_full = gtN;

      // --- 生产臂（full 口径）---
      let prodRanked = [];
      try {
        const h = recallHitsSource(item.q, { top: TOP });
        prodRanked = (h.hits || []).map((hh) => {
          const full = resolveFull(corpus, hh) || hitText(hh);
          return ev.some((e) => contains(full, e));
        });
      } catch (e) { row.prod_error = String((e && e.message) || e); }
      row.prod = metricsFromRanked(prodRanked, gtN, KS);
      row.prod_ranked = prodRanked;

      // --- BM25 臂（块文本口径）---
      const gt = gtSetIndex(ev);
      row.gt_n_index = gt.size;
      const scored = bm25.rank(item.q, TOP);
      const bmRanked = scored.map((x) => {
        const c = chunks[x.i];
        return gt.has(x.i) || ev.some((e) => contains(c.text, e));
      });
      row.bm25 = metricsFromRanked(bmRanked, gt.size, KS);
      row.bm25_ranked = bmRanked;
    } else {
      // 反例门：过 MIN_REL 命中即假阳（生产臂口径）；BM25 臂无门槛，仅记返回块数参考。
      let hits = [];
      try { hits = recallHitsSource(item.q, { top: TOP }).hits || []; } catch { }
      const nFp = hits.filter((h) => h.rel >= MIN_REL).length;
      fp.prod += nFp;
      row.prod_fp = nFp;
      row.bm25_top = Math.min(TOP, bm25.rank(item.q, chunks.length).length);
    }
    perBank.rows.push(row);
  }

  const agg = (arm) => {
    const rowsM = perBank.rows.filter((r) => r.in_db && r[arm]);
    return {
      n_in_db: rowsM.length,
      [`recall@1`]: avg(rowsM.map((r) => r[arm][`recall@1`])),
      [`recall@3`]: avg(rowsM.map((r) => r[arm][`recall@3`])),
      [`recall@${TOP}`]: avg(rowsM.map((r) => r[arm][`recall@${TOP}`])),
      mrr: avg(rowsM.map((r) => r[arm].mrr)),
      [`ndcg@${TOP}`]: avg(rowsM.map((r) => r[arm][`ndcg@${TOP}`])),
      [`hitrate@1`]: avg(rowsM.map((r) => r[arm][`hitrate@1`])),
      [`hitrate@3`]: avg(rowsM.map((r) => r[arm][`hitrate@3`])),
      [`hitrate@${TOP}`]: avg(rowsM.map((r) => r[arm][`hitrate@${TOP}`])),
    };
  };
  perBank.prod = agg('prod');
  perBank.bm25 = agg('bm25');
  perBank.false_positive = fp; // alias（旧字段名）
  perBank.fp_eval = fp.prod;   // 主口径：题侧轴（not_in_db 过门块计数）；bm25 臂无门槛，仅参考
  perBank.fp_gate = { status: 'diagnostic', note: '块侧轴 gate_fp_n 在 recall-gate.mjs 单独统计，不与本题侧轴合并。' };
  report.banks[bank.label] = perBank;
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

const line = (s) => process.stdout.write(s + '\n');
line(`[IR-BASELINE] node=${process.version} top=${TOP} min_rel=${MIN_REL} 索引块=${chunks.length} 原文记录=${corpus.blobs.length}`);
for (const label of Object.keys(report.banks)) {
  const b = report.banks[label];
  const p = b.prod, m = b.bm25;
  line(`\n== ${label}（n=${b.n_total}，in_db=${p.n_in_db}，prod fp=${b.false_positive.prod}）==`);
  line(`生产臂  recall@1=${p['recall@1']} recall@3=${p['recall@3']} recall@${TOP}=${p[`recall@${TOP}`]} MRR=${p.mrr} nDCG@${TOP}=${p[`ndcg@${TOP}`]} HitRate@1=${p['hitrate@1']} HitRate@3=${p['hitrate@3']} HitRate@${TOP}=${p[`hitrate@${TOP}`]}`);
  line(`BM25臂   recall@1=${m['recall@1']} recall@3=${m['recall@3']} recall@${TOP}=${m[`recall@${TOP}`]} MRR=${m.mrr} nDCG@${TOP}=${m[`ndcg@${TOP}`]} HitRate@1=${m['hitrate@1']} HitRate@3=${m['hitrate@3']} HitRate@${TOP}=${m[`hitrate@${TOP}`]}`);
}
line(`\n落盘=${OUT}`);
