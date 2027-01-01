#!/usr/bin/env node
// s9-isolation-selfcheck.mjs —— 隔离修复自检 harness（纯计算，不调真模型）
// 覆盖：lane valid 分列、全赢→正 / 全输→负回归、结构逐题 verdict、盲表消毒、
//       双裁判独立性、缺失率口径、翻转率口径。任一断言失败 → exit 1。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { computeVerdict } from './s9-report.mjs';
import { missingRate, flipRate } from './s9-eval-stats.mjs';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const ISO = path.join(ROOT, 'workspace/state/extbrain/s9r-20261225/isolation');
const SRC = path.join(ROOT, 'workspace/state/extbrain/s9-20261225b');
const results = [];
function check(id, name, pass, detail) { results.push({ id, name, pass, detail }); }
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// ---- C1 lane valid 分列：persona=0 / 模型三维=10 ----
{
  const lanes = ['memory', 'structure', 'function'].reduce((o, k) => (o[k] = { valid: 10, win: 7, lose: 1, tie: 2, missing: 0 }, o), {});
  const perLane = { valid: 0, win: 0, lose: 0, tie: 0, missing: 10 };
  const rates = { memory: 0.875, structure: 1, function: 1 };
  const r = computeVerdict({ lanes, perLane, rates, perRate: null, stRate: 0.667, eff: { pass: true }, problems: [], MIN_PAIRS: 5 });
  const badMin = r.why.some(w => /模型最少\s*0\s*对/.test(w));
  const hasPersona0 = r.why.some(w => /拟人\s*0\s*对/.test(w));
  check('C1', 'lane valid 分列：模型最少对不取拟人 0', !badMin && hasPersona0 && r.modelMinValid === 10 && r.personaValid === 0,
    { modelMinValid: r.modelMinValid, personaValid: r.personaValid, why: r.why });
}

// ---- C2 回归：人为全赢 → 正 ----
{
  const winLane = { valid: 10, win: 8, lose: 1, tie: 1, missing: 0 };
  const lanes = { memory: { ...winLane }, structure: { ...winLane }, function: { ...winLane } };
  const r = computeVerdict({ lanes, perLane: { ...winLane }, rates: { memory: 0.889, structure: 0.889, function: 0.889 }, perRate: 0.889, stRate: 0.8, eff: { pass: true }, problems: [], MIN_PAIRS: 5 });
  check('C2', '回归：全赢 → 正', r.verdict === '正', { verdict: r.verdict, why: r.why });
}

// ---- C3 回归：人为全输 → 负 ----
{
  const loseLane = { valid: 10, win: 1, lose: 8, tie: 1, missing: 0 };
  const lanes = { memory: { ...loseLane }, structure: { ...loseLane }, function: { ...loseLane } };
  const r = computeVerdict({ lanes, perLane: { ...loseLane }, rates: { memory: 0.111, structure: 0.111, function: 0.111 }, perRate: 0.111, stRate: 0.1, eff: { pass: false }, problems: [], MIN_PAIRS: 5 });
  check('C3', '回归：全输 → 负', r.verdict === '负', { verdict: r.verdict, why: r.why });
}

// ---- C4 结构逐题 verdict CSV + 阈值 ----
{
  const st = JSON.parse(fs.readFileSync(path.join(ISO, '结构.json'), 'utf8'));
  const csv = fs.readFileSync(path.join(ISO, 'struct-verdicts.csv'), 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const rows = csv.slice(1);
  const verdicts = rows.map(l => l.split(',').slice(-2, -1)[0].replace(/"/g, ''));
  const ok = st.pairs === 10 && st.aWin === 4 && st.bWin === 2 && st.tie === 4 && rows.length === 10
    && st.thresholds && verdicts.every(v => ['a_win', 'b_win', 'tie'].includes(v));
  check('C4', '结构逐题 verdict + 阈值落 CSV', ok, { pairs: st.pairs, aWin: st.aWin, bWin: st.bWin, tie: st.tie, csvRows: rows.length, thresholds: st.thresholds });
}

// ---- C5 盲表消毒：clean 0 命中 / 原表 3 处 / 台账 / 原答 sha 不动 ----
{
  const sanitize = path.join(ROOT, 'tools/loops/extbrain/s9-blind-sanitize.mjs');
  const clean = path.join(ISO, 'blind-clean.csv');
  const orig = path.join(SRC, 'blind/judge-1.csv');
  let cleanPass = false, origHits = 0;
  try { execFileSync('node', [sanitize, '--lint', clean]); cleanPass = true; } catch (e) { cleanPass = false; }
  try { execFileSync('node', [sanitize, '--lint', orig]); } catch (e) {
    const out = String(e.stderr || e.stdout || '');
    origHits = (out.match(/no=/g) || []).length;
  }
  const ledger = fs.readFileSync(path.join(ISO, 'ledger.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
  const aBefore = 'd843b70b836abc3bea73c6b8d5527880a53df1efa3ecbc1b149f2322ca1412d5';
  const bBefore = '224d3c07e81da95ed676faf3dfd29bf329db21e66fcd7ccf683a51be13fcdddf';
  const aNow = sha(path.join(SRC, 'arm-random-big.jsonl')), bNow = sha(path.join(SRC, 'arm-gate.jsonl'));
  const untouched = aNow === aBefore && bNow === bBefore;
  check('C5', '盲表消毒：clean 0 命中、原表 3 处、台账齐全、原答未动', cleanPass && origHits === 3 && ledger.length === 5 && untouched,
    { cleanPass, origHits, ledgerEntries: ledger.length, originUntouched: untouched, aNow, bNow });
}

// ---- C6 双裁判独立性：sha 不同 + diff>0，同模型不同源标 unverified ----
{
  const fa = path.join(ISO, 'judge-A-scores.jsonl'), fb = path.join(ISO, 'judge-B-scores.jsonl');
  const sa = sha(fa), sb = sha(fb);
  const ta = fs.readFileSync(fa, 'utf8').split(/\r?\n/).filter(Boolean);
  const tb = fs.readFileSync(fb, 'utf8').split(/\r?\n/).filter(Boolean);
  const bSet = new Set(tb); const aSet = new Set(ta);
  const diff = ta.filter(x => !bSet.has(x)).length + tb.filter(x => !aSet.has(x)).length;
  const recA = JSON.parse(ta[0]);
  const ok = sa !== sb && diff > 0 && recA.source === 'same-model-different-prompt';
  check('C6', '双裁判文件分离：sha 不同 + diff>0；同模型不同源标 unverified', ok,
    { shaA: sa, shaB: sb, diffLines: diff, source: recA.source, modelA: recA.model, modelB: JSON.parse(tb[0]).model, dry: !!recA.dry });
}

// ---- C7 缺失率口径（合成）----
{
  const report = { conclusions: [
    { key: 'x', evidence: { kind: 'json', ref: '结构.json' } },
    { key: 'y', evidence: { kind: 'jsonl', ref: 'judge' } },
    { key: 'z', evidence: { kind: 'none', ref: '缺' } },
  ] };
  const m = missingRate(report, null);
  check('C7', '缺失率口径：2 有指针 / 1 缺失 → 0.333', m.total === 3 && m.missing === 1 && m.missing_ratio === 0.333, m);
}

// ---- C8 翻转率口径（合成）----
{
  const A = [{ no: 1, winner_overall: '1' }, { no: 2, winner_overall: '2' }, { no: 3, winner_overall: 'tie' }];
  const B = [{ no: 1, winner_overall: '2' }, { no: 2, winner_overall: '2' }, { no: 3, winner_overall: 'tie' }];
  const f = flipRate(A, B);
  check('C8', '翻转率口径：1 翻转 / 2 非平 / 1 平', f.flipped === 1 && f.both_non_tie === 2 && f.total === 3, f);
}

// ---- C9 真实旧批缺失率（旧报告无 conclusions 字段，标 unverified）----
{
  const oldReport = JSON.parse(fs.readFileSync(path.join(SRC, 'S9-结项报告.json'), 'utf8'));
  const m = missingRate(oldReport, null);
  check('C9', '旧批缺失率：旧报告未挂 evidence 指针 → 口径待新报告复算（unverified）', Array.isArray(oldReport.conclusions) === false,
    { conclusionsPresent: Array.isArray(oldReport.conclusions), note: '旧报告无 conclusions 字段；B-口径手算 partial+none 占比 27.3%/30.4% 仅作旁证，unverified。' });
}

const pass = results.every(r => r.pass);
const out = { at: new Date().toISOString(), all_pass: pass, results };
fs.mkdirSync(ISO, { recursive: true });
fs.writeFileSync(path.join(ISO, '自检证据.json'), JSON.stringify(out, null, 2), 'utf8');
for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.id} ${r.name}`);
if (!pass) process.exit(1);
console.log('自检全部通过');
