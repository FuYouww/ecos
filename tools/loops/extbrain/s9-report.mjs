#!/usr/bin/env node
// s9-report.mjs —— 外脑融合 S9「解封与结项」：只有本脚本可以读 sealed-map.json
//
// 两路分数合到一起给结论：
//   记忆路（模型判）  = judge 结果 jsonl（winner 是"1号位/2号位"，本脚本翻译成"融合版赢了没有"）
//   拟人路（用户判）  = 拟人性-打分.csv
// 结论必须允许为负：融合版输了就写"负"，不许改写成"趋势向好"。
//
// 2026-12-25 隔离修复（修复单第 3 项③④）：
//   · lane valid 分列：模型"最少有效对"只取模型三维，persona 单列字段；why 不许跨 lane 取最小值；
//   · 结构维只走硬指标（结构.json / struct-verdicts.csv 逐题 verdict）；模型结构判降为"交叉检查"，记冲突条数；
//   · 效率继续只走 s9-metrics.mjs 硬指标；
//   · 每条结论挂 evidence:{kind,ref} 或标 none；缺失率由 s9-eval-stats.mjs 复算；
//   · 纯计算结论函数导出，供自检 harness 跑全赢→正 / 全输→负回归。
//
// 冻结校验：先比对 manifest.json 里的 sha256 与当前答案表，对不上 → 整批复评作废，不出结论。
//
// 用法：
//   node tools/loops/extbrain/s9-report.mjs --dir workspace/state/extbrain/s9 \
//        [--judge judge-1-scores.jsonl] [--persona 拟人性-打分.csv] [--struct 结构.json] \
//        [--hours-prep 0 --hours-maintain 0 --hours-fix 0]
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const DIR = path.resolve(ROOT, argOf('--dir', 'workspace/state/extbrain/s9'));
const JUDGE_F = path.join(DIR, argOf('--judge', 'judge-1-scores.jsonl'));
const PERSONA_F = path.join(DIR, argOf('--persona', '拟人性-打分.csv'));
const STRUCT_F = path.join(DIR, argOf('--struct', '结构.json'));
const MIN_PAIRS = Number(argOf('--min-pairs', 5)) || 5;
const HOURS = {
  prep: Number(argOf('--hours-prep', 0)) || 0,
  maintain: Number(argOf('--hours-maintain', 0)) || 0,
  fix: Number(argOf('--hours-fix', 0)) || 0,
};

const readCsv = (p) => {
  const src = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
  const rows = []; let row = [], cell = '', inQ = false;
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
};

const DIM_KEYS = ['memory', 'structure', 'function']; // 效率不交模型，见下方 eff
const DIM_CN = { memory: '记忆准确性', structure: '结构', function: '功能', efficiency: '效率', persona: '拟人性' };

// ---- 纯计算：结论判定（供自检 harness 直接调用，不碰文件）----
// 入参：lanes 模型三维；perLane 拟人；rates/perRate 胜率；stRate 结构硬判胜率；eff 效率硬判。
export function computeVerdict(ctx) {
  const { lanes, perLane, rates, perRate, stRate, eff, problems, MIN_PAIRS: mp } = ctx;
  const modelMinValid = Math.min(...DIM_KEYS.map(k => lanes[k].valid));
  const personaValid = perLane.valid;
  let verdict = '不确定', why = [];
  if (problems.length) { verdict = '作废'; why.push('冻结校验未过：' + problems.join('；')); }
  else if (modelMinValid < mp || personaValid < mp) {
    verdict = '不确定';
    why.push(`有效对不足：模型三维最少 ${modelMinValid} 对 / 拟人 ${personaValid} 对（门槛 ${mp} 对）`);
  } else {
    const strong = rates.memory >= 0.7 && (stRate === null || stRate >= 0.6) && rates.function >= 0.6 && eff?.pass === true && perRate >= 0.6;
    const weak = rates.memory <= 0.3 && (stRate === null || stRate <= 0.4) && rates.function <= 0.4 && eff?.pass === false && perRate <= 0.4;
    if (strong) verdict = '正';
    else if (weak) verdict = '负';
    else verdict = '不确定';
    for (const k of DIM_KEYS) why.push(`${DIM_CN[k]}（模型判）融合版胜率 ${rates[k]}（${lanes[k].win}胜/${lanes[k].lose}负/${lanes[k].tie}平）`);
  }
  return { verdict, why, modelMinValid, personaValid };
}

// ---- 交叉检查：模型结构判 vs 结构硬判（不进胜负，只记分歧）----
function buildCrossCheck(judgeRows, structRows) {
  const hardByNo = new Map((structRows || []).map(r => [Number(r.id), r.verdict]));
  const modelByNo = new Map(judgeRows.map(r => [Number(r.no), String(r.dims?.structure?.winner ?? '').trim()]));
  const detail = [];
  let tieVsNonTie = 0, bothNonTie = 0;
  for (const [no, hard] of hardByNo) {
    const mw = modelByNo.get(no) || '';
    const hardNonTie = hard === 'a_win' || hard === 'b_win';
    const modelNonTie = mw === '1' || mw === '2';
    let conflict = 'unverified';
    if (hardNonTie !== modelNonTie) { conflict = 'tie-vs-nontie'; tieVsNonTie++; }
    else if (hardNonTie && modelNonTie) { conflict = 'both-nontie-direction-unverified'; bothNonTie++; }
    else conflict = 'tie';
    detail.push({ no, model_slot_winner: mw || null, hard_verdict: hard, conflict });
  }
  return {
    structure: {
      pairs: detail.length,
      model_tie: detail.filter(d => d.model_slot_winner === 'tie').length,
      model_nontie: detail.filter(d => d.model_slot_winner === '1' || d.model_slot_winner === '2').length,
      hard_nontie: detail.filter(d => d.hard_verdict === 'a_win' || d.hard_verdict === 'b_win').length,
      hard_tie: detail.filter(d => d.hard_verdict === 'tie').length,
      conflicts_tie_vs_nontie: tieVsNonTie,
      both_nontie_unverified: bothNonTie,
      detail,
      note: '模型结构判仅作交叉检查，不进结构胜负；槽位↔臂映射需 sealed-map+manifest，逐题方向冲突在解封前 unverified。',
    },
  };
}

// ---- CLI 主流程（被 import 复用纯函数时不执行）----
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
// ---- 冻结校验 ----
const problems = [];
let manifest = null, sealed = null;
try { manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8')); } catch { problems.push('缺 manifest.json'); }
try { sealed = JSON.parse(fs.readFileSync(path.join(DIR, 'sealed-map.json'), 'utf8')); } catch { problems.push('缺 sealed-map.json'); }
if (manifest) {
  for (const [k, f] of [['a', manifest.a], ['b', manifest.b]]) {
    try {
      const now = createHash('sha256').update(fs.readFileSync(path.resolve(f))).digest('hex');
      if (now !== manifest.sha256?.[k]) problems.push(`答案${k} 被改过（sha 不符）`);
    } catch { problems.push(`答案${k} 读不到：${f}`); }
  }
  try {
    const now = createHash('sha256').update(fs.readFileSync(path.join(DIR, 'blind', 'judge-1.csv'))).digest('hex');
    if (now !== manifest.sha256?.blind) problems.push('盲表被改过（sha 不符）');
  } catch { problems.push('盲表读不到'); }
}

// ---- 两路分数 ----
const map = new Map((sealed?.map || []).map(m => [m.no, m.fused_is]));
let judge = [], persona = [];
try {
  const raw = fs.readFileSync(JUDGE_F, 'utf8').replace(/^\uFEFF/, '');
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try { judge.push(JSON.parse(s)); } catch { problems.push('判分行解析失败：' + s.slice(0, 40)); }
  }
  if (!judge.length) problems.push('模型判分文件为空');
} catch { problems.push('缺模型判分文件'); }
try { persona = readCsv(PERSONA_F); } catch { problems.push('缺拟人性打分表'); }

const laneResult = (rowsIn, winnerOfFused) => {
  let win = 0, lose = 0, tie = 0, valid = 0, missing = 0;
  for (const [no, fusedIs] of map) {
    const r = rowsIn.find(x => Number(x.no) === Number(no));
    if (!r) { missing++; continue; }
    const w = winnerOfFused(r);
    if (w === null) { missing++; continue; }
    valid++;
    if (w === 'tie') tie++;
    else if (w === fusedIs) win++;
    else lose++;
  }
  return { valid, win, lose, tie, missing };
};

// 模型路的每一维各自算：把"1/2 号位"翻成"融合版赢没赢"
const dimLane = (k) => laneResult(judge, (r) => {
  if (r.error) return null;
  const w = String((r.dims?.[k]?.winner) ?? (k === 'memory' ? r.winner : '') ?? '').trim();
  if (w === 'tie') return 'tie';
  if (w === '1' || w === '2') return Number(w);
  return null;
});
const lanes = {};
for (const k of DIM_KEYS) lanes[k] = dimLane(k);

const perLane = laneResult(persona, (r) => {
  const w = String(r['winner(1/2/tie)'] ?? r.winner ?? '').trim();
  if (w === 'tie') return 'tie';
  if (w === '1' || w === '2') return Number(w);
  return null;
});

let met = null;
try { met = JSON.parse(fs.readFileSync(path.join(DIR, '效率.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { met = null; }
const eff = met?.deltas ? {
  inject_ratio: met.deltas.inject_chars_sum_ratio,
  answer_ratio: met.deltas.answer_chars_mean_ratio,
  p95_ratio: met.deltas.ms_p95_ratio,
  pass: (met.deltas.inject_chars_sum_ratio >= 2) && (met.deltas.answer_chars_mean_ratio >= 0.9),
} : null;

let st = null;
try { st = JSON.parse(fs.readFileSync(STRUCT_F, 'utf8').replace(/^\uFEFF/, '')); } catch { st = null; }
// 结构硬判胜率：只数硬判分出胜负的对（平不计入分母）
const stNonTie = st ? (st.aWin + st.bWin) : 0;
const stRate = st ? +((st.aWin + st.bWin) ? st.aWin / (st.aWin + st.bWin) : 0).toFixed(3) : null;

const rate = (l) => (l.win + l.lose) ? +(l.win / (l.win + l.lose)).toFixed(3) : null;
const rates = {};
for (const k of DIM_KEYS) rates[k] = rate(lanes[k]);
const perRate = rate(perLane);

const crossCheck = buildCrossCheck(judge, st?.rows || []);

const { verdict, why, modelMinValid, personaValid } = computeVerdict({
  lanes, perLane, rates, perRate, stRate, eff, problems, MIN_PAIRS,
});

// 结构硬判补 prose（只走硬指标）
if (!problems.length && modelMinValid >= MIN_PAIRS && personaValid >= MIN_PAIRS) {
  why.push(st ? `结构（硬指标）融合版胜 ${st.aWin} / 负 ${st.bWin} / 平 ${st.tie}，结论先行 ${st.summary.a.conclusion_first}、出处占比 ${st.summary.a.grounded}、无关句占比 ${st.summary.a.irrelevant}` : '结构缺 结构.json，按未判定处理');
  why.push(eff ? `效率（硬指标）注入字符比 ${eff.inject_ratio}（≥2 才算通过）、答案长度比 ${eff.answer_ratio}（≥0.9 才算不缩水）、p95 耗时比 ${eff.p95_ratio} → ${eff.pass ? '通过' : '未通过'}` : '效率缺 效率.json，按未通过处理');
  why.push(`拟人性（用户判）融合版胜率 ${perRate}（${perLane.win}胜/${perLane.lose}负/${perLane.tie}平）`);
}

// ---- 结论证据挂接（每条结论 evidence:{kind,ref} 或 none）----
const conclusions = [
  { key: 'verdict', text: verdict, evidence: problems.length ? { kind: 'none', ref: '冻结校验未过' } : { kind: 'json', ref: 'S9-结项报告.json:lanes/persona_lane' } },
  { key: 'memory', text: `胜率 ${rates.memory}（${lanes.memory.win}胜/${lanes.memory.lose}负/${lanes.memory.tie}平）`, evidence: { kind: 'jsonl', ref: 'judge scores: dims.memory.winner' } },
  { key: 'function', text: `胜率 ${rates.function}（${lanes.function.win}胜/${lanes.function.lose}负/${lanes.function.tie}平）`, evidence: { kind: 'jsonl', ref: 'judge scores: dims.function.winner' } },
  { key: 'structure_hard', text: `硬判 ${st?.aWin ?? 0}胜/${st?.bWin ?? 0}负/${st?.tie ?? 0}平`, evidence: st ? { kind: 'json', ref: '结构.json:rows[].verdict' } : { kind: 'none', ref: '缺 结构.json' } },
  { key: 'efficiency', text: eff ? `注入 ${eff.inject_ratio} / 答案 ${eff.answer_ratio} / p95 ${eff.p95_ratio} → ${eff.pass ? '通过' : '未通过'}` : '缺 效率.json', evidence: met ? { kind: 'json', ref: '效率.json:deltas/paired' } : { kind: 'none', ref: '缺 效率.json' } },
  { key: 'persona', text: `胜率 ${perRate}（${perLane.win}胜/${perLane.lose}负/${perLane.tie}平）`, evidence: { kind: 'unverified', ref: '拟人性由用户判，范围外未自证' } },
  { key: 'frozen', text: problems.length ? '未过' : '通过', evidence: manifest ? { kind: 'json', ref: 'manifest.json:sha256' } : { kind: 'none', ref: '缺 manifest.json' } },
];

const report = {
  at: new Date().toISOString(),
  dir: DIR,
  frozen: { ok: problems.length === 0, problems, manifest_at: manifest?.at || null, seed: manifest?.seed || null },
  lanes, rates, model_min_valid: modelMinValid,
  eff, struct: st, struct_rate: stRate,
  persona_lane: perLane, persona_rate: perRate,
  cross_check: crossCheck,
  verdict, why, conclusions,
  cost_hours: { prep: HOURS.prep, maintain: HOURS.maintain, fix: HOURS.fix, total: HOURS.prep + HOURS.maintain + HOURS.fix },
  note: '结论口径：模型判记忆/功能；结构只走硬指标（模型结构判降为交叉检查）；效率由 效率.json 硬指标判；拟人性由用户判；任一项不达标只算"不确定"，两路都弱才判负；负也结项。',
};
const outF = path.join(DIR, 'S9-结项报告.json');
fs.writeFileSync(outF, JSON.stringify(report, null, 2), 'utf8');

const md = [
  `# S9 冻结盲评结项（${report.at.slice(0, 10)}）`, '',
  `**结论：${verdict}**`, '', ...why.map(w => `- ${w}`), '',
  `冻结校验：${problems.length ? '未过 — ' + problems.join('；') : '通过（答案与盲表 sha 均与原冻结一致）'}`, '',
  '| 维度 | 谁判 | 有效对 | 融合版胜 | 负 | 平 | 胜率 |',
  '|---|---|---|---|---|---|---|',
  ...DIM_KEYS.map(k => `| ${DIM_CN[k]} | 模型盲判 | ${lanes[k].valid} | ${lanes[k].win} | ${lanes[k].lose} | ${lanes[k].tie} | ${rates[k]} |`),
  st ? `| ${DIM_CN.structure}（硬指标） | 脚本硬判 | ${st.pairs} | ${st.aWin} | ${st.bWin} | ${st.tie} | ${stRate} |` : '| 结构（硬指标） | 脚本硬判 | 0 | — | — | — | 缺 结构.json |',
  eff ? `| ${DIM_CN.efficiency} | 脚本硬判 | ${met.pairs} | — | — | — | ${eff.pass ? '通过' : '未通过'}（注入 ${eff.inject_ratio}× / 答案 ${eff.answer_ratio}×） |` : '| 效率（硬指标） | 脚本硬判 | 0 | — | — | — | 缺 效率.json |',
  `| ${DIM_CN.persona} | 用户盲判 | ${perLane.valid} | ${perLane.win} | ${perLane.lose} | ${perLane.tie} | ${perRate} |`, '',
  `交叉检查（模型结构判 vs 硬判）：tie-vs-nontie 分歧 ${crossCheck.structure.conflicts_tie_vs_nontie} 对；方向冲突逐题 unverified。`, '',
  `时间成本（人工）：准备 ${HOURS.prep}h / 维护 ${HOURS.maintain}h / 纠错 ${HOURS.fix}h，合计 ${report.cost_hours.total}h`, '',
  '> 结项规则：负也结项，不许把"趋势向好"写成结论。',
].join('\n');
fs.writeFileSync(path.join(DIR, 'S9-结项报告.md'), '\ufeff' + md, 'utf8');

process.stdout.write(md + '\n\n落盘：' + outF + '\n');
}
