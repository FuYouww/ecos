#!/usr/bin/env node
// golden-snapshot.mjs —— 召回 golden-snapshot 回归（new 臂为门/判定；old 臂降级为观测/记录）
//
// 【D2 · 2026-12-29】改动要点：
//   · old 模式从「门/判定」降为「观测/记录」：只落盘并打印 old 侧块数 / hit@10 / fp / 键集指纹，
//     不设 fail 阈值、不与基线比对、不一致也不退出 1。
//   · 修掉 old 模式锁元数据读 meta.new_index 的口径串：old 臂锚点走生产库 stats / old_db。
//   · new 模式保留原基线比对门：基线不存在（或 --force）写基线；存在则 diff，不一致退出 1。
//
// 口径（与生产/评测同源，走 recall-source.mjs；臂必须显式声明）：
//   · recallHitsSource / buildRecallSyncSource（--source old|new 或 DSH_RECALL_SOURCE）
//   · 题库：tools/loops/extbrain/eval/extbrain-50q.jsonl（每行 {id,type,q,in_db,expect_any,note}）
//   · 命中判定：in_db 题 = expect_any 任一证据串出现在 top-k 命中块文本里（normalized 子串），记 hit@10 与首个命中位次；
//     not_in_db 题 = 过 MIN_REL=0.20 的命中数（fp_eval 题侧轴）。
//
// 用法：
//   node tools/loops/extbrain/golden-snapshot.mjs --source new [--force] [--top 10]
//   node tools/loops/extbrain/golden-snapshot.mjs --source old            # old 观测，不落基线门
//   node tools/loops/extbrain/golden-snapshot.mjs --source old --out <old-obs.json>

import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../_root.mjs';
import { recallHitsSource, buildRecallSyncSource, sourceMeta } from './recall-source.mjs';
import { computeArmFingerprint } from './fingerprint.mjs';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const BENCH_ROOT = path.join(ROOT, 'audit/gate/bench');
function resolveBench(relBench, relLegacy) {
  const bench = path.resolve(BENCH_ROOT, relBench);
  return fs.existsSync(bench) ? bench : path.resolve(ROOT, relLegacy);
}
const BANK = path.resolve(ROOT, argOf('--bank', resolveBench('questions/extbrain-50q.jsonl', 'tools/loops/extbrain/eval/extbrain-50q.jsonl')));
const DEFAULT_OUT = process.argv.includes('--source') && argv[argv.indexOf('--source') + 1] === 'old'
  ? 'workspace/state/extbrain/golden-snapshot-old-obs.json'
  : 'workspace/state/extbrain/golden-snapshot-baseline.json';
const OUT = path.resolve(ROOT, argOf('--out', DEFAULT_OUT));
const TOP = Number(argOf('--top', 10));
const FORCE = argv.includes('--force');
const MIN_REL = 0.20;   // 2027-01-02 起默认跟随生产 recall.mjs 门槛 0.20

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const contains = (text, ev) => (ev ? norm(text).includes(norm(ev)) : false);

function loadBank(p) {
  const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
  return raw.split('\n').filter((x) => x.trim()).map((l) => JSON.parse(l));
}

function snapshot(mode) {
  const bank = loadBank(BANK);

  // 冷启预热：进程内第一次调用会现建索引，先跑一条不参与评分（与 eval 口径一致）
  try { buildRecallSyncSource('索引预热：这一条只为把快照建好，不参与评分', { source: mode }); } catch { /* 不挡主流程 */ }

  const meta = sourceMeta({ source: mode });
  const rows = [];
  let indexStats = null;

  for (const item of bank) {
    let text = '', hits = [], error = '';
    try {
      text = buildRecallSyncSource(item.q, { source: mode });
      const h = recallHitsSource(item.q, { source: mode, top: TOP });
      error = h.error || '';
      if (!indexStats && h.stats) indexStats = h.stats;
      hits = (h.hits || []).map((x) => ({ seq: x.seq, src: x.src, rel: x.rel, text: x.text }));
    } catch (e) { error = String((e && e.message) || e); }

    const passRel = hits.filter((h) => h.rel >= MIN_REL);
    const rec = {
      id: item.id, type: item.type, in_db: !!item.in_db,
      expect_any: item.expect_any || [],
      hit: false, hit_rank: null, matched_evidence: null,
      seqs: hits.map((h) => h.seq),
      srcs: hits.map((h) => h.src),
      rels: hits.map((h) => h.rel),
      inject_chars: text.length,
      error,
    };

    if (item.in_db) {
      let hitRank = null, matched = null;
      hits.forEach((h, i) => {
        for (const e of rec.expect_any) {
          if (hitRank === null && contains(h.text, e)) { hitRank = i + 1; matched = e; }
        }
      });
      rec.hit = hitRank !== null;
      rec.hit_rank = hitRank;
      rec.matched_evidence = matched;
    } else {
      rec.fp_n = passRel.length;
      rec.top3 = hits.slice(0, 3).map((h) => ({ seq: h.seq, src: h.src, rel: h.rel }));
    }
    rows.push(rec);
  }

  const inDb = rows.filter((r) => r.in_db);
  const summary = {
    n_total: rows.length,
    n_in_db: inDb.length,
    n_not_in_db: rows.length - inDb.length,
    hit_at10_n: inDb.filter((r) => r.hit).length,
    hit_at10: inDb.length ? +(inDb.filter((r) => r.hit).length / inDb.length).toFixed(3) : null,
    miss_ids: inDb.filter((r) => !r.hit).map((r) => r.id),
    fp_n: rows.filter((r) => !r.in_db).reduce((a, r) => a + (r.fp_n || 0), 0),
  };

  const fingerprint = computeArmFingerprint(rows);
  fingerprint.index_chunks = indexStats?.chunks ?? null;

  // 锚点：new 臂用派生索引文件 sha256；old 臂无文件锁，登记生产库 stats 与 old_db，sha256 标 unverified。
  const index = mode === 'new'
    ? {
      chunks: meta.new_index?.chunks ?? null,
      sha256: meta.new_index?.sha256 ?? null,
      bytes: meta.new_index?.bytes ?? null,
      index_file: meta.new_index?.index ?? null,
    }
    : {
      chunks: indexStats?.chunks ?? null,
      sha256: 'unverified-source-snapshot',
      old_db: meta.old_db ?? null,
      note: 'old 臂无派生索引文件可锁；锚点为生产 recall.mjs 库快照，需固定语料重复跑标定后再补文件级指纹。',
    };

  return {
    mode,
    policy: mode === 'old' ? 'observation-only' : 'gate',
    meta: {
      node: process.version,
      cmd: 'node tools/loops/extbrain/golden-snapshot.mjs --source ' + mode,
      bank: BANK.replace(/\\/g, '/'),
      top: TOP,
      min_rel: MIN_REL,
      source: meta,
      built_at: new Date().toISOString(),
    },
    index,
    fingerprint,
    keys: fingerprint.keys,
    summary,
    rows,
  };
}

function diffSnapshot(cur, base) {
  const diffs = [];
  if (cur.index.chunks !== base.index.chunks) diffs.push(`index.chunks: 当前 ${cur.index.chunks} != 基线 ${base.index.chunks}`);
  if (cur.index.sha256 !== base.index.sha256) diffs.push(`index.sha256: 当前 ${cur.index.sha256} != 基线 ${base.index.sha256}`);
  if (cur.keys.union !== base.keys.union) diffs.push(`keys.union 指纹不一致（当前 ${cur.keys.union.slice(0, 12)}…）`);
  if (cur.keys.ordered_per_q !== base.keys.ordered_per_q) diffs.push('keys.ordered_per_q 指纹不一致（逐题有序命中）');
  if (cur.meta.source?.mode !== base.meta.source?.mode) diffs.push(`source.mode: ${cur.meta.source?.mode} != ${base.meta.source?.mode}`);

  for (const k of ['n_total', 'n_in_db', 'n_not_in_db', 'hit_at10_n', 'hit_at10', 'fp_n']) {
    if (JSON.stringify(cur.summary[k]) !== JSON.stringify(base.summary[k])) {
      diffs.push(`summary.${k}: 当前 ${JSON.stringify(cur.summary[k])} != 基线 ${JSON.stringify(base.summary[k])}`);
    }
  }
  if (JSON.stringify(cur.summary.miss_ids) !== JSON.stringify(base.summary.miss_ids)) {
    diffs.push(`summary.miss_ids: 当前 ${JSON.stringify(cur.summary.miss_ids)} != 基线 ${JSON.stringify(base.summary.miss_ids)}`);
  }

  const byId = new Map(base.rows.map((r) => [r.id, r]));
  for (const ra of cur.rows) {
    const rb = byId.get(ra.id);
    if (!rb) { diffs.push(`题 ${ra.id} 在基线中缺失`); continue; }
    for (const k of ['hit', 'hit_rank', 'matched_evidence']) {
      if (JSON.stringify(ra[k]) !== JSON.stringify(rb[k])) {
        diffs.push(`${ra.id}.${k}: 当前 ${JSON.stringify(ra[k])} != 基线 ${JSON.stringify(rb[k])}`);
      }
    }
    if (JSON.stringify(ra.seqs) !== JSON.stringify(rb.seqs)) diffs.push(`${ra.id}.seqs 有序序列不一致`);
    if (JSON.stringify(ra.rels) !== JSON.stringify(rb.rels)) diffs.push(`${ra.id}.rels 分数不一致`);
  }
  for (const rb of base.rows) {
    if (!cur.rows.find((r) => r.id === rb.id)) diffs.push(`基线多出题 ${rb.id}，当前快照缺失`);
  }
  return diffs;
}

// 臂必须显式（resolveSource/sourceMeta 抛错即退出）
let mode;
try {
  mode = sourceMeta({}).mode;
} catch (e) {
  console.error('[golden] ' + String(e && e.message || e));
  process.exit(2);
}

const snap = snapshot(mode);

// D2：old 臂 = 观测/记录，不读基线、不比对、不设 fail 阈值，一律退出 0。
if (mode === 'old') {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(snap, null, 2), 'utf8');
  console.log(`[golden-old][观测] chunks=${snap.index.chunks} hit@10=${snap.summary.hit_at10} (${snap.summary.hit_at10_n}/${snap.summary.n_in_db}) fp_n=${snap.summary.fp_n} miss=${snap.summary.miss_ids.join(',') || '无'}`);
  console.log(`[golden-old][观测] keys.union=${snap.keys.union.slice(0, 12)}… ordered_per_q=${snap.keys.ordered_per_q.slice(0, 12)}… rels=${snap.keys.rels.slice(0, 12)}…`);
  console.log(`[golden-old][观测] 仅记录不设阈值；落盘=${OUT}`);
  process.exit(0);
}

// new 臂 = 基线门
let baseline = null;
try { if (fs.existsSync(OUT)) baseline = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (e) { baseline = null; }

if (!baseline || FORCE) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(snap, null, 2), 'utf8');
  console.log(`[golden] BASELINE WRITTEN: ${OUT}`);
  console.log(`[golden] chunks=${snap.index.chunks} index=${snap.index.sha256?.slice(0, 12)}… hit@10=${snap.summary.hit_at10} (${snap.summary.hit_at10_n}/${snap.summary.n_in_db}) fp_n=${snap.summary.fp_n} miss=${snap.summary.miss_ids.join(',') || '无'}`);
  process.exit(0);
}

const diffs = diffSnapshot(snap, baseline);
if (diffs.length) {
  console.error('[golden] RED — 与基线不一致：');
  for (const d of diffs) console.error('  - ' + d);
  process.exit(1);
}
console.log(`[golden] GREEN — 与基线一致：chunks=${snap.index.chunks} hit@10=${snap.summary.hit_at10} (${snap.summary.hit_at10_n}/${snap.summary.n_in_db}) fp_n=${snap.summary.fp_n}`);
