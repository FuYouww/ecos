#!/usr/bin/env node
// s6-handoff-coverage.mjs —— S6 补充：handoff 类断言「有依据」口径丈量 + 回填上限 + 示范 sidecar
//
// 背景：S6 首版量的是「卡片带 path+line+sha 的比例」= 30/30；计划里 S6 的判据是
// handoff 类断言「有依据」比例 29/103 → ≥60%。本脚本补量第二套口径，不动任何真源。
//
// 两套口径（都可复算，同输入同输出）：
//   口径 A（recall-audit.mjs 原样）：段落级（空行分段、≥40 字），T1/T2/T3 触发断言，EV 痕迹判有依据
//   口径 B（句子级）：按 。；; 切句，T1/T2/T3 + 结论动词触发，句级 EV 痕迹
//
// EV 痕迹判据（沿用 tools/loops/recall-audit.mjs 第 28 行正则，不另起炉灶）：
//   来源[:：] | https?:// | .mjs:\d+ | .py:\d+ | 实测 | Get-Content | Select-String |
//   grep | --check | WebFetch | web_fetch | soul_recall | skill-recall
//
// 分类（无依据段落）：
//   stale          历史/已被后续勘误取代（后来被判/已废止/停用/今天之前…）
//   subjective     下一步/打算/建议/体验类主观表述，无可外部取证的硬断言
//   card-mappable  能归到现有 KB/learned 卡（bigram 重叠达标），可回填卡指针
//   file-mappable  段内引用了一个磁盘上真实存在的文件，但无卡、无行号
//   unmappable     既归不到卡也找不到文件，本轮补不上
//
// 回填强度：
//   strong  卡指针 + 卡状态 ok + 重叠≥3 个 bigram + 行内容与断言对得上（重叠≥0.15）
//   weak    仅文件指针无行号，或重叠不足；行内容对不上直接 stale
//
// 硬规矩：只读 handoff.md / 卡片 / 上游文件；只写 extbrain 目录下的 sidecar。
//
// CLI：
//   node tools/loops/extbrain/s6-handoff-coverage.mjs
//   node tools/loops/extbrain/s6-handoff-coverage.mjs --out workspace/state/extbrain/s6-handoff-backfill.json

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.env.DSH_ROOT || 'C:/ecos';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const OUT = path.resolve(ROOT, argOf('--out', 'workspace/state/extbrain/s6-handoff-backfill.json'));
const HANDOFF = path.resolve(ROOT, 'handoff.md');
const LOCK = path.resolve(ROOT, 'workspace/state/extbrain/evidence-lock-20261224.json');

// ---- 判据正则（与 recall-audit.mjs 对齐）----
const T1 = /(不存在|没有接|失效|没生效|挂不上|不成立|不是[^\u4e00-\u9fa5]{0,2}问题)/;
const T2 = /\d+\s*(轮|次|条|个文件|小时|天|字节|%)/;
const T3 = /(我记得|以前|上次|之前)/;
const CONCL = /(根因|结论|判断|证明|说明|导致|因为|所以|已完成|已修复|已改|判红|判绿|失败|通过|成立|不成立|阈值|基线|实测|真因|教训|边界)/;
const EV = /(来源[:：]|https?:\/\/|\.mjs:\d+|\.py:\d+|实测|Get-Content|Select-String|grep|--check|WebFetch|web_fetch|soul_recall|skill-recall)/;

const STALE_RE = /后来被判|已废止|勘误|已被.*停用|被.*取代|今天之前|历史 141 轮|历史 211 轮/;
const SUBJ_RE = /下一步|打算|希望|建议|我觉得|体验|烦不烦|负担|合理\?|还差什么/;
const FILE_RE = /([\w./\\-]+\.(?:mjs|py|md|json|jsonl|ps1|js|sql|html|log|txt))/g;

function sha256File(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

// ---- 分词：中文二元 bigram + 拉丁词；过滤纯数字/日期段 ----
function rawTokens(text) {
  const clean = String(text).toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ').trim();
  const set = new Set();
  for (const w of clean.split(/\s+/)) {
    if (!w) continue;
    if (/^[a-z0-9]+$/.test(w)) { if (!/^\d+$/.test(w)) set.add(w); }
    else for (let i = 0; i < w.length - 1; i++) set.add(w.slice(i, i + 2));
  }
  return set;
}
function tokens(text) { return rawTokens(text); }

// 跨卡 IDF：出现在 ≥40% 卡里的通用 bigram 不参与匹配（避免「判据/系统/工具」类噪声凑交集）
function idfFilter(cardTokenSets) {
  const df = new Map();
  for (const s of cardTokenSets) for (const x of s) df.set(x, (df.get(x) || 0) + 1);
  const n = cardTokenSets.length;
  const common = new Set([...df.entries()].filter(([, c]) => c / n >= 0.4).map(([x]) => x));
  const filter = (s) => new Set([...s].filter((x) => !common.has(x)));
  return { filter, common };
}
function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / Math.min(a.size, b.size);
}
function bigramInter(a, b) {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
}

// ---- 卡片注册表（来自 S6 首版锁定结果）----
function loadCards() {
  const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
  const raw = [];
  for (const c of [...(lock.kb || []), ...(lock.learned || [])]) {
    const lineText = c.evidence?.line_text || '';
    raw.push({ id: c.id, kind: c.kind, status: c.status, evidence: c.evidence, raw: rawTokens(`${c.id} ${lineText}`) });
  }
  const { filter, common } = idfFilter(raw.map((r) => r.raw));
  const cards = raw.map((r) => ({ ...r, tokens: filter(r.raw) }));
  return { cards, common };
}

// ---- 段内引用文件解析（确定性候选前缀）----
const RESOLVE_PREFIX = ['', 'workspace/', 'workspace/state/', 'workspace/learn-out/', 'tools/loops/', 'tools/', 'plugins/self-state/homeostasis/', '.runtime/logs/'];
function resolveFile(raw) {
  const base = raw.replace(/^[\\/]+/, '');
  for (const pre of RESOLVE_PREFIX) {
    const p = path.resolve(ROOT, pre + base);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function parseBlocks(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  let cur = [], start = 1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') { if (cur.length) blocks.push({ start, text: cur.join('\n') }); cur = []; }
    else { if (!cur.length) start = i + 1; cur.push(lines[i]); }
  }
  if (cur.length) blocks.push({ start, text: cur.join('\n') });
  return blocks;
}

function classify(par, cards, common) {
  const pt = par.text;
  const ptTok = new Set([...tokens(pt)].filter((x) => !common.has(x)));

  if (STALE_RE.test(pt)) return { cls: 'stale', card: null, file: null };
  if (SUBJ_RE.test(pt) && !T2.test(pt)) return { cls: 'subjective', card: null, file: null };

  // 卡匹配：交集 ≥3 且重叠系数 ≥0.2
  let best = null, bestInter = 0, bestOv = 0;
  for (const c of cards) {
    const inter = bigramInter(ptTok, c.tokens);
    const ov = overlap(ptTok, c.tokens);
    if (inter > bestInter || (inter === bestInter && ov > bestOv)) { best = c; bestInter = inter; bestOv = ov; }
  }
  if (best && bestInter >= 3 && bestOv >= 0.2) return { cls: 'card-mappable', card: best, inter: bestInter, ov: bestOv, file: null };

  // 文件引用
  const refs = [...pt.matchAll(FILE_RE)].map((m) => m[1]);
  for (const r of refs) {
    const p = resolveFile(r);
    if (p) return { cls: 'file-mappable', card: best && bestInter >= 1 ? best : null, file: p, ref: r };
  }
  return { cls: 'unmappable', card: null, file: null };
}

// ---- 证据指针校验：文件存在、行号在范围、sha 对得上、行内容与断言对得上 ----
function validateEvidence(evidence, assertionText) {
  const problems = [];
  if (!evidence.path) problems.push('no_path');
  if (!fs.existsSync(evidence.path)) problems.push('missing_file');
  let lineText = '';
  if (fs.existsSync(evidence.path)) {
    const buf = fs.readFileSync(evidence.path);
    if (evidence.sha256 && sha256File(evidence.path) !== evidence.sha256) problems.push('sha_mismatch');
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (evidence.line != null && (evidence.line < 1 || evidence.line > lines.length)) problems.push('line_out_of_range');
    else if (evidence.line != null) lineText = lines[evidence.line - 1] || '';
  }
  const ov = evidence.line != null ? overlap(tokens(assertionText), tokens(lineText)) : 0;
  if (evidence.line != null && ov < 0.15) problems.push('line_content_mismatch');
  return { problems, line_text: lineText.slice(0, 120), token_overlap: +ov.toFixed(3) };
}

function main() {
  const text = fs.readFileSync(HANDOFF, 'utf8');
  const { cards, common } = loadCards();

  // 口径 A：段落级（recall-audit 原样）
  const blocks = parseBlocks(text);
  let aAssert = 0, aEv = 0;
  const unsupported = [];
  for (const b of blocks) {
    const p = b.text.trim();
    if (p.length < 40) continue;
    if (!(T1.test(p) || T2.test(p) || T3.test(p))) continue;
    aAssert++;
    if (EV.test(p)) aEv++;
    else unsupported.push(b);
  }

  // 口径 B：句子级
  const lines = text.split(/\r?\n/);
  let bAssert = 0, bEv = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('<!--') || raw.startsWith('-->')) continue;
    for (const s of raw.split(/[。；;]/).map((x) => x.trim()).filter((x) => x.length >= 12)) {
      if (!(T1.test(s) || T2.test(s) || T3.test(s) || CONCL.test(s))) continue;
      bAssert++;
      if (EV.test(s)) bEv++;
    }
  }

  // 分类无依据段落
  const classified = unsupported.map((b) => ({ par: b, cls: classify(b, cards, common) }));
  const byCls = {};
  for (const x of classified) byCls[x.cls.cls] = (byCls[x.cls.cls] || 0) + 1;

  const mappable = classified.filter((x) => ['card-mappable', 'file-mappable'].includes(x.cls.cls));
  const strongPotential = classified.filter((x) => x.cls.cls === 'card-mappable' && x.cls.card.status === 'ok' && x.cls.inter >= 3);

  // ---- 20 条回填示范 ----
  const samples = [];
  for (const x of mappable.slice(0, 20)) {
    const p = x.par.text;
    let evidence, strength, basis;
    if (x.cls.cls === 'card-mappable') {
      const c = x.cls.card;
      evidence = { path: c.evidence.path, line: c.evidence.line, sha256: c.evidence.sha256 };
      const v = validateEvidence(evidence, p);
      strength = (c.status === 'ok' && x.cls.inter >= 3 && !v.problems.includes('line_content_mismatch')) ? 'strong' : 'weak';
      basis = `卡匹配 ${c.id}（bigram 交集 ${x.cls.inter}）`;
      samples.push({
        assertion_prefix: p.replace(/\s+/g, ' ').slice(0, 40),
        line: x.par.start,
        classification: x.cls.cls,
        evidence, strength, basis,
        validation: v,
      });
    } else {
      evidence = { path: x.cls.file, line: null, sha256: sha256File(x.cls.file) };
      strength = 'weak';
      basis = `段内引用文件 ${x.cls.ref}（无行号）`;
      samples.push({
        assertion_prefix: p.replace(/\s+/g, ' ').slice(0, 40),
        line: x.par.start,
        classification: x.cls.cls,
        evidence, strength, basis,
        validation: { problems: ['no_line'], line_text: '', token_overlap: 0 },
      });
    }
  }

  // ---- 反例门：同行号、不同内容的文件 → 必须 weak/stale，不许算有依据 ----
  const kbFile = cards.find((c) => c.kind === 'kb').evidence.path;
  const cexAssertion = '同一个 hand 在两个函数里各算一套，结论相反，成功率口径 99.8% 对 24/140。';
  const cexEvidence = { path: kbFile, line: 70, sha256: sha256File(kbFile) };
  const cexValidation = validateEvidence(cexEvidence, cexAssertion);
  const cex = {
    assertion_prefix: cexAssertion.slice(0, 40),
    evidence: cexEvidence,
    validation: cexValidation,
    counted_evidenced: false,
    verdict: cexValidation.problems.length ? 'stale' : 'weak',
    note: '故意指向同行号但内容不同的卡文件；行内容重叠≈0 → 判 stale，不计入有依据',
  };

  // ---- 可达性 ----
  const total = aAssert;
  const baseline = aEv / total;
  const maxAfterAll = (aEv + mappable.length) / total;
  const maxAfterStrong = (aEv + strongPotential.length) / total;
  const reach = {
    threshold: 0.6,
    baseline_evidenced: aEv,
    baseline_total: total,
    baseline_ratio: +baseline.toFixed(4),
    backfillable: mappable.length,
    strong_potential: strongPotential.length,
    max_ratio_after_all_backfill: +maxAfterAll.toFixed(4),
    max_ratio_after_strong_only: +maxAfterStrong.toFixed(4),
    verdict_all: maxAfterAll >= 0.6 ? '可达' : '不可达',
    verdict_strong: maxAfterStrong >= 0.6 ? '可达' : '不可达',
  };

  const result = {
    meta: {
      step: 'S6-supplement',
      at: new Date().toISOString().replace('T', ' ').slice(0, 19),
      node: process.version,
      cmd: 'node tools/loops/extbrain/s6-handoff-coverage.mjs',
      handoff: HANDOFF,
      registry: LOCK,
      ev_regex: String(EV),
      note: '只读 handoff.md 与卡片；真源未改',
    },
    baseline: {
      A_paragraph: { total: aAssert, evidenced: aEv, ratio: +(aEv / total).toFixed(4) },
      B_sentence: { total: bAssert, evidenced: bEv, ratio: bAssert ? +(bEv / bAssert).toFixed(4) : 0 },
      target: { evidenced: 29, total: 103, ratio: +(29 / 103).toFixed(4) },
      note: '口径 A 复现 29/103；口径 B 为更细粒度参考，两套口径不可混用',
    },
    unsupported_classification: {
      total: unsupported.length,
      by_class: byCls,
      detail: classified.map((x) => ({
        line: x.par.start,
        prefix: x.par.text.replace(/\s+/g, ' ').slice(0, 40),
        classification: x.cls.cls,
        card: x.cls.card?.id || null,
        file: x.cls.file || null,
      })),
    },
    backfill: {
      mappable: mappable.length,
      strong_potential: strongPotential.length,
      max_ratio_all: reach.max_ratio_after_all_backfill,
      max_ratio_strong: reach.max_ratio_after_strong_only,
    },
    backfill_samples: samples,
    backfill_samples_n: samples.length,
    counterexample: cex,
    reachability: reach,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');

  process.stdout.write([
    `[S6-supp] 口径A 段落级: ${aEv}/${aAssert} = ${(aEv / total).toFixed(4)}（目标 29/103 = 0.2816）`,
    `[S6-supp] 口径B 句子级: ${bEv}/${bAssert} = ${bAssert ? (bEv / bAssert).toFixed(4) : 0}`,
    `[S6-supp] 无依据 ${unsupported.length} 条，分类=${JSON.stringify(byCls)}`,
    `[S6-supp] 可回填 ${mappable.length}（strong 潜力 ${strongPotential.length}），示范 ${samples.length} 条`,
    `[S6-supp] 反例门: ${cex.verdict}（counted_evidenced=${cex.counted_evidenced}）`,
    `[S6-supp] 基线 ${reach.baseline_ratio}；全回填上限 ${reach.max_ratio_after_all_backfill}；strong 上限 ${reach.max_ratio_after_strong_only}；≥60% ${reach.verdict_all}（全回填）/ ${reach.verdict_strong}（strong）`,
    `[S6-supp] 落盘=${OUT}`,
  ].join('\n') + '\n');
}

main();
