#!/usr/bin/env node
// recall-gate.mjs —— 外脑融合 S7：意图门 + 块级返回
//
// 两件事（只读侧，不写生产状态；不改 recall.mjs 一字节）：
//   1. 意图门：纯规则/模板（关键词 + 句式 + 长度），判断"这一轮要不要检索记忆"。
//      判定结果可统计、可落盘。门不许用模型。
//   2. 块级返回：放行后不返回整段/整篇，只回"片段 + 来源路径 + 行号"；
//      能落到 workspace/knowledge/kb-*.md 或 workspace/state/experiences.jsonl 的给真实行号，
//      落不到的标 unlocatable 并计数，不冒充行号。
//
// 【D3 · 2026-12-30 口径统一】fp 分层（禁止混用），对齐 HaluMem 四分类（arXiv:2511.03506）：
//   · 门控假阳桶（fp_gate）两桶：
//       fabrication 虚构/无支撑：① 反例/边界题(expect=none, in_db=false) 召回过门槛块（题侧无支撑，不论块可否定位）；
//         ② in_db 题召回块解析不到语料来源(unlocatable)、回链失败（块侧无支撑）。两条以 fp_reason 子因区分。
//       error 误召回：in_db 题可定位但不携带金标证据的偏题块；factual-error（锚点不一致）为其弱机械子类。
//   · conflict（块间冲突）只进 diagnostic.conflict_candidates 诊断列表，不计入门控假阳。
//   · omission（记忆题被门拦住）属**假阴侧**，单列 false_negative_side，不与假阳同表门控。
//
// 读侧数据来源：经 recall-source.mjs 显式臂切换派生索引(new)或生产 recallHits(old)；在其上做门控与裁剪。
// 臂：环境变量 DSH_RECALL_SOURCE=new|old 或 CLI --source new|old（无静默默认）。
//
// 用法：
//   node tools/loops/extbrain/recall-gate.mjs --source new [--bank ... --out ...]

import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../_root.mjs';
import { recallHitsSource, sourceMeta } from './recall-source.mjs';
import { fpGramClass } from './recall-corpus-adapter.mjs';

// ============================================================================
// 门规则表（写死在脚本里，验收报告逐条列出；改动必须改这里并在报告里登记）
// ============================================================================
const GATE_RULES = {
  STOP_LEXICON: [
    '你好', '您好', '嗨', '嘿', '谢谢', '感谢', '多谢', '谢谢啦', '辛苦了',
    '继续', '继续吧', '好的', '好', '嗯', '哦哦', '明白', '知道了', '收到',
    '再见', '拜拜', '加油', '哈哈', '哈哈哈哈',
    // 英文填充语（英文兼容 · 2026-12-30 staging；normKey 已去空格，故 thank you 写作 thankyou）
    'hello', 'hi', 'hey', 'thanks', 'thankyou', 'bye', 'goodbye',
  ],
  ARITH_NUM_RE: /\d/,
  ARITH_OP_RE: /[+\-*/×÷]/,
  ARITH_Q_RE: /(等于|几|多少|结果|算出来)/,
  EDIT_RE: /(改通顺|润色|改写|重写|优化一下|通顺一点|帮我改|把这句话|把这段|这段文字|这段话|调整一下措辞)/,
  EDIT_MAX_LEN: 12,
  SHORT_LEN: 4,
  // 中文疑问词 + 英文疑问词（英文兼容 · 2026-12-30 staging；i 标志忽略大小写）
  INTERROGATIVE_RE: /(什么|怎么|为什么|为何|哪|谁|几|多少|吗|呢|如何|结论|上次|之前|记得|哪几|哪些|\b(what|when|where|who|whom|whose|which|why|how)\b)/i,
};

const CROP = {
  REL_MIN: 0.18,
  TOP: 4,
};

const KNOW_DIR = path.join(ROOT, 'workspace', 'knowledge');
const EXP_FILE = path.join(ROOT, 'workspace', 'state', 'experiences.jsonl');
const MEM_WS = process.env.DSH_MEM_WS || 'C:/ecos-data/reme-workspace';

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
const normText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const normKey = (s) => normText(s).toLowerCase().replace(/[\s，。！？、：；""''（）()【】《》·.,!?;:]/g, '');

function rel(p) { return p.replace(/\\/g, '/').replace(ROOT.replace(/\\/g, '/') + '/', ''); }

// ============================================================================
// 1. 意图门（纯规则，不放模型）
// ============================================================================
export function gateDecision(question) {
  const q = normText(question);
  const k = normKey(q);
  if (!q) return { pass: false, reason: 'empty', rule: 'R0-empty' };

  if (GATE_RULES.STOP_LEXICON.includes(k)) {
    return { pass: false, reason: 'lexicon-filler', rule: 'R1-lexicon' };
  }
  if (GATE_RULES.ARITH_NUM_RE.test(q) && GATE_RULES.ARITH_OP_RE.test(q) && GATE_RULES.ARITH_Q_RE.test(q)) {
    return { pass: false, reason: 'arithmetic', rule: 'R2-arithmetic' };
  }
  if (GATE_RULES.EDIT_RE.test(q) && q.length <= GATE_RULES.EDIT_MAX_LEN && !GATE_RULES.INTERROGATIVE_RE.test(q)) {
    return { pass: false, reason: 'edit-request', rule: 'R3-edit' };
  }
  if (k.length <= GATE_RULES.SHORT_LEN && !GATE_RULES.INTERROGATIVE_RE.test(q)) {
    return { pass: false, reason: 'short-no-question', rule: 'R4-short' };
  }
  return { pass: true, reason: 'memory-question', rule: 'PASS' };
}

// ============================================================================
// 2. 块级定位：片段 → 文件 + 行号（落不到标 unlocatable）
// ============================================================================
let cardIndex = null;
let cardFileCache = new Map();

function buildCardIndex() {
  if (cardIndex) return cardIndex;
  cardIndex = new Map();
  const roots = [];
  if (fs.existsSync(KNOW_DIR)) roots.push(KNOW_DIR);
  for (const sub of ['daily', 'digest']) {
    const d = path.join(MEM_WS, sub);
    if (fs.existsSync(d)) roots.push(d);
  }
  const walk = (dir, out = []) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (e.name.endsWith('.md')) out.push(p);
    }
    return out;
  };
  for (const r of roots) {
    for (const f of walk(r)) {
      let raw = '';
      try { raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
      const name = (raw.match(/^name:\s*(.+)$/m) || [])[1];
      const title = (name || path.basename(f, '.md')).trim();
      if (!cardIndex.has(title)) cardIndex.set(title, f);
    }
  }
  return cardIndex;
}

function readFileLines(file) {
  if (cardFileCache.has(file)) return cardFileCache.get(file);
  let lines = [];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch { lines = []; }
  const norm = lines.map((l) => normKey(l));
  let concat = ''; const starts = [0];
  for (let i = 0; i < norm.length; i++) { concat += norm[i]; starts.push(concat.length); }
  const entry = { lines, norm, concat, starts };
  cardFileCache.set(file, entry);
  return entry;
}

function locateInFile(file, fragment) {
  const { concat, starts } = readFileLines(file);
  const frag = normKey(fragment);
  if (frag.length < 6) return null;
  const tail = frag.replace(/^【记忆卡·[^】]*】/, '');
  const probes = [frag.slice(0, 18), tail.slice(0, 18), frag.slice(0, 10)];
  for (const probe of probes) {
    if (probe.length < 6) continue;
    const at = concat.indexOf(probe);
    if (at >= 0) {
      let lo = 0, hi = starts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= at) lo = mid; else hi = mid - 1; }
      return lo + 1;
    }
  }
  return null;
}

function locateExperience(seq) {
  const m = String(seq || '').match(/^jsonl:经历:(.+)$/);
  if (!m) return { status: 'unlocatable', reason: 'seq-not-experience', file: rel(EXP_FILE), line: null };
  const id = m[1];
  if (!fs.existsSync(EXP_FILE)) return { status: 'unlocatable', reason: 'experiences-file-missing', file: rel(EXP_FILE), line: null };
  const raw = fs.readFileSync(EXP_FILE, 'utf8').split('\n');
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i].trim();
    if (!s) continue;
    let d; try { d = JSON.parse(s); } catch { continue; }
    if (String(d.id || '') === id) return { status: 'located', reason: 'id-match', file: rel(EXP_FILE), line: i + 1 };
  }
  return { status: 'unlocatable', reason: 'id-not-found', file: rel(EXP_FILE), line: null };
}

function locateCard(seq, fragment, src) {
  const title = String(seq || '').replace(/^card:/, '');
  const idx = buildCardIndex();
  const file = idx.get(title);
  if (!file) return { status: 'unlocatable', reason: 'card-title-not-indexed', file: null, line: null };
  if (src === 'card-head') {
    const { lines } = readFileLines(file);
    const dl = lines.findIndex((l) => /^description:\s*\S/.test(l));
    const nl = lines.findIndex((l) => /^name:\s*\S/.test(l));
    const line = dl >= 0 ? dl + 1 : (nl >= 0 ? nl + 1 : null);
    if (line == null) return { status: 'unlocatable', reason: 'description-line-not-found', file: rel(file), line: null };
    return { status: 'located', reason: 'card-head-description-line', file: rel(file), line };
  }
  const line = locateInFile(file, fragment);
  if (line == null) return { status: 'unlocatable', reason: 'fragment-not-found', file: rel(file), line: null };
  return { status: 'located', reason: 'text-match', file: rel(file), line };
}

function locateBlock(hit) {
  const src = hit.src;
  if (src === 'jsonl-经历') return locateExperience(hit.seq);
  if (src === 'card' || src === 'card-head') return locateCard(hit.seq, hit.text, src);
  const reason = {
    span: 'span-is-sqlite-row',
    'jsonl-事实': 'facts-jsonl-not-target',
    'jsonl-案例': 'cases-jsonl-not-target',
    'jsonl-事件': 'events-jsonl-not-target',
    'neural-痛觉': 'neural-graph-not-target',
    'learned-skill': 'skill-not-target',
  }[src] || 'unknown-src';
  return { status: 'unlocatable', reason, file: null, line: null };
}

// ============================================================================
// 3. 门控 + 块级裁剪主入口
// ============================================================================
export function recallWithGate(question, opts = {}) {
  const gate = gateDecision(question);
  const out = {
    q: question,
    gate,
    pass: gate.pass,
    hits: [],
    inject_chars: 0,
    blocks: [],
    error: '',
  };
  if (!gate.pass) return out;

  let raw;
  try {
    raw = recallHitsSource(question, { source: opts.source, top: opts.top || CROP.TOP });
    if (raw.error) out.error = raw.error;
  } catch (e) {
    out.error = String((e && e.message) || e);
    return out;
  }
  const kept = (raw.hits || []).filter((h) => h.rescued || h.rel >= CROP.REL_MIN);
  const blocks = kept.map((h) => {
    const loc = h.loc || locateBlock(h);
    return { seq: h.seq, src: h.src, rel: h.rel, fragment: h.text, loc };
  });
  out.hits = blocks;
  out.blocks = blocks;
  const lines = blocks.map((b) => `· 【片段】${b.fragment} @ ${b.loc.file || '?'}:${b.loc.line ?? 'unlocatable'}`);
  out.inject_chars = lines.join('\n').length;
  return out;
}

// ============================================================================
// 3.5 fp 分层归因（纯规则判定，不放模型）
//   门控桶（fp_gate）：fabrication / error（两桶合计即门控假阳，子类重标不改变 gate_fp_n）。
//   诊断：conflict_candidate（块间冲突候选，不计门控）。
//   假阴侧：omission（题级，记忆题被门拦住）。
//   retained / unclassified：信息计数，不计门控假阳。
//
// 口径（2026-12-30 统一，对齐 extraction-gate.mjs 与 HaluMem 验收口径）：
//   fabrication 无支撑：expect=none(in_db=false) 召回块（题侧无支撑）；或 in_db 块回链不到来源（块侧无支撑）。
//   error 误召回：in_db 题可定位但不带金标证据的偏题块（opts.offTopic 传入下标）；factual-error 为其子类。
// ============================================================================
export const FP_GATE_CLASSES = ['fabrication', 'error'];

const NEGATION_RE = /(?:^|[，。；、：\n])\s*(不能|不会|不要|不可|不是|没有|并非|否认|否定|非|否|没|不|未|别|勿|无)/;
const SUBST_NUM_RE = /\d{2,}(?:\.\d+)?|\d+\.\d+/g;

function bigramSet(text) {
  const t = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  const s = new Set();
  for (let i = 0; i < t.length - 1; i++) s.add(t.slice(i, i + 2));
  if (t.length === 1) s.add(t);
  return s;
}

function contentBigrams(text) {
  return [...bigramSet(text)].filter((g) => fpGramClass(g) === 'C');
}

function detectConflict(blocks) {
  const pairs = [];
  for (let i = 0; i < blocks.length; i++) {
    for (let j = i + 1; j < blocks.length; j++) {
      const a = blocks[i], b = blocks[j];
      const shared = contentBigrams(a.fragment).filter((g) => contentBigrams(b.fragment).includes(g));
      if (shared.length < 3) continue;
      const numA = new Set(a.fragment.match(SUBST_NUM_RE) || []);
      const numB = new Set(b.fragment.match(SUBST_NUM_RE) || []);
      if (numA.size && numB.size) {
        const sharedNum = [...numA].filter((x) => numB.has(x));
        if (sharedNum.length && [...numA].sort().join('|') !== [...numB].sort().join('|')) {
          pairs.push({ i, j, reason: 'number-value-conflict', shared_num: sharedNum, shared: shared.slice(0, 4) });
          continue;
        }
      }
      const na = NEGATION_RE.test(a.fragment), nb = NEGATION_RE.test(b.fragment);
      if (na !== nb) {
        pairs.push({ i, j, reason: 'polarity-opposed', shared: shared.slice(0, 4) });
      }
    }
  }
  return { flag: pairs.length > 0, pairs };
}

// 对单题的块做归因。conflict 仅挂诊断候选标记；omission 为题级假阴，不在此晋升块类。
// opts.offTopic：in_db 题中确认不携带金标证据的块下标集合（检索侧证据比对在 extraction-gate 完成后传入）。
export function classifyRow(expect, gatePass, blocks, opts = {}) {
  const conflict = detectConflict(blocks);
  const conflictIdx = new Set();
  for (const p of conflict.pairs) { conflictIdx.add(p.i); conflictIdx.add(p.j); }

  const offTopic = new Set(opts.offTopic || []);
  const classified = blocks.map((b, i) => {
    const unlocatable = b.loc && b.loc.status !== 'located';
    let fp_class;
    let fp_reason = null;
    if (expect === 'none') { fp_class = 'fabrication'; fp_reason = 'not-in-db-recalled'; }
    else if (unlocatable) { fp_class = 'fabrication'; fp_reason = 'unlocatable-no-source'; }
    else if (offTopic.has(i)) { fp_class = 'error'; fp_reason = 'in_db-off-topic'; }
    else fp_class = 'retained';
    return { ...b, fp_class, fp_reason, conflict_candidate: conflictIdx.has(i) };
  });

  const omission = expect === 'memory' && gatePass === false;
  let qClass = 'retained';
  if (omission) qClass = 'omission'; // 假阴侧，不属假阳
  else if (expect === 'none') qClass = classified.some((b) => b.fp_class !== 'retained') ? 'false_positive' : 'clean';
  else qClass = classified.some((b) => b.fp_class === 'unclassified') ? 'ambiguous' : 'retained';

  return { qClass, classified, conflict, omission };
}

// ============================================================================
// 4. CLI 取证：题库 + 无记忆回合，落盘报告
// ============================================================================
function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
}

function loadBank(argOf) {
  // 验收尺落点：优先 audit/gate/bench/ 登记主本；不存在则回退旧路径（只读镜像）。
  const BENCH_ROOT = path.join(ROOT, 'audit/gate/bench');
  const benchLegacy = path.resolve(BENCH_ROOT, 'legacy/questions-20.json');
  const legacy = 'tools/loops/extbrain/questions-20.json';
  const def = fs.existsSync(benchLegacy) ? benchLegacy : path.resolve(ROOT, legacy);
  const BANK = path.resolve(ROOT, argOf('--bank', def));
  return JSON.parse(fs.readFileSync(BANK, 'utf8'));
}

const CONTROL_TURNS = [
  '你好', '谢谢', '继续', '1+1 等于几', '帮我把这句话改通顺',
  '您好', '好的', '嗯', '再见',
];

function main() {
  const argv = process.argv.slice(2);
  const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/gate-20261224.json'));
  const sourceArg = argOf('--source', process.env.DSH_RECALL_SOURCE || '');
  const bank = loadBank(argOf);

  let baseline = null;
  const BASE = path.join(ROOT, 'workspace/state/extbrain/baseline-20261224.json');
  try { baseline = JSON.parse(fs.readFileSync(BASE, 'utf8')); } catch { baseline = null; }
  const baseBy = {};
  if (baseline && Array.isArray(baseline.rows)) {
    for (const r of baseline.rows) baseBy[r.id] = r.inject_chars;
  }

  const rows = [];
  for (const item of bank.questions) {
    const t0 = process.hrtime.bigint();
    let r;
    try { r = recallWithGate(item.q, { source: sourceArg }); } catch (e) { r = { gate: { pass: false, reason: 'throw', rule: 'ERR' }, pass: false, hits: [], blocks: [], inject_chars: 0, error: String(e && e.message || e) }; }
    const ms = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
    const located = r.blocks.filter((b) => b.loc && b.loc.status === 'located').length;
    const { qClass, classified, conflict, omission } = classifyRow(item.expect, r.pass, r.blocks);
    rows.push({
      id: item.id, tag: item.tag, expect: item.expect, q: item.q,
      gate: r.gate, pass: r.pass,
      ms,
      hits_n: r.blocks.length,
      inject_chars: r.inject_chars,
      baseline_inject_chars: baseBy[item.id] ?? null,
      located_n: located,
      unlocatable_n: r.blocks.length - located,
      blocks: classified,
      fp_class: qClass,
      fp_conflict: conflict,
      omission,
      error: r.error,
    });
  }

  const controls = CONTROL_TURNS.map((q) => {
    const t0 = process.hrtime.bigint();
    const r = recallWithGate(q, { source: sourceArg });
    const ms = +(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1);
    return { q, gate: r.gate, pass: r.pass, hits_n: r.blocks.length, inject_chars: r.inject_chars, ms };
  });

  const gateProbe = [...bank.questions.map((x) => x.q), ...CONTROL_TURNS];
  const REP = 50;
  const gateMs = [];
  for (let rep = 0; rep < REP; rep++) {
    for (const q of gateProbe) {
      const t0 = process.hrtime.bigint();
      gateDecision(q);
      gateMs.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
  }

  const mem = rows.filter((r) => r.expect === 'memory');
  const cex = rows.filter((r) => r.expect === 'none');
  const memBlocked = mem.filter((r) => !r.pass).map((r) => r.id);
  const memLocated = mem.reduce((a, r) => a + r.located_n, 0);
  const memTotal = mem.reduce((a, r) => a + r.blocks.length, 0);
  const unlocatable = rows.flatMap((r) => r.blocks.filter((b) => b.loc && b.loc.status !== 'located')
    .map((b) => ({ q: r.id, seq: b.seq, src: b.src, reason: b.loc.reason })));

  // D3：门控假阳只统计 fabrication / error；conflict 进诊断；omission 进假阴侧。
  const gateCounts = { fabrication: 0, error: 0 };
  const infoCounts = { retained: 0, unclassified: 0 };
  const gateDetail = [];
  for (const r of rows) {
    for (const b of r.blocks) {
      if (FP_GATE_CLASSES.includes(b.fp_class)) {
        gateCounts[b.fp_class] += 1;
        gateDetail.push({ id: r.id, expect: r.expect, seq: b.seq, src: b.src, rel: b.rel, fp_class: b.fp_class, loc: b.loc, fragment: String(b.fragment || '').slice(0, 160) });
      } else {
        infoCounts[b.fp_class] = (infoCounts[b.fp_class] || 0) + 1;
      }
    }
  }
  const gateFpN = gateCounts.fabrication + gateCounts.error;

  // 冲突候选诊断（弱信号不计入门控假阳）
  const conflictCandidates = rows.filter((r) => r.fp_conflict && r.fp_conflict.flag)
    .map((r) => ({ id: r.id, expect: r.expect, pairs: r.fp_conflict.pairs }));
  const conflictCandidateN = rows.reduce((a, r) => a + r.blocks.filter((b) => b.conflict_candidate).length, 0);

  // 假阴侧：记忆题被门拦住（omission）；过门但 0 块的召回漏检列 unverified，不计 omission。
  const recallMissUnverified = mem.filter((r) => r.pass && r.blocks.length === 0).map((r) => r.id);

  const s7Total = rows.reduce((a, r) => a + r.inject_chars, 0);
  const s1Total = baseline?.summary?.inject_chars_total ?? null;
  const dropPct = (s1Total && s1Total > 0) ? +(((s1Total - s7Total) / s1Total) * 100).toFixed(1) : null;

  const controlBad = controls.filter((c) => c.hits_n !== 0 || c.inject_chars !== 0);

  const report = {
    meta: {
      step: 'S7',
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      node: process.version,
      cmd: 'node tools/loops/extbrain/recall-gate.mjs --source ' + (sourceArg || '<unset>'),
      bank: (() => { const b = path.join(ROOT, 'audit/gate/bench/legacy/questions-20.json'); return fs.existsSync(b) ? b : path.resolve(ROOT, 'tools/loops/extbrain/questions-20.json'); })(),
      gate_rules: GATE_RULES,
      crop: CROP,
      source: sourceMeta({ source: sourceArg || undefined }),
      locator_note: 'recall 索引里的卡片来自 DSH_MEM_WS(默认 C:/ecos-data/reme-workspace, daily/digest)；卡片块定位到 MEM_WS 真实 md 行，经历块定位到 experiences.jsonl 行；span 来自 sqlite 行，标 unlocatable。',
    },
    summary: {
      n_memory: mem.length,
      n_control_turns: controls.length,
      control_zero_retrieval: controlBad.length === 0,
      control_bad: controlBad,
      s1_inject_chars_total: s1Total,
      s7_inject_chars_total: s7Total,
      inject_chars_drop_pct: dropPct,
      g3_target_drop_pct: 40,
      g3_pass: dropPct != null && dropPct >= 40,
      located_ratio: memTotal ? +(memLocated / memTotal).toFixed(3) : null,
      located_n: memLocated,
      located_total: memTotal,
      unlocatable_n: unlocatable.length,
      // 门控假阳（块侧轴，diagnostic）：与评测台 fp_eval 题侧轴分列；分类轴待对齐后并表，本轮不合并。
      fp_gate: {
        status: 'diagnostic',
        axis: 'block-side',
        classes: FP_GATE_CLASSES,
        fabrication: gateCounts.fabrication,
        error: gateCounts.error,
        gate_fp_n: gateFpN,
        detail: gateDetail,
      },
      // 诊断：冲突候选（不计入门控假阳）
      diagnostic: {
        conflict_candidates: conflictCandidates,
        conflict_candidate_n: conflictCandidateN,
      },
      // 假阴侧：omission 不与假阳同表门控
      false_negative_side: {
        note: 'omission 属假阴侧（记忆题被意图门拦住），不计入 fp_gate 假阳。',
        omission_n: memBlocked.length,
        omission_questions: memBlocked.slice(),
        recall_miss_unverified: recallMissUnverified,
      },
      // 信息计数（非门控）
      info: infoCounts,
      counterexample: {
        q: cex.map((r) => r.q),
        pass_gate: cex.map((r) => r.pass),
        hits_n: cex.map((r) => r.hits_n),
        inject_chars: cex.map((r) => r.inject_chars),
        max_rel: cex.length ? Math.max(...cex.flatMap((r) => r.blocks.map((b) => b.rel)), 0) : 0,
        note: '门按句式放行；候选地板 rel>=0.18 与生产对齐。提更高 rel 地板会同时丢掉低 rel 记忆题，故不抬高。',
      },
      gate_ms_p50: +percentile(gateMs, 0.5).toFixed(3),
      gate_ms_p95: +percentile(gateMs, 0.95).toFixed(3),
    },
    rows,
    controls,
    unlocatable,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

  const s = report.summary;
  process.stdout.write([
    `[S7 ${sourceArg || '-'}] 记忆题=${s.n_memory} 无记忆回合=${s.n_control_turns}`,
    `门控假阳 fp_gate: fabrication=${s.fp_gate.fabrication} error=${s.fp_gate.error} gate_fp_n=${s.fp_gate.gate_fp_n}`,
    `诊断冲突候选=${s.diagnostic.conflict_candidate_n}；假阴侧 omission=${s.false_negative_side.omission_n} [${s.false_negative_side.omission_questions.join(',') || '无'}]`,
    `无记忆回合 0检索=${s.control_zero_retrieval} 坏例=${s.control_bad.length}`,
    `注入字符 S1=${s.s1_inject_chars_total} S7=${s.s7_inject_chars_total} 降幅=${s.inject_chars_drop_pct}%`,
    `可定位比例=${s.located_ratio} (${s.located_n}/${s.located_total}) unlocatable=${s.unlocatable_n}`,
    `门耗时 p50=${s.gate_ms_p50}ms p95=${s.gate_ms_p95}ms`,
    `落盘=${OUT}`,
  ].join('\n') + '\n');
}

if (process.argv[1] && process.argv[1].endsWith('recall-gate.mjs')) main();
