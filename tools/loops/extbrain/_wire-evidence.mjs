#!/usr/bin/env node
// _wire-evidence.mjs —— 法控续单【二】取证脚本（纯确定性，不跑模型）
//
// 子命令（产物落 wire/）：
//   node _wire-evidence.mjs compare   切前(旁路 adapter) vs 切后(正式入口 new) 逐题对照
//   node _wire-evidence.mjs drill      回滚演练：新→旧→新，三个 worker 各自新进程，比对两次新一致
//   node _wire-evidence.mjs timing     冷/热索引加载与查询耗时（new 与 old 各测一次）
//   node _wire-evidence.mjs loccheck   new 模式 locator 落真实文件行号核验，落不到标 unlocatable
//
// 本脚本只读：不写生产状态；产物只落 wire/。开关：DSH_RECALL_SOURCE / --source（默认 new）。

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../_root.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BANK = path.join(ROOT, 'workspace', 'state', 'extbrain', 's9r-20261225', 'eval', '卷-20261225.jsonl');
const WIRE = path.join(ROOT, 'workspace', 'state', 'extbrain', 's9r-20261225', 'wire');
const INDEX = path.join(ROOT, 'workspace', 'state', 'extbrain', 'recall-corpus-index.jsonl');

import { recallHitsSource, sourceMeta, PARAMS } from './recall-source.mjs';
import { recallNewHits, indexStats } from './recall-corpus-adapter.mjs';

fs.mkdirSync(WIRE, { recursive: true });

function loadBank() {
  return fs.readFileSync(BANK, 'utf8').replace(/^\uFEFF/, '').split('\n')
    .filter((x) => x.trim()).map(JSON.parse);
}

// 命中收成对照口径：块数 / max rel / 来源文件 / 定位 / 块文本前缀
function shape(hits) {
  const rels = hits.map((h) => h.rel);
  return {
    blocks_n: hits.length,
    max_rel: hits.length ? Number(Math.max(...rels).toFixed(6)) : 0,
    sources: [...new Set(hits.map((h) => (h.loc?.file || h.src)))].sort(),
    seqs: hits.map((h) => h.seq),
    loc: hits.map((h) => ({
      seq: h.seq, src: h.src, file: h.loc?.file ?? null,
      line: h.loc?.line ?? null, end_line: h.loc?.end_line ?? null,
      text_head: String(h.text || '').replace(/\s+/g, ' ').trim().slice(0, 24),
    })),
  };
}

// mode: 'adapter'=旁路直读派生索引；'entry'=经 recall-source 开关（当前进程默认 new）
function runBank(mode) {
  const rows = [];
  for (const item of loadBank()) {
    const r = mode === 'adapter'
      ? recallNewHits(item.q, { top: PARAMS.TOP })
      : recallHitsSource(item.q, { top: PARAMS.TOP });
    rows.push({ id: item.id, type: item.type, in_db: !!item.in_db, q: item.q, ...shape(r.hits), error: r.error || '' });
  }
  return rows;
}

function indexHash() {
  const buf = fs.readFileSync(INDEX);
  return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
}

// ---------- compare ----------
function cmdCompare() {
  const pre = runBank('adapter');
  const post = runBank('entry');
  const byId = new Map(post.map((r) => [r.id, r]));
  const diffs = [];
  for (const a of pre) {
    const b = byId.get(a.id);
    const same = a.blocks_n === b.blocks_n && a.max_rel === b.max_rel
      && JSON.stringify(a.sources) === JSON.stringify(b.sources)
      && JSON.stringify(a.seqs) === JSON.stringify(b.seqs);
    if (!same) {
      diffs.push({ id: a.id, pre: { blocks_n: a.blocks_n, max_rel: a.max_rel, sources: a.sources, seqs: a.seqs }, post: { blocks_n: b.blocks_n, max_rel: b.max_rel, sources: b.sources, seqs: b.seqs } });
    }
  }
  const summary = {
    n_questions: pre.length,
    n_diff: diffs.length,
    expected: '主卷零命中 0、中位块数 4、打满 TOP4 8/10、对照 0/5',
    source: sourceMeta(),
    index: indexHash(),
  };
  fs.writeFileSync(path.join(WIRE, '切前切后对照.json'), JSON.stringify({ summary, rows_pre: pre, rows_post: post, diffs }, null, 2), 'utf8');
  console.log('[compare] 题数', pre.length, '差异', diffs.length);
}

// ---------- drill（新→旧→新，三个新进程） ----------
function worker(mode) {
  const env = { ...process.env, DSH_RECALL_SOURCE: mode };
  const json = execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--worker', mode], {
    cwd: HERE, encoding: 'utf8', env,
  });
  return JSON.parse(json);
}

function cmdDrill() {
  const runs = { new1: worker('new'), old: worker('old'), new2: worker('new') };
  const byId = (rows) => new Map(rows.map((r) => [r.id, r]));
  const n1 = byId(runs.new1.rows), n2 = byId(runs.new2.rows), ol = byId(runs.old.rows);
  const perQ = [];
  for (const it of loadBank()) {
    const a = n1.get(it.id), b = n2.get(it.id), o = ol.get(it.id);
    perQ.push({
      id: it.id, in_db: !!it.in_db,
      new1_n: a.blocks_n, old_n: o.blocks_n, new2_n: b.blocks_n,
      new1_max: a.max_rel, old_max: o.max_rel, new2_max: b.max_rel,
      new1_sources: a.sources, old_sources: o.sources, new2_sources: b.sources,
      new_eq: a.blocks_n === b.blocks_n && a.max_rel === b.max_rel && JSON.stringify(a.seqs) === JSON.stringify(b.seqs),
    });
  }
  const newEq = perQ.every((x) => x.new_eq);
  const summary = {
    order: ['new1', 'old', 'new2'],
    two_new_runs_equal: newEq,
    expected: '两次新索引结果块数/rel/seq 数值一致；旧模式可复现',
    source: sourceMeta(),
    index: indexHash(),
  };
  fs.writeFileSync(path.join(WIRE, '回滚演练.json'), JSON.stringify({ summary, perQ, raw: runs }, null, 2), 'utf8');
  console.log('[drill] 两次新一致', newEq, '题数', perQ.length);
}

// ---------- timing ----------
function cmdTiming() {
  const out = { source: sourceMeta(), index: indexHash(), cold_hot: {} };

  {
    const t0 = process.hrtime.bigint();
    const st = indexStats();
    const coldIndex = Number(process.hrtime.bigint() - t0) / 1e6;
    const q0 = process.hrtime.bigint();
    recallNewHits(loadBank()[0].q, { top: PARAMS.TOP });
    const coldQuery = Number(process.hrtime.bigint() - q0) / 1e6;

    const t1 = process.hrtime.bigint();
    indexStats();
    const hotIndex = Number(process.hrtime.bigint() - t1) / 1e6;
    const q1 = process.hrtime.bigint();
    recallNewHits(loadBank()[0].q, { top: PARAMS.TOP });
    const hotQuery = Number(process.hrtime.bigint() - q1) / 1e6;

    out.cold_hot.new = {
      chunks: st.chunks,
      cold_index_ms: +coldIndex.toFixed(2),
      cold_query_ms: +coldQuery.toFixed(2),
      hot_index_ms: +hotIndex.toFixed(2),
      hot_query_ms: +hotQuery.toFixed(2),
      note: '冷=本进程首次加载索引；热=同进程二次/缓存。查询 ms 为单次代表题，未重复采样。',
    };
  }

  {
    const env = { ...process.env, DSH_RECALL_SOURCE: 'old' };
    const json = execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--timing-old'], { cwd: HERE, encoding: 'utf8', env });
    const oldT = JSON.parse(json);
    out.cold_hot.old = {
      chunks: oldT.chunks ?? 'unverified',
      cards: oldT.cards ?? 'unverified',
      cold_call_ms: oldT.cold_call_ms,
      hot_call_ms: oldT.hot_call_ms,
      note: 'old 模式首条调用触发快照读/重建；第二条走进程内缓存。冷/热均在独立新进程内测量。',
    };
  }

  fs.writeFileSync(path.join(WIRE, '启动耗时.json'), JSON.stringify(out, null, 2), 'utf8');
  console.log('[timing] new cold_index', out.cold_hot.new.cold_index_ms, 'hot_query', out.cold_hot.new.hot_query_ms);
}

// ---------- loccheck ----------
const normKey = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
const cjkBigrams = (s) => {
  const t = normKey(s);
  const out = [];
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    if ([...g].every((ch) => /[一-鿿]/.test(ch))) out.push(g);
  }
  return out;
};

function cmdLoccheck() {
  const rows = runBank('entry');
  const detail = [];
  let fileOk = 0, lineOk = 0, verbatim = 0, keywordOk = 0, recordLevel = 0, located = 0, unlocatable = 0;
  for (const r of rows) {
    for (const h of r.loc) {
      const rec = { id: r.id, seq: h.seq, file: h.file, line: h.line, end_line: h.end_line, text_head: h.text_head, status: 'located', reason: '' };
      if (!h.file) {
        rec.status = 'unlocatable'; rec.reason = 'no-file';
      } else if (!fs.existsSync(h.file)) {
        rec.status = 'unlocatable'; rec.reason = 'file-missing';
      } else {
        fileOk++;
        const lines = fs.readFileSync(h.file, 'utf8').split('\n');
        if (h.line < 1 || h.line > lines.length || h.end_line > lines.length) {
          rec.status = 'unlocatable'; rec.reason = 'line-out-of-range';
        } else {
          lineOk++;
          const body = normKey(lines.slice(h.line - 1, h.end_line).join('\n'));
          const probe = normKey(h.text_head).slice(0, 18);
          const verb = probe.length >= 6 && body.includes(probe);
          const grams = cjkBigrams(h.text_head).slice(0, 4);
          const kw = grams.some((g) => body.includes(g));
          const ext = (h.file || '').split('.').pop().toLowerCase();
          rec.verbatim = verb; rec.keyword = kw;
          if (verb) { rec.loc_level = 'verbatim'; verbatim++; }
          else if (kw) { rec.loc_level = 'keyword-range'; keywordOk++; }
          else if (ext === 'json') { rec.loc_level = 'record-level'; recordLevel++; rec.reason = 'pretty-json: 行号落在文件/记录起点，块文本字段在后续行'; }
          else { rec.loc_level = 'unlocatable'; rec.reason = 'keyword-miss'; }
        }
      }
      if (rec.loc_level === 'unlocatable' || rec.status === 'unlocatable') { rec.status = 'unlocatable'; unlocatable++; }
      else { rec.status = 'located'; located++; }
      detail.push(rec);
    }
  }
  const summary = {
    n_questions: rows.length,
    blocks_total: detail.length,
    file_resolved: fileOk,
    line_in_range: lineOk,
    verbatim_head_match: verbatim,
    keyword_match: keywordOk,
    record_level_json: recordLevel,
    located, unlocatable,
    note: '三级核验：①source_file 存在 ②行号落在文件行数内 ③块文本前缀逐字命中(verbatim)或中文 bigram 命中(keyword)。jsonl/json 派生块文本由字段拼接，前缀非原文逐字子串，按 keyword 口径判定。',
    source: sourceMeta(),
    index: indexHash(),
  };
  fs.writeFileSync(path.join(WIRE, '定位退化检查.json'), JSON.stringify({ summary, detail }, null, 2), 'utf8');
  console.log('[loccheck] located', located, 'unlocatable', unlocatable, 'verbatim', verbatim, 'keyword', keywordOk);
}

// ---------- worker：单进程跑全部题，按 mode 输出 ----------
function main() {
  const argv = process.argv.slice(2);
  const wi = argv.indexOf('--worker');
  if (wi >= 0) {
    const mode = argv[wi + 1];
    const rows = [];
    for (const item of loadBank()) {
      const r = recallHitsSource(item.q, { top: PARAMS.TOP });
      rows.push({ id: item.id, type: item.type, in_db: !!item.in_db, ...shape(r.hits), error: r.error || '' });
    }
    process.stdout.write(JSON.stringify({ mode, rows }) + '\n');
    return;
  }
  const ti = argv.indexOf('--timing-old');
  if (ti >= 0) {
    const q0 = loadBank()[0].q, q1 = loadBank()[1].q;
    const t0 = process.hrtime.bigint();
    const r1 = recallHitsSource(q0, { top: PARAMS.TOP });
    const cold = Number(process.hrtime.bigint() - t0) / 1e6;
    const t1 = process.hrtime.bigint();
    recallHitsSource(q1, { top: PARAMS.TOP });
    const hot = Number(process.hrtime.bigint() - t1) / 1e6;
    process.stdout.write(JSON.stringify({
      chunks: r1.stats?.chunks, cards: r1.stats?.cards,
      cold_call_ms: +cold.toFixed(2), hot_call_ms: +hot.toFixed(2),
    }) + '\n');
    return;
  }
  const cmd = argv[0];
  if (cmd === 'compare') cmdCompare();
  else if (cmd === 'drill') cmdDrill();
  else if (cmd === 'timing') cmdTiming();
  else if (cmd === 'loccheck') cmdLoccheck();
  else console.error('unknown cmd', cmd);
}

main();
