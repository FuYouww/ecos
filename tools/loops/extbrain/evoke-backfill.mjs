#!/usr/bin/env node
// tools/loops/extbrain/evoke-backfill.mjs —— 外脑融合 S4：中文寻址覆盖率回填（sidecar）
//
// 做什么：
//   对「evoke.mjs --coverage」里唤不到的节点，从**文件里真实存在的中文**抽取 1–3 个别名候选，
//   只写 sidecar（本文件产物），不改动 evoke.mjs 等任何已有真源。
//
// 别名来源（仅限这四类，逐条可追到 源文件 + 行号）：
//   ① Markdown H1 标题 / frontmatter description / 首段正文
//   ② 代码文件首行中文注释（.mjs/.js/.py/.ps1/.cmd/.sh），Python 模块 docstring
//   ③ package.json / json / jsonl 的 description 类字段
//   ④ （已由 evoke.mjs 自带）body.json registry 与 plugins/*/package.json description —— 本脚本只复算不重写
//
// 硬规矩（继承用户规矩）：
//   · 只读真源：除 sidecar 产物外不写任何已有文件；删掉 sidecar 必须完全回到 16.0% 基线。
//   · 不许凭节点名臆造语义：抽不到真实中文就记 skip，不为凑覆盖率硬造别名。
//   · 保守优先：别名正确率 > 覆盖率数字；跨节点冲突（同一个词在多个节点出现）一律拒绝。
//
// 用法：
//   node tools/loops/extbrain/evoke-backfill.mjs            # 生成两份 sidecar 产物
//   node tools/loops/extbrain/evoke-backfill.mjs --selftest # 四类非法输入反例门自检
//
// 产物：
//   workspace/state/extbrain/aliases-backfill.json
//   workspace/state/extbrain/s4-coverage.json

import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../_root.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// 0. 口径常量（与 evoke.mjs --coverage 对齐，不在旧量具上优化新指标）
// ─────────────────────────────────────────────────────────────────────────────
const EDGES = path.join(ROOT, 'workspace/state/edge-table.jsonl');
const OUT_ALIASES = path.join(ROOT, 'workspace/state/extbrain/aliases-backfill.json');
const OUT_COVERAGE = path.join(ROOT, 'workspace/state/extbrain/s4-coverage.json');

// 运行时产物目录：不计入「有效知识」分母（按目录前缀匹配）。
// 前两类是任务点名的运行时目录；plugins/ai-bridge/state/ 是评审运行记录，同属运行时产物，一并剔除并在报告单列。
const RUNTIME_DIRS = ['workspace/state/', 'workspace/tmp/', 'plugins/ai-bridge/state/'];
// 第三方/vendor 目录：非本人撰写，不抽取中文做别名，避免语义错配。
const VENDOR_DIRS = ['tools/vendor/'];
const MAX_ALIASES_PER_NODE = 3;

const zhRuns = (s) => String(s || '').match(/[\u4e00-\u9fa5]{2,}/g) || [];
const ZH = /[\u4e00-\u9fa5]/;
const nowISO = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

// ── 片段/弱词过滤（保守优先：抽出来的别名必须能标识这个节点，动词碎片、泛词一律不收）──
const START_STOP = new Set([...'的了在是把被让给它我你他这那和与或并不没上下里后前段格件表个一二三四装含只再又还也都就才会能要想看写读跑用做走放拿开关加减补删改接连起停生收发管查清别已之其先后先现追而认摸式留今拦项行各']);
const END_STOP = new Set([...'在了到着过的地得上下里中后前段件表格第把补现告知见它之其来去条次装意明份传个录挡绿红']);
const STOP_PREFIX = ['为什么', '怎么', '什么', '如何', '是否', '哪些', '能否', '否则', '先写', '自己', '两份', '永远', '然后', '又是', '之前', '以及', '以前', '当前'];
const STOP_CONTAINS = ['怎么', '为什么', '如何', '是否', '哪些', '能否', '什么'];
const GENERIC = new Set(['合计', '规则', '状态', '结果', '问题', '说明', '备注', '类型', '渠道', '能力', '条目', '文件', '目录', '时间', '地点', '原因', '目的', '方式', '步骤', '全部', '一般', '当前', '相关', '不完善', '临时测量', '学习笔记', '完整版', '子系统', '项目对照', '摘要骨架', '摘要', '客户端', '本机实测', '部分可行', '今晚这一场', '行摘要', '项只有']);
function goodRun(run) {
  if (typeof run !== 'string' || run.length < 3) return false;          // 硬下限：3 字起（2 字碎片误配率高，宁可不收）
  if (GENERIC.has(run)) return false;
  if (START_STOP.has(run[0])) return false;
  if (END_STOP.has(run[run.length - 1])) return false;
  if (STOP_PREFIX.some((p) => run.startsWith(p))) return false;
  if (STOP_CONTAINS.some((p) => run.includes(p))) return false;
  return true;
}
// 从一批候选里按「来源优先级 + 长度」收敛成最多 max 条的干净别名
function cleanRuns(runs, line, method, sourceFile, max, minLen = 3) {
  const seen = new Set();
  const out = [];
  const ordered = [...runs].sort((a, b) => b.length - a.length);
  for (const r of ordered) {
    if (r.length < minLen || !goodRun(r) || seen.has(r)) continue;
    seen.add(r);
    out.push({ alias: r, method, source_file: sourceFile, line });
    if (out.length >= max) break;
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. 复算 evoke.mjs 现有覆盖口径（registry + plugins package.json description）
// ─────────────────────────────────────────────────────────────────────────────
function readJsonish(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
}

function loadExistingAlias(all) {
  const alias = new Map(); // 中文词 -> 节点
  // ① body.json registry
  try {
    const bodyP = path.join(ROOT, 'workspace/state/body.json');
    if (fs.existsSync(bodyP)) {
      const reg = readJsonish(bodyP).registry || {};
      for (const [k, v] of Object.entries(reg)) {
        const hit = [...all].find((n) => path.basename(n) === k);
        if (!hit) continue;
        for (const w of zhRuns(v)) alias.set(w, hit);
      }
    }
  } catch (e) { /* 与 evoke.mjs 一致：失败静默，--debug-alias 才出声 */ }
  // ② plugins/*/package.json description
  try {
    const pdir = path.join(ROOT, 'plugins');
    if (fs.existsSync(pdir)) {
      for (const d of fs.readdirSync(pdir)) {
        const pj = path.join(pdir, d, 'package.json');
        if (!fs.existsSync(pj)) continue;
        const meta = readJsonish(pj);
        const pref = 'plugins/' + d + '/';
        const hit = [...all].find((n) => n.startsWith(pref) || n === pref.slice(0, -1));
        if (!hit) continue;
        for (const w of zhRuns(meta.description)) alias.set(w, hit);
      }
    }
  } catch (e) { /* 同上 */ }
  return alias;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. 单文件中文抽取（返回候选：{ alias, method, source_file, line }，按来源优先级排序）
// ─────────────────────────────────────────────────────────────────────────────
function extractMd(lines, sourceFile, allowPara) {
  const out = [];
  let bodyStart = 0;
  // frontmatter：--- ... --- 里的 description 字段
  if (lines[0] && lines[0].trim() === '---') {
    let i = 1;
    while (i < lines.length && lines[i].trim() !== '---') i++;
    for (let j = 1; j < i; j++) {
      const m = lines[j].match(/^\s*description\s*:\s*"?(.*?)"?\s*$/);
      if (m) out.push(...cleanRuns(zhRuns(m[1]), j + 1, 'md:frontmatter:description', sourceFile, 1));
    }
    bodyStart = i + 1;
  }
  // H1 标题（最多 2 条）
  for (let i = bodyStart; i < lines.length; i++) {
    const m = lines[i].match(/^#\s+(.+)$/);
    if (m) { out.push(...cleanRuns(zhRuns(m[1]), i + 1, 'md:h1', sourceFile, 2)); break; }
  }
  // 首段正文（仅 README 允许；普通 md 正文是叙事散文，碎片误配率高，不收）
  if (allowPara) {
    for (let i = bodyStart; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*#/.test(l) || l.trim() === '' || /^\s*[>|]/.test(l)) continue;
      const runs = zhRuns(l);
      if (runs.length) { out.push(...cleanRuns(runs, i + 1, 'md:para', sourceFile, 1, 4)); break; }
    }
  }
  return out;
}

function extractCode(lines, text, ext, sourceFile) {
  const out = [];
  const max = Math.min(lines.length, 25);
  const isHash = ext === '.py' || ext === '.ps1' || ext === '.sh' || ext === '.cmd';
  for (let i = 0; i < max; i++) {
    const l = lines[i];
    let cmt = null;
    if (isHash) {
      const m = l.match(/^\s*#+\s?(.*)$/);
      if (m) cmt = m[1];
    } else {
      let m = l.match(/^\s*\/\/\s?(.*)$/);
      if (m) cmt = m[1];
      if (cmt == null) { m = l.match(/^\s*\/\*+\s?(.*?)\*\/?\s*$/); if (m) cmt = m[1]; }
    }
    if (cmt != null) {
      const runs = zhRuns(cmt);
      if (runs.length) { out.push(...cleanRuns(runs, i + 1, 'code:comment', sourceFile, 1, 4)); break; }
    }
  }
  // Python 模块 docstring（取首个三引号块首行）
  if (ext === '.py') {
    const idx = text.indexOf('"""');
    if (idx >= 0) {
      const after = text.slice(idx + 3);
      const m = after.match(/^\s*(.+?)\s*"""/);
      if (m) {
        const line = text.slice(0, idx).split(/\r?\n/).length;
        out.push(...cleanRuns(zhRuns(m[1]), line, 'py:docstring', sourceFile, 1));
      }
    }
  }
  return out;
}

function pickDescriptionFields(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['description', 'title', 'summary', 'desc', 'head']) {
    if (typeof obj[k] === 'string') {
      const runs = zhRuns(obj[k]);
      if (runs.length) return { runs, method: 'json:' + k };
    }
  }
  return null;
}

function extractJson(text, sourceFile) {
  let data;
  try { data = JSON.parse(text); } catch { return []; }
  const p = pickDescriptionFields(data);
  if (p) return cleanRuns(p.runs, 1, p.method, sourceFile, 1);
  if (Array.isArray(data)) {
    for (const row of data.slice(0, 3)) {
      const q = pickDescriptionFields(row);
      if (q) return cleanRuns(q.runs, 1, q.method, sourceFile, 1);
    }
  }
  return [];
}

function extractJsonl(text, sourceFile) {
  const first = text.split(/\r?\n/).filter(Boolean)[0];
  if (!first) return [];
  try {
    const o = JSON.parse(first);
    const p = pickDescriptionFields(o);
    return p ? cleanRuns(p.runs, 1, p.method, sourceFile, 1) : [];
  } catch { return []; }
}

function extractCandidates(node) {
  const p = path.join(ROOT, node);
  if (!fs.existsSync(p)) return { candidates: [], skip: { reason: 'not_on_disk', detail: '文件不存在于磁盘' } };
  let buf;
  try { buf = fs.readFileSync(p); } catch (e) { return { candidates: [], skip: { reason: 'read_error', detail: String(e && e.message || e) } }; }
  if (buf.length === 0) return { candidates: [], skip: { reason: 'empty_file', detail: '空文件' } };
  if (buf.subarray(0, Math.min(1024, buf.length)).includes(0)) {
    return { candidates: [], skip: { reason: 'binary', detail: '含空字节，按二进制处理' } };
  }
  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);
  const ext = path.extname(node).toLowerCase();

  let candidates = [];
  // md: 只取 H1 标题与 frontmatter description；正文/首段是叙事散文，碎片误配率高，规则上不收。
  if (ext === '.md') candidates = extractMd(lines, node, false);
  else if (ext === '.json') candidates = extractJson(text, node);
  else if (ext === '.jsonl') candidates = extractJsonl(text, node);
  else if (['.mjs', '.js', '.cjs', '.py', '.ps1', '.cmd', '.sh'].includes(ext)) candidates = extractCode(lines, text, ext, node);
  else candidates = [];

  if (!candidates.length) return { candidates: [], skip: { reason: 'no_chinese', detail: '允许来源中未抽到长度≥2 的中文片段' } };
  return { candidates, skip: null };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. 校验器：四类非法输入拒绝并计数
// ─────────────────────────────────────────────────────────────────────────────
//  ctx: { nodes:Set, existing:Set(已有别名), owners:Map<alias,node>, local:Map<node,Set> }
//  返回 { ok, reason }：reason ∈ bad_node / too_short / duplicate / ambiguous
function validateCandidate(node, cand, ctx) {
  if (!ctx.nodes.has(node)) return { ok: false, reason: 'bad_node' };
  const alias = cand.alias;
  if (typeof alias !== 'string' || alias.length < 2) return { ok: false, reason: 'too_short' };
  if (ctx.existing.has(alias)) return { ok: false, reason: 'existing_overlap' };
  const owner = ctx.owners.get(alias);
  if (owner === node) return { ok: false, reason: 'duplicate' };        // 同一节点重复
  if (owner != null) return { ok: false, reason: 'ambiguous' };          // 跨节点冲突
  if (ctx.local.get(node)?.has(alias)) return { ok: false, reason: 'duplicate' };
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. 主流程：枚举 dead 节点 → 抽候选 → 冲突闸门 → 落盘
// ─────────────────────────────────────────────────────────────────────────────
function build() {
  if (!fs.existsSync(EDGES)) { console.error('边表不存在：' + EDGES); process.exit(1); }
  const rows = fs.readFileSync(EDGES, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const all = new Set();
  for (const r of rows) { all.add(r.from); all.add(r.to); }

  const existingAlias = loadExistingAlias(all);
  const existing = new Set(existingAlias.keys());
  const zhNamed = new Set([...all].filter((n) => ZH.test(path.basename(n))));
  const covered = new Set(existingAlias.values());
  const reachableBefore = new Set([...zhNamed, ...covered]);
  const dead = [...all].filter((n) => !reachableBefore.has(n));

  const ctx = { nodes: all, existing, owners: new Map(), local: new Map() };
  const rejected = { bad_node: 0, duplicate: 0, ambiguous: 0, too_short: 0, existing_overlap: 0 };
  const skipped = { empty_file: 0, no_chinese: 0, vendor_third_party: 0, binary: 0, ambiguous_only: 0, not_on_disk: 0, read_error: 0 };

  const nodeEntries = {};
  const recovered = [];
  let aliasesTotal = 0;

  for (const node of dead) {
    const entry = { aliases: [], skipped: null };

    // vendor / 第三方目录：不抽中文做别名
    if (VENDOR_DIRS.some((v) => node.startsWith(v))) {
      entry.skipped = { reason: 'vendor_third_party', detail: 'tools/vendor 第三方代码，非本人撰写，不做中文别名' };
      skipped.vendor_third_party++;
      nodeEntries[node] = entry;
      continue;
    }

    const { candidates, skip } = extractCandidates(node);
    if (skip) {
      entry.skipped = skip;
      skipped[skip.reason] = (skipped[skip.reason] || 0) + 1;
      nodeEntries[node] = entry;
      continue;
    }

    const kept = [];
    const localSet = new Set();
    for (const cand of candidates) {
      if (kept.length >= MAX_ALIASES_PER_NODE) break;
      const v = validateCandidate(node, cand, ctx);
      if (!v.ok) { rejected[v.reason] = (rejected[v.reason] || 0) + 1; continue; }
      kept.push(cand);
      ctx.owners.set(cand.alias, node);
      localSet.add(cand.alias);
    }
    ctx.local.set(node, localSet);

    if (!kept.length) {
      entry.skipped = { reason: 'ambiguous_only', detail: '候选全部被跨节点冲突/重复闸门拒绝' };
      skipped.ambiguous_only++;
    } else {
      entry.aliases = kept;
      aliasesTotal += kept.length;
      recovered.push(node);
    }
    nodeEntries[node] = entry;
  }

  // ── 覆盖率：名义口径 + 有效知识口径 ──────────────────────────────────────
  const reachableAfter = new Set([...reachableBefore, ...recovered]);
  const isRuntime = (n) => RUNTIME_DIRS.some((v) => n.startsWith(v));
  const validAll = [...all].filter((n) => !isRuntime(n));
  const reachableValidBefore = new Set(validAll.filter((n) => reachableBefore.has(n)));
  const reachableValidAfter = new Set(validAll.filter((n) => reachableAfter.has(n)));

  const ratio = (x, n) => +(n ? (x / n) : 0).toFixed(6);

  // 按目录分组（与 evoke.mjs 同口径：前两段）
  const topOf = (n) => n.split('/').slice(0, 2).join('/') || '(root)';
  const byTop = {};
  for (const n of all) {
    const t = topOf(n);
    byTop[t] = byTop[t] || { dir: t, total: 0, reachable_before: 0, dead_before: 0, recovered: 0, reachable_after: 0 };
    byTop[t].total++;
    if (reachableBefore.has(n)) byTop[t].reachable_before++; else byTop[t].dead_before++;
    if (reachableAfter.has(n)) byTop[t].reachable_after++;
    if (recovered.includes(n)) byTop[t].recovered++;
  }

  // 运行时类（除 state/tmp 外的同类目录，单列供报告，不计入有效知识排除）
  const runtimeLike = {};
  for (const n of dead) {
    if (n.startsWith('plugins/ai-bridge/state/')) runtimeLike['plugins/ai-bridge/state/'] = (runtimeLike['plugins/ai-bridge/state/'] || 0) + 1;
  }

  const result = {
    meta: {
      step: 'S4',
      at: nowISO(),
      node: process.version,
      cmd: 'node tools/loops/extbrain/evoke-backfill.mjs',
      source_edge: EDGES.replace(ROOT, '').replace(/^\//, ''),
      note: 'sidecar 产物，尚未接线 evoke.mjs；删除本文件与 s4-coverage.json 即完全回到基线 16.0%。',
      max_aliases_per_node: MAX_ALIASES_PER_NODE,
    },
    baseline: {
      total: all.size,
      zh_named: zhNamed.size,
      existing_alias_words: existing.size,
      existing_covered: covered.size,
      reachable_before: reachableBefore.size,
      dead_before: dead.length,
      nominal_ratio_before: ratio(reachableBefore.size, all.size),
    },
    backfill: {
      nodes_with_alias: recovered.length,
      aliases_total: aliasesTotal,
      rejected,
      skipped,
    },
    after: {
      reachable_after: reachableAfter.size,
      nominal_ratio_after: ratio(reachableAfter.size, all.size),
      recovered: recovered.length,
    },
    effective: {
      runtime_dirs_excluded: RUNTIME_DIRS,
      total_valid: validAll.length,
      reachable_valid_before: reachableValidBefore.size,
      ratio_valid_before: ratio(reachableValidBefore.size, validAll.length),
      reachable_valid_after: reachableValidAfter.size,
      ratio_valid_after: ratio(reachableValidAfter.size, validAll.length),
      recovered_valid: recovered.filter((n) => !isRuntime(n)).length,
    },
    runtime_like: runtimeLike,
    by_top: Object.values(byTop).sort((a, b) => b.dead_before - a.dead_before),
  };

  fs.mkdirSync(path.dirname(OUT_ALIASES), { recursive: true });
  fs.writeFileSync(OUT_ALIASES, JSON.stringify({ meta: result.meta, nodes: nodeEntries }, null, 2), 'utf8');
  fs.writeFileSync(OUT_COVERAGE, JSON.stringify(result, null, 2), 'utf8');

  // 控制台摘要
  const b = result.baseline, a = result.after, e = result.effective;
  console.log('[S4] 回填完成');
  console.log(`  基线：节点 ${b.total} · 能点火 ${b.reachable_before}（${(b.nominal_ratio_before * 100).toFixed(1)}%）· 唤不到 ${b.dead_before}`);
  console.log(`  回填：救回节点 ${a.recovered} · 别名 ${a.aliases_total ?? aliasesTotal} 条`);
  console.log(`  回填后名义口径：${a.reachable_after}/${b.total} = ${(a.nominal_ratio_after * 100).toFixed(1)}%`);
  console.log(`  有效知识口径：${e.reachable_valid_after}/${e.total_valid} = ${(e.ratio_valid_after * 100).toFixed(1)}%（前 ${(e.ratio_valid_before * 100).toFixed(1)}%）`);
  console.log(`  拒绝：${JSON.stringify(rejected)}`);
  console.log(`  跳过：${JSON.stringify(skipped)}`);
  console.log(`  产物：${OUT_ALIASES}`);
  console.log(`  产物：${OUT_COVERAGE}`);
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. selftest：四类非法输入必须被拒绝并计数
// ─────────────────────────────────────────────────────────────────────────────
function selftest() {
  const nodes = new Set(['plugins/demo/a.mjs', 'plugins/demo/b.mjs']);
  const existing = new Set(['已有别名']);
  const owners = new Map();
  const local = new Map();
  const ctx = { nodes, existing, owners, local };

  const cases = [
    { name: '① 别名指向不存在节点', node: 'plugins/nope/ghost.mjs', alias: '幻影别名', expect: 'bad_node' },
    { name: '② 别名重复（同节点写两次）', node: 'plugins/demo/a.mjs', alias: '统一入口', expect: 'duplicate', twice: true },
    { name: '③ 别名长度 <2', node: 'plugins/demo/a.mjs', alias: '的', expect: 'too_short' },
    { name: '④ 跨节点冲突（同一词两个节点都抽到）', node: 'plugins/demo/b.mjs', alias: '记忆服务', expect: 'ambiguous', first: 'plugins/demo/a.mjs' },
  ];

  const counters = { bad_node: 0, duplicate: 0, ambiguous: 0, too_short: 0, existing_overlap: 0 };
  let pass = 0;

  // ④ 先让 a.mjs 占用「记忆服务」
  const first = validateCandidate(cases[3].first, { alias: '记忆服务' }, ctx);
  if (first.ok) { owners.set('记忆服务', cases[3].first); }

  const accept = (node, alias, v) => { owners.set(alias, node); if (!local.has(node)) local.set(node, new Set()); local.get(node).add(alias); };
  for (const c of cases) {
    const run = () => validateCandidate(c.node, { alias: c.alias }, ctx);
    let v = run();
    if (v.ok) accept(c.node, c.alias, v);
    if (!v.ok) counters[v.reason] = (counters[v.reason] || 0) + 1;
    if (c.twice) { v = run(); if (!v.ok) counters[v.reason] = (counters[v.reason] || 0) + 1; }
    if (c.expect === 'ambiguous' && v.ok) {
      // 正常：第一次 a.mjs 已占用，第二次 b.mjs 必为 ambiguous
    }
    const ok = !v.ok && v.reason === c.expect;
    if (ok) pass++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${c.name} → 拒绝原因=${v.reason || '（误放行）'} 期望=${c.expect}`);
  }

  // 额外：existing_overlap 反例
  const vx = validateCandidate('plugins/demo/a.mjs', { alias: '已有别名' }, ctx);
  if (!vx.ok && vx.reason === 'existing_overlap') counters.existing_overlap++;
  console.log(`  ${vx.ok ? 'FAIL' : 'PASS'}  ⑤ 与已有别名表重合 → 拒绝原因=${vx.reason}`);

  console.log('\n  拒绝计数：' + JSON.stringify(counters));
  const allPass = pass === cases.length && counters.bad_node === 1 && counters.too_short === 1 && counters.ambiguous === 1;
  console.log(allPass ? '\n  [selftest] PASS：四类非法输入全部被拒绝' : '\n  [selftest] FAIL：存在未被拒绝的非法输入');
  process.exit(allPass ? 0 : 2);
}

// ─────────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
if (argv.includes('--selftest')) selftest();
else build();
