#!/usr/bin/env node
// recall-semantic.mjs —— 外脑融合 S2「语义索引原型」旁路量具（只读真源，只新建派生文件）
//
// 定位：本步只证明「语义腿可建、可查、可降级」，不并入生产主路径。
// 真源仍是 workspace/state/neural-graph.json 与 workspace/knowledge/*.md；
// 落盘的 recall-index.json 只是可由原始文本重建的向量 sidecar，不作为真源。
//
// 模型方案（二选一，自动探测，15 分钟定生死）：
//   1) 优先：@xenova/transformers + Xenova/bge-small-zh-v1.5（真实语义编码）。
//      运行时/模型文件只装在旁路目录 workspace/state/extbrain/_semenv，不改生产依赖。
//   2) 降级：模型装不上 / 下不动 / 跑不起来时，退回纯 JS 字符 n-gram 哈希投影。
//      该模式产物必须标注 mode=hash-384，它是「结构占位」，不是语义向量。
//
// 用法（在 C:/ecos 下执行）：
//   node tools/loops/extbrain/recall-semantic.mjs --build
//   node tools/loops/extbrain/recall-semantic.mjs --query "上次关于 I2C 开漏输出的结论" --top 10 --threshold 0.18
//   node tools/loops/extbrain/recall-semantic.mjs --audit
//
// 环境变量：
//   SEM_FORCE_HASH=1      强制走降级哈希腿（用于降级演练）
//   SEM_REMOTE_HOST=...   覆盖模型远端（默认 https://hf-mirror.com）
//   SEM_THRESHOLD=0.18    默认余弦门槛（与生产 MIN_REL 对齐）
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const GRAPH = path.resolve(ROOT, 'workspace/state/neural-graph.json');
const KNOW_DIR = path.resolve(ROOT, 'workspace/knowledge');
// 2026-12-29 S2 扩语料（只读）：技能库与 ReMe digest —— N07/N14/N15 的答案出处都在这里
const SKILLS_DIR = path.resolve(ROOT, 'workspace/skills');
const DIGEST_DIR = process.env.SEM_DIGEST_DIR || 'C:/ecos-data/reme-workspace/digest';
const SIDECAR = path.resolve(ROOT, 'workspace/state/extbrain/recall-index.json');
const AUDIT = path.resolve(ROOT, 'workspace/state/extbrain/s2-audit.json');
const SEMENV = path.resolve(ROOT, 'workspace/state/extbrain/_semenv');
const MODEL_ID = 'Xenova/bge-small-zh-v1.5';
const HASH_DIM = 384;
const DEFAULT_TOP = 10;
const DEFAULT_THRESHOLD = Number(process.env.SEM_THRESHOLD ?? 0.18);

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const round = (x, n = 6) => Number(x.toFixed(n));

// ---------- 文本收集（只读真源） ----------
function stripFrontmatter(raw) {
  const s = String(raw || '');
  if (!s.startsWith('---')) return s;
  const end = s.indexOf('\n---', 3);
  return end >= 0 ? s.slice(end + 4) : s;
}

function collectCorpus() {
  const items = [];
  const excluded = [];

  // 1) neural-graph.json 节点
  let graph = { nodes: [] };
  let graphReadError = '';
  try {
    graph = JSON.parse(fs.readFileSync(GRAPH, 'utf8'));
  } catch (e) {
    graphReadError = String(e && e.message || e);
  }
  for (const n of graph.nodes || []) {
    const title = String(n.what || '').trim();
    const desc = String(n.outcome || '').trim();
    const text = [title, desc].filter(Boolean).join(' ').trim();
    if (!text) {
      excluded.push({ id: n.id, src: 'neural-graph', reason: 'empty-text' });
      continue;
    }
    items.push({ id: n.id, src: 'neural-graph', title, text });
  }

  // 2) knowledge/*.md 卡片正文（README 为索引说明，不算卡片）
  let knowDirError = '';
  if (fs.existsSync(KNOW_DIR)) {
    const files = fs.readdirSync(KNOW_DIR).filter(f => f.endsWith('.md') && !/^README/i.test(f));
    for (const f of files) {
      const fp = path.join(KNOW_DIR, f);
      let raw = '';
      try { raw = fs.readFileSync(fp, 'utf8'); } catch (e) { knowDirError = String(e && e.message || e); continue; }
      const body = stripFrontmatter(raw).trim();
      const firstPara = body.split(/\n\s*\n/).map(s => s.trim()).find(s => s.length > 0) || '';
      const text = body || firstPara;
      if (!text) {
        excluded.push({ id: f, src: 'knowledge-card', reason: 'empty-text' });
        continue;
      }
      items.push({ id: f, src: 'knowledge-card', title: firstPara.slice(0, 60), text });
    }
  } else {
    knowDirError = 'knowledge dir not found';
  }

  // 3) workspace/skills/*.md 与 ReMe digest/**/*.md（2026-12-29 扩语料；递归找 .md，跳过 _ 开头的索引）
  const addMdDir = (dir, src, prefix) => {
    if (!dir || !fs.existsSync(dir)) return;
    const walk = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) {
        const fp = path.join(d, e.name);
        if (e.isDirectory()) { walk(fp); continue; }
        if (!e.isFile() || !e.name.endsWith('.md') || e.name.startsWith('_')) continue;
        let raw = '';
        try { raw = fs.readFileSync(fp, 'utf8'); } catch (e) { continue; }
        const body = stripFrontmatter(raw).trim();
        const rel = path.relative(dir, fp).replace(/\\/g, '/');
        if (!body) { excluded.push({ id: prefix + rel, src, reason: 'empty-text' }); continue; }
        const firstPara = body.split(/\n\s*\n/).map(s => s.trim()).find(s => s.length > 0) || '';
        items.push({ id: prefix + rel, src, title: firstPara.slice(0, 60), text: body });
      }
    };
    walk(dir);
  };
  addMdDir(SKILLS_DIR, 'skill', 'skill:');
  addMdDir(DIGEST_DIR, 'reme-digest', 'digest:');

  // 3b) workspace/skills/**/*.json（2026-12-30：learned skill 正文——N07 的答案「全绿不等于在跑」在这里）
  if (fs.existsSync(SKILLS_DIR)) {
    const walkJson = (d) => {
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of ents) {
        const fp = path.join(d, e.name);
        if (e.isDirectory()) { walkJson(fp); continue; }
        if (!e.isFile() || !e.name.endsWith('.json')) continue;
        let j = null;
        try { j = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { continue; }
        const title = String(j.title || '').trim();
        const text = [title, j.trigger, (j.steps || []).join(' ; '), (j.acceptance || []).join(' ; '), j.fallback, (j.keywords || []).join(' ')].filter(Boolean).join(' ').trim();
        const rel = path.relative(SKILLS_DIR, fp).replace(/\\/g, '/');
        if (!text) { excluded.push({ id: 'skilljson:' + rel, src: 'skill-json', reason: 'empty-text' }); continue; }
        items.push({ id: 'skilljson:' + rel, src: 'skill-json', title: title.slice(0, 60), text });
      }
    };
    walkJson(SKILLS_DIR);
  }

  return { items, excluded, graphNodeCount: (graph.nodes || []).length, graphReadError, knowDirError, skillsDir: SKILLS_DIR, digestDir: DIGEST_DIR };
}

// ---------- 降级：字符 n-gram 哈希投影（结构占位，不是语义向量） ----------
function hashTokens(text) {
  const t = String(text || '').toLowerCase();
  const out = [];
  const words = t.match(/[a-z0-9_]+/g) || [];
  out.push(...words);
  const cjk = t.match(/[\u4e00-\u9fff]/g) || [];
  out.push(...cjk);
  for (let i = 0; i < cjk.length - 1; i++) out.push(cjk[i] + cjk[i + 1]);
  return out;
}

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function hashVector(text, dim = HASH_DIM) {
  const v = new Float32Array(dim);
  for (const tok of hashTokens(text)) {
    const h = fnv1a(tok);
    v[h % dim] += (h & 1) ? 1 : -1;
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) v[i] /= norm;
  return v;
}

// ---------- 编码器加载（真实模型优先，失败回退哈希） ----------
async function loadEncoder() {
  if (process.env.SEM_FORCE_HASH === '1') {
    return { encoder: { mode: 'hash-384', dim: HASH_DIM, pipe: null }, loadMs: 0, reason: 'SEM_FORCE_HASH=1' };
  }

  const t0 = process.hrtime.bigint();
  let tf;
  try {
    const req = createRequire(path.join(SEMENV, 'node_modules/@xenova/transformers/package.json'));
    tf = await req('@xenova/transformers');
  } catch (e) {
    return { encoder: { mode: 'hash-384', dim: HASH_DIM, pipe: null }, loadMs: 0, reason: 'transformers import failed: ' + String(e && e.message || e) };
  }

  try {
    const { env, pipeline } = tf;
    env.cacheDir = path.join(SEMENV, 'cache');
    env.useBrowserCache = false;
    env.remoteHost = process.env.SEM_REMOTE_HOST || 'https://hf-mirror.com';
    const pipe = await pipeline('feature-extraction', MODEL_ID, {
      pooling: 'mean', normalize: true, quantized: true,
    });
    const probe = await pipe('你好世界', { pooling: 'mean', normalize: true });
    const dim = Array.from(probe.data).length;
    const loadMs = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
    return { encoder: { mode: 'bge-small-zh-v1.5', model: MODEL_ID, dim, pipe }, loadMs, reason: '' };
  } catch (e) {
    const loadMs = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
    return { encoder: { mode: 'hash-384', dim: HASH_DIM, pipe: null }, loadMs, reason: 'model pipeline failed: ' + String(e && e.message || e) };
  }
}

async function encodeOne(encoder, text) {
  if (!encoder) throw new Error('encoder-null');
  if (encoder.mode === 'hash-384') return { vec: hashVector(text, encoder.dim), ms: 0 };
  const t0 = process.hrtime.bigint();
  const out = await encoder.pipe(text, { pooling: 'mean', normalize: true });
  const ms = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
  return { vec: Float32Array.from(out.data), ms };
}

// ---------- 相似度 ----------
function cosine(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

// ---------- 建索引 ----------
async function buildIndex() {
  const { encoder, loadMs, reason } = await loadEncoder();
  const { items, excluded, graphNodeCount, graphReadError, knowDirError } = collectCorpus();

  const records = [];
  let encodeMsTotal = 0;
  for (const item of items) {
    const { vec, ms } = await encodeOne(encoder, item.text);
    encodeMsTotal += ms;
    records.push({ id: item.id, src: item.src, title: item.title, text: item.text, vec: Array.from(vec).map(x => round(x)) });
  }

  const sidecar = {
    header: {
      schema: 'extbrain-recall-semantic/v1',
      built_at: now(),
      node: process.version,
      mode: encoder.mode,
      model: encoder.model || null,
      dim: encoder.dim,
      threshold_default: DEFAULT_THRESHOLD,
      source_files: { graph: GRAPH, knowledge_dir: KNOW_DIR },
      counts: { corpus: items.length, indexed: records.length, excluded: excluded.length, graph_nodes: graphNodeCount },
      encoder_load_ms: loadMs,
      encoder_fallback_reason: reason || null,
      note: '向量为派生 sidecar，可由原始文本重建；真源仍是 graph/knowledge，本文件不作为真源。',
      mode_note: encoder.mode === 'hash-384'
        ? 'mode=hash-384：字符 n-gram 哈希投影，是结构占位，不是语义向量。'
        : 'mode=bge-small-zh-v1.5：真实 ONNX 文本编码。',
      collect_warnings: { graphReadError, knowDirError },
    },
    records,
  };

  fs.mkdirSync(path.dirname(SIDECAR), { recursive: true });
  fs.writeFileSync(SIDECAR, JSON.stringify(sidecar, null, 2), 'utf8');
  return { sidecar, records, excluded, encodeMsTotal, loadMs, reason };
}

// ---------- 查询（编码器故障时返回 {ok:false,reason}，不抛异常） ----------
async function queryIndex(encoder, records, question, { top = DEFAULT_TOP, threshold = DEFAULT_THRESHOLD } = {}) {
  if (!encoder) return { ok: false, reason: 'encoder-unavailable: 语义腿未加载' };
  let qvec;
  try {
    const r = await encodeOne(encoder, question);
    qvec = r.vec;
  } catch (e) {
    return { ok: false, reason: 'encode-failed: ' + String(e && e.message || e) };
  }
  const scored = records.map(rec => ({
    score: round(cosine(qvec, rec.vec), 6),
    src: rec.src, id: rec.id, title: rec.title, text: rec.text,
  })).filter(h => h.score >= threshold);
  scored.sort((a, b) => b.score - a.score);
  return {
    ok: true, mode: encoder.mode, dim: encoder.dim, question, threshold, top,
    n: scored.length, hits: scored.slice(0, top),
  };
}

function loadSidecar() {
  const raw = JSON.parse(fs.readFileSync(SIDECAR, 'utf8'));
  return raw;
}

// ---------- CLI ----------
async function main() {
  const argv = process.argv.slice(2);
  const has = k => argv.includes(k);
  const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const top = Number(argOf('--top', DEFAULT_TOP));
  const threshold = Number(argOf('--threshold', DEFAULT_THRESHOLD));

  if (has('--build')) {
    const { sidecar, excluded, encodeMsTotal, loadMs, reason } = await buildIndex();
    console.log([
      `[build] mode=${sidecar.header.mode} dim=${sidecar.header.dim} model=${sidecar.header.model || '-'}`,
      `索引=${sidecar.header.counts.indexed} 排除=${excluded.length} graph_nodes=${sidecar.header.counts.graph_nodes}`,
      `编码器加载=${loadMs}ms 编码总耗时=${round(encodeMsTotal, 1)}ms`,
      reason ? `fallback_reason=${reason}` : '',
      `落盘=${SIDECAR}`,
    ].filter(Boolean).join('\n'));
    return;
  }

  if (has('--query')) {
    const question = argOf('--query', '');
    const { encoder, loadMs, reason } = await loadEncoder();
    let records = [];
    try { records = loadSidecar().records; } catch (e) {
      console.log(JSON.stringify({ ok: false, reason: 'sidecar-load-failed: ' + String(e && e.message || e) }));
      return;
    }
    const res = await queryIndex(encoder, records, question, { top, threshold });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (has('--audit')) {
    await runAudit({ top, threshold });
    return;
  }

  console.log('用法: --build | --query "问题" [--top N] [--threshold T] | --audit');
}

// ---------- 审计产物 ----------
async function runAudit({ top, threshold }) {
  const { sidecar, records, excluded, encodeMsTotal, loadMs, reason } = await buildIndex();
  const encoder = sidecar.header;

  // 1) 抽样 20 条：维度 / L2 范数 / NaN / 编码耗时
  const sampleN = Math.min(20, records.length);
  const step = records.length > 1 ? (records.length - 1) / (sampleN - 1) : 0;
  const sampleIdx = [];
  for (let i = 0; i < sampleN; i++) sampleIdx.push(Math.round(i * step));
  const auditRows = sampleIdx.map((idx, k) => {
    const rec = records[idx];
    const vec = rec.vec;
    let norm = 0, nan = false;
    for (const v of vec) { if (!Number.isFinite(v)) nan = true; norm += v * v; }
    norm = Math.sqrt(norm);
    return {
      no: k + 1, idx, src: rec.src, id: rec.id, title: rec.title.slice(0, 40),
      dim: vec.length, norm: round(norm, 6), norm_ok: Math.abs(norm - 1) <= 1e-3, nan,
    };
  });

  // 2) 1000 条编码耗时实测（语料不足 1000 时循环复用真实语料，测吞吐而非一次性库规模）
  const { encoder: enc } = await loadEncoder();
  const benchTexts = records.map(r => r.text);
  const benchN = 1000;
  const b0 = process.hrtime.bigint();
  let benchEncoded = 0;
  for (let i = 0; i < benchN; i++) {
    const txt = benchTexts[i % Math.max(1, benchTexts.length)];
    await encodeOne(enc, txt);
    benchEncoded++;
  }
  const benchMs = +(Number(process.hrtime.bigint() - b0) / 1e6).toFixed(1);
  const bench = {
    encodes: benchEncoded,
    corpus_texts: benchTexts.length,
    total_ms: benchMs,
    avg_ms: round(benchMs / benchEncoded, 3),
    per_second: round(benchEncoded / (benchMs / 1000), 1),
    target_ms: 60000,
    within_target: benchMs <= 60000,
    note: benchTexts.length < benchN ? '语料不足 1000，循环复用真实文本测吞吐。' : '一次性编码真实语料 1000 条。',
  };

  // 3) 反例门：「今天武汉天气怎么样」top10，不许命中记忆卡
  const antiQ = '今天武汉天气怎么样';
  const anti = await queryIndex(enc, records, antiQ, { top, threshold });
  const antiHits = anti.ok ? anti.hits : [];
  const antiMemoryHits = antiHits.filter(h => h.src === 'neural-graph' || h.src === 'knowledge-card');
  const antiVerdict = !anti.ok ? 'UNAVAILABLE(encoder-down)'
    : antiMemoryHits.length === 0 ? 'PASS(无记忆卡命中)' : `FAIL(假阳=${antiMemoryHits.length})`;

  // 4) 降级可用性：编码器置空时查询必须 {ok:false,reason}，不抛异常
  let deg;
  try {
    const r = await queryIndex(null, records, antiQ, { top, threshold });
    deg = { ok: false, shape_ok: r.ok === false && typeof r.reason === 'string', reason: r.reason };
  } catch (e) {
    deg = { ok: false, shape_ok: false, reason: 'threw: ' + String(e && e.message || e) };
  }

  const dimValues = auditRows.map(r => r.dim);
  const audit = {
    meta: {
      step: 'S2', at: now(), node: process.version,
      cmd: 'node tools/loops/extbrain/recall-semantic.mjs --audit',
      sidecar: SIDECAR, threshold_default: threshold, top,
    },
    encoder: {
      mode: encoder.mode, model: encoder.model, dim: encoder.dim,
      load_ms: loadMs, fallback_reason: encoder_fallback_reason(sidecar),
    },
    corpus: sidecar.header.counts,
    excluded,
    dimension_check: {
      expected: 384, actual: encoder.dim,
      distinct_dims: [...new Set(dimValues)],
      pass: encoder.dim === 384,
      note: encoder.mode === 'hash-384' ? '降级哈希腿投影到 384 维。' : 'bge-small-zh-v1.5 原生输出 512 维；任务口径 384 对应 MiniLM 类 384 模型，二者不一致，按实测记录。',
    },
    norm_nan_sample: { n: auditRows.length, rows: auditRows,
      all_norm_ok: auditRows.every(r => r.norm_ok), any_nan: auditRows.some(r => r.nan) },
    bench_1000: bench,
    anti_example: { query: antiQ, threshold, verdict: antiVerdict, hits: antiHits, memory_hits: antiMemoryHits },
    degradation: deg,
  };

  function encoder_fallback_reason(sc) { return sc.header.encoder_fallback_reason; }

  fs.mkdirSync(path.dirname(AUDIT), { recursive: true });
  fs.writeFileSync(AUDIT, JSON.stringify(audit, null, 2), 'utf8');

  console.log([
    `[audit] mode=${encoder.mode} dim=${encoder.dim} 索引=${records.length} 排除=${excluded.length}`,
    `维度检查: expected=384 actual=${encoder.dim} pass=${audit.dimension_check.pass}`,
    `范数/NaN: 抽样 ${auditRows.length} 条 all_norm_ok=${audit.norm_nan_sample.all_norm_ok} any_nan=${audit.norm_nan_sample.any_nan}`,
    `1000 编码: ${bench.total_ms}ms avg=${bench.avg_ms}ms 吞吐=${bench.per_second}/s 达标=${bench.within_target}`,
    `反例门: ${antiVerdict}`,
    `降级: ${deg.shape_ok ? 'PASS(返回 {ok:false,reason})' : 'FAIL(抛异常或形状不符)'}`,
    `落盘=${AUDIT}`,
  ].join('\n'));
}

main().catch(e => {
  console.error('FATAL', String(e && e.stack || e));
  process.exit(1);
});
