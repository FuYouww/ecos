#!/usr/bin/env node
// recall-corpus-adapter.mjs —— extbrain 侧新语料读取适配器（只读派生索引，不碰 plugins/）
//
// 定位：生产 plugins/self-state/homeostasis/recall.mjs 一字节未改；本模块在 extbrain 旁路
// 读取 recall-corpus-index.jsonl（派生索引，可由 recall-corpus-build.mjs 重建），复用与生产
// 对齐的 bigram + IDF + 双门槛打分口径。门槛/参数沿用生产值，本模块不新增、不抬高：
//   MIN_REL=0.18、TOP=4、MIN_DISTINCT=3、CHUNK=150（登记口径，见 recall-corpus-build.mjs）。
//
// 注意：新语料块不带生产卡的权重 w/decay/gain，本模块统一按 w=1.0、decay=1 处理；
// 因此 rel 是「纯文本重叠度」排序，不代表生产注入位次。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const INDEX = process.env.DSH_CORPUS_INDEX || path.resolve(ROOT, 'workspace/state/extbrain/recall-corpus-index.jsonl');

const MIN_REL = 0.18;
const TOP = 4;
const MIN_DISTINCT = 3;

export function bigrams(s) {
  const t = String(s).replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  if (t.length === 1) out.add(t);
  return out;
}

// ============================================================================
// (a) 词面-语义一致性检查（S9R 假阳修复单）
// 独立于 MIN_REL / TOP / MIN_DISTINCT：不抬高 rel 门槛，只判定「块命中的查询
// bigram 是否含非通用实义成分」。纯停用词/数字/日期/通用疑问词/属性词刷出的
// 高分，判为词面-语义不一致，剔除。判定全部确定性、不放模型。
// ============================================================================
// 停用/通用字：疑问/指代/时间/数量/语法/轻动词/通用属性。实义名词（车/猫/股票/
// 上证/声音/余额…）不入表。
const FP_STOP = new Set(
  '什么怎为何哪谁几多年月日时候分别家里我你他她这那一下有没知道记得啊呢吗吧些个上下中头把被让给到在是了着过也都就还又再很最更买叫养只名字颜色天上份种类'.split('')
);
// 已知跨字通用 bigram
const FP_GENERIC_BIGRAMS = new Set(['今天', '昨天', '明天', '多少', '天上', '年买', '买的', '什么', '名字']);
const FP_LATIN_DIGIT = /^[0-9a-z._¥%#/\-]+$/;

export function fpGramClass(g) {
  if (/[0-9]/.test(g)) return 'G';
  if (FP_LATIN_DIGIT.test(g)) return 'G';
  const cjk = [...g].every((ch) => /[\u4e00-\u9fa5]/.test(ch));
  if (FP_GENERIC_BIGRAMS.has(g)) return 'G';
  if (cjk && [...g].every((ch) => FP_STOP.has(ch))) return 'G';
  return 'C';
}

// ============================================================================
// 英文兼容（2026-12-30 staging）：fpGramClass 保留原语义（拉丁字母仍判 G），
// 仅用于索引侧标题 gram 过滤与 recall-gate 冲突检测，避免改动中文侧打分/IDF。
// 英文查询的实义归类单独走 fpConsistency 的语言分支，不回写 fpGramClass。
// ============================================================================
// 英文功能词窄表：疑问代词/助词/介词/连词/人称/轻动词；实义名词、动词、形容词不入表。
// 仅用于「整句都是功能词」的英文填充句判定。
const FP_EN_STOP_WORDS = new Set([
  'what', 'when', 'where', 'who', 'whom', 'whose', 'which', 'why', 'how',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am',
  'do', 'does', 'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should',
  'the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'by', 'for',
  'with', 'about', 'as', 'into', 'through', 'during', 'before', 'after', 'up', 'down',
  'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'him', 'her', 'us', 'them',
  'my', 'your', 'his', 'its', 'our', 'their', 'this', 'that', 'these', 'those',
  'here', 'there', 'then', 'now', 'not', 'no', 'yes', 'so', 'very', 'also', 'than',
]);
// 英文 token 抽取（连续小写字母串）
function fpEnWords(text) { return String(text || '').toLowerCase().match(/[a-z]+/g) || []; }
// 语言判定：题面含拉丁字母且不含 CJK → 英文臂；其余按中文/混合旧路径。
function fpIsEnglish(question) { return /[a-z]/.test(String(question)) && !/[\u4e00-\u9fa5]/.test(String(question)); }


// 仅剥离「他人/示例引语」（『』“”‘’）；「」在本库常用来复述本条规则，保留为正文。
function fpStripQuotes(text) {
  return String(text)
    .replace(/『[^』]*』/g, ' ')
    .replace(/“[^”]*”/g, ' ')
    .replace(/‘[^’]*’/g, ' ');
}

const fpNorm = (s) => String(s).replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();

// 返回 { pass, reason, contentGrams }；reason ∈ ok/generic-only/quoted-example/verbatim-template
export function fpConsistency(question, block) {
  const body = block.body || block.text;
  const grams = [...bigrams(question)].filter((g) => (block.grams || []).includes(g));
  let content;
  if (fpIsEnglish(question)) {
    // 英文臂：纯字母 bigram 计实义 C；数字/符号/字母数字混合仍判通用（沿用旧严格度，不抬高英文召回）。
    content = grams.filter((g) => /^[a-z]+$/.test(g));
    const enWords = fpEnWords(question);
    if (enWords.length > 0 && enWords.every((w) => FP_EN_STOP_WORDS.has(w))) {
      return { pass: false, reason: 'generic-only', contentGrams: [] };
    }
  } else {
    content = grams.filter((g) => fpGramClass(g) === 'C');
  }
  if (content.length === 0) return { pass: false, reason: 'generic-only', contentGrams: [] };

  const bodyNorm = fpNorm(body);
  const bodyNoQuote = fpNorm(fpStripQuotes(body));
  const live = content.filter((g) => bodyNoQuote.includes(g));
  if (live.length === 0) return { pass: false, reason: 'quoted-example', contentGrams: content };

  // 题面骨架（去数字/标点）连续出现在块里 → 块在引用题面模板（评测/计划元文本），非记忆事实
  const qSkel = fpNorm(question).replace(/[0-9]/g, '');
  const bodySkel = bodyNorm.replace(/[0-9]/g, '');
  if (qSkel.length >= 4 && bodySkel.includes(qSkel)) {
    return { pass: false, reason: 'verbatim-template', contentGrams: content };
  }
  return { pass: true, reason: 'ok', contentGrams: content };
}

let cache = { at: 0, sha: null, chunks: null, inv: null, idf: null };

// 一次 readFileSync 读完即用，不回读；返回 { sha, chunks, inv, idf }。
function readIndexOnce() {
  const raw = fs.readFileSync(INDEX, 'utf8');
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  const chunks = [];
  const inv = new Map();
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let r; try { r = JSON.parse(s); } catch { continue; }
    // 结构修复①：heading（标题链）只并入打分 grams；且标题侧只贡献 C 类实义 bigram，
    // 数字/拉丁/停用词等 G 类通用 gram 不从标题带入（避免标题里的日期把 marginal 块抬过地板）。
    // 正文一致性仍校验原块 text（body）。
    const heading = r.heading || '';
    const bodyGrams = [...bigrams(r.text)];
    const headingC = [...bigrams(heading)].filter((g) => fpGramClass(g) === 'C');
    const grams = [...new Set([...bodyGrams, ...headingC])];
    const idx = chunks.length;
    chunks.push({ ...r, grams, body: r.text });
    for (const g of grams) {
      if (!inv.has(g)) inv.set(g, []);
      inv.get(g).push(idx);
    }
  }
  const N = chunks.length;
  const idf = new Map();
  for (const [g, a] of inv) idf.set(g, Math.log(1 + N / (1 + a.length)));
  return { sha, chunks, inv, idf };
}

function loadIndex() {
  if (cache.chunks && Date.now() - cache.at < 120_000) return cache;
  let fresh;
  try { fresh = readIndexOnce(); } catch { return cache.chunks ? cache : null; }
  // 缓存未过期且 sha 一致：沿用；sha 变化时整体替换缓存引用，不做增量合并（避免半新半旧）。
  if (cache.chunks && cache.sha === fresh.sha) { cache.at = Date.now(); return cache; }
  cache = { at: Date.now(), sha: fresh.sha, chunks: fresh.chunks, inv: fresh.inv, idf: fresh.idf };
  return cache;
}

// 与生产 rankHits 同口径：rel = min(Σidf / Σqidf, 1)；不同查询词数 d >= need；rel >= MIN_REL。
// diagnose() 返回全部候选（共享 ≥1 个查询 bigram 的块）及未过闸原因，供只读侧判别
// 「索引有块但没被召回」；打分/过闸口径与 recallNewHits 完全同源，不在旁路另写打分。
export function diagnose(question) {
  const idx = loadIndex();
  const { chunks, inv, idf } = idx;
  const qb = bigrams(question);
  if (!qb.size) return { q: question, rows: [], stats: { chunks: chunks.length } };
  let qw = 0;
  for (const g of qb) qw += idf.get(g) || 0;
  if (qw <= 0) return { q: question, rows: [], stats: { chunks: chunks.length } };
  const score = new Map(), hits = new Map();
  for (const g of qb) {
    const a = inv.get(g); if (!a) continue;
    const w = idf.get(g) || 0;
    for (const i of a) {
      score.set(i, (score.get(i) || 0) + w);
      let h = hits.get(i); if (!h) hits.set(i, h = new Set()); h.add(g);
    }
  }
  const need = Math.min(MIN_DISTINCT, qb.size);
  const rows = [...score.entries()]
    .map(([i, s]) => {
      const c = chunks[i];
      const rel = Math.min(s / qw, 1);
      const d = hits.get(i)?.size || 0;
      const cons = fpConsistency(question, c);
      const failTags = [];
      if (d < need) failTags.push('distinct-below-min');
      if (rel < MIN_REL) failTags.push('rel-below-min');
      if (!cons.pass) failTags.push('fp-' + cons.reason);
      return {
        seq: c.block_id,
        src: 'corpus-' + c.source_root,
        rel: Number(rel.toFixed(6)),
        d, need,
        consistency: cons.reason,
        contentGrams: cons.contentGrams,
        pass: failTags.length === 0,
        failTags,
        text: c.text,
        loc: { status: 'located', file: c.source_file, line: c.start_line, end_line: c.end_line },
      };
    })
    .sort((a, b) => b.rel - a.rel);
  return { q: question, rows, stats: { chunks: chunks.length } };
}

export function recallNewHits(question, opts = {}) {
  const top = Number(opts.top || TOP);
  const { rows, stats } = diagnose(question);

  // 过闸块（rel / 不同词数 / 一致性全过）。
  const gatePass = rows.filter((x) => x.pass);
  // 已定位文档：只有已过闸命中所属的 source_file 才进入「篇内兄弟块补齐」，绝不新引入文档。
  const locatedFiles = new Set(gatePass.map((x) => x.loc.file));
  const gateSeqs = new Set(gatePass.map((x) => x.seq));

  // 兄弟块（整篇定位补齐）：同已定位文档内、含 ≥1 个查询实义 bigram 且过一致性检查；
  // 未过 rel / 不同词数地板的块也作为被补齐对象。排序按实义词数、再按 rel。
  const siblings = rows
    .filter((x) => locatedFiles.has(x.loc.file) && !gateSeqs.has(x.seq) && x.contentGrams.length > 0 && x.consistency === 'ok')
    .sort((a, b) => (b.contentGrams.length - a.contentGrams.length) || (b.rel - a.rel));

  // 过闸块原样保留（rel 序），兄弟块只补剩余槽位；去重后总返回仍 ≤ TOP。不跨文档顶替过闸块。
  const ordered = [...gatePass, ...siblings];
  const seen = new Set();
  const hits = ordered
    .filter((x) => !seen.has(x.seq) && seen.add(x.seq))
    .slice(0, top)
    .map((x) => ({
      seq: x.seq,
      src: x.src,
      rel: x.rel,
      consistency: x.consistency,
      text: x.text,
      loc: x.loc,
      // rescued=true：篇内兄弟块补齐（同已定位文档、过一致性检查）；供 gate 臂识别，
      // 不重踩 rel 地板。非 rescued 的块仍须满足 rel ≥ MIN_REL 才算过闸。
      rescued: !gateSeqs.has(x.seq),
    }));
  return { q: question, hits, stats };
}

export function indexStats() {
  const idx = loadIndex();
  return { chunks: idx.chunks.length, index: INDEX.replace(/\\/g, '/') };
}
