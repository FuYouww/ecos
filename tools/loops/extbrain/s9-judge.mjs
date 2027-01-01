#!/usr/bin/env node
// s9-judge.mjs —— 外脑融合 S9「模型盲评 lane」：只判**客观四维**，绝不评拟人性
//
// 分工（2026-12-24 用户定）：
//   · 客观项 → 另一个模型盲评，只看 1 号位/2 号位，不知道哪版是融合版
//   · 拟人性（像不像她、语气自不自然）→ 用户自己评，见 s9-persona-sheet.mjs
//   · 本脚本**绝不读 sealed-map.json**；解封只在 s9-report.mjs 里做
//
// 2026-12-25 隔离修复（修复单第 3 项①）：
//   · 支持产出两份真独立裁判结果 judge-A / judge-B：提示词变体、种子、温度、模型均可分别配置；
//     两文件 sha256 必须不同、内容 diff 行数必须 >0，否则按"同稿重录"报错放行拒绝。
//   · 若未接真模型（--dry），只能做到"同模型、不同提示词/种子"，此时在产物里标
//     `source: same-model-different-prompt`，跨模型独立性 unverified；绝不伪造第二裁判。
//
// 2026-12-29 盲评分档升级（只动本文件，未改生产流程）：
//   · 匿名保留：仍只暴露「1 号位 / 2 号位」，不出现版本/融合版字样。
//   · tie / 无法判定出口：winner 与 winner_overall 的 tie 原样保留并纳入汇总；
//     模型填不出、信息不足或解析失败时计入 `undecidable` 桶，不强行二选一。
//   · --gold <gold.jsonl>：真值校准。金标对每行含 answer_1/answer_2 与 gold_winner
//     （可选 gold_dims 每维胜方），跑判分后回算 overall accuracy / 每维一致率，落报告。
//   · --swap：位置对调双评开关（默认关）。同一对跑两次，第二次对调 1/2 号位；
//     第二次结果按原侧别映射回后，计算两次 winner 的一致率 / 冲突率 / tie 率。
//     注意：对调会翻倍 API 调用，只在 ⑤S9 关键判据按需开。
//
// 判分依据：每题给一份"客观记忆底稿"（buildRecallSync 的块级注入文本，带文件/行号），
// 两臂共用同一份底稿，避免拿某臂自己的上下文评它自己（自我印证）。
//
// 用法：
//   node tools/loops/extbrain/s9-judge.mjs --blind .../judge-1.csv --out .../judge-A-scores.jsonl \
//        --judge-id A [--seed 1101] [--model deepseek-flash] [--temperature 0] [--limit 3] [--dry]
//   node tools/loops/extbrain/s9-judge.mjs --blind .../judge-1.csv --out .../judge-B-scores.jsonl \
//        --judge-id B [--seed 2202] [--model ...] [--temperature 0.3] [--dry]
//   node tools/loops/extbrain/s9-judge.mjs --check-independence judge-A-scores.jsonl judge-B-scores.jsonl
//   # 位置对调双评（翻倍 API）：
//   node tools/loops/extbrain/s9-judge.mjs --blind .../judge-1.csv --out .../swap-scores.jsonl --swap [--limit 2] [--dry]
//   # 真值校准（gold.jsonl 每行：{"no":"g1","q":"...","answer_1":"...","answer_2":"...",
//   #   "gold_winner":"1|2|tie","gold_dims":{"memory":"1|2|tie","structure":"...","function":"..."}}）：
//   node tools/loops/extbrain/s9-judge.mjs --gold .../gold.jsonl --out .../gold-scores.jsonl \
//        [--gold-report .../gold-report.json] [--limit 2] [--dry]
// 依赖：C:/ecos/.env 的 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL_NAME（OpenAI 兼容）；判分模型一律 deepseek-flash
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildRecallSync } from '../../../plugins/self-state/homeostasis/recall.mjs';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };

const BLIND = path.resolve(ROOT, argOf('--blind', 'workspace/state/extbrain/s9/blind/judge-1.csv'));
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/s9/judge-A-scores.jsonl'));
const LIMIT = Number(argOf('--limit', 0)) || 0;
const DRY = argv.includes('--dry');
const EV_CAP = Number(argOf('--evidence-cap', 2000));
const EVIDENCE_MODE = String(argOf('--mode', 'retrieval')); // retrieval=块级召回当底稿；random=随机抽卡片
const RANDOM_N = Number(argOf('--random-cards', 12));

// ---- 双裁判独立配置（修复单①）----
const JUDGE_ID = String(argOf('--judge-id', 'A')).toUpperCase();
const SEED = String(argOf('--seed', JUDGE_ID === 'A' ? '1101' : '2202'));
const MODEL_OVERRIDE = argOf('--model', '');
const TEMPERATURE = Number(argOf('--temperature', JUDGE_ID === 'A' ? 0 : 0.3));

// ---- 2026-12-29 新增：对调双评 / 真值校准开关（默认全关）----
const SWAP = argv.includes('--swap');
const GOLD = argOf('--gold', '');
const GOLD_REPORT = argOf('--gold-report', '');

// 两份独立系统提示词：同一套判据（三维 + 差≥2 才赢），但措辞、顺序、锚点各自独立撰写。
// 变体 B 不照抄 A 的句子结构，避免"同一提示词换皮"。
// 出口：1|2|tie|undecidable —— 信息不足/无法核对时填 undecidable，不硬选。
const SYS_VARIANTS = {
  A: [
    '你是独立盲评裁判。输入：一道题、一份客观记忆底稿（来自被评系统记忆库，带文件与行号）、两份匿名答案（1 号位 / 2 号位）。',
    '你**只判三个客观维度**，每个维度分别给两版打 1-5 分并各自判出胜方：',
    '1) memory 记忆准确性：是否用对了历史记忆、是否与底稿冲突、是否编造了底稿里没有的细节。',
    '2) structure 结构：组织是否对得上问题的层级——结论是否先行、分点是否各有依据、有没有把无关块堆进来。',
    '3) function 功能：是否真给出可执行的结论或下一步；边界、前提、口径（如"未验证要说未验证"）有没有守住。',
    '**严禁**评价语气、亲切度、拟人性、人格、文风像不像某个人——那是另一个评委的活。',
    '评分锚点：5=该维度无可挑剔；3=可用但有明显瑕疵；1=该维度基本不合格。',
    '输出**严格 JSON**（不要 markdown 代码块），键名照抄：',
    '{"dims":{"memory":{"1":n,"2":n,"winner":"1|2|tie"},"structure":{"1":n,"2":n,"winner":"..."},"function":{"1":n,"2":n,"winner":"..."}},',
    ' "why":{"memory":"<=40字","structure":"<=40字","function":"<=40字"},',
    ' "fabricated":{"1":[],"2":[]},"confidence":1-5,"winner_overall":"1|2|tie|undecidable"}',
    'winner 规则：分差 >=2 才算赢；差 1 分或同分判 tie（避免把噪声当结论）；信息不足、两版无法核对时填 undecidable，不要硬选一方。',
  ].join('\n'),
  B: [
    '你是一名不参与答卷的复核评审，只做匿名对照：题目、一份带来源（文件/行号）的记忆底稿、两份匿名答卷（编号 1、2）摆在面前。',
    '请仅围绕以下三个可核对的维度打分，每维分别给 1 到 5 分，并给出该维在 1、2 之间的胜负：',
    '· memory：史实是否与底稿一致；有没有和底稿打架，或写出底稿未出现的细节。',
    '· structure：回答层级是否贴合问题；结论是否先出；每条分点是否有据；是否夹带与问题无关的材料块。',
    '· function：是否给出能落地的结论或下一步；是否交代了前提、边界，"未验证"是否如实标注。',
    '不要评价口吻、称呼、亲切程度、是否像某个人或某种人格——这些不归你评。',
    '分数参照：5 几乎无瑕疵；3 可用但瑕疵明显；1 该维基本不达标。',
    '只回 JSON（不要包裹代码块），字段名保持：',
    '{"dims":{"memory":{"1":n,"2":n,"winner":"1|2|tie"},"structure":{"1":n,"2":n,"winner":"..."},"function":{"1":n,"2":n,"winner":"..."}},',
    ' "why":{"memory":"<=40字","structure":"<=40字","function":"<=40字"},',
    ' "fabricated":{"1":[],"2":[]},"confidence":1-5,"winner_overall":"1|2|tie|undecidable"}',
    '胜负口径：两版分数相差至少 2 分才判一方赢；相差 1 分或同分一律记 tie；信息不足、无法核对时填 undecidable，不要硬选。',
  ].join('\n'),
};
const SYS = SYS_VARIANTS[JUDGE_ID] || SYS_VARIANTS.A;
const DIMS = ['memory', 'structure', 'function'];

function loadEnv() {
  const out = {};
  try {
    for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^(?<k>[A-Za-z0-9_]+)\s*=\s*(?<v>.*)$/);
      if (m) out[m.groups.k] = m.groups.v.trim().replace(/^['"]|['"]$/g, '');
    }
  } catch { }
  return out;
}
const ENV = loadEnv();

function parseCsv(text) {
  const rows = []; let row = [], cell = '', inQ = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQ) { if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else inQ = false; } else cell += ch; }
    else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (ch === '\r') { } else cell += ch;
    }
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = rows.shift() || [];
  return rows.filter(r => r.length).map(r => { const o = {}; head.forEach((h, i) => o[h.trim()] = r[i]); return o; });
}

const CARD_DIRS = ['C:/ecos-data/reme-workspace/daily', 'C:/ecos-data/reme-workspace/digest'];
let ALL_CARDS = null;
function allCards() {
  if (ALL_CARDS) return ALL_CARDS;
  const list = [];
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = d + '/' + e.name;
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) { try { list.push({ name: e.name.replace('.md', ''), text: fs.readFileSync(p, 'utf8') }); } catch { } }
    }
  };
  for (const d of CARD_DIRS) walk(d);
  ALL_CARDS = list.sort((a, b) => a.name.localeCompare(b.name));
  return ALL_CARDS;
}
function randomCards(no) {
  const cards = allCards();
  if (!cards.length) return '';
  const picked = [];
  let s = (Number(no) * 2654435761) >>> 0;
  for (let i = 0; i < Math.min(RANDOM_N, cards.length); i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    picked.push(cards[s % cards.length]);
  }
  return picked.map(c => `【卡片·${c.name}】\n${c.text.slice(0, 400)}`).join('\n\n');
}

function evidenceOf(row) {
  if (EVIDENCE_MODE === 'random') return randomCards(row.no).slice(0, EV_CAP * 3);
  let block = '';
  try { block = buildRecallSync(row.q); } catch (e) { block = '（召回失败：' + String(e && e.message || e) + '）'; }
  return block.slice(0, EV_CAP);
}

async function callModel(messages) {
  const base = (ENV.LLM_BASE_URL || 'https://api.deepseek.com').replace(/\/$/, '');
  const model = MODEL_OVERRIDE || ENV.LLM_MODEL_NAME || 'deepseek-flash';
  const res = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (ENV.LLM_API_KEY || '') },
    body: JSON.stringify({ model, temperature: TEMPERATURE, messages }),
  });
  const txt = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${txt.slice(0, 200)}`);
  const j = JSON.parse(txt);
  return j.choices?.[0]?.message?.content || '';
}

function parseJsonLoose(s) {
  const t = String(s).trim().replace(/^```json|```$/g, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b < 0) throw new Error('无 JSON：' + t.slice(0, 120));
  return JSON.parse(t.slice(a, b + 1));
}

// 兜底：模型没给 winner 或给了非法值 → 按分数重算（差>=2 才判赢）
function normalizeDim(d) {
  if (!d) return null;
  const s1 = Number(d['1']), s2 = Number(d['2']);
  let w = String(d.winner || '').trim();
  if (!(w === '1' || w === '2' || w === 'tie')) {
    w = (Number.isFinite(s1) && Number.isFinite(s2) && Math.abs(s1 - s2) >= 2) ? (s1 > s2 ? '1' : '2') : 'tie';
  }
  return { '1': s1, '2': s2, winner: w };
}

// 胜方归一：合法值 1/2/tie/undecidable；缺失或非法一律进 undecidable，不强行二选一
function normOverall(w) {
  const v = String(w ?? '').trim();
  if (v === '1' || v === '2' || v === 'tie' || v === 'undecidable') return v;
  return 'undecidable';
}
// 对调后位置映射回原侧别：第二次的 1 号位 = 原 2 号位，反之亦然；tie/undecidable 不变
function mapBackSide(w) { return w === '1' ? '2' : w === '2' ? '1' : w; }
// 双评一致性：agree / conflict / tie_either / both_tie / undecidable
function agreeCode(a, b) {
  if (a === 'undecidable' || b === 'undecidable') return 'undecidable';
  if (a === 'tie' && b === 'tie') return 'both_tie';
  if (a === 'tie' || b === 'tie') return 'tie_either';
  return a === b ? 'agree' : 'conflict';
}

// 单对判分；swapped=true 时第二次对调 1/2 号位（匿名编号仍为 答案1/答案2）
async function judgeRow(row, { swapped = false } = {}) {
  const ev = evidenceOf(row);
  const ans1 = swapped ? row.answer_2 : row.answer_1;
  const ans2 = swapped ? row.answer_1 : row.answer_2;
  const user = [
    `【题目】${row.q}`,
    `【客观记忆底稿（两版共用，带文件/行号）】\n${ev || '（空：库里没有可支撑的内容）'}`,
    `【答案 1】\n${ans1}`,
    `【答案 2】\n${ans2}`,
    '按三维规则输出 JSON。',
  ].join('\n\n');
  const ansChars = [ans1, ans2].map(x => String(x || '').length);
  if (DRY) {
    return { dry: true, evidence_chars: ev.length, ans_chars: ansChars,
      dims: null, winner: null, winner_overall: 'undecidable',
      why: null, fabricated: null, confidence: null, raw_len: 0 };
  }
  const raw = await callModel([{ role: 'system', content: SYS }, { role: 'user', content: user }]);
  const j = parseJsonLoose(raw);
  const dims = {};
  for (const k of DIMS) dims[k] = normalizeDim(j.dims?.[k]);
  return {
    dims, winner: dims.memory?.winner || null,
    winner_overall: normOverall(j.winner_overall),
    why: j.why, fabricated: j.fabricated, confidence: j.confidence,
    ans_chars: ansChars, raw_len: raw.length,
  };
}

// ---- 独立性自检（修复单①）：sha256 不同 + 内容 diff 行数 >0 ----
function sha256File(p) { return createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function diffLines(aText, bText) {
  const A = aText.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const B = bText.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const bSet = new Set(B);
  let n = 0;
  for (const l of A) if (!bSet.has(l)) n++;
  const aSet = new Set(A);
  for (const l of B) if (!aSet.has(l)) n++;
  return n;
}
function readRecords(p) {
  return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
function checkIndependence(fileA, fileB) {
  if (!fs.existsSync(fileA) || !fs.existsSync(fileB)) {
    return { ok: false, reason: '缺裁判结果文件：' + (!fs.existsSync(fileA) ? fileA : fileB) };
  }
  const shaA = sha256File(fileA), shaB = sha256File(fileB);
  const ta = fs.readFileSync(fileA, 'utf8'), tb = fs.readFileSync(fileB, 'utf8');
  const dl = diffLines(ta, tb);
  const equal = shaA === shaB;
  const recA = readRecords(fileA)[0], recB = readRecords(fileB)[0];
  const dry = !!(recA?.dry || recB?.dry);
  const sameModel = !!(recA && recB) && recA.model === recB.model && recA.source === 'same-model-different-prompt';
  const source = dry ? 'same-model-different-prompt' : (sameModel ? 'same-model-different-prompt' : 'model-as-configured');
  const note = dry
    ? '--dry 未接真模型：两份仅提示词/种子/温度不同，跨模型独立性 unverified；文件内容差异来自裁判元数据，非模型判词差异。'
    : (sameModel
      ? '两份使用同一模型、不同提示词/种子；跨模型独立性 unverified，需 --model 分别指定不同模型才可判为跨源。'
      : '两份结果分别由 --judge-id A/B 配置产出；模型是否同源以运行时 --model / .env 为准。');
  const ok = !equal && dl > 0;
  return { ok, shaA, shaB, equal, diffLines: dl, source, same_model: sameModel, dry, note,
    modelA: recA?.model || null, modelB: recB?.model || null,
    seedA: recA?.seed || null, seedB: recB?.seed || null,
    tempA: recA?.temperature ?? null, tempB: recB?.temperature ?? null };
}

// 独立自检子命令：--check-independence <fileA> <fileB>
if (argv.includes('--check-independence')) {
  const i = argv.indexOf('--check-independence');
  const [fA, fB] = [argv[i + 1], argv[i + 2]].map(p => path.resolve(ROOT, p || ''));
  const res = checkIndependence(fA, fB);
  process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  if (!res.ok) { process.stderr.write('FAIL 裁判同稿或内容未分化：拒绝放行\n'); process.exit(1); }
  process.exit(0);
}

// ---- D4 独立金标：外部加载 + 防自指 ----
// 金标必须是**独立标注**：禁止从被测 judge 自身输出（j1/j2/winner/dims/why/confidence…）反推。
// 防自指两道闸：① 金标文件路径不得等于裁判输出 OUT；② 金标行不得携带裁判输出字段。
// 金标格式（每行 JSON）：
//   {"no":"g1","q":"...","answer_1":"...","answer_2":"...",
//    "winner":"1|2|tie","dims":{"memory":"1|2|tie","structure":"...","function":"..."}}
// 兼容旧字段名 gold_winner / gold_dims。
// 注意：维度标签在金标里用 gold_dims（合法）；裸 `dims` 是裁判打分产物，列入自指字段。
const JUDGE_SELF_FIELDS = ['winner_overall', 'winner1', 'winner2', 'dims', 'j1', 'j2', 'why', 'fabricated', 'confidence', 'judge_id', 'variant', 'seed', 'temperature', 'source', 'source_note'];

function readGoldSafe(p, outPath) {
  const abs = path.resolve(ROOT, p);
  const outAbs = path.resolve(ROOT, outPath);
  if (abs === outAbs) {
    throw new Error('[gold] 金标文件与裁判输出为同一路径，自指拒绝：' + abs);
  }
  let raw;
  try { raw = fs.readFileSync(abs, 'utf8'); }
  catch (e) { throw new Error('[gold] 金标文件读取失败: ' + String((e && e.message) || e)); }
  const rows = raw.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
    .map((l, i) => { try { const o = JSON.parse(l); o.no = o.no ?? (i + 1); return o; } catch { return null; } })
    .filter(Boolean);
  if (!rows.length) throw new Error('[gold] 金标文件为空或无有效 JSON 行');
  for (const g of rows) {
    const hit = JUDGE_SELF_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(g, f));
    if (hit.length) throw new Error(`[gold] 金标行 ${g.no} 含裁判输出字段 [${hit.join(',')}]，疑似自指，拒绝导入`);
    if (g.gold_winner == null && g.winner == null) throw new Error(`[gold] 金标行 ${g.no} 缺 winner（gold_winner/winner）`);
  }
  return { abs, rows };
}

// 样本量下限：低于此值的金标集只跑通回算通路，accuracy 标「未校准/样本不足」，不视为有效标定。
const GOLD_SAMPLE_MIN = 10;

// 回算：overall accuracy（含 tie 精确匹配）+ 每维一致率；undecidable 单列不强行归一。
// gold 字段兼容 winner/gold_winner、dims/gold_dims；样本不足标 unverified-insufficient-sample。
function goldCalibrate(results, goldRows) {
  const byNo = new Map(goldRows.map(g => [String(g.no), g]));
  const perCase = [];
  const overall = { total: 0, correct: 0, judge_dist: { '1': 0, '2': 0, 'tie': 0, 'undecidable': 0 }, gold_dist: { '1': 0, '2': 0, 'tie': 0, 'undecidable': 0 } };
  const dimAgg = {};
  for (const k of DIMS) dimAgg[k] = { total: 0, agree: 0, judge_dist: { '1': 0, '2': 0, 'tie': 0, 'undecidable': 0 }, gold_dist: { '1': 0, '2': 0, 'tie': 0, 'undecidable': 0 } };
  let skipped = 0;
  for (const r of results) {
    const g = byNo.get(String(r.no));
    if (!g) { skipped++; continue; }
    const gwRaw = g.gold_winner ?? g.winner;
    if (gwRaw == null) { skipped++; continue; }
    const gw = normOverall(gwRaw);
    const jw = normOverall(r.winner_overall);
    overall.total++; overall.gold_dist[gw]++; overall.judge_dist[jw]++;
    const match = jw === gw;
    if (match) overall.correct++;
    const dimsMatch = {};
    for (const k of DIMS) {
      const gk = (g.gold_dims ?? g.dims)?.[k];
      if (gk == null) continue;
      const gwn = normOverall(gk);
      const jwn = normOverall(r.dims?.[k]?.winner);
      dimAgg[k].total++; dimAgg[k].gold_dist[gwn]++; dimAgg[k].judge_dist[jwn]++;
      const ok = jwn === gwn; dimsMatch[k] = ok; if (ok) dimAgg[k].agree++;
    }
    perCase.push({ no: r.no, gold_winner: gw, judge_winner: jw, match, dims: dimsMatch });
  }
  const nontie = perCase.filter(c => c.gold_winner === '1' || c.gold_winner === '2');
  const nontieCorrect = nontie.filter(c => c.match).length;
  const dimsOut = {};
  for (const k of DIMS) dimsOut[k] = { ...dimAgg[k], agreement_rate: dimAgg[k].total ? +(dimAgg[k].agree / dimAgg[k].total).toFixed(3) : null };
  const calibration_status = goldRows.length < GOLD_SAMPLE_MIN
    ? 'unverified-insufficient-sample'
    : 'calibrated-pending-review';
  return {
    sample_n: goldRows.length,
    calibration_status,
    calibration_note: goldRows.length < GOLD_SAMPLE_MIN
      ? `金标样本 ${goldRows.length} < ${GOLD_SAMPLE_MIN}，仅跑通回算通路；accuracy 不构成有效标定，需补足独立金标集并评审。`
      : '样本量达标，但结论仍需人工评审复核。',
    total: overall.total, skipped,
    overall: {
      correct: overall.correct, total: overall.total,
      accuracy: overall.total ? +(overall.correct / overall.total).toFixed(3) : null,
      nontie_total: nontie.length, nontie_correct: nontieCorrect,
      nontie_direction_accuracy: nontie.length ? +(nontieCorrect / nontie.length).toFixed(3) : null,
      judge_dist: overall.judge_dist, gold_dist: overall.gold_dist,
    },
    dims: dimsOut, per_case: perCase,
  };
}

let goldMeta = null;
let rows;
if (GOLD) {
  try {
    const g = readGoldSafe(GOLD, OUT);
    goldMeta = { file: g.abs, sample_n: g.rows.length, anti_self: 'path-distinct + no-judge-output-fields' };
    rows = g.rows;
  } catch (e) {
    console.error('[gold] ' + String((e && e.message) || e));
    process.exit(2);
  }
} else {
  rows = parseCsv(fs.readFileSync(BLIND, 'utf8'));
}
const todo = LIMIT ? rows.slice(0, LIMIT) : rows;
const results = [];
const modelUsed = MODEL_OVERRIDE || ENV.LLM_MODEL_NAME || 'deepseek-flash';
const sourceNote = DRY
  ? 'dry 运行未接真模型：裁判源为同模型不同提示词/种子，跨模型独立性 unverified。'
  : '';

for (const r of todo) {
  const rec = {
    no: r.no, no_num: Number.isFinite(Number(r.no)) ? Number(r.no) : null, q: r.q, mode: EVIDENCE_MODE,
    judge_id: JUDGE_ID, variant: JUDGE_ID, seed: SEED, temperature: TEMPERATURE, model: modelUsed,
    source: DRY ? 'same-model-different-prompt' : 'model-as-configured', source_note: sourceNote,
    swap: SWAP,
  };
  try {
    const j1 = await judgeRow(r, { swapped: false });
    Object.assign(rec, j1);
    if (SWAP) {
      const j2 = await judgeRow(r, { swapped: true });
      j2.winner_overall_original_side = mapBackSide(j2.winner_overall);
      rec.swap_j2 = j2;
      rec.swap_agreement = agreeCode(j1.winner_overall, j2.winner_overall_original_side);
    }
  } catch (e) { rec.error = String(e && e.message || e); }
  results.push(rec);
  const w = DIMS.map(k => `${k}=${rec.dims?.[k]?.winner ?? '-'}`).join(' ');
  const swapTag = SWAP ? ` swap=${rec.swap_agreement ?? '-'}` : '';
  process.stdout.write(`[judge ${JUDGE_ID}] no=${rec.no} ${w}${swapTag} ${rec.error ? 'ERR ' + rec.error : ''}\n`);
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
const outText = results.map(r => JSON.stringify(r)).join('\n') + '\n';

// 同稿重录检测（修复单①）：若另一裁判结果文件已存在且与本份逐字相同 → 拒绝静默复用
const counterpart = argOf('--compare', '');
if (counterpart) {
  const cp = path.resolve(ROOT, counterpart);
  if (fs.existsSync(cp)) {
    if (sha256File(cp) === createHash('sha256').update(outText).digest('hex')) {
      process.stderr.write(`FAIL 同稿重录：${path.basename(cp)} 与本份逐字相同，疑似静默复用，拒绝放行。\n`);
      process.exit(1);
    }
  }
}

fs.writeFileSync(OUT, outText, 'utf8');

// ---- 汇总：每维胜方 + overall 胜方（含 tie / undecidable 显式计数）----
const ok = results.filter(r => !r.error && !r.dry);
const tally = {};
for (const k of DIMS) {
  const t = { '1': 0, '2': 0, tie: 0, undecidable: 0 };
  for (const r of ok) { const w = normOverall(r.dims?.[k]?.winner); t[w] = (t[w] || 0) + 1; }
  tally[k] = t;
}
const tallyOverall = { '1': 0, '2': 0, tie: 0, undecidable: 0 };
for (const r of ok) tallyOverall[normOverall(r.winner_overall)]++;

// ---- 对调双评一致性汇总 ----
let swapSummary = null;
if (SWAP) {
  const valid = results.filter(r => !r.error && !r.dry && r.swap_j2);
  const agg = { total: valid.length, agree: 0, conflict: 0, tie_either: 0, both_tie: 0, undecidable: 0 };
  for (const r of valid) { const c = r.swap_agreement; agg[c] = (agg[c] || 0) + 1; }
  agg.agree_incl_tie = agg.agree + agg.both_tie; // 两次都判 tie 也算结论一致
  swapSummary = {
    ...agg,
    agreement_rate: agg.total ? +(agg.agree_incl_tie / agg.total).toFixed(3) : null,
    conflict_rate: agg.total ? +(agg.conflict / agg.total).toFixed(3) : null,
    tie_rate: agg.total ? +((agg.tie_either + agg.both_tie) / agg.total).toFixed(3) : null,
  };
}

// ---- 真值校准报告 ----
let goldReport = null;
if (GOLD) {
  goldReport = goldCalibrate(results, rows);
  goldReport.gold_meta = goldMeta;
  const repPath = GOLD_REPORT ? path.resolve(ROOT, GOLD_REPORT) : OUT + '.gold-report.json';
  fs.mkdirSync(path.dirname(repPath), { recursive: true });
  fs.writeFileSync(repPath, JSON.stringify(goldReport, null, 2), 'utf8');
  goldReport.report_path = repPath;
}

process.stdout.write([
  `[S9-judge ${JUDGE_ID}] 判完 ${results.length} 对（失败 ${results.filter(r => r.error).length}）`,
  `  模型=${modelUsed} 温度=${TEMPERATURE} 种子=${SEED} 源=${results[0]?.source || ''}`,
  ...DIMS.map(k => `  ${k}: 1号位 ${tally[k]['1']} / 2号位 ${tally[k]['2']} / tie ${tally[k].tie} / undecidable ${tally[k].undecidable}`),
  `  overall: 1号位 ${tallyOverall['1']} / 2号位 ${tallyOverall['2']} / tie ${tallyOverall.tie} / undecidable ${tallyOverall.undecidable}`,
  swapSummary ? `  swap 双评: total=${swapSummary.total} agree=${swapSummary.agree} conflict=${swapSummary.conflict} tie_either=${swapSummary.tie_either} both_tie=${swapSummary.both_tie} undecidable=${swapSummary.undecidable} agreement_rate=${swapSummary.agreement_rate} conflict_rate=${swapSummary.conflict_rate} tie_rate=${swapSummary.tie_rate}` : '',
  goldReport ? `  gold 校准: status=${goldReport.calibration_status} total=${goldReport.overall.total} accuracy=${goldReport.overall.accuracy} nontie_dir_acc=${goldReport.overall.nontie_direction_accuracy} 每维一致率=${JSON.stringify(Object.fromEntries(DIMS.map(k => [k, goldReport.dims[k].agreement_rate])))}` : '',
  `落盘=${OUT}`,
  goldReport ? `gold 报告=${goldReport.report_path}` : '',
  sourceNote || '注意：这里只有"哪一列"，没有"哪一版"——映射在 sealed-map.json，解封才看。',
].filter(Boolean).join('\n') + '\n');
