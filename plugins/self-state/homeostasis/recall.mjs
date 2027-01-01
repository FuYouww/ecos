// ★ STAGING 先验副本（2026-12-29 · 判据③ 回链）：本文件是生产 recall.mjs 的 staging 拷贝，
//   仅在 audit/staging 内使用；生产 plugins/self-state/homeostasis/recall.mjs 一字未动，未 merge。
//   改动：给索引块补 loc 回链（status/file/line/end_line/reason），recallHits 输出带 loc；
//   DSH_STAGING_NO_SNAP=1 时绕过磁盘快照（快照为性能缓存，不参与打分；快照格式未扩展 loc）。
//   兄弟只读依赖 statefile.js 仍指向生产原文件（见下条 import），未整链拷贝。
// self-state/homeostasis/recall.mjs —— 记忆自动召回 v3（切块 + IDF + 双门槛 + 缓存）
//
// 为什么需要它：soul 每轮注入的 13 条是「按 pin/weight 排的固定卡片」，与当前问题无关；
// 真正的长期记忆（2600+ 条用户消息）只有手动调 soul_recall 才碰得到 → 「记过的事想不起来」。
//
// v3 的关键改动：**切块**。实测每条消息平均 1557 字，整条当一个文档会让任何问题都能蹭上分
// （长文档霸权）。切成 ~150 字的块后，命中就说明真的相关：实测四问四准，rel 有梯度 0.49–0.64。
//
// 三条硬规矩（都是今天栽过的坑）：
//   1. **必须同步返回字符串**——返回 Promise 会让整轮 session event 崩（dsh-circulation 10-31 事故）
//   2. **任何异常都吞掉返回 ''**——它在每轮必经路径上（dsh-gate 11-01 事故就是关键路径抛错）
//   3. **索引必须缓存**——33109 块，每轮重建会拖慢每一轮（实测 585ms，缓存后 <5ms）
import fs from 'node:fs';
import os from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readAllSync } from './statefile.js';   // G1：Mood Index 查询扩展用（同步只读；同目录兄弟模块）
// 2026-12-09 生产故障修复：所有按长度截断的地方改走「不切断代理对」的切法。
// 详见 surrogate-safe.js 头注释（孤立代理 U+DEC0 = 🫀 的低位码元，被 slice 切成半截）。
import { safeSlice, safeTail } from './surrogate-safe.js';

// 2026-12-06 读库统一：web 库 12-01 起停写（1079/22558/2137），shared 持续在写（2565/33380/6724）。
// body.json:908-909 早已声明两 profile 指向 shared，本默认值与该声明对齐；env 仍可覆盖。
// 2027-01-03 可移植：默认值从「本文件位置」推导，不再写死 C:/ecos / __HOME__；env 覆盖优先级不变。
//   ROOT = 上三级目录（plugins/self-state/homeostasis/recall.mjs → 仓库根）；DSH_ROOT 可覆盖。
//   MEM_WS 默认取仓库根的兄弟目录（<root 的上级>\deepseek-memory\reme-workspace），DSH_MEM_WS 可覆盖。
const ROOT = process.env.DSH_ROOT ? resolve(process.env.DSH_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DB = process.env.DSH_SOUL_DB || join(os.homedir(), '.dsh', 'dsh-soul', 'shared', 'evolve.sqlite');
const MEM_WS = process.env.DSH_MEM_WS || join(dirname(ROOT), 'deepseek-memory', 'reme-workspace');
const STATE_WS = process.env.DSH_STATE_WS || join(ROOT, 'workspace', 'state');
// 源 6（2026-12-08 · #211）：learned 技能卡目录。只读；env 可覆盖（自测隔离用）。
const SKILL_WS = process.env.DSH_SKILL_WS || join(ROOT, 'workspace', 'skills', 'learned');
// 源 7（R1 叠加 · 2026-12-28）：新根增补 docs/tools/knowledge。只读；env 可覆盖（自测隔离用）。
const DOCS_WS = process.env.DSH_DOCS_WS || join(ROOT, 'docs');
const TOOLS_WS = process.env.DSH_TOOLS_WS || join(ROOT, 'tools');
const KNOWLEDGE_WS = process.env.DSH_KNOWLEDGE_WS || join(ROOT, 'workspace', 'knowledge');
const INDEX_TTL_MS = 120_000;  // 2 分钟过期
const CHUNK = 150;             // 块大小（字）
const MIN_CHUNK = 30;
// 注入段字节上限（别挤占真实上下文）。
// 2026-11-08 调整：原来 900。加了常驻规矩后（9 条 ≈ 852 字节）已经占 95%，
// 再挤一条就把召回内容全顶掉了——这正是"只看局部"的错：加规矩时只想着"能注入了"，
// 没算它对整体预算的影响。调到 1800，给常驻段和召回各留一半。
const MAX_BYTES = 1800;
const TOP_K = 4;
const MIN_REL = (process.env.DSH_MIN_REL != null && process.env.DSH_MIN_REL !== '')
  ? Number(process.env.DSH_MIN_REL) : 0.20;   // 相关性门槛；DSH_MIN_REL 可覆盖。2026-12-29 校准：0.18→0.20（满召回下 fp 12→11，再高丢 T04）
const MIN_DISTINCT = 3;   // 至少 3 个不同查询词：挡掉"碰巧有两个字"的（如「今天天气」）        // 至少命中 2 个不同查询词

// ================= 判据③ 回链（staging 先验 · 2026-12-29，生产未合入）=================
// 口径：命中块回链对象 loc = { status, file, line, end_line, reason }
//   · 'located'     行级：文件 + 行号/行区间均可考；
//   · 'file-level' 文件级：只挂到文件，行号不可考（整文件 JSON / 正文切块未映射回源行）；
//   · 'unlocatable' 既无仓库文件也无行号（span 来自 sqlite 行，只能记 DB 路径 + seq 作溯源）。
// 诚实边界：本刀只在 staging 副本实现；行级定位只对「逐条落文件行」的 jsonl/events 与
//   「可在卡文件里文本匹配到片段」的卡成立；docs/tools/knowledge 正文切块、neural 节点、
//   learned 技能卡、span 一律不给假行号。
function _locRel(p) { return String(p || '').replace(/\\/g, '/'); }
function locLocated(file, line, endLine, reason) {
  return { status: 'located', file: _locRel(file), line, end_line: endLine == null ? line : endLine, reason };
}
function locFile(file, reason) {
  return { status: 'file-level', file: _locRel(file), line: null, end_line: null, reason };
}
function locUnlocatable(reason, file, row) {
  return { status: 'unlocatable', file: file ? _locRel(file) : null, line: row == null ? null : row, end_line: null, reason };
}
// 片段在文件行内定位（归一化后子串匹配；与 staging recall-gate locateInFile 同口径）。
// 返回 1-based 行号；找不到返回 null。
function _locLineInLines(rawLines, fragment) {
  const frag = String(fragment || '').replace(/^【记忆卡·[^】]*】/, '').replace(/[\s，。！？、：；""''（）()【】《》·.,!?;:]/g, '');
  if (frag.length < 6) return null;
  const probes = [frag.slice(0, 18), frag.slice(0, 10)];
  const norm = rawLines.map((l) => String(l || '').replace(/[\s，。！？、：；""''（）()【】《》·.,!?;:]/g, ''));
  let concat = ''; const starts = [0];
  for (let i = 0; i < norm.length; i++) { concat += norm[i]; starts.push(concat.length); }
  for (const probe of probes) {
    if (probe.length < 6) continue;
    const at = concat.indexOf(probe);
    if (at < 0) continue;
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= at) lo = mid; else hi = mid - 1; }
    return lo + 1;
  }
  return null;
}

// ---- O2（2026-11-21）：记忆使用增益 = ACT-R base-level learning 的「进」半边 ----
// 为什么加：原来 eff = rel×w×decay 只有忘的一半——时间越久越沉，但被反复捞起的卡和被埋掉的卡
// 同权。ACT-R 的基线激活 B = ln(Σ t^-d) 说的是：每次成功检索都把该记忆抬高一点，与衰减合成
// 一条"常用不忘"的曲线。
// 诚实边界：我们唯一有的观测是「被检索」——scripts/reme-semantic.mjs 每次把 fused top-K 推进
// workspace/state/card-usage.jsonl。所以这里强化的是"被捞起"，不冒充"被用上改变判断"（后者无 producer）。
// 形态：gain = 1 + γ·tanh(n/2)，n = 窗口内检索次数。tanh 饱和是为了防自激——线性增益会让头部卡
// 滚雪球（富者愈富），饱和后最多再加一个固定档。
// γ=0.10：上限 +10% 刻意小于一个权重档的差距（w 3.0 vs 1.8 是 +67%，3.0 vs 1.0 是 +200%），
// 即使用次数拉满也顶不掉"机器抽的候选卡 vs 我自己写的自述卡"这一级差 —— 增益只在同档内改序，
// 不越级改判。这是"加性、有界"的字面落实。
// 窗口锚点用台账自己的最大时间戳（数据驱动），不读墙钟：同一份台账两次运行必然同序。
const USE_LEDGER = process.env.DSH_USE_LEDGER ?? join(STATE_WS, 'card-usage.jsonl');
const USE_WINDOW_MS = 24 * 3600 * 1000;
const USE_GAMMA = 0.10;

// ---- 注入层台账（2026-12-12 refactor2）：把「被捞起 / 被注入 / 被用上改变判断」三层分开记账 ----
// 三层诚实口径（不冒充）：
//   1) 被捞起 surfaced：进过候选排序（card-usage.jsonl，外部脚本写，本模块只读）；
//   2) 被注入 injected：条目真的被 buildRecallSync  picked 进本轮提示词（本 producer 落账）；
//   3) 被用上改变判断 changedJudgment：当前无 producer——观测不到 LLM 实际回答是否被该条目改变，
//      明确列为缺口，不用注入计数冒充。
// 台账只存结构化出处 + 40 字预览，不录问句、不录对话原文；env 可覆盖路径（自测隔离用）。
const INJECT_LEDGER = process.env.DSH_INJECT_LEDGER || join(STATE_WS, 'recall-injection.jsonl');
// 2026-12-12 开销审计：注入台账增长上限 + 归档滚动（只归档不删除、可逆）。
// 保守默认保留 20000 行；env DSH_INJECT_LEDGER_KEEP 可覆盖。归档落到
// recall-injection-archive-<日期>.jsonl，旧行整批移入归档，不物理删除。
const INJECT_LEDGER_KEEP = Number(process.env.DSH_INJECT_LEDGER_KEEP) || 20000;
const INJECT_ARCHIVE_PREFIX = 'recall-injection-archive-';
// 大小粗判阈值：行数上限 × 单行估算字节（记录含出处/标签/40 字预览，约 120B/行）。
const INJECT_ROLL_SIZE_BYTES = INJECT_LEDGER_KEEP * 120;

// 记录一批「真被注入提示词」的条目。任何异常吞掉返回（硬规矩 2：每轮必经路径永不抛错）。
// 导出仅作测试缝/旁路观测用；生产路径由 buildRecallSync 内部调用，不改变注入文本。
export function recordInjectionLedger(records) {
  try {
    if (!Array.isArray(records) || !records.length) return;
    const lines = records
      .map((r) => JSON.stringify({ at: new Date().toISOString(), ...r }))
      .join('\n') + '\n';
    fs.mkdirSync(dirname(INJECT_LEDGER), { recursive: true });
    fs.appendFileSync(INJECT_LEDGER, lines, 'utf8');
    // 增长上限：按文件大小粗判，超阈值才整批归档（避免每轮全量读台账）；归档失败吞掉，不影响召回主路径。
    try {
      if (fs.statSync(INJECT_LEDGER).size > INJECT_ROLL_SIZE_BYTES) rollInjectionArchive();
    } catch { /* 归档检查异常不阻塞 */ }
  } catch { /* 台账写失败只降级为「无注入观测」，不影响召回主路径 */ }
}

// ---- 阶段1c（2026-12-13 · 用户裁决#1「轻量留证」）证据段逐条注入台账 ----
// 回答 tools/loops/experience.py:377 的诚实缺口：决策改变无真会话留证。
// 本台账只证「哪一轮、哪几条证据、以什么 rel/score 进了 systemPrompt 证据段」，
// 不冒充「回答因此改变」（那是阶段5 A/B 评测的事，decision_change_proven 仍保持 false）。
// 与主召回台账 recall-injection.jsonl 分开写，避免污染其归档/滚动口径。
// 硬规矩：同步、异常全吞、绝不抛错、不存问题原文只存指纹（隐私/体积）。
const EVIDENCE_LEDGER = process.env.DSH_EVIDENCE_LEDGER || join(STATE_WS, 'evidence-injection.jsonl');
function recordEvidenceLedger(question, hits) {
  try {
    if (!Array.isArray(hits) || !hits.length) return;
    const q = String(question || '');
    const rec = {
      at: new Date().toISOString(),
      q_sha: createHash('sha256').update(q).digest('hex').slice(0, 16),
      q_len: q.length,
      n: hits.length,
      hits: hits.map((h) => ({ key: h.evidence_key, rel: h.rel, score: h.score, source: h.source })),
    };
    fs.mkdirSync(dirname(EVIDENCE_LEDGER), { recursive: true });
    fs.appendFileSync(EVIDENCE_LEDGER, JSON.stringify(rec) + '\n', 'utf8');
  } catch { /* 台账写失败只降级为「无证据观测」，绝不抛错 */ }
}

// 注入台账归档滚动：只归档不删除。超出 keepRecent 的旧行移入当日归档 jsonl；
// 可逆：归档文件保留全部旧行，原件滚动前由外部备份兜底。返回滚动统计。
export function rollInjectionArchive({ keepRecent = INJECT_LEDGER_KEEP } = {}) {
  if (!fs.existsSync(INJECT_LEDGER)) return { rolled: 0, reason: 'missing' };
  const raw = fs.readFileSync(INJECT_LEDGER, 'utf8');
  const entries = raw.split('\n').filter((l) => l.trim().length);
  if (entries.length <= keepRecent) return { rolled: 0, reason: 'under-cap', kept: entries.length };
  const archived = entries.slice(0, entries.length - keepRecent);
  const kept = entries.slice(-keepRecent);
  const date = new Date().toISOString().slice(0, 10);
  const ap = join(STATE_WS, INJECT_ARCHIVE_PREFIX + date + '.jsonl');
  fs.mkdirSync(STATE_WS, { recursive: true });
  const block = archived.join('\n') + '\n';
  if (fs.existsSync(ap)) fs.appendFileSync(ap, block, 'utf8');
  else fs.writeFileSync(ap, block, 'utf8');
  const tmp = INJECT_LEDGER + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, kept.join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, INJECT_LEDGER);
  return { rolled: archived.length, kept: kept.length, archive: ap, totalBefore: entries.length };
}

// 由 chunk 构造一条注入记录（只存出处/标签/40 字预览，不存问句与原文）。
function injRecord(c, tag) {
  return {
    seq: c?.seq ?? null,
    src: c?.src ?? null,
    tag,
    preview: safeSlice(String(c?.text || ''), 0, 40),
    key: [c?.src, c?.seq, c?.idx].join(':'),
  };
}

// 无参只读统计：注入层（第 2 层）被取用情况。台账缺失/读坏一律返回零值，不抛。
export function injectionUsageStats() {
  const stats = { injected: 0, distinct: 0, bySrc: {}, lastAt: null, path: INJECT_LEDGER };
  try {
    const raw = fs.readFileSync(INJECT_LEDGER, 'utf8');
    const keys = new Set();
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      let r;
      try { r = JSON.parse(s); } catch { continue; }
      stats.injected++;
      const k = r.key || [r.src, r.seq, r.preview].join(':');
      keys.add(k);
      if (r.src) stats.bySrc[r.src] = (stats.bySrc[r.src] || 0) + 1;
      if (!stats.lastAt || String(r.at) > String(stats.lastAt)) stats.lastAt = r.at;
    }
    stats.distinct = keys.size;
  } catch { /* 台账缺失 → 全 0 */ }
  return stats;
}

// ---- 读侧证据召回接热路径（2026-11-23 18:1x · 用户「大步把链路搞通」授权）----
// 归类：mind.memory / digestive 判据「今天写下的东西，明天能不能被 recall 捞回来用上」。
// 目标：learned（自学习采纳 1029 条）+ experiences（人工四要素 72 条）首次进入每轮 systemPrompt，
//       命中带 provenance 可回查 DB，形成「写→投影→取出→影响下一轮表达」闭环。
// industry_prior（真读源码）：generative_agents/cognitive_modules/retrieve.py#new_retrieve
//   recency/importance/relevance 归一加权 + 命中回写 last_accessed；源码自承权重该学习，
//   故只用具名有界量，不拍脑袋定正确性权重。与 tools/loops/experience.py#evidence_recall 同源，
//   由 --evidence-selftest 的跨语言交叉校验互锁，防止两份实现漂移。
// 边界（V1-V5 零回归，可构造证明）：
//   ① 不动 loadIndex / rankHits / picked / CORE / 心境扩展；证据段只追加在返回文本末尾；
//   ② 独立预算 EVIDENCE_MAX_BYTES，不占 MAX_BYTES，不改 TOP_K / eff / MIN_REL / MIN_DISTINCT；
//   ③ 整段独立 try/catch + 吞错：DB 不可达/异常 → 原样返回，永不让每轮崩（硬规矩 2）；
//   ④ 只读，不写真源，不改 experiences.jsonl，不动判据冻结层与三实例。
const EVIDENCE_DB = process.env.DSH_EVIDENCE_DB || join(STATE_WS, 'experience-pipeline.db');
const EVIDENCE_MAX_BYTES = 420;   // 独立预算：只放 2 条带出处的证据，不挤占既有召回
const EVIDENCE_TOP = 2;
const EVIDENCE_MIN_HITS = 3;       // 与 recall.mjs MIN_DISTINCT 同口径；经验证 2 会放进 rel=0.15 噪音
const EVIDENCE_HALF_LIFE_DAYS = 14.0;
const EVIDENCE_MAX_AGE_DAYS = 90.0;

let cache = { at: 0, chunks: null, inv: null, idf: null };

function bigrams(s) {
  const t = String(s).replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  if (t.length === 1) out.add(t);
  return out;
}

// ================= 英文分支（2027-01-02 · 英文召回层修复 · staging 先验）=================
// 病因（P0 v2 英文层实测，2027-01-02）：bigrams() 是「去空白/标点后的字符二元组」——对英文查询它先把整句
//   拼成一个字符流（"whatistheapikey…"）再切 2-gram，撞上中文语料里夹带的英文片段（卡名 slug、wiki 链接、
//   代码词）→ 单块能命中 30–48 个查询 bigram，rel 虚高到 0.77–0.84（V21–V24），一次放行 7,109–16,321 个块
//   （占全库 3.7%–8.4%），而真正的中文金标卡（读侧瓶颈 / 三级授权 / 两个终极目标）一块都没进 top4。
// 修法（最简 · 语言分叉 · 不改中文主路）：
//   · 查询识别：不含 CJK 文字且含 ≥3 字母英文词 → 英文分支；其余（含任何中文/日文/韩文）一字不改走原 bigram 路。
//   · 英文侧词法：词 = [a-z][a-z0-9]*（小写，去英语停用词）。块的可检索英文面 = 块正文英文词 ∪ 卡 cid 路径词
//     （卡名 slug 是这张卡的英文标识；slug 命中按 2 倍词权计，等价于标题加权）。词级 IDF 按块 df 现算。
//   · 打分与门槛与中文主路同口径：rel = Σidf(命中词)/Σidf(查询词)（封顶 1），d = 命中的不同查询词数，
//     d ≥ min(MIN_DISTINCT=3, |查询词|) 且 rel ≥ MIN_REL(0.20) 才进；排序 rel 主导、effBase 兜底（同 rankHits）。
//   · 不引新组件、不改向量路、不改 TOP_K / MAX_BYTES / eff 公式；rankHits 本体（中文 bigram 路）一字未动——
//     分叉放在 rankQuery() 调用边界（buildRecallSync / recallHits 两处），所以 rankHits 既有 property 测试不受影响。
const EN_STOP = new Set(('a an the and or but if then than that this these those there here i you he she it we they me him her '
  + 'them my your his its our their is am are was were be been being do does did done have has had having will would shall '
  + 'should can could may might must of in on at to from by with for as about into over under between after before during '
  + 'while again further once not no nor only own same so too very s t just also any some each every all both few more most '
  + 'other such what which who whom whose when where why how many much').split(/\s+/).filter(Boolean));
function isEnglishQuery(q) {
  const s = String(q || '');
  if (/[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/.test(s)) return false;   // 含中日韩文字 → 中文主路
  return /[a-z]{3,}/i.test(s);
}
function enWords(s) {
  const out = new Set();
  const m = String(s || '').toLowerCase().match(/[a-z][a-z0-9]*/g) || [];
  for (const w of m) if (w.length >= 2 && !EN_STOP.has(w)) out.add(w);
  return out;
}
const EN_SLUG_W = 2;   // 卡名（cid 路径词）命中的词权倍数：标题级信号
// 英文词级倒排：懒建；WeakMap 按 chunks 数组引用缓存（快照重读/重建换数组 → 自动重算，旧数组随 GC 释放）
const enIdxByChunks = new WeakMap();
function ensureEnIndex(chunks) {
  let en = enIdxByChunks.get(chunks);
  if (en) return en;
  const inv = new Map(), slug = new Map();
  const N = chunks.length;
  for (let i = 0; i < N; i++) {
    const c = chunks[i];
    let txt = String(c && c.text != null ? c.text : '');
    if (c && c.cid) {
      let sw = slug.get(c.cid);
      if (!sw) { sw = enWords(c.cid); slug.set(c.cid, sw); }
      txt += ' ' + c.cid;
    }
    if (!/[a-z]/i.test(txt)) continue;
    for (const w of enWords(txt)) { let a = inv.get(w); if (!a) inv.set(w, a = []); a.push(i); }
  }
  const idf = new Map();
  for (const [w, a] of inv) idf.set(w, Math.log(1 + N / (1 + a.length)));
  en = { inv, idf, slug };
  enIdxByChunks.set(chunks, en);
  return en;
}
export function rankHitsEnglish(idx, qtext, usageOverride, minRelOverride) {
  const { chunks } = idx;
  const usage = usageOverride || idx.usage || new Map();
  const minRel = minRelOverride != null ? minRelOverride : MIN_REL;
  const qw = [...enWords(qtext)];
  if (!qw.length) return [];
  const en = ensureEnIndex(chunks);
  const terms = [];
  let sum = 0;
  for (const w of qw) { const idf = en.idf.get(w) || 0; if (idf > 0) { terms.push([w, idf]); sum += idf; } }
  if (sum <= 0) return [];   // 查询词一个都不在词表里 → 无命中（不拿别处权重凑）
  const score = new Map(), hits = new Map();
  for (const [w, idf] of terms) {
    for (const i of en.inv.get(w) || []) {
      const c = chunks[i];
      const sw = c && c.cid ? en.slug.get(c.cid) : null;
      score.set(i, (score.get(i) || 0) + idf * (sw && sw.has(w) ? EN_SLUG_W : 1));
      let h = hits.get(i); if (!h) hits.set(i, h = new Set()); h.add(w);
    }
  }
  if (!score.size) return [];
  const need = Math.min(MIN_DISTINCT, qw.length);
  const rows = [...score.entries()]
    .map(([i, s]) => {
      const c = chunks[i];
      const rel = Math.min(s / sum, 1);
      const n = c?.cid ? (usage.get(c.cid) || 0) : 0;
      const g = n ? useGain(n) : 1;
      const base = rel * (c?.w || 1) * (c?.decay ?? 1);
      return { i, rel, d: hits.get(i)?.size || 0, w: c?.w || 1, decay: c?.decay ?? 1,
               useN: n, gain: g, card: c?.cid ? 1 : 0, effBase: base, eff: base * g };
    })
    .filter(x => x.d >= need && x.rel >= minRel)
    .sort((a, b) => (b.rel - a.rel) || (b.effBase - a.effBase)
      || ((chunks[a.i]?.idx ?? 0) - (chunks[b.i]?.idx ?? 0)));   // 同 rel 同 effBase：按卡内块序（idx 升序，卡头 idx=-1 在前）——确定性，先读卡开头
  const out = [];
  for (let k = 0; k < rows.length;) {
    let j = k + 1;
    while (j < rows.length && rows[j].card === rows[k].card) j++;
    const run = rows.slice(k, j);
    if (rows[k].card) run.sort((a, b) => (b.rel - a.rel) || (b.eff - a.eff));
    out.push(...run);
    k = j;
  }
  return out;
}
// 语言分叉调用边界：中文 query 走原 rankHits（一字未动）；英文 query 走英文词级路。
function rankQuery(idx, qtext, usageOverride, minRelOverride) {
  return isEnglishQuery(qtext)
    ? rankHitsEnglish(idx, qtext, usageOverride, minRelOverride)
    : rankHits(idx, qtext, usageOverride, minRelOverride);
}

// DSH 每轮会把一大堆「注入内容」拼进 user/message：runtime context、状态条、NERVE 块、
// L0 自我状态、骨架、索引提示……它们不是"用户说过的话"，索引进去会让召回命中一堆注入文本
// （2026-11-07 实测踩了三次：Time sampled → 抖音URL → NERVE块+状态条）。
// 教训：**用黑名单枚举垃圾永远漏**，所以这里按「注入标记」系统性识别，并且从两侧夹：
//   ① 块以已知标记开头 → 丢
//   ② 块里出现已知注入的围栏/标题 → 丢
const INJECT_HEAD = /^(\s*[-*·>#\[]|<!--|【记忆|【自我|【证据|\[自我状态|\[骨架\]|\[索引\]|\[提示\]|\[L0|Current runtime context|Time sampled while preparing|Elapsed since the preceding|Browser time zone|The following workspace instructions|A skill is a reusable|# 长期记忆|ReMe 使用本地|# 状态条|- 能量 今日)/;
const INJECT_ANY = /(<!-- NERVE:BEGIN|<!-- NERVE:END|<!-- L0_SELF_STATE|# 状态条 ·|\[骨架\]|\[索引\]|\[提示\] 本轮|自免话术（「只在不丢信息时」|说话≤3倍问题长度|只用来改变判断，不用来提供成就感)/;

// 单行级过滤：注入内容经常是「一整段没有空行」，按段落过滤拦不住（实测漏过 4/8）。
// 所以逐行判断 + 处理围栏块（NERVE / L0_SELF_STATE 之间的全部丢弃）。
const INJECT_LINE = /(【证据·可回查】|^· (learned|experience):|Current runtime context|Current working directory|Current DSH file policy|Current DeepSeek Harness|Current app|Approval requests are auto-granted|You are the Team Lead|You are operating as|The Team Lead and all teammates|Time sampled while preparing|Elapsed since the preceding|Browser time zone for this request|The following workspace instructions|A skill is a reusable|这张条子生成于|# 状态条 ·|^- 能量 今日|^- ⚠️ 我欠自己|^- 异常 |^- 欠账：|- 心情 压|^- 该看：|^- 待查 |^- 没做完：|^- 说话≤3倍|^- 空闲窗口|^- 今日授权|^- 今天决策轨迹|^- 评估集|^- 体检 |^- 通道 |^- 早上要判断|^- 最近一次自我修正|^- 接触待表态|^- 我的习惯|\[骨架\]|\[索引\]|\[提示\] 本轮|<!-- NERVE|<!-- L0_SELF_STATE|自免话术（「只在不丢信息时」|只用来改变判断，不用来提供成就感|^# 长期记忆|^ReMe 使用本地)/;
function stripMeta(text) {
  const kept = [];
  let fenced = false;
  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    if (/<!--\s*(NERVE:BEGIN|L0_SELF_STATE_START)/.test(line)) { fenced = true; continue; }
    if (/<!--\s*(NERVE:END|L0_SELF_STATE_END)/.test(line)) { fenced = false; continue; }
    if (fenced) continue;
    if (!line.trim()) { kept.push(''); continue; }
    if (INJECT_LINE.test(line)) continue;
    kept.push(line);
  }
  // 重组：连续空行压成一个，段内太短的行（孤立的符号、括号）丢掉
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function isMetaBlock(t) {
  const s = String(t).trim();
  if (!s) return true;
  if (INJECT_ANY.test(s)) return true;
  const first = s.split('\n').find(l => l.trim()) || '';
  return INJECT_HEAD.test(first.trim());
}

// 第二层过滤：纯 URL / 分享链接 / base64 / JSON 片段没有检索价值，索引它们只会污染召回
// （2026-11-07 实测：召回成了抖音分享链接和 %3A%22 这种编码片段）。
function isUsefulChunk(t) {
  const s = String(t);
  const cn = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  if (s.length < 12) return false;
  if (cn / s.length < 0.15) return false;          // 中文占比太低 → 多半是 URL/编码/英文元数据
  if (/^(https?:\/\/|%[0-9A-F]{2}|[A-Za-z0-9+/=]{40,})/.test(s.trim())) return false;
  return true;
}

// 字段安全提取：记忆卡 jsonl 的字段类型不齐（有的字段是对象/数组/字符串混杂），
// 直接 `+ ''` 会在对象上得到 "[object Object]" 污染召回文本。统一走 spec：
//   字符串→原样；数组→逐元素 spec 后空格连接；对象→JSON.stringify；其余→String。
function spec(x) {
  if (x === null || x === undefined) return '';
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(spec).join(' ');
  if (typeof x === 'object') { try { return JSON.stringify(x); } catch { return ''; } }
  return String(x);
}

// ---- 读侧 hygiene（2026-12-07 · 只挡注入，不改真源）----
// 实测数据结构（2026-12-07，experiences.jsonl 1188 行）：
//   · 348 条无 what = 288 条 kind=fail + 60 条 kind=probe，字段只有 cmd/exit/tail；
//   · 182 个重复 id，其中 4 条出现在"可注入"行里（chat-cand-0170/0251/0253/0255）；
//   · evidence DB 的 experiences 表 994 行里也带 173 fail + 39 probe。
// fail/probe 现在靠 `text.length < 12` 被**隐式**跳过（它们不在抽取字段表里）；
// 这是巧合而非契约：一旦有人把 cmd/digested_note 加进抽取字段，诊断日志就会悄悄回流。
// 所以把规则显式化在入口，三条件全在"读侧"生效：
//   ① kind=fail/probe（命令诊断日志，不是经历叙事）→ 丢；
//   ② requireWhat 的文件必须有非空 what → 丢（cases.jsonl 原生无 what，故设为 false）；
//   ③ 同一文件内 id 重复只留首次出现（文件顺序即确定性，不靠时间戳）；无 id 的条目保留
//      （verified-facts 12 条全无 id，按 id 去重会把它整表清空）。
// 不删文件、不动写入链、不改任何判据冻结晶。
const DIAG_KINDS = new Set(['fail', 'probe']);
function hygieneKeep(d, def, seenIds) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  if (DIAG_KINDS.has(String(d.kind || ''))) return false;
  if (def.requireWhat && !String(spec(d.what) || '').trim()) return false;
  if (d.id != null && String(d.id).trim()) {
    const k = def.label + ':' + String(d.id);
    if (seenIds.has(k)) return false;
    seenIds.add(k);
  }
  return true;
}

// 2026-12-09：导出仅供 surrogate-selftest.mjs 做纯函数回归（生产路径不 import 它）。
export function chunkText(text) {
  // v4：加 30% 重叠（RAG 标准做法）——硬切会在句子边界丢信息，
  // 重叠让"跨界的那句话"至少完整出现在一个块里。
  const out = [];
  let buf = '';
  const flush = () => {
    if (buf.trim().length >= MIN_CHUNK) {
      out.push(buf.trim());
      // 保留尾部 ~30% 作为下一块的开头（重叠）
      const keep = Math.floor(buf.length * 0.3);
      // 2026-12-09：buf.slice(-keep) 按 UTF-16 码元切，keep 落在代理对中间时
      // （如 🫀 = D83E+DEC0）会把低位码元留成孤立代理 → 服务端 JSON 解析失败。
      // safeTail 语义同 slice(-keep)，只在边界落在代理对中间时退回一格。
      buf = keep > 0 ? safeTail(buf, keep) : '';
    }
  };
  for (const p of String(text).split(/\n{2,}/)) {
    const s = p.trim();
    if (!s) continue;
    if (s.length <= CHUNK) {
      if ((buf + '\n' + s).length > CHUNK) flush();
      buf += (buf ? '\n' : '') + s;
    } else {
      for (const sent of s.split(/(?<=[。！？；.!?;\n])/)) {
        if (!sent.trim()) continue;
        if ((buf + sent).length > CHUNK) flush();
        buf += sent;
      }
    }
  }
  if (buf.trim().length >= MIN_CHUNK) out.push(buf.trim());
  return out;
}

// 台账 → Map<卡 id, 窗口内检索次数>。卡 id 形态就是台账里的写法：digest 下的相对路径去掉首段，
// 如 procedure/read-then-stance-loop.md。读失败/格式坏/文件缺失一律返回空表（gain 恒 1 = 原行为），
// 绝不抛错、绝不写盘——它在每轮必经路径上。
function loadUsage() {
  const out = new Map();
  try {
    const raw = fs.readFileSync(USE_LEDGER, 'utf8');
    const rows = [];
    let maxAt = 0;
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      // 台账每行就 {"id":"…","at":"…"} 两个字段；手写正则比 JSON.parse 快一档（112k 行每 2 分钟读一次）
      const m = s.match(/"id"\s*:\s*"([^"]+)"\s*,\s*"at"\s*:\s*"([^"]+)"/);
      if (!m) continue;
      const t = Date.parse(m[2]);
      if (Number.isNaN(t)) continue;
      rows.push([m[1], t]);
      if (t > maxAt) maxAt = t;
    }
    if (!rows.length) return out;
    for (const [id, t] of rows) if (t > maxAt - USE_WINDOW_MS) out.set(id, (out.get(id) || 0) + 1);
  } catch { /* 台账缺失/读坏 → 空表 → gain=1 */ }
  return out;
}

// 饱和增益：n=0 → 1（原行为），n 大 → 1+γ 封顶。
function useGain(n) {
  return 1 + USE_GAMMA * Math.tanh((Number(n) || 0) / 2);
}

function loadIndex() {
  if (cache.chunks && Date.now() - cache.at < INDEX_TTL_MS) return cache;
  const chunks = [];
  const usage = loadUsage();   // O2：进程内聚合一次，跟索引同寿命（不新增常驻缓存文件）

  // ---- 源 1：soul 的会话原文（span）----
  try {
    const db = new DatabaseSync(DB, { readOnly: true });
    try {
      const rows = db.prepare(`select id, seq, text from span
                               where kind = 'user/message' order by cast(seq as integer)`).all();
      for (const r of rows) {
        const clean = stripMeta(r.text);
        if (!clean) continue;
        const parts = chunkText(clean).filter(isUsefulChunk);
        parts.forEach((t, idx) => chunks.push({ seq: r.seq, idx, src: 'span', text: t, w: 1.5,
          loc: locUnlocatable('span-is-sqlite-row', DB, Number(r.seq)) }));
      }
    } finally { try { db.close(); } catch { } }
  } catch { /* soul 库读不到就只靠卡 */ }

  // ---- 源 2：ReMe 的记忆卡（daily + digest）----
  // 为什么必须加：卡是「成文的叙事」，span 里只有碎片。
  // 2026-11-07 实测：手写的 4 张卡，自动召回一张都捞不到——因为它们不在 soul 索引里。
  let cardCount = 0;
  try {
    const fsx = fs;
    const walkMd = (dir, out = []) => {
      let ents = [];
      try { ents = fsx.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
      for (const e of ents) {
        const p = dir + '\\' + e.name;
        if (e.isDirectory()) walkMd(p, out);
        else if (e.name.endsWith('.md')) out.push(p);
      }
      return out;
    };
    for (const sub of ['daily', 'digest']) {
      for (const f of walkMd(MEM_WS + '\\' + sub)) {
        let raw = '';
        try { raw = fsx.readFileSync(f, 'utf8'); } catch { continue; }
        const title = (raw.match(/^name:\s*(.+)$/m) || [])[1] || f.split('\\').pop().replace('.md', '');
        // O2：卡 id 必须和台账对得上——reme-semantic.mjs:209-210 写的是「去掉 digest/ 前缀的相对路径」。
        // 这里从文件路径反推，不靠 title 匹配（title 可改、可重名，路径才是稳定键）。
        const cid = f.slice(MEM_WS.length + 1).split('\\').join('/').split('/').slice(1).join('/');
        // front matter 的 description 是这张卡的精华 → 单独成块，权重最高
        const desc = (raw.match(/^description:\s*([\s\S]*?)(?=\n[a-z_]+:)/m) || [])[1];
        // ---- 权重（2026-11-08 加，依据是另一条鱼的《小鲸鱼养成说明书》）----
        // 它的判据：记忆要按「重要度 × 时间衰减」排序，否则 549 条同权、
        // 检索命中只有 8.7%（今天实测）。我的卡片没有 weight 字段，但 front matter 里有
        // authored_by（self/machine）和 status（adopted/candidate）—— 这两个就是现成的"重要度"。
        //   self + 正文   → 3.0（我自己的判断，最高）
        //   machine 候选  → 0.6（机器抽的，最低；2026-11-22 从 1.0 降档，见下）
        //   span 原文     → 1.5（中性基准，见上面）
        //   缺省（无标注）→ 1.2（来源不明，低于 span；2026-11-22 从 1.8 降档，见下）
        //   superseded    → 0.2（已失效，软排除；2026-11-22 从 self 档 3.0 摘出，见下）
        const author = (raw.match(/^authored_by:\s*(\w+)/m) || [])[1] || '';
        const status = (raw.match(/^status:\s*(\w+)/m) || [])[1] || '';
        // ---- 候选层降权（2026-11-22）----
        // 未审候选（machine 抽取 / status=candidate）不是记忆，是待审素材。它原来 1.0、
        // 卡头再 ×1.5 恰好等于原文 span 的 1.5 —— 「description 是卡的精华」这个加成前提
        // 对未审候选不成立（精华还没被判定过）。所以：档位降到 0.6，且卡头不再享 ×1.5。
        // self 卡（3.0，卡头 4.5）与 span（1.5）的取值一字未改。
        const isSelf = author === 'self';
        const isSuperseded = status === 'superseded';
        const isCand = !isSelf && (author === 'machine' || status === 'candidate');
        // ---- 缺省档降档 + 失效卡软排除（2026-11-22 第二轮）----
        // 病因：旧规则同一句话错两次——「没标注」被当成高档（缺省 1.8 且卡头 ×1.5 = 2.7，
        // 硬压过原文 span 的 1.5），「已失效」反被当成最可信（superseded 落进 self 档 3.0，
        // 全库无人处理）。缺省即高档 = 没标注被当成"挺重要"；已失效即最高档 = 被取代的卡最可信。
        // 新规（全部加性，不动 self/machine/span/jsonl 任何既有档位）：
        //   缺省（无 authored_by 也无 status）→ 1.2，低于 span 1.5（来源不明 < 原文）
        //   status=superseded → 0.2（被取代=失效；软排除，不删数据、不进任何删除动作）
        //   卡头 ×1.5 是「description 是卡的精华」的资格：只有**有 authored_by 署名**、
        //   且未判候选/失效的卡才成立（2026-11-22 第三轮：status 不够，见下）。
        //   无作者标注与候选同口径（没人背书就没有精华），卡头 w = cardW。
        // 失效优先于作者：status=superseded 的卡即使 authored_by=self 也已作废，
        // 不能再走 self 档（全库 4 张 superseded 全是 self 卡，正是"已失效被当成最可信"的现场）。
        const cardW = isSuperseded ? 0.2 : (isSelf ? 3.0 : (isCand ? 0.6 : 1.2));
        // 2026-11-22 第三轮：卡头加成只给**有 authored_by** 的卡，status 不足以授权。
        // 病因：一批「只有 status、无 authored_by」的卡仍享卡头 ×1.5（1.2×1.5=1.8，硬压过原文 span 1.5）。
        // 「有状态标注」被当成了「description 是卡的精华」——但 status 描述的是卡的生命周期
        // （adopted/candidate/superseded），不是「有人对这段话负责」。没有作者 = 没有背书，
        // 它的摘要就不能比原文更重。卡头 ×1.5 只属于有署名的人写的话。
        const headQualified = !!author && !isCand && !isSuperseded;
        // 时间衰减：0.5 ^ (天数 / 半衰期)，半衰按权重分档（权重大 = 衰减慢）
        //   3.0 → 180 天 · 1.8 → 60 天 · 1.5/1.2 → 30 天 · ≤1.0 → 7 天（候选 0.6、失效 0.2 走 7 天档）
        // 为什么把 1.5 档的阈值下调到 1.2（只改分档边界，公式本身一字未改）：
        //   1.2 是"来源不明但有叙事价值"的工作日志档——它该比 span 权重低，却不该像未审候选那样
        //   7 天半衰：60 天前的日志 decay 只剩 0.0027 ≈ 从召回里消失，那就成了事实上的硬排除，
        //   而硬排除在本任务里只留给 superseded。所以让 1.2 落进 30 天档（与 span 同半衰、
        //   靠权重 1.2 < 1.5 保持 20% 的劣势），既有档位（3.0/1.8/1.5/0.6）半衰逐项不变。
        let fileDays = 0;
        try { fileDays = (Date.now() - fsx.statSync(f).mtimeMs) / 86400000; } catch { }
        const halfDays = cardW >= 3 ? 180 : (cardW >= 1.8 ? 60 : (cardW >= 1.2 ? 30 : 7));
        const cardDecay = Math.pow(0.5, Math.max(0, fileDays) / halfDays);
        const spanHalf = 30;   // span 的半衰固定 30 天
        const rawLines = raw.split('\n');
        if (desc && desc.trim().length > 20) {
          // 卡头 ×1.5 只给"有 authored_by 署名且未判候选/失效"的卡；无作者/候选/失效卡头 w = cardW。
          const dl = rawLines.findIndex((l) => /^description:\s*\S/.test(l));
          const nl = rawLines.findIndex((l) => /^name:\s*\S/.test(l));
          const headLine = dl >= 0 ? dl + 1 : (nl >= 0 ? nl + 1 : null);
          chunks.push({ seq: 'card:' + title, idx: -1, src: 'card-head', w: headQualified ? cardW * 1.5 : cardW, decay: cardDecay, cid,
                        text: `【记忆卡·${title}】` + safeSlice(desc.replace(/\s+/g, ' ').trim(), 0, 500),
                        loc: headLine != null ? locLocated(f, headLine, headLine, 'card-head-description-line') : locFile(f, 'card-head-line-not-found') });
        }
        // 正文切块（去掉 front matter）。注意：卡片正文也要过 stripMeta ——
        // 我自己写卡时贴过状态条/runtime context，不过滤会被当成卡片内容召回（2026-11-07 实测）。
        const body = stripMeta(raw.replace(/^---[\s\S]*?\n---\n?/, ''));
        const parts = chunkText(body).filter(isUsefulChunk);
        parts.forEach((t, idx) => {
          const ln = _locLineInLines(rawLines, t);
          chunks.push({ seq: 'card:' + title, idx, src: 'card', text: t, w: cardW, decay: cardDecay, cid,
            loc: ln != null ? locLocated(f, ln, ln, 'card-body-text-match') : locFile(f, 'card-body-fragment-line-unmapped') });
        });
        cardCount++;
      }
    }
  } catch { /* 卡读不到就只靠 span */ }

  // ---- 源 3：结构化记忆卡（experiences / verified-facts / cases）----
  // 为什么必须加：这三份 jsonl 是「成体系的事实/经历/案例」(132 张)，比 span 碎片和 ReMe md
  // 更可信，但 recall v3 一直没索引它们 → 「记过的事想不起来」。
  // 2026-11-13 审计（功能落地审计-2026-11-13 §1/§3）确认此断链：recall.mjs 只读 span + ReMe md。
  // 权重/衰减沿用卡逻辑；整个源 3 包在独立 try/catch：读不到/解析错只跳过，不影响 span+ReMe 索引。
  try {
    const JSONL_CARDS = [
      { file: 'experiences.jsonl',    w: 3.0, half: 180, label: '经历', requireWhat: true },
      { file: 'verified-facts.jsonl', w: 2.0, half: 90,  label: '事实', requireWhat: true },
      // cases.jsonl 的 schema 原生没有 what（situation/did/outcome/lesson），不能套 what 规则
      { file: 'cases.jsonl',          w: 1.8, half: 60,  label: '案例', requireWhat: false },
    ];
    for (const def of JSONL_CARDS) {
      let raw = '';
      try { raw = fs.readFileSync(STATE_WS + '\\' + def.file, 'utf8'); } catch { continue; }
      const seenIds = new Set();   // 每文件独立去重；文件顺序确定 → 同一份数据两次运行同结果
      let ln = 0;
      for (const line of raw.split('\n')) {
        ln++;
        const s = line.trim();
        if (!s) continue;
        let d; try { d = JSON.parse(s); } catch { continue; }
        if (!hygieneKeep(d, def, seenIds)) continue;   // 读侧 hygiene：无效条目不进索引/注入
        const text = [
          spec(d.what), spec(d.my_reaction), spec(d.outcome), spec(d.felt),
          spec(d.got), spec(d.how), spec(d.situation), spec(d.did),
          spec(d.lesson), spec(d.search_keys),
        ].join(' ').trim();
        if (text.length < 12) continue;
        // 时间衰减：用 at 字段（YYYY-MM-DD 或 ISO）；解析失败则不衰减（decay=1），与卡逻辑同构
        let decay = 1;
        try {
          const m = String(d.at || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
          if (m) {
            const days = (Date.now() - new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00').getTime()) / 86400000;
            decay = Math.pow(0.5, Math.max(0, days) / def.half);
          }
        } catch { }
        const body = stripMeta(text);
        const parts = chunkText(body).filter(isUsefulChunk);
        const jsonlFile = STATE_WS + '\\' + def.file;
        parts.forEach((t, idx) => chunks.push({
          seq: 'jsonl:' + def.label + ':' + (d.id || (def.file + ':' + ln)), idx,
          src: 'jsonl-' + def.label, text: t, w: def.w, decay,
          loc: locLocated(jsonlFile, ln, ln, d.id ? 'jsonl-line-id' : 'jsonl-line-no-id'),
        }));
      }
    }
  } catch { /* 三份 jsonl 读不到就只靠 span + ReMe 卡 */ }

  // ---- 源 4：真实表达事件（events.jsonl 的 expression.turn）----
  // 为什么必须加：T4（2026-11-21）把 events.jsonl 的真实表达投影切读进 feel.json（数字对上），
  // 但那两条表达事件里的叙事（dimension/before/after/why_counts）一直没进检索——
  // 「同类压力下我上次怎么把长回答压短的」这类问题召回不到自己真实经历 = 记忆回流断在表达段。
  // 案 B G2 最小切片：只加这一个源，不动 MAX_BYTES/TOP_K/MIN_REL/吞错契约（CHANGES-MEM 边界）。
  // 独立 try/catch：读不到/解析错只跳过，不影响前三源；绝不索引计数器字段（event-store.mjs:98 禁区）。
  try {
    const EV_W = 2.0, EV_HALF = 90;
    let raw = '';
    try { raw = fs.readFileSync(STATE_WS + '\\events.jsonl', 'utf8'); } catch { raw = ''; }
    if (raw) {
      let ln = 0;
      for (const line of raw.split('\n')) {
        ln++;
        const s = line.trim();
        if (!s) continue;
        let d; try { d = JSON.parse(s); } catch { continue; }
        if (d.type !== 'expression.turn' || d.payload?.kind !== 'express') continue;
        const p = d.payload;
        // 只取叙事字段，spec() 防类型混杂 pollution；计数器(turns_expressed/express_streak)不进文本
        const story = [
          p.dimension ? '表达取舍·' + spec(p.dimension) : '',
          p.before ? '先前：' + spec(p.before) : '',
          p.after ? '改为：' + spec(p.after) : '',
          p.why_counts ? '为何：' + spec(p.why_counts) : '',
        ].filter(Boolean).join(' ').trim();
        if (story.length < 12) continue;
        // 时间衰减：at 是 ISO，取日期部分；解析失败不衰减（decay=1），与源 3 同构
        let decay = 1;
        try {
          const m = String(d.at || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
          if (m) {
            const days = (Date.now() - new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00').getTime()) / 86400000;
            decay = Math.pow(0.5, Math.max(0, days) / EV_HALF);
          }
        } catch { }
        const body = stripMeta(story);
        const parts = chunkText(body).filter(isUsefulChunk);
        parts.forEach((t, idx) => chunks.push({
          seq: 'event:' + (d.event_id || ln), idx,
          src: 'jsonl-事件', text: t, w: EV_W, decay,
          loc: locLocated(STATE_WS + '\\events.jsonl', ln, ln, 'event-jsonl-line'),
        }));
      }
    }
  } catch { /* events.jsonl 读不到/解析错就只靠前三源 */ }

  // ---- 源 5：认知结构账本里的痛觉节点（neural-graph.json 的 dont_eat_me）----
  // 为什么必须加：G3候选A（2026-11-21）从 experiences.jsonl 长出 neural-graph.json（72节点，
  // 2个 dont_eat_me=反复栽过的坑）。但账本只生成不消费——痛点节点虽原文也在源3里，却带不出
  // 「这是重复踩过的坑」这个结构信号，和普通经历同权同形，系统不知道要优先警惕。
  // 案B G3+B 最小切片：把痛点节点用更高权重+结构标记注入，让下次同类问题召回时它压过普通经历。
  // 这不是"从无到有捞回痛点"（原文源3已能召回，见施工前取证 HIT=true），而是"结构信号改变排序"。
  // 独立 try/catch：账本缺失/解析错只跳过；双时态失效(invalid_at/expired_at)的节点跳过——
  // 这是"修剪"语义第一次进入召回：被判失效的结构不再被激活（GNG age / Graphiti edge invalidation）。
  try {
    const NG_W = 4.5, NG_HALF = 180;   // 权重高于源3经历(3.0)：痛觉优先；半衰同源3经历
    let raw = '';
    try { raw = fs.readFileSync(STATE_WS + '\\neural-graph.json', 'utf8'); } catch { raw = ''; }
    if (raw) {
      const ng = JSON.parse(raw);
      const nodes = Array.isArray(ng.nodes) ? ng.nodes : [];
      const now = Date.now();
      const past = (x) => { // 双时态：invalid_at/expired_at 早于现在 = 已修剪，跳过
        if (!x) return false;
        const m = String(x).match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (!m) return false;
        return new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00').getTime() <= now;
      };
      for (const nd of nodes) {
        if (nd.tag !== 'dont_eat_me') continue;        // 只注入痛觉节点，eat_me 候选不进（还没存活）
        if (past(nd.invalid_at) || past(nd.expired_at)) continue;  // 修剪语义
        const rep = Math.max(1, Number(nd.repeat) || 1);
        const story = [
          '[痛觉·重复' + rep + '次]',                  // 结构标记：这是反复栽过的坑
          spec(nd.what),
          spec(nd.outcome),
        ].filter(Boolean).join(' ').trim();
        if (story.length < 12) continue;
        let decay = 1;
        try {
          const m = String(nd.valid_at || nd.born_at || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
          if (m) {
            const days = (now - new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00').getTime()) / 86400000;
            decay = Math.pow(0.5, Math.max(0, days) / NG_HALF);
          }
        } catch { }
        const body = stripMeta(story);
        const parts = chunkText(body).filter(isUsefulChunk);
        parts.forEach((t, idx) => chunks.push({
          seq: 'neural:' + nd.id, idx,
          src: 'neural-痛觉', text: t, w: NG_W, decay,
          loc: locFile(STATE_WS + '\\neural-graph.json', 'neural-node-json-line-unmapped'),
        }));
      }
    }
  } catch { /* neural-graph.json 读不到/解析错就只靠前四源；账本生成失败不该拖垮召回 */ }

  // ---- 源 6：learned 技能卡（workspace/skills/learned/*.json）----
  // 为什么必须加（#211 取证）：唤醒池的 recall 升级路（wake-pool.mjs defaultSpawnAsync →
  //   recallHits）拿到的命中只来自 span / ReMe 卡 / 三份 jsonl / events / neural-graph，
  //   **learned 卡不在任何一个检索源里** → 「学到的技能」永远不会被 recall 捞回来。
  //   skill 路（tools/loops/skill-recall.mjs:29 读 workspace/skills/learned）是另一条检索器，
  //   要 tier>=3 才启动；tier2 的 recall 路够不着它。
  // 权重取 1.2（= 源 2「来源不明」档，低于 span 原文 1.5）：learned 卡由 learning_loop 机器抽取，
  //   judge 恒为 pending-external-verification、no_certificate=true —— 按本文件既有分档哲学
  //   （未审候选 0.6 / 来源不明 1.2 / span 原文 1.5 / 自写卡 3.0），未获外部验证的卡不该越级
  //   压过原文与自写卡。**权重是否该上调是判卷点**，本刀不调参换绿。
  // 半衰 30 天（与 span / 1.2 档同档），衰减用卡自己的 at 字段；解析失败不衰减（decay=1），与源 3/4 同构。
  // 不折叠、不删任何卡：同 title 的多份副本各自进索引（当前 8 份）；
  //   读侧「同 title 取最高 revision」仍是 skill-recall.mjs 的职责，这里不复制第二份真相。
  // 独立 try/catch：目录缺失/坏卡只跳过，不影响前五源（硬规矩 2：永不抛错）。
  try {
    const SK_W = 1.2, SK_HALF = 30;
    let skEnts = [];
    try { skEnts = fs.readdirSync(SKILL_WS); } catch { skEnts = []; }
    for (const name of skEnts.slice().sort()) {      // 文件名排序 → 同一批文件两次运行同序（确定性）
      if (!name.endsWith('.json')) continue;
      let d;
      try { d = JSON.parse(fs.readFileSync(SKILL_WS + '\\' + name, 'utf8')); } catch { continue; }
      if (!d || typeof d !== 'object' || Array.isArray(d)) continue;
      if (DIAG_KINDS.has(String(d.kind || ''))) continue;   // 与源 3 同口径：诊断行不进索引
      const id = String(d.id || name.replace(/\.json$/, ''));
      const story = [
        '【技能卡·' + spec(d.title || id) + '】',
        d.trigger ? '何时用：' + spec(d.trigger) : '',
        d.category ? '类别：' + spec(d.category) : '',
        spec(d.keywords) ? '关键词：' + spec(d.keywords) : '',
        spec(d.steps) ? '步骤：' + spec(d.steps) : '',
        spec(d.acceptance) ? '验收：' + spec(d.acceptance) : '',
        spec(d.fallback) ? '兜底：' + spec(d.fallback) : '',
      ].filter(Boolean).join(' ').trim();
      if (story.length < 12) continue;
      let decay = 1;
      try {
        const m = String(d.at || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (m) {
          const days = (Date.now() - new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00').getTime()) / 86400000;
          decay = Math.pow(0.5, Math.max(0, days) / SK_HALF);
        }
      } catch { }
      const body = stripMeta(story);
      const parts = chunkText(body).filter(isUsefulChunk);
      parts.forEach((t, idx) => chunks.push({
        seq: 'skill:' + id, idx, src: 'learned-skill', text: t, w: SK_W, decay,
        loc: locFile(SKILL_WS + '\\' + name, 'skill-whole-file-json'),
      }));
    }
  } catch { /* learned 目录读不到/解析错就只靠前五源 */ }

  // ---- 源 7：新根增补 docs/tools/knowledge（R1「叠加」，2026-12-28）----
  // 叠加口径 = 旧六源为主 + 新根降权增补（保留 82.6% soul 原文召回），不整体替换。
  // 权重 w=1.0 / decay=1：低于旧卡 1.2–4.5，与旧 span/jsonl 持平 → 旧为主、新增补。
  // 文件级过滤与 recall-corpus-build.mjs walkSource 同源（EXCLUDE_DIR_NAMES / ALLOW_EXT /
  //   BACKUP_FILE_RE / EVAL_BANK_RE），保持派生索引与在线召回同一批文件。
  // 切块复用本文件 chunkText/stripMeta/isUsefulChunk，与其他源同口径，不另起切块规则。
  // 独立 try/catch：目录缺失/坏文件只跳过，不影响前六源（硬规矩 2：永不抛错）。
  try {
    const NEW_W = 1.0;
    const NEW_EXCLUDE_DIR = new Set(['node_modules','vendor','attic','__pycache__','.git','.runtime','_semenv','backups','dist','envs','models','logs','tmp','downloads','images','.ruff_cache','out','ref','scenes','templates']);
    const NEW_ALLOW_EXT = new Set(['.md','.txt','.jsonl','.yaml','.yml','.json']);
    const NEW_BACKUP_RE = /\.bak(-|\.)|~\.bak$|\.bak\d*$/i;
    const NEW_EVAL_RE = /(^|\/)eval\/|questions-.*\.json$|cases-supersede\.jsonl$|evidence-lock\.json$/;
    const NEW_ROOTS = [
      { ns: 'doc',       dir: DOCS_WS },
      { ns: 'tool',      dir: TOOLS_WS },
      { ns: 'knowledge', dir: KNOWLEDGE_WS },
    ];
    const newFiles = [];
    for (const rt of NEW_ROOTS) {
      const walk = (dir) => {
        let ents = [];
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          const p = dir + '/' + e.name;
          if (e.isDirectory()) { if (NEW_EXCLUDE_DIR.has(e.name)) continue; walk(p); }
          else if (e.isFile()) {
            const ext = e.name.includes('.') ? '.' + e.name.split('.').pop().toLowerCase() : '';
            if (NEW_BACKUP_RE.test(e.name)) continue;
            if (NEW_EVAL_RE.test(p) || NEW_EVAL_RE.test(e.name)) continue;
            if (!NEW_ALLOW_EXT.has(ext)) continue;
            newFiles.push({ ns: rt.ns, dir: rt.dir, p });
          }
        }
      };
      walk(rt.dir);
    }
    newFiles.sort((a, b) => a.p.localeCompare(b.p));
    for (const f of newFiles) {
      let raw = '';
      try { raw = fs.readFileSync(f.p, 'utf8'); } catch { continue; }
      const body = stripMeta(raw);
      const parts = chunkText(body).filter(isUsefulChunk);
      const rel = f.p.slice(f.dir.length + 1).replace(/\\/g, '/');
      parts.forEach((t, idx) => chunks.push({ seq: f.ns + ':' + rel, idx, src: 'doc-' + f.ns, text: t, w: NEW_W, decay: 1,
        loc: locFile(f.p, 'doc-body-chunk-line-unmapped') }));
    }
  } catch { /* 新根读不到/解析错就只靠旧六源 */ }

  const inv = new Map();
  chunks.forEach((c, i) => { for (const g of bigrams(c.text)) { let a = inv.get(g); if (!a) inv.set(g, a = []); a.push(i); } });
  const N = chunks.length;
  const idf = new Map();
  for (const [k, a] of inv) idf.set(k, Math.log(1 + N / (1 + a.length)));
  cache = { at: Date.now(), chunks, inv, idf, cards: cardCount, usage };
  return cache;
}

// ================= 索引磁盘快照（CLOCK-2 第 2 刀 · 2026-12-04）=================
// 病因（实测 2026-12-04 17:1x，probe 分段计时，连跑 3 次取中位 4809ms）：
//   loadIndex() 单次重建 4.1–4.8s —— span(读 sqlite+切块) 1.3s / ReMe 卡 0.3s /
//   倒排 Map 2.5s / idf 0.06s。chunks=114193、grams=191226、postings=9850774。
//   而它挂在**每轮同步必经路径**上（index.js order 690 的 text() 同步返回）。
//   慢可以接受，但慢要落在离线，不能落在在线。
//
// 边界（guard 冻结清单，逐条对照）：
//   · 12-04 原刀只加调用边界：loadIndex / rankHits / picked / CORE / 证据段函数体一字未改；
//     2026-12-07 读侧 hygiene 是用户新授权的唯一例外（源3 + 证据源入口丢弃无效条目），
//     打分公式 rankHits、picked/CORE/知识卡判定仍未动；SNAP_VERSION 1→2 让旧快照必然失效。
//   · 只在**调用边界**加一层 loadIndexSnap()：进程内热 → 磁盘快照 → 空闲重建；
//   · chunks/inv/idf 的构建规则没动一行，快照只负责「跳过重复劳动」，不参与任何打分。
//
// 红线（规格 ⑤）：指纹只做「跳过」，不做「放行」。
//   · 指纹 = SNAP_VERSION（判据版本常量）+ max(span.seq) + 卡片数/卡片 mtime 聚合 + 五个源文件 mtime+size。
//   · 指纹不符 / 版本不符 / 快照超龄 → 一律**不读**旧快照（规格 ③），改由空闲时钟重建；
//     重建前这一轮只服务**本进程**已有的索引（没有就退化成常驻规矩段，绝不抛错）。
//   · SNAP_VERSION 一改指纹必变（验收 ④）。指纹里没有「可放行」的旁路：三个条件是与，不是或。
//   · card-usage.jsonl 有意**不进**指纹：它每检索一次就变，进了指纹等于快照永不命中。
//     它带来的陈旧度上界 = SNAP_TTL_MS（= 现有进程内 TTL 120s），与原行为同一份过期契约，没有放宽。
const SNAP_PATH = STATE_WS + '\\recall-index.snapshot';
const SNAP_VERSION = 5;             // 判据版本常量：切块/权重/门槛一改必须 +1；2026-12-07 读侧 hygiene 入索引规则 → 1→2；
                                    // 2026-12-08 新增源 6（learned 技能卡）入索引规则 → 2→3（按本文件自己的契约必须 +1，
                                    //   否则旧 v2 快照会被继续喂给线上，learned 卡永远进不了索引）
                                    // 2026-12-29 源7 叠加(docs/tools/knowledge) + 排序修复(rel主导) + MIN_REL 0.20 → 3→4
                                    // 2026-12-30 staging 先验：快照列存扩展持久化 loc（status/file/line/end_line/reason）→ 4→5
const SNAP_MAGIC = 'RIDX2';         // 字节布局版本；与 SNAP_VERSION 是两把不同的锁
const SNAP_TTL_MS = INDEX_TTL_MS;   // 快照新鲜度 = 现有 TTL（同一份过期契约）
const SNAP_IDLE_MS = 500;           // 空闲重建延迟：给当前这一轮让出跑道
const SNAP_SOURCES = ['experiences.jsonl', 'verified-facts.jsonl', 'cases.jsonl', 'events.jsonl', 'neural-graph.json'];
let snapIdleTimer = null;
let snapStat = { hits: 0, misses: 0, builds: 0, lastFp: '', lastReadMs: 0 };

function _walkMd(dir, acc, ext = '.md') {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = dir + '\\' + e.name;
    if (e.isDirectory()) _walkMd(p, acc, ext);
    else if (e.name.endsWith(ext)) {
      acc.n++;
      try { const m = fs.statSync(p).mtimeMs; if (m > acc.max) acc.max = m; } catch { }
    }
  }
}

// 只读一条聚合 SQL，不扫表——它每次调用都跑，必须便宜
function _spanMaxSeq() {
  try {
    const db = new DatabaseSync(DB, { readOnly: true });
    try {
      const r = db.prepare("select max(cast(seq as integer)) as m from span where kind = 'user/message'").get();
      return String(r && r.m != null ? r.m : '');
    } finally { try { db.close(); } catch { } }
  } catch { return 'nodb'; }
}

function snapshotFingerprint() {
  try {
    const acc = { n: 0, max: 0 };
    _walkMd(MEM_WS + '\\daily', acc);
    _walkMd(MEM_WS + '\\digest', acc);
    // 2026-12-08（源 6）：learned 技能卡同样进指纹 —— 卡增删改必须让旧快照失效，
    // 否则会继续吃「不含 learned 卡」的旧索引（那正是 #211 的病症本身）。
    const lacc = { n: 0, max: 0 };
    _walkMd(SKILL_WS, lacc, '.json');
    // 2026-12-29（源7）：新根三目录同样进指纹 —— 目录增删改必须让旧快照失效。
    const nacc = { n: 0, max: 0 };
    _walkMd(DOCS_WS, nacc); _walkMd(TOOLS_WS, nacc); _walkMd(KNOWLEDGE_WS, nacc);
    const srcs = [];
    for (const f of SNAP_SOURCES) {
      try { const s = fs.statSync(STATE_WS + '\\' + f); srcs.push(f + ':' + Math.round(s.mtimeMs) + ':' + s.size); }
      catch { srcs.push(f + ':-'); }
    }
    // 2026-12-06：必须把 DB 路径纳入指纹。两库 max_seq 都是 26078，只靠 seq 区分不了，
    // 换库后旧快照校验会通过、继续吃基于旧库建的索引——改了等于没改。
    const raw = ['v' + SNAP_VERSION, 'db=' + DB, 'seq=' + _spanMaxSeq(), 'cards=' + acc.n + '/' + Math.round(acc.max),
                 'learned=' + lacc.n + '/' + Math.round(lacc.max), 'newroots=' + nacc.n + '/' + Math.round(nacc.max), srcs.join('|')].join('\n');
    const fp = createHash('sha1').update(raw).digest('hex').slice(0, 16);
    snapStat.lastFp = fp;
    return fp;
  } catch { return ''; }
}

// 写：tmp + rename（原子；两个身体同时写也只会留下完整的一份）
function writeIndexSnapshot(fp, idx) {
  if (!fp) return 0;
  const { chunks, inv, idf, cards, usage } = idx;
  const n = chunks.length;
  const seqT = new Map(), srcT = new Map(), cidT = new Map();
  const locFileT = new Map(), locReasonT = new Map();
  const idOf = (m, v) => { const k = (v === undefined || v === null) ? '\u0000' : String(v); let i = m.get(k); if (i === undefined) { i = m.size; m.set(k, i); } return i; };
  const colSeq = new Uint32Array(n), colSrc = new Uint32Array(n), colCid = new Uint32Array(n);
  const colIdx = new Int32Array(n), colW = new Float64Array(n), colDecay = new Float64Array(n);
  // loc 持久化（staging v5）：status 枚举 0=null/1=located/2=file-level/3=unlocatable；file/reason 走字典。
  const colLocStatus = new Uint32Array(n), colLocFile = new Uint32Array(n), colLocReason = new Uint32Array(n);
  const colLocLine = new Int32Array(n), colLocEnd = new Int32Array(n);
  const INT_NULL = -2147483648, UINT_NULL = 0xFFFFFFFF;
  const locStatusCode = (loc) => !loc ? 0 : (loc.status === 'located' ? 1 : loc.status === 'file-level' ? 2 : 3);
  const texts = new Array(n);
  for (let i = 0; i < n; i++) {
    const c = chunks[i];
    colSeq[i] = idOf(seqT, c.seq); colSrc[i] = idOf(srcT, c.src); colCid[i] = idOf(cidT, c.cid);
    colIdx[i] = c.idx === undefined ? INT_NULL : c.idx;
    colW[i] = c.w === undefined ? NaN : c.w;
    colDecay[i] = c.decay === undefined ? NaN : c.decay;
    const loc = c.loc || null;
    colLocStatus[i] = locStatusCode(loc);
    if (loc) {
      colLocFile[i] = idOf(locFileT, loc.file ?? null);
      colLocReason[i] = idOf(locReasonT, loc.reason ?? null);
      colLocLine[i] = loc.line == null ? INT_NULL : Number(loc.line);
      colLocEnd[i] = loc.end_line == null ? INT_NULL : Number(loc.end_line);
    } else {
      colLocFile[i] = UINT_NULL; colLocReason[i] = UINT_NULL; colLocLine[i] = INT_NULL; colLocEnd[i] = INT_NULL;
    }
    texts[i] = String(c.text).replace(/\u0001/g, ' ');   // 分隔符必须在文本里不出现
  }
  const gramArr = [...inv.keys()];
  const G = gramArr.length;
  const offs = new Uint32Array(G + 1);
  let P = 0; for (const a of inv.values()) P += a.length;
  const post = new Int32Array(P), idfArr = new Float64Array(G);
  let p = 0;
  for (let g = 0; g < G; g++) {
    const a = inv.get(gramArr[g]);
    offs[g] = p;
    for (let k = 0; k < a.length; k++) post[p++] = a[k];
    idfArr[g] = idf.get(gramArr[g]);
  }
  offs[G] = p;
  const head = Buffer.from(JSON.stringify({
    v: SNAP_VERSION, fp, builtAt: Date.now(), n, cards, grams: G, postings: P,
    seq: [...seqT.keys()], src: [...srcT.keys()], cid: [...cidT.keys()], usage: [...usage.entries()],
    locFile: [...locFileT.keys()], locReason: [...locReasonT.keys()],
  }), 'utf8');
  const textsBuf = Buffer.from(texts.join('\u0001'), 'utf8');
  const gramsBuf = Buffer.from(gramArr.join('\u0001'), 'utf8');
  const lens = Buffer.alloc(12);
  lens.writeUInt32LE(head.length, 0); lens.writeUInt32LE(textsBuf.length, 4); lens.writeUInt32LE(gramsBuf.length, 8);
  const parts = []; let pos = 0;
  const push8 = (b) => { const pad = (8 - (pos % 8)) % 8; if (pad) { parts.push(Buffer.alloc(pad)); pos += pad; } parts.push(b); pos += b.length; };
  const B = (arr) => Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
  // 数值段必须从**文件起点**的 8 字节边界开始：magic(5) + lens(12) + head + texts + grams 这段前缀
  // 不一定是 8 的倍数，所以在段首补 pad；loader 用同一套「段首对齐」重算，两边必须一致。
  const prefix = 17 + head.length + textsBuf.length + gramsBuf.length;
  const lead = (8 - (prefix % 8)) % 8;
  push8(B(colSeq)); push8(B(colSrc)); push8(B(colCid)); push8(B(colIdx));
  push8(B(colW)); push8(B(colDecay));
  push8(B(colLocStatus)); push8(B(colLocFile)); push8(B(colLocLine)); push8(B(colLocEnd)); push8(B(colLocReason));
  push8(B(offs)); push8(B(post)); push8(B(idfArr));
  const leadPad = lead ? [Buffer.alloc(lead)] : [];
  const out = Buffer.concat([Buffer.from(SNAP_MAGIC, 'latin1'), lens, head, textsBuf, gramsBuf, ...leadPad, ...parts]);
  const tmp = SNAP_PATH + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, SNAP_PATH);
  return out.length;
}

// 读：只有「版本对 + 指纹对 + 不过期」三条同时成立才反序列化；任何一条不成立返回 null。
// 这是红线所在：宁可重建 4.8s，也不吃一份说不清是不是同一份内容的索引。
function readIndexSnapshot(fp) {
  const t0 = Date.now();
  const fail = (why) => { snapStat.lastErr = why; return null; };
  try {
    if (!fp) return fail('no-fp');
    const st = fs.statSync(SNAP_PATH);
    const age = Date.now() - st.mtimeMs;
    if (age > SNAP_TTL_MS) return fail('stale(' + Math.round(age) + 'ms)');
    let buf = fs.readFileSync(SNAP_PATH);
    if (buf.length < 17) return fail('too-small');
    if (buf.toString('latin1', 0, 5) !== SNAP_MAGIC) return fail('magic');
    const headLen = buf.readUInt32LE(5), textsLen = buf.readUInt32LE(9), gramsLen = buf.readUInt32LE(13);
    let off = 17;
    const head = JSON.parse(buf.toString('utf8', off, off + headLen)); off += headLen;
    if (head.v !== SNAP_VERSION) return fail('version(' + head.v + '!=' + SNAP_VERSION + ')');
    if (head.fp !== fp) return fail('fp(' + head.fp + '!=' + fp + ')');
    const texts = buf.toString('utf8', off, off + textsLen).split('\u0001'); off += textsLen;
    const grams = buf.toString('utf8', off, off + gramsLen).split('\u0001'); off += gramsLen;
    if (texts.length !== head.n) return fail('texts(' + texts.length + '!=' + head.n + ')');
    if (grams.length !== head.grams) return fail('grams(' + grams.length + '!=' + head.grams + ')');
    if (buf.byteOffset % 8 !== 0) buf = Buffer.from(buf);               // 视图必须落在 8 字节边界上
    off = (off + 7) & ~7;
    const base = buf.byteOffset;
    const take = (Ctor, len) => { const a = new Ctor(buf.buffer, base + off, len); off += a.byteLength; off = (off + 7) & ~7; return a; };
    const n = head.n;
    const colSeq = take(Uint32Array, n), colSrc = take(Uint32Array, n), colCid = take(Uint32Array, n);
    const colIdx = take(Int32Array, n), colW = take(Float64Array, n), colDecay = take(Float64Array, n);
    const colLocStatus = take(Uint32Array, n), colLocFile = take(Uint32Array, n), colLocLine = take(Int32Array, n);
    const colLocEnd = take(Int32Array, n), colLocReason = take(Uint32Array, n);
    const offs = take(Uint32Array, head.grams + 1), post = take(Int32Array, head.postings), idfArr = take(Float64Array, head.grams);
    const INT_NULL = -2147483648, UINT_NULL = 0xFFFFFFFF;
    const locStatusName = (code) => code === 1 ? 'located' : code === 2 ? 'file-level' : 'unlocatable';
    const chunks = new Array(n);
    for (let i = 0; i < n; i++) {
      const c = { seq: head.seq[colSeq[i]], idx: colIdx[i], src: head.src[colSrc[i]], text: texts[i], w: colW[i] };
      if (!Number.isNaN(colDecay[i])) c.decay = colDecay[i];
      const ci = colCid[i]; if (ci !== 0xFFFFFFFF) c.cid = head.cid[ci];
      const lst = colLocStatus[i];
      if (lst !== 0) {
        const file = colLocFile[i] === UINT_NULL ? null : head.locFile[colLocFile[i]];
        const reason = colLocReason[i] === UINT_NULL ? null : head.locReason[colLocReason[i]];
        const line = colLocLine[i] === INT_NULL ? null : colLocLine[i];
        const endLine = colLocEnd[i] === INT_NULL ? null : colLocEnd[i];
        c.loc = { status: locStatusName(lst), file, line, end_line: endLine, reason };
      }
      chunks[i] = c;
    }
    const inv = new Map();
    for (let g = 0; g < head.grams; g++) inv.set(grams[g], post.subarray(offs[g], offs[g + 1]));
    const idf = new Map();
    for (let g = 0; g < head.grams; g++) idf.set(grams[g], idfArr[g]);
    snapStat.lastReadMs = Date.now() - t0;
    snapStat.lastErr = '';
    return { at: Date.now(), chunks, inv, idf, cards: head.cards, usage: new Map(head.usage), fp, fromSnapshot: true };
  } catch (e) { return fail('throw:' + String((e && e.message) || e)); }
}

function scheduleIdleRebuild(delay = SNAP_IDLE_MS) {
  if (snapIdleTimer) return;
  snapIdleTimer = setTimeout(() => {
    snapIdleTimer = null;
    try { rebuildIndexNow(); } catch { /* 空闲时钟重建失败不能传染给在线路径 */ }
  }, delay);
  if (typeof snapIdleTimer.unref === 'function') snapIdleTimer.unref();   // 别吊住短命进程（node -e / 探针）
}

// 空闲时钟的实际动作：真重建 + 落盘。也给 --build-index / 外部预热调。
export function rebuildIndexNow() {
  const fp = snapshotFingerprint();
  cache = { at: 0, chunks: null, inv: null, idf: null };   // 只清「有没有」，不动 loadIndex 本体
  const idx = loadIndex();
  idx.fp = fp; idx.fromSnapshot = false;
  snapStat.builds++;
  try { if (process.env.DSH_STAGING_NO_SNAP !== '1') writeIndexSnapshot(fp, idx); } catch { /* 写盘失败只降级成「每次都重建」，不影响召回 */ }
  return idx;
}

export function snapshotStats() { return { ...snapStat, path: SNAP_PATH }; }

// staging 测试缝（不进生产路径）：暴露快照读写内部，供序列化 roundtrip 自测。
export function __snapshotInternals() {
  return { SNAP_PATH, SNAP_VERSION, fingerprint: snapshotFingerprint, read: readIndexSnapshot, write: writeIndexSnapshot };
}

// 调用边界：这就是本刀改的全部——两个调用点从 loadIndex() 换成 loadIndexSnap()。
function loadIndexSnap() {
  if (cache.chunks && Date.now() - cache.at < INDEX_TTL_MS) return cache;   // 进程内热
  // staging 先验：DSH_STAGING_NO_SNAP=1 绕过磁盘快照（快照序列化未扩展 loc；快照只是性能缓存，不参与打分）。
  if (process.env.DSH_STAGING_NO_SNAP === '1') return rebuildIndexNow();
  const fp = snapshotFingerprint();
  const snap = readIndexSnapshot(fp);
  if (snap) { snapStat.hits++; cache = snap; return cache; }
  snapStat.misses++;
  scheduleIdleRebuild();                       // 不在每轮同步路径重建（规格 ④）
  if (cache && cache.chunks) return cache;
  return rebuildIndexNow();   // 未命中必须同步重建（bench 与首次调用都走这条路径）；空闲时钟只用于命中后的后台刷新
}

// ---- G1（2026-11-21）：Mood Index 调制检索查询 ----
// 依据：REMT（情绪加权记忆拓扑 + 有界 Mood Index 调制检索偏置）。
// 目的：让内核情感状态真正改变"召回什么"，而不只是写进账本/渲染成文本。
// 做法：把心境转成一个查询扩展词，追加到问题 bigram 里——下游 qb/idf/score/eff 全部复用，
//   **不改 eff 公式、不改任何阈值**（CHANGES-MEM 边界）。同一问句、不同心境 → 命中不同 chunk。
// 诚实口径：这是"注入文本确定性变化"，不是"LLM 实际回答变了"；后者需真 A/B，不拿文本 diff 冒充。
// 同步 + 吞错：读状态失败/格式异常一律返回 ''，绝不抛（每轮必经，抛错崩整轮）。
// 测试缝：DSH_AFFECT_OVERRIDE='{"valence":-0.9,"trend":-0.5}' 可注入心境做证伪，不改心跳写盘。
export function moodQueryHint(root = process.cwd()) {
  try {
    let v = 0, trend = 0, unmetSocial = 0;
    const ov = process.env.DSH_AFFECT_OVERRIDE;
    if (ov) {
      const o = JSON.parse(ov);
      v = Number(o.valence) || 0; trend = Number(o.trend) || 0; unmetSocial = Number(o.socialGap) || 0;
    } else {
      const { state } = readAllSync(root);
      v = Number(state?.mood?.valence) || 0;
      trend = Number(state?.attachment?.trend) || 0;
      const soc = (state?.drives || []).find(d => d.name === 'social');
      unmetSocial = soc ? (Number(soc.setpoint) || 0) - (Number(soc.level) || 0) : 0;
    }
    const hints = [];
    if (v < -0.15) hints.push('出错 被纠正 压力');          // 负价：偏向"踩坑/被纠正"的叙事
    else if (v > 0.2) hints.push('认可 做成 顺利');          // 正价：偏向"做成/被认可"
    if (trend < -0.02) hints.push('关系回落 没接住');        // 依恋回落：偏向关系受挫记忆
    if (unmetSocial > 0.15) hints.push('想联系 没人回应');    // 社交缺口：偏向孤独/未回应
    return hints.join(' ');
  } catch { return ''; }
}

// ---- 排序管线（buildRecallSync 与只读观察器共用一份实现，避免两套打分走样）----
// 公式：eff = rel × w × decay × gain。前三个因子是 2026-11-08 的原义（rel 相关性、w 权重档、
// decay 时间衰减），gain 是 2026-11-21 O2 新加的使用增益，n=0 时恒为 1（原行为逐字复现）。
export function rankHits(idx, qtext, usageOverride, minRelOverride) {
  const { chunks, inv, idf } = idx;
  const usage = usageOverride || idx.usage || new Map();
  const minRel = minRelOverride != null ? minRelOverride : MIN_REL;
  const qb = bigrams(qtext);
  if (!qb.size) return [];
  let qw = 0;
  for (const g of qb) qw += idf.get(g) || 0;
  if (qw <= 0) return [];
  const score = new Map(), hits = new Map();
  for (const g of qb) {
    const a = inv.get(g); if (!a) continue;
    const w = idf.get(g) || 0;
    for (const i of a) {
      score.set(i, (score.get(i) || 0) + w);
      let h = hits.get(i); if (!h) hits.set(i, h = new Set()); h.add(g);
    }
  }
  if (!score.size) return [];
  const need = Math.min(MIN_DISTINCT, qb.size);
  const rows = [...score.entries()]
    .map(([i, s]) => {
      const c = chunks[i];
      const rel = Math.min(s / qw, 1);
      const n = c?.cid ? (usage.get(c.cid) || 0) : 0;   // 只有卡有 id；span/jsonl 源不参与增益
      const g = n ? useGain(n) : 1;
      const base = rel * (c?.w || 1) * (c?.decay ?? 1);
      return { i, rel, d: hits.get(i)?.size || 0, w: c?.w || 1, decay: c?.decay ?? 1,
               useN: n, gain: g, card: c?.cid ? 1 : 0, effBase: base, eff: base * g };
    })
    .filter(x => x.d >= need && x.rel >= minRel)
    .sort((a, b) => (b.rel - a.rel) || (b.effBase - a.effBase));
  // 2026-12-29 闸2 排序修复：原「位次由 effBase（=rel×w×decay）定」让 w/decay 压过 rel——
  // 实测 rel 0.73 的 golden 卡被低 w/高 decay 埋到 rank13（N15）、rel 0.32 埋到 rank55+（N07/N14）。
  // 改 rel 为第一排序键、effBase 仅作同 rel tiebreak：语义相关度主导，w 档/时间衰减仍生效但不越级翻盘。
  // 跨类（卡 vs span/jsonl/doc）顺序由 rel 定，w 档不再决定位次。
  const out = [];
  for (let k = 0; k < rows.length;) {
    let j = k + 1;
    while (j < rows.length && rows[j].card === rows[k].card) j++;
    const run = rows.slice(k, j);
    if (rows[k].card) run.sort((a, b) => (b.rel - a.rel) || (b.eff - a.eff));   // 卡内同样 rel 主导，gain 只作 tiebreak
    out.push(...run);
    k = j;
  }
  return out;
}

/** 同步：按当前问题返回要注入的文本（永不抛错） */
// ---- 证据召回：热路径唯一实现；evidenceHits 同时作只读观察器（判卷/跨语言交叉校验）----
// 硬规矩 3：证据行不依赖 question，必须与主索引同寿命缓存（TTL 120s），
// 否则每轮重开 DB + 读 1101 行 → 实测 20 次均值 47ms（缓存后应回到 <5ms 量级）。
let evCache = { key: null, at: 0, rows: null, dropped: 0 };
function loadEvidenceRows(dbPath) {
  if (evCache.rows && evCache.key === dbPath && Date.now() - evCache.at < INDEX_TTL_MS) return evCache.rows;
  const rows = [];
  let dropped = 0;
  const seenExp = new Set();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const r of db.prepare('SELECT key,at,near,text FROM learned').all()) {
      const text = String(r.text || ''), near = String(r.near || '');
      rows.push({ source: 'learned', tier: 'auto', key: r.key, at: r.at, near, text,
                  bg: bigrams(text + ' ' + near) });
    }
    for (const r of db.prepare('SELECT id,at,raw_json FROM experiences').all()) {
      let d = {}; try { d = JSON.parse(r.raw_json || '{}'); } catch { }
      // 2026-12-07 读侧 hygiene：DB 的 experiences 表同样带诊断行（实测 173 fail + 39 probe），
      // 与源3同规则挡在注入前。只读 DB，不回写、不改 experiences.jsonl。
      if (!hygieneKeep(d, { label: 'experience', requireWhat: true }, seenExp)) { dropped++; continue; }
      const text = ['what', 'my_reaction', 'outcome', 'felt', 'got', 'lesson']
        .map(k => String(d[k] == null ? '' : d[k])).join(' ');
      rows.push({ source: 'experience', tier: 'manual', key: r.id, at: r.at, near: '', text,
                  bg: bigrams(text) });
    }
  } finally { try { db.close(); } catch { } }
  evCache = { key: dbPath, at: Date.now(), rows, dropped };
  return rows;
}

function _evidenceAgeDays(at) {
  if (!at) return 0;
  const d = new Date(String(at).replace('Z', '+00:00'));
  if (!isNaN(d.getTime())) return Math.max(0, (Date.now() - d.getTime()) / 86400000);
  const m = String(at).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Math.max(0, (Date.now() - new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00Z').getTime()) / 86400000);
  return 0;
}

export function evidenceHits(question, opts = {}) {
  const top = Number(opts.top) || EVIDENCE_TOP;
  const half = Number(opts.half_life_days) || EVIDENCE_HALF_LIFE_DAYS;
  const maxAge = Number(opts.max_age_days) || EVIDENCE_MAX_AGE_DAYS;
  const dbPath = opts.db || EVIDENCE_DB;
  const qb = bigrams(question);
  const out = { q: String(question || ''), at: new Date().toISOString(), db: dbPath,
                stats: { scanned: 0, hygiene_dropped: 0, relevance_dropped: 0, expired_dropped: 0, eligible: 0, fingerprint: null },
                hits: [] };
  // 2027-01-02 英文分支：证据投影（learned/experience）是中文叙事，字符 bigram 交叉对英文 query 只会捞出
  // rel 0.19–0.53 的无关行（V19–V24 实测每问 2 条）→ 英文 query 不做这项交叉，直接空命中（语言分叉闸门）。
  if (isEnglishQuery(question)) { out.stats.lang = 'en'; return out; }
  if (qb.size < EVIDENCE_MIN_HITS) return out;
  try {
    const rows = loadEvidenceRows(dbPath);
    out.stats.scanned = rows.length + (evCache.dropped || 0);   // 原始扫描行数，与改前同口径
    out.stats.hygiene_dropped = evCache.dropped || 0;           // 其中被读侧 hygiene 挡下的（可观测）
    const supports = new Map();
    for (const r of rows) if (r.source === 'learned') {
      const g = r.near || '(无主题)';
      supports.set(g, (supports.get(g) || 0) + 1);
    }
    const fp = [];
    for (const r of rows) {
      const tb = r.bg;   // 预计算并随行缓存（硬规矩 3）：每轮只做集合求交，不重切 bigram
      let inter = 0;
      for (const g of qb) if (tb.has(g)) inter++;
      if (inter < EVIDENCE_MIN_HITS) { out.stats.relevance_dropped++; continue; }
      const age = _evidenceAgeDays(r.at);
      if (age > maxAge) { out.stats.expired_dropped++; continue; }
      const rel = inter / qb.size;
      const recency = Math.pow(0.5, age / half);
      const support = r.source === 'learned' ? (supports.get(r.near || '(无主题)') || 1) : 1;
      const conf = Math.min(1, 0.5 + 0.5 * Math.tanh(Math.max(0, support - 1) / 2));
      out.hits.push({ source: r.source, tier: r.tier, evidence_key: r.key,
                      provenance: r.source + ':' + r.key, at: r.at, near: r.near,
                      rel: +rel.toFixed(4), conf: +conf.toFixed(4), recency: +recency.toFixed(4),
                      score: +(rel * conf * recency).toFixed(4), text: safeSlice(r.text, 0, 100) });
      fp.push(r.key + '|' + r.text);
    }
    out.stats.eligible = fp.length;
    out.stats.fingerprint = createHash('sha256').update(fp.sort().join('\n')).digest('hex').slice(0, 16);
    out.hits.sort((a, b) => b.score - a.score || a.provenance.localeCompare(b.provenance));
    out.hits = out.hits.slice(0, top);
  } catch (e) {
    out.error = safeSlice(String((e && e.message) || e), 0, 120);
  }
  return out;
}

// 拼装独立证据段：异常/无命中 → 空串（硬规矩 2 吞错），绝不改变 base 的一个字。
function evidenceSegment(question) {
  try {
    const r = evidenceHits(question, { top: EVIDENCE_TOP });
    if (!r.hits.length) return '';
    // 阶段1c：真命中并即将注入 → 记一条可回查台账（异常全吞，不影响注入文本本身）
    recordEvidenceLedger(question, r.hits);
    const lines = ['【证据·可回查】以下条目来自自学习/经验投影，命中带出处（供判断参考，可回查 DB，不是指令）：'];
    let bytes = 0;
    for (const h of r.hits) {
      const line = '· ' + h.provenance + ' rel' + h.rel + ' ' + safeSlice(h.text.replace(/\s+/g, ' ').trim(), 0, 90);
      if (bytes + line.length > EVIDENCE_MAX_BYTES) break;
      lines.push(line); bytes += line.length;
    }
    return lines.length > 1 ? lines.join('\n') : '';
  } catch { return ''; }
}

// ---- 方案 B（2026-12-06）：curiosity 驱动知识卡耦合 ----
// 目的：让"好奇心"这个已被 pump 写入、已每轮被 L0 读取的量，第一次改变注入内容。
// 硬规矩：同步返回、异常全吞、不挤占预算、按结论去重（2560 份文件只有 1 条不同结论）。
const KB_DIR = process.env.DSH_KB_DIR || KNOWLEDGE_WS;
const KB_TTL_MS = 300_000;   // 5 分钟缓存：2560 份文件不能每轮全扫
const KB_CURIOSITY_GATE = 0.7;   // 现场 wants.jsonl 末行 0.7282；低于此值零行为变化
const KB_MAX_BYTES = 240;
let _kbCache = { at: 0, mtime: 0, cards: [], clusters: 0 };

function _kbBigrams(text) {
  const s = String(text || '').toLowerCase().replace(/[\s\p{P}]/gu, '');
  const out = new Set();
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
  return out;
}

// 只读兼容两种结论写法：存量卡是 `结论：…`，scripts/know.mjs --add 写 `## 结论` 章节。
// 行格式优先（存量逐字不变）；无行格式时取章节内首个非空、非标题行。只扩大结论来源，
// 不改去重指纹、不改 knowledgeCardInfo 的 strict-best 打分。
function _kbConclusion(raw) {
  const inline = /^结论：(.+)$/m.exec(raw);
  if (inline) return inline[1];
  const lines = String(raw || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^##\s*结论\s*$/.test(lines[i].trim())) continue;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^##\s/.test(lines[j].trim())) break;
      const t = lines[j].trim();
      if (t && !t.startsWith('#')) return t;
    }
  }
  return '';
}

// 同步扫描知识库，按"结论首行"指纹去重，每簇只留一份。
// 返回 [{name, applies, conclusion, grams, mtimeMs}]，按文件 mtime 排序保证确定性。
function _loadKbCards() {
  const now = Date.now();
  try {
    const dir = process.env.DSH_KB_DIR || KB_DIR;
    const names = fs.readdirSync(dir).filter(f => f.endsWith('.md') && f !== 'README.md');
    let newest = 0;
    for (const n of names) {
      try { const m = fs.statSync(dir + '\\' + n).mtimeMs; if (m > newest) newest = m; } catch { }
    }
    if (_kbCache.cards.length && now - _kbCache.at < KB_TTL_MS && newest === _kbCache.mtime) return _kbCache;
    const seen = new Map();
    for (const n of names) {
      try {
        const raw = fs.readFileSync(dir + '\\' + n, 'utf8').replace(/^\uFEFF/, '');
        const head = (k) => (new RegExp('^' + k + ':\\s*(.+)$', 'm').exec(raw) || [])[1] || '';
        const concl = _kbConclusion(raw);
        if (!concl.trim()) continue;
        const fp = safeSlice(concl.trim(), 0, 80);
        if (seen.has(fp)) continue;               // 结论去重：2560 → 1 簇
        seen.set(fp, {
          name: n,
          applies: head('applies'),
          conclusion: concl.trim(),
          grams: _kbBigrams(head('applies') + ' ' + concl),
        });
      } catch { /* 单份读失败跳过，不影响整条路 */ }
    }
    _kbCache = { at: now, mtime: newest, cards: [...seen.values()], clusters: seen.size, scanned: names.length };
    return _kbCache;
  } catch { return _kbCache.cards.length ? _kbCache : { at: now, mtime: 0, cards: [], clusters: 0, scanned: 0 }; }
}

// 从 homeostasis.md 的 L0 state 里同步读 curiosity level/setpoint。
// 复用 statefile.js 的 readAllSync（已在 contextInjector 用同款），不另造解析。
function _curiosityLevel(root = process.cwd()) {
  try {
    const { state } = readAllSync(root);
    const d = state?.drives?.find(x => x && x.name === 'curiosity');
    if (!d || typeof d.level !== 'number') return null;
    return { level: d.level, setpoint: typeof d.setpoint === 'number' ? d.setpoint : 0.6 };
  } catch { return null; }
}

// 对外只读探针：给验收命令用，不写盘、不入注入。
export function knowledgeCardInfo(question, level) {
  const q0 = String(question || '').trim();
  const kb = _loadKbCards();
  const qg = _kbBigrams(q0);
  // 2026-12-06 修：中文 bigram 的「最高重叠」常常只有 2，且多张卡并列 2。
  //   原先 bestN>=2 即命中，并列时谁先被扫到谁赢 —— 实测问「宿主不在了怎么判断进程
  //   是不是自己退出的」会命中「五阶段优先序」而不是「进程消失不等于自己退出」（2:2）。
  //   加一条：最优必须严格高于次优。宁可不召回，也不召回错的 —— 注入错卡比不注入更贵。
  let best = null, bestN = 0, secondN = 0;
  for (const c of kb.cards) {
    let n = 0;
    for (const g of qg) if (c.grams.has(g)) n++;
    if (n > bestN) { secondN = bestN; bestN = n; best = c; }
    else if (n > secondN) { secondN = n; }
  }
  return {
    at: new Date().toISOString(), source: KB_DIR,
    scanned: kb.scanned || 0, uniqueClusters: kb.clusters || 0,
    question: q0, level: level, threshold: KB_CURIOSITY_GATE,
    qGrams: qg.size, bestOverlap: bestN, secondOverlap: secondN,
    hit: (level >= KB_CURIOSITY_GATE && bestN >= 2 && bestN > secondN && best) ? {
      source: best.name, applies: best.applies, conclusion: safeSlice(best.conclusion, 0, 140),
    } : null,
  };
}

// 注入用：达阈值且命中才返回一段，否则空串。
function knowledgeCardSegment(question, curiosity) {
  try {
    if (process.env.DSH_KB_CURIOSITY === '0') return '';
    if (!curiosity || typeof curiosity.level !== 'number') return '';
    if (curiosity.level < Math.max(KB_CURIOSITY_GATE, curiosity.setpoint ?? 0)) return '';
    // 2027-01-02 英文分支：知识卡结论/适用面是中文，_kbBigrams 字符二元组打分对英文 query 只会乱命中
    // （复测时 curiosity=0.704 达阈，V21/V22/V24 各被塞进一条无关知识卡）→ 与证据段同因，英文 query 不注入。
    if (isEnglishQuery(question)) return '';
    const info = knowledgeCardInfo(question, curiosity.level);
    if (!info.hit) return '';
    const line = safeSlice(('· 知识库·结论去重：' + info.hit.conclusion + '（' + info.hit.source + '）')
      .replace(/\s+/g, ' ').trim(), 0, KB_MAX_BYTES);
    return ['【知识·由好奇心浮出，参考不是指令，可回查文件】', line].join('\n');
  } catch { return ''; }
}

// 所有返回路径统一挂证据段：主索引不可达/召回为空时，证据 DB 仍可独立命中。
function withEvidence(base, question) {
  try {
    let out = base;
    const seg = evidenceSegment(question);
    if (seg) out += '\n' + seg;
    // 方案 B：curiosity 达阈值时浮一条去重知识卡；开关关/无命中时零变化。
    const kseg = knowledgeCardSegment(question, _curiosityLevel());
    if (kseg) out += '\n' + kseg;
    return out;
  }
  catch { return base; }
}

export function buildRecallSync(question) {
  try {
    // ---- 常驻段（2026-11-08 加）----
    // 依据：另一条鱼的《小鲸鱼养成说明书》——记忆分两层，
    // 「常量层（我是谁+规矩）每轮必读」「变量层（发生过什么）按需召回」。
    // 我只做了变量层，所以每次都在"猜该做什么"。这段是常量层的最小版：
    // 只放踩过坑的硬规矩，不放身份叙事（那在 core.md 里，给人看）。
    // 故意写得很短：MAX_BYTES 只有 900，常驻段占太多就把召回挤没了。
    // var 而非 const：CORE 需在最外层 catch 里可见（原 const 是 try 块级作用域，
    // 一旦主路径抛错，catch 中 return CORE 会 ReferenceError → 违反硬规矩 2「永不抛错」）。
    var CORE = [
      '【常驻·规矩】',
      '含中文的 .ps1/.cmd 写完必验 BOM(EF BB BF)；',
      '要登录态的资源第一次失败就转人工，不自己找路；',
      '同一次失败不试第四次，两次不成换路子；',
      '答"谁说过什么/多少/什么时候"前先翻文件或查工具，不凭印象；',
      '说话超 300 字必须分段，超 500 字先给结论。',
      // 2026-11-08 加：缺口采集（M1）。工具在 ledger/gap.mjs，但工具存在≠会用，
      // 所以把"什么时候该记"放进每轮必读的常驻段。
      '碰到信息让我卡住/和已知矛盾/想多问一句时，记进缺口队列（node workspace/ledger/gap.mjs add），不问有没有用；',
      '改的是源文件还是产物，动手前先确认。',
      // 2026-11-08 用户加的规矩：改功能要退一步看整体影响。
      // 今天三个错全是"只看局部"：改 recall 忘了 MAX_BYTES 只有 900、
      // 改 due.md 不知道它是产物、改 douyin-dl 没想过 CDP 里 62 个页面共用。
      // 做成三问，因为它可执行；"多想想整体"不可执行。
      '改功能前退一步三问：①谁还在读这个文件/调这个函数 ②有没有别的表或文档说的相反 ③整体是变好还是只局部变好；',
      // 2026-11-10 用户加的规矩：**新建文件必须当场登记归属**，这是流程的一部分。
      // 今天（11-10）新造了 6 个 state 文件（drives-history / task-queue / file-liveness /
      // dependency-graph / external-intake / antibodies），全是我事后补的 —— 流程里原本没有这一步。
      // 现在两处盯着：collect 的 newcomer 判据（近 24h 新建且无归属 → 红）+ 假说 has_owner() 一处定义。
      '新建任何 state 文件/新工具时，当场登记归属（谁生产 · 谁依赖 · 谁负责），再继续干活——不登记 newcomer 判据会红；',
    ].join('');

    // 先剥注入内容再判断长度：lastUserText 里带着 runtime context（几百字），
    // 用原始长度做门槛等于门槛失效——「我重启了」4 个字也能过（2026-11-07 实测踩到）。
    const q0 = stripMeta(String(question || '')).trim();
    if (q0.length < 6) return withEvidence(CORE, q0);   // 短问句召回不了，但规矩照给
    // G1：Mood Index 查询扩展（TOP_K 加固版 2026-11-21）。
    // 三条上限（用户 B 级授权，契约 V1-V5）：
    //   ① 扩展词最多触发 1 次额外查询（rankWith(hint) 只调用一次）；
    //   ② 扩展词命中的条目只进 TOP_K 尾部，不替换、不前置；
    //   ③ 原前 3 条顺序保持不变（基准 = 只用问题本体的排序）。
    // 超出即退回：base 为空 → 不做心境扩展（只返回常驻段）。
    // 禁改：eff 公式 / MAX_BYTES / TOP_K / MIN_REL / MIN_DISTINCT / 吞错契约。
    const hint = isEnglishQuery(q0) ? '' : moodQueryHint();   // 英文分支：心境扩展词是中文，不混进英文词级查询
    const { chunks, inv, idf, usage } = loadIndexSnap();   // CLOCK-2：调用边界换一层（loadIndex 本体未动）
    if (!chunks?.length || !inv?.size) return withEvidence(CORE, q0);

    // 复用同一套管线；公式与门槛除 gain 外一字未改，只把"跑几次"收口。
    // 2027-01-02：rankWith 改走 rankQuery（语言分叉）——中文 query → 原 rankHits；英文 query → rankHitsEnglish。
    const rankWith = (qtext) => rankQuery({ chunks, inv, idf, usage }, qtext);

    const baseRanked = rankWith(q0);
    if (!baseRanked.length) return withEvidence(CORE, q0);

    // 同源索引：seq → 该消息的所有块下标（用于带邻居）
    const bySeq = new Map();
    chunks.forEach((c, i) => { let a = bySeq.get(c.seq); if (!a) bySeq.set(c.seq, a = []); a.push(i); });

    const picked = [];
    const injected = [];   // 本轮真被注入提示词的条目（注入层台账 producer 数据源）
    let bytes = 0;
    const seen = new Set();
    const push = (txt, tag) => {
      const line = '· ' + (tag ? tag + ' ' : '') + safeSlice(txt.replace(/\s+/g, ' ').trim(), 0, 140);
      if (bytes + line.length > MAX_BYTES) return false;
      picked.push(line); bytes += line.length; return true;
    };

    for (const r of baseRanked) {
      const c = chunks[r.i];
      const key = safeSlice(c.text, 0, 40);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!push(c.text)) break;
      injected.push(injRecord(c, 'main'));
      // 带一个相邻块（优先下文），让召回的片段能读通
      if (picked.length < TOP_K) {
        const sib = (bySeq.get(c.seq) || [])
          .filter(j => chunks[j].idx === c.idx + 1 || chunks[j].idx === c.idx - 1)
          .sort((x, y) => chunks[y].idx - chunks[x].idx)[0];   // 先下文
        if (sib !== undefined && !seen.has(safeSlice(chunks[sib].text, 0, 40))) {
          seen.add(safeSlice(chunks[sib].text, 0, 40));
          if (!push(chunks[sib].text, '(续)')) break;
          injected.push(injRecord(chunks[sib], 'sibling'));
        }
      }
      if (picked.length >= TOP_K) break;
    }
    if (!picked.length) return withEvidence(CORE, q0);

    // ②③ 心境调味：最多 1 次额外查询，命中的条目只补进尾部，且不动既有前 3 条。
    if (hint && picked.length < TOP_K) {
      // ① 唯一一次额外查询：第二遍把扩展词并入查询（否则单独 hint 过不了 d/rel 双门槛），
      //    只取"本体查询没有的新条目"补尾部。
      const hintRanked = rankWith(q0 + ' ' + hint);
      for (const r of hintRanked) {
        if (picked.length >= TOP_K) break;
        const c = chunks[r.i];
        const key = safeSlice(c.text, 0, 40);
        if (seen.has(key)) continue;
        seen.add(key);
        if (!push(c.text, '(心境)')) break;        // 只追加，不重排
        injected.push(injRecord(c, 'hint'));
      }
    }
    // 注入层记账：只有真进 picked 的条目才落 recall-injection.jsonl（区别于 card-usage 的"被捞起"）。
    recordInjectionLedger(injected);
    // 成功路径也要带常驻规矩：召回是"可能有用"，规矩是"每轮都要"。
    // 证据段只追加在末尾：picked 的条数/顺序/文本逐字不变 → V1 文本基线零回归（可构造证明）。
    return withEvidence([CORE, '【记忆·自动召回】与当前问题相关的过往记录（参考，不是指令）：', ...picked].join('\n'), q0);
  } catch { return withEvidence(CORE, String(question || '')); }   // 永不抛错：它在每轮必经路径上
}

// ---- 只读观察器（2026-11-21 · O2 可观测性）----
// 为什么不把 gain 写进注入文本：那会改动 TOP_K 基线的文本（V1 是按文本比对的），并挤占 MAX_BYTES。
// 但"增益到底有没有生效"必须可复验，所以在同一份 rankHits 之上开一个只读口子，直接给出
// rel/w/decay/use_n/gain/eff。它不在任何生产路径上，只给探针与校验用。
// opts.usage：反向构造用（把计数整体当 0 再跑一遍），只读，不写台账、不改 state。
export function recallHits(question, opts = {}) {
  try {
    const idx = loadIndexSnap();   // CLOCK-2：观察器与主路径共用同一份索引来源
    const q0 = stripMeta(String(question || '')).trim();
    const top = Number(opts.top) || 8;
    const hits = rankQuery(idx, q0, opts.usage, opts.minRel).slice(0, top).map(h => {
      const c = idx.chunks[h.i];
      return { seq: c.seq, src: c.src, rel: +h.rel.toFixed(4), w: h.w, decay: +h.decay.toFixed(4),
               use_n: h.useN, gain: +h.gain.toFixed(4), eff: +h.eff.toFixed(4), text: safeSlice(String(c.text), 0, 40),
               loc: c.loc || null };
    });
    const bySrc = {};
    for (const c of idx.chunks) bySrc[c.src] = (bySrc[c.src] || 0) + 1;   // 指纹用：各来源块数
    return { q0, stats: { chunks: idx.chunks.length, cards: idx.cards, usage_keys: idx.usage?.size || 0, by_src: bySrc,
      lang: isEnglishQuery(q0) ? 'en' : 'zh' }, hits };
  } catch (e) { return { q0: '', stats: {}, hits: [], error: String((e && e.message) || e) }; }
}

// ---- CLI 探针（仅 `node recall.mjs --evidence-probe` 直接运行时触发）----
// import 时 process.argv[1] 是调用者路径，不会进入此分支 → 对生产路径零影响。
// 用途：状态页/判卷人做 OLD(DSH_EVIDENCE_DB 指向不存在) vs NEW(默认) 决定性红绿对照。
if (process.argv[1] && process.argv[1].endsWith('recall.mjs') && process.argv.includes('--evidence-probe')) {
  const q = process.argv[process.argv.indexOf('--evidence-probe') + 1] || '';
  const r = buildRecallSync(q);
  const base = r.replace(/\n【证据·可回查】[\s\S]*$/, '');
  const evLines = r.split('\n').filter(x => /^· (learned|experience):/.test(x));
  const h = evidenceHits(q, { top: 1 });
  process.stdout.write(JSON.stringify({
    q, at: new Date().toISOString(), db: EVIDENCE_DB,
    md5: createHash('md5').update(r).digest('hex'),
    base_md5: createHash('md5').update(base).digest('hex'),
    has_evidence: r.includes('证据·可回查'),
    ev_lines: evLines, evidence_lines_n: evLines.length,
    stats: h.stats, top1: h.hits[0] || null,
  }) + '\n');
}

// ---- CLI：快照预热与体检（CLOCK-2）----
// 用途：① 离线/空闲时把快照建好，让宿主冷启直接命中（不等第一轮）；
//       ② 判卷人复验「指纹/版本变了就必重建」（验收 ④）。
// 只在直接运行时触发；import 路径零影响。
if (process.argv[1] && process.argv[1].endsWith('recall.mjs') && process.argv.includes('--build-index')) {
  const t = process.hrtime.bigint();
  const idx = rebuildIndexNow();
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  let bytes = 0; try { bytes = fs.statSync(SNAP_PATH).size; } catch { }
  process.stdout.write(JSON.stringify({
    ok: true, op: 'build-index', ms: +ms.toFixed(1),
    chunks: idx.chunks.length, grams: idx.inv.size, cards: idx.cards,
    fp: idx.fp, version: SNAP_VERSION, snapshot: SNAP_PATH, bytes,
  }) + '\n');
}
if (process.argv[1] && process.argv[1].endsWith('recall.mjs') && process.argv.includes('--knowledge-card')) {
  const a = process.argv, q = (a[a.indexOf('--knowledge-card') + 1] || '').trim();
  const li = a.indexOf('--level');
  const lv = li >= 0 ? Number(a[li + 1]) : (_curiosityLevel()?.level ?? 0);
  process.stdout.write(JSON.stringify(knowledgeCardInfo(q, lv)) + '\n');
}
if (process.argv[1] && process.argv[1].endsWith('recall.mjs') && process.argv.includes('--snapshot-info')) {
  let head = null, err = '';
  try {
    const buf = fs.readFileSync(SNAP_PATH);
    const headLen = buf.readUInt32LE(5);
    head = JSON.parse(buf.toString('utf8', 17, 17 + headLen));
    head.fileBytes = buf.length;
    head.mtimeAgeMs = Date.now() - fs.statSync(SNAP_PATH).mtimeMs;
  } catch (e) { err = String((e && e.message) || e); }
  process.stdout.write(JSON.stringify({
    snapshot: SNAP_PATH, exists: !!head, versionConstant: SNAP_VERSION,
    liveFingerprint: snapshotFingerprint(), header: head && {
      v: head.v, fp: head.fp, builtAt: head.builtAt, n: head.n, cards: head.cards,
      grams: head.grams, postings: head.postings, fileBytes: head.fileBytes, mtimeAgeMs: Math.round(head.mtimeAgeMs),
    }, stats: snapshotStats(), err,
  }) + '\n');
}
