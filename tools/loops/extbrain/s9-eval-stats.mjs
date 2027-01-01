#!/usr/bin/env node
// s9-eval-stats.mjs —— 两个统计口径的可复算实现（修复单第 3 项④）
//
// 口径一：结论缺失率
//   每条结论挂 evidence:{kind,ref} 或标 none；kind ∈ json/jsonl 视为有可复算指针，
//   partial/none/unverified 视为缺失。学习卡 hypotheses 按 status：evidence=有，unverified/none=缺失。
//   输出 total / present / missing / missing_ratio。
//
// 口径二：同批两次胜负方向翻转率
//   逐题比对 judge-A / judge-B 两份结果的胜方方向（1/2/tie）；两边都非平且侧别不同 = 翻转。
//   任一边为 tie 记 undecided，不计入翻转；dry（无真实判词）状态记"待模型额度恢复后执行"。
//
// 用法：
//   缺失率：node tools/loops/extbrain/s9-eval-stats.mjs --missing --report S9-结项报告.json [--card 复盘-学习卡.json] --out missing.json
//   翻转率：node tools/loops/extbrain/s9-eval-stats.mjs --flip --judge-a A.jsonl --judge-b B.jsonl --out flip.json
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const readJsonl = (p) => { try { return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

const PRESENT_KINDS = new Set(['json', 'jsonl']);
const MISSING_KINDS = new Set(['partial', 'none', 'unverified']);
export { missingRate, flipRate };

// ---- 口径一：结论缺失率 ----
function missingRate(report, card) {
  const items = [];
  for (const c of report?.conclusions || []) {
    const kind = c.evidence?.kind || 'none';
    items.push({ key: c.key, kind, ref: c.evidence?.ref || null, missing: !PRESENT_KINDS.has(kind) });
  }
  for (const h of card?.hypotheses || []) {
    const present = h.status === 'evidence';
    items.push({ key: 'hypothesis:' + (h.dim || '?'), kind: present ? 'evidence' : 'unverified', ref: h.claim, missing: !present });
  }
  const total = items.length;
  const missing = items.filter(x => x.missing).length;
  return {
    scope: '报告 conclusions + 学习卡 hypotheses',
    total, present: total - missing, missing,
    missing_ratio: total ? +(missing / total).toFixed(3) : null,
    items,
    note: 'kind=json/jsonl 视为有可复算指针；partial/none/unverified 计入缺失。',
  };
}

// ---- 口径二：两次判分方向翻转率 ----
function sideOf(rec) {
  const w = String(rec.winner_overall ?? rec.dims?.memory?.winner ?? rec.winner ?? '').trim();
  if (w === '1' || w === '2') return w;
  if (w === 'tie') return 'tie';
  return 'undecided';
}
function flipRate(aRows, bRows) {
  const bByNo = new Map(bRows.map(r => [Number(r.no), r]));
  const dry = aRows.every(r => r.dry) || bRows.every(r => r.dry);
  const detail = [];
  let bothNonTie = 0, flipped = 0, undecided = 0, tieSide = 0;
  for (const ra of aRows) {
    const rb = bByNo.get(Number(ra.no));
    if (!rb) { detail.push({ no: ra.no, a: sideOf(ra), b: 'missing', flip: 'undecided' }); undecided++; continue; }
    const sa = sideOf(ra), sb = sideOf(rb);
    let flip = 'undecided';
    if (sa === 'undecided' || sb === 'undecided') { flip = 'undecided'; undecided++; }
    else if (sa === 'tie' || sb === 'tie') { flip = 'tie'; tieSide++; }
    else { bothNonTie++; if (sa !== sb) { flip = 'flip'; flipped++; } else flip = 'same'; }
    detail.push({ no: ra.no, a: sa, b: sb, flip });
  }
  const total = detail.length;
  return {
    total, both_non_tie: bothNonTie, flipped,
    flip_ratio: total ? +(flipped / total).toFixed(3) : null,
    flip_ratio_of_nontie: bothNonTie ? +(flipped / bothNonTie).toFixed(3) : null,
    tie_or_undecided: tieSide + undecided,
    detail,
    status: dry ? '待模型额度恢复后执行：当前为 dry 桩跑，无真实判词，翻转数/占比不作结论' : '已用两份真实判分计算',
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
if (argv.includes('--missing')) {
  const report = readJson(path.resolve(ROOT, argOf('--report', '')));
  const card = argOf('--card', '') ? readJson(path.resolve(ROOT, argOf('--card', ''))) : null;
  const out = missingRate(report, card);
  const op = argOf('--out', '');
  if (op) { fs.mkdirSync(path.dirname(path.resolve(ROOT, op)), { recursive: true }); fs.writeFileSync(path.resolve(ROOT, op), JSON.stringify(out, null, 2), 'utf8'); }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
} else if (argv.includes('--flip')) {
  const a = readJsonl(path.resolve(ROOT, argOf('--judge-a', '')));
  const b = readJsonl(path.resolve(ROOT, argOf('--judge-b', '')));
  const out = flipRate(a, b);
  const op = argOf('--out', '');
  if (op) { fs.mkdirSync(path.dirname(path.resolve(ROOT, op)), { recursive: true }); fs.writeFileSync(path.resolve(ROOT, op), JSON.stringify(out, null, 2), 'utf8'); }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
} else {
  console.error('用法：--missing [--report ... --card ... --out ...] 或 --flip [--judge-a ... --judge-b ... --out ...]');
  process.exit(2);
}
}
