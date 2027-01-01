// review/review.mjs —— 多客户端评审编排：分发 → 收集 → 交叉对质 → 落盘
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, STATE_DIR, ensureDir, writeJson, writeText, stamp, nowISO, log, warn, readJson, stripUiNoise, stripSuggestionTail } from '../lib/util.mjs';
import { resolveClients } from '../lib/registry.mjs';
import { buildReviewPrompt, buildCrossPrompt, buildSummaryPrompt, LENSES } from './prompts.mjs';

const RUNS_DIR = path.join(STATE_DIR, 'runs');

/** 挑出能评审的客户端，按 apps 参数过滤（保持 order 顺序） */
export async function pickReviewers(apps = null) {
  const list = await resolveClients({ withStatus: false });
  const usable = list.filter(c => c.capabilities?.review !== false);
  if (!apps || !apps.length) {
    // 默认：所有 ready 的免费客户端（计费的 claude 不自动进场）
    const withStatus = await resolveClients({ withStatus: true });
    return withStatus
      .filter(c => c.capabilities?.review !== false)
      .filter(c => !c.capabilities?.metered)
      .filter(c => c.state?.ready)
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }
  const want = new Set(apps);
  return usable.filter(c => want.has(c.id)).sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

function oneLine(s = '', n = 120) {
  return String(s).replace(/\s+/g, ' ').trim().slice(0, n);
}

// 零宽字符（U+200B~200D / FEFF）在 DOM 里常见，不是空白，trim 去不掉，会让行指纹失配
const ZW = /[\u200B-\u200D\uFEFF]/g;
const norm = (s = '') => String(s).replace(ZW, '').replace(/\s+/g, ' ').trim();

const SEP_LINE = /^===.*===$/;
const BLOCK_SEP = /^---/;
const FORMAT_HEAD = /^输出格式/;
/** 【被评审的自述】这类结构标题：属于模板，不属于答案 */
const HEADER_LINE = /^【[^】]{1,24}】$/;

/**
 * 列表前缀（`1. ` / `- ` / `①` 之类）。
 *
 * 为什么要剥：豆包这类客户端回显提示词时，会**丢掉有序列表的编号**
 * （20261104-073920 实测：prompt 写 `1. 只按材料本身判断…`，回显回来是
 * `只按材料本身判断…`，其余字字相同）——整行指纹因此失配，6 条规则行全留下来冒充答案。
 * 反向也成立：WorkBuddy 会把 `- ` 渲染成 `1. `。所以匹配时两边都剥前缀再比。
 */
const LIST_PREFIX = /^(?:[-*•·]|\d{1,2}[.)、]|[（(]\d{1,2}[）)])\s*/;
const stripListPrefix = (s = '') => String(s).replace(LIST_PREFIX, '');

/** 格式骨架尾巴：`…只写正文。问题：` 这种把模板标题粘在答案句尾的残留 */
const SKELETON_WORD = '(?:结论|问题|做得好的|只能改一处|输出格式)';
const SKELETON_TAIL = new RegExp(
  `(?:\\s*${SKELETON_WORD}\\s*[:：]\\s*)+(?:<[^>]{1,40}>)?\\s*$`,
);

/**
 * buildEchoIndex —— 把提示词拆成「指令区」与「材料区」，各建一份指纹。
 *
 * 为什么要分区：材料区里是**被评审的正文**，评审员会引用原文当证据；
 * 若整段按行删，会把带引号的证据一起吃掉。所以：
 *   · 指令区（head + 每处「输出格式」块）→ 逐行整行丢 + 行内片段剔除
 *   · 材料区 → 只丢结构行（=== 分隔线、【标题】、≥40 字整行）
 *
 * 实测两处回显（2026-11-04 review.md）：
 *   豆包回显 COMMON_RULES 的 6 条 + FORMAT 前 4 行；
 *   WorkBuddy 把规则、格式模板、材料分隔线整段回显，答案挤在最后。
 * 旧实现在「行 <30 字」时不建指纹，正好漏掉这些短规则行。
 */
function buildEchoIndex(prompt = '') {
  const lines = String(prompt || '').split(/\r?\n/);
  let headEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (SEP_LINE.test(t) || BLOCK_SEP.test(t)) { headEnd = i; break; }
  }
  // 「输出格式」块可能出现在材料之后（交叉对质 / 汇总提示），单独捞出来算指令
  const formatBlocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!FORMAT_HEAD.test(lines[i].trim())) continue;
    for (let j = i; j < lines.length && !SEP_LINE.test(lines[j].trim()); j++) formatBlocks.push(lines[j]);
  }
  // Markdown 结构行（## 标题 / - 列表）是**要求模型照抄的骨架**，不能当回显删，
  // 否则模型输出的「## 共识问题」这类标题会被连骨架一起吃掉。
  const headAll = [...lines.slice(0, headEnd), ...formatBlocks].map(norm).filter(Boolean);
  const instr = headAll.filter(l => !l.startsWith('#') && !l.startsWith('- '));
  const material = lines.slice(headEnd).map(norm).filter(Boolean);
  return {
    instrSet: new Set(instr),
    /**
     * 去列表前缀后的指令指纹（豆包回显会吃掉 `1. ` 编号）。
     * 门槛 8 字：`问题：`／`规则：` 这类短骨架交给整行匹配与骨架尾巴，不做宽松比对，
     * 否则答案里随便一句「问题：xxx」都被当回显删掉。
     */
    instrLoose: new Set(
      headAll.map(stripListPrefix).filter(l => l.length >= 8 && !l.startsWith('#')),
    ),
    // 长度 ≥12 的指令行才做「行内片段剔除」；短句（问题：/规则：）只做整行匹配
    frags: instr.filter(l => l.length >= 12).sort((a, b) => b.length - a.length),
    fragsLoose: headAll
      .map(stripListPrefix)
      .filter(l => l.length >= 12 && !l.startsWith('#'))
      .sort((a, b) => b.length - a.length),
    materialSet: new Set(material),
  };
}

/** 把一行里混进来的指令片段剔掉（客户端常把整段提示词挤成一行，答案接在后面） */
function scrubFragments(line, frags) {
  let s = line;
  for (let guard = 0; guard < 40; guard++) {
    const n = norm(s);
    if (!n) return '';
    const hit = frags.find(f => n.includes(f));
    if (!hit) break;
    const at = n.indexOf(hit);
    s = n.slice(0, at) + n.slice(at + hit.length);
  }
  return s;
}

/**
 * stripEcho —— 去掉回复里混进来的「提示词回显」与重复段落。
 *
 * 为什么需要：WorkBuddy / 网页版这类客户端会把**用户发出的整段提示词**当成一条
 * 消息渲染在同一个消息容器里。读增量时若基线没踩准，就会把提示词正文一起当成
 * 答案读回来（实测 1788 字里有一半是提示词本身）。
 */
/** 材料回显块：`=== 待评审材料 开始 === … === 待评审材料 结束 ===`（label 可变，故用泛化标记） */
const MATERIAL_BLOCK = /={3,}\s*[^\n=]{0,24}?开始\s*={3,}[\s\S]*?={3,}\s*[^\n=]{0,24}?结束\s*={3,}/g;
/**
 * 模板骨架行：`【问题】… 【证据】"…" 【影响】高 / 中 / 低`、`只能改一处：< … >`。
 * 逐**行**判（不整段判）—— 骨架行常和真正的答案挤在同一段里，整段丢会误伤正文。
 * ⚠️ 判定要「够窄」：真答案也以 `【影响】高` 结尾，所以只有 `高 / 中 / 低` 三档并列才算骨架。
 */
function isSkeletonLine(raw = '') {
  const t = String(raw).trim();
  if (!t) return false;
  if (/^【问题】\s*…/.test(t)) return true;                                  // 模板：问题占位
  if (/^【证据】\s*["“]?…/.test(t)) return true;                              // 模板：证据占位
  if (/^【影响】\s*高\s*\/\s*中\s*\/\s*低$/.test(t)) return true;              // 模板：影响三档
  if (/^(?:只能改一处|做得好的)[:：]\s*(?:<[^>]*>|…)?$/.test(t)) return true;  // 模板：小结占位
  if (/^<[^>\n]{1,24}>$/.test(t)) return true;                               // 纯占位符行
  return false;
}

/**
 * stripMaterialBlock —— 按标记整段切掉「材料回显」，再逐行切掉模板骨架。
 * 实测（豆包 2026-11-04 07:47）：989 字里前 700 字都是「模板骨架 + 材料原文」的整段回显，
 * 逐行比对拦不住（材料正文里的短行按规则是要保留的），所以标记级切更可靠；
 * 骨架行逐行切，避免把紧跟着的「结论：…」一起丢掉。
 */
export function stripMaterialBlock(text = '') {
  const lines = String(text || '').replace(MATERIAL_BLOCK, '').split(/\r?\n/);
  while (lines.length && !lines[0].trim()) lines.shift();
  return lines
    .filter((l) => !isSkeletonLine(l))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function stripEcho(text, prompt = '') {
  const src = String(text || '').trim();
  if (!src) return src;
  const body = stripMaterialBlock(src);
  const idx = buildEchoIndex(prompt);
  if (!idx.instrSet.size) return dedupeParagraphs(body);

  const kept = [];
  for (const raw of body.split(/\r?\n/)) {
    // 1) 整行就是一条指令/分隔线 → 丢（严格匹配 + 去列表前缀的宽松匹配）
    const n0 = norm(raw);
    const q0 = stripListPrefix(n0);
    if (n0 && idx.instrSet.has(n0)) continue;
    if (q0.length >= 8 && idx.instrLoose.has(q0)) continue;
    // 2) 行内混着指令片段 → 剔掉片段再看（严格片段 + 去前缀片段各扫一遍）
    let line = scrubFragments(raw, idx.frags);
    if (idx.fragsLoose?.length) line = scrubFragments(line, idx.fragsLoose);
    // 3) 骨架尾巴：scrub 之后常剩「…只写正文。问题：」这类模板标题
    line = line.replace(SKELETON_TAIL, '').replace(/[；;，,、]\s*$/, '').trim();
    const n1 = norm(line);
    const q1 = stripListPrefix(n1);
    if (!n1) continue;
    if (idx.instrSet.has(n1)) continue;
    if (q1.length >= 8 && idx.instrLoose.has(q1)) continue;
    // 4) 材料区的结构行 → 丢；材料正文里的引用不动
    if (idx.materialSet.has(n1) && (n1.length >= 40 || HEADER_LINE.test(n1) || /^=+/.test(n1))) continue;
    kept.push(line);
  }
  return dedupeParagraphs(kept.join('\n').replace(/\n{3,}/g, '\n\n').trim());
}

/** 近似相同：长度接近 + 编辑距离足够小（中文段落实测抗「多一个字」的重复） */
function nearlySame(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (!la || !lb) return false;
  const ratio = la / lb;
  if (ratio < 0.85 || ratio > 1.18) return false;
  const tol = Math.max(3, Math.round(Math.min(la, lb) * 0.12));
  if (Math.abs(la - lb) > tol) return false;
  // Levenshtein（带上限早退）
  let prev = Array.from({ length: lb + 1 }, (_, i) => i);
  for (let i = 1; i <= la; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > tol) return false;
    prev = cur;
  }
  return prev[lb] <= tol;
}

/** 去掉重复段落（精确重复 + 近似重复：客户端会把上一轮回复一起读回来，措辞常差一两个字） */
export function dedupeParagraphs(text = '') {
  const keep = [];
  const keys = [];
  for (const block of String(text).split(/\n{2,}/)) {
    const key = norm(block);
    if (key.length >= 20) {
      if (keys.some(k => nearlySame(k, key))) continue;
      keys.push(key);
    }
    keep.push(block);
  }
  return keep.join('\n\n').trim();
}

/**
 * splitSkeletonInline —— 客户端把换行吃掉时，模板标题会挤在答案句尾：
 *   `…【影响】中做得好的：【证据】…只能改一处：把第四条…`
 * 这里在标题前补回换行，只拆行，不删字。
 */
const INLINE_HEAD = /(?<=[^\n])(?=(?:做得好的|只能改一处)[:：])/g;

function splitSkeletonInline(text = '') {
  return String(text)
    .split(/\r?\n/)
    .map((line) => (line.length >= 12 ? line.replace(INLINE_HEAD, '\n\n') : line))
    .join('\n');
}

/**
 * cleanReply —— 一条回复要过三道筛子（顺序有讲究）：
 *   1) stripUiNoise      先摘掉界面垃圾行（「AI 生成可能有误 请核实」「规则：」「展开全部」）
 *                        —— 它们会被后面按行做的回显判定误当成答案保留下来
 *   2) stripEcho         删提示词回显（客户端把用户消息渲染进同一个容器）+ 补回被吃掉的换行
 *   3) stripSuggestionTail 切掉末尾「猜你想问」气泡（连续 ≥2 条短问句）
 */
export function cleanReply(raw, prompt = '') {
  const a = stripUiNoise(raw);
  const b = splitSkeletonInline(stripEcho(a.text, prompt));
  const c = stripSuggestionTail(b);
  return {
    text: c.text,
    removed: { ui: a.removed, echo: a.text.length - b.length, suggest: c.removed },
    total: String(raw || '').length - c.text.length,
  };
}

/** 清洗后仍大段回显提示词？只记录，不拦截（引用材料原文是合法行为）。 */
function isEchoDominant(text, prompt) {
  const t = String(text || '').replace(/\s+/g, '');
  const p = String(prompt || '').replace(/\s+/g, '');
  if (t.length < 30 || p.length < 60) return false;
  let hit = 0, total = 0;
  for (let i = 0; i + 30 <= p.length; i += 30) { total++; if (t.includes(p.slice(i, i + 30))) hit++; }
  return total > 0 && hit / total >= 0.5;
}

/**
 * 2026-11-30 L3（用户授权）：采集质量闸。判据只取可测量量——清洗掉的字 / 原始字数。
 * ≥60% 说明采到的是界面噪声而非回复，ok 翻 false；清洗后为空同理。
 * 抽成函数是为了可回放验证；清洗后的 text 仍保留供审计。
 */
export function assessReplyQuality(raw, cleaned, prompt = '') {
  const rawChars = String(raw || '').length;
  const noiseRatio = rawChars > 0 ? Number(cleaned.total / rawChars) : 0;
  const echoHit = isEchoDominant(cleaned.text, prompt);
  const noiseFail = rawChars > 0 && noiseRatio >= 0.6;
  const emptyFail = !String(cleaned.text || '').trim();
  const error = noiseFail
    ? `采集噪声 ${Math.round(noiseRatio * 100)}%（原 ${rawChars} 字/清洗 ${cleaned.total} 字）：回复主要是界面垃圾，通道不可用`
    : (emptyFail ? '回复全是界面垃圾/指示词回显，清空后无内容' : null);
  return {
    ok: !noiseFail && !emptyFail,
    error,
    meta: { noiseRatio: Number(noiseRatio.toFixed(3)), rawChars, cleanChars: String(cleaned.text || '').length, echoHit },
  };
}

async function askOne(client, prompt, opts) {
  const t0 = Date.now();
  try {
    const r = await client.ask(client.cfg, prompt, opts);
    const raw = r.text || '';
    const cleaned = r.ok ? cleanReply(raw, prompt) : { text: raw, removed: {}, total: 0 };
    const clean = cleaned.text;
    const q = assessReplyQuality(raw, cleaned, prompt);
    return {
      id: client.id,
      label: client.label,
      transport: client.transport,
      ok: !!r.ok && q.ok,
      text: clean,
      error: r.error || q.error,
      seconds: Math.round((Date.now() - t0) / 1000),
      stripped: cleaned.total,
      strippedBy: cleaned.removed,
      meta: { ...(r.meta || {}), ...q.meta },
    };
  } catch (e) {
    return {
      id: client.id, label: client.label, transport: client.transport,
      ok: false, text: '', error: 'ask() 抛错: ' + e.message,
      seconds: Math.round((Date.now() - t0) / 1000), stripped: 0, meta: {},
    };
  }
}

/**
 * runReview —— 跑一轮多方评审
 * @param {object} o
 * @param {string} o.text        材料全文
 * @param {string} [o.question]  必须正面回答的问题
 * @param {string} [o.lens]      harsh|fair|build|external
 * @param {string[]} [o.apps]    指定客户端 id；不传 = 所有 ready 的免费客户端
 * @param {boolean} [o.round2]   是否跑一轮交叉对质
 * @param {number} [o.timeoutSec]
 * @param {boolean} [o.newChat]
 * @param {string} [o.outDir]
 * @param {string} [o.title]
 * @param {string} [o.evidence] 2026-11-30 独立取证包（E# 编号）。评审员无本机访问权，
 *                             只能核「自述 vs 读数」的差；不传则走老流程。
 */
export async function runReview({
  text,
  question = '',
  lens = 'harsh',
  apps = null,
  round2 = false,
  timeoutSec = 240,
  newChat = true,
  outDir = null,
  title = '',
  summarizeWith = null,
  evidence = '',
} = {}) {
  if (!String(text || '').trim()) throw new Error('评审材料为空');

  const reviewers = await pickReviewers(apps);
  if (!reviewers.length) throw new Error('没有可用评审员（检查 cli.mjs status / activate）');

  const runStamp = stamp();
  const dir = outDir || path.join(RUNS_DIR, runStamp);
  ensureDir(dir);

  const ev = String(evidence || '').trim();
  const prompt = buildReviewPrompt({ text, question, lens, label: '待评审材料', evidence: ev });
  writeText(path.join(dir, 'prompt.md'), prompt);
  if (ev) writeText(path.join(dir, 'evidence.md'), ev); // 回查：评审当时看到的读数原样留存

  log('review', `分发到 ${reviewers.length} 方：${reviewers.map(r => r.id).join(', ')}（lens=${lens}）`);
  const t0 = Date.now();
  const results = await Promise.all(
    reviewers.map(c => askOne(c, prompt, { timeoutSec, waitReply: timeoutSec, newChat, stableSec: 3 }))
  );
  const totalSec = Math.round((Date.now() - t0) / 1000);
  results.forEach(r => log('review', `${r.id.padEnd(10)} ${r.ok ? '✅' : '⛔'} ${r.seconds}s ${r.ok ? r.text.length + ' 字' : (r.error || '')}`));

  let cross = [];
  if (round2) {
    const good = results.filter(r => r.ok && r.text.trim());
    if (good.length >= 2) {
      const byId = new Map(reviewers.map(c => [c.id, c]));
      log('review', '第二轮：交叉对质');
      cross = await Promise.all(good.map(async (me) => {
        const others = good.filter(x => x.id !== me.id).map(x => x.text);
        const p = buildCrossPrompt({ text, own: me.text, others, label: '原材料' });
        return askOne(byId.get(me.id), p, { timeoutSec, waitReply: timeoutSec, newChat: false, stableSec: 3 });
      }));
    } else {
      warn('review', '成功方不足 2，跳过交叉对质');
    }
  }

  let summary = null;
  if (summarizeWith) {
    const who = reviewers.find(c => c.id === summarizeWith);
    if (who) {
      log('review', `汇总：交给 ${summarizeWith}`);
      const opinions = results.filter(r => r.ok).map(r => `[${r.label}]\n${r.text}`);
      summary = await askOne(who, buildSummaryPrompt({ question, opinions }), { timeoutSec, waitReply: timeoutSec });
    } else {
      warn('review', `summarizeWith=${summarizeWith} 不在评审员里，跳过汇总`);
    }
  }

  const usd = results.concat(cross).concat(summary ? [summary] : [])
    .reduce((s, r) => s + Number(r.meta?.usd || 0), 0);

  // 取证引用数只做质量可观测，不做闸（闸只治自觉不治自证；这里只回答「评审有没有真用证据」）。
  const evidenceCitations = results.reduce((n, r) => n + ((String(r.text || '').match(/E\d+/g) || []).length), 0);
  const meta = {
    stamp: runStamp, at: nowISO(), lens, question, title,
    materialChars: String(text).length,
    evidenceChars: ev.length, evidenceCitations,
    reviewers: results.map(r => ({ id: r.id, label: r.label, transport: r.transport, ok: r.ok, seconds: r.seconds, chars: r.text.length, stripped: r.stripped || 0, error: r.error, usd: r.meta?.usd || 0, readMode: r.meta?.readMode || null, noiseRatio: r.meta?.noiseRatio ?? null, echoHit: !!r.meta?.echoHit })),
    cross: cross.map(r => ({ id: r.id, ok: r.ok, seconds: r.seconds, chars: r.text.length })),
    summary: summary ? { id: summary.id, ok: summary.ok, chars: summary.text.length } : null,
    totalSec, usd: Number(usd.toFixed(6)), dir,
  };
  writeJson(path.join(dir, 'meta.json'), meta);
  writeText(path.join(dir, 'review.md'), renderMarkdown({ meta, results, cross, summary, text }));
  log('review', `完成：${totalSec}s，成本 $${meta.usd}（免费通道 + 计费通道合计）→ ${dir}`);

  return { ok: results.some(r => r.ok), dir, meta, results, cross, summary };
}

export function renderMarkdown({ meta, results, cross, summary, text }) {
  const L = [];
  L.push(`# 多方评审 ${meta.stamp}`);
  L.push('');
  L.push(`- 立场（lens）：**${LENSES[meta.lens]?.label || meta.lens}**`);
  if (meta.title) L.push(`- 主题：${meta.title}`);
  if (meta.question) L.push(`- 追问：${meta.question}`);
  L.push(`- 材料：${meta.materialChars} 字符 → 分发 ${meta.reviewers.length} 方，总耗时 ${meta.totalSec}s，成本 $${meta.usd}`);
  if (meta.evidenceChars) L.push(`- 独立取证包：${meta.evidenceChars} 字符（原样留存 evidence.md）· 评审引用 E# 共 ${meta.evidenceCitations} 处`);
  L.push('');
  L.push('| 评审员 | 通道 | 结果 | 耗时 | 字数 | 清洗 | 噪声率 |');
  L.push('|---|---|---|---|---|---|---|');
  for (const r of meta.reviewers) {
    // 降级读法可见：body-delta = 整页文本 delta，侧栏变化会混进来（今天 BLUE-7-WHALE 就是侧栏会话标题）
    const warn = r.readMode === 'body-delta' ? ' ⚠️降级读法' : '';
    const nr = r.noiseRatio == null ? '—' : Math.round(r.noiseRatio * 100) + '%';
    L.push(`| ${r.label} | ${r.transport}${warn} | ${r.ok ? '✅' : '⛔ ' + oneLine(r.error || '', 40)} | ${r.seconds}s | ${r.chars} | ${r.stripped ? '-' + r.stripped : '—'} | ${nr} |`);
  }
  L.push('');

  results.forEach((r, i) => {
    L.push(`## 评审员 ${i + 1}：${r.label}（${r.transport}，${r.seconds}s）`);
    L.push('');
    L.push(r.ok ? r.text.trim() : `> ⛔ 没拿到回复：${r.error}\n`);
    L.push('');
  });

  if (cross.length) {
    L.push('## 第二轮 · 交叉对质');
    L.push('');
    cross.forEach(r => {
      L.push(`### ${r.label}`);
      L.push('');
      L.push(r.ok ? r.text.trim() : `> ⛔ ${r.error}`);
      L.push('');
    });
  }

  if (summary) {
    L.push('## 汇总（总编）');
    L.push('');
    L.push(summary.ok ? summary.text.trim() : `> ⛔ ${summary.error}`);
    L.push('');
  }

  L.push('---');
  L.push('');
  L.push('<details><summary>评审员看到的材料原文</summary>');
  L.push('');
  L.push('```');
  L.push(String(text || '').slice(0, 20000));
  L.push('```');
  L.push('');
  L.push('</details>');
  return L.join('\n');
}

/** 最近 N 次评审的索引（cli list 用） */
export function listRuns(limit = 20) {
  ensureDir(RUNS_DIR);
  const dirs = fs.readdirSync(RUNS_DIR).filter(d => fs.statSync(path.join(RUNS_DIR, d)).isDirectory()).sort().reverse();
  return dirs.slice(0, limit).map(d => {
    const m = readJson(path.join(RUNS_DIR, d, 'meta.json'), {});
    return { stamp: d, ok: (m.reviewers || []).filter(r => r.ok).length, total: (m.reviewers || []).length, usd: m.usd || 0, question: m.question || '', dir: path.join(RUNS_DIR, d) };
  });
}
