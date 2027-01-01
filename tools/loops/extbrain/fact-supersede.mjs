#!/usr/bin/env node
// fact-supersede.mjs —— 外脑融合 S5「写侧失效判定」
//
// 职责：一条新事实进来，与旧事实集合比对，给出确定性判定：
//   ADD        新事实独立成立，旧条不动
//   REAFFIRM   新事实重申旧条（同主体、同轴、同值）
//   SUPERSEDE  旧条被新条取代（写 invalid_at / supersedes / 改写正文，旧正文不删除）
//   UNVERIFIED 判不准：主体不同 / 同轴不同值但无更正信号 → 一律不覆盖
//
// 硬规矩（与 recall.mjs 既有教训对齐）：
//   1. 纯函数：同输入同输出，不读随机、不联网、不接 LLM；时间戳只从 opts.at 取，缺省才取当前时间
//   2. 保守覆盖：只有「显式更正信号」或「结论轴时间推进模板」才允许 SUPERSEDE，其余一律不推翻旧条
//   3. 旧正文不得删除：SUPERSEDE 只打 invalid_at + 留「曾…直到…」改写正文，原 what 原样保留
//   4. 只在副本上写：--replay 先把 neural-graph.json 复制到 extbrain 目录，真源只读
//
// 规则局限（必须随报告声明，不得说成通用）：
//   · 只认模板化更正词（调到/改成/不再/更正/推翻/实测为…）和「之前认为 A → 实测为 B」时间推进模板；
//     隐晦改写、反讽、语境推断覆盖不到，落到 UNVERIFIED。
//   · 轴与主体靠关键词归并；没有关键词的句子归到 unknown，两条 unknown 之间也只判 UNVERIFIED。
//   · 同值判定用二元 bigram Jaccard ≥ 0.5，是词面近似，不是语义等价。
//
// CLI：
//   node tools/loops/extbrain/fact-supersede.mjs --replay
//   node tools/loops/extbrain/fact-supersede.mjs --demo

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';

// ---------- 规则词典（可复算：改动词典必须同步改案例集） ----------
const AXIS_RULES = [
  ['native', /籍贯|老家|出生地|出生籍/],
  ['workplace', /工作|入职|调到|岗位|上班|就业|就职|公司/],
  ['residence', /居住|定居|租房|住在/],
  ['preference', /喜欢|偏好|爱好|讨厌/],
  ['conclusion', /认为|实测|判断|结论|推翻|更正|核实/],
  ['status', /状态|阶段|探索期|收尾|核验期/],
];

const CORRECTION_MARKERS = /调到|改成|换成|不再|更正|推翻|其实|现已|现在是|实测为|改为|原来(是|在)/;
const ADVANCE_OLD_MARKERS = /之前认为|原来认为|先前认为|早先以为|早先认为|以为/;
const ADVANCE_NEW_MARKERS = /实测|推翻|更正|核实为|实测为/;

const STOP_WORDS = /我|本人|自己|他|她|朋友|同事|同学|父亲|母亲|爸爸|妈妈|家人|老师|老板|籍贯|老家|出生地|工作|入职|调到|岗位|上班|居住|定居|喜欢|偏好|爱好|认为|实测|判断|结论|状态|阶段|，|。|、|；|：|！|？|（|）|(|)|「|」|“|”|‘|’|\s/g;

function classifyAxis(text) {
  for (const [axis, re] of AXIS_RULES) if (re.test(text)) return axis;
  return 'unknown';
}

function subjectOf(text) {
  if (/我|本人|自己/.test(text)) return 'self';
  if (/他|她|朋友|同事|同学|父亲|母亲|爸爸|妈妈|家人|老师|老板/.test(text)) return 'other';
  return 'unknown';
}

function valueBigrams(text) {
  const clean = String(text).replace(STOP_WORDS, '');
  if (clean.length <= 1) return new Set([clean]);
  const grams = new Set();
  for (let i = 0; i < clean.length - 1; i++) grams.add(clean.slice(i, i + 2));
  return grams;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 判定一条新事实相对一条旧事实的处置。
 * @param {string} newText 新事实文本
 * @param {{id:string, what:string, valid_at?:string, repeat?:number}} oldFact 旧事实
 * @param {{at?:string}} opts
 * @returns {{verdict:'ADD'|'REAFFIRM'|'SUPERSEDE'|'UNVERIFIED', reason:string, writeFields:object}}
 */
export function judgeFact(newText, oldFact, opts = {}) {
  const oAxis = classifyAxis(oldFact.what);
  const nAxis = classifyAxis(newText);
  const oSubj = subjectOf(oldFact.what);
  const nSubj = subjectOf(newText);

  // 规矩 2：主体不同 → 不许跨主体覆盖
  if (oSubj !== 'unknown' && nSubj !== 'unknown' && oSubj !== nSubj) {
    return {
      verdict: 'UNVERIFIED',
      reason: `主体不同：旧事实主体=${oSubj}，新事实主体=${nSubj}；规则不允许跨主体覆盖旧条。`,
      writeFields: {},
    };
  }

  // 不同轴 → 并存
  if (nAxis !== oAxis) {
    return {
      verdict: 'ADD',
      reason: `不同轴：旧=${oAxis}，新=${nAxis}；两条事实可并存，不构成推翻。`,
      writeFields: {},
    };
  }

  const oVal = valueBigrams(oldFact.what);
  const nVal = valueBigrams(newText);
  const sameValue = jaccard(oVal, nVal) >= 0.5;

  // 同轴同值 → 重申
  if (sameValue) {
    return {
      verdict: 'REAFFIRM',
      reason: `同轴（${oAxis}）同值；新事实重申旧条，旧条保持有效，仅计数 +1。`,
      writeFields: { repeat: (oldFact.repeat || 0) + 1 },
    };
  }

  // 偏好轴：不同对象可并存，规则上不互相推翻
  if (oAxis === 'preference') {
    return {
      verdict: 'ADD',
      reason: `偏好轴不同对象：旧值与新值词面不相同；喜好可多条并存，规则上不互相推翻。`,
      writeFields: {},
    };
  }

  // 同轴不同值：必须有显式更正信号，或命中结论轴时间推进模板
  const correction = CORRECTION_MARKERS.test(newText);
  const timeAdvance = oAxis === 'conclusion'
    && ADVANCE_OLD_MARKERS.test(oldFact.what)
    && ADVANCE_NEW_MARKERS.test(newText);

  if (correction || timeAdvance) {
    const at = opts.at || new Date().toISOString();
    // 规矩 3：invalid_at ≥ valid_at；旧正文保留，另写改写正文
    const invalidAt = (oldFact.valid_at && at < oldFact.valid_at) ? oldFact.valid_at : at;
    const rewrittenBody = `曾：${oldFact.what}；直到 ${at}，被新事实取代：${newText}`;
    return {
      verdict: 'SUPERSEDE',
      reason: timeAdvance
        ? `同轴（conclusion）且时间推进：旧条带「先前认为」标记，新条带「实测/推翻」标记；判为旧结论被实测结论取代。`
        : `同轴（${oAxis}）且新事实带显式更正信号（调到/改成/不再/更正…）；旧值被新值取代。`,
      writeFields: {
        invalid_at: invalidAt,
        expired_at: null,
        supersedes: [oldFact.id],
        rewritten_body: rewrittenBody,
      },
    };
  }

  return {
    verdict: 'UNVERIFIED',
    reason: `同轴（${oAxis}）但新值与旧值不同，且新事实未带显式更正信号；规则判不准是否推翻，按保守原则不覆盖旧条。`,
    writeFields: {},
  };
}

/**
 * 对一批新事实跑旧事实集合：返回每条新事实的最佳匹配判定（只挑同轴候选里最接近的一条旧条比对）。
 */
export function judgeBatch(newFacts, oldFacts, opts = {}) {
  return newFacts.map((nf) => {
    const nAxis = classifyAxis(nf.what);
    const candidates = oldFacts.filter((of) => classifyAxis(of.what) === nAxis);
    let best = null;
    let bestSim = -1;
    for (const of of candidates) {
      const sim = jaccard(valueBigrams(nf.what), valueBigrams(of.what));
      if (sim > bestSim) { bestSim = sim; best = of; }
    }
    if (!best) return { verdict: 'ADD', reason: `无同轴旧事实；新事实独立入库。`, writeFields: {}, matched: null };
    const r = judgeFact(nf.what, best, opts);
    return { ...r, matched: best.id };
  });
}

// ---------- 回放：只在副本上落盘 ----------
function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/).filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function runReplay() {
  const realGraph = path.resolve(ROOT, 'workspace/state/neural-graph.json');
  const replayGraph = path.resolve(ROOT, 'workspace/state/extbrain/neural-graph.replay.json');
  const casesFile = path.resolve(ROOT, 'tools/loops/extbrain/cases-supersede.jsonl');
  const outFile = path.resolve(ROOT, 'workspace/state/extbrain/s5-replay.json');

  if (!fs.existsSync(realGraph)) throw new Error(`真源图不存在：${realGraph}`);
  fs.mkdirSync(path.dirname(replayGraph), { recursive: true });

  // 真源哈希先记下来，回放结束后再核对一次，证明一个字节没动
  const realShaBefore = sha256File(realGraph);

  // 规矩 2：复制副本，后续判定结果只写副本
  fs.copyFileSync(realGraph, replayGraph);
  const replay = JSON.parse(fs.readFileSync(replayGraph, 'utf8'));
  const byId = new Map((replay.nodes || []).map((n) => [n.id, n]));

  const cases = readJsonl(casesFile);
  const rows = [];
  let pass = 0;

  for (const c of cases) {
    const oldFact = c.old;
    const res = judgeFact(c.new.what, oldFact, { at: c.new.at });
    let mutated = null;

    // SUPERSEDE 且副本里存在同 id 节点：把失效字段写到副本节点；旧 what 原样保留
    if (res.verdict === 'SUPERSEDE') {
      const node = byId.get(oldFact.id);
      if (node) {
        Object.assign(node, res.writeFields);
        if (node.valid_at && node.invalid_at < node.valid_at) node.invalid_at = node.valid_at;
        mutated = { id: node.id, invalid_at: node.invalid_at, supersedes: node.supersedes };
      } else {
        mutated = { id: oldFact.id, note: '副本无同 id 节点；案例旧事实为画像取材，未改动副本节点' };
      }
    }

    const ok = res.verdict === c.expect;
    if (ok) pass++;
    rows.push({
      id: c.id,
      expect: c.expect,
      verdict: res.verdict,
      consistent: ok,
      reason: res.reason,
      old: oldFact,
      new: c.new,
      write_fields: res.writeFields,
      mutated,
      note: c.note || '',
    });
  }

  // 副本写回
  fs.writeFileSync(replayGraph, JSON.stringify(replay, null, 2), 'utf8');

  const realShaAfter = sha256File(realGraph);
  const staleCases = rows.filter((r) => !r.consistent).map((r) => r.id);

  const result = {
    meta: {
      step: 'S5',
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      node: process.version,
      cmd: 'node tools/loops/extbrain/fact-supersede.mjs --replay',
      real_source: realGraph,
      replay_copy: replayGraph,
      cases_file: casesFile,
      real_source_sha_before: realShaBefore,
      real_source_sha_after: realShaAfter,
      real_source_unchanged: realShaBefore === realShaAfter,
      rules: {
        axis: AXIS_RULES.map(([a]) => a),
        correction_markers: String(CORRECTION_MARKERS),
        advance_old: String(ADVANCE_OLD_MARKERS),
        advance_new: String(ADVANCE_NEW_MARKERS),
        same_value_jaccard: 0.5,
      },
    },
    summary: {
      n_cases: rows.length,
      pass,
      fail: rows.length - pass,
      stale_cases: staleCases,
      by_verdict: rows.reduce((m, r) => (m[r.verdict] = (m[r.verdict] || 0) + 1, m), {}),
    },
    rows,
  };

  fs.writeFileSync(outFile, JSON.stringify(result, null, 2), 'utf8');

  process.stdout.write([
    `[S5] 案例数=${rows.length} 一致=${pass} 不一致=${rows.length - pass}`,
    `判定分布=${JSON.stringify(result.summary.by_verdict)}`,
    `真源未改=${result.meta.real_source_unchanged}（sha ${realShaBefore.slice(0, 12)}…）`,
    `副本=${replayGraph}`,
    `落盘=${outFile}`,
  ].join('\n') + '\n');
}

if (process.argv[1] && process.argv[1].endsWith('fact-supersede.mjs')) {
  if (process.argv.includes('--replay')) runReplay();
  else if (process.argv.includes('--demo')) {
    const demo = [
      { old: { id: 'n1', what: '我在武汉工作，已入职武汉天谋光电' }, new: { what: '我调到上海了' } },
      { old: { id: 'n2', what: '我喜欢 Qt' }, new: { what: '我喜欢 C++' } },
    ];
    for (const d of demo) {
      const r = judgeFact(d.new.what, d.old);
      process.stdout.write(`${r.verdict}  ${d.old.what}  →  ${d.new.what}\n  ${r.reason}\n`);
    }
  }
}
